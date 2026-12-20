/**
 * Rate limits: the per-key tool call limit (an error result with a retry time), the
 * coarse HTTP limits (429 with Retry-After), the limit on rejected keys per client
 * address, and the token bucket itself.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  FLASH,
  fixture,
  fixtureBody,
  type MockHandler,
  type MockReply,
  PLATFORM,
  TEST_KEY,
} from '../../core/test/helpers.js';
import {
  addressKey,
  addressKeys,
  REJECTED_KEYS_PER_CLIENT_PER_MIN,
  REJECTED_KEYS_PER_IPV6_48_PER_MIN,
  UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN,
  UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN,
} from '../src/app.js';
import { RecentIds, TokenBuckets } from '../src/rate-limit.js';
import {
  type Harness,
  type HarnessOptions,
  JSON_HEADERS,
  makeHarness,
  OTHER_KEY,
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
const WHOAMI = { name: 'freesolo_whoami', arguments: {} };
const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

/** Wait real time, for answers from the fake Freesolo that come late on purpose. */
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A tool call to freesolo_whoami as a 2026-07-28 client sends it. */
function modernWhoami(key: string, ip: string, signal: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: {
      ...JSON_HEADERS,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'freesolo_whoami',
      authorization: `Bearer ${key}`,
      'x-real-ip': ip,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        ...WHOAMI,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'server-http-test', version: '0.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
    signal,
  };
}

describe('tool call limit', () => {
  it('the call after the limit is an error result with a retry time', async () => {
    const h = start({ env: { RATE_LIMIT_PER_MIN: '3' }, routes: whoamiRoutes() });
    const client = await h.connect({ headers: AUTH });
    for (let i = 0; i < 3; i++) {
      const ok = await client.callTool(WHOAMI);
      expect(ok.isError, `call ${i + 1}`).toBeFalsy();
    }

    const limited = await client.callTool(WHOAMI);
    expect(limited.isError).toBe(true);
    expect(resultText(limited)).toContain('Rate limit reached');
    expect(resultText(limited)).toContain('Try again in 20 seconds');
    expect(limited.structuredContent).toMatchObject({
      error: { kind: 'rate_limited', retry_after_seconds: 20 },
    });
    // The refused call never reached Freesolo, and it was a normal HTTP 200 answer.
    expect(h.mock.callsTo('GET', FLASH, '/v1/me')).toHaveLength(3);
    for (const response of h.responses) expect([200, 202]).toContain(response.status);
    expect(h.logs.at(-1)).toMatchObject({
      event: 'tool',
      outcome: 'error',
      error_kind: 'rate_limited',
    });

    // Listing tools is not a tool call and still works.
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);

    // After the retry time one more call fits.
    h.advance(20_000);
    expect((await client.callTool(WHOAMI)).isError).toBeFalsy();
    expect((await client.callTool(WHOAMI)).isError).toBe(true);
  });

  it('counts each key on its own, whichever header carries it', async () => {
    const h = start({ env: { RATE_LIMIT_PER_MIN: '2' }, routes: whoamiRoutes() });
    const bearer = await h.connect({ headers: AUTH });
    const sameKeyOtherHeader = await h.connect({ headers: { 'x-api-key': TEST_KEY } });
    const other = await h.connect({ headers: { authorization: `Bearer ${OTHER_KEY}` } });

    expect((await bearer.callTool(WHOAMI)).isError).toBeFalsy();
    expect((await sameKeyOtherHeader.callTool(WHOAMI)).isError).toBeFalsy();
    // Third call with the first key, through either connection, is over the limit.
    expect((await bearer.callTool(WHOAMI)).structuredContent).toMatchObject({
      error: { kind: 'rate_limited' },
    });
    expect((await sameKeyOtherHeader.callTool(WHOAMI)).structuredContent).toMatchObject({
      error: { kind: 'rate_limited' },
    });
    // The other key is not affected.
    expect((await other.callTool(WHOAMI)).isError).toBeFalsy();
  });

  it('defaults to 120 calls per minute', async () => {
    const h = start({ routes: whoamiRoutes(), limits: { httpPerKeyPerMin: 10_000 } });
    const call = (id: number) =>
      h
        .rpc('/mcp', { jsonrpc: '2.0', id, method: 'tools/call', params: WHOAMI }, AUTH)
        .then((r) => r.text());
    for (let i = 1; i <= 120; i++)
      expect(await call(i), `call ${i}`).not.toContain('"isError":true');
    expect(await call(121)).toContain('rate_limited');
  });

  it('also limits tool calls that carry no key, per client address', async () => {
    const h = start({ env: { RATE_LIMIT_PER_MIN: '2' } });
    const call = (ip: string) =>
      h
        .rpc(
          '/mcp',
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI },
          { 'x-real-ip': ip },
        )
        .then((r) => r.text());
    expect(await call('203.0.113.5')).toContain('No Freesolo API key is configured');
    expect(await call('203.0.113.5')).toContain('No Freesolo API key is configured');
    expect(await call('203.0.113.5')).toContain('rate_limited');
    expect(await call('203.0.113.6')).toContain('No Freesolo API key is configured');
  });
});

describe('HTTP limit', () => {
  it('answers 429 with Retry-After for a client that sends no key', async () => {
    const h = start({ limits: { httpPerClientPerMin: 2 } });
    const from = (ip: string) =>
      h.rpc('/mcp', LIST_TOOLS, { 'x-forwarded-for': `${ip}, 10.0.0.1` });
    expect((await from('203.0.113.7')).status).toBe(200);
    expect((await from('203.0.113.7')).status).toBe(200);
    const limited = await from('203.0.113.7');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
    expect(await limited.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000 },
    });
    // Another client address has its own count.
    expect((await from('203.0.113.8')).status).toBe(200);
    // The log line holds a reason and no address.
    const line = h.logs.find((entry) => entry.event === 'http');
    expect(line).toMatchObject({ status: 429, reason: 'http_rate_limited', key: 'none' });
    expect(JSON.stringify(h.logs)).not.toContain('203.0.113');

    h.advance(30_000);
    expect((await from('203.0.113.7')).status).toBe(200);
  });

  it('counts requests with a key per key, not per address', async () => {
    const h = start({ limits: { httpPerKeyPerMin: 2, httpPerClientPerMin: 1 } });
    const withKey = (key: string) =>
      h.rpc('/mcp', LIST_TOOLS, { authorization: `Bearer ${key}`, 'x-real-ip': '203.0.113.9' });
    expect((await withKey(TEST_KEY)).status).toBe(200);
    expect((await withKey(TEST_KEY)).status).toBe(200);
    const limited = await withKey(TEST_KEY);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Same address, other key: not limited.
    expect((await withKey(OTHER_KEY)).status).toBe(200);
    expect(
      (await h.rpc('/mcp/readonly', LIST_TOOLS, { authorization: `Bearer ${TEST_KEY}` })).status,
    ).toBe(429);
  });

  it('does not count requests to the landing page', async () => {
    const h = start({ limits: { httpPerClientPerMin: 1 } });
    for (let i = 0; i < 5; i++) expect((await h.send('/')).status).toBe(200);
  });
});

