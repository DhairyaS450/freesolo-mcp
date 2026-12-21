/**
 * Read tools for Agent Training jobs (PRD 10.2): list, status digest, message thread and
 * deployment state.
 *
 * A job carries text written by the training agent or by third parties: messages, activity
 * rows, errors and summaries. In text that content goes inside an untrusted block. In data
 * it is wrapped with `untrustedData` (PRD 9.7).
 *
 * Lists are fitted to the result size limit here, newest items first, so the shared size
 * cap in `runTool` never has to cut the newest rows away.
 */

import * as z from 'zod/v4';
import type { Job, JobPage, Json } from '../client/platform.js';
import { DASHBOARD_URL } from '../config.js';
import type { ToolContext } from '../context.js';
import { type FreesoloError, isFreesoloError } from '../errors.js';
import { readCents } from '../format/money.js';
import { formatElapsed, formatTime, toEpochMs, toIso } from '../format/time.js';
import { oneLine, safeStringify, shrinkToBudget } from '../format/truncate.js';
import { UNTRUSTED_DESCRIPTION, untrustedBlock, untrustedData } from '../format/untrusted.js';
import { type AnyToolDef, defineTool } from './define.js';
import {
  type Attention,
  asObject,
  describedForMode,
  FINISHED_JOB_STATUSES,
  fitList,
  jobIdInput,
  jobLine,
  jobScores,
  jobStatusText,
  LIVE_JOB_STATUSES,
  type LiveProgress,
  needsAttention,
  priceLabel,
  projectIdInput,
  readLiveProgress,
  readOnlyNote,
  records,
  redacted,
  redactedText,
  resolveJobScope,
  str,
  takeWithinBudget,
  writeToolsNamedIn,
} from './shared.js';

const DEFAULT_JOB_LIMIT = 10;
const MAX_JOB_LIMIT = 50;
const DEFAULT_ACTIVITY_LIMIT = 15;
const MAX_ACTIVITY_LIMIT = 200;
const DEFAULT_MESSAGE_LIMIT = 20;
const MAX_MESSAGE_LIMIT = 100;

/** Characters one list may use inside structuredContent. The whole result is capped at 20,000. */
const DATA_BUDGET = 17_000;
/**
 * Characters the data of the job list may use in all, the list and the fields around it
 * together. The list gets less than DATA_BUDGET when the other fields need more room.
 */
const JOB_LIST_DATA_LIMIT = 19_000;

/**
 * The digest aims for about 1,500 characters at the default settings (PRD 11). Activity rows
 * share what the other lines leave of this budget, so long rows get narrower, not fewer.
 */
const DIGEST_TEXT_BUDGET = 1_900;
const ACTIVITY_LINE_MAX = 110;
const ACTIVITY_LINE_MIN = 64;
/** The digest keeps at least this much room for activity rows in structuredContent. */
const ACTIVITY_DATA_MIN = 1_500;
const DIGEST_DATA_BUDGET = 18_000;
const RESULT_DATA_BUDGET = 9_000;

/** Length of a question, blocking reason or error in the digest text. */
const DETAIL_TEXT_CHARS = 240;
/** Length of the training agent's summary in the digest text. */
const SUMMARY_TEXT_CHARS = 300;
/** Length of one free-text field in structuredContent. */
const DETAIL_DATA_CHARS = 2_000;
const ACTIVITY_DATA_CHARS = 1_000;
const PROMPT_DATA_CHARS = 500;

const MESSAGE_TEXT_CHARS = 600;
const MESSAGE_TEXT_BUDGET = 14_000;
/** `[time] author: ` in front of each message in the text. */
const MESSAGE_TEXT_OVERHEAD = 60;
const MESSAGE_DATA_CHARS = 4_000;
/** Keys, id and times of one message in structuredContent. */
const MESSAGE_DATA_OVERHEAD = 170;

/** Longest id, and longest checkpoint id, that is returned outside a labeled block. */
const ID_CHARS = 80;
const CHECKPOINT_CHARS = 200;

const MESSAGE_TIME_KEYS = ['createdAt', 'created_at'];
const ACTIVITY_TIME_KEYS = ['created_at', 'createdAt'];

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Free text from the API as a string. Objects become JSON. */
function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  return value == null ? '' : safeStringify(value);
}

