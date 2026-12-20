/**
 * Serving tools (PRD 10.2 and 10.5): deploy the checkpoint of an Agent Training job,
 * list deployments, deploy and undeploy a checkpoint of a manual Flash run, and chat.
 *
 * Money rules in this file:
 *  - Both deploy tools default to a dry run. A real deploy needs `dry_run: false`.
 *  - A dry run only says "nothing was deployed" when the answer of Freesolo says it was a
 *    dry run. An answer that says it was not one is returned as an error.
 *  - Chat sends at most one billed request per call. It first reads the deployment from
 *    Flash, which is free, to pick the route. It never falls back from one chat route to
 *    the other, and it never retries.
 *  - A call that the client cancelled sends no deploy, undeploy or chat request. The check
 *    sits directly before the request. A request that was sent is never aborted.
 *
 * Text from Freesolo:
 *  - Every answer is redacted as soon as it arrives, before any text in it is cut.
 *  - The error and detail text of a deployment is printed only inside an untrusted block,
 *    and is wrapped with `untrustedData` in the data (PRD 9.7).
 *
 * The success shape of a deployment was never seen live (docs/api/FINDINGS.md), so every
 * field is read as optional.
 */

import * as z from 'zod/v4';
import type { Json } from '../client/platform.js';
import { DASHBOARD_URL } from '../config.js';
import type { ToolContext } from '../context.js';
import {
  type Backend,
  FreesoloError,
  guardrailRefusal,
  invalidInput,
  isFreesoloError,
  rewriteError,
} from '../errors.js';
import { formatUsd, readCents } from '../format/money.js';
import { formatTime, toIso } from '../format/time.js';
import { oneLine, safeStringify } from '../format/truncate.js';
import { UNTRUSTED_DESCRIPTION, untrustedBlock, untrustedData } from '../format/untrusted.js';
import { type AnyToolDef, defineTool, refuseIfCancelled } from './define.js';
import {
  asArray,
  asObject,
  checkpointIdInput,
  describedForMode,
  fitList,
  isCheckpointId,
  isRecord,
  jobIdInput,
  num,
  parseCheckpointId,
  redacted,
  redactedText,
  str,
} from './shared.js';

const noInput = z.strictObject({});

/** Lines of text for a deployment list. Every item shown is also in the data. */
const TEXT_LIST_LIMIT = 25;
/**
 * Characters the data of a deployment list may use, the list and the fields around it
 * together. It stays well below the 20,000 of the size cap, so a large first item, which the
 * list always keeps, still fits.
 */
const LIST_DATA_BUDGET = 17_000;
/** States named in the first line of a deployment list. */
const STATE_SUMMARY_LIMIT = 8;
/**
 * States whose count the data of a deployment list holds, the most common first. The
 * deployments in any other state are added up in one number, so a list with hundreds of
 * different states cannot fill the data on its own.
 */
const STATE_DATA_LIMIT = 20;
/** Characters of a model reply shown in the text. The data usually holds more. */
const REPLY_TEXT_LIMIT = 12_000;
/** Most characters of the reply and of the reasoning kept in the data. */
const REPLY_DATA_LIMIT = 14_000;
const REASONING_DATA_LIMIT = 3_000;
/** Most characters the reasoning may take in the data once it is written as JSON. */
const REASONING_JSON_LIMIT = 4_000;
/**
 * Most characters the whole data of a chat result may take as JSON. It stays below the
 * 20,000 of the size cap, so the cap never cuts the reply in the data without this tool
 * knowing it.
 */
const CHAT_DATA_BUDGET = 19_000;

const MAX_TOKENS_DEFAULT = 512;
const MAX_TOKENS_LIMIT = 2048;

/** Deployment states in which a checkpoint cannot answer a chat request. From the Flash source. */
const NOT_READY_STATES: ReadonlySet<string> = new Set([
  'undeployed',
  'dry_run',
  'deploying',
  'undeploying',
  'failed',
]);

