/**
 * MCP behavior of the hosted app, driven by a real MCP client: keys, modes, the spend
 * cap header, the tool list, both protocol eras and callers that overlap in time.
 */

import { allTools } from '@freesolo-mcp/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FLASH, fixtureBody, PLATFORM, SERVE, TEST_KEY } from '../../core/test/helpers.js';
import type { HostedEnv } from '../src/index.js';
import {
  type Harness,
  type HarnessOptions,
  hostedContext,
  JOB_ARGS,
  makeHarness,
  OTHER_KEY,
  paidJobRoutes,
  QUOTE_TOOL,
  realStarts,
  registryNames,
  resultText,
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
});

const AUTH = { authorization: `Bearer ${TEST_KEY}` };

function names(tools: Array<{ name: string }>): string[] {
  return tools.map((tool) => tool.name).sort();
}

describe('without a key', () => {
  it('lists every tool in the registry', async () => {
    const h = start();
    const client = await h.connect();
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(names(tools)).toEqual(registryNames('standard'));
    expect(h.mock.calls).toHaveLength(0);
    expect(
      h.responses.every((response) => response.status === 200 || response.status === 202),
    ).toBe(true);
  });

  it('answers a tool call with HTTP 200, an error result and the setup message', async () => {
    const h = start();
    const client = await h.connect();
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain('No Freesolo API key is configured');
    expect(text).toContain('https://gym.freesolo.co');
    expect(result.structuredContent).toMatchObject({ error: { kind: 'no_key' } });
    expect(h.mock.calls).toHaveLength(0);
    expect(h.responses.length).toBeGreaterThan(0);
    for (const response of h.responses) expect([200, 202]).toContain(response.status);
  });

  it('treats an unexpanded placeholder and a malformed value as no key', async () => {
    for (const authorization of [
      'Bearer \u0024{FREESOLO_API_KEY}',
      'Bearer short',
      'Bearer has spaces in it',
    ]) {
      const h = start();
      const client = await h.connect({ headers: { authorization } });
      const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
      expect(result.isError, authorization).toBe(true);
      expect(result.structuredContent, authorization).toMatchObject({ error: { kind: 'no_key' } });
      expect(h.mock.calls, authorization).toHaveLength(0);
    }
  });
});

describe('the key header', () => {
  const forms: Array<[string, Record<string, string>]> = [
    ['Authorization: Bearer KEY', { authorization: `Bearer ${TEST_KEY}` }],
    ['Authorization: bearer KEY (lower case scheme)', { authorization: `bearer ${TEST_KEY}` }],
    ['Authorization: KEY (bare)', { authorization: TEST_KEY }],
    ['X-Api-Key: KEY', { 'x-api-key': TEST_KEY }],
  ];

  for (const [label, headers] of forms) {
    it(`${label} reaches Freesolo as Authorization: Bearer KEY`, async () => {
      const h = start({ routes: whoamiRoutes() });
      const client = await h.connect({ headers });
      const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ email: 'user@example.com' });

      const me = h.mock.callsTo('GET', FLASH, '/v1/me');
      expect(me).toHaveLength(1);
      expect(me[0]?.headers.get('authorization')).toBe(`Bearer ${TEST_KEY}`);
      expect(me[0]?.headers.has('x-api-key')).toBe(false);
      expect(me[0]?.url.search).toBe('');
      // The public health route gets no key.
      const health = h.mock.callsTo('GET', FLASH, '/v1/health');
      expect(health).toHaveLength(1);
      expect(health[0]?.headers.has('authorization')).toBe(false);
      // The key never comes back to the caller.
      expect(JSON.stringify(result)).not.toContain(TEST_KEY);
    });
  }

  it('reports a key that Freesolo rejects as an error result, not as an HTTP error', async () => {
    const h = start({
      routes: {
        [`GET ${FLASH}/v1/me`]: { status: 401, json: { detail: 'Invalid API key' } },
        [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
      },
    });
    const client = await h.connect({ headers: AUTH });
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('was rejected by flash.freesolo.co');
    expect(result.structuredContent).toMatchObject({ error: { kind: 'auth', status: 401 } });
    for (const response of h.responses) expect([200, 202]).toContain(response.status);
  });
});

