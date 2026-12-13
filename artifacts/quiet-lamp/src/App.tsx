import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { Link, Route, Switch, Router as WouterRouter, useLocation } from 'wouter';
import {
  useHealthCheck,
  useGetLampSettings,
  useSaveLampSettings,
  useGetLampHistory,
  useCreateLampHistoryEntry,
  useUndoLampHistoryEntry,
  useGetDeviceState,
  getGetLampSettingsQueryKey,
  getGetLampHistoryQueryKey,
  getGetDeviceStateQueryKey,
  getHealthCheckQueryKey,
} from '@workspace/api-client-react';
import type {
  AthkarWindow,
  DeviceState,
  LampHistoryEntry,
  LampSettings,
  LampSettingsInput,
  NormalLampPreset,
  RgbColor,
} from '@workspace/api-client-react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Clock3, LocateFixed, Plus, RotateCcw, Trash2, X } from 'lucide-react';

const queryClient = new QueryClient();
const lampStorageKey = 'quiet-lamp-device-id';
const lampIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
type LampScope = { lampId: string | null; connectLamp: (lampId: string) => void };
const LampScopeContext = createContext<LampScope | null>(null);
const prayerNames = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
const anchorNames = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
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
    prayerOffsetEnabled: stored.prayerOffsetEnabled,
    prayerOffsetMinutes: stored.prayerOffsetMinutes,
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
  const offsetMinutes = settings?.prayerOffsetEnabled ? settings.prayerOffsetMinutes : 0;
  useEffect(() => {
    let cancelled = false;
    if (lat == null || lon == null) {
      setSchedule({ items: [], error: '' });
      return;
    }
    setSchedule((prev) => ({ ...prev, error: '' }));
    const url = `https://api.aladhan.com/v1/timings?latitude=${lat}&longitude=${lon}&method=${method}&school=${asrMethod}`;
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
  }, [lat, lon, method, asrMethod]);
  const items = useMemo(
    () => schedule.items.map((item) => ({
      ...item,
      time: new Date(item.time.getTime() + offsetMinutes * 60_000),
    })),
    [schedule.items, offsetMinutes],
  );
  return { ...schedule, items };
}

function fmtTime(date?: Date) {
  return date ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date) : '—';
}
function visibleCity(city?: string | null) {
  const value = city?.trim();
  return value && value.toLowerCase() !== 'current location' ? value : '';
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
  if (window.mode === 'clock') return {
    start: wallTimeToDate(window.startTime, timezone),
    end: wallTimeToDate(window.endTime, timezone),
  };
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

function OffsetKnob({ name, value, onChange, disabled, testId }: {
  name: string;
  value: number;
  onChange: (next: number) => void;
  disabled: boolean;
  testId: string;
}) {
  const min = -720;
  const max = 720;
  const step = 5;
  const angle = ((value - min) / (max - min)) * 270 + 135;
  const updateFromPoint = (x: number, y: number, rect: DOMRect) => {
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    let pointerAngle = Math.atan2(y - centerY, x - centerX) * (180 / Math.PI);
    if (pointerAngle < 0) pointerAngle += 360;
    if (pointerAngle < 135) pointerAngle += 360;
    const clampedAngle = Math.max(135, Math.min(405, pointerAngle));
    const next = min + ((clampedAngle - 135) / 270) * (max - min);
    onChange(Math.max(min, Math.min(max, Math.round(next / step) * step)));
  };
  const changeByKeyboard = (key: string) => {
    if (key === 'ArrowRight' || key === 'ArrowUp') return Math.min(max, value + step);
    if (key === 'ArrowLeft' || key === 'ArrowDown') return Math.max(min, value - step);
    if (key === 'Home') return min;
    if (key === 'End') return max;
    return null;
  };
  const displayValue = `${value > 0 ? '+' : ''}${value} min`;

  return <div className="offset-control">
    <div className="offset-control-label">
      <span>{name}</span>
      <output>{displayValue}</output>
    </div>
    <div className="offset-control-dial-row">
      <span className="offset-range-label">−12h</span>
      <div
        className={`offset-knob ${disabled ? 'is-disabled' : ''}`}
        role="slider"
        aria-label={name}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={displayValue}
        aria-disabled={disabled}
        tabIndex={disabled ? -1 : 0}
        onPointerDown={(event) => {
          if (disabled) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          updateFromPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect());
        }}
        onPointerMove={(event) => {
          if (disabled || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          updateFromPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect());
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          const next = changeByKeyboard(event.key);
          if (next !== null) {
            event.preventDefault();
            onChange(next);
          }
        }}
        data-testid={testId}
      >
        <span className="offset-knob-indicator" style={{ transform: `rotate(${angle + 90}deg)` }} />
        <span className="offset-knob-value">{value > 0 ? '+' : ''}{value}</span>
      </div>
      <span className="offset-range-label">+12h</span>
    </div>
  </div>;
}

