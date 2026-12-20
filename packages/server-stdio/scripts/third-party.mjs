// Runs after the bundle is built. Plain Node, no packages.
//
// dist/cli.js holds the code of other packages (the MCP SDK, zod and what they use). Their
// licenses ask for the license text to travel with the code. This reads the build's own
// record of which files went into the bundle, and writes the name, version and license
// text of every package found there to dist/THIRD_PARTY_LICENSES.txt.
//
// It fails the build when a bundled package has no readable license text, so a new
// dependency can never ship without its notice.

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const metafilePath = path.join(packageDir, 'dist', 'metafile-esm.json');
const outPath = path.join(packageDir, 'dist', 'THIRD_PARTY_LICENSES.txt');

if (!existsSync(metafilePath)) {
  console.error(`third-party: ${metafilePath} does not exist. Run tsup with metafile on.`);
  process.exit(1);
}

/** "node_modules/@scope/name/x.js" gives "@scope/name". Undefined when the path is not inside node_modules. */
function packageNameOf(filePath) {
  const normal = filePath.replace(/\\/g, '/');
  const at = normal.lastIndexOf('node_modules/');
  if (at < 0) return undefined;
  const rest = normal.slice(at + 'node_modules/'.length).split('/');
  const name = rest[0]?.startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
  return name ? { name, prefix: normal.slice(0, at + 'node_modules/'.length) } : undefined;
}

const repoRoot = path.resolve(packageDir, '..', '..');
const metafile = JSON.parse(readFileSync(metafilePath, 'utf8'));
const roots = new Map();
// Some packages ship a build that already has other packages inside it. Their source maps
// say which ones. The value is the package that carries them.
const vendored = new Map();
for (const input of Object.keys(metafile.inputs ?? {})) {
  const found = packageNameOf(input);
  if (!found) continue;
  roots.set(path.resolve(packageDir, found.prefix + found.name), found.name);
  const mapPath = `${path.resolve(packageDir, input)}.map`;
  if (!existsSync(mapPath)) continue;
  let sources = [];
  try {
    sources = JSON.parse(readFileSync(mapPath, 'utf8')).sources ?? [];
  } catch {
    // A source map that cannot be read names no packages.
  }
  for (const source of sources) {
    const inner = packageNameOf(String(source));
    if (inner && inner.name !== found.name && !inner.name.startsWith('@modelcontextprotocol/')) {
      vendored.set(inner.name, found.name);
    }
  }
}

const LICENSE_FILE = /^(licen[sc]e|copying|notice)(\.(md|txt|markdown))?$/i;
const entries = [];
const problems = [];
for (const [root, name] of roots) {
  const manifestPath = path.join(root, 'package.json');
  if (!existsSync(manifestPath)) {
    problems.push(`${name}: no package.json at ${root}`);
    continue;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const files = readdirSync(root)
    .filter((file) => LICENSE_FILE.test(file))
    .sort();
  const texts = files
    .map((file) => readFileSync(path.join(root, file), 'utf8').trim())
    .filter(Boolean);
  if (texts.length === 0) {
    problems.push(`${name}@${manifest.version}: no license file in the package`);
    continue;
  }
  entries.push({
    name: manifest.name ?? name,
    version: String(manifest.version ?? 'unknown'),
    license: typeof manifest.license === 'string' ? manifest.license : 'see text',
    homepage:
      typeof manifest.homepage === 'string'
        ? manifest.homepage
        : typeof manifest.repository === 'string'
          ? manifest.repository
          : (manifest.repository?.url ?? ''),
    text: texts.join('\n\n'),
  });
}

// A package that only exists inside another package's build has no folder of its own in the
// bundle's inputs. Its license text is read from the copy installed at the repo root, which
// is there for this purpose (see the root package.json). The copyright holder and license
// are the same for the version inside the other package.
for (const [name, carrier] of vendored) {
  if ([...roots.values()].includes(name)) continue;
  const root = path.join(repoRoot, 'node_modules', ...name.split('/'));
  const manifestPath = path.join(root, 'package.json');
  if (!existsSync(manifestPath)) {
    problems.push(
      `${name} (inside ${carrier}): not installed at the repo root, so its license text cannot be read`,
    );
    continue;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const files = readdirSync(root)
    .filter((file) => LICENSE_FILE.test(file))
    .sort();
  const texts = files
    .map((file) => readFileSync(path.join(root, file), 'utf8').trim())
    .filter(Boolean);
  if (texts.length === 0) {
    problems.push(`${name} (inside ${carrier}): no license file in the package`);
    continue;
  }
  entries.push({
    name: manifest.name ?? name,
    version: `(version built into ${carrier}; license text from ${manifest.version})`,
    license: typeof manifest.license === 'string' ? manifest.license : 'see text',
    homepage:
      typeof manifest.homepage === 'string'
        ? manifest.homepage
        : typeof manifest.repository === 'string'
          ? manifest.repository
          : (manifest.repository?.url ?? ''),
    text: texts.join('\n\n'),
  });
}

if (problems.length > 0) {
  console.error(`third-party: cannot write the notices file:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

entries.sort((a, b) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1,
);
const seen = new Set();
const unique = entries.filter((entry) => {
  const key = `${entry.name}@${entry.version}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});

const rule = '-'.repeat(78);
const parts = [
  'Third-party software in dist/cli.js',
  '',
  'freesolo-mcp is licensed under Apache-2.0 (see LICENSE and NOTICE). The file dist/cli.js',
  'also contains code from the packages listed here. Each keeps its own license.',
  '',
  ...unique.map((entry) => `- ${entry.name} ${entry.version} (${entry.license})`),
  '',
];
for (const entry of unique) {
  parts.push(rule, `${entry.name} ${entry.version}`, `License: ${entry.license}`);
  if (entry.homepage) parts.push(`Source: ${entry.homepage}`);
  parts.push(rule, '', entry.text.replace(/\r\n/g, '\n'), '');
}
writeFileSync(outPath, `${parts.join('\n')}\n`, 'utf8');
// The record of the build is not needed in the published package.
rmSync(metafilePath);
console.error(
  `third-party: wrote notices for ${unique.length} packages to dist/THIRD_PARTY_LICENSES.txt.`,
);