describe('upstream hosts are fixed', () => {
  it('ignores Freesolo variables in the environment object', async () => {
    const env = {
      FREESOLO_API_KEY: TEST_KEY,
      FREESOLO_BASE_URL: 'https://evil.example',
      FLASH_API_URL: 'https://evil.example',
      FREESOLO_SERVE_URL: 'https://evil.example',
    } as unknown as HostedEnv;

    // No key header: the key in the environment object is not used.
    const anonymous = start({ env, routes: whoamiRoutes() });
    const first = await (await anonymous.connect()).callTool({
      name: 'freesolo_whoami',
      arguments: {},
    });
    expect(first.structuredContent).toMatchObject({ error: { kind: 'no_key' } });
    expect(anonymous.mock.calls).toHaveLength(0);

    // With a key header: requests still go to the production hosts only.
    const keyed = start({ env, routes: whoamiRoutes() });
    const second = await (await keyed.connect({ headers: AUTH })).callTool({
      name: 'freesolo_whoami',
      arguments: {},
    });
    expect(second.isError).toBeFalsy();
    expect(keyed.mock.calls.length).toBeGreaterThan(0);
    for (const call of keyed.mock.calls) expect(call.url.origin).toBe(FLASH);
  });

  it('takes no upstream address from a request header or the query string', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({
      path: '/mcp?base_url=https://evil.example&upstream=https://evil.example',
      headers: {
        ...AUTH,
        'x-freesolo-base-url': 'https://evil.example',
        'x-flash-api-url': 'https://evil.example',
        'x-forwarded-host': 'evil.example',
        host: 'evil.example',
      },
    });
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    for (const call of h.mock.calls) expect([PLATFORM, FLASH, SERVE]).toContain(call.url.origin);
    expect(h.mock.calls.every((call) => call.url.origin === FLASH)).toBe(true);
  });
});

describe('read-only mode', () => {
  it('/mcp/readonly lists only read tools', async () => {
    const h = start();
    const client = await h.connect({ path: '/mcp/readonly', headers: AUTH });
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('read-only'));
    const classes = new Map(allTools(hostedContext()).map((tool) => [tool.name, tool.class]));
    for (const tool of tools) {
      expect(classes.get(tool.name), tool.name).toBe('read');
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
    // The standard list is longer, so the filter is doing something.
    expect(registryNames('standard').length).toBeGreaterThan(tools.length);
  });

  it('X-Freesolo-Mcp-Mode: standard cannot undo /mcp/readonly', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({
      path: '/mcp/readonly',
      headers: { ...AUTH, 'x-freesolo-mcp-mode': 'standard' },
    });
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('read-only'));
    const whoami = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(whoami.structuredContent).toMatchObject({
      server: { mode: 'read-only', transport: 'http' },
    });
  });

  it('refuses a write tool on /mcp/readonly even when it is called by name', async () => {
    const h = start();
    const client = await h.connect({
      path: '/mcp/readonly',
      headers: { ...AUTH, 'x-freesolo-mcp-mode': 'standard' },
    });
    const writeTools = allTools(hostedContext()).filter((tool) => tool.class !== 'read');
    expect(writeTools.length).toBeGreaterThan(0);
    for (const tool of writeTools) {
      const outcome = await client.callTool({ name: tool.name, arguments: {} }).then(
        (result) => result.isError === true,
        () => true,
      );
      expect(outcome, tool.name).toBe(true);
    }
    expect(h.mock.calls).toHaveLength(0);
  });

  it('X-Freesolo-Mcp-Mode: read-only on /mcp lists only read tools', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: { ...AUTH, 'x-freesolo-mcp-mode': 'read-only' } });
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('read-only'));
    const whoami = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(whoami.structuredContent).toMatchObject({ server: { mode: 'read-only' } });
    expect(resultText(whoami)).toContain('Read-only mode is on');
  });

  it('an unknown mode value falls back to read-only', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: { ...AUTH, 'x-freesolo-mcp-mode': 'everything' } });
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('read-only'));
    const whoami = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(resultText(whoami)).toContain('Configuration warning');
  });

  it('/mcp with no mode header is standard mode', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: AUTH });
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('standard'));
    const whoami = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(whoami.structuredContent).toMatchObject({
      server: { mode: 'standard', transport: 'http' },
    });
  });
});