function WindowFields({ name, value, onChange, disabled = false }: {
  name: string;
  value: AthkarWindow;
  onChange: (next: AthkarWindow) => void;
  disabled?: boolean;
}) {
  const anchors = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
  const key = name.toLowerCase().replaceAll(' ', '-');
  return <div className="window-subcard">
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
      <div className="label">{name}</div>
    </div>
    <div className="window-mode-toggle" role="group" aria-label={`${name} time mode`}>
      <button
        type="button"
        className={`window-mode-option ${value.mode === 'anchors' ? 'is-active' : ''}`}
        aria-pressed={value.mode === 'anchors'}
        disabled={disabled}
        onClick={() => onChange({ ...value, mode: 'anchors' })}
        data-testid={`button-${key}-mode-anchors`}
      >Prayer anchors</button>
      <button
        type="button"
        className={`window-mode-option ${value.mode === 'clock' ? 'is-active' : ''}`}
        aria-pressed={value.mode === 'clock'}
        disabled={disabled}
        onClick={() => onChange({ ...value, mode: 'clock' })}
        data-testid={`button-${key}-mode-clock`}
      >Clock times</button>
    </div>
    {value.mode === 'clock' ? <div className="field-grid" style={{ marginTop: 12 }}>
      <label className="subtle" style={{ fontSize: 11 }}>From<input className="input" type="time" value={value.startTime} disabled={disabled} onChange={(e) => onChange({ ...value, startTime: e.target.value })} data-testid={`input-${key}-start-time`} /></label>
      <label className="subtle" style={{ fontSize: 11 }}>Until<input className="input" type="time" value={value.endTime} disabled={disabled} onChange={(e) => onChange({ ...value, endTime: e.target.value })} data-testid={`input-${key}-end-time`} /></label>
    </div> : <div className="anchor-window-grid">
      <div className="anchor-offset-pair">
        <label className="subtle" style={{ fontSize: 11 }}>Starts after<select className="select" value={value.startAnchor} disabled={disabled} onChange={(e) => onChange({ ...value, startAnchor: e.target.value as AthkarWindow['startAnchor'] })} data-testid={`select-${key}-start-anchor`}>{anchors.map((a) => <option key={a}>{a}</option>)}</select></label>
        <OffsetKnob name="Start offset" value={value.startOffset} onChange={(startOffset) => onChange({ ...value, startOffset })} disabled={disabled} testId={`knob-${key}-start-offset`} />
      </div>
      <div className="anchor-offset-pair">
        <label className="subtle" style={{ fontSize: 11 }}>Ends after<select className="select" value={value.endAnchor} disabled={disabled} onChange={(e) => onChange({ ...value, endAnchor: e.target.value as AthkarWindow['endAnchor'] })} data-testid={`select-${key}-end-anchor`}>{anchors.map((a) => <option key={a}>{a}</option>)}</select></label>
        <OffsetKnob name="End offset" value={value.endOffset} onChange={(endOffset) => onChange({ ...value, endOffset })} disabled={disabled} testId={`knob-${key}-end-offset`} />
      </div>
    </div>}
  </div>;
}

