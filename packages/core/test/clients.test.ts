/**
 * The three API clients over a fake fetch: what each method sends, and how each reads
 * the answer. Nothing here reaches a real host.
 */

import { describe, expect, it } from 'vitest';
import { HttpClient } from '../src/client/http.js';
import type { StartJobParams } from '../src/client/platform.js';
import type { ToolContext } from '../src/context.js';
import { FreesoloError } from '../src/errors.js';
import { authorizePaidStart, PaidStartAuthorization } from '../src/guardrails/paid.js';
import {
  FLASH,
  fixtureBody,
  JOB_ID,
  type MockCall,
  type MockFetch,
  type MockHandler,
  makeContext,
  NOW,
  PLATFORM,
  PROJECT_ID,
  SERVE,
  TASK_ID,
  TEST_KEY,
} from './helpers.js';

const SCOPE = { projectId: PROJECT_ID, trainingTaskId: TASK_ID };
const RUN_ID = 'run_0123456789abcdef';
const CHECKPOINT_ID = `${RUN_ID}/final`;
const ENV_ID = 'example-org/support-env';
const ENV_PATH = '/v1/env-files/example-org%2Fsupport-env';
const TRACE_IDS = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
const PROMPT = 'Classify a customer support message into one of: billing, bug, how-to, other.';
const HASH = 'c'.repeat(64);

const MINIMAL: StartJobParams = { projectId: PROJECT_ID, prompt: PROMPT };
const FULL: StartJobParams = {
  projectId: PROJECT_ID,
  prompt: PROMPT,
  name: 'support-classifier',
  sourceRepoUrl: 'https://github.com/example/support-bot',
  environmentSlug: 'example-org/support-env',
  baseModel: 'Qwen/Qwen3.5-9B',
  thinking: true,
  researcherModel: 'gpt-6.3-astra',
  includeTraces: true,
  datasetUploads: [
    { name: 'train.jsonl', path: 'org/project/uuid-train.jsonl', size: 1234 },
    { name: 'eval.jsonl', path: 'org/project/uuid-eval.jsonl', size: 56 },
  ],
};
/** FULL as it must appear in a request body, before the dryRun flag. */
const FULL_BODY = { action: 'training', ...FULL };
const MINIMAL_BODY = { action: 'training', projectId: PROJECT_ID, prompt: PROMPT };

const CHAT_MESSAGES = [
  { role: 'system', content: 'You are a support agent.' },
  { role: 'user', content: 'Where is my order?' },
];

const quoteReply = (): MockHandler => ({ json: fixtureBody('platform-job-quote-dry-run') });

/**
 * A real authorization, made the only way one can be made. It is for exactly `request`.
 * Left out, the authorization holds no request, like the first price check before uploads.
 */
function authorize(request?: StartJobParams): PaidStartAuthorization {
  return authorizePaidStart({
    quoted: {
      v: 1,
      paramsHash: HASH,
      priceCents: 7500,
      freeRun: false,
      exp: Math.floor(NOW / 1000) + 600,
    },
    paramsHash: HASH,
    freshPriceCents: 7500,
    freshFreeRun: false,
    maxJobCents: 10_000,
    raiseCapHint: 'Raise the cap.',
    request,
  });
}

function queryOf(call: MockCall): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(call.url.searchParams.keys())) {
    const values = call.url.searchParams.getAll(key);
    out[key] = values.length === 1 ? (values[0] as string) : values;
  }
  return out;
}

function onlyCall(mock: MockFetch): MockCall {
  expect(mock.calls).toHaveLength(1);
  return mock.calls[0] as MockCall;
}

/** Run `fn` and return the FreesoloError it rejects with. */
async function failureOf(fn: () => Promise<unknown>): Promise<FreesoloError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof FreesoloError) return error;
    throw error;
  }
  throw new Error('Expected the call to fail, but it passed.');
}

interface RequestCase {
  name: string;
  run: (ctx: ToolContext) => Promise<unknown>;
  method: 'GET' | 'POST' | 'DELETE';
  base: string;
  path: string;
  query?: Record<string, string | string[]>;
  body?: unknown;
  reply?: MockHandler;
  /** False only for the public health route. */
  auth?: boolean;
}

/** One request, to exactly this method, host, path, query and JSON body. */
async function expectRequest(c: RequestCase): Promise<void> {
  const key = `${c.method} ${c.base}${c.path}`;
  const { ctx, mock } = makeContext({ [key]: c.reply ?? { json: { ok: true } } });
  await c.run(ctx);

  expect(mock.calls.map((call) => call.key)).toEqual([key]);
  const call = onlyCall(mock);
  expect(call.method).toBe(c.method);
  expect(call.url.origin).toBe(c.base);
  expect(call.url.pathname).toBe(c.path);
  expect(queryOf(call)).toEqual(c.query ?? {});

  if (c.body === undefined) {
    expect(call.body).toBeUndefined();
    expect(call.headers.get('content-type')).toBeNull();
  } else {
    expect(call.body).toStrictEqual(c.body);
    expect(call.headers.get('content-type')).toBe('application/json');
  }

  // The key goes in the Authorization header and nowhere else.
  expect(call.headers.get('authorization')).toBe(c.auth === false ? null : `Bearer ${TEST_KEY}`);
  expect(call.url.href).not.toContain(TEST_KEY);
  expect(JSON.stringify(call.body ?? null)).not.toContain(TEST_KEY);
  // These headers only work for Freesolo's own internal key, so they are never sent.
  expect(call.headers.get('x-freesolo-org-id')).toBeNull();
  expect(call.headers.get('x-freesolo-project-id')).toBeNull();
}

const jobPath = (suffix = '') => `/api/training/jobs/${JOB_ID}${suffix}`;
const runPath = (suffix = '') => `/v1/runs/${RUN_ID}${suffix}`;