/** The answer of the platform deploy routes for a job with nothing to deploy (fixture platform-job-deploy-dry-run). */
const UNKNOWN_RUN_RE = /does(?:n['’]t| not) know this run/i;

const dryRunInput = z
  .boolean()
  .default(true)
  .describe(
    'true (the default) is a preview: Freesolo checks that the checkpoint can be deployed and deploys nothing. ' +
      'false deploys for real. Serving is billed per token once deployed, so get a clear yes from the user before sending false.',
  );

/**
 * PRD 11, row 402: show the balance. This is one free read. If it fails, the original
 * error is returned unchanged.
 */
async function withBalance(ctx: ToolContext, error: FreesoloError): Promise<FreesoloError> {
  const credits = await ctx.platform.getCredits().catch(() => undefined);
  const balance = readCents(credits?.balanceCents);
  if (balance === undefined) return error;
  return rewriteError(error, {
    hint: `Current balance: ${formatUsd(balance)}.`,
    data: { balance_cents: balance },
  });
}

interface DeploymentView {
  checkpoint_id: string | null;
  run_id: string | null;
  /** Known states: deploying, ready, failed, undeploying, undeployed, dry_run. */
  state: string | null;
  model: string | null;
  openai_model: string | null;
  openai_base_url: string | null;
  checkpoint_step: number | null;
  updated_at: string | null;
  verified_at: string | null;
  requested_at: string | null;
  /** Free text from Freesolo. It is printed only inside an untrusted block. */
  error: string | null;
  /** Free text from Freesolo. It is printed only inside an untrusted block. */
  detail: string | null;
}

type Labeled = ReturnType<typeof untrustedData<string>>;

/** A deployment as it is returned in structuredContent: the free text is labeled as data. */
type DeploymentData = Omit<DeploymentView, 'error' | 'detail'> & {
  error: Labeled | null;
  detail: Labeled | null;
};

function deploymentData<T extends DeploymentView>(
  view: T,
): Omit<T, 'error' | 'detail'> & DeploymentData {
  return {
    ...view,
    error: view.error ? untrustedData('deployment error', view.error) : null,
    detail: view.detail ? untrustedData('deployment detail', view.detail) : null,
  };
}

/** The error of a deployment, or its detail when it has no error. Free text from Freesolo. */
function reasonOf(view: DeploymentView): string | null {
  return view.error ?? view.detail;
}

/** The reason in a labeled block on its own lines, the way freesolo_get_job_deployment prints it. */
function reasonBlock(reason: string): string[] {
  return ['Error reported by the deployment:', untrustedBlock('deployment error', reason)];
}

/** Short text from a field that should be a string but might be anything. */
function shortText(value: unknown, limit: number): string | null {
  if (value === undefined || value === null || value === '' || value === false) return null;
  return oneLine(value, limit) || null;
}

/** Longest checkpoint id and longest state, model or address that is returned as plain data. */
const CHECKPOINT_CHARS = 200;
const STATE_CHARS = 40;
const MODEL_CHARS = 80;

/**
 * Read one deployment. Give it an answer that is already redacted: the error and detail
 * are cut here, and a cut through the middle of a key would leave a piece of it.
 */
function readDeployment(
  raw: unknown,
  fallback: { checkpointId?: string; runId?: string } = {},
): DeploymentView {
  const dep = asObject(raw);
  return {
    checkpoint_id:
      shortText(str(dep.checkpoint_id) ?? str(dep.checkpointId), CHECKPOINT_CHARS) ??
      fallback.checkpointId ??
      null,
    run_id: shortText(str(dep.run_id), 128) ?? fallback.runId ?? null,
    state: shortText(str(dep.state), STATE_CHARS),
    model: shortText(str(dep.model), MODEL_CHARS),
    openai_model: shortText(str(dep.openai_model), CHECKPOINT_CHARS),
    openai_base_url: shortText(str(dep.openai_base_url), 200),
    checkpoint_step: num(dep.checkpoint_step) ?? null,
    updated_at: toIso(dep.updated_at) ?? null,
    verified_at: toIso(dep.verified_at) ?? null,
    requested_at: toIso(dep.requested_at) ?? null,
    error: shortText(dep.error, 600),
    detail: shortText(dep.detail, 600),
  };
}

/**
 * A checkpoint id for a line of text. An id in the known form is printed whole, so it can
 * be copied into the next call. Anything else is cut to one short piece.
 */
function checkpointLabel(checkpointId: string | null): string {
  if (!checkpointId) return 'unknown checkpoint';
  return isCheckpointId(checkpointId) ? checkpointId : oneLine(checkpointId, MODEL_CHARS);
}

/** What the answer to a deploy request says about the dry run flag. */
type DryRunEcho = 'confirmed' | 'denied' | 'absent';

/**
 * Read the dry-run mark from a deploy answer: state `dry_run`, or `dry_run` or `dryRun`
 * true, on the answer or on its nested deployment. A false flag anywhere wins: the answer
 * then says that the request was not treated as a dry run.
 */
function readDryRunEcho(response: Json): DryRunEcho {
  const nested = asObject(response.deployment);
  const flags = [response.dry_run, response.dryRun, nested.dry_run, nested.dryRun];
  if (flags.some((flag) => flag === false)) return 'denied';
  const state = str(nested.state) ?? str(response.state);
  if (flags.some((flag) => flag === true) || state?.trim().toLowerCase() === 'dry_run') {
    return 'confirmed';
  }
  return 'absent';
}

/** A deploy answer is either `{checkpointId, deployment: {...}}` or the deployment object itself. */
function readDeployResponse(
  response: Json,
  fallback: { checkpointId?: string; runId?: string } = {},
): DeploymentView {
  const checkpointId =
    str(response.checkpointId) ?? str(response.checkpoint_id) ?? fallback.checkpointId;
  return readDeployment(isRecord(response.deployment) ? response.deployment : response, {
    checkpointId,
    runId: fallback.runId,
  });
}

interface DeployTextInput {
  dryRun: boolean;
  /** True when the answer itself says that it was a dry run. Only read for a dry run. */
  dryRunConfirmed: boolean;
  /** For example "training job 1a37..." or "checkpoint RUN/final". */
  subject: string;
  toolName: string;
  /** How to read the state later, for example "freesolo_list_deployments". */
  poll: string;
  /** One sentence about removing the deployment later. */
  undeployNote: string;
  view: DeploymentView;
}

function deployText(input: DeployTextInput): string[] {
  const { dryRun, dryRunConfirmed, subject, toolName, poll, undeployNote, view } = input;
  const checkpoint = view.checkpoint_id ? checkpointLabel(view.checkpoint_id) : 'not reported';
  const state = view.state ?? 'not reported';
  const reason = reasonOf(view);
  const chatHint =
    'Test it with freesolo_chat. Each chat call is billed per token, so ask the user first.';
  const realDeployHint =
    'To deploy for real, show the user this result and get a clear yes first, because serving is billed per token ' +
    `once the model is deployed. Then call ${toolName} again with dry_run false.`;
  const lines: string[] = [];

  if (dryRun && !dryRunConfirmed) {
    // The answer has no dry-run mark. Say what was sent and what came back, and claim no more.
    lines.push(
      'The request was sent as a dry run. Freesolo did not confirm that it treated it as one, ' +
        'so this tool cannot say that nothing was deployed.',
    );
    lines.push(
      `Freesolo answered for ${subject}. Checkpoint: ${checkpoint}. State reported: ${state}.`,
    );
    if (view.state === 'failed' && reason) lines.push(...reasonBlock(reason));
    lines.push(
      `Check ${poll} now. If it shows this checkpoint as deploying or ready, a deployment exists and serving is billed per token. ${undeployNote}`,
    );
    lines.push(`If it shows no deployment, nothing was deployed. ${realDeployHint}`);
    return lines;
  }

  if (dryRun) {
    lines.push('Dry run. Nothing was deployed.');
    lines.push(`Freesolo checked ${subject}. Checkpoint: ${checkpoint}. State reported: ${state}.`);
    if (view.state === 'ready') {
      lines.push(
        `This checkpoint is already deployed and ready, so no deploy is needed. ${chatHint}`,
      );
      return lines;
    }
    if (view.state === 'deploying') {
      lines.push(
        `A deployment of this checkpoint is already in progress. Poll ${poll} until the state is ready.`,
      );
      return lines;
    }
    if (view.state === 'failed') {
      lines.push('The last deployment of this checkpoint failed.');
      if (reason) lines.push(...reasonBlock(reason));
    } else if (view.state === 'dry_run') {
      lines.push('The check passed, so this checkpoint can be deployed.');
    }
    lines.push(realDeployHint);
    return lines;
  }

  if (view.state === 'dry_run') {
    // A real deploy was asked for, and the answer carries the mark of a dry run.
    lines.push(
      `A real deploy was requested for ${subject}, but Freesolo answered as if it were a dry run. Checkpoint: ${checkpoint}. State reported: ${state}.`,
    );
    lines.push(
      `So the deployment was probably not started. Check ${poll} before trying again, so the deploy is not requested twice. ` +
        `If it shows this checkpoint as deploying or ready, serving is billed per token. ${undeployNote}`,
    );
    return lines;
  }

  lines.push(
    `Deploy requested for ${subject}. This tool does not wait for the deployment to finish.`,
  );
  lines.push(`Checkpoint: ${checkpoint}. State now: ${state}.`);
  if (view.state === 'ready') {
    lines.push(`The deployment is ready. Confirm it any time with ${poll}. ${chatHint}`);
  } else if (view.state === 'failed') {
    lines.push(`The deployment failed. Check ${poll}, then try again later.`);
    if (reason) lines.push(...reasonBlock(reason));
  } else {
    lines.push(
      `Poll ${poll} until the state is ready. This can take a while. Then test it with freesolo_chat.`,
    );
  }
  lines.push(`Serving is billed per token. ${undeployNote}`);
  return lines;
}

interface NotADryRunInput {
  backend: Backend;
  subject: string;
  poll: string;
  undeployNote: string;
  view: DeploymentView;
  data: Record<string, unknown>;
}

/**
 * The error for a dry run that Freesolo says was not one. The request was sent with the
 * dry-run flag, so this should not happen. When it does, a real deployment may exist, and
 * the caller has to hear that instead of "nothing was deployed".
 */
function notADryRun(input: NotADryRunInput): FreesoloError {
  const { backend, subject, poll, undeployNote, view, data } = input;
  return new FreesoloError({
    kind: 'upstream',
    backend,
    message:
      `The request for ${subject} was sent as a dry run, but Freesolo answered that it was not a dry run. ` +
      `A real deployment may have started (state reported: ${view.state ?? 'not reported'}), and serving is billed per token once it is ready. ` +
      `Check ${poll} now. ${undeployNote} Do not send this request again before you have checked.`,
    mayHaveHappened: true,
    data: {
      ...data,
      dry_run_confirmed: false,
      deploy_may_have_started: true,
      state: view.state,
      deployment: deploymentData(view),
    },
  });
}

interface DeployErrorInput {
  dryRun: boolean;
  subject: string;
  /** How to read the state, for example "freesolo_list_deployments". */
  poll: string;
  data: Record<string, unknown>;
}

/** The host a backend's requests really go to, so an address override shows in messages. */
function hostOf(ctx: ToolContext, backend: Backend): string {
  if (backend === 'platform') return ctx.platform.host;
  if (backend === 'flash') return ctx.flash.http.host;
  return ctx.serve.http.host;
}

/**
 * True for an answer that does not say whether the request was carried out: HTTP 408, or a
 * server error other than 503. A gateway can answer 502 or 504 after the backend acted, and a
 * backend can fail with 500 after it acted. A 503 says the service did not take the request.
 */
function unclearStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 408 || (status >= 500 && status !== 503));
}

