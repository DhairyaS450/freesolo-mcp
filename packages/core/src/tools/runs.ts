/**
 * Manual Flash run tools (PRD 10.3): list, status, logs, checkpoints, cancel.
 *
 * Facts from Phase 0 (docs/api/FINDINGS.md):
 *  - `GET /v1/runs` takes no query parameters, so `limit` and `status` are applied here.
 *  - Logs take a byte `offset` and return the next one. There is no server-side tail.
 *  - The test account had no manual runs, so item shapes come from the Flash source, not
 *    from a live response. Every field is read tolerantly.
 *  - Flash run routes never show the runs behind Agent Training jobs. A user key gets 404.
 */

import * as z from 'zod/v4';
import type { Json } from '../client/platform.js';
import type { ToolContext } from '../context.js';
import { isFreesoloError, rethrowWithHint, rewriteError } from '../errors.js';
import { formatUsd, usdToCents } from '../format/money.js';
import { formatElapsed, formatRelative, formatTime, toEpochMs, toIso } from '../format/time.js';
import { oneLine, safeStringify, tailLines, truncateTail } from '../format/truncate.js';
import { UNTRUSTED_DESCRIPTION, untrustedBlock, untrustedData } from '../format/untrusted.js';
import { REDACTED } from '../redact.js';
import { type AnyToolDef, defineTool, refuseIfCancelled } from './define.js';
import {
  asObject,
  describedForMode,
  isRecord,
  num,
  parseCheckpointId,
  readOnlyNote,
  redacted,
  redactedText,
  runIdInput,
  str,
  takeWithinBudget,
} from './shared.js';

/** States after which `cost_usd` is the settled charge. Same set as the Flash CLI. */
const SETTLED_STATES: ReadonlySet<string> = new Set([
  'done',
  'failed',
  'cancelled',
  'dry_run',
  'deployed',
]);
/** States a run can still leave. */
const LIVE_STATES: ReadonlySet<string> = new Set(['queued', 'provisioning', 'running']);

const LOG_CHAR_LIMIT = 15_000;
/** Largest serialized size of the log text in structuredContent, so `runTool` does not cut it again. */
const LOG_DATA_BUDGET = 17_500;
const MAX_CHECKPOINT_LINES = 50;
/** Characters the checkpoint list may use in structuredContent. The whole result is capped at 20,000. */
const CHECKPOINT_DATA_BUDGET = 17_500;
/** The most the checkpoint data may use in all, so the shared size cap in `runTool` never cuts it. */
const CHECKPOINT_DATA_LIMIT = 19_000;

/**
 * Bytes of log read before the offset the caller gives. A key that runs across the offset is
 * then in the page whole, so it can be found and hidden. A key is far shorter than this.
 */
const LOG_OVERLAP_BYTES = 256;
/** Anything shaped like a Freesolo key. The same pattern as in redact.ts. */
const KEY_SHAPE = /fslo_[A-Za-z0-9_-]{8,}/g;
/** The start of a Freesolo key at the very end of a page. A later page can hold the rest. */
const KEY_START_AT_END = /fslo_[A-Za-z0-9_-]{0,7}$/;
/**
 * "Bearer" and the first 1 to 7 characters of a token at the very end of a page. The redactor
 * hides a bearer token from 8 characters on, and a later page can hold the rest of this one.
 * Group 1 is the piece of the token.
 */
const BEARER_START_AT_END = /\bbearer[^\S\r\n\u2028\u2029]+([A-Za-z0-9._~+/=-]{1,7})$/i;
/** Characters at the end of a page searched for `BEARER_START_AT_END`, so a long page costs nothing. */
const BEARER_SEARCH_CHARS = 1024;
/** Shortest piece of the caller's key that is hidden. The same length as in redact.ts. */
const MIN_KEY_PIECE = 6;
/** Redaction never crosses one of these, so a line is the most one redaction can cover. */
const LINE_BREAK_CHARACTERS = ['\r', '\n', '\u2028', '\u2029'];
const LINE_BREAK = /[\r\n\u2028\u2029]/g;
/** How many places after the offset are tried as the end of a redaction, before the line end is used. */
const MAX_REDACTION_END_TRIES = 64;
/**
 * Characters on each side of the offset in which the end of a redaction is looked for. The
 * tries redact this part of the line only, so a very long line is not redacted again for each.
 */
const REDACTION_WINDOW = 16 * 1024;

const JOB_NOT_RUN_HINT =
  'Flash run tools only reach manual runs from freesolo_list_runs. The runs behind an Agent Training job are not visible here. Read a job with freesolo_get_training_job.';

function gpuLabel(run: Json): string | undefined {
  const allocated = str(asObject(run.remote).allocated_gpu);
  if (allocated) return allocated;
  const type = asObject(asObject(run.spec).gpu).type;
  if (Array.isArray(type)) return type.map(String).join(' | ') || undefined;
  return str(type);
}

interface RunView {
  run_id: string | null;
  state: string;
  model: string | null;
  algorithm: string | null;
  environment_id: string | null;
  project_id: string | null;
  gpu: string | null;
  created_at: string | null;
  updated_at: string | null;
  finished_at: string | null;
}

