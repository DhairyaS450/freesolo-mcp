/**
 * Phase 0 API discovery (PRD 15).
 *
 * Calls every read route the tools use, plus the three dry runs, and saves scrubbed
 * responses to docs/api/fixtures/. Run it with a key in the environment:
 *
 *   pnpm probe
 *
 * Safety rules, enforced in `send` below and not only by convention:
 *  - GET is always allowed on a path that is not forbidden.
 *  - POST is allowed on exactly three routes, and only when the body carries the
 *    dry-run flag set to true. Anything else throws before a request is made.
 *  - No PUT, PATCH or DELETE is ever sent.
 *  - These rules are applied to the URL that is fetched, after it is built. A path that
 *    the URL parser would change (a backslash, a "." or ".." segment, no leading slash)
 *    is refused, and so is a URL whose host is not one of the two production hosts.
 *  - Redirects are never followed.
 *  - The key is read from FREESOLO_API_KEY, sent only in the Authorization header to
 *    the two production hosts, and never printed or written.
 *  - Raw responses stay in memory. Only scrubbed copies are written to disk.
 */

import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forbiddenReason } from '../packages/core/src/client/routes.js';
import { auditScrubbed, Scrubber } from './lib/scrub.js';

const PLATFORM = 'https://api.freesolo.co';
const FLASH = 'https://flash.freesolo.co';
const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'api',
  'fixtures',
);

/** The dashboard's demo job (PRD appendix A). Public sample data, the same for every account. */
const DEMO_JOB_ID = '1a37ef45-a214-41d4-b0e6-b634604bd885';
const DEMO_ENV_ID = 'n-a/example/example';
const MISSING_UUID = '00000000-0000-4000-8000-000000000000';
const MISSING_RUN_ID = 'flash-1000000000-deadbeef';

const DRY_RUN_POSTS: Array<{ host: string; pattern: RegExp; flag: 'dryRun' | 'dry_run' }> = [
  { host: PLATFORM, pattern: /^\/api\/training\/jobs$/, flag: 'dryRun' },
  { host: PLATFORM, pattern: /^\/api\/training\/jobs\/[^/]+\/deploy$/, flag: 'dryRun' },
  { host: FLASH, pattern: /^\/v1\/runs\/[^/]+\/deploy$/, flag: 'dry_run' },
];

type Json = Record<string, unknown>;

interface Captured {
  name: string;
  method: 'GET' | 'POST';
  host: string;
  path: string;
  query?: Record<string, string>;
  body?: Json;
  status: number | 'network-error';
  durationMs: number;
  headers: Record<string, string>;
  response: unknown;
  note?: string;
  /** The response holds the account's own content (prompts, logs, traces, code). Keep the shape, drop the text. */
  privateContent?: boolean;
}

const KEPT_HEADERS =
  /^(content-type|retry-after|x-ratelimit-.*|ratelimit-.*|x-request-id|x-flash-.*|cache-control)$/i;

const key = process.env.FREESOLO_API_KEY?.trim();
const captured: Captured[] = [];
const skipped: Array<{ name: string; reason: string }> = [];

function assertSafe(method: string, host: string, pathname: string, body: Json | undefined): void {
  if (host !== PLATFORM && host !== FLASH)
    throw new Error(`probe refused: host ${host} is not allowed`);
  const forbidden = forbiddenReason(method, pathname);
  if (forbidden)
    throw new Error(`probe refused: ${method} ${pathname} is forbidden (${forbidden})`);
  if (method === 'GET') return;
  if (method !== 'POST') throw new Error(`probe refused: method ${method} is never sent`);
  const rule = DRY_RUN_POSTS.find((entry) => entry.host === host && entry.pattern.test(pathname));
  if (!rule)
    throw new Error(`probe refused: POST ${pathname} is not one of the three dry-run routes`);
  if (body?.[rule.flag] !== true) {
    throw new Error(`probe refused: POST ${pathname} must carry ${rule.flag}: true`);
  }
}

