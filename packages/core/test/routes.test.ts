/**
 * The route allowlist and the route denylist (PRD 7.3).
 *
 * These tests fail when a forbidden route is added to the client, when the denylist stops
 * matching one of the forbidden route families, or when the allowlist changes without this
 * file being updated on purpose. Nothing here sends a request.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_ROUTES,
  forbiddenReason,
  type HttpMethod,
  isAllowedRoute,
  ROUTES,
  type Route,
  type RouteName,
  routeName,
} from '../src/client/routes.js';

const METHODS: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const ENTRIES = Object.entries(ROUTES) as Array<[RouteName, Route]>;
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CORE_SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Ids as they really look: a UUID, a Flash run id, an environment id with slashes. */
const REAL_IDS = [
  '00000000-0000-4000-8000-000000000004',
  'flash-1700000000-00000001',
  'n-a%2Fexample%2Fexample',
  'abc',
];

/** A route path with every `{name}` part replaced by one id. */
function concrete(path: string, id: string): string {
  return path.replace(/\{[^}]+\}/g, id);
}

/** The same path with its first letter percent-encoded, for example `/v1/runs` to `/%761/runs`. */
function encodeFirstLetter(path: string): string {
  return `/%${path.charCodeAt(1).toString(16)}${path.slice(2)}`;
}

interface Operation {
  method: HttpMethod;
  path: string;
}

/** Every operation in one OpenAPI snapshot under docs/api. */
function openApiOperations(file: string): Operation[] {
  const doc = JSON.parse(readFileSync(`${REPO_ROOT}docs/api/${file}`, 'utf8')) as {
    paths?: Record<string, unknown>;
  };
  const operations: Operation[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    if (!item || typeof item !== 'object') continue;
    for (const key of Object.keys(item)) {
      const method = key.toUpperCase() as HttpMethod;
      if (METHODS.includes(method)) operations.push({ method, path });
    }
  }
  return operations;
}

const PLATFORM_OPERATIONS = openApiOperations('openapi-platform.json');
const FLASH_OPERATIONS = openApiOperations('openapi-flash.json');
const ALL_OPERATIONS = [...PLATFORM_OPERATIONS, ...FLASH_OPERATIONS];

/** `METHOD /path` with parameter names removed, so `{job_id}` and `{id}` compare equal. */
function shape(method: string, path: string): string {
  return `${method} ${path.replace(/\{[^}]+\}/g, '{}')}`;
}