describe('rejected keys per client address', () => {
  const LIMIT = REJECTED_KEYS_PER_CLIENT_PER_MIN;
  const ATTACKER = '203.0.113.50';
  const NEIGHBOUR = '203.0.113.51';

  /**
   * Freesolo as it answers keys: the two test keys are accepted, every other key gets 401.
   * With `delayMs`, the answer to the key check comes that many milliseconds later.
   */
  function keyRoutes(
    accepted: () => string[] = () => [TEST_KEY, OTHER_KEY],
    delayMs = 0,
  ): Record<string, MockHandler> {
    return {
      [`GET ${FLASH}/v1/me`]: async (call) => {
        const reply: MockReply = accepted().some(
          (key) => call.headers.get('authorization') === `Bearer ${key}`,
        )
          ? { json: fixtureBody('flash-me') }
          : { status: 401, json: { detail: 'invalid or missing API key' } };
        if (delayMs > 0) await wait(delayMs);
        return reply;
      },
      // The health route is public. Its answer says nothing about a key.
      [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
    };
  }

  /**
   * Wait until no new key check has reached Freesolo for 100 ms, at most 10 s. Tool runs that
   * outlive their response can still be on their way to Freesolo; a fixed wait would make a
   * test depend on how busy the machine is.
   */
  async function settled(h: Harness): Promise<number> {
    let last = -1;
    let quietSince = 0;
    for (let waited = 0; waited < 10_000; waited += 10) {
      const now = meCalls(h);
      if (now !== last) {
        last = now;
        quietSince = waited;
      } else if (waited - quietSince >= 100) {
        break;
      }
      await wait(10);
    }
    return last;
  }

  /**
   * Flash answering a read of the public demo environment, which lies outside the
   * namespace of every test key: 403, as recorded in the flash-env-files-demo fixture.
   */
  const ENV_FILES = fixture('flash-env-files-demo');
  const envFilesRoute = (): Record<string, MockHandler> => ({
    [`GET ${FLASH}${ENV_FILES.request.path}`]: {
      status: ENV_FILES.status,
      json: ENV_FILES.response,
    },
  });

  function readDemoEnvironment(h: Harness, key: string, ip: string): Promise<Response> {
    return h.rpc(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'freesolo_get_environment_file',
          arguments: { environment_id: 'n-a/example/example' },
        },
      },
      { authorization: `Bearer ${key}`, 'x-real-ip': ip },
    );
  }

  /** Freesolo answering every key with one fixed status. */
  function fixedStatusRoutes(status: number): Record<string, MockHandler> {
    return {
      [`GET ${FLASH}/v1/me`]: { status, json: { detail: 'no' } },
      [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
    };
  }

  /** A key that nobody issued. A new one for every number. */
  function madeUpKey(n: number): string {
    return `fslo_test_made_up_${String(n).padStart(6, '0')}_0000000000`;
  }

  function send(h: Harness, key: string, ip: string, method = 'tools/call'): Promise<Response> {
    return h.rpc(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method, ...(method === 'tools/call' && { params: WHOAMI }) },
      { authorization: `Bearer ${key}`, 'x-real-ip': ip },
    );
  }

  /** 'ok' for a tool result, 'rejected' for an error result, 'limited' for a 429. */
  async function outcome(h: Harness, key: string, ip: string): Promise<string> {
    const response = await send(h, key, ip);
    const text = await response.text();
    if (response.status === 429) return 'limited';
    expect(response.status).toBe(200);
    return text.includes('"isError":true') ? 'rejected' : 'ok';
  }

  const meCalls = (h: Harness) => h.mock.callsTo('GET', FLASH, '/v1/me').length;

  it('has a limit in the order of 20 per minute', () => {
    expect(LIMIT).toBeGreaterThanOrEqual(10);
    expect(LIMIT).toBeLessThanOrEqual(40);
  });

  it('limits 400 requests from one address that each carry a new made-up key', async () => {
    const h = start({ routes: keyRoutes() });
    const statuses: number[] = [];
    let upstreamWhenEmpty = -1;
    for (let i = 0; i < 400; i++) {
      const response = await send(h, madeUpKey(i), ATTACKER);
      statuses.push(response.status);
      await response.text();
      if (i === LIMIT - 1) upstreamWhenEmpty = h.mock.calls.length;
    }
    // Each of the first requests reached Freesolo and came back as a normal error result.
    expect(statuses.slice(0, LIMIT).every((status) => status === 200)).toBe(true);
    // Every request after that was answered before the MCP handler ran.
    expect(statuses.slice(LIMIT).every((status) => status === 429)).toBe(true);
    expect(statuses.filter((status) => status === 429)).toHaveLength(400 - LIMIT);
    // Requests to Freesolo stopped growing when the bucket was empty.
    expect(meCalls(h)).toBe(LIMIT);
    expect(upstreamWhenEmpty).toBeGreaterThanOrEqual(LIMIT);
    expect(h.mock.calls).toHaveLength(upstreamWhenEmpty);

    // The refusal has the form of the other limits.
    const limited = await send(h, madeUpKey(1000), ATTACKER);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe(String(60 / LIMIT));
    expect(limited.headers.has('www-authenticate')).toBe(false);
    const body = (await limited.json()) as { error: { message: string } };
    expect(body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
    expect(body.error.message).toContain(
      'Too many requests from this address with API keys that this server has not seen Freesolo accept yet',
    );
    expect(body.error.message).toContain('Some of them may have been rejected');
    expect(body.error.message).toContain(`try again in ${60 / LIMIT} seconds`);

    // One log line with a fixed reason and a key hash. No address and no key.
    const lines = h.logs.filter((line) => line.event === 'http');
    expect(lines).toHaveLength(400 - LIMIT + 1);
    for (const line of lines) {
      expect(line).toMatchObject({ status: 429, reason: 'rejected_keys_rate_limited' });
      expect(line.key).toMatch(/^[0-9a-f]{12}$/);
    }
    expect(JSON.stringify(h.logs)).not.toContain('203.0.113');
    expect(JSON.stringify(h.logs)).not.toContain('made_up');

    // The bucket fills again with time: one more request per refill interval.
    h.advance((60 / LIMIT) * 1000);
    expect(await outcome(h, madeUpKey(2000), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(2001), ATTACKER)).toBe('limited');
    expect(meCalls(h)).toBe(LIMIT + 1);
  });

  it('a good key from the same address still works, and so does another address', async () => {
    const h = start({ routes: keyRoutes() });
    // Someone with a working key shares the address, as Claude users do.
    expect(await outcome(h, TEST_KEY, ATTACKER)).toBe('ok');

    for (let i = 0; i < LIMIT; i++)
      expect(await outcome(h, madeUpKey(i), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(LIMIT), ATTACKER)).toBe('limited');

    // The working key is counted per key only.
    for (let i = 0; i < 5; i++)
      expect(await outcome(h, TEST_KEY, ATTACKER), `call ${i}`).toBe('ok');
    expect(await outcome(h, madeUpKey(LIMIT + 1), ATTACKER)).toBe('limited');

    // Another address has its own bucket.
    expect(await outcome(h, madeUpKey(LIMIT + 2), NEIGHBOUR)).toBe('rejected');
  });

  it('a good key that this server has not seen waits for the bucket, then is never held back again', async () => {
    const h = start({ routes: keyRoutes() });
    for (let i = 0; i < LIMIT; i++)
      expect(await outcome(h, madeUpKey(i), ATTACKER)).toBe('rejected');
    const upstream = h.mock.calls.length;

    // Nothing tells a good key from a made-up one before Freesolo has answered for it.
    expect(await outcome(h, OTHER_KEY, ATTACKER)).toBe('limited');
    expect(h.mock.calls).toHaveLength(upstream);

    h.advance((60 / LIMIT) * 1000);
    expect(await outcome(h, OTHER_KEY, ATTACKER)).toBe('ok');
    // The key was accepted, so the address got its call back. A made-up key uses it up.
    expect(await outcome(h, madeUpKey(500), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(501), ATTACKER)).toBe('limited');
    for (let i = 0; i < 3; i++) expect(await outcome(h, OTHER_KEY, ATTACKER)).toBe('ok');
  });

  it('charges nothing for a request whose key was not rejected', async () => {
    const h = start({ routes: keyRoutes() });
    // Listing tools sends nothing to Freesolo, so no key is rejected and the bucket stays full.
    for (let i = 0; i < LIMIT * 3; i++) {
      const response = await send(h, madeUpKey(i), ATTACKER, 'tools/list');
      expect(response.status, `request ${i}`).toBe(200);
      await response.text();
    }
    expect(h.mock.calls).toHaveLength(0);
    // The whole bucket is still there.
    for (let i = 0; i < LIMIT; i++)
      expect(await outcome(h, madeUpKey(1000 + i), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(2000), ATTACKER)).toBe('limited');
  });

  it('also bounds requests that arrive at the same moment, while Freesolo takes time to answer', async () => {
    // A 2025 client gets a stream that starts before the tool has run. Freesolo answers
    // the key check 40 ms later, long after every one of these requests has arrived.
    const h = start({ routes: keyRoutes(undefined, 40) });
    const results = await Promise.all(
      Array.from({ length: LIMIT + 40 }, (_, i) => outcome(h, madeUpKey(i), ATTACKER)),
    );
    expect(results.filter((result) => result === 'rejected')).toHaveLength(LIMIT);
    expect(results.filter((result) => result === 'limited')).toHaveLength(40);
    expect(meCalls(h)).toBe(LIMIT);
  });

  it('tells a working key with too many requests in flight to wait, without saying a key was rejected', async () => {
    // Freesolo accepts the key, but only answers once every request has arrived, so each
    // request holds a unit of the address bucket until then. A gate, not a delay, keeps the
    // test independent of how fast the machine is.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = start({
      routes: {
        ...keyRoutes(),
        [`GET ${FLASH}/v1/me`]: async () => {
          await gate;
          return { json: fixtureBody('flash-me') };
        },
      },
    });
    let refused = 0;
    const pending = Array.from({ length: LIMIT + 5 }, () =>
      send(h, TEST_KEY, ATTACKER).then((response) => {
        if (response.status === 429) refused += 1;
        return response;
      }),
    );
    for (let waited = 0; (meCalls(h) < LIMIT || refused < 5) && waited < 10_000; waited += 5) {
      await wait(5);
    }
    release();
    const responses = await Promise.all(pending);
    const limited = responses.filter((response) => response.status === 429);
    expect(limited).toHaveLength(5);
    for (const response of responses.filter((r) => r.status !== 429)) {
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain('"isError":true');
    }
    for (const response of limited) {
      const { error } = (await response.json()) as { error: { message: string } };
      expect(error.message).toContain('has not seen Freesolo accept yet');
      expect(error.message).toContain(
        `try again in ${response.headers.get('retry-after')} seconds`,
      );
      expect(error.message).not.toContain('Freesolo rejected');
      expect(error.message).not.toMatch(/check the key/i);
    }
    // Freesolo rejected nothing. The key now counts as accepted and is not held back again.
    expect(meCalls(h)).toBe(LIMIT);
    expect(await outcome(h, TEST_KEY, ATTACKER)).toBe('ok');
  });

  it('holds the unit of a 2025 request until Freesolo answers, also when the client does not read the body', async () => {
    const h = start({ routes: keyRoutes(undefined, 40) });
    // Each request waits only for the response head. Its body, a stream, is left unread.
    const heads: Response[] = [];
    for (let i = 0; i < LIMIT + 30; i++) heads.push(await send(h, madeUpKey(i), ATTACKER));
    expect(heads.slice(0, LIMIT).map((response) => response.status)).toEqual(
      new Array(LIMIT).fill(200),
    );
    expect(heads.slice(LIMIT).every((response) => response.status === 429)).toBe(true);
    expect(await settled(h)).toBe(LIMIT);
    await Promise.all(heads.map((response) => response.text()));

    // Each refill lets one more made-up key through, and no more.
    for (let round = 0; round < 3; round++) {
      h.advance((60 / LIMIT) * 1000);
      const more: Response[] = [];
      for (let i = 0; i < 5; i++)
        more.push(await send(h, madeUpKey(1000 + round * 10 + i), ATTACKER));
      expect(more.map((response) => response.status)).toEqual([200, 429, 429, 429, 429]);
      await wait(80);
      await Promise.all(more.map((response) => response.text()));
    }
    expect(meCalls(h)).toBe(LIMIT + 3);
  });

  it('holds the unit of a 2025 request whose client cancels the body', async () => {
    const h = start({ routes: keyRoutes(undefined, 40) });
    const statuses: number[] = [];
    for (let i = 0; i < LIMIT + 30; i++) {
      const response = await send(h, madeUpKey(i), ATTACKER);
      statuses.push(response.status);
      await response.body?.cancel();
    }
    const reached = await settled(h);
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThanOrEqual(LIMIT);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(30);
    // Every key that reached Freesolo was paid for, so what is left in the bucket is exact.
    for (let i = 0; i < LIMIT - reached; i++)
      expect(await outcome(h, madeUpKey(500 + i), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(600), ATTACKER)).toBe('limited');
  });

  it('holds the unit of a modern request whose client goes away before Freesolo answers', async () => {
    const h = start({ routes: keyRoutes(undefined, 60) });
    // The request form is right: without an abort it is answered as a tool call.
    const control = await h.send(
      '/mcp',
      modernWhoami(madeUpKey(0), NEIGHBOUR, new AbortController().signal),
    );
    expect(control.status).toBe(200);
    expect(await control.text()).toContain('"isError":true');

    const statuses: number[] = [];
    for (let i = 1; i <= LIMIT * 3; i++) {
      const abort = new AbortController();
      const pending = h.send('/mcp', modernWhoami(madeUpKey(i), ATTACKER, abort.signal));
      await wait(2);
      abort.abort();
      const response = await pending;
      statuses.push(response.status);
      await response.body?.cancel();
    }
    await wait(150);
    // The client went away, and the tool went on to ask Freesolo about the key anyway.
    expect(statuses).toContain(499);
    const reached = h.mock
      .callsTo('GET', FLASH, '/v1/me')
      .filter((call) => call.headers.get('authorization') !== `Bearer ${madeUpKey(0)}`).length;
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThanOrEqual(LIMIT);
    for (let i = 0; i < LIMIT - reached; i++)
      expect(await outcome(h, madeUpKey(500 + i), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(600), ATTACKER)).toBe('limited');
  });

  it('does not hold the unit while a listen stream, which never reaches Freesolo, stays open', async () => {
    const h = start({ routes: keyRoutes(), limits: { rejectedKeysPerClientPerMin: 1 } });
    const listen = await h.send('/mcp', {
      method: 'POST',
      headers: {
        ...JSON_HEADERS,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'subscriptions/listen',
        authorization: `Bearer ${madeUpKey(1)}`,
        'x-real-ip': ATTACKER,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: {
          notifications: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'server-http-test', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(listen.status).toBe(200);
    expect(listen.headers.get('content-type')).toContain('text/event-stream');
    // The stream is open. The one unit of the address is free for the next key.
    expect(await outcome(h, madeUpKey(2), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(3), ATTACKER)).toBe('limited');
    await listen.body?.cancel();
  });

  it('does not count a 403 for a resource against a key that Freesolo accepted', async () => {
    const h = start({ routes: { ...keyRoutes(), ...envFilesRoute() } });
    expect(await outcome(h, TEST_KEY, ATTACKER)).toBe('ok');

    // Flash refuses a valid key that reads an environment outside its namespace.
    for (let i = 0; i < LIMIT; i++) {
      const response = await readDemoEnvironment(h, TEST_KEY, ATTACKER);
      expect(response.status, `read ${i}`).toBe(200);
      const text = await response.text();
      expect(text, `read ${i}`).toContain('"isError":true');
      expect(text, `read ${i}`).toContain('HTTP 403');
    }
    expect(h.mock.callsTo('GET', FLASH, ENV_FILES.request.path)).toHaveLength(LIMIT);

    // The key still counts as accepted, and the address bucket is still full.
    expect(await outcome(h, TEST_KEY, ATTACKER)).toBe('ok');
    // Another person with a working key behind the same address, not seen before.
    expect(await outcome(h, OTHER_KEY, ATTACKER)).toBe('ok');
    for (let i = 0; i < LIMIT; i++)
      expect(await outcome(h, madeUpKey(i), ATTACKER), `made-up key ${i}`).toBe('rejected');
    expect(await outcome(h, madeUpKey(LIMIT), ATTACKER)).toBe('limited');
    expect(h.logs.filter((line) => line.event === 'http')).toHaveLength(1);
  });

  it('still charges a 403 for a resource to a key that Freesolo has not accepted', async () => {
    const h = start({ routes: envFilesRoute(), limits: { rejectedKeysPerClientPerMin: 3 } });
    for (let i = 0; i < 3; i++) {
      const response = await readDemoEnvironment(h, madeUpKey(i), ATTACKER);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('HTTP 403');
    }
    const limited = await readDemoEnvironment(h, madeUpKey(3), ATTACKER);
    expect(limited.status).toBe(429);
    expect(h.mock.calls).toHaveLength(3);
  });

  it('counts a key again when Freesolo stops accepting it', async () => {
    let accepted = [TEST_KEY];
    const h = start({
      routes: keyRoutes(() => accepted),
      limits: { rejectedKeysPerClientPerMin: 3 },
    });
    expect(await outcome(h, TEST_KEY, ATTACKER)).toBe('ok');
    expect(await outcome(h, TEST_KEY, ATTACKER)).toBe('ok');

    // The key is deleted at Freesolo. Every answer of 401 is charged to the address.
    accepted = [];
    for (let i = 0; i < 3; i++)
      expect(await outcome(h, TEST_KEY, ATTACKER), `call ${i}`).toBe('rejected');
    const limited = await send(h, TEST_KEY, ATTACKER);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('20');
    expect(meCalls(h)).toBe(5);
  });

  it('charges 403 like 401 and ignores other error answers', async () => {
    const limits = { rejectedKeysPerClientPerMin: 2 };
    const h = start({ routes: fixedStatusRoutes(403), limits });
    expect(await outcome(h, madeUpKey(1), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(2), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(3), ATTACKER)).toBe('limited');

    // A 404, a 429 or a 500 says nothing about the key. Those requests are not charged.
    for (const status of [404, 429, 500]) {
      const other = start({ routes: fixedStatusRoutes(status), limits });
      for (let i = 0; i < 6; i++)
        expect(await outcome(other, madeUpKey(i), ATTACKER), `status ${status}`).toBe('rejected');
    }
  });

  it('does not take the public health answer as proof that a key works', async () => {
    // freesolo_whoami calls two routes at once: /v1/me, which takes the key and answers 401
    // here, and the health route, which needs no key and answers 200. The two answers can
    // arrive in either order, so both orders are tried. The tool answers as soon as /v1/me
    // fails, so a slow health answer can arrive after the request has ended. The test
    // waits for it before the next request.
    const later = <T>(value: T): Promise<T> =>
      new Promise((resolve) => setTimeout(() => resolve(value), 15));
    const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));
    for (const slow of ['health', 'me']) {
      const h = start({
        routes: {
          [`GET ${FLASH}/v1/me`]: () => {
            const reply = { status: 401, json: { detail: 'invalid or missing API key' } };
            return slow === 'me' ? later(reply) : reply;
          },
          [`GET ${FLASH}/v1/health`]: () => {
            const reply = { json: fixtureBody('flash-health') };
            return slow === 'health' ? later(reply) : reply;
          },
        },
        limits: { rejectedKeysPerClientPerMin: 2 },
      });
      const key = madeUpKey(7);
      expect(await outcome(h, key, ATTACKER), slow).toBe('rejected');
      await settled();
      expect(h.mock.callsTo('GET', FLASH, '/v1/health'), slow).toHaveLength(1);
      expect(
        h.logs.filter((line) => line.event === 'upstream'),
        slow,
      ).toHaveLength(2);
      expect(await outcome(h, key, ATTACKER), slow).toBe('rejected');
      await settled();
      // Were the key remembered as accepted, this request would go through.
      expect(await outcome(h, key, ATTACKER), slow).toBe('limited');
      expect(h.mock.callsTo('GET', FLASH, '/v1/me'), slow).toHaveLength(2);
      await settled();
    }
  });

  it('charges one unit when a tool asks two Freesolo routes at once and both reject the key', async () => {
    // freesolo_list_models asks Flash and the platform at the same time. Both routes take the
    // key, and both answer 401 to a made-up one. Either answer can come first, and the second
    // can come after the request has ended, so both orders are tried.
    const rejected: MockReply = { status: 401, json: { detail: 'invalid or missing API key' } };
    const later = (): Promise<MockReply> =>
      new Promise((resolve) => setTimeout(() => resolve(rejected), 15));
    for (const slow of ['flash', 'platform']) {
      const h = start({
        routes: {
          ...keyRoutes(),
          [`GET ${FLASH}/v1/models`]: () => (slow === 'flash' ? later() : rejected),
          [`GET ${PLATFORM}/api/training/researcher-models`]: () =>
            slow === 'platform' ? later() : rejected,
        },
      });
      const response = await h.rpc(
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'freesolo_list_models', arguments: {} },
        },
        { authorization: `Bearer ${madeUpKey(0)}`, 'x-real-ip': ATTACKER },
      );
      expect(response.status, slow).toBe(200);
      expect(await response.text(), slow).toContain('"isError":true');
      await wait(60);
      expect(
        h.logs.filter((line) => line.event === 'upstream' && line.status === 401),
        slow,
      ).toHaveLength(2);
      // One key cost one unit, so the rest of the bucket is still there.
      for (let i = 1; i < LIMIT; i++)
        expect(await outcome(h, madeUpKey(i), ATTACKER), `${slow}, key ${i}`).toBe('rejected');
      expect(await outcome(h, madeUpKey(LIMIT), ATTACKER), slow).toBe('limited');
    }
  });

  it('does not touch requests that carry no key', async () => {
    const h = start({ routes: keyRoutes(), limits: { rejectedKeysPerClientPerMin: 1 } });
    expect(await outcome(h, madeUpKey(1), ATTACKER)).toBe('rejected');
    expect(await outcome(h, madeUpKey(2), ATTACKER)).toBe('limited');
    // No key: the answer is the setup message, as before.
    const response = await h.rpc(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI },
      { 'x-real-ip': ATTACKER },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('No Freesolo API key is configured');
  });

  it('counts an IPv6 client as its /64 network', async () => {
    // The Cloudflare entry in the README reads the client address from cf-connecting-ip.
    const h = start({
      routes: keyRoutes(),
      clientAddress: (request) => request.headers.get('cf-connecting-ip') ?? undefined,
    });
    const from = (key: string, ip: string): Promise<string> =>
      h
        .rpc(
          '/mcp',
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI },
          { authorization: `Bearer ${key}`, 'cf-connecting-ip': ip },
        )
        .then(async (response) => {
          const text = await response.text();
          return response.status === 429
            ? 'limited'
            : text.includes('"isError":true')
              ? 'rejected'
              : 'ok';
        });
    // A new address in the same /64 for every request.
    for (let i = 1; i <= LIMIT; i++)
      expect(
        await from(madeUpKey(i), `2001:db8:1234:5678::${i.toString(16)}`),
        `address ${i}`,
      ).toBe('rejected');
    for (const ip of [
      '2001:db8:1234:5678:ffff:ffff:ffff:ffff',
      '2001:0DB8:1234:5678:0000:0000:0000:abcd',
      '[2001:db8:1234:5678::99]',
      '2001:db8:1234:5678:1:2:192.0.2.1',
    ]) {
      expect(await from(madeUpKey(100), ip), ip).toBe('limited');
    }
    // The next /64 has its own bucket. The /48 that holds both still has room.
    expect(await from(madeUpKey(200), '2001:db8:1234:5679::1')).toBe('rejected');
    expect(meCalls(h)).toBe(LIMIT + 1);
  });

  /** The client address as Cloudflare gives it, as in the Worker entry in the README. */
  const fromCloudflare = (request: Request): string | undefined =>
    request.headers.get('cf-connecting-ip') ?? undefined;

  /** Like `outcome`, with the client address in cf-connecting-ip. */
  async function outcomeAt(h: Harness, key: string, ip: string): Promise<string> {
    const response = await h.rpc(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI },
      { authorization: `Bearer ${key}`, 'cf-connecting-ip': ip },
    );
    const text = await response.text();
    if (response.status === 429) return 'limited';
    expect(response.status).toBe(200);
    return text.includes('"isError":true') ? 'rejected' : 'ok';
  }

  /** The address ::1 in /64 number `n` of the /48 2001:db8:abcd::/48. */
  const in48 = (n: number): string => `2001:db8:abcd:${n.toString(16)}::1`;

  it('allows more per IPv6 /48 than per client address', () => {
    expect(REJECTED_KEYS_PER_IPV6_48_PER_MIN).toBeGreaterThan(LIMIT);
    expect(UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN).toBeGreaterThan(UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN);
  });

  it('also counts the /48 of an IPv6 client, so a new /64 for every request runs out', async () => {
    const NETWORK = REJECTED_KEYS_PER_IPV6_48_PER_MIN;
    const h = start({ routes: keyRoutes(), clientAddress: fromCloudflare });
    // A client that holds a whole /48 sends each request from a new /64 in it.
    for (let i = 0; i < NETWORK; i++)
      expect(await outcomeAt(h, madeUpKey(i), in48(i)), `/64 number ${i}`).toBe('rejected');
    const limited = await h.rpc(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI },
      { authorization: `Bearer ${madeUpKey(NETWORK)}`, 'cf-connecting-ip': in48(NETWORK) },
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(await limited.text()).toContain('has not seen Freesolo accept yet');
    expect(h.logs.at(-1)).toMatchObject({ status: 429, reason: 'rejected_keys_rate_limited' });
    // Any other /64 in the same /48, written in any form, is held back too.
    for (const ip of ['2001:0DB8:ABCD:FFFF:1:2:3:4', '[2001:db8:abcd:7777::9]:443'])
      expect(await outcomeAt(h, madeUpKey(NETWORK + 1), ip), ip).toBe('limited');
    expect(meCalls(h)).toBe(NETWORK);

    // The /48 next to it is another network, and an IPv4 client is in no /48.
    expect(await outcomeAt(h, madeUpKey(NETWORK + 2), '2001:db8:abce::1')).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(NETWORK + 3), '203.0.113.70')).toBe('rejected');

    // The bucket of the /48 fills again with time, one unit per refill interval.
    h.advance(60_000 / NETWORK);
    expect(await outcomeAt(h, madeUpKey(NETWORK + 4), in48(NETWORK + 4))).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(NETWORK + 5), in48(NETWORK + 5))).toBe('limited');
    expect(meCalls(h)).toBe(NETWORK + 3);
  });

  it('takes a unit from both buckets of an IPv6 client or from none', async () => {
    // The /48 runs empty while the /64 of A still has a unit. The refused requests give that
    // unit back, so A can send again as soon as the /48 has a unit.
    const h = start({
      routes: keyRoutes(),
      clientAddress: fromCloudflare,
      limits: { rejectedKeysPerClientPerMin: 2, rejectedKeysPer48PerMin: 3 },
    });
    const [a, b, c] = [in48(0xa), in48(0xb), in48(0xc)];
    expect(await outcomeAt(h, madeUpKey(1), a)).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(2), b)).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(3), c)).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(4), a)).toBe('limited');
    expect(await outcomeAt(h, madeUpKey(5), a)).toBe('limited');
    // 20 seconds bring one unit back to the /48, and two thirds of a unit to the /64 of A.
    h.advance(20_000);
    expect(await outcomeAt(h, madeUpKey(6), a)).toBe('rejected');

    // The /64 of A runs empty while the /48 still has units. Requests from A that are
    // refused take nothing from the /48.
    const other = start({
      routes: keyRoutes(),
      clientAddress: fromCloudflare,
      limits: { rejectedKeysPerClientPerMin: 1, rejectedKeysPer48PerMin: 3 },
    });
    expect(await outcomeAt(other, madeUpKey(1), a)).toBe('rejected');
    for (let i = 0; i < 5; i++)
      expect(await outcomeAt(other, madeUpKey(10 + i), a)).toBe('limited');
    expect(await outcomeAt(other, madeUpKey(2), b)).toBe('rejected');
    expect(await outcomeAt(other, madeUpKey(3), c)).toBe('rejected');
    expect(await outcomeAt(other, madeUpKey(4), in48(0xd))).toBe('limited');
  });

  it('gives the unit of the /48 back when Freesolo accepts the key', async () => {
    const h = start({
      routes: keyRoutes(),
      clientAddress: fromCloudflare,
      limits: { rejectedKeysPer48PerMin: 1 },
    });
    // A working key held the one unit of the /48 until Freesolo accepted it.
    expect(await outcomeAt(h, TEST_KEY, in48(1))).toBe('ok');
    // The unit came back, so one made-up key from another /64 still reaches Freesolo.
    expect(await outcomeAt(h, madeUpKey(1), in48(2))).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(2), in48(3))).toBe('limited');
    // The accepted key is counted per key only, from any address.
    expect(await outcomeAt(h, TEST_KEY, in48(4))).toBe('ok');
  });

  it('charges both buckets of an IPv6 client for a rejection that comes after the request ended', async () => {
    // freesolo_list_models fails at once on a 404 from Flash, and the request ends. The 401
    // from the platform for the same key comes 15 ms later, after the units went back.
    const h = start({
      routes: {
        ...keyRoutes(),
        [`GET ${FLASH}/v1/models`]: { status: 404, json: { detail: 'Not Found' } },
        [`GET ${PLATFORM}/api/training/researcher-models`]: () =>
          new Promise<MockReply>((resolve) =>
            setTimeout(() => resolve({ status: 401, json: { error: 'Unauthorized' } }), 15),
          ),
      },
      clientAddress: fromCloudflare,
      limits: { rejectedKeysPerClientPerMin: 2, rejectedKeysPer48PerMin: 3 },
    });
    const response = await h.rpc(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'freesolo_list_models', arguments: {} },
      },
      { authorization: `Bearer ${madeUpKey(0)}`, 'cf-connecting-ip': in48(1) },
    );
    expect(await response.text()).toContain('"isError":true');
    await wait(60);
    expect(h.logs.filter((line) => line.event === 'upstream' && line.status === 401)).toHaveLength(
      1,
    );
    // The /64 paid one unit, so it has one left.
    expect(await outcomeAt(h, madeUpKey(1), in48(1))).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(2), in48(1))).toBe('limited');
    // The /48 paid one unit too. Of its 3, one is left after the key above.
    expect(await outcomeAt(h, madeUpKey(3), in48(2))).toBe('rejected');
    expect(await outcomeAt(h, madeUpKey(4), in48(3))).toBe('limited');
  });

  it('counts an IPv4 address written in IPv6 form as the IPv4 address', async () => {
    const h = start({ routes: keyRoutes(), limits: { rejectedKeysPerClientPerMin: 2 } });
    expect(await outcome(h, madeUpKey(1), '203.0.113.50')).toBe('rejected');
    expect(await outcome(h, madeUpKey(2), '::ffff:203.0.113.50')).toBe('rejected');
    expect(await outcome(h, madeUpKey(3), '::ffff:cb00:7132')).toBe('limited');
    expect(await outcome(h, madeUpKey(4), '203.0.113.50')).toBe('limited');
  });
});