/** The fields this group shows for a run. Reads `spec` first, then top-level fallbacks. */
function viewRun(run: Json): RunView {
  const spec = asObject(run.spec);
  const environment = spec.environment ?? run.environment;
  const pick = (value: unknown, limit: number) => (str(value) ? oneLine(value, limit) : null);
  return {
    run_id: pick(run.run_id ?? run.id, 140),
    state: pick(run.state ?? run.status, 40) ?? 'unknown',
    model: pick(spec.model ?? run.model, 80),
    algorithm: pick(spec.algorithm ?? run.algorithm, 40),
    environment_id: pick(isRecord(environment) ? environment.id : environment, 300),
    project_id: pick(spec.project ?? run.project_id, 80),
    gpu: pick(gpuLabel(run), 80),
    created_at: toIso(run.created_at) ?? null,
    updated_at: toIso(run.updated_at) ?? null,
    finished_at: toIso(run.finished_at) ?? null,
  };
}

interface RunCost {
  /** The amount to show, in cents. Undefined when the run carries no cost field. */
  cents?: number;
  estimate: boolean;
  reason?: string;
}

/**
 * Which cost to show. Flash writes `cost_usd` only when a run ends, so a live run reports 0.
 * Until then the submit-time quote is the honest number, marked as an estimate. A failed run
 * with no measured cost also shows the quote. This is the rule the Flash CLI uses.
 */
function runCost(run: Json): RunCost {
  const state = str(run.state) ?? '';
  const settled = usdToCents(num(run.cost_usd));
  if (settled) {
    const open = !SETTLED_STATES.has(state);
    return {
      cents: settled,
      estimate: open,
      reason: open ? 'so far, the run has not finished' : undefined,
    };
  }
  const quote = usdToCents(num(run.expected_cost_usd) ?? num(run.estimated_cost_usd));
  if (quote !== undefined && (!SETTLED_STATES.has(state) || state === 'failed')) {
    return {
      cents: quote,
      estimate: true,
      reason: SETTLED_STATES.has(state)
        ? 'estimate, the cost was not measured'
        : 'estimate, the run is in progress',
    };
  }
  return { cents: settled, estimate: false };
}

function costData(run: Json, cost: RunCost): Record<string, unknown> {
  return {
    shown: cost.cents === undefined ? null : formatUsd(cost.cents),
    shown_cents: cost.cents ?? null,
    is_estimate: cost.estimate,
    cost_usd: num(run.cost_usd) ?? null,
    expected_cost_usd: num(run.expected_cost_usd) ?? null,
    estimated_cost_usd: num(run.estimated_cost_usd) ?? null,
  };
}

function costLine(cost: RunCost): string | undefined {
  if (cost.cents === undefined) return undefined;
  return cost.estimate
    ? `Cost: about ${formatUsd(cost.cents)} (${cost.reason}).`
    : `Cost: ${formatUsd(cost.cents)}.`;
}

function runTimeMs(run: Json): number | undefined {
  return toEpochMs(run.created_at) ?? toEpochMs(run.updated_at);
}

const listRuns = defineTool({
  name: 'freesolo_list_runs',
  title: 'List Flash runs',
  description:
    'List the manual Flash training runs this API key can see, newest first. Each line has the run id, ' +
    'state, model, algorithm and age. Use status to keep one state only, for example running, done, ' +
    'failed or cancelled. Costs nothing. Agent Training jobs are not listed here. Use ' +
    'freesolo_list_training_jobs for those. Next: freesolo_get_run with a run_id.',
  class: 'read',
  input: z.strictObject({
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe('How many runs to return, newest first. 1 to 100. Default 20.'),
    status: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .optional()
      .describe(
        'Only return runs in this state. Compared without regard to case. Known states: queued, provisioning, running, deployed, done, failed, cancelled, dry_run.',
      ),
  }),
  async handler(args, ctx) {
    const now = ctx.now();
    const runs = redacted(ctx, (await ctx.flash.listRuns()).filter(isRecord));
    const wanted = args.status?.toLowerCase();
    const matched = runs
      .filter((run) => wanted === undefined || viewRun(run).state.toLowerCase() === wanted)
      .map((run, index) => ({ run, index, time: runTimeMs(run) }))
      .sort((a, b) => {
        if (a.time !== undefined && b.time !== undefined && a.time !== b.time)
          return b.time - a.time;
        if (a.time === undefined && b.time !== undefined) return 1;
        if (a.time !== undefined && b.time === undefined) return -1;
        return a.index - b.index;
      })
      .map((entry) => entry.run);
    const shown = matched.slice(0, args.limit);
    const omitted = matched.length - shown.length;

    const states = new Map<string, number>();
    for (const run of runs) {
      const state = viewRun(run).state;
      states.set(state, (states.get(state) ?? 0) + 1);
    }
    const stateCounts = [...states.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );

    const lines: string[] = [];
    if (runs.length === 0) {
      lines.push(
        'No manual Flash runs were found for this API key.',
        'Manual runs are started with the flash CLI. Agent Training jobs are listed by freesolo_list_training_jobs.',
      );
    } else if (matched.length === 0) {
      lines.push(
        `No runs are in state "${oneLine(args.status, 40)}". ${runs.length} run${runs.length === 1 ? '' : 's'} in total.`,
        `States present: ${stateCounts.map(([state, count]) => `${state} (${count})`).join(', ')}.`,
      );
    } else {
      const filter = wanted === undefined ? '' : ` in state "${oneLine(args.status, 40)}"`;
      lines.push(
        `${matched.length} run${matched.length === 1 ? '' : 's'} matched${filter}. Showing ${shown.length}, newest first.` +
          (omitted > 0
            ? ` ${omitted} older ${omitted === 1 ? 'run was' : 'runs were'} left out by limit ${args.limit}.`
            : ''),
      );
      for (const run of shown) {
        const view = viewRun(run);
        const age = formatRelative(run.created_at ?? run.updated_at, now);
        lines.push(
          `  ${view.run_id ?? 'unknown id'} | ${view.state} | ${view.model ?? 'unknown model'} | ${view.algorithm ?? 'unknown algorithm'} | ${age ? `created ${age}` : 'age unknown'}`,
        );
      }
      lines.push('Next: freesolo_get_run with a run_id for status, timings and cost.');
    }

    return {
      text: lines.join('\n'),
      data: {
        total: runs.length,
        matched: matched.length,
        returned: shown.length,
        omitted,
        limit: args.limit,
        status_filter: args.status ?? null,
        states: Object.fromEntries(stateCounts),
        runs: shown.map((run) => {
          const view = viewRun(run);
          return {
            run_id: view.run_id,
            state: view.state,
            model: view.model,
            algorithm: view.algorithm,
            created_at: view.created_at,
            updated_at: view.updated_at,
          };
        }),
      },
    };
  },
});

