/**
 * Helpers shared by the tool groups: input schemas, id checks, job scope lookup,
 * and the `needs_attention` rule.
 */

import * as z from 'zod/v4';
import type { Job, JobScope, Json } from '../client/platform.js';
import { DASHBOARD_URL } from '../config.js';
import type { ToolContext } from '../context.js';
import { FreesoloError, invalidInput } from '../errors.js';
import { formatUsd, readCents } from '../format/money.js';
import { formatElapsed, formatTime } from '../format/time.js';
import { oneLine, safeStringify } from '../format/truncate.js';
import { removeTagCharacters } from '../format/untrusted.js';
import { redact, redactDeep } from '../redact.js';
import type { AnyToolDef } from './define.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID. Checked before any request so a typo never reaches the API. */
export function uuidInput(what: string) {
  return z
    .string()
    .trim()
    .regex(UUID_RE, `${what} must be a UUID, for example 3f2b8c1e-9a4d-4e7b-8c2a-5d6e7f8a9b0c`)
    .describe(`${what} (a UUID)`);
}

export const jobIdInput = uuidInput('job_id').describe(
  'Training job id (a UUID). Get it from freesolo_list_training_jobs.',
);
export const projectIdInput = uuidInput('project_id').describe(
  'Project id (a UUID). Get it from freesolo_list_projects.',
);

/** A Flash run id. Not a UUID. Letters, digits, dot, underscore and dash. */
export const runIdInput = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    'run_id may only contain letters, digits, ".", "_" and "-"',
  )
  .describe('Flash run id. Get it from freesolo_list_runs.');

const CHECKPOINT_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(?:final|step-(0|[1-9][0-9]{0,17}))$/;

export interface CheckpointRef {
  /** The full id, `RUN_ID/final` or `RUN_ID/step-N`. */
  checkpointId: string;
  runId: string;
}

/**
 * Parse `RUN_ID/final` or `RUN_ID/step-N`. A bare run id is rejected with a message
 * that says where to find checkpoint ids (PRD 10.5).
 */
export function parseCheckpointId(value: string): CheckpointRef {
  const trimmed = value.trim();
  const match = CHECKPOINT_RE.exec(trimmed);
  if (!match?.[1]) {
    const bare = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed);
    throw invalidInput(
      bare
        ? `"${trimmed}" is a run id, not a checkpoint id. A checkpoint id looks like ${trimmed}/final or ${trimmed}/step-100. Call freesolo_list_run_checkpoints to see the checkpoints of a run.`
        : 'checkpoint_id must look like RUN_ID/final or RUN_ID/step-N. Call freesolo_list_run_checkpoints to see the checkpoints of a run. For an Agent Training job, the delivered checkpoint id is in freesolo_get_training_job.',
    );
  }
  return { checkpointId: trimmed, runId: match[1] };
}

/** True for a full checkpoint id in the known form, `RUN_ID/final` or `RUN_ID/step-N`. */
export function isCheckpointId(value: string): boolean {
  return CHECKPOINT_RE.test(value);
}

export const checkpointIdInput = z
  .string()
  .trim()
  .min(3)
  .max(160)
  .describe(
    'Checkpoint id in the form RUN_ID/final or RUN_ID/step-N. A bare run id is not accepted.',
  );

export function asObject(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

export function asArray(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}

export function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The objects in a list. Anything that is not an array gives an empty list, and items that are not objects are dropped. */
export function records<T extends Json = Json>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter(isRecord) as T[]) : [];
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Redact an answer from Freesolo as soon as it arrives, before any text in it is cut
 * (PRD 9.6). `runTool` redacts the finished result once more, but that is too late for a
 * cut: a key that is cut in two leaves a piece that no redaction rule can recognize.
 * Use the answer as it came only for ids that go into a later request.
 */
export function redacted<T>(ctx: ToolContext, value: T): T {
  // Tag characters go first, as in the final pass: one inside a key would hide it from the rules.
  // Object keys keep theirs, so a tagged key cannot become the name of a real field.
  return redactDeep(value, [ctx.apiKey], { clean: removeTagCharacters, cleanKeys: false });
}

/** The same for one piece of text, for example a log, a file or an error message. */
export function redactedText(ctx: ToolContext, text: string): string {
  return redact(removeTagCharacters(text), [ctx.apiKey]);
}

