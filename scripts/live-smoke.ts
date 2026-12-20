/**
 * Live smoke test (PRD 13). Manual only. Never runs in CI.
 *
 *   LIVE=1 pnpm smoke:live            (the key comes from FREESOLO_API_KEY)
 *   LIVE=1 pnpm smoke:live --verbose  (also print each tool's text)
 *
 * It calls read tools and dry runs through the same code the MCP server uses, against
 * the real Freesolo API. It can not spend money:
 *
 *  - Every request passes through `guardedFetch` below. Only the two production origins
 *    are allowed: https, the exact host, the default port. A GET is allowed unless the
 *    route is on core's deny list. A POST is allowed on exactly three routes, each on its
 *    own host, and only when its body carries the dry-run flag set to true. A request
 *    given as a Request object is refused. Anything else throws before it leaves the
 *    machine.
 *  - Only the tools listed in PLAN are called. Start, chat, message, stop, resume,
 *    cancel, undeploy and project create are never called.
 *  - The balance, the free run flag, the job count and the deployment count are read
 *    before and after, and the script fails if any of them changed.
 *
 * The key is read from the environment, sent only by the core HTTP client, and never printed.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forbiddenReason } from '../packages/core/src/client/routes.js';
import { configFromEnv } from '../packages/core/src/config.js';
import { createContext, type ToolContext } from '../packages/core/src/context.js';
import { randomSecret } from '../packages/core/src/guardrails/token.js';
import { redact } from '../packages/core/src/redact.js';
import { runTool, type ToolCallResult } from '../packages/core/src/tools/define.js';
import { toolsFor } from '../packages/core/src/tools/index.js';

const PLATFORM = 'https://api.freesolo.co';
const FLASH = 'https://flash.freesolo.co';

/** The three POST routes that have a dry run. Each belongs to one host and is refused on the other. */
const DRY_RUN_POSTS: Array<{ origin: string; pattern: RegExp; flag: 'dryRun' | 'dry_run' }> = [
  { origin: PLATFORM, pattern: /^\/api\/training\/jobs$/, flag: 'dryRun' },
  { origin: PLATFORM, pattern: /^\/api\/training\/jobs\/[^/]+\/deploy$/, flag: 'dryRun' },
  { origin: FLASH, pattern: /^\/v1\/runs\/[^/]+\/deploy$/, flag: 'dry_run' },
];

/**
 * The network-level lock. It has its own rules for hosts, methods and dry runs, and it
 * does not rely on the allowlist that the core HTTP client applies. On top of its own
 * rules it asks core's deny list, so a route this project must never call is refused
 * here too, also when it is a GET.
 */
