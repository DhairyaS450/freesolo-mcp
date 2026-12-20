/**
 * In-process tests for the stdio adapter. A real MCP client talks to `startStdioServer`
 * over an in-memory transport, so these run fast and need no child process. The spawned
 * program is covered in process.test.ts.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  allTools,
  configFromEnv,
  createContext,
  PACKAGE_NAME,
  PACKAGE_VERSION,
} from '@freesolo-mcp/core';
import { createUploadsPort, type UploadsPortOptions } from '@freesolo-mcp/core/node';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Transport } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { helpText, runCli, type StdioServerHandle, startStdioServer } from '../src/main.js';
import {
  FAKE_KEY,
  FAKE_KEY_PARTS,
  FAKE_LOGIN_KEY,
  isAddressWarning,
  type MockUpstream,
  makeSandbox,
  PACKAGE_DIR,
  resultText,
  type Sandbox,
  SETUP_TEXT,
  safeEnv,
  startMockUpstream,
} from './helpers.js';

/** Every uploads port that was made, with the root and the options it was made with. The real port is still built. */
const portsMade = vi.hoisted(() => ({
  calls: [] as Array<{ root: string; options: unknown }>,
}));

vi.mock('@freesolo-mcp/core/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@freesolo-mcp/core/node')>();
  return {
    ...actual,
    createUploadsPort: (root: string, options?: UploadsPortOptions) => {
      portsMade.calls.push({ root, options });
      return actual.createUploadsPort(root, options);
    },
  };
});

let upstream: MockUpstream;
let sandbox: Sandbox;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  upstream = await startMockUpstream();
});

afterAll(async () => {
  await upstream.close();
});

beforeEach(() => {
  upstream.requests.length = 0;
  portsMade.calls.length = 0;
  sandbox = makeSandbox();
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  sandbox.remove();
});

interface Session {
  client: Client;
  handle: StdioServerHandle;
  /** Everything the server wrote to its stderr writer so far. */
  stderr(): string;
  /**
   * The same text, one entry per line, without the three lines about changed API addresses.
   * Every test server has those, because its addresses point at the mock.
   */
  lines(): string[];
  /** Every line, the address lines included. */
  allLines(): string[];
}

async function open(
  extra: Record<string, string> = {},
  where: { cwd?: string; homeDir?: string | undefined } = {},
): Promise<Session> {
  const written: string[] = [];
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = await startStdioServer({
    env: safeEnv(upstream, sandbox, extra),
    cwd: where.cwd ?? sandbox.workDir,
    stderr: (text) => written.push(text),
    transport: serverSide,
    homeDir: 'homeDir' in where ? where.homeDir : sandbox.homeDir,
  });
  const client = new Client({ name: 'stdio-test', version: '0.0.0' });
  await client.connect(clientSide);
  cleanups.push(async () => {
    await client.close();
    await handle.close();
  });
  const stderr = () => written.join('');
  const allLines = () => stderr().split('\n').filter(Boolean);
  return {
    client,
    handle,
    stderr,
    lines: () => allLines().filter((line) => !isAddressWarning(line)),
    allLines,
  };
}

/** The tools core offers for a stdio context, worked out without the server under test. */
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