/**
 * Every tool that changes or costs something. None of them is registered in read-only
 * mode (PRD 9.2). A test compares this list with the tool registry.
 */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'freesolo_create_project',
  'freesolo_start_training_job',
  'freesolo_send_job_message',
  'freesolo_stop_training_job',
  'freesolo_resume_training_job',
  'freesolo_deploy_training_job',
  'freesolo_deploy_checkpoint',
  'freesolo_undeploy_checkpoint',
  'freesolo_chat',
  'freesolo_cancel_run',
]);

/**
 * Keep items from the front while their JSON fits the budget. Always keeps the first one.
 * A list tool uses it to fit its structured data itself, so it knows exactly which items
 * the data holds and can say so. The general size cap in define.ts would otherwise cut the
 * list without the tool knowing.
 */
export function takeWithinBudget<T>(items: readonly T[], budget: number): T[] {
  const kept: T[] = [];
  let used = 2;
  for (const item of items) {
    const size = safeStringify(item).length + 1;
    if (kept.length > 0 && used + size > budget) break;
    kept.push(item);
    used += size;
  }
  return kept;
}

/**
 * Redact the finished views of a list, then keep items from the front while their JSON fits
 * the budget. finish() in define.ts redacts the data once more, and text that was safe before
 * a view joined its lines or cut a string can match a redaction pattern after it, which makes
 * the data longer than what was measured. Measuring the redacted views keeps the budget true.
 * Build both the text and the data from the returned items.
 */
export function fitList<T>(ctx: ToolContext, items: readonly T[], budget: number): T[] {
  return takeWithinBudget(redacted(ctx, [...items]), budget);
}

/** The write tools named in a text, in the order they first appear. */
export function writeToolsNamedIn(text: string): string[] {
  const named = text.match(/freesolo_[a-z0-9_]+/g) ?? [];
  return [...new Set(named)].filter((name) => WRITE_TOOL_NAMES.has(name));
}

function listOf(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Sentence to add after a hint that names tools. It is empty in standard mode, and when
 * none of the tools changes or costs something. In read-only mode it says which of the
 * named tools are not offered. It starts with a space, so it can follow any sentence.
 */
export function readOnlyNote(ctx: ToolContext, ...tools: string[]): string {
  if (ctx.config.mode !== 'read-only') return '';
  const hidden = [...new Set(tools)].filter((tool) => WRITE_TOOL_NAMES.has(tool));
  if (hidden.length === 0) return '';
  return ` This server is in read-only mode, so ${listOf(hidden)} ${hidden.length === 1 ? 'is' : 'are'} not offered here. Use a server in standard mode, or the dashboard at ${DASHBOARD_URL}.`;
}

const READ_ONLY_DESCRIPTION_MARK = ' This server is in read-only mode, so ';

/**
 * The tools of one group as this context should describe them. In read-only mode the
 * description of a read tool that names write tools gets one more sentence, which says that
 * those tools are not offered. In standard mode the list is returned as it is.
 */
export function describedForMode(ctx: ToolContext, tools: AnyToolDef[]): AnyToolDef[] {
  if (ctx.config.mode !== 'read-only') return tools;
  return tools.map((tool) => {
    if (tool.class !== 'read' || tool.description.includes(READ_ONLY_DESCRIPTION_MARK)) return tool;
    const hidden = writeToolsNamedIn(tool.description);
    if (hidden.length === 0) return tool;
    return {
      ...tool,
      description: `${tool.description}${READ_ONLY_DESCRIPTION_MARK}${listOf(hidden)} ${hidden.length === 1 ? 'is' : 'are'} not offered here.`,
    };
  });
}

/**
 * Most job routes need `projectId` and `trainingTaskId` as well as the job id. They are
 * read from the job itself, so no tool asks the caller for them. The stdio server remembers
 * them for the life of the process.
 */
export async function resolveJobScope(
  ctx: ToolContext,
  jobId: string,
  known?: Job,
): Promise<{ job?: Job; scope: JobScope }> {
  const cached = ctx.scopeCache?.get(jobId);
  if (cached && !known) return { scope: cached };
  const job = known ?? (await ctx.platform.getJob(jobId));
  const projectId = str(job.projectId);
  const trainingTaskId = str(job.trainingTaskId);
  if (!projectId || !trainingTaskId) {
    throw new FreesoloError({
      kind: 'upstream',
      backend: 'platform',
      message: `Freesolo returned training job ${jobId} without a project id or training task id, so this action cannot be sent.`,
    });
  }
  const scope = { projectId, trainingTaskId };
  ctx.scopeCache?.set(jobId, scope);
  return { job, scope };
}

export const LIVE_JOB_STATUSES: ReadonlySet<string> = new Set(['queued', 'running']);
export const RESUMABLE_JOB_STATUSES: ReadonlySet<string> = new Set([
  'blocked',
  'failed',
  'user_stopped',
]);
export const FINISHED_JOB_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'user_stopped',
  'cancelled',
]);

