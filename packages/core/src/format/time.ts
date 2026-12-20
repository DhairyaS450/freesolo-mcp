/** Times are shown as ISO 8601 UTC plus a relative phrase (PRD 11). */

/**
 * The largest distance from 1970 that a JavaScript Date can hold, in milliseconds. A value
 * further out cannot be formatted, so it is treated as unreadable.
 */
const MAX_DATE_MS = 8.64e15;

/**
 * Accepts ISO strings, epoch seconds, or epoch milliseconds. Returns epoch milliseconds, or
 * undefined. A number too large for a Date, for example nanoseconds, is undefined too.
 */
export function toEpochMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Anything below 1e11 is seconds (that is the year 5138 in seconds, 1973 in milliseconds).
    const ms = value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    return Math.abs(ms) <= MAX_DATE_MS ? ms : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return toEpochMs(Number(trimmed));
    // A timestamp without a zone is treated as UTC, which is what the API emits.
    const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
    const looksIso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed);
    const parsed = Date.parse(looksIso && !hasZone ? `${trimmed.replace(' ', 'T')}Z` : trimmed);
    return Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS ? parsed : undefined;
  }
  return undefined;
}

/** ISO 8601 UTC without milliseconds. Undefined for a value that cannot be read or formatted. Never throws. */
export function toIso(value: unknown): string | undefined {
  const ms = toEpochMs(value);
  if (ms === undefined) return undefined;
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** "3 minutes", "2 hours", "5 days". Always positive. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(Math.abs(ms) / 1000));
  if (seconds < 60) return plural(seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24)
    return restMinutes
      ? `${plural(hours, 'hour')} ${plural(restMinutes, 'minute')}`
      : plural(hours, 'hour');
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${plural(days, 'day')} ${plural(restHours, 'hour')}` : plural(days, 'day');
}

/** "2 hours ago" or "in 5 minutes". */
export function formatRelative(value: unknown, nowMs: number): string | undefined {
  const ms = toEpochMs(value);
  if (ms === undefined) return undefined;
  const delta = nowMs - ms;
  if (Math.abs(delta) < 5000) return 'just now';
  return delta > 0 ? `${formatDuration(delta)} ago` : `in ${formatDuration(delta)}`;
}

/** "2026-12-20T10:00:00Z (2 hours ago)". Returns the fallback when the value is missing or unparseable. */
export function formatTime(value: unknown, nowMs: number, fallback = 'unknown'): string {
  const iso = toIso(value);
  if (!iso) return fallback;
  return `${iso} (${formatRelative(value, nowMs)})`;
}

/** Elapsed time between two instants. If `end` is missing, measures up to now. */
export function formatElapsed(start: unknown, end: unknown, nowMs: number): string | undefined {
  const a = toEpochMs(start);
  if (a === undefined) return undefined;
  const b = toEpochMs(end) ?? nowMs;
  return formatDuration(b - a);
}
