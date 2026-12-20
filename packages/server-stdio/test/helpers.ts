/**
 * Shared test helpers for the stdio server.
 *
 * No test here talks to a real Freesolo host. Every server under test gets its three API
 * addresses pointed at a local HTTP server started by the test, and a fresh empty folder as
 * FLASH_DATA_DIR and as the home folder, so a saved login on this machine is never read.
 * Child processes get an explicit environment. The environment of the test run is not passed on.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Keys that look real enough for the redactor. They are not real keys. */
export const FAKE_KEY = 'fslo_test_stdio_env_0123456789abcdef';
export const FAKE_LOGIN_KEY = 'fslo_test_stdio_login_fedcba9876543210';
/**
 * The start of the setup message core returns when there is no key. Tests match on this,
 * not on the whole message, because the result text passes through the redactor.
 */
export const SETUP_TEXT = 'No Freesolo API key is configured';
/** Pieces of the fake keys that must never show up in stderr either. */
export const FAKE_KEY_PARTS = ['stdio_env', '0123456789abcdef', 'stdio_login', 'fedcba9876543210'];

export const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_DIR = fileURLToPath(new URL('../../../docs/api/fixtures/', import.meta.url));

function fixtureBody(name: string): unknown {
  const parsed = JSON.parse(readFileSync(path.join(FIXTURE_DIR, `${name}.json`), 'utf8')) as {
    response: unknown;
  };
  return parsed.response;
}

export interface UpstreamRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  userAgent: string | undefined;
}

export interface MockUpstream {
  /** `http://127.0.0.1:<port>`. Use it for all three API addresses. */
  url: string;
  requests: UpstreamRequest[];
  /** While true, requests are recorded but never answered. For tests of a call that hangs. */
  stall: boolean;
  close(): Promise<void>;
}

/**
 * A local stand-in for the Freesolo hosts. It answers the two routes `freesolo_whoami`
 * calls with the scrubbed fixtures. The account route answers only when a Bearer key is sent.
 */
export async function startMockUpstream(): Promise<MockUpstream> {
  const routes: Record<string, unknown> = {
    'GET /v1/me': fixtureBody('flash-me'),
    'GET /v1/health': fixtureBody('flash-health'),
  };
  const requests: UpstreamRequest[] = [];
  const state = { stall: false };
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const authorization = req.headers.authorization;
    requests.push({
      method: req.method ?? '',
      path: pathname,
      authorization,
      userAgent: req.headers['user-agent'],
    });
    req.resume();
    if (state.stall) return;
    const body = routes[`${req.method} ${pathname}`];
    // The health route is public. The account route needs a key, like the real one.
    const needsKey = pathname !== '/v1/health';
    const allowed = !needsKey || authorization?.startsWith('Bearer ') === true;
    const status = body === undefined ? 404 : allowed ? 200 : 401;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? body : { detail: `Mock upstream: HTTP ${status}` }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    get stall() {
      return state.stall;
    },
    set stall(value: boolean) {
      state.stall = value;
      // Drop the connections that were left hanging, so nothing waits on them.
      if (!value) server.closeAllConnections();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Sandbox {
  /** Empty folder used as FLASH_DATA_DIR. */
  flashDir: string;
  /** Empty folder used as the home folder. */
  homeDir: string;
  /** Folder used as the working directory, and so as the upload root. */
  workDir: string;
  /** Save a Flash CLI login with this key in `flashDir`. */
  saveFlashLogin(key: string): void;
  remove(): void;
}

export function makeSandbox(): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), 'freesolo-mcp-stdio-test-'));
  const flashDir = path.join(root, 'flash');
  const homeDir = path.join(root, 'home');
  const workDir = path.join(root, 'work');
  for (const dir of [flashDir, homeDir, workDir]) mkdirSync(dir);
  return {
    flashDir,
    homeDir,
    workDir,
    saveFlashLogin(key: string): void {
      writeFileSync(path.join(flashDir, 'config.json'), JSON.stringify({ api_key: key }));
    },
    remove(): void {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // A leftover temp folder is not a test failure.
      }
    },
  };
}

/**
 * True for the startup line that says an API address was changed. Every server under test
 * writes three of them, because its three API addresses point at the mock.
 */
export function isAddressWarning(line: string): boolean {
  return /^freesolo-mcp warning: (FREESOLO_BASE_URL|FLASH_API_URL|FREESOLO_SERVE_URL) is set\./.test(
    line,
  );
}

/** The settings every server under test gets: local API addresses and an empty saved login. */
export function safeEnv(
  upstream: MockUpstream,
  sandbox: Sandbox,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    FLASH_DATA_DIR: sandbox.flashDir,
    FREESOLO_BASE_URL: upstream.url,
    FLASH_API_URL: upstream.url,
    FREESOLO_SERVE_URL: upstream.url,
    ...extra,
  };
}

const require = createRequire(import.meta.url);

/** `node --import tsx src/cli.ts`: the real program, run from source so no build is needed. */
export const SERVER_COMMAND = {
  command: process.execPath,
  args: [
    '--import',
    pathToFileURL(require.resolve('tsx')).href,
    path.join(PACKAGE_DIR, 'src', 'cli.ts'),
  ],
};

/**
 * The full environment for a child process. Only what Node needs to start is copied from
 * this process. The home folder points at the sandbox.
 */
export function childEnv(
  upstream: MockUpstream,
  sandbox: Sandbox,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return {
    ...env,
    HOME: sandbox.homeDir,
    USERPROFILE: sandbox.homeDir,
    // tsx reads the path aliases for the core package from this file.
    TSX_TSCONFIG_PATH: path.join(PACKAGE_DIR, 'tsconfig.json'),
    ...safeEnv(upstream, sandbox, extra),
  };
}

/** The text of a tool result, as a model would read it. */
export function resultText(result: { content?: unknown }): string {
  if (!Array.isArray(result.content)) return '';
  return result.content
    .map((part: unknown) => {
      const text = (part as { text?: unknown } | null)?.text;
      return typeof text === 'string' ? text : '';
    })
    .join('\n');
}
