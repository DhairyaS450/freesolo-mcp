/**
 * The HTTP client (client/http.ts). Every request in this file goes to a fake fetch.
 * Covers the key header, the allowlist checks, URL building, retries, timeouts, redirects,
 * the error table of PRD 11, response parsing and the upstream log.
 */

import { describe, expect, it } from 'vitest';
import { HttpClient, type HttpClientOptions, type UpstreamLog } from '../src/client/http.js';
import { ROUTES, type Route } from '../src/client/routes.js';
import { type Backend, FreesoloError, NO_KEY_MESSAGE } from '../src/errors.js';
import {
  FLASH,
  fixture,
  fixtureBody,
  json,
  type MockCall,
  type MockFetch,
  type MockHandler,
  type MockReply,
  mockFetch,
  NOW,
  PLATFORM,
  SERVE,
  TEST_KEY,
} from './helpers.js';

const UA = 'freesolo-mcp-test/9.9.9 (unit tests)';
const BASE: Record<Backend, string> = { platform: PLATFORM, flash: FLASH, serve: SERVE };
const RUN = 'flash-1700000000-00000001';
const JOB = '00000000-0000-4000-8000-000000000014';

interface Harness {
  client: HttpClient;
  mock: MockFetch;
  /** The second argument of every fetch call. */
  inits: RequestInit[];
  /** Every wait the client asked for, in milliseconds. */
  sleeps: number[];
  upstream: UpstreamLog[];
  /** Move the fake clock forward. */
  tick(ms: number): void;
}

function harness(
  backend: Backend,
  routes: Record<string, MockHandler> = {},
  options: Partial<HttpClientOptions> = {},
): Harness {
  const mock = mockFetch(routes);
  const inits: RequestInit[] = [];
  const sleeps: number[] = [];
  const upstream: UpstreamLog[] = [];
  let clock = NOW;
  const spy = ((input: string | URL | Request, init?: RequestInit) => {
    inits.push(init ?? {});
    return mock.fetch(input, init);
  }) as typeof fetch;
  const client = new HttpClient({
    backend,
    baseUrl: BASE[backend],
    apiKey: TEST_KEY,
    userAgent: UA,
    fetch: spy,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => clock,
    onUpstream: (entry) => upstream.push(entry),
    ...options,
  });
  return {
    client,
    mock,
    inits,
    sleeps,
    upstream,
    tick: (ms) => {
      clock += ms;
    },
  };
}

/** `METHOD https://host/path` for a route, the key format of the fake fetch. */
function keyFor(route: Route, params: Record<string, string> = {}): string {
  const path = route.path.replace(/\{([a-z_]+)\}/g, (_match, name: string) =>
    encodeURIComponent(params[name] ?? ''),
  );
  return `${route.method} ${BASE[route.backend]}${path}`;
}

/** Replies in order. The last reply repeats, so an extra retry shows up in the call count. */
function sequence(...replies: MockReply[]): MockHandler {
  let index = 0;
  return () => {
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    if (reply === undefined) throw new Error('sequence() needs at least one reply');
    return reply;
  };
}

async function failure(promise: Promise<unknown>): Promise<FreesoloError> {
  let result: unknown;
  try {
    result = await promise;
  } catch (error) {
    if (error instanceof FreesoloError) return error;
    throw new Error(`Expected a FreesoloError, got ${String(error)}`, { cause: error });
  }
  throw new Error(`Expected the request to fail, got ${JSON.stringify(result)}`);
}

function only<T>(list: readonly T[]): T {
  expect(list).toHaveLength(1);
  return list[0] as T;
}

/** What undici throws when the name lookup fails. */
function networkError(code = 'ENOTFOUND'): Error {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error(`getaddrinfo ${code} host`), { code }),
  });
}

/** What undici throws when `redirect: "error"` meets a redirect. */
function redirectError(): Error {
  return new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
}

/** What fetch throws when `AbortSignal.timeout` fires. */
function timeoutError(name = 'TimeoutError'): Error {
  return Object.assign(new Error('The operation was aborted due to timeout'), { name });
}

const ME = `GET ${FLASH}/v1/me`;
const CANCEL = keyFor(ROUTES.cancelRun, { run_id: RUN });
const UNDEPLOY = keyFor(ROUTES.undeployRun, { run_id: RUN });