/**
 * Build the URL that will be fetched and check that URL, not the text it was built from.
 *
 * `new URL` changes some paths: it reads a backslash as a slash, it resolves "." and ".."
 * segments, and a path that does not start with a slash becomes part of the host name. A
 * check of the path text alone would then pass a request that goes to another route or to
 * another host with the key. So the URL is built first. The request is refused unless the
 * URL has the allowed host and its path is the path that was asked for, and the method
 * and route rules are applied to the path of the URL itself.
 */
function checkedUrl(method: string, host: string, pathname: string, body: Json | undefined): URL {
  if (host !== PLATFORM && host !== FLASH)
    throw new Error(`probe refused: host ${host} is not allowed`);
  if (!pathname.startsWith('/')) throw new Error('probe refused: the path must start with "/"');
  if (pathname.includes('\\'))
    throw new Error('probe refused: the path must not contain a backslash');
  let url: URL;
  try {
    url = new URL(host + pathname);
  } catch {
    throw new Error('probe refused: the host and path do not form a URL');
  }
  if (url.origin !== host || url.username !== '' || url.password !== '')
    throw new Error(`probe refused: the URL would go to ${url.host} and not to ${host}`);
  const asked = pathname.split(/[?#]/)[0];
  if (url.pathname !== asked) {
    throw new Error(
      `probe refused: the path is not in normal form. It would be sent as ${url.pathname}. ` +
        'Write the path without "." or ".." segments and encode every id.',
    );
  }
  assertSafe(method, host, url.pathname, body);
  return url;
}

async function send(
  name: string,
  method: 'GET' | 'POST',
  host: string,
  pathname: string,
  options: {
    query?: Record<string, string>;
    body?: Json;
    auth?: 'key' | 'none' | 'invalid';
    note?: string;
    timeoutMs?: number;
    privateContent?: boolean;
  } = {},
): Promise<Captured> {
  const url = checkedUrl(method, host, pathname, options.body);
  for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);

  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'freesolo-mcp-probe/0.1 (unofficial)',
  };
  const auth = options.auth ?? 'key';
  if (auth === 'key') headers.authorization = `Bearer ${key}`;
  if (auth === 'invalid')
    headers.authorization = 'Bearer fslo_invalid_key_for_error_shape_probe_0000';
  if (options.body) headers['content-type'] = 'application/json';

  const started = Date.now();
  let entry: Captured;
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 45_000),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      // keep text
    }
    const kept: Record<string, string> = {};
    response.headers.forEach((value, headerName) => {
      if (KEPT_HEADERS.test(headerName)) kept[headerName] = value;
    });
    entry = {
      name,
      method,
      host,
      path: pathname,
      query: options.query,
      body: options.body,
      status: response.status,
      durationMs: Date.now() - started,
      headers: kept,
      response: parsed,
      note: options.note,
      privateContent: options.privateContent,
    };
  } catch (error) {
    entry = {
      name,
      method,
      host,
      path: pathname,
      query: options.query,
      body: options.body,
      status: 'network-error',
      durationMs: Date.now() - started,
      headers: {},
      response: {
        error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
      },
      note: options.note,
      privateContent: options.privateContent,
    };
  }
  captured.push(entry);
  const shape = describeShape(entry.response);
  console.log(
    `${String(entry.status).padEnd(13)} ${method.padEnd(4)} ${new URL(host).host}${pathname}  ${shape}`,
  );
  // Stay well under any rate limit.
  await new Promise((resolve) => setTimeout(resolve, 250));
  return entry;
}