/** Shared error wording for the two deploy tools. A 404 is handled by each tool before this. */
async function explainDeployError(
  ctx: ToolContext,
  error: FreesoloError,
  input: DeployErrorInput,
): Promise<FreesoloError> {
  const { dryRun, subject, poll, data } = input;
  if (error.kind === 'payment_required') return withBalance(ctx, rewriteError(error, { data }));
  if (!dryRun && !error.mayHaveHappened && unclearStatus(error.status)) {
    // The request was sent and the answer is unclear, so the deploy may have started.
    return rewriteError(error, {
      hint:
        'The deploy request was sent, so the deploy may have started anyway. ' +
        `Check ${poll} before trying again, so the deploy is not requested twice.`,
      mayHaveHappened: true,
      data,
    });
  }
  if (error.mayHaveHappened) {
    if (dryRun) {
      const host = error.backend ? hostOf(ctx, error.backend) : 'Freesolo';
      if (error.kind === 'redirect') {
        return rewriteError(error, {
          message:
            `${host} answered the dry run check of ${subject} with a redirect. Redirects are never followed, so the API key was not sent anywhere else. ` +
            'It was sent as a dry run, so nothing was deployed.',
          mayHaveHappened: false,
          data,
        });
      }
      if (error.kind !== 'timeout' && error.kind !== 'network') {
        // The host answered, but its answer could not be read, for example because it is
        // nested too deep. Like an answer without the dry-run mark, it cannot confirm that
        // nothing was deployed, so the error keeps saying that the request may have acted.
        return rewriteError(error, {
          hint:
            'It was sent as a dry run, so it should not have deployed anything, but the answer cannot confirm that. ' +
            `Check ${poll} before trying again. If it shows this checkpoint as deploying or ready, a deployment exists and serving is billed per token.`,
          data,
        });
      }
      return rewriteError(error, {
        message:
          `${error.kind === 'timeout' ? 'Timed out waiting for' : 'Could not reach'} ${host} for the dry run check of ${subject}. ` +
          'It was sent as a dry run, so nothing was deployed. Try the dry run again.',
        mayHaveHappened: false,
        data,
      });
    }
    return rewriteError(error, {
      hint: `Check ${poll} before trying again, so the deploy is not requested twice.`,
      data,
    });
  }
  if (error.kind === 'conflict') {
    return rewriteError(error, {
      hint: `This call deployed nothing. Check the current state with ${poll}.`,
      data,
    });
  }
  return rewriteError(error, { data });
}