const getRun = defineTool({
  name: 'freesolo_get_run',
  title: 'Get a Flash run',
  description:
    'Show one manual Flash run: state, model, algorithm, environment, timings, cost, and the error if it ' +
    'failed. Costs nothing. Works only for run ids from freesolo_list_runs, not for Agent Training jobs. ' +
    'Next: freesolo_get_run_logs for the log, freesolo_list_run_checkpoints for checkpoints that can be deployed. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: z.strictObject({ run_id: runIdInput }),
  async handler(args, ctx) {
    const now = ctx.now();
    const run = redacted(
      ctx,
      await ctx.flash
        .getRun(args.run_id)
        .catch((error) => rethrowWithHint(error, ['not_found'], JOB_NOT_RUN_HINT)),
    );
    const view = viewRun(run);
    const runId = view.run_id ?? args.run_id;
    const cost = runCost(run);
    const live = LIVE_STATES.has(view.state);

    const lines = [`Run ${runId}: ${view.state}.`];
    lines.push(
      `Model: ${view.model ?? 'unknown'}. Algorithm: ${view.algorithm ?? 'unknown'}. Environment: ${view.environment_id ?? 'none named'}.` +
        (view.gpu ? ` GPU: ${view.gpu}.` : ''),
    );
    const times = [`Created: ${formatTime(run.created_at, now)}.`];
    if (view.updated_at) times.push(`Updated: ${formatTime(run.updated_at, now)}.`);
    if (view.finished_at) times.push(`Finished: ${formatTime(run.finished_at, now)}.`);
    lines.push(times.join(' '));
    const elapsed = view.finished_at
      ? formatElapsed(run.created_at, run.finished_at, now)
      : live
        ? formatElapsed(run.created_at, undefined, now)
        : undefined;
    if (elapsed)
      lines.push(
        view.finished_at
          ? `Time from creation to finish: ${elapsed}.`
          : `Time since creation: ${elapsed}.`,
      );

    const heartbeat = asObject(run.last_heartbeat);
    const progress = [
      str(heartbeat.stage) ? `stage ${oneLine(heartbeat.stage, 40)}` : undefined,
      num(heartbeat.step) !== undefined ? `step ${num(heartbeat.step)}` : undefined,
      formatRelative(heartbeat.ts, now)
        ? `last heartbeat ${formatRelative(heartbeat.ts, now)}`
        : undefined,
    ].filter(Boolean);
    if (progress.length) lines.push(`Progress: ${progress.join(', ')}.`);
    const startup = asObject(run.startup);
    if (str(startup.detail)) {
      const typical = str(startup.typical_cold_start);
      lines.push(
        `Startup: ${oneLine(startup.detail, 200)}${typical ? ` (a cold start typically takes ${oneLine(typical, 40)})` : ''}.`,
      );
    }

    const costText = costLine(cost);
    if (costText) lines.push(costText);

    const deployments = Object.entries(asObject(run.deployments)).map(([checkpointId, record]) => ({
      checkpoint_id: oneLine(str(asObject(record).checkpoint_id) ?? checkpointId, 170),
      state: oneLine(str(asObject(record).state) ?? 'unknown', 40),
    }));
    if (deployments.length) {
      lines.push(
        `Deployments: ${deployments.map((item) => `${item.checkpoint_id} (${item.state})`).join(', ')}.`,
      );
    }
    const adapterRef = str(run.adapter_ref);
    if (adapterRef) lines.push(`Final checkpoint: ${oneLine(adapterRef, 170)}.`);

    const cancelReason = str(run.cancel_reason);
    if (cancelReason) lines.push(`Cancel reason: ${oneLine(cancelReason, 200)}.`);
    const failureClass = str(run.failure_class);
    if (failureClass) {
      lines.push(
        `Failure class: ${oneLine(failureClass, 40)}${failureClass === 'infra' ? ' (infrastructure, not the run itself)' : failureClass === 'job' ? " (the run's own code, config or memory needs)" : ''}.`,
      );
    }
    const error = str(run.error);
    if (error) lines.push(untrustedBlock(`Error text of run ${runId}`, oneLine(error, 1500)));

    const next = [
      'Next: freesolo_get_run_logs for the log, freesolo_list_run_checkpoints for checkpoints that can be deployed.',
    ];
    if (live && ctx.config.mode !== 'read-only') next.push('Stop it with freesolo_cancel_run.');
    lines.push(next.join(' '));

    return {
      text: lines.join('\n'),
      data: {
        ...view,
        run_id: runId,
        is_live: live,
        cost: costData(run, cost),
        failure_class: failureClass ? oneLine(failureClass, 40) : null,
        cancel_reason: cancelReason ? oneLine(cancelReason, 200) : null,
        error: error ? untrustedData(`error text of Flash run ${runId}`, error) : null,
        adapter_ref: adapterRef ? oneLine(adapterRef, 170) : null,
        deployments,
        // Only the three fields this tool reads. Anything else in the heartbeat is in `record`.
        last_heartbeat: isRecord(run.last_heartbeat)
          ? {
              stage: str(heartbeat.stage) ? oneLine(heartbeat.stage, 40) : null,
              step: num(heartbeat.step) ?? null,
              ts: toIso(heartbeat.ts) ?? null,
            }
          : null,
        record: untrustedData(`full record of Flash run ${runId}`, run),
      },
    };
  },
});

