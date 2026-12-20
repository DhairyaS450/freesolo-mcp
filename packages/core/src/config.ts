/**
 * Runtime configuration shared by both servers.
 *
 * Parsing fails closed. An unrecognized mode becomes read-only. A spend cap that is set
 * but cannot be read is stored as NaN, and a NaN cap refuses every paid job until the value
 * is fixed. It never becomes "no cap" and it never becomes the default cap, which could be
 * higher than the cap the owner meant. Only a cap that is not set at all gives the default.
 *
 * An address override that is not accepted falls back to the production address. One that
 * is accepted is reported as a warning, because the API key is then sent to that host.
 *
 * Problems are collected as warnings so the server can report them without guessing.
 */

import { usdToCents } from './format/money.js';
import { DEFAULT_MAX_JOB_CENTS } from './guardrails/spend.js';

export type Mode = 'standard' | 'read-only';
export type Transport = 'stdio' | 'http';

export const PROD_PLATFORM_URL = 'https://api.freesolo.co';
export const PROD_FLASH_URL = 'https://flash.freesolo.co';
export const PROD_SERVE_URL = 'https://serve.freesolo.co';
export const DASHBOARD_URL = 'https://gym.freesolo.co';

export const PACKAGE_NAME = 'freesolo-mcp';
export const PACKAGE_VERSION = '0.1.0';
export const USER_AGENT = `${PACKAGE_NAME}/${PACKAGE_VERSION} (unofficial; +https://github.com/DhairyaS450/freesolo-mcp)`;

export interface CoreConfig {
  transport: Transport;
  mode: Mode;
  /**
   * Spend cap for one training job, in cents. NaN when a cap was set but could not be read.
   * Every paid job is refused for a NaN cap (guardrails/spend.ts). A free run still passes.
   */
  maxJobCents: number;
  platformBaseUrl: string;
  flashBaseUrl: string;
  /** Serving host for deployed checkpoints. Not in the PRD, see docs/api/DRIFT.md. */
  serveBaseUrl: string;
  /** Folder that local file uploads must live under. Only set for stdio. */
  uploadRoot?: string;
  /** Text shown when the spend cap refuses a job. */
  raiseCapHint: string;
}

export interface ParsedSetting<T> {
  value: T;
  warning?: string;
}

/** `standard` (default) or `read-only`. Anything else is treated as read-only. */
export function parseMode(raw: string | null | undefined): ParsedSetting<Mode> {
  if (raw == null || raw.trim() === '') return { value: 'standard' };
  const normalized = raw.trim().toLowerCase().replace(/_/g, '-');
  if (normalized === 'standard') return { value: 'standard' };
  if (normalized === 'read-only' || normalized === 'readonly') return { value: 'read-only' };
  return {
    value: 'read-only',
    warning: `Unknown mode "${raw.trim().slice(0, 40)}". Using read-only. Valid values are "standard" and "read-only".`,
  };
}

/** Where a spend cap value was read from. Decides which name the warning gives. */
export type CapSource = 'env' | 'header';

const CAP_SETTING: Record<CapSource, string> = {
  env: 'FREESOLO_MAX_JOB_USD',
  header: 'the X-Freesolo-Max-Job-Usd header',
};

/** The highest cap that is accepted, in cents: 100,000 dollars. */
const HIGHEST_CAP_CENTS = 100_000_00;

/** True for a cap that was read. False for the NaN that stands for a cap nobody could read. */
export function isReadableCap(maxJobCents: unknown): maxJobCents is number {
  return typeof maxJobCents === 'number' && Number.isFinite(maxJobCents) && maxJobCents >= 0;
}

/** The name of the setting that holds the spend cap, for messages. */
export function capSettingName(transport: Transport): string {
  return transport === 'http'
    ? 'the X-Freesolo-Max-Job-Usd request header'
    : 'the FREESOLO_MAX_JOB_USD environment variable';
}

/**
 * Spend cap in dollars, returned in cents. A value that is not set gives the default of
 * 100 dollars. A value that is set but is not a plain dollar amount gives NaN and a warning:
 * paid jobs are then refused until it is fixed. It does not fall back to the default,
 * because the default can be higher than the cap the owner meant to set.
 */
export function parseMaxJobUsd(
  raw: string | null | undefined,
  source: CapSource = 'env',
): ParsedSetting<number> {
  if (raw == null || raw.trim() === '') return { value: DEFAULT_MAX_JOB_CENTS };
  const text = raw.trim();
  const cents = /^\d+(\.\d{1,2})?$/.test(text) ? usdToCents(text) : undefined;
  if (cents === undefined || cents > HIGHEST_CAP_CENTS) {
    const shown = text.replace(/\s+/g, ' ').slice(0, 40);
    return {
      value: Number.NaN,
      warning:
        `Spend cap "${shown}" is not a dollar amount this server can read. ` +
        `Paid training jobs are refused until ${CAP_SETTING[source]} is fixed. ` +
        'Use a plain number from 0 to 100000, for example 50 or 75.50. A free run can still start.',
    };
  }
  return { value: cents };
}

/**
 * Validate a base URL override. Only the local server accepts these.
 * Must be https, except for localhost where http is allowed for local test servers.
 */
export function parseBaseUrl(
  raw: string | null | undefined,
  fallback: string,
): ParsedSetting<string> {
  if (raw == null || raw.trim() === '') return { value: fallback };
  try {
    const url = new URL(raw.trim());
    const local =
      url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
      return { value: fallback, warning: `Base URL override must use https. Using ${fallback}.` };
    }
    if (url.username || url.password) {
      return {
        value: fallback,
        warning: `Base URL override must not contain credentials. Using ${fallback}.`,
      };
    }
    return { value: `${url.origin}${url.pathname.replace(/\/+$/, '')}` };
  } catch {
    return { value: fallback, warning: `Base URL override is not a valid URL. Using ${fallback}.` };
  }
}

