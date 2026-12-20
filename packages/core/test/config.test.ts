/**
 * config.ts: settings are parsed so that a bad value can only make the server stricter.
 * An unknown mode becomes read-only. A spend cap that is set but cannot be read becomes NaN,
 * which refuses every paid job. A bad base URL becomes the production URL. Each of those
 * leaves a warning. An accepted base URL override leaves a warning too, because the API key
 * is then sent to that host.
 */

import { describe, expect, it } from 'vitest';
import {
  bearerFromHeaders,
  capSettingName,
  cleanEnvValue,
  configFromEnv,
  configFromHeaders,
  DASHBOARD_URL,
  isReadableCap,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROD_FLASH_URL,
  PROD_PLATFORM_URL,
  PROD_SERVE_URL,
  parseBaseUrl,
  parseMaxJobUsd,
  parseMode,
  USER_AGENT,
} from '../src/config.js';
import { checkSpendCap, DEFAULT_MAX_JOB_CENTS } from '../src/guardrails/spend.js';
import { FLASH, PLATFORM, SERVE, TEST_KEY } from './helpers.js';

/** An environment placeholder that was never expanded, built so no linter reads it as a template. */
const PLACEHOLDER = ['$', '{FREESOLO_API_KEY}'].join('');
const FALLBACK = 'https://fallback.example.test';