interface TailCut {
  /** The log text that is returned. */
  body: string;
  /** The note from `truncateTail`, when characters were cut. */
  note?: string;
  cutCharacters: number;
}

/**
 * Cut from the start with `truncateTail`. The limit drops further when the text is full of
 * characters that JSON has to escape (quotes, colour codes), so the copy in structuredContent
 * also stays inside the result size limit.
 */
function cutLogTail(text: string, hint: string): TailCut {
  let limit = LOG_CHAR_LIMIT;
  for (let round = 0; ; round++) {
    const cut = truncateTail(text, limit, hint);
    const body = cut.truncated ? text.slice(text.length - limit) : text;
    const size = safeStringify(body).length;
    if (size <= LOG_DATA_BUDGET || limit <= 1000 || round >= 5) {
      const note = cut.truncated
        ? cut.text.slice(0, cut.text.length - body.length).trim()
        : undefined;
      return { body, note, cutCharacters: cut.omitted };
    }
    limit = Math.max(
      1000,
      Math.floor(((Math.min(limit, text.length) * LOG_DATA_BUDGET) / size) * 0.95),
    );
  }
}

/** Bytes of one code point in UTF-8. A lone surrogate counts 3, as TextEncoder writes U+FFFD for it. */
function utf8Size(codePoint: number): number {
  return codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
}

/**
 * The index in `text` of the character that holds byte `bytes` of its UTF-8 form, so a cut
 * there never splits a character. Flash decodes a log with errors="replace", so a read that
 * starts inside a character gives one U+FFFD for each byte of it. When `startsInsideFile` is
 * true, up to three U+FFFD at the very start count one byte each for that reason.
 */
function charIndexAtByte(text: string, bytes: number, startsInsideFile: boolean): number {
  let used = 0;
  let index = 0;
  let leading = startsInsideFile ? 3 : 0;
  for (const character of text) {
    if (used >= bytes) break;
    const replaced = leading > 0 && character === '\uFFFD';
    leading = replaced ? leading - 1 : 0;
    const size = replaced ? 1 : utf8Size(character.codePointAt(0) ?? 0);
    if (used + size > bytes) break;
    used += size;
    index += character.length;
  }
  return index;
}

/**
 * Where a piece of a key at the very end of `text` begins, or `text.length` when there is
 * none. A piece is "fslo_" with up to 7 key characters, the start of the caller's key with
 * at least 6 characters, or the first 1 to 7 characters of a token after "Bearer ". The next
 * page can hold the rest of such a key.
 */
function keyPieceAtEnd(text: string, apiKey: string | undefined): number {
  let from = KEY_START_AT_END.exec(text)?.index ?? text.length;
  const bearer = BEARER_START_AT_END.exec(text.slice(-BEARER_SEARCH_CHARS));
  if (bearer?.[1]) from = Math.min(from, text.length - bearer[1].length);
  if (apiKey) {
    for (let length = apiKey.length - 1; length >= MIN_KEY_PIECE; length--) {
      if (text.endsWith(apiKey.slice(0, length))) {
        from = Math.min(from, text.length - length);
        break;
      }
    }
  }
  return from;
}

/** Replace a piece of a key at the very end of a page with the redaction marker. */
function hideKeyPieceAtEnd(text: string, apiKey: string | undefined): string {
  const from = keyPieceAtEnd(text, apiKey);
  return from < text.length ? `${text.slice(0, from)}${REDACTED}` : text;
}

interface Span {
  from: number;
  to: number;
}

/**
 * Where keys sit in a log page that was not redacted yet: the caller's key, anything shaped
 * like a Freesolo key, and a piece of a key at the very end of the page.
 */
function keySpans(text: string, apiKey: string | undefined): Span[] {
  const spans: Span[] = [];
  if (apiKey && apiKey.length >= MIN_KEY_PIECE) {
    for (let at = text.indexOf(apiKey); at !== -1; at = text.indexOf(apiKey, at + 1)) {
      spans.push({ from: at, to: at + apiKey.length });
    }
  }
  for (const match of text.matchAll(KEY_SHAPE)) {
    spans.push({ from: match.index, to: match.index + match[0].length });
  }
  const piece = keyPieceAtEnd(text, apiKey);
  if (piece < text.length) spans.push({ from: piece, to: text.length });
  return spans;
}

