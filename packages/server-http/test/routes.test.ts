/**
 * Plain HTTP behavior of the hosted app: routing, the landing page, /health, Origin
 * checks, keys in the URL and the body size limit.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { FLASH, fixtureBody, TEST_KEY } from '../../core/test/helpers.js';
import { MAX_BODY_BYTES } from '../src/index.js';
import {
  type Harness,
  type HarnessOptions,
  JSON_HEADERS,
  makeHarness,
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

const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

/** A POST whose body is a stream, so it arrives in pieces and has no declared size. */
function streamed(
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): RequestInit {
  // `duplex` is needed to send a stream. The RequestInit type of this TypeScript setup may not name it.
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...headers },
    body,
    duplex: 'half',
  };
  return init;
}

describe('routing', () => {
  it('answers 405 with Allow: POST for GET, DELETE and other methods on the MCP paths', async () => {
    const h = start();
    for (const path of ['/mcp', '/mcp/readonly', '/mcp/']) {
      for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS', 'HEAD']) {
        const response = await h.send(path, { method });
        expect(response.status, `${method} ${path}`).toBe(405);
        expect(response.headers.get('allow'), `${method} ${path}`).toBe('POST');
      }
    }
    const body = await (await h.send('/mcp')).json();
    expect(body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
    expect(h.mock.calls).toHaveLength(0);
  });

  it('answers 404 on every other path, without reaching the MCP handler', async () => {
    const h = start();
    const paths = [
      '/nope',
      '/sse',
      '/mcp/other',
      '/mcp/readonly/extra',
      '/MCP',
      '/api/index',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-authorization-server',
    ];
    for (const path of paths) {
      const get = await h.send(path);
      expect(get.status, `GET ${path}`).toBe(404);
      const post = await h.rpc(path, LIST_TOOLS);
      expect(post.status, `POST ${path}`).toBe(404);
      expect(await post.json(), `POST ${path}`).toMatchObject({ error: 'not_found' });
    }
  });

  it('serves MCP on POST /mcp and POST /mcp/readonly, with or without a trailing slash', async () => {
    const h = start();
    for (const path of ['/mcp', '/mcp/', '/mcp/readonly', '/mcp/readonly/']) {
      const response = await h.rpc(path, LIST_TOOLS);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain('freesolo_whoami');
    }
  });

  it('does not accept POST on the landing page or on /health', async () => {
    const h = start();
    for (const path of ['/', '/health']) {
      const response = await h.rpc(path, LIST_TOOLS);
      expect(response.status, path).toBe(405);
      expect(response.headers.get('allow'), path).toBe('GET, HEAD');
    }
    expect(h.mock.calls).toHaveLength(0);
  });

  it('sets security headers on every kind of response', async () => {
    const h = start({
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    await h.send('/');
    await h.send('/health');
    await h.send('/nope');
    await h.send('/mcp');
    await h.rpc('/mcp', LIST_TOOLS);
    expect(h.responses).toHaveLength(5);
    for (const response of h.responses) {
      const label = `${response.method} ${response.url}`;
      expect(response.headers.get('x-content-type-options'), label).toBe('nosniff');
      expect(response.headers.get('referrer-policy'), label).toBe('no-referrer');
      expect(response.headers.get('x-frame-options'), label).toBe('DENY');
      expect(response.headers.get('content-security-policy'), label).toContain(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get('strict-transport-security'), label).toContain('max-age=');
    }
  });
});

describe('GET /', () => {
  it('serves a static page that says what this is and that it is unofficial', async () => {
    const h = start();
    const response = await h.send('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await response.text();
    expect(html).toContain('unofficial');
    expect(html).toContain('community-built');
    expect(html).toContain('not affiliated with Freesolo');
    expect(html).toContain('never stored and never logged');
    expect(html).toContain('It is not MCP OAuth');
    expect(html).toContain('https://mcp.test/mcp');
    expect(html).toContain('https://mcp.test/mcp/readonly');
    expect(html).toContain('Add custom connector');
    expect(html).toContain('.cursor/mcp.json');
    expect(html).toContain('npx -y freesolo-mcp');
    expect(html).toContain('https://github.com/DhairyaS450/freesolo-mcp');
    expect(h.mock.calls).toHaveLength(0);
  });

  it('shows Claude Code a config block that keeps a reference to the key, not a command line', async () => {
    const h = start();
    const html = await (await h.send('/')).text();
    // The page is HTML, so turn the escaped quotes back before reading the JSON.
    const text = html.replace(/&quot;/g, '"');
    const section = text.slice(text.indexOf('<h3>Claude Code</h3>'), text.indexOf('<h3>Claude.ai'));
    expect(section).toContain('.mcp.json');
    const block = /<pre>([\s\S]*?)<\/pre>/.exec(section)?.[1] ?? '';
    expect(JSON.parse(block)).toEqual({
      mcpServers: {
        freesolo: {
          type: 'http',
          url: 'https://mcp.test/mcp',
          // The placeholder is on the page as it is written here. Nothing expanded it.
          headers: { Authorization: 'Bearer \u0024{FREESOLO_API_KEY}' },
        },
      },
    });
    expect(section).toContain('a reference to the key and not the key itself');

    // A command line would make the shell paste the key into a process argument, and
    // Claude Code would then save the key itself in its config file.
    expect(html).not.toContain('claude mcp add');
    expect(html).not.toContain('--header');
    expect(html).not.toMatch(/Bearer \$FREESOLO_API_KEY/);
    expect(html).not.toContain('$env:FREESOLO_API_KEY');
    expect(html).not.toMatch(/PowerShell/i);
    // The one command on the page takes no key.
    const commands = [...html.matchAll(/<pre>([^{<][^<]*)<\/pre>/g)].map((match) => match[1]);
    expect(commands).toEqual(['npx -y freesolo-mcp']);
  });

  it('says what the server really logs', async () => {
    const h = start();
    const html = await (await h.send('/')).text();
    expect(html).toContain('one log line per tool call');
    expect(html).toContain('one log line per call it makes to Freesolo');
    for (const field of [
      'which Freesolo service',
      'the route name',
      'the method',
      'the status',
      'how long it took',
      'the attempt number',
    ]) {
      expect(html, field).toContain(field);
    }
    expect(html).toContain('one log line with a fixed reason for a request that it refuses');
    expect(html).toContain('the first 12 characters of a salted hash of the key');
    expect(html).toContain(
      'never logs request bodies, response bodies, headers, tool arguments, client addresses or the key',
    );
    // The old sentence named the tool line only.
    expect(html).not.toContain(
      'The server writes one log line per tool call: the time, the tool name, the status',
    );
  });

  it('names the limits that hold on this server', async () => {
    const h = start({
      limits: {
        rejectedKeysPerClientPerMin: 7,
        unseenKeyHttpPerClientPerMin: 90,
        rejectedKeysPer48PerMin: 70,
        unseenKeyHttpPer48PerMin: 900,
      },
    });
    const html = await (await h.send('/')).text();
    expect(html).toContain('7 keys that Freesolo rejects per minute for each client address');
    expect(html).toContain('Freesolo rejects a key when it answers 401, or 403 to the key check');
    expect(html).toContain(
      '90 requests per minute for each client address with keys that this server has not seen Freesolo accept yet',
    );
    expect(html).toContain('counts an IPv6 address as its /64 network');
    expect(html).toContain(
      'also count the /48 network that holds the address: 70 rejected keys and 900 requests per minute for each /48',
    );
    expect(html).toContain('Batches are refused');
    // A spend cap the server cannot read is not replaced by the default.
    expect(html).toContain('it refuses paid jobs until the header is fixed');
    const usual = await (await start().send('/')).text();
    expect(usual).toContain('20 keys that Freesolo rejects per minute for each client address');
    expect(usual).toContain('600 requests per minute for each client address with keys');
    expect(usual).toContain('200 rejected keys and 3000 requests per minute for each /48');
  });

  it('says what it keeps in memory and that a key in any address is refused', async () => {
    const h = start();
    const html = await (await h.send('/')).text();
    expect(html).toContain(
      'the server keeps counters for its rate limits, the salted hashes of keys that Freesolo accepted, and a list of used quotes',
    );
    expect(html).toContain('A request with a key in the address is refused, whatever the path');
    // The list of used quotes is per server instance, and the page says what that means.
    expect(html).toContain('so that one quote starts at most one job on one server instance');
    expect(html).toContain('a second job can be created, and that job is charged');
  });

  it('has no scripts, no forms and nothing loaded from another host', async () => {
    const h = start();
    const response = await h.send('/');
    const html = await response.text();
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<(link|img|iframe|form|object|embed|video|audio|source)\b/i);
    expect(html).not.toMatch(/\bsrc=|@import|url\(|\bon[a-z]+=/i);
    // No em dashes and no emojis in the text.
    expect(html).not.toMatch(/[\u2014\u{1F000}-\u{1FAFF}]/u);
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('script-src');
  });

  it('answers HEAD with headers only', async () => {
    const h = start();
    const response = await h.send('/', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('shows the https address of a hosted deployment and the real address of a local one', async () => {
    const h = start();
    const hosted = await h.app.fetch(new Request('http://freesolo-mcp.example/'));
    expect(await hosted.text()).toContain('https://freesolo-mcp.example/mcp');
    const local = await h.app.fetch(new Request('http://127.0.0.1:8787/'));
    expect(await local.text()).toContain('http://127.0.0.1:8787/mcp');
  });

  it('shows the configured rate limit', async () => {
    const h = start({ env: { RATE_LIMIT_PER_MIN: '45' } });
    expect(await (await h.send('/')).text()).toContain('45 tool calls per minute');
  });
});

describe('GET /health', () => {
  it('reports name, version and the Flash version when Flash answers', async () => {
    const h = start({
      env: {
        CONFIRMATION_SECRET: 'a-long-enough-confirmation-secret',
        KEY_HASH_SALT: 'a-long-enough-key-hash-salt',
      },
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    const response = await h.send('/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      name: 'freesolo-mcp',
      version: '0.1.1',
      ok: true,
      flash: { ok: true, version: '1.5.102' },
      confirmation_secret: 'configured',
      key_hash_salt: 'configured',
      rate_limit_per_min: 120,
      warnings: [],
    });
    // The health route is public. No key is sent and none exists on the server.
    const [call] = h.mock.callsTo('GET', FLASH, '/v1/health');
    expect(call?.headers.has('authorization')).toBe(false);
    expect(call?.headers.get('user-agent')).toContain('freesolo-mcp/');
  });

  it('reports ok false when Flash does not answer', async () => {
    const h = start({
      routes: { [`GET ${FLASH}/v1/health`]: new Error('connect ECONNREFUSED 10.0.0.1:443') },
    });
    const response = await h.send('/health');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      name: 'freesolo-mcp',
      version: '0.1.1',
      ok: false,
      flash: { ok: false, version: null },
    });
    // No error detail leaves the server.
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
    // One attempt only. The health check does not retry.
    expect(h.mock.callsTo('GET', FLASH, '/v1/health')).toHaveLength(1);
  });

  it('reports ok false when Flash answers with an error status or says it is not ok', async () => {
    const down = start({
      routes: { [`GET ${FLASH}/v1/health`]: { status: 503, json: { detail: 'starting' } } },
    });
    expect(await (await down.send('/health')).json()).toMatchObject({
      ok: false,
      flash: { ok: false, version: null },
    });

    const unwell = start({
      routes: { [`GET ${FLASH}/v1/health`]: { json: { ok: false, version: '1.5.102' } } },
    });
    expect(await (await unwell.send('/health')).json()).toMatchObject({
      ok: false,
      flash: { ok: false, version: '1.5.102' },
    });
  });

  it('does not pass on a version that is not a plain version string', async () => {
    const h = start({
      routes: {
        [`GET ${FLASH}/v1/health`]: { json: { ok: true, version: '<img src=x onerror=alert(1)>' } },
      },
    });
    expect(await (await h.send('/health')).json()).toMatchObject({
      ok: true,
      flash: { ok: true, version: null },
    });
  });

  it('reports ephemeral secrets and settings problems without echoing any value', async () => {
    const h = start({
      env: {
        CONFIRMATION_SECRET: 'too-short',
        MCP_ALLOWED_ORIGINS: 'https://ok.example, *.wild.example, https://bad.example/path',
        RATE_LIMIT_PER_MIN: 'lots',
      },
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    const body = (await (await h.send('/health')).json()) as { warnings: string[] } & Record<
      string,
      unknown
    >;
    expect(body.confirmation_secret).toBe('ephemeral');
    expect(body.key_hash_salt).toBe('ephemeral');
    expect(body.rate_limit_per_min).toBe(120);
    expect(body.warnings).toHaveLength(4);
    const text = JSON.stringify(body);
    expect(text).toContain('MCP_ALLOWED_ORIGINS has 2 entries');
    for (const value of ['too-short', 'wild.example', 'bad.example', 'lots'])
      expect(text).not.toContain(value);
  });

  it('caches the Flash answer for a short time', async () => {
    const h = start({
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    await Promise.all([h.send('/health'), h.send('/health'), h.send('/health')]);
    await h.send('/health');
    expect(h.mock.callsTo('GET', FLASH, '/v1/health')).toHaveLength(1);
    h.advance(61_000);
    await h.send('/health');
    expect(h.mock.callsTo('GET', FLASH, '/v1/health')).toHaveLength(2);
  });

  it('answers HEAD with headers only', async () => {
    const h = start({
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    const response = await h.send('/health', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });
});

describe('Origin', () => {
  it('passes a request with no Origin header', async () => {
    const h = start();
    expect((await h.rpc('/mcp', LIST_TOOLS)).status).toBe(200);
    expect((await h.rpc('/mcp', LIST_TOOLS, { origin: '' })).status).toBe(200);
  });

  it('passes the default allowed origins and the server own origin', async () => {
    const h = start();
    for (const origin of ['https://claude.ai', 'https://claude.com', 'https://mcp.test']) {
      const response = await h.rpc('/mcp', LIST_TOOLS, { origin });
      expect(response.status, origin).toBe(200);
      expect(response.headers.has('access-control-allow-origin'), origin).toBe(false);
    }
  });

  it('refuses a foreign Origin with 403', async () => {
    const h = start();
    const refused = [
      'https://evil.example',
      'http://claude.ai',
      'https://claude.ai.evil.example',
      'https://claude.ai:8443',
      'null',
      'not an origin',
    ];
    for (const origin of refused) {
      for (const path of ['/mcp', '/mcp/readonly']) {
        const response = await h.rpc(path, LIST_TOOLS, {
          origin,
          authorization: `Bearer ${TEST_KEY}`,
        });
        expect(response.status, `${origin} ${path}`).toBe(403);
        expect(await response.json(), origin).toMatchObject({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000 },
        });
      }
    }
    expect(h.mock.calls).toHaveLength(0);
    // The log names the reason only. It does not repeat the header.
    expect(
      h.logs.every((line) => line.event === 'http' && line.reason === 'origin_not_allowed'),
    ).toBe(true);
    expect(JSON.stringify(h.logs)).not.toContain('evil.example');
  });

  it('uses MCP_ALLOWED_ORIGINS in place of the defaults', async () => {
    const h = start({
      env: { MCP_ALLOWED_ORIGINS: 'https://app.example.com, other.example ,http://localhost:6274' },
    });
    for (const origin of [
      'https://app.example.com',
      'https://other.example',
      'http://localhost:6274',
      'https://mcp.test',
    ]) {
      expect((await h.rpc('/mcp', LIST_TOOLS, { origin })).status, origin).toBe(200);
    }
    for (const origin of ['https://claude.ai', 'http://other.example', 'http://localhost:9999']) {
      expect((await h.rpc('/mcp', LIST_TOOLS, { origin })).status, origin).toBe(403);
    }
  });

  it('allows only its own origin when MCP_ALLOWED_ORIGINS has no valid entry', async () => {
    const h = start({ env: { MCP_ALLOWED_ORIGINS: '*' } });
    expect((await h.rpc('/mcp', LIST_TOOLS, { origin: 'https://claude.ai' })).status).toBe(403);
    expect((await h.rpc('/mcp', LIST_TOOLS, { origin: 'https://mcp.test' })).status).toBe(200);
    expect((await h.rpc('/mcp', LIST_TOOLS)).status).toBe(200);
  });
});

describe('a key in the URL', () => {
  it('is refused with 400 and a message to use the header', async () => {
    const h = start();
    const secret = 'fslo_query_0123456789abcdefghij';
    const paths = [
      `/mcp?api_key=${secret}`,
      `/mcp?key=${secret}`,
      `/mcp?apikey=${secret}`,
      `/mcp?token=${secret}`,
      `/mcp?access_token=${secret}`,
      `/mcp?Authorization=Bearer%20${secret}`,
      `/mcp?anything=${secret}`,
      `/mcp/readonly?x-api-key=${secret}`,
      '/mcp?token=short',
    ];
    for (const path of paths) {
      const response = await h.rpc(path, LIST_TOOLS);
      expect(response.status, path).toBe(400);
      const text = await response.text();
      expect(text, path).toContain('Authorization: Bearer <key>');
      expect(text, path).toContain('Do not put the API key in the URL');
      expect(text, path).not.toContain(secret);
    }
    expect(h.mock.calls).toHaveLength(0);
    expect(JSON.stringify(h.logs)).not.toContain(secret);
    expect(h.logs.every((line) => line.event === 'http' && line.reason === 'key_in_url')).toBe(
      true,
    );
  });

  it('is refused even when a valid key is also in the header', async () => {
    const h = start();
    const response = await h.rpc(`/mcp?api_key=${TEST_KEY}`, LIST_TOOLS, {
      authorization: `Bearer ${TEST_KEY}`,
    });
    expect(response.status).toBe(400);
  });

  it('does not refuse an ordinary query string', async () => {
    const h = start({
      routes: { [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') } },
    });
    expect((await h.rpc('/mcp?session=abc&utm_source=docs', LIST_TOOLS)).status).toBe(200);
    expect((await h.send('/?utm_source=docs')).status).toBe(200);
    expect((await h.send('/health?verbose=1')).status).toBe(200);
  });

  it('is refused on every path and for every method, with the same message', async () => {
    const h = start();
    const secret = 'fslo_query_0123456789abcdefghij';
    const requests: Array<[string, string, string]> = [
      ['GET', `/?api_key=${secret}`, '/'],
      ['GET', `/health?key=${secret}`, '/health'],
      ['GET', `/health/?token=${secret}`, '/health'],
      ['GET', `/nothing?api_key=${secret}`, 'other'],
      ['GET', `/.well-known/oauth-protected-resource?anything=${secret}`, 'other'],
      ['POST', `/?api_key=${secret}`, '/'],
      ['GET', `/mcp?api_key=${secret}`, '/mcp'],
      ['DELETE', `/mcp/readonly?token=${secret}`, '/mcp/readonly'],
    ];
    for (const [method, path, route] of requests) {
      const label = `${method} ${path}`;
      const response = await h.send(path, { method });
      expect(response.status, label).toBe(400);
      const text = await response.text();
      expect(text, label).toContain('Do not put the API key in the URL');
      expect(text, label).toContain('delete this key at https://gym.freesolo.co');
      expect(text, label).not.toContain(secret);
      expect(h.logs.at(-1), label).toEqual(
        expect.objectContaining({ event: 'http', route, status: 400, reason: 'key_in_url' }),
      );
    }
    // HEAD gets the status with no body.
    const head = await h.send(`/?token=${secret}`, { method: 'HEAD' });
    expect(head.status).toBe(400);
    expect(await head.text()).toBe('');
    expect(h.logs).toHaveLength(requests.length + 1);
    // Nothing was sent to Freesolo, not even the health check, and the key was not logged.
    expect(h.mock.calls).toHaveLength(0);
    expect(JSON.stringify(h.logs)).not.toContain(secret);
  });

  it('is refused when the key is in the path, for every method, with the same message', async () => {
    const h = start();
    const tail = 'test_0000000000000000000000000000';
    const secret = `fslo_${tail}`;
    const paths = [
      `/mcp/${secret}`,
      `/${secret}/mcp`,
      `/${secret}`,
      `/mcp;api_key=${secret}`,
      `/mcp/readonly/${secret}/`,
      // Encoded, once or twice, in part or in full.
      `/mcp/%66slo_${tail}`,
      `/mcp/fslo%5F${tail}`,
      `/mcp/fslo%255F${tail}`,
      `/mcp/${[...secret].map((char) => `%${char.charCodeAt(0).toString(16)}`).join('')}`,
      // Another part of the path that is not valid UTF-8 does not hide an encoded key.
      `/%FF/%66slo_${tail}`,
    ];
    for (const path of paths) {
      for (const method of ['POST', 'GET', 'DELETE']) {
        const label = `${method} ${path}`;
        const response =
          method === 'POST' ? await h.rpc(path, LIST_TOOLS) : await h.send(path, { method });
        expect(response.status, label).toBe(400);
        const body = (await response.json()) as { error: string; message: string };
        expect(body.error, label).toBe('key_in_url');
        expect(body.message, label).toContain('Do not put the API key in the URL');
        expect(body.message, label).toContain('delete this key at https://gym.freesolo.co');
        expect(JSON.stringify(body), label).not.toContain(tail);
        // The log names no path, only the route "other".
        expect(h.logs.at(-1), label).toEqual({
          ts: expect.any(String),
          event: 'http',
          route: 'other',
          status: 400,
          reason: 'key_in_url',
        });
      }
    }
    // HEAD gets the status with no body.
    const head = await h.send(`/mcp/${secret}`, { method: 'HEAD' });
    expect(head.status).toBe(400);
    expect(await head.text()).toBe('');
    // Nothing reached the MCP handler or Freesolo, and no log line holds the key.
    expect(h.mock.calls).toHaveLength(0);
    expect(JSON.stringify(h.logs)).not.toContain(tail);
    expect(JSON.stringify(h.logs)).not.toContain('fslo');
    // A path with something too short to be a key is still a plain 404.
    expect((await h.rpc('/mcp/fslo_abc', LIST_TOOLS)).status).toBe(404);
  });
});

describe('request size', () => {
  it('answers 413 for a body over 1 MB', async () => {
    const h = start();
    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'freesolo_whoami', arguments: { pad: 'x'.repeat(MAX_BODY_BYTES) } },
    });
    for (const path of ['/mcp', '/mcp/readonly']) {
      const response = await h.send(path, {
        method: 'POST',
        headers: { ...JSON_HEADERS, authorization: `Bearer ${TEST_KEY}` },
        body: big,
      });
      expect(response.status, path).toBe(413);
    }
    expect(h.mock.calls).toHaveLength(0);
  });

  it('answers 413 from the declared length alone, before reading the body', async () => {
    const h = start();
    const response = await h.send('/mcp', {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'content-length': String(MAX_BODY_BYTES + 1) },
      body: JSON.stringify(LIST_TOOLS),
    });
    expect(response.status).toBe(413);
    expect(h.logs).toEqual([
      expect.objectContaining({ event: 'http', status: 413, reason: 'body_too_large' }),
    ]);
  });

  it('accepts a body just under the limit', async () => {
    const h = start();
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: '' } };
    const room = MAX_BODY_BYTES - JSON.stringify(message).length;
    message.params.pad = 'x'.repeat(room);
    const response = await h.rpc('/mcp', message);
    expect(response.status).toBe(200);
  });

  it('answers 413 for a body over the limit that arrives in pieces with no declared size', async () => {
    const h = start();
    const piece = new TextEncoder().encode('x'.repeat(64 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Two megabytes in all, twice the limit.
        if (sent >= 32) controller.close();
        else controller.enqueue(piece);
        sent += 1;
      },
    });
    const response = await h.send('/mcp', streamed(body));
    expect(response.status).toBe(413);
    expect(await response.text()).toContain(`must not exceed ${MAX_BODY_BYTES} bytes`);
    expect(h.logs).toEqual([
      expect.objectContaining({ event: 'http', status: 413, reason: 'body_too_large' }),
    ]);
    // The read stopped soon after the limit was passed. The rest was not pulled.
    expect(sent).toBeLessThan(32);
  });

  it('serves a message whose body arrives in pieces', async () => {
    const h = start({ routes: whoamiRoutes() });
    const text = JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'freesolo_whoami', arguments: {} },
    });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < text.length; at += 7)
          controller.enqueue(encoder.encode(text.slice(at, at + 7)));
        controller.close();
      },
    });
    const response = await h.send('/mcp', streamed(body, { authorization: `Bearer ${TEST_KEY}` }));
    expect(response.status).toBe(200);
    const answer = await response.text();
    expect(answer).toContain('user@example.com');
    expect(answer).not.toContain('"isError":true');
    // The key and the other headers reached the handler with the rebuilt request.
    expect(h.mock.callsTo('GET', FLASH, '/v1/me')[0]?.headers.get('authorization')).toBe(
      `Bearer ${TEST_KEY}`,
    );
  });

  it('answers 400 when the body cannot be read', async () => {
    const h = start();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection lost, canary-4471'));
      },
    });
    const response = await h.send('/mcp', streamed(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { message: 'The request body could not be read.' },
    });
    expect(h.logs).toEqual([
      expect.objectContaining({ event: 'http', status: 400, reason: 'body_unreadable' }),
    ]);
    expect(JSON.stringify(h.logs)).not.toContain('canary-4471');
  });
});

