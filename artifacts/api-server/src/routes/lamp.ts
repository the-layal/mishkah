import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, gte } from "drizzle-orm";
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
const defaultSettings = {
  city: null,
  latitude: null,
  longitude: null,
  calculationMethod: 2,
  asrMethod: 0,
  prayerOffsetEnabled: false,
  prayerOffsetMinutes: 0,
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
type ActiveWindow = {
  item: string;
  category: "prayer" | "athkar";
  colorKey: string;
  endMinute: number;
};
type Timings = Record<string, string>;
type CachedTimings = { expiresAt: number; timings: Timings; timezone: string };
const timingsCache = new Map<string, CachedTimings>();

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
  const cacheKey = `${dateKey}:${settings.latitude}:${settings.longitude}:${settings.calculationMethod}:${settings.asrMethod}`;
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
  if (settings.latitude == null || settings.longitude == null) {
    return { windows: [], timezone: settings.timezone ?? "UTC", minute: 0 };
  }
  const { timings, timezone } = await fetchTimings(settings, now);
  const minute = localMinute(now, timezone);
  const prayerOffset = settings.prayerOffsetEnabled ? settings.prayerOffsetMinutes : 0;
  const adjustedMinute = (name: string) =>
    ((parseTime(timings[name] ?? "") + prayerOffset) % 1440 + 1440) % 1440;
  const prayerNames = ["Fajr", "Dhuhr", "Asr", "Maghrib", "Isha"] as const;
  const prayerStarts = prayerNames.map((name) => adjustedMinute(name));
  const sunrise = adjustedMinute("Sunrise");
  const windows: ActiveWindow[] = [];
  if (settings.prayerNotificationsEnabled) {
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
          endMinute: end,
        });
      }
    });
  }
  const anchorMinute = (anchor: string) =>
    adjustedMinute(anchor);
  const athkarWindows = [
    { item: "Morning athkar", colorKey: "morningAthkar", config: settings.morningWindow },
    { item: "Evening athkar", colorKey: "eveningAthkar", config: settings.eveningWindow },
  ];
  if (settings.athkarNotificationsEnabled) {
    athkarWindows.forEach(({ item, colorKey, config }) => {
      const start =
        config.mode === "clock"
          ? parseTime(config.startTime)
          : anchorMinute(config.startAnchor) + config.startOffset;
      const end =
        config.mode === "clock"
          ? parseTime(config.endTime)
          : anchorMinute(config.endAnchor) + config.endOffset;
      const normalizedStart = ((start % 1440) + 1440) % 1440;
      const normalizedEnd = ((end % 1440) + 1440) % 1440;
      if (containsMinute(normalizedStart, normalizedEnd, minute)) {
        windows.push({
          item,
          category: "athkar",
          colorKey,
          endMinute: normalizedEnd,
        });
      }
    });
  }
  return { windows, timezone, minute };
}

function makeDeviceState(
  settings: Settings,
  windows: ActiveWindow[],
  minute: number,
  previewRing: number,
  completedItems: Set<string>,
): Record<string, number> {
  const prayer = windows.find((window) => window.category === "prayer");
  const athkar = windows.find((window) => window.category === "athkar");
  const single = windows.length === 1 ? windows[0] : undefined;
  const bottomWindow = settings.demoMode ? undefined : single ?? prayer;
  const topWindow = settings.demoMode ? undefined : single ?? athkar ?? prayer;
  const color = (key: string) => settings.colors[key] ?? { r: 255, g: 255, b: 255 };
  const urgency = (window?: ActiveWindow) => {
    if (!window || settings.warningMinutes <= 0) return 0;
    let left = window.endMinute - minute;
    if (left < 0) left += 1440;
    return Math.max(
      0,
      Math.min(1, (settings.warningMinutes - left) / settings.warningMinutes),
    );
  };
  const alertColor = color("alert");
  const bottomColor = settings.demoMode
    ? settings.demoBottom
    : urgency(bottomWindow) > 0 ? alertColor : color(bottomWindow?.colorKey ?? "");
  const topColor = settings.demoMode
    ? settings.demoTop
    : urgency(topWindow) > 0 ? alertColor : color(topWindow?.colorKey ?? "");
  const presets = settings.normalPresets;
  const padded = Array.from({ length: 5 }, (_, index) => presets[index] ?? { r: 0, g: 0, b: 0 });
  const sync = !settings.demoMode && windows.length === 1 ? 1 : 0;
  const activePrayer = settings.demoMode || Boolean(bottomWindow);
  const activeAthkar = settings.demoMode || Boolean(topWindow);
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
  const parsed = GetLampHistoryQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const rows = await db
    .select()
    .from(lampHistoryTable)
    .where(eq(lampHistoryTable.lampId, parsed.data.lamp ?? defaultLampId))
    .orderBy(desc(lampHistoryTable.completedAt))
    .limit(parsed.data.limit ?? 30);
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
  const [entry] = await db
    .insert(lampHistoryTable)
    .values({
      id: randomUUID(),
      lampId,
      ...parsed.data,
      completedAt: parsed.data.completedAt ?? new Date(),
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
  let windows: ActiveWindow[] = [];
  let minute = 0;
  let timezone = settings.timezone ?? "UTC";
  if (settings.latitude != null && settings.longitude != null) {
    try {
      const active = await activeWindows(settings);
      windows = active.windows;
      minute = active.minute;
      timezone = active.timezone;
    } catch (error) {
      req.log.error({ err: error }, "Could not calculate device state");
      res.status(503).json({ error: "Unable to fetch current prayer times." });
      return;
    }
  }
  const today = localDateKey(new Date(), timezone);
  const recentHistory = await db
    .select()
    .from(lampHistoryTable)
    .where(and(
      gte(lampHistoryTable.completedAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
      eq(lampHistoryTable.lampId, lampId),
    ));
  const completedItems = new Set(
    recentHistory
      .filter((entry) => localDateKey(entry.completedAt, timezone) === today)
      .map((entry) => `${entry.category}:${entry.item}`),
  );
  const state = GetDeviceStateResponse.parse(
    makeDeviceState(settings, windows, minute, settings.previewRing, completedItems),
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
  let active;
  try {
    active = await activeWindows(settings);
  } catch (error) {
    req.log.error({ err: error }, "Could not resolve device completion");
    res.status(503).json({ error: "Unable to fetch current prayer times." });
    return;
  }
  const selectedCategory = parsed.data.ring === 1 ? "prayer" : "athkar";
  const candidate = parsed.data.synced
    ? active.windows[0]
    : active.windows.find((window) => window.category === selectedCategory);
  if (!candidate) {
    res.status(409).json({ error: "No matching active reminder." });
    return;
  }
  const dayStart = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [alreadyCompleted] = await db
    .select()
    .from(lampHistoryTable)
    .where(
      and(
        eq(lampHistoryTable.item, candidate.item),
        gte(lampHistoryTable.completedAt, dayStart),
        eq(lampHistoryTable.lampId, lampId),
      ),
    )
    .limit(1);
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
      completedAt: new Date(),
    })
    .returning();
  res.status(201).json(CreateLampHistoryEntryResponse.parse(entry));
});

export default router;
