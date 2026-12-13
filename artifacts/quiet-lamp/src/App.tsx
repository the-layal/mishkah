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
import type { AthkarWindow, DeviceState, LampHistoryEntry, LampSettings, LampSettingsInput, RgbColor, SavedColorPalette } from '@workspace/api-client-react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Clock3, LocateFixed, RotateCcw } from 'lucide-react';

const queryClient = new QueryClient();
const lampStorageKey = 'quiet-lamp-device-id';
const lampIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
type LampScope = { lampId: string | null; connectLamp: (lampId: string) => void };
const LampScopeContext = createContext<LampScope | null>(null);
const prayerNames = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
const anchorNames = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
const methodNames: Record<number, string> = { 0: 'Shia Ithna-Ansari', 1: 'Karachi', 2: 'ISNA', 3: 'Muslim World League', 4: 'Umm Al-Qura', 5: 'Egyptian', 7: 'Institute of Geophysics, Tehran', 8: 'Gulf Region', 9: 'Kuwait', 10: 'Qatar', 11: 'Singapore', 12: 'France', 13: 'Turkey', 14: 'Russia', 15: 'Moonsighting Committee' };
const colorNames: Record<string, string> = { Fajr: 'Fajr', Dhuhr: 'Dhuhr', Asr: 'Asr', Maghrib: 'Maghrib', Isha: 'Isha', morningAthkar: 'Morning athkar', eveningAthkar: 'Evening athkar', done: 'Completed', alert: 'Warning alert' };
const defaults: LampSettingsInput = {
  city: 'London', latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London', calculationMethod: 3, asrMethod: 0,
  warningMinutes: 10, historyEnabled: true, countdownEnabled: true, demoMode: false,
  demoTop: { r: 115, g: 150, b: 138 }, demoBottom: { r: 200, g: 144, b: 112 }, previewRing: 1,
  colors: { Fajr: { r: 95, g: 132, b: 151 }, Sunrise: { r: 135, g: 154, b: 126 }, Dhuhr: { r: 219, g: 181, b: 126 }, Asr: { r: 177, g: 133, b: 115 }, Maghrib: { r: 189, g: 122, b: 102 }, Isha: { r: 113, g: 113, b: 155 }, morningAthkar: { r: 126, g: 158, b: 142 }, eveningAthkar: { r: 133, g: 126, b: 160 }, done: { r: 105, g: 151, b: 126 }, alert: { r: 194, g: 123, b: 94 } },
  morningWindow: { mode: 'anchors', startAnchor: 'Fajr', startOffset: 0, endAnchor: 'Sunrise', endOffset: 120, startTime: '05:00', endTime: '09:00' },
  eveningWindow: { mode: 'anchors', startAnchor: 'Asr', startOffset: 0, endAnchor: 'Isha', endOffset: 0, startTime: '16:00', endTime: '21:00' },
  normalPresets: [{ name: 'Soft', r: 219, g: 190, b: 145 }, { name: 'Warm', r: 255, g: 176, b: 105 }, { name: 'Daylight', r: 214, g: 223, b: 206 }, { name: 'Rest', r: 123, g: 159, b: 155 }, { name: 'Dim', r: 117, g: 111, b: 104 }],
  savedPalettes: [],
};

type ScheduleItem = { name: string; time: Date; timezone?: string };
type Schedule = { items: ScheduleItem[]; error: string | null };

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
  useEffect(() => {
    let cancelled = false;
    if (lat == null || lon == null) return;
    setSchedule((prev) => ({ ...prev, error: '' }));
    const url = `https://api.aladhan.com/v1/timings?latitude=${lat}&longitude=${lon}&method=${method}&school=${asrMethod}`;
    fetch(url).then((res) => {
      if (!res.ok) throw new Error('Prayer times could not be reached.');
      return res.json();
    }).then((data) => { if (!cancelled) setSchedule({ items: parsePrayerTimes(data), error: '' }); })
      .catch(() => { if (!cancelled) setSchedule((prev) => ({ ...prev, error: 'Prayer times are temporarily unavailable.' })); });
    return () => { cancelled = true; };
  }, [lat, lon, method, asrMethod]);
  return schedule;
}

