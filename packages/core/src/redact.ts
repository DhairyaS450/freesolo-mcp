/**
 * Secret redaction. Every piece of text that leaves this package goes through here:
 * tool results, structured content, and error messages.
 *
 * Three things are removed (PRD 9.6):
 *  1. the caller's own key, as an exact string, whatever it looks like
 *  2. anything shaped like a Freesolo key: fslo_ followed by 8 or more key characters
 *  3. Authorization header values and bearer tokens
 *
 * Two rules hold for every pattern in this file:
 *  - A match never crosses a line break. Tool text is redacted after it is put together, so
 *    a pattern that could reach into the next line could remove the end marker of an
 *    untrusted block (format/untrusted.ts).
 *  - A second pass changes nothing.
 *
 * Redact before any cut. A cut through the middle of a key leaves a piece that no rule
 * here can recognize.
 *
 * `redactDeep` can also clean every string first and cut a value that is nested too deep.
 * The tool runner (tools/define.ts) uses both for every result.
 */

export const REDACTED = '[REDACTED]';

const KEY_PATTERN = /fslo_[A-Za-z0-9_-]{8,}/g;

/** Whitespace that stays on the line. */
const SP = '[^\\S\\r\\n\\u2028\\u2029]';
/** One character that is not a line break. */
const NOT_BREAK = '[^\\r\\n\\u2028\\u2029]';
/** A quote, also in its escaped form inside a JSON string. */
const QUOTE = `\\\\*["']`;
/** "authorization:", "authorization =", '"authorization": ' and so on. */
const HEADER_NAME = `authorization(?:${QUOTE})?${SP}*[:=]${SP}*`;
/** One character of a header value that has no quotes around it. */
const VALUE_CHAR = `(?:[^\\s"',;}\\]\\\\]|\\\\(?!["']))`;
/**
 * A written placeholder such as <key> or "Bearer <your-api-key>". It is left alone, because
 * setup instructions must stay readable.
 */
const PLACEHOLDER = `(?:(?:bearer|basic)${SP}+)?<(?:your[ _-])?(?:api[ _-])?(?:key|token)>(?=["'\\s.,;)]|$)`;
/**
 * One part of a value that has several, for example `realm="x"` or `SignedHeaders=host;date`.
 * A semicolon is allowed inside such a part.
 */
const PARAMETER = `[A-Za-z][\\w-]*=(?:"${NOT_BREAK}*?"|(?:;|${VALUE_CHAR})*)`;

/**
 * A value in quotes, as in JSON or a Python dict: '"Authorization": "Token abc def"'.
 * Everything between the quotes goes, whatever the scheme.
 */
const AUTH_QUOTED_PATTERN = new RegExp(
  `(${HEADER_NAME})(["'])(?!${PLACEHOLDER})(?:(?!\\2)[^\\\\\\r\\n\\u2028\\u2029]|\\\\${NOT_BREAK})+\\2`,
  'gi',
);

/**
 * A header on a line of its own, as in a header dump: "Authorization: Digest username=...".
 * The rest of the line goes, so a value made of several parts is removed whole.
 */
const AUTH_LINE_PATTERN = new RegExp(
  `^(${SP}*[\\w-]*authorization${SP}*:)(?!${SP}*["']?${PLACEHOLDER})(${SP}*)${NOT_BREAK}+$`,
  'gim',
);

/**
 * A header in the middle of other text: "sent Authorization: Bearer abc to the host",
 * "authorization=abc; other=1". One scheme word (Bearer, Basic, Token, ApiKey, Digest,
 * AWS4-HMAC-SHA256, anything) is removed together with the value after it, and with the
 * further `name=value` parts of that value. The value may already be the marker, so a
 * second pass changes nothing.
 */
const AUTH_INLINE_PATTERN = new RegExp(
  `(${HEADER_NAME}(?:${QUOTE})?)(?!${PLACEHOLDER})(?:` +
    `[A-Za-z][\\w-]*${SP}+(?=[^\\s"',;}\\]])(?:\\[REDACTED\\]|${VALUE_CHAR}+(?:"${NOT_BREAK}*?")?)(?:,${SP}*${PARAMETER})*` +
    `|\\[REDACTED\\]|${VALUE_CHAR}+)`,
  'gi',
);

const BEARER_PATTERN = new RegExp(`\\b(bearer)${SP}+[A-Za-z0-9._~+/=-]{8,}`, 'gi');

/** Shortest exact secret we will blank out. Shorter strings would shred ordinary text. */
const MIN_EXACT_SECRET_LENGTH = 6;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type Secrets = ReadonlyArray<string | undefined | null>;

/** What stands in for a line that a pattern could not check. */
export function tooLongToCheck(length: number): string {
  return `[REDACTED: a line of ${length} characters was too long to check]`;
}

/**
 * Apply one pattern. A very long match, such as a token of many megabytes with no line
 * break, can run the regular expression engine out of stack (RangeError). No pattern here
 * crosses a line break, so the pattern is then applied line by line, and a line that still
 * cannot be checked is replaced whole. Nothing is returned unchecked.
 */
