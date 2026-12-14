import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetLampHistoryQueryKey,
  getGetLampSettingsQueryKey,
  useGetLampHistory,
  useGetLampSettings,
  useUndoLampHistoryEntry,
} from '@workspace/api-client-react';
import type { LampHistoryEntry } from '@workspace/api-client-react';
import { ArrowLeft, CalendarDays, List, RotateCcw } from 'lucide-react';
import { Calendar } from '@/components/ui/calendar';
import { formatClockTime } from '@/lib/time-format';

function localDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatDay(date: Date) {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

function formatRange(start: Date, end: Date) {
  const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  return `${new Intl.DateTimeFormat(undefined, options).format(start)} – ${new Intl.DateTimeFormat(undefined, { ...options, year: 'numeric' }).format(end)}`;
}

function HistoryLog({
  days,
  isLoading,
  isError,
  emptyMessage,
  use24HourTime,
  undoPending,
  onUndo,
}: {
  days: [string, LampHistoryEntry[]][];
  isLoading: boolean;
  isError: boolean;
  emptyMessage: string;
  use24HourTime: boolean;
  undoPending: boolean;
  onUndo: (entry: LampHistoryEntry) => void;
}) {
  if (isLoading) return <p className="subtle">Loading history…</p>;
  if (isError) return <p className="subtle" role="alert" data-testid="status-history-error">Completion history is unavailable right now.</p>;
  if (!days.length) return <p className="subtle history-empty" data-testid="text-history-empty">{emptyMessage}</p>;

  return days.map(([key, dayEntries]) => {
    const [year, month, day] = key.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    return (
      <section className="history-day" key={key} data-testid={`group-history-day-${key}`}>
        <div className="history-day-heading">
          <h2>{formatDay(date)}</h2>
          <span className="subtle">{dayEntries.length} {dayEntries.length === 1 ? 'completion' : 'completions'}</span>
        </div>
        {dayEntries.map((entry) => (
          <div
            className={`history-row${entry.earlyCompletion ? ' history-row-early' : ''}`}
            key={entry.id}
            data-testid={`row-history-entry-${entry.id}`}
          >
            <div>
              <div className={`label${entry.earlyCompletion ? ' history-label-early' : ''}`}>
                {entry.earlyCompletion ? <span className="history-early-emoji" aria-hidden="true">🎉</span> : null}
                <span>{entry.item}</span>
                {entry.earlyCompletion ? <span className="history-early-badge">Within 30m</span> : null}
              </div>
              <div className="subtle history-meta">
                {formatClockTime(new Date(entry.completedAt), use24HourTime)} · {entry.source}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-quiet btn-small"
              onClick={() => onUndo(entry)}
              disabled={undoPending}
              aria-label={`Undo ${entry.item}`}
              data-testid={`button-history-undo-${entry.id}`}
            >
              <RotateCcw size={13} /> Undo
            </button>
          </div>
        ))}
      </section>
    );
  });
}

export default function HistoryPage({ lampId }: { lampId: string }) {
  const queryClient = useQueryClient();
  const settingsQuery = useGetLampSettings({ lamp: lampId }, {
    query: {
      queryKey: getGetLampSettingsQueryKey({ lamp: lampId }),
      retry: 1,
    },
  });
  const use24HourTime = settingsQuery.data?.use24HourTime ?? false;
  const [range] = useState(() => {
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 29);
    return { start, end };
  });
  const params = useMemo(() => ({
    lamp: lampId,
    from: range.start.toISOString(),
    to: range.end.toISOString(),
  }), [lampId, range]);
  const historyQuery = useGetLampHistory(params, {
    query: {
      queryKey: getGetLampHistoryQueryKey(params),
      retry: 1,
    },
  });
  const undoEntry = useUndoLampHistoryEntry();
  const [viewMode, setViewMode] = useState<'list' | 'calendar'>('list');
  const [selectedDate, setSelectedDate] = useState<Date>(() => new Date());
  const entries = historyQuery.data ?? [];
  const entriesByDay = useMemo(() => {
    const grouped = new Map<string, LampHistoryEntry[]>();
    for (const entry of entries) {
      const key = localDateKey(new Date(entry.completedAt));
      const dayEntries = grouped.get(key) ?? [];
      dayEntries.push(entry);
      grouped.set(key, dayEntries);
    }
    return [...grouped.entries()].sort(([a], [b]) => b.localeCompare(a));
  }, [entries]);
  const datesWithEntries = useMemo(
    () => entriesByDay.map(([key]) => {
      const [year, month, day] = key.split('-').map(Number);
      return new Date(year, month - 1, day);
    }),
    [entriesByDay],
  );
  const selectedDays = selectedDate
    ? entriesByDay.filter(([key]) => key === localDateKey(selectedDate))
    : [];

  const undoHistory = (entry: LampHistoryEntry) => {
    undoEntry.mutate(
      { data: { id: entry.id }, params: { lamp: lampId } },
      { onSuccess: () => queryClient.invalidateQueries({ queryKey: getGetLampHistoryQueryKey() }) },
    );
  };

  return (
    <div className="shell">
      <header className="topbar">
        <Link href="/" className="brand" aria-label="Back to mishkah home" data-testid="link-history-home">
          <img src={`${import.meta.env.BASE_URL}mishkah-mark.png`} alt="" className="brand-mark-img" />
          <span>mishkah</span>
        </Link>
      </header>
      <main className="content history-page">
        <Link href="/" className="btn btn-quiet btn-small history-back" data-testid="link-history-back">
          <ArrowLeft size={14} /> Back
        </Link>
        <div className="history-page-heading">
          <div>
            <div className="eyebrow">Your recent activity</div>
            <h1 className="page-title">Completion history</h1>
            <p className="subtle history-range">{formatRange(range.start, range.end)}</p>
          </div>
          <div className="history-view-switch" role="group" aria-label="History view">
            <button
              type="button"
              className={`history-view-option ${viewMode === 'list' ? 'is-active' : ''}`}
              aria-pressed={viewMode === 'list'}
              onClick={() => setViewMode('list')}
              data-testid="button-history-list-view"
            >
              <List size={14} /> List
            </button>
            <button
              type="button"
              className={`history-view-option ${viewMode === 'calendar' ? 'is-active' : ''}`}
              aria-pressed={viewMode === 'calendar'}
              onClick={() => setViewMode('calendar')}
              data-testid="button-history-calendar-view"
            >
              <CalendarDays size={14} /> Calendar
            </button>
          </div>
        </div>

        {viewMode === 'calendar' ? <div className="history-layout">
          <section className="panel history-calendar-panel" aria-labelledby="history-calendar-title">
            <div className="eyebrow" id="history-calendar-title">Calendar</div>
            <p className="subtle history-calendar-hint">Select a day to view its completions.</p>
            <Calendar
              mode="single"
              selected={selectedDate}
              onSelect={(date) => { if (date) setSelectedDate(date); }}
              disabled={[{ before: range.start }, { after: range.end }]}
              modifiers={{ hasEntries: datesWithEntries }}
              modifiersClassNames={{ hasEntries: 'history-calendar-marked' }}
              className="history-calendar"
              data-testid="calendar-history"
            />
            <div className="history-calendar-legend"><span /> Days with completions</div>
          </section>
          <section className="panel history-list-panel" aria-label="Selected day completions">
            <HistoryLog
              days={selectedDays}
              isLoading={historyQuery.isLoading}
              isError={historyQuery.isError}
              emptyMessage={selectedDate ? `No completions recorded on ${formatDay(selectedDate)}.` : 'Select a day to view its completions.'}
              use24HourTime={use24HourTime}
              undoPending={undoEntry.isPending}
              onUndo={undoHistory}
            />
          </section>
        </div> : <section className="panel history-list-panel history-list-full" aria-label="Completion log">
          <HistoryLog
            days={entriesByDay}
            isLoading={historyQuery.isLoading}
            isError={historyQuery.isError}
            emptyMessage="No completions recorded in the last 30 days."
            use24HourTime={use24HourTime}
            undoPending={undoEntry.isPending}
            onUndo={undoHistory}
          />
        </section>}
      </main>
    </div>
  );
}