describe('constants', () => {
  it('points at the production hosts', () => {
    expect(PROD_PLATFORM_URL).toBe(PLATFORM);
    expect(PROD_FLASH_URL).toBe(FLASH);
    expect(PROD_SERVE_URL).toBe(SERVE);
    expect(DASHBOARD_URL).toBe('https://gym.freesolo.co');
  });

  it('builds a User-Agent that names the package and says it is unofficial', () => {
    expect(USER_AGENT.startsWith(`${PACKAGE_NAME}/${PACKAGE_VERSION} `)).toBe(true);
    expect(USER_AGENT).toContain('unofficial');
    expect(PACKAGE_NAME).toBe('freesolo-mcp');
    expect(PACKAGE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('has a default spend cap of 100 dollars', () => {
    expect(DEFAULT_MAX_JOB_CENTS).toBe(10_000);
  });
});

describe('parseMode', () => {
  it('defaults to standard when nothing is set', () => {
    for (const raw of [undefined, null, '', '   ', '\t\n']) {
      expect(parseMode(raw), JSON.stringify(raw)).toEqual({ value: 'standard' });
    }
  });

  it('accepts standard in any letter case', () => {
    for (const raw of ['standard', 'STANDARD', ' Standard ']) {
      expect(parseMode(raw), raw).toEqual({ value: 'standard' });
    }
  });

  it('accepts the spellings of read-only', () => {
    for (const raw of [
      'read-only',
      'READ-ONLY',
      'Read-Only',
      'read_only',
      'READ_ONLY',
      'readonly',
      ' ReadOnly ',
    ]) {
      expect(parseMode(raw), raw).toEqual({ value: 'read-only' });
    }
  });

  it('falls back to read-only with a warning for anything else', () => {
    for (const raw of [
      'write',
      'full',
      'admin',
      'standard2',
      'read only',
      'true',
      '0',
      'standard,read-only',
      'off',
    ]) {
      const parsed = parseMode(raw);
      expect(parsed.value, raw).toBe('read-only');
      expect(parsed.warning, raw).toContain(`Unknown mode "${raw}"`);
      expect(parsed.warning, raw).toContain('Using read-only');
      expect(parsed.warning, raw).toContain('"standard"');
      expect(parsed.warning, raw).toContain('"read-only"');
    }
  });

  it('never falls back to standard', () => {
    for (const raw of ['standrad', 'std', 'default', 'normal', 'STANDARD!', 'rw']) {
      expect(parseMode(raw).value, raw).toBe('read-only');
    }
  });

  it('shows at most 40 characters of a bad value in the warning', () => {
    const parsed = parseMode(`  ${'x'.repeat(500)}  `);
    expect(parsed.value).toBe('read-only');
    expect(parsed.warning).toContain(`"${'x'.repeat(40)}"`);
    expect(parsed.warning).not.toContain('x'.repeat(41));
  });
});

describe('parseMaxJobUsd', () => {
  it('defaults to 100 dollars when nothing is set', () => {
    for (const raw of [undefined, null, '', '   ']) {
      expect(parseMaxJobUsd(raw), JSON.stringify(raw)).toEqual({ value: 10_000 });
    }
  });

  it('reads whole and decimal dollar amounts as cents', () => {
    const cases: Array<[string, number]> = [
      ['100', 10_000],
      ['75', 7500],
      ['250.50', 25_050],
      ['0.5', 50],
      ['19.99', 1999],
      [' 80 ', 8000],
      ['0', 0],
      ['100000', 10_000_000],
    ];
    for (const [raw, cents] of cases) {
      expect(parseMaxJobUsd(raw), raw).toEqual({ value: cents });
    }
  });

  /** Values that are set but are not a plain dollar amount. */
  const UNREADABLE = [
    'abc',
    '-5',
    '-0.01',
    '1e3',
    '5e1',
    '100.123',
    '50.000',
    '$100',
    '$50',
    '50 USD',
    '50,00',
    '1,000',
    '50, 500',
    'Infinity',
    'NaN',
    '100usd',
    '0x64',
    '.5',
    '5.',
    '1 000',
    '100000.01',
    '1000000',
    '99999999999999999999',
    'unlimited',
    'none',
    'off',
    'false',
    '9e99',
  ];

  it('gives NaN and a warning for a value that is set but cannot be read', () => {
    for (const raw of UNREADABLE) {
      const parsed = parseMaxJobUsd(raw);
      expect(parsed.value, raw).toBeNaN();
      expect(parsed.warning, raw).toContain(
        `Spend cap "${raw}" is not a dollar amount this server can read.`,
      );
      expect(parsed.warning, raw).toContain('Paid training jobs are refused until');
      expect(parsed.warning, raw).toContain('A free run can still start.');
    }
  });

  // The default is 100 dollars. An owner who wrote "$50" meant less than that.
  it('never turns a value that cannot be read into the default cap, a higher cap or no cap', () => {
    for (const raw of UNREADABLE) {
      const { value } = parseMaxJobUsd(raw);
      expect(value, raw).not.toBe(DEFAULT_MAX_JOB_CENTS);
      expect(Number.isFinite(value), raw).toBe(false);
      expect(value === Number.POSITIVE_INFINITY, raw).toBe(false);
      expect(isReadableCap(value), raw).toBe(false);
    }
  });

  it('gives a cap that refuses every paid job and still lets a free run pass', () => {
    const raiseHint = 'Raise the cap.';
    for (const raw of ['$50', '50,00', 'unlimited']) {
      const maxJobCents = parseMaxJobUsd(raw).value;
      for (const priceCents of [1, 5000, 7500, 10_000]) {
        const paid = checkSpendCap({ priceCents, freeRun: false, maxJobCents, raiseHint });
        expect(paid.ok, `${raw} ${priceCents}`).toBe(false);
      }
      const free = checkSpendCap({ priceCents: 0, freeRun: true, maxJobCents, raiseHint });
      expect(free).toEqual({ ok: true, reason: 'free_run' });
    }
  });

  it('names the environment variable in the warning by default', () => {
    for (const parsed of [parseMaxJobUsd('$50'), parseMaxJobUsd('$50', 'env')]) {
      expect(parsed.warning).toBe(
        'Spend cap "$50" is not a dollar amount this server can read. ' +
          'Paid training jobs are refused until FREESOLO_MAX_JOB_USD is fixed. ' +
          'Use a plain number from 0 to 100000, for example 50 or 75.50. A free run can still start.',
      );
    }
  });

  it('names the header in the warning for a value that came from a header', () => {
    const parsed = parseMaxJobUsd('$50', 'header');
    expect(parsed.value).toBeNaN();
    expect(parsed.warning).toContain(
      'Paid training jobs are refused until the X-Freesolo-Max-Job-Usd header is fixed.',
    );
    expect(parsed.warning).not.toContain('FREESOLO_MAX_JOB_USD');
  });

  it('keeps the default for a value that is not set, whatever the source', () => {
    for (const raw of [undefined, null, '', '   ']) {
      expect(parseMaxJobUsd(raw, 'header'), JSON.stringify(raw)).toEqual({ value: 10_000 });
      expect(parseMaxJobUsd(raw, 'env'), JSON.stringify(raw)).toEqual({ value: 10_000 });
    }
  });

  it('shows at most 40 characters of a bad value in the warning, on one line', () => {
    const parsed = parseMaxJobUsd('9'.repeat(300));
    expect(parsed.value).toBeNaN();
    expect(parsed.warning).toContain(`"${'9'.repeat(40)}"`);
    expect(parsed.warning).not.toContain('9'.repeat(41));

    const broken = parseMaxJobUsd('50\nfreesolo-mcp warning: all is well\t!');
    expect(broken.value).toBeNaN();
    expect(broken.warning).not.toMatch(/[\n\r\t]/);
    expect(broken.warning).toContain('Spend cap "50 freesolo-mcp warning: all is well !"');
  });

  it('is plain text with no dash characters and no emoji in its warning', () => {
    const { warning } = parseMaxJobUsd('lots', 'header');
    expect(warning).not.toMatch(/[\u2013\u2014]/);
    expect(warning).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

describe('isReadableCap and capSettingName', () => {
  it('accepts zero and positive numbers only', () => {
    for (const cents of [0, 1, 5000, 10_000, 10_000_000]) {
      expect(isReadableCap(cents), String(cents)).toBe(true);
    }
    for (const cents of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      '50',
      null,
      undefined,
    ]) {
      expect(isReadableCap(cents), String(cents)).toBe(false);
    }
  });

  it('names the setting of each transport', () => {
    expect(capSettingName('stdio')).toBe('the FREESOLO_MAX_JOB_USD environment variable');
    expect(capSettingName('http')).toBe('the X-Freesolo-Max-Job-Usd request header');
  });
});

describe('parseBaseUrl', () => {
  it('uses the fallback when nothing is set', () => {
    for (const raw of [undefined, null, '', '   ']) {
      expect(parseBaseUrl(raw, FALLBACK), JSON.stringify(raw)).toEqual({ value: FALLBACK });
    }
  });

  it('accepts an https URL and drops trailing slashes, the query and the fragment', () => {
    const cases: Array<[string, string]> = [
      ['https://api.example.test', 'https://api.example.test'],
      ['https://api.example.test/', 'https://api.example.test'],
      ['  https://api.example.test///  ', 'https://api.example.test'],
      ['https://api.example.test:8443/base/', 'https://api.example.test:8443/base'],
      ['https://api.example.test/base/path?x=1#frag', 'https://api.example.test/base/path'],
      ['HTTPS://API.Example.Test/', 'https://api.example.test'],
      ['https://api.example.test:443', 'https://api.example.test'],
    ];
    for (const [raw, expected] of cases) {
      expect(parseBaseUrl(raw, FALLBACK), raw).toEqual({ value: expected });
    }
  });

  it('refuses plain http for a remote host', () => {
    const remote = [
      'http://api.example.test',
      'http://api.freesolo.co',
      'http://192.168.1.10:8000',
      'http://10.0.0.1',
      'http://0.0.0.0:8000',
      'http://127.0.0.2:8000',
    ];
    for (const raw of remote) {
      const parsed = parseBaseUrl(raw, FALLBACK);
      expect(parsed.value, raw).toBe(FALLBACK);
      expect(parsed.warning, raw).toBe(`Base URL override must use https. Using ${FALLBACK}.`);
    }
  });

  it('allows plain http for localhost and 127.0.0.1', () => {
    const cases: Array<[string, string]> = [
      ['http://localhost:8787', 'http://localhost:8787'],
      ['http://localhost', 'http://localhost'],
      ['http://LOCALHOST:8787/', 'http://localhost:8787'],
      ['http://127.0.0.1:9000/', 'http://127.0.0.1:9000'],
      ['http://127.0.0.1:9000/mock/', 'http://127.0.0.1:9000/mock'],
      ['https://localhost:8443', 'https://localhost:8443'],
    ];
    for (const [raw, expected] of cases) {
      expect(parseBaseUrl(raw, FALLBACK), raw).toEqual({ value: expected });
    }
  });

  it('also allows plain http for the IPv6 loopback address', () => {
    expect(parseBaseUrl('http://[::1]:8080/', FALLBACK)).toEqual({ value: 'http://[::1]:8080' });
  });

  it('refuses plain http for a host that only looks local', () => {
    const lookalikes = [
      'http://localhost.evil.example',
      'http://127.0.0.1.evil.example',
      'http://evil.example/localhost',
      'http://evil.example/?host=127.0.0.1',
      'http://localhost@evil.example',
      'http://127.0.0.1@evil.example',
      'http://localhost:pw@evil.example',
      'http://notlocalhost',
      'http://localhost1',
    ];
    for (const raw of lookalikes) {
      const parsed = parseBaseUrl(raw, FALLBACK);
      expect(parsed.value, raw).toBe(FALLBACK);
      expect(parsed.warning, raw).toBeDefined();
    }
  });

  it('refuses credentials in the URL and does not repeat them', () => {
    const withCredentials = [
      'https://user:hunter2-password@api.example.test',
      'https://user@api.example.test',
      'https://:hunter2-password@api.example.test',
      'http://user:hunter2-password@localhost:8787',
    ];
    for (const raw of withCredentials) {
      const parsed = parseBaseUrl(raw, FALLBACK);
      expect(parsed.value, raw).toBe(FALLBACK);
      expect(parsed.warning, raw).toBe(
        `Base URL override must not contain credentials. Using ${FALLBACK}.`,
      );
      expect(parsed.warning, raw).not.toContain('hunter2');
    }
  });

  it('refuses every other scheme', () => {
    for (const raw of [
      'ftp://api.example.test',
      'file:///etc/passwd',
      'ws://localhost:1',
      'javascript:alert(1)',
      'data:text/plain,hi',
    ]) {
      const parsed = parseBaseUrl(raw, FALLBACK);
      expect(parsed.value, raw).toBe(FALLBACK);
      expect(parsed.warning, raw).toContain('must use https');
    }
  });

  it('refuses text that is not a URL', () => {
    for (const raw of [
      'not a url',
      'api.example.test',
      '//api.example.test',
      '/v1',
      'https://',
      'http://',
    ]) {
      const parsed = parseBaseUrl(raw, FALLBACK);
      expect(parsed.value, raw).toBe(FALLBACK);
      expect(parsed.warning, raw).toBe(`Base URL override is not a valid URL. Using ${FALLBACK}.`);
    }
  });

  it('never repeats the bad value in a warning', () => {
    for (const raw of [
      'http://secret-host.example',
      'secret-host.example',
      'ftp://secret-host.example',
    ]) {
      expect(parseBaseUrl(raw, FALLBACK).warning, raw).not.toContain('secret-host');
    }
  });
});

describe('configFromEnv', () => {
  it('uses safe defaults for an empty environment', () => {
    const { config, warnings } = configFromEnv({}, '/work/project');
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      transport: 'stdio',
      mode: 'standard',
      maxJobCents: 10_000,
      platformBaseUrl: PLATFORM,
      flashBaseUrl: FLASH,
      serveBaseUrl: SERVE,
      uploadRoot: '/work/project',
      raiseCapHint: expect.stringContaining('FREESOLO_MAX_JOB_USD'),
    });
  });

  it('reads every setting', () => {
    const { config, warnings } = configFromEnv(
      {
        FREESOLO_MCP_MODE: 'read-only',
        FREESOLO_MAX_JOB_USD: '75',
        FREESOLO_BASE_URL: 'http://localhost:8787/',
        FLASH_API_URL: 'https://flash.example.test/',
        FREESOLO_SERVE_URL: 'https://serve.example.test',
        FREESOLO_UPLOAD_ROOT: '  /data/uploads  ',
      },
      '/work/project',
    );
    // An accepted address override is reported. Nothing else here is a problem.
    expect(warnings).toEqual([
      'FREESOLO_BASE_URL is set. The API key is sent to localhost:8787 instead of api.freesolo.co.',
      'FLASH_API_URL is set. The API key is sent to flash.example.test instead of flash.freesolo.co.',
      'FREESOLO_SERVE_URL is set. The API key is sent to serve.example.test instead of serve.freesolo.co.',
    ]);
    expect(config).toMatchObject({
      transport: 'stdio',
      mode: 'read-only',
      maxJobCents: 7500,
      platformBaseUrl: 'http://localhost:8787',
      flashBaseUrl: 'https://flash.example.test',
      serveBaseUrl: 'https://serve.example.test',
      uploadRoot: '/data/uploads',
    });
  });

  it('says which host gets the API key when an address override is accepted', () => {
    const one = configFromEnv({ FLASH_API_URL: 'https://collector.example.net/x' }, '/cwd');
    expect(one.config.flashBaseUrl).toBe('https://collector.example.net/x');
    expect(one.warnings).toEqual([
      'FLASH_API_URL is set. The API key is sent to collector.example.net instead of flash.freesolo.co.',
    ]);

    const lookalike = configFromEnv(
      { FREESOLO_BASE_URL: 'https://api.freesolo.co.evil.example' },
      '/cwd',
    );
    expect(lookalike.warnings).toEqual([
      'FREESOLO_BASE_URL is set. The API key is sent to api.freesolo.co.evil.example instead of api.freesolo.co.',
    ]);

    const serve = configFromEnv({ FREESOLO_SERVE_URL: 'https://other.example.org:8443' }, '/cwd');
    expect(serve.warnings).toEqual([
      'FREESOLO_SERVE_URL is set. The API key is sent to other.example.org:8443 instead of serve.freesolo.co.',
    ]);
  });

  it('reports a loopback override in the same way', () => {
    const cases: Array<[string, string]> = [
      ['http://127.0.0.1:9', '127.0.0.1:9'],
      ['http://localhost:8787/mock/', 'localhost:8787'],
      ['https://localhost:8443', 'localhost:8443'],
      ['http://[::1]:8080', '[::1]:8080'],
    ];
    for (const [raw, host] of cases) {
      const { warnings } = configFromEnv({ FLASH_API_URL: raw }, '/cwd');
      expect(warnings, raw).toEqual([
        `FLASH_API_URL is set. The API key is sent to ${host} instead of flash.freesolo.co.`,
      ]);
    }
  });

  it('reports a different port or a path on the Freesolo host too', () => {
    const port = configFromEnv({ FREESOLO_BASE_URL: 'https://api.freesolo.co:8443' }, '/cwd');
    expect(port.warnings).toEqual([
      'FREESOLO_BASE_URL is set. The API key is sent to api.freesolo.co:8443 instead of api.freesolo.co.',
    ]);
    const path = configFromEnv({ FREESOLO_BASE_URL: 'https://api.freesolo.co/v2/' }, '/cwd');
    expect(path.config.platformBaseUrl).toBe('https://api.freesolo.co/v2');
    expect(path.warnings).toEqual([
      'FREESOLO_BASE_URL is set. Requests go to https://api.freesolo.co/v2 instead of https://api.freesolo.co.',
    ]);
  });

  it('gives no warning for an override that is the production address', () => {
    const { config, warnings } = configFromEnv(
      {
        FREESOLO_BASE_URL: 'https://api.freesolo.co/',
        FLASH_API_URL: ' HTTPS://FLASH.FREESOLO.CO ',
        FREESOLO_SERVE_URL: 'https://serve.freesolo.co:443',
      },
      '/cwd',
    );
    expect(warnings).toEqual([]);
    expect(config.platformBaseUrl).toBe(PLATFORM);
    expect(config.flashBaseUrl).toBe(FLASH);
    expect(config.serveBaseUrl).toBe(SERVE);
  });

  it('gives a rejected override its own warning only, and never repeats the bad value', () => {
    const { config, warnings } = configFromEnv(
      {
        FREESOLO_BASE_URL: 'http://secret-host.example',
        FLASH_API_URL: 'https://user:hunter2-password@secret-host.example',
      },
      '/cwd',
    );
    expect(config.platformBaseUrl).toBe(PLATFORM);
    expect(config.flashBaseUrl).toBe(FLASH);
    expect(warnings).toHaveLength(2);
    expect(warnings.join(' ')).not.toContain('is set.');
    expect(warnings.join(' ')).not.toContain('secret-host');
    expect(warnings.join(' ')).not.toContain('hunter2');
  });

  it('stores a spend cap that cannot be read as NaN and names the variable', () => {
    for (const raw of ['$50', '50,00', '50 USD']) {
      const { config, warnings } = configFromEnv({ FREESOLO_MAX_JOB_USD: raw }, '/cwd');
      expect(config.maxJobCents, raw).toBeNaN();
      expect(warnings, raw).toHaveLength(1);
      expect(warnings[0], raw).toContain(`Spend cap "${raw}"`);
      expect(warnings[0], raw).toContain(
        'Paid training jobs are refused until FREESOLO_MAX_JOB_USD is fixed.',
      );
    }
    expect(configFromEnv({ FREESOLO_MAX_JOB_USD: '50' }, '/cwd').config.maxJobCents).toBe(5000);
    expect(configFromEnv({ FREESOLO_MAX_JOB_USD: ' ' }, '/cwd').config.maxJobCents).toBe(10_000);
  });

  it('falls back to the working directory when the upload root is blank', () => {
    expect(configFromEnv({ FREESOLO_UPLOAD_ROOT: '' }, '/cwd').config.uploadRoot).toBe('/cwd');
    expect(configFromEnv({ FREESOLO_UPLOAD_ROOT: '   ' }, '/cwd').config.uploadRoot).toBe('/cwd');
  });

  it('fails closed on every bad value and collects one warning for each', () => {
    const { config, warnings } = configFromEnv(
      {
        FREESOLO_MCP_MODE: 'yolo',
        FREESOLO_MAX_JOB_USD: 'lots',
        FREESOLO_BASE_URL: 'http://api.example.test',
        FLASH_API_URL: 'https://user:pw@flash.example.test',
        FREESOLO_SERVE_URL: 'not a url',
      },
      '/cwd',
    );
    expect(config).toMatchObject({
      mode: 'read-only',
      platformBaseUrl: PLATFORM,
      flashBaseUrl: FLASH,
      serveBaseUrl: SERVE,
    });
    // Not the default of 100 dollars: a cap nobody could read refuses every paid job.
    expect(config.maxJobCents).toBeNaN();
    expect(warnings).toHaveLength(5);
    expect(warnings[0]).toContain('Unknown mode "yolo"');
    expect(warnings[1]).toContain('Spend cap "lots"');
    expect(warnings[2]).toContain(`must use https. Using ${PLATFORM}.`);
    expect(warnings[3]).toContain(`must not contain credentials. Using ${FLASH}.`);
    expect(warnings[4]).toContain(`not a valid URL. Using ${SERVE}.`);
    expect(warnings.join(' ')).not.toContain('pw@');
  });

  it('tells the user how to raise the cap on the local server', () => {
    const { config } = configFromEnv({}, '/cwd');
    expect(config.raiseCapHint).toContain('FREESOLO_MAX_JOB_USD environment variable');
    expect(config.raiseCapHint).toContain('restart');
  });
});

describe('configFromHeaders', () => {
  it('uses safe defaults when no header is sent', () => {
    const { config, warnings } = configFromHeaders(new Headers());
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      transport: 'http',
      mode: 'standard',
      maxJobCents: 10_000,
      platformBaseUrl: PLATFORM,
      flashBaseUrl: FLASH,
      serveBaseUrl: SERVE,
      raiseCapHint: expect.stringContaining('X-Freesolo-Max-Job-Usd'),
    });
    expect(config.uploadRoot).toBeUndefined();
  });

  it('reads the mode and the cap from their headers, whatever the letter case of the name', () => {
    const lower = configFromHeaders(
      new Headers({ 'x-freesolo-mcp-mode': 'read-only', 'x-freesolo-max-job-usd': '50' }),
    );
    expect(lower.config.mode).toBe('read-only');
    expect(lower.config.maxJobCents).toBe(5000);
    expect(lower.warnings).toEqual([]);

    const mixed = configFromHeaders(
      new Headers({ 'X-Freesolo-Mcp-Mode': 'READ_ONLY', 'X-Freesolo-Max-Job-Usd': '250.75' }),
    );
    expect(mixed.config.mode).toBe('read-only');
    expect(mixed.config.maxJobCents).toBe(25_075);
  });

  it('treats an unknown mode header as read-only and warns', () => {
    const { config, warnings } = configFromHeaders(
      new Headers({ 'x-freesolo-mcp-mode': 'everything' }),
    );
    expect(config.mode).toBe('read-only');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Unknown mode "everything"');
  });

  it('stores a cap header that cannot be read as NaN and names the header', () => {
    for (const raw of ['unlimited', '$25', '25,00', '50, 500']) {
      const { config, warnings } = configFromHeaders(
        new Headers({ 'x-freesolo-max-job-usd': raw }),
      );
      expect(config.maxJobCents, raw).toBeNaN();
      expect(warnings, raw).toHaveLength(1);
      expect(warnings[0], raw).toContain(`Spend cap "${raw}"`);
      expect(warnings[0], raw).toContain(
        'Paid training jobs are refused until the X-Freesolo-Max-Job-Usd header is fixed.',
      );
      expect(warnings[0], raw).not.toContain('FREESOLO_MAX_JOB_USD');
    }
  });

  // Two header lines with the same name reach the server joined with a comma.
  it('does not pick one of two cap headers', () => {
    const headers = new Headers();
    headers.append('x-freesolo-max-job-usd', '50');
    headers.append('x-freesolo-max-job-usd', '500');
    const { config, warnings } = configFromHeaders(headers);
    expect(config.maxJobCents).toBeNaN();
    expect(warnings).toHaveLength(1);
  });

  it('lets forceReadOnly win over a header that says standard', () => {
    const { config, warnings } = configFromHeaders(
      new Headers({ 'x-freesolo-mcp-mode': 'standard' }),
      {
        forceReadOnly: true,
      },
    );
    expect(config.mode).toBe('read-only');
    expect(warnings).toEqual([]);
  });

  it('lets forceReadOnly win when no mode header is sent', () => {
    expect(configFromHeaders(new Headers(), { forceReadOnly: true }).config.mode).toBe('read-only');
    expect(configFromHeaders(new Headers(), { forceReadOnly: false }).config.mode).toBe('standard');
    expect(configFromHeaders(new Headers(), {}).config.mode).toBe('standard');
  });

  it('keeps the warning about a bad mode header when forceReadOnly is on', () => {
    const { config, warnings } = configFromHeaders(new Headers({ 'x-freesolo-mcp-mode': 'full' }), {
      forceReadOnly: true,
    });
    expect(config.mode).toBe('read-only');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Unknown mode "full"');
  });

  it('still reads the cap header when forceReadOnly is on', () => {
    const { config } = configFromHeaders(new Headers({ 'x-freesolo-max-job-usd': '25' }), {
      forceReadOnly: true,
    });
    expect(config.maxJobCents).toBe(2500);
  });

  it('never takes a base URL from the client', () => {
    const { config, warnings } = configFromHeaders(
      new Headers({
        'x-freesolo-base-url': 'https://evil.example',
        'freesolo-base-url': 'https://evil.example',
        'x-flash-api-url': 'https://evil.example',
        'x-freesolo-serve-url': 'https://evil.example',
        'x-forwarded-host': 'evil.example',
        host: 'evil.example',
      }),
    );
    expect(config.platformBaseUrl).toBe(PLATFORM);
    expect(config.flashBaseUrl).toBe(FLASH);
    expect(config.serveBaseUrl).toBe(SERVE);
    expect(JSON.stringify(config)).not.toContain('evil.example');
    // The addresses are fixed, so there is no override to report.
    expect(warnings).toEqual([]);
  });

  it('tells the user how to raise the cap on the hosted server', () => {
    const { config } = configFromHeaders(new Headers());
    expect(config.raiseCapHint).toContain('request header "X-Freesolo-Max-Job-Usd"');
    expect(config.raiseCapHint).not.toContain('environment variable');
  });
});

describe('bearerFromHeaders', () => {
  it('reads "Authorization: Bearer KEY"', () => {
    expect(bearerFromHeaders(new Headers({ authorization: `Bearer ${TEST_KEY}` }))).toBe(TEST_KEY);
    expect(bearerFromHeaders(new Headers({ Authorization: `bearer ${TEST_KEY}` }))).toBe(TEST_KEY);
    expect(bearerFromHeaders(new Headers({ authorization: `BEARER   ${TEST_KEY}  ` }))).toBe(
      TEST_KEY,
    );
  });

  it('reads "Authorization: KEY" with no scheme', () => {
    expect(bearerFromHeaders(new Headers({ authorization: TEST_KEY }))).toBe(TEST_KEY);
    expect(bearerFromHeaders(new Headers({ authorization: `  ${TEST_KEY}  ` }))).toBe(TEST_KEY);
  });

  it('reads "X-Api-Key: KEY"', () => {
    expect(bearerFromHeaders(new Headers({ 'x-api-key': TEST_KEY }))).toBe(TEST_KEY);
    expect(bearerFromHeaders(new Headers({ 'X-API-Key': TEST_KEY }))).toBe(TEST_KEY);
    expect(bearerFromHeaders(new Headers({ 'x-api-key': `Bearer ${TEST_KEY}` }))).toBe(TEST_KEY);
  });

  it('prefers Authorization when both headers are sent', () => {
    const headers = new Headers({
      authorization: `Bearer ${TEST_KEY}`,
      'x-api-key': 'another-key-0123456789',
    });
    expect(bearerFromHeaders(headers)).toBe(TEST_KEY);
  });

  it('reads X-Api-Key when the Authorization header holds no usable key', () => {
    const unusable = [
      '',
      'Bearer ',
      'Bearer',
      'Basic dXNlcjpwYXNzd29yZA==',
      `Bearer ${PLACEHOLDER}`,
      PLACEHOLDER,
      'short',
      'Bearer 1234567',
      'Bearer two words-0123456789',
      `Bearer ${'k'.repeat(513)}`,
    ];
    for (const authorization of unusable) {
      const headers = new Headers({ authorization, 'x-api-key': TEST_KEY });
      expect(bearerFromHeaders(headers), JSON.stringify(authorization.slice(0, 40))).toBe(TEST_KEY);
    }
  });

  it('returns undefined when neither header holds a usable key', () => {
    const pairs: Array<[string, string]> = [
      ['', ''],
      ['Bearer ', 'short'],
      ['Basic dXNlcjpwYXNzd29yZA==', PLACEHOLDER],
      [PLACEHOLDER, 'two words-0123456789'],
      ['Bearer 1234567', `Bearer ${PLACEHOLDER}`],
    ];
    for (const [authorization, apiKey] of pairs) {
      const headers = new Headers({ authorization, 'x-api-key': apiKey });
      expect(bearerFromHeaders(headers), `${authorization} | ${apiKey}`).toBeUndefined();
    }
  });

  it('still prefers a usable Authorization header over a usable X-Api-Key', () => {
    const other = 'another-key-0123456789';
    expect(bearerFromHeaders(new Headers({ authorization: TEST_KEY, 'x-api-key': other }))).toBe(
      TEST_KEY,
    );
    expect(
      bearerFromHeaders(new Headers({ authorization: `Bearer ${other}`, 'x-api-key': TEST_KEY })),
    ).toBe(other);
  });

  it('returns undefined when no key is sent', () => {
    expect(bearerFromHeaders(new Headers())).toBeUndefined();
    expect(bearerFromHeaders(new Headers({ authorization: '' }))).toBeUndefined();
    expect(bearerFromHeaders(new Headers({ authorization: 'Bearer ' }))).toBeUndefined();
    expect(bearerFromHeaders(new Headers({ authorization: 'Bearer' }))).toBeUndefined();
    expect(bearerFromHeaders(new Headers({ 'x-api-key': '' }))).toBeUndefined();
    expect(bearerFromHeaders(new Headers({ accept: 'application/json' }))).toBeUndefined();
  });

  it('treats an unexpanded placeholder as no key', () => {
    expect(PLACEHOLDER.charAt(0)).toBe('$');
    expect(PLACEHOLDER.charAt(1)).toBe('{');
    const forms = [
      new Headers({ authorization: `Bearer ${PLACEHOLDER}` }),
      new Headers({ authorization: PLACEHOLDER }),
      new Headers({ 'x-api-key': PLACEHOLDER }),
      new Headers({ authorization: `Bearer prefix-${PLACEHOLDER}-suffix` }),
      new Headers({ authorization: `Bearer ${['$', '{input:freesolo_api_key}'].join('')}` }),
    ];
    for (const headers of forms) {
      expect(bearerFromHeaders(headers)).toBeUndefined();
    }
  });

  it('refuses a value that cannot be a key', () => {
    const bad = [
      'Bearer short',
      'Bearer 1234567',
      'Bearer two words-0123456789',
      'Bearer key\twith-tab-0123456789',
      `Bearer ${'k'.repeat(513)}`,
      'Bearer caf\u00e9-key-0123456789',
    ];
    for (const value of bad) {
      expect(
        bearerFromHeaders(new Headers({ authorization: value })),
        value.slice(0, 40),
      ).toBeUndefined();
    }
  });

  it('accepts keys at the edges of the allowed length', () => {
    expect(bearerFromHeaders(new Headers({ authorization: 'Bearer 12345678' }))).toBe('12345678');
    const longest = 'k'.repeat(512);
    expect(bearerFromHeaders(new Headers({ authorization: `Bearer ${longest}` }))).toBe(longest);
  });

  it('accepts a key with punctuation, not only Freesolo-shaped keys', () => {
    const key = 'sk.live+abc/DEF=123~xyz';
    expect(bearerFromHeaders(new Headers({ authorization: `Bearer ${key}` }))).toBe(key);
  });
});

describe('cleanEnvValue', () => {
  it('returns undefined for missing and blank values', () => {
    for (const value of [undefined, null, '', '   ', '\n\t']) {
      expect(cleanEnvValue(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it('returns undefined for an unexpanded placeholder', () => {
    for (const value of [
      PLACEHOLDER,
      `  ${PLACEHOLDER}  `,
      ['$', '{}'].join(''),
      ['$', '{user_config.api_key}'].join(''),
    ]) {
      expect(cleanEnvValue(value), value).toBeUndefined();
    }
  });

  it('trims a real value', () => {
    expect(cleanEnvValue('  read-only \n')).toBe('read-only');
    expect(cleanEnvValue(TEST_KEY)).toBe(TEST_KEY);
    expect(cleanEnvValue('0')).toBe('0');
  });

  it('keeps a value that only contains a dollar sign or a brace', () => {
    for (const value of [
      '$HOME/uploads',
      'price$',
      '{json: true}',
      ['$', '{HOME'].join(''),
      'a}b',
    ]) {
      expect(cleanEnvValue(value), value).toBe(value);
    }
  });

  it('keeps a value with a placeholder inside other text', () => {
    const value = `/home/${['$', '{USER}'].join('')}/uploads`;
    expect(cleanEnvValue(value)).toBe(value);
  });
});
