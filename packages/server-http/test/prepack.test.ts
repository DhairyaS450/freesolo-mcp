/**
 * The release check of the npm package: packages/server-stdio/scripts/prepack.mjs.
 *
 * The package ships the bundle in dist. The script must refuse to pack when that bundle is
 * older than the sources it is built from, so a fix cannot be published under a new version
 * number while the old code is still in the bundle.
 *
 * Each test runs a copy of the real script in a small folder tree under the system temp
 * folder. Nothing in this repo is read by the script or written by it.
 *
 * This file is in the hosted server's test folder because the stdio package's test folder
 * belonged to another change when it was written. It can move there as it is.
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../server-stdio/scripts/prepack.mjs', import.meta.url));

/** Seconds since 1970. The bundle is built at BUILT, a file is old before it and new after it. */
const BUILT = 1_700_000_000;
const OLDER = BUILT - 3600;
const NEWER = BUILT + 60;

const trees: string[] = [];

afterEach(() => {
  while (trees.length) rmSync(trees.pop() ?? '', { recursive: true, force: true });
});

interface Tree {
  root: string;
  /** Write a file and set the time it was last changed. */
  put(relative: string, changedAt: number): void;
  remove(relative: string): void;
  has(relative: string): boolean;
  run(): { status: number | null; output: string };
}

/** A repo in small: license files, sources of both packages, and a bundle that is up to date. */
function makeTree(): Tree {
  const root = mkdtempSync(path.join(os.tmpdir(), 'freesolo-mcp-prepack-'));
  trees.push(root);
  const full = (relative: string): string => path.join(root, ...relative.split('/'));
  const put = (relative: string, changedAt: number): void => {
    mkdirSync(path.dirname(full(relative)), { recursive: true });
    writeFileSync(full(relative), `// ${relative}\n`);
    utimesSync(full(relative), changedAt, changedAt);
  };

  put('LICENSE', OLDER);
  put('NOTICE', OLDER);
  put('packages/core/src/index.ts', OLDER);
  put('packages/core/src/client/http.ts', OLDER);
  put('packages/core/src/tools/jobs/start.ts', OLDER);
  put('packages/server-stdio/src/cli.ts', OLDER);
  put('packages/server-stdio/src/main.ts', OLDER);
  put('packages/server-stdio/dist/cli.js', BUILT);
  put('packages/server-stdio/dist/THIRD_PARTY_LICENSES.txt', BUILT);
  mkdirSync(full('packages/server-stdio/scripts'), { recursive: true });
  copyFileSync(SCRIPT, full('packages/server-stdio/scripts/prepack.mjs'));

  return {
    root,
    put,
    remove: (relative) => rmSync(full(relative), { recursive: true, force: true }),
    has: (relative) => existsSync(full(relative)),
    run() {
      const result = spawnSync(
        process.execPath,
        [full('packages/server-stdio/scripts/prepack.mjs')],
        { cwd: root, encoding: 'utf8', timeout: 30_000 },
      );
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    },
  };
}

const COPIED = ['packages/server-stdio/LICENSE', 'packages/server-stdio/NOTICE'];

describe('prepack.mjs', () => {
  it('packs when the bundle is newer than every source file', () => {
    const tree = makeTree();
    const result = tree.run();
    expect(result.output).toContain('dist is not older than the sources');
    expect(result.status).toBe(0);
    for (const file of COPIED) expect(tree.has(file), file).toBe(true);
  });

  it('refuses to pack when a source file of core is newer than the bundle', () => {
    const tree = makeTree();
    // A fix was made in core after the last build, at any depth of the source folder.
    tree.put('packages/core/src/tools/jobs/start.ts', NEWER);
    const result = tree.run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('dist is older than the sources');
    expect(result.output).toContain('Run "pnpm build" first');
    expect(result.output).toContain('Nothing was packed');
    // The message names the file, so the reader can see what changed.
    expect(result.output).toContain(
      path.join('packages', 'core', 'src', 'tools', 'jobs', 'start.ts'),
    );
    expect(result.output).toContain('1 source file was changed');
    // It stopped before it copied anything.
    for (const file of COPIED) expect(tree.has(file), file).toBe(false);
  });

  it('refuses to pack when a source file of the stdio package is newer than the bundle', () => {
    const tree = makeTree();
    tree.put('packages/server-stdio/src/main.ts', NEWER);
    const result = tree.run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('dist is older than the sources');
    expect(result.output).toContain(path.join('packages', 'server-stdio', 'src', 'main.ts'));
  });

  it('counts a new source file that was added after the build', () => {
    const tree = makeTree();
    tree.put('packages/core/src/guardrails/gate.ts', NEWER);
    const result = tree.run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('dist is older than the sources');
  });

  it('lists at most five files and says how many more there are', () => {
    const tree = makeTree();
    for (let i = 0; i < 8; i++) tree.put(`packages/core/src/many/file-${i}.ts`, NEWER);
    const result = tree.run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('8 source files were changed');
    expect(result.output).toContain('and 3 more');
    expect(result.output).toContain('file-0.ts');
    expect(result.output).not.toContain('file-7.ts');
  });

  it('looks at .ts files only, and only under the two source folders', () => {
    const tree = makeTree();
    tree.put('packages/core/src/notes.md', NEWER);
    tree.put('packages/core/src/data.json', NEWER);
    tree.put('packages/core/test/index.test.ts', NEWER);
    tree.put('packages/server-http/src/app.ts', NEWER);
    tree.put('README.md', NEWER);
    expect(tree.run().status).toBe(0);
  });

  it('passes right after a build, when the bundle is the newest file', () => {
    const tree = makeTree();
    tree.put('packages/core/src/index.ts', NEWER);
    expect(tree.run().status).toBe(1);
    // The build writes the bundle again.
    tree.put('packages/server-stdio/dist/cli.js', NEWER + 30);
    expect(tree.run().status).toBe(0);
  });

  it('still refuses when the bundle or the notices file is missing', () => {
    for (const missing of ['dist/cli.js', 'dist/THIRD_PARTY_LICENSES.txt']) {
      const tree = makeTree();
      tree.remove(`packages/server-stdio/${missing}`);
      const result = tree.run();
      expect(result.status, missing).toBe(1);
      expect(result.output, missing).toContain(path.join('dist', path.basename(missing)));
      expect(result.output, missing).toContain('does not exist. Run "pnpm build" first.');
      for (const file of COPIED) expect(tree.has(file), file).toBe(false);
    }
  });

  it('still refuses when a license file is missing', () => {
    for (const missing of ['LICENSE', 'NOTICE']) {
      const tree = makeTree();
      tree.remove(missing);
      const result = tree.run();
      expect(result.status, missing).toBe(1);
      expect(result.output, missing).toContain(`${missing} does not exist.`);
    }
  });

  it('refuses when a source folder is missing, because the age of the bundle cannot be checked', () => {
    const tree = makeTree();
    tree.remove('packages/core/src');
    const result = tree.run();
    expect(result.status).toBe(1);
    expect(result.output).toContain('the age of dist cannot be checked');
    for (const file of COPIED) expect(tree.has(file), file).toBe(false);
  });
});
