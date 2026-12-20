/**
 * Flash control plane client, https://flash.freesolo.co (PRD 7.2).
 *
 * Facts checked in Phase 0 (docs/api/FINDINGS.md):
 *  - List routes take no query parameters. `limit` and `status` are applied by the tools.
 *  - Logs take a byte `offset` and return the next offset. There is no server-side tail.
 *  - `GET /v1/env-files/{env_id}` lists files. With `?file=` it returns the raw file bytes.
 *  - A deploy body always carries both `dry_run` and `checkpoint_id`.
 *  - `X-Freesolo-Org-Id` and `X-Freesolo-Project-Id` are honored only for Freesolo's own
 *    internal key, so this client never sends them.
 *
 * Responses are read tolerantly. Nothing here throws because a field is missing.
 */

import type { HttpClient } from './http.js';
import type { Json } from './platform.js';
import { ROUTES } from './routes.js';

function asObject(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

/** A bare array, or an array under one of the given keys. */
function asList(value: unknown, ...keys: string[]): Json[] {
  if (Array.isArray(value)) return value as Json[];
  const record = asObject(value);
  for (const key of keys) {
    const inner = record[key];
    if (Array.isArray(inner)) return inner as Json[];
  }
  return [];
}

export interface RunLogs extends Json {
  run_id?: string;
  logs?: string;
  /** Byte offset to pass next time to read only newer output. */
  offset?: number;
  state?: string;
}

export interface ChatBody {
  checkpoint_id: string;
  messages: Array<{ role: string; content: string }>;
  max_tokens: number;
  temperature: number;
}

export class FlashClient {
  constructor(readonly http: HttpClient) {}

  /** Public route. Sent without the key. */
  async health(): Promise<Json> {
    return asObject((await this.http.request(ROUTES.health)).data);
  }

  async me(): Promise<Json> {
    return asObject((await this.http.request(ROUTES.me)).data);
  }

  async listModels(): Promise<Json[]> {
    return asList((await this.http.request(ROUTES.models)).data, 'models');
  }

  async listEnvironments(): Promise<Json[]> {
    return asList((await this.http.request(ROUTES.listEnvs)).data, 'environments', 'envs');
  }

  /** File listing for one environment: `{dir, files: [{path, size}], fileCount, truncatedListing, readmePath}`. */
  async listEnvironmentFiles(environmentId: string): Promise<Json> {
    const { data } = await this.http.request(ROUTES.envFiles, {
      params: { env_id: environmentId },
      what: `environment ${environmentId}`,
    });
    return asObject(data);
  }

  /** Raw text of one file in an environment. */
  async getEnvironmentFile(environmentId: string, file: string): Promise<string> {
    const { data } = await this.http.request<string>(ROUTES.envFiles, {
      params: { env_id: environmentId },
      query: { file },
      responseType: 'text',
      headers: { accept: '*/*' },
      what: `file ${file} in environment ${environmentId}`,
    });
    return typeof data === 'string' ? data : '';
  }

  async listRuns(): Promise<Json[]> {
    return asList((await this.http.request(ROUTES.listRuns)).data, 'runs');
  }

  async getRun(runId: string): Promise<Json> {
    const { data } = await this.http.request(ROUTES.getRun, {
      params: { run_id: runId },
      what: `run ${runId}`,
    });
    const record = asObject(data);
    return record.run && typeof record.run === 'object' ? (record.run as Json) : record;
  }

  /**
   * A read from offset 0 gets the rotated older log in front, unless `archives` is false.
   * Then `archives=false` is sent and the page holds the current log only.
   */
  async getRunLogs(
    runId: string,
    offset?: number,
    options: { archives?: boolean } = {},
  ): Promise<RunLogs> {
    const { data } = await this.http.request(ROUTES.runLogs, {
      params: { run_id: runId },
      query: { offset, archives: options.archives === false ? false : undefined },
      what: `run ${runId}`,
    });
    if (typeof data === 'string') return { run_id: runId, logs: data };
    return asObject(data) as RunLogs;
  }

  async listRunCheckpoints(runId: string): Promise<Json[]> {
    const { data } = await this.http.request(ROUTES.runCheckpoints, {
      params: { run_id: runId },
      what: `run ${runId}`,
    });
    return asList(data, 'checkpoints');
  }

  async cancelRun(runId: string): Promise<Json> {
    const { data } = await this.http.request(ROUTES.cancelRun, {
      params: { run_id: runId },
      what: `run ${runId}`,
    });
    return asObject(data);
  }

  async listDeployments(): Promise<Json[]> {
    return asList((await this.http.request(ROUTES.listDeployments)).data, 'deployments');
  }

  /** State of one checkpoint's deployment, or of every deployment of the run when no checkpoint is given. */
  async getRunDeployment(runId: string, checkpointId?: string): Promise<Json> {
    const { data } = await this.http.request(ROUTES.getRunDeployment, {
      params: { run_id: runId },
      query: { checkpoint_id: checkpointId },
      what: checkpointId ? `checkpoint ${checkpointId}` : `run ${runId}`,
    });
    return asObject(data);
  }

  /** `dryRun` is required here on purpose. Both keys are always sent, as the official CLI does. */
  async deployRun(
    runId: string,
    options: { checkpointId: string; dryRun: boolean },
  ): Promise<Json> {
    const { data } = await this.http.request(ROUTES.deployRun, {
      params: { run_id: runId },
      body: {
        dry_run: options.dryRun !== false,
        checkpoint_id: options.checkpointId,
      },
      what: `checkpoint ${options.checkpointId}`,
    });
    return asObject(data);
  }

  async undeployRun(runId: string, checkpointId: string): Promise<Json> {
    const { data } = await this.http.request(ROUTES.undeployRun, {
      params: { run_id: runId },
      query: { checkpoint_id: checkpointId },
      what: `checkpoint ${checkpointId}`,
    });
    return asObject(data);
  }

  /** Chat with a deployed checkpoint of one of the caller's own Flash runs. Billed per token. Never retried. */
  async runChat(runId: string, body: ChatBody): Promise<Json> {
    const { data } = await this.http.request(ROUTES.runChat, {
      params: { run_id: runId },
      // One whole answer. The route streams only when asked to.
      body: { ...body, stream: false },
      what: `checkpoint ${body.checkpoint_id}`,
    });
    return asObject(data);
  }
}