const deployTrainingJob = defineTool({
  name: 'freesolo_deploy_training_job',
  title: 'Deploy a training job checkpoint',
  description:
    'Deploy the checkpoint that an Agent Training job delivered, so it can answer chat requests. ' +
    'By default this is a preview: dry_run is true, Freesolo only checks that the checkpoint can be deployed, and nothing is deployed. ' +
    'A real deploy needs dry_run false. Serving is billed per token once the model is deployed, so show the user the preview ' +
    'and get a clear yes before calling with dry_run false. The tool does not wait for the deployment. ' +
    'After a real deploy, poll freesolo_get_job_deployment until the state is ready, then test with freesolo_chat. ' +
    `A job deployment cannot be undeployed through the API, only in the dashboard at ${DASHBOARD_URL}. ` +
    UNTRUSTED_DESCRIPTION,
  class: 'billable',
  input: z.strictObject({ job_id: jobIdInput, dry_run: dryRunInput }),
  async handler(args, ctx, call) {
    const jobId = args.job_id.toLowerCase();
    // Anything except an explicit false is a dry run.
    const dryRun = args.dry_run !== false;
    const subject = `training job ${jobId}`;
    const poll = `freesolo_get_job_deployment with job_id ${jobId}`;
    const undeployNote = `A job deployment cannot be undeployed through the API. Use the dashboard at ${DASHBOARD_URL}.`;

    let response: Json;
    // A real deploy can cost money, so a cancelled call does not send it.
    if (!dryRun) refuseIfCancelled(call, 'the deploy request was not sent');
    try {
      response = redacted(ctx, await ctx.platform.deployJob(jobId, { dryRun }));
    } catch (error) {
      if (!isFreesoloError(error)) throw error;
      const data = { job_id: jobId, dry_run: dryRun };
      if (error.kind === 'not_found' && UNKNOWN_RUN_RE.test(error.detail ?? '')) {
        throw rewriteError(error, {
          message:
            `Freesolo's deployment service does not know the run behind ${subject} (HTTP 404). Nothing was deployed. ` +
            'Likely causes: the job has not delivered a deployable checkpoint yet, or it is the dashboard demo job, ' +
            'which can be read but not deployed. Check the job with freesolo_get_training_job. A finished job shows its delivered checkpoint id.',
          data: { ...data, reason: 'no_deployable_checkpoint' },
        });
      }
      throw await explainDeployError(ctx, error, { dryRun, subject, poll, data });
    }

    const view = readDeployResponse(response);
    const echo = readDryRunEcho(response);
    if (dryRun && echo === 'denied') {
      throw notADryRun({
        backend: 'platform',
        subject,
        poll,
        undeployNote,
        view,
        data: { job_id: jobId, checkpoint_id: view.checkpoint_id, dry_run: true },
      });
    }
    const lines = deployText({
      dryRun,
      dryRunConfirmed: echo === 'confirmed',
      subject,
      toolName: 'freesolo_deploy_training_job',
      poll,
      undeployNote,
      view,
    });

    // freesolo_chat only talks to the one known serving host. Say so when a deployment names another one.
    let chatSupported: boolean | null = null;
    if (view.openai_base_url) {
      try {
        ctx.serve.assertSameBaseUrl(view.openai_base_url);
        chatSupported = true;
      } catch {
        chatSupported = false;
        lines.push(
          `This deployment reports the inference address ${oneLine(view.openai_base_url, 200)}. freesolo_chat only sends the API key ` +
            `to ${ctx.serve.openAiBaseUrl}, so it cannot reach this deployment. Use that address with your own OpenAI-compatible client.`,
        );
      }
    }

    return {
      text: lines.join('\n'),
      data: {
        job_id: jobId,
        checkpoint_id: view.checkpoint_id,
        dry_run: dryRun,
        // null for a real deploy. false when the answer has no mark that it was a dry run.
        dry_run_confirmed: dryRun ? echo === 'confirmed' : null,
        deploy_requested: !dryRun,
        state: view.state,
        chat_supported: chatSupported,
        deployment: deploymentData(view),
      },
    };
  },
});