describe('startStdioServer', () => {
  it('writes one start line with the version, the mode and where the key came from', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY });
    expect(session.lines()).toEqual([
      `${PACKAGE_NAME} ${PACKAGE_VERSION} (unofficial) started on stdio. Mode: standard. API key: found in FREESOLO_API_KEY.`,
    ]);
    expectNoKeyIn(session.stderr());
  });

  it('says at startup which host gets the key when an API address was changed', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY });
    const host = new URL(upstream.url).host;
    const addressLines = session.allLines().filter(isAddressWarning);
    expect(addressLines).toHaveLength(3);
    for (const name of ['FREESOLO_BASE_URL', 'FLASH_API_URL', 'FREESOLO_SERVE_URL']) {
      const line = addressLines.find((entry) => entry.includes(name));
      expect(line, name).toContain(host);
    }
    // The start line still comes first.
    expect(session.allLines()[0]).toContain('started on stdio');
    expectNoKeyIn(session.stderr());
  });

  it('lists every core tool in standard mode', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY });
    const { tools } = await session.client.listTools();
    const expected = coreTools().map((tool) => tool.name);
    expect(expected.length).toBeGreaterThan(0);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...expected].sort());
    for (const tool of tools) expect(tool.name).toMatch(/^freesolo_[a-z0-9_]+$/);
  });

  it('lists only read tools in read-only mode', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_MODE: 'read-only' });
    const { tools } = await session.client.listTools();
    const readTools = coreTools().filter((tool) => tool.class === 'read');
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      readTools.map((tool) => tool.name).sort(),
    );
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    expect(session.lines()[0]).toContain('Mode: read-only.');
  });

  it('starts with no key, lists tools and answers calls with the setup message', async () => {
    const session = await open();
    expect(session.lines()).toHaveLength(1);
    expect(session.lines()[0]).toContain('API key: not found.');
    const { tools } = await session.client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('freesolo_whoami');
    const result = await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(SETUP_TEXT);
    expect(upstream.requests).toHaveLength(0);
  });

  it('sends the key from the environment as a Bearer header and returns the account', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY });
    const result = await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain('user@example.com');
    expect(result.structuredContent).toMatchObject({
      email: 'user@example.com',
      org_slug: 'example-org',
      server: { mode: 'standard', transport: 'stdio', uploads_enabled: true },
    });
    const me = upstream.requests.filter((request) => request.path === '/v1/me');
    expect(me).toHaveLength(1);
    expect(me[0]?.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(me[0]?.userAgent).toContain(PACKAGE_NAME);
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  it('uses the saved Flash CLI login when the environment has no key', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    const session = await open();
    expect(session.lines()[0]).toContain('API key: found in the saved Flash CLI login.');
    const result = await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    const me = upstream.requests.find((request) => request.path === '/v1/me');
    expect(me?.authorization).toBe(`Bearer ${FAKE_LOGIN_KEY}`);
    expectNoKeyIn(session.stderr());
  });

  it('never changes the saved Flash CLI login', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    const file = path.join(sandbox.flashDir, 'config.json');
    const before = readFileSync(file, 'utf8');
    const session = await open();
    await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('prefers the environment key over the saved login', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY });
    expect(session.lines()[0]).toContain('API key: found in FREESOLO_API_KEY.');
    await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    const me = upstream.requests.find((request) => request.path === '/v1/me');
    expect(me?.authorization).toBe(`Bearer ${FAKE_KEY}`);
  });

  it('treats an unexpanded placeholder as no key and says so', async () => {
    // Built from pieces so no tool mistakes this for a template string.
    const placeholder = `$${'{'}FREESOLO_API_KEY${'}'}`;
    const session = await open({ FREESOLO_API_KEY: placeholder });
    const lines = session.lines();
    expect(lines[0]).toContain('API key: not found.');
    expect(lines[1]).toContain('FREESOLO_API_KEY holds an unexpanded placeholder');
    const result = await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain(SETUP_TEXT);
    expect(upstream.requests).toHaveLength(0);
  });

  it('falls back to the saved login when the key is a placeholder', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    const session = await open({ FREESOLO_API_KEY: `$${'{'}FREESOLO_API_KEY${'}'}` });
    expect(session.lines()[0]).toContain('API key: found in the saved Flash CLI login.');
    const result = await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain('FREESOLO_API_KEY holds an unexpanded placeholder');
  });

  it('treats empty and blank values as not set', async () => {
    const session = await open({
      FREESOLO_API_KEY: '   ',
      FREESOLO_MCP_MODE: '',
      FREESOLO_MAX_JOB_USD: ' ',
      FREESOLO_UPLOAD_ROOT: '',
      FREESOLO_MCP_DEBUG: '',
    });
    expect(session.lines()).toEqual([
      `${PACKAGE_NAME} ${PACKAGE_VERSION} (unofficial) started on stdio. Mode: standard. API key: not found. Tools will answer with setup steps until one is set.`,
    ]);
  });

  it('falls back to read-only and warns when the mode is not a known value', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_MODE: 'yolo' });
    const lines = session.lines();
    expect(lines[0]).toContain('Mode: read-only.');
    expect(lines[1]).toMatch(/^freesolo-mcp warning: Unknown mode "yolo"/);
    const { tools } = await session.client.listTools();
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
  });

  it('warns about a bad spend cap', async () => {
    const session = await open({ FREESOLO_MAX_JOB_USD: 'lots' });
    expect(session.lines().some((line) => line.includes('warning: Spend cap "lots"'))).toBe(true);
  });

  it('writes no log lines unless FREESOLO_MCP_DEBUG is 1', async () => {
    const quiet = await open({ FREESOLO_API_KEY: FAKE_KEY });
    await quiet.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(quiet.lines()).toHaveLength(1);

    const alsoQuiet = await open({ FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_DEBUG: 'true' });
    await alsoQuiet.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(alsoQuiet.lines()).toHaveLength(1);
  });

  it('writes one JSON object per line for tool and upstream calls in debug mode', async () => {
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_DEBUG: '1' });
    await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    const [startLine, ...logLines] = session.lines();
    expect(startLine).toContain('started on stdio');
    const entries = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.length).toBeGreaterThanOrEqual(3);
    for (const entry of entries) expect(typeof entry.time).toBe('string');
    expect(entries.find((entry) => entry.event === 'tool')).toMatchObject({
      tool: 'freesolo_whoami',
      outcome: 'ok',
    });
    const upstreamEntries = entries.filter((entry) => entry.event === 'upstream');
    expect(upstreamEntries.length).toBeGreaterThanOrEqual(2);
    for (const entry of upstreamEntries)
      expect(entry).toMatchObject({ backend: 'flash', status: 200 });
    expectNoKeyIn(session.stderr());
  });

  it('keeps serving when the stderr writer throws', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = await startStdioServer({
      env: safeEnv(upstream, sandbox, { FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_DEBUG: '1' }),
      cwd: sandbox.workDir,
      stderr: () => {
        throw new Error('stderr is closed');
      },
      transport: serverSide,
      homeDir: sandbox.homeDir,
    });
    const client = new Client({ name: 'stdio-test', version: '0.0.0' });
    await client.connect(clientSide);
    cleanups.push(async () => {
      await client.close();
      await handle.close();
    });
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
  });

  it('close() ends the connection and can be called twice', async () => {
    const session = await open();
    let settled = false;
    void session.handle.closed.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await session.handle.close();
    await session.handle.closed;
    await session.handle.close();
    await expect(session.client.listTools()).rejects.toThrow();
  });

  it('reports the end of the connection when the client goes away', async () => {
    const session = await open();
    await session.client.close();
    await session.handle.closed;
  });

  it('rejects when the transport cannot start', async () => {
    const broken: Transport = {
      start: async () => {
        throw new Error('no pipe');
      },
      send: async () => undefined,
      close: async () => undefined,
    };
    await expect(
      startStdioServer({
        env: safeEnv(upstream, sandbox),
        cwd: sandbox.workDir,
        stderr: () => undefined,
        transport: broken,
        homeDir: sandbox.homeDir,
      }),
    ).rejects.toThrow('no pipe');
  });
});