describe('the spend cap header', () => {
  it('X-Freesolo-Max-Job-Usd changes the cap shown by freesolo_whoami', async () => {
    const h = start({ routes: whoamiRoutes() });
    const capped = await h.connect({ headers: { ...AUTH, 'x-freesolo-max-job-usd': '25' } });
    const low = await capped.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(low.structuredContent).toMatchObject({ server: { max_job_usd: 25 } });
    expect(resultText(low)).toContain('spend cap $25.00');

    const plain = await h.connect({ headers: AUTH });
    const normal = await plain.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(normal.structuredContent).toMatchObject({ server: { max_job_usd: 100 } });
    expect(resultText(normal)).toContain('spend cap $100.00');
  });

  it('a value that cannot be read does not become the default cap: a paid job gets no token', async () => {
    // "$25" is a typo for 25. The person who sent it believes nothing above 25 dollars can
    // start. Falling back to the default of 100 dollars would let a 75 dollar job through.
    for (const value of ['$25', 'unlimited', '25,00', '-1']) {
      const h = start({ routes: { ...whoamiRoutes(), ...paidJobRoutes() } });
      const client = await h.connect({ headers: { ...AUTH, 'x-freesolo-max-job-usd': value } });

      const whoami = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
      expect(whoami.structuredContent, value).toMatchObject({
        server: { max_job_usd: null, spend_cap_readable: false },
      });
      const whoamiText = resultText(whoami);
      expect(whoamiText, value).toContain('Configuration warning');
      expect(whoamiText, value).toContain('X-Freesolo-Max-Job-Usd');
      expect(whoamiText, value).not.toContain('$100.00');

      const quote = await client.callTool({ name: QUOTE_TOOL, arguments: JOB_ARGS });
      expect(quote.isError, value).toBeFalsy();
      expect(quote.structuredContent, value).toMatchObject({
        quote: { price_cents: 7500, free_run: false },
        within_spend_cap: false,
        max_job_usd: null,
        confirmation_token: null,
        next_step: null,
      });
      const quoteText = resultText(quote);
      expect(quoteText, value).toContain('X-Freesolo-Max-Job-Usd');
      expect(quoteText, value).toContain('No confirmation token was issued');
      expect(quoteText, value).not.toContain('$100.00');
      // Only dry runs were sent.
      expect(realStarts(h), value).toHaveLength(0);
    }
  });

  it('a readable cap below the price also gets no token, and one above it does', async () => {
    const h = start({ routes: paidJobRoutes() });
    const low = await h.connect({ headers: { ...AUTH, 'x-freesolo-max-job-usd': '25' } });
    const refused = await low.callTool({ name: QUOTE_TOOL, arguments: JOB_ARGS });
    expect(refused.structuredContent).toMatchObject({
      within_spend_cap: false,
      max_job_usd: 25,
      confirmation_token: null,
    });

    const high = await h.connect({ headers: { ...AUTH, 'x-freesolo-max-job-usd': '80' } });
    const allowed = await high.callTool({ name: QUOTE_TOOL, arguments: JOB_ARGS });
    expect(allowed.structuredContent).toMatchObject({ within_spend_cap: true, max_job_usd: 80 });
    expect(allowed.structuredContent).toMatchObject({ confirmation_token: expect.any(String) });
    expect(realStarts(h)).toHaveLength(0);
  });
});

describe('uploads are off', () => {
  it('the quote and start tools have no files field', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: AUTH });
    const { tools } = await client.listTools();
    for (const name of ['freesolo_quote_training_job', 'freesolo_start_training_job']) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, name).toBeDefined();
      expect(Object.keys(tool?.inputSchema.properties ?? {}), name).not.toContain('files');
    }
    // No tool on the hosted server takes local file paths.
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).not.toContain('files');
    }
    const whoami = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(whoami.structuredContent).toMatchObject({ server: { uploads_enabled: false } });
  });
});