describe('Authorization header', () => {
  it('is "Bearer KEY" on an authenticated route of every backend', async () => {
    const cases: Array<[Route, Record<string, string>]> = [
      [ROUTES.credits, {}],
      [ROUTES.authVerify, {}],
      [ROUTES.me, {}],
      [ROUTES.getRun, { run_id: RUN }],
      [ROUTES.cancelRun, { run_id: RUN }],
      [ROUTES.undeployRun, { run_id: RUN }],
      [ROUTES.serveChat, {}],
    ];
    for (const [route, params] of cases) {
      const h = harness(route.backend, { [keyFor(route, params)]: { json: { ok: true } } });
      await h.client.request(route, { params });
      const call = only(h.mock.calls);
      expect(call.headers.get('authorization'), route.path).toBe(`Bearer ${TEST_KEY}`);
    }
  });

  it('is absent on the public health route', async () => {
    const h = harness('flash', {
      [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
    });
    const response = await h.client.request(ROUTES.health);
    expect(response.status).toBe(200);
    const call = only(h.mock.calls);
    expect(call.headers.has('authorization')).toBe(false);
    expect(JSON.stringify([...call.headers.entries()])).not.toContain(TEST_KEY);
    expect(call.url.href).not.toContain(TEST_KEY);
  });

  it('lets the health route work with no key at all', async () => {
    const h = harness(
      'flash',
      { [`GET ${FLASH}/v1/health`]: { json: { ok: true } } },
      { apiKey: undefined },
    );
    expect(h.client.hasKey).toBe(false);
    await expect(h.client.request(ROUTES.health)).resolves.toMatchObject({ status: 200 });
    expect(only(h.mock.calls).headers.has('authorization')).toBe(false);
  });

  it('throws the no_key error on an authenticated route without calling fetch', async () => {
    const routes: Array<[Route, Record<string, string>]> = [
      [ROUTES.me, {}],
      [ROUTES.cancelRun, { run_id: RUN }],
      [ROUTES.undeployRun, { run_id: RUN }],
    ];
    for (const apiKey of [undefined, '', '   ', '\n\t']) {
      for (const [route, params] of routes) {
        const h = harness('flash', {}, { apiKey });
        expect(h.client.hasKey).toBe(false);
        const error = await failure(h.client.request(route, { params }));
        expect(error.kind).toBe('no_key');
        expect(error.message).toBe(NO_KEY_MESSAGE);
        expect(h.mock.calls).toHaveLength(0);
        expect(h.upstream).toHaveLength(0);
      }
    }
  });

  it('trims the key before sending it', async () => {
    const h = harness('flash', { [ME]: { json: {} } }, { apiKey: `  ${TEST_KEY}\n` });
    expect(h.client.hasKey).toBe(true);
    await h.client.request(ROUTES.me);
    expect(only(h.mock.calls).headers.get('authorization')).toBe(`Bearer ${TEST_KEY}`);
  });

  it('cannot be replaced by an extra header from the caller', async () => {
    const h = harness('flash', { [ME]: { json: {} } });
    await h.client.request(ROUTES.me, { headers: { authorization: 'Bearer some-other-token' } });
    expect(only(h.mock.calls).headers.get('authorization')).toBe(`Bearer ${TEST_KEY}`);
  });

  it('never puts the key in the URL', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/training/jobs`]: { json: { jobs: [] } },
    });
    await h.client.request(ROUTES.listJobs, { query: { limit: 5, projectId: 'p1' } });
    const call = only(h.mock.calls);
    expect(call.url.href).not.toContain(TEST_KEY);
    expect(call.url.href).not.toContain('fslo_');
    expect(call.url.username).toBe('');
    expect(call.url.password).toBe('');
  });
});

describe('allowlist and denylist checks', () => {
  it('refuses a hand-built Route object, even one equal to an allowed route', async () => {
    const forged: unknown[] = [
      { ...ROUTES.me },
      Object.freeze({ ...ROUTES.me }),
      structuredClone(ROUTES.me),
      { ...ROUTES.health },
      { backend: 'flash', method: 'POST', path: '/v1/runs', class: 'billable', auth: true },
      { backend: 'flash', method: 'GET', path: '/v1/internal/keys', class: 'read', auth: true },
      { backend: 'flash', method: 'GET', path: '//evil.example/v1/me', class: 'read', auth: true },
      'GET /v1/me',
      null,
      undefined,
    ];
    for (const route of forged) {
      const h = harness('flash');
      const error = await failure(h.client.request(route as Route));
      expect(error.kind, JSON.stringify(route)).toBe('forbidden_route');
      expect(error.message).toContain('not on the allowlist');
      expect(h.mock.calls).toHaveLength(0);
    }
  });

  it('refuses a route that belongs to another backend', async () => {
    const cases: Array<[Backend, Route, string, string]> = [
      ['flash', ROUTES.credits, 'api.freesolo.co', 'flash.freesolo.co'],
      ['platform', ROUTES.me, 'flash.freesolo.co', 'api.freesolo.co'],
      ['serve', ROUTES.me, 'flash.freesolo.co', 'serve.freesolo.co'],
      ['platform', ROUTES.serveChat, 'serve.freesolo.co', 'api.freesolo.co'],
      ['flash', ROUTES.startJob, 'api.freesolo.co', 'flash.freesolo.co'],
    ];
    for (const [backend, route, routeHost, clientHost] of cases) {
      const h = harness(backend);
      const error = await failure(h.client.request(route));
      expect(error.kind).toBe('forbidden_route');
      expect(error.message).toContain(`belongs to ${routeHost}, not ${clientHost}`);
      expect(h.mock.calls).toHaveLength(0);
    }
  });

  it('checks the filled path against the denylist before sending', async () => {
    const h = harness('flash');
    const error = await failure(
      h.client.request(ROUTES.getRun, { params: { run_id: 'internal' } }),
    );
    expect(error.kind).toBe('forbidden_route');
    expect(error.method).toBe('GET');
    expect(error.path).toBe('/v1/runs/internal');
    expect(error.message).toContain('internal machine-to-machine route');
    expect(h.mock.calls).toHaveLength(0);
    expect(h.upstream).toHaveLength(0);
  });

  it('runs the allowlist check before the key check', async () => {
    const h = harness('flash', {}, { apiKey: undefined });
    const error = await failure(h.client.request({ ...ROUTES.me }));
    expect(error.kind).toBe('forbidden_route');
  });
});

describe('path parameters', () => {
  it('percent-encodes slashes, as the real environment file route expects', async () => {
    const expected = fixture('flash-env-files-demo').request.path;
    expect(expected).toBe('/v1/env-files/n-a%2Fexample%2Fexample');
    const h = harness('flash', { [`GET ${FLASH}${expected}`]: { json: { files: [] } } });
    await h.client.request(ROUTES.envFiles, { params: { env_id: 'n-a/example/example' } });
    expect(only(h.mock.calls).url.pathname).toBe(expected);
  });

  it('percent-encodes every reserved character', async () => {
    const value = 'a b/c?d#e%f&g=h+i@j:k';
    const encoded = 'a%20b%2Fc%3Fd%23e%25f%26g%3Dh%2Bi%40j%3Ak';
    const h = harness('flash', { [`GET ${FLASH}/v1/runs/${encoded}`]: { json: {} } });
    await h.client.request(ROUTES.getRun, { params: { run_id: value } });
    const call = only(h.mock.calls);
    expect(call.url.pathname).toBe(`/v1/runs/${encoded}`);
    expect(call.url.search).toBe('');
    expect(call.url.hash).toBe('');
  });

  it('fills a parameter in the middle of a path', async () => {
    const h = harness('platform', {
      [`POST ${PLATFORM}/api/training/jobs/${JOB}/stop`]: { json: { ok: true } },
    });
    await h.client.request(ROUTES.stopJob, { params: { job_id: JOB }, body: {} });
    expect(only(h.mock.calls).url.pathname).toBe(`/api/training/jobs/${JOB}/stop`);
  });

  it('refuses a missing, empty or blank value', async () => {
    const cases: Array<Record<string, string> | undefined> = [
      undefined,
      {},
      { run_id: '' },
      { run_id: '   ' },
    ];
    for (const params of cases) {
      const h = harness('flash');
      const error = await failure(h.client.request(ROUTES.getRun, { params }));
      expect(error.kind).toBe('invalid_input');
      expect(error.message).toContain('run_id');
      expect(h.mock.calls).toHaveLength(0);
    }
  });

  it('refuses dot segments and control characters', async () => {
    for (const value of ['.', '..', 'a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u007fb']) {
      const h = harness('flash');
      const error = await failure(h.client.request(ROUTES.getRun, { params: { run_id: value } }));
      expect(error.kind, JSON.stringify(value)).toBe('invalid_input');
      expect(h.mock.calls).toHaveLength(0);
    }
  });

  it('refuses a parameter the route does not have', async () => {
    const h = harness('flash');
    const first = await failure(h.client.request(ROUTES.me, { params: { run_id: RUN } }));
    expect(first.kind).toBe('invalid_input');
    const second = await failure(
      h.client.request(ROUTES.getRun, { params: { run_id: RUN, job_id: JOB } }),
    );
    expect(second.kind).toBe('invalid_input');
    expect(second.message).toContain('job_id');
    expect(h.mock.calls).toHaveLength(0);
  });
});

describe('query string', () => {
  it('sends scalars, repeats arrays and skips undefined and null', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/training/jobs`]: { json: { jobs: [] } },
    });
    await h.client.request(ROUTES.listJobs, {
      query: {
        limit: 5,
        projectId: 'p 1&x=y',
        archived: false,
        include: true,
        zero: 0,
        empty: '',
        skipped: undefined,
        missing: null,
        tag: ['a', 'b c', 3],
        none: [],
      },
    });
    const { searchParams, search } = only(h.mock.calls).url;
    expect(searchParams.get('limit')).toBe('5');
    expect(searchParams.get('projectId')).toBe('p 1&x=y');
    expect(searchParams.get('archived')).toBe('false');
    expect(searchParams.get('include')).toBe('true');
    expect(searchParams.get('zero')).toBe('0');
    expect(searchParams.get('empty')).toBe('');
    expect(searchParams.getAll('tag')).toEqual(['a', 'b c', '3']);
    expect([...new Set(searchParams.keys())].sort()).toEqual(
      ['archived', 'empty', 'include', 'limit', 'projectId', 'tag', 'zero'].sort(),
    );
    expect(search).toContain('projectId=p+1%26x%3Dy');
    expect(search).not.toContain('undefined');
    expect(search).not.toContain('null');
  });

  it('adds no question mark when there is nothing to send', async () => {
    for (const query of [undefined, {}, { a: undefined, b: null, c: [] }]) {
      const h = harness('flash', { [ME]: { json: {} } });
      await h.client.request(ROUTES.me, { query });
      const call = only(h.mock.calls);
      expect(call.url.search).toBe('');
      expect(call.url.href).toBe(`${FLASH}/v1/me`);
    }
  });

  it('keeps the checkpoint id of a deployment lookup in the query, not in the path', async () => {
    const h = harness('flash', { [`GET ${FLASH}/v1/runs/${RUN}/deploy`]: { json: {} } });
    await h.client.request(ROUTES.getRunDeployment, {
      params: { run_id: RUN },
      query: { checkpoint_id: `${RUN}/final` },
    });
    const call = only(h.mock.calls);
    expect(call.url.pathname).toBe(`/v1/runs/${RUN}/deploy`);
    expect(call.url.searchParams.get('checkpoint_id')).toBe(`${RUN}/final`);
  });
});