describe('startStdioServer and local files', () => {
  /** Inputs the quote tool accepts. The mock upstream has no price route, so no price ever comes back. */
  const QUOTE = {
    project_id: '00000000-0000-4000-8000-000000000003',
    prompt: 'Teach the model to answer support questions in a friendly way.',
  };

  async function quote(session: Session, file: string) {
    return session.client.callTool({
      name: 'freesolo_quote_training_job',
      arguments: { ...QUOTE, files: [file] },
    });
  }

  it('tells the uploads port which file holds the saved login and which key is in use', async () => {
    await open({ FREESOLO_API_KEY: FAKE_KEY });
    expect(portsMade.calls).toEqual([
      {
        root: sandbox.workDir,
        options: {
          protectedPaths: [path.join(sandbox.flashDir, 'config.json')],
          secrets: [FAKE_KEY],
        },
      },
    ]);
  });

  it('protects the saved login and the key from it when that is where the key came from', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    await open();
    expect(portsMade.calls).toHaveLength(1);
    expect(portsMade.calls[0]?.options).toEqual({
      protectedPaths: [path.join(sandbox.flashDir, 'config.json')],
      secrets: [FAKE_LOGIN_KEY],
    });
  });

  it('protects ~/.flash/config.json when FLASH_DATA_DIR is not set, also with no key at all', async () => {
    await open({ FLASH_DATA_DIR: '' });
    expect(portsMade.calls).toHaveLength(1);
    expect(portsMade.calls[0]?.options).toEqual({
      protectedPaths: [path.join(sandbox.homeDir, '.flash', 'config.json')],
      secrets: [undefined],
    });
  });

  it('never takes the saved login as an upload, even when it sits inside the upload root', async () => {
    sandbox.saveFlashLogin(FAKE_LOGIN_KEY);
    writeFileSync(path.join(sandbox.flashDir, 'train.jsonl'), '{"input": "hi"}\n');
    // One folder up from the working directory, so the Flash data folder is inside the root
    // and no part of its path starts with a dot.
    const session = await open({
      FREESOLO_API_KEY: FAKE_KEY,
      FREESOLO_UPLOAD_ROOT: path.dirname(sandbox.flashDir),
    });

    const refused = await quote(session, 'flash/config.json');
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain('Upload refused for "flash/config.json"');
    expect(resultText(refused)).toContain('reads the Freesolo API key from');
    expect(resultText(refused)).toContain('Nothing was uploaded');
    expectNoKeyIn(JSON.stringify(refused));
    // Refused before any request to Freesolo.
    expect(upstream.requests).toHaveLength(0);

    // The file next to it passes the file check, so that call goes on to ask for a price.
    const other = await quote(session, 'flash/train.jsonl');
    expect(resultText(other)).not.toContain('Upload refused');
    expect(upstream.requests.some((request) => request.method === 'POST')).toBe(true);
  });

  it('gives the same answer for a file outside the upload root and for a missing file, in read-only mode too', async () => {
    const real = path.join(sandbox.homeDir, 'real.jsonl');
    writeFileSync(real, '{"input": "hi"}\n');
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY, FREESOLO_MCP_MODE: 'read-only' });
    const answer = async (file: string): Promise<string> => {
      const result = await quote(session, file);
      expect(result.isError).toBe(true);
      return resultText(result).split(file).join('<path>');
    };
    const forExisting = await answer(real);
    const forMissing = await answer(path.join(sandbox.homeDir, 'missing.jsonl'));
    expect(forExisting).toContain('there is no such file inside the upload root');
    expect(forExisting).toBe(forMissing);
    expect(await answer('missing.jsonl')).toBe(forMissing);
    expect(upstream.requests).toHaveLength(0);
  });
});