describe('protocol eras', () => {
  it('serves a 2025 client', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: AUTH, mode: 'legacy' });
    expect(client.getProtocolEra()).toBe('legacy');
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('standard'));
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.structuredContent).toMatchObject({ email: 'user@example.com' });
    const { prompts } = await client.listPrompts();
    expect(prompts.length).toBeGreaterThan(0);
  });

  it('serves a 2026 client', async () => {
    const h = start({ routes: whoamiRoutes() });
    const client = await h.connect({ headers: AUTH, mode: 'auto' });
    expect(client.getProtocolEra()).toBe('modern');
    const { tools } = await client.listTools();
    expect(names(tools)).toEqual(registryNames('standard'));
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.structuredContent).toMatchObject({ email: 'user@example.com' });
    const { prompts } = await client.listPrompts();
    expect(prompts.length).toBeGreaterThan(0);
  });

  it('serves both kinds of client on /mcp/readonly', async () => {
    const h = start();
    for (const mode of ['legacy', 'auto'] as const) {
      const client = await h.connect({ path: '/mcp/readonly', mode });
      const { tools } = await client.listTools();
      expect(names(tools), mode).toEqual(registryNames('read-only'));
    }
  });

  it('reports bad arguments as an error result', async () => {
    const h = start();
    const client = await h.connect({ headers: AUTH });
    const result = await client.callTool({
      name: 'freesolo_whoami',
      arguments: { surprise: true },
    });
    expect(result.isError).toBe(true);
    expect(h.mock.calls).toHaveLength(0);
  });
});

describe('callers that overlap in time', () => {
  it('two requests with different keys each reach Freesolo with their own key', async () => {
    let arrived = 0;
    let release: () => void = () => undefined;
    const bothArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = start({
      routes: {
        // Hold each call until both are in flight, so the two requests really overlap.
        [`GET ${FLASH}/v1/me`]: async (call) => {
          arrived += 1;
          if (arrived === 2) release();
          await bothArrived;
          const mine = call.headers.get('authorization') === `Bearer ${TEST_KEY}`;
          const me = fixtureBody<Record<string, unknown>>('flash-me');
          return { json: { ...me, email: mine ? 'first@example.com' : 'second@example.com' } };
        },
        [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
      },
    });
    const first = await h.connect({ headers: { authorization: `Bearer ${TEST_KEY}` } });
    const second = await h.connect({
      path: '/mcp/readonly',
      headers: { 'x-api-key': OTHER_KEY, 'x-freesolo-max-job-usd': '7' },
    });

    const [a, b] = await Promise.all([
      first.callTool({ name: 'freesolo_whoami', arguments: {} }),
      second.callTool({ name: 'freesolo_whoami', arguments: {} }),
    ]);

    expect(a.structuredContent).toMatchObject({
      email: 'first@example.com',
      server: { mode: 'standard', max_job_usd: 100 },
    });
    expect(b.structuredContent).toMatchObject({
      email: 'second@example.com',
      server: { mode: 'read-only', max_job_usd: 7 },
    });
    const sent = h.mock
      .callsTo('GET', FLASH, '/v1/me')
      .map((call) => call.headers.get('authorization'));
    expect(sent.sort()).toEqual([`Bearer ${TEST_KEY}`, `Bearer ${OTHER_KEY}`].sort());

    // Each caller is logged under its own hash.
    const tags = new Set(h.logs.filter((line) => line.event === 'tool').map((line) => line.key));
    expect(tags.size).toBe(2);
  });

  it('a request with no key that overlaps a keyed request stays without a key', async () => {
    let releaseMe: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseMe = resolve;
    });
    const h = start({
      routes: {
        [`GET ${FLASH}/v1/me`]: async () => {
          await gate;
          return { json: fixtureBody('flash-me') };
        },
        [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
      },
    });
    const keyed = await h.connect({ headers: AUTH });
    const anonymous = await h.connect();

    const slow = keyed.callTool({ name: 'freesolo_whoami', arguments: {} });
    // While the keyed call is waiting on Freesolo, a caller with no key asks the same thing.
    const refused = await anonymous.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(refused.structuredContent).toMatchObject({ error: { kind: 'no_key' } });
    releaseMe();
    expect((await slow).structuredContent).toMatchObject({ email: 'user@example.com' });
    expect(h.mock.callsTo('GET', FLASH, '/v1/me')).toHaveLength(1);
  });
});