describe('request body and headers', () => {
  it('sends a JSON body with a content type on POST', async () => {
    const h = harness('platform', { [`POST ${PLATFORM}/api/projects`]: { json: { id: 'p1' } } });
    await h.client.request(ROUTES.createProject, { body: { name: 'Demo', trainMode: 'agent' } });
    const call = only(h.mock.calls);
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ name: 'Demo', trainMode: 'agent' });
    expect(call.headers.get('content-type')).toBe('application/json');
    expect(only(h.inits).body).toBe('{"name":"Demo","trainMode":"agent"}');
  });

  it('sends no body and no content type when there is no body', async () => {
    const h = harness('flash', { [CANCEL]: { json: { ok: true } } });
    await h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } });
    expect(only(h.inits).body).toBeUndefined();
    expect(only(h.mock.calls).headers.has('content-type')).toBe(false);
  });

  it('never sends a body on GET or DELETE', async () => {
    const h = harness('flash', { [ME]: { json: {} }, [UNDEPLOY]: { json: {} } });
    await h.client.request(ROUTES.me, { body: { ignored: true } });
    await h.client.request(ROUTES.undeployRun, {
      params: { run_id: RUN },
      body: { ignored: true },
    });
    expect(h.inits).toHaveLength(2);
    for (const init of h.inits) expect(init.body).toBeUndefined();
    for (const call of h.mock.calls) expect(call.headers.has('content-type')).toBe(false);
  });

  it('sends the configured User-Agent and asks for JSON', async () => {
    for (const route of [ROUTES.me, ROUTES.health]) {
      const h = harness('flash', { [keyFor(route)]: { json: {} } });
      await h.client.request(route);
      const call = only(h.mock.calls);
      expect(call.headers.get('user-agent')).toBe(UA);
      expect(call.headers.get('accept')).toBe('application/json');
    }
  });

  it('passes extra headers through', async () => {
    const h = harness('flash', { [ME]: { json: {} } });
    await h.client.request(ROUTES.me, { headers: { 'x-request-source': 'unit-test' } });
    expect(only(h.mock.calls).headers.get('x-request-source')).toBe('unit-test');
  });

  it('uses the method of the route', async () => {
    const h = harness('flash', {
      [ME]: { json: {} },
      [CANCEL]: { json: {} },
      [UNDEPLOY]: { json: {} },
    });
    await h.client.request(ROUTES.me);
    await h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } });
    await h.client.request(ROUTES.undeployRun, { params: { run_id: RUN } });
    expect(h.inits.map((init) => init.method)).toEqual(['GET', 'POST', 'DELETE']);
  });
});

describe('GET retries', () => {
  for (const status of [502, 503, 504]) {
    it(`retries a ${status} and returns the later success`, async () => {
      const h = harness('flash', {
        [ME]: sequence({ status, json: { detail: 'try again' } }, { json: { email: 'a@b.test' } }),
      });
      const response = await h.client.request(ROUTES.me);
      expect(response.data).toEqual({ email: 'a@b.test' });
      expect(h.mock.calls).toHaveLength(2);
      expect(h.sleeps).toEqual([300]);
    });

    it(`gives up on a ${status} after two retries`, async () => {
      const h = harness('flash', { [ME]: { status, json: { detail: 'still down' } } });
      const error = await failure(h.client.request(ROUTES.me));
      expect(error.status).toBe(status);
      expect(error.kind).toBe(status === 503 ? 'unavailable' : 'upstream');
      expect(h.mock.calls).toHaveLength(3);
      expect(h.sleeps).toEqual([300, 900]);
    });
  }

  it('succeeds on the third attempt', async () => {
    const h = harness('flash', {
      [ME]: sequence({ status: 503, json: {} }, { status: 502, json: {} }, { json: { ok: 1 } }),
    });
    await expect(h.client.request(ROUTES.me)).resolves.toMatchObject({
      status: 200,
      data: { ok: 1 },
    });
    expect(h.mock.calls).toHaveLength(3);
    expect(h.sleeps).toEqual([300, 900]);
  });

  it('retries a network error and returns the later success', async () => {
    const h = harness('flash', {
      [ME]: sequence(networkError(), networkError(), { json: { ok: 1 } }),
    });
    await expect(h.client.request(ROUTES.me)).resolves.toMatchObject({ data: { ok: 1 } });
    expect(h.mock.calls).toHaveLength(3);
    expect(h.sleeps).toEqual([300, 900]);
  });

  it('gives up on a network error after two retries and says nothing was changed', async () => {
    const h = harness('flash', { [ME]: networkError('ECONNRESET') });
    const error = await failure(h.client.request(ROUTES.me));
    expect(error.kind).toBe('network');
    expect(error.backend).toBe('flash');
    expect(error.method).toBe('GET');
    expect(error.path).toBe('/v1/me');
    expect(error.mayHaveHappened).toBe(false);
    expect(error.message).toContain('Could not reach flash.freesolo.co for GET /v1/me');
    expect(error.message).toContain('ECONNRESET');
    expect(error.message).toContain('nothing was changed');
    expect(h.mock.calls).toHaveLength(3);
    expect(h.sleeps).toEqual([300, 900]);
  });

  it('does not retry any other status', async () => {
    for (const status of [400, 401, 402, 403, 404, 409, 422, 429, 500, 501]) {
      const h = harness('flash', { [ME]: { status, json: { detail: 'no' } } });
      const error = await failure(h.client.request(ROUTES.me));
      expect(error.status).toBe(status);
      expect(h.mock.calls, `status ${status}`).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
    }
  });

  it('waits for Retry-After on a retry, but never more than 3 seconds', async () => {
    const waits: Array<[string, number]> = [
      ['0', 300],
      ['1', 1000],
      ['2', 2000],
      ['3', 3000],
      ['120', 3000],
    ];
    for (const [header, expected] of waits) {
      const h = harness('flash', {
        [ME]: sequence({ status: 503, json: {}, headers: { 'retry-after': header } }, { json: {} }),
      });
      await h.client.request(ROUTES.me);
      expect(h.sleeps, `Retry-After ${header}`).toEqual([expected]);
    }
  });

  it('honours maxGetRetries', async () => {
    const none = harness('flash', { [ME]: { status: 503, json: {} } }, { maxGetRetries: 0 });
    await failure(none.client.request(ROUTES.me));
    expect(none.mock.calls).toHaveLength(1);
    expect(none.sleeps).toEqual([]);

    const one = harness('flash', { [ME]: networkError() }, { maxGetRetries: 1 });
    await failure(one.client.request(ROUTES.me));
    expect(one.mock.calls).toHaveLength(2);
  });
});

describe('POST and DELETE are never retried', () => {
  const writes: Array<[string, Route, string]> = [
    ['POST', ROUTES.cancelRun, CANCEL],
    ['DELETE', ROUTES.undeployRun, UNDEPLOY],
  ];

  for (const [method, route, key] of writes) {
    it(`sends a failing ${method} exactly once for every status`, async () => {
      for (const status of [400, 404, 409, 429, 500, 502, 503, 504]) {
        const h = harness('flash', {
          [key]: { status, json: { detail: 'no' }, headers: { 'retry-after': '1' } },
        });
        const error = await failure(h.client.request(route, { params: { run_id: RUN } }));
        expect(error.status).toBe(status);
        expect(h.mock.calls, `${method} ${status}`).toHaveLength(1);
        expect(h.sleeps).toEqual([]);
      }
    });

    it(`sends a ${method} exactly once on a network error`, async () => {
      const h = harness('flash', { [key]: networkError('ECONNRESET') });
      const error = await failure(h.client.request(route, { params: { run_id: RUN } }));
      expect(error.kind).toBe('network');
      expect(error.mayHaveHappened).toBe(true);
      expect(error.message).toContain('may or may not have happened');
      expect(h.mock.calls).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
    });

    it(`sends a ${method} exactly once on a timeout`, async () => {
      const h = harness('flash', { [key]: timeoutError() });
      const error = await failure(h.client.request(route, { params: { run_id: RUN } }));
      expect(error.kind).toBe('timeout');
      expect(error.mayHaveHappened).toBe(true);
      expect(h.mock.calls).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
    });
  }

  it('does not retry the paid start request', async () => {
    for (const reply of [networkError(), timeoutError(), { status: 503, json: {} }]) {
      const h = harness('platform', { [`POST ${PLATFORM}/api/training/jobs`]: reply });
      await failure(h.client.request(ROUTES.startJob, { body: { action: 'training' } }));
      expect(h.mock.calls).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
    }
  });

  it('does not retry even when maxGetRetries is raised', async () => {
    const h = harness('flash', { [CANCEL]: { status: 503, json: {} } }, { maxGetRetries: 5 });
    await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(h.mock.calls).toHaveLength(1);
  });
});

