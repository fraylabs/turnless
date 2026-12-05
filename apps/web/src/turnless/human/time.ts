/**
 * One way to write times on Turnless screens. Rows: "17m ago" within the hour,
 * "11:16 PM" today, "Yesterday 11:16 PM", "Tue 11:16 PM" within a week, "Oct 6"
 * this year, "Oct 6, 2025" before. Day headings: "Today", "Yesterday",
 * "Tuesday, Oct 6". Never an ISO string or a time zone name.
 */
const startOfDay = (ms: number) => {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};
const DAY = 24 * 60 * 60 * 1000;
const daysBetween = (ms: number, now: number) =>
  Math.round((startOfDay(now) - startOfDay(ms)) / DAY);

export function formatWhen(iso: string | null | undefined, now: number): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return "";
  const time = new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const ago = now - ms;
  // A few seconds "in the future" is clock skew between the app and the Board.
  if (ago > -5 * 60_000 && ago < 60 * 60 * 1000) {
    const minutes = Math.floor(Math.max(ago, 0) / 60_000);
    return minutes < 1 ? "Just now" : `${minutes}m ago`;
  }
  const days = daysBetween(ms, now);
  if (days === 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  if (days > 1 && days < 7)
    return `${new Date(ms).toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Date(ms).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Heading for a group of rows from one local day. */
export function formatDay(iso: string, now: number): string {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? Date.parse(`${iso}T12:00:00`) : Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const days = daysBetween(ms, now);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Local calendar day key (YYYY-MM-DD) for grouping. */
export function localDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** ISO-8601 stamps inside agent-written text, rewritten as local short times. */
export function humanizeStamps(text: string, now: number): string {
  return text.replace(
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\b/g,
    (stamp) => formatWhen(stamp, now) || stamp,
  );
}
