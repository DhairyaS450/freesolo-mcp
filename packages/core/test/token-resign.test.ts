import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Every tool result goes through the redactor. A quote token is random text, so once in a
 * long while it would hold something shaped like a Freesolo key and reach the caller
 * damaged. signQuote signs again in that case. The real case is too rare to wait for, so
 * this test makes the redactor report damage for the first tokens it sees.
 */
const state = vi.hoisted(() => ({ damageFirst: 0, seen: [] as string[] }));

vi.mock('../src/redact.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redact.js')>();
  return {
    ...actual,
    redact: (text: string, secrets?: Array<string | undefined>) => {
      state.seen.push(text);
      if (state.seen.length <= state.damageFirst) return `${text.slice(0, 5)}[redacted]`;
      return actual.redact(text, secrets);
    },
  };
});

const { signQuote, verifyQuote } = await import('../src/guardrails/token.js');

const SECRET = 'unit-test-secret-unit-test-secret-0123456789';
const KEY = 'fslo_test_0000000000000000000000000000';
const EXP = 1_800_000_600;
const NOW_MS = (EXP - 600) * 1000;
const PAYLOAD = {
  v: 1 as const,
  paramsHash: 'a'.repeat(64),
  priceCents: 7500,
  freeRun: false,
  exp: EXP,
};

describe('signQuote when the redactor would damage the token', () => {
  beforeEach(() => {
    state.damageFirst = 0;
    state.seen = [];
  });

  it('signs once when the token is clean', async () => {
    const token = await signQuote(PAYLOAD, SECRET, KEY);
    expect(state.seen).toEqual([token]);
    const result = await verifyQuote(token, SECRET, KEY, NOW_MS);
    expect(result).toMatchObject({ ok: true, payload: { exp: EXP } });
  });

  it('signs again with an expiry one second earlier and returns a token that verifies', async () => {
    state.damageFirst = 2;
    const token = await signQuote(PAYLOAD, SECRET, KEY);
    expect(state.seen).toHaveLength(3);
    expect(new Set(state.seen).size).toBe(3);
    expect(token).toBe(state.seen[2]);
    const result = await verifyQuote(token, SECRET, KEY, NOW_MS);
    expect(result).toMatchObject({
      ok: true,
      payload: { exp: EXP - 2, priceCents: 7500, freeRun: false, paramsHash: 'a'.repeat(64) },
    });
  });

  it('never makes the token live longer', async () => {
    state.damageFirst = 5;
    const token = await signQuote(PAYLOAD, SECRET, KEY);
    const result = await verifyQuote(token, SECRET, KEY, NOW_MS);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.exp).toBeLessThanOrEqual(EXP);
  });

  it('gives up after eight attempts and still returns a signed token', async () => {
    state.damageFirst = 100;
    const token = await signQuote(PAYLOAD, SECRET, KEY);
    expect(state.seen).toHaveLength(8);
    const result = await verifyQuote(token, SECRET, KEY, NOW_MS);
    expect(result).toMatchObject({ ok: true, payload: { exp: EXP - 7 } });
  });
});