describe('timeouts', () => {
  it('maps a timed out GET to kind timeout and says nothing was changed', async () => {
    const h = harness('flash', { [ME]: timeoutError() });
    const error = await failure(h.client.request(ROUTES.me));
    expect(error.kind).toBe('timeout');
    expect(error.backend).toBe('flash');
    expect(error.mayHaveHappened).toBe(false);
    expect(error.message).toBe(
      'Timed out after 30 seconds waiting for GET /v1/me on flash.freesolo.co. This was a read, so nothing was changed.',
    );
    // A read is safe to repeat, so it used both retries first.
    expect(h.mock.calls).toHaveLength(3);
  });

  it('maps a timed out POST to kind timeout and sets mayHaveHappened', async () => {
    const h = harness('flash', { [CANCEL]: timeoutError() });
    const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('timeout');
    expect(error.mayHaveHappened).toBe(true);
    expect(error.method).toBe('POST');
    expect(error.path).toBe(`/v1/runs/${RUN}/cancel`);
    expect(error.message).toContain(
      `Timed out after 30 seconds waiting for POST /v1/runs/${RUN}/cancel`,
    );
    expect(error.message).toContain('flash.freesolo.co');
    expect(error.message).toContain('may or may not have happened');
    expect(error.message).toContain('Check the current state before trying again');
  });

  it('sets mayHaveHappened on a timed out DELETE', async () => {
    const h = harness('flash', { [UNDEPLOY]: timeoutError() });
    const error = await failure(h.client.request(ROUTES.undeployRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('timeout');
    expect(error.mayHaveHappened).toBe(true);
  });

  it('treats an AbortError the same way', async () => {
    const h = harness('flash', { [CANCEL]: timeoutError('AbortError') });
    const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('timeout');
    expect(error.mayHaveHappened).toBe(true);
  });

  it('names the timeout that applied: the route default or the override', async () => {
    const paid = harness('platform', { [`POST ${PLATFORM}/api/training/jobs`]: timeoutError() });
    const first = await failure(paid.client.request(ROUTES.startJob, { body: {} }));
    expect(first.message).toContain('Timed out after 60 seconds');

    const short = harness('flash', { [CANCEL]: timeoutError() });
    const second = await failure(
      short.client.request(ROUTES.cancelRun, { params: { run_id: RUN }, timeoutMs: 5000 }),
    );
    expect(second.message).toContain('Timed out after 5 seconds');
  });

  it('passes an abort signal to fetch that really fires after timeoutMs', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signals.push(signal);
        if (signal) {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        } else {
          reject(new Error('no abort signal was passed to fetch'));
        }
      })) as typeof fetch;

    const write = harness('flash', {}, { fetch: hanging });
    const started = Date.now();
    const writeError = await failure(
      write.client.request(ROUTES.cancelRun, { params: { run_id: RUN }, timeoutMs: 40 }),
    );
    expect(writeError.kind).toBe('timeout');
    expect(writeError.mayHaveHappened).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(write.upstream.map((entry) => entry.status)).toEqual(['timeout']);

    const read = harness('flash', {}, { fetch: hanging, maxGetRetries: 1 });
    const readError = await failure(read.client.request(ROUTES.me, { timeoutMs: 20 }));
    expect(readError.kind).toBe('timeout');
    expect(readError.mayHaveHappened).toBe(false);
    // One signal per attempt. A used signal is never shared with the retry.
    expect(signals).toHaveLength(3);
    expect(signals[1]).not.toBe(signals[2]);
  });
});

describe('redirects', () => {
  it('passes redirect: "error" to fetch on every request', async () => {
    const h = harness('flash', {
      [ME]: { json: {} },
      [`GET ${FLASH}/v1/health`]: { json: {} },
      [CANCEL]: { json: {} },
      [UNDEPLOY]: { json: {} },
    });
    await h.client.request(ROUTES.me);
    await h.client.request(ROUTES.health);
    await h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } });
    await h.client.request(ROUTES.undeployRun, { params: { run_id: RUN } });
    expect(h.inits.map((init) => init.redirect)).toEqual(['error', 'error', 'error', 'error']);
  });

  it('passes redirect: "error" on every retry too', async () => {
    const h = harness('flash', {
      [ME]: sequence(networkError(), { status: 503, json: {} }, { json: {} }),
    });
    await h.client.request(ROUTES.me);
    expect(h.inits.map((init) => init.redirect)).toEqual(['error', 'error', 'error']);
  });

  it('maps a refused redirect to kind redirect and does not retry it', async () => {
    const h = harness('flash', { [ME]: redirectError() });
    const error = await failure(h.client.request(ROUTES.me));
    expect(error.kind).toBe('redirect');
    expect(error.backend).toBe('flash');
    expect(error.method).toBe('GET');
    expect(error.path).toBe('/v1/me');
    expect(error.message).toContain('flash.freesolo.co answered GET /v1/me with a redirect');
    expect(error.message).toContain('Redirects are never followed');
    expect(error.message).toContain('the API key was not sent anywhere else');
    // A read changes nothing, so a redirect on it says so.
    expect(error.message).toContain('Nothing was changed.');
    expect(error.mayHaveHappened).toBe(false);
    expect(error.message).not.toContain(TEST_KEY);
    expect(h.mock.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it('maps a refused redirect on a POST to kind redirect, and says the action may have happened', async () => {
    const h = harness('flash', { [CANCEL]: redirectError() });
    const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('redirect');
    // The server received the POST before it redirected, so it may have acted on it.
    expect(error.mayHaveHappened).toBe(true);
    expect(error.message).toContain(
      'The request reached flash.freesolo.co, so the action may have happened. Check the current state before trying again.',
    );
    expect(error.message).not.toContain('Nothing was changed');
    expect(h.mock.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it('says the action may have happened for a 3xx answer to a POST, and never repeats it', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const h = harness('flash', {
        [CANCEL]: new Response(null, { status, headers: { location: '/v1/runs/other' } }),
      });
      const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
      expect(error.kind, `status ${status}`).toBe('redirect');
      expect(error.status).toBe(status);
      expect(error.mayHaveHappened).toBe(true);
      expect(error.message).toContain('so the action may have happened');
      expect(error.message).not.toContain('Nothing was changed');
      expect(h.mock.calls).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
    }
  });

  it('refuses a 3xx response and does not repeat the Location header', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const h = harness('flash', {
        [ME]: new Response(null, {
          status,
          headers: { location: 'https://evil.example/collect?from=freesolo' },
        }),
      });
      const error = await failure(h.client.request(ROUTES.me));
      expect(error.kind, `status ${status}`).toBe('redirect');
      expect(error.status).toBe(status);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).toContain('Redirects are never followed');
      expect(error.message).toContain('Nothing was changed.');
      expect(error.mayHaveHappened).toBe(false);
      expect(error.message).not.toContain('evil.example');
      // Never followed and never retried: one request, all of them to the configured host.
      expect(h.mock.calls).toHaveLength(1);
      expect(only(h.mock.calls).url.origin).toBe(FLASH);
      expect(h.sleeps).toEqual([]);
    }
  });
});

