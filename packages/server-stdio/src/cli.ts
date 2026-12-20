#!/usr/bin/env node
/**
 * The `freesolo-mcp` program. Prints the version or the help text when asked, otherwise
 * starts the stdio server with the real environment and working directory.
 */

import { PACKAGE_NAME, redact } from '@freesolo-mcp/core';
import { runCli } from './main.js';

/** How long to wait for Node to exit by itself before stopping it. */
const EXIT_GRACE_MS = 250;

// stdout carries only MCP messages. If any dependency ever prints with console.log,
// send that text to stderr so it cannot corrupt the protocol stream.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

// The client may close stderr before this process is done. That must not crash it.
process.stderr.on('error', () => undefined);

function finish(code: number): void {
  process.exitCode = code;
  // Normally nothing is left running and Node exits at once. A request to Freesolo that is
  // still open would keep the process alive after the client has gone, so stop it soon.
  setTimeout(() => process.exit(code), EXIT_GRACE_MS).unref();
}

runCli({
  argv: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
  onSignal: (signal, handler) => {
    process.once(signal, handler);
  },
}).then(finish, (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const line = redact(message).replace(/\s+/g, ' ');
  process.stderr.write(`${PACKAGE_NAME} stopped after an unexpected error: ${line}\n`);
  finish(1);
});
