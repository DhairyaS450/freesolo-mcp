/**
 * Platform backend client, https://api.freesolo.co (PRD 7.1).
 *
 * Request bodies follow the OpenAPI document exactly. Those schemas reject unknown
 * keys, so only declared fields are sent and optional fields are omitted rather
 * than sent as null.
 *
 * Responses are read tolerantly. Known fields are typed as optional, unknown fields
 * pass through, and nothing here throws because a field is missing.
 */

import { FreesoloError } from '../errors.js';
import {
  consumePaidStartAuthorization,
  isPaidStartAuthorization,
  type PaidStartAuthorization,
} from '../guardrails/paid.js';
import type { HttpClient } from './http.js';
import { ROUTES } from './routes.js';

export type Json = Record<string, unknown>;

export type JobStatus =
  'queued' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'user_stopped' | 'cancelled';

export interface Job extends Json {
  jobId?: string;
  projectId?: string;
  trainingTaskId?: string;
  action?: string;
  status?: JobStatus | string;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  repoUrl?: string | null;
  name?: string | null;
  baseModel?: string | null;
  thinking?: boolean;
  researcherModel?: string | null;
  priceCents?: number | null;
  freeRun?: boolean;
  includeTraces?: boolean;
  prompt?: string | null;
  datasetUploads?: Array<{ name?: string | null; size?: number | null }>;
  environmentSlug?: string | null;
  result?: Json | null;
  error?: string | null;
  message?: string;
  liveStatus?: string | null;
}

export interface JobScope {
  projectId: string;
  trainingTaskId: string;
}

export interface DatasetUploadRef {
  name: string;
  path: string;
  size: number;
}

/** Fields of the start request this project sends. `environmentVariables` is deliberately absent (PRD N3). */
export interface StartJobParams {
  projectId: string;
  prompt: string;
  name?: string;
  sourceRepoUrl?: string;
  environmentSlug?: string;
  baseModel?: string;
  thinking?: boolean;
  researcherModel?: string;
  includeTraces?: boolean;
  datasetUploads?: DatasetUploadRef[];
}

export interface DryRunResponse extends Json {
  ok?: boolean;
  dryRun?: boolean;
  trainingTaskId?: string;
  environment?: Json | null;
  quote?: Json;
}

export interface JobPage extends Json {
  job?: Job;
  jobs?: Job[] | null;
  messages?: Json[] | null;
  activity?: Json[] | null;
}

export interface TracesExport extends Json {
  records?: Json[];
  traces?: number;
  skipped?: number;
  format?: string;
}

export type TraceFormat = 'records' | 'prompts' | 'raw';