export function assertSafeRequest(method: string, url: URL, body: unknown): void {
  // The origin is the scheme, the host and the port together. Comparing it with the two
  // exact values refuses plain http, another host, and another port on the right host.
  if (url.origin !== PLATFORM && url.origin !== FLASH) {
    throw new Error(`live smoke refused a request to ${url.origin}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('live smoke refused a URL that carries a user name or a password');
  }
  const verb = method.toUpperCase();
  const forbidden = forbiddenReason(verb, url.pathname);
  if (forbidden) {
    throw new Error(`live smoke refused ${verb} ${url.pathname}: forbidden route (${forbidden})`);
  }
  if (verb === 'GET') return;
  if (verb === 'POST') {
    const rule = DRY_RUN_POSTS.find(
      (entry) => entry.origin === url.origin && entry.pattern.test(url.pathname),
    );
    const parsed = typeof body === 'string' ? safeParse(body) : undefined;
    if (rule && parsed && parsed[rule.flag] === true) return;
  }
  throw new Error(
    `live smoke refused ${verb} ${url.pathname}: only GET and dry-run POST are allowed`,
  );
}

function safeParse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Wrap a fetch function in the lock. Every request is checked before `send` is called.
 *
 * The request must come as a URL with separate options. A Request object carries its own
 * method and body, and the options do not show them: a POST inside a Request object would
 * look like a GET here. So a Request object is refused, whatever it holds.
 */
export function guardFetch(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) {
      throw new Error(
        'live smoke refused a request that was not given as a URL with separate options. ' +
          'A Request object carries its own method and body, and the lock cannot check them.',
      );
    }
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new Error('live smoke refused a request whose address is not a full URL');
    }
    assertSafeRequest(init?.method ?? 'GET', url, init?.body);
    // The URL that was checked is the URL that is sent. A redirect is never followed, so
    // the request cannot move on to a host or a route that was not checked.
    return send(url, { ...init, redirect: 'error' });
  };
}

const guardedFetch = guardFetch((input, init) => fetch(input, init));

interface Step {
  tool: string;
  args?: (state: SmokeState) => Record<string, unknown> | undefined;
  /** The demo job cannot be deployed, so an error result is the expected answer for some steps. */
  errorOk?: boolean;
}

interface SmokeState {
  projectId?: string;
  jobId?: string;
  traceProjectId?: string;
}

const QUOTE_PROMPT =
  'Live smoke test from freesolo-mcp. This is a dry run and starts nothing. Classify a customer support message as billing, bug, how-to or other.';

const PLAN: Step[] = [
  { tool: 'freesolo_whoami' },
  { tool: 'freesolo_get_credits' },
  { tool: 'freesolo_list_models' },
  { tool: 'freesolo_list_projects' },
  { tool: 'freesolo_list_training_jobs' },
  { tool: 'freesolo_get_training_job', args: (s) => (s.jobId ? { job_id: s.jobId } : undefined) },
  { tool: 'freesolo_get_job_messages', args: (s) => (s.jobId ? { job_id: s.jobId } : undefined) },
  {
    tool: 'freesolo_get_job_deployment',
    args: (s) => (s.jobId ? { job_id: s.jobId } : undefined),
    errorOk: true,
  },
  { tool: 'freesolo_list_runs' },
  { tool: 'freesolo_list_environments' },
  { tool: 'freesolo_list_deployments' },
  { tool: 'freesolo_list_trace_projects' },
  {
    tool: 'freesolo_export_traces',
    args: (s) => (s.traceProjectId ? { project_id: s.traceProjectId, limit: 3 } : undefined),
  },
  {
    tool: 'freesolo_quote_training_job',
    args: (s) => (s.projectId ? { project_id: s.projectId, prompt: QUOTE_PROMPT } : undefined),
  },
  {
    tool: 'freesolo_deploy_training_job',
    args: (s) => (s.jobId ? { job_id: s.jobId, dry_run: true } : undefined),
    errorOk: true,
  },
];

function pick(value: unknown, ...keys: string[]): unknown {
  let node: unknown = value;
  for (const key of keys) {
    if (Array.isArray(node)) node = node[Number(key)];
    else if (node && typeof node === 'object') node = (node as Record<string, unknown>)[key];
    else return undefined;
  }
  return node;
}

function learn(state: SmokeState, tool: string, result: ToolCallResult): void {
  const data = result.structuredContent;
  if (tool === 'freesolo_list_projects') {
    const projects = Array.isArray(data.projects)
      ? (data.projects as Array<Record<string, unknown>>)
      : [];
    const agent = projects.find((p) => (p.mode ?? p.train_mode) === 'agent') ?? projects[0];
    const id = agent?.project_id ?? agent?.id;
    if (typeof id === 'string') state.projectId = id;
  }
  if (tool === 'freesolo_list_training_jobs') {
    const id = pick(data, 'jobs', '0', 'job_id');
    if (typeof id === 'string') state.jobId = id;
  }
  if (tool === 'freesolo_list_trace_projects') {
    const first = pick(data, 'projects', '0');
    const id = pick(first, 'project_id') ?? pick(first, 'id');
    if (typeof id === 'string') state.traceProjectId = id;
  }
}

async function snapshot(ctx: ToolContext): Promise<string> {
  const [credits, jobs, deployments] = await Promise.all([
    ctx.platform.getCredits(),
    ctx.platform.listJobs({ limit: 50 }),
    ctx.flash.listDeployments(),
  ]);
  return JSON.stringify({
    balanceCents: credits.balanceCents,
    freeRunAvailable: credits.freeRunAvailable,
    jobs: jobs.length,
    deployments: deployments.length,
  });
}

async function main(argv: string[]): Promise<number> {
  if (process.env.LIVE !== '1') {
    console.error(
      'Refusing to run: set LIVE=1 to call the real Freesolo API. Only read tools and dry runs are called.',
    );
    return 2;
  }
  const apiKey = process.env.FREESOLO_API_KEY?.trim();
  if (!apiKey) {
    console.error('Refusing to run: FREESOLO_API_KEY is not set.');
    return 2;
  }
  const verbose = argv.includes('--verbose');
  // Production hosts only. Overrides from the environment are ignored on purpose.
  const { config } = configFromEnv({ FREESOLO_MCP_MODE: 'standard' }, process.cwd());
  const ctx = createContext({ config, apiKey, secret: randomSecret(), fetch: guardedFetch });
  const tools = toolsFor(ctx);

  const before = await snapshot(ctx);
  const state: SmokeState = {};
  let failures = 0;

  for (const step of PLAN) {
    const def = tools.find((tool) => tool.name === step.tool);
    if (!def) {
      console.log(`MISSING  ${step.tool} is not registered`);
      failures += 1;
      continue;
    }
    const args = step.args ? step.args(state) : {};
    if (args === undefined) {
      console.log(`SKIP     ${step.tool} (nothing on this account to call it with)`);
      continue;
    }
    const parsed = def.input.safeParse(args);
    if (!parsed.success) {
      console.log(`FAIL     ${step.tool} input did not validate`);
      failures += 1;
      continue;
    }
    const started = Date.now();
    const result = await runTool(def, parsed.data, ctx);
    const text = result.content.map((part) => part.text).join('\n');
    const kind = String(pick(result.structuredContent, 'error', 'kind') ?? '');
    const bad = result.isError === true && !step.errorOk;
    if (bad) failures += 1;
    const label = result.isError ? (step.errorOk ? 'OK (err)' : 'FAIL    ') : 'OK      ';
    console.log(
      `${label} ${step.tool} ${Date.now() - started} ms, ${text.length} chars${result.isError ? `, error kind ${kind}` : ''}`,
    );
    if (verbose || bad) console.log(redact(text, [apiKey]).replace(/^/gm, '    '));
    if (!result.isError) learn(state, step.tool, result);
    if (text.includes(apiKey) || JSON.stringify(result.structuredContent).includes(apiKey)) {
      console.log(`FAIL     ${step.tool} returned the API key`);
      failures += 1;
    }
  }

  const after = await snapshot(ctx);
  if (before === after) {
    console.log(`STATE    unchanged: ${after}`);
  } else {
    console.log(`FAIL     account state changed. before ${before} after ${after}`);
    failures += 1;
  }
  console.log(failures === 0 ? 'Live smoke passed.' : `Live smoke failed: ${failures} problem(s).`);
  return failures === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
