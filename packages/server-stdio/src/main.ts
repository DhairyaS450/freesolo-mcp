/**
 * The local stdio server. A thin adapter: it reads the environment, builds one context
 * and hands the core server to the SDK's stdio entry. All behavior lives in core.
 *
 * stdout belongs to the MCP protocol. Nothing in this file writes to it while serving.
 * Every other line goes to the `stderr` writer the caller passes in.
 */

import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildServer,
  cleanEnvValue,
  configFromEnv,
  createContext,
  DASHBOARD_URL,
  type LogEntry,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROD_FLASH_URL,
  PROD_PLATFORM_URL,
  PROD_SERVE_URL,
  randomSecret,
  redact,
  redactDeep,
} from '@freesolo-mcp/core';
import {
  createUploadsPort,
  flashConfigPath,
  type KeyLookup,
  resolveApiKey,
} from '@freesolo-mcp/core/node';
import type { JSONRPCMessage, Transport, TransportSendOptions } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';

export const REPOSITORY_URL = 'https://github.com/DhairyaS450/freesolo-mcp';

/** Every environment variable this server reads. Nothing else in the environment is looked at. */
const ENV_NAMES = [
  'FREESOLO_API_KEY',
  'FLASH_DATA_DIR',
  'FREESOLO_MCP_MODE',
  'FREESOLO_MAX_JOB_USD',
  'FREESOLO_UPLOAD_ROOT',
  'FREESOLO_BASE_URL',
  'FLASH_API_URL',
  'FREESOLO_SERVE_URL',
  'FREESOLO_MCP_DEBUG',
] as const;

type EnvName = (typeof ENV_NAMES)[number];
type Env = Readonly<Record<string, string | undefined>>;

export interface StdioServerOptions {
  /** The environment to read settings from. The command line passes `process.env`. */
  env: Env;
  /** The working directory. Uploads must live under it unless FREESOLO_UPLOAD_ROOT is set. */
  cwd: string;
  /** Receives every line that is not an MCP message. The command line passes a stderr writer. */
  stderr: (text: string) => void;
  /** Test seam. Serve on this transport in place of the process's stdin and stdout. */
  transport?: Transport;
  /**
   * Test seam. The home folder used to find the saved Flash CLI login, and to warn when the
   * upload root is the home folder. Default: the system home folder.
   */
  homeDir?: string;
}

export interface StdioServerHandle {
  /** Stop serving. Safe to call more than once. */
  close(): Promise<void>;
  /** Resolves when the connection has ended: after `close()`, or when the client closed stdin. */
  readonly closed: Promise<void>;
}

/**
 * Read the variables this server uses. An empty value and a literal `${NAME}` placeholder
 * both count as not set. MCP clients pass such a placeholder through when the variable it
 * names does not exist.
 */
function readEnv(raw: Env): {
  values: Partial<Record<EnvName, string>>;
  placeholders: EnvName[];
} {
  const values: Partial<Record<EnvName, string>> = {};
  const placeholders: EnvName[] = [];
  for (const name of ENV_NAMES) {
    const value = cleanEnvValue(raw[name]);
    if (value !== undefined) values[name] = value;
    else if (raw[name]?.trim()) placeholders.push(name);
  }
  return { values, placeholders };
}