/** Start and end of the line that holds `at`. The end is the place of the line break. */
function lineAround(page: string, at: number): Span {
  let from = 0;
  if (at > 0) {
    for (const mark of LINE_BREAK_CHARACTERS) {
      from = Math.max(from, page.lastIndexOf(mark, at - 1) + 1);
    }
  }
  LINE_BREAK.lastIndex = at;
  const to = LINE_BREAK.exec(page)?.index ?? page.length;
  return { from, to };
}

/**
 * When a redaction runs across `cut`, for example an Authorization value, the place where it
 * ends. Otherwise `cut`. A redaction never crosses a line break, so only the line that holds
 * `cut` is checked: the line is redacted whole and in two parts, and the two must agree.
 *
 * Places after `cut` are tried in a window around it, not on the whole line, so a long line
 * costs a few passes, not one for each try. A place found there is checked once on the whole
 * line. When that check fails, or no place is found, the rest of the line is dropped.
 */
function redactionEnd(ctx: ToolContext, page: string, cut: number): number {
  const { from: lineStart, to: lineEnd } = lineAround(page, cut);
  if (cut <= lineStart || cut >= lineEnd) return cut;
  const line = page.slice(lineStart, lineEnd);
  const whole = redactedText(ctx, line);
  const splitsCleanly = (text: string, redactedWhole: string, at: number) =>
    redactedText(ctx, text.slice(0, at)) + redactedText(ctx, text.slice(at)) === redactedWhole;
  const inLine = cut - lineStart;
  if (splitsCleanly(line, whole, inLine)) return cut;

  const windowStart = Math.max(0, inLine - REDACTION_WINDOW);
  const window = line.slice(windowStart, Math.min(line.length, inLine + REDACTION_WINDOW));
  const windowWhole = window.length === line.length ? whole : redactedText(ctx, window);
  // A redaction ends where a letter or digit stops, so only such places are tried.
  let tries = 0;
  for (let at = inLine - windowStart + 1; at < window.length; at++) {
    if (/[A-Za-z0-9]/.test(window[at] ?? '')) continue;
    if (++tries > MAX_REDACTION_END_TRIES) break;
    if (!splitsCleanly(window, windowWhole, at)) continue;
    // A window can end inside a value, for example a quoted one, and then agree on a place
    // where the whole line does not. Such a place is never used.
    const place = windowStart + at;
    return window.length === line.length || splitsCleanly(line, whole, place)
      ? lineStart + place
      : lineEnd;
  }
  return lineEnd;
}

/**
 * Drop the part of a log page that comes before `cut`, the place of the caller's offset. When
 * a key or another redaction runs across that place, the cut moves to its end and the page
 * starts with the redaction marker instead. Give it the page before any redaction.
 */
function dropOverlap(ctx: ToolContext, page: string, cutAt: number): string {
  const spans = keySpans(page, ctx.apiKey);
  let cut = cutAt;
  // The last place `redactionEnd` gave. No redaction runs across it, so it is not checked again.
  let clean = -1;
  for (;;) {
    for (let moved = true; moved; ) {
      moved = false;
      for (const span of spans) {
        if (span.from < cut && cut < span.to) {
          cut = span.to;
          moved = true;
        }
      }
    }
    if (cut === clean) break;
    clean = redactionEnd(ctx, page, cut);
    if (clean === cut) break;
    cut = clean;
  }
  return `${cut > cutAt ? REDACTED : ''}${page.slice(cut)}`;
}

/** Explain a failed log read. Always throws. */
function explainLogError(error: unknown, offset: number | undefined, start: number | undefined) {
  if (
    isFreesoloError(error) &&
    error.kind === 'validation' &&
    offset !== undefined &&
    start !== undefined &&
    start < offset
  ) {
    throw rewriteError(error, {
      hint: `This tool asked Freesolo for the log from byte ${start}, ${offset - start} bytes before offset ${offset}, so that a key across the offset can be hidden whole.`,
    });
  }
  return rethrowWithHint(error, ['not_found'], JOB_NOT_RUN_HINT);
}

