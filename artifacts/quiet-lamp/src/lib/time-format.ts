export function formatClockTime(date?: Date, use24HourTime = false) {
  if (!date) return '—';
  const options: Intl.DateTimeFormatOptions = use24HourTime
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { hour: 'numeric', minute: '2-digit' };
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

export function formatDateTime(date: Date, use24HourTime = false) {
  const options: Intl.DateTimeFormatOptions = use24HourTime
    ? { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  return new Intl.DateTimeFormat(undefined, options).format(date);
}
