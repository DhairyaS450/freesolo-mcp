/**
 * End to end tests of the real program. Each test starts `node --import tsx src/cli.ts`
 * as a child process, the way an MCP client does, and talks to it over stdin and stdout.
 *
 * Safety: every child gets an explicit environment (see helpers.ts). Its API addresses
 * point at a local HTTP server, its saved-login folder and home folder are fresh temp
 * folders, and the only keys it ever sees are the fake ones defined in helpers.ts.
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import path from 'node:path';
import {
  allTools,
  configFromEnv,
  createContext,
  PACKAGE_NAME,
  PACKAGE_VERSION,
} from '@freesolo-mcp/core';
import { createUploadsPort } from '@freesolo-mcp/core/node';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  childEnv,
  FAKE_KEY,
  FAKE_KEY_PARTS,
  FAKE_LOGIN_KEY,
  isAddressWarning,
  type MockUpstream,
  makeSandbox,
  resultText,
  type Sandbox,
  SERVER_COMMAND,
  SETUP_TEXT,
  startMockUpstream,
} from './helpers.js';

/** Starting Node with the TypeScript loader takes about a second. Leave room for a slow machine. */
const SPAWN_TEST_TIMEOUT_MS = 45_000;
const WAIT = { timeout: 20_000, interval: 25 };

let upstream: MockUpstream;
let sandbox: Sandbox;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  upstream = await startMockUpstream();
});

afterAll(async () => {
  await upstream.close();
});

beforeEach(() => {
  upstream.requests.length = 0;
  upstream.stall = false;
  sandbox = makeSandbox();
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  sandbox.remove();
});

/**
 * Start the program and connect a real MCP client to it. By default the client opens with
 * the 2025 `initialize` handshake, like most clients today. `negotiate` makes it ask for the
 * newest protocol revision first.
 */
async function connect(extra: Record<string, string> = {}, options: { negotiate?: boolean } = {}) {
  const transport = new StdioClientTransport({
    ...SERVER_COMMAND,
    env: childEnv(upstream, sandbox, extra),
    cwd: sandbox.workDir,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: unknown) => {
    stderr += String(chunk);
  });
  const client = new Client(
    { name: 'stdio-process-test', version: '0.0.0' },
    options.negotiate ? { versionNegotiation: { mode: 'auto' } } : undefined,
  );
  await client.connect(transport);
  cleanups.push(() => client.close());
  return { client, stderr: () => stderr };
}

interface RawServer {
  child: ChildProcessWithoutNullStreams;
  stdout(): string;
  stderr(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  send(message: Record<string, unknown>): void;
  /** Wait for the response with this id and return it. */
  response(id: number): Promise<Record<string, unknown>>;
}

/** Start the program with plain pipes, to look at the exact bytes it writes. */
function spawnServer(args: string[] = [], extra: Record<string, string> = {}): RawServer {
  const child = spawn(SERVER_COMMAND.command, [...SERVER_COMMAND.args, ...args], {
    env: childEnv(upstream, sandbox, extra),
    cwd: sandbox.workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
  });
  const responses = (): Array<Record<string, unknown>> =>
    stdout
      .split('\n')
      .filter((line) => line.trim() !== '')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    send(message) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    },
    response(id) {
      return vi.waitFor(() => {
        const found = responses().find((message) => message.id === id && !('method' in message));
        if (!found) throw new Error(`No response with id ${id} yet. stderr so far: ${stderr}`);
        return found;
      }, WAIT);
    },
  };
}

/** Do the MCP handshake by hand on a raw server. */
async function handshake(server: RawServer): Promise<void> {
  server.send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'stdio-process-test', version: '0.0.0' },
    },
  });
  const init = await server.response(1);
  expect(init.result).toMatchObject({
    serverInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
  });
  server.send({ method: 'notifications/initialized' });
}

/** The tools core offers for a stdio context, worked out without the program under test. */
function coreTools() {
  const { config } = configFromEnv({}, sandbox.workDir);
  const ctx = createContext({
    config,
    secret: 'reference-secret-0123456789abcdef',
    uploads: createUploadsPort(sandbox.workDir),
  });
  return allTools(ctx);
}

function expectNoKeyIn(text: string): void {
  expect(text).not.toContain(FAKE_KEY);
  expect(text).not.toContain(FAKE_LOGIN_KEY);
  for (const part of FAKE_KEY_PARTS) expect(text).not.toContain(part);
}