describe('startStdioServer and a broad upload root', () => {
  const ADVICE =
    'Set FREESOLO_UPLOAD_ROOT to the folder that holds your training data, then restart the MCP client.';
  const NOT_SET =
    'FREESOLO_UPLOAD_ROOT is not set, so the folder this server was started in is used.';

  /** The warning lines about the upload root. */
  function rootWarnings(session: Session): string[] {
    return session.lines().filter((line) => line.includes('The upload root is'));
  }

  it('warns when the upload root is the home folder, and still allows uploads from it', async () => {
    const session = await open({
      FREESOLO_API_KEY: FAKE_KEY,
      FREESOLO_UPLOAD_ROOT: sandbox.homeDir,
    });
    const warnings = rootWarnings(session);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      `${PACKAGE_NAME} warning: The upload root is ${sandbox.homeDir}, your home folder. ` +
        `Files for a training job can be named from anywhere under it. ${ADVICE}`,
    );
    expect(warnings[0]).not.toContain(NOT_SET);
    expect(warnings[0]).not.toMatch(/[\u2013\u2014]/);
    // Only a warning. The root is used as set.
    expect(portsMade.calls.map((call) => call.root)).toEqual([sandbox.homeDir]);

    // The model sees it too.
    const result = await session.client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain(
      `Configuration warning: The upload root is ${sandbox.homeDir}, your home folder.`,
    );
    expectNoKeyIn(session.stderr());
  });

  it('warns when the server starts in a drive or file system root with no upload root set', async () => {
    const driveRoot = path.parse(sandbox.workDir).root;
    const session = await open({ FREESOLO_API_KEY: FAKE_KEY }, { cwd: driveRoot });
    const warnings = rootWarnings(session);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `The upload root is ${driveRoot}, a drive or file system root. ${NOT_SET}`,
    );
    expect(warnings[0]).toContain(ADVICE);
    expect(portsMade.calls.map((call) => call.root)).toEqual([driveRoot]);
  });

  it('warns when the upload root is set to a drive or file system root', async () => {
    const driveRoot = path.parse(sandbox.workDir).root;
    const session = await open({ FREESOLO_UPLOAD_ROOT: driveRoot });
    const warnings = rootWarnings(session);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`The upload root is ${driveRoot}, a drive or file system root.`);
    expect(warnings[0]).not.toContain(NOT_SET);
  });

  it('warns when the upload root holds the home folder', async () => {
    const parent = path.dirname(sandbox.homeDir);
    const session = await open({ FREESOLO_UPLOAD_ROOT: parent });
    expect(rootWarnings(session)).toEqual([
      `${PACKAGE_NAME} warning: The upload root is ${parent}, a folder that holds your home folder. ` +
        `Files for a training job can be named from anywhere under it. ${ADVICE}`,
    ]);
  });

  it('knows the home folder when it is written another way', async () => {
    const spellings: Array<[Record<string, string>, { cwd?: string }]> = [
      [{}, { cwd: sandbox.homeDir }],
      [{ FREESOLO_UPLOAD_ROOT: '.' }, { cwd: sandbox.homeDir }],
      [{ FREESOLO_UPLOAD_ROOT: `${sandbox.homeDir}${path.sep}` }, {}],
      [{ FREESOLO_UPLOAD_ROOT: `${sandbox.homeDir}${path.sep}datasets${path.sep}..` }, {}],
    ];
    // Windows and macOS ignore letter case in folder names.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      spellings.push([{ FREESOLO_UPLOAD_ROOT: sandbox.homeDir.toUpperCase() }, {}]);
    }
    for (const [env, where] of spellings) {
      const session = await open(env, where);
      const label = JSON.stringify({ env, where });
      expect(rootWarnings(session), label).toHaveLength(1);
      expect(rootWarnings(session)[0], label).toContain('your home folder.');
    }
  });

  it('uses the system home folder when none is given', async () => {
    const session = await open(
      { FREESOLO_API_KEY: FAKE_KEY, FREESOLO_UPLOAD_ROOT: os.homedir() },
      { homeDir: undefined },
    );
    expect(rootWarnings(session)).toHaveLength(1);
    expect(rootWarnings(session)[0]).toContain(
      `The upload root is ${os.homedir()}, your home folder.`,
    );
  });

  it('does not warn for a data folder inside the home folder, or for the default test folder', async () => {
    const datasets = path.join(sandbox.homeDir, 'datasets');
    mkdirSync(datasets);
    const inside = await open({ FREESOLO_UPLOAD_ROOT: datasets });
    expect(rootWarnings(inside)).toEqual([]);
    expect(inside.lines()).toHaveLength(1);
    const plain = await open();
    expect(rootWarnings(plain)).toEqual([]);
  });
});

