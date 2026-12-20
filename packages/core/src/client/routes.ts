/**
 * Every Freesolo endpoint this project is allowed to call, and the ones it must never call.
 *
 * Two independent checks run before any request leaves the process:
 *  1. Allowlist. The HTTP client only accepts a `Route` object from `ROUTES`. There is no
 *     way to pass it a free-form path.
 *  2. Denylist. The final method and path are matched against `FORBIDDEN_ROUTES` (PRD 7.3
 *     plus other state-changing routes found in the OpenAPI documents). If the allowlist
 *     is ever edited by mistake, this still refuses.
 */

import type { Backend } from '../errors.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * read: no side effects.
 * write-free: changes state, costs nothing.
 * billable: can cost money when sent without its dry-run flag.
 */
export type RouteClass = 'read' | 'write-free' | 'billable';

export interface Route {
  readonly backend: Backend;
  readonly method: HttpMethod;
  /** Path template. `{name}` parts are filled from `params` and percent-encoded. */
  readonly path: string;
  readonly class: RouteClass;
  /** False only for the public health route. */
  readonly auth: boolean;
  /** Default timeout in milliseconds. */
  readonly timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const HARD_TIMEOUT_MS = 60_000;
// The PRD allows 300 seconds. Claude clients give up on a tool call after 240, so stop a little earlier.
const EXPORT_TIMEOUT_MS = 230_000;

function route(
  backend: Backend,
  method: HttpMethod,
  path: string,
  routeClass: RouteClass,
  options: { auth?: boolean; timeoutMs?: number } = {},
): Route {
  return Object.freeze({
    backend,
    method,
    path,
    class: routeClass,
    auth: options.auth ?? true,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
}

export const ROUTES = Object.freeze({
  // Platform backend, https://api.freesolo.co (PRD 7.1)
  authVerify: route('platform', 'GET', '/api/auth/verify', 'read'),
  credits: route('platform', 'GET', '/api/billing/credits', 'read'),
  listProjects: route('platform', 'GET', '/api/projects', 'read'),
  createProject: route('platform', 'POST', '/api/projects', 'write-free'),
  getProject: route('platform', 'GET', '/api/projects/{project_id}', 'read'),
  researcherModels: route('platform', 'GET', '/api/training/researcher-models', 'read'),
  startJob: route('platform', 'POST', '/api/training/jobs', 'billable', {
    timeoutMs: HARD_TIMEOUT_MS,
  }),
  listJobs: route('platform', 'GET', '/api/training/jobs', 'read'),
  getJob: route('platform', 'GET', '/api/training/jobs/{job_id}', 'read'),
  jobPage: route('platform', 'GET', '/api/training/jobs/{job_id}/page', 'read'),
  listJobMessages: route('platform', 'GET', '/api/training/jobs/{job_id}/messages', 'read'),
  sendJobMessage: route('platform', 'POST', '/api/training/jobs/{job_id}/messages', 'write-free'),
  stopJob: route('platform', 'POST', '/api/training/jobs/{job_id}/stop', 'write-free'),
  resumeJob: route('platform', 'POST', '/api/training/jobs/{job_id}/resume', 'write-free'),
  deployJob: route('platform', 'POST', '/api/training/jobs/{job_id}/deploy', 'billable', {
    timeoutMs: HARD_TIMEOUT_MS,
  }),
  getJobDeployment: route('platform', 'GET', '/api/training/jobs/{job_id}/deploy', 'read'),
  uploadUrl: route('platform', 'POST', '/api/training/datasets/upload-url', 'write-free'),
  traceProjects: route('platform', 'GET', '/api/traces/projects', 'read'),
  exportTraces: route('platform', 'GET', '/api/traces/export', 'read', {
    timeoutMs: EXPORT_TIMEOUT_MS,
  }),

  // Flash control plane, https://flash.freesolo.co (PRD 7.2)
  health: route('flash', 'GET', '/v1/health', 'read', { auth: false, timeoutMs: 10_000 }),
  me: route('flash', 'GET', '/v1/me', 'read'),
  models: route('flash', 'GET', '/v1/models', 'read'),
  // The official CLI waits much longer for this list than for other reads.
  listEnvs: route('flash', 'GET', '/v1/envs', 'read', { timeoutMs: HARD_TIMEOUT_MS }),
  envFiles: route('flash', 'GET', '/v1/env-files/{env_id}', 'read'),
  listRuns: route('flash', 'GET', '/v1/runs', 'read'),
  getRun: route('flash', 'GET', '/v1/runs/{run_id}', 'read'),
  runLogs: route('flash', 'GET', '/v1/runs/{run_id}/logs', 'read', { timeoutMs: HARD_TIMEOUT_MS }),
  runCheckpoints: route('flash', 'GET', '/v1/runs/{run_id}/checkpoints', 'read'),
  cancelRun: route('flash', 'POST', '/v1/runs/{run_id}/cancel', 'write-free'),
  listDeployments: route('flash', 'GET', '/v1/deployments', 'read'),
  getRunDeployment: route('flash', 'GET', '/v1/runs/{run_id}/deploy', 'read'),
  deployRun: route('flash', 'POST', '/v1/runs/{run_id}/deploy', 'billable', {
    timeoutMs: HARD_TIMEOUT_MS,
  }),
  undeployRun: route('flash', 'DELETE', '/v1/runs/{run_id}/deploy', 'write-free'),
  runChat: route('flash', 'POST', '/v1/runs/{run_id}/chat', 'billable', {
    timeoutMs: HARD_TIMEOUT_MS,
  }),

  // Serving host, https://serve.freesolo.co. Not in the PRD. See docs/api/DRIFT.md.
  // The OpenAI-compatible route for deployed checkpoints lives here, not on api.freesolo.co.
  serveChat: route('serve', 'POST', '/v1/chat/completions', 'billable', {
    timeoutMs: HARD_TIMEOUT_MS,
  }),
} satisfies Record<string, Route>);

export type RouteName = keyof typeof ROUTES;

const ALLOWED = new Set<Route>(Object.values(ROUTES));

export function isAllowedRoute(candidate: unknown): candidate is Route {
  return ALLOWED.has(candidate as Route);
}

export function routeName(candidate: Route): RouteName | undefined {
  for (const [name, value] of Object.entries(ROUTES)) {
    if (value === candidate) return name as RouteName;
  }
  return undefined;
}

export interface ForbiddenRoute {
  /** `*` matches every method. */
  readonly methods: ReadonlyArray<HttpMethod> | '*';
  readonly pattern: RegExp;
  readonly why: string;
}

/**
 * Routes that must never be called. The first block is PRD 7.3 word for word.
 * The second block is every other state-changing route in the two OpenAPI documents
 * that this project has no use for.
 *
 * Patterns are anchored and match the path only (no query string). `POST /v1/runs` and
 * `POST /api/runs` are exact, so they do not catch the allowed `/v1/runs/{id}/cancel`.
 */
export const FORBIDDEN_ROUTES: ReadonlyArray<ForbiddenRoute> = Object.freeze([
  // PRD 7.3
  { methods: '*', pattern: /\/internal(\/|$)/i, why: 'internal machine-to-machine route' },
  {
    methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    pattern: /^\/api\/billing(\/|$)/i,
    why: 'billing change',
  },
  {
    // The only billing route this project reads is the credit balance.
    methods: ['GET'],
    pattern: /^\/api\/billing(?!\/credits\/?$)(\/|$)/i,
    why: 'billing route other than the credit balance',
  },
  { methods: ['DELETE'], pattern: /^\/v1\/envs\/.+/i, why: 'deletes an environment' },
  { methods: ['POST'], pattern: /^\/v1\/envs\/?$/i, why: 'publishes or overwrites an environment' },
  { methods: ['PUT'], pattern: /^\/v1\/env-seeds\/.+/i, why: 'seeds an environment' },
  { methods: ['POST'], pattern: /^\/v1\/runs\/?$/i, why: 'starts a manual training run' },
  {
    methods: ['PUT'],
    pattern: /^\/v1\/run-submissions\/.+/i,
    why: 'submits a manual training run',
  },
  { methods: ['POST'], pattern: /^\/api\/training\/secrets\/?$/i, why: 'writes project secrets' },
  { methods: ['POST'], pattern: /^\/api\/serving(\/|$)/i, why: 'serving control route' },
  { methods: ['POST'], pattern: /^\/api\/runs\/?$/i, why: 'creates a run record' },
  { methods: ['PATCH'], pattern: /^\/api\/runs\/.+/i, why: 'edits a run record' },

  // Found in the OpenAPI documents, not in the PRD, state-changing, not needed here.
  { methods: ['POST'], pattern: /^\/v1\/score-batches\/?$/i, why: 'submits a scoring batch' },
  { methods: ['DELETE'], pattern: /^\/v1\/score-batches\/.+/i, why: 'cancels a scoring batch' },
  { methods: ['POST'], pattern: /^\/v1\/runs\/[^/]+\/judge\/?$/i, why: 'runs a judge' },
  {
    methods: ['POST'],
    pattern: /^\/v1\/runs\/[^/]+\/export\/?$/i,
    why: 'exports weights to a third party',
  },
  { methods: ['POST'], pattern: /^\/v1\/env-files\/.+/i, why: 'environment file preview write' },
  { methods: ['DELETE'], pattern: /^\/v1\/run-submissions\/.+/i, why: 'cancels a run submission' },
  { methods: ['POST'], pattern: /^\/api\/evals\/runs\/?$/i, why: 'uploads an eval run' },
  { methods: ['POST'], pattern: /^\/api\/runs\/[^/]+\/wandb\/?$/i, why: 'edits a run record' },
  {
    methods: ['POST'],
    pattern: /^\/api\/training\/jobs\/[^/]+\/asked\/?$/i,
    why: 'writes into a job thread as the agent',
  },
  { methods: ['POST'], pattern: /^\/v1\/traces\/[^/]+\/scores\/?$/i, why: 'writes trace scores' },
  {
    methods: ['DELETE', 'PUT', 'PATCH'],
    pattern: /^\/api\/(orgs?|organizations?|account|users?|members?)(\/|$)/i,
    why: 'org or account change',
  },
]);

/** Returns the reason a method and path are forbidden, or undefined when they are not. */
export function forbiddenReason(method: string, path: string): string | undefined {
  const upper = method.toUpperCase();
  const clean = path.split(/[?#]/)[0] ?? path;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // Keep the raw path when it is not valid percent-encoding.
  }
  for (const entry of FORBIDDEN_ROUTES) {
    if (entry.methods !== '*' && !entry.methods.includes(upper as HttpMethod)) continue;
    if (entry.pattern.test(clean) || entry.pattern.test(decoded)) return entry.why;
  }
  return undefined;
}
