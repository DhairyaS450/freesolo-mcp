/**
 * Log lines: what they hold, and that they never hold the key, a header, the query
 * string, a tool argument or a body.
 */

import { sha256Hex } from '@freesolo-mcp/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLASH, fixtureBody, PLATFORM, TEST_KEY } from '../../core/test/helpers.js';
import { createApp, type LogLine } from '../src/index.js';
import {
  BASE,
  type Harness,
  type HarnessOptions,
  JSON_HEADERS,
  makeHarness,
  OTHER_KEY,
  whoamiRoutes,
} from './harness.js';

const harnesses: Harness[] = [];

function start(options: HarnessOptions = {}): Harness {
  const harness = makeHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length) await harnesses.pop()?.close();
  vi.restoreAllMocks();
});

const AUTH = { authorization: `Bearer ${TEST_KEY}` };
const WHOAMI = { name: 'freesolo_whoami', arguments: {} };

/** Every field name a log line may have. */
const ALLOWED_FIELDS = new Set([
  'ts',
  'event',
  'tool',
  'outcome',
  'error_kind',
  'upstream_status',
  'duration_ms',
  'key',
  'backend',
  'route',
  'method',
  'status',
  'attempt',
  'reason',
  'name',
]);

function expectSafe(lines: LogLine[], forbidden: string[]): void {
  expect(lines.length).toBeGreaterThan(0);
  const text = JSON.stringify(lines);
  for (const secret of forbidden) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/bearer/i);
  expect(text).not.toMatch(/authorization/i);
  expect(text).not.toMatch(/fslo_/);
  for (const line of lines) {
    for (const [field, value] of Object.entries(line)) {
      expect(ALLOWED_FIELDS.has(field), `unexpected log field ${field}`).toBe(true);
      // Flat lines only: no nested object could smuggle a body or a header map.
      expect(value === null || ['string', 'number'].includes(typeof value), field).toBe(true);
      if (typeof value === 'string') expect(value.length, field).toBeLessThanOrEqual(80);
    }
    expect(line.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
}

describe('log lines', () => {
  it('one line per upstream call and one per tool call, with the documented fields', async () => {
    const h = start({
      env: { KEY_HASH_SALT: 'a-long-enough-key-hash-salt' },
      routes: whoamiRoutes(),
    });
    const client = await h.connect({ headers: AUTH });
    await client.listTools();
    expect(h.logs).toHaveLength(0);

    await client.callTool(WHOAMI);
    const upstream = h.logs.filter((line) => line.event === 'upstream');
    const tool = h.logs.filter((line) => line.event === 'tool');
    expect(upstream).toHaveLength(2);
    expect(tool).toHaveLength(1);
    expect(h.logs).toHaveLength(3);

    expect(upstream.map((line) => line.route).sort()).toEqual(['health', 'me']);
    for (const line of upstream) {
      expect(line).toMatchObject({
        ts: '2026-12-20T12:00:00.000Z',
        event: 'upstream',
        backend: 'flash',
        method: 'GET',
        status: 200,
        duration_ms: 0,
        attempt: 1,
      });
      expect(line.key).toMatch(/^[0-9a-f]{12}$/);
    }
    expect(tool[0]).toEqual({
      ts: '2026-12-20T12:00:00.000Z',
      event: 'tool',
      tool: 'freesolo_whoami',
      outcome: 'ok',
      upstream_status: 200,
      duration_ms: 0,
      key: upstream[0]?.key,
    });
    expectSafe(h.logs, [TEST_KEY]);
  });

  it('never contain the key, the Authorization header, the query string or tool arguments', async () => {
    const jobId = 'c0ffee00-1234-4abc-8def-0123456789ab';
    const h = start({
      routes: {
        ...whoamiRoutes(),
        // Freesolo echoes the key and the header back in an error body. None of it may be logged.
        [`GET ${PLATFORM}/api/training/jobs/${jobId}`]: {
          status: 404,
          json: { detail: `no job for Authorization: Bearer ${TEST_KEY} body-canary-7391` },
        },
      },
    });
    const client = await h.connect({
      path: '/mcp?trace=query-canary-5521',
      headers: { ...AUTH, 'x-canary': 'header-canary-8842', 'user-agent': 'agent-canary-1177' },
    });
    await client.callTool(WHOAMI);
    await client.callTool({ name: 'freesolo_get_training_job', arguments: { job_id: jobId } });
    await client.callTool({ name: 'freesolo_whoami', arguments: { note: 'argument-canary-6604' } });
    // A request the SDK rejects, and one that is not JSON at all.
    await h.send('/mcp', {
      method: 'POST',
      headers: { ...JSON_HEADERS, ...AUTH },
      body: 'garbage-canary-3310 {',
    });
    await h.send('/mcp', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'text/plain', accept: 'application/json' },
      body: 'plain-canary-9925',
    });

    expect(
      h.logs.some((line) => line.event === 'tool' && line.tool === 'freesolo_get_training_job'),
    ).toBe(true);
    expectSafe(h.logs, [
      TEST_KEY,
      jobId,
      'c0ffee00',
      'query-canary-5521',
      'header-canary-8842',
      'agent-canary-1177',
      'argument-canary-6604',
      'body-canary-7391',
      'garbage-canary-3310',
      'plain-canary-9925',
      'user@example.com',
      '/mcp?',
    ]);
  });

  it('records the status Freesolo answered with, also when the call fails', async () => {
    const h = start({
      routes: {
        [`GET ${FLASH}/v1/me`]: { status: 401, json: { detail: `bad key ${TEST_KEY}` } },
        [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
      },
    });
    const client = await h.connect({ headers: AUTH });
    const result = await client.callTool(WHOAMI);
    expect(result.isError).toBe(true);
    // The key that Freesolo echoed is removed from the answer as well.
    expect(JSON.stringify(result)).not.toContain(TEST_KEY);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ event: 'upstream', route: 'me', status: 401 }),
    );
    expect(h.logs.at(-1)).toMatchObject({ event: 'tool', outcome: 'error', error_kind: 'auth' });
    expectSafe(h.logs, [TEST_KEY]);
  });

  it('logs a call without a key under "none"', async () => {
    const h = start();
    const client = await h.connect();
    await client.callTool(WHOAMI);
    expect(h.logs).toEqual([
      expect.objectContaining({
        event: 'tool',
        tool: 'freesolo_whoami',
        outcome: 'error',
        error_kind: 'no_key',
        upstream_status: null,
        key: 'none',
      }),
    ]);
  });

  it('logs the health probe without a caller', async () => {
    const h = start({
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    await h.send('/health');
    expect(h.logs).toEqual([
      expect.objectContaining({
        event: 'upstream',
        backend: 'flash',
        route: 'health',
        status: 200,
        key: 'none',
      }),
    ]);
  });
});