describe('a JSON-RPC batch', () => {
  const whoami = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'freesolo_whoami', arguments: {} },
  });
  const post = (h: Harness, path: string, body: string) =>
    h.send(path, {
      method: 'POST',
      headers: { ...JSON_HEADERS, authorization: `Bearer ${TEST_KEY}` },
      body,
    });

  it('is refused with 400, and nothing is sent to Freesolo', async () => {
    const h = start({ routes: whoamiRoutes() });
    const bodies = [
      JSON.stringify([whoami(1), whoami(2), whoami(3)]),
      JSON.stringify(Array.from({ length: 100 }, (_, i) => whoami(i + 1))),
      // One message in an array is still a batch.
      JSON.stringify([whoami(1)]),
      '[]',
      // White space and a byte order mark in front do not hide the array.
      ` \r\n\t${JSON.stringify([whoami(1), whoami(2)])}`,
      `\uFEFF${JSON.stringify([whoami(1), whoami(2)])}`,
      `\uFEFF \n${JSON.stringify([whoami(1), whoami(2)])}`,
      '[{"jsonrpc":"2.0","id":1,"method":"tools/call"',
    ];
    for (const path of ['/mcp', '/mcp/readonly']) {
      for (const body of bodies) {
        const label = `${path} ${body.slice(0, 30)}`;
        const response = await post(h, path, body);
        expect(response.status, label).toBe(400);
        const answer = (await response.json()) as { error: { message: string } };
        expect(answer, label).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
        expect(answer.error.message, label).toContain('JSON-RPC batches are not supported');
        expect(answer.error.message, label).toContain('Send one request at a time');
      }
    }
    expect(h.mock.calls).toHaveLength(0);
    expect(h.logs).toHaveLength(bodies.length * 2);
    expect(
      h.logs.every((line) => line.event === 'http' && line.reason === 'batch_not_supported'),
    ).toBe(true);
  });

  it('is refused the same way without a key and from a 2025 client', async () => {
    const h = start();
    const batch = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ];
    const variants: Array<Record<string, string>> = [{}, { 'mcp-protocol-version': '2025-06-18' }];
    for (const headers of variants) {
      const response = await h.rpc('/mcp', batch, headers);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('batches are not supported');
    }
  });

  it('does not refuse one message, also when it holds arrays or starts with white space', async () => {
    const h = start({ routes: whoamiRoutes() });
    const one = await post(h, '/mcp', `\uFEFF \r\n${JSON.stringify(whoami(1))}`);
    expect(one.status).toBe(200);
    expect(await one.text()).toContain('user@example.com');

    const withArrays = await post(
      h,
      '/mcp',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { pad: [[1], [2]] } }),
    );
    expect(withArrays.status).toBe(200);
    expect(await withArrays.text()).toContain('freesolo_whoami');
    expect(h.logs.filter((line) => line.event === 'http')).toHaveLength(0);
  });
});