const getRunLogs = defineTool({
  name: 'freesolo_get_run_logs',
  title: 'Get Flash run logs',
  description:
    'Read the log of one manual Flash run. Returns the last tail_lines lines of the output, at most about ' +
    '15,000 characters. The result includes next_offset. Pass it as offset in a later call to get only ' +
    'output written after this point. Costs nothing. This tool does not wait or follow. Call it again to ' +
    'see newer output. Next: freesolo_get_run for the state. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: z.strictObject({
    run_id: runIdInput,
    tail_lines: z
      .number()
      .int()
      .min(1)
      .max(500)
      .default(100)
      .describe(
        'How many lines to return, counted from the end of what was read. 1 to 500. Default 100.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe(
        'Byte offset to start reading from. Use the next_offset value of an earlier call to read only newer output. Leave it out to read the whole log.',
      ),
  }),
  async handler(args, ctx) {
    // Redact first, cut afterwards. A cut through the middle of a key leaves a piece of it that
    // the redactor cannot recognize. The offset is such a cut, made by Freesolo. So the log is
    // read from a little before the offset, where a key across the offset is still whole, and
    // the part before the offset is dropped here, around any key. The tail cut comes last.
    // A read for an offset asks Flash to leave out the rotated older log, so the page is the
    // current log from byte `start` on. Invalid UTF-8 before the offset can then only move the
    // cut earlier, which shows a few bytes twice and never hides new output.
    const offset = args.offset;
    const overlap = offset !== undefined && offset > 0;
    const start = overlap ? Math.max(0, offset - LOG_OVERLAP_BYTES) : offset;
    const raw = await ctx.flash
      .getRunLogs(args.run_id, start, overlap ? { archives: false } : {})
      .catch((error) => explainLogError(error, offset, start));
    const rawLogs = typeof raw.logs === 'string' ? raw.logs : '';
    const state = oneLine(redactedText(ctx, str(raw.state) ?? 'unknown'), 40);
    const nextOffset = num(raw.offset) ?? null;
    const from = offset ?? 0;

    let page = rawLogs;
    if (offset !== undefined && start !== undefined && start < offset) {
      page = dropOverlap(ctx, rawLogs, charIndexAtByte(rawLogs, offset - start, start > 0));
    }
    // The end of a page can hold the first part of a key whose rest only the next page has.
    const logs = hideKeyPieceAtEnd(redactedText(ctx, page), ctx.apiKey);

    const tail = tailLines(logs, args.tail_lines);
    const cut = cutLogTail(
      tail.lines.join('\n'),
      `Ask for fewer tail_lines to get whole lines. The flash CLI prints the full log: flash runs log ${args.run_id}`,
    );
    const returnedLines = cut.body === '' ? 0 : cut.body.split('\n').length;
    const olderLines = tail.total - returnedLines;

    const offsetLine =
      nextOffset === null
        ? 'Freesolo did not return a next offset.'
        : `next_offset: ${nextOffset}. Pass it as offset to get only output written after this point.`;

    const lines: string[] = [];
    if (tail.total === 0) {
      lines.push(
        args.offset === undefined
          ? `Run ${args.run_id} (state ${state}) has no log output yet.`
          : `No new log output for run ${args.run_id} (state ${state}) since offset ${from}.`,
      );
    } else {
      lines.push(
        `Log of run ${args.run_id} (state ${state}): showing the last ${returnedLines} of ${tail.total} line${tail.total === 1 ? '' : 's'} read from offset ${from}.`,
      );
      if (cut.note) {
        lines.push(`${cut.note} The first line shown may be incomplete.`);
      } else if (olderLines > 0) {
        lines.push(
          `${olderLines} earlier line${olderLines === 1 ? ' was' : 's were'} left out by tail_lines ${args.tail_lines}. The most this tool returns is 500 lines.`,
        );
      }
      lines.push(untrustedBlock(`Log of Flash run ${args.run_id}`, cut.body));
    }
    lines.push(offsetLine);

    return {
      text: lines.join('\n'),
      data: {
        run_id: args.run_id,
        state,
        total_lines: tail.total,
        returned_lines: returnedLines,
        omitted_lines: olderLines,
        cut_characters: cut.cutCharacters,
        requested_offset: from,
        next_offset: nextOffset,
        logs: untrustedData(`log of Flash run ${args.run_id}`, cut.body),
      },
    };
  },
});

interface CheckpointView {
  checkpoint_id: string;
  step: number | null;
  is_final: boolean;
  saved_at: string | null;
  score: number | null;
  /** Fields this tool does not read. They are returned apart from the list, labeled as data. */
  extra?: Json;
}

const CHECKPOINT_TIME_KEYS = [
  'created_at',
  'saved_at',
  'updated_at',
  'uploaded_at',
  'last_modified',
  'timestamp',
  'time',
];
const CHECKPOINT_SCORE_KEYS = ['score', 'eval_score', 'mean_reward', 'reward'];
const CHECKPOINT_ID_KEYS = ['checkpoint_id', 'checkpoint', 'ref', 'id'];

function validCheckpointId(value: unknown): string | undefined {
  const text = str(value);
  if (!text) return undefined;
  try {
    return parseCheckpointId(text).checkpointId;
  } catch {
    return undefined;
  }
}

function readStep(value: unknown): number | undefined {
  const step =
    typeof value === 'string' && /^\d{1,18}$/.test(value.trim())
      ? Number(value.trim())
      : num(value);
  return step !== undefined && Number.isSafeInteger(step) && step >= 0 ? step : undefined;
}

/**
 * Read one checkpoint item. The item shape was not seen live: the Flash CLI only reads `step`.
 * So an id is taken when the item has a valid one, and built from the run id and step otherwise.
 */
function readCheckpoint(runId: string, item: unknown): CheckpointView | undefined {
  const record: Json =
    typeof item === 'number'
      ? { step: item }
      : typeof item === 'string'
        ? { checkpoint_id: item }
        : asObject(item);
  const given = CHECKPOINT_ID_KEYS.map((key) => validCheckpointId(record[key])).find(Boolean);
  const stepInId = given ? /\/step-(\d+)$/.exec(given)?.[1] : undefined;
  const step = readStep(record.step) ?? readStep(stepInId);
  const isFinal = given
    ? given.endsWith('/final')
    : record.final === true || record.step === 'final' || record.name === 'final';
  const checkpointId =
    given ??
    (isFinal ? `${runId}/final` : step !== undefined ? `${runId}/step-${step}` : undefined);
  if (!checkpointId) return undefined;

  const time = CHECKPOINT_TIME_KEYS.map((key) => toIso(record[key])).find(Boolean);
  const score = CHECKPOINT_SCORE_KEYS.map((key) => num(record[key])).find(
    (value) => value !== undefined,
  );
  const used = new Set([
    ...CHECKPOINT_ID_KEYS,
    ...CHECKPOINT_TIME_KEYS,
    ...CHECKPOINT_SCORE_KEYS,
    'step',
  ]);
  const extra = Object.fromEntries(Object.entries(record).filter(([key]) => !used.has(key)));
  return {
    checkpoint_id: checkpointId,
    step: isFinal ? null : (step ?? null),
    is_final: isFinal,
    saved_at: time ?? null,
    score: score ?? null,
    ...(Object.keys(extra).length > 0 && { extra }),
  };
}