describe('the key hash in log lines', () => {
  async function tagFor(h: Harness, key: string): Promise<string> {
    const before = h.logs.length;
    const client = await h.connect({ headers: { authorization: `Bearer ${key}` } });
    await client.callTool(WHOAMI);
    const line = h.logs.slice(before).find((entry) => entry.event === 'tool');
    if (line?.event !== 'tool') throw new Error('no tool log line');
    return line.key;
  }

  it('is 12 hex characters, the same for the same key and different for another key', async () => {
    const h = start({
      env: { KEY_HASH_SALT: 'a-long-enough-key-hash-salt' },
      routes: whoamiRoutes(),
    });
    const first = await tagFor(h, TEST_KEY);
    const again = await tagFor(h, TEST_KEY);
    const other = await tagFor(h, OTHER_KEY);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    // Salted: it is not the start of the plain SHA-256 of the key.
    expect(first).not.toBe((await sha256Hex(TEST_KEY)).slice(0, 12));
  });

  it('is stable across instances that share KEY_HASH_SALT and changes with the salt', async () => {
    const salt = { KEY_HASH_SALT: 'a-long-enough-key-hash-salt' };
    const one = await tagFor(start({ env: salt, routes: whoamiRoutes() }), TEST_KEY);
    const two = await tagFor(start({ env: salt, routes: whoamiRoutes() }), TEST_KEY);
    const three = await tagFor(
      start({ env: { KEY_HASH_SALT: 'another-long-enough-salt-value' }, routes: whoamiRoutes() }),
      TEST_KEY,
    );
    expect(two).toBe(one);
    expect(three).not.toBe(one);
  });

  it('uses a random salt per instance when KEY_HASH_SALT is missing', async () => {
    const one = await tagFor(start({ routes: whoamiRoutes() }), TEST_KEY);
    const two = await tagFor(start({ routes: whoamiRoutes() }), TEST_KEY);
    expect(one).toMatch(/^[0-9a-f]{12}$/);
    expect(two).not.toBe(one);
  });
});

describe('the logger', () => {
  it('defaults to one JSON line on the console', async () => {
    const written: unknown[][] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      written.push(args);
    });
    const app = createApp({ fetch: async () => new Response('{}', { status: 500 }) });
    const response = await app.fetch(
      new Request(`${BASE}/mcp`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI }),
      }),
    );
    expect(response.status).toBe(200);
    await response.text();
    await app.close();
    expect(written).toHaveLength(1);
    expect(written[0]).toHaveLength(1);
    const line = JSON.parse(String(written[0]?.[0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      event: 'tool',
      tool: 'freesolo_whoami',
      error_kind: 'no_key',
      key: 'none',
    });
    expect(typeof line.ts).toBe('string');
  });

  it('a logger that throws does not break the request', async () => {
    const app = createApp({
      fetch: async () => new Response('{}', { status: 500 }),
      logger: () => {
        throw new Error('log sink is down');
      },
    });
    const response = await app.fetch(
      new Request(`${BASE}/mcp`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('No Freesolo API key is configured');
    await app.close();
  });

  it('the SDK writes nothing to the console', async () => {
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
    ];
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: AUTH });
    await client.callTool(WHOAMI);
    await h.send('/mcp', {
      method: 'POST',
      headers: { ...JSON_HEADERS, ...AUTH },
      body: 'not json',
    });
    await h.send('/mcp', { method: 'POST', headers: AUTH, body: 'no content type' });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