describe('addressKey', () => {
  it('cuts an IPv6 address to its /64 and leaves an IPv4 address whole', () => {
    const cases: Array<[string, string]> = [
      ['2001:db8:1234:5678::1', '2001:db8:1234:5678::/64'],
      ['2001:0DB8:1234:5678:0000:0000:0000:0001', '2001:db8:1234:5678::/64'],
      ['2001:db8:1234:5678:9abc:def0:1234:5678', '2001:db8:1234:5678::/64'],
      ['[2001:db8:1234:5678::1]:443', '2001:db8:1234:5678::/64'],
      [' 2001:db8::5678:1 ', '2001:db8:0:0::/64'],
      ['fe80::1%eth0', 'fe80:0:0:0::/64'],
      ['::1', '0:0:0:0::/64'],
      ['::', '0:0:0:0::/64'],
      ['1:2:3:4:5:6:192.0.2.1', '1:2:3:4::/64'],
      ['::ffff:192.0.2.1', '192.0.2.1'],
      ['::FFFF:c000:201', '192.0.2.1'],
      ['0:0:0:0:0:ffff:192.0.2.1', '192.0.2.1'],
      ['192.0.2.1', '192.0.2.1'],
      ['192.0.2.1:8080', '192.0.2.1'],
      ['unknown', 'unknown'],
      // Not an IPv6 address: kept as it is, in lower case.
      ['1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:9'],
      ['2001:db8::1::2', '2001:db8::1::2'],
      ['::ffff:300.0.0.1', '::ffff:300.0.0.1'],
      ['Not:An:Address', 'not:an:address'],
    ];
    for (const [address, key] of cases) expect(addressKey(address), address).toBe(key);
  });
});