function fmtTime(date?: Date) {
  return date ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date) : '—';
}
function countdownClock(date: Date, now: Date) {
  const seconds = Math.max(0, Math.floor((date.getTime() - now.getTime()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
function asHex(color?: RgbColor) {
  if (!color) return '#78968a';
  return `#${[color.r, color.g, color.b].map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join('')}`;
}
function fromHex(value: string): RgbColor {
  const hex = value.replace('#', '');
  return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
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
function eventKey(item: string, day = new Date()) {
  return `${item}:${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`;
}

function Header() {
  return <header className="topbar">
    <Link href="/" className="brand" aria-label="Quiet Lamp home" data-testid="link-brand-home"><span className="brand-mark" />Quiet Lamp</Link>
  </header>;
}

function Layout({ children, narrow = false }: { children: ReactNode; narrow?: boolean }) {
  return <div className="shell"><Header /><main className={`content ${narrow ? 'narrow' : ''}`}>{children}</main></div>;
}

function LoadingPage() {
  return <Layout><div className="eyebrow">Quiet Lamp Companion</div><div className="skeleton" style={{ height: 42, width: 260, marginTop: 14 }} /><div className="panel" style={{ padding: 24, marginTop: 28 }}><div className="skeleton" style={{ height: 120 }} /></div></Layout>;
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
  const showToast = (text: string) => setToast(text);
  const node = toast ? <Toast text={toast} onClose={() => setToast('')} /> : null;
  return { showToast, node };
}

function Home() {
  const client = useQueryClient();
  const { lampId } = useLampScope();
  const selectedLamp = lampId ?? 'lamp_01';
  const settingsQuery = useGetLampSettings({ lamp: selectedLamp }, { query: { queryKey: getGetLampSettingsQueryKey({ lamp: selectedLamp }), retry: 1 } });
  const historyQuery = useGetLampHistory({ lamp: selectedLamp, limit: 100 }, { query: { queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }), retry: 1, refetchInterval: 15000 } });
  const deviceQuery = useGetDeviceState({ lamp: selectedLamp }, { query: { queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }), retry: 1, refetchInterval: 15000 } });
  const health = useHealthCheck({ query: { queryKey: getHealthCheckQueryKey(), retry: 1, refetchInterval: 30000 } });
  const schedule = usePrayerSchedule(settingsQuery.data);
  const createEntry = useCreateLampHistoryEntry();
  const [now, setNow] = useState(new Date());
  const [activePreset, setActivePreset] = useState(0);
  const { showToast, node } = useToastMessage();
  useEffect(() => { const t = window.setInterval(() => setNow(new Date()), 1000); return () => window.clearInterval(t); }, []);

  const data = settingsQuery.data;
  const prayerItems = schedule.items;
  const nextPrayer = prayerItems.find((p) => prayerNames.includes(p.name) && p.time > now)
    ?? (() => {
      const fajr = prayerItems.find((p) => p.name === 'Fajr');
      return fajr ? { ...fajr, time: new Date(fajr.time.getTime() + 24 * 60 * 60 * 1000) } : undefined;
    })();
  const activeAthkar = data ? [
    ...(isAthkarWindowActive(data.morningWindow, prayerItems, now) ? [{ item: 'Morning athkar', category: 'athkar' as const }] : []),
    ...(isAthkarWindowActive(data.eveningWindow, prayerItems, now) ? [{ item: 'Evening athkar', category: 'athkar' as const }] : []),
  ] : [];
  const completedToday = historyQuery.data ?? [];
  const activePrayer = activePrayerName(prayerItems, now);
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
        await registration.showNotification('Quiet Lamp', {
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

  const invalidate = () => {
    client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }) });
    client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) });
  };
  const completeItem = (item: string, category: 'prayer' | 'athkar') => {
    createEntry.mutate({ data: { item, category, source: 'App', completedAt: new Date().toISOString() }, params: { lamp: selectedLamp } }, {
      onSuccess: () => { invalidate(); showToast(`${item} marked complete`); },
      onError: () => showToast('Could not save this completion. Try again.'),
    });
  };
  if (settingsQuery.isLoading) return <LoadingPage />;
  if (!data) return <Layout><div className="eyebrow">Quiet Lamp Companion</div><h1 className="page-title">A softer way to keep time.</h1><ErrorNotice message="Your lamp settings could not be loaded." retry={() => settingsQuery.refetch()} /></Layout>;

  const lampOnline = health.data?.status === 'ok' || health.data?.status === 'healthy';
  const activeCount = activeChoices.length;
  const device: DeviceState | undefined = deviceQuery.data;
  return <Layout>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start' }}>
      <div><div className="eyebrow">A little light, in good time</div><h1 className="page-title">Your day, gently held.</h1>
        <p className="subtle" style={{ marginTop: 8 }}>{new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(now)}{data.city ? ` · ${data.city}` : ''}</p>
      </div>
      <a href="#settings" className="btn btn-small" aria-label="Adjust companion" data-testid="link-settings-short">Adjust</a>
    </div>
    {schedule.error && <div className="subtle" role="status" style={{ marginTop: 14 }} data-testid="status-prayer-schedule-error">{schedule.error} <button className="btn btn-quiet btn-small" onClick={() => settingsQuery.refetch()} data-testid="button-retry-prayer-schedule">Retry</button></div>}
    {data.countdownEnabled && countdownTarget && countdownLabel && <div className="countdown-strip" role="status" aria-live="polite" data-testid="status-countdown"><Clock3 size={14} />{countdownClock(countdownTarget, now)} left for {countdownLabel}</div>}

    <section className="panel hero-panel" style={{ padding: '25px 28px', marginTop: 27 }}>
      <div>
        <div className="eyebrow">Next reminder</div>
        <div style={{ fontSize: 27, fontWeight: 600, letterSpacing: '-.055em', marginTop: 7 }}>{nextPrayer?.name ?? (activeChoices[0]?.item ?? (data.latitude == null ? 'Set your location' : 'No reminder ahead'))}</div>
        <div className="subtle" style={{ marginTop: 4 }}>{nextPrayer ? `At ${fmtTime(nextPrayer.time)}` : data.latitude == null ? 'Choose a location to calculate prayer times.' : 'Your lamp is in a quiet moment.'}</div>
        {data.latitude == null && <a href="#settings" className="btn btn-small" style={{ marginTop: 12 }} data-testid="link-choose-location">Choose location <ChevronRight size={13} /></a>}
      </div>
      <div className="lamp-ring pulse" aria-label="Lamp glow" data-testid="status-lamp-glow"><div className="lamp-core" style={{ background: asHex(data.normalPresets[activePreset]) }} /></div>
    </section>

    <div className="dashboard-grid" style={{ marginTop: 16 }}>
      <section className="panel" style={{ padding: '20px 22px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 11 }}>
          <div><div className="eyebrow">Today</div><div className="label" style={{ marginTop: 5 }}>Prayer times</div></div>
          <div className="subtle" style={{ fontSize: 11 }}>{methodNames[data.calculationMethod] ?? `Method ${data.calculationMethod}`}</div>
        </div>
        {schedule.items.length ? schedule.items.filter((p) => prayerNames.includes(p.name)).map((p, i) => {
          const passed = p.time < now && i !== 0;
          const done = completedToday.some((entry) => entry.item === p.name && new Date(entry.completedAt).toDateString() === now.toDateString());
          return <div key={p.name} className="prayer-row" data-testid={`row-prayer-${p.name.toLowerCase()}`}>
            <span className="label" style={{ color: passed ? 'hsl(var(--muted-foreground))' : undefined }}>{p.name}</span>
            {done ? <span className="subtle" style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 11 }}><Check size={13} />Done</span> : <span />}
            <span className="mono" style={{ fontSize: 12 }}>{fmtTime(p.time)}</span>
          </div>;
        }) : schedule.error ? <p className="subtle">Prayer times are unavailable right now.</p> : <div className="location-empty"><p className="subtle">Choose a location below to see prayer times.</p></div>}
      </section>

      <section className="panel" style={{ padding: '20px 20px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
        <div>
          <div className="eyebrow">Lamp status</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginTop: 11, fontSize: 13, fontWeight: 600 }} data-testid="status-lamp-connectivity"><span className={`status-dot ${lampOnline ? '' : 'offline'}`} />{lampOnline ? 'Sync available' : 'Waiting to sync'}</div>
          <div className="subtle" style={{ marginTop: 8, fontSize: 11 }}>Ring {device?.a1 ? '1 active' : 'ready'} <span style={{ margin: '0 6px' }}>·</span> {device?.sync ? 'Rings synchronized' : 'Rings independent'}</div>
          <div className="rule" style={{ margin: '18px 0 15px' }} />
          <div className="eyebrow">Light</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            {(data.normalPresets ?? []).slice(0, 5).map((preset, index) => <button key={preset.name} className={`btn btn-small ${activePreset === index ? 'btn-primary' : ''}`} aria-label={`Select ${preset.name} light preset`} title={preset.name} onClick={() => setActivePreset(index)} data-testid={`button-preset-${index + 1}`}><span style={{ width: 9, height: 9, borderRadius: 20, background: asHex(preset) }} />{preset.name}</button>)}
          </div>
        </div>
        <a href="#settings" className="btn btn-quiet btn-small" style={{ marginTop: 16, justifyContent: 'flex-start' }} data-testid="link-adjust-light">Adjust light</a>
      </section>
    </div>

    <section className="panel" style={{ marginTop: 16, padding: '20px 22px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
       <div><div className="eyebrow">When you’re ready</div><div className="label" style={{ marginTop: 5 }}>{primaryActive?.item ?? 'Nothing waiting right now'}</div><div className="subtle" style={{ fontSize: 11, marginTop: 4 }}>{activeCount > 1 ? 'One tap completes prayer first; other active reminders stay here.' : primaryActive ? 'Mark this moment complete' : 'The next reminder will appear here.'}</div></div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
         {activeChoices.map((entry, index) => <button key={entry.item} className={`btn ${index === 0 ? 'btn-primary' : ''}`} disabled={createEntry.isPending} onClick={() => completeItem(entry.item, entry.category)} data-testid={`button-complete-${entry.item.toLowerCase().replaceAll(' ', '-')}`}>{createEntry.isPending ? 'Saving…' : index === 0 ? `Complete ${entry.item}` : `Also complete ${entry.item}`} {index === 0 && <Check size={15} />}</button>)}
        <Link href="/tap" className="btn btn-small" data-testid="link-fast-tap">Quick tap <ChevronRight size={14} /></Link>
      </div>
    </section>

    <footer style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginTop: 20, flexWrap: 'wrap' }}>
      <div className="subtle" style={{ fontSize: 11, display: 'flex', alignItems: 'center', gap: 6 }}><LocateFixed size={13} />{data.city || 'Location not set'} <span>·</span>{methodNames[data.calculationMethod] ?? 'Calculation method'}</div>
       {data.historyEnabled && <HistoryStrip entries={historyQuery.data ?? []} lampId={selectedLamp} />}
    </footer>
    {historyQuery.isError && data.historyEnabled && <p className="subtle">Completion history is unavailable right now.</p>}
    {createEntry.isError && <ErrorNotice message="We couldn't save that completion." retry={() => primaryActive && completeItem(primaryActive.item, primaryActive.category)} />}
    {node}
    <Settings />
    <section className="panel verse-card" aria-labelledby="verse-reference" data-testid="card-quran-verse">
      <div className="eyebrow" id="verse-reference">An-Nur · 24:35</div>
      <p className="verse-text">
        Allah is the Light of the heavens and the earth. <mark className="verse-highlight">The example of His light is like a niche within which is a lamp</mark>, the lamp is within glass, the glass as if it were a pearly [white] star lit from [the oil of] a blessed olive tree, neither of the east nor of the west, whose oil would almost glow even if untouched by fire. Light upon light. Allah guides to His light whom He wills. And Allah presents examples for the people, and Allah is Knowing of all things.
      </p>
      <div className="subtle verse-attribution">Translation · Sahih International</div>
    </section>
   </Layout>;
}