export interface Attention {
  needs_attention: boolean;
  reason?: 'blocked' | 'agent_question';
  /** The question or the blocking reason, as untrusted text. */
  detail?: string;
}

/**
 * The `needs_attention` rule (PRD 10.2, unknown U2).
 *
 * Phase 0 found no "question" flag on messages: a message is `{id, author, content,
 * createdAt, deliveredAt, answeredAt}` with author `agent` or `user`. So the rule is:
 *  - the job status is `blocked`, or
 *  - the job is still live (queued or running), the newest message is from the agent,
 *    and that message contains a question mark.
 * For a blocked job the detail is the job's own error or message. When it has neither, the
 * agent's last message is used, because that is most likely what the job waits on. The
 * agent's current step from the live progress is the last choice: it says what the agent
 * did, not why the job waits. This is
 * to be confirmed against a real question in Phase 4 (docs/api/FINDINGS.md).
 */
export function needsAttention(
  job: Job,
  messages: readonly Json[],
  view: LiveView = { messageIsProgress: false },
): Attention {
  const status = str(job.status) ?? '';
  const newest = records(messages)
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    .at(-1);
  const fromAgent = newest?.author === 'agent' ? str(newest.content) : undefined;
  if (status === 'blocked') {
    return {
      needs_attention: true,
      reason: 'blocked',
      detail:
        str(job.error) ??
        (view.messageIsProgress ? undefined : str(job.message)) ??
        fromAgent ??
        str(asObject(job.result).summary) ??
        view.live?.text ??
        'The job is blocked and waiting.',
    };
  }
  if (LIVE_JOB_STATUSES.has(status) && fromAgent?.includes('?')) {
    return { needs_attention: true, reason: 'agent_question', detail: fromAgent };
  }
  return { needs_attention: false };
}

/** "free run", "$75.00", or "unknown price". */
export function priceLabel(job: Json): string {
  if (job.freeRun === true) return 'free run';
  const cents = readCents(job.priceCents);
  return cents === undefined ? 'unknown price' : formatUsd(cents);
}

/** One line for a job in a list: name, status, model, price, age, id. */
export function jobLine(job: Job, nowMs: number): string {
  const name = oneLine(str(job.name) ?? '(unnamed job)', 60);
  // Freesolo sets these two, but a string of any length could come back. Keep each short.
  const status = oneLine(str(job.status) ?? 'unknown', 40);
  const model = oneLine(str(job.baseModel) ?? 'unknown model', 80);
  const elapsed = formatElapsed(job.startedAt ?? job.createdAt, job.finishedAt, nowMs);
  const created = formatTime(job.createdAt, nowMs, 'unknown start time');
  // A job that has not ended has not "run for" anything yet.
  const verb = status === 'queued' ? 'queued for' : status === 'running' ? 'running for' : 'ran';
  const jobId = oneLine(str(job.jobId) ?? 'unknown', 80);
  return `${name} | ${status} | ${model} | ${priceLabel(job)}${elapsed ? ` | ${verb} ${elapsed}` : ''} | created ${created} | job_id ${jobId}`;
}

/**
 * Progress of a job that has not finished. Phase 4 found that Freesolo leaves `result`
 * null until the job ends and sends progress as a JSON string in `liveStatus`. The same
 * string also arrives in `message`. Every field is optional: anything missing or of the
 * wrong type is left out, and a string that does not parse gives no progress at all.
 */