const listDeployments = defineTool({
  name: 'freesolo_list_deployments',
  title: 'List Freesolo deployments',
  description:
    'List the deployed checkpoints of manual Flash runs: checkpoint id, state, model and when the state last changed. ' +
    'Costs nothing. The deployment of an Agent Training job is not in this list. Read that with freesolo_get_job_deployment. ' +
    'Use this to poll after freesolo_deploy_checkpoint, and to find a checkpoint_id for freesolo_chat or freesolo_undeploy_checkpoint. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: noInput,
  async handler(_args, ctx) {
    const now = ctx.now();
    // Each row is a run with a nested `deployment`, or the deployment itself. Items that are not objects are skipped.
    const rows = redacted(ctx, (await ctx.flash.listDeployments()).filter(isRecord));
    // The finished views are redacted once more. finish() in define.ts redacts the data again,
    // and text that was safe before a field was joined into one line or cut can match a
    // redaction pattern after it. The states, the text and the data all use these views, so
    // what is counted and measured here is what finish() sends.
    const deployments = redacted(
      ctx,
      rows.map((row) => {
        const nested = isRecord(row.deployment);
        const view = readDeployment(nested ? row.deployment : row, {
          runId: shortText(str(row.run_id), 128) ?? undefined,
        });
        return {
          ...view,
          model: view.model ?? shortText(str(asObject(row.spec).model), MODEL_CHARS),
          run_state: nested ? shortText(str(row.state), STATE_CHARS) : null,
          last_change_at:
            view.updated_at ??
            view.verified_at ??
            view.requested_at ??
            (nested ? (toIso(row.updated_at) ?? toIso(row.created_at) ?? null) : null),
        };
      }),
    );

    // The count of each state, the most common first. The sort is stable, so states with the
    // same count keep the order in which they first appear.
    const stateCounts = new Map<string, number>();
    for (const deployment of deployments) {
      const state = deployment.state ?? 'unknown';
      stateCounts.set(state, (stateCounts.get(state) ?? 0) + 1);
    }
    const byCount = [...stateCounts.entries()].sort((a, b) => b[1] - a[1]);
    const otherStates = byCount.slice(STATE_DATA_LIMIT);
    const inOtherStates = otherStates.reduce((sum, [, stateCount]) => sum + stateCount, 0);

    // The tool fits the list in structuredContent itself, so it knows which items the data
    // holds. The text shows no item that the data does not hold. The data with an empty list
    // is measured first, in its redacted form and with the largest omitted count it can have.
    // The list gets what is left of the budget, with no floor that could push the total over.
    const scope =
      'manual Flash runs only. Use freesolo_get_job_deployment for an Agent Training job.';
    const rest = redacted(ctx, {
      count: deployments.length,
      states: Object.fromEntries(byCount.slice(0, STATE_DATA_LIMIT)),
      ...(otherStates.length > 0 && { deployments_in_other_states: inOtherStates }),
      deployments: [],
      deployments_omitted: deployments.length,
      scope,
    });
    const kept = fitList(
      ctx,
      deployments.map((deployment) => deploymentData(deployment)),
      Math.max(0, LIST_DATA_BUDGET - safeStringify(rest).length),
    );
    const omitted = deployments.length - kept.length;
    const shown = deployments.slice(0, Math.min(TEXT_LIST_LIMIT, kept.length));

    const lines: string[] = [];
    if (deployments.length === 0) {
      lines.push('No deployments of manual Flash runs.');
    } else {
      const summary =
        byCount
          .slice(0, STATE_SUMMARY_LIMIT)
          .map(([state, stateCount]) => `${stateCount} ${state}`)
          .join(', ') +
        (byCount.length > STATE_SUMMARY_LIMIT
          ? `, and ${byCount.length - STATE_SUMMARY_LIMIT} more states`
          : '');
      lines.push(
        `${deployments.length} deployment${deployments.length === 1 ? '' : 's'} of manual Flash runs (${summary}):`,
      );
      // The error text of a failed deployment is free text from Freesolo. It goes into one
      // labeled block after the list, never into the list line.
      const errorLines: string[] = [];
      for (const deployment of shown) {
        const checkpoint = checkpointLabel(deployment.checkpoint_id);
        const reason = deployment.state === 'failed' ? reasonOf(deployment) : null;
        if (reason) errorLines.push(`${checkpoint}: ${oneLine(reason, 160)}`);
        lines.push(
          `  ${checkpoint} | ${deployment.state ?? 'unknown state'} | ` +
            `${deployment.model ?? 'unknown model'} | ` +
            `${deployment.last_change_at ? `updated ${formatTime(deployment.last_change_at, now)}` : 'time unknown'}` +
            `${reason ? ' | error: see below' : ''}`,
        );
      }
      const hidden = deployments.length - shown.length;
      if (hidden > 0 && omitted === 0) {
        lines.push(
          `  ${count(hidden)} more ${hidden === 1 ? 'deployment is' : 'deployments are'} not shown here. All of them are in structuredContent.deployments.`,
        );
      } else if (omitted > 0) {
        lines.push(
          `  ${count(hidden)} more ${hidden === 1 ? 'deployment is' : 'deployments are'} not shown here. ` +
            `structuredContent.deployments holds the first ${count(kept.length)}, to stay inside the size limit. ` +
            `The last ${count(omitted)} are in neither the text nor the data, and this tool has no paging to reach them.`,
        );
      }
      if (errorLines.length > 0) {
        lines.push(
          'Errors reported by the failed deployments:',
          untrustedBlock('deployment errors', errorLines.join('\n')),
        );
      }
    }
    lines.push(
      'This list only covers checkpoints of manual Flash runs. The deployment of an Agent Training job is read with freesolo_get_job_deployment.',
    );
    if (deployments.length > 0 && ctx.config.mode !== 'read-only') {
      lines.push(
        'Serving is billed per token. Chat with a ready checkpoint through freesolo_chat. Remove a deployment with freesolo_undeploy_checkpoint.',
      );
    }

    return {
      text: lines.join('\n'),
      data: {
        count: deployments.length,
        states: rest.states,
        ...(otherStates.length > 0 && { deployments_in_other_states: inOtherStates }),
        deployments: kept,
        ...(omitted > 0 && { deployments_omitted: omitted }),
        scope,
      },
    };
  },
});

const deployCheckpoint = defineTool({
  name: 'freesolo_deploy_checkpoint',
  title: 'Deploy a run checkpoint',
  description:
    'Deploy one checkpoint of a manual Flash run, so it can answer chat requests. Get the checkpoint_id from freesolo_list_run_checkpoints. ' +
    'By default this is a preview: dry_run is true, Freesolo only checks that the checkpoint can be deployed, and nothing is deployed. ' +
    'A real deploy needs dry_run false. Serving is billed per token once the model is deployed, so show the user the preview ' +
    'and get a clear yes before calling with dry_run false. The tool does not wait for the deployment. ' +
    'After a real deploy, poll freesolo_list_deployments until the state is ready, then test with freesolo_chat. ' +
    'The checkpoint of an Agent Training job is deployed with freesolo_deploy_training_job instead. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'billable',
  input: z.strictObject({ checkpoint_id: checkpointIdInput, dry_run: dryRunInput }),
  async handler(args, ctx, call) {
    const { checkpointId, runId } = parseCheckpointId(args.checkpoint_id);
    // Anything except an explicit false is a dry run.
    const dryRun = args.dry_run !== false;
    const subject = `checkpoint ${checkpointId}`;
    const poll = 'freesolo_list_deployments';
    const undeployNote =
      'Remove the deployment with freesolo_undeploy_checkpoint when it is no longer needed.';

    let response: Json;
    // A real deploy can cost money, so a cancelled call does not send it.
    if (!dryRun) refuseIfCancelled(call, 'the deploy request was not sent');
    try {
      response = redacted(ctx, await ctx.flash.deployRun(runId, { checkpointId, dryRun }));
    } catch (error) {
      if (!isFreesoloError(error)) throw error;
      const data = { checkpoint_id: checkpointId, run_id: runId, dry_run: dryRun };
      if (error.kind === 'not_found') {
        throw rewriteError(error, {
          message:
            `Flash does not know run ${runId} (HTTP 404). Nothing was deployed.` +
            `${error.detail ? ` Reason from Freesolo: ${error.detail}.` : ''} ` +
            'If this checkpoint came from an Agent Training job, deploy it with freesolo_deploy_training_job and the job_id instead. ' +
            'Flash only knows manual runs. Otherwise check the id with freesolo_list_runs and freesolo_list_run_checkpoints.',
          data,
        });
      }
      throw await explainDeployError(ctx, error, { dryRun, subject, poll, data });
    }

    const view = readDeployResponse(response, { checkpointId, runId });
    const echo = readDryRunEcho(response);
    if (dryRun && echo === 'denied') {
      throw notADryRun({
        backend: 'flash',
        subject,
        poll,
        undeployNote,
        view,
        data: { checkpoint_id: checkpointId, run_id: runId, dry_run: true },
      });
    }
    const lines = deployText({
      dryRun,
      dryRunConfirmed: echo === 'confirmed',
      subject,
      toolName: 'freesolo_deploy_checkpoint',
      poll,
      undeployNote,
      view,
    });

    return {
      text: lines.join('\n'),
      data: {
        checkpoint_id: checkpointId,
        run_id: runId,
        dry_run: dryRun,
        // null for a real deploy. false when the answer has no mark that it was a dry run.
        dry_run_confirmed: dryRun ? echo === 'confirmed' : null,
        deploy_requested: !dryRun,
        state: view.state,
        deployment: deploymentData(view),
      },
    };
  },
});