function HistoryStrip({ entries, lampId }: { entries: LampHistoryEntry[]; lampId: string }) {
  const client = useQueryClient();
  const undoMutation = useUndoLampHistoryEntry();
  const latest = [...entries].sort((a, b) => +new Date(b.completedAt) - +new Date(a.completedAt))[0];
  if (!latest) return <span className="subtle" style={{ fontSize: 11 }}>No completions yet</span>;
  return <span className="subtle" style={{ fontSize: 11, display: 'flex', alignItems: 'center', gap: 8 }}>Last: {latest.item} · {fmtTime(new Date(latest.completedAt))}
     <button className="btn btn-quiet btn-small" aria-label="Undo latest completion" onClick={() => undoMutation.mutate({ data: { id: latest.id }, params: { lamp: lampId } }, { onSuccess: () => { client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey({ lamp: lampId, limit: 100 }) }); } })} data-testid="button-undo-latest"><RotateCcw size={13} />Undo</button>
  </span>;
}

function ColorField({ title, value, onChange }: { title: string; value?: RgbColor; onChange: (color: RgbColor) => void }) {
  const color = value ?? { r: 120, g: 160, b: 150 };
  return <div className="color-field">
    <div className="color-line">
      <span className="subtle" style={{ fontSize: 12, color: 'hsl(var(--foreground))' }}>{title}</span>
      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><span className="mono subtle" style={{ fontSize: 10 }}>{color.r}, {color.g}, {color.b}</span><input className="color-input" type="color" value={asHex(color)} onChange={(e) => onChange(fromHex(e.target.value))} aria-label={`${title} color swatch`} data-testid={`input-color-${title.toLowerCase().replaceAll(' ', '-')}`} /></span>
    </div>
    <details className="rgb-details">
      <summary data-testid={`toggle-rgb-${title.toLowerCase().replaceAll(' ', '-')}`}>RGB sliders</summary>
      <div className="rgb-sliders">
        {(['r', 'g', 'b'] as const).map((channel) => <label key={channel} className="rgb-slider-row">
          <span>{channel.toUpperCase()}</span><input type="range" min="0" max="255" value={color[channel]} onChange={(event) => onChange({ ...color, [channel]: Number(event.target.value) })} aria-label={`${title} ${channel.toUpperCase()} value`} data-testid={`slider-color-${title.toLowerCase().replaceAll(' ', '-')}-${channel}`} /><output>{color[channel]}</output>
        </label>)}
      </div>
    </details>
  </div>;
}