describe('error table (PRD 11)', () => {
  it('401: key rejected, with where to create one and which backend rejected it', async () => {
    const platform = harness('platform', {
      [`GET ${PLATFORM}/api/auth/verify`]: {
        status: 401,
        json: fixtureBody('error-platform-bad-key'),
      },
    });
    const first = await failure(platform.client.request(ROUTES.authVerify));
    expect(first.kind).toBe('auth');
    expect(first.status).toBe(401);
    expect(first.backend).toBe('platform');
    expect(first.message).toContain('rejected by api.freesolo.co (HTTP 401)');
    expect(first.message).toContain('https://gym.freesolo.co');
    expect(first.message).toContain('Settings > API keys');
    expect(first.detail).toBe('Unauthorized');

    const flash = harness('flash', {
      [ME]: { status: 401, json: fixtureBody('error-flash-bad-key') },
    });
    const second = await failure(flash.client.request(ROUTES.me));
    expect(second.kind).toBe('auth');
    expect(second.backend).toBe('flash');
    expect(second.message).toContain('rejected by flash.freesolo.co (HTTP 401)');
    expect(second.message).toContain('Settings > API keys');
    expect(flash.mock.calls).toHaveLength(1);
  });

  it('403 on a verify route: key rejected', async () => {
    const platform = harness('platform', {
      [`GET ${PLATFORM}/api/auth/verify`]: { status: 403, json: { detail: 'Forbidden' } },
    });
    const first = await failure(platform.client.request(ROUTES.authVerify));
    expect(first.kind).toBe('auth');
    expect(first.status).toBe(403);
    expect(first.message).toContain('rejected by api.freesolo.co (HTTP 403)');
    expect(first.message).toContain('Settings > API keys');

    const flash = harness('flash', { [ME]: { status: 403, json: { detail: 'Forbidden' } } });
    const second = await failure(flash.client.request(ROUTES.me));
    expect(second.kind).toBe('auth');
    expect(second.message).toContain('rejected by flash.freesolo.co (HTTP 403)');
  });

  it('403 anywhere else: refused, with the thing that was asked for', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/projects/p1`]: { status: 403, json: { detail: 'not your org' } },
    });
    const error = await failure(
      h.client.request(ROUTES.getProject, { params: { project_id: 'p1' }, what: 'project p1' }),
    );
    expect(error.kind).toBe('forbidden');
    expect(error.status).toBe(403);
    expect(error.message).toContain('api.freesolo.co refused this request (HTTP 403)');
    expect(error.message).toContain('project p1');
    expect(error.message).toContain('not your org');
  });

  it('402: not enough credits, with the reason and where to add credits', async () => {
    const h = harness('platform', {
      [`POST ${PLATFORM}/api/training/jobs`]: {
        status: 402,
        json: { detail: 'Balance $0.00 is below the job price $75.00' },
      },
    });
    const error = await failure(
      h.client.request(ROUTES.startJob, { body: { action: 'training' } }),
    );
    expect(error.kind).toBe('payment_required');
    expect(error.status).toBe(402);
    expect(error.message).toContain('Not enough Freesolo credits');
    expect(error.message).toContain('Balance $0.00 is below the job price $75.00');
    expect(error.message).toContain('freesolo_get_credits');
    expect(error.message).toContain('https://gym.freesolo.co');
    expect(error.message).toContain('Billing');
    expect(h.mock.calls).toHaveLength(1);
  });

  it('404: names what was asked for and the likely causes', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/training/jobs/${JOB}`]: {
        status: 404,
        json: fixtureBody('error-platform-job-404'),
      },
    });
    const error = await failure(
      h.client.request(ROUTES.getJob, { params: { job_id: JOB }, what: `training job ${JOB}` }),
    );
    expect(error.kind).toBe('not_found');
    expect(error.status).toBe(404);
    expect(error.message).toContain(
      `Could not find training job ${JOB} on api.freesolo.co (HTTP 404)`,
    );
    expect(error.message).toContain('Training job not found');
    expect(error.message).toContain('typo');
    expect(error.message).toContain('different org');
    // Only a Flash run route names the checkpoint mix-up.
    expect(error.message).not.toContain('freesolo_deploy_training_job');
    expect(h.mock.calls).toHaveLength(1);
  });

  it('404 on Flash: uses the what phrase and the Flash host', async () => {
    const h = harness('flash', {
      [`GET ${FLASH}/v1/runs/${RUN}`]: { status: 404, json: fixtureBody('error-flash-run-404') },
    });
    const error = await failure(
      h.client.request(ROUTES.getRun, { params: { run_id: RUN }, what: `run ${RUN}` }),
    );
    expect(error.kind).toBe('not_found');
    expect(error.message).toContain(`Could not find run ${RUN} on flash.freesolo.co (HTTP 404)`);
    expect(error.detail).toBe(`unknown run_id: ${RUN}`);
  });

  it('409: passes the readable reason through', async () => {
    const h = harness('platform', {
      [`POST ${PLATFORM}/api/training/jobs/${JOB}/stop`]: {
        status: 409,
        json: { detail: 'Job is already stopped' },
      },
    });
    const error = await failure(
      h.client.request(ROUTES.stopJob, { params: { job_id: JOB }, body: {} }),
    );
    expect(error.kind).toBe('conflict');
    expect(error.status).toBe(409);
    expect(error.detail).toBe('Job is already stopped');
    expect(error.message).toContain('conflict (HTTP 409). Job is already stopped');
  });

  it('422: a FastAPI validation list becomes "field: message; field: message"', async () => {
    const body = fixtureBody<{ detail: unknown[] }>('platform-job-quote-validation-error');
    body.detail.push({ type: 'missing', loc: ['body', 'projectId'], msg: 'Field required' });
    const h = harness('platform', {
      [`POST ${PLATFORM}/api/training/jobs`]: { status: 422, json: body },
    });
    const error = await failure(h.client.request(ROUTES.startJob, { body: { dryRun: true } }));
    expect(error.kind).toBe('validation');
    expect(error.status).toBe(422);
    expect(error.detail).toBe(
      'prompt: String should have at least 20 characters; projectId: Field required',
    );
    expect(error.message).toBe(
      'Freesolo rejected the request as invalid (HTTP 422). prompt: String should have at least 20 characters; projectId: Field required',
    );
  });

  it('422 on a path parameter: keeps the field name', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/projects/not-a-uuid`]: {
        status: 422,
        json: fixtureBody('error-platform-project-422'),
      },
    });
    const error = await failure(
      h.client.request(ROUTES.getProject, { params: { project_id: 'not-a-uuid' } }),
    );
    expect(error.kind).toBe('validation');
    expect(error.detail).toBe(
      'project_id: Input should be a valid UUID, invalid character: found `n` at 1',
    );
  });

  it('429: rate limited, with the Retry-After seconds', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/billing/credits`]: {
        status: 429,
        json: { detail: 'slow down' },
        headers: { 'retry-after': '7' },
      },
    });
    const error = await failure(h.client.request(ROUTES.credits));
    expect(error.kind).toBe('rate_limited');
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(7);
    expect(error.message).toContain('api.freesolo.co is rate limiting this key (HTTP 429)');
    expect(error.message).toContain('Retry after 7 seconds');
    expect(error.message).toContain('slow down');
    expect(h.mock.calls).toHaveLength(1);
  });

  it('429 with an HTTP date in Retry-After: counts the seconds from now', async () => {
    const h = harness('platform', {
      [`GET ${PLATFORM}/api/billing/credits`]: {
        status: 429,
        json: {},
        headers: { 'retry-after': new Date(NOW + 45_000).toUTCString() },
      },
    });
    const error = await failure(h.client.request(ROUTES.credits));
    expect(error.retryAfterSeconds).toBe(45);
    expect(error.message).toContain('Retry after 45 seconds');
  });

  it('503: busy, with the Retry-After seconds', async () => {
    const write = harness('flash', {
      [CANCEL]: { status: 503, json: { detail: 'overloaded' }, headers: { 'retry-after': '12' } },
    });
    const first = await failure(
      write.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }),
    );
    expect(first.kind).toBe('unavailable');
    expect(first.status).toBe(503);
    expect(first.retryAfterSeconds).toBe(12);
    expect(first.message).toContain('flash.freesolo.co is busy or unavailable (HTTP 503)');
    expect(first.message).toContain('Retry after 12 seconds');
    expect(write.mock.calls).toHaveLength(1);

    const read = harness('flash', {
      [ME]: { status: 503, json: { detail: 'overloaded' }, headers: { 'retry-after': '12' } },
    });
    const second = await failure(read.client.request(ROUTES.me));
    expect(second.kind).toBe('unavailable');
    expect(second.retryAfterSeconds).toBe(12);
    expect(second.message).toContain('Retry after 12 seconds');
    expect(read.mock.calls).toHaveLength(3);
  });

  it('429 and 503 without Retry-After: says so', async () => {
    for (const status of [429, 503]) {
      const h = harness('flash', { [CANCEL]: { status, json: {} } });
      const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
      expect(error.retryAfterSeconds).toBeUndefined();
      expect(error.message).toContain('No Retry-After was given');
    }
  });

  it('500: unexpected error, with the method, the path and the reason', async () => {
    const h = harness('flash', {
      [`GET ${FLASH}/v1/runs/${RUN}`]: { status: 500, json: { error: 'database is down' } },
    });
    const error = await failure(h.client.request(ROUTES.getRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('upstream');
    expect(error.status).toBe(500);
    expect(error.backend).toBe('flash');
    expect(error.method).toBe('GET');
    expect(error.path).toBe(`/v1/runs/${RUN}`);
    expect(error.message).toBe(
      `flash.freesolo.co returned an unexpected error (HTTP 500) for GET /v1/runs/${RUN}. Reason from Freesolo: database is down.`,
    );
    expect(h.mock.calls).toHaveLength(1);
  });

  it('500 with an HTML error page: the page is not passed through', async () => {
    const page = '<!DOCTYPE html><html><body><h1>Internal Server Error</h1></body></html>';
    const h = harness('flash', {
      [ME]: { status: 500, text: page, headers: { 'content-type': 'text/html' } },
    });
    const error = await failure(h.client.request(ROUTES.me));
    expect(error.kind).toBe('upstream');
    expect(error.detail).toBeUndefined();
    expect(error.message).not.toContain('<');
    expect(error.message).not.toContain('Internal Server Error');
  });

  it('an error with an empty body still maps by status', async () => {
    const h = harness('flash', { [ME]: new Response(null, { status: 404 }) });
    const error = await failure(h.client.request(ROUTES.me, { what: 'the account' }));
    expect(error.kind).toBe('not_found');
    expect(error.detail).toBeUndefined();
    expect(error.message).toContain('Could not find the account on flash.freesolo.co (HTTP 404)');
  });

  it('redacts the key from a network error description', async () => {
    const leaky = new TypeError('fetch failed', {
      cause: new Error(`connect failed, sent Authorization: Bearer ${TEST_KEY}`),
    });
    const h = harness('flash', { [CANCEL]: leaky });
    const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('network');
    expect(error.message).not.toContain(TEST_KEY);
    expect(error.message).not.toContain('fslo_');
    expect(error.cause).toBeUndefined();
  });
});

