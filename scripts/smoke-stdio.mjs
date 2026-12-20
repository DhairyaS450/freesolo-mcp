// Smoke test for the built stdio server. Plain Node 20 or newer, no packages.
//
// Starts packages/server-stdio/dist/cli.js with no API key and speaks MCP to it by hand.
// It checks that the bundle starts, lists its tools, answers a call with the setup message,
// keeps stdout clean, and exits when stdin closes. No request leaves this machine: there is
// no key, and the API addresses point at a local port that nothing listens on.
//
// Run `pnpm build` first. Exit code 0 on success, 1 on failure.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../packages/server-stdio/dist/cli.js', import.meta.url));
const MIN_TOOLS = 28;
const STEP_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 5_000;
const UNREACHABLE = 'http://127.0.0.1:9';
const SETUP_TEXT = 'No Freesolo API key is configured';

/** Only what Node needs to start. The caller's environment, and any key in it, is not passed on. */
function childEnv(dataDir) {
  const env = {};
  for (const name of ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env,
    HOME: dataDir,
    USERPROFILE: dataDir,
    FLASH_DATA_DIR: dataDir,
    FREESOLO_BASE_URL: UNREACHABLE,
    FLASH_API_URL: UNREACHABLE,
    FREESOLO_SERVE_URL: UNREACHABLE,
  };
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  check(existsSync(CLI), `${CLI} does not exist. Run "pnpm build" first.`);
  const dataDir = mkdtempSync(join(tmpdir(), 'freesolo-mcp-smoke-'));
  const child = spawn(process.execPath, [CLI], {
    env: childEnv(dataDir),
    cwd: dataDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let unread = '';
  /** Responses by id, and the callers waiting for them. */
  const responses = new Map();
  const waiting = new Map();
  const badLines = [];
  let exit;
  let spawnError;
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      resolve(exit);
    });
    child.once('error', (error) => {
      spawnError = error;
      exit = { code: null, signal: null };
      resolve(exit);
    });
  });
  child.stdin.on('error', () => undefined);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    unread += chunk;
    let newline = unread.indexOf('\n');
    while (newline !== -1) {
      const line = unread.slice(0, newline).trim();
      unread = unread.slice(newline + 1);
      newline = unread.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        badLines.push(line);
        continue;
      }
      if (message === null || typeof message !== 'object' || message.jsonrpc !== '2.0') {
        badLines.push(line);
        continue;
      }
      if (message.id !== undefined && message.method === undefined) {
        responses.set(message.id, message);
        waiting.get(message.id)?.();
      }
    }
  });

  const send = (message) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  const request = async (id, method, params) => {
    send({ id, method, params });
    if (!responses.has(id)) {
      let timer;
      const answered = new Promise((resolve) => waiting.set(id, resolve));
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(resolve, STEP_TIMEOUT_MS, 'timeout');
      });
      const outcome = await Promise.race([answered, timedOut, exited.then(() => 'exit')]);
      clearTimeout(timer);
      check(!spawnError, `Could not start the server: ${spawnError?.message}`);
      check(outcome !== 'exit', `The server exited before answering ${method}.`);
      check(outcome !== 'timeout', `No answer to ${method} within ${STEP_TIMEOUT_MS} ms.`);
    }
    const response = responses.get(id);
    check(!response.error, `${method} failed: ${JSON.stringify(response.error)}`);
    return response.result;
  };

  try {
    const init = await request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke-stdio', version: '0.0.0' },
    });
    check(init?.serverInfo?.name === 'freesolo-mcp', 'initialize did not name the server.');
    send({ method: 'notifications/initialized' });

    const tools = [];
    let cursor;
    let nextId = 2;
    do {
      const page = await request(nextId, 'tools/list', cursor ? { cursor } : {});
      nextId += 1;
      check(Array.isArray(page?.tools), 'tools/list did not return a list of tools.');
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const names = tools.map((tool) => tool?.name);
    const badNames = names.filter(
      (name) => typeof name !== 'string' || !name.startsWith('freesolo_'),
    );
    check(badNames.length === 0, `Tool names must start with freesolo_: ${badNames.join(', ')}`);
    check(
      tools.length >= MIN_TOOLS,
      `Expected at least ${MIN_TOOLS} tools, got ${tools.length}: ${names.join(', ')}`,
    );

    const call = await request(nextId, 'tools/call', { name: 'freesolo_whoami', arguments: {} });
    const text = Array.isArray(call?.content)
      ? call.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : '';
    check(call?.isError === true, 'freesolo_whoami with no key must return an error result.');
    check(
      text.includes(SETUP_TEXT),
      `freesolo_whoami did not return the setup message. Got: ${text.slice(0, 200)}`,
    );

    child.stdin.end();
    let timer;
    const outcome = await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, EXIT_TIMEOUT_MS, 'timeout');
      }),
    ]);
    clearTimeout(timer);
    check(
      outcome !== 'timeout',
      `The server was still running ${EXIT_TIMEOUT_MS} ms after stdin closed.`,
    );
    check(
      exit.code === 0,
      `The server exited with code ${exit.code} (signal ${exit.signal}) after stdin closed.`,
    );

    if (unread.trim()) badLines.push(unread.trim());
    check(
      badLines.length === 0,
      `stdout must hold only JSON-RPC messages. Found: ${badLines[0]?.slice(0, 200)}`,
    );
    check(stdout.trim().length > 0, 'The server wrote nothing to stdout.');

    console.log(
      `smoke-stdio: ok. ${tools.length} tools, setup message returned, clean stdout, exit code 0 on Node ${process.versions.node}.`,
    );
  } catch (error) {
    if (stderr.trim()) console.error(`Server stderr:\n${stderr.trim()}`);
    throw error;
  } finally {
    if (exit === undefined) child.kill();
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A leftover empty temp folder is not a failure.
    }
  }
}

main().then(
  () => {
    process.exitCode = 0;
  },
  (error) => {
    console.error(`smoke-stdio: FAILED. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
