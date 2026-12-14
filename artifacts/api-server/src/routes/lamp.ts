import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import { db, lampHistoryTable, lampSettingsTable } from "@workspace/db";
import {
  CompleteDeviceReminderBody,
  CompleteDeviceReminderQueryParams,
  CreateLampHistoryEntryBody,
  CreateLampHistoryEntryQueryParams,
  CreateLampHistoryEntryResponse,
  GetDeviceStateResponse,
  GetLampHistoryQueryParams,
  GetLampHistoryResponse,
  GetLampSettingsResponse,
  SaveLampSettingsBody,
  SaveLampSettingsQueryParams,
  SaveLampSettingsResponse,
  GetLampSettingsQueryParams,
  GetDeviceStateQueryParams,
  UndoLampHistoryEntryQueryParams,
  UndoLampHistoryEntryBody,
} from "@workspace/api-zod";

const router: IRouter = Router();
const defaultLampId = "lamp_01";
const lampIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const prayerOffsetNames = ["Fajr", "Dhuhr", "Asr", "Maghrib", "Isha"] as const;
const defaultSettings = {
  city: null,
  latitude: null,
  longitude: null,
  calculationMethod: 2,
  asrMethod: 0,
  latitudeAdjustmentMethod: 3,
  use24HourTime: false,
  prayerOffsetEnabled: false,
  prayerOffsets: { Fajr: 0, Dhuhr: 0, Asr: 0, Maghrib: 0, Isha: 0 },
  timezone: null,
  warningMinutes: 15,
  prayerNotificationsEnabled: true,
  athkarNotificationsEnabled: true,
  historyEnabled: true,
  countdownEnabled: false,
  demoMode: false,
  demoTop: { r: 50, g: 190, b: 220 },
  demoBottom: { r: 255, g: 175, b: 40 },
  previewRing: 0,
  lightSchedules: [],
  personalNotifications: [],
  colors: {
    Fajr: { r: 125, g: 174, b: 187 },
    Dhuhr: { r: 244, g: 190, b: 127 },
    Asr: { r: 229, g: 147, b: 109 },
    Maghrib: { r: 156, g: 135, b: 188 },
    Isha: { r: 107, g: 124, b: 173 },
    morningAthkar: { r: 230, g: 191, b: 117 },
    eveningAthkar: { r: 137, g: 149, b: 187 },
    done: { r: 120, g: 255, b: 120 },
    alert: { r: 243, g: 128, b: 97 },
  },
  morningWindow: {
    mode: "anchors",
    startAnchor: "Fajr",
    startOffset: 0,
    endAnchor: "Sunrise",
    endOffset: 30,
    startTime: "05:00",
    endTime: "08:00",
  },
  eveningWindow: {
    mode: "anchors",
    startAnchor: "Asr",
    startOffset: 0,
    endAnchor: "Maghrib",
    endOffset: 15,
    startTime: "16:00",
    endTime: "19:00",
  },
  normalPresets: [
    { name: "Cool daylight", r: 210, g: 235, b: 255 },
    { name: "Neutral white", r: 255, g: 220, b: 165 },
    { name: "Cozy warm", r: 255, g: 165, b: 70 },
  ],
  savedPalettes: [],
};

type Settings = ReturnType<typeof GetLampSettingsResponse.parse>;
type PrayerOffsetName = (typeof prayerOffsetNames)[number];
type LightSchedule = Settings["lightSchedules"][number];
type PersonalNotification = Settings["personalNotifications"][number];
type ActiveWindow = {
  item: string;
  category: "prayer" | "athkar" | "personal";
  colorKey: string;
  startMinute?: number;
  endMinute: number;
  timeZone?: string;
  personalNotificationId?: string;
  occurrenceKey?: string;
  supersedesAthkar?: boolean;
  isCompleted?: boolean;
};

function isEarlyWindowCompletion(
  window: ActiveWindow,
  completedAt: Date,
  fallbackTimezone: string,
): boolean {
  if (window.category === "personal" || window.startMinute == null) return false;
  const timezone = window.timeZone ?? fallbackTimezone;
  const minute = localMinute(completedAt, timezone);
  const elapsed = ((minute - window.startMinute) % 1440 + 1440) % 1440;
  return elapsed <= 30;
}
type Timings = Record<string, string>;
type CachedTimings = { expiresAt: number; timings: Timings; timezone: string };
const timingsCache = new Map<string, CachedTimings>();

