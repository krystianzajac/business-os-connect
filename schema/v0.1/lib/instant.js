// The one strict time for heartbeats (RM-MC-013): RFC 3339 date-time with a time and a zone, or nothing. No dependencies, so a
// receiver (Mission Control) uses this same file, pinned by its hash, and the two can never disagree about what a time is.
// Accepted: 2026-01-10T11:55:00Z, 2026-01-10T11:55:00.123Z, 2026-01-10T12:55:00+01:00. Refused: a date alone, no zone, no seconds,
// a space or lower-case t or z, a day the month lacks, hour 24, a leap second, an offset beyond 23:59, anything not a string.
const INSTANT = /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
const daysIn = (y, m) => [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

/** Milliseconds since the epoch for a strict instant; NaN for anything else. Never throws. */
export function parseInstant(v) {
  const m = typeof v === 'string' ? INSTANT.exec(v) : null;
  if (!m) return NaN;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return NaN;
  return Date.parse(v);
}

/** True for a strict instant only. */
export const isInstant = (v) => Number.isFinite(parseInstant(v));