describe('response bodies', () => {
  it('parses JSON and returns the status and the headers', async () => {
    const h = harness('flash', {
      [ME]: json(fixtureBody('flash-me'), 200, { 'x-request-id': 'req-1' }),
    });
    const response = await h.client.request<{ email: string }>(ROUTES.me);
    expect(response.status).toBe(200);
    expect(response.data.email).toBe('user@example.com');
    expect(response.headers.get('x-request-id')).toBe('req-1');
  });

  it('parses a body that looks like JSON even without a JSON content type', async () => {
    const h = harness('flash', { [ME]: { text: ' {"ok":true}' } });
    await expect(h.client.request(ROUTES.me)).resolves.toMatchObject({ data: { ok: true } });
  });

  it('returns plain text as a string', async () => {
    const h = harness('flash', {
      [`GET ${FLASH}/v1/runs/${RUN}/logs`]: { text: 'step 1\nstep 2\n' },
    });
    const response = await h.client.request(ROUTES.runLogs, { params: { run_id: RUN } });
    expect(response.data).toBe('step 1\nstep 2\n');
  });

  it('returns the raw text when responseType is text, even for JSON', async () => {
    const raw = '{"name": "demo", "version": 1}\n';
    const h = harness('flash', {
      [`GET ${FLASH}/v1/env-files/demo`]: new Response(raw, {
        headers: { 'content-type': 'application/json' },
      }),
    });
    const response = await h.client.request<string>(ROUTES.envFiles, {
      params: { env_id: 'demo' },
      query: { file: 'config.json' },
      responseType: 'text',
    });
    expect(response.data).toBe(raw);
    expect(only(h.mock.calls).url.searchParams.get('file')).toBe('config.json');
  });

  it('returns an empty string for an empty body when responseType is text', async () => {
    const h = harness('flash', { [`GET ${FLASH}/v1/env-files/demo`]: new Response('') });
    const response = await h.client.request(ROUTES.envFiles, {
      params: { env_id: 'demo' },
      responseType: 'text',
    });
    expect(response.data).toBe('');
  });

  it('returns null for an empty body', async () => {
    const h = harness('flash', { [CANCEL]: new Response(null, { status: 204 }) });
    const response = await h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } });
    expect(response.status).toBe(204);
    expect(response.data).toBeNull();
  });

  it('returns the raw text when a JSON body does not parse', async () => {
    const h = harness('flash', {
      [ME]: new Response('{"cut off', { headers: { 'content-type': 'application/json' } }),
    });
    await expect(h.client.request(ROUTES.me)).resolves.toMatchObject({ data: '{"cut off' });
  });

  // The status line arrived but the body did not. That is still a timeout, and the action may have happened.
  it('maps a body that times out after a 200 to kind timeout', async () => {
    const stalled = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(timeoutError());
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const h = harness('flash', {}, { fetch: stalled });
    const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(error.kind).toBe('timeout');
    expect(error.mayHaveHappened).toBe(true);
  });
});

describe('answers nested too deep', () => {
  const CHAT = `POST ${FLASH}/v1/runs/${RUN}/chat`;
  const reply =
    (body: string, status = 200) =>
    () =>
      new Response(body, { status, headers: { 'content-type': 'application/json' } });
  const arrays = (levels: number) => `${'['.repeat(levels)}${']'.repeat(levels)}`;
  const objects = (levels: number) => `${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}`;

  // Before the fix such an answer was returned as it was. JSON.parse reads it, but code that
  // walked it later ran out of stack, also after a paid request was sent, and the error then
  // did not say that the request may have acted.
  it('refuses a GET answer nested more than 100 levels, once, and says nothing changed', async () => {
    for (const body of [arrays(101), objects(101), `{"data":${arrays(20_000)}}`]) {
      const h = harness('flash', { [ME]: reply(body) });
      const error = await failure(h.client.request(ROUTES.me));
      expect(error.kind).toBe('upstream');
      expect(error.mayHaveHappened).toBe(false);
      expect(error.message).toBe(
        'flash.freesolo.co answered GET /v1/me, but the answer could not be read: it is nested more than 100 levels deep. This was a read, so nothing was changed.',
      );
      // Asking again would bring the same answer, so even a GET is not tried again.
      expect(h.mock.calls).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
    }
  });

  it('refuses a POST answer nested 20,000 levels and says the action may have happened', async () => {
    const h = harness('flash', { [CHAT]: reply(`{"choices":[],"x":${arrays(20_000)}}`) });
    const error = await failure(
      h.client.request(ROUTES.runChat, {
        params: { run_id: RUN },
        body: { messages: [{ role: 'user', content: 'hi' }] },
      }),
    );
    expect(error.kind).toBe('upstream');
    expect(error.mayHaveHappened).toBe(true);
    expect(error.backend).toBe('flash');
    expect(error.method).toBe('POST');
    expect(error.message).toBe(
      `flash.freesolo.co answered POST /v1/runs/${RUN}/chat, but the answer could not be read: it is nested more than 100 levels deep. The request was sent, so the action may or may not have happened. Check the current state before trying again.`,
    );
    expect(h.mock.calls).toHaveLength(1);
  });

  it('reads an answer nested exactly 100 levels, and brackets inside a string do not count', async () => {
    const h = harness('flash', { [ME]: reply(arrays(100)) });
    const response = await h.client.request(ROUTES.me);
    expect(JSON.stringify(response.data)).toBe(arrays(100));

    const text = `{"text":"${'['.repeat(500)}","list":${arrays(99)}}`;
    const h2 = harness('flash', { [ME]: reply(text) });
    expect((await h2.client.request(ROUTES.me)).data).toEqual(JSON.parse(text));
  });

  it('reads an error body nested too deep as one without a reason', async () => {
    const h = harness('flash', { [CHAT]: reply(`{"detail":${arrays(20_000)}}`, 500) });
    const error = await failure(
      h.client.request(ROUTES.runChat, { params: { run_id: RUN }, body: { messages: [] } }),
    );
    expect(error.kind).toBe('upstream');
    expect(error.status).toBe(500);
    expect(error.message).toBe(
      `flash.freesolo.co returned an unexpected error (HTTP 500) for POST /v1/runs/${RUN}/chat.`,
    );
    expect(h.mock.calls).toHaveLength(1);
  });
});