const undeployCheckpoint = defineTool({
  name: 'freesolo_undeploy_checkpoint',
  title: 'Undeploy a run checkpoint',
  description:
    'Remove the deployment of one checkpoint of a manual Flash run. After this the checkpoint no longer answers chat requests ' +
    'until it is deployed again. Costs nothing. Ask the user before calling this, because anything that uses the deployed model stops working. ' +
    'This does not work for the checkpoint of an Agent Training job. No API route undeploys those. ' +
    `Use the dashboard at ${DASHBOARD_URL} for them. Next: freesolo_list_deployments to confirm. ` +
    UNTRUSTED_DESCRIPTION,
  class: 'write-free',
  destructive: true,
  input: z.strictObject({ checkpoint_id: checkpointIdInput }),
  async handler(args, ctx, call) {
    const { checkpointId, runId } = parseCheckpointId(args.checkpoint_id);

    let response: Json;
    // An undeploy stops whatever uses the model, so a cancelled call does not send it.
    refuseIfCancelled(call, 'the undeploy request was not sent');
    try {
      response = redacted(ctx, await ctx.flash.undeployRun(runId, checkpointId));
    } catch (error) {
      if (!isFreesoloError(error)) throw error;
      const data = { checkpoint_id: checkpointId, run_id: runId };
      if (error.kind === 'not_found') {
        throw rewriteError(error, {
          message:
            `Flash does not know run ${runId} (HTTP 404). Nothing was undeployed.` +
            `${error.detail ? ` Reason from Freesolo: ${error.detail}.` : ''} ` +
            'If this checkpoint came from an Agent Training job, it cannot be undeployed through the API. ' +
            `Remove that deployment in the dashboard at ${DASHBOARD_URL}. ` +
            'Otherwise check the id with freesolo_list_deployments.',
          data,
        });
      }
      if (error.mayHaveHappened || error.status === 502) {
        throw rewriteError(error, {
          hint: 'The undeploy may be unfinished. Check freesolo_list_deployments to see whether the checkpoint is still deployed before trying again.',
          data,
        });
      }
      throw rewriteError(error, { data });
    }

    const view = readDeployResponse(response, { checkpointId, runId });
    const disabled = Array.isArray(response.disabled_checkpoints)
      ? response.disabled_checkpoints.slice(0, 100).map((item) => oneLine(item, 200))
      : null;
    const lines: string[] = [];
    if (view.state === 'undeployed') {
      lines.push(`Checkpoint ${checkpointId} is undeployed. It no longer answers chat requests.`);
    } else {
      lines.push(
        `Undeploy requested for checkpoint ${checkpointId}. State now: ${view.state ?? 'not reported'}. ` +
          'Check freesolo_list_deployments to confirm it is gone.',
      );
    }
    if (view.error) lines.push(...reasonBlock(view.error));
    lines.push('To serve it again, use freesolo_deploy_checkpoint.');

    return {
      text: lines.join('\n'),
      data: {
        checkpoint_id: checkpointId,
        run_id: runId,
        state: view.state,
        undeployed: view.state === 'undeployed',
        serving_deregistered:
          typeof response.serving_deregistered === 'boolean' ? response.serving_deregistered : null,
        disabled_checkpoints: disabled,
        deployment: deploymentData(view),
      },
    };
  },
});

const chatMessageInput = z.strictObject({
  role: z
    .enum(['system', 'user', 'assistant'])
    .describe('Who wrote the message: system, user or assistant.'),
  content: z
    .string()
    .min(1)
    .max(20_000)
    .describe('The text of the message, 1 to 20000 characters.'),
});

type ChatRoute = 'flash' | 'serve';

/** Text of an OpenAI message field: a string, or a list of parts with `text`. */
function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === 'string' ? part : (str(asObject(part).text) ?? '')))
      .join('');
  }
  return undefined;
}

/** The first `limit` characters, or one fewer, so a surrogate pair is never split. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

/**
 * The longest start of the text, at most `limit` characters, that takes at most `budget`
 * characters once it is written as JSON. JSON writes a quote, a backslash or a control
 * character with two or more characters, so text full of them takes more room than its length.
 */
function cutToJson(text: string, limit: number, budget: number): string {
  const kept = cut(text, limit);
  if (safeStringify(kept).length <= budget) return kept;
  // The JSON of a start never gets shorter as the start gets longer, so a binary search works.
  let fits = 0;
  let tooLong = kept.length;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (safeStringify(cut(text, middle)).length <= budget) fits = middle;
    else tooLong = middle;
  }
  return cut(text, fits);
}

function count(value: number): string {
  return value.toLocaleString('en-US');
}