describe('addressKeys', () => {
  it('adds the /48 of an IPv6 address, and nothing for any other address', () => {
    const cases: Array<[string, string[]]> = [
      ['2001:db8:abcd:12::1', ['2001:db8:abcd:12::/64', '2001:db8:abcd::/48']],
      ['2001:0DB8:ABCD:0012:0000:0000:0000:0001', ['2001:db8:abcd:12::/64', '2001:db8:abcd::/48']],
      ['[2001:db8:abcd:ffff::1]:443', ['2001:db8:abcd:ffff::/64', '2001:db8:abcd::/48']],
      ['2001:db8::1', ['2001:db8:0:0::/64', '2001:db8:0::/48']],
      ['fe80::1%eth0', ['fe80:0:0:0::/64', 'fe80:0:0::/48']],
      ['::1', ['0:0:0:0::/64', '0:0:0::/48']],
      ['1:2:3:4:5:6:192.0.2.1', ['1:2:3:4::/64', '1:2:3::/48']],
      // An IPv4 address, also in IPv6 form, and any other text: one part only.
      ['::ffff:192.0.2.1', ['192.0.2.1']],
      ['192.0.2.1', ['192.0.2.1']],
      ['192.0.2.1:8080', ['192.0.2.1']],
      ['unknown', ['unknown']],
      ['2001:db8::1::2', ['2001:db8::1::2']],
    ];
    for (const [address, keys] of cases) {
      expect(addressKeys(address), address).toEqual(keys);
      // The first part is always what the other per-address limits count.
      expect(addressKeys(address)[0], address).toBe(addressKey(address));
    }
  });
});

