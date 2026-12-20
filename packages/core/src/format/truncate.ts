/**
 * Output size limits (PRD 11).
 * Status text stays short. No single tool result goes past about 20,000 characters.
 * Whenever something is cut, the output says how much and how to get the rest.
 */

export const STATUS_TEXT_LIMIT = 1500;
export const RESULT_CHAR_LIMIT = 20_000;

export interface Truncated {
  text: string;
  truncated: boolean;
  /** Characters removed. */
  omitted: number;
}

/** Keep the start of the text. */
export function truncateHead(text: string, limit: number, hint?: string): Truncated {
  if (text.length <= limit) return { text, truncated: false, omitted: 0 };
  const omitted = text.length - limit;
  const note = `\n[truncated: ${omitted.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters cut${hint ? `. ${hint}` : ''}]`;
  return { text: text.slice(0, limit) + note, truncated: true, omitted };
}

/** Keep the end of the text. Used for logs, where the newest lines matter most. */
export function truncateTail(text: string, limit: number, hint?: string): Truncated {
  if (text.length <= limit) return { text, truncated: false, omitted: 0 };
  const omitted = text.length - limit;
  const note = `[truncated: ${omitted.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters cut from the start${hint ? `. ${hint}` : ''}]\n`;
  return { text: note + text.slice(text.length - limit), truncated: true, omitted };
}

/** One line, at most `limit` characters, with an ellipsis when cut. */
export function oneLine(value: unknown, limit = 200): string {
  const text = (typeof value === 'string' ? value : value == null ? '' : safeStringify(value))
    .replace(/\s+/g, ' ')
    .trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** What `safeStringify` returns for a value that neither JSON nor String() can write. */
export const UNPRINTABLE = '[a value that cannot be shown]';

/** JSON for a value. Never throws: a cycle or a value nested too deep gets a short stand-in. */
export function safeStringify(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? String(value);
  } catch {
    // String() runs out of stack on the same deep arrays that JSON.stringify does.
    try {
      return String(value);
    } catch {
      return UNPRINTABLE;
    }
  }
}

/** Last `count` lines of a block of text. */
export function tailLines(text: string, count: number): { lines: string[]; total: number } {
  const all = text.replace(/\r\n/g, '\n').split('\n');
  if (all.length > 0 && all[all.length - 1] === '') all.pop();
  return { lines: count >= all.length ? all : all.slice(all.length - count), total: all.length };
}

export interface ShrinkResult<T> {
  value: T;
  truncated: boolean;
  /** Human-readable notes about what was cut. */
  notes: string[];
}

/**
 * Shrink a JSON-like value until its serialized size fits the budget.
 * Long strings are cut first, then long arrays are shortened from the end.
 * The shape is kept, so `structuredContent` stays valid for whoever reads it.
 */
export function shrinkToBudget<T>(
  value: T,
  budget = RESULT_CHAR_LIMIT,
  pagingHint?: string,
): ShrinkResult<T> {
  const size = (v: unknown) => safeStringify(v).length;
  if (size(value) <= budget) return { value, truncated: false, notes: [] };

  const notes: string[] = [];
  let current: unknown = value;
  const stringLimits = [4000, 1500, 500, 200];
  const arrayLimits = [100, 50, 20, 10, 5, 2];

  const cutStrings = (node: unknown, limit: number): unknown => {
    if (typeof node === 'string') {
      return node.length > limit
        ? `${node.slice(0, limit)}… [${node.length - limit} more characters]`
        : node;
    }
    if (Array.isArray(node)) return node.map((n) => cutStrings(n, limit));
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, cutStrings(v, limit)]));
    }
    return node;
  };

  const cutArrays = (node: unknown, limit: number, path: string): unknown => {
    if (Array.isArray(node)) {
      const kept = node.length > limit ? node.slice(0, limit) : node;
      if (node.length > limit)
        notes.push(`${path || 'list'}: kept ${limit} of ${node.length} items`);
      return kept.map((n, i) => cutArrays(n, limit, `${path}[${i}]`));
    }
    if (node && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => [k, cutArrays(v, limit, path ? `${path}.${k}` : k)]),
      );
    }
    return node;
  };

  // Every pass cuts the original value, not the output of the pass before it, so the
  // counts in the markers and notes are the real ones.
  for (const limit of stringLimits) {
    current = cutStrings(value, limit);
    if (size(current) <= budget) {
      notes.push(`long text fields were cut to ${limit} characters`);
      return finish(current as T, notes, pagingHint);
    }
  }
  const shortStrings = current;
  notes.push('long text fields were cut to 200 characters');
  for (const limit of arrayLimits) {
    notes.length = 1;
    current = cutArrays(shortStrings, limit, '');
    if (size(current) <= budget) return finish(current as T, dedupe(notes), pagingHint);
  }
  // Still too large: give up on structure and report that plainly.
  return finish(
    { truncated: true, note: 'Result was too large to return even after cutting.' } as unknown as T,
    ['the whole result was dropped because it could not be shrunk enough'],
    pagingHint,
  );
}

function dedupe(notes: string[]): string[] {
  const out = [...new Set(notes)];
  return out.length > 8 ? [...out.slice(0, 8), `and ${out.length - 8} more lists shortened`] : out;
}

function finish<T>(value: T, notes: string[], pagingHint?: string): ShrinkResult<T> {
  if (pagingHint) notes.push(pagingHint);
  return { value, truncated: true, notes };
}
