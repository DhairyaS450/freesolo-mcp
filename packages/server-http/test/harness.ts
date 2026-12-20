/**
 * Test harness for the hosted app. A real MCP client talks to `createApp` in process.
 * Upstream calls go to the fake fetch from the core test helpers, which fails the test on
 * any request it was not told about. Nothing here opens a network connection.
 */

import {
  type CoreConfig,
  configFromHeaders,
  createContext,
  type ToolContext,
  toolsFor,
} from '@freesolo-mcp/core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect } from 'vitest';
import {
  FLASH,
  fixtureBody,
  type MockCall,
  type MockFetch,
  type MockHandler,
  mockFetch,
  NOW,
  PLATFORM,
  PROJECT_ID,
  TASK_ID,
  TEST_SECRET,
} from '../../core/test/helpers.js';
import { type App, type CreateAppOptions, createApp, type LogLine } from '../src/index.js';

export const BASE = 'https://mcp.test';

/** A second fake key, for tests with two callers. Not a real key. */
export const OTHER_KEY = 'fslo_test_zyxwvutsrqponmlkjihgfedcba98';

export const JSON_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

/** Upstream routes that `freesolo_whoami` needs. */
export function whoamiRoutes(): Record<string, MockHandler> {
  return {
    [`GET ${FLASH}/v1/me`]: { json: fixtureBody('flash-me') },
    [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
  };
}

export const QUOTE_TOOL = 'freesolo_quote_training_job';
export const START_TOOL = 'freesolo_start_training_job';

/** Inputs for a quote and for the start that follows it. */
export const JOB_ARGS = {
  project_id: PROJECT_ID,
  prompt: 'Classify a customer support message into one of: billing, bug, how-to, other.',
};

const JOBS_PATH = '/api/training/jobs';

function isDryRun(call: MockCall): boolean {
  const body = call.body;
  return (
    body !== null && typeof body === 'object' && (body as { dryRun?: unknown }).dryRun === true
  );
}

/**
 * Upstream routes for quoting and starting a job that costs 75 dollars, with no free run.
 * Every real start is answered with a new job. The job list never changes: it holds one old
 * job with another prompt. So nothing that Freesolo answers can show a second start that
 * the job already exists, and only the server's own memory of used quotes can stop it.
 */
export function paidJobRoutes(): Record<string, MockHandler> {
  let started = 0;
  const quote = fixtureBody<{ quote: Record<string, unknown> }>('platform-job-quote-dry-run');
  quote.quote = {
    ...quote.quote,
    priceCents: 7500,
    listPriceCents: 7500,
    freeRun: false,
    affordable: true,
    credits: { balanceCents: 20_000, hasCard: false, autoTopupEnabled: false },
  };
  return {
    [`POST ${PLATFORM}${JOBS_PATH}`]: (call) => {
      if (isDryRun(call)) return { json: quote };
      started += 1;
      return {
        status: 202,
        json: {
          ok: true,
          job: {
            jobId: `00000000-0000-4000-8000-0000000000a${started % 10}`,
            projectId: PROJECT_ID,
            trainingTaskId: TASK_ID,
            action: 'training',
            status: 'queued',
            createdAt: new Date(NOW).toISOString(),
            startedAt: null,
            finishedAt: null,
            name: null,
            baseModel: 'Qwen/Qwen3.5-9B',
            priceCents: 7500,
            freeRun: false,
            prompt: JOB_ARGS.prompt,
            datasetUploads: [],
            message: 'Training job queued.',
          },
        },
      };
    },
    [`GET ${PLATFORM}/api/billing/credits`]: {
      json: {
        ...fixtureBody<Record<string, unknown>>('platform-credits'),
        balanceCents: 20_000,
        hasCard: false,
        freeRunAvailable: false,
      },
    },
    [`GET ${PLATFORM}${JOBS_PATH}`]: {
      json: { ok: true, jobs: fixtureBody<{ jobs: unknown[] }>('platform-jobs-by-project').jobs },
    },
  };
}

/** Requests that start a paid job: every POST to the job route whose body does not say `dryRun: true`. */
export function realStarts(harness: Pick<Harness, 'mock'>): MockCall[] {
  return harness.mock.callsTo('POST', PLATFORM, JOBS_PATH).filter((call) => !isDryRun(call));
}

export interface Recorded {
  method: string;
  url: string;
  status: number;
  headers: Headers;
}

export interface ConnectOptions {
  /** Default `/mcp`. */
  path?: string;
  headers?: Record<string, string>;
  /** Default `auto`, which lands on the 2026 protocol with this server. */
  mode?: 'auto' | 'legacy';
}

export interface Harness {
  app: App;
  mock: MockFetch;
  logs: LogLine[];
  /** Every response the app gave in this test. */
  responses: Recorded[];
  /** Move the clock that the app sees. */
  advance(ms: number): void;
  /** Send one request straight to the app. `path` is added to https://mcp.test. */
  send(path: string, init?: RequestInit): Promise<Response>;
  /** POST a JSON-RPC message the way a 2025 client does. */
  rpc(path: string, message: unknown, headers?: Record<string, string>): Promise<Response>;
  /** Connect a real MCP client. */
  connect(options?: ConnectOptions): Promise<Client>;
  /** Close everything and check the rules that hold for every response. */
  close(): Promise<void>;
}

export interface HarnessOptions
  extends Omit<CreateAppOptions, 'fetch' | 'now' | 'logger' | 'sleep'> {
  routes?: Record<string, MockHandler>;
}

export function makeHarness(options: HarnessOptions = {}): Harness {
  const { routes = {}, ...appOptions } = options;
  const mock = mockFetch(routes);
  const logs: LogLine[] = [];
  const responses: Recorded[] = [];
  const clients: Client[] = [];
  let time = NOW;

  const app = createApp({
    ...appOptions,
    fetch: mock.fetch,
    now: () => time,
    sleep: async () => undefined,
    logger: (line) => logs.push(line),
  });

  async function dispatch(request: Request): Promise<Response> {
    const response = await app.fetch(request);
    responses.push({
      method: request.method,
      url: request.url,
      status: response.status,
      headers: new Headers(response.headers),
    });
    return response;
  }

  return {
    app,
    mock,
    logs,
    responses,
    advance: (ms) => {
      time += ms;
    },
    send: (path, init) => dispatch(new Request(`${BASE}${path}`, init)),
    rpc: (path, message, headers = {}) =>
      dispatch(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: { ...JSON_HEADERS, ...headers },
          body: JSON.stringify(message),
        }),
      ),
    connect: async ({ path = '/mcp', headers = {}, mode = 'auto' } = {}) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${BASE}${path}`), {
        fetch: (url, init) => dispatch(new Request(url, init)),
        requestInit: { headers },
      });
      const client = new Client(
        { name: 'server-http-test', version: '0.0.0' },
        { versionNegotiation: { mode } },
      );
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    close: async () => {
      while (clients.length) await clients.pop()?.close();
      await app.close();
      // These hold for every response of every test. A 401 or a WWW-Authenticate header
      // would start an OAuth sign-in in Claude. CORS headers are never sent.
      for (const response of responses) {
        const label = `${response.method} ${response.url} -> ${response.status}`;
        expect(response.status, label).not.toBe(401);
        expect(response.headers.has('www-authenticate'), label).toBe(false);
        expect(response.headers.has('access-control-allow-origin'), label).toBe(false);
        expect(response.headers.has('set-cookie'), label).toBe(false);
        expect(response.headers.has('mcp-session-id'), label).toBe(false);
        expect(response.headers.get('cache-control'), label).toBe('no-store');
      }
    },
  };
}

/** The text parts of a tool result, joined. */
export function resultText(result: { content?: unknown }): string {
  const parts = Array.isArray(result.content) ? result.content : [];
  return parts
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : ''))
    .join('\n');
}

/** A context like the one the hosted server builds, for reading the tool registry. */
export function hostedContext(
  headers: Record<string, string> = {},
  forceReadOnly = false,
): ToolContext {
  const { config } = configFromHeaders(new Headers(headers), { forceReadOnly });
  return createContext({ config, secret: TEST_SECRET });
}

/** Names of the tools the hosted server should list in this mode, read from the registry. */
export function registryNames(mode: CoreConfig['mode']): string[] {
  const ctx = hostedContext(mode === 'read-only' ? { 'x-freesolo-mcp-mode': 'read-only' } : {});
  return toolsFor(ctx)
    .map((tool) => tool.name)
    .sort();
}
