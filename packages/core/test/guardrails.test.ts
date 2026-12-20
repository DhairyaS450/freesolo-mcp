/**
 * Guardrail unit tests (PRD 9.3 and 9.4): canonical hashing, quote tokens, the spend cap
 * and the proof object that guards the one paid request.
 */

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { StartJobParams } from '../src/client/platform.js';
import { FreesoloError } from '../src/errors.js';
import {
  base64UrlDecode,
  base64UrlEncode,
  canonicalize,
  hashParams,
  sha256Hex,
  toHex,
} from '../src/guardrails/canonical.js';
import {
  authorizePaidStart,
  consumePaidStartAuthorization,
  isPaidStartAuthorization,
  PaidStartAuthorization,
  type PaidStartCheck,
} from '../src/guardrails/paid.js';
import {
  checkSpendCap,
  DEFAULT_MAX_JOB_CENTS,
  UNREADABLE_CAP_MESSAGE,
} from '../src/guardrails/spend.js';
import {
  QUOTE_TTL_SECONDS,
  type QuotePayload,
  randomSecret,
  signQuote,
  verifyQuote,
} from '../src/guardrails/token.js';
import { NOW, TEST_KEY, TEST_SECRET } from './helpers.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const RAISE_HINT = 'To allow it, set FREESOLO_MAX_JOB_USD to a higher dollar amount.';
const decoder = new TextDecoder();

/** Run `fn` and return the FreesoloError it throws. Fails the test when it does not throw one. */
function refusalOf(fn: () => unknown): FreesoloError {
  try {
    fn();
  } catch (error) {
    if (error instanceof FreesoloError) return error;
    throw error;
  }
  throw new Error('Expected a refusal, but the call passed.');
}