const PLATFORM_CASES: RequestCase[] = [
  {
    name: 'verifyAuth',
    run: (ctx) => ctx.platform.verifyAuth(),
    method: 'GET',
    base: PLATFORM,
    path: '/api/auth/verify',
  },
  {
    name: 'getCredits',
    run: (ctx) => ctx.platform.getCredits(),
    method: 'GET',
    base: PLATFORM,
    path: '/api/billing/credits',
  },
  {
    name: 'listProjects',
    run: (ctx) => ctx.platform.listProjects(),
    method: 'GET',
    base: PLATFORM,
    path: '/api/projects',
  },
  {
    name: 'createProject with a name only',
    run: (ctx) => ctx.platform.createProject({ name: 'support-bot' }),
    method: 'POST',
    base: PLATFORM,
    path: '/api/projects',
    body: { name: 'support-bot' },
  },
  {
    name: 'createProject with every field',
    run: (ctx) =>
      ctx.platform.createProject({
        name: 'support-bot',
        description: 'Answers support tickets',
        trainMode: 'agent',
      }),
    method: 'POST',
    base: PLATFORM,
    path: '/api/projects',
    body: { name: 'support-bot', description: 'Answers support tickets', trainMode: 'agent' },
  },
  {
    name: 'getProject',
    run: (ctx) => ctx.platform.getProject(PROJECT_ID),
    method: 'GET',
    base: PLATFORM,
    path: `/api/projects/${PROJECT_ID}`,
  },
  {
    name: 'listResearcherModels',
    run: (ctx) => ctx.platform.listResearcherModels(),
    method: 'GET',
    base: PLATFORM,
    path: '/api/training/researcher-models',
  },
  {
    name: 'quoteJob with no optional field',
    run: (ctx) => ctx.platform.quoteJob(MINIMAL),
    method: 'POST',
    base: PLATFORM,
    path: '/api/training/jobs',
    body: { ...MINIMAL_BODY, dryRun: true },
    reply: quoteReply(),
  },
  {
    name: 'quoteJob with every optional field',
    run: (ctx) => ctx.platform.quoteJob(FULL),
    method: 'POST',
    base: PLATFORM,
    path: '/api/training/jobs',
    body: { ...FULL_BODY, dryRun: true },
    reply: quoteReply(),
  },
  {
    name: 'startPaidJob with no optional field',
    run: (ctx) => ctx.platform.startPaidJob(authorize(MINIMAL)),
    method: 'POST',
    base: PLATFORM,
    path: '/api/training/jobs',
    body: { ...MINIMAL_BODY, dryRun: false },
    reply: { json: { ok: true, job: { jobId: JOB_ID } } },
  },
  {
    name: 'startPaidJob with every optional field',
    run: (ctx) => ctx.platform.startPaidJob(authorize(FULL)),
    method: 'POST',
    base: PLATFORM,
    path: '/api/training/jobs',
    body: { ...FULL_BODY, dryRun: false },
    reply: { json: { ok: true, job: { jobId: JOB_ID } } },
  },
  {
    name: 'listJobs with no filter',
    run: (ctx) => ctx.platform.listJobs(),
    method: 'GET',
    base: PLATFORM,
    path: '/api/training/jobs',
  },
  {
    name: 'listJobs with every filter',
    run: (ctx) => ctx.platform.listJobs({ limit: 5, ...SCOPE }),
    method: 'GET',
    base: PLATFORM,
    path: '/api/training/jobs',
    query: { limit: '5', projectId: PROJECT_ID, trainingTaskId: TASK_ID },
  },
  {
    name: 'getJob',
    run: (ctx) => ctx.platform.getJob(JOB_ID),
    method: 'GET',
    base: PLATFORM,
    path: jobPath(),
  },
  {
    name: 'getJobPage',
    run: (ctx) => ctx.platform.getJobPage(JOB_ID, SCOPE, 40),
    method: 'GET',
    base: PLATFORM,
    path: jobPath('/page'),
    query: { projectId: PROJECT_ID, trainingTaskId: TASK_ID, limit: '1', activityLimit: '40' },
  },
  {
    name: 'listJobMessages',
    run: (ctx) => ctx.platform.listJobMessages(JOB_ID, SCOPE),
    method: 'GET',
    base: PLATFORM,
    path: jobPath('/messages'),
    query: { projectId: PROJECT_ID, trainingTaskId: TASK_ID },
  },
  {
    name: 'sendJobMessage',
    run: (ctx) => ctx.platform.sendJobMessage(JOB_ID, SCOPE, 'Please always ask first.'),
    method: 'POST',
    base: PLATFORM,
    path: jobPath('/messages'),
    body: { projectId: PROJECT_ID, trainingTaskId: TASK_ID, content: 'Please always ask first.' },
  },
  {
    name: 'stopJob',
    run: (ctx) => ctx.platform.stopJob(JOB_ID, SCOPE),
    method: 'POST',
    base: PLATFORM,
    path: jobPath('/stop'),
    body: { projectId: PROJECT_ID, trainingTaskId: TASK_ID },
  },
  {
    name: 'resumeJob without a message',
    run: (ctx) => ctx.platform.resumeJob(JOB_ID, SCOPE),
    method: 'POST',
    base: PLATFORM,
    path: jobPath('/resume'),
    body: { projectId: PROJECT_ID, trainingTaskId: TASK_ID },
  },
  {
    name: 'resumeJob with a message',
    run: (ctx) => ctx.platform.resumeJob(JOB_ID, SCOPE, 'Try a larger eval set.'),
    method: 'POST',
    base: PLATFORM,
    path: jobPath('/resume'),
    body: { projectId: PROJECT_ID, trainingTaskId: TASK_ID, message: 'Try a larger eval set.' },
  },
  {
    name: 'deployJob as a dry run',
    run: (ctx) => ctx.platform.deployJob(JOB_ID, { dryRun: true }),
    method: 'POST',
    base: PLATFORM,
    path: jobPath('/deploy'),
    body: { dryRun: true },
  },
  {
    name: 'deployJob for real',
    run: (ctx) => ctx.platform.deployJob(JOB_ID, { dryRun: false }),
    method: 'POST',
    base: PLATFORM,
    path: jobPath('/deploy'),
    body: { dryRun: false },
  },
  {
    name: 'getJobDeployment',
    run: (ctx) => ctx.platform.getJobDeployment(JOB_ID),
    method: 'GET',
    base: PLATFORM,
    path: jobPath('/deploy'),
  },
  {
    name: 'mintUploadUrl',
    run: (ctx) =>
      ctx.platform.mintUploadUrl({ projectId: PROJECT_ID, fileName: 'train.jsonl', size: 1234 }),
    method: 'POST',
    base: PLATFORM,
    path: '/api/training/datasets/upload-url',
    body: { projectId: PROJECT_ID, fileName: 'train.jsonl', size: 1234 },
    reply: {
      json: {
        uploadUrl: 'https://uploads.example.test/signed',
        path: 'org/project/uuid-train.jsonl',
      },
    },
  },
  {
    name: 'listTraceProjects',
    run: (ctx) => ctx.platform.listTraceProjects(),
    method: 'GET',
    base: PLATFORM,
    path: '/api/traces/projects',
  },
  {
    name: 'exportTraces without trace ids',
    run: (ctx) =>
      ctx.platform.exportTraces({ projectId: PROJECT_ID, limit: 25, format: 'records' }),
    method: 'GET',
    base: PLATFORM,
    path: '/api/traces/export',
    query: { project_id: PROJECT_ID, limit: '25', format: 'records' },
  },
  {
    name: 'exportTraces with trace ids',
    run: (ctx) =>
      ctx.platform.exportTraces({
        projectId: PROJECT_ID,
        limit: 2,
        format: 'raw',
        traceIds: TRACE_IDS,
      }),
    method: 'GET',
    base: PLATFORM,
    path: '/api/traces/export',
    query: { project_id: PROJECT_ID, limit: '2', format: 'raw', trace_id: TRACE_IDS },
  },
];

const FLASH_CASES: RequestCase[] = [
  {
    name: 'health',
    run: (ctx) => ctx.flash.health(),
    method: 'GET',
    base: FLASH,
    path: '/v1/health',
    auth: false,
  },
  { name: 'me', run: (ctx) => ctx.flash.me(), method: 'GET', base: FLASH, path: '/v1/me' },
  {
    name: 'listModels',
    run: (ctx) => ctx.flash.listModels(),
    method: 'GET',
    base: FLASH,
    path: '/v1/models',
  },
  {
    name: 'listEnvironments',
    run: (ctx) => ctx.flash.listEnvironments(),
    method: 'GET',
    base: FLASH,
    path: '/v1/envs',
  },
  {
    name: 'listEnvironmentFiles',
    run: (ctx) => ctx.flash.listEnvironmentFiles(ENV_ID),
    method: 'GET',
    base: FLASH,
    path: ENV_PATH,
  },
  {
    name: 'getEnvironmentFile',
    run: (ctx) => ctx.flash.getEnvironmentFile(ENV_ID, 'src/env.py'),
    method: 'GET',
    base: FLASH,
    path: ENV_PATH,
    query: { file: 'src/env.py' },
    reply: { text: 'print("hello")\n' },
  },
  {
    name: 'listRuns',
    run: (ctx) => ctx.flash.listRuns(),
    method: 'GET',
    base: FLASH,
    path: '/v1/runs',
  },
  {
    name: 'getRun',
    run: (ctx) => ctx.flash.getRun(RUN_ID),
    method: 'GET',
    base: FLASH,
    path: runPath(),
  },
  {
    name: 'getRunLogs from the start',
    run: (ctx) => ctx.flash.getRunLogs(RUN_ID),
    method: 'GET',
    base: FLASH,
    path: runPath('/logs'),
  },
  {
    name: 'getRunLogs from an offset',
    run: (ctx) => ctx.flash.getRunLogs(RUN_ID, 4096),
    method: 'GET',
    base: FLASH,
    path: runPath('/logs'),
    query: { offset: '4096' },
  },
  {
    name: 'getRunLogs without the rotated older log',
    run: (ctx) => ctx.flash.getRunLogs(RUN_ID, 0, { archives: false }),
    method: 'GET',
    base: FLASH,
    path: runPath('/logs'),
    query: { offset: '0', archives: 'false' },
  },
  {
    name: 'listRunCheckpoints',
    run: (ctx) => ctx.flash.listRunCheckpoints(RUN_ID),
    method: 'GET',
    base: FLASH,
    path: runPath('/checkpoints'),
  },
  {
    name: 'cancelRun',
    run: (ctx) => ctx.flash.cancelRun(RUN_ID),
    method: 'POST',
    base: FLASH,
    path: runPath('/cancel'),
  },
  {
    name: 'listDeployments',
    run: (ctx) => ctx.flash.listDeployments(),
    method: 'GET',
    base: FLASH,
    path: '/v1/deployments',
  },
  {
    name: 'getRunDeployment for the whole run',
    run: (ctx) => ctx.flash.getRunDeployment(RUN_ID),
    method: 'GET',
    base: FLASH,
    path: runPath('/deploy'),
  },
  {
    name: 'getRunDeployment for one checkpoint',
    run: (ctx) => ctx.flash.getRunDeployment(RUN_ID, CHECKPOINT_ID),
    method: 'GET',
    base: FLASH,
    path: runPath('/deploy'),
    query: { checkpoint_id: CHECKPOINT_ID },
  },
  {
    name: 'deployRun as a dry run',
    run: (ctx) => ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: true }),
    method: 'POST',
    base: FLASH,
    path: runPath('/deploy'),
    body: { dry_run: true, checkpoint_id: CHECKPOINT_ID },
  },
  {
    name: 'deployRun for real',
    run: (ctx) => ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: false }),
    method: 'POST',
    base: FLASH,
    path: runPath('/deploy'),
    body: { dry_run: false, checkpoint_id: CHECKPOINT_ID },
  },
  {
    name: 'undeployRun',
    run: (ctx) => ctx.flash.undeployRun(RUN_ID, CHECKPOINT_ID),
    method: 'DELETE',
    base: FLASH,
    path: runPath('/deploy'),
    query: { checkpoint_id: CHECKPOINT_ID },
  },
  {
    name: 'runChat',
    run: (ctx) =>
      ctx.flash.runChat(RUN_ID, {
        checkpoint_id: CHECKPOINT_ID,
        messages: CHAT_MESSAGES,
        max_tokens: 256,
        temperature: 0.2,
      }),
    method: 'POST',
    base: FLASH,
    path: runPath('/chat'),
    body: {
      checkpoint_id: CHECKPOINT_ID,
      messages: CHAT_MESSAGES,
      max_tokens: 256,
      temperature: 0.2,
      stream: false,
    },
  },
];