function replaceSafely(text: string, pattern: RegExp, replacement: string): string {
  try {
    return text.replace(pattern, replacement);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return text
      .split('\n')
      .map((line) => {
        try {
          return line.replace(pattern, replacement);
        } catch (inner) {
          if (!(inner instanceof RangeError)) throw inner;
          return tooLongToCheck(line.length);
        }
      })
      .join('\n');
  }
}

/** Redact secrets from one string. Safe to call on text that has none. */
export function redact(text: string, secrets: Secrets = []): string {
  if (!text) return text;
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= MIN_EXACT_SECRET_LENGTH) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED);
    }
  }
  out = replaceSafely(out, AUTH_QUOTED_PATTERN, `$1$2${REDACTED}$2`);
  out = replaceSafely(out, AUTH_LINE_PATTERN, `$1$2${REDACTED}`);
  out = replaceSafely(out, AUTH_INLINE_PATTERN, `$1${REDACTED}`);
  out = replaceSafely(out, BEARER_PATTERN, `$1 ${REDACTED}`);
  out = replaceSafely(out, KEY_PATTERN, REDACTED);
  return out;
}

/** What `redactDeep` puts in place of an array or object nested deeper than `maxDepth`. */
export const TOO_DEEP = '[cut: nested too deep]';

export interface RedactDeepOptions {
  /**
   * Applied to every string and key before the secrets are looked for, for example to remove
   * hidden characters. A key with hidden characters inside it is whole again when the rules
   * of this file see it. It must never make a string longer.
   */
  clean?: (text: string) => string;
  /**
   * Whether `clean` also runs on object keys. Default true, for output. Pass false for input a
   * tool will still read: a cleaned key can turn into the name of a real field, and the later
   * key would then replace that field's value. With false, a key keeps its own characters
   * unless its cleaned form holds a secret: then the redacted cleaned form is used, because
   * redacting the raw key would miss a secret split by a hidden character.
   */
  cleanKeys?: boolean;
  /**
   * Arrays and objects nested deeper than this are replaced with `TOO_DEEP`. The value at the
   * top is level 1. Without it nothing is cut.
   */
  maxDepth?: number;
}

/** One array or object of `redactDeep` whose copy is being filled in. */
interface Frame {
  node: object;
  /** The keys of an object. Undefined for an array. */
  keys: string[] | undefined;
  copy: unknown[] | Record<string, unknown>;
  next: number;
  depth: number;
}

/**
 * Redact every string inside a JSON-like value, including object keys.
 * Returns a new value. Cycles are cut rather than followed. An object that is used in
 * two places without a cycle is kept in both.
 *
 * The walk uses a list of its own, not recursion, so a value nested thousands of levels deep
 * cannot run it out of stack. A key such as `__proto__` stays an ordinary key of the copy.
 */
export function redactDeep<T>(value: T, secrets: Secrets = [], options: RedactDeepOptions = {}): T {
  const { clean, cleanKeys = true } = options;
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const text = (input: string) => redact(clean ? clean(input) : input, secrets);
  const keyText =
    cleanKeys || !clean
      ? text
      : (input: string) => {
          const cleaned = clean(input);
          const redacted = redact(cleaned, secrets);
          // The marker in a redacted key means it cannot be the name of a real field.
          return redacted !== cleaned ? redacted : redact(input, secrets);
        };
  // Only the objects on the path from the root to the current node. A node leaves the
  // set when its children are done, so a shared object is not mistaken for a cycle.
  const ancestors = new WeakSet<object>();
  const stack: Frame[] = [];
  // A string or number is done at once. An array or object gets an empty copy at once,
  // which is filled in when its frame is on top of the stack.
  const visit = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') return text(node);
    if (node === null || typeof node !== 'object') return node;
    if (ancestors.has(node)) return '[Circular]';
    if (depth > maxDepth) return TOO_DEEP;
    ancestors.add(node);
    const isArray = Array.isArray(node);
    const copy: unknown[] | Record<string, unknown> = isArray ? [] : {};
    stack.push({ node, keys: isArray ? undefined : Object.keys(node), copy, next: 0, depth });
    return copy;
  };
  const root = visit(value, 1);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as Frame;
    const { node, keys, copy } = frame;
    const index = frame.next;
    if (index >= (keys ?? (node as unknown[])).length) {
      stack.pop();
      ancestors.delete(node);
      continue;
    }
    frame.next = index + 1;
    if (keys === undefined) {
      (copy as unknown[]).push(visit((node as unknown[])[index], frame.depth + 1));
      continue;
    }
    const key = keys[index] as string;
    Object.defineProperty(copy, keyText(key), {
      value: visit((node as Record<string, unknown>)[key], frame.depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return root as T;
}

/** True when the text still contains something that looks like a key. Used by tests and the fixture scrubber. */
export function containsKeyLikeString(text: string): boolean {
  KEY_PATTERN.lastIndex = 0;
  return KEY_PATTERN.test(text);
}
