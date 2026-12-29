/** Billing calendar. Everything is UTC and every boundary falls on the hour. */
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const floorHour = (t: number): number => Math.floor(t / HOUR) * HOUR;
export const nextHour = (t: number): number => Math.ceil(t / HOUR) * HOUR;
export const utc = (y: number, m: number, d: number, h = 0, min = 0): number => Date.UTC(y, m - 1, d, h, min);

const daysInMonth = (y: number, m0: number): number => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

/** The anchor day inside a month, clamped: day 31 lands on 30 April and 28 February. */
function anchorIn(y: number, m0: number, day: number): number {
  const base = new Date(Date.UTC(y, m0, 1));
  const yy = base.getUTCFullYear();
  const mm = base.getUTCMonth();
  return Date.UTC(yy, mm, Math.min(day, daysInMonth(yy, mm)));
}

export function anchorAfter(t: number, day: number): number {
  const d = new Date(t);
  for (let i = 0; ; i++) {
    const a = anchorIn(d.getUTCFullYear(), d.getUTCMonth() + i, day);
    if (a > t) return a;
  }
}

/** The full billing month that contains t; proration is always measured against it. */
export function nominalPeriod(t: number, day: number): { start: number; end: number } {
  const end = anchorAfter(t, day);
  const e = new Date(end);
  const start = anchorIn(e.getUTCFullYear(), e.getUTCMonth() - 1, day);
  return { start, end };
}

/** Move forward by calendar months, keeping the time of day. */
export function addMonths(t: number, n: number): number {
  const d = new Date(t);
  const date = anchorIn(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate());
  return date + (t - Math.floor(t / DAY) * DAY);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number): string => String(n).padStart(2, '0');
export const fmtDate = (t: number): string => {
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
export const fmtDay = (t: number): string => {
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};
export const fmtMonth = (t: number): string => {
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
export const fmtTime = (t: number): string => {
  const d = new Date(t);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
};
export const fmtStamp = (t: number): string => `${fmtDate(t)}, ${fmtTime(t)}`;
/** Period ends are exclusive; people read inclusive dates. */
export const fmtRange = (start: number, end: number): string => {
  const last = end - 1;
  return fmtDate(start) === fmtDate(last) ? fmtDate(start) : `${fmtDay(start)} – ${fmtDate(last)}`;
};