export interface StdioEnv {
  FREESOLO_MCP_MODE?: string;
  FREESOLO_MAX_JOB_USD?: string;
  FREESOLO_BASE_URL?: string;
  FLASH_API_URL?: string;
  /** Not a Flash CLI variable. Added by this project for the serving host. */
  FREESOLO_SERVE_URL?: string;
  FREESOLO_UPLOAD_ROOT?: string;
}

/**
 * An accepted address override is never silent. The API key goes wherever the address
 * points, so the warning names the variable, the host that gets the key and the Freesolo
 * host it replaces. A rejected override keeps its own warning and the production address.
 */
function reportOverride(
  name: string,
  setting: ParsedSetting<string>,
  production: string,
): ParsedSetting<string> {
  if (setting.warning || setting.value === production) return setting;
  const used = new URL(setting.value);
  const usual = new URL(production);
  return {
    value: setting.value,
    warning:
      used.origin === usual.origin
        ? `${name} is set. Requests go to ${setting.value} instead of ${production}.`
        : `${name} is set. The API key is sent to ${used.host} instead of ${usual.host}.`,
  };
}

export function configFromEnv(
  env: StdioEnv,
  cwd: string,
): { config: CoreConfig; warnings: string[] } {
  const mode = parseMode(env.FREESOLO_MCP_MODE);
  const cap = parseMaxJobUsd(env.FREESOLO_MAX_JOB_USD, 'env');
  const platform = reportOverride(
    'FREESOLO_BASE_URL',
    parseBaseUrl(env.FREESOLO_BASE_URL, PROD_PLATFORM_URL),
    PROD_PLATFORM_URL,
  );
  const flash = reportOverride(
    'FLASH_API_URL',
    parseBaseUrl(env.FLASH_API_URL, PROD_FLASH_URL),
    PROD_FLASH_URL,
  );
  const serve = reportOverride(
    'FREESOLO_SERVE_URL',
    parseBaseUrl(env.FREESOLO_SERVE_URL, PROD_SERVE_URL),
    PROD_SERVE_URL,
  );
  const warnings = [mode, cap, platform, flash, serve]
    .map((setting) => setting.warning)
    .filter((warning): warning is string => Boolean(warning));
  return {
    config: {
      transport: 'stdio',
      mode: mode.value,
      maxJobCents: cap.value,
      platformBaseUrl: platform.value,
      flashBaseUrl: flash.value,
      serveBaseUrl: serve.value,
      uploadRoot: env.FREESOLO_UPLOAD_ROOT?.trim() || cwd,
      raiseCapHint:
        'To allow it, set the FREESOLO_MAX_JOB_USD environment variable to a higher dollar amount and restart the MCP client.',
    },
    warnings,
  };
}

/** Hosted mode. Base URLs are fixed to production and cannot be changed by the client (PRD 8.2). */
export function configFromHeaders(
  headers: Headers,
  options: { forceReadOnly?: boolean } = {},
): { config: CoreConfig; warnings: string[] } {
  const headerMode = parseMode(headers.get('x-freesolo-mcp-mode'));
  // The /mcp/readonly path can only tighten the mode. A header cannot loosen it again.
  const mode: ParsedSetting<Mode> = options.forceReadOnly
    ? { value: 'read-only', warning: headerMode.warning }
    : headerMode;
  const cap = parseMaxJobUsd(headers.get('x-freesolo-max-job-usd'), 'header');
  const warnings = [mode, cap]
    .map((setting) => setting.warning)
    .filter((warning): warning is string => Boolean(warning));
  return {
    config: {
      transport: 'http',
      mode: mode.value,
      maxJobCents: cap.value,
      platformBaseUrl: PROD_PLATFORM_URL,
      flashBaseUrl: PROD_FLASH_URL,
      serveBaseUrl: PROD_SERVE_URL,
      raiseCapHint:
        'To allow it, send the request header "X-Freesolo-Max-Job-Usd" with a higher dollar amount.',
    },
    warnings,
  };
}

const KEY_SHAPE = /^[\x21-\x7e]{8,512}$/;

/** The key in one header value, or undefined when the value cannot be a key. */
function usableKey(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const key = raw.replace(/^\s*bearer\s+/i, '').trim();
  if (!KEY_SHAPE.test(key) || key.includes('${')) return undefined;
  return key;
}

/**
 * Pull the key out of the request headers. Three shapes are accepted, because MCP clients
 * produce all three: `Authorization: Bearer <key>`, `Authorization: <key>` and `X-Api-Key: <key>`.
 * Returns undefined when no usable key is present. An unexpanded `${VAR}` placeholder counts as no key.
 *
 * Each header is checked by itself and the first usable one wins, Authorization first. An
 * Authorization header that holds no usable key (empty, Basic credentials for a proxy, a
 * placeholder) does not hide a valid X-Api-Key.
 */
export function bearerFromHeaders(headers: Headers): string | undefined {
  return usableKey(headers.get('authorization')) ?? usableKey(headers.get('x-api-key'));
}

/** Treat empty text and unexpanded `${VAR}` placeholders as "not set". Used for every environment value. */
export function cleanEnvValue(value: string | undefined | null): string | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || /^\$\{[^}]*\}$/.test(trimmed)) return undefined;
  return trimmed;
}