describe('requests with keys that this server has not seen accepted', () => {
  const UNSEEN = UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN;
  const ATTACKER = '203.0.113.60';

  function listTools(h: Harness, key: string | undefined, ip: string): Promise<Response> {
    return h.rpc('/mcp', LIST_TOOLS, {
      ...(key && { authorization: `Bearer ${key}` }),
      'x-real-ip': ip,
    });
  }

  it('is a limit larger than the one for requests with no key', () => {
    expect(UNSEEN).toBeGreaterThan(120);
  });

  it('limits 2000 tool lists from one address that each carry a new made-up key', async () => {
    const h = start({ routes: whoamiRoutes() });
    // A key that Freesolo accepted before the flood. Until then it was unseen too, so it used
    // one unit of the address bucket.
    const before = await h.rpc(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: WHOAMI },
      { ...AUTH, 'x-real-ip': ATTACKER },
    );
    expect(await before.text()).not.toContain('"isError":true');
    const upstream = h.mock.calls.length;

    const statuses: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const response = await listTools(
        h,
        `fslo_test_unseen_${String(i).padStart(6, '0')}_00000`,
        ATTACKER,
      );
      statuses.push(response.status);
      await response.text();
    }
    expect(statuses.slice(0, UNSEEN - 1).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(UNSEEN - 1).every((status) => status === 429)).toBe(true);
    // A tool list sends nothing to Freesolo.
    expect(h.mock.calls).toHaveLength(upstream);

    // The refusal has the form of the other limits, and is never a 401.
    const limited = await listTools(h, 'fslo_test_unseen_999999_00000', ATTACKER);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.headers.has('www-authenticate')).toBe(false);
    const body = (await limited.json()) as { error: { message: string } };
    expect(body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
    expect(body.error.message).toContain('Too many requests from this address. Try again in 1');
    const lines = h.logs.filter((line) => line.event === 'http');
    expect(lines).toHaveLength(2000 - (UNSEEN - 1) + 1);
    for (const line of lines)
      expect(line).toMatchObject({ status: 429, reason: 'unseen_keys_rate_limited' });

    // The key that Freesolo accepted is counted per key only and keeps working.
    for (let i = 0; i < 3; i++) expect((await listTools(h, TEST_KEY, ATTACKER)).status).toBe(200);
    // Requests with no key have their own limit, and another address has its own bucket.
    expect((await listTools(h, undefined, ATTACKER)).status).toBe(200);
    expect((await listTools(h, 'fslo_test_unseen_888888_00000', '203.0.113.61')).status).toBe(200);
  });

  it('also counts the /48 of an IPv6 client, so a new /64 for every request runs out', async () => {
    const NETWORK = 50;
    const h = start({
      clientAddress: (request) => request.headers.get('cf-connecting-ip') ?? undefined,
      limits: { unseenKeyHttpPer48PerMin: NETWORK },
    });
    const list = (n: number, ip: string): Promise<Response> =>
      h.rpc('/mcp', LIST_TOOLS, {
        authorization: `Bearer fslo_test_unseen_${String(n).padStart(6, '0')}_00000`,
        'cf-connecting-ip': ip,
      });
    // A client that holds a whole /48 sends each tool list from a new /64 in it.
    const statuses: number[] = [];
    for (let i = 0; i < NETWORK + 10; i++) {
      const response = await list(i, `2001:db8:abcd:${i.toString(16)}::1`);
      statuses.push(response.status);
      await response.text();
    }
    expect(statuses.slice(0, NETWORK).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(NETWORK).every((status) => status === 429)).toBe(true);
    const lines = h.logs.filter((line) => line.event === 'http');
    expect(lines).toHaveLength(10);
    for (const line of lines)
      expect(line).toMatchObject({ status: 429, reason: 'unseen_keys_rate_limited' });
    expect(h.mock.calls).toHaveLength(0);
    // Another /48 has its own bucket.
    expect((await list(9999, '2001:db8:abce::1')).status).toBe(200);
  });
});

