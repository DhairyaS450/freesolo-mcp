/**
 * Serving host client, https://serve.freesolo.co.
 *
 * This host is not in the PRD. Phase 0 found that a deployed checkpoint answers on the
 * OpenAI-compatible route of the serving host (`deployment.openai_base_url`, by default
 * `https://serve.freesolo.co/v1`), not on api.freesolo.co. See docs/api/DRIFT.md.
 *
 * The key is only ever sent to the one serving origin this client was built with. A
 * deployment that reports a different inference URL is refused, not followed, because
 * following an address from a response would let a response decide where the key goes.
 */

import { FreesoloError } from '../errors.js';
import type { HttpClient } from './http.js';
import type { Json } from './platform.js';
import { ROUTES } from './routes.js';

export interface ServeChatBody {
  /** The checkpoint id, for example `RUN_ID/final`. */
  model: string;
  messages: Array<{ role: string; content: string }>;
  max_tokens: number;
  temperature: number;
}

export class ServeClient {
  constructor(readonly http: HttpClient) {}

  /** The only OpenAI base URL this client talks to, for example `https://serve.freesolo.co/v1`. */
  get openAiBaseUrl(): string {
    return `${this.http.baseUrl}/v1`;
  }

  /**
   * Check an `openai_base_url` reported by a deployment. Undefined is fine (the default
   * host is used). A different origin or path is refused.
   */
  assertSameBaseUrl(reported: unknown): void {
    if (reported === undefined || reported === null || reported === '') return;
    let ok = false;
    if (typeof reported === 'string') {
      try {
        const url = new URL(reported);
        const ours = new URL(this.openAiBaseUrl);
        ok =
          url.origin === ours.origin &&
          url.pathname.replace(/\/+$/, '') === ours.pathname.replace(/\/+$/, '');
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      throw new FreesoloError({
        kind: 'guardrail',
        message:
          `This deployment reports an inference address that is not ${this.openAiBaseUrl}. ` +
          'freesolo-mcp only sends the API key to known Freesolo hosts, so the chat request was not sent. ' +
          'Use the address shown in the Freesolo dashboard with your own OpenAI-compatible client.',
        data: { refusal: 'unknown_inference_host' },
      });
    }
  }

  /** One chat completion. Billed per token. Never retried. */
  async chat(body: ServeChatBody): Promise<Json> {
    const { data } = await this.http.request(ROUTES.serveChat, {
      body: { ...body, stream: false },
      what: `checkpoint ${body.model}`,
    });
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Json) : {};
  }
}