const listRunCheckpoints = defineTool({
  name: 'freesolo_list_run_checkpoints',
  title: 'List checkpoints of a Flash run',
  description:
    'List the checkpoints of one manual Flash run that can be deployed. Checkpoint ids look like ' +
    'RUN_ID/step-N, and RUN_ID/final for the final one of a finished run. Costs nothing. Works only for ' +
    'run ids from freesolo_list_runs. The checkpoint of an Agent Training job is shown by ' +
    'freesolo_get_training_job. Next: freesolo_deploy_checkpoint with a checkpoint_id and dry_run true ' +
    'to preview a deployment.',
  class: 'read',
  input: z.strictObject({ run_id: runIdInput }),
  async handler(args, ctx) {
    const now = ctx.now();
    const items: unknown[] = redacted(
      ctx,
      await ctx.flash
        .listRunCheckpoints(args.run_id)
        .catch((error) => rethrowWithHint(error, ['not_found'], JOB_NOT_RUN_HINT)),
    );
    const seen = new Set<string>();
    const checkpoints: CheckpointView[] = [];
    let unreadable = 0;
    for (const item of items) {
      const view = readCheckpoint(args.run_id, item);
      if (!view) unreadable++;
      else if (!seen.has(view.checkpoint_id)) {
        seen.add(view.checkpoint_id);
        checkpoints.push(view);
      }
    }
    // Step order, with the final checkpoint last.
    checkpoints.sort(
      (a, b) => Number(a.is_final) - Number(b.is_final) || (a.step ?? 0) - (b.step ?? 0),
    );

    // The newest checkpoints are fitted into structuredContent here, so the shared size cap
    // never cuts the list. The final checkpoint is last, so it is kept too. The text shows
    // only checkpoints that the data also holds.
    const views = checkpoints.map(({ extra: _extra, ...view }) => view);
    const kept = takeWithinBudget([...views].reverse(), CHECKPOINT_DATA_BUDGET).reverse();
    const omitted = views.length - kept.length;
    const keptCheckpoints = checkpoints.slice(checkpoints.length - kept.length);

    const finalId = `${args.run_id}/final`;
    const lines: string[] = [];
    if (checkpoints.length === 0) {
      lines.push(
        `Run ${args.run_id} has no listed checkpoints yet.`,
        'A reinforcement learning run saves one at each save interval. A run that only does supervised fine-tuning lists none.',
        `A finished run can still have the final checkpoint ${finalId}. Check the state with freesolo_get_run.`,
      );
    } else {
      const shown = keptCheckpoints.slice(-MAX_CHECKPOINT_LINES);
      const hidden = checkpoints.length - shown.length;
      const where =
        omitted === 0
          ? ' All of them are in structuredContent.'
          : ` structuredContent holds the newest ${kept.length}. The oldest ${omitted} ${omitted === 1 ? 'is' : 'are'} in neither this text nor structuredContent, because of the size limit, and this tool has no paging. The flash CLI lists all of them: flash runs checkpoint ${args.run_id}`;
      lines.push(
        `Run ${args.run_id} has ${checkpoints.length} listed checkpoint${checkpoints.length === 1 ? '' : 's'}.` +
          (hidden > 0 ? ` Showing the newest ${shown.length}.${where}` : ''),
      );
      for (const checkpoint of shown) {
        const parts = [
          checkpoint.checkpoint_id,
          checkpoint.is_final ? 'final' : `step ${checkpoint.step ?? 'unknown'}`,
        ];
        if (checkpoint.saved_at) parts.push(`saved ${formatTime(checkpoint.saved_at, now)}`);
        if (checkpoint.score !== null) parts.push(`score ${checkpoint.score}`);
        lines.push(`  ${parts.join(' | ')}`);
      }
      if (!seen.has(finalId)) {
        lines.push(
          `A finished run also has the final checkpoint ${finalId}. Check the state with freesolo_get_run.`,
        );
      }
      lines.push(
        `Next: freesolo_deploy_checkpoint with one checkpoint_id and dry_run true to preview a deployment.${readOnlyNote(ctx, 'freesolo_deploy_checkpoint')}`,
      );
    }
    if (unreadable > 0) {
      lines.push(
        `${unreadable} item${unreadable === 1 ? '' : 's'} in the response had no step and no checkpoint id and ${unreadable === 1 ? 'was' : 'were'} skipped.`,
      );
    }

    const base = {
      run_id: args.run_id,
      count: checkpoints.length,
      skipped_items: unreadable,
      checkpoints: kept,
      ...(omitted > 0 && { checkpoints_omitted: omitted }),
      final_checkpoint_id: finalId,
      final_checkpoint_note: seen.has(finalId)
        ? 'Listed by Freesolo.'
        : 'Not in the list. It exists only once the run has finished. Check with freesolo_get_run.',
    };
    // Fields this tool does not read are kept out of the list and labeled once, as data. They
    // get the room the list leaves, for the checkpoints in the list only.
    const otherLabel = `fields of the checkpoints of Flash run ${args.run_id} that this tool does not read`;
    const extras = keptCheckpoints
      .filter((checkpoint) => checkpoint.extra !== undefined)
      .map((checkpoint): [string, unknown] => [checkpoint.checkpoint_id, checkpoint.extra]);
    const fitted = entriesWithin(
      extras,
      CHECKPOINT_DATA_LIMIT -
        safeStringify(base).length -
        safeStringify(untrustedData(otherLabel, {})).length -
        40,
    );

    return {
      text: lines.join('\n'),
      data: {
        ...base,
        ...(fitted.length > 0 && {
          other_fields: untrustedData(otherLabel, Object.fromEntries(fitted)),
        }),
        ...(fitted.length < extras.length && {
          other_fields_omitted: extras.length - fitted.length,
        }),
      },
    };
  },
});