describe('TokenBuckets', () => {
  it('allows a burst up to the limit and then one call per refill interval', () => {
    let time = 0;
    const buckets = new TokenBuckets({ perMinute: 60, now: () => time });
    for (let i = 0; i < 60; i++) expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a')).toEqual({ ok: false, retryAfterSeconds: 1 });
    time += 900;
    expect(buckets.take('a').ok).toBe(false);
    time += 200;
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(false);
    // A full minute refills the whole bucket and no more.
    time += 10 * 60_000;
    for (let i = 0; i < 60; i++) expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(false);
  });

  it('keeps ids apart', () => {
    const buckets = new TokenBuckets({ perMinute: 1, now: () => 0 });
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a')).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(buckets.take('b').ok).toBe(true);
  });

  it('is bounded and drops the id that was used longest ago', () => {
    const buckets = new TokenBuckets({ perMinute: 1, maxKeys: 3, now: () => 0 });
    for (const id of ['a', 'b', 'c']) expect(buckets.take(id).ok).toBe(true);
    // Touch "a" so that "b" is now the oldest.
    expect(buckets.take('a').ok).toBe(false);
    expect(buckets.take('d').ok).toBe(true);
    expect(buckets.size).toBe(3);
    // "b" was dropped, so it starts fresh. "a" and "c" are still remembered.
    expect(buckets.take('c').ok).toBe(false);
    expect(buckets.take('a').ok).toBe(false);
    expect(buckets.take('b').ok).toBe(true);
    for (let i = 0; i < 1000; i++) buckets.take(`flood-${i}`);
    expect(buckets.size).toBe(3);
  });

  it('is not confused by a clock that goes backwards', () => {
    let time = 100_000;
    const buckets = new TokenBuckets({ perMinute: 1, now: () => time });
    expect(buckets.take('a').ok).toBe(true);
    time = 0;
    expect(buckets.take('a').ok).toBe(false);
  });

  it('rejects a limit below one', () => {
    expect(() => new TokenBuckets({ perMinute: 0 })).toThrow(RangeError);
    expect(() => new TokenBuckets({ perMinute: Number.NaN })).toThrow(RangeError);
  });

  it('takes back a call that was not used, and never holds more than the limit', () => {
    const buckets = new TokenBuckets({ perMinute: 2, now: () => 0 });
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(false);
    buckets.give('a');
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(false);
    // Giving back more than was taken does not grow the bucket.
    for (let i = 0; i < 10; i++) buckets.give('a');
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(false);
    // An id that is not tracked is left alone.
    buckets.give('never-seen');
    expect(buckets.size).toBe(1);
  });

  it('charges a call that already happened, also when the bucket is empty, down to minus one minute', () => {
    let time = 0;
    const buckets = new TokenBuckets({ perMinute: 6, now: () => time });
    for (let i = 0; i < 6; i++) expect(buckets.take('a').ok).toBe(true);
    // Empty. A charge still counts, so the next call waits for two refills instead of one.
    buckets.charge('a');
    expect(buckets.take('a')).toEqual({ ok: false, retryAfterSeconds: 20 });
    // The debt stops at one minute of refill.
    for (let i = 0; i < 100; i++) buckets.charge('a');
    expect(buckets.take('a')).toEqual({ ok: false, retryAfterSeconds: 70 });
    time += 60_000;
    expect(buckets.take('a')).toEqual({ ok: false, retryAfterSeconds: 10 });
    time += 10_000;
    expect(buckets.take('a').ok).toBe(true);
    expect(buckets.take('a').ok).toBe(false);
    // A unit given back after a charge is counted too.
    buckets.charge('a');
    buckets.give('a');
    time += 10_000;
    expect(buckets.take('a').ok).toBe(true);

    // A charge to an id that is not tracked takes from a full bucket.
    buckets.charge('b');
    for (let i = 0; i < 5; i++) expect(buckets.take('b').ok).toBe(true);
    expect(buckets.take('b').ok).toBe(false);
  });

  it('keeps a bounded number of ids when it charges', () => {
    const buckets = new TokenBuckets({ perMinute: 1, maxKeys: 3, now: () => 0 });
    for (let i = 0; i < 100; i++) buckets.charge(`flood-${i}`);
    expect(buckets.size).toBe(3);
  });

  it('the app keeps a bounded number of buckets', async () => {
    const h = start({ limits: { maxTrackedKeys: 5, httpPerClientPerMin: 1 } });
    // Many different client addresses. Old buckets are dropped, so the first address is allowed again.
    expect((await h.rpc('/mcp', LIST_TOOLS, { 'x-real-ip': '198.51.100.1' })).status).toBe(200);
    expect((await h.rpc('/mcp', LIST_TOOLS, { 'x-real-ip': '198.51.100.1' })).status).toBe(429);
    for (let i = 2; i < 12; i++) {
      expect((await h.rpc('/mcp', LIST_TOOLS, { 'x-real-ip': `198.51.100.${i}` })).status).toBe(
        200,
      );
    }
    expect((await h.rpc('/mcp', LIST_TOOLS, { 'x-real-ip': '198.51.100.1' })).status).toBe(200);
  });
});

describe('RecentIds', () => {
  it('remembers ids until they are deleted', () => {
    const ids = new RecentIds();
    expect(ids.has('a')).toBe(false);
    ids.add('a');
    ids.add('a');
    expect(ids.has('a')).toBe(true);
    expect(ids.size).toBe(1);
    ids.delete('a');
    expect(ids.has('a')).toBe(false);
    expect(ids.size).toBe(0);
  });

  it('is bounded and drops the id that was seen longest ago', () => {
    const ids = new RecentIds(3);
    for (const id of ['a', 'b', 'c']) ids.add(id);
    // Seeing "a" makes "b" the oldest.
    expect(ids.has('a')).toBe(true);
    ids.add('d');
    expect(ids.size).toBe(3);
    expect(ids.has('b')).toBe(false);
    for (const id of ['a', 'c', 'd']) expect(ids.has(id), id).toBe(true);
    for (let i = 0; i < 1000; i++) ids.add(`flood-${i}`);
    expect(ids.size).toBe(3);
  });
});