describe('forbidden routes (PRD 7.3)', () => {
  it('refuses any path with an /internal part, for every method', () => {
    const paths = [
      '/internal',
      '/internal/',
      '/internal/keys',
      '/api/internal',
      '/api/training/internal/jobs/claim',
      '/api/training/internal/jobs/succeeded',
      '/api/flash/runs/internal',
      '/api/flash/environments/internal',
      '/api/billing/training-usage/internal',
      '/api/runs/internal/checkpoints',
      '/v1/internal/anything',
      '/v1/runs/abc/internal',
      '/API/Training/INTERNAL/jobs',
      '/api/training/internal/jobs/claim?x=1',
      '/api/training/%69nternal/jobs/claim',
    ];
    for (const path of paths) {
      for (const method of METHODS) {
        expect(forbiddenReason(method, path), `${method} ${path}`).toEqual(expect.any(String));
      }
    }
  });

  it('refuses POST, PUT, PATCH and DELETE on every /api/billing path', () => {
    const paths = [
      '/api/billing',
      '/api/billing/',
      '/api/billing/credits',
      '/api/billing/topup',
      '/api/billing/auto-topup',
      '/api/billing/payment-method',
      '/api/billing/customer',
      '/api/billing/promo-code',
      '/api/billing/setup-intent',
      '/api/billing/webhook',
      '/api/billing/yc',
      '/api/billing/serving-usage/durable',
      '/api/billing/anything/else/at/all',
    ];
    for (const path of paths) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        expect(forbiddenReason(method, path), `${method} ${path}`).toBe('billing change');
      }
    }
  });

  it('allows the one billing read, GET /api/billing/credits', () => {
    expect(forbiddenReason('GET', '/api/billing/credits')).toBeUndefined();
    expect(forbiddenReason('get', '/api/billing/credits?fresh=1')).toBeUndefined();
    const billing = ENTRIES.filter(([, route]) => /\/billing/i.test(route.path)).map(
      ([name, route]) => `${name}: ${route.method} ${route.path}`,
    );
    expect(billing).toEqual(['credits: GET /api/billing/credits']);
  });

  // The second lock: any billing read other than the credit balance is refused.
  it('refuses every other /api/billing read', () => {
    const paths = [
      '/api/billing',
      '/api/billing/',
      '/api/billing/invoices',
      '/api/billing/payment-method',
      '/api/billing/credits/history',
    ];
    for (const path of paths) {
      expect(forbiddenReason('GET', path), `GET ${path}`).toEqual(expect.any(String));
    }
  });

  const families: Array<{ family: string; method: HttpMethod; paths: string[] }> = [
    {
      family: 'DELETE /v1/envs/*',
      method: 'DELETE',
      paths: ['/v1/envs/my-env', '/v1/envs/org%2Fname', '/v1/envs/org/name', '/v1/envs/my-env/'],
    },
    { family: 'POST /v1/envs', method: 'POST', paths: ['/v1/envs', '/v1/envs/'] },
    {
      family: 'PUT /v1/env-seeds/*',
      method: 'PUT',
      paths: ['/v1/env-seeds/my-env', '/v1/env-seeds/org/name'],
    },
    { family: 'POST /v1/runs', method: 'POST', paths: ['/v1/runs', '/v1/runs/'] },
    {
      family: 'PUT /v1/run-submissions/*',
      method: 'PUT',
      paths: ['/v1/run-submissions/sub-1', '/v1/run-submissions/sub-1/extra'],
    },
    {
      family: 'POST /api/training/secrets',
      method: 'POST',
      paths: ['/api/training/secrets', '/api/training/secrets/'],
    },
    {
      family: 'POST /api/serving/*',
      method: 'POST',
      paths: [
        '/api/serving',
        '/api/serving/authorize',
        '/api/serving/teardown',
        '/api/serving/anything/else',
      ],
    },
    { family: 'POST /api/runs', method: 'POST', paths: ['/api/runs', '/api/runs/'] },
    {
      family: 'PATCH /api/runs/*',
      method: 'PATCH',
      paths: ['/api/runs/run-1', '/api/runs/run-1/extra'],
    },
  ];

  for (const { family, method, paths } of families) {
    it(`refuses ${family}`, () => {
      for (const path of paths) {
        expect(forbiddenReason(method, path), `${method} ${path}`).toEqual(expect.any(String));
      }
    });

    it(`refuses ${family} whatever the letter case, query string or encoding`, () => {
      for (const path of paths) {
        const variants = [
          path.toUpperCase(),
          `${path}?dry_run=true`,
          `${path}#fragment`,
          `${path}?a=1#b`,
          encodeFirstLetter(path),
        ];
        for (const variant of variants) {
          expect(forbiddenReason(method, variant), `${method} ${variant}`).toEqual(
            expect.any(String),
          );
          expect(
            forbiddenReason(method.toLowerCase(), variant),
            `${method.toLowerCase()} ${variant}`,
          ).toEqual(expect.any(String));
        }
      }
    });
  }

  it('gives a short reason for every refusal', () => {
    expect(forbiddenReason('POST', '/v1/runs')).toBe('starts a manual training run');
    expect(forbiddenReason('DELETE', '/v1/envs/my-env')).toBe('deletes an environment');
    expect(forbiddenReason('POST', '/api/training/secrets')).toBe('writes project secrets');
    expect(forbiddenReason('GET', '/api/training/internal/jobs/claim')).toBe(
      'internal machine-to-machine route',
    );
    for (const entry of FORBIDDEN_ROUTES) {
      expect(entry.why.length, String(entry.pattern)).toBeGreaterThan(5);
    }
  });

  it('does not refuse the allowed routes that sit next to forbidden ones', () => {
    const allowed: Array<[HttpMethod, string]> = [
      ['GET', '/v1/runs'],
      ['GET', '/v1/runs/flash-1700000000-00000001'],
      ['POST', '/v1/runs/flash-1700000000-00000001/cancel'],
      ['POST', '/v1/runs/flash-1700000000-00000001/deploy'],
      ['POST', '/v1/runs/flash-1700000000-00000001/chat'],
      ['DELETE', '/v1/runs/flash-1700000000-00000001/deploy'],
      ['GET', '/v1/envs'],
      ['GET', '/v1/env-files/n-a%2Fexample%2Fexample'],
      ['GET', '/api/billing/credits'],
      ['POST', '/api/projects'],
      ['POST', '/api/training/jobs'],
      ['POST', '/api/training/jobs/00000000-0000-4000-8000-000000000004/stop'],
      ['POST', '/api/training/datasets/upload-url'],
      ['POST', '/v1/chat/completions'],
    ];
    for (const [method, path] of allowed) {
      expect(forbiddenReason(method, path), `${method} ${path}`).toBeUndefined();
    }
  });

  it('does not throw on a path that is not valid percent-encoding', () => {
    expect(() => forbiddenReason('GET', '/v1/%zz')).not.toThrow();
    expect(forbiddenReason('GET', '/v1/runs/%zz')).toBeUndefined();
    expect(forbiddenReason('GET', '/api/internal/%zz')).toBe('internal machine-to-machine route');
    expect(forbiddenReason('POST', '/api/billing/%zz')).toBe('billing change');
  });

  it('keeps the denylist frozen', () => {
    expect(Object.isFrozen(FORBIDDEN_ROUTES)).toBe(true);
    expect(FORBIDDEN_ROUTES.length).toBeGreaterThanOrEqual(11);
    expect(() => {
      (FORBIDDEN_ROUTES as unknown[]).length = 0;
    }).toThrow(TypeError);
  });
});