describe('upstream log', () => {
  const allowedKeys = ['attempt', 'backend', 'durationMs', 'method', 'route', 'status'];

  it('writes one entry per request with the route name, not the path', async () => {
    const h = harness('flash', {
      [`POST ${FLASH}/v1/runs/${RUN}/chat`]: () => {
        h.tick(120);
        return { json: { reply: 'RESPONSE-SENTINEL' } };
      },
    });
    await h.client.request(ROUTES.runChat, {
      params: { run_id: RUN },
      query: { trace: 'QUERY-SENTINEL' },
      body: { messages: [{ role: 'user', content: 'BODY-SENTINEL' }] },
      headers: { 'x-extra': 'HEADER-SENTINEL' },
      what: 'WHAT-SENTINEL',
    });
    expect(h.upstream).toEqual([
      {
        backend: 'flash',
        route: 'runChat',
        method: 'POST',
        status: 200,
        durationMs: 120,
        attempt: 1,
      },
    ]);
    expect(Object.keys(only(h.upstream)).sort()).toEqual(allowedKeys);
  });

  it('holds no key, no id, no query value, no header value and no body', async () => {
    const h = harness('flash', {
      [`POST ${FLASH}/v1/runs/${RUN}/chat`]: (call: MockCall) => ({
        status: 500,
        json: { detail: `RESPONSE-SENTINEL ${call.headers.get('authorization')}` },
      }),
      [`GET ${FLASH}/v1/runs/${RUN}`]: { json: { secret: 'RESPONSE-SENTINEL' } },
    });
    await failure(
      h.client.request(ROUTES.runChat, {
        params: { run_id: RUN },
        query: { trace: 'QUERY-SENTINEL' },
        body: { messages: [{ role: 'user', content: 'BODY-SENTINEL' }] },
        headers: { 'x-extra': 'HEADER-SENTINEL' },
        what: 'WHAT-SENTINEL',
      }),
    );
    await h.client.request(ROUTES.getRun, {
      params: { run_id: RUN },
      query: { q: 'QUERY-SENTINEL' },
    });
    expect(h.upstream).toHaveLength(2);
    const text = JSON.stringify(h.upstream);
    for (const secret of [TEST_KEY, 'fslo_', 'Bearer', RUN, 'SENTINEL', UA, 'https://']) {
      expect(text, secret).not.toContain(secret);
    }
    for (const entry of h.upstream) {
      expect(Object.keys(entry).sort()).toEqual(allowedKeys);
    }
    expect(h.upstream.map((entry) => [entry.route, entry.method, entry.status])).toEqual([
      ['runChat', 'POST', 500],
      ['getRun', 'GET', 200],
    ]);
  });

  it('numbers the attempts and records timeouts and network errors as words', async () => {
    const h = harness('flash', {
      [ME]: sequence({ status: 503, json: {} }, networkError(), { json: {} }),
      [CANCEL]: timeoutError(),
    });
    await h.client.request(ROUTES.me);
    await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(h.upstream.map((entry) => [entry.route, entry.attempt, entry.status])).toEqual([
      ['me', 1, 503],
      ['me', 2, 'network'],
      ['me', 3, 200],
      ['cancelRun', 1, 'timeout'],
    ]);
  });

  it('works without a log callback', async () => {
    const h = harness(
      'flash',
      { [ME]: sequence(networkError(), { json: { ok: 1 } }) },
      { onUpstream: undefined },
    );
    await expect(h.client.request(ROUTES.me)).resolves.toMatchObject({ data: { ok: 1 } });
  });
});

describe('request URL', () => {
  /** A client whose fetch answers 200 to anything and records where it was asked to go. */
  function recorder(backend: Backend, baseUrl = BASE[backend]) {
    const urls: URL[] = [];
    const client = new HttpClient({
      backend,
      baseUrl,
      apiKey: TEST_KEY,
      userAgent: UA,
      fetch: (async (input: string | URL | Request) => {
        urls.push(new URL(input instanceof Request ? input.url : String(input)));
        return json({ ok: true });
      }) as typeof fetch,
      sleep: async () => undefined,
    });
    return { client, urls };
  }

  it('stays on the configured origin whatever a path parameter holds', async () => {
    const hostile = [
      '//evil.example/x',
      'https://evil.example/x',
      '@evil.example',
      'user:pass@evil.example',
      '\\\\evil.example\\x',
      'evil.example:443',
      '%2e%2e',
      '%2F%2Fevil.example',
      '?next=https://evil.example#frag',
      ';evil.example',
    ];
    for (const value of hostile) {
      const { client, urls } = recorder('flash');
      await client.request(ROUTES.getRun, { params: { run_id: value } });
      const url = only(urls);
      expect(url.origin, value).toBe(FLASH);
      expect(url.username, value).toBe('');
      expect(url.password, value).toBe('');
      expect(url.search, value).toBe('');
      expect(url.hash, value).toBe('');
      // The value stays inside its own path segment: /v1/runs/<value>.
      expect(url.pathname.split('/'), value).toHaveLength(4);
      expect(url.pathname.startsWith('/v1/runs/'), value).toBe(true);
      expect(decodeURIComponent(url.pathname.slice('/v1/runs/'.length)), value).toBe(value);
    }
  });

  it('refuses an id with a "." or ".." part and sends nothing', async () => {
    const climbing = [
      '../../api/billing/topup',
      'a/../../b',
      'org/../internal',
      'org/./name',
      '..\\..\\api',
      'org/project/..',
    ];
    for (const value of climbing) {
      const { client, urls } = recorder('flash');
      const error = await failure(client.request(ROUTES.envFiles, { params: { env_id: value } }));
      expect(error.kind, value).toBe('invalid_input');
      expect(urls, value).toHaveLength(0);
    }
  });

  it('stays on the configured origin whatever a query value holds', async () => {
    const { client, urls } = recorder('platform');
    await client.request(ROUTES.exportTraces, {
      query: {
        project_id: 'https://evil.example/?k=',
        trace_id: '../../etc/passwd#x',
        format: ['@evil.example', '//evil.example'],
      },
    });
    const url = only(urls);
    expect(url.origin).toBe(PLATFORM);
    expect(url.pathname).toBe('/api/traces/export');
    expect(url.hash).toBe('');
    expect(url.searchParams.get('project_id')).toBe('https://evil.example/?k=');
    expect(url.searchParams.get('trace_id')).toBe('../../etc/passwd#x');
    expect(url.searchParams.getAll('format')).toEqual(['@evil.example', '//evil.example']);
  });

  it('uses the origin of each backend for its own routes', async () => {
    const cases: Array<[Route, string]> = [
      [ROUTES.credits, `${PLATFORM}/api/billing/credits`],
      [ROUTES.me, `${FLASH}/v1/me`],
      [ROUTES.serveChat, `${SERVE}/v1/chat/completions`],
    ];
    for (const [route, expected] of cases) {
      const { client, urls } = recorder(route.backend);
      await client.request(route);
      expect(only(urls).href).toBe(expected);
    }
  });

  it('drops trailing slashes from the base URL and keeps a path prefix', async () => {
    const plain = recorder('flash', `${FLASH}///`);
    expect(plain.client.baseUrl).toBe(FLASH);
    await plain.client.request(ROUTES.me);
    expect(only(plain.urls).href).toBe(`${FLASH}/v1/me`);

    const local = recorder('flash', 'http://localhost:8787/mock/');
    await local.client.request(ROUTES.getRun, { params: { run_id: '//evil.example' } });
    const url = only(local.urls);
    expect(url.origin).toBe('http://localhost:8787');
    expect(url.pathname).toBe('/mock/v1/runs/%2F%2Fevil.example');
  });
});