function readPrayerOffsets(settings: Record<string, unknown>): Record<PrayerOffsetName, number> {
  const storedOffsets = settings.prayerOffsets;
  const hasStoredOffsets = storedOffsets !== null && typeof storedOffsets === "object" && !Array.isArray(storedOffsets);
  const offsetMap = hasStoredOffsets ? storedOffsets as Record<string, unknown> : undefined;
  const legacyValue = Number(settings.prayerOffsetMinutes);
  const legacyOffset = Number.isInteger(legacyValue) && legacyValue >= -720 && legacyValue <= 720
    ? legacyValue
    : 0;
  return Object.fromEntries(prayerOffsetNames.map((name) => {
    const value = Number(offsetMap?.[name]);
    const offset = Number.isInteger(value) && value >= -720 && value <= 720
      ? value
      : hasStoredOffsets ? 0 : legacyOffset;
    return [name, offset];
  })) as Record<PrayerOffsetName, number>;
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function readLightSchedules(value: unknown, presetCount: number): LightSchedule[] {
  if (!Array.isArray(value)) return [];
  const schedules: LightSchedule[] = [];
  for (const candidate of value.slice(0, 12)) {
    if (candidate === null || typeof candidate !== "object") continue;
    const schedule = candidate as Record<string, unknown>;
    const { startTime, endTime, presetIndex, timeZone } = schedule;
    if (
      typeof startTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime)
      || typeof endTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(endTime)
      || typeof presetIndex !== "number" || !Number.isInteger(presetIndex) || presetIndex < 0 || presetIndex >= presetCount
      || typeof timeZone !== "string" || timeZone.length > 64 || !isValidTimeZone(timeZone)
    ) continue;
    schedules.push({ startTime, endTime, presetIndex, timeZone });
  }
  return schedules;
}

function readPrayerRelativeWindow(
  window: unknown,
  fallback: Record<string, unknown>,
): Record<string, unknown> {
  const storedWindow = window !== null && typeof window === "object" && !Array.isArray(window)
    ? window as Record<string, unknown>
    : {};
  const normalized = { ...fallback, ...storedWindow };
  if (typeof normalized.timeZone !== "string" || !isValidTimeZone(normalized.timeZone)) {
    delete normalized.timeZone;
  }
  return {
    ...normalized,
    mode: storedWindow.mode === "clock" ? "clock" : "anchors",
  };
}

function resolveLampId(req: Request, res: Response): string | null {
  const raw = req.query.lamp;
  const lampId = raw === undefined ? defaultLampId : raw;
  if (typeof lampId !== "string" || !lampIdPattern.test(lampId)) {
    res.status(400).json({ error: "Lamp ID must contain 1–64 letters, numbers, underscores, or hyphens." });
    return null;
  }
  return lampId;
}

async function readSettings(lampId: string): Promise<Settings> {
  const [row] = await db
    .select()
    .from(lampSettingsTable)
    .where(eq(lampSettingsTable.id, lampId))
    .limit(1);
  let selectedRow = row;
  if (!selectedRow && lampId === defaultLampId) {
    [selectedRow] = await db
      .select()
      .from(lampSettingsTable)
      .where(eq(lampSettingsTable.id, "default"))
      .limit(1);
  }
  if (!selectedRow) {
    return GetLampSettingsResponse.parse({
      id: lampId,
      ...defaultSettings,
      updatedAt: new Date(),
    });
  }
  return GetLampSettingsResponse.parse({
    ...defaultSettings,
    ...selectedRow.settings,
    lightSchedules: readLightSchedules(
      selectedRow.settings.lightSchedules,
      Array.isArray(selectedRow.settings.normalPresets) && selectedRow.settings.normalPresets.length > 0
        ? selectedRow.settings.normalPresets.length
        : defaultSettings.normalPresets.length,
    ),
    prayerOffsets: readPrayerOffsets(selectedRow.settings),
    morningWindow: readPrayerRelativeWindow(selectedRow.settings.morningWindow, defaultSettings.morningWindow),
    eveningWindow: readPrayerRelativeWindow(selectedRow.settings.eveningWindow, defaultSettings.eveningWindow),
    warningMinutes: [0, 15, 20, 25, 30].includes(Number(selectedRow.settings.warningMinutes))
      ? Number(selectedRow.settings.warningMinutes)
      : 15,
    colors: {
      ...defaultSettings.colors,
      ...(selectedRow.settings.colors as Record<string, unknown> | undefined),
    },
    id: lampId,
    updatedAt: selectedRow.updatedAt,
  });
}