const SERVE_CASES: RequestCase[] = [
  {
    name: 'chat',
    run: (ctx) =>
      ctx.serve.chat({
        model: CHECKPOINT_ID,
        messages: CHAT_MESSAGES,
        max_tokens: 256,
        temperature: 0.2,
      }),
    method: 'POST',
    base: SERVE,
    path: '/v1/chat/completions',
    body: {
      model: CHECKPOINT_ID,
      messages: CHAT_MESSAGES,
      max_tokens: 256,
      temperature: 0.2,
      stream: false,
    },
  },
];

describe('PlatformClient requests', () => {
  it.each(PLATFORM_CASES)('$name sends $method $path', (c) => expectRequest(c));
});

describe('FlashClient requests', () => {
  it.each(FLASH_CASES)('$name sends $method $path', (c) => expectRequest(c));
});

describe('ServeClient requests', () => {
  it.each(SERVE_CASES)('$name sends $method $path', (c) => expectRequest(c));
});

describe('PlatformClient.quoteJob', () => {
  const START = `POST ${PLATFORM}/api/training/jobs`;

  it('returns the dry run answer', async () => {
    const { ctx } = makeContext({ [START]: quoteReply() });
    const quote = await ctx.platform.quoteJob(MINIMAL);
    expect(quote.dryRun).toBe(true);
    expect(quote.trainingTaskId).toBe(TASK_ID);
    expect(quote.quote).toMatchObject({ priceCents: 0, listPriceCents: 7500, freeRun: true });
  });

  it('always sends dryRun true, even when junk is passed through a cast', async () => {
    const junk: unknown[] = [
      { ...MINIMAL, dryRun: false },
      { ...MINIMAL, dryRun: 'false' },
      { ...MINIMAL, dry_run: false },
      { ...FULL, dryRun: false, action: 'deploy' },
    ];
    for (const params of junk) {
      const { ctx, mock } = makeContext({ [START]: quoteReply() });
      await ctx.platform.quoteJob(params as StartJobParams);
      const body = onlyCall(mock).body as Record<string, unknown>;
      expect(body.dryRun).toBe(true);
      expect(body.action).toBe('training');
      expect(body).not.toHaveProperty('dry_run');
    }
  });

  it('throws when the answer does not say dryRun true', async () => {
    const answers: MockHandler[] = [
      { json: { ok: true } },
      { json: { ok: true, dryRun: false } },
      { json: { ok: true, dryRun: 'true' } },
      { json: { ok: true, dryRun: 1 } },
      { json: { ok: true, dry_run: true } },
      { json: [{ dryRun: true }] },
      { json: null },
      { text: 'accepted' },
      { status: 202, json: { ok: true, queued: true } },
    ];
    for (const answer of answers) {
      const { ctx, mock } = makeContext({ [START]: answer });
      const error = await failureOf(() => ctx.platform.quoteJob(MINIMAL));
      expect(error.kind).toBe('upstream');
      expect(error.backend).toBe('platform');
      expect(error.mayHaveHappened).toBe(true);
      expect(error.message).toContain('dry run');
      expect(error.message).toContain('freesolo_list_training_jobs');
      expect(mock.calls).toHaveLength(1);
    }
  });

  it('throws when the answer contains a job, even with dryRun true', async () => {
    const answers = [
      { ok: true, dryRun: true, job: { jobId: JOB_ID, status: 'queued' } },
      { ok: true, dryRun: true, job: null },
      { ...fixtureBody('platform-job-quote-dry-run'), job: { jobId: JOB_ID } },
    ];
    for (const answer of answers) {
      const { ctx } = makeContext({ [START]: { json: answer } });
      const error = await failureOf(() => ctx.platform.quoteJob(MINIMAL));
      expect(error.kind).toBe('upstream');
      expect(error.mayHaveHappened).toBe(true);
    }
  });

  it('is sent once, with no retry on a server error', async () => {
    for (const status of [500, 502, 503, 504]) {
      const { ctx, mock } = makeContext({ [START]: { status, json: { detail: 'down' } } });
      await failureOf(() => ctx.platform.quoteJob(MINIMAL));
      expect(mock.calls, String(status)).toHaveLength(1);
    }
  });
});