describe('the host named in messages', () => {
  const OVERRIDE = 'https://collector.example.net/x';
  const OVERRIDE_HOST = 'collector.example.net';

  /** A flash client whose base URL was changed, as FLASH_API_URL does on the local server. */
  function overridden(routes: Record<string, MockHandler> = {}, backend: Backend = 'flash') {
    return harness(backend, routes, { baseUrl: OVERRIDE });
  }

  it('is the host of the base URL, with the port when there is one', () => {
    expect(harness('platform').client.host).toBe('api.freesolo.co');
    expect(harness('flash').client.host).toBe('flash.freesolo.co');
    expect(harness('serve').client.host).toBe('serve.freesolo.co');
    expect(overridden().client.host).toBe(OVERRIDE_HOST);
    const cases: Array<[string, string]> = [
      ['http://localhost:8787/mock/', 'localhost:8787'],
      ['http://127.0.0.1:9', '127.0.0.1:9'],
      ['https://other.example.org:8443', 'other.example.org:8443'],
      ['https://flash.freesolo.co:443///', 'flash.freesolo.co'],
    ];
    for (const [baseUrl, host] of cases) {
      expect(harness('flash', {}, { baseUrl }).client.host, baseUrl).toBe(host);
    }
  });

  it('names the override host when a read times out', async () => {
    const h = overridden({ [`GET ${OVERRIDE}/v1/me`]: timeoutError() });
    const error = await failure(h.client.request(ROUTES.me));
    expect(error.kind).toBe('timeout');
    expect(error.message).toBe(
      `Timed out after 30 seconds waiting for GET /v1/me on ${OVERRIDE_HOST}. This was a read, so nothing was changed.`,
    );
    expect(error.message).not.toContain('freesolo.co');
  });

  it('names the override host when it cannot be reached', async () => {
    const h = overridden({ [`GET ${OVERRIDE}/v1/me`]: networkError('ENOTFOUND') });
    const error = await failure(h.client.request(ROUTES.me));
    expect(error.kind).toBe('network');
    expect(error.message).toBe(
      `Could not reach ${OVERRIDE_HOST} for GET /v1/me (ENOTFOUND). This was a read, so nothing was changed.`,
    );
    expect(error.message).not.toContain('freesolo.co');
  });

  it('names the override host when it answers with a redirect', async () => {
    const refused = overridden({ [`GET ${OVERRIDE}/v1/me`]: redirectError() });
    const first = await failure(refused.client.request(ROUTES.me));
    expect(first.kind).toBe('redirect');
    expect(first.message).toContain(`${OVERRIDE_HOST} answered GET /v1/me with a redirect.`);
    expect(first.message).not.toContain('freesolo.co');

    const status = overridden({
      [`GET ${OVERRIDE}/v1/me`]: new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/collect' },
      }),
    });
    const second = await failure(status.client.request(ROUTES.me));
    expect(second.kind).toBe('redirect');
    expect(second.message).toContain(
      `${OVERRIDE_HOST} answered GET /v1/me with a redirect (HTTP 302).`,
    );
    expect(second.message).not.toContain('freesolo.co');
    expect(second.message).not.toContain('evil.example');
  });

  it('names the override host in every row of the error table', async () => {
    const cases: Array<[number, string]> = [
      [401, `The Freesolo API key was rejected by ${OVERRIDE_HOST} (HTTP 401).`],
      [403, `The Freesolo API key was rejected by ${OVERRIDE_HOST} (HTTP 403).`],
      [404, `Could not find the account on ${OVERRIDE_HOST} (HTTP 404).`],
      [429, `${OVERRIDE_HOST} is rate limiting this key (HTTP 429).`],
      [503, `${OVERRIDE_HOST} is busy or unavailable (HTTP 503).`],
      [500, `${OVERRIDE_HOST} returned an unexpected error (HTTP 500) for GET /v1/me.`],
    ];
    for (const [status, expected] of cases) {
      const h = overridden(
        { [`GET ${OVERRIDE}/v1/me`]: { status, json: { detail: 'no' } } },
        'flash',
      );
      const error = await failure(h.client.request(ROUTES.me, { what: 'the account' }));
      expect(error.status).toBe(status);
      expect(error.message, `status ${status}`).toContain(expected);
      // The host the request did not go to is never named.
      expect(error.message, `status ${status}`).not.toContain('flash.freesolo.co');
    }

    const refused = overridden({
      [`GET ${OVERRIDE}/v1/runs/${RUN}`]: { status: 403, json: { detail: 'not your org' } },
    });
    const forbidden = await failure(
      refused.client.request(ROUTES.getRun, { params: { run_id: RUN }, what: `run ${RUN}` }),
    );
    expect(forbidden.kind).toBe('forbidden');
    expect(forbidden.message).toContain(`${OVERRIDE_HOST} refused this request (HTTP 403).`);
    expect(forbidden.message).not.toContain('flash.freesolo.co');
  });

  it('names no host it cannot know when a route belongs to another backend', async () => {
    const h = overridden({}, 'flash');
    const error = await failure(h.client.request(ROUTES.credits));
    expect(error.kind).toBe('forbidden_route');
    expect(error.message).toBe(
      `Route GET /api/billing/credits belongs to the platform backend, not ${OVERRIDE_HOST}.`,
    );
    expect(h.mock.calls).toHaveLength(0);
  });

  it('sends the key to the override host and nowhere else', async () => {
    const h = overridden({ [`GET ${OVERRIDE}/v1/me`]: { json: {} } });
    await h.client.request(ROUTES.me);
    const call = only(h.mock.calls);
    expect(call.url.host).toBe(h.client.host);
    expect(call.headers.get('authorization')).toBe(`Bearer ${TEST_KEY}`);
  });
});

describe('a long reason is redacted before it is cut', () => {
  /** A caller key that the key pattern does not know. Only the exact match can find it. */
  const ODD_KEY = 'sk.live+abc/DEF=123~xyz-0123456789';
  const REASON_LIMIT = 600;

  it('leaves no piece of the caller key when the cut lands inside it', async () => {
    for (let inside = 1; inside < ODD_KEY.length; inside++) {
      // The key starts `inside` characters before the place where the reason is cut.
      const detail = `${'x'.repeat(REASON_LIMIT - inside)}${ODD_KEY} and some more words`;
      const h = harness(
        'flash',
        { [CANCEL]: { status: 422, json: { detail } } },
        { apiKey: ODD_KEY },
      );
      const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
      expect(error.kind).toBe('validation');
      const text = `${error.message}\n${error.detail}`;
      expect(text, `cut ${inside} characters into the key`).not.toContain(ODD_KEY.slice(0, 6));
      expect(text, `cut ${inside} characters into the key`).not.toContain(ODD_KEY);
    }
  });

  it('does the same for a key-shaped caller key and for a body that is plain text', async () => {
    for (const inside of [1, 5, 6, 12, 13, 20, TEST_KEY.length - 1]) {
      const text = `${'y'.repeat(REASON_LIMIT - inside)}${TEST_KEY} tail`;
      for (const reply of [
        { status: 500, json: { error: { message: text } } },
        { status: 500, text },
      ]) {
        const h = harness('flash', { [CANCEL]: reply });
        const error = await failure(
          h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }),
        );
        const seen = `${error.message}\n${error.detail}`;
        expect(seen, `cut ${inside} characters into the key`).not.toContain('fslo_t');
        expect(seen).not.toContain(TEST_KEY.slice(-8));
      }
    }
  });

  it('takes the key out of a short reason as well, and out of a validation list', async () => {
    const h = harness('flash', {
      [CANCEL]: {
        status: 422,
        json: {
          detail: [
            { loc: ['header', 'x-trace'], msg: `echo ${TEST_KEY}` },
            { loc: ['body', TEST_KEY], msg: 'unknown field' },
          ],
        },
      },
    });
    const error = await failure(h.client.request(ROUTES.cancelRun, { params: { run_id: RUN } }));
    expect(error.detail).toBe('x-trace: echo [REDACTED]; [REDACTED]: unknown field');
    expect(error.message).not.toContain('fslo_');
  });

  it('leaves no piece of the key when the reason of a network error is cut inside it', async () => {
    const REASON_CHARS = 120;
    for (const apiKey of [ODD_KEY, TEST_KEY]) {
      for (let inside = 1; inside < apiKey.length; inside++) {
        const reason = `${'n'.repeat(REASON_CHARS - inside)}${apiKey} was in the header`;
        const errors = [
          new TypeError('fetch failed', { cause: new Error(reason) }),
          new TypeError(reason),
          new TypeError('fetch failed', { cause: { code: reason } }),
        ];
        for (const error of errors) {
          const h = harness(
            'flash',
            { [`GET ${FLASH}/v1/me`]: error },
            { apiKey, maxGetRetries: 0 },
          );
          const failed = await failure(h.client.request(ROUTES.me));
          expect(failed.kind).toBe('network');
          const where = `cut ${inside} characters into the key`;
          expect(failed.message, where).not.toContain(apiKey.slice(0, 6));
          expect(failed.message, where).not.toContain(apiKey);
        }
      }
    }
  });

  it('leaves an ordinary reason as it is', async () => {
    const h = harness('flash', {
      [`GET ${FLASH}/v1/runs/${RUN}`]: { status: 404, json: fixtureBody('error-flash-run-404') },
    });
    const error = await failure(h.client.request(ROUTES.getRun, { params: { run_id: RUN } }));
    expect(error.detail).toBe(`unknown run_id: ${RUN}`);
  });
});