function asObject(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

/** The objects in a list. Items that are not objects are dropped, so a caller can read fields without checks. */
function asArray<T = Json>(value: unknown): T[] {
  return Array.isArray(value)
    ? (value.filter(
        (item) => item !== null && typeof item === 'object' && !Array.isArray(item),
      ) as T[])
    : [];
}

/** `{job: {...}}` or a bare job object. */
function unwrapJob(value: unknown): Job {
  const record = asObject(value);
  const inner = record.job;
  return (inner && typeof inner === 'object' ? inner : record) as Job;
}

/** Drop undefined so optional fields are omitted, never sent as null. */
function compact<T extends Json>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function startBody(params: StartJobParams, dryRun: boolean): Json {
  return compact({
    action: 'training',
    projectId: params.projectId,
    prompt: params.prompt,
    name: params.name,
    sourceRepoUrl: params.sourceRepoUrl,
    environmentSlug: params.environmentSlug,
    baseModel: params.baseModel,
    thinking: params.thinking,
    researcherModel: params.researcherModel,
    includeTraces: params.includeTraces,
    datasetUploads: params.datasetUploads?.length ? params.datasetUploads : undefined,
    // Always explicit. The API default is false, which would be a real, paid job.
    dryRun,
  });
}

export class PlatformClient {
  // A real private field. Code outside this class cannot reach the HTTP client through it,
  // so it cannot send a start request that skipped the checks in startPaidJob.
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** The host requests really go to. Messages name it, so an address override is visible. */
  get host(): string {
    return this.#http.host;
  }

  async verifyAuth(): Promise<Json> {
    return asObject((await this.#http.request(ROUTES.authVerify)).data);
  }

  async getCredits(): Promise<Json> {
    return asObject((await this.#http.request(ROUTES.credits)).data);
  }

  async listProjects(): Promise<Json[]> {
    const { data } = await this.#http.request(ROUTES.listProjects);
    return asArray(Array.isArray(data) ? data : asObject(data).projects);
  }

  async createProject(input: {
    name: string;
    description?: string;
    trainMode?: 'agent' | 'manual';
  }): Promise<Json> {
    const { data } = await this.#http.request(ROUTES.createProject, {
      body: compact({ ...input }),
    });
    const record = asObject(data);
    return asObject(record.project ?? record);
  }

  async getProject(projectId: string): Promise<Json> {
    const { data } = await this.#http.request(ROUTES.getProject, {
      params: { project_id: projectId },
      what: `project ${projectId}`,
    });
    const record = asObject(data);
    return record.project && typeof record.project === 'object' ? (record.project as Json) : record;
  }

  async listResearcherModels(): Promise<unknown> {
    return (await this.#http.request(ROUTES.researcherModels)).data;
  }

  /** Price check. Sends `dryRun: true`. Never starts or charges anything. */
  async quoteJob(params: StartJobParams): Promise<DryRunResponse> {
    const { data } = await this.#http.request(ROUTES.startJob, { body: startBody(params, true) });
    const record = asObject(data) as DryRunResponse;
    if (record.dryRun !== true || 'job' in record) {
      // The server did not treat this as a dry run. Refuse to interpret it as a quote.
      throw new FreesoloError({
        kind: 'upstream',
        backend: 'platform',
        message:
          'Freesolo did not confirm the dry run for a price check (the response had no "dryRun: true"). ' +
          'Check freesolo_list_training_jobs to see whether a job was created.',
        mayHaveHappened: true,
      });
    }
    return record;
  }

  /**
   * The one paid call in this project. Sends `dryRun: false`.
   *
   * It takes no request of its own. It sends exactly the request stored in the
   * authorization, so the job that starts is the job whose price was checked. It refuses
   * when the value is not a real authorization, when the authorization holds no request,
   * and when the authorization was used before: one authorization sends one request.
   * This request is never retried (PRD 9.5).
   */
  async startPaidJob(authorization: PaidStartAuthorization): Promise<Job> {
    if (!isPaidStartAuthorization(authorization)) {
      throw new FreesoloError({
        kind: 'guardrail',
        message: 'Refused to start a training job without a verified quote. Nothing was started.',
        data: { refusal: 'no_authorization', job_started: false },
      });
    }
    const request = authorization.request;
    if (request === undefined) {
      throw new FreesoloError({
        kind: 'guardrail',
        message:
          'Refused to start a training job: the price check was not made for a start request. Nothing was started.',
        data: { refusal: 'authorization_without_request', job_started: false },
      });
    }
    // No await between this check and the request, so two calls cannot both pass it.
    if (!consumePaidStartAuthorization(authorization)) {
      throw new FreesoloError({
        kind: 'guardrail',
        message:
          'Refused to send a second start request for one price check. Nothing was started by this call. ' +
          'Check freesolo_list_training_jobs for the job that the first request started.',
        data: { refusal: 'authorization_used', job_started: false },
      });
    }
    const { data } = await this.#http.request(ROUTES.startJob, { body: startBody(request, false) });
    return unwrapJob(data);
  }

  /**
   * `timeoutMs` replaces the timeout of the route. `noRetry` sends the read once, without
   * the usual retries, for a read that must end inside a known time.
   */
  async listJobs(
    options: {
      limit?: number;
      projectId?: string;
      trainingTaskId?: string;
      timeoutMs?: number;
      noRetry?: boolean;
    } = {},
  ): Promise<Job[]> {
    const { data } = await this.#http.request(ROUTES.listJobs, {
      query: {
        limit: options.limit,
        projectId: options.projectId,
        trainingTaskId: options.trainingTaskId,
      },
      timeoutMs: options.timeoutMs,
      noRetry: options.noRetry,
    });
    return asArray<Job>(Array.isArray(data) ? data : asObject(data).jobs);
  }

  async getJob(jobId: string): Promise<Job> {
    const { data } = await this.#http.request(ROUTES.getJob, {
      params: { job_id: jobId },
      what: `training job ${jobId}`,
    });
    return unwrapJob(data);
  }

  async getJobPage(jobId: string, scope: JobScope, activityLimit: number): Promise<JobPage> {
    const { data } = await this.#http.request(ROUTES.jobPage, {
      params: { job_id: jobId },
      query: {
        projectId: scope.projectId,
        trainingTaskId: scope.trainingTaskId,
        limit: 1,
        activityLimit,
      },
      what: `training job ${jobId}`,
    });
    return asObject(data) as JobPage;
  }

  async listJobMessages(jobId: string, scope: JobScope): Promise<Json[]> {
    const { data } = await this.#http.request(ROUTES.listJobMessages, {
      params: { job_id: jobId },
      query: { projectId: scope.projectId, trainingTaskId: scope.trainingTaskId },
      what: `training job ${jobId}`,
    });
    return asArray(Array.isArray(data) ? data : asObject(data).messages);
  }

  async sendJobMessage(jobId: string, scope: JobScope, content: string): Promise<Json> {
    const { data } = await this.#http.request(ROUTES.sendJobMessage, {
      params: { job_id: jobId },
      body: { projectId: scope.projectId, trainingTaskId: scope.trainingTaskId, content },
      what: `training job ${jobId}`,
    });
    const record = asObject(data);
    return record.message && typeof record.message === 'object' ? (record.message as Json) : record;
  }

  async stopJob(jobId: string, scope: JobScope): Promise<Job> {
    const { data } = await this.#http.request(ROUTES.stopJob, {
      params: { job_id: jobId },
      body: { projectId: scope.projectId, trainingTaskId: scope.trainingTaskId },
      what: `training job ${jobId}`,
    });
    return unwrapJob(data);
  }

  async resumeJob(jobId: string, scope: JobScope, message?: string): Promise<Job> {
    const { data } = await this.#http.request(ROUTES.resumeJob, {
      params: { job_id: jobId },
      body: compact({ projectId: scope.projectId, trainingTaskId: scope.trainingTaskId, message }),
      what: `training job ${jobId}`,
    });
    return unwrapJob(data);
  }

  /** `dryRun` is required here on purpose. An empty body would be a real deploy. */
  async deployJob(jobId: string, options: { dryRun: boolean }): Promise<Json> {
    const { data } = await this.#http.request(ROUTES.deployJob, {
      params: { job_id: jobId },
      body: { dryRun: options.dryRun !== false },
      what: `training job ${jobId}`,
    });
    return asObject(data);
  }

  async getJobDeployment(jobId: string): Promise<Json> {
    const { data } = await this.#http.request(ROUTES.getJobDeployment, {
      params: { job_id: jobId },
      what: `training job ${jobId}`,
    });
    return asObject(data);
  }

  async mintUploadUrl(input: {
    projectId: string;
    fileName: string;
    size: number;
  }): Promise<{ uploadUrl: string; path: string }> {
    const { data } = await this.#http.request(ROUTES.uploadUrl, { body: { ...input } });
    const record = asObject(data);
    const uploadUrl = record.uploadUrl ?? record.upload_url ?? record.url;
    const path = record.path ?? record.objectPath ?? record.key;
    if (typeof uploadUrl !== 'string' || typeof path !== 'string') {
      throw new FreesoloError({
        kind: 'upstream',
        backend: 'platform',
        message:
          'Freesolo did not return an upload URL and path for the file. Nothing was uploaded.',
      });
    }
    return { uploadUrl, path };
  }

  async listTraceProjects(): Promise<Json[]> {
    const { data } = await this.#http.request(ROUTES.traceProjects);
    return asArray(Array.isArray(data) ? data : asObject(data).projects);
  }

  /** `limit` is always sent. The API default is 1000. */
  async exportTraces(input: {
    projectId: string;
    limit: number;
    format: TraceFormat;
    traceIds?: string[];
  }): Promise<TracesExport> {
    const { data } = await this.#http.request(ROUTES.exportTraces, {
      query: {
        project_id: input.projectId,
        limit: input.limit,
        format: input.format,
        trace_id: input.traceIds?.length ? input.traceIds : undefined,
      },
      what: `project ${input.projectId}`,
    });
    return asObject(data) as TracesExport;
  }
}