describe('PlatformClient.startPaidJob', () => {
  const START = `POST ${PLATFORM}/api/training/jobs`;
  const started = (): MockHandler => ({
    status: 202,
    json: { ok: true, job: { jobId: JOB_ID, status: 'queued', priceCents: 7500 } },
  });

  it('throws without a real authorization and sends nothing', async () => {
    const fakes: unknown[] = [
      undefined,
      null,
      true,
      'authorized',
      {},
      { paramsHash: HASH, priceCents: 7500, freeRun: false },
      Object.assign(Object.create(PaidStartAuthorization.prototype), {
        paramsHash: HASH,
        priceCents: 7500,
        freeRun: false,
        request: FULL,
      }),
      // A copy of a real authorization, request included, is still not a real one.
      { ...authorize(FULL) },
      { ok: true, payload: { v: 1, paramsHash: HASH, priceCents: 7500, freeRun: false, exp: 1 } },
      // The old call shape, with the request first. A request is not an authorization.
      FULL,
    ];
    for (const fake of fakes) {
      const { ctx, mock } = makeContext({ [START]: started() });
      const error = await failureOf(() =>
        ctx.platform.startPaidJob(fake as PaidStartAuthorization),
      );
      expect(error.kind).toBe('guardrail');
      expect(error.message).toContain('Nothing was started');
      expect(mock.calls).toHaveLength(0);
    }
  });

  it('with a real authorization sends exactly one request with dryRun false', async () => {
    const { ctx, mock } = makeContext({ [START]: started() });
    const job = await ctx.platform.startPaidJob(authorize(FULL));
    const call = onlyCall(mock);
    expect(call.key).toBe(START);
    expect((call.body as Record<string, unknown>).dryRun).toBe(false);
    expect(job).toMatchObject({ jobId: JOB_ID, status: 'queued', priceCents: 7500 });
  });

  it('takes no request of its own: a second argument is ignored', async () => {
    const { ctx, mock } = makeContext({ [START]: started() });
    const loose = ctx.platform.startPaidJob as unknown as (
      authorization: PaidStartAuthorization,
      other: StartJobParams,
    ) => Promise<unknown>;
    await loose.call(ctx.platform, authorize(MINIMAL), FULL);
    expect(onlyCall(mock).body).toStrictEqual({ ...MINIMAL_BODY, dryRun: false });
  });

  it('refuses an authorization that holds no request and sends nothing', async () => {
    const { ctx, mock } = makeContext({ [START]: started() });
    const withoutRequest = authorize();
    expect(withoutRequest.request).toBeUndefined();
    const error = await failureOf(() => ctx.platform.startPaidJob(withoutRequest));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'authorization_without_request' });
    expect(error.message).toContain('Nothing was started');
    expect(mock.calls).toHaveLength(0);
  });

  it('sends one request for one authorization: a second use is refused', async () => {
    const { ctx, mock } = makeContext({ [START]: started() });
    const authorization = authorize(FULL);
    await ctx.platform.startPaidJob(authorization);
    const error = await failureOf(() => ctx.platform.startPaidJob(authorization));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'authorization_used', job_started: false });
    expect(error.message).toContain('Nothing was started by this call');
    expect(error.message).toContain('freesolo_list_training_jobs');
    expect(mock.calls).toHaveLength(1);
  });

  it('sends one request when one authorization is used twice at the same time', async () => {
    const { ctx, mock } = makeContext({ [START]: started() });
    const authorization = authorize(FULL);
    const results = await Promise.allSettled([
      ctx.platform.startPaidJob(authorization),
      ctx.platform.startPaidJob(authorization),
      ctx.platform.startPaidJob(authorization),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    expect(mock.calls).toHaveLength(1);
  });

  it('does not accept a used authorization on another client either', async () => {
    const first = makeContext({ [START]: started() });
    const second = makeContext({ [START]: started() });
    const authorization = authorize(MINIMAL);
    await first.ctx.platform.startPaidJob(authorization);
    await failureOf(() => second.ctx.platform.startPaidJob(authorization));
    expect(second.mock.calls).toHaveLength(0);
  });

  it('stays used after a failed request, so a failure cannot lead to a second send', async () => {
    const { ctx, mock } = makeContext({ [START]: new TypeError('fetch failed') });
    const authorization = authorize(MINIMAL);
    const first = await failureOf(() => ctx.platform.startPaidJob(authorization));
    expect(first.kind).toBe('network');
    const second = await failureOf(() => ctx.platform.startPaidJob(authorization));
    expect(second.kind).toBe('guardrail');
    expect(mock.calls).toHaveLength(1);
  });

  it('sends the request as it was authorized, whatever happens to the object it came from', async () => {
    const { ctx, mock } = makeContext({ [START]: started() });
    const params: StartJobParams = {
      ...MINIMAL,
      datasetUploads: [{ name: 'train.jsonl', path: 'org/project/uuid-train.jsonl', size: 10 }],
    };
    const authorization = authorize(params);
    // Changes made after the price check must not reach Freesolo.
    params.prompt = 'A different and far more expensive job than the one that was priced.';
    params.baseModel = 'Qwen/Qwen3.8-27B';
    params.datasetUploads?.push({ name: 'extra.jsonl', path: 'org/project/extra', size: 99 });
    const firstUpload = params.datasetUploads?.[0];
    if (firstUpload) firstUpload.path = 'org/other-project/swapped';
    await ctx.platform.startPaidJob(authorization);
    expect(onlyCall(mock).body).toStrictEqual({
      ...MINIMAL_BODY,
      datasetUploads: [{ name: 'train.jsonl', path: 'org/project/uuid-train.jsonl', size: 10 }],
      dryRun: false,
    });
  });

  it('keeps its HTTP client out of reach, so no other code can post to the start route with it', () => {
    const { ctx } = makeContext();
    const open = ctx.platform as unknown as Record<PropertyKey, unknown>;
    expect(open.http).toBeUndefined();
    const reachable = (holder: Record<PropertyKey, unknown>) =>
      Reflect.ownKeys(holder).some((key) => holder[key] instanceof HttpClient);
    expect(reachable(open)).toBe(false);
    // The same check does see an HTTP client that is held in an ordinary field.
    const http = new HttpClient({ backend: 'platform', baseUrl: PLATFORM, userAgent: 'test' });
    expect(reachable({ http })).toBe(true);
  });

  it('reads a job that is not wrapped', async () => {
    const { ctx } = makeContext({ [START]: { json: { jobId: JOB_ID, status: 'queued' } } });
    const job = await ctx.platform.startPaidJob(authorize(MINIMAL));
    expect(job).toMatchObject({ jobId: JOB_ID, status: 'queued' });
  });

  it('is never retried after a network error (PRD 9.5)', async () => {
    const { ctx, mock } = makeContext({ [START]: new TypeError('fetch failed') });
    const error = await failureOf(() => ctx.platform.startPaidJob(authorize(MINIMAL)));
    expect(error.kind).toBe('network');
    expect(error.mayHaveHappened).toBe(true);
    expect(error.message).toContain('may or may not have happened');
    expect(mock.calls).toHaveLength(1);
  });

  it('is never retried after a timeout (PRD 9.5)', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const { ctx, mock } = makeContext({ [START]: timeout });
    const error = await failureOf(() => ctx.platform.startPaidJob(authorize(MINIMAL)));
    expect(error.kind).toBe('timeout');
    expect(error.mayHaveHappened).toBe(true);
    expect(mock.calls).toHaveLength(1);
  });

  it('is never retried after a server error', async () => {
    for (const status of [500, 502, 503, 504]) {
      const { ctx, mock } = makeContext({ [START]: { status, json: { detail: 'down' } } });
      await failureOf(() => ctx.platform.startPaidJob(authorize(MINIMAL)));
      expect(mock.calls, String(status)).toHaveLength(1);
    }
  });

  it('differs from a read, which is retried', async () => {
    // Shows that the fake fetch would see a retry if the paid request made one.
    const { ctx, mock } = makeContext({
      [`GET ${PLATFORM}/api/training/jobs`]: { status: 503, json: { detail: 'down' } },
    });
    await failureOf(() => ctx.platform.listJobs({ limit: 5, projectId: PROJECT_ID }));
    expect(mock.calls).toHaveLength(3);
  });
});

describe('start request body', () => {
  const START = `POST ${PLATFORM}/api/training/jobs`;

  async function bodies(params: StartJobParams): Promise<Array<Record<string, unknown>>> {
    const quoted = makeContext({ [START]: quoteReply() });
    await quoted.ctx.platform.quoteJob(params);
    const paid = makeContext({ [START]: { json: { job: { jobId: JOB_ID } } } });
    await paid.ctx.platform.startPaidJob(authorize(params));
    return [onlyCall(quoted.mock), onlyCall(paid.mock)].map(
      (call) => call.body as Record<string, unknown>,
    );
  }

  it('has only the required keys when no optional field is given', async () => {
    for (const body of await bodies(MINIMAL)) {
      expect(Object.keys(body).sort()).toEqual(['action', 'dryRun', 'projectId', 'prompt']);
    }
  });

  it('omits optional fields that are undefined', async () => {
    const params: StartJobParams = {
      projectId: PROJECT_ID,
      prompt: PROMPT,
      name: undefined,
      sourceRepoUrl: undefined,
      environmentSlug: undefined,
      baseModel: undefined,
      thinking: undefined,
      researcherModel: undefined,
      includeTraces: undefined,
      datasetUploads: undefined,
    };
    for (const body of await bodies(params)) {
      expect(Object.keys(body).sort()).toEqual(['action', 'dryRun', 'projectId', 'prompt']);
    }
  });

  it('never sends null for an optional field', async () => {
    for (const params of [MINIMAL, FULL, { ...FULL, name: undefined, thinking: undefined }]) {
      for (const body of await bodies(params)) {
        expect(Object.values(body)).not.toContain(null);
        expect(JSON.stringify(body)).not.toContain('null');
      }
    }
  });

  it('omits an empty list of uploads', async () => {
    for (const body of await bodies({ ...MINIMAL, datasetUploads: [] })) {
      expect(body).not.toHaveProperty('datasetUploads');
    }
  });

  it('keeps false values, which are real choices', async () => {
    for (const body of await bodies({ ...MINIMAL, thinking: false, includeTraces: false })) {
      expect(body.thinking).toBe(false);
      expect(body.includeTraces).toBe(false);
    }
  });

  it('sends every optional field that is given', async () => {
    const [quoteBody, paidBody] = await bodies(FULL);
    expect(quoteBody).toStrictEqual({ ...FULL_BODY, dryRun: true });
    expect(paidBody).toStrictEqual({ ...FULL_BODY, dryRun: false });
  });

  it('never sends environment variables, an org id or any undeclared key', async () => {
    const loose = {
      ...FULL,
      environmentVariables: { OPENAI_API_KEY: 'not-a-real-secret' },
      orgId: 'another-org',
      trainingTaskId: TASK_ID,
      surprise: true,
    } as StartJobParams;
    for (const body of await bodies(loose)) {
      expect(body).not.toHaveProperty('environmentVariables');
      expect(body).not.toHaveProperty('orgId');
      expect(body).not.toHaveProperty('trainingTaskId');
      expect(body).not.toHaveProperty('surprise');
      expect(JSON.stringify(body)).not.toContain('not-a-real-secret');
    }
  });
});