describe('never a sign-in challenge', () => {
  it('answers 404 on the OAuth discovery paths', async () => {
    const h = start();
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
      '/register',
      '/authorize',
      '/token',
    ]) {
      expect((await h.send(path)).status, path).toBe(404);
    }
  });

  it('gives no 401, no WWW-Authenticate and no CORS header for bad or missing keys', async () => {
    const h = start({
      routes: {
        [`GET ${FLASH}/v1/me`]: {
          status: 401,
          json: { detail: 'Invalid API key' },
          headers: { 'www-authenticate': 'Bearer' },
        },
        [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
      },
    });
    const call = {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'freesolo_whoami', arguments: {} },
    };
    const attempts: Array<Record<string, string>> = [
      {},
      { authorization: 'Bearer' },
      { authorization: 'Bearer ' },
      { authorization: 'Basic dXNlcjpwYXNz' },
      // An environment placeholder that the client did not expand.
      { authorization: 'Bearer \u0024{FREESOLO_API_KEY}' },
      { authorization: `Bearer ${TEST_KEY}` },
      { 'x-api-key': 'short' },
      { origin: 'https://claude.ai', authorization: `Bearer ${TEST_KEY}` },
    ];
    for (const headers of attempts) {
      const response = await h.rpc('/mcp', call, headers);
      expect(response.status, JSON.stringify(headers)).toBe(200);
      expect(await response.text(), JSON.stringify(headers)).toContain('"isError":true');
    }
    // The close step of the harness checks every response for 401, WWW-Authenticate and CORS headers.
    expect(h.responses).toHaveLength(attempts.length);
  });
});
