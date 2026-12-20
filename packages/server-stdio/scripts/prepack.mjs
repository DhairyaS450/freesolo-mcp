// Runs before `npm pack` and `npm publish`. Plain Node, no packages.
//
// The license files live once, at the repo root. This copies them next to package.json so
// they ship inside the published package. It refuses to pack when the bundle or the
// third-party notices file is missing, so neither can be left out of a release. It also
// refuses when the bundle is older than the sources it is built from. The package ships
// whatever is in dist, so without this check a fix in the sources could be published under
// a new version number while the old code is still in the bundle.

import { copyFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = new URL('../', import.meta.url);
const repoRoot = new URL('../../../', import.meta.url);

// The bundle holds the code of these two folders.
const SOURCE_DIRS = ['packages/core/src', 'packages/server-stdio/src'];

function fail(message) {
  console.error(`prepack: ${message} Nothing was packed.`);
  process.exit(1);
}

/** Every .ts file under a folder, at any depth. */
function typeScriptFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...typeScriptFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

const licenses = ['LICENSE', 'NOTICE'].map((name) => ({
  from: fileURLToPath(new URL(name, repoRoot)),
  to: fileURLToPath(new URL(name, packageDir)),
}));
for (const { from } of licenses) {
  if (!existsSync(from)) fail(`${from} does not exist.`);
}

for (const name of ['dist/cli.js', 'dist/THIRD_PARTY_LICENSES.txt']) {
  const built = fileURLToPath(new URL(name, packageDir));
  if (!existsSync(built)) fail(`${built} does not exist. Run "pnpm build" first.`);
}

const root = fileURLToPath(repoRoot);
const builtAtMs = statSync(fileURLToPath(new URL('dist/cli.js', packageDir))).mtimeMs;
const newer = [];
for (const dir of SOURCE_DIRS) {
  const full = path.join(root, dir);
  // Without the sources there is nothing to compare the bundle with, so the answer is no.
  if (!existsSync(full)) fail(`${full} does not exist, so the age of dist cannot be checked.`);
  for (const file of typeScriptFiles(full)) {
    if (statSync(file).mtimeMs > builtAtMs) newer.push(path.relative(root, file));
  }
}
if (newer.length > 0) {
  newer.sort();
  const shown = newer.slice(0, 5).join(', ');
  const more = newer.length > 5 ? ` and ${newer.length - 5} more` : '';
  fail(
    `dist is older than the sources. ${newer.length} source file${newer.length === 1 ? ' was' : 's were'} ` +
      `changed after dist/cli.js was built: ${shown}${more}. Run "pnpm build" first.`,
  );
}

for (const { from, to } of licenses) copyFileSync(from, to);

console.error(
  'prepack: copied LICENSE and NOTICE, found dist/cli.js and dist/THIRD_PARTY_LICENSES.txt, and dist is not older than the sources.',
);