describe('deploy requests are dry runs unless dryRun is exactly false', () => {
  const JUNK: unknown[] = [undefined, null, 0, '', 'false', 'no', Number.NaN, {}, [], 1, 'true'];

  it('PlatformClient.deployJob sends dryRun true for anything but false', async () => {
    const key = `POST ${PLATFORM}${jobPath('/deploy')}`;
    for (const value of JUNK) {
      const { ctx, mock } = makeContext({ [key]: { json: { ok: true, dryRun: true } } });
      await ctx.platform.deployJob(JOB_ID, { dryRun: value as boolean });
      expect(onlyCall(mock).body, String(value)).toStrictEqual({ dryRun: true });
    }
    const empty = makeContext({ [key]: { json: { ok: true, dryRun: true } } });
    await empty.ctx.platform.deployJob(JOB_ID, {} as { dryRun: boolean });
    expect(onlyCall(empty.mock).body).toStrictEqual({ dryRun: true });
  });

  it('PlatformClient.deployJob sends dryRun false only for false', async () => {
    const key = `POST ${PLATFORM}${jobPath('/deploy')}`;
    const { ctx, mock } = makeContext({ [key]: { json: { ok: true } } });
    await ctx.platform.deployJob(JOB_ID, { dryRun: false });
    expect(onlyCall(mock).body).toStrictEqual({ dryRun: false });
  });

  it('PlatformClient.deployJob never deploys for real when the options are missing', async () => {
    const key = `POST ${PLATFORM}${jobPath('/deploy')}`;
    for (const options of [undefined, null]) {
      const { ctx, mock } = makeContext({ [key]: { json: { ok: true } } });
      await ctx.platform.deployJob(JOB_ID, options as unknown as { dryRun: boolean }).catch(() => {
        // Refusing is fine. Sending a real deploy is not.
      });
      for (const call of mock.calls) expect(call.body).toStrictEqual({ dryRun: true });
    }
  });

  it('FlashClient.deployRun sends dry_run true for anything but false', async () => {
    const key = `POST ${FLASH}${runPath('/deploy')}`;
    for (const value of JUNK) {
      const { ctx, mock } = makeContext({ [key]: { json: { ok: true } } });
      await ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: value as boolean });
      expect(onlyCall(mock).body, String(value)).toStrictEqual({
        dry_run: true,
        checkpoint_id: CHECKPOINT_ID,
      });
    }
    const missing = makeContext({ [key]: { json: { ok: true } } });
    await missing.ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID } as {
      checkpointId: string;
      dryRun: boolean;
    });
    expect(onlyCall(missing.mock).body).toStrictEqual({
      dry_run: true,
      checkpoint_id: CHECKPOINT_ID,
    });
  });

  it('FlashClient.deployRun sends dry_run false only for false', async () => {
    const key = `POST ${FLASH}${runPath('/deploy')}`;
    const { ctx, mock } = makeContext({ [key]: { json: { ok: true } } });
    await ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: false });
    expect(onlyCall(mock).body).toStrictEqual({ dry_run: false, checkpoint_id: CHECKPOINT_ID });
  });

  it('FlashClient.deployRun never deploys for real when the options are missing', async () => {
    const key = `POST ${FLASH}${runPath('/deploy')}`;
    const { ctx, mock } = makeContext({ [key]: { json: { ok: true } } });
    await ctx.flash
      .deployRun(RUN_ID, undefined as unknown as { checkpointId: string; dryRun: boolean })
      .catch(() => {
        // Refusing is fine. Sending a real deploy is not.
      });
    for (const call of mock.calls) {
      expect((call.body as Record<string, unknown>).dry_run).toBe(true);
    }
  });

  it('deploy requests are sent once, with no retry', async () => {
    const platformKey = `POST ${PLATFORM}${jobPath('/deploy')}`;
    const flashKey = `POST ${FLASH}${runPath('/deploy')}`;
    const { ctx, mock } = makeContext({
      [platformKey]: { status: 503, json: { detail: 'busy' } },
      [flashKey]: new TypeError('fetch failed'),
    });
    await failureOf(() => ctx.platform.deployJob(JOB_ID, { dryRun: false }));
    await failureOf(() =>
      ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: false }),
    );
    expect(mock.callsTo('POST', PLATFORM, jobPath('/deploy'))).toHaveLength(1);
    expect(mock.callsTo('POST', FLASH, runPath('/deploy'))).toHaveLength(1);
  });
});

describe('PlatformClient query names', () => {
  it('listJobs uses limit, projectId and trainingTaskId', async () => {
    const { ctx, mock } = makeContext({
      [`GET ${PLATFORM}/api/training/jobs`]: { json: fixtureBody('platform-jobs') },
    });
    await ctx.platform.listJobs({ limit: 5, projectId: PROJECT_ID, trainingTaskId: TASK_ID });
    const { searchParams } = onlyCall(mock).url;
    expect([...searchParams.keys()].sort()).toEqual(['limit', 'projectId', 'trainingTaskId']);
    expect(searchParams.get('limit')).toBe('5');
    expect(searchParams.get('projectId')).toBe(PROJECT_ID);
    expect(searchParams.get('trainingTaskId')).toBe(TASK_ID);
  });

  it('listJobs leaves out filters that are not given', async () => {
    const { ctx, mock } = makeContext({
      [`GET ${PLATFORM}/api/training/jobs`]: { json: fixtureBody('platform-jobs') },
    });
    await ctx.platform.listJobs({ projectId: PROJECT_ID });
    await ctx.platform.listJobs({ limit: 20 });
    await ctx.platform.listJobs({});
    expect(mock.calls.map((call) => call.url.search)).toEqual([
      `?projectId=${PROJECT_ID}`,
      '?limit=20',
      '',
    ]);
  });

  it('exportTraces uses project_id, limit, format and a repeated trace_id', async () => {
    const { ctx, mock } = makeContext({
      [`GET ${PLATFORM}/api/traces/export`]: {
        json: fixtureBody('platform-traces-export-records'),
      },
    });
    await ctx.platform.exportTraces({
      projectId: PROJECT_ID,
      limit: 3,
      format: 'prompts',
      traceIds: TRACE_IDS,
    });
    const { searchParams } = onlyCall(mock).url;
    expect([...new Set(searchParams.keys())].sort()).toEqual([
      'format',
      'limit',
      'project_id',
      'trace_id',
    ]);
    expect(searchParams.get('project_id')).toBe(PROJECT_ID);
    expect(searchParams.get('limit')).toBe('3');
    expect(searchParams.get('format')).toBe('prompts');
    expect(searchParams.getAll('trace_id')).toEqual(TRACE_IDS);
    // Not the camelCase names the job routes use.
    expect(searchParams.has('projectId')).toBe(false);
    expect(searchParams.has('traceIds')).toBe(false);
  });

  it('exportTraces always sends limit and leaves out an empty trace id list', async () => {
    const { ctx, mock } = makeContext({
      [`GET ${PLATFORM}/api/traces/export`]: {
        json: fixtureBody('platform-traces-export-records'),
      },
    });
    const result = await ctx.platform.exportTraces({
      projectId: PROJECT_ID,
      limit: 3,
      format: 'records',
      traceIds: [],
    });
    const { searchParams } = onlyCall(mock).url;
    expect(searchParams.get('limit')).toBe('3');
    expect(searchParams.has('trace_id')).toBe(false);
    expect(result.traces).toBe(3);
    expect(result.records).toHaveLength(3);
  });
});

describe('PlatformClient.mintUploadUrl', () => {
  const KEY = `POST ${PLATFORM}/api/training/datasets/upload-url`;
  const input = { projectId: PROJECT_ID, fileName: 'train.jsonl', size: 1234 };

  it('returns the upload URL and path, and nothing else', async () => {
    const { ctx } = makeContext({
      [KEY]: {
        json: {
          ok: true,
          uploadUrl: 'https://uploads.example.test/signed?sig=abc',
          path: 'org/project/uuid-train.jsonl',
          extra: 'ignored',
        },
      },
    });
    expect(await ctx.platform.mintUploadUrl(input)).toStrictEqual({
      uploadUrl: 'https://uploads.example.test/signed?sig=abc',
      path: 'org/project/uuid-train.jsonl',
    });
  });

  it('refuses an answer without a URL and a path', async () => {
    const answers: unknown[] = [
      {},
      { ok: true },
      { uploadUrl: 'https://uploads.example.test/signed' },
      { path: 'org/project/uuid-train.jsonl' },
      { uploadUrl: 42, path: 'org/project/uuid-train.jsonl' },
      { uploadUrl: 'https://uploads.example.test/signed', path: null },
      { uploadUrl: null, path: null },
      [{ uploadUrl: 'https://uploads.example.test/signed', path: 'x' }],
      null,
    ];
    for (const answer of answers) {
      const { ctx, mock } = makeContext({ [KEY]: { json: answer } });
      const error = await failureOf(() => ctx.platform.mintUploadUrl(input));
      expect(error.kind, JSON.stringify(answer)).toBe('upstream');
      expect(error.backend).toBe('platform');
      expect(error.message).toContain('Nothing was uploaded');
      expect(mock.calls).toHaveLength(1);
    }
  });

  it('refuses a text answer', async () => {
    const { ctx } = makeContext({ [KEY]: { text: 'https://uploads.example.test/signed' } });
    const error = await failureOf(() => ctx.platform.mintUploadUrl(input));
    expect(error.kind).toBe('upstream');
  });
});

