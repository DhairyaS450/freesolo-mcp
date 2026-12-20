/**
 * Times that cannot be formatted (v-money-5). A JavaScript Date holds at most 8.64e15 ms
 * from 1970. Beyond that, `toISOString` throws, so every reader here must say "unreadable"
 * instead of throwing. A throw after a paid start would hide the job id from the user.
 */
import { describe, expect, it } from 'vitest';
import { formatRelative, formatTime, toEpochMs, toIso } from '../src/format/time.js';

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const MAX_DATE_MS = 8.64e15;

describe('toEpochMs and toIso with values too large for a date', () => {
  it.each([
    ['nanoseconds since 1970', 1.797e18],
    ['a string of digits', '100000000000000000000'],
    ['one second past the last valid date', MAX_DATE_MS + 1000],
    ['the same, as a string', String(MAX_DATE_MS + 1000)],
    ['an ISO string past the last valid date', '+275760-09-13T00:00:01Z'],
    ['the largest number', Number.MAX_VALUE],
  ])('treats %s as unreadable, without throwing', (_label, value) => {
    expect(toEpochMs(value)).toBeUndefined();
    expect(() => toIso(value)).not.toThrow();
    expect(toIso(value)).toBeUndefined();
    expect(formatRelative(value, NOW)).toBeUndefined();
    expect(formatTime(value, NOW)).toBe('unknown');
  });

  it('keeps the last valid date', () => {
    expect(toEpochMs(MAX_DATE_MS)).toBe(MAX_DATE_MS);
    expect(toIso(MAX_DATE_MS)).toBe('+275760-09-13T00:00:00Z');
    expect(toEpochMs('+275760-09-13T00:00:00Z')).toBe(MAX_DATE_MS);
  });

  it('treats a Date that holds no time as unreadable', () => {
    expect(toEpochMs(new Date(Number.NaN))).toBeUndefined();
    expect(toIso(new Date(Number.NaN))).toBeUndefined();
  });

  it('still reads the usual forms', () => {
    expect(toIso(NOW)).toBe('2026-12-20T12:00:00Z');
    expect(toIso(NOW / 1000)).toBe('2026-12-20T12:00:00Z');
    expect(toIso('2026-12-17T17:45:47.717+00:00')).toBe('2026-12-17T17:45:47Z');
    expect(toIso('2026-12-20 12:00:00')).toBe('2026-12-20T12:00:00Z');
  });
});