describe('denylist against the OpenAPI snapshots', () => {
  it('reads both snapshots', () => {
    expect(PLATFORM_OPERATIONS.length).toBeGreaterThan(20);
    expect(FLASH_OPERATIONS.length).toBeGreaterThan(10);
  });

  it('refuses every documented operation whose path has an internal part', () => {
    const internal = ALL_OPERATIONS.filter((operation) => /\/internal(\/|$)/.test(operation.path));
    expect(internal.length).toBeGreaterThan(10);
    for (const { method, path } of internal) {
      expect(forbiddenReason(method, concrete(path, 'abc')), `${method} ${path}`).toBe(
        'internal machine-to-machine route',
      );
    }
  });

  it('refuses every documented billing write', () => {
    const writes = PLATFORM_OPERATIONS.filter(
      (operation) => operation.path.startsWith('/api/billing') && operation.method !== 'GET',
    );
    expect(writes.length).toBeGreaterThan(5);
    for (const { method, path } of writes) {
      expect(forbiddenReason(method, path), `${method} ${path}`).toEqual(expect.any(String));
    }
  });

  it('has every documented state-changing operation either on the allowlist or refused', () => {
    const allowlisted = new Set(ENTRIES.map(([, route]) => shape(route.method, route.path)));
    const unclassified: string[] = [];
    for (const { method, path } of ALL_OPERATIONS) {
      if (method === 'GET') continue;
      const onAllowlist = allowlisted.has(shape(method, path));
      const refused = REAL_IDS.every((id) => forbiddenReason(method, concrete(path, id)));
      if (onAllowlist === refused) unclassified.push(`${method} ${path}`);
    }
    // Empty means: no write is both allowed and refused, and no write is neither.
    expect(unclassified).toEqual([]);
  });

  it('only allowlists platform and Flash routes that exist in the snapshots', () => {
    const documented: Record<string, Set<string>> = {
      platform: new Set(PLATFORM_OPERATIONS.map((op) => shape(op.method, op.path))),
      flash: new Set(FLASH_OPERATIONS.map((op) => shape(op.method, op.path))),
    };
    for (const [name, route] of ENTRIES) {
      const known = documented[route.backend];
      if (!known) continue;
      expect(known.has(shape(route.method, route.path)), `${name} ${route.path}`).toBe(true);
    }
  });
});