function notReadyMessage(checkpointId: string, view: DeploymentView): string {
  const unsent = 'so no chat request was sent and nothing was billed.';
  const again =
    'poll freesolo_list_deployments until the state is ready, then call freesolo_chat again.';
  switch (view.state) {
    case 'deploying':
      return `Checkpoint ${checkpointId} is still deploying, ${unsent} To continue, ${again}`;
    case 'undeploying':
      return `Checkpoint ${checkpointId} is being undeployed, ${unsent} To chat with it, deploy it again with freesolo_deploy_checkpoint, ${again}`;
    case 'failed': {
      const reason = reasonOf(view);
      return (
        `The deployment of checkpoint ${checkpointId} failed, ${unsent} ` +
        `Deploy it again with freesolo_deploy_checkpoint, ${again}` +
        (reason ? `\n${reasonBlock(reason).join('\n')}` : '')
      );
    }
    default:
      return (
        `Checkpoint ${checkpointId} is not deployed (state: ${view.state ?? 'unknown'}), ${unsent} ` +
        `Deploy it with freesolo_deploy_checkpoint (dry_run false, after the user says yes), ${again}`
      );
  }
}

async function explainChatError(
  ctx: ToolContext,
  error: FreesoloError,
  route: ChatRoute,
  checkpointId: string,
): Promise<FreesoloError> {
  const data = { checkpoint_id: checkpointId, route };
  if (error.kind === 'payment_required') return withBalance(ctx, rewriteError(error, { data }));
  if (error.mayHaveHappened) {
    return rewriteError(error, {
      hint:
        'For a chat this means a reply may have been generated and billed even though this tool could not return it. ' +
        'This tool does not retry. Ask the user before sending it again.',
      data,
    });
  }
  if (unclearStatus(error.status)) {
    return rewriteError(error, {
      hint:
        'The chat request was sent, so a reply may have been generated and billed even though it did not arrive. ' +
        'This tool does not retry. Ask the user before sending it again.',
      mayHaveHappened: true,
      data,
    });
  }
  if (route === 'serve' && error.kind === 'not_found') {
    return rewriteError(error, {
      message:
        `The serving host does not know checkpoint ${checkpointId} (HTTP 404). No reply was returned.` +
        `${error.detail ? ` Reason from Freesolo: ${error.detail}.` : ''} ` +
        'Flash does not know this run either, so it was treated as the checkpoint of an Agent Training job. ' +
        'Likely causes: the checkpoint is not deployed yet, a typo in the id, or an id that belongs to a different org than this API key. ' +
        'Find the delivered checkpoint id with freesolo_get_training_job, check the deployment with freesolo_get_job_deployment, ' +
        'and deploy with freesolo_deploy_training_job.',
      data,
    });
  }
  return rewriteError(error, { data });
}

