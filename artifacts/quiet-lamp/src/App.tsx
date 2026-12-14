import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import HistoryPage from '@/pages/history';
import { formatClockTime, formatDateTime } from '@/lib/time-format';
import { Link, Route, Switch, Router as WouterRouter, useLocation } from 'wouter';
import {
  useGetLampSettings,
  useSaveLampSettings,
  useGetLampHistory,
  useCreateLampHistoryEntry,
  useUndoLampHistoryEntry,
  getGetLampSettingsQueryKey,
  getGetLampHistoryQueryKey,
  getGetDeviceStateQueryKey,
} from '@workspace/api-client-react';
import type {
  AthkarWindow,
  LampHistoryEntry,
  LampSettings,
  LampSettingsInput,
  LightSchedule,
  NormalLampPreset,
  PersonalNotification,
  RgbColor,
} from '@workspace/api-client-react';
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Clock3, LocateFixed, Plus, RotateCcw, Trash2, X } from 'lucide-react';

const queryClient = new QueryClient();
const lampStorageKey = 'quiet-lamp-device-id';
const lampIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
type LampScope = { lampId: string | null; connectLamp: (lampId: string) => void };
const LampScopeContext = createContext<LampScope | null>(null);
const prayerNames = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
const anchorNames = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
type PrayerOffsetName = 'Fajr' | 'Dhuhr' | 'Asr' | 'Maghrib' | 'Isha';
const methodNames: Record<number, string> = {
  0: 'Shia Ithna-Ansari',
  1: 'Karachi',
  2: 'ISNA',
  3: 'Muslim World League',
  4: 'Umm Al-Qura',
  5: 'Egyptian',
  7: 'Institute of Geophysics, Tehran',
  8: 'Gulf Region',
  9: 'Kuwait',
  10: 'Qatar',
  11: 'Singapore',
  12: 'France',
  13: 'Turkey',
  14: 'Russia',
  15: 'Moonsighting Committee',
};

const calmingColors: Record<string, RgbColor> = {
  Fajr: { r: 125, g: 174, b: 187 },
  Dhuhr: { r: 244, g: 190, b: 127 },
  Asr: { r: 229, g: 147, b: 109 },
  Maghrib: { r: 156, g: 135, b: 188 },
  Isha: { r: 107, g: 124, b: 173 },
  morningAthkar: { r: 230, g: 191, b: 117 },
  eveningAthkar: { r: 137, g: 149, b: 187 },
  done: { r: 120, g: 255, b: 120 },
  alert: { r: 194, g: 123, b: 94 },
};

const defaultPresets: NormalLampPreset[] = [
  { name: 'Cool daylight', r: 210, g: 235, b: 255 },
  { name: 'Neutral white', r: 255, g: 220, b: 165 },
  { name: 'Cozy warm', r: 255, g: 165, b: 70 },
];

type ScheduleItem = { name: string; time: Date; timezone?: string };
type Schedule = { items: ScheduleItem[]; error: string | null };
type CityPlace = {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
  countryCode?: string;
  admin1?: string;
};

function isUnitedStatesPlace(place: CityPlace) {
  return place.countryCode?.toUpperCase() === 'US' || place.country?.toLowerCase() === 'united states';
}

function cityPlaceLabel(place: CityPlace) {
  const parts = [place.name];
  if (isUnitedStatesPlace(place) && place.admin1) parts.push(place.admin1);
  if (place.country) parts.push(place.country);
  return parts.join(', ');
}

function selectedCityName(place: CityPlace) {
  return isUnitedStatesPlace(place) && place.admin1
    ? `${place.name}, ${place.admin1}`
    : place.name;
}

type SelectedLight =
  | { kind: 'color'; key: string; label: string; purpose: string }
  | { kind: 'preset'; index: number };

function toSettingsInput(stored: LampSettings): LampSettingsInput {
  return {
    city: stored.city,
    latitude: stored.latitude,
    longitude: stored.longitude,
    timezone: stored.timezone,
    calculationMethod: stored.calculationMethod,
    asrMethod: stored.asrMethod,
    latitudeAdjustmentMethod: stored.latitudeAdjustmentMethod,
    use24HourTime: stored.use24HourTime,
    prayerOffsetEnabled: stored.prayerOffsetEnabled,
    prayerOffsets: stored.prayerOffsets,
    warningMinutes: stored.warningMinutes,
    prayerNotificationsEnabled: stored.prayerNotificationsEnabled ?? true,
    athkarNotificationsEnabled: stored.athkarNotificationsEnabled ?? true,
    historyEnabled: stored.historyEnabled,
    countdownEnabled: stored.countdownEnabled,
    demoMode: stored.demoMode,
    demoTop: stored.demoTop,
    demoBottom: stored.demoBottom,
    previewRing: stored.previewRing,
    colors: stored.colors,
    morningWindow: stored.morningWindow,
    eveningWindow: stored.eveningWindow,
    normalPresets: stored.normalPresets,
    lightSchedules: stored.lightSchedules,
    personalNotifications: stored.personalNotifications,
    savedPalettes: stored.savedPalettes ?? [],
  };
}

function useLampScope() {
  const scope = useContext(LampScopeContext);
  if (!scope) throw new Error('Lamp scope is unavailable.');
  return scope;
}

function initialLampId() {
  const queryLamp = new URLSearchParams(window.location.search).get('lamp');
  if (queryLamp && lampIdPattern.test(queryLamp)) {
    window.localStorage.setItem(lampStorageKey, queryLamp);
    return queryLamp;
  }
  const savedLamp = window.localStorage.getItem(lampStorageKey);
  return savedLamp && lampIdPattern.test(savedLamp) ? savedLamp : null;
}

function wallTimeToDate(value: string, timezone: string, reference = new Date()) {
  const match = value.match(/(\d{1,2}):(\d{2})/);
  if (!match) return new Date(reference);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(reference);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  const day = Number(parts.find((part) => part.type === 'day')?.value);
  const target = Date.UTC(year, month - 1, day, Number(match[1]), Number(match[2]));
  let instant = target;
  for (let i = 0; i < 2; i += 1) {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(instant));
    const get = (type: string) => Number(formatted.find((part) => part.type === type)?.value ?? 0);
    const represented = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    instant -= represented - target;
  }
  return new Date(instant);
}

function parsePrayerTimes(payload: any): ScheduleItem[] {
  const timings = payload?.data?.timings;
  if (!timings) return [];
  const timezone = payload?.data?.meta?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return anchorNames.map((name) => {
    const raw = String(timings[name] ?? '00:00').split(' ')[0];
    const time = wallTimeToDate(raw, timezone);
    return { name, time, timezone };
  });
}

function usePrayerSchedule(settings?: LampSettings) {
  const [schedule, setSchedule] = useState<Schedule>({ items: [], error: '' });
  const lat = settings?.latitude;
  const lon = settings?.longitude;
  const method = settings?.calculationMethod ?? 3;
  const asrMethod = settings?.asrMethod ?? 0;
  const latitudeAdjustmentMethod = settings?.latitudeAdjustmentMethod ?? 3;
  const offsetForPrayer = (name: string) => {
    if (!settings?.prayerOffsetEnabled) return 0;
    return name === 'Sunrise'
      ? settings.prayerOffsets.Fajr
      : settings.prayerOffsets[name as PrayerOffsetName] ?? 0;
  };
  useEffect(() => {
    let cancelled = false;
    if (lat == null || lon == null) {
      setSchedule({ items: [], error: '' });
      return;
    }
    setSchedule((prev) => ({ ...prev, error: '' }));
    const url = `https://api.aladhan.com/v1/timings?latitude=${lat}&longitude=${lon}&method=${method}&school=${asrMethod}&latitudeAdjustmentMethod=${latitudeAdjustmentMethod}`;
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error('Prayer times could not be reached.');
        return res.json();
      })
      .then((data) => {
        if (!cancelled) setSchedule({ items: parsePrayerTimes(data), error: '' });
      })
      .catch(() => {
        if (!cancelled) setSchedule((prev) => ({ ...prev, error: 'Prayer times are temporarily unavailable.' }));
      });
    return () => { cancelled = true; };
  }, [lat, lon, method, asrMethod, latitudeAdjustmentMethod]);
  const items = useMemo(
    () => schedule.items.map((item) => ({
      ...item,
      time: new Date(item.time.getTime() + offsetForPrayer(item.name) * 60_000),
    })),
    [schedule.items, settings?.prayerOffsetEnabled, settings?.prayerOffsets],
  );
  return { ...schedule, items };
}

function visibleCity(city?: string | null) {
  const value = city?.trim();
  return value && value.toLowerCase() !== 'current location' ? value : '';
}
function shortTimeZoneName(timeZone: string, date: Date) {
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone, timeZoneName: 'short' })
      .formatToParts(date)
      .find((part) => part.type === 'timeZoneName')?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}