describe('freesolo-mcp as a child process', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  it('lists every tool in standard mode', async () => {
    const { client, stderr } = await connect({ FREESOLO_API_KEY: FAKE_KEY });
    const { tools } = await client.listTools();
    const expected = coreTools().map((tool) => tool.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...expected].sort());
    for (const tool of tools) {
      expect(tool.name).toMatch(/^freesolo_[a-z0-9_]+$/);
      expect(tool.inputSchema.type).toBe('object');
    }
    await vi.waitFor(() => expect(stderr()).toContain('Mode: standard.'), WAIT);
  });

  it('offers the files field on the quote tool, because uploads are on for stdio', async () => {
    const { client } = await connect({ FREESOLO_API_KEY: FAKE_KEY });
    const { tools } = await client.listTools();
    const quote = tools.find((tool) => tool.name === 'freesolo_quote_training_job');
    expect(quote, 'freesolo_quote_training_job is not registered').toBeDefined();
    expect(Object.keys(quote?.inputSchema.properties ?? {})).toContain('files');
  });

  it('lists only read tools when FREESOLO_MCP_MODE is read-only', async () => {
    const { client, stderr } = await connect({
      FREESOLO_API_KEY: FAKE_KEY,
      FREESOLO_MCP_MODE: 'read-only',
    });
    const { tools } = await client.listTools();
    const all = coreTools();
    const readNames = all.filter((tool) => tool.class === 'read').map((tool) => tool.name);
    const names = tools.map((tool) => tool.name);
    expect(names.sort()).toEqual([...readNames].sort());
    for (const tool of all) {
      if (tool.class !== 'read') expect(names, tool.name).not.toContain(tool.name);
    }
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    await vi.waitFor(() => expect(stderr()).toContain('Mode: read-only.'), WAIT);
  });

  it('starts with no key and answers a tool call with the setup message', async () => {
    const { client, stderr } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('freesolo_whoami');
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(SETUP_TEXT);
    expect(upstream.requests).toHaveLength(0);
    await vi.waitFor(() => expect(stderr()).toContain('API key: not found.'), WAIT);
  });

  it('reaches the API with the Bearer header and returns the account', async () => {
    const { client, stderr } = await connect({ FREESOLO_API_KEY: FAKE_KEY });
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain('user@example.com');
    expect(result.structuredContent).toMatchObject({
      email: 'user@example.com',
      org_name: 'Example Org',
      flash: { version: '1.5.102', ok: true },
      server: { mode: 'standard', transport: 'stdio', uploads_enabled: true },
    });
    const me = upstream.requests.filter((request) => request.path === '/v1/me');
    expect(me).toHaveLength(1);
    expect(me[0]?.method).toBe('GET');
    expect(me[0]?.authorization).toBe(`Bearer ${FAKE_KEY}`);
    await vi.waitFor(() => expect(stderr()).toContain('API key: found in FREESOLO_API_KEY.'), WAIT);
    expectNoKeyIn(stderr());
    expectNoKeyIn(JSON.stringify(result));
  });

  it('serves a client that negotiates the newest protocol revision', async () => {
    const { client } = await connect({ FREESOLO_API_KEY: FAKE_KEY }, { negotiate: true });
    expect(client.getProtocolEra()).toBe('modern');
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('freesolo_whoami');
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ email: 'user@example.com' });
  });

  it('uses the saved Flash CLI login when FREESOLO_API_KEY is missing', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    const { client, stderr } = await connect();
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    const me = upstream.requests.find((request) => request.path === '/v1/me');
    expect(me?.authorization).toBe(`Bearer ${FAKE_LOGIN_KEY}`);
    await vi.waitFor(
      () => expect(stderr()).toContain('API key: found in the saved Flash CLI login.'),
      WAIT,
    );
    expectNoKeyIn(stderr());
  });

  it('refuses the saved Flash CLI login as an upload file before any request is sent', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    // One folder up from the working directory, so the Flash data folder is inside the upload root.
    const { client } = await connect({
      FREESOLO_API_KEY: FAKE_KEY,
      FREESOLO_UPLOAD_ROOT: path.dirname(sandbox.flashDir),
    });
    const result = await client.callTool({
      name: 'freesolo_quote_training_job',
      arguments: {
        project_id: '00000000-0000-4000-8000-000000000003',
        prompt: 'Teach the model to answer support questions in a friendly way.',
        files: ['flash/config.json'],
      },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Upload refused for "flash/config.json"');
    expect(resultText(result)).toContain('reads the Freesolo API key from');
    expectNoKeyIn(JSON.stringify(result));
    expect(upstream.requests).toHaveLength(0);
  });

  it('counts an unexpanded placeholder in FREESOLO_API_KEY as no key', async () => {
    // Built from pieces so no tool mistakes this for a template string.
    const placeholder = `$${'{'}FREESOLO_API_KEY${'}'}`;
    const { client, stderr } = await connect({ FREESOLO_API_KEY: placeholder });
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(SETUP_TEXT);
    expect(upstream.requests).toHaveLength(0);
    await vi.waitFor(() => expect(stderr()).toContain('unexpanded placeholder'), WAIT);
    expect(stderr()).toContain('API key: not found.');
  });

  it('writes only protocol messages to stdout, keeps the key out of stderr, and exits when stdin closes', async () => {
    const server = spawnServer([], { FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_DEBUG: '1' });
    await handshake(server);
    server.send({ id: 2, method: 'tools/list', params: {} });
    const list = await server.response(2);
    expect((list.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
    server.send({
      id: 3,
      method: 'tools/call',
      params: { name: 'freesolo_whoami', arguments: {} },
    });
    const call = await server.response(3);
    expect(JSON.stringify(call.result)).toContain('user@example.com');
    // Bad input must not take the server down or put anything but protocol on stdout:
    // a line that is not JSON, then JSON that is not an MCP message.
    server.child.stdin.write('this is not json\n');
    server.child.stdin.write('{"hello":"there"}\n');
    server.send({ id: 4, method: 'ping' });
    await server.response(4);

    const closedAt = Date.now();
    server.child.stdin.end();
    const exit = await server.exited;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(Date.now() - closedAt).toBeLessThan(5_000);

    const lines = server.stdout().split('\n');
    expect(lines.pop()).toBe('');
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) {
      const message = JSON.parse(line) as Record<string, unknown>;
      expect(message.jsonrpc).toBe('2.0');
    }
    expectNoKeyIn(server.stdout());

    const stderrLines = server.stderr().split('\n').filter(Boolean);
    const startLine = stderrLines.indexOf(
      `${PACKAGE_NAME} ${PACKAGE_VERSION} (unofficial) started on stdio. Mode: standard. API key: found in FREESOLO_API_KEY.`,
    );
    expect(startLine).toBeGreaterThanOrEqual(0);
    // Debug mode is on, so the rest of stderr is one JSON object per line, after the lines
    // that say the API addresses point at the mock.
    const rest = stderrLines.slice(startLine + 1);
    expect(rest.filter(isAddressWarning)).toHaveLength(3);
    const entries = rest
      .filter((line) => !isAddressWarning(line))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(
      entries.some((entry) => entry.event === 'tool' && entry.tool === 'freesolo_whoami'),
    ).toBe(true);
    expect(entries.some((entry) => entry.event === 'upstream')).toBe(true);
    expect(entries.some((entry) => entry.event === 'transport_error')).toBe(true);
    expectNoKeyIn(server.stderr());
  });

  it('exits when stdin closes before any message arrives', async () => {
    const server = spawnServer();
    await vi.waitFor(() => expect(server.stderr()).toContain('started on stdio'), WAIT);
    server.child.stdin.end();
    expect(await server.exited).toEqual({ code: 0, signal: null });
    expect(server.stdout()).toBe('');
  });

  it('exits when stdin closes while an API call is still waiting for an answer', async () => {
    upstream.stall = true;
    cleanups.push(() => {
      upstream.stall = false;
    });
    const server = spawnServer([], { FREESOLO_API_KEY: FAKE_KEY });
    await handshake(server);
    server.send({
      id: 2,
      method: 'tools/call',
      params: { name: 'freesolo_whoami', arguments: {} },
    });
    await vi.waitFor(() => expect(upstream.requests.length).toBeGreaterThan(0), WAIT);
    const closedAt = Date.now();
    server.child.stdin.end();
    expect(await server.exited).toEqual({ code: 0, signal: null });
    // The client has gone, so the server must not sit there until the API call times out.
    expect(Date.now() - closedAt).toBeLessThan(5_000);
  });

  it('prints the version for --version and exits', async () => {
    const server = spawnServer(['--version']);
    expect(await server.exited).toEqual({ code: 0, signal: null });
    expect(server.stdout()).toBe(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`);
    expect(server.stderr()).not.toContain('started on stdio');
  });

  it('prints help for --help and exits', async () => {
    const server = spawnServer(['--help']);
    expect(await server.exited).toEqual({ code: 0, signal: null });
    const help = server.stdout();
    expect(help).toContain('FREESOLO_API_KEY');
    expect(help).toContain('FREESOLO_SERVE_URL');
    expect(help).toContain('FREESOLO_MCP_DEBUG');
    expect(help).toMatch(/unofficial/i);
    expect(server.stderr()).not.toContain('started on stdio');
  });

  it('exits with code 2 for an unknown argument', async () => {
    const server = spawnServer(['--read-only']);
    expect(await server.exited).toEqual({ code: 2, signal: null });
    expect(server.stdout()).toBe('');
    expect(server.stderr()).toContain('unknown argument "--read-only"');
  });

  // Windows has no signals that a handler can catch from another process, so this runs elsewhere.
  it.skipIf(process.platform === 'win32').each(['SIGTERM', 'SIGINT'] as const)(
    'exits cleanly on %s',
    async (signal) => {
      const server = spawnServer();
      await handshake(server);
      server.child.kill(signal);
      expect(await server.exited).toEqual({ code: 0, signal: null });
    },
  );
});
