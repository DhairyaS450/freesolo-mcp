// Runs pnpm again from inside a package script, with the same pnpm that started the script.
//
// A script such as "pnpm -r run build" only works when a program named pnpm is on PATH.
// With "corepack pnpm build" there may be none. pnpm tells every script where it lives
// in npm_execpath, so this starts that one. Plain Node, no packages.

import { spawnSync } from 'node:child_process';

const execPath = process.env.npm_execpath;
if (!execPath) {
  console.error('scripts/pnpm.mjs must be started by pnpm, for example "corepack pnpm build".');
  process.exit(1);
}

const args = process.argv.slice(2);
const isScript = /\.[cm]?js$/i.test(execPath);
const result = isScript
  ? spawnSync(process.execPath, [execPath, ...args], { stdio: 'inherit' })
  : spawnSync(execPath, args, { stdio: 'inherit' });

if (result.error) {
  console.error(`scripts/pnpm.mjs could not start pnpm: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
