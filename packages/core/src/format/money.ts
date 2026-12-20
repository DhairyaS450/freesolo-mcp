/** Money is always shown as dollars with two decimals, converted from cents (PRD 11). */

export function formatUsd(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return 'unknown';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${rest}`;
}

/** Parse a dollar amount from a string or number into whole cents. Returns undefined when it is not a valid, non-negative amount. */
export function usdToCents(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n * 100);
}

/** Read a cents value from an API field that might be a number or a numeric string. */
export function readCents(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()))
    return Math.round(Number(value));
  return undefined;
}
