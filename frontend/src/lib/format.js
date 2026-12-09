// Date formatting for the UI: en-IN, always in Indian Standard Time so every viewer sees the same instant the same way.

const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: 'Asia/Kolkata',
});
const dateOnly = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

/** @param {string | number | Date | null | undefined} value @param {Intl.DateTimeFormat} fmt */
function safe(value, fmt) {
  if (value === null || value === undefined) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '-' : fmt.format(d);
}

/** @param {string | number | Date | null | undefined} value e.g. "2 Dec 2026, 2:00 am" */
export const formatDateTime = (value) => safe(value, dateTime);
/** @param {string | number | Date | null | undefined} value e.g. "2 Dec 2026" */
export const formatDate = (value) => safe(value, dateOnly);