function WindowFields({ name, value, onChange }: { name: string; value: AthkarWindow; onChange: (next: AthkarWindow) => void }) {
  const anchors = ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
  return <div className="panel" style={{ padding: 18, marginTop: 10 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}><div className="label">{name}</div><select className="select" style={{ width: 130, minHeight: 34, fontSize: 11 }} value={value.mode} onChange={(e) => onChange({ ...value, mode: e.target.value as AthkarWindow['mode'] })} aria-label={`${name} window mode`} data-testid={`select-${name.toLowerCase()}-mode`}><option value="anchors">Prayer anchors</option><option value="clock">Clock times</option></select></div>
    {value.mode === 'clock' ? <div className="field-grid" style={{ marginTop: 14 }}>
       <label className="subtle" style={{ fontSize: 11 }}>From<input className="input" type="time" value={value.startTime} onChange={(e) => onChange({ ...value, startTime: e.target.value })} data-testid={`input-${name.toLowerCase().replaceAll(' ', '-')}-start-time`} /></label>
       <label className="subtle" style={{ fontSize: 11 }}>Until<input className="input" type="time" value={value.endTime} onChange={(e) => onChange({ ...value, endTime: e.target.value })} data-testid={`input-${name.toLowerCase().replaceAll(' ', '-')}-end-time`} /></label>
    </div> : <div className="field-grid" style={{ marginTop: 14 }}>
       <label className="subtle" style={{ fontSize: 11 }}>Starts after<select className="select" value={value.startAnchor} onChange={(e) => onChange({ ...value, startAnchor: e.target.value as AthkarWindow['startAnchor'] })} data-testid={`select-${name.toLowerCase().replaceAll(' ', '-')}-start-anchor`}>{anchors.map((a) => <option key={a}>{a}</option>)}</select></label>
       <label className="subtle" style={{ fontSize: 11 }}>Start offset (minutes)<input className="input" type="number" min="-720" max="720" value={value.startOffset} onChange={(e) => onChange({ ...value, startOffset: Number(e.target.value) })} data-testid={`input-${name.toLowerCase().replaceAll(' ', '-')}-start-offset`} /></label>
       <label className="subtle" style={{ fontSize: 11 }}>Ends after<select className="select" value={value.endAnchor} onChange={(e) => onChange({ ...value, endAnchor: e.target.value as AthkarWindow['endAnchor'] })} data-testid={`select-${name.toLowerCase().replaceAll(' ', '-')}-end-anchor`}>{anchors.map((a) => <option key={a}>{a}</option>)}</select></label>
       <label className="subtle" style={{ fontSize: 11 }}>End offset (minutes)<input className="input" type="number" min="-720" max="720" value={value.endOffset} onChange={(e) => onChange({ ...value, endOffset: Number(e.target.value) })} data-testid={`input-${name.toLowerCase().replaceAll(' ', '-')}-end-offset`} /></label>
    </div>}
  </div>;
}

function SettingsSection({ id, number, title, children, action, defaultOpen = false }: { id: string; number: string; title: string; children: ReactNode; action?: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = `settings-content-${id}`;
  return <section className="settings-section">
    <div className="section-head settings-section-head">
      <button type="button" className="settings-section-toggle" aria-expanded={open} aria-controls={contentId} onClick={() => setOpen((value) => !value)} data-testid={`toggle-section-${id}`}>
        <span><span className="eyebrow">{number}</span><span className="label settings-section-title">{title}</span></span>
        <ChevronDown size={16} className={`settings-section-chevron ${open ? 'is-open' : ''}`} aria-hidden="true" />
      </button>
      {action}
    </div>
    <div id={contentId} className="settings-section-content" hidden={!open}>{children}</div>
  </section>;
}

function Settings() {
  const client = useQueryClient();
  const { lampId, connectLamp } = useLampScope();
  const selectedLamp = lampId ?? 'lamp_01';
  const [nextLampId, setNextLampId] = useState(selectedLamp);
  const settingsQuery = useGetLampSettings({ lamp: selectedLamp }, { query: { queryKey: getGetLampSettingsQueryKey({ lamp: selectedLamp }), retry: 1 } });
  const deviceQuery = useGetDeviceState({ lamp: selectedLamp }, { query: { queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }), retry: 1 } });
  const historyQuery = useGetLampHistory({ lamp: selectedLamp, limit: 100 }, { query: { queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }), retry: 1, refetchInterval: 30000 } });
  const save = useSaveLampSettings();
  const undoEntry = useUndoLampHistoryEntry();
  const [draft, setDraft] = useState<LampSettingsInput>(defaults);
  const [search, setSearch] = useState('');
  const [places, setPlaces] = useState<{ name: string; latitude: number; longitude: number; country?: string }[]>([]);
  const [placeLoading, setPlaceLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [paletteName, setPaletteName] = useState('');
  const [previewColors, setPreviewColors] = useState<Record<string, RgbColor> | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const lastSyncedDemo = useRef('');
  const initializedLamp = useRef<string | null>(null);
  const stored = settingsQuery.data;
  useEffect(() => setNextLampId(selectedLamp), [selectedLamp]);
  useEffect(() => {
    if (stored && initializedLamp.current !== selectedLamp) {
      initializedLamp.current = selectedLamp;
      setDraft({ city: stored.city, latitude: stored.latitude, longitude: stored.longitude, timezone: stored.timezone, calculationMethod: stored.calculationMethod, asrMethod: stored.asrMethod, warningMinutes: stored.warningMinutes, historyEnabled: stored.historyEnabled, countdownEnabled: stored.countdownEnabled, demoMode: stored.demoMode, demoTop: stored.demoTop, demoBottom: stored.demoBottom, previewRing: stored.previewRing, colors: stored.colors, morningWindow: stored.morningWindow, eveningWindow: stored.eveningWindow, normalPresets: stored.normalPresets, savedPalettes: stored.savedPalettes ?? [] });
    }
  }, [stored, selectedLamp]);
  useEffect(() => {
    if (deviceQuery.data?.spin1 || deviceQuery.data?.spin2) {
      setDraft((current) => current.previewRing ? { ...current, previewRing: 0 } : current);
    }
  }, [deviceQuery.data?.spin1, deviceQuery.data?.spin2]);
  const setField = <K extends keyof LampSettingsInput>(key: K, value: LampSettingsInput[K]) => setDraft((prev) => ({ ...prev, [key]: value }));
  const updateColor = (key: string, color: RgbColor) => setDraft((prev) => ({ ...prev, colors: { ...prev.colors, [key]: color } }));
  const searchPlaces = async () => {
    if (search.trim().length < 2) { setPlaces([]); return; }
    setPlaceLoading(true);
    try {
      const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(search.trim())}&count=5&language=en&format=json`);
      if (!res.ok) throw new Error();
      const data = await res.json();
      setPlaces((data.results ?? []).map((p: any) => ({ name: p.name, latitude: p.latitude, longitude: p.longitude, country: p.country })));
      if (!(data.results ?? []).length) setMessage('No places found. Try another city.');
    } catch { setMessage('Place search is unavailable. You can use device location instead.'); }
    finally { setPlaceLoading(false); }
  };
  const locate = () => {
    if (!navigator.geolocation) { setMessage('Location is not available in this browser.'); return; }
    navigator.geolocation.getCurrentPosition((pos) => setDraft((prev) => ({ ...prev, latitude: pos.coords.latitude, longitude: pos.coords.longitude, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, city: 'Current location' })), () => setMessage('Location permission was not granted.'), { enableHighAccuracy: false, timeout: 10000 });
  };
  const saveSettings = () => save.mutate({ data: draft, params: { lamp: selectedLamp } }, {
    onSuccess: (result: LampSettings) => { client.setQueryData(getGetLampSettingsQueryKey({ lamp: selectedLamp }), result); client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) }); setMessage('Settings saved'); },
    onError: () => setMessage('Settings could not be saved. Please try again.'),
  });
  const demoSignature = JSON.stringify([draft.demoMode, draft.demoTop, draft.demoBottom, draft.previewRing]);
  const storedDemoSignature = stored ? JSON.stringify([stored.demoMode, stored.demoTop, stored.demoBottom, stored.previewRing]) : '';
  useEffect(() => {
    if (!stored || demoSignature === storedDemoSignature || demoSignature === lastSyncedDemo.current) return;
    const timer = window.setTimeout(() => {
      lastSyncedDemo.current = demoSignature;
      save.mutate({ data: draft, params: { lamp: selectedLamp } }, {
        onSuccess: (result: LampSettings) => {
          client.setQueryData(getGetLampSettingsQueryKey({ lamp: selectedLamp }), result);
          client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) });
          setMessage('Demo light synced');
        },
        onError: () => setMessage('Demo light could not sync. Use Save settings to retry.'),
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [stored, draft, demoSignature, storedDemoSignature, selectedLamp]);
  const setPresetName = (index: number, name: string) => setDraft((prev) => ({ ...prev, normalPresets: prev.normalPresets.map((preset, i) => i === index ? { ...preset, name } : preset) }));
  const onDemoColor = (index: number, color: RgbColor) => setDraft((prev) => ({ ...prev, [index === 0 ? 'demoTop' : 'demoBottom']: color }));
  const addPreset = () => setDraft((prev) => {
    if (prev.normalPresets.length >= 5) return prev;
    const { name: _lastName, ...color } = prev.normalPresets[prev.normalPresets.length - 1];
    return { ...prev, normalPresets: [...prev.normalPresets, { ...color, name: `Preset ${prev.normalPresets.length + 1}` }] };
  });
  const removePreset = (index: number) => setDraft((prev) => prev.normalPresets.length <= 1 ? prev : ({
    ...prev,
    normalPresets: prev.normalPresets.filter((_, i) => i !== index),
  }));
  const resetCalmingDefaults = () => {
    setDraft((prev) => ({
      ...prev,
      warningMinutes: 5,
      colors: {
        Fajr: { r: 125, g: 174, b: 187 },
        Dhuhr: { r: 244, g: 190, b: 127 },
        Asr: { r: 229, g: 147, b: 109 },
        Maghrib: { r: 156, g: 135, b: 188 },
        Isha: { r: 107, g: 124, b: 173 },
        morningAthkar: { r: 230, g: 191, b: 117 },
        eveningAthkar: { r: 137, g: 149, b: 187 },
        done: { r: 120, g: 255, b: 120 },
        alert: { r: 194, g: 123, b: 94 },
      },
      morningWindow: { mode: 'anchors', startAnchor: 'Fajr', startOffset: 0, endAnchor: 'Sunrise', endOffset: 30, startTime: '05:00', endTime: '08:00' },
      eveningWindow: { mode: 'anchors', startAnchor: 'Asr', startOffset: 0, endAnchor: 'Maghrib', endOffset: 15, startTime: '16:00', endTime: '19:00' },
      normalPresets: [
        { name: 'Cool daylight', r: 210, g: 235, b: 255 },
        { name: 'Neutral white', r: 255, g: 220, b: 165 },
        { name: 'Cozy warm', r: 255, g: 165, b: 70 },
      ],
    }));
    setMessage('Calming defaults restored');
  };
  const previewRotation = (ring: 1 | 2) => setField('previewRing', ring);
  const changeCountdown = async (checked: boolean) => {
    if (checked && 'Notification' in window && Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') setMessage('On-screen countdown is on. System notifications remain off.');
    }
    setField('countdownEnabled', checked);
  };
  const undoHistory = (entry: LampHistoryEntry) => undoEntry.mutate({ data: { id: entry.id }, params: { lamp: selectedLamp } }, {
    onSuccess: () => {
      client.invalidateQueries({ queryKey: getGetLampHistoryQueryKey({ lamp: selectedLamp, limit: 100 }) });
      client.invalidateQueries({ queryKey: getGetDeviceStateQueryKey({ lamp: selectedLamp }) });
      setMessage(`${entry.item} completion undone`);
    },
    onError: () => setMessage('Could not undo this completion.'),
  });
  const selectPlace = (place: { name: string; latitude: number; longitude: number; country?: string }) => {
    setDraft((prev) => ({ ...prev, city: place.name, latitude: place.latitude, longitude: place.longitude, timezone: null }));
    setPlaces([]); setSearch(''); setMessage(`${place.name} selected`);
  };
   if (settingsQuery.isLoading) return <section className="companion-settings" id="settings"><div className="eyebrow">A few preferences</div><div className="skeleton" style={{ height: 100, marginTop: 14 }} /></section>;
   if (!stored) return <section className="companion-settings" id="settings"><div className="eyebrow">A few preferences</div><ErrorNotice message="Settings couldn't be loaded." retry={() => settingsQuery.refetch()} /></section>;
  const device = deviceQuery.data;
   const persistPaletteDraft = (next: LampSettingsInput, success: string) => save.mutate({ data: next, params: { lamp: selectedLamp } }, {
     onSuccess: (result) => { client.setQueryData(getGetLampSettingsQueryKey({ lamp: selectedLamp }), result); setDraft((current) => ({ ...current, savedPalettes: result.savedPalettes ?? next.savedPalettes })); setMessage(success); },
     onError: () => setMessage('Palette could not be saved. Please try again.'),
   });
   const savePalette = () => {
     const name = paletteName.trim();
     if (!name) { setMessage('Add a palette name first.'); return; }
     if ((draft.savedPalettes ?? []).length >= 12) { setMessage('Remove a palette before saving another.'); return; }
     const palette: SavedColorPalette = { id: `palette-${Date.now().toString(36)}`, name: name.slice(0, 40), colors: { ...draft.colors } };
     const next = { ...draft, savedPalettes: [...(draft.savedPalettes ?? []), palette] };
     setDraft(next); setPaletteName('');
     persistPaletteDraft({ city: stored.city, latitude: stored.latitude, longitude: stored.longitude, timezone: stored.timezone, calculationMethod: stored.calculationMethod, asrMethod: stored.asrMethod, warningMinutes: stored.warningMinutes, historyEnabled: stored.historyEnabled, countdownEnabled: stored.countdownEnabled, demoMode: stored.demoMode, demoTop: stored.demoTop, demoBottom: stored.demoBottom, previewRing: stored.previewRing, colors: stored.colors, morningWindow: stored.morningWindow, eveningWindow: stored.eveningWindow, normalPresets: stored.normalPresets, savedPalettes: next.savedPalettes }, 'Palette saved');
   };
   const applyPalette = (palette: SavedColorPalette) => {
     setDraft((current) => ({ ...current, colors: { ...current.colors, ...palette.colors } }));
     setPreviewColors({ ...draft.colors, ...palette.colors }); setPreviewing(true);
     setMessage(`${palette.name} applied to the draft`);
   };
   const deletePalette = (palette: SavedColorPalette) => {
     const next = { ...draft, savedPalettes: (draft.savedPalettes ?? []).filter((saved) => saved.id !== palette.id) };
     setDraft(next);
     persistPaletteDraft({ city: stored.city, latitude: stored.latitude, longitude: stored.longitude, timezone: stored.timezone, calculationMethod: stored.calculationMethod, asrMethod: stored.asrMethod, warningMinutes: stored.warningMinutes, historyEnabled: stored.historyEnabled, countdownEnabled: stored.countdownEnabled, demoMode: stored.demoMode, demoTop: stored.demoTop, demoBottom: stored.demoBottom, previewRing: stored.previewRing, colors: stored.colors, morningWindow: stored.morningWindow, eveningWindow: stored.eveningWindow, normalPresets: stored.normalPresets, savedPalettes: next.savedPalettes }, `${palette.name} deleted`);
   };
   return <section className="companion-settings" id="settings" aria-label="Companion settings">
        <div className="settings-intro"><div><div className="eyebrow">Your companion</div><div className="label" style={{ marginTop: 5 }}>Small choices, kept here</div></div><span className="subtle" style={{ fontSize: 11 }} data-testid="text-connected-lamp">{device ? 'Lamp connected' : deviceQuery.isError ? 'Lamp not responding' : 'Checking lamp'}</span></div>

       <SettingsSection id="device" number="00 · Device" title="Switch lamp">
       <section className="panel" style={{ padding: 18 }}>
       <div style={{ display: 'flex', gap: 8, alignItems: 'end' }}>
         <label className="subtle" style={{ fontSize: 11, flex: 1 }}>Lamp ID<input className="input" value={nextLampId} onChange={(event) => setNextLampId(event.target.value)} maxLength={64} autoCapitalize="none" autoCorrect="off" spellCheck={false} data-testid="input-switch-lamp-id" /></label>
         <button className="btn btn-small" onClick={() => {
           const next = nextLampId.trim();
           if (!lampIdPattern.test(next)) { setMessage('Use 1–64 letters, numbers, underscores, or hyphens.'); return; }
           connectLamp(next);
           setMessage(`Switched to ${next}`);
         }} disabled={nextLampId.trim() === selectedLamp} data-testid="button-switch-lamp">Switch</button>
       </div>
       </section>
       </SettingsSection>

     <SettingsSection id="prayer-schedule" number="01 · Time & place" title="Prayer schedule" defaultOpen>
     <section className="panel" style={{ padding: 18 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'end' }}><label className="subtle" style={{ fontSize: 11, flex: 1 }}>Find a city<input className="input" placeholder="Search city" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void searchPlaces(); } }} data-testid="input-city-search" /></label><button className="btn btn-small" onClick={() => void searchPlaces()} disabled={placeLoading} data-testid="button-search-city">{placeLoading ? 'Searching' : 'Search'}</button></div>
      {places.length > 0 && <div style={{ marginTop: 8, border: '1px solid hsl(var(--border))', borderRadius: 10, overflow: 'hidden' }}>{places.map((p, i) => <button key={`${p.name}-${i}`} className="btn btn-quiet" style={{ width: '100%', justifyContent: 'flex-start', borderRadius: 0, border: 0, borderBottom: '1px solid hsl(var(--border))' }} onClick={() => selectPlace(p)} data-testid={`button-place-${i}`}>{p.name}{p.country ? `, ${p.country}` : ''}</button>)}</div>}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 13, gap: 12 }}><div><div className="label">{draft.city || 'Location not set'}</div><div className="subtle" style={{ fontSize: 10, marginTop: 3 }}>{draft.latitude != null && draft.longitude != null ? `${draft.latitude.toFixed(3)}, ${draft.longitude.toFixed(3)}` : 'Use city search or device location'}</div></div><button className="btn btn-small" onClick={locate} data-testid="button-use-location"><LocateFixed size={14} />Use location</button></div>
       <label className="subtle" style={{ display: 'block', fontSize: 11, marginTop: 15 }}>Calculation method<select className="select" value={draft.calculationMethod} onChange={(e) => setField('calculationMethod', Number(e.target.value))} data-testid="select-calculation-method">{Object.entries(methodNames).map(([key, value]) => <option value={key} key={key}>{value}</option>)}</select></label>
       <label className="subtle" style={{ display: 'block', fontSize: 11, marginTop: 12 }}>Asr calculation<select className="select" value={draft.asrMethod} onChange={(e) => setField('asrMethod', Number(e.target.value) as 0 | 1)} data-testid="select-asr-method"><option value={0}>Standard · Shafi</option><option value={1}>Hanafi</option></select></label>
     </section>
     </SettingsSection>

     <SettingsSection id="reminder-light" number="02 · Reminder light" title="Color demo mode">
    <section className="panel" style={{ padding: '9px 18px' }}>
      {Object.entries(colorNames).map(([key, name]) => <ColorField key={key} title={name} value={draft.colors[key]} onChange={(color) => updateColor(key, color)} />)}
       <div className="palette-preview">
         <span className="palette-preview-orb" aria-hidden="true" style={{ background: asHex((previewing ? previewColors : null)?.Fajr ?? draft.colors.Fajr) }} data-testid="status-color-preview-glow" />
         <div style={{ minWidth: 0, flex: 1 }}>
           <div className="label">Color demo mode</div>
           <div className="subtle" style={{ fontSize: 10 }}>{previewing ? 'Local preview · lamp unchanged' : 'Preview colors here before saving'}</div>
           {previewing && <div className="palette-swatches" style={{ marginTop: 7 }} data-testid="status-color-preview-swatches">{Object.entries(previewColors ?? draft.colors).filter(([key]) => colorNames[key]).map(([key, color]) => <span key={key} className="palette-swatch" title={colorNames[key]} style={{ background: asHex(color) }} />)}</div>}
         </div>
         <button className="btn btn-small" onClick={() => { setPreviewColors({ ...draft.colors }); setPreviewing(true); }} data-testid="button-preview-colors">Preview</button>
         {previewing && <button className="btn btn-quiet btn-small" onClick={() => setPreviewing(false)} data-testid="button-close-color-preview">Close</button>}
       </div>
       <div style={{ padding: '12px 0 5px' }}>
         <div className="label" style={{ marginBottom: 8 }}>Saved palettes</div>
         {(draft.savedPalettes ?? []).length > 0 ? (draft.savedPalettes ?? []).map((palette) => <div className="palette-row" key={palette.id} data-testid={`row-palette-${palette.id}`}>
           <div style={{ minWidth: 0, flex: 1 }}>
             <div className="label">{palette.name}</div>
             <div className="palette-swatches" style={{ marginTop: 6 }}>{Object.entries(palette.colors).filter(([key]) => colorNames[key]).map(([key, color]) => <span key={key} className="palette-swatch" title={colorNames[key]} style={{ background: asHex(color) }} />)}</div>
           </div>
           <div className="palette-actions">
             <button className="btn btn-small" onClick={() => applyPalette(palette)} data-testid={`button-apply-palette-${palette.id}`}>Apply</button>
             <button className="btn btn-quiet btn-small" onClick={() => deletePalette(palette)} disabled={save.isPending} aria-label={`Delete ${palette.name} palette`} data-testid={`button-delete-palette-${palette.id}`}>Delete</button>
           </div>
         </div>) : <div className="subtle" style={{ fontSize: 10, padding: '4px 0 9px' }} data-testid="empty-saved-palettes">No saved palettes</div>}
         <div style={{ display: 'flex', gap: 8, marginTop: 9 }}>
           <input className="input" value={paletteName} maxLength={40} onChange={(event) => setPaletteName(event.target.value)} aria-label="Palette name" placeholder="Name this palette" data-testid="input-palette-name" />
           <button className="btn btn-small" onClick={savePalette} disabled={save.isPending || (draft.savedPalettes ?? []).length >= 12} data-testid="button-save-palette">{save.isPending ? 'Saving…' : 'Save palette'}</button>
         </div>
       </div>
      <label className="subtle" style={{ display: 'block', fontSize: 11, padding: '12px 0 5px' }}>Urgency duration<select className="select" value={draft.warningMinutes} onChange={(e) => setField('warningMinutes', Number(e.target.value) as LampSettingsInput['warningMinutes'])} data-testid="select-urgency-duration">{[5, 10, 15, 30].map((n) => <option key={n} value={n}>{n} minutes before prayer</option>)}</select></label>
      <button className="btn btn-quiet btn-small" style={{ marginTop: 10 }} onClick={resetCalmingDefaults} data-testid="button-reset-calming">Reset to calming defaults</button>
     </section>
     </SettingsSection>

     <SettingsSection id="athkar" number="03 · Athkar" title="Reminder windows">
    <WindowFields name="Morning athkar" value={draft.morningWindow} onChange={(next) => setField('morningWindow', next)} />
    <WindowFields name="Evening athkar" value={draft.eveningWindow} onChange={(next) => setField('eveningWindow', next)} />
     </SettingsSection>

     <SettingsSection id="presets" number="04 · Everyday glow" title="Normal-light presets">
    <section className="panel" style={{ padding: '6px 16px' }}>
      {draft.normalPresets.slice(0, 5).map((preset, index) => <div key={`${index}-${preset.name}`} className="preset-editor">
        <div className="preset-heading">
          <input className="input" value={preset.name} maxLength={40} onChange={(e) => setPresetName(index, e.target.value)} aria-label={`Preset ${index + 1} name`} data-testid={`input-preset-name-${index + 1}`} />
          <button className="btn btn-quiet btn-small" onClick={() => removePreset(index)} disabled={draft.normalPresets.length <= 1} aria-label={`Remove ${preset.name}`} data-testid={`button-remove-preset-${index + 1}`}>Remove</button>
        </div>
        <ColorField title={`${preset.name} color`} value={preset} onChange={(color) => setDraft((prev) => ({ ...prev, normalPresets: prev.normalPresets.map((item, i) => i === index ? { ...item, ...color } : item) }))} />
      </div>)}
      <button className="btn btn-small" onClick={addPreset} disabled={draft.normalPresets.length >= 5} style={{ margin: '12px 0' }} data-testid="button-add-preset">Add preset</button>
     </section>
     </SettingsSection>

     <SettingsSection id="demo" number="05 · Lamp check" title="Lamp test mode" action={<button className="switch" role="switch" aria-checked={draft.demoMode} onClick={() => setField('demoMode', !draft.demoMode)} aria-label="Toggle lamp test mode" data-testid="switch-demo-mode"><span /></button>}>
    {draft.demoMode && <section className="panel" style={{ padding: 18 }}>
      <div className="subtle" style={{ fontSize: 11, marginBottom: 12 }}>Ring colors sync as you adjust them.</div>
      {[{ color: draft.demoTop, ring: 2, title: 'Top ring' }, { color: draft.demoBottom, ring: 1, title: 'Bottom ring' }].map(({ color, ring, title }, index) => <div key={ring} className="demo-ring">
        <ColorField title={`${title} · Ring ${ring}`} value={color} onChange={(c) => onDemoColor(index, c)} />
        <button className="btn btn-small" style={{ marginTop: 7 }} onClick={() => previewRotation(ring as 1 | 2)} data-testid={`button-preview-rotation-${ring}`}><RotateCcw size={13} />Preview complete rotation</button>
      </div>)}
      <p className="subtle" style={{ fontSize: 10, marginBottom: 0 }}>Device state: {device ? `sync ${device.sync} · rings ${device.a1}/${device.a2}` : deviceQuery.isError ? 'Not available' : 'Checking…'}</p>
     </section>}
     </SettingsSection>

     <SettingsSection id="preferences" number="06 · Preferences" title="Quiet details">
    <section className="panel" style={{ padding: '4px 17px' }}>
      <ToggleRow title="Completion history" detail="Keep a small record of completed reminders" checked={draft.historyEnabled} onChange={(checked) => setField('historyEnabled', checked)} testId="switch-history" />
      <ToggleRow title="Countdown notifications" detail="On-screen timer and system banner" checked={draft.countdownEnabled} onChange={(checked) => void changeCountdown(checked)} testId="switch-countdown" />
     </section>
     </SettingsSection>
     {draft.historyEnabled && <SettingsSection id="history" number="Recent" title="Completion history">
      {historyQuery.isLoading ? <p className="subtle">Loading history…</p> : historyQuery.isError ? <p className="subtle">History is unavailable right now.</p> : historyQuery.data?.length ? historyQuery.data.map((entry) => <div className="history-row" key={entry.id}>
        <div><div className="label">{entry.item}</div><div className="subtle history-meta">{new Date(entry.completedAt).toLocaleString()} · {entry.source}</div></div>
        <button className="btn btn-quiet btn-small" onClick={() => undoHistory(entry)} disabled={undoEntry.isPending} aria-label={`Undo ${entry.item}`} data-testid={`button-undo-${entry.id}`}><RotateCcw size={13} />Undo</button>
      </div>) : <p className="subtle">No completions recorded yet.</p>}
     </SettingsSection>}

    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 20, gap: 8 }}>
      <button className="btn btn-primary" onClick={saveSettings} disabled={save.isPending} data-testid="button-save-settings">{save.isPending ? 'Saving…' : 'Save settings'} <Check size={14} /></button>
    </div>
    {message && <Toast text={message} onClose={() => setMessage('')} />}
    {save.isError && <ErrorNotice message="The settings were not saved." retry={saveSettings} />}
   </section>;
}

function ToggleRow({ title, detail, checked, onChange, testId }: { title: string; detail: string; checked: boolean; onChange: (checked: boolean) => void; testId: string }) {
  return <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '13px 0', borderBottom: '1px solid hsl(var(--border))' }}><div><div className="label">{title}</div><div className="subtle" style={{ fontSize: 10, marginTop: 3 }}>{detail}</div></div><button className="switch" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} aria-label={title} data-testid={testId}><span /></button></div>;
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
  const activeItems = useMemo(() => {
    if (!data) return [];
    const items = schedule.items;
    const activePrayer = activePrayerName(items, now);
    const list: { item: string; category: 'prayer' | 'athkar' }[] = [];
    if (activePrayer) list.push({ item: activePrayer, category: 'prayer' });
    if (isAthkarWindowActive(data.morningWindow, items, now)) list.push({ item: 'Morning athkar', category: 'athkar' });
    if (isAthkarWindowActive(data.eveningWindow, items, now)) list.push({ item: 'Evening athkar', category: 'athkar' });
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
    <div className="subtle" style={{ textAlign: 'center', fontSize: 10, marginTop: 27, display: 'flex', justifyContent: 'center', gap: 6, alignItems: 'center' }}><Clock3 size={12} />Quiet Lamp · {data?.city || 'Location not set'}</div>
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
    <div className="eyebrow">Quiet Lamp Companion</div>
    <h1 className="page-title" style={{ marginTop: 8 }}>Connect Your Lamp</h1>
    <p className="subtle" style={{ marginTop: 8 }}>Enter the Lamp ID to open its companion.</p>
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