function countdownClock(date: Date, now: Date) {
  const seconds = Math.max(0, Math.floor((date.getTime() - now.getTime()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
function timeUntilPrayer(date: Date, now: Date) {
  const totalMinutes = Math.max(0, Math.ceil((date.getTime() - now.getTime()) / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return totalMinutes > 0 ? `${totalMinutes} min` : 'now';
}
function asHex(color?: RgbColor) {
  if (!color) return '#78968a';
  return `#${[color.r, color.g, color.b].map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join('')}`;
}
const defaultPersonalColor: RgbColor = { r: 220, g: 166, b: 117 };
function personalColorKey(id: string) {
  return `personal_${id}`;
}
function insideWindow(start: Date, end: Date, now = new Date()) {
  const day = 24 * 60 * 60 * 1000;
  let s = start.getTime(), e = end.getTime(), t = now.getTime();
  if (e <= s) {
    if (t < e) s -= day;
    else e += day;
  }
  return t >= s && t <= e;
}
function getWindowRange(window: AthkarWindow, schedule: ScheduleItem[]) {
  const timezone = schedule[0]?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (window.mode === 'clock') {
    const clockTimeZone = window.timeZone || timezone;
    return {
      start: wallTimeToDate(window.startTime, clockTimeZone),
      end: wallTimeToDate(window.endTime, clockTimeZone),
    };
  }
  const anchorTime = (name: string, offset: number) => {
    const base = schedule.find((entry) => entry.name === name)?.time;
    if (!base) return null;
    return new Date(base.getTime() + offset * 60000);
  };
  return {
    start: anchorTime(window.startAnchor, window.startOffset) ?? wallTimeToDate(window.startTime, timezone),
    end: anchorTime(window.endAnchor, window.endOffset) ?? wallTimeToDate(window.endTime, timezone),
  };
}
function isAthkarWindowActive(window: AthkarWindow, schedule: ScheduleItem[], now: Date) {
  const range = getWindowRange(window, schedule);
  return insideWindow(range.start, range.end, now);
}
function isEarlyCompletion(
  item: string,
  category: 'prayer' | 'athkar' | 'personal',
  settings: LampSettings | undefined,
  schedule: ScheduleItem[],
  now: Date,
) {
  if (!settings || category === 'personal') return false;
  const thirtyMinutes = 30 * 60 * 1000;
  const day = 24 * 60 * 60 * 1000;
  if (category === 'prayer') {
    const prayerTime = schedule.find((entry) => entry.name === item)?.time;
    if (!prayerTime) return false;
    let start = prayerTime.getTime();
    if (start > now.getTime()) start -= day;
    const elapsed = now.getTime() - start;
    return elapsed >= 0 && elapsed <= thirtyMinutes;
  }
  const window = item.toLowerCase().startsWith('morning') ? settings.morningWindow : settings.eveningWindow;
  const range = getWindowRange(window, schedule);
  let start = range.start.getTime();
  const end = range.end.getTime();
  const current = now.getTime();
  if (end <= start && current < end) start -= day;
  const elapsed = current - start;
  return elapsed >= 0 && elapsed <= thirtyMinutes;
}
const weekDays = [
  { value: 0, label: 'Sun' },
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
];
function personalOccurrenceKey(notification: PersonalNotification, date: Date): string | undefined {
  const minuteParts = new Intl.DateTimeFormat('en-US', {
    timeZone: notification.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const minute = Number(minuteParts.find((part) => part.type === 'hour')?.value ?? 0) * 60
    + Number(minuteParts.find((part) => part.type === 'minute')?.value ?? 0);
  const weekday = (value: Date) => {
    const short = new Intl.DateTimeFormat('en-US', { timeZone: notification.timeZone, weekday: 'short' }).format(value);
    return weekDays.find((day) => day.label === short)?.value ?? -1;
  };
  const localDateKey = (value: Date) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: notification.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(value);
    return `${parts.find((part) => part.type === 'year')?.value}-${parts.find((part) => part.type === 'month')?.value}-${parts.find((part) => part.type === 'day')?.value}`;
  };
  const [startHour, startMinute] = notification.startTime.split(':').map(Number);
  const [endHour, endMinute] = notification.endTime.split(':').map(Number);
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  if (start === end) return undefined;
  const today = weekday(date);
  const yesterdayDate = new Date(date.getTime() - 24 * 60 * 60 * 1000);
  const yesterday = weekday(yesterdayDate);
  if (start < end) {
    return notification.daysOfWeek.includes(today) && minute >= start && minute < end
      ? localDateKey(date)
      : undefined;
  }
  if (notification.daysOfWeek.includes(today) && minute >= start) return localDateKey(date);
  if (notification.daysOfWeek.includes(yesterday) && minute < end) return localDateKey(yesterdayDate);
  return undefined;
}
type ReminderChoice = { item: string; category: 'prayer' | 'athkar' | 'personal'; supersedesAthkar?: boolean };
function selectActiveReminderChoices(reminders: ReminderChoice[]) {
  const selected = reminders.filter((reminder) => reminder.category !== 'personal').slice(0, 2);
  for (const personal of reminders.filter((reminder) => reminder.category === 'personal')) {
    if (personal.supersedesAthkar) {
      for (let index = selected.length - 1; index >= 0; index -= 1) {
        if (selected[index].category === 'athkar') selected.splice(index, 1);
      }
    }
    if (selected.length < 2 && !selected.some((reminder) => reminder.item === personal.item)) selected.push(personal);
  }
  return selected;
}
function activePrayerName(schedule: ScheduleItem[], now: Date) {
  const prayers = schedule.filter((item) => prayerNames.includes(item.name)).sort((a, b) => a.time.getTime() - b.time.getTime());
  const current = [...prayers].reverse().find((item) => item.time <= now);
  if (!current) return prayers.length ? 'Isha' : null;
  if (current.name === 'Fajr') {
    const sunrise = schedule.find((item) => item.name === 'Sunrise');
    return sunrise && now < sunrise.time ? 'Fajr' : null;
  }
  return current.name;
}
function prayerWindowEnd(name: string, schedule: ScheduleItem[], now: Date) {
  const prayers = schedule.filter((item) => prayerNames.includes(item.name)).sort((a, b) => a.time.getTime() - b.time.getTime());
  if (name === 'Fajr') return schedule.find((item) => item.name === 'Sunrise')?.time;
  if (name === 'Isha') {
    const fajr = prayers.find((item) => item.name === 'Fajr')?.time;
    if (!fajr) return undefined;
    return fajr > now ? fajr : new Date(fajr.getTime() + 24 * 60 * 60 * 1000);
  }
  const index = prayerNames.indexOf(name);
  const nextName = prayerNames[index + 1];
  return prayers.find((item) => item.name === nextName)?.time;
}
function athkarWindowEnd(window: AthkarWindow, schedule: ScheduleItem[], now: Date) {
  const { start, end } = getWindowRange(window, schedule);
  const day = 24 * 60 * 60 * 1000;
  let startMs = start.getTime(), endMs = end.getTime();
  if (endMs <= startMs) {
    if (now.getTime() < endMs) startMs -= day;
    else endMs += day;
  }
  return endMs >= now.getTime() && now.getTime() >= startMs ? new Date(endMs) : undefined;
}

function Header() {
  return <header className="topbar">
    <Link href="/" className="brand" aria-label="mishkah home" data-testid="link-brand-home">
      <img src={`${import.meta.env.BASE_URL}mishkah-mark.png`} alt="" className="brand-mark-img" />
      <span>mishkah</span>
    </Link>
  </header>;
}

function Layout({ children, narrow = false }: { children: ReactNode; narrow?: boolean }) {
  return <div className="shell"><Header /><main className={`content ${narrow ? 'narrow' : ''}`}>{children}</main></div>;
}

function LoadingPage() {
  return <Layout><div className="eyebrow">mishkah companion</div><div className="skeleton" style={{ height: 42, width: 260, marginTop: 14 }} /><div className="panel" style={{ padding: 24, marginTop: 28 }}><div className="skeleton" style={{ height: 120 }} /></div></Layout>;
}

function ErrorNotice({ message, retry }: { message: string; retry: () => void }) {
  return <div className="panel" style={{ padding: 20, marginTop: 20 }} data-testid="status-error-notice"><div className="label">A moment of quiet</div><p className="subtle">{message}</p><button className="btn btn-small" onClick={retry} data-testid="button-retry">Try again</button></div>;
}

function Toast({ text, onClose }: { text: string; onClose: () => void }) {
  useEffect(() => { const timer = window.setTimeout(onClose, 3200); return () => window.clearTimeout(timer); }, [text, onClose]);
  return <div role="status" className="toast" data-testid="status-toast">{text}</div>;
}

function useToastMessage() {
  const [toast, setToast] = useState('');
  const showToast = useCallback((text: string) => setToast(text), []);
  const node = toast ? <Toast text={toast} onClose={() => setToast('')} /> : null;
  return { showToast, node };
}

function RelativeTimeField({ label, anchor, offset, anchors, onChange, disabled, testId }: {
  label: string;
  anchor: AthkarWindow['startAnchor'];
  offset: number;
  anchors: AthkarWindow['startAnchor'][];
  onChange: (anchor: AthkarWindow['startAnchor'], offset: number) => void;
  disabled: boolean;
  testId: string;
}) {
  const initialUnit = Math.abs(offset) > 60 ? 'hours' : 'minutes';
  const [unit, setUnit] = useState<'minutes' | 'hours'>(initialUnit);
  const [amount, setAmount] = useState(() => String(
    initialUnit === 'hours' ? Number((Math.abs(offset) / 60).toFixed(2)) : Math.abs(offset),
  ));
  const [amountFocused, setAmountFocused] = useState(false);
  const direction = offset < 0 ? 'before' : 'after';

  useEffect(() => {
    if (amountFocused) return;
    const nextUnit = Math.abs(offset) > 60 ? 'hours' : 'minutes';
    setUnit(nextUnit);
    setAmount(String(nextUnit === 'hours' ? Number((Math.abs(offset) / 60).toFixed(2)) : Math.abs(offset)));
  }, [amountFocused, offset]);

  const currentMinutes = () => {
    const value = Number(amount);
    if (!Number.isFinite(value) || amount === '') return 0;
    return Math.max(0, Math.min(720, Math.round(value * (unit === 'hours' ? 60 : 1))));
  };

  const updateAmount = (raw: string) => {
    setAmount(raw);
    if (raw === '') return;
    const value = Number(raw);
    if (!Number.isFinite(value)) return;
    const max = unit === 'hours' ? 12 : 720;
    const clamped = Math.max(0, Math.min(max, value));
    if (clamped !== value) setAmount(String(clamped));
    const minutes = Math.round(clamped * (unit === 'hours' ? 60 : 1));
    onChange(anchor, direction === 'before' ? -minutes : minutes);
  };

  const changeUnit = (nextUnit: 'minutes' | 'hours') => {
    if (nextUnit === 'minutes' && Math.abs(offset) > 60) return;
    const minutes = currentMinutes();
    setUnit(nextUnit);
    setAmount(String(nextUnit === 'hours' ? Number((minutes / 60).toFixed(2)) : minutes));
  };

  return <div className="relative-time-group">
    <span className="relative-time-label">{label}</span>
    <div className="relative-time-entry">
      <input
        className="input relative-time-amount"
        type="number"
        min={0}
        max={unit === 'hours' ? 12 : 720}
        step={unit === 'hours' ? 0.01 : 1}
        value={amount}
        disabled={disabled}
        aria-label={`${label} offset amount`}
        onFocus={() => setAmountFocused(true)}
        onChange={(event) => updateAmount(event.target.value)}
        onBlur={() => setAmountFocused(false)}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
        data-testid={`input-${testId}-amount`}
      />
      <select
        className="select relative-time-unit"
        value={unit}
        disabled={disabled}
        aria-label={`${label} offset unit`}
        onChange={(event) => changeUnit(event.target.value as 'minutes' | 'hours')}
        data-testid={`select-${testId}-unit`}
      >
        <option value="minutes">minutes</option>
        <option value="hours">hours</option>
      </select>
      <select
        className="select relative-time-direction"
        value={direction}
        disabled={disabled}
        aria-label={`${label} relative direction`}
        onChange={(event) => {
          const minutes = currentMinutes();
          onChange(anchor, event.target.value === 'before' ? -minutes : minutes);
        }}
        data-testid={`select-${testId}-direction`}
      >
        <option value="before">before</option>
        <option value="after">after</option>
      </select>
      <select
        className="select relative-time-anchor"
        value={anchor}
        disabled={disabled}
        aria-label={`${label} prayer time`}
        onChange={(event) => onChange(event.target.value as AthkarWindow['startAnchor'], offset)}
        data-testid={`select-${testId}-anchor`}
      >
        {anchors.map((item) => <option key={item} value={item}>{item}</option>)}
      </select>
    </div>
  </div>;
}

function WindowFields({ name, value, onChange, timeZone, disabled = false }: {
  name: string;
  value: AthkarWindow;
  onChange: (next: AthkarWindow) => void;
  timeZone: string;
  disabled?: boolean;
}) {
  const anchors: AthkarWindow['startAnchor'][] = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
  const key = name.toLowerCase().replaceAll(' ', '-');
  const usesClockTime = value.mode === 'clock';
  return <div className="window-subcard">
    <div className="window-subcard-head">
      <div className="label">{name}</div>
      <div className="window-clock-toggle">
        <span className="subtle">{usesClockTime ? `Clock · ${shortTimeZoneName(timeZone, new Date())}` : 'Clock times'}</span>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={usesClockTime}
          aria-label={`Use clock times for ${name}`}
          disabled={disabled}
          onClick={() => onChange({ ...value, mode: usesClockTime ? 'anchors' : 'clock', timeZone: usesClockTime ? value.timeZone : timeZone })}
          data-testid={`switch-${key}-clock-time`}
        >
          <span />
        </button>
      </div>
    </div>
    {usesClockTime ? <div className="athkar-clock-fields">
      <label className="subtle athkar-clock-field">
        Starts
        <input
          className="input"
          type="time"
          value={value.startTime}
          disabled={disabled}
          onChange={(event) => { if (event.target.value) onChange({ ...value, mode: 'clock', startTime: event.target.value }); }}
          aria-label={`${name} starts at`}
          data-testid={`input-${key}-start-clock`}
        />
      </label>
      <label className="subtle athkar-clock-field">
        Ends
        <input
          className="input"
          type="time"
          value={value.endTime}
          disabled={disabled}
          onChange={(event) => { if (event.target.value) onChange({ ...value, mode: 'clock', endTime: event.target.value }); }}
          aria-label={`${name} ends at`}
          data-testid={`input-${key}-end-clock`}
        />
      </label>
    </div> : <div className="relative-time-fields">
      <RelativeTimeField
        label="Starts"
        anchor={value.startAnchor}
        offset={value.startOffset}
        anchors={anchors}
        disabled={disabled}
        testId={`${key}-start`}
        onChange={(startAnchor, startOffset) => onChange({ ...value, mode: 'anchors', startAnchor, startOffset })}
      />
      <RelativeTimeField
        label="Ends"
        anchor={value.endAnchor}
        offset={value.endOffset}
        anchors={anchors}
        disabled={disabled}
        testId={`${key}-end`}
        onChange={(endAnchor, endOffset) => onChange({ ...value, mode: 'anchors', endAnchor, endOffset })}
      />
    </div>}
  </div>;
}

function ToggleRow({ title, detail, checked, onChange, testId }: { title: string; detail: string; checked: boolean; onChange: (checked: boolean) => void; testId: string }) {
  return <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '12px 0', borderBottom: '1px solid hsl(var(--border))' }}>
    <div><div className="label">{title}</div><div className="subtle" style={{ fontSize: 11, marginTop: 2 }}>{detail}</div></div>
    <button type="button" className="switch" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} aria-label={title} data-testid={testId}><span /></button>
  </div>;
}

function PersonalNotificationEditor({ value, disabled, onSave, onRemove }: {
  value: PersonalNotification;
  disabled: boolean;
  onSave: (next: PersonalNotification) => void;
  onRemove: () => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const selectedDays = weekDays.filter((day) => draft.daysOfWeek.includes(day.value)).map((day) => day.label).join(', ');
  const rangeValid = draft.startTime !== draft.endTime;
  return <details className="personal-notification" data-testid={`row-personal-notification-${value.id}`}>
    <summary data-testid={`toggle-personal-notification-${value.id}`}>
      <span className="personal-notification-summary">
        <span className="label">{value.name}</span>
        <span className="subtle">{selectedDays || 'No days'} · {value.startTime}–{value.endTime} · {shortTimeZoneName(value.timeZone, new Date())}</span>
      </span>
      <ChevronDown size={14} aria-hidden="true" />
    </summary>
    <div className="personal-notification-fields">
      <label className="subtle personal-notification-name">
        Name
        <input
          className="input"
          value={draft.name}
          maxLength={60}
          disabled={disabled}
          onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          data-testid={`input-personal-name-${value.id}`}
        />
      </label>
      <div className="personal-notification-times">
        <label className="subtle">
          Starts
          <input className="input" type="time" value={draft.startTime} disabled={disabled} onChange={(event) => event.target.value && setDraft((current) => ({ ...current, startTime: event.target.value }))} data-testid={`input-personal-start-${value.id}`} />
        </label>
        <label className="subtle">
          Ends
          <input className="input" type="time" value={draft.endTime} disabled={disabled} onChange={(event) => event.target.value && setDraft((current) => ({ ...current, endTime: event.target.value }))} data-testid={`input-personal-end-${value.id}`} />
        </label>
      </div>
      <div>
        <div className="subtle personal-days-label">Days · range starts on selected days</div>
        <div className="personal-days">
          {weekDays.map((day) => {
            const selected = draft.daysOfWeek.includes(day.value);
            return <button
              type="button"
              key={day.value}
              className={`personal-day ${selected ? 'is-selected' : ''}`}
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => setDraft((current) => ({
                ...current,
                daysOfWeek: selected
                  ? current.daysOfWeek.filter((value) => value !== day.value)
                  : [...current.daysOfWeek, day.value].sort((left, right) => left - right),
              }))}
              data-testid={`button-personal-day-${value.id}-${day.value}`}
            >{day.label}</button>;
          })}
        </div>
      </div>
      <div className="personal-notification-override">
        <div>
          <div className="label">Can supersede Athkar reminders</div>
          <div className="subtle">Makes room for this reminder when both lamp rings are occupied.</div>
        </div>
        <button type="button" className="switch" role="switch" aria-checked={draft.supersedesAthkar} aria-label={`Allow ${draft.name} to supersede Athkar reminders`} disabled={disabled} onClick={() => setDraft((current) => ({ ...current, supersedesAthkar: !current.supersedesAthkar }))} data-testid={`switch-personal-supersede-${value.id}`}><span /></button>
      </div>
      {(!rangeValid || !draft.daysOfWeek.length || !draft.name.trim()) && <p className="subtle personal-notification-error" role="alert">
        Add a name, at least one day, and different start and end times.
      </p>}
      <div className="personal-notification-actions">
        <button type="button" className="btn btn-quiet btn-small" onClick={onRemove} disabled={disabled} data-testid={`button-remove-personal-${value.id}`}><Trash2 size={13} />Remove</button>
        <button type="button" className="btn btn-small" onClick={() => onSave(draft)} disabled={disabled || !rangeValid || !draft.daysOfWeek.length || !draft.name.trim()} data-testid={`button-save-personal-${value.id}`}>Save changes</button>
      </div>
    </div>
  </details>;
}

function Home() {
  const client = useQueryClient();
  const { lampId, connectLamp } = useLampScope();
  const selectedLamp = lampId ?? 'lamp_01';
  const [now, setNow] = useState(new Date());
  const todayKey = now.toDateString();
  const todayRange = useMemo(() => {
    const from = new Date(now);
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - 1);
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    to.setHours(23, 59, 59, 999);
    return { lamp: selectedLamp, from: from.toISOString(), to: to.toISOString() };
  }, [selectedLamp, todayKey]);
  const settingsQuery = useGetLampSettings({ lamp: selectedLamp }, { query: { queryKey: getGetLampSettingsQueryKey({ lamp: selectedLamp }), retry: 1 } });
  const historyQuery = useGetLampHistory(todayRange, { query: { queryKey: getGetLampHistoryQueryKey(todayRange), retry: 1, refetchInterval: 15000 } });
  const save = useSaveLampSettings();
  const createEntry = useCreateLampHistoryEntry();
  const undoEntry = useUndoLampHistoryEntry();
  const schedule = usePrayerSchedule(settingsQuery.data);
  const { showToast, node } = useToastMessage();

  const [activePreset, setActivePreset] = useState(0);

  // Prayer schedule drawer state inside Prayer times card
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [places, setPlaces] = useState<CityPlace[]>([]);
  const [placeLoading, setPlaceLoading] = useState(false);
  const [personalNameDraft, setPersonalNameDraft] = useState('');
  const [personalStartDraft, setPersonalStartDraft] = useState('20:00');
  const [personalEndDraft, setPersonalEndDraft] = useState('20:30');
  const [personalDaysDraft, setPersonalDaysDraft] = useState<number[]>([]);
  const [personalSupersedesDraft, setPersonalSupersedesDraft] = useState(false);
  const [prayerOffsetDraft, setPrayerOffsetDraft] = useState<Record<PrayerOffsetName, string>>({
    Fajr: '0', Dhuhr: '0', Asr: '0', Maghrib: '0', Isha: '0',
  });
  const [prayerOffsetInputFocused, setPrayerOffsetInputFocused] = useState<PrayerOffsetName | null>(null);

  // Light pill selection & inline RGB editor state inside Lamp status card
  const [selectedLight, setSelectedLight] = useState<SelectedLight | null>(null);
  const [editingColor, setEditingColor] = useState<RgbColor>({ r: 210, g: 235, b: 255 });
  const [editingPresetName, setEditingPresetName] = useState('');
  const [demoColors, setDemoColors] = useState<{ ring1: RgbColor; ring2: RgbColor }>({
    ring1: { r: 255, g: 175, b: 40 },
    ring2: { r: 50, g: 190, b: 220 },
  });
  const [sameDemoColor, setSameDemoColor] = useState(false);

  // Athkar windows draft state
  const [morningDraft, setMorningDraft] = useState<AthkarWindow | null>(null);
  const [eveningDraft, setEveningDraft] = useState<AthkarWindow | null>(null);
  const [windowsDirty, setWindowsDirty] = useState(false);
  const lastWindowSaveAttempt = useRef<string | null>(null);

  // Switch lamp ID state
  const [nextLampId, setNextLampId] = useState(selectedLamp);

  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    setNextLampId(selectedLamp);
    setSelectedLight(null);
    setWindowsDirty(false);
    lastWindowSaveAttempt.current = null;
    setPersonalNameDraft('');
    setPersonalDaysDraft([]);
    setPersonalSupersedesDraft(false);
  }, [selectedLamp]);

  const data = settingsQuery.data;
  const lightDemoActive = Boolean(data?.demoMode);
  const personalNotifications = data?.personalNotifications ?? [];
  const locationName = visibleCity(data?.city);
  const athkarClockTimeZone = data?.timezone
    ?? schedule.items[0]?.timezone
    ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  useEffect(() => {
    if (!data) return;
    if (!windowsDirty) {
      setMorningDraft(data.morningWindow);
      setEveningDraft(data.eveningWindow);
    }
    if (data.latitude == null) {
      setScheduleOpen(true);
    }
  }, [data, windowsDirty]);

  useEffect(() => {
    if (!data) return;
    setDemoColors({
      ring1: { ...data.demoBottom },
      ring2: { ...data.demoTop },
    });
  }, [data?.id, data?.demoBottom.r, data?.demoBottom.g, data?.demoBottom.b, data?.demoTop.r, data?.demoTop.g, data?.demoTop.b]);

  useEffect(() => {
    if (data && !prayerOffsetInputFocused) {
      setPrayerOffsetDraft(Object.fromEntries(
        prayerNames.map((name) => [name, String(data.prayerOffsets[name as PrayerOffsetName])]),
      ) as Record<PrayerOffsetName, string>);
    }
  }, [data?.prayerOffsets, prayerOffsetInputFocused]);

  const persistSettings = useCallback((next: LampSettingsInput, toastMessage?: string) => {
    save.mutate({ data: next, params: { lamp: selectedLamp } }, {
      onSuccess: (result: LampSettings) => {
        client.setQueryData(getGetLampSettingsQueryKey({ lamp: selectedLamp }), result);
        client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) });
        if (toastMessage) showToast(toastMessage);
      },
      onError: () => showToast('Could not save settings. Please try again.'),
    });
  }, [client, save, selectedLamp, showToast]);

  const commitPrayerOffset = (name: PrayerOffsetName) => {
    if (!data) return;
    const raw = prayerOffsetDraft[name].trim();
    const value = Number(raw);
    if (!/^-?\d+$/.test(raw) || !Number.isInteger(value) || value < -720 || value > 720) {
      setPrayerOffsetDraft((draft) => ({ ...draft, [name]: String(data.prayerOffsets[name]) }));
      setPrayerOffsetInputFocused(null);
      showToast('Use a whole-minute offset from −720 to 720.');
      return;
    }
    setPrayerOffsetInputFocused(null);
    if (value === data.prayerOffsets[name]) return;
    persistSettings({
      ...toSettingsInput(data),
      prayerOffsets: { ...data.prayerOffsets, [name]: value },
    }, `${name} time offset updated`);
  };

  const togglePrayerOffset = (enabled: boolean) => {
    if (!data) return;
    persistSettings({
      ...toSettingsInput(data),
      prayerOffsetEnabled: enabled,
    }, enabled ? 'Prayer time offset enabled' : 'Prayer time offset disabled');
  };

  const prayerItems = schedule.items;
  const prayerNotifsOn = data?.prayerNotificationsEnabled ?? true;
  const athkarNotifsOn = data?.athkarNotificationsEnabled ?? true;
  const windowsDraftSignature = JSON.stringify([morningDraft, eveningDraft]);
  const windowsSavedSignature = data ? JSON.stringify([data.morningWindow, data.eveningWindow]) : '';

  useEffect(() => {
    if (!data || !morningDraft || !eveningDraft || !windowsDirty) return;
    if (windowsDraftSignature === windowsSavedSignature) {
      lastWindowSaveAttempt.current = null;
      setWindowsDirty(false);
      return;
    }
    if (save.isPending || lastWindowSaveAttempt.current === windowsDraftSignature) return;
    const timer = window.setTimeout(() => {
      lastWindowSaveAttempt.current = windowsDraftSignature;
      persistSettings({
        ...toSettingsInput(data),
        morningWindow: morningDraft,
        eveningWindow: eveningDraft,
      });
    }, 550);
    return () => window.clearTimeout(timer);
  }, [data, morningDraft, eveningDraft, windowsDirty, windowsDraftSignature, windowsSavedSignature, save.isPending, persistSettings]);

  const nextPrayer = prayerItems.find((p) => prayerNames.includes(p.name) && p.time > now)
    ?? (() => {
      const fajr = prayerItems.find((p) => p.name === 'Fajr');
      return fajr ? { ...fajr, time: new Date(fajr.time.getTime() + 24 * 60 * 60 * 1000) } : undefined;
    })();
  const activeAthkar = data && athkarNotifsOn ? [
    ...(isAthkarWindowActive(data.morningWindow, prayerItems, now) ? [{ item: 'Morning athkar', category: 'athkar' as const }] : []),
    ...(isAthkarWindowActive(data.eveningWindow, prayerItems, now) ? [{ item: 'Evening athkar', category: 'athkar' as const }] : []),
  ] : [];
  const recentHistoryEntries = historyQuery.data ?? [];
  const completedToday = recentHistoryEntries.filter((entry) => new Date(entry.completedAt).toDateString() === now.toDateString());
  const activePrayer = prayerNotifsOn ? activePrayerName(prayerItems, now) : null;
  const activePrayerTime = activePrayer ? prayerItems.find((item) => item.name === activePrayer)?.time : undefined;
  const personalReminderChoices: ReminderChoice[] = data ? data.personalNotifications.flatMap((notification) => {
    const occurrenceKey = personalOccurrenceKey(notification, now);
    if (!occurrenceKey) return [];
    const alreadyLogged = recentHistoryEntries.some((entry) =>
      entry.category === 'personal'
      && entry.item === notification.name
      && personalOccurrenceKey(notification, new Date(entry.completedAt)) === occurrenceKey,
    );
    return alreadyLogged ? [] : [{ item: notification.name, category: 'personal', supersedesAthkar: notification.supersedesAthkar }];
  }) : [];
  const uncompletedReminders: ReminderChoice[] = [
    ...(activePrayer ? [{ item: activePrayer, category: 'prayer' as const }] : []),
    ...activeAthkar,
    ...personalReminderChoices,
  ].filter((entry) => entry.category === 'personal'
    || !completedToday.some((done) => done.category === entry.category && done.item === entry.item));
  const activeChoices = selectActiveReminderChoices(uncompletedReminders);
  const primaryActive = activeChoices[0];
  const currentReminder = primaryActive?.item ?? null;
  const secondaryReminders = activeChoices.slice(1);
  const athkarSuperseded = activeChoices.some((entry) => entry.category === 'personal' && entry.supersedesAthkar);
  const eveningAthkarEnd = data && !athkarSuperseded && activeAthkar.some((entry) => entry.item === 'Evening athkar')
    ? athkarWindowEnd(data.eveningWindow, prayerItems, now)
    : undefined;
  const activeAthkarWindow = primaryActive?.category === 'athkar'
    ? primaryActive.item.toLowerCase().startsWith('morning')
      ? data?.morningWindow
      : data?.eveningWindow
    : undefined;
  const countdownTarget = primaryActive
    ? primaryActive.category === 'prayer'
      ? prayerWindowEnd(primaryActive.item, prayerItems, now)
      : activeAthkarWindow
        ? athkarWindowEnd(activeAthkarWindow, prayerItems, now)
        : undefined
    : nextPrayer?.time;
  const countdownLabel = primaryActive?.item ?? nextPrayer?.name;

  useEffect(() => {
    if (!data?.countdownEnabled || !countdownTarget || !countdownLabel || !('Notification' in window) || Notification.permission !== 'granted') return;
    let cancelled = false;
    const update = async () => {
      try {
        const registration = await navigator.serviceWorker.ready;
        if (cancelled) return;
        await registration.showNotification('mishkah', {
          body: `${countdownClock(countdownTarget, new Date())} left for ${countdownLabel}`,
          tag: 'quiet-lamp-countdown',
          silent: true,
        });
      } catch { /* Keep the on-screen countdown if system notifications are unavailable. */ }
    };
    void update();
    const interval = window.setInterval(() => void update(), 60_000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, [data?.countdownEnabled, countdownLabel, countdownTarget?.getTime()]);

  const invalidateHistory = () => {
    client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey() });
    client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) });
  };
  const completeItem = (item: string, category: ReminderChoice['category']) => {
    const completedAt = new Date();
    const earlyCompletion = isEarlyCompletion(item, category, data, prayerItems, completedAt);
    createEntry.mutate({ data: { item, category, source: 'App', earlyCompletion, completedAt: completedAt.toISOString() }, params: { lamp: selectedLamp } }, {
      onSuccess: (saved) => {
        invalidateHistory();
        showToast(saved.earlyCompletion ? `🎉 ${item} marked complete — within 30 minutes!` : `${item} marked complete`);
      },
      onError: () => showToast('Could not save this completion. Try again.'),
    });
  };
  const undoHistory = (entry: LampHistoryEntry) => {
    undoEntry.mutate({ data: { id: entry.id }, params: { lamp: selectedLamp } }, {
      onSuccess: () => { invalidateHistory(); showToast(`${entry.item} completion undone`); },
      onError: () => showToast('Could not undo this completion.'),
    });
  };

  if (settingsQuery.isLoading) return <LoadingPage />;
  if (!data) return <Layout><div className="eyebrow">mishkah companion</div><h1 className="page-title">A softer way to keep time.</h1><ErrorNotice message="Your lamp settings could not be loaded." retry={() => settingsQuery.refetch()} /></Layout>;

  const presets = (data.normalPresets?.length ? data.normalPresets : defaultPresets).slice(0, 5);
  const safePresetIndex = Math.min(activePreset, presets.length - 1);
  const lightSchedules = data.lightSchedules ?? [];

  const addLightSchedule = () => {
    if (lightSchedules.length >= 12) return;
    const timeZone = data.timezone ?? schedule.items[0]?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
    const nextSchedule: LightSchedule = { startTime: '22:00', endTime: '07:00', presetIndex: safePresetIndex, timeZone };
    persistSettings({ ...toSettingsInput(data), lightSchedules: [...lightSchedules, nextSchedule] }, 'Light schedule added');
  };

  const updateLightSchedule = (index: number, update: Partial<LightSchedule>) => {
    const nextSchedules = lightSchedules.map((item, itemIndex) => itemIndex === index ? { ...item, ...update } : item);
    persistSettings({ ...toSettingsInput(data), lightSchedules: nextSchedules });
  };

  const removeLightSchedule = (index: number) => {
    const nextSchedules = lightSchedules.filter((_, itemIndex) => itemIndex !== index);
    persistSettings({ ...toSettingsInput(data), lightSchedules: nextSchedules }, 'Light schedule removed');
  };

  const addPersonalNotification = () => {
    const name = personalNameDraft.trim();
    if (!name || !personalDaysDraft.length || personalStartDraft === personalEndDraft) return;
    if (personalNotifications.length >= 12) return;
    if (personalNotifications.some((item) => item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      showToast('Use a unique name for each personal notification.');
      return;
    }
    const notification: PersonalNotification = {
      id: window.crypto.randomUUID(),
      name,
      startTime: personalStartDraft,
      endTime: personalEndDraft,
      daysOfWeek: [...personalDaysDraft].sort((left, right) => left - right),
      timeZone: data.timezone ?? schedule.items[0]?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
      supersedesAthkar: personalSupersedesDraft,
    };
    persistSettings({
      ...toSettingsInput(data),
      personalNotifications: [...personalNotifications, notification],
      colors: { ...data.colors, [personalColorKey(notification.id)]: defaultPersonalColor },
    }, 'Personal notification added');
    setPersonalNameDraft('');
    setPersonalDaysDraft([]);
    setPersonalSupersedesDraft(false);
  };

  const savePersonalNotification = (notification: PersonalNotification) => {
    const name = notification.name.trim();
    if (!name || notification.startTime === notification.endTime || !notification.daysOfWeek.length) return;
    if (personalNotifications.some((item) => item.id !== notification.id && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      showToast('Use a unique name for each personal notification.');
      return;
    }
    persistSettings({
      ...toSettingsInput(data),
      personalNotifications: personalNotifications.map((item) => item.id === notification.id ? { ...notification, name } : item),
    }, 'Personal notification updated');
  };

  const removePersonalNotification = (id: string) => {
    const colors = { ...data.colors };
    delete colors[personalColorKey(id)];
    if (selectedLight?.kind === 'color' && selectedLight.key === personalColorKey(id)) setSelectedLight(null);
    persistSettings({
      ...toSettingsInput(data),
      personalNotifications: personalNotifications.filter((item) => item.id !== id),
      colors,
    }, 'Personal notification removed');
  };

  const searchPlaces = async () => {
    if (search.trim().length < 2) { setPlaces([]); return; }
    setPlaceLoading(true);
    try {
      const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(search.trim())}&count=5&language=en&format=json`);
      if (!res.ok) throw new Error();
      const payload = await res.json();
      const results = (payload.results ?? []).map((p: any): CityPlace => ({
        name: p.name,
        latitude: p.latitude,
        longitude: p.longitude,
        country: p.country,
        countryCode: p.country_code,
        admin1: p.admin1,
      }));
      setPlaces(results);
      if (!results.length) showToast('No places found. Try another city.');
    } catch {
      showToast('Place search is unavailable. Try device location instead.');
    } finally {
      setPlaceLoading(false);
    }
  };

  const selectPlace = (place: CityPlace) => {
    setPlaces([]);
    setSearch('');
    persistSettings({
      ...toSettingsInput(data),
      city: selectedCityName(place),
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: null,
    }, `${selectedCityName(place)} selected`);
  };

  const locate = () => {
    if (!navigator.geolocation) { showToast('Location is not available in this browser.'); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        persistSettings({
          ...toSettingsInput(data),
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          city: null,
        }, 'Location updated');
      },
      () => showToast('Location permission was not granted.'),
      { enableHighAccuracy: false, timeout: 10000 },
    );
  };

  const selectColorButton = (selection: SelectedLight, color: RgbColor, presetName?: string) => {
    const sameSelection = selectedLight?.kind === 'color' && selection.kind === 'color' && selectedLight.key === selection.key
      || selectedLight?.kind === 'preset' && selection.kind === 'preset' && selectedLight.index === selection.index;
    if (sameSelection) {
      setSelectedLight(null);
      return;
    }
    setSelectedLight(selection);
    setEditingColor({ r: color.r, g: color.g, b: color.b });
    if (selection.kind === 'preset') {
      setActivePreset(selection.index);
      setEditingPresetName(presetName ?? presets[selection.index]?.name ?? `Mode ${selection.index + 1}`);
    }
  };

  const updateDemoColor = (ring: 'ring1' | 'ring2', color: RgbColor) => {
    setDemoColors((current) => ({ ...current, [ring]: color }));
  };

  const changeDemoChannel = (ring: 'ring1' | 'ring2', channel: 'r' | 'g' | 'b', value: number) => {
    setDemoColors((current) => ({
      ...current,
      [ring]: { ...current[ring], [channel]: value },
    }));
  };

  const pushDemoColor = (ring: 'ring1' | 'ring2') => {
    const sameColor = sameDemoColor ? demoColors.ring1 : undefined;
    const demoBottom = sameColor ?? (ring === 'ring1' ? demoColors.ring1 : data.demoBottom);
    const demoTop = sameColor ?? (ring === 'ring2' ? demoColors.ring2 : data.demoTop);
    persistSettings({
      ...toSettingsInput(data),
      demoMode: true,
      demoTop,
      demoBottom,
      previewRing: sameDemoColor ? 0 : ring === 'ring1' ? 1 : 2,
    }, sameDemoColor ? 'Color pushed to both rings' : `Color pushed to ${ring === 'ring1' ? 'Ring 1' : 'Ring 2'}`);
  };

  const endLightDemo = () => {
    persistSettings({
      ...toSettingsInput(data),
      demoMode: false,
      previewRing: 0,
    }, 'Light demo ended');
  };

  const saveSelectedColor = () => {
    if (!selectedLight) return;
    const base = toSettingsInput(data);
    if (selectedLight.kind === 'color') {
      persistSettings({
        ...base,
        colors: { ...base.colors, [selectedLight.key]: editingColor },
      }, `${selectedLight.label} color saved`);
    } else {
      const trimmed = editingPresetName.trim() || `Mode ${selectedLight.index + 1}`;
      const nextPresets = presets.map((preset, i) =>
        i === selectedLight.index ? { name: trimmed.slice(0, 40), ...editingColor } : preset,
      );
      persistSettings({
        ...base,
        normalPresets: nextPresets,
      }, `${trimmed} saved`);
    }
  };

  const addLightMode = () => {
    if (presets.length >= 5) return;
    const last = presets[presets.length - 1] ?? defaultPresets[0];
    const newPreset: NormalLampPreset = {
      name: `Mode ${presets.length + 1}`,
      r: last.r,
      g: last.g,
      b: last.b,
    };
    const nextPresets = [...presets, newPreset];
    const newIndex = nextPresets.length - 1;
    persistSettings({ ...toSettingsInput(data), normalPresets: nextPresets }, `${newPreset.name} added`);
    setActivePreset(newIndex);
    setSelectedLight({ kind: 'preset', index: newIndex });
    setEditingColor({ r: newPreset.r, g: newPreset.g, b: newPreset.b });
    setEditingPresetName(newPreset.name);
  };

  const removeSelectedPreset = () => {
    if (!selectedLight || selectedLight.kind !== 'preset' || presets.length <= 1) return;
    const removedName = presets[selectedLight.index]?.name ?? 'Light mode';
    const nextPresets = presets.filter((_, i) => i !== selectedLight.index);
    const nextSchedules = lightSchedules.map((item) => ({
      ...item,
      presetIndex: item.presetIndex === selectedLight.index
        ? Math.max(0, selectedLight.index - 1)
        : item.presetIndex > selectedLight.index ? item.presetIndex - 1 : item.presetIndex,
    }));
    setSelectedLight(null);
    setActivePreset(0);
    persistSettings({ ...toSettingsInput(data), normalPresets: nextPresets, lightSchedules: nextSchedules }, `${removedName} removed`);
  };

  const resetCalmingDefaults = () => {
    setSelectedLight(null);
    persistSettings({
      ...toSettingsInput(data),
      warningMinutes: 15,
      colors: { ...calmingColors },
      normalPresets: defaultPresets.map((p) => ({ ...p })),
      lightSchedules: lightSchedules.map((item) => ({
        ...item,
        presetIndex: Math.min(item.presetIndex, defaultPresets.length - 1),
      })),
    }, 'Calming defaults restored');
  };

  const changeCountdown = async (checked: boolean) => {
    if (checked && 'Notification' in window && Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') showToast('On-screen countdown is on. System notifications remain off.');
    }
    persistSettings({ ...toSettingsInput(data), countdownEnabled: checked }, checked ? 'Countdown enabled' : 'Countdown paused');
  };

  const activeCount = activeChoices.length;

  const selectedLabel = selectedLight
    ? selectedLight.kind === 'color'
      ? selectedLight.label
      : (editingPresetName.trim() || presets[selectedLight.index]?.name || 'Light mode')
    : null;
  const selectedPurpose = selectedLight
    ? selectedLight.kind === 'color'
      ? selectedLight.purpose
      : 'Light mode'
    : null;

  const programmedReminderColor = primaryActive?.category === 'personal'
    ? data.colors[personalColorKey(data.personalNotifications.find((item) => item.name === primaryActive.item)?.id ?? '')]
    : primaryActive?.category === 'prayer'
      ? data.colors[primaryActive.item]
      : primaryActive?.category === 'athkar'
        ? data.colors[primaryActive.item === 'Morning athkar' ? 'morningAthkar' : 'eveningAthkar']
        : undefined;
  const heroColor: RgbColor = lightDemoActive
    ? data.demoBottom
    : (programmedReminderColor ?? (selectedLight?.kind === 'preset' ? editingColor : presets[safePresetIndex]));
  const colorEditor = selectedLight && <div className="color-editor" data-testid="panel-color-editor">
    <div className="color-editor-head">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <span className="color-editor-swatch" style={{ background: asHex(editingColor) }} />
        <div style={{ minWidth: 0 }}>
          <div className="label" data-testid="text-editor-label">{selectedLabel}</div>
          <div className="subtle" style={{ fontSize: 10 }}>{selectedPurpose} · <span className="mono">{editingColor.r}, {editingColor.g}, {editingColor.b}</span></div>
        </div>
      </div>
      <button type="button" className="btn btn-quiet btn-small" style={{ padding: '0 6px', minHeight: 28 }} aria-label="Close color editor" onClick={() => setSelectedLight(null)} data-testid="button-close-color-editor">
        <X size={14} />
      </button>
    </div>

    {selectedLight.kind === 'preset' && <label className="subtle" style={{ display: 'block', fontSize: 11, marginBottom: 11 }}>
      Mode name
      <input
        className="input"
        style={{ minHeight: 36, marginTop: 4 }}
        maxLength={40}
        value={editingPresetName}
        onChange={(e) => setEditingPresetName(e.target.value)}
        data-testid="input-light-mode-name"
      />
    </label>}

    <div className="rgb-sliders">
      {(['r', 'g', 'b'] as const).map((channel) => <label key={channel} className="rgb-slider-row">
        <span>{channel.toUpperCase()}</span>
        <input
          type="range"
          min="0"
          max="255"
          value={editingColor[channel]}
          onChange={(e) => setEditingColor((current) => ({ ...current, [channel]: Number(e.target.value) }))}
          aria-label={`${selectedLabel} ${channel.toUpperCase()} value`}
          data-testid={`slider-rgb-${channel}`}
        />
        <output>{editingColor[channel]}</output>
      </label>)}
    </div>

    <div className="color-editor-actions">
      {selectedLight.kind === 'preset' && presets.length > 1 ? <button
        type="button"
        className="btn btn-quiet btn-small"
        onClick={removeSelectedPreset}
        disabled={save.isPending}
        data-testid="button-remove-light-mode"
      >
        <Trash2 size={13} />Remove
      </button> : <span />}
      <button
        type="button"
        className="btn btn-primary btn-small"
        onClick={saveSelectedColor}
        disabled={save.isPending}
        data-testid="button-save-color"
      >
        {save.isPending ? 'Saving…' : 'Save color'} <Check size={13} />
      </button>
    </div>
  </div>;

  return <Layout>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start' }}>
      <div>
        <div className="eyebrow">LIGHT UPON LIGHT</div>
        <h1 className="page-title">lamp settings</h1>
        <p className="subtle" style={{ marginTop: 8 }}>
          {new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(now)}
          {locationName ? ` · ${locationName}` : ''}
        </p>
      </div>
    </div>

    {schedule.error && <div className="subtle" role="status" style={{ marginTop: 14 }} data-testid="status-prayer-schedule-error">
      {schedule.error} <button className="btn btn-quiet btn-small" onClick={() => settingsQuery.refetch()} data-testid="button-retry-prayer-schedule">Retry</button>
    </div>}

    <section className="panel hero-panel" style={{ padding: '25px 28px', marginTop: 24 }}>
      <div>
        <div className="eyebrow">Current reminder</div>
        <div style={{ fontSize: 27, fontWeight: 600, letterSpacing: '-.055em', marginTop: 7 }} data-testid="text-current-reminder">
          {currentReminder ?? (data.latitude == null ? 'Set your location' : 'No active reminder')}
        </div>
        <div className="subtle" style={{ marginTop: 4 }} data-testid="text-current-reminder-detail">
          {activePrayer ? `Prayer began at ${formatClockTime(activePrayerTime, data.use24HourTime)}` : currentReminder ? 'Active now' : data.latitude == null ? 'Choose a location in Prayer times below.' : 'Your lamp is in a quiet moment.'}
        </div>
        {secondaryReminders.length > 0 && <div className="subtle hero-secondary-reminders" data-testid="text-secondary-reminders">
          Also active · {secondaryReminders.map((entry) => entry.item).join(' · ')}
        </div>}
        {eveningAthkarEnd && <div className="subtle hero-athkar-remaining" role="status" aria-live="polite" data-testid="status-evening-athkar-time-left">
          <Clock3 size={13} /> Evening athkar · {timeUntilPrayer(eveningAthkarEnd, now)} left in window
        </div>}
        <div className="hero-next-prayer" role="status" aria-live="polite" data-testid="status-next-prayer-countdown">
          <span className="eyebrow">Next prayer</span>
          {nextPrayer
            ? <span className="hero-next-prayer-value"><strong>{nextPrayer.name}</strong> in {timeUntilPrayer(nextPrayer.time, now)} <span className="hero-next-prayer-time">· {formatClockTime(nextPrayer.time, data.use24HourTime)}</span></span>
            : <span className="subtle">Set a location to calculate prayer times.</span>}
        </div>
        {lightDemoActive && <div className="preview-badge" data-testid="status-light-demo-active">
          <span className="light-pill-dot" style={{ background: asHex(heroColor) }} />
          Light demo active
        </div>}
      </div>
      <div className="lamp-ring pulse" aria-label="Lamp glow" data-testid="status-lamp-glow">
        <div className="lamp-core" style={{ background: asHex(heroColor) }} />
      </div>
    </section>

    <div className="dashboard-grid" style={{ marginTop: 16 }}>
      {/* Card 1: Prayer times + embedded Prayer schedule settings */}
      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-prayer-times">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginBottom: 12 }}>
          <div>
            <div className="eyebrow">PRAYER TIMES</div>
            <div className="subtle" style={{ fontSize: 11, marginTop: 2 }}>
              {locationName || (data.latitude != null ? 'Device location' : 'Location not set')} · {methodNames[data.calculationMethod] ?? `Method ${data.calculationMethod}`}
              {data.asrMethod === 1 ? ' · Hanafi' : ''}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={scheduleOpen}
            onClick={() => setScheduleOpen((open) => !open)}
            data-testid="button-toggle-prayer-schedule"
          >
            Prayer settings
            <ChevronDown size={14} style={{ transform: scheduleOpen ? 'rotate(180deg)' : undefined, transition: 'transform .18s ease' }} />
          </button>
        </div>

        {schedule.items.length ? schedule.items.filter((p) => prayerNames.includes(p.name)).map((p, i) => {
          const passed = p.time < now && i !== 0;
          const done = completedToday.some((entry) => entry.item === p.name && new Date(entry.completedAt).toDateString() === now.toDateString());
          return <div key={p.name} className="prayer-row" data-testid={`row-prayer-${p.name.toLowerCase()}`}>
            <span className="label" style={{ color: passed ? 'hsl(var(--muted-foreground))' : undefined }}>{p.name}</span>
            {done ? <span className="subtle" style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 11 }}><Check size={13} />Done</span> : <span />}
            <span className="mono" style={{ fontSize: 12 }}>{formatClockTime(p.time, data.use24HourTime)}</span>
          </div>;
        }) : schedule.error ? <p className="subtle">Prayer times are unavailable right now.</p> : <div className="location-empty"><p className="subtle">Set your location below to calculate prayer times.</p></div>}

        {scheduleOpen && <div className="schedule-drawer" data-testid="panel-prayer-schedule">
          <div className="eyebrow" style={{ marginBottom: 10 }}>Location & calculation</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'end' }}>
            <label className="subtle" style={{ fontSize: 11, flex: 1 }}>
              Find a city
              <input
                className="input"
                placeholder="Search city"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void searchPlaces(); } }}
                data-testid="input-city-search"
              />
            </label>
            <button type="button" className="btn btn-small" onClick={() => void searchPlaces()} disabled={placeLoading} data-testid="button-search-city">
              {placeLoading ? 'Searching' : 'Search'}
            </button>
          </div>
          {places.length > 0 && <div style={{ marginTop: 8, border: '1px solid hsl(var(--border))', borderRadius: 10, overflow: 'hidden' }}>
            {places.map((p, i) => <button
              type="button"
              key={`${p.name}-${i}`}
              className="btn btn-quiet"
              style={{ width: '100%', justifyContent: 'flex-start', borderRadius: 0, border: 0, borderBottom: '1px solid hsl(var(--border))' }}
              onClick={() => selectPlace(p)}
              data-testid={`button-place-${i}`}
            >
              {cityPlaceLabel(p)}
            </button>)}
          </div>}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, gap: 10 }}>
            <div>
              <div className="label">{locationName || (data.latitude != null ? 'Device location' : 'Location not set')}</div>
              <div className="subtle" style={{ fontSize: 10, marginTop: 2 }}>
                {data.latitude != null && data.longitude != null ? `${data.latitude.toFixed(3)}, ${data.longitude.toFixed(3)}` : 'Search a city or use device location'}
              </div>
            </div>
            <button type="button" className="btn btn-small" onClick={locate} data-testid="button-use-location">
              <LocateFixed size={13} />Use GPS location
            </button>
          </div>

          <div className="field-grid" style={{ marginTop: 13 }}>
            <label className="subtle" style={{ display: 'block', fontSize: 11 }}>
              Calculation method
              <select
                className="select"
                value={data.calculationMethod}
                onChange={(e) => persistSettings({ ...toSettingsInput(data), calculationMethod: Number(e.target.value) }, 'Calculation method updated')}
                data-testid="select-calculation-method"
              >
                {Object.entries(methodNames).map(([key, value]) => <option value={key} key={key}>{value}</option>)}
              </select>
            </label>
            <label className="subtle" style={{ display: 'block', fontSize: 11 }}>
              Asr calculation
              <select
                className="select"
                value={data.asrMethod}
                onChange={(e) => persistSettings({ ...toSettingsInput(data), asrMethod: Number(e.target.value) as 0 | 1 }, 'Asr calculation updated')}
                data-testid="select-asr-method"
              >
                <option value={0}>Shafi and others</option>
                <option value={1}>Hanafi</option>
              </select>
            </label>
            <label className="subtle" style={{ display: 'block', fontSize: 11 }}>
              High latitude adjustment
              <select
                className="select"
                value={data.latitudeAdjustmentMethod}
                onChange={(e) => persistSettings({ ...toSettingsInput(data), latitudeAdjustmentMethod: Number(e.target.value) as 1 | 2 | 3 }, 'High latitude adjustment updated')}
                data-testid="select-latitude-adjustment"
              >
                <option value={3}>Angle based</option>
                <option value={1}>Middle of the night</option>
                <option value={2}>One seventh</option>
              </select>
            </label>
          </div>
          <ToggleRow
            title="Apply prayer time offset"
            detail="Adjust each prayer and its linked Athkar anchors."
            checked={data.prayerOffsetEnabled}
            onChange={togglePrayerOffset}
            testId="switch-prayer-offset"
          />
          {data.prayerOffsetEnabled && <div className="prayer-offset-grid" data-testid="group-prayer-offsets">
            {prayerNames.map((name) => {
              const prayer = name as PrayerOffsetName;
              return <label className="prayer-offset-entry" key={prayer}>
                <span>
                  <span className="label">{prayer}</span>
                  <span className="subtle">Offset · minutes</span>
                </span>
                <input
                  className="input"
                  type="number"
                  min={-720}
                  max={720}
                  step={1}
                  value={prayerOffsetDraft[prayer]}
                  aria-label={`${prayer} time offset in minutes`}
                  onFocus={() => setPrayerOffsetInputFocused(prayer)}
                  onChange={(e) => setPrayerOffsetDraft((draft) => ({ ...draft, [prayer]: e.target.value }))}
                  onBlur={() => commitPrayerOffset(prayer)}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  data-testid={`input-prayer-offset-${prayer.toLowerCase()}`}
                />
              </label>;
            })}
          </div>}
        </div>}
      </section>

      {/* Card 2: Lamp status + all Light settings */}
      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-lamp-light">
        <div className="eyebrow">Color settings</div>

        <div className="rule" style={{ margin: '15px 0 4px' }} />

        {/* Group 1: Prayer lights */}
        <div className={`light-group ${prayerNotifsOn ? '' : 'light-group-faded'}`} data-testid="group-light-prayer">
          <div className="light-group-head">
            <span className="eyebrow">Prayer {!prayerNotifsOn ? '· Off' : ''}</span>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prayerNotifsOn}
              aria-label="Toggle prayer notifications"
              onClick={() => persistSettings({ ...toSettingsInput(data), prayerNotificationsEnabled: !prayerNotifsOn }, !prayerNotifsOn ? 'Prayer notifications on' : 'Prayer notifications off')}
              data-testid="switch-prayer-notifs"
            ><span /></button>
          </div>
          <div className="light-pills">
            {prayerNames.map((name) => {
              const color = data.colors[name] ?? calmingColors[name];
              const isSelected = selectedLight?.kind === 'color' && selectedLight.key === name;
              return <button
                type="button"
                key={name}
                className={`light-pill ${isSelected ? 'is-selected' : ''}`}
                onClick={() => selectColorButton({ kind: 'color', key: name, label: name, purpose: 'Prayer reminder' }, color)}
                data-testid={`button-light-${name.toLowerCase()}`}
              >
                <span className="light-pill-dot" style={{ background: asHex(isSelected ? editingColor : color) }} />
                {name}
              </button>;
            })}
          </div>
          {selectedLight?.kind === 'color' && prayerNames.includes(selectedLight.key) && colorEditor}
        </div>

        {/* Group 2: Athkar lights */}
        <div className={`light-group ${athkarNotifsOn ? '' : 'light-group-faded'}`} data-testid="group-light-athkar">
          <div className="light-group-head">
            <span className="eyebrow">Athkar {!athkarNotifsOn ? '· Off' : ''}</span>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={athkarNotifsOn}
              aria-label="Toggle athkar notifications"
              onClick={() => persistSettings({ ...toSettingsInput(data), athkarNotificationsEnabled: !athkarNotifsOn }, !athkarNotifsOn ? 'Athkar notifications on' : 'Athkar notifications off')}
              data-testid="switch-athkar-notifs"
            ><span /></button>
          </div>
          <div className="light-pills">
            {[
              { key: 'morningAthkar', label: 'Morning athkar' },
              { key: 'eveningAthkar', label: 'Evening athkar' },
            ].map(({ key, label }) => {
              const color = data.colors[key] ?? calmingColors[key];
              const isSelected = selectedLight?.kind === 'color' && selectedLight.key === key;
              return <button
                type="button"
                key={key}
                className={`light-pill ${isSelected ? 'is-selected' : ''}`}
                onClick={() => selectColorButton({ kind: 'color', key, label, purpose: 'Athkar reminder' }, color)}
                data-testid={`button-light-${key}`}
              >
                <span className="light-pill-dot" style={{ background: asHex(isSelected ? editingColor : color) }} />
                {label}
              </button>;
            })}
          </div>
          {selectedLight?.kind === 'color' && ['morningAthkar', 'eveningAthkar'].includes(selectedLight.key) && colorEditor}
        </div>

        {/* Group 3: Light mode presets (up to 5) */}
        <div className="light-group" data-testid="group-light-mode">
          <div className="light-group-head">
            <span className="eyebrow">Light mode</span>
            <span className="mono subtle" style={{ fontSize: 10 }}>{presets.length} / 5</span>
          </div>
          <div className="light-pills">
            {presets.map((preset, index) => {
              const isSelected = selectedLight?.kind === 'preset' && selectedLight.index === index;
              const isEditingThis = selectedLight?.kind === 'preset' && selectedLight.index === index;
              return <button
                type="button"
                key={`${index}-${preset.name}`}
                className={`light-pill ${isSelected ? 'is-selected' : ''}`}
                onClick={() => selectColorButton({ kind: 'preset', index }, preset, preset.name)}
                data-testid={`button-preset-${index + 1}`}
              >
                <span className="light-pill-dot" style={{ background: asHex(isEditingThis ? editingColor : preset) }} />
                {isEditingThis ? (editingPresetName || preset.name) : preset.name}
              </button>;
            })}
            {presets.length < 5 && <button
              type="button"
              className="light-pill light-pill-add"
              onClick={addLightMode}
              disabled={save.isPending}
              data-testid="button-add-light-mode"
            >
              <Plus size={13} />Add mode
            </button>}
          </div>
          {selectedLight?.kind === 'preset' && colorEditor}
        </div>

        {/* Group 4: Status lights */}
        <div className="light-group" data-testid="group-light-status">
          <div className="light-group-head">
            <span className="eyebrow">Status</span>
          </div>
          <div className="light-pills">
            {[
              { key: 'alert', label: 'Warning alert', purpose: 'Urgency alert light' },
              { key: 'done', label: 'Completed', purpose: 'Completion glow' },
            ].map(({ key, label, purpose }) => {
              const color = data.colors[key] ?? calmingColors[key];
              const isSelected = selectedLight?.kind === 'color' && selectedLight.key === key;
              return <button
                type="button"
                key={key}
                className={`light-pill ${isSelected ? 'is-selected' : ''}`}
                style={key === 'alert' && data.warningMinutes === 0 ? { opacity: 0.42 } : undefined}
                title={key === 'alert' && data.warningMinutes === 0 ? 'Urgency is off' : undefined}
                onClick={() => selectColorButton({ kind: 'color', key, label, purpose }, color)}
                data-testid={`button-light-${key}`}
              >
                <span className="light-pill-dot" style={{ background: asHex(isSelected ? editingColor : color) }} />
                {label}
              </button>;
            })}
          </div>
          {selectedLight?.kind === 'color' && ['alert', 'done'].includes(selectedLight.key) && colorEditor}
        </div>

        {personalNotifications.length > 0 && <div className="light-group" data-testid="group-light-personal-notifications">
          <div className="light-group-head">
            <span className="eyebrow">Personal notifications</span>
          </div>
          <div className="light-pills">
            {personalNotifications.map((notification) => {
              const key = personalColorKey(notification.id);
              const color = data.colors[key] ?? defaultPersonalColor;
              const isSelected = selectedLight?.kind === 'color' && selectedLight.key === key;
              return <button
                type="button"
                key={notification.id}
                className={`light-pill ${isSelected ? 'is-selected' : ''}`}
                onClick={() => selectColorButton({ kind: 'color', key, label: notification.name, purpose: 'Personal notification' }, color)}
                data-testid={`button-light-personal-${notification.id}`}
              >
                <span className="light-pill-dot" style={{ background: asHex(isSelected ? editingColor : color) }} />
                {notification.name}
              </button>;
            })}
          </div>
          {selectedLight?.kind === 'color' && personalNotifications.some((notification) => personalColorKey(notification.id) === selectedLight.key) && colorEditor}
        </div>}

        {/* Compact urgency & reset footer inside Lamp card */}
        <div className="rule" style={{ margin: '16px 0 12px' }} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <label className="subtle" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
            Urgency
            <select
              className="select"
              style={{ width: 'auto', minHeight: 32, fontSize: 11, padding: '0 10px' }}
              value={data.warningMinutes}
              onChange={(e) => persistSettings({ ...toSettingsInput(data), warningMinutes: Number(e.target.value) as LampSettingsInput['warningMinutes'] }, 'Urgency duration updated')}
              data-testid="select-urgency-duration"
            >
              <option value={0}>Off</option>
              {[15, 20, 25, 30].map((n) => <option key={n} value={n}>{n} min before</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-quiet btn-small" onClick={resetCalmingDefaults} disabled={save.isPending} data-testid="button-reset-calming">
            Reset defaults
          </button>
        </div>

        <details className="light-demo" data-testid="menu-light-demo">
          <summary data-testid="toggle-light-demo">
            <span>Light Demo</span>
            {lightDemoActive && <span className="light-demo-active">Active</span>}
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="light-demo-body">
            <p className="subtle light-demo-description">
              Try temporary colors without changing saved color settings. Push a ring to send it to the lamp.
            </p>
            <div className="light-demo-same">
              <div>
                <div className="label">Same color on both rings</div>
                <div className="subtle">Use one RGB color for both rings.</div>
              </div>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={sameDemoColor}
                aria-label="Use the same color for both rings"
                onClick={() => setSameDemoColor((current) => !current)}
                disabled={save.isPending}
                data-testid="switch-light-demo-same-color"
              ><span /></button>
            </div>

            <div className="light-demo-grid">
              {(sameDemoColor
                ? [{ ring: 'ring1' as const, label: 'Both rings' }]
                : [{ ring: 'ring1' as const, label: 'Ring 1' }, { ring: 'ring2' as const, label: 'Ring 2' }]
              ).map(({ ring, label }) => {
                const color = demoColors[ring];
                return <div className="light-demo-ring" key={ring} data-testid={`card-light-demo-${ring}`}>
                  <div className="light-demo-ring-head">
                    <span className="label">{label}</span>
                    <div className="light-demo-color-choice">
                      <span className="mono subtle">{asHex(color).toUpperCase()}</span>
                      <input
                        type="color"
                        value={asHex(color)}
                        aria-label={`${label} temporary color`}
                        disabled={save.isPending}
                        onChange={(event) => {
                          const hex = event.target.value.slice(1);
                          updateDemoColor(ring, {
                            r: Number.parseInt(hex.slice(0, 2), 16),
                            g: Number.parseInt(hex.slice(2, 4), 16),
                            b: Number.parseInt(hex.slice(4, 6), 16),
                          });
                        }}
                        data-testid={`input-light-demo-${ring}-color`}
                      />
                    </div>
                  </div>
                  <div className="rgb-sliders">
                    {(['r', 'g', 'b'] as const).map((channel) => <label key={channel} className="rgb-slider-row">
                      <span>{channel.toUpperCase()}</span>
                      <input
                        type="range"
                        min="0"
                        max="255"
                        value={color[channel]}
                        aria-label={`${label} temporary ${channel.toUpperCase()} value`}
                        disabled={save.isPending}
                        onChange={(event) => changeDemoChannel(ring, channel, Number(event.target.value))}
                        data-testid={`slider-light-demo-${ring}-${channel}`}
                      />
                      <output>{color[channel]}</output>
                    </label>)}
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-small light-demo-push"
                    onClick={() => pushDemoColor(ring)}
                    disabled={save.isPending}
                    data-testid={`button-push-light-demo-${ring}`}
                  >
                    {save.isPending ? 'Sending…' : sameDemoColor ? 'Push to both rings' : `Push to ${label}`}
                  </button>
                </div>;
              })}
            </div>

            {lightDemoActive && <button
              type="button"
              className="btn btn-quiet btn-small light-demo-stop"
              onClick={endLightDemo}
              disabled={save.isPending}
              data-testid="button-stop-light-demo"
            >
              End light demo
            </button>}
          </div>
        </details>
      </section>
    </div>

    {/* Row 3: Remaining settings in matching cards */}
    <div className="cards-grid" style={{ marginTop: 16 }}>
      {/* Athkar windows card */}
      <section className="panel" style={{ padding: '20px 22px', opacity: athkarNotifsOn ? 1 : 0.48, transition: 'opacity .2s ease' }} aria-disabled={!athkarNotifsOn} data-testid="card-athkar-windows">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <div>
            <div className="eyebrow">Athkar times {!athkarNotifsOn ? '· Off' : ''}</div>
          </div>
        </div>
        <div style={{ display: 'grid', gap: 10 }}>
          {morningDraft && <WindowFields name="Morning athkar" value={morningDraft} timeZone={athkarClockTimeZone} disabled={!athkarNotifsOn} onChange={(next) => { setMorningDraft(next); setWindowsDirty(true); }} />}
          {eveningDraft && <WindowFields name="Evening athkar" value={eveningDraft} timeZone={athkarClockTimeZone} disabled={!athkarNotifsOn} onChange={(next) => { setEveningDraft(next); setWindowsDirty(true); }} />}
        </div>
      </section>

      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-light-schedules">
        <div className="eyebrow">ADDITIONAL SCHEDULES</div>
        <div className="additional-schedule-section">
          <div className="eyebrow additional-schedule-heading">MODE SCHEDULES</div>
        <p className="subtle light-schedule-description">
          Daily clock-time ranges temporarily use a saved light mode instead of reminder colors. Overnight ranges are supported.
          {lightSchedules.length > 1 && ' If ranges overlap, the first schedule takes priority.'}
        </p>
        {lightSchedules.length > 0 ? <div className="light-schedules-list">
          {lightSchedules.map((item, index) => <div className="light-schedule" key={index} data-testid={`row-light-schedule-${index}`}>
            <div className="light-schedule-header">
              <span className="label">Schedule {index + 1}</span>
              <span className="subtle light-schedule-zone">{shortTimeZoneName(item.timeZone, now)} local time</span>
              <button
                type="button"
                className="btn btn-quiet btn-small light-schedule-remove"
                onClick={() => removeLightSchedule(index)}
                disabled={save.isPending}
                aria-label={`Remove schedule ${index + 1}`}
                data-testid={`button-remove-light-schedule-${index}`}
              >
                <Trash2 size={13} />
              </button>
            </div>
            <div className="light-schedule-fields">
              <label className="subtle light-schedule-time">
                Starts
                <input
                  className="input"
                  type="time"
                  value={item.startTime}
                  disabled={save.isPending}
                  onChange={(event) => updateLightSchedule(index, { startTime: event.target.value })}
                  data-testid={`input-light-schedule-${index}-start`}
                />
              </label>
              <label className="subtle light-schedule-time">
                Ends
                <input
                  className="input"
                  type="time"
                  value={item.endTime}
                  disabled={save.isPending}
                  onChange={(event) => updateLightSchedule(index, { endTime: event.target.value })}
                  data-testid={`input-light-schedule-${index}-end`}
                />
              </label>
              <label className="subtle light-schedule-preset">
                Light mode
                <select
                  className="select"
                  value={item.presetIndex}
                  disabled={save.isPending}
                  onChange={(event) => updateLightSchedule(index, { presetIndex: Number(event.target.value) })}
                  data-testid={`select-light-schedule-${index}-preset`}
                >
                  {presets.map((preset, presetIndex) => <option key={`${preset.name}-${presetIndex}`} value={presetIndex}>{preset.name}</option>)}
                </select>
              </label>
            </div>
            {item.startTime === item.endTime && <p className="subtle light-schedule-invalid" role="alert">Choose different start and end times.</p>}
          </div>)}
        </div> : <p className="subtle light-schedule-empty">No light schedules yet.</p>}
        <button
          type="button"
          className="btn btn-small light-schedule-add"
          onClick={addLightSchedule}
          disabled={save.isPending || lightSchedules.length >= 12}
          data-testid="button-add-light-schedule"
        >
          <Plus size={13} />Add schedule
        </button>
        </div>

        <div className="rule additional-schedule-rule" />
        <div className="additional-schedule-section">
          <div className="eyebrow additional-schedule-heading">PERSONAL NOTIFICATIONS</div>
          <p className="subtle light-schedule-description">
            Weekly clock-time ranges in {shortTimeZoneName(data.timezone ?? schedule.items[0]?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, now)}. Selected days mark when each range starts; an overnight range can continue into the next day.
          </p>
          {personalNotifications.length > 0 ? <div className="personal-notification-list">
            {personalNotifications.map((notification) => <PersonalNotificationEditor
              key={notification.id}
              value={notification}
              disabled={save.isPending}
              onSave={savePersonalNotification}
              onRemove={() => removePersonalNotification(notification.id)}
            />)}
          </div> : <p className="subtle light-schedule-empty">No personal notifications yet.</p>}

          <div className="personal-notification-form">
            <label className="subtle personal-notification-name">
              Name
              <input
                className="input"
                value={personalNameDraft}
                maxLength={60}
                placeholder="Example: Read Surah Al-Kahf"
                disabled={save.isPending || personalNotifications.length >= 12}
                onChange={(event) => setPersonalNameDraft(event.target.value)}
                data-testid="input-new-personal-name"
              />
            </label>
            <div className="personal-notification-times">
              <label className="subtle">
                Starts
                <input className="input" type="time" value={personalStartDraft} disabled={save.isPending} onChange={(event) => event.target.value && setPersonalStartDraft(event.target.value)} data-testid="input-new-personal-start" />
              </label>
              <label className="subtle">
                Ends
                <input className="input" type="time" value={personalEndDraft} disabled={save.isPending} onChange={(event) => event.target.value && setPersonalEndDraft(event.target.value)} data-testid="input-new-personal-end" />
              </label>
            </div>
            <div>
              <div className="subtle personal-days-label">Days · range starts on selected days</div>
              <div className="personal-days">
                {weekDays.map((day) => {
                  const selected = personalDaysDraft.includes(day.value);
                  return <button
                    type="button"
                    key={day.value}
                    className={`personal-day ${selected ? 'is-selected' : ''}`}
                    aria-pressed={selected}
                    disabled={save.isPending || personalNotifications.length >= 12}
                    onClick={() => setPersonalDaysDraft((current) => selected
                      ? current.filter((value) => value !== day.value)
                      : [...current, day.value].sort((left, right) => left - right))}
                    data-testid={`button-new-personal-day-${day.value}`}
                  >{day.label}</button>;
                })}
              </div>
            </div>
            <div className="personal-notification-override">
              <div>
                <div className="label">Can supersede Athkar reminders</div>
                <div className="subtle">Make room when both rings are occupied.</div>
              </div>
              <button type="button" className="switch" role="switch" aria-checked={personalSupersedesDraft} aria-label="Allow this notification to supersede Athkar reminders" disabled={save.isPending} onClick={() => setPersonalSupersedesDraft((current) => !current)} data-testid="switch-new-personal-supersede"><span /></button>
            </div>
            {personalStartDraft === personalEndDraft && <p className="subtle personal-notification-error" role="alert">Choose different start and end times.</p>}
            <button
              type="button"
              className="btn btn-small personal-notification-add"
              onClick={addPersonalNotification}
              disabled={save.isPending || personalNotifications.length >= 12 || !personalNameDraft.trim() || !personalDaysDraft.length || personalStartDraft === personalEndDraft}
              data-testid="button-add-personal-notification"
            >
              <Plus size={13} />Add personal notification
            </button>
            <p className="subtle personal-notification-footnote">
              After logging a personal notification, its light turns green for 5 minutes, then regular reminders resume for that occurrence.
            </p>
          </div>
        </div>
      </section>

      {/* Preferences & lamp device card */}
      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-preferences">
        <div className="eyebrow">PREFERENCES</div>

        <ToggleRow
          title="Completion history"
          detail="Keep a small record of completed reminders"
          checked={data.historyEnabled}
          onChange={(checked) => persistSettings({ ...toSettingsInput(data), historyEnabled: checked }, checked ? 'History enabled' : 'History hidden')}
          testId="switch-history"
        />
        <ToggleRow
          title="Countdown notifications"
          detail="On-screen timer and system banner"
          checked={data.countdownEnabled}
          onChange={(checked) => void changeCountdown(checked)}
          testId="switch-countdown"
        />
        <ToggleRow
          title="24-hour time"
          detail="Display times in a 24-hour clock format"
          checked={data.use24HourTime}
          onChange={(checked) => persistSettings({ ...toSettingsInput(data), use24HourTime: checked }, checked ? '24-hour time enabled' : '12-hour time enabled')}
          testId="switch-24-hour-time"
        />

        <div style={{ marginTop: 14 }}>
          <div className="eyebrow" style={{ marginBottom: 8 }}>Switch lamp</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'end' }}>
            <label className="subtle" style={{ fontSize: 11, flex: 1 }}>
              Lamp ID
              <input
                className="input"
                value={nextLampId}
                onChange={(event) => setNextLampId(event.target.value)}
                maxLength={64}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-testid="input-switch-lamp-id"
              />
            </label>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                const next = nextLampId.trim();
                if (!lampIdPattern.test(next)) { showToast('Use 1–64 letters, numbers, underscores, or hyphens.'); return; }
                connectLamp(next);
                showToast(`Switched to ${next}`);
              }}
              disabled={nextLampId.trim() === selectedLamp}
              data-testid="button-switch-lamp"
            >
              Switch
            </button>
          </div>
        </div>
      </section>
    </div>

    <section className="panel" style={{ marginTop: 16, padding: '20px 22px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
      <div>
        <div className="eyebrow">When you’re ready</div>
        <div className="label" style={{ marginTop: 5 }}>{primaryActive?.item ?? 'Nothing waiting right now'}</div>
        <div className="subtle" style={{ fontSize: 11, marginTop: 4 }}>
          {activeCount > 1 ? 'One tap completes prayer first; other active reminders stay here.' : primaryActive ? 'Mark this moment complete' : 'The next reminder will appear here.'}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {activeChoices.map((entry, index) => <button
          key={entry.item}
          className={`btn ${index === 0 ? 'btn-primary' : ''}`}
          disabled={createEntry.isPending}
          onClick={() => completeItem(entry.item, entry.category)}
          data-testid={`button-complete-${entry.item.toLowerCase().replaceAll(' ', '-')}`}
        >
          {createEntry.isPending ? 'Saving…' : index === 0 ? `Complete ${entry.item}` : `Also complete ${entry.item}`} {index === 0 && <Check size={15} />}
        </button>)}
        <Link href="/tap" className="btn btn-small" data-testid="link-fast-tap">Quick tap <ChevronRight size={14} /></Link>
      </div>
    </section>

    {createEntry.isError && <ErrorNotice message="We couldn't save that completion." retry={() => primaryActive && completeItem(primaryActive.item, primaryActive.category)} />}

    {/* Row 4: Completion history card (when enabled) */}
    {data.historyEnabled && <section className="panel" style={{ marginTop: 16, padding: '20px 22px' }} data-testid="card-history">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <div>
          <div className="eyebrow">Completion history</div>
        </div>
      </div>
      {historyQuery.isLoading ? <p className="subtle">Loading history…</p> : historyQuery.isError ? <p className="subtle">Completion history is unavailable right now.</p> : completedToday.length ? completedToday.map((entry) => <div className={`history-row${entry.earlyCompletion ? ' history-row-early' : ''}`} key={entry.id} data-testid={`row-today-history-${entry.id}`}>
        <div>
          <div className={`label${entry.earlyCompletion ? ' history-label-early' : ''}`}>
            {entry.earlyCompletion ? <span className="history-early-emoji" aria-hidden="true">🎉</span> : null}
            <span>{entry.item}</span>
            {entry.earlyCompletion ? <span className="history-early-badge">Within 30m</span> : null}
          </div>
          <div className="subtle history-meta">{formatDateTime(new Date(entry.completedAt), data.use24HourTime)} · {entry.source}</div>
        </div>
        <button type="button" className="btn btn-quiet btn-small" onClick={() => undoHistory(entry)} disabled={undoEntry.isPending} aria-label={`Undo ${entry.item}`} data-testid={`button-undo-${entry.id}`}>
          <RotateCcw size={13} />Undo
        </button>
      </div>) : <p className="subtle" style={{ margin: '6px 0 0' }}>No completions recorded today.</p>}
      <Link href="/history" className="history-more btn btn-quiet btn-small" data-testid="link-history-more">
        See more <ArrowRight size={14} />
      </Link>
    </section>}

    {/* Bottom Verse card */}
    <section className="panel verse-card" aria-labelledby="verse-reference" data-testid="card-quran-verse">
      <div className="eyebrow" id="verse-reference">An-Nur · 24:35</div>
      <p className="verse-arabic" lang="ar" dir="rtl" data-testid="text-verse-arabic">
        ۞ ٱللَّهُ نُورُ ٱلسَّمَٰوَٰتِ وَٱلْأَرْضِ ۚ مَثَلُ نُورِهِۦ كَمِشْكَوٰةٍۢ فِيهَا مِصْبَاحٌ ۖ ٱلْمِصْبَاحُ فِى زُجَاجَةٍ ۖ ٱلزُّجَاجَةُ كَأَنَّهَا كَوْكَبٌۭ دُرِّىٌّۭ يُوقَدُ مِن شَجَرَةٍۢ مُّبَٰرَكَةٍۢ زَيْتُونَةٍۢ لَّا شَرْقِيَّةٍۢ وَلَا غَرْبِيَّةٍۢ يَكَادُ زَيْتُهَا يُضِىٓءُ وَلَوْ لَمْ تَمْسَسْهُ نَارٌۭ ۚ نُّورٌ عَلَىٰ نُورٍۢ ۗ يَهْدِى ٱللَّهُ لِنُورِهِۦ مَن يَشَآءُ ۚ وَيَضْرِبُ ٱللَّهُ ٱلْأَمْثَٰلَ لِلنَّاسِ ۗ وَٱللَّهُ بِكُلِّ شَىْءٍ عَلِيمٌۭ
      </p>
      <p className="verse-text">
        Allah is the Light of the heavens and the earth. The example of His light is like a niche within which is a lamp, the lamp is within glass, the glass as if it were a pearly [white] star lit from [the oil of] a blessed olive tree, neither of the east nor of the west, whose oil would almost glow even if untouched by fire. Light upon light. Allah guides to His light whom He wills. And Allah presents examples for the people, and Allah is Knowing of all things.
      </p>
      <div className="subtle verse-attribution">Translation · Sahih International</div>
    </section>

    {node}
  </Layout>;
}

function Tap() {
  const client = useQueryClient();
  const { lampId } = useLampScope();
  const selectedLamp = lampId ?? 'lamp_01';
  const settingsQuery = useGetLampSettings({ lamp: selectedLamp }, { query: { queryKey: getGetLampSettingsQueryKey({ lamp: selectedLamp }), retry: 1 } });
  const historyQuery = useGetLampHistory({ lamp: selectedLamp, limit: 100 }, { query: { queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }), retry: 1 } });
  const schedule = usePrayerSchedule(settingsQuery.data);
  const createEntry = useCreateLampHistoryEntry();
  const undoMutation = useUndoLampHistoryEntry();
  const [now, setNow] = useState(new Date());
  const [lastEntry, setLastEntry] = useState<LampHistoryEntry | null>(null);
  const [notice, setNotice] = useState('');
  const autoSubmitted = useRef(false);
  const lastAttempt = useRef<ReminderChoice | null>(null);
  useEffect(() => { const timer = window.setInterval(() => setNow(new Date()), 15000); return () => window.clearInterval(timer); }, []);
  const data = settingsQuery.data;
  const locationName = visibleCity(data?.city);
  const activeItems = useMemo(() => {
    if (!data) return [];
    const items = schedule.items;
    const list: ReminderChoice[] = [];
    if (data.prayerNotificationsEnabled ?? true) {
      const activePrayer = activePrayerName(items, now);
      if (activePrayer) list.push({ item: activePrayer, category: 'prayer' });
    }
    if (data.athkarNotificationsEnabled ?? true) {
      if (isAthkarWindowActive(data.morningWindow, items, now)) list.push({ item: 'Morning athkar', category: 'athkar' });
      if (isAthkarWindowActive(data.eveningWindow, items, now)) list.push({ item: 'Evening athkar', category: 'athkar' });
    }
    data.personalNotifications.forEach((notification) => {
      const occurrenceKey = personalOccurrenceKey(notification, now);
      if (!occurrenceKey) return;
      const alreadyLogged = historyQuery.data?.some((done) =>
        done.category === 'personal'
        && done.item === notification.name
        && personalOccurrenceKey(notification, new Date(done.completedAt)) === occurrenceKey,
      );
      if (!alreadyLogged) list.push({ item: notification.name, category: 'personal', supersedesAthkar: notification.supersedesAthkar });
    });
    return selectActiveReminderChoices(list);
  }, [data, schedule.items, now, historyQuery.data]);
  const choices = activeItems.filter((entry) => entry.category === 'personal'
    || !historyQuery.data?.some((done) => done.category === entry.category && done.item === entry.item && new Date(done.completedAt).toDateString() === now.toDateString()));
  const availableChoices = choices.filter((entry) => entry.item !== lastEntry?.item);
  const chosen = activeItems.length === 1 && availableChoices.length === 1 ? availableChoices[0] : undefined;
  const record = (entry: ReminderChoice) => {
    lastAttempt.current = entry;
    const completedAt = new Date();
    const earlyCompletion = isEarlyCompletion(entry.item, entry.category, data, schedule.items, completedAt);
    createEntry.mutate({ data: { item: entry.item, category: entry.category, source: 'NFC Keychain', earlyCompletion, completedAt: completedAt.toISOString() }, params: { lamp: selectedLamp } }, {
    onSuccess: (saved) => { setLastEntry(saved); setNotice(`${saved.earlyCompletion ? '🎉 ' : ''}Logged! ${saved.item} completed at ${formatClockTime(new Date(saved.completedAt), settingsQuery.data?.use24HourTime ?? false)}`); client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey() }); client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) }); },
    onError: () => { autoSubmitted.current = false; setNotice('Could not save. Check your connection and try again.'); },
    });
  };
  useEffect(() => {
    if (settingsQuery.isLoading || historyQuery.isLoading || activeItems.length !== 1 || availableChoices.length !== 1 || lastEntry || createEntry.isPending || autoSubmitted.current) return;
    autoSubmitted.current = true;
    record(availableChoices[0]);
  }, [activeItems.length, availableChoices.length, availableChoices[0]?.item, availableChoices[0]?.category, settingsQuery.isLoading, historyQuery.isLoading, lastEntry, createEntry.isPending]);
  const completeAnother = (option: ReminderChoice) => record(option);
  const undo = () => {
    if (!lastEntry) return;
    undoMutation.mutate({ data: { id: lastEntry.id }, params: { lamp: selectedLamp } }, { onSuccess: () => { setLastEntry(null); setNotice('Completion undone'); client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey() }); }, onError: () => setNotice('Could not undo this completion.') });
  };
  if (settingsQuery.isLoading) return <LoadingPage />;
  return <Layout narrow>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Link href="/" className="btn btn-small btn-quiet" aria-label="Back to companion" data-testid="link-tap-back"><ArrowLeft size={15} /></Link><span className="eyebrow">Quick completion</span></div>
    <div style={{ textAlign: 'center', padding: '42px 0 34px' }}><div className="lamp-ring" style={{ margin: '0 auto 24px', width: 124, height: 124 }}><div className="lamp-core" /></div><div className="eyebrow">{lastEntry ? 'Completion saved' : 'This moment'}</div><h1 className="page-title" style={{ marginTop: 9 }}>{lastEntry ? 'Logged!' : activeItems.length > 1 && availableChoices.length > 0 ? 'Choose a reminder' : chosen?.item ?? 'No active reminder'}</h1>
      <p className="subtle" style={{ maxWidth: 300, margin: '12px auto 0' }}>{lastEntry ? `Logged! ${lastEntry.item} completed at ${formatClockTime(new Date(lastEntry.completedAt), settingsQuery.data?.use24HourTime ?? false)}` : activeItems.length > 1 && availableChoices.length > 0 ? 'Choose which active reminder to log.' : chosen ? 'Logging the only active reminder…' : 'There is no uncompleted prayer, athkar, or personal notification right now.'}</p>
    </div>
    {settingsQuery.isError && <ErrorNotice message="We couldn't load your current reminder." retry={() => settingsQuery.refetch()} />}
    {createEntry.isError && <ErrorNotice message="Your completion was not saved." retry={() => lastAttempt.current && record(lastAttempt.current)} />}
    {availableChoices.length > 0 && (activeItems.length > 1 || lastEntry) ? <section className="panel" style={{ padding: 15, marginBottom: 12 }} data-testid="panel-tap-choices">
      <div className="eyebrow" style={{ marginBottom: 5 }}>{lastEntry ? 'Also active' : 'Choose one'}</div>
      <div className="subtle" style={{ fontSize: 10 }}>{lastEntry ? 'You can log another active reminder separately.' : 'Select which active reminder to log.'}</div>
      {availableChoices.map((option) => <button className="btn reminder-choice" key={option.item} onClick={() => completeAnother(option)} disabled={undoMutation.isPending || createEntry.isPending} data-testid={`button-complete-additional-${option.item.toLowerCase().replaceAll(' ', '-')}`}>Complete {option.item}<ChevronRight size={14} /></button>)}
    </section> : null}
    {chosen && !lastEntry && <button className="btn btn-primary" style={{ width: '100%', minHeight: 52, fontSize: 13 }} onClick={() => record(chosen)} disabled={createEntry.isPending} data-testid="button-tap-complete">{createEntry.isPending ? 'Saving…' : 'Mark complete'}<Check size={16} /></button>}
    {lastEntry && <button className="btn" style={{ width: '100%', marginTop: 9 }} onClick={undo} disabled={undoMutation.isPending} data-testid="button-tap-undo"><RotateCcw size={14} />{undoMutation.isPending ? 'Undoing…' : 'Undo completion'}</button>}
    {notice && <div className="subtle" role="status" style={{ textAlign: 'center', marginTop: 14 }} data-testid="status-tap-notice">{notice}</div>}
    <div className="subtle" style={{ textAlign: 'center', fontSize: 10, marginTop: 27, display: 'flex', justifyContent: 'center', gap: 6, alignItems: 'center' }}><Clock3 size={12} />mishkah{locationName ? ` · ${locationName}` : ''}</div>
  </Layout>;
}

function Router() {
  const { lampId } = useLampScope();
  return <RoutedErrorBoundary><Switch>
    <Route path="/" component={Home} />
    <Route path="/history">{() => <HistoryPage lampId={lampId ?? 'lamp_01'} />}</Route>
    <Route path="/settings" component={LegacySettingsRedirect} />
    <Route path="/tap" component={Tap} />
    <Route component={NotFound} />
  </Switch></RoutedErrorBoundary>;
}

function LegacySettingsRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => { setLocation('/'); }, [setLocation]);
  return <LoadingPage />;
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

function ConnectLamp() {
  const { connectLamp } = useLampScope();
  const [value, setValue] = useState('lamp_01');
  const [error, setError] = useState('');
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const lampId = value.trim();
    if (!lampIdPattern.test(lampId)) {
      setError('Use 1–64 letters, numbers, underscores, or hyphens.');
      return;
    }
    connectLamp(lampId);
  };
  return <Layout narrow>
    <img src={`${import.meta.env.BASE_URL}mishkah-logo.png`} alt="mishkah" className="connect-logo-img" />
    <div className="eyebrow" style={{ textAlign: 'center' }}>mishkah companion</div>
    <h1 className="page-title" style={{ marginTop: 8, textAlign: 'center' }}>Connect Your Lamp</h1>
    <p className="subtle" style={{ marginTop: 8, textAlign: 'center' }}>Enter the Lamp ID to open its companion.</p>
    <form className="panel" style={{ padding: 18, marginTop: 22 }} onSubmit={submit}>
      <label className="subtle" style={{ display: 'block', fontSize: 11 }}>Lamp ID
        <input className="input" value={value} onChange={(event) => { setValue(event.target.value); setError(''); }} maxLength={64} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus data-testid="input-connect-lamp-id" />
      </label>
      {error && <p className="subtle" role="alert" style={{ color: 'hsl(var(--destructive))', margin: '8px 0 0' }}>{error}</p>}
      <button className="btn btn-primary" type="submit" style={{ width: '100%', marginTop: 14 }} data-testid="button-connect-lamp">Connect lamp <ChevronRight size={14} /></button>
    </form>
    <button className="btn btn-quiet btn-small" onClick={() => connectLamp('lamp_01')} style={{ marginTop: 10 }} data-testid="button-quick-connect">Use lamp_01 for quick testing</button>
  </Layout>;
}

function LampGate() {
  const { lampId } = useLampScope();
  return lampId ? <Router /> : <ConnectLamp />;
}

function App() {
  const [lampId, setLampId] = useState<string | null>(initialLampId);
  const connectLamp = useCallback((nextLampId: string) => {
    if (!lampIdPattern.test(nextLampId)) return;
    window.localStorage.setItem(lampStorageKey, nextLampId);
    const url = new URL(window.location.href);
    url.searchParams.set('lamp', nextLampId);
    window.history.replaceState(null, '', url);
    queryClient.clear();
    setLampId(nextLampId);
  }, []);
  const lampScope = useMemo(() => ({ lampId, connectLamp }), [lampId, connectLamp]);
  useEffect(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => undefined);
  }, []);
  return <LampScopeContext.Provider value={lampScope}><QueryClientProvider client={queryClient}><TooltipProvider><WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}><LampGate /></WouterRouter><Toaster /></TooltipProvider></QueryClientProvider></LampScopeContext.Provider>;
}

export default App;
