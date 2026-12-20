/**
 * Shared test helpers. No test in this repo talks to a real Freesolo host: every context
 * built here uses a fake `fetch` that fails the test on any request it was not told about.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CoreConfig } from '../src/config.js';
import {
  type CreateContextOptions,
  createContext,
  type LogEntry,
  type ToolContext,
} from '../src/context.js';
import { runTool, type ToolCallResult } from '../src/tools/define.js';
import { toolsFor } from '../src/tools/index.js';

export const PLATFORM = 'https://api.freesolo.co';
export const FLASH = 'https://flash.freesolo.co';
export const SERVE = 'https://serve.freesolo.co';

/** A key that looks real enough for the redactor. It is not a real key. */
export const TEST_KEY = 'fslo_test_0123456789abcdefghijklmnop';
export const TEST_SECRET = 'test-confirmation-secret-0123456789';
/** 2026-12-20T12:00:00Z */
export const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

/** Ids as they appear in the scrubbed fixtures. */
export const JOB_ID = '00000000-0000-4000-8000-000000000004';
export const TASK_ID = '00000000-0000-4000-8000-000000000005';
export const PROJECT_ID = '00000000-0000-4000-8000-000000000003';

const FIXTURE_DIR = fileURLToPath(new URL('../../../docs/api/fixtures/', import.meta.url));

export interface Fixture {
  name: string;
  request: {
    method: string;
    host: string;
    path: string;
    query?: Record<string, unknown>;
    body?: unknown;
  };
  status: number;
  headers?: Record<string, string>;
  note?: string;
  response: unknown;
}

/** A scrubbed real response captured in Phase 0 (docs/api/fixtures). */
export function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(`${FIXTURE_DIR}${name}.json`, 'utf8')) as Fixture;
}

/** A deep copy of a fixture's response body, safe to edit in a test. */
export function fixtureBody<T = Record<string, unknown>>(name: string): T {
  return structuredClone(fixture(name).response) as T;
}

export interface MockCall {
  method: string;
  url: URL;
  /** `METHOD https://host/path`, without the query string. */
  key: string;
  headers: Headers;
  body: unknown;
}

export type MockReply =
  | Response
  | { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }
  | Error;

export type MockHandler = MockReply | ((call: MockCall) => MockReply | Promise<MockReply>);

export interface MockFetch {
  fetch: typeof fetch;
  calls: MockCall[];
  /** Calls whose key matches, for example `callsTo('POST', PLATFORM, '/api/training/jobs')`. */
  callsTo(method: string, base: string, path: string): MockCall[];
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function toResponse(reply: MockReply): Response {
  if (reply instanceof Response) return reply;
  if (reply instanceof Error) throw reply;
  if (reply.text !== undefined) {
    return new Response(reply.text, {
      status: reply.status ?? 200,
      headers: { 'content-type': 'text/plain', ...reply.headers },
    });
  }
  return json(reply.json ?? {}, reply.status ?? 200, reply.headers);
}

/**
 * Fake fetch. `routes` maps `METHOD https://host/path` to a reply. The query string is not
 * part of the key. Read it from `call.url` inside a handler function. A request with no
 * matching route throws, so a tool that calls something unexpected fails its test.
 */
export function mockFetch(routes: Record<string, MockHandler>): MockFetch {
  const calls: MockCall[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init?.body != null) {
      body = init.body;
    }
    const key = `${method} ${url.origin}${url.pathname}`;
    const call: MockCall = { method, url, key, headers, body };
    calls.push(call);
    const handler = routes[key];
    if (handler === undefined) throw new Error(`Unexpected request in test: ${key}`);
    const reply = typeof handler === 'function' ? await handler(call) : handler;
    return toResponse(reply instanceof Response ? reply.clone() : reply);
  };
  return {
    fetch: impl as typeof fetch,
    calls,
    callsTo: (method, base, path) =>
      calls.filter((call) => call.key === `${method.toUpperCase()} ${base}${path}`),
  };
}

export function testConfig(overrides: Partial<CoreConfig> = {}): CoreConfig {
  return {
    transport: 'stdio',
    mode: 'standard',
    maxJobCents: 10_000,
    platformBaseUrl: PLATFORM,
    flashBaseUrl: FLASH,
    serveBaseUrl: SERVE,
    raiseCapHint:
      'To allow it, set the FREESOLO_MAX_JOB_USD environment variable to a higher dollar amount.',
    ...overrides,
  };
}

export interface TestContext {
  ctx: ToolContext;
  mock: MockFetch;
  logs: LogEntry[];
}

/** Build a context over a fake fetch. Pass `apiKey: undefined` explicitly to test the no-key path. */
export function makeContext(
  routes: Record<string, MockHandler> = {},
  options: Partial<Omit<CreateContextOptions, 'config' | 'fetch'>> & {
    config?: Partial<CoreConfig>;
  } = {},
): TestContext {
  const mock = mockFetch(routes);
  const logs: LogEntry[] = [];
  const { config, ...rest } = options;
  const ctx = createContext({
    apiKey: TEST_KEY,
    secret: TEST_SECRET,
    now: () => NOW,
    sleep: async () => undefined,
    log: (entry) => logs.push(entry),
    ...rest,
    config: testConfig(config),
    fetch: mock.fetch,
  });
  return { ctx, mock, logs };
}

/**
 * Call a tool the way the MCP server does: find it in the registry for this context,
 * validate the arguments with its zod schema, then run it through `runTool`.
 */
export async function callTool(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallResult> {
  const def = toolsFor(ctx).find((tool) => tool.name === name);
  if (!def)
    throw new Error(`Tool ${name} is not registered in this context (mode ${ctx.config.mode}).`);
  const parsed = def.input.safeParse(args);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map(
        (issue: { path: PropertyKey[]; message: string }) =>
          `${issue.path.join('.')}: ${issue.message}`,
      )
      .join('; ');
    return {
      content: [{ type: 'text', text: `Input validation error: ${message}` }],
      structuredContent: { error: { kind: 'invalid_input', message } },
      isError: true,
    };
  }
  return runTool(def, parsed.data, ctx);
}

/** The text of a tool result. */
export function textOf(result: ToolCallResult): string {
  return result.content.map((part) => part.text).join('\n');
}

/** The names of the tools registered for a context. */
export function toolNames(ctx: ToolContext): string[] {
  return toolsFor(ctx).map((tool) => tool.name);
}