describe('ROUTES allowlist', () => {
  it('is exactly the routes in PRD 7.1 and 7.2, plus the serving host chat route', () => {
    const actual = Object.fromEntries(
      ENTRIES.map(([name, route]) => [
        name,
        `${route.backend} ${route.method} ${route.path} ${route.class}`,
      ]),
    );
    expect(actual).toEqual({
      authVerify: 'platform GET /api/auth/verify read',
      credits: 'platform GET /api/billing/credits read',
      listProjects: 'platform GET /api/projects read',
      createProject: 'platform POST /api/projects write-free',
      getProject: 'platform GET /api/projects/{project_id} read',
      researcherModels: 'platform GET /api/training/researcher-models read',
      startJob: 'platform POST /api/training/jobs billable',
      listJobs: 'platform GET /api/training/jobs read',
      getJob: 'platform GET /api/training/jobs/{job_id} read',
      jobPage: 'platform GET /api/training/jobs/{job_id}/page read',
      listJobMessages: 'platform GET /api/training/jobs/{job_id}/messages read',
      sendJobMessage: 'platform POST /api/training/jobs/{job_id}/messages write-free',
      stopJob: 'platform POST /api/training/jobs/{job_id}/stop write-free',
      resumeJob: 'platform POST /api/training/jobs/{job_id}/resume write-free',
      deployJob: 'platform POST /api/training/jobs/{job_id}/deploy billable',
      getJobDeployment: 'platform GET /api/training/jobs/{job_id}/deploy read',
      uploadUrl: 'platform POST /api/training/datasets/upload-url write-free',
      traceProjects: 'platform GET /api/traces/projects read',
      exportTraces: 'platform GET /api/traces/export read',
      health: 'flash GET /v1/health read',
      me: 'flash GET /v1/me read',
      models: 'flash GET /v1/models read',
      listEnvs: 'flash GET /v1/envs read',
      envFiles: 'flash GET /v1/env-files/{env_id} read',
      listRuns: 'flash GET /v1/runs read',
      getRun: 'flash GET /v1/runs/{run_id} read',
      runLogs: 'flash GET /v1/runs/{run_id}/logs read',
      runCheckpoints: 'flash GET /v1/runs/{run_id}/checkpoints read',
      cancelRun: 'flash POST /v1/runs/{run_id}/cancel write-free',
      listDeployments: 'flash GET /v1/deployments read',
      getRunDeployment: 'flash GET /v1/runs/{run_id}/deploy read',
      deployRun: 'flash POST /v1/runs/{run_id}/deploy billable',
      undeployRun: 'flash DELETE /v1/runs/{run_id}/deploy write-free',
      runChat: 'flash POST /v1/runs/{run_id}/chat billable',
      serveChat: 'serve POST /v1/chat/completions billable',
    });
  });

  it('holds no forbidden route', () => {
    for (const [name, route] of ENTRIES) {
      expect(forbiddenReason(route.method, route.path), `${name} template`).toBeUndefined();
      for (const id of REAL_IDS) {
        const path = concrete(route.path, id);
        expect(forbiddenReason(route.method, path), `${name} ${path}`).toBeUndefined();
      }
    }
  });

  it('holds no path with a query string, a fragment, a host or a dot segment', () => {
    for (const [name, route] of ENTRIES) {
      expect(route.path, name).toMatch(/^\/[A-Za-z0-9/_{}.-]+$/);
      expect(route.path, name).not.toMatch(/\/\//);
      expect(route.path, name).not.toMatch(/(^|\/)\.\.?(\/|$)/);
    }
  });

  it('has no two entries for the same backend, method and path', () => {
    const seen = ENTRIES.map(([, route]) => `${route.backend} ${shape(route.method, route.path)}`);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('freezes ROUTES and every entry', () => {
    expect(Object.isFrozen(ROUTES)).toBe(true);
    for (const [name, route] of ENTRIES) {
      expect(Object.isFrozen(route), name).toBe(true);
    }
    expect(() => {
      (ROUTES.me as { path: string }).path = '/v1/runs';
    }).toThrow(TypeError);
    expect(() => {
      (ROUTES.cancelRun as { method: string }).method = 'DELETE';
    }).toThrow(TypeError);
    expect(() => {
      (ROUTES as Record<string, unknown>).startRun = { ...ROUTES.me, method: 'POST' };
    }).toThrow(TypeError);
    expect(() => {
      (ROUTES as Record<string, unknown>).me = { ...ROUTES.me, path: '/v1/runs' };
    }).toThrow(TypeError);
    expect(ROUTES.me.path).toBe('/v1/me');
    expect(ROUTES.cancelRun.method).toBe('POST');
    expect('startRun' in ROUTES).toBe(false);
  });

  it('sends the key on every route except the public health route', () => {
    const noAuth = ENTRIES.filter(([, route]) => !route.auth).map(([name]) => name);
    expect(noAuth).toEqual(['health']);
    expect(ROUTES.health.method).toBe('GET');
    expect(ROUTES.health.class).toBe('read');
  });

  it('gives every route a timeout a client will wait for', () => {
    for (const [name, route] of ENTRIES) {
      expect(route.timeoutMs, name).toBeGreaterThanOrEqual(1000);
      // Claude clients give up on a tool call after 240 seconds.
      expect(route.timeoutMs, name).toBeLessThan(240_000);
    }
  });
});

describe('isAllowedRoute', () => {
  it('accepts every object in ROUTES', () => {
    for (const [name, route] of ENTRIES) {
      expect(isAllowedRoute(route), name).toBe(true);
    }
  });

  it('refuses a structurally equal copy', () => {
    for (const [name, route] of ENTRIES) {
      expect(isAllowedRoute({ ...route }), `${name} spread`).toBe(false);
      expect(isAllowedRoute(Object.freeze({ ...route })), `${name} frozen spread`).toBe(false);
      expect(isAllowedRoute(structuredClone(route)), `${name} clone`).toBe(false);
      expect(isAllowedRoute(JSON.parse(JSON.stringify(route))), `${name} json`).toBe(false);
      expect(isAllowedRoute(Object.create(route)), `${name} prototype`).toBe(false);
    }
  });

  it('refuses hand-built routes and values that are not routes', () => {
    const handBuilt: Route = {
      backend: 'flash',
      method: 'POST',
      path: '/v1/runs',
      class: 'billable',
      auth: true,
      timeoutMs: 30_000,
    };
    for (const value of [handBuilt, {}, [], null, undefined, 'GET /v1/me', '/v1/me', 0, true]) {
      expect(isAllowedRoute(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('routeName', () => {
  it('returns the key of an allowlisted route and nothing for a copy', () => {
    for (const [name, route] of ENTRIES) {
      expect(routeName(route)).toBe(name);
    }
    expect(routeName({ ...ROUTES.me })).toBeUndefined();
  });
});

describe('route classes (PRD 9.1)', () => {
  const namesOf = (routeClass: Route['class']) =>
    ENTRIES.filter(([, route]) => route.class === routeClass)
      .map(([name]) => name)
      .sort();

  it('marks exactly the five paid routes as billable', () => {
    expect(namesOf('billable')).toEqual(
      ['startJob', 'deployJob', 'deployRun', 'runChat', 'serveChat'].sort(),
    );
  });

  it('marks exactly the free state-changing routes as write-free', () => {
    expect(namesOf('write-free')).toEqual(
      [
        'createProject',
        'sendJobMessage',
        'stopJob',
        'resumeJob',
        'uploadUrl',
        'cancelRun',
        'undeployRun',
      ].sort(),
    );
  });

  it('marks a route as read exactly when its method is GET', () => {
    for (const [name, route] of ENTRIES) {
      expect(route.class === 'read', name).toBe(route.method === 'GET');
    }
  });

  it('uses only POST and DELETE for routes that change something', () => {
    for (const [name, route] of ENTRIES) {
      if (route.class !== 'read') expect(['POST', 'DELETE'], name).toContain(route.method);
    }
  });
});

describe('forbidden path patterns in the source (PRD 7.3)', () => {
  /** Paths from PRD 7.3 that have no allowed use with any method. */
  const fragments: Array<[string, RegExp]> = [
    ['an /internal route', /\/(?:api|v1)\/[\w\-/{}$]*internal/i],
    ['an /api/billing route other than credits', /\/api\/billing(?!\/credits(?![\w/-]))/i],
    ['/v1/env-seeds', /\/v1\/env-seeds/i],
    ['/v1/run-submissions', /\/v1\/run-submissions/i],
    ['/api/training/secrets', /\/api\/training\/secrets/i],
    ['/api/serving', /\/api\/serving/i],
    ['/api/runs', /\/api\/runs/i],
  ];

  /** Removes block comments and whole-line or trailing `//` comments. Good enough for a scan. */
  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  }

  function sourceFiles(): Array<{ file: string; text: string }> {
    return (readdirSync(CORE_SRC, { recursive: true }) as string[])
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ file, text: readFileSync(`${CORE_SRC}${file}`, 'utf8') }));
  }

  const files = sourceFiles();

  it('finds the source files', () => {
    const names = files.map((entry) => entry.file);
    expect(names).toContain('client/routes.ts');
    expect(names).toContain('client/http.ts');
    expect(names).toContain('client/platform.ts');
    expect(names).toContain('client/flash.ts');
  });

  it('detects each pattern, so the scan below is not empty by accident', () => {
    const samples = [
      "fetch('/api/training/internal/jobs/claim')",
      "base + '/api/billing/topup'",
      "'/api/billing'",
      "'/v1/env-seeds/x'",
      "'/v1/run-submissions/x'",
      "'/api/training/secrets'",
      "'/api/serving/authorize'",
      "'/api/runs'",
    ];
    for (const sample of samples) {
      expect(
        fragments.some(([, pattern]) => pattern.test(sample)),
        sample,
      ).toBe(true);
    }
    expect(fragments.some(([, pattern]) => pattern.test("'/api/billing/credits'"))).toBe(false);
    expect(fragments.some(([, pattern]) => pattern.test("'/v1/runs/{run_id}/deploy'"))).toBe(false);
  });

  it('has none of them in the client folder outside the denylist file, comments included', () => {
    const hits: string[] = [];
    for (const { file, text } of files) {
      if (!file.startsWith('client/') || file === 'client/routes.ts') continue;
      for (const [label, pattern] of fragments) {
        if (pattern.test(text)) hits.push(`${file}: ${label}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('has none of them in any other code of the core package', () => {
    const hits: string[] = [];
    for (const { file, text } of files) {
      if (file === 'client/routes.ts') continue;
      const code = stripComments(text);
      for (const [label, pattern] of fragments) {
        if (pattern.test(code)) hits.push(`${file}: ${label}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('keeps every API path literal of the client folder on the allowlist', () => {
    const allowedPaths = new Set(ENTRIES.map(([, route]) => route.path));
    const strays: string[] = [];
    for (const { file, text } of files) {
      if (!file.startsWith('client/')) continue;
      const code = stripComments(text);
      for (const match of code.matchAll(/['"`](\/(?:api|v1)\/[^'"`\s]*)['"`]/g)) {
        const literal = match[1] ?? '';
        if (!allowedPaths.has(literal)) strays.push(`${file}: ${literal}`);
      }
    }
    expect(strays).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // The scans above only see path text. A request that is sent around the HTTP client
  // never reaches the allowlist or the denylist, so the code may not send one at all.
  // -------------------------------------------------------------------------

  /** Every .ts file under a folder, named from the repository root. */
  function tree(root: string, prefix: string): Array<{ file: string; text: string }> {
    return (readdirSync(root, { recursive: true }) as string[])
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ file: `${prefix}${file}`, text: readFileSync(`${root}${file}`, 'utf8') }));
  }

  const CORE = 'packages/core/src/';
  const STDIO = 'packages/server-stdio/src/';
  const HTTP_SERVER = 'packages/server-http/src/';
  /** The code that runs in the local server: the core package and the stdio entry point. */
  const local = [...tree(CORE_SRC, CORE), ...tree(`${REPO_ROOT}${STDIO}`, STDIO)];
  const hosted = tree(`${REPO_ROOT}${HTTP_SERVER}`, HTTP_SERVER);

  /** The only two files that may talk to the network. */
  const NETWORK_FILES: ReadonlySet<string> = new Set([
    `${CORE}client/http.ts`,
    `${CORE}node/upload-port.ts`,
  ]);
  const PLATFORM_FILE = `${CORE}client/platform.ts`;
  const ROUTES_FILE = `${CORE}client/routes.ts`;

  /** Other ways to reach the network than `fetch`. Matched on code without comments. */
  const otherNetwork: Array<[string, RegExp]> = [
    [
      'fetch taken from the global object',
      /(?<![\w$])(?:globalThis|window|self|global)\s*(?:\??\.\s*fetch(?![\w$])|\[\s*['"`]fetch['"`]\s*\])/,
    ],
    ['a Node network module', /['"`]node:(?:https?|http2|net|tls|dgram)['"`]/],
    [
      'a Node network module',
      /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"`](?:https?|http2|net|tls|dgram)['"`]/,
    ],
    ['undici', /(?<![\w$])undici(?![\w$])/i],
    ['XMLHttpRequest', /(?<![\w$])XMLHttpRequest(?![\w$])/],
    ['WebSocket', /(?<![\w$])WebSocket(?![\w$])/],
    ['EventSource', /(?<![\w$])EventSource(?![\w$])/],
    ['sendBeacon', /(?<![\w$])sendBeacon(?![\w$])/],
  ];

  /**
   * Network calls in code without comments. The word `fetch` may stand in three places that
   * only pass a fetch function along and call nothing:
   *   - as a type:                    `typeof fetch`
   *   - as the name of an option:     `fetch: ...` and `fetch?: ...`
   *   - as an option that is read:    `options.fetch`, not followed by a call
   * Every other use of the word is reported: a call, a method call, an alias.
   */
  function networkCalls(code: string): string[] {
    const reported: string[] = [];
    for (const match of code.matchAll(/(?<![\w$])fetch(?![\w$])/g)) {
      const before = code.slice(0, match.index).trimEnd();
      const after = code.slice(match.index + 'fetch'.length).trimStart();
      if (/(?<![\w$])typeof$/.test(before)) continue;
      if (/^\??:/.test(after) && (before === '' || /[{,;]$/.test(before))) continue;
      const called = /^(?:\(|\?\.|\.\s*(?:call|apply|bind)(?![\w$]))/.test(after);
      const onGlobal = /(?<![\w$])(?:globalThis|window|self|global)\s*\??\.$/.test(before);
      if (/[\w$)\]]\s*\??\.$/.test(before) && !called && !onGlobal) continue;
      reported.push(
        `fetch in "${`${before.slice(-30)}fetch${after.slice(0, 30)}`.replace(/\s+/g, ' ')}"`,
      );
    }
    for (const [label, pattern] of otherNetwork) {
      if (pattern.test(code)) reported.push(label);
    }
    return reported;
  }

  /**
   * Uses of `ROUTES` that could reach a route without naming it: an alias, a lookup by a
   * computed key, a loop over all routes. `ROUTES.someName` and import lists are not reported.
   */
  function unnamedRouteUses(code: string): string[] {
    const body = code.replace(
      /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s*['"][^'"]+['"]\s*;?/g,
      '\n',
    );
    const reported: string[] = [];
    for (const match of body.matchAll(/(?<![\w$.])ROUTES(?![\w$])/g)) {
      const after = body.slice(match.index + 'ROUTES'.length).trimStart();
      if (/^\.\s*[A-Za-z_$][\w$]*/.test(after)) continue;
      reported.push(`ROUTES${after.slice(0, 30).replace(/\s+/g, ' ')}`);
    }
    return reported;
  }

  it('finds the files of both packages for the network scan', () => {
    const names = local.map((entry) => entry.file);
    expect(names).toContain(`${CORE}context.ts`);
    expect(names).toContain(`${CORE}tools/jobs-write.ts`);
    expect(names).toContain(`${STDIO}main.ts`);
    for (const file of [...NETWORK_FILES, PLATFORM_FILE, ROUTES_FILE])
      expect(names).toContain(file);
    expect(hosted.map((entry) => entry.file)).toContain(`${HTTP_SERVER}app.ts`);
  });

  it('detects a network call in every form, so the scan below is not empty by accident', () => {
    const calls = [
      'const res = await fetch(url);',
      // The four requests from the review that the path scans above did not see.
      "fetch(this.http.baseUrl + '/v1/runs', { method: 'POST' })",
      "fetch(this.http.baseUrl + '/v1/envs', { method: 'POST' })",
      "fetch(this.http.baseUrl + '/v1/envs/' + id, { method: 'DELETE' })",
      `fetch(\`\${this.http.baseUrl}/v1/envs/\${id}\`, { method: 'DELETE' })`,
      "fetch([base, 'api', 'billing', 'topup'].join('/'), { method: 'POST' })",
      'const send = fetch;\nawait send(url);',
      'return custom ? custom : fetch;',
      'return ready ? fetch : undefined;',
      'run(fetch);',
      'await fetch?.(url);',
      'await fetch.call(undefined, url);',
      'await globalThis.fetch(url);',
      'const send = globalThis.fetch;',
      "await globalThis['fetch'](url);",
      'await options.fetch(url);',
      'await ctx.http.fetch?.(url);',
      'const { fetch } = options;',
      'function build(fetch: typeof globalThis.fetch) {}',
      "import https from 'node:https';",
      "import { request } from 'node:http';",
      "import { connect } from 'node:http2';",
      "import net from 'node:net';",
      "import tls from 'node:tls';",
      "const http = require('http');",
      "const https = await import('https');",
      "import { request } from 'undici';",
      'const xhr = new XMLHttpRequest();',
      'const socket = new WebSocket(url);',
      'navigator.sendBeacon(url, body);',
    ];
    for (const sample of calls) expect(networkCalls(sample), sample).not.toEqual([]);

    const harmless = [
      'interface Options {\n  fetch?: typeof fetch;\n}',
      'interface Options {\n  name: string;\n  fetch?: typeof fetch;\n}',
      'const http = make({\n  apiKey: options.apiKey,\n  fetch: options.fetch,\n});',
      'const http = make({ fetch: options.fetch });',
      'const port = createUploadsPort(root, { fetch: deps?.fetch, secrets });',
      'const impl = pick(options.fetch);',
      'await this.fetchImpl(url);',
      'const prefetch = refetch(items);',
      "if (transport === 'http') return;",
      "if (url.protocol !== 'https:') throw refused();",
      'const fetched = items.length;',
    ];
    for (const sample of harmless) expect(networkCalls(sample), sample).toEqual([]);
  });

  it('makes network calls only in client/http.ts and node/upload-port.ts', () => {
    const hits: string[] = [];
    for (const { file, text } of local) {
      if (NETWORK_FILES.has(file)) continue;
      for (const found of networkCalls(stripComments(text))) hits.push(`${file}: ${found}`);
    }
    expect(hits).toEqual([]);
  });

  it('really has a network call in each of the two files that may make one', () => {
    // If one of them stops calling fetch, the list above is out of date and should shrink.
    for (const file of NETWORK_FILES) {
      const text = local.find((entry) => entry.file === file)?.text ?? '';
      expect(networkCalls(stripComments(text)), file).not.toEqual([]);
    }
  });

  it('detects every way to get at the start route, so the scan below is not empty by accident', () => {
    const reaching = [
      'const all = Object.values(ROUTES);',
      'for (const [name, route] of Object.entries(ROUTES)) send(route);',
      "const route = ROUTES['startJob'];",
      'const route = ROUTES[name];',
      'const routes = ROUTES;',
      'const { startJob } = ROUTES;',
      'send(ROUTES);',
    ];
    for (const sample of reaching) expect(unnamedRouteUses(sample), sample).not.toEqual([]);

    const named = [
      "import { ROUTES } from './routes.js';\nhttp.request(ROUTES.listJobs);",
      "export {\n  FORBIDDEN_ROUTES,\n  ROUTES,\n  type Route,\n} from './client/routes.js';",
      'http.request(ROUTES.getJob, { params });',
      'const found = FORBIDDEN_ROUTES.length;',
    ];
    for (const sample of named) expect(unnamedRouteUses(sample), sample).toEqual([]);
  });

  it('names the start route in client/platform.ts only', () => {
    const hits: string[] = [];
    for (const { file, text } of [...local, ...hosted]) {
      if (file === PLATFORM_FILE || file === ROUTES_FILE) continue;
      if (/(?<![\w$])startJob(?![\w$])/.test(stripComments(text))) hits.push(file);
    }
    expect(hits).toEqual([]);
  });

  it('never reaches a route without naming it, outside the route table', () => {
    const hits: string[] = [];
    for (const { file, text } of local) {
      if (file === ROUTES_FILE) continue;
      for (const found of unnamedRouteUses(stripComments(text))) hits.push(`${file}: ${found}`);
    }
    expect(hits).toEqual([]);
  });

  it('sends to the start route from two places: the dry run and the one paid start', () => {
    const code = stripComments(local.find((entry) => entry.file === PLATFORM_FILE)?.text ?? '');
    const uses = [...code.matchAll(/ROUTES\s*\.\s*startJob\s*,\s*\{([^}]*)\}/g)].map((match) =>
      (match[1] ?? '').replace(/\s+/g, ' ').trim().replace(/,$/, ''),
    );
    expect(uses.sort()).toEqual([
      'body: startBody(params, true)',
      'body: startBody(request, false)',
    ]);
    // No other mention of the route, for example one that passes it on to a helper.
    expect(code.match(/(?<![\w$])startJob(?![\w$])/g)).toHaveLength(2);
    // The paid request is built from the authorization and from nothing else.
    expect(code).toMatch(/const request = authorization\.request;/);
    expect(code).toMatch(
      /async startPaidJob\(authorization: PaidStartAuthorization\): Promise<Job>/,
    );
  });
});