function ToggleRow({ title, detail, checked, onChange, testId }: { title: string; detail: string; checked: boolean; onChange: (checked: boolean) => void; testId: string }) {
  return <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '12px 0', borderBottom: '1px solid hsl(var(--border))' }}>
    <div><div className="label">{title}</div><div className="subtle" style={{ fontSize: 11, marginTop: 2 }}>{detail}</div></div>
    <button type="button" className="switch" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} aria-label={title} data-testid={testId}><span /></button>
  </div>;
}

function Home() {
  const client = useQueryClient();
  const { lampId, connectLamp } = useLampScope();
  const selectedLamp = lampId ?? 'lamp_01';
  const settingsQuery = useGetLampSettings({ lamp: selectedLamp }, { query: { queryKey: getGetLampSettingsQueryKey({ lamp: selectedLamp }), retry: 1 } });
  const historyQuery = useGetLampHistory({ lamp: selectedLamp, limit: 100 }, { query: { queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }), retry: 1, refetchInterval: 15000 } });
  const deviceQuery = useGetDeviceState({ lamp: selectedLamp }, { query: { queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }), retry: 1, refetchInterval: 15000 } });
  const health = useHealthCheck({ query: { queryKey: getHealthCheckQueryKey(), retry: 1, refetchInterval: 30000 } });
  const save = useSaveLampSettings();
  const createEntry = useCreateLampHistoryEntry();
  const undoEntry = useUndoLampHistoryEntry();
  const schedule = usePrayerSchedule(settingsQuery.data);
  const { showToast, node } = useToastMessage();

  const [now, setNow] = useState(new Date());
  const [activePreset, setActivePreset] = useState(0);

  // Prayer schedule drawer state inside Prayer times card
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [places, setPlaces] = useState<CityPlace[]>([]);
  const [placeLoading, setPlaceLoading] = useState(false);
  const [prayerOffsetDraft, setPrayerOffsetDraft] = useState('0');
  const [prayerOffsetInputFocused, setPrayerOffsetInputFocused] = useState(false);

  // Light pill selection & inline RGB editor state inside Lamp status card
  const [selectedLight, setSelectedLight] = useState<SelectedLight | null>(null);
  const [editingColor, setEditingColor] = useState<RgbColor>({ r: 210, g: 235, b: 255 });
  const [editingPresetName, setEditingPresetName] = useState('');
  const [previewEnabled, setPreviewEnabled] = useState(false);
  const previewSyncTimer = useRef<number | null>(null);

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
  }, [selectedLamp]);

  const data = settingsQuery.data;
  const locationName = visibleCity(data?.city);

  useEffect(() => {
    if (!data) return;
    setPreviewEnabled(Boolean(data.demoMode));
    if (!windowsDirty) {
      setMorningDraft(data.morningWindow);
      setEveningDraft(data.eveningWindow);
    }
    if (data.latitude == null) {
      setScheduleOpen(true);
    }
  }, [data, windowsDirty]);

  useEffect(() => {
    if (data && !prayerOffsetInputFocused) {
      setPrayerOffsetDraft(String(data.prayerOffsetMinutes));
    }
  }, [data?.prayerOffsetMinutes, prayerOffsetInputFocused]);

  useEffect(() => () => {
    if (previewSyncTimer.current) window.clearTimeout(previewSyncTimer.current);
  }, []);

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

  const commitPrayerOffset = () => {
    if (!data) return;
    const raw = prayerOffsetDraft.trim();
    const value = Number(raw);
    if (!/^-?\d+$/.test(raw) || !Number.isInteger(value) || value < -720 || value > 720) {
      setPrayerOffsetDraft(String(data.prayerOffsetMinutes));
      setPrayerOffsetInputFocused(false);
      showToast('Use a whole-minute offset from −720 to 720.');
      return;
    }
    setPrayerOffsetInputFocused(false);
    if (value === data.prayerOffsetMinutes) return;
    persistSettings({ ...toSettingsInput(data), prayerOffsetMinutes: value }, 'Prayer time offset updated');
  };

  const togglePrayerOffset = (enabled: boolean) => {
    if (!data) return;
    const raw = prayerOffsetDraft.trim();
    const value = Number(raw);
    const prayerOffsetMinutes = /^-?\d+$/.test(raw) && Number.isInteger(value) && value >= -720 && value <= 720
      ? value
      : data.prayerOffsetMinutes;
    persistSettings({
      ...toSettingsInput(data),
      prayerOffsetEnabled: enabled,
      prayerOffsetMinutes,
    }, enabled ? 'Prayer time offset enabled' : 'Prayer time offset disabled');
  };

  const syncPreviewToLamp = useCallback((base: LampSettings, enabled: boolean, color: RgbColor) => {
    if (previewSyncTimer.current) window.clearTimeout(previewSyncTimer.current);
    previewSyncTimer.current = window.setTimeout(() => {
      const next: LampSettingsInput = {
        ...toSettingsInput(base),
        demoMode: enabled,
        demoTop: color,
        demoBottom: color,
      };
      persistSettings(next);
    }, 220);
  }, [persistSettings]);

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
  const completedToday = historyQuery.data ?? [];
  const activePrayer = prayerNotifsOn ? activePrayerName(prayerItems, now) : null;
  const currentReminder = activePrayer ?? activeAthkar[0]?.item ?? null;
  const secondaryReminders = activePrayer ? activeAthkar : activeAthkar.slice(1);
  const activePrayerTime = activePrayer ? prayerItems.find((item) => item.name === activePrayer)?.time : undefined;
  const prayerIsActive = Boolean(activePrayer);
  const activeChoices = [
    ...(prayerIsActive && activePrayer ? [{ item: activePrayer, category: 'prayer' as const }] : []),
    ...activeAthkar,
  ].filter((entry) => !completedToday.some((done) => done.item === entry.item && new Date(done.completedAt).toDateString() === now.toDateString()));
  const primaryActive = activeChoices[0];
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
    client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }) });
    client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) });
  };
  const completeItem = (item: string, category: 'prayer' | 'athkar') => {
    createEntry.mutate({ data: { item, category, source: 'App', completedAt: new Date().toISOString() }, params: { lamp: selectedLamp } }, {
      onSuccess: () => { invalidateHistory(); showToast(`${item} marked complete`); },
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
    setSelectedLight(selection);
    setEditingColor({ r: color.r, g: color.g, b: color.b });
    if (selection.kind === 'preset') {
      setActivePreset(selection.index);
      setEditingPresetName(presetName ?? presets[selection.index]?.name ?? `Mode ${selection.index + 1}`);
    }
    if (previewEnabled) {
      syncPreviewToLamp(data, true, color);
    }
  };

  const togglePreview = () => {
    const nextEnabled = !previewEnabled;
    setPreviewEnabled(nextEnabled);
    const activeColor = selectedLight ? editingColor : (presets[safePresetIndex] ?? defaultPresets[0]);
    if (nextEnabled) {
      syncPreviewToLamp(data, true, activeColor);
      showToast('Preview on · select any color to test');
    } else {
      syncPreviewToLamp(data, false, activeColor);
      showToast('Preview off');
    }
  };

  const onRgbSliderChange = (channel: 'r' | 'g' | 'b', value: number) => {
    const next = { ...editingColor, [channel]: value };
    setEditingColor(next);
    if (previewEnabled) {
      syncPreviewToLamp(data, true, next);
    }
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
    if (previewEnabled) syncPreviewToLamp(data, true, newPreset);
  };

  const removeSelectedPreset = () => {
    if (!selectedLight || selectedLight.kind !== 'preset' || presets.length <= 1) return;
    const removedName = presets[selectedLight.index]?.name ?? 'Light mode';
    const nextPresets = presets.filter((_, i) => i !== selectedLight.index);
    setSelectedLight(null);
    setActivePreset(0);
    persistSettings({ ...toSettingsInput(data), normalPresets: nextPresets }, `${removedName} removed`);
  };

  const resetCalmingDefaults = () => {
    setSelectedLight(null);
    persistSettings({
      ...toSettingsInput(data),
      warningMinutes: 15,
      colors: { ...calmingColors },
      normalPresets: defaultPresets.map((p) => ({ ...p })),
    }, 'Calming defaults restored');
  };

  const changeCountdown = async (checked: boolean) => {
    if (checked && 'Notification' in window && Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') showToast('On-screen countdown is on. System notifications remain off.');
    }
    persistSettings({ ...toSettingsInput(data), countdownEnabled: checked }, checked ? 'Countdown enabled' : 'Countdown paused');
  };

  const lampOnline = health.data?.status === 'ok' || health.data?.status === 'healthy';
  const activeCount = activeChoices.length;
  const device: DeviceState | undefined = deviceQuery.data;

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

  const activeAthkarColorKey = activeAthkar[0]?.item === 'Morning athkar' ? 'morningAthkar' : 'eveningAthkar';
  const programmedReminderColor = activePrayer
    ? data.colors[activePrayer]
    : activeAthkar.length > 0
      ? data.colors[activeAthkarColorKey]
      : undefined;
  const heroColor: RgbColor = previewEnabled
    ? (selectedLight ? editingColor : (data.demoTop ?? presets[safePresetIndex]))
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
          onChange={(e) => onRgbSliderChange(channel, Number(e.target.value))}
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
        <h1 className="page-title">mishkah settings</h1>
        <p className="subtle" style={{ marginTop: 8 }}>
          {new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(now)}
          {locationName ? ` · ${locationName}` : ''}
        </p>
      </div>
    </div>

    {schedule.error && <div className="subtle" role="status" style={{ marginTop: 14 }} data-testid="status-prayer-schedule-error">
      {schedule.error} <button className="btn btn-quiet btn-small" onClick={() => settingsQuery.refetch()} data-testid="button-retry-prayer-schedule">Retry</button>
    </div>}

    {data.countdownEnabled && countdownTarget && countdownLabel && <div className="countdown-strip" role="status" aria-live="polite" data-testid="status-countdown">
      <Clock3 size={14} />{countdownClock(countdownTarget, now)} left for {countdownLabel}
    </div>}

    <section className="panel hero-panel" style={{ padding: '25px 28px', marginTop: 24 }}>
      <div>
        <div className="eyebrow">Current reminder</div>
        <div style={{ fontSize: 27, fontWeight: 600, letterSpacing: '-.055em', marginTop: 7 }} data-testid="text-current-reminder">
          {currentReminder ?? (data.latitude == null ? 'Set your location' : 'No active reminder')}
        </div>
        <div className="subtle" style={{ marginTop: 4 }} data-testid="text-current-reminder-detail">
          {activePrayer ? `Prayer began at ${fmtTime(activePrayerTime)}` : currentReminder ? 'Active now' : data.latitude == null ? 'Choose a location in Prayer times below.' : 'Your lamp is in a quiet moment.'}
        </div>
        {secondaryReminders.length > 0 && <div className="subtle hero-secondary-reminders" data-testid="text-secondary-reminders">
          Also active · {secondaryReminders.map((entry) => entry.item).join(' · ')}
        </div>}
        <div className="hero-next-prayer" role="status" aria-live="polite" data-testid="status-next-prayer-countdown">
          <span className="eyebrow">Next prayer</span>
          {nextPrayer
            ? <span className="hero-next-prayer-value"><strong>{nextPrayer.name}</strong> in {timeUntilPrayer(nextPrayer.time, now)} <span className="hero-next-prayer-time">· {fmtTime(nextPrayer.time)}</span></span>
            : <span className="subtle">Set a location to calculate prayer times.</span>}
        </div>
        {previewEnabled && <div className="preview-badge" data-testid="status-preview-active">
          <span className="light-pill-dot" style={{ background: asHex(heroColor) }} />
          Previewing {selectedLabel ?? 'lamp light'}
        </div>}
      </div>
      <div className="lamp-ring pulse" aria-label="Lamp glow" data-testid="status-lamp-glow">
        <div className="lamp-core" style={{ background: asHex(heroColor) }} />
      </div>
    </section>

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

    <div className="dashboard-grid" style={{ marginTop: 16 }}>
      {/* Card 1: Prayer times + embedded Prayer schedule settings */}
      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-prayer-times">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginBottom: 12 }}>
          <div>
            <div className="eyebrow">PRAYER TIMES</div>
            <div className="label" style={{ marginTop: 5 }}>Reminder windows</div>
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
            <span className="mono" style={{ fontSize: 12 }}>{fmtTime(p.time)}</span>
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
                <option value={0}>Standard · Shafi</option>
                <option value={1}>Hanafi</option>
              </select>
            </label>
          </div>
          <ToggleRow
            title="Apply prayer time offset"
            detail="Shift all prayer times and their Athkar anchors."
            checked={data.prayerOffsetEnabled}
            onChange={togglePrayerOffset}
            testId="switch-prayer-offset"
          />
          <label className="subtle" style={{ display: 'block', fontSize: 11, marginTop: 12 }}>
            Offset (minutes)
            <input
              className="input"
              type="number"
              min={-720}
              max={720}
              step={1}
              value={prayerOffsetDraft}
              disabled={!data.prayerOffsetEnabled}
              onFocus={() => setPrayerOffsetInputFocused(true)}
              onChange={(e) => setPrayerOffsetDraft(e.target.value)}
              onBlur={commitPrayerOffset}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              data-testid="input-prayer-time-offset"
            />
          </label>
        </div>}
      </section>

      {/* Card 2: Lamp status + all Light settings */}
      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-lamp-light">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
          <div>
            <div className="eyebrow">Lamp status</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 13, fontWeight: 600 }} data-testid="status-lamp-connectivity">
              <span className={`status-dot ${lampOnline ? '' : 'offline'}`} />
              {lampOnline ? 'Sync available' : 'Waiting to sync'}
            </div>
            <div className="subtle" style={{ marginTop: 4, fontSize: 11 }}>
              Ring {device?.a1 ? '1 active' : 'ready'} · {device?.sync ? 'Rings synchronized' : 'Rings independent'}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="subtle" style={{ fontSize: 11, fontWeight: 600 }}>Preview</span>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={previewEnabled}
              aria-label="Toggle light preview"
              onClick={togglePreview}
              data-testid="switch-light-preview"
            ><span /></button>
          </div>
        </div>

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
              const isSelected = selectedLight?.kind === 'preset' ? selectedLight.index === index : (!selectedLight && safePresetIndex === index);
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
              <option value={0}>Turn off urgency</option>
              {[15, 20, 25, 30].map((n) => <option key={n} value={n}>{n} min before</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-quiet btn-small" onClick={resetCalmingDefaults} disabled={save.isPending} data-testid="button-reset-calming">
            Reset defaults
          </button>
        </div>
      </section>
    </div>

    {/* Row 3: Remaining settings in matching cards */}
    <div className="cards-grid" style={{ marginTop: 16 }}>
      {/* Athkar windows card */}
      <section className="panel" style={{ padding: '20px 22px', opacity: athkarNotifsOn ? 1 : 0.48, transition: 'opacity .2s ease' }} aria-disabled={!athkarNotifsOn} data-testid="card-athkar-windows">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <div>
            <div className="eyebrow">Athkar {!athkarNotifsOn ? '· Off' : ''}</div>
            <div className="label" style={{ marginTop: 5 }}>Reminder windows</div>
          </div>
          <span className="subtle" style={{ fontSize: 10 }} role="status" aria-live="polite" data-testid="status-athkar-autosave">
            {windowsDirty ? (save.isPending ? 'Saving…' : 'Saving shortly…') : 'Autosaves'}
          </span>
        </div>
        <div style={{ display: 'grid', gap: 10 }}>
          {morningDraft && <WindowFields name="Morning athkar" value={morningDraft} disabled={!athkarNotifsOn} onChange={(next) => { setMorningDraft(next); setWindowsDirty(true); }} />}
          {eveningDraft && <WindowFields name="Evening athkar" value={eveningDraft} disabled={!athkarNotifsOn} onChange={(next) => { setEveningDraft(next); setWindowsDirty(true); }} />}
        </div>
      </section>

      {/* Preferences & lamp device card */}
      <section className="panel" style={{ padding: '20px 22px' }} data-testid="card-preferences">
        <div className="eyebrow">Preferences & lamp</div>
        <div className="label" style={{ marginTop: 5, marginBottom: 6 }}>Quiet details</div>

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

    {/* Row 4: Completion history card (when enabled) */}
    {data.historyEnabled && <section className="panel" style={{ marginTop: 16, padding: '20px 22px' }} data-testid="card-history">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <div>
          <div className="eyebrow">Recent</div>
          <div className="label" style={{ marginTop: 5 }}>Completion history</div>
        </div>
      </div>
      {historyQuery.isLoading ? <p className="subtle">Loading history…</p> : historyQuery.isError ? <p className="subtle">Completion history is unavailable right now.</p> : historyQuery.data?.length ? historyQuery.data.slice(0, 10).map((entry) => <div className="history-row" key={entry.id}>
        <div>
          <div className="label">{entry.item}</div>
          <div className="subtle history-meta">{new Date(entry.completedAt).toLocaleString()} · {entry.source}</div>
        </div>
        <button type="button" className="btn btn-quiet btn-small" onClick={() => undoHistory(entry)} disabled={undoEntry.isPending} aria-label={`Undo ${entry.item}`} data-testid={`button-undo-${entry.id}`}>
          <RotateCcw size={13} />Undo
        </button>
      </div>) : <p className="subtle" style={{ margin: '6px 0 0' }}>No completions recorded yet.</p>}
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
  useEffect(() => { const timer = window.setInterval(() => setNow(new Date()), 15000); return () => window.clearInterval(timer); }, []);
  const data = settingsQuery.data;
  const locationName = visibleCity(data?.city);
  const activeItems = useMemo(() => {
    if (!data) return [];
    const items = schedule.items;
    const list: { item: string; category: 'prayer' | 'athkar' }[] = [];
    if (data.prayerNotificationsEnabled ?? true) {
      const activePrayer = activePrayerName(items, now);
      if (activePrayer) list.push({ item: activePrayer, category: 'prayer' });
    }
    if (data.athkarNotificationsEnabled ?? true) {
      if (isAthkarWindowActive(data.morningWindow, items, now)) list.push({ item: 'Morning athkar', category: 'athkar' });
      if (isAthkarWindowActive(data.eveningWindow, items, now)) list.push({ item: 'Evening athkar', category: 'athkar' });
    }
    return list;
  }, [data, schedule.items, now]);
  const choices = activeItems.filter((entry) => !historyQuery.data?.some((done) => done.item === entry.item && new Date(done.completedAt).toDateString() === now.toDateString()));
  const chosen = choices[0];
  const record = (entry: { item: string; category: 'prayer' | 'athkar' }) => createEntry.mutate({ data: { item: entry.item, category: entry.category, source: 'NFC Keychain', completedAt: new Date().toISOString() }, params: { lamp: selectedLamp } }, {
    onSuccess: (saved) => { setLastEntry(saved); setNotice(`Logged! ${saved.item} completed at ${fmtTime(new Date(saved.completedAt))}`); client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }) }); client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) }); },
    onError: () => { autoSubmitted.current = false; setNotice('Could not save. Check your connection and try again.'); },
  });
  useEffect(() => {
    if (settingsQuery.isLoading || historyQuery.isLoading || !chosen || lastEntry || createEntry.isPending || autoSubmitted.current) return;
    autoSubmitted.current = true;
    record(chosen);
  }, [chosen?.item, chosen?.category, settingsQuery.isLoading, historyQuery.isLoading, lastEntry, createEntry.isPending]);
  const completeAnother = (option: { item: string; category: 'prayer' | 'athkar' }) => record(option);
  const undo = () => {
    if (!lastEntry) return;
    undoMutation.mutate({ data: { id: lastEntry.id }, params: { lamp: selectedLamp } }, { onSuccess: () => { setLastEntry(null); setNotice('Completion undone'); client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }) }); }, onError: () => setNotice('Could not undo this completion.') });
  };
  if (settingsQuery.isLoading) return <LoadingPage />;
  return <Layout narrow>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Link href="/" className="btn btn-small btn-quiet" aria-label="Back to companion" data-testid="link-tap-back"><ArrowLeft size={15} /></Link><span className="eyebrow">Quick completion</span></div>
    <div style={{ textAlign: 'center', padding: '42px 0 34px' }}><div className="lamp-ring" style={{ margin: '0 auto 24px', width: 124, height: 124 }}><div className="lamp-core" /></div><div className="eyebrow">{lastEntry ? 'Completion saved' : 'This moment'}</div><h1 className="page-title" style={{ marginTop: 9 }}>{lastEntry ? 'Logged!' : chosen?.item ?? 'No active reminder'}</h1>
      <p className="subtle" style={{ maxWidth: 300, margin: '12px auto 0' }}>{lastEntry ? `Logged! ${lastEntry.item} completed at ${fmtTime(new Date(lastEntry.completedAt))}` : chosen ? 'Saving this active reminder now.' : 'There is no uncompleted prayer or athkar window right now.'}</p>
    </div>
    {settingsQuery.isError && <ErrorNotice message="We couldn't load your current reminder." retry={() => settingsQuery.refetch()} />}
    {createEntry.isError && <ErrorNotice message="Your completion was not saved." retry={() => chosen && record(chosen)} />}
    {activeItems.length > 1 && <section className="panel" style={{ padding: 15, marginBottom: 12 }}><div className="eyebrow" style={{ marginBottom: 5 }}>Also active</div><div className="subtle" style={{ fontSize: 10 }}>One tap completes prayer first. Each reminder is saved separately.</div>{choices.filter((option) => option.item !== lastEntry?.item).map((option) => <button className="btn reminder-choice" key={option.item} onClick={() => completeAnother(option)} disabled={undoMutation.isPending || createEntry.isPending} data-testid={`button-complete-additional-${option.item.toLowerCase().replaceAll(' ', '-')}`}>Complete {option.item}<ChevronRight size={14} /></button>)}</section>}
    {chosen && !lastEntry && <button className="btn btn-primary" style={{ width: '100%', minHeight: 52, fontSize: 13 }} onClick={() => record(chosen)} disabled={createEntry.isPending} data-testid="button-tap-complete">{createEntry.isPending ? 'Saving…' : 'Mark complete'}<Check size={16} /></button>}
    {lastEntry && <button className="btn" style={{ width: '100%', marginTop: 9 }} onClick={undo} disabled={undoMutation.isPending} data-testid="button-tap-undo"><RotateCcw size={14} />{undoMutation.isPending ? 'Undoing…' : 'Undo completion'}</button>}
    {notice && <div className="subtle" role="status" style={{ textAlign: 'center', marginTop: 14 }} data-testid="status-tap-notice">{notice}</div>}
    <div className="subtle" style={{ textAlign: 'center', fontSize: 10, marginTop: 27, display: 'flex', justifyContent: 'center', gap: 6, alignItems: 'center' }}><Clock3 size={12} />mishkah{locationName ? ` · ${locationName}` : ''}</div>
  </Layout>;
}

function Router() {
  return <RoutedErrorBoundary><Switch>
    <Route path="/" component={Home} />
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