describe('runCli', () => {
  function io(argv: string[], extra: Partial<Parameters<typeof runCli>[0]> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const signals = new Map<string, () => void>();
    return {
      out,
      err,
      signals,
      options: {
        argv,
        env: safeEnv(upstream, sandbox),
        cwd: sandbox.workDir,
        stdout: (text: string) => void out.push(text),
        stderr: (text: string) => void err.push(text),
        onSignal: (signal: string, handler: () => void) => void signals.set(signal, handler),
        homeDir: sandbox.homeDir,
        ...extra,
      },
    };
  }

  it('prints the version for --version and -v', async () => {
    for (const flag of ['--version', '-v']) {
      const run = io([flag]);
      expect(await runCli(run.options)).toBe(0);
      expect(run.out.join('')).toBe(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`);
      expect(run.err).toEqual([]);
    }
  });

  it('prints help that lists every setting and says the project is unofficial', async () => {
    for (const flag of ['--help', '-h']) {
      const run = io([flag]);
      expect(await runCli(run.options)).toBe(0);
      expect(run.out.join('')).toBe(helpText());
      expect(run.err).toEqual([]);
    }
    const help = helpText();
    for (const name of [
      'FREESOLO_API_KEY',
      'FLASH_DATA_DIR',
      'FREESOLO_MCP_MODE',
      'FREESOLO_MAX_JOB_USD',
      'FREESOLO_UPLOAD_ROOT',
      'FREESOLO_BASE_URL',
      'FLASH_API_URL',
      'FREESOLO_SERVE_URL',
      'FREESOLO_MCP_DEBUG',
    ]) {
      expect(help, name).toContain(name);
    }
    expect(help).toMatch(/unofficial/i);
    expect(help).toContain('Not affiliated with Freesolo');
    expect(help).toContain('https://github.com/DhairyaS450/freesolo-mcp');
    expect(help).not.toMatch(/\u2014/);
  });

  it('refuses an unknown argument instead of starting', async () => {
    const run = io(['--read-only']);
    expect(await runCli(run.options)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err.join('')).toContain('unknown argument "--read-only"');
    expect(run.signals.size).toBe(0);
  });

  it('serves until SIGTERM, writes nothing to stdout and returns 0', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const run = io([], { transport: serverSide });
    const done = runCli(run.options);
    const client = new Client({ name: 'stdio-test', version: '0.0.0' });
    await client.connect(clientSide);
    cleanups.push(() => client.close());
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect([...run.signals.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']));
    run.signals.get('SIGTERM')?.();
    expect(await done).toBe(0);
    expect(run.out).toEqual([]);
    expect(run.err.join('')).toContain('started on stdio');
  });

  it('stops on SIGINT too', async () => {
    const [, serverSide] = InMemoryTransport.createLinkedPair();
    const run = io([], { transport: serverSide });
    const done = runCli(run.options);
    await vi.waitFor(() => expect(run.signals.has('SIGINT')).toBe(true));
    run.signals.get('SIGINT')?.();
    expect(await done).toBe(0);
  });

  it('returns 0 when the client closes the connection', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const run = io([], { transport: serverSide });
    const done = runCli(run.options);
    const client = new Client({ name: 'stdio-test', version: '0.0.0' });
    await client.connect(clientSide);
    await client.close();
    expect(await done).toBe(0);
  });

  it('prints one line and returns 1 when the server cannot start', async () => {
    const broken: Transport = {
      start: async () => {
        throw new Error(`cannot open\nthe pipe for ${FAKE_KEY}`);
      },
      send: async () => undefined,
      close: async () => undefined,
    };
    const run = io([], { transport: broken });
    expect(await runCli(run.options)).toBe(1);
    const text = run.err.join('');
    expect(text).toMatch(/^freesolo-mcp failed to start: cannot open the pipe for /);
    expect(text.trimEnd().split('\n')).toHaveLength(1);
    expectNoKeyIn(text);
    expect(run.out).toEqual([]);
  });
});

describe('package', () => {
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    bin: Record<string, string>;
    dependencies?: Record<string, string>;
    files: string[];
  };

  it('is published as freesolo-mcp with the freesolo-mcp program', () => {
    expect(manifest.name).toBe('freesolo-mcp');
    expect(manifest.bin).toEqual({ 'freesolo-mcp': 'dist/cli.js' });
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'README.md', 'LICENSE', 'NOTICE']),
    );
  });

  it('has the same version as the core constant the server reports', () => {
    expect(manifest.version).toBe(PACKAGE_VERSION);
    expect(manifest.name).toBe(PACKAGE_NAME);
  });

  it('has no runtime dependencies, because everything is bundled', () => {
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([]);
  });
});