describe('canonicalize', () => {
  it('writes primitives the way JSON does', () => {
    expect(canonicalize(null)).toBe('null');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize(false)).toBe('false');
    expect(canonicalize(0)).toBe('0');
    expect(canonicalize(-1.5)).toBe('-1.5');
    expect(canonicalize('a "quoted" word\n')).toBe(JSON.stringify('a "quoted" word\n'));
    expect(canonicalize('')).toBe('""');
  });

  it('sorts object keys, so key order does not change the text', () => {
    expect(canonicalize({ b: 1, a: 2, c: 3 })).toBe('{"a":2,"b":1,"c":3}');
    expect(canonicalize({ c: 3, a: 2, b: 1 })).toBe(canonicalize({ a: 2, b: 1, c: 3 }));
  });

  it('treats an undefined field the same as an absent field', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe(canonicalize({ a: 1 }));
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalize({ outer: { inner: undefined } })).toBe(canonicalize({ outer: {} }));
  });

  it('keeps null as a real value, different from absent', () => {
    expect(canonicalize({ a: null })).toBe('{"a":null}');
    expect(canonicalize({ a: null })).not.toBe(canonicalize({}));
  });

  it('keeps array order, because it is meaningful', () => {
    expect(canonicalize([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalize([1, 2, 3])).not.toBe(canonicalize([3, 2, 1]));
    expect(canonicalize([])).toBe('[]');
  });

  it('writes an undefined array item as null, like JSON', () => {
    expect(canonicalize([1, undefined, 2])).toBe('[1,null,2]');
    expect(canonicalize(undefined)).toBe('null');
  });

  it('handles nested objects and arrays', () => {
    const one = {
      prompt: 'Classify the ticket',
      files: [
        { path: 'a.jsonl', size: 10, mtimeMs: 5 },
        { size: 20, path: 'b.jsonl', mtimeMs: 6 },
      ],
      options: { thinking: true, model: { id: 'm', tags: ['x', 'y'] } },
    };
    const two = {
      options: { model: { tags: ['x', 'y'], id: 'm' }, thinking: true },
      files: [
        { mtimeMs: 5, size: 10, path: 'a.jsonl' },
        { mtimeMs: 6, path: 'b.jsonl', size: 20 },
      ],
      prompt: 'Classify the ticket',
    };
    expect(canonicalize(one)).toBe(canonicalize(two));
    expect(canonicalize(one)).toBe(
      '{"files":[{"mtimeMs":5,"path":"a.jsonl","size":10},{"mtimeMs":6,"path":"b.jsonl","size":20}],' +
        '"options":{"model":{"id":"m","tags":["x","y"]},"thinking":true},"prompt":"Classify the ticket"}',
    );
  });

  it('matches JSON.stringify for input that is already sorted', () => {
    const sorted = { a: [1, 'two', null, { b: false, c: 1.25 }], d: { e: 'f' }, g: '' };
    expect(canonicalize(sorted)).toBe(JSON.stringify(sorted));
  });

  it('emits no whitespace outside strings', () => {
    expect(canonicalize({ a: [1, 2], b: { c: 'd' } })).not.toMatch(/\s/);
  });

  it('refuses values that have no canonical form', () => {
    expect(() => canonicalize(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalize(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => canonicalize({ price: Number.NEGATIVE_INFINITY })).toThrow(TypeError);
    expect(() => canonicalize(() => 1)).toThrow(TypeError);
    expect(() => canonicalize(Symbol('x'))).toThrow(TypeError);
    expect(() => canonicalize(10n)).toThrow(TypeError);
  });
});

describe('hashParams', () => {
  it('returns 64 lowercase hex characters', async () => {
    expect(await hashParams({ projectId: 'p', prompt: 'x' })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is the SHA-256 of the canonical text', async () => {
    const params = { b: [1, 2], a: 'x' };
    expect(await hashParams(params)).toBe(await sha256Hex('{"a":"x","b":[1,2]}'));
  });

  it('does not change with key order or undefined fields', async () => {
    const base = await hashParams({ projectId: 'p', prompt: 'x', thinking: true });
    expect(await hashParams({ thinking: true, prompt: 'x', projectId: 'p' })).toBe(base);
    expect(await hashParams({ projectId: 'p', prompt: 'x', thinking: true, name: undefined })).toBe(
      base,
    );
  });

  it('changes with any real change', async () => {
    const base = await hashParams({ projectId: 'p', prompt: 'x', files: ['a', 'b'] });
    const changed: unknown[] = [
      { projectId: 'p', prompt: 'y', files: ['a', 'b'] },
      { projectId: 'q', prompt: 'x', files: ['a', 'b'] },
      { projectId: 'p', prompt: 'x', files: ['b', 'a'] },
      { projectId: 'p', prompt: 'x', files: ['a'] },
      { projectId: 'p', prompt: 'x', files: ['a', 'b'], thinking: false },
      { projectId: 'p', prompt: 'x', files: ['a', 'b'], name: null },
      { projectId: 'p', prompt: 'x' },
    ];
    for (const params of changed) expect(await hashParams(params)).not.toBe(base);
  });

  it('tells a number from the same digits in a string, and true from "true"', async () => {
    expect(await hashParams({ a: 1 })).not.toBe(await hashParams({ a: '1' }));
    expect(await hashParams({ a: true })).not.toBe(await hashParams({ a: 'true' }));
  });
});

describe('sha256Hex and toHex', () => {
  it('matches the published SHA-256 test vectors', async () => {
    expect(await sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('writes bytes as two hex digits each', () => {
    expect(toHex(new Uint8Array([0, 1, 15, 16, 255]))).toBe('00010f10ff');
    expect(toHex(new Uint8Array([0, 171]).buffer)).toBe('00ab');
    expect(toHex(new Uint8Array(0))).toBe('');
  });
});

describe('base64url', () => {
  it('matches known values', () => {
    expect(base64UrlEncode('')).toBe('');
    expect(base64UrlEncode('f')).toBe('Zg');
    expect(base64UrlEncode('fo')).toBe('Zm8');
    expect(base64UrlEncode('foo')).toBe('Zm9v');
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
  });

  it('uses only URL-safe characters and no padding', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(base64UrlEncode(all)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('round trips bytes of every length and value', () => {
    for (let length = 0; length <= 40; length++) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length * 11) % 256);
      expect(Array.from(base64UrlDecode(base64UrlEncode(bytes)))).toEqual(Array.from(bytes));
    }
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(Array.from(base64UrlDecode(base64UrlEncode(all)))).toEqual(Array.from(all));
  });

  it('round trips text as UTF-8', () => {
    const text = 'price: 75 dollars, naïve café, 日本語';
    expect(decoder.decode(base64UrlDecode(base64UrlEncode(text)))).toBe(text);
  });

  it('refuses text that is not base64url', () => {
    for (const bad of ['a+b', 'a/b', 'YQ==', 'a b', 'a.b', 'a\n', 'é']) {
      expect(() => base64UrlDecode(bad), bad).toThrow();
    }
    // One character cannot hold a whole byte.
    expect(() => base64UrlDecode('a')).toThrow();
  });

  it('decodes the empty string to no bytes', () => {
    expect(base64UrlDecode('')).toHaveLength(0);
  });
});

describe('quote tokens', () => {
  const exp = Math.floor(NOW / 1000) + QUOTE_TTL_SECONDS;
  const payload: QuotePayload = {
    v: 1,
    paramsHash: HASH_A,
    priceCents: 7500,
    freeRun: false,
    exp,
  };

  const sign = (over: Partial<QuotePayload> = {}) =>
    signQuote({ ...payload, ...over }, TEST_SECRET, TEST_KEY);

  function split(token: string): [string, string] {
    const [body, signature] = token.split('.');
    if (!body || !signature) throw new Error('Token does not have two parts.');
    return [body, signature];
  }

  /** Replace the first character with a different base64url character. */
  function flipFirst(text: string): string {
    return `${text.startsWith('A') ? 'B' : 'A'}${text.slice(1)}`;
  }

  it('keeps quotes valid for ten minutes', () => {
    expect(QUOTE_TTL_SECONDS).toBe(600);
  });

  it('has the form base64url(payload).base64url(signature)', async () => {
    const token = await sign();
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const [body, signature] = split(token);
    expect(JSON.parse(decoder.decode(base64UrlDecode(body)))).toEqual(payload);
    // HMAC-SHA256 gives 32 bytes.
    expect(base64UrlDecode(signature)).toHaveLength(32);
  });

  it('verifies a valid token and returns its payload', async () => {
    const result = await verifyQuote(await sign(), TEST_SECRET, TEST_KEY, NOW);
    expect(result).toEqual({ ok: true, payload });
  });

  it('verifies a free-run token with a zero price', async () => {
    const token = await sign({ priceCents: 0, freeRun: true });
    const result = await verifyQuote(token, TEST_SECRET, TEST_KEY, NOW);
    expect(result).toEqual({ ok: true, payload: { ...payload, priceCents: 0, freeRun: true } });
  });

  it('accepts the secret as text or as the same bytes', async () => {
    const bytes = new TextEncoder().encode(TEST_SECRET);
    const fromBytes = await signQuote(payload, bytes, TEST_KEY);
    expect(fromBytes).toBe(await sign());
    expect((await verifyQuote(fromBytes, TEST_SECRET, TEST_KEY, NOW)).ok).toBe(true);
    expect((await verifyQuote(await sign(), bytes, TEST_KEY, NOW)).ok).toBe(true);
  });

  it('is valid until the last millisecond before expiry', async () => {
    const result = await verifyQuote(await sign(), TEST_SECRET, TEST_KEY, exp * 1000 - 1);
    expect(result.ok).toBe(true);
  });

  it('refuses an expired token', async () => {
    const token = await sign();
    expect(await verifyQuote(token, TEST_SECRET, TEST_KEY, exp * 1000)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(await verifyQuote(token, TEST_SECRET, TEST_KEY, exp * 1000 + 1)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(await verifyQuote(token, TEST_SECRET, TEST_KEY, NOW + 24 * 3600 * 1000)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('refuses a token whose payload was changed', async () => {
    const [, signature] = split(await sign());
    const edits: Array<Partial<QuotePayload>> = [
      { priceCents: 0 },
      { priceCents: 0, freeRun: true },
      { paramsHash: HASH_B },
      { exp: exp + 3600 },
    ];
    for (const edit of edits) {
      const body = base64UrlEncode(JSON.stringify({ ...payload, ...edit }));
      expect(await verifyQuote(`${body}.${signature}`, TEST_SECRET, TEST_KEY, NOW)).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
    }
  });

  it('refuses an expired token even when its expiry is edited forward', async () => {
    const [, signature] = split(await sign());
    const later = NOW + 3600 * 1000;
    const body = base64UrlEncode(JSON.stringify({ ...payload, exp: exp + 7200 }));
    expect(await verifyQuote(`${body}.${signature}`, TEST_SECRET, TEST_KEY, later)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a token whose payload text was changed by one character', async () => {
    const [body, signature] = split(await sign());
    expect(
      await verifyQuote(`${flipFirst(body)}.${signature}`, TEST_SECRET, TEST_KEY, NOW),
    ).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a token whose signature was changed', async () => {
    const [body, signature] = split(await sign());
    const other = split(await sign({ priceCents: 10_000 }))[1];
    const forged = [
      flipFirst(signature),
      signature.slice(0, -4),
      `${signature}AAAA`,
      other,
      base64UrlEncode(new Uint8Array(32)),
    ];
    for (const bad of forged) {
      expect(await verifyQuote(`${body}.${bad}`, TEST_SECRET, TEST_KEY, NOW), bad).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
    }
  });

  it('refuses a token signed for another API key', async () => {
    const token = await sign();
    const otherKey = 'fslo_test_another_key_abcdefghijklmnop';
    for (const key of [otherKey, undefined, '', `${TEST_KEY}x`]) {
      expect(await verifyQuote(token, TEST_SECRET, key, NOW)).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
    }
    const noKeyToken = await signQuote(payload, TEST_SECRET, undefined);
    expect((await verifyQuote(noKeyToken, TEST_SECRET, undefined, NOW)).ok).toBe(true);
    expect(await verifyQuote(noKeyToken, TEST_SECRET, TEST_KEY, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses a token signed with another secret', async () => {
    const token = await sign();
    expect(
      await verifyQuote(token, 'another-confirmation-secret-9876543210', TEST_KEY, NOW),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    // A stdio server makes a new secret per process, so a token does not outlive its process.
    expect(await verifyQuote(token, randomSecret(), TEST_KEY, NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('refuses malformed strings', async () => {
    const [body, signature] = split(await sign());
    const malformed: string[] = [
      '',
      '.',
      'not-a-token',
      body,
      `${body}.`,
      `.${signature}`,
      `${body}.${signature}.extra`,
      `${body}..${signature}`,
      `${body}.@@@@`,
      `${body}.has space`,
      `${body}.a+b/c=`,
      // One character cannot be decoded.
      `${body}.a`,
      // Too long to be one of ours.
      `${body}.${'A'.repeat(2100)}`,
    ];
    for (const bad of malformed) {
      expect(await verifyQuote(bad, TEST_SECRET, TEST_KEY, NOW), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('refuses values that are not strings', async () => {
    const junk: unknown[] = [undefined, null, 42, true, {}, [], ['a.b']];
    for (const value of junk) {
      const result = await verifyQuote(value as string, TEST_SECRET, TEST_KEY, NOW);
      expect(result).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('never accepts unsigned text that only looks like a token', async () => {
    const body = base64UrlEncode(JSON.stringify(payload));
    const fakes = [
      `${body}.${base64UrlEncode('signature')}`,
      `${body}.${body}`,
      'abcd.efgh',
      'e30.e30',
    ];
    for (const fake of fakes) {
      expect((await verifyQuote(fake, TEST_SECRET, TEST_KEY, NOW)).ok, fake).toBe(false);
    }
  });

  it('refuses a correctly signed payload with the wrong shape', async () => {
    const wrong: unknown[] = [
      { ...payload, v: 2 },
      { ...payload, v: undefined },
      { ...payload, paramsHash: 'abc' },
      { ...payload, paramsHash: HASH_A.toUpperCase() },
      { ...payload, paramsHash: 42 },
      { ...payload, priceCents: -1 },
      { ...payload, priceCents: 75.5 },
      { ...payload, priceCents: '7500' },
      { ...payload, priceCents: undefined },
      { ...payload, freeRun: 'false' },
      { ...payload, freeRun: undefined },
      { ...payload, exp: String(exp) },
      // JSON has no Infinity, so this arrives as null.
      { ...payload, exp: Number.POSITIVE_INFINITY },
      { ...payload, exp: undefined },
      'just a string',
      null,
      [payload],
      42,
    ];
    for (const value of wrong) {
      const token = await signQuote(value as QuotePayload, TEST_SECRET, TEST_KEY);
      expect(await verifyQuote(token, TEST_SECRET, TEST_KEY, NOW), JSON.stringify(value)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('refuses a correctly signed body that is not a JSON payload', async () => {
    // Sign any body text with plain HMAC-SHA256, the way the token format is documented:
    // the signature covers the body text, a dot, and a fingerprint of the API key.
    const fingerprint = await sha256Hex(`freesolo-mcp:quote:${TEST_KEY}`);
    const signBody = (body: string) =>
      `${body}.${createHmac('sha256', TEST_SECRET).update(`${body}.${fingerprint}`).digest('base64url')}`;

    // First prove this recipe is the one the server uses. If this line fails, the token
    // format changed and the recipe above needs the same change.
    const real = await sign();
    expect(signBody(split(real)[0])).toBe(real);

    const bodies = [
      base64UrlEncode('not json'),
      base64UrlEncode('{"v":1,"paramsHash":'),
      base64UrlEncode(new Uint8Array([0xff, 0xfe, 0x00])),
      // Not base64url at all, but signed all the same.
      'a',
      'a+b/c=',
      'two words',
    ];
    for (const body of bodies) {
      expect(await verifyQuote(signBody(body), TEST_SECRET, TEST_KEY, NOW), body).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('refuses a secret shorter than 16 bytes', async () => {
    const short = ['', 'short', '123456789012345', new Uint8Array(0), new Uint8Array(15)];
    for (const secret of short) {
      await expect(signQuote(payload, secret, TEST_KEY)).rejects.toThrow(/at least 16 bytes/);
    }
    const token = await sign();
    for (const secret of short) {
      await expect(verifyQuote(token, secret, TEST_KEY, NOW)).rejects.toThrow(/at least 16 bytes/);
    }
  });

  it('accepts a secret of exactly 16 bytes', async () => {
    const secret = '1234567890123456';
    const token = await signQuote(payload, secret, TEST_KEY);
    expect((await verifyQuote(token, secret, TEST_KEY, NOW)).ok).toBe(true);
    const bytes = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const fromBytes = await signQuote(payload, bytes, TEST_KEY);
    expect((await verifyQuote(fromBytes, bytes, TEST_KEY, NOW)).ok).toBe(true);
  });

  it('never puts the API key in the token', async () => {
    const token = await sign();
    const [body, signature] = split(token);
    const decodedBody = decoder.decode(base64UrlDecode(body));
    expect(token).not.toContain(TEST_KEY);
    expect(token).not.toContain('fslo_');
    expect(token).not.toContain(base64UrlEncode(TEST_KEY));
    expect(decodedBody).not.toContain(TEST_KEY);
    expect(decodedBody).not.toContain('fslo_');
    expect(Object.keys(JSON.parse(decodedBody)).sort()).toEqual([
      'exp',
      'freeRun',
      'paramsHash',
      'priceCents',
      'v',
    ]);
    // The signature is a keyed hash, not the key.
    const signatureBytes = String.fromCharCode(...base64UrlDecode(signature));
    expect(signatureBytes).not.toContain(TEST_KEY);
    // The key fingerprint that is signed is not stored in the token either.
    expect(token).not.toContain(await sha256Hex(`freesolo-mcp:quote:${TEST_KEY}`));
    expect(decodedBody).not.toContain(await sha256Hex(`freesolo-mcp:quote:${TEST_KEY}`));
  });

  it('never puts the secret in the token', async () => {
    const token = await sign();
    expect(token).not.toContain(TEST_SECRET);
    expect(token).not.toContain(base64UrlEncode(TEST_SECRET));
    expect(decoder.decode(base64UrlDecode(split(token)[0]))).not.toContain(TEST_SECRET);
  });

  it('gives the same token for the same input, and a different one when anything differs', async () => {
    const token = await sign();
    expect(await sign()).toBe(token);
    expect(await sign({ priceCents: 7501 })).not.toBe(token);
    expect(await signQuote(payload, TEST_SECRET, `${TEST_KEY}x`)).not.toBe(token);
    expect(await signQuote(payload, `${TEST_SECRET}x`, TEST_KEY)).not.toBe(token);
  });

  it('makes a fresh 32 byte secret each time', () => {
    const one = randomSecret();
    const two = randomSecret();
    expect(one).toBeInstanceOf(Uint8Array);
    expect(one).toHaveLength(32);
    expect(two).toHaveLength(32);
    expect(toHex(one)).not.toBe(toHex(two));
  });
});

describe('checkSpendCap', () => {
  const cap = (priceCents: number | undefined, freeRun = false, maxJobCents = 10_000) =>
    checkSpendCap({ priceCents, freeRun, maxJobCents, raiseHint: RAISE_HINT });

  it('defaults to a cap of 100 dollars', () => {
    expect(DEFAULT_MAX_JOB_CENTS).toBe(10_000);
  });

  it('passes a free run at any price', () => {
    for (const price of [0, 7500, 10_000, 10_001, 5_000_000, undefined, Number.NaN, -5]) {
      expect(cap(price, true), String(price)).toEqual({ ok: true, reason: 'free_run' });
    }
    expect(cap(7500, true, 0)).toEqual({ ok: true, reason: 'free_run' });
  });

  it('passes a price below the cap', () => {
    expect(cap(7500)).toEqual({ ok: true, reason: 'within_cap' });
    expect(cap(0)).toEqual({ ok: true, reason: 'within_cap' });
    expect(cap(9999)).toEqual({ ok: true, reason: 'within_cap' });
  });

  it('passes a price exactly at the cap', () => {
    expect(cap(10_000)).toEqual({ ok: true, reason: 'within_cap' });
    expect(cap(7500, false, 7500)).toEqual({ ok: true, reason: 'within_cap' });
  });

  it('refuses a price over the cap and names the cap and how to raise it', () => {
    const result = cap(10_001);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('$100.01');
    expect(result.message).toContain('$100.00');
    expect(result.message).toContain('spend cap');
    expect(result.message).toContain(RAISE_HINT);
    expect(result.message).toContain('Nothing was started');
  });

  it('refuses a 100 dollar job under a 75 dollar cap', () => {
    const result = cap(10_000, false, 7500);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('$100.00');
    expect(result.message).toContain('$75.00');
    expect(result.message).toContain(RAISE_HINT);
  });

  it('refuses a paid job with no readable price', () => {
    const unreadable: unknown[] = [
      undefined,
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      '7500',
      {},
    ];
    for (const price of unreadable) {
      const result = cap(price as number | undefined);
      expect(result.ok, String(price)).toBe(false);
      if (result.ok) continue;
      expect(result.message).toContain('readable price');
      expect(result.message).toContain('Nothing was started');
    }
  });

  // A cap that cannot be read cannot be checked, so the answer is no.
  it('refuses a paid job when the cap itself is not a readable number', () => {
    const broken: unknown[] = [
      Number.NaN,
      undefined,
      null,
      'abc',
      '50',
      {},
      -1,
      Number.POSITIVE_INFINITY,
    ];
    for (const maxJobCents of broken) {
      for (const priceCents of [0, 1, 7500, 5_000_000]) {
        // Called directly: the helper above would turn undefined into its default cap.
        const result = checkSpendCap({
          priceCents,
          freeRun: false,
          maxJobCents: maxJobCents as number,
          raiseHint: RAISE_HINT,
        });
        expect(result.ok, `${String(maxJobCents)} at ${priceCents}`).toBe(false);
        if (!result.ok) expect(result.message).toBe(UNREADABLE_CAP_MESSAGE);
      }
    }
  });

  // An unreadable cap arrives as NaN from the configuration (for example after $50).
  it('says how to fix an unreadable cap on the local and on the hosted server', () => {
    const result = cap(7500, false, Number.NaN);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe(UNREADABLE_CAP_MESSAGE);
    expect(result.message).toContain('not a readable number');
    expect(result.message).toContain('Nothing was started');
    expect(result.message).toContain('FREESOLO_MAX_JOB_USD');
    expect(result.message).toContain('X-Freesolo-Max-Job-Usd');
    expect(result.message).toContain('local server');
    expect(result.message).toContain('hosted server');
    // The broken value is never printed as money, and the hint for raising a cap does not apply.
    expect(result.message).not.toMatch(/NaN|unknown|\$/);
    expect(result.message).not.toContain(RAISE_HINT);
    expect(result.message).toMatch(/^[\x20-\x7e]+$/);
  });

  it('still passes a free run when the cap is not a readable number', () => {
    for (const maxJobCents of [Number.NaN, undefined, 'abc'] as unknown[]) {
      for (const priceCents of [0, 7500]) {
        const result = checkSpendCap({
          priceCents,
          freeRun: true,
          maxJobCents: maxJobCents as number,
          raiseHint: RAISE_HINT,
        });
        expect(result).toEqual({ ok: true, reason: 'free_run' });
      }
    }
  });
});

describe('authorizePaidStart', () => {
  const quoted: QuotePayload = {
    v: 1,
    paramsHash: HASH_A,
    priceCents: 7500,
    freeRun: false,
    exp: Math.floor(NOW / 1000) + QUOTE_TTL_SECONDS,
  };

  const check = (over: Partial<PaidStartCheck> = {}): PaidStartCheck => ({
    quoted,
    paramsHash: HASH_A,
    freshPriceCents: 7500,
    freshFreeRun: false,
    maxJobCents: 10_000,
    raiseCapHint: RAISE_HINT,
    ...over,
  });

  it('passes when the parameters and the price are unchanged', () => {
    const authorization = authorizePaidStart(check());
    expect(authorization).toBeInstanceOf(PaidStartAuthorization);
    expect(isPaidStartAuthorization(authorization)).toBe(true);
    expect(authorization.paramsHash).toBe(HASH_A);
    expect(authorization.priceCents).toBe(7500);
    expect(authorization.freeRun).toBe(false);
  });

  it('passes when the fresh price is lower than the quoted price', () => {
    const authorization = authorizePaidStart(
      check({ quoted: { ...quoted, priceCents: 10_000 }, freshPriceCents: 7500 }),
    );
    expect(isPaidStartAuthorization(authorization)).toBe(true);
    expect(authorization.priceCents).toBe(7500);
  });

  it('passes a free run that is still free, whatever the cap is', () => {
    const authorization = authorizePaidStart(
      check({
        quoted: { ...quoted, priceCents: 0, freeRun: true },
        freshPriceCents: 0,
        freshFreeRun: true,
        maxJobCents: 0,
      }),
    );
    expect(authorization.freeRun).toBe(true);
    expect(authorization.priceCents).toBe(0);
  });

  it('passes when a quoted paid job has become a free run', () => {
    const authorization = authorizePaidStart(check({ freshPriceCents: 0, freshFreeRun: true }));
    expect(authorization.freeRun).toBe(true);
  });

  it('returns a frozen object', () => {
    const authorization = authorizePaidStart(check());
    expect(Object.isFrozen(authorization)).toBe(true);
    expect(() => {
      (authorization as { paramsHash: string }).paramsHash = HASH_B;
    }).toThrow(TypeError);
    expect(authorization.paramsHash).toBe(HASH_A);
  });

  it('refuses when the parameters changed after the quote', () => {
    const error = refusalOf(() => authorizePaidStart(check({ paramsHash: HASH_B })));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'params_changed' });
    expect(error.message).toContain('Nothing was started');
    expect(error.message).toContain('freesolo_quote_training_job');
  });

  it('checks the parameters before anything else', () => {
    const error = refusalOf(() =>
      authorizePaidStart(
        check({
          paramsHash: HASH_B,
          quoted: { ...quoted, priceCents: 0, freeRun: true },
          freshPriceCents: 50_000,
          freshFreeRun: false,
        }),
      ),
    );
    expect(error.data).toMatchObject({ refusal: 'params_changed' });
  });

  it('refuses when the quoted free run is gone', () => {
    const error = refusalOf(() =>
      authorizePaidStart(
        check({
          quoted: { ...quoted, priceCents: 0, freeRun: true },
          freshPriceCents: 7500,
          freshFreeRun: false,
        }),
      ),
    );
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'free_run_gone', fresh_price_cents: 7500 });
    expect(error.message).toContain('no longer free');
    expect(error.message).toContain('$75.00');
    expect(error.message).toContain('Nothing was started');
  });

  it('refuses a lost free run even when the new price is unknown', () => {
    const error = refusalOf(() =>
      authorizePaidStart(
        check({
          quoted: { ...quoted, priceCents: 0, freeRun: true },
          freshPriceCents: undefined,
          freshFreeRun: false,
        }),
      ),
    );
    expect(error.data).toMatchObject({ refusal: 'free_run_gone', fresh_price_cents: null });
    expect(error.message).toContain('Nothing was started');
  });

  it('refuses when the price went up since the quote', () => {
    const error = refusalOf(() => authorizePaidStart(check({ freshPriceCents: 7501 })));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({
      refusal: 'price_increased',
      quoted_price_cents: 7500,
      fresh_price_cents: 7501,
    });
    expect(error.message).toContain('$75.00');
    expect(error.message).toContain('$75.01');
    expect(error.message).toContain('Nothing was started');
  });

  it('reports a price increase even when the new price is also over the cap', () => {
    const error = refusalOf(() => authorizePaidStart(check({ freshPriceCents: 20_000 })));
    expect(error.data).toMatchObject({ refusal: 'price_increased' });
  });

  it('refuses when the unchanged price is above the spend cap', () => {
    const error = refusalOf(() =>
      authorizePaidStart(
        check({
          quoted: { ...quoted, priceCents: 10_000 },
          freshPriceCents: 10_000,
          maxJobCents: 7500,
        }),
      ),
    );
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({
      refusal: 'spend_cap',
      max_job_cents: 7500,
      fresh_price_cents: 10_000,
    });
    expect(error.message).toContain('$100.00');
    expect(error.message).toContain('$75.00');
    expect(error.message).toContain(RAISE_HINT);
    expect(error.message).toContain('Nothing was started');
  });

  it('refuses a lower price that is still above the spend cap', () => {
    const error = refusalOf(() =>
      authorizePaidStart(
        check({
          quoted: { ...quoted, priceCents: 20_000 },
          freshPriceCents: 15_000,
          maxJobCents: 10_000,
        }),
      ),
    );
    expect(error.data).toMatchObject({ refusal: 'spend_cap' });
  });

  it('refuses a paid job when the fresh price cannot be read', () => {
    for (const price of [undefined, Number.NaN, -1]) {
      const error = refusalOf(() => authorizePaidStart(check({ freshPriceCents: price })));
      expect(error.kind).toBe('guardrail');
      expect(error.data).toMatchObject({ refusal: 'spend_cap' });
      expect(error.message).toContain('readable price');
    }
  });

  it('passes a price exactly at the cap', () => {
    const authorization = authorizePaidStart(
      check({
        quoted: { ...quoted, priceCents: 10_000 },
        freshPriceCents: 10_000,
        maxJobCents: 10_000,
      }),
    );
    expect(isPaidStartAuthorization(authorization)).toBe(true);
  });

  // The configuration hands an unreadable cap over as NaN.
  it('refuses a paid job when the cap is not a number, and never reports that cap as a number', () => {
    const error = refusalOf(() => authorizePaidStart(check({ maxJobCents: Number.NaN })));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'spend_cap', max_job_cents: null });
    expect(error.message).toBe(UNREADABLE_CAP_MESSAGE);
    expect(error.message).toContain('FREESOLO_MAX_JOB_USD');
    expect(error.message).toContain('X-Freesolo-Max-Job-Usd');
    expect(JSON.stringify(error.data)).not.toContain('NaN');
  });

  it('still authorizes a free run when the cap is not a number', () => {
    const authorization = authorizePaidStart(
      check({
        quoted: { ...quoted, priceCents: 0, freeRun: true },
        freshPriceCents: 0,
        freshFreeRun: true,
        maxJobCents: Number.NaN,
      }),
    );
    expect(authorization.freeRun).toBe(true);
  });

  describe('the request it is made for', () => {
    const request = (): StartJobParams => ({
      projectId: '00000000-0000-4000-8000-000000000001',
      prompt: 'Train a small model to answer support tickets.',
      baseModel: 'Qwen/Qwen3.5-4B',
      datasetUploads: [{ name: 'train.jsonl', path: 'org/project/uuid-train.jsonl', size: 10 }],
    });

    it('holds no request when none is given', () => {
      const authorization = authorizePaidStart(check());
      expect(authorization.request).toBeUndefined();
      expect('request' in authorization).toBe(true);
    });

    it('holds a copy of the request, not the object it was given', () => {
      const given = request();
      const authorization = authorizePaidStart(check({ request: given }));
      expect(authorization.request).toStrictEqual(request());
      expect(authorization.request).not.toBe(given);
      expect(authorization.request?.datasetUploads).not.toBe(given.datasetUploads);
      expect(authorization.request?.datasetUploads?.[0]).not.toBe(given.datasetUploads?.[0]);
    });

    it('is not changed by a later change to the object it was given', () => {
      const given = request();
      const authorization = authorizePaidStart(check({ request: given }));
      given.prompt = 'A different job.';
      given.baseModel = 'Qwen/Qwen3.8-27B';
      given.datasetUploads?.push({ name: 'extra.jsonl', path: 'org/project/extra', size: 1 });
      const first = given.datasetUploads?.[0];
      if (first) first.path = 'org/other/swapped';
      expect(authorization.request).toStrictEqual(request());
    });

    it('cannot be changed through the authorization', () => {
      const authorization = authorizePaidStart(check({ request: request() }));
      const held = authorization.request as StartJobParams;
      expect(Object.isFrozen(held)).toBe(true);
      expect(Object.isFrozen(held.datasetUploads)).toBe(true);
      expect(Object.isFrozen(held.datasetUploads?.[0])).toBe(true);
      expect(() => {
        held.prompt = 'A different job.';
      }).toThrow(TypeError);
      expect(() => {
        held.datasetUploads?.push({ name: 'extra.jsonl', path: 'x', size: 1 });
      }).toThrow(TypeError);
      expect(() => {
        const first = held.datasetUploads?.[0];
        if (first) first.path = 'org/other/swapped';
      }).toThrow(TypeError);
      expect(() => {
        (authorization as { request: unknown }).request = request();
      }).toThrow(TypeError);
      expect(authorization.request).toStrictEqual(request());
    });

    it('is not made when a check fails, request or not', () => {
      const error = refusalOf(() =>
        authorizePaidStart(check({ request: request(), freshPriceCents: 20_000 })),
      );
      expect(error.data).toMatchObject({ refusal: 'price_increased' });
    });
  });
});

describe('consumePaidStartAuthorization', () => {
  const real = () =>
    authorizePaidStart({
      quoted: {
        v: 1,
        paramsHash: HASH_A,
        priceCents: 7500,
        freeRun: false,
        exp: Math.floor(NOW / 1000) + QUOTE_TTL_SECONDS,
      },
      paramsHash: HASH_A,
      freshPriceCents: 7500,
      freshFreeRun: false,
      maxJobCents: 10_000,
      raiseCapHint: RAISE_HINT,
    });

  it('says yes the first time and no every time after', () => {
    const authorization = real();
    expect(consumePaidStartAuthorization(authorization)).toBe(true);
    expect(consumePaidStartAuthorization(authorization)).toBe(false);
    expect(consumePaidStartAuthorization(authorization)).toBe(false);
    // Still a real authorization. It is only used up.
    expect(isPaidStartAuthorization(authorization)).toBe(true);
  });

  it('keeps each authorization apart', () => {
    const first = real();
    const second = real();
    expect(consumePaidStartAuthorization(first)).toBe(true);
    expect(consumePaidStartAuthorization(second)).toBe(true);
    expect(consumePaidStartAuthorization(first)).toBe(false);
    expect(consumePaidStartAuthorization(second)).toBe(false);
  });

  it('says no to anything that is not a real authorization', () => {
    const fakes: unknown[] = [
      undefined,
      null,
      true,
      'authorized',
      {},
      { ...real() },
      Object.assign(Object.create(PaidStartAuthorization.prototype), real()),
      JSON.parse(JSON.stringify(real())),
    ];
    for (const fake of fakes) {
      expect(consumePaidStartAuthorization(fake)).toBe(false);
      expect(consumePaidStartAuthorization(fake)).toBe(false);
    }
  });

  it('is not undone by a copy: the copy is not an authorization', () => {
    const authorization = real();
    expect(consumePaidStartAuthorization(authorization)).toBe(true);
    expect(consumePaidStartAuthorization({ ...authorization })).toBe(false);
    expect(consumePaidStartAuthorization(structuredClone({ ...authorization }))).toBe(false);
  });

  it('leaves nothing on the authorization that could be reset', () => {
    const authorization = real();
    const before = Reflect.ownKeys(authorization);
    consumePaidStartAuthorization(authorization);
    expect(Reflect.ownKeys(authorization)).toEqual(before);
    expect(before.sort()).toEqual(['freeRun', 'paramsHash', 'priceCents', 'request']);
  });
});

describe('PaidStartAuthorization', () => {
  const real = () =>
    authorizePaidStart({
      quoted: {
        v: 1,
        paramsHash: HASH_A,
        priceCents: 7500,
        freeRun: false,
        exp: Math.floor(NOW / 1000) + QUOTE_TTL_SECONDS,
      },
      paramsHash: HASH_A,
      freshPriceCents: 7500,
      freshFreeRun: false,
      maxJobCents: 10_000,
      raiseCapHint: RAISE_HINT,
    });

  it('cannot be constructed by hand', () => {
    const guesses: unknown[] = [
      Symbol('freesolo-mcp.paid-start'),
      Symbol.for('freesolo-mcp.paid-start'),
      Symbol(),
      'freesolo-mcp.paid-start',
      true,
      undefined,
    ];
    for (const guess of guesses) {
      expect(() => new PaidStartAuthorization(guess as symbol, HASH_A, 0, true)).toThrow(
        /cannot be constructed directly/,
      );
    }
    const Loose = PaidStartAuthorization as unknown as new (...args: unknown[]) => unknown;
    expect(() => new Loose()).toThrow();
    expect(() => new Loose(HASH_A, 0, true)).toThrow();
  });

  it('cannot be built through a subclass', () => {
    class Forged extends PaidStartAuthorization {
      constructor() {
        super(Symbol('freesolo-mcp.paid-start'), HASH_A, 0, true);
      }
    }
    expect(() => new Forged()).toThrow(/cannot be constructed directly/);
  });

  it('is not faked by a plain object', () => {
    const fakes: unknown[] = [
      { paramsHash: HASH_A, priceCents: 0, freeRun: true },
      {
        paramsHash: HASH_A,
        priceCents: 0,
        freeRun: true,
        [Symbol('freesolo-mcp.paid-start')]: true,
      },
      {
        paramsHash: HASH_A,
        priceCents: 0,
        freeRun: true,
        [Symbol.for('freesolo-mcp.paid-start')]: true,
      },
      { paramsHash: HASH_A, priceCents: 0, freeRun: true, constructor: PaidStartAuthorization },
      JSON.parse(JSON.stringify(real())),
      { ...real() },
    ];
    for (const fake of fakes) expect(isPaidStartAuthorization(fake)).toBe(false);
  });

  it('is not faked by borrowing the prototype without running the constructor', () => {
    const fields = { paramsHash: HASH_A, priceCents: 0, freeRun: true };
    const viaCreate = Object.assign(Object.create(PaidStartAuthorization.prototype), fields);
    const viaSetPrototype = Object.setPrototypeOf({ ...fields }, PaidStartAuthorization.prototype);
    const viaReflect = Object.assign(Reflect.construct(Object, [], PaidStartAuthorization), fields);
    const guessedBrand = Object.assign(Object.create(PaidStartAuthorization.prototype), fields, {
      [Symbol('freesolo-mcp.paid-start')]: true,
    });
    for (const fake of [viaCreate, viaSetPrototype, viaReflect, guessedBrand]) {
      // These pass `instanceof`, which is why the check needs more than that.
      expect(fake instanceof PaidStartAuthorization).toBe(true);
      expect(isPaidStartAuthorization(fake)).toBe(false);
    }
  });

  it('is not faked by a class with the same name', () => {
    class PaidStartAuthorization {
      readonly paramsHash = HASH_A;
      readonly priceCents = 0;
      readonly freeRun = true;
    }
    expect(isPaidStartAuthorization(new PaidStartAuthorization())).toBe(false);
  });

  it('rejects values that are not objects', () => {
    const junk: unknown[] = [undefined, null, true, 1, 'authorized', Symbol('x'), [], () => true];
    for (const value of junk) expect(isPaidStartAuthorization(value)).toBe(false);
  });

  it('accepts the real thing', () => {
    expect(isPaidStartAuthorization(real())).toBe(true);
  });

  // Issued authorizations are tracked in a set inside the module. A copy is not in it.
  it('cannot be copied into an authorization for other parameters', () => {
    const genuine = real();
    // Copy a real authorization onto the prototype, then change what it authorizes.
    const copied = Object.assign(Object.create(PaidStartAuthorization.prototype), genuine, {
      paramsHash: HASH_B,
      priceCents: 0,
      freeRun: true,
    });
    expect(copied.paramsHash).toBe(HASH_B);
    expect(isPaidStartAuthorization(copied)).toBe(false);
  });

  // The constructor key is never stored on an instance, so there is nothing to lift.
  it('does not hand out the brand that the constructor checks', () => {
    const genuine = real();
    // Lift the brand off a real authorization and call the constructor with it.
    for (const brand of Object.getOwnPropertySymbols(genuine)) {
      expect(() => new PaidStartAuthorization(brand, HASH_B, 0, true)).toThrow();
    }
  });
});