/**
 * Entries from the front while their JSON fits the budget. Unlike `takeWithinBudget`, even
 * the first one is left out when it does not fit.
 */
function entriesWithin(
  entries: ReadonlyArray<[string, unknown]>,
  budget: number,
): Array<[string, unknown]> {
  const kept: Array<[string, unknown]> = [];
  let used = 2;
  for (const entry of entries) {
    const size = safeStringify(entry[0]).length + safeStringify(entry[1]).length + 2;
    if (used + size > budget) break;
    kept.push(entry);
    used += size;
  }
  return kept;
}

const cancelRun = defineTool({
  name: 'freesolo_cancel_run',
  title: 'Cancel a Flash run',
  description:
    'Cancel one manual Flash run that is queued or running. This stops the training and cannot be undone. ' +
    'The cancel itself costs nothing. Freesolo decides what the run has cost up to that point. Checkpoints ' +
    'saved before the cancel stay available. Ask the user before calling this. Works only for run ids from ' +
    'freesolo_list_runs. An Agent Training job is stopped with freesolo_stop_training_job instead. ' +
    'Next: freesolo_get_run to confirm the state.',
  class: 'write-free',
  destructive: true,
  idempotent: true,
  input: z.strictObject({ run_id: runIdInput }),
  async handler(args, ctx, call) {
    let run: Json;
    // Checked directly before the request. A cancel request that was sent is never aborted.
    refuseIfCancelled(call, `the cancel request for run ${args.run_id} was not sent`);
    try {
      run = redacted(ctx, await ctx.flash.cancelRun(args.run_id));
    } catch (error) {
      if (isFreesoloError(error) && error.kind === 'not_found') {
        rethrowWithHint(
          error,
          ['not_found'],
          `Run ${args.run_id} was not cancelled. This tool only cancels manual Flash runs from freesolo_list_runs. An Agent Training job is stopped with freesolo_stop_training_job and its job_id.`,
        );
      }
      rethrowWithHint(
        error,
        ['timeout', 'network'],
        `Call freesolo_get_run with run_id ${args.run_id} to see whether the run was cancelled before trying again.`,
      );
    }
    const view = viewRun(run);
    const state = str(run.state) ? view.state : undefined;
    const cost = runCost(run);
    const cancelReason = str(run.cancel_reason);
    const cleaning = Object.entries(asObject(run.deployments))
      .filter(([, record]) => asObject(record).state === 'undeploying')
      .map(([checkpointId]) => oneLine(checkpointId, 170));

    const lines: string[] = [];
    if (state === 'cancelled') {
      lines.push(`Run ${args.run_id} is cancelled. Freesolo reports state: cancelled.`);
      if (cancelReason) lines.push(`Reason on record: ${oneLine(cancelReason, 200)}.`);
    } else if (state !== undefined && SETTLED_STATES.has(state)) {
      lines.push(
        `Run ${args.run_id} had already ended. Freesolo reports state: ${state}. Nothing was cancelled.`,
      );
    } else if (state !== undefined) {
      lines.push(
        `Freesolo accepted the cancel request for run ${args.run_id}, and reports state: ${state}. The run may take a moment to stop.`,
      );
    } else {
      lines.push(
        `Freesolo answered the cancel request for run ${args.run_id} but did not report a state.`,
      );
    }
    if (cleaning.length) {
      lines.push(
        `Freesolo is still removing ${cleaning.length === 1 ? 'a deployment' : 'deployments'} of this run: ${cleaning.join(', ')}.`,
      );
    }
    const costText = costLine(cost);
    if (costText) lines.push(costText);
    lines.push(
      'Checkpoints saved before the cancel can still be deployed. List them with freesolo_list_run_checkpoints. Confirm the state with freesolo_get_run.',
    );

    return {
      text: lines.join('\n'),
      data: {
        run_id: args.run_id,
        state: state ?? null,
        cancelled: state === 'cancelled',
        already_ended: state !== undefined && state !== 'cancelled' && SETTLED_STATES.has(state),
        cancel_reason: cancelReason ? oneLine(cancelReason, 200) : null,
        cost: costData(run, cost),
        deployments_being_removed: cleaning,
      },
    };
  },
});

export function runTools(ctx: ToolContext): AnyToolDef[] {
  return describedForMode(ctx, [listRuns, getRun, getRunLogs, listRunCheckpoints, cancelRun]);
}