describe('PlatformClient answers', () => {
  it('listProjects accepts a bare array and the wrapped form', async () => {
    const bare = makeContext({
      [`GET ${PLATFORM}/api/projects`]: { json: fixtureBody('platform-projects') },
    });
    expect(await bare.ctx.platform.listProjects()).toMatchObject([
      { id: PROJECT_ID, name: 'example-project-1' },
    ]);
    const wrapped = makeContext({
      [`GET ${PLATFORM}/api/projects`]: { json: { projects: [{ id: PROJECT_ID }] } },
    });
    expect(await wrapped.ctx.platform.listProjects()).toEqual([{ id: PROJECT_ID }]);
    const odd = makeContext({ [`GET ${PLATFORM}/api/projects`]: { json: { ok: true } } });
    expect(await odd.ctx.platform.listProjects()).toEqual([]);
  });

  it('getProject and createProject accept a bare object and the wrapped form', async () => {
    const project = fixtureBody('platform-project');
    const key = `GET ${PLATFORM}/api/projects/${PROJECT_ID}`;
    const bare = makeContext({ [key]: { json: project } });
    expect(await bare.ctx.platform.getProject(PROJECT_ID)).toEqual(project);
    const wrapped = makeContext({ [key]: { json: { project } } });
    expect(await wrapped.ctx.platform.getProject(PROJECT_ID)).toEqual(project);

    const createKey = `POST ${PLATFORM}/api/projects`;
    const created = makeContext({ [createKey]: { status: 201, json: project } });
    expect(await created.ctx.platform.createProject({ name: 'example-project-1' })).toEqual(
      project,
    );
    const createdWrapped = makeContext({ [createKey]: { json: { ok: true, project } } });
    expect(await createdWrapped.ctx.platform.createProject({ name: 'example-project-1' })).toEqual(
      project,
    );
  });

  it('listJobs accepts the wrapped form and a bare array', async () => {
    const key = `GET ${PLATFORM}/api/training/jobs`;
    const wrapped = makeContext({ [key]: { json: fixtureBody('platform-jobs') } });
    const jobs = await wrapped.ctx.platform.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ jobId: JOB_ID, projectId: PROJECT_ID });
    const bare = makeContext({ [key]: { json: [{ jobId: JOB_ID }] } });
    expect(await bare.ctx.platform.listJobs()).toEqual([{ jobId: JOB_ID }]);
    const empty = makeContext({ [key]: { json: { ok: true, jobs: null } } });
    expect(await empty.ctx.platform.listJobs()).toEqual([]);
  });

  it('getJob, stopJob and resumeJob unwrap the job', async () => {
    const answer = fixtureBody<{ job: Record<string, unknown> }>('platform-job-demo');
    const { ctx } = makeContext({
      [`GET ${PLATFORM}${jobPath()}`]: { json: answer },
      [`POST ${PLATFORM}${jobPath('/stop')}`]: {
        json: { ok: true, job: { jobId: JOB_ID, status: 'user_stopped' } },
      },
      [`POST ${PLATFORM}${jobPath('/resume')}`]: { json: { jobId: JOB_ID, status: 'queued' } },
    });
    expect(await ctx.platform.getJob(JOB_ID)).toEqual(answer.job);
    expect(await ctx.platform.stopJob(JOB_ID, SCOPE)).toEqual({
      jobId: JOB_ID,
      status: 'user_stopped',
    });
    expect(await ctx.platform.resumeJob(JOB_ID, SCOPE)).toEqual({
      jobId: JOB_ID,
      status: 'queued',
    });
  });

  it('getJobPage returns the whole page', async () => {
    const page = fixtureBody('platform-job-page');
    const { ctx } = makeContext({ [`GET ${PLATFORM}${jobPath('/page')}`]: { json: page } });
    const result = await ctx.platform.getJobPage(JOB_ID, SCOPE, 40);
    expect(result).toEqual(page);
    expect(result.job?.jobId).toBe(JOB_ID);
  });

  it('listJobMessages accepts the wrapped form and a bare array', async () => {
    const key = `GET ${PLATFORM}${jobPath('/messages')}`;
    const wrapped = makeContext({ [key]: { json: fixtureBody('platform-job-messages') } });
    const messages = await wrapped.ctx.platform.listJobMessages(JOB_ID, SCOPE);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ author: 'user' });
    const bare = makeContext({ [key]: { json: [{ id: 'm1' }] } });
    expect(await bare.ctx.platform.listJobMessages(JOB_ID, SCOPE)).toEqual([{ id: 'm1' }]);
  });

  it('sendJobMessage unwraps a message object and keeps a plain answer', async () => {
    const key = `POST ${PLATFORM}${jobPath('/messages')}`;
    const wrapped = makeContext({
      [key]: { json: { ok: true, message: { id: 'm1', author: 'user' } } },
    });
    expect(await wrapped.ctx.platform.sendJobMessage(JOB_ID, SCOPE, 'hello')).toEqual({
      id: 'm1',
      author: 'user',
    });
    const plain = makeContext({ [key]: { json: { ok: true, message: 'sent' } } });
    expect(await plain.ctx.platform.sendJobMessage(JOB_ID, SCOPE, 'hello')).toEqual({
      ok: true,
      message: 'sent',
    });
  });

  it('listTraceProjects accepts the wrapped form and a bare array', async () => {
    const key = `GET ${PLATFORM}/api/traces/projects`;
    const wrapped = makeContext({ [key]: { json: fixtureBody('platform-trace-projects') } });
    expect(await wrapped.ctx.platform.listTraceProjects()).toMatchObject([{ id: PROJECT_ID }]);
    const bare = makeContext({ [key]: { json: [{ id: PROJECT_ID }] } });
    expect(await bare.ctx.platform.listTraceProjects()).toEqual([{ id: PROJECT_ID }]);
  });

  it('drops list items that are not objects, as cut fixtures have them', async () => {
    const cut = '…[fixture cut 3 more items]';
    const { ctx } = makeContext({
      [`GET ${PLATFORM}/api/training/jobs`]: { json: { ok: true, jobs: [{ jobId: JOB_ID }, cut] } },
      [`GET ${PLATFORM}/api/projects`]: { json: [{ id: PROJECT_ID }, cut] },
    });
    // Every caller reads fields off these items, so anything that is not an object is left out.
    expect(await ctx.platform.listJobs()).toEqual([{ jobId: JOB_ID }]);
    expect(await ctx.platform.listProjects()).toEqual([{ id: PROJECT_ID }]);
  });

  it('returns an empty object when an object was expected and something else came back', async () => {
    const { ctx } = makeContext({
      [`GET ${PLATFORM}/api/auth/verify`]: { json: ['unexpected'] },
      [`GET ${PLATFORM}/api/billing/credits`]: { text: 'unexpected' },
      [`GET ${PLATFORM}${jobPath('/deploy')}`]: { json: null },
    });
    expect(await ctx.platform.verifyAuth()).toEqual({});
    expect(await ctx.platform.getCredits()).toEqual({});
    expect(await ctx.platform.getJobDeployment(JOB_ID)).toEqual({});
  });
});