/** Keep the start of a text and say how much was dropped. */
function cut(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}… [${text.length - limit} more characters]`;
}

/** ISO 8601 UTC, or the raw value when it is not a time this code can read. */
function isoOrRaw(value: unknown): string | null {
  return toIso(value) ?? (typeof value === 'string' && value.trim() !== '' ? value : null);
}

function firstValue(row: Json, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (row[key] != null) return row[key];
  }
  return undefined;
}

/**
 * Oldest first. Rows are sorted by time when every row has a readable time. Otherwise the
 * order the API gave is trusted (reversed when the API sends newest first).
 */
function oldestFirst<T extends Json>(
  rows: readonly T[],
  timeKeys: readonly string[],
  arrivesNewestFirst: boolean,
): T[] {
  const ordered = arrivesNewestFirst ? [...rows].reverse() : [...rows];
  const timed = ordered.map((row, index) => ({
    row,
    index,
    time: toEpochMs(firstValue(row, timeKeys)),
  }));
  if (timed.some((entry) => entry.time === undefined)) return ordered;
  return timed
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.index - b.index)
    .map((entry) => entry.row);
}

/**
 * The largest per-item length, at most `max`, at which all items together fit the budget.
 * Short items keep their full length, so only the long ones give way.
 */
function fitCap(lengths: readonly number[], budget: number, max: number, min: number): number {
  const sorted = lengths.map((length) => Math.min(length, max)).sort((a, b) => a - b);
  let remaining = budget;
  for (const [index, length] of sorted.entries()) {
    const share = Math.floor(remaining / (sorted.length - index));
    if (length > share) return Math.max(min, Math.min(max, share));
    remaining -= length;
  }
  return max;
}

interface NextStep {
  /** The tool to call next. */
  tool: string;
  /** False when that tool is not registered in this mode. */
  available: boolean;
  text: string;
}

function step(ctx: ToolContext, tool: string, text: string): NextStep {
  // The note covers the tool to call next and every other tool that the text names.
  const note = readOnlyNote(ctx, tool, ...writeToolsNamedIn(text));
  return { tool, available: readOnlyNote(ctx, tool) === '', text: `${text}${note}` };
}

/** A short string from Freesolo as one line of at most `limit` characters, or null. */
function short(value: unknown, limit: number): string | null {
  const text = str(value);
  return text ? oneLine(text, limit) : null;
}

/** The fields of a job that every job tool returns. Each string is kept to one short line. */
function jobSummary(job: Job, fallbackJobId?: string): Record<string, unknown> {
  return {
    job_id: short(job.jobId, ID_CHARS) ?? fallbackJobId ?? null,
    project_id: short(job.projectId, ID_CHARS),
    training_task_id: short(job.trainingTaskId, ID_CHARS),
    name: short(job.name, 200),
    status: short(job.status, 40),
    base_model: short(job.baseModel, 80),
    price_cents: readCents(job.priceCents) ?? null,
    free_run: typeof job.freeRun === 'boolean' ? job.freeRun : null,
    created_at: short(isoOrRaw(job.createdAt), 40),
    started_at: short(isoOrRaw(job.startedAt), 40),
    finished_at: short(isoOrRaw(job.finishedAt), 40),
    checkpoint_id: short(asObject(job.result).checkpoint_id, CHECKPOINT_CHARS),
  };
}

// ---------------------------------------------------------------------------------------
// freesolo_list_training_jobs
// ---------------------------------------------------------------------------------------

const listTrainingJobs = defineTool({
  name: 'freesolo_list_training_jobs',
  title: 'List Freesolo training jobs',
  description:
    'List Agent Training jobs, newest first, with name, status, base model, price and job_id. ' +
    'Use it to find a job_id or to see which jobs are queued, running, blocked or finished. Costs nothing. ' +
    'Blocked jobs are marked as needing attention. A running job can also be waiting on a question from ' +
    'the training agent, and only freesolo_get_training_job shows that. ' +
    'Next, call freesolo_get_training_job with a job_id for scores, recent activity and the next step.',
  class: 'read',
  input: z.strictObject({
    project_id: projectIdInput
      .optional()
      .describe(
        'Only list jobs of this project (a UUID from freesolo_list_projects). Leave it out to list jobs of every project.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_JOB_LIMIT)
      .default(DEFAULT_JOB_LIMIT)
      .describe(
        `How many jobs to return, newest first. 1 to ${MAX_JOB_LIMIT}. Default ${DEFAULT_JOB_LIMIT}.`,
      ),
  }),
  async handler(args, ctx) {
    const limit = args.limit ?? DEFAULT_JOB_LIMIT;
    const projectId = args.project_id;
    const now = ctx.now();
    const listed = await ctx.platform.listJobs({ limit, projectId });
    const listedJobs = records<Job>(listed).slice(0, limit);

    // The ids go into later requests, so they are remembered as Freesolo sent them.
    for (const job of listedJobs) {
      const jobId = str(job.jobId);
      const scopeProject = str(job.projectId);
      const trainingTaskId = str(job.trainingTaskId);
      if (jobId && scopeProject && trainingTaskId) {
        ctx.scopeCache?.set(jobId, { projectId: scopeProject, trainingTaskId });
      }
    }
    // Everything that is shown or returned is redacted first, before any text is cut.
    const jobs = redacted(ctx, listedJobs);

    const where = projectId ? ` in project ${projectId}` : '';
    const base = { count: jobs.length, limit, project_id: projectId ?? null };
    if (jobs.length === 0) {
      return {
        text: `No training jobs found${where}. To start one, get a price with freesolo_quote_training_job. That call is free.`,
        data: { ...base, jobs: [], blocked_job_ids: [] },
      };
    }

    const blocked = jobs.filter((job) => job.status === 'blocked');
    // Everything in the data except the job list, in the form finish() in define.ts sends it.
    // The ids are cut to a short line, and a cut can make text match a redaction pattern that
    // it did not match before, so they are redacted once more. The omitted count is measured
    // at the largest value it can have.
    const rest = redacted(ctx, {
      ...base,
      blocked_job_ids: blocked
        .map((job) => short(job.jobId, ID_CHARS))
        .filter((jobId): jobId is string => jobId !== null),
      jobs_omitted: jobs.length,
    });
    // fitList measures the summaries as finish() will send them, after the second redaction,
    // so the count of jobs the data holds is exact. The list gets what the other fields leave.
    const kept = fitList(
      ctx,
      jobs.map((job) => jobSummary(job)),
      Math.min(DATA_BUDGET, JOB_LIST_DATA_LIMIT - safeStringify(rest).length),
    );
    const omitted = jobs.length - kept.length;

    const lines = [
      `${plural(jobs.length, 'training job')}${where}, newest first.${
        blocked.length
          ? ` ${blocked.length} ${blocked.length === 1 ? 'is' : 'are'} blocked and ${blocked.length === 1 ? 'needs' : 'need'} attention.`
          : ''
      }`,
    ];
    for (const job of jobs) {
      lines.push(
        `${jobLine(job, now)}${job.status === 'blocked' ? ' | NEEDS ATTENTION (blocked)' : ''}`,
      );
    }
    if (jobs.length >= limit) {
      lines.push(
        limit < MAX_JOB_LIMIT
          ? `There may be older jobs. This call asked for ${limit}. Raise limit (max ${MAX_JOB_LIMIT}) to see more.`
          : `There may be older jobs. This tool lists at most ${MAX_JOB_LIMIT}. Pass project_id to narrow the list.`,
      );
    }
    if (omitted > 0) {
      lines.push(
        `structuredContent holds the newest ${kept.length} jobs to stay inside the size limit. The ${omitted} oldest are in this text only. Use a smaller limit or a project_id to get them as data.`,
      );
    }
    lines.push(
      'Call freesolo_get_training_job with a job_id for scores, recent activity and the next step.',
    );

    return {
      text: lines.join('\n'),
      data: {
        ...base,
        jobs: kept,
        blocked_job_ids: rest.blocked_job_ids,
        ...(omitted > 0 && { jobs_omitted: omitted }),
      },
    };
  },
});

// ---------------------------------------------------------------------------------------
// freesolo_get_training_job
// ---------------------------------------------------------------------------------------

function scoreText(value: number): string {
  return String(Number(value.toFixed(4)));
}

/** "12.4 of 30" or "12.4". */
function ofText(used: number | undefined, limit: number | undefined): string | undefined {
  if (used === undefined) return undefined;
  const round = (value: number) => String(Number(value.toFixed(1)));
  return limit === undefined ? round(used) : `${round(used)} of ${round(limit)}`;
}

/** Counts of the job's runs by state, from the live progress. */
function runCounts(live: LiveProgress): { total: number; scored: number; running: number } {
  return {
    total: live.runs.length,
    scored: live.runs.filter((run) => typeof run.score === 'number').length,
    running: live.runs.filter((run) => run.state === 'running').length,
  };
}

/** "Progress: 12.4 of 30 hours, 12.4 of 24 GPU hours, 3 GPUs active. Runs: 20 (17 scored, 3 running)." */
function progressSentence(live: LiveProgress): string | undefined {
  const hours = ofText(live.hours_elapsed, live.hours_limit);
  const gpu = ofText(live.gpu_hours_used, live.gpu_hours_budget);
  const parts = [
    hours && `${hours} hours`,
    gpu && `${gpu} GPU hours`,
    live.active_gpus !== undefined && `${plural(live.active_gpus, 'GPU')} active`,
  ].filter(Boolean);
  const counts = runCounts(live);
  const runs = counts.total
    ? `Runs: ${counts.total} (${counts.scored} scored, ${counts.running} running).`
    : undefined;
  if (!parts.length && !runs) return undefined;
  return [parts.length ? `Progress: ${parts.join(', ')}.` : undefined, runs]
    .filter(Boolean)
    .join(' ');
}

/** "Ran 6 hours, finished <time>.", "Running for 2 hours.", "Queued for 5 minutes." */
function elapsedSentence(job: Job, status: string, nowMs: number): string | undefined {
  const start = job.startedAt ?? job.createdAt;
  if (FINISHED_JOB_STATUSES.has(status)) {
    if (toEpochMs(job.finishedAt) === undefined) {
      return toEpochMs(start) === undefined ? undefined : `Started ${formatTime(start, nowMs)}.`;
    }
    const ran = formatElapsed(start, job.finishedAt, nowMs);
    return `${ran ? `Ran ${ran}, finished` : 'Finished'} ${formatTime(job.finishedAt, nowMs)}.`;
  }
  if (status === 'queued') {
    const waited = formatElapsed(job.createdAt ?? job.startedAt, undefined, nowMs);
    return waited ? `Queued for ${waited}.` : undefined;
  }
  const elapsed = formatElapsed(start, undefined, nowMs);
  if (!elapsed) return undefined;
  return status === 'running' ? `Running for ${elapsed}.` : `Started ${elapsed} ago.`;
}

/** Minute precision keeps activity rows short: `2026-12-17T23:45Z`. */
function shortTime(value: unknown): string {
  const iso = toIso(value);
  return iso ? `${iso.slice(0, 16)}Z` : '(no time)';
}

/** Width of one activity line, so the whole digest stays near its text budget. */
function activityLineWidth(rowCount: number, otherChars: number): number {
  const share = Math.floor((DIGEST_TEXT_BUDGET - otherChars) / Math.max(1, rowCount)) - 1;
  return Math.max(ACTIVITY_LINE_MIN, Math.min(ACTIVITY_LINE_MAX, share));
}

function messageRecord(message: Json, contentLimit: number): Record<string, unknown> {
  const author = str(message.author) ?? str(message.role);
  return {
    id: str(message.id) ?? null,
    author: author ? oneLine(author, 40) : null,
    content: cut(contentText(message.content), contentLimit),
    created_at: isoOrRaw(firstValue(message, MESSAGE_TIME_KEYS)),
    delivered_at: isoOrRaw(message.deliveredAt ?? message.delivered_at),
    answered_at: isoOrRaw(message.answeredAt ?? message.answered_at),
  };
}

function digestNextStep(
  ctx: ToolContext,
  status: string,
  attention: Attention,
  checkpointId: string | undefined,
): NextStep {
  if (attention.reason === 'agent_question') {
    return step(
      ctx,
      'freesolo_send_job_message',
      'Show the question to the user, then send their answer with freesolo_send_job_message.',
    );
  }
  if (status === 'blocked') {
    return step(
      ctx,
      'freesolo_resume_training_job',
      'Sort out what blocks the job with the user, then continue it with freesolo_resume_training_job. It can carry a message to the training agent.',
    );
  }
  if (status === 'failed') {
    return step(
      ctx,
      'freesolo_resume_training_job',
      'Go through the failure with the user, then continue the job with freesolo_resume_training_job.',
    );
  }
  if (status === 'user_stopped') {
    return step(
      ctx,
      'freesolo_resume_training_job',
      'The job was stopped. Continue it with freesolo_resume_training_job if the user wants that.',
    );
  }
  if (status === 'succeeded' && checkpointId) {
    return step(
      ctx,
      'freesolo_deploy_training_job',
      'Preview a deployment with freesolo_deploy_training_job (dry_run true).',
    );
  }
  if (status === 'succeeded') {
    return step(
      ctx,
      'freesolo_get_job_messages',
      'The job finished without a delivered checkpoint. Read the thread with freesolo_get_job_messages to see what the training agent reported.',
    );
  }
  if (status === 'cancelled') {
    return step(
      ctx,
      'freesolo_quote_training_job',
      'This job was cancelled. To train again, get a price with freesolo_quote_training_job. That call is free.',
    );
  }
  return step(
    ctx,
    'freesolo_get_training_job',
    LIVE_JOB_STATUSES.has(status)
      ? 'Nothing is needed now. Call freesolo_get_training_job again in a few minutes to see progress.'
      : 'Call freesolo_get_training_job again in a few minutes.',
  );
}

const getTrainingJob = defineTool({
  name: 'freesolo_get_training_job',
  title: 'Get a Freesolo training job',
  description:
    'Show the status digest of one Agent Training job. Use it to check progress, to see whether the job ' +
    'is waiting on the user, and to read scores and the delivered checkpoint. ' +
    'It returns status, base model, price, elapsed time, whether the job needs attention (blocked, or the ' +
    'training agent asked a question), scores (untrained, frontier, best so far), progress while it runs ' +
    '(hours and GPU hours used, runs, current step), the newest activity rows, ' +
    'and one suggested next tool. Costs nothing. It does not wait for the job, so call it again later to ' +
    `see progress. ${UNTRUSTED_DESCRIPTION}`,
  class: 'read',
  input: z.strictObject({
    job_id: jobIdInput,
    activity_limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_ACTIVITY_LIMIT)
      .default(DEFAULT_ACTIVITY_LIMIT)
      .describe(
        `How many of the newest activity rows to show. 1 to ${MAX_ACTIVITY_LIMIT}. Default ${DEFAULT_ACTIVITY_LIMIT}.`,
      ),
  }),
  async handler(args, ctx) {
    const jobId = args.job_id;
    const activityLimit = args.activity_limit ?? DEFAULT_ACTIVITY_LIMIT;
    const now = ctx.now();
    const jobAsSent = await ctx.platform.getJob(jobId);
    // Redact first, cut afterwards. The fields below are cut to fit, and a cut through the
    // middle of a key would leave a piece of it that the redactor cannot recognize.
    const job = redacted(ctx, jobAsSent);

    // The digest is still useful from the job record alone, so a failed page call is not fatal.
    let page: JobPage | undefined;
    let pageError: FreesoloError | undefined;
    try {
      // The scope ids go into the next request, so they are read from the job as it was sent.
      const { scope } = await resolveJobScope(ctx, jobId, jobAsSent);
      page = redacted(ctx, await ctx.platform.getJobPage(jobId, scope, activityLimit));
    } catch (error) {
      if (!isFreesoloError(error)) throw error;
      pageError = error;
    }
    const messagesLoaded = Array.isArray(page?.messages);
    const activityLoaded = Array.isArray(page?.activity);
    const messages = oldestFirst(records(page?.messages), MESSAGE_TIME_KEYS, false);
    const activity = oldestFirst(records(page?.activity), ACTIVITY_TIME_KEYS, true).slice(
      -activityLimit,
    );

    const status = str(job.status) ?? 'unknown';
    const result = asObject(job.result);
    const checkpointId = str(result.checkpoint_id);
    // Live progress is parsed from the job as it was sent, then redacted (see readLiveProgress).
    const view = readLiveProgress(ctx, jobAsSent);
    const attention = needsAttention(job, messages, view);
    const scores = jobScores(job, view.live);
    // Freesolo keeps live progress after the job ends too. It is shown only while it runs,
    // because the finished result is the record then.
    const live = FINISHED_JOB_STATUSES.has(status) ? undefined : view.live;
    const next = digestNextStep(ctx, status, attention, checkpointId);
    // A blocked job already shows its error as the blocking reason.
    const jobError = status === 'blocked' ? undefined : str(job.error);

    // a. Name, status, base model, price, elapsed time.
    const before = [
      `Training job "${oneLine(str(job.name) ?? '(unnamed job)', 60)}" (job_id ${jobId})`,
      [
        `Status: ${oneLine(status, 30)}.`,
        `Base model: ${oneLine(str(job.baseModel) ?? 'unknown', 60)}.`,
        `Price: ${priceLabel(job)}.`,
        elapsedSentence(job, status, now),
      ]
        .filter(Boolean)
        .join(' '),
    ];
    if (jobError) {
      before.push(
        untrustedBlock('error reported by the job', oneLine(jobError, DETAIL_TEXT_CHARS)),
      );
    }

    // b. Needs attention.
    if (attention.needs_attention) {
      const isQuestion = attention.reason === 'agent_question';
      before.push(
        isQuestion
          ? 'Needs attention: yes. The training agent asked a question and is waiting for an answer.'
          : 'Needs attention: yes. The job is blocked and waiting on the user.',
        untrustedBlock(
          isQuestion ? 'question from the training agent' : 'blocking reason',
          oneLine(attention.detail ?? '', DETAIL_TEXT_CHARS),
        ),
      );
    } else if (!messagesLoaded && LIVE_JOB_STATUSES.has(status)) {
      before.push(
        'Needs attention: not known. The message thread could not be loaded, so a waiting question cannot be ruled out.',
      );
    } else {
      before.push('Needs attention: no.');
    }

    // c. Scores. The numbers are plain. The metric and model names come from the job, and the
    // metric is written by the training agent, so they go in a data block.
    const scoreParts = [
      scores.untrained === undefined ? undefined : `untrained ${scoreText(scores.untrained)}`,
      scores.frontier === undefined ? undefined : `frontier ${scoreText(scores.frontier)}`,
      scores.best === undefined ? undefined : `best so far ${scoreText(scores.best)}`,
    ].filter(Boolean);
    if (scoreParts.length) {
      before.push(`Scores: ${scoreParts.join(', ')}.`);
      const labels = [
        scores.metric && `metric: ${oneLine(scores.metric, 60)}`,
        scores.frontier_model && `frontier model: ${oneLine(scores.frontier_model, 80)}`,
      ].filter(Boolean);
      if (labels.length) {
        before.push(untrustedBlock('score metric and frontier model', labels.join('; ')));
      }
    }

    // Progress while the job runs: time and GPU budget, runs, and the agent's current step.
    if (live) {
      const progress = progressSentence(live);
      if (progress) before.push(progress);
      // A blocked job can already show the same step as its blocking reason.
      if (live.text && !(attention.needs_attention && attention.detail === live.text)) {
        before.push(untrustedBlock('current step of the training agent', oneLine(live.text, 200)));
      }
    }

    // d. Delivered checkpoint, once the job has finished.
    if (FINISHED_JOB_STATUSES.has(status) && checkpointId) {
      before.push(`Delivered checkpoint: ${oneLine(checkpointId, 200)}`);
    } else if (status === 'succeeded') {
      before.push('Delivered checkpoint: none reported.');
    }

    // The summary the training agent wrote, so it can be quoted. A blocked job can already
    // show the same text as its blocking reason.
    const summary = str(result.summary);
    if (summary && !(attention.needs_attention && attention.detail === summary)) {
      before.push(
        untrustedBlock('summary from the training agent', oneLine(summary, SUMMARY_TEXT_CHARS)),
      );
    }

    // f. One next step. Built before the activity so the rows know how much room is left.
    const after = [`Next: ${next.text}`];

    // e. Newest activity rows, oldest first.
    const activityLabel = 'job activity';
    let activityLines: string[];
    if (pageError) {
      activityLines = [
        `Activity and messages could not be loaded, so this digest uses the job record only. ${oneLine(redactedText(ctx, pageError.message), 220)}`,
      ];
    } else if (!activityLoaded) {
      activityLines = ['Activity could not be read right now. Try again shortly.'];
    } else if (activity.length === 0) {
      activityLines = ['Activity: no rows yet.'];
    } else {
      const more =
        activity.length >= activityLimit && activityLimit < MAX_ACTIVITY_LIMIT
          ? '; more with activity_limit'
          : '';
      const header = `Activity (newest ${plural(activity.length, 'row')}, oldest first${more}):`;
      const otherChars =
        [...before, header, ...after].join('\n').length +
        untrustedBlock(activityLabel, '').length +
        1;
      const width = activityLineWidth(activity.length, otherChars);
      const rows = activity.map((row) =>
        oneLine(
          `${shortTime(firstValue(row, ACTIVITY_TIME_KEYS))} ${contentText(row.content)}`,
          width,
        ),
      );
      activityLines = [header, untrustedBlock(activityLabel, rows.join('\n'))];
    }

    const latest = messages.at(-1);
    const statusMessage = jobStatusText(job, view);
    const shrunkResult = shrinkToBudget(result, RESULT_DATA_BUDGET);
    const rest = {
      job: {
        ...jobSummary(job, jobId),
        // The prompt is free text. It may have been written by another person or a model.
        prompt: str(job.prompt)
          ? untrustedData('prompt of the job', cut(contentText(job.prompt), PROMPT_DATA_CHARS))
          : null,
        environment_slug: short(job.environmentSlug, 300),
        repo_url: short(job.repoUrl, 300),
        researcher_model: short(job.researcherModel, 80),
        thinking: typeof job.thinking === 'boolean' ? job.thinking : null,
      },
      needs_attention: attention.needs_attention,
      attention_reason: attention.reason ?? null,
      attention_detail: attention.needs_attention
        ? untrustedData(
            attention.reason === 'agent_question'
              ? 'question from the training agent'
              : 'blocking reason',
            cut(attention.detail ?? '', DETAIL_DATA_CHARS),
          )
        : null,
      scores: {
        untrained: scores.untrained ?? null,
        frontier: scores.frontier ?? null,
        best: scores.best ?? null,
        metric: scores.metric ? untrustedData('score metric', short(scores.metric, 60)) : null,
        frontier_model: scores.frontier_model
          ? untrustedData('frontier model', short(scores.frontier_model, 80))
          : null,
      },
      checkpoint_id: short(checkpointId, CHECKPOINT_CHARS),
      progress: live
        ? {
            hours_elapsed: live.hours_elapsed ?? null,
            hours_limit: live.hours_limit ?? null,
            gpu_hours_used: live.gpu_hours_used ?? null,
            gpu_hours_budget: live.gpu_hours_budget ?? null,
            active_gpus: live.active_gpus ?? null,
            runs: runCounts(live),
            current_step: live.text
              ? untrustedData('current step of the training agent', cut(live.text, 300))
              : null,
          }
        : null,
      // The result holds text written by the training agent, such as its summary. So the
      // whole object is labeled as data.
      result:
        job.result && typeof job.result === 'object'
          ? untrustedData('result of the job, written by the training agent', shrunkResult.value)
          : null,
    };
    const tail = {
      message_count: messagesLoaded ? messages.length : null,
      latest_message: latest
        ? untrustedData('latest job message', messageRecord(latest, DETAIL_DATA_CHARS))
        : null,
      next_step: next,
      dashboard_url: DASHBOARD_URL,
      error: jobError ? untrustedData('job error', cut(jobError, DETAIL_DATA_CHARS)) : null,
      status_message: statusMessage
        ? untrustedData('job status message', cut(statusMessage, DETAIL_DATA_CHARS))
        : null,
      messages_loaded: messagesLoaded,
      activity_loaded: activityLoaded,
      ...(shrunkResult.truncated && {
        result_note: `The result object was shortened to fit the size limit: ${shrunkResult.notes.join('; ')}`,
      }),
      ...(pageError && { page_error: { kind: pageError.kind, message: pageError.message } }),
    };

    // Activity rows get the room the other fields leave. The newest rows are kept.
    const room = Math.max(
      ACTIVITY_DATA_MIN,
      DIGEST_DATA_BUDGET - safeStringify(rest).length - safeStringify(tail).length,
    );
    const activityRows = activity.map((row) => ({
      id: str(row.id) ?? null,
      created_at: isoOrRaw(firstValue(row, ACTIVITY_TIME_KEYS)),
      content: cut(contentText(row.content), ACTIVITY_DATA_CHARS),
    }));
    const keptRows = takeWithinBudget([...activityRows].reverse(), room).reverse();
    const omittedRows = activityRows.length - keptRows.length;
    if (omittedRows > 0) {
      activityLines.push(
        `structuredContent holds the newest ${plural(keptRows.length, 'activity row')} to stay inside the size limit. The ${omittedRows} older ones are in this text only.`,
      );
    }

    return {
      text: [...before, ...activityLines, ...after].join('\n'),
      data: {
        ...rest,
        activity: untrustedData(activityLabel, keptRows),
        activity_returned: keptRows.length,
        activity_omitted: omittedRows,
        ...tail,
      },
    };
  },
});

// ---------------------------------------------------------------------------------------
// freesolo_get_job_messages
// ---------------------------------------------------------------------------------------

const getJobMessages = defineTool({
  name: 'freesolo_get_job_messages',
  title: 'Get Freesolo job messages',
  description:
    'Read the message thread between the user and the training agent of one Agent Training job. ' +
    'It returns the newest messages, oldest first. Use it to read a question from the agent in full, or to ' +
    'review what was said. Costs nothing. To reply, call freesolo_send_job_message. For status and scores, ' +
    `call freesolo_get_training_job. ${UNTRUSTED_DESCRIPTION}`,
  class: 'read',
  input: z.strictObject({
    job_id: jobIdInput,
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_MESSAGE_LIMIT)
      .default(DEFAULT_MESSAGE_LIMIT)
      .describe(
        `How many of the newest messages to return. 1 to ${MAX_MESSAGE_LIMIT}. Default ${DEFAULT_MESSAGE_LIMIT}.`,
      ),
  }),
  async handler(args, ctx) {
    const jobId = args.job_id;
    const limit = args.limit ?? DEFAULT_MESSAGE_LIMIT;
    const now = ctx.now();
    const { scope } = await resolveJobScope(ctx, jobId);
    // Redact first, cut afterwards: each message is cut to fit further down.
    const listed = redacted(ctx, await ctx.platform.listJobMessages(jobId, scope));
    const all = oldestFirst(records(listed), MESSAGE_TIME_KEYS, false);
    const total = all.length;
    const ids = {
      job_id: jobId,
      project_id: scope.projectId,
      training_task_id: scope.trainingTaskId,
    };
    const replyHint =
      ctx.config.mode === 'read-only'
        ? 'For status and scores, call freesolo_get_training_job. This server is in read-only mode, so it cannot send a reply.'
        : 'To reply, call freesolo_send_job_message. For status and scores, call freesolo_get_training_job.';

    if (total === 0) {
      return {
        text: `Training job ${jobId} has no messages yet. ${replyHint}`,
        data: {
          ...ids,
          total: 0,
          returned: 0,
          omitted: 0,
          limit,
          newest_author: null,
          messages: untrustedData('job messages', []),
        },
      };
    }

    // Fit the newest messages into structuredContent first. The text shows the same ones.
    const newest = all.slice(-limit);
    const lengths = newest.map((message) => contentText(message.content).length);
    const dataCap = fitCap(
      lengths,
      Math.max(2_000, DATA_BUDGET - newest.length * MESSAGE_DATA_OVERHEAD),
      MESSAGE_DATA_CHARS,
      200,
    );
    const keptData = takeWithinBudget(
      [...newest].reverse().map((message) => messageRecord(message, dataCap)),
      DATA_BUDGET,
    ).reverse();
    const kept = newest.slice(newest.length - keptData.length);
    const returned = kept.length;
    const omitted = total - returned;
    const droppedForSize = newest.length - returned;

    const textCap = fitCap(
      kept.map((message) => contentText(message.content).length),
      Math.max(1_000, MESSAGE_TEXT_BUDGET - returned * MESSAGE_TEXT_OVERHEAD),
      MESSAGE_TEXT_CHARS,
      80,
    );
    let cutInText = 0;
    const entries = kept.map((message) => {
      const content = contentText(message.content).replace(/\s+/g, ' ').trim();
      if (content.length > textCap) cutInText += 1;
      const author = oneLine(str(message.author) ?? str(message.role) ?? 'unknown author', 40);
      const time = formatTime(firstValue(message, MESSAGE_TIME_KEYS), now, 'unknown time');
      return `[${time}] ${author}: ${oneLine(content, textCap)}`;
    });

    const lines = [
      `Training job ${jobId}: showing the newest ${returned} of ${plural(total, 'message')}, oldest first.`,
    ];
    if (omitted > 0) {
      const how =
        droppedForSize > 0
          ? 'Some were left out to stay inside the size limit.'
          : limit < MAX_MESSAGE_LIMIT
            ? `Raise limit (max ${MAX_MESSAGE_LIMIT}) to see more.`
            : `This tool returns at most ${MAX_MESSAGE_LIMIT}. The rest are in the dashboard at ${DASHBOARD_URL}.`;
      lines.push(
        `${plural(omitted, 'older message')} ${omitted === 1 ? 'was' : 'were'} left out. ${how}`,
      );
    }
    if (cutInText > 0) {
      lines.push(
        `${plural(cutInText, 'long message')} ${cutInText === 1 ? 'is' : 'are'} cut to ${textCap} characters in this text.${
          dataCap > textCap ? ' structuredContent holds more of each.' : ''
        }`,
      );
    }
    lines.push(untrustedBlock('job messages', entries.join('\n')), replyHint);

    const newestMessage = kept.at(-1);
    return {
      text: lines.join('\n'),
      data: {
        ...ids,
        total,
        returned,
        omitted,
        limit,
        newest_author: short(newestMessage?.author, 40) ?? short(newestMessage?.role, 40),
        messages: untrustedData('job messages', keptData),
      },
    };
  },
});

// ---------------------------------------------------------------------------------------
// freesolo_get_job_deployment
// ---------------------------------------------------------------------------------------

const READY_STATE = 'ready';
/** The live answer for a job that was never deployed (docs/api/fixtures/platform-job-deployment). */
const UNKNOWN_RUN_DETAIL = /deployment service (?:doesn['’]?t|does not) know this run/i;

function isNeverDeployed(error: unknown): boolean {
  return (
    isFreesoloError(error) &&
    error.kind === 'not_found' &&
    error.status === 404 &&
    UNKNOWN_RUN_DETAIL.test(error.detail ?? '')
  );
}

function deploymentNextStep(
  ctx: ToolContext,
  state: string | undefined,
  checkpointId: string | undefined,
): NextStep {
  const checkpoint = checkpointId ? ` (checkpoint_id ${oneLine(checkpointId, 200)})` : '';
  switch (state) {
    case READY_STATE:
      return step(
        ctx,
        'freesolo_chat',
        checkpointId
          ? `Send a test message with freesolo_chat${checkpoint}. Chat is billed per token, so ask the user first.`
          : 'Get the checkpoint id from freesolo_get_training_job, then send a test message with freesolo_chat. Chat is billed per token, so ask the user first.',
      );
    case 'deploying':
      return step(
        ctx,
        'freesolo_get_job_deployment',
        `The deployment is still starting. Call freesolo_get_job_deployment again in a minute or two. Use freesolo_chat${checkpoint} once the state is ready.`,
      );
    case 'undeploying':
      return step(
        ctx,
        'freesolo_get_job_deployment',
        'The deployment is being taken down. Call freesolo_get_job_deployment again shortly.',
      );
    case 'failed':
      return step(
        ctx,
        'freesolo_deploy_training_job',
        'Check whether the checkpoint can deploy with freesolo_deploy_training_job (dry_run true).',
      );
    case 'undeployed':
    case 'dry_run':
      return step(
        ctx,
        'freesolo_deploy_training_job',
        'Preview a deployment with freesolo_deploy_training_job (dry_run true). The preview deploys nothing.',
      );
    default:
      return step(
        ctx,
        'freesolo_get_job_deployment',
        `Call freesolo_get_job_deployment again shortly, or open the dashboard at ${DASHBOARD_URL}.`,
      );
  }
}

function stateSentence(state: string | undefined): string {
  switch (state) {
    case undefined:
      return 'unknown. Freesolo did not report a state.';
    case READY_STATE:
      return 'ready. The checkpoint is deployed and can answer.';
    case 'deploying':
      return 'deploying. It is not ready yet.';
    case 'undeploying':
      return 'undeploying. It is being taken down.';
    case 'undeployed':
      return 'undeployed. Nothing is deployed right now.';
    case 'dry_run':
      return 'dry_run. Only a preview was recorded. Nothing is deployed.';
    case 'failed':
      return 'failed.';
    default:
      return `${state}. This tool does not know that state.`;
  }
}

const getJobDeployment = defineTool({
  name: 'freesolo_get_job_deployment',
  title: 'Get a Freesolo job deployment',
  description:
    'Show whether the checkpoint delivered by an Agent Training job is deployed, and in which state ' +
    '(deploying, ready, failed, undeployed). Costs nothing. Use it after freesolo_deploy_training_job to see ' +
    'when the deployment is ready. It does not wait, so call it again while the state is deploying. ' +
    'Once the state is ready, test the model with freesolo_chat and the checkpoint id. ' +
    'A job that was never deployed gets a normal answer that says so. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: z.strictObject({ job_id: jobIdInput }),
  async handler(args, ctx) {
    const jobId = args.job_id;
    const now = ctx.now();

    let payload: Json;
    try {
      payload = redacted(ctx, await ctx.platform.getJobDeployment(jobId));
    } catch (error) {
      if (!isNeverDeployed(error)) throw error;
      const next = step(
        ctx,
        'freesolo_deploy_training_job',
        'Preview a deployment with freesolo_deploy_training_job (dry_run true). The preview deploys nothing and says whether this job can be deployed.',
      );
      return {
        text: [
          `Training job ${jobId} has no deployment. The Freesolo deployment service does not know a run for this job, which is the answer for a job that was never deployed.`,
          'A job can only be deployed after it delivered a checkpoint. freesolo_get_training_job shows the checkpoint id.',
          `Next: ${next.text}`,
        ].join('\n'),
        data: {
          job_id: jobId,
          deployed: false,
          state: 'not_deployed',
          checkpoint_id: null,
          openai_base_url: null,
          deployment: null,
          next_step: next,
        },
      };
    }

    // `{checkpointId, deployment: {...}}` is the documented shape. A flat object is accepted too.
    const nested = payload.deployment;
    const deployment =
      nested && typeof nested === 'object' && !Array.isArray(nested) ? (nested as Json) : payload;
    const rawState =
      str(deployment.state) ?? str(deployment.status) ?? str(payload.state) ?? str(payload.status);
    const state = rawState ? oneLine(rawState, 40).toLowerCase() : undefined;
    const checkpointId =
      str(payload.checkpointId) ??
      str(payload.checkpoint_id) ??
      str(deployment.checkpoint_id) ??
      str(deployment.checkpointId);
    const baseModel = str(deployment.model);
    const openaiModel = str(deployment.openai_model) ?? str(deployment.openaiModel);
    const baseUrl =
      str(deployment.openai_base_url) ??
      str(deployment.openaiBaseUrl) ??
      str(payload.openai_base_url) ??
      str(payload.openaiBaseUrl);
    const requestedAt = deployment.requested_at ?? deployment.requestedAt;
    const updatedAt = deployment.updated_at ?? deployment.updatedAt;
    const verifiedAt = deployment.verified_at ?? deployment.verifiedAt;
    const errorText = contentText(deployment.error ?? deployment.detail).trim();
    const deployed = state === READY_STATE;
    const next = deploymentNextStep(ctx, state, checkpointId);

    const lines = [`Deployment of training job ${jobId}: ${stateSentence(state)}`];
    if (checkpointId) lines.push(`Checkpoint: ${oneLine(checkpointId, 200)}`);
    if (baseModel) lines.push(`Base model: ${oneLine(baseModel, 80)}`);
    if (baseUrl) lines.push(`OpenAI-compatible address: ${oneLine(baseUrl, 200)}`);
    const stamps: Array<[string, unknown]> = [
      ['Requested', requestedAt],
      ['Updated', updatedAt],
      ['Verified', verifiedAt],
    ];
    const times = stamps
      .filter(([, value]) => toEpochMs(value) !== undefined)
      .map(([label, value]) => `${label} ${formatTime(value, now)}.`);
    if (times.length) lines.push(times.join(' '));
    if (errorText) {
      lines.push(
        'Error reported by the deployment:',
        untrustedBlock('deployment error', oneLine(errorText, 300)),
      );
    }
    lines.push(`Next: ${next.text}`);

    return {
      text: lines.join('\n'),
      data: {
        job_id: jobId,
        deployed,
        state: state ?? null,
        checkpoint_id: short(checkpointId, CHECKPOINT_CHARS),
        openai_base_url: short(baseUrl, 200),
        base_model: short(baseModel, 80),
        openai_model: short(openaiModel, 200),
        requested_at: short(isoOrRaw(requestedAt), 40),
        updated_at: short(isoOrRaw(updatedAt), 40),
        verified_at: short(isoOrRaw(verifiedAt), 40),
        error: errorText
          ? untrustedData('deployment error', cut(errorText, DETAIL_DATA_CHARS))
          : null,
        // The record as Freesolo sent it. Its error and detail are free text, so the whole
        // object is labeled as data.
        deployment: untrustedData('deployment record from Freesolo', deployment),
        next_step: next,
      },
    };
  },
});

export function jobReadTools(ctx: ToolContext): AnyToolDef[] {
  return describedForMode(ctx, [
    listTrainingJobs,
    getTrainingJob,
    getJobMessages,
    getJobDeployment,
  ]);
}