function parseTime(value: string): number {
  const match = value.match(/(\d{1,2}):(\d{2})/);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}

function containsMinute(start: number, end: number, minute: number): boolean {
  if (start === end) return false;
  if (end > start) return minute >= start && minute < end;
  return minute >= start || minute < end;
}

function localMinute(date: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

function getActiveLightSchedule(settings: Settings, now: Date): LightSchedule | undefined {
  if (settings.demoMode) return undefined;
  return settings.lightSchedules.find((schedule) =>
    containsMinute(parseTime(schedule.startTime), parseTime(schedule.endTime), localMinute(now, schedule.timeZone)),
  );
}

function localDateKey(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function localWeekday(date: Date, timezone: string): number {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(date);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekday);
}

function personalOccurrenceKey(notification: PersonalNotification, date: Date): string | undefined {
  if (!isValidTimeZone(notification.timeZone)) return undefined;
  const start = parseTime(notification.startTime);
  const end = parseTime(notification.endTime);
  if (start === end) return undefined;
  const minute = localMinute(date, notification.timeZone);
  const today = localWeekday(date, notification.timeZone);
  const yesterdayDate = new Date(date.getTime() - 24 * 60 * 60 * 1000);
  const yesterday = localWeekday(yesterdayDate, notification.timeZone);
  const days = new Set(notification.daysOfWeek);
  if (start < end) {
    return days.has(today) && minute >= start && minute < end
      ? localDateKey(date, notification.timeZone)
      : undefined;
  }
  if (days.has(today) && minute >= start) return localDateKey(date, notification.timeZone);
  if (days.has(yesterday) && minute < end) return localDateKey(yesterdayDate, notification.timeZone);
  return undefined;
}

function applyPersonalCompletions(
  settings: Settings,
  windows: ActiveWindow[],
  recentHistory: Array<{ item: string; category: string; completedAt: Date }>,
  now: Date,
  completedItems: Set<string>,
): ActiveWindow[] {
  return windows.flatMap((window) => {
    if (window.category !== "personal" || !window.personalNotificationId || !window.occurrenceKey) return [window];
    const notification = settings.personalNotifications.find((item) => item.id === window.personalNotificationId);
    if (!notification) return [];
    const completion = recentHistory
      .filter((entry) =>
        entry.category === "personal"
        && entry.item === window.item
        && personalOccurrenceKey(notification, entry.completedAt) === window.occurrenceKey,
      )
      .sort((left, right) => right.completedAt.getTime() - left.completedAt.getTime())[0];
    if (!completion) return [window];
    const age = now.getTime() - completion.completedAt.getTime();
    if (age < 0 || age >= 5 * 60 * 1000) return [];
    completedItems.add(`personal:${window.item}`);
    return [{ ...window, colorKey: "done", isCompleted: true }];
  });
}

function selectDeviceWindows(windows: ActiveWindow[]): ActiveWindow[] {
  const selected = windows.filter((window) => window.category !== "personal").slice(0, 2);
  for (const personal of windows.filter((window) => window.category === "personal")) {
    if (personal.supersedesAthkar) {
      for (let index = selected.length - 1; index >= 0; index -= 1) {
        if (selected[index].category === "athkar") selected.splice(index, 1);
      }
    }
    if (selected.length < 2 && !selected.some((window) => window.personalNotificationId === personal.personalNotificationId)) {
      selected.push(personal);
    }
  }
  return selected;
}

function alAdhanDate(date: Date, timezone: string): string {
  const [year, month, day] = localDateKey(date, timezone).split("-");
  return `${day}-${month}-${year}`;
}

async function fetchTimings(settings: Settings, date = new Date()): Promise<{
  timings: Timings;
  timezone: string;
}> {
  if (settings.latitude == null || settings.longitude == null) {
    throw new Error("Set a location to calculate the lamp schedule.");
  }
  const timezone = settings.timezone ?? "UTC";
  const dateKey = localDateKey(date, timezone);
  const cacheKey = `${dateKey}:${settings.latitude}:${settings.longitude}:${settings.calculationMethod}:${settings.asrMethod}:${settings.latitudeAdjustmentMethod}`;
  const cached = timingsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { timings: cached.timings, timezone: cached.timezone };
  }
  const route = settings.timezone
    ? `/timings/${alAdhanDate(date, timezone)}`
    : "/timings";
  const url = new URL(`https://api.aladhan.com/v1${route}`);
  url.searchParams.set("latitude", String(settings.latitude));
  url.searchParams.set("longitude", String(settings.longitude));
  url.searchParams.set("method", String(settings.calculationMethod));
  url.searchParams.set("school", String(settings.asrMethod));
  url.searchParams.set("latitudeAdjustmentMethod", String(settings.latitudeAdjustmentMethod));
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Prayer-time service returned ${response.status}.`);
  const payload = (await response.json()) as {
    code?: number;
    data?: { timings?: Timings; meta?: { timezone?: string } };
  };
  if (payload.code !== 200 || !payload.data?.timings) {
    throw new Error("Prayer-time service returned an invalid schedule.");
  }
  const resolvedTimezone = payload.data.meta?.timezone ?? timezone;
  timingsCache.set(cacheKey, {
    timings: payload.data.timings,
    timezone: resolvedTimezone,
    expiresAt: Date.now() + 5 * 60 * 1000,
  });
  return { timings: payload.data.timings, timezone: resolvedTimezone };
}

async function activeWindows(
  settings: Settings,
  now = new Date(),
): Promise<{ windows: ActiveWindow[]; timezone: string; minute: number }> {
  const fallbackTimezone = settings.timezone
    ?? settings.morningWindow.timeZone
    ?? settings.eveningWindow.timeZone
    ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  let timezone = fallbackTimezone;
  let timings: Timings | undefined;
  if (settings.latitude != null && settings.longitude != null) {
    const result = await fetchTimings(settings, now);
    timings = result.timings;
    timezone = result.timezone;
  }
  const minute = localMinute(now, timezone);
  const prayerOffsetFor = (name: string) => {
    if (!settings.prayerOffsetEnabled) return 0;
    return name === "Sunrise"
      ? settings.prayerOffsets.Fajr
      : settings.prayerOffsets[name as PrayerOffsetName] ?? 0;
  };
  const adjustedMinute = (name: string) =>
    ((parseTime(timings?.[name] ?? "") + prayerOffsetFor(name)) % 1440 + 1440) % 1440;
  const windows: ActiveWindow[] = [];
  const prayerNames = ["Fajr", "Dhuhr", "Asr", "Maghrib", "Isha"] as const;
  if (settings.prayerNotificationsEnabled && timings) {
    const prayerStarts = prayerNames.map((name) => adjustedMinute(name));
    const sunrise = adjustedMinute("Sunrise");
    prayerNames.forEach((name, index) => {
      const start = prayerStarts[index];
      const end =
        name === "Fajr"
          ? sunrise
          : prayerStarts[(index + 1) % prayerStarts.length];
      if (containsMinute(start, end, minute)) {
        windows.push({
          item: name,
          category: "prayer",
          colorKey: name,
          startMinute: start,
          endMinute: end,
          timeZone: timezone,
        });
      }
    });
  }
  const athkarWindows = [
    { item: "Morning athkar", colorKey: "morningAthkar", config: settings.morningWindow },
    { item: "Evening athkar", colorKey: "eveningAthkar", config: settings.eveningWindow },
  ];
  if (settings.athkarNotificationsEnabled) {
    athkarWindows.forEach(({ item, colorKey, config }) => {
      if (config.mode === "anchors" && !timings) return;
      const windowTimezone = config.mode === "clock" ? config.timeZone ?? timezone : timezone;
      const currentMinute = config.mode === "clock" ? localMinute(now, windowTimezone) : minute;
      const start = config.mode === "clock"
        ? parseTime(config.startTime)
        : adjustedMinute(config.startAnchor) + config.startOffset;
      const end = config.mode === "clock"
        ? parseTime(config.endTime)
        : adjustedMinute(config.endAnchor) + config.endOffset;
      const normalizedStart = ((start % 1440) + 1440) % 1440;
      const normalizedEnd = ((end % 1440) + 1440) % 1440;
      if (containsMinute(normalizedStart, normalizedEnd, currentMinute)) {
        windows.push({
          item,
          category: "athkar",
          colorKey,
          startMinute: normalizedStart,
          endMinute: normalizedEnd,
          timeZone: windowTimezone,
        });
      }
    });
  }
  settings.personalNotifications.forEach((notification) => {
    const occurrenceKey = personalOccurrenceKey(notification, now);
    if (!occurrenceKey) return;
    windows.push({
      item: notification.name,
      category: "personal",
      colorKey: `personal_${notification.id}`,
      endMinute: parseTime(notification.endTime),
      timeZone: notification.timeZone,
      personalNotificationId: notification.id,
      occurrenceKey,
      supersedesAthkar: notification.supersedesAthkar,
    });
  });
  return { windows, timezone, minute };
}

function makeDeviceState(
  settings: Settings,
  windows: ActiveWindow[],
  minute: number,
  previewRing: number,
  completedItems: Set<string>,
  now: Date,
): Record<string, number> {
  const activeLightSchedule = getActiveLightSchedule(settings, now);
  const scheduledPreset = activeLightSchedule
    ? settings.normalPresets[activeLightSchedule.presetIndex]
    : undefined;
  const lightModeActive = settings.demoMode || Boolean(scheduledPreset);
  const displayWindows = lightModeActive ? [] : selectDeviceWindows(windows);
  const bottomWindow = lightModeActive ? undefined : displayWindows[0];
  const topWindow = lightModeActive ? undefined : displayWindows.length === 1 ? displayWindows[0] : displayWindows[1];
  const color = (key: string) => settings.colors[key] ?? { r: 255, g: 255, b: 255 };
  const urgency = (window?: ActiveWindow) => {
    if (!window || window.isCompleted || settings.warningMinutes <= 0) return 0;
    const currentMinute = window.timeZone ? localMinute(now, window.timeZone) : minute;
    let left = window.endMinute - currentMinute;
    if (left < 0) left += 1440;
    return Math.max(
      0,
      Math.min(1, (settings.warningMinutes - left) / settings.warningMinutes),
    );
  };
  const alertColor = color("alert");
  const bottomColor = settings.demoMode
    ? settings.demoBottom
    : scheduledPreset ?? (urgency(bottomWindow) > 0 ? alertColor : color(bottomWindow?.colorKey ?? ""));
  const topColor = settings.demoMode
    ? settings.demoTop
    : scheduledPreset ?? (urgency(topWindow) > 0 ? alertColor : color(topWindow?.colorKey ?? ""));
  const presets = settings.normalPresets;
  const padded = Array.from({ length: 5 }, (_, index) => presets[index] ?? { r: 0, g: 0, b: 0 });
  const sync = !settings.demoMode && (Boolean(scheduledPreset) || displayWindows.length === 1) ? 1 : 0;
  const activePrayer = settings.demoMode || Boolean(scheduledPreset) || Boolean(bottomWindow);
  const activeAthkar = settings.demoMode || Boolean(scheduledPreset) || Boolean(topWindow);
  return {
    sync,
    a1: Number(activePrayer),
    r1: bottomColor.r,
    g1: bottomColor.g,
    b1: bottomColor.b,
    u1: urgency(bottomWindow),
    d1: Number(Boolean(bottomWindow && completedItems.has(`${bottomWindow.category}:${bottomWindow.item}`))),
    spin1: previewRing === 1 ? 1 : 0,
    a2: Number(activeAthkar),
    r2: topColor.r,
    g2: topColor.g,
    b2: topColor.b,
    u2: urgency(topWindow),
    d2: Number(Boolean(topWindow && completedItems.has(`${topWindow.category}:${topWindow.item}`))),
    spin2: previewRing === 2 ? 1 : 0,
    dr: color("done").r,
    dg: color("done").g,
    db: color("done").b,
    wr: alertColor.r,
    wg: alertColor.g,
    wb: alertColor.b,
    nlc: presets.length,
    ...Object.fromEntries(
      padded.flatMap((preset, index) => [
        [`nl${index}r`, preset.r],
        [`nl${index}g`, preset.g],
        [`nl${index}b`, preset.b],
      ]),
    ),
  };
}

router.get("/lamp/settings", async (req, res): Promise<void> => {
  const lampId = resolveLampId(req, res);
  if (!lampId) return;
  const parsed = GetLampSettingsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  res.json(GetLampSettingsResponse.parse(await readSettings(lampId)));
});

router.put("/lamp/settings", async (req, res): Promise<void> => {
  const lampId = resolveLampId(req, res);
  if (!lampId) return;
  const query = SaveLampSettingsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const parsed = SaveLampSettingsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const personalIds = parsed.data.personalNotifications.map((notification) => notification.id);
  const personalNames = parsed.data.personalNotifications.map((notification) => notification.name.trim().toLocaleLowerCase());
  if (
    parsed.data.personalNotifications.some((notification) =>
      !isValidTimeZone(notification.timeZone) || notification.startTime === notification.endTime || !notification.name.trim(),
    )
    || new Set(personalIds).size !== personalIds.length
    || new Set(personalNames).size !== personalNames.length
  ) {
    res.status(400).json({ error: "Personal notifications need unique names, valid time zones, and different start and end times." });
    return;
  }
  const now = new Date();
  const settings = {
    id: lampId,
    ...parsed.data,
    updatedAt: now,
  };
  await db
    .insert(lampSettingsTable)
    .values({ id: lampId, settings: parsed.data, updatedAt: now })
    .onConflictDoUpdate({
      target: lampSettingsTable.id,
      set: { settings: parsed.data, updatedAt: now },
    });
  res.json(SaveLampSettingsResponse.parse(settings));
});

router.get("/lamp/history", async (req, res): Promise<void> => {
  const parsed = GetLampHistoryQueryParams.safeParse({
    ...req.query,
    from: typeof req.query.from === "string" ? new Date(req.query.from) : req.query.from,
    to: typeof req.query.to === "string" ? new Date(req.query.to) : req.query.to,
  });
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const conditions = [eq(lampHistoryTable.lampId, parsed.data.lamp ?? defaultLampId)];
  if (parsed.data.from) conditions.push(gte(lampHistoryTable.completedAt, parsed.data.from));
  if (parsed.data.to) conditions.push(lte(lampHistoryTable.completedAt, parsed.data.to));
  const query = db
    .select()
    .from(lampHistoryTable)
    .where(and(...conditions))
    .orderBy(desc(lampHistoryTable.completedAt));
  const rows = parsed.data.from || parsed.data.to
    ? await query
    : await query.limit(parsed.data.limit ?? 30);
  res.json(GetLampHistoryResponse.parse(rows));
});

router.post("/lamp/history", async (req, res): Promise<void> => {
  const lampId = resolveLampId(req, res);
  if (!lampId) return;
  const query = CreateLampHistoryEntryQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const parsed = CreateLampHistoryEntryBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const completedAt = parsed.data.completedAt ?? new Date();
  let earlyCompletion = false;
  if (parsed.data.category === "prayer" || parsed.data.category === "athkar") {
    if (typeof parsed.data.earlyCompletion === "boolean") {
      earlyCompletion = parsed.data.earlyCompletion;
    } else {
      try {
        const settings = await readSettings(lampId);
        const active = await activeWindows(settings, completedAt);
        const matched = active.windows.find(
          (window) => window.category === parsed.data.category && window.item === parsed.data.item,
        );
        if (matched) {
          earlyCompletion = isEarlyWindowCompletion(matched, completedAt, active.timezone);
        }
      } catch (error) {
        req.log.warn({ err: error }, "Could not compute early completion status");
      }
    }
  }
  const [entry] = await db
    .insert(lampHistoryTable)
    .values({
      id: randomUUID(),
      lampId,
      item: parsed.data.item,
      category: parsed.data.category,
      source: parsed.data.source,
      earlyCompletion,
      completedAt,
    })
    .returning();
  res.status(201).json(CreateLampHistoryEntryResponse.parse(entry));
});

router.delete("/lamp/history", async (req, res): Promise<void> => {
  const lampId = resolveLampId(req, res);
  if (!lampId) return;
  const query = UndoLampHistoryEntryQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const parsed = UndoLampHistoryEntryBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [removed] = await db
    .delete(lampHistoryTable)
    .where(and(
      eq(lampHistoryTable.id, parsed.data.id),
      eq(lampHistoryTable.lampId, lampId),
    ))
    .returning();
  if (!removed) {
    res.status(404).json({ error: "Completion not found." });
    return;
  }
  res.sendStatus(204);
});

router.get("/device/state", async (req, res): Promise<void> => {
  const lampId = resolveLampId(req, res);
  if (!lampId) return;
  const query = GetDeviceStateQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const settings = await readSettings(lampId);
  const now = new Date();
  let windows: ActiveWindow[] = [];
  let minute = 0;
  let timezone = settings.timezone ?? "UTC";
  const activeLightSchedule = getActiveLightSchedule(settings, now);
  if (activeLightSchedule) {
    timezone = activeLightSchedule.timeZone;
    minute = localMinute(now, timezone);
  } else {
    try {
      const active = await activeWindows(settings, now);
      windows = active.windows;
      minute = active.minute;
      timezone = active.timezone;
    } catch (error) {
      req.log.error({ err: error }, "Could not calculate device state");
      res.status(503).json({ error: "Unable to fetch current prayer times." });
      return;
    }
  }
  const today = localDateKey(now, timezone);
  const recentHistory = await db
    .select()
    .from(lampHistoryTable)
    .where(and(
      gte(lampHistoryTable.completedAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)),
      eq(lampHistoryTable.lampId, lampId),
    ));
  const completedItems = new Set(
    recentHistory
      .filter((entry) => entry.category !== "personal" && localDateKey(entry.completedAt, timezone) === today)
      .map((entry) => `${entry.category}:${entry.item}`),
  );
  windows = applyPersonalCompletions(settings, windows, recentHistory, now, completedItems);
  const state = GetDeviceStateResponse.parse(
    makeDeviceState(settings, windows, minute, settings.previewRing, completedItems, now),
  );
  if (settings.previewRing !== 0) {
    const next = { ...settings, previewRing: 0 };
    await db
      .insert(lampSettingsTable)
      .values({
        id: lampId,
        settings: { ...next, id: undefined, updatedAt: undefined },
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: lampSettingsTable.id,
        set: {
          settings: { ...next, id: undefined, updatedAt: undefined },
          updatedAt: new Date(),
        },
      });
  }
  res.json(state);
});

router.post("/device/complete", async (req, res): Promise<void> => {
  const lampId = resolveLampId(req, res);
  if (!lampId) return;
  const query = CompleteDeviceReminderQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const parsed = CompleteDeviceReminderBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const settings = await readSettings(lampId);
  const now = new Date();
  if (settings.demoMode || getActiveLightSchedule(settings, now)) {
    res.status(409).json({ error: "No matching active reminder." });
    return;
  }
  let active;
  try {
    active = await activeWindows(settings, now);
  } catch (error) {
    req.log.error({ err: error }, "Could not resolve device completion");
    res.status(503).json({ error: "Unable to fetch current prayer times." });
    return;
  }
  const recentHistory = await db
    .select()
    .from(lampHistoryTable)
    .where(and(
      gte(lampHistoryTable.completedAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)),
      eq(lampHistoryTable.lampId, lampId),
    ));
  const completedItems = new Set<string>();
  const availableWindows = applyPersonalCompletions(settings, active.windows, recentHistory, now, completedItems);
  const displayWindows = selectDeviceWindows(availableWindows);
  const candidate = parsed.data.synced
    ? displayWindows[0]
    : displayWindows.length === 1 ? displayWindows[0] : displayWindows[parsed.data.ring - 1];
  if (!candidate) {
    res.status(409).json({ error: "No matching active reminder." });
    return;
  }
  const alreadyCompleted = candidate.isCompleted || (candidate.category !== "personal" && recentHistory.some((entry) =>
    entry.item === candidate.item && entry.category === candidate.category,
  ));
  if (alreadyCompleted) {
    res.status(409).json({ error: "This reminder is already complete." });
    return;
  }
  const [entry] = await db
    .insert(lampHistoryTable)
    .values({
      id: randomUUID(),
      lampId,
      item: candidate.item,
      category: candidate.category,
      source: "Lamp Touch",
      earlyCompletion: isEarlyWindowCompletion(candidate, now, active.timezone),
      completedAt: now,
    })
    .returning();
  res.status(201).json(CreateLampHistoryEntryResponse.parse(entry));
});

export default router;