const chat = defineTool({
  name: 'freesolo_chat',
  title: 'Chat with a deployed checkpoint',
  description:
    'Send one chat request to a deployed checkpoint and return the reply of the model with the token usage. ' +
    'Each call is billed per token, so ask the user before calling. ' +
    'Give either message (one user message, with an optional system prompt) or messages (the whole conversation in OpenAI format), not both. ' +
    'The checkpoint must be deployed and ready. Check with freesolo_list_deployments for a manual Flash run, ' +
    'or freesolo_get_job_deployment for an Agent Training job. The tool sends at most one chat request and never retries. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'billable',
  input: z.strictObject({
    checkpoint_id: checkpointIdInput,
    messages: z
      .array(chatMessageInput)
      .min(1)
      .max(50)
      .optional()
      .describe(
        'The whole conversation in OpenAI format, oldest first, 1 to 50 items. Give this or message, not both.',
      ),
    message: z
      .string()
      .min(1)
      .max(20_000)
      .optional()
      .describe('One user message, 1 to 20000 characters. Give this or messages, not both.'),
    system: z
      .string()
      .min(1)
      .max(20_000)
      .optional()
      .describe(
        'System prompt. Only allowed together with message. With messages, put a system item first in the list instead.',
      ),
    max_tokens: z
      .number()
      .int()
      .min(1)
      .max(MAX_TOKENS_LIMIT)
      .default(MAX_TOKENS_DEFAULT)
      .describe(
        `Most tokens the reply may use, 1 to ${MAX_TOKENS_LIMIT}. Default ${MAX_TOKENS_DEFAULT}. More tokens cost more.`,
      ),
    temperature: z
      .number()
      .min(0)
      .max(2)
      .default(0)
      .describe('Sampling temperature, 0 to 2. Default 0, which gives the most repeatable reply.'),
  }),
  async handler(args, ctx, call) {
    // Every input check runs before the first request.
    const { checkpointId, runId } = parseCheckpointId(args.checkpoint_id);
    if (args.messages !== undefined && args.message !== undefined) {
      throw invalidInput(
        'Give either messages or message, not both. Use message for one user message, or messages for a whole conversation. No request was sent.',
      );
    }
    if (args.messages === undefined && args.message === undefined) {
      throw invalidInput(
        'Give messages (a conversation in OpenAI format) or message (one user message). Neither was given. No request was sent.',
      );
    }
    if (args.system !== undefined && args.messages !== undefined) {
      throw invalidInput(
        'system is only allowed together with message. With messages, put a {"role": "system"} item first in the list instead. No request was sent.',
      );
    }
    if (args.message !== undefined && args.message.trim() === '') {
      throw invalidInput('message must not be blank. No request was sent.');
    }
    const messages: Array<{ role: string; content: string }> = args.messages
      ? args.messages.map((item) => ({ role: item.role, content: item.content }))
      : [
          ...(args.system !== undefined ? [{ role: 'system', content: args.system }] : []),
          { role: 'user', content: args.message ?? '' },
        ];
    const maxTokens = args.max_tokens ?? MAX_TOKENS_DEFAULT;
    const temperature = args.temperature ?? 0;

    // Step 1, free: ask Flash about the deployment. This decides the route.
    // Flash knows the run: a manual Flash run. Flash answers 404: an Agent Training checkpoint.
    let route: ChatRoute = 'flash';
    let deployment: DeploymentView | undefined;
    try {
      deployment = readDeployment(
        redacted(ctx, await ctx.flash.getRunDeployment(runId, checkpointId)),
        { checkpointId, runId },
      );
    } catch (error) {
      if (!isFreesoloError(error)) throw error;
      if (error.kind !== 'not_found') {
        throw rewriteError(error, {
          hint: 'No chat request was sent, so nothing was billed.',
          data: { checkpoint_id: checkpointId, chat_sent: false },
        });
      }
      route = 'serve';
    }
    if (deployment?.state && NOT_READY_STATES.has(deployment.state)) {
      const reason = deployment.state === 'failed' ? reasonOf(deployment) : null;
      throw guardrailRefusal(notReadyMessage(checkpointId, deployment), {
        refusal: 'checkpoint_not_ready',
        checkpoint_id: checkpointId,
        route,
        state: deployment.state,
        chat_sent: false,
        deployment_error: reason ? untrustedData('deployment error', reason) : null,
      });
    }

    // Step 2, billed: exactly one chat request. Whatever happens, no second one is sent.
    // The answer is redacted as it arrives, before the reply is cut to its limits.
    // A chat is billed, so a cancelled call does not send it. The check covers both routes.
    let response: Json;
    refuseIfCancelled(call, 'no chat request was sent');
    try {
      response = redacted(
        ctx,
        route === 'flash'
          ? await ctx.flash.runChat(runId, {
              checkpoint_id: checkpointId,
              messages,
              max_tokens: maxTokens,
              temperature,
            })
          : await ctx.serve.chat({
              model: checkpointId,
              messages,
              max_tokens: maxTokens,
              temperature,
            }),
      );
    } catch (error) {
      if (!isFreesoloError(error)) throw error;
      throw await explainChatError(ctx, error, route, checkpointId);
    }

    const choice = asObject(asArray(response.choices)[0]);
    const message = asObject(choice.message);
    // A reply can arrive in parts. The parts are joined here, so the joined text is redacted
    // once more before it is cut: a key split over two parts is whole only after the join.
    const reply = redactedText(ctx, contentText(message.content) ?? contentText(choice.text) ?? '');
    const hasReply = reply.trim() !== '';
    const reasoning = redactedText(
      ctx,
      contentText(message.reasoning_content) ?? contentText(message.reasoning) ?? '',
    );
    const finishReason = shortText(choice.finish_reason, 40);
    const usageRaw = asObject(response.usage);
    const promptTokens = num(usageRaw.prompt_tokens) ?? null;
    const completionTokens = num(usageRaw.completion_tokens) ?? null;
    const totalTokens =
      num(usageRaw.total_tokens) ??
      (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    };

    // The data is fitted here, not by the size cap in define.ts, so this tool knows how much
    // of the reply the data holds and says no more than that. The reasoning gets a fixed
    // share. The reply gets what is left, measured as JSON.
    const hasReasoning = reasoning.trim() !== '';
    const reasoningData = hasReasoning
      ? cutToJson(reasoning, REASONING_DATA_LIMIT, REASONING_JSON_LIMIT)
      : '';
    const data = {
      checkpoint_id: checkpointId,
      run_id: runId,
      route,
      model: shortText(response.model, 200),
      reply: untrustedData('model reply', ''),
      reply_empty: !hasReply,
      reply_chars: reply.length,
      reply_truncated: false,
      ...(hasReasoning && { reasoning: untrustedData('model reasoning', reasoningData) }),
      finish_reason: finishReason,
      usage,
      max_tokens: maxTokens,
      temperature,
    };
    // The empty reply above is written as two quote characters, which the room gets back.
    const replyRoom = CHAT_DATA_BUDGET - safeStringify(data).length + 2;
    const dataReply = cutToJson(reply, REPLY_DATA_LIMIT, replyRoom);
    data.reply = untrustedData('model reply', dataReply);
    data.reply_truncated = dataReply.length < reply.length;
    const textReply = cut(reply, REPLY_TEXT_LIMIT);

    const via = route === 'flash' ? 'the Flash run chat route' : 'the serving host';
    const lines: string[] = [];
    if (hasReply) {
      lines.push(`Reply from checkpoint ${checkpointId}, sent through ${via}:`);
      lines.push(untrustedBlock('model reply', textReply));
      if (textReply.length < reply.length) {
        const lost = reply.length - Math.max(textReply.length, dataReply.length);
        lines.push(
          `The reply is long. The block above shows the first ${count(textReply.length)} of ${count(reply.length)} characters. ` +
            (dataReply.length > textReply.length
              ? `More of it is in structuredContent.reply.content, which holds the first ${count(dataReply.length)}.` +
                (lost > 0
                  ? ` The last ${count(lost)} are not returned, to stay inside the size limit.`
                  : '')
              : `The last ${count(lost)} are not returned, to stay inside the size limit.`),
        );
      }
      if (finishReason === 'length') {
        lines.push(
          `The reply was cut off at max_tokens (${maxTokens}). A larger max_tokens gives a longer reply, up to ${MAX_TOKENS_LIMIT}.`,
        );
      }
    } else {
      lines.push(`Checkpoint ${checkpointId} answered through ${via}, but the reply has no text.`);
      if (hasReasoning) {
        lines.push(
          `It returned ${count(reasoning.length)} characters of reasoning and no answer. ` +
            (reasoningData.length < reasoning.length
              ? `The first ${count(reasoningData.length)} are in structuredContent.reasoning.`
              : 'The reasoning is in structuredContent.reasoning.'),
        );
      }
      if (finishReason === 'length') {
        lines.push(
          `It stopped at max_tokens (${maxTokens}) before writing an answer. Try a larger max_tokens, up to ${MAX_TOKENS_LIMIT}.`,
        );
      }
    }
    const tokens =
      promptTokens === null && completionTokens === null && totalTokens === null
        ? 'Token usage was not reported.'
        : `Tokens: ${promptTokens === null ? 'unknown' : count(promptTokens)} prompt, ` +
          `${completionTokens === null ? 'unknown' : count(completionTokens)} completion, ` +
          `${totalTokens === null ? 'unknown' : count(totalTokens)} total.`;
    lines.push(`Finish reason: ${finishReason ?? 'not reported'}. ${tokens}`);
    lines.push('This call was billed per token. Ask the user before sending another one.');

    return { text: lines.join('\n'), data };
  },
});

export function servingTools(ctx: ToolContext): AnyToolDef[] {
  return describedForMode(ctx, [
    deployTrainingJob,
    listDeployments,
    deployCheckpoint,
    undeployCheckpoint,
    chat,
  ]);
}