export interface LiveProgress {
  /** What the training agent is doing now. Written by the agent, so untrusted. */
  text?: string;
  hours_elapsed?: number;
  hours_limit?: number;
  gpu_hours_used?: number;
  gpu_hours_budget?: number;
  active_gpus?: number;
  runs: Json[];
  score_metric?: string;
  baseline_score?: number;
  frontier_score?: number;
  frontier_model?: string;
}

/** The live progress of a job, and whether its `message` is that same object rather than a sentence. */
export interface LiveView {
  live?: LiveProgress;
  messageIsProgress: boolean;
  /** When `message` is a progress object: the step written in that object, redacted. */
  messageStep?: string;
}

/** Longer than any progress object seen (about 5 KB), short enough to parse cheaply. */
const LIVE_STATUS_MAX_CHARS = 500_000;
const LIVE_STATUS_KEYS = ['runs', 'hours_elapsed', 'gpu_hours_used', 'baseline_score', 'turn'];

function parseLiveObject(value: unknown): Json | undefined {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text.startsWith('{') || text.length > LIVE_STATUS_MAX_CHARS) return undefined;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(parsed)) return undefined;
  return LIVE_STATUS_KEYS.some((key) => key in parsed) ? parsed : undefined;
}

function toProgress(live: Json): LiveProgress {
  return {
    text: str(live.text),
    hours_elapsed: num(live.hours_elapsed),
    hours_limit: num(live.hours_limit),
    gpu_hours_used: num(live.gpu_hours_used),
    gpu_hours_budget: num(live.gpu_hours_budget),
    active_gpus: num(live.active_gpu_count),
    runs: records(live.runs),
    score_metric: str(live.score_metric),
    baseline_score: num(live.baseline_score),
    frontier_score: num(live.frontier_score),
    frontier_model: str(live.frontier_model),
  };
}

/**
 * Read the live progress from the job exactly as Freesolo sent it, from `liveStatus` or
 * else `message`, and redact the parsed object before any of its text is cut. Parsing
 * comes first because redacting the JSON string can break it: a step that ends in
 * `Authorization: Bearer x` would lose its closing quote.
 */
export function readLiveProgress(ctx: ToolContext, jobAsSent: Job): LiveView {
  const fromMessage = parseLiveObject(jobAsSent.message);
  const raw = parseLiveObject(jobAsSent.liveStatus) ?? fromMessage;
  const messageText = fromMessage ? str(fromMessage.text) : undefined;
  return {
    live: raw ? redacted(ctx, toProgress(raw)) : undefined,
    messageIsProgress: fromMessage !== undefined,
    messageStep: messageText === undefined ? undefined : redactedText(ctx, messageText),
  };
}

/**
 * The job's `message` as plain text. When it holds the live progress object instead of a
 * sentence, this is the agent's current step from that object, so raw JSON is never shown.
 * Pass the redacted job.
 */
export function jobStatusText(job: Job, view: LiveView): string | undefined {
  return view.messageIsProgress ? view.messageStep : str(job.message);
}

/**
 * Scores of a job: untrained baseline, frontier model, best run so far. The finished
 * result wins. While the job runs, the live progress gives the same numbers. The metric
 * and model names are text from the job: show them only inside an untrusted block.
 */
export function jobScores(
  job: Job,
  live?: LiveProgress,
): {
  untrained?: number;
  frontier?: number;
  best?: number;
  metric?: string;
  frontier_model?: string;
} {
  const result = asObject(job.result);
  // A loop, not Math.max(...scores): a very long run list would overflow the call stack.
  const bestOf = (runs: Json[]) => {
    let top: number | undefined;
    for (const run of runs) {
      const score = num(run.score);
      if (score !== undefined && (top === undefined || score > top)) top = score;
    }
    return top;
  };
  const best = num(result.best_score) ?? bestOf(records(result.runs)) ?? bestOf(live?.runs ?? []);
  return {
    untrained: num(result.baseline_score) ?? live?.baseline_score,
    frontier: num(result.frontier_score) ?? live?.frontier_score,
    best,
    metric: str(result.score_metric) ?? live?.score_metric,
    frontier_model: str(result.frontier_model) ?? live?.frontier_model,
  };
}