/** Top-level shape only. Never prints values. */
function describeShape(value: unknown): string {
  if (Array.isArray(value))
    return `array(${value.length})${
      value[0] && typeof value[0] === 'object'
        ? ` of {${Object.keys(value[0] as Json)
            .slice(0, 12)
            .join(',')}}`
        : ''
    }`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value as Json)
      .slice(0, 16)
      .join(',')}}`;
  if (typeof value === 'string') return `text(${value.length})`;
  return String(value);
}

const ok = (entry: Captured) =>
  typeof entry.status === 'number' && entry.status >= 200 && entry.status < 300;
const obj = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown, ...keys: string[]): Json[] => {
  if (Array.isArray(value)) return value as Json[];
  for (const k of keys) {
    const inner = obj(value)[k];
    if (Array.isArray(inner)) return inner as Json[];
  }
  return [];
};
const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;
const enc = encodeURIComponent;

function skip(name: string, reason: string): void {
  skipped.push({ name, reason });
  console.log(`${'skipped'.padEnd(13)} ${name}: ${reason}`);
}

/** Keep fixtures small: long arrays keep their first items, long strings their first characters. */
function shrink(value: unknown, depth = 0): unknown {
  if (typeof value === 'string')
    return value.length > 1500
      ? `${value.slice(0, 1500)}…[fixture cut ${value.length - 1500} chars]`
      : value;
  if (Array.isArray(value)) {
    const max = depth === 0 ? 8 : 6;
    const kept = value.slice(0, max).map((item) => shrink(item, depth + 1));
    if (value.length > max) kept.push(`…[fixture cut ${value.length - max} more items]`);
    return kept;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Json).map(([k, v]) => [k, shrink(v, depth + 1)]),
    );
  }
  return value;
}

/** Replace free text with a placeholder that keeps only its length. Short strings (ids, states, model names) stay. */
function placeholders(value: unknown): unknown {
  if (typeof value === 'string') return value.length > 60 ? `[text, ${value.length} chars]` : value;
  if (Array.isArray(value)) return value.map(placeholders);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Json).map(([k, v]) => [k, placeholders(v)]));
  }
  return value;
}

/** Words too common to treat as an account name. Replacing them would mangle every fixture. */
const GENERIC_WORDS = new Set([
  'default',
  'personal',
  'user',
  'users',
  'admin',
  'owner',
  'member',
  'flash',
  'freesolo',
  'example',
  'training',
  'agent',
  'test',
  'demo',
  'main',
  'none',
  'null',
  'true',
  'false',
  'model',
  'models',
  'project',
  'projects',
  'name',
  'train',
  'manual',
  'custom',
  'free',
  'team',
  'org',
  'api',
  'key',
  'data',
  'dataset',
  'environment',
]);

async function main(): Promise<void> {
  if (!key) {
    console.error(
      'FREESOLO_API_KEY is not set. Create a key at gym.freesolo.co under Settings > API keys and export it.',
    );
    process.exit(2);
  }
  console.log(
    'Phase 0 probe. GET requests and three dry runs only. Nothing here can start a job or spend credits.\n',
  );

  // ---- Flash control plane ----
  await send('flash-health', 'GET', FLASH, '/v1/health', { auth: 'none' });
  const me = await send('flash-me', 'GET', FLASH, '/v1/me');
  await send('flash-models', 'GET', FLASH, '/v1/models');
  const envs = await send('flash-envs', 'GET', FLASH, '/v1/envs');
  const runs = await send('flash-runs', 'GET', FLASH, '/v1/runs', { privateContent: true });
  const deployments = await send('flash-deployments', 'GET', FLASH, '/v1/deployments');

  // ---- Platform backend ----
  const verify = await send('platform-auth-verify', 'GET', PLATFORM, '/api/auth/verify');
  const creditsBefore = await send('platform-credits', 'GET', PLATFORM, '/api/billing/credits');
  const projects = await send('platform-projects', 'GET', PLATFORM, '/api/projects');
  await send('platform-researcher-models', 'GET', PLATFORM, '/api/training/researcher-models');
  const jobsBefore = await send('platform-jobs', 'GET', PLATFORM, '/api/training/jobs', {
    query: { limit: '20' },
    privateContent: true,
  });
  const traceProjects = await send(
    'platform-trace-projects',
    'GET',
    PLATFORM,
    '/api/traces/projects',
  );

  const projectRows = list(projects.response, 'projects');
  const firstProject = projectRows[0];
  const projectId = str(firstProject?.id) ?? str(firstProject?.projectId);
  const agentProject = projectRows.find((p) => {
    const mode = str(p.train_mode) ?? str(p.trainMode) ?? str(p.mode);
    return mode === 'agent';
  });
  const agentProjectId = str(agentProject?.id) ?? str(agentProject?.projectId) ?? projectId;

  if (projectId) {
    await send('platform-project', 'GET', PLATFORM, `/api/projects/${enc(projectId)}`);
    await send('platform-jobs-by-project', 'GET', PLATFORM, '/api/training/jobs', {
      query: { limit: '5', projectId },
      privateContent: true,
    });
  } else {
    skip('platform-project', 'the key sees no projects');
  }

  // ---- Jobs: the demo job, then any real job ----
  const demoJob = await send(
    'platform-job-demo',
    'GET',
    PLATFORM,
    `/api/training/jobs/${DEMO_JOB_ID}`,
    {
      note: 'U3: is the dashboard demo job readable through the API?',
    },
  );
  const jobRows = list(jobsBefore.response, 'jobs');
  const realJob = jobRows[0];
  const jobForDetail = ok(demoJob) ? obj(obj(demoJob.response).job ?? demoJob.response) : realJob;
  const jobId = str(jobForDetail?.jobId) ?? str(jobForDetail?.id);
  const jobProjectId = str(jobForDetail?.projectId);
  const jobTaskId = str(jobForDetail?.trainingTaskId);

  // The demo job is public sample data. Any other job is the account's own, so its text is dropped.
  const ownJob = jobId !== DEMO_JOB_ID;
  if (jobId && jobProjectId && jobTaskId) {
    if (ownJob)
      await send('platform-job', 'GET', PLATFORM, `/api/training/jobs/${enc(jobId)}`, {
        privateContent: true,
      });
    await send('platform-job-page', 'GET', PLATFORM, `/api/training/jobs/${enc(jobId)}/page`, {
      query: {
        projectId: jobProjectId,
        trainingTaskId: jobTaskId,
        limit: '1',
        activityLimit: '40',
      },
      privateContent: ownJob,
    });
    await send(
      'platform-job-messages',
      'GET',
      PLATFORM,
      `/api/training/jobs/${enc(jobId)}/messages`,
      {
        query: { projectId: jobProjectId, trainingTaskId: jobTaskId },
        note: 'U2: how is a pending agent question represented?',
        privateContent: ownJob,
      },
    );
    await send(
      'platform-job-deployment',
      'GET',
      PLATFORM,
      `/api/training/jobs/${enc(jobId)}/deploy`,
    );
    await send(
      'platform-job-deploy-dry-run',
      'POST',
      PLATFORM,
      `/api/training/jobs/${enc(jobId)}/deploy`,
      {
        body: { dryRun: true },
        note: 'Dry run. Checks the checkpoint without deploying.',
      },
    );
  } else {
    skip(
      'platform-job-page',
      'no readable job (the demo job was not readable and the account has no jobs)',
    );
    skip('platform-job-messages', 'no readable job');
    skip('platform-job-deployment', 'no readable job');
    skip('platform-job-deploy-dry-run', 'no readable job');
  }

  // ---- Job start dry run ----
  if (agentProjectId) {
    const prompt =
      'Dry-run price check from the freesolo-mcp Phase 0 probe. Classify a customer support message into one of: billing, bug, how-to, other.';
    await send('platform-job-quote-dry-run', 'POST', PLATFORM, '/api/training/jobs', {
      body: { action: 'training', projectId: agentProjectId, prompt, dryRun: true },
      note: 'Dry run. Prices and validates. Queues nothing, charges nothing, does not use the free run.',
    });
    await send('platform-job-quote-dry-run-27b', 'POST', PLATFORM, '/api/training/jobs', {
      body: {
        action: 'training',
        projectId: agentProjectId,
        prompt,
        baseModel: 'Qwen/Qwen3.8-27B',
        dryRun: true,
      },
      note: 'Dry run on the larger model, to read the second price tier.',
    });
    await send('platform-job-quote-validation-error', 'POST', PLATFORM, '/api/training/jobs', {
      body: { action: 'training', projectId: agentProjectId, prompt: 'too short', dryRun: true },
      note: 'Dry run with a prompt under 20 characters, to capture the 422 shape.',
    });
  } else {
    skip('platform-job-quote-dry-run', 'the key sees no project to quote against');
  }

  // ---- Traces ----
  const traceProjectId = str(list(traceProjects.response, 'projects')[0]?.id) ?? projectId;
  if (traceProjectId) {
    for (const format of ['records', 'prompts', 'raw'] as const) {
      await send(`platform-traces-export-${format}`, 'GET', PLATFORM, '/api/traces/export', {
        query: { project_id: traceProjectId, limit: '3', format },
        timeoutMs: 120_000,
        privateContent: true,
      });
    }
  } else {
    skip('platform-traces-export', 'no project to export from');
  }

  // ---- Flash: runs, environments ----
  const runRows = list(runs.response, 'runs');
  const firstRun = runRows[0];
  const runId = str(firstRun?.run_id) ?? str(firstRun?.id) ?? str(firstRun?.runId);
  if (runId) {
    await send('flash-run', 'GET', FLASH, `/v1/runs/${enc(runId)}`, { privateContent: true });
    await send('flash-run-logs', 'GET', FLASH, `/v1/runs/${enc(runId)}/logs`, {
      query: { offset: '0' },
      privateContent: true,
    });
    const checkpoints = await send(
      'flash-run-checkpoints',
      'GET',
      FLASH,
      `/v1/runs/${enc(runId)}/checkpoints`,
    );
    const firstCheckpoint = list(checkpoints.response, 'checkpoints')[0];
    const step = firstCheckpoint?.step;
    const checkpointId =
      str(firstCheckpoint?.checkpoint_id) ??
      (typeof step === 'number' ? `${runId}/step-${step}` : `${runId}/final`);
    await send('flash-run-deployment', 'GET', FLASH, `/v1/runs/${enc(runId)}/deploy`, {
      query: { checkpoint_id: checkpointId },
    });
    await send('flash-run-deploy-dry-run', 'POST', FLASH, `/v1/runs/${enc(runId)}/deploy`, {
      body: { dry_run: true, checkpoint_id: checkpointId },
      note: 'Dry run. Previews the deploy without deploying.',
    });
  } else {
    skip('flash-run', 'the key sees no manual runs');
    skip('flash-run-logs', 'the key sees no manual runs');
    skip('flash-run-checkpoints', 'the key sees no manual runs');
    skip('flash-run-deployment', 'the key sees no manual runs');
    skip('flash-run-deploy-dry-run', 'the key sees no manual runs');
  }

  const envRows = list(envs.response, 'envs', 'environments');
  const firstEnv = envRows[0];
  const envId =
    str(firstEnv?.id) ?? str(firstEnv?.env_id) ?? str(firstEnv?.slug) ?? str(firstEnv?.name);
  for (const [label, id] of [
    ['own', envId],
    ['demo', DEMO_ENV_ID],
  ] as const) {
    if (!id) {
      skip(`flash-env-files-${label}`, 'the key sees no published environments');
      continue;
    }
    const listing = await send(
      `flash-env-files-${label}`,
      'GET',
      FLASH,
      `/v1/env-files/${enc(id)}`,
      {
        note: 'env_id sent percent-encoded',
      },
    );
    if (!ok(listing) && id.includes('/')) {
      await send(
        `flash-env-files-${label}-raw-slashes`,
        'GET',
        FLASH,
        `/v1/env-files/${id.split('/').map(enc).join('/')}`,
        {
          note: 'env_id sent with raw slashes',
        },
      );
    }
    if (ok(listing)) {
      await send(`flash-env-file-${label}`, 'GET', FLASH, `/v1/env-files/${enc(id)}`, {
        query: { file: 'environment.py' },
        privateContent: label === 'own',
      });
    }
  }

  // ---- Error shapes (reads only) ----
  await send('error-platform-job-404', 'GET', PLATFORM, `/api/training/jobs/${MISSING_UUID}`, {
    note: 'unknown job id',
  });
  await send('error-platform-project-404', 'GET', PLATFORM, `/api/projects/${MISSING_UUID}`, {
    note: 'unknown project id',
  });
  await send('error-platform-project-422', 'GET', PLATFORM, '/api/projects/not-a-uuid', {
    note: 'malformed project id',
  });
  await send('error-flash-run-404', 'GET', FLASH, `/v1/runs/${MISSING_RUN_ID}`, {
    note: 'unknown run id',
  });
  await send('error-flash-run-logs-404', 'GET', FLASH, `/v1/runs/${MISSING_RUN_ID}/logs`, {
    note: 'unknown run id',
  });
  await send('error-flash-run-deployment-404', 'GET', FLASH, `/v1/runs/${MISSING_RUN_ID}/deploy`, {
    query: { checkpoint_id: `${MISSING_RUN_ID}/final` },
    note: 'unknown run id',
  });
  await send('error-platform-no-key', 'GET', PLATFORM, '/api/auth/verify', {
    auth: 'none',
    note: 'no Authorization header',
  });
  await send('error-platform-bad-key', 'GET', PLATFORM, '/api/auth/verify', {
    auth: 'invalid',
    note: 'invalid key',
  });
  await send('error-flash-no-key', 'GET', FLASH, '/v1/me', {
    auth: 'none',
    note: 'no Authorization header',
  });
  await send('error-flash-bad-key', 'GET', FLASH, '/v1/me', {
    auth: 'invalid',
    note: 'invalid key',
  });

  // ---- Prove the dry runs changed nothing ----
  const creditsAfter = await send(
    'platform-credits-after',
    'GET',
    PLATFORM,
    '/api/billing/credits',
  );
  const jobsAfter = await send('platform-jobs-after', 'GET', PLATFORM, '/api/training/jobs', {
    query: { limit: '20' },
    privateContent: true,
  });
  const deploymentsAfter = await send('flash-deployments-after', 'GET', FLASH, '/v1/deployments');

  const balanceBefore = obj(creditsBefore.response).balanceCents;
  const balanceAfter = obj(creditsAfter.response).balanceCents;
  const freeBefore = obj(creditsBefore.response).freeRunAvailable;
  const freeAfter = obj(creditsAfter.response).freeRunAvailable;
  const jobCountBefore = list(jobsBefore.response, 'jobs').length;
  const jobCountAfter = list(jobsAfter.response, 'jobs').length;
  const deployCountBefore = list(deployments.response, 'deployments').length;
  const deployCountAfter = list(deploymentsAfter.response, 'deployments').length;
  const unchanged =
    balanceBefore === balanceAfter &&
    freeBefore === freeAfter &&
    jobCountBefore === jobCountAfter &&
    deployCountBefore === deployCountAfter;

  // ---- Scrub and write ----
  const scrubber = new Scrubber();
  const identityKey = /(name|slug|email|login|handle|display|username|org$|organization$)/i;
  const idKey = /(_id|Id|_prefix|Prefix)$/;
  let idCount = 0;
  const registerIdentity = (value: unknown, keyName = '', depth = 0): void => {
    if (depth > 6) return;
    if (typeof value === 'string') {
      if (idKey.test(keyName) && !/^[0-9a-f-]{36}$/i.test(value) && value.length >= 6) {
        idCount += 1;
        scrubber.addIdentity(value, `scrubbed-id-${idCount}`);
        return;
      }
      if (!identityKey.test(keyName)) return;
      if (/^[0-9a-f-]{36}$/i.test(value) || value.includes('@')) return;
      if (value.trim().length < 4 || GENERIC_WORDS.has(value.trim().toLowerCase())) return;
      const slugLike = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value);
      scrubber.addIdentity(value, slugLike ? 'example-org' : 'Example Org');
    } else if (Array.isArray(value)) {
      for (const item of value) registerIdentity(item, keyName, depth + 1);
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Json)) registerIdentity(v, k, depth + 1);
    }
  };
  registerIdentity(me.response);
  registerIdentity(verify.response);

  // Project and environment names are the account's own. Give each a numbered stand-in.
  const named = (value: string | undefined, replacement: string): void => {
    if (!value || value.trim().length < 4 || GENERIC_WORDS.has(value.trim().toLowerCase())) return;
    scrubber.addIdentity(value, replacement);
  };
  [...projectRows, ...list(traceProjects.response, 'projects')].forEach((row, i) => {
    named(str(row.name), `example-project-${i + 1}`);
    named(str(row.description), 'Example project description.');
    named(str(row.slug), `example-project-${i + 1}`);
  });
  envRows.forEach((row, i) => {
    const id = str(row.id) ?? str(row.env_id) ?? str(row.slug) ?? '';
    if (id === DEMO_ENV_ID) return;
    id.split('/').forEach((part, j) => {
      named(part, `example-env-${i + 1}-part-${j + 1}`);
    });
    named(str(row.name), `example-env-${i + 1}`);
  });
  for (const extra of (process.env.PROBE_SCRUB_EXTRA ?? '').split(',')) {
    if (extra.trim()) scrubber.addIdentity(extra.trim(), 'example');
  }

  await mkdir(FIXTURES_DIR, { recursive: true });
  for (const file of await readdir(FIXTURES_DIR)) {
    if (file.endsWith('.json')) await rm(path.join(FIXTURES_DIR, file));
  }

  const index: Json[] = [];
  const problems: string[] = [];
  for (const entry of captured) {
    const fixture = scrubber.value({
      name: entry.name,
      request: {
        method: entry.method,
        host: new URL(entry.host).host,
        path: entry.path,
        ...(entry.query && { query: entry.query }),
        ...(entry.body && { body: entry.body }),
      },
      status: entry.status,
      headers: entry.headers,
      ...(entry.note && { note: entry.note }),
      response: shrink(entry.privateContent ? placeholders(entry.response) : entry.response),
    });
    const text = `${JSON.stringify(fixture, null, 2)}\n`;
    const found = auditScrubbed(text);
    if (found.length) {
      problems.push(`${entry.name}: ${found.join(', ')}`);
      continue;
    }
    await writeFile(path.join(FIXTURES_DIR, `${entry.name}.json`), text, 'utf8');
    index.push({
      name: entry.name,
      method: entry.method,
      path: scrubber.text(entry.path),
      status: entry.status,
      durationMs: entry.durationMs,
    });
  }

  await writeFile(
    path.join(FIXTURES_DIR, '_index.json'),
    `${JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        note: 'Captured by scripts/phase0-probe.ts. Ids, emails, org names and key-like strings are scrubbed. Long arrays and strings are cut.',
        dryRunsChangedNothing: unchanged,
        before: {
          balanceCents: balanceBefore ?? null,
          freeRunAvailable: freeBefore ?? null,
          jobs: jobCountBefore,
          deployments: deployCountBefore,
        },
        after: {
          balanceCents: balanceAfter ?? null,
          freeRunAvailable: freeAfter ?? null,
          jobs: jobCountAfter,
          deployments: deployCountAfter,
        },
        calls: index,
        skipped,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  console.log(
    `\n${index.length} fixtures written to docs/api/fixtures/. ${skipped.length} probes skipped.`,
  );
  console.log(`Scrubbed: ${JSON.stringify(scrubber.stats)}`);
  console.log(
    `State check: balance ${String(balanceBefore)} -> ${String(balanceAfter)} cents, free run ${String(freeBefore)} -> ${String(freeAfter)}, jobs ${jobCountBefore} -> ${jobCountAfter}, deployments ${deployCountBefore} -> ${deployCountAfter}. ${unchanged ? 'Nothing changed.' : 'SOMETHING CHANGED. Investigate before doing anything else.'}`,
  );
  if (problems.length) {
    console.error(`\nNot written because the scrub audit failed:\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
  }
  if (!unchanged) process.exitCode = 3;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'probe failed');
  process.exit(1);
});