/** The home folder, or undefined when the system cannot say. */
function systemHomeDir(): string | undefined {
  try {
    return os.homedir() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A warning when the upload root is a drive or file system root, the home folder, or a
 * folder that holds the home folder. Browser and app logins live under such a folder, and the
 * name checks cannot know every one. Some MCP clients start servers in the home folder or in
 * a drive root, so this happens without the user choosing it. Uploads are still allowed.
 */
async function broadUploadRootWarning(
  root: string,
  options: { cwd: string; homeDir: string | undefined; rootIsSet: boolean },
): Promise<string | undefined> {
  // Letter case does not matter on Windows and macOS file systems.
  const fold = (target: string): string =>
    process.platform === 'win32' || process.platform === 'darwin' ? target.toLowerCase() : target;
  // Each folder as written and after links are followed, so a link cannot hide either one.
  const spellings = async (target: string): Promise<string[]> => [
    target,
    await realpath(target).catch(() => target),
  ];
  const shown = path.resolve(options.cwd, root);
  const roots = await spellings(shown);
  const homes = options.homeDir ? await spellings(path.resolve(options.homeDir)) : [];
  // Where the home folder is, seen from each spelling of the root. Empty means the same folder.
  const homeFromRoot = roots.flatMap((candidate) =>
    homes.map((home) => path.relative(fold(candidate), fold(home))),
  );

  let what: string | undefined;
  if (roots.some((candidate) => path.parse(candidate).root === candidate)) {
    what = 'a drive or file system root';
  } else if (homeFromRoot.includes('')) {
    what = 'your home folder';
  } else if (
    homeFromRoot.some((relative) => !relative.startsWith('..') && !path.isAbsolute(relative))
  ) {
    what = 'a folder that holds your home folder';
  }
  if (!what) return undefined;
  return [
    `The upload root is ${shown}, ${what}.`,
    options.rootIsSet
      ? ''
      : ' FREESOLO_UPLOAD_ROOT is not set, so the folder this server was started in is used.',
    ' Files for a training job can be named from anywhere under it.',
    ' Set FREESOLO_UPLOAD_ROOT to the folder that holds your training data, then restart the MCP client.',
  ].join('');
}

function describeKey(source: KeyLookup['source']): string {
  if (source === 'env') return 'API key: found in FREESOLO_API_KEY.';
  if (source === 'flash-cli-config') return 'API key: found in the saved Flash CLI login.';
  return 'API key: not found. Tools will answer with setup steps until one is set.';
}

/**
 * Passes everything through to the real transport and reports when the connection ends.
 * `serveStdio` owns the transport callbacks, so this is the one place the adapter can
 * learn that stdin closed.
 */
class WatchedTransport implements Transport {
  onclose: Transport['onclose'];
  onerror: Transport['onerror'];
  onmessage: Transport['onmessage'];
  /** Settles when the real transport has started, or failed to start. */
  started: Promise<void> | undefined;
  private readonly inner: Transport;
  private readonly onEnd: () => void;

  constructor(inner: Transport, onEnd: () => void) {
    this.inner = inner;
    this.onEnd = onEnd;
  }

  start(): Promise<void> {
    this.inner.onmessage = (message, extra) => this.onmessage?.(message, extra);
    this.inner.onerror = (error) => this.onerror?.(error);
    this.inner.onclose = () => {
      try {
        this.onclose?.();
      } finally {
        this.onEnd();
      }
    };
    this.started = (async () => this.inner.start())();
    return this.started;
  }

  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    return this.inner.send(message, options);
  }

  close(): Promise<void> {
    return this.inner.close();
  }

  setProtocolVersion(version: string): void {
    this.inner.setProtocolVersion?.(version);
  }

  setSupportedProtocolVersions(versions: string[]): void {
    this.inner.setSupportedProtocolVersions?.(versions);
  }
}

/**
 * Start the server. Resolves once it is reading from the transport.
 * With no API key it still starts and lists tools. Core answers each call with setup steps.
 */
export async function startStdioServer(options: StdioServerOptions): Promise<StdioServerHandle> {
  const { values: env, placeholders } = readEnv(options.env);
  const lookup = await resolveApiKey(env, options.homeDir);
  const { config, warnings: configWarnings } = configFromEnv(env, options.cwd);
  const uploadRoot = config.uploadRoot ?? options.cwd;
  const rootWarning = await broadUploadRootWarning(uploadRoot, {
    cwd: options.cwd,
    homeDir: options.homeDir ?? systemHomeDir(),
    rootIsSet: env.FREESOLO_UPLOAD_ROOT !== undefined,
  });
  const warnings = [
    ...placeholders.map(
      (name) =>
        `${name} holds an unexpanded placeholder, so it counts as not set. ` +
        'Set the variable in the environment that starts the MCP client, then restart the client.',
    ),
    ...configWarnings,
    ...(rootWarning ? [rootWarning] : []),
  ];

  // The key never goes to stderr. Each line is also passed through the redactor in case a
  // key-like string was put into another setting by mistake. Writing must never throw,
  // because core logs from inside every tool call.
  const write = (line: string): void => {
    try {
      options.stderr(`${redact(line, [lookup.key])}\n`);
    } catch {
      // A closed or broken stderr is not a reason to fail a tool call.
    }
  };
  const debug = env.FREESOLO_MCP_DEBUG === '1';
  const writeJson = (entry: Record<string, unknown>): void => {
    write(JSON.stringify(redactDeep({ time: new Date().toISOString(), ...entry }, [lookup.key])));
  };

  const ctx = createContext({
    config,
    apiKey: lookup.key,
    secret: randomSecret(),
    uploads: createUploadsPort(uploadRoot, {
      // The saved Flash CLI login holds a key, whichever key this server uses. That file is
      // never uploaded, and neither is any file that contains the key in use.
      protectedPaths: [flashConfigPath(env, options.homeDir)],
      secrets: [lookup.key],
    }),
    scopeCache: new Map(),
    warnings,
    log: debug ? (entry: LogEntry) => writeJson({ ...entry }) : undefined,
  });

  // Build the server once before serving. A broken tool definition then stops the start
  // with a clear message, and cannot show up later as an unexplained protocol error.
  buildServer(ctx);

  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const wire = new WatchedTransport(options.transport ?? new StdioServerTransport(), markClosed);
  const served = serveStdio(() => buildServer(ctx), {
    transport: wire,
    // Problems outside any tool call, such as input on stdin that is not an MCP message.
    onerror: debug
      ? (error) => writeJson({ event: 'transport_error', message: error.message.slice(0, 300) })
      : undefined,
  });
  try {
    await wire.started;
  } catch (error) {
    await served.close().catch(() => undefined);
    throw error;
  }

  write(
    `${PACKAGE_NAME} ${PACKAGE_VERSION} (unofficial) started on stdio. ` +
      `Mode: ${config.mode}. ${describeKey(lookup.source)}`,
  );
  for (const warning of warnings) write(`${PACKAGE_NAME} warning: ${warning}`);

  return {
    closed,
    async close(): Promise<void> {
      await served.close();
      markClosed();
    },
  };
}

/** Text for `--help`. */
export function helpText(): string {
  return [
    `${PACKAGE_NAME} ${PACKAGE_VERSION}`,
    'Unofficial MCP server for Freesolo (Flash and Agent Training).',
    'A community project. Not affiliated with Freesolo and not endorsed by it.',
    '',
    'Usage:',
    `  ${PACKAGE_NAME}            Start the MCP server on stdio. MCP clients start it this way.`,
    `  ${PACKAGE_NAME} --version  Print the version.`,
    `  ${PACKAGE_NAME} --help     Print this text.`,
    '',
    'Environment variables:',
    '  FREESOLO_API_KEY      Your Freesolo API key. Create one at',
    `                        ${DASHBOARD_URL} under Settings > API keys.`,
    '                        When it is not set, the saved Flash CLI login is used.',
    '                        That file is only read, never changed.',
    '  FLASH_DATA_DIR        Folder that holds the Flash CLI config.json. Default: ~/.flash',
    '  FREESOLO_MCP_MODE     standard (default) or read-only. Read-only mode hides every',
    '                        tool that changes something or can cost money.',
    '  FREESOLO_MAX_JOB_USD  Highest price in dollars for one training job. Default: 100',
    '  FREESOLO_UPLOAD_ROOT  Folder that uploaded files must be inside.',
    '                        Default: the current working directory. The server warns',
    '                        at startup when it is a drive root or your home folder.',
    `  FREESOLO_BASE_URL     Platform API address. Default: ${PROD_PLATFORM_URL}`,
    `  FLASH_API_URL         Flash API address. Default: ${PROD_FLASH_URL}`,
    `  FREESOLO_SERVE_URL    Serving API address. Default: ${PROD_SERVE_URL}`,
    '  FREESOLO_MCP_DEBUG    Set to 1 to write one JSON line to stderr for each tool call',
    '                        and each API call. Keys, arguments and results are not logged.',
    '',
    'An empty value counts as not set. The API key is sent only to the three API addresses',
    'in use. Those are the Freesolo addresses above unless an address variable is set, and',
    'the server prints a warning at startup for each one that is. The key is never printed',
    'and never written to disk.',
    '',
    `Source and docs: ${REPOSITORY_URL}`,
    '',
  ].join('\n');
}

export interface CliIo {
  /** Arguments after the program name. */
  argv: readonly string[];
  env: Env;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Run `handler` when the process is asked to stop. */
  onSignal: (signal: 'SIGINT' | 'SIGTERM', handler: () => void) => void;
  /** Test seams, passed to `startStdioServer`. */
  transport?: Transport;
  homeDir?: string;
}

/**
 * The command line. Resolves with the exit code once there is nothing left to do:
 * right away for `--version` and `--help`, otherwise when the connection has ended.
 */
export async function runCli(io: CliIo): Promise<number> {
  const [first] = io.argv;
  if (first === '--version' || first === '-v') {
    io.stdout(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`);
    return 0;
  }
  if (first === '--help' || first === '-h') {
    io.stdout(helpText());
    return 0;
  }
  if (first !== undefined) {
    // Fail instead of guessing. A mistyped option must not start the server with other settings.
    const shown = redact(first).replace(/\s+/g, ' ').slice(0, 60);
    io.stderr(
      `${PACKAGE_NAME}: unknown argument "${shown}". Settings are environment variables. Run ${PACKAGE_NAME} --help to list them.\n`,
    );
    return 2;
  }

  let handle: StdioServerHandle;
  try {
    handle = await startStdioServer({
      env: io.env,
      cwd: io.cwd,
      stderr: io.stderr,
      transport: io.transport,
      homeDir: io.homeDir,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`${PACKAGE_NAME} failed to start: ${redact(message).replace(/\s+/g, ' ')}\n`);
    return 1;
  }
  const stop = (): void => {
    handle.close().catch(() => undefined);
  };
  io.onSignal('SIGINT', stop);
  io.onSignal('SIGTERM', stop);
  await handle.closed;
  return 0;
}