describe('FlashClient answers', () => {
  const LISTS: Array<{
    name: string;
    path: string;
    wrappers: string[];
    run: (ctx: ToolContext) => Promise<unknown[]>;
  }> = [
    {
      name: 'listModels',
      path: '/v1/models',
      wrappers: ['models'],
      run: (ctx) => ctx.flash.listModels(),
    },
    {
      name: 'listEnvironments',
      path: '/v1/envs',
      wrappers: ['environments', 'envs'],
      run: (ctx) => ctx.flash.listEnvironments(),
    },
    { name: 'listRuns', path: '/v1/runs', wrappers: ['runs'], run: (ctx) => ctx.flash.listRuns() },
    {
      name: 'listRunCheckpoints',
      path: runPath('/checkpoints'),
      wrappers: ['checkpoints'],
      run: (ctx) => ctx.flash.listRunCheckpoints(RUN_ID),
    },
    {
      name: 'listDeployments',
      path: '/v1/deployments',
      wrappers: ['deployments'],
      run: (ctx) => ctx.flash.listDeployments(),
    },
  ];
  const ITEMS = [{ id: 'one' }, { id: 'two' }];

  it.each(LISTS)('$name accepts a bare array', async (list) => {
    const { ctx } = makeContext({ [`GET ${FLASH}${list.path}`]: { json: ITEMS } });
    expect(await list.run(ctx)).toEqual(ITEMS);
  });

  it.each(LISTS)('$name accepts the wrapped form', async (list) => {
    for (const wrapper of list.wrappers) {
      const { ctx } = makeContext({
        [`GET ${FLASH}${list.path}`]: { json: { ok: true, [wrapper]: ITEMS } },
      });
      expect(await list.run(ctx), wrapper).toEqual(ITEMS);
    }
  });

  it.each(LISTS)('$name gives an empty list for an answer it does not know', async (list) => {
    for (const answer of [
      {},
      { items: ITEMS },
      null,
      'text',
      { [list.wrappers[0] as string]: null },
    ]) {
      const { ctx } = makeContext({ [`GET ${FLASH}${list.path}`]: { json: answer } });
      expect(await list.run(ctx), JSON.stringify(answer)).toEqual([]);
    }
  });

  it('reads the real list answers from Phase 0', async () => {
    const { ctx } = makeContext({
      [`GET ${FLASH}/v1/models`]: { json: fixtureBody('flash-models') },
      [`GET ${FLASH}/v1/envs`]: { json: fixtureBody('flash-envs') },
      [`GET ${FLASH}/v1/runs`]: { json: fixtureBody('flash-runs') },
      [`GET ${FLASH}/v1/deployments`]: { json: fixtureBody('flash-deployments') },
    });
    const models = await ctx.flash.listModels();
    // The fixture was cut, so its last item is a string. The client must not choke on it.
    expect(models.length).toBeGreaterThan(1);
    expect(models[0]).toHaveProperty('id');
    expect(await ctx.flash.listEnvironments()).toEqual([]);
    expect(await ctx.flash.listRuns()).toEqual([]);
    expect(await ctx.flash.listDeployments()).toEqual([]);
  });

  it('health and me return the answer object', async () => {
    const { ctx } = makeContext({
      [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
      [`GET ${FLASH}/v1/me`]: { json: fixtureBody('flash-me') },
    });
    expect(await ctx.flash.health()).toEqual(fixtureBody('flash-health'));
    expect(await ctx.flash.me()).toMatchObject({ email: 'user@example.com' });
  });

  it('getRun accepts a bare object and the wrapped form', async () => {
    const run = { run_id: RUN_ID, state: 'succeeded' };
    const bare = makeContext({ [`GET ${FLASH}${runPath()}`]: { json: run } });
    expect(await bare.ctx.flash.getRun(RUN_ID)).toEqual(run);
    const wrapped = makeContext({ [`GET ${FLASH}${runPath()}`]: { json: { run } } });
    expect(await wrapped.ctx.flash.getRun(RUN_ID)).toEqual(run);
  });
});

describe('FlashClient.getEnvironmentFile and listEnvironmentFiles', () => {
  it('puts an id with slashes into one path part', async () => {
    const { ctx, mock } = makeContext({
      [`GET ${FLASH}${ENV_PATH}`]: {
        json: { dir: 'env', files: [{ path: 'README.md', size: 10 }] },
      },
    });
    const listing = await ctx.flash.listEnvironmentFiles(ENV_ID);
    const call = onlyCall(mock);
    expect(call.url.pathname).toBe('/v1/env-files/example-org%2Fsupport-env');
    expect(call.url.pathname.split('/')).toHaveLength(4);
    expect(call.url.search).toBe('');
    expect(listing).toEqual({ dir: 'env', files: [{ path: 'README.md', size: 10 }] });
  });

  it('encodes a three part id the way the Phase 0 probe did', async () => {
    const path = '/v1/env-files/n-a%2Fexample%2Fexample';
    const { ctx, mock } = makeContext({ [`GET ${FLASH}${path}`]: { json: { files: [] } } });
    await ctx.flash.listEnvironmentFiles('n-a/example/example');
    expect(onlyCall(mock).url.pathname).toBe(path);
  });

  // Kept on purpose: the deny list is also matched against the decoded path, because a
  // server or proxy may decode an id before routing. So an environment id with a part
  // named "internal" is refused here, with a message that blames the id, not the route.
  it('refuses an environment id with a part named "internal" and says the id is the cause', async () => {
    const { ctx, mock } = makeContext({});
    const error = await ctx.flash.listEnvironmentFiles('example-org/internal').then(
      () => undefined,
      (thrown: unknown) => thrown as { kind?: string; message?: string },
    );
    expect(error?.kind).toBe('forbidden_route');
    expect(error?.message).toContain(
      'with this id the path looks like a route this project never calls',
    );
    expect(error?.message).toContain('Nothing was sent');
    expect(mock.calls).toHaveLength(0);
  });

  it('sends the file name as a query parameter, not as part of the path', async () => {
    const { ctx, mock } = makeContext({
      [`GET ${FLASH}${ENV_PATH}`]: { text: 'def step():\n    pass\n' },
    });
    const text = await ctx.flash.getEnvironmentFile(ENV_ID, 'src/tools/env file.py');
    const call = onlyCall(mock);
    expect(call.url.pathname).toBe(ENV_PATH);
    expect([...call.url.searchParams.keys()]).toEqual(['file']);
    expect(call.url.searchParams.get('file')).toBe('src/tools/env file.py');
    expect(call.url.pathname).not.toContain('env%20file');
    expect(text).toBe('def step():\n    pass\n');
  });

  it('asks for any content type and still sends the key', async () => {
    const { ctx, mock } = makeContext({ [`GET ${FLASH}${ENV_PATH}`]: { text: 'x' } });
    await ctx.flash.getEnvironmentFile(ENV_ID, 'README.md');
    const call = onlyCall(mock);
    expect(call.headers.get('accept')).toBe('*/*');
    expect(call.headers.get('authorization')).toBe(`Bearer ${TEST_KEY}`);
  });

  it('returns a JSON file as raw text, not as a parsed object', async () => {
    const raw = '{"name": "support-env",\n  "version": 3}';
    const { ctx } = makeContext({
      [`GET ${FLASH}${ENV_PATH}`]: new Response(raw, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });
    expect(await ctx.flash.getEnvironmentFile(ENV_ID, 'env.json')).toBe(raw);
  });

  it('returns an empty file as empty text', async () => {
    const { ctx } = makeContext({ [`GET ${FLASH}${ENV_PATH}`]: { text: '' } });
    expect(await ctx.flash.getEnvironmentFile(ENV_ID, 'empty.txt')).toBe('');
  });
});

describe('FlashClient.getRunLogs', () => {
  const KEY = `GET ${FLASH}${runPath('/logs')}`;

  it('passes the offset, including zero', async () => {
    const { ctx, mock } = makeContext({ [KEY]: { json: { run_id: RUN_ID, logs: '', offset: 0 } } });
    await ctx.flash.getRunLogs(RUN_ID, 0);
    await ctx.flash.getRunLogs(RUN_ID, 123456);
    await ctx.flash.getRunLogs(RUN_ID);
    expect(mock.calls.map((call) => call.url.search)).toEqual(['?offset=0', '?offset=123456', '']);
  });

  it('sends archives=false only when the older log is not wanted', async () => {
    const { ctx, mock } = makeContext({ [KEY]: { json: { run_id: RUN_ID, logs: '', offset: 0 } } });
    await ctx.flash.getRunLogs(RUN_ID, 0, { archives: false });
    await ctx.flash.getRunLogs(RUN_ID, 3840, { archives: false });
    await ctx.flash.getRunLogs(RUN_ID, 0, { archives: true });
    await ctx.flash.getRunLogs(RUN_ID, 0, {});
    expect(mock.calls.map((call) => call.url.search)).toEqual([
      '?offset=0&archives=false',
      '?offset=3840&archives=false',
      '?offset=0',
      '?offset=0',
    ]);
  });

  it('returns the next offset from the answer', async () => {
    const { ctx } = makeContext({
      [KEY]: { json: { run_id: RUN_ID, logs: 'step 1\nstep 2\n', offset: 14, state: 'running' } },
    });
    expect(await ctx.flash.getRunLogs(RUN_ID, 0)).toEqual({
      run_id: RUN_ID,
      logs: 'step 1\nstep 2\n',
      offset: 14,
      state: 'running',
    });
  });

  it('wraps a plain text answer', async () => {
    const { ctx } = makeContext({ [KEY]: { text: 'step 1\nstep 2\n' } });
    expect(await ctx.flash.getRunLogs(RUN_ID)).toEqual({
      run_id: RUN_ID,
      logs: 'step 1\nstep 2\n',
    });
  });
});

describe('FlashClient.undeployRun and cancelRun', () => {
  it('sends checkpoint_id as a query parameter on DELETE, with no body', async () => {
    const { ctx, mock } = makeContext({
      [`DELETE ${FLASH}${runPath('/deploy')}`]: { json: { ok: true, state: 'stopped' } },
    });
    const result = await ctx.flash.undeployRun(RUN_ID, CHECKPOINT_ID);
    const call = onlyCall(mock);
    expect(call.method).toBe('DELETE');
    expect(call.url.pathname).toBe(runPath('/deploy'));
    expect([...call.url.searchParams.keys()]).toEqual(['checkpoint_id']);
    expect(call.url.searchParams.get('checkpoint_id')).toBe(CHECKPOINT_ID);
    // The slash in the checkpoint id stays inside the query value.
    expect(call.url.search).toBe(`?checkpoint_id=${encodeURIComponent(CHECKPOINT_ID)}`);
    expect(call.body).toBeUndefined();
    expect(call.headers.get('content-type')).toBeNull();
    expect(result).toEqual({ ok: true, state: 'stopped' });
  });

  it('is sent once, with no retry', async () => {
    const { ctx, mock } = makeContext({
      [`DELETE ${FLASH}${runPath('/deploy')}`]: { status: 503, json: { detail: 'busy' } },
      [`POST ${FLASH}${runPath('/cancel')}`]: { status: 502, json: { detail: 'bad gateway' } },
    });
    await failureOf(() => ctx.flash.undeployRun(RUN_ID, CHECKPOINT_ID));
    await failureOf(() => ctx.flash.cancelRun(RUN_ID));
    expect(mock.calls).toHaveLength(2);
  });
});

describe('ServeClient.chat', () => {
  const KEY = `POST ${SERVE}/v1/chat/completions`;
  const body = { model: CHECKPOINT_ID, messages: CHAT_MESSAGES, max_tokens: 64, temperature: 0 };

  it('sends stream false', async () => {
    const { ctx, mock } = makeContext({ [KEY]: { json: { choices: [] } } });
    await ctx.serve.chat(body);
    expect(onlyCall(mock).body).toStrictEqual({ ...body, stream: false });
  });

  it('sends stream false even when a caller asks for a stream through a cast', async () => {
    for (const stream of [true, 'true', 1, null, undefined]) {
      const { ctx, mock } = makeContext({ [KEY]: { json: { choices: [] } } });
      await ctx.serve.chat({ ...body, stream } as typeof body);
      expect((onlyCall(mock).body as Record<string, unknown>).stream).toBe(false);
    }
  });

  it('returns the answer object', async () => {
    const answer = {
      id: 'chatcmpl-1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'It ships on Friday.' } }],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    };
    const { ctx } = makeContext({ [KEY]: { json: answer } });
    expect(await ctx.serve.chat(body)).toEqual(answer);
  });

  it('returns an empty object for an answer that is not an object', async () => {
    for (const reply of [{ json: ['x'] }, { text: 'data: {"choices": []}' }, { json: null }]) {
      const { ctx } = makeContext({ [KEY]: reply });
      expect(await ctx.serve.chat(body)).toEqual({});
    }
  });

  it('is sent once, with no retry, because it is billed per token', async () => {
    const down = makeContext({ [KEY]: { status: 503, json: { detail: 'busy' } } });
    await failureOf(() => down.ctx.serve.chat(body));
    expect(down.mock.calls).toHaveLength(1);
    const offline = makeContext({ [KEY]: new TypeError('fetch failed') });
    const error = await failureOf(() => offline.ctx.serve.chat(body));
    expect(error.mayHaveHappened).toBe(true);
    expect(offline.mock.calls).toHaveLength(1);
  });

  it('only ever talks to the serving host', async () => {
    const { ctx, mock } = makeContext({ [KEY]: { json: { choices: [] } } });
    await ctx.serve.chat(body);
    expect(onlyCall(mock).url.origin).toBe(SERVE);
    expect(ctx.serve.openAiBaseUrl).toBe(`${SERVE}/v1`);
  });
});

describe('ServeClient.assertSameBaseUrl', () => {
  it('accepts the configured address with or without a trailing slash', () => {
    const { ctx } = makeContext();
    for (const reported of [`${SERVE}/v1`, `${SERVE}/v1/`, `${SERVE}/v1//`]) {
      expect(() => ctx.serve.assertSameBaseUrl(reported), reported).not.toThrow();
    }
  });

  it('accepts a missing address, because the default host is used then', () => {
    const { ctx } = makeContext();
    for (const reported of [undefined, null, '']) {
      expect(() => ctx.serve.assertSameBaseUrl(reported)).not.toThrow();
    }
  });

  it('accepts the configured address when the base URL was set with a trailing slash', () => {
    const { ctx } = makeContext({}, { config: { serveBaseUrl: `${SERVE}/` } });
    expect(ctx.serve.openAiBaseUrl).toBe(`${SERVE}/v1`);
    expect(() => ctx.serve.assertSameBaseUrl(`${SERVE}/v1`)).not.toThrow();
    expect(() => ctx.serve.assertSameBaseUrl(`${SERVE}/v1/`)).not.toThrow();
  });

  it('follows the configured address, not a fixed one', () => {
    const { ctx } = makeContext({}, { config: { serveBaseUrl: 'http://localhost:8787' } });
    expect(() => ctx.serve.assertSameBaseUrl('http://localhost:8787/v1')).not.toThrow();
    expect(() => ctx.serve.assertSameBaseUrl(`${SERVE}/v1`)).toThrow(FreesoloError);
  });

  it('refuses another host', () => {
    const { ctx } = makeContext();
    const others = [
      'https://evil.example/v1',
      'https://serve.freesolo.co.evil.example/v1',
      'https://evil-serve.freesolo.co/v1',
      'https://freesolo.co/v1',
      `${PLATFORM}/v1`,
      `${FLASH}/v1`,
      'https://serve.freesolo.co:8443/v1',
      'https://serve.freesolo.co@evil.example/v1',
    ];
    for (const reported of others) {
      expect(() => ctx.serve.assertSameBaseUrl(reported), reported).toThrow(FreesoloError);
    }
  });

  it('refuses another path', () => {
    const { ctx } = makeContext();
    const others = [
      SERVE,
      `${SERVE}/`,
      `${SERVE}/v2`,
      `${SERVE}/v1/extra`,
      `${SERVE}/api/v1`,
      `${SERVE}/V1`,
      `${SERVE}/v1x`,
    ];
    for (const reported of others) {
      expect(() => ctx.serve.assertSameBaseUrl(reported), reported).toThrow(FreesoloError);
    }
  });

  it('refuses http', () => {
    const { ctx } = makeContext();
    expect(() => ctx.serve.assertSameBaseUrl('http://serve.freesolo.co/v1')).toThrow(FreesoloError);
  });

  it('refuses junk', () => {
    const { ctx } = makeContext();
    const junk: unknown[] = [
      'not a url',
      'serve.freesolo.co/v1',
      '//serve.freesolo.co/v1',
      '/v1',
      'javascript:alert(1)',
      42,
      0,
      true,
      false,
      {},
      [],
      [`${SERVE}/v1`],
      { href: `${SERVE}/v1` },
      new URL(`${SERVE}/v1`),
    ];
    for (const reported of junk) {
      expect(() => ctx.serve.assertSameBaseUrl(reported), String(reported)).toThrow(FreesoloError);
    }
  });

  it('refuses with a guardrail error that says the request was not sent', () => {
    const { ctx, mock } = makeContext();
    let caught: unknown;
    try {
      ctx.serve.assertSameBaseUrl('https://evil.example/v1');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FreesoloError);
    const error = caught as FreesoloError;
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'unknown_inference_host' });
    expect(error.message).toContain(`${SERVE}/v1`);
    expect(error.message).toContain('was not sent');
    expect(mock.calls).toHaveLength(0);
  });
});
