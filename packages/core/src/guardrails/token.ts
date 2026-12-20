/**
 * Quote confirmation tokens (PRD 9.3).
 *
 * token = base64url(JSON payload) + "." + base64url(HMAC-SHA256)
 *
 * The signature covers the payload and a fingerprint of the caller's API key, so a
 * token minted for one key does not verify for another. The key itself is never
 * placed in the token.
 *
 * What a valid token proves: this server fetched a price for exactly these
 * parameters less than ten minutes ago. It does not prove a human approved.
 */

import type { webcrypto } from 'node:crypto';
import { redact } from '../redact.js';
import { base64UrlDecode, base64UrlEncode, sha256Hex } from './canonical.js';

// Type-only import. At runtime this file uses the global Web Crypto object, so it
// also runs on edge runtimes that have no node:crypto module.
type CryptoKey = webcrypto.CryptoKey;
type BufferSource = webcrypto.BufferSource;

export const QUOTE_TTL_SECONDS = 600;

export interface QuotePayload {
  /** Token format version. */
  v: 1;
  /** SHA-256 of the canonical start parameters. */
  paramsHash: string;
  /** Price in cents at quote time. */
  priceCents: number;
  /** True when the quote said this job uses the free run. */
  freeRun: boolean;
  /** Expiry, seconds since the Unix epoch. */
  exp: number;
}

export type QuoteVerifyFailure = 'malformed' | 'bad_signature' | 'expired';

export type QuoteVerifyResult =
  { ok: true; payload: QuotePayload } | { ok: false; reason: QuoteVerifyFailure };

export type TokenSecret = Uint8Array | string;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A fresh 32 byte secret. The stdio server makes one per process. */
export function randomSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

async function importKey(secret: TokenSecret): Promise<CryptoKey> {
  const raw = typeof secret === 'string' ? encoder.encode(secret) : secret;
  if (raw.byteLength < 16) throw new Error('Confirmation secret must be at least 16 bytes');
  return crypto.subtle.importKey(
    'raw',
    raw as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

async function signedMessage(body: string, apiKey: string | undefined): Promise<Uint8Array> {
  const fingerprint = await sha256Hex(`freesolo-mcp:quote:${apiKey ?? ''}`);
  return encoder.encode(`${body}.${fingerprint}`);
}

/** How many times signQuote shortens the life of a token by one second to get a clean one. */
const SIGN_ATTEMPTS = 8;

/**
 * Every tool result goes through the redactor, which blanks out anything shaped like a
 * Freesolo key. A token is random text, so about one in thirty million would hold such a
 * shape and reach the caller damaged. When that happens the token is signed again with an
 * expiry one second earlier, which gives new random text. The caller's own key is passed
 * to the redactor too, so a token can never contain it.
 */
export async function signQuote(
  payload: QuotePayload,
  secret: TokenSecret,
  apiKey: string | undefined,
): Promise<string> {
  const key = await importKey(secret);
  let token = '';
  for (let attempt = 0; attempt < SIGN_ATTEMPTS; attempt++) {
    const signed = attempt === 0 ? payload : { ...payload, exp: payload.exp - attempt };
    const body = base64UrlEncode(JSON.stringify(signed));
    const message = await signedMessage(body, apiKey);
    const signature = await crypto.subtle.sign('HMAC', key, message as BufferSource);
    token = `${body}.${base64UrlEncode(new Uint8Array(signature))}`;
    if (redact(token, [apiKey]) === token) break;
  }
  return token;
}

function isPayload(value: unknown): value is QuotePayload {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === 1 &&
    typeof p.paramsHash === 'string' &&
    /^[0-9a-f]{64}$/.test(p.paramsHash) &&
    typeof p.priceCents === 'number' &&
    Number.isInteger(p.priceCents) &&
    p.priceCents >= 0 &&
    typeof p.freeRun === 'boolean' &&
    typeof p.exp === 'number' &&
    Number.isFinite(p.exp)
  );
}

/**
 * Verify signature first, then shape, then expiry. The signature check is
 * constant time (`crypto.subtle.verify`).
 * @param nowMs current time in milliseconds
 */
export async function verifyQuote(
  token: string,
  secret: TokenSecret,
  apiKey: string | undefined,
  nowMs: number,
): Promise<QuoteVerifyResult> {
  if (typeof token !== 'string' || token.length > 2048) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
  const [body, sig] = parts as [string, string];

  let signature: Uint8Array;
  try {
    signature = base64UrlDecode(sig);
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const key = await importKey(secret);
  const message = await signedMessage(body, apiKey);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature as BufferSource,
    message as BufferSource,
  );
  if (!valid) return { ok: false, reason: 'bad_signature' };

  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(base64UrlDecode(body)));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!isPayload(payload)) return { ok: false, reason: 'malformed' };
  if (payload.exp * 1000 <= nowMs) return { ok: false, reason: 'expired' };
  return { ok: true, payload };
}
