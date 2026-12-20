/**
 * Local file upload rules (PRD 9.8). Every test works in its own new folder under the
 * system temp folder and removes it afterwards. Nothing is uploaded anywhere.
 */

import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FreesoloError } from '../../src/errors.js';
import {
  blockedNameReason,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  uploadFingerprint,
  type ValidatedUpload,
  type ValidateUploadsOptions,
  validateUploads,
} from '../../src/node/uploads.js';

/**
 * Every call into node:fs/promises is written down here, with the path it was made for.
 * The calls still reach the real module, unless the path matches `blocked`. Then the call
 * throws, so a test of a network path can never open a connection.
 */
const fsLog = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; target: string }>,
  blocked: undefined as RegExp | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const watched: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value !== 'function') continue;
    const real = value as (...args: unknown[]) => unknown;
    watched[name] = (...args: unknown[]) => {
      const target = String(args[0]);
      fsLog.calls.push({ fn: name, target });
      if (fsLog.blocked?.test(target)) {
        throw new Error(`Test guard: ${name} was called for ${target}`);
      }
      return real(...args);
    };
  }
  return { ...watched, default: watched };
});

/** Whether this OS and user may create a link of the given kind. Windows often refuses file links. */
function canLink(type: 'file' | 'junction'): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'freesolo-mcp-linkprobe-'));
  try {
    const target = path.join(dir, 'target');
    if (type === 'file') writeFileSync(target, 'x');
    else mkdirSync(target);
    symlinkSync(target, path.join(dir, 'link'), type);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CAN_LINK_FILE = canLink('file');
// A junction needs no special right on Windows. Elsewhere Node makes a normal directory link.
const CAN_LINK_DIR = canLink('junction');

/** Whether the temp folder is on a file system that has hard links. */
function canHardLink(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'freesolo-mcp-linkprobe-'));
  try {
    writeFileSync(path.join(dir, 'target'), 'x');
    linkSync(path.join(dir, 'target'), path.join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CAN_HARD_LINK = canHardLink();

/** Part of the one answer for a missing file, a path outside the root, and a network or device path. */
const NOT_IN_ROOT = 'there is no such file inside the upload root';

let base: string;
/** The upload root, as a real path. */
let root: string;
/** A folder next to the root. Files here must never be accepted. */
let outside: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'freesolo-mcp-uploads-')));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
});

afterEach(async () => {
  fsLog.blocked = undefined;
  await rm(base, { recursive: true, force: true });
});

/** Create a file. `relative` uses forward slashes. Returns the absolute path. */
async function put(
  dir: string,
  relative: string,
  content: string | Uint8Array = 'x',
): Promise<string> {
  const full = path.join(dir, ...relative.split('/'));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  return full;
}

/** Validate and return the refusal. Fails the test when validation passes. */
async function refusalOf(
  paths: readonly string[],
  uploadRoot: string = root,
  options?: ValidateUploadsOptions,
): Promise<FreesoloError> {
  try {
    await validateUploads(paths, uploadRoot, options);
  } catch (error) {
    if (error instanceof FreesoloError) return error;
    throw error;
  }
  throw new Error(`Expected a refusal for ${JSON.stringify(paths)}, but validation passed.`);
}

function expectRefusal(error: FreesoloError, requestedPath: string, reason: string | RegExp): void {
  expect(error.kind).toBe('guardrail');
  expect(error.message).toContain(`Upload refused for "${requestedPath}"`);
  if (typeof reason === 'string') expect(error.message).toContain(reason);
  else expect(error.message).toMatch(reason);
  expect(error.message).toContain('Nothing was uploaded');
  expect(error.data).toMatchObject({ upload_path: requestedPath });
}

describe('validateUploads accepts', () => {
  it('a normal file inside the root', async () => {
    const content = '{"input": "hi", "output": "hello"}\n';
    const full = await put(root, 'train.jsonl', content);
    const info = await stat(full, { bigint: true });
    const files = await validateUploads(['train.jsonl'], root);
    expect(files).toStrictEqual([
      {
        requestedPath: 'train.jsonl',
        realPath: full,
        relativePath: 'train.jsonl',
        name: 'train.jsonl',
        size: Buffer.byteLength(content),
        mtimeMs: Number(info.mtimeMs),
        dev: String(info.dev),
        ino: String(info.ino),
      },
    ]);
    expect(Number.isInteger(files[0]?.mtimeMs)).toBe(true);
  });

  it('a file, and records which file on disk it checked', async () => {
    const one = await put(root, 'one.jsonl', 'same bytes');
    const two = await put(root, 'two.jsonl', 'same bytes');
    const files = await validateUploads(['one.jsonl', 'two.jsonl'], root);
    // Decimal strings, so the record survives a copy and a JSON round trip.
    for (const file of files) {
      expect(file.dev).toMatch(/^\d+$/);
      expect(file.ino).toMatch(/^\d+$/);
    }
    expect(files[0]?.ino).toBe(String((await stat(one, { bigint: true })).ino));
    expect(files[1]?.ino).toBe(String((await stat(two, { bigint: true })).ino));
    // Two files with the same content are still two files.
    expect(files[0]?.ino).not.toBe(files[1]?.ino);
  });

  it('an absolute path inside the root', async () => {
    const full = await put(root, 'train.jsonl');
    const files = await validateUploads([full], root);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      requestedPath: full,
      realPath: full,
      relativePath: 'train.jsonl',
      name: 'train.jsonl',
    });
  });

  it('a file in a sub folder, with forward slashes in the relative path', async () => {
    const full = await put(root, 'data/v2/eval.csv', 'a,b\n1,2\n');
    for (const requested of ['data/v2/eval.csv', path.join('data', 'v2', 'eval.csv')]) {
      const files = await validateUploads([requested], root);
      expect(files[0]).toMatchObject({
        requestedPath: requested,
        realPath: full,
        relativePath: 'data/v2/eval.csv',
        name: 'eval.csv',
        size: 8,
      });
    }
  });

  it('a path with ".." that stays inside the root', async () => {
    const full = await put(root, 'train.jsonl');
    await mkdir(path.join(root, 'data'));
    const files = await validateUploads(['data/../train.jsonl'], root);
    expect(files[0]).toMatchObject({ realPath: full, relativePath: 'train.jsonl' });
  });

  it('several files, in the order given', async () => {
    await put(root, 'b.jsonl', 'bb');
    await put(root, 'a.jsonl', 'a');
    await put(root, 'sub/c.jsonl', 'ccc');
    const files = await validateUploads(['b.jsonl', 'sub/c.jsonl', 'a.jsonl'], root);
    expect(files.map((file) => file.relativePath)).toEqual(['b.jsonl', 'sub/c.jsonl', 'a.jsonl']);
    expect(files.map((file) => file.size)).toEqual([2, 3, 1]);
  });

  it('exactly 20 files', async () => {
    expect(MAX_UPLOAD_FILES).toBe(20);
    const names = Array.from({ length: MAX_UPLOAD_FILES }, (_, i) => `part-${i}.jsonl`);
    for (const name of names) await put(root, name);
    expect(await validateUploads(names, root)).toHaveLength(20);
  });

  it('a file of one byte', async () => {
    await put(root, 'tiny.txt', 'x');
    const files = await validateUploads(['tiny.txt'], root);
    expect(files[0]?.size).toBe(1);
  });

  it('a file when the root itself sits under a folder whose name starts with a dot', async () => {
    // Only the parts under the root are checked. Where the root lives is the user's choice.
    const dotted = path.join(base, '.workspace', 'data');
    await put(dotted, 'train.jsonl');
    const files = await validateUploads(['train.jsonl'], dotted);
    expect(files[0]).toMatchObject({ relativePath: 'train.jsonl', name: 'train.jsonl' });
  });

  it('a root given with a trailing separator or as a longer spelling', async () => {
    await put(root, 'train.jsonl');
    const spellings = [`${root}${path.sep}`, path.join(root, 'sub', '..')];
    await mkdir(path.join(root, 'sub'));
    for (const spelling of spellings) {
      const files = await validateUploads(['train.jsonl'], spelling);
      expect(files[0]?.relativePath).toBe('train.jsonl');
    }
  });

  it('an empty list, without looking at the disk', async () => {
    expect(await validateUploads([], root)).toEqual([]);
    expect(await validateUploads([], path.join(base, 'does-not-exist'))).toEqual([]);
  });

  it('names that only resemble blocked ones', async () => {
    const names = [
      'tokenizer.json',
      'environment.yaml',
      'monkey.jsonl',
      'keys.jsonl',
      'envoy.yaml',
      'keywords.csv',
      'monkey.json',
      'turkey.txt',
      'hotkeys.md',
      'config.json',
    ];
    for (const name of names) await put(root, name);
    const files = await validateUploads(names, root);
    expect(files.map((file) => file.name)).toEqual(names);
  });

  it('a data file inside a folder that has the name of a browser store', async () => {
    // Chromium keeps these stores as files, so the names are only refused as the file itself.
    const relatives = [
      'datasets/cookies/train.jsonl',
      'Cookies/recipes.csv',
      'web data/train.jsonl',
      // Its own parent, so a disk that ignores letter case keeps the two folders apart.
      'exports/Web Data/eval.jsonl',
      'scraped/local state/rows.jsonl',
      'Login Data/rows.jsonl',
      'logs/Network Persistent State/rows.jsonl',
      'old/Cookies-journal/rows.jsonl',
    ];
    for (const relative of relatives) {
      const full = await put(root, relative);
      for (const requested of [relative, full]) {
        const files = await validateUploads([requested], root);
        expect(
          files.map((file) => file.relativePath),
          requested,
        ).toEqual([relative]);
      }
    }
  });

  it('a data file in such a folder, while the store file next to it is still refused', async () => {
    for (const [folder, store] of [
      ['datasets/cookies', 'Cookies'],
      ['web data', 'Web Data'],
      ['scraped/local state', 'Local State'],
      ['Login Data', 'Login Data'],
    ] as const) {
      await put(root, `${folder}/train.jsonl`);
      expect(await validateUploads([`${folder}/train.jsonl`], root), folder).toHaveLength(1);
      await put(root, `${folder}/${store}`);
      expectRefusal(
        await refusalOf([`${folder}/${store}`]),
        `${folder}/${store}`,
        `"${store}" looks like a browser login store`,
      );
    }
  });
});

describe('validateUploads refuses', () => {
  it('an absolute path outside the root', async () => {
    const full = await put(outside, 'train.jsonl');
    expectRefusal(await refusalOf([full]), full, NOT_IN_ROOT);
  });

  it('a path that escapes with ".."', async () => {
    await put(outside, 'train.jsonl');
    await mkdir(path.join(root, 'sub'));
    const escapes = [
      '../outside/train.jsonl',
      'sub/../../outside/train.jsonl',
      path.join('..', 'outside', 'train.jsonl'),
    ];
    for (const requested of escapes) {
      expectRefusal(await refusalOf([requested]), requested, NOT_IN_ROOT);
    }
  });

  it('a folder next to the root whose name starts with the name of the root', async () => {
    // "<base>/root-other" must not count as inside "<base>/root".
    const sibling = await put(path.join(base, 'root-other'), 'train.jsonl');
    expectRefusal(await refusalOf([sibling]), sibling, NOT_IN_ROOT);
    expectRefusal(
      await refusalOf(['../root-other/train.jsonl']),
      '../root-other/train.jsonl',
      NOT_IN_ROOT,
    );
  });

  it('the root itself and its parent', async () => {
    for (const requested of ['.', '..', root]) {
      const error = await refusalOf([requested]);
      expect(error.kind).toBe('guardrail');
      expect(error.message).toContain('Nothing was uploaded');
    }
  });

  it.skipIf(!CAN_LINK_FILE)('a symlink that points outside the root', async () => {
    const target = await put(outside, 'private.jsonl', 'private data');
    await symlink(target, path.join(root, 'train.jsonl'), 'file');
    expectRefusal(await refusalOf(['train.jsonl']), 'train.jsonl', NOT_IN_ROOT);
  });

  it.skipIf(!CAN_LINK_DIR)(
    'a file reached through a linked folder that points outside the root',
    async () => {
      await put(outside, 'private.jsonl', 'private data');
      await symlink(outside, path.join(root, 'data'), 'junction');
      expectRefusal(await refusalOf(['data/private.jsonl']), 'data/private.jsonl', NOT_IN_ROOT);
    },
  );

  it.skipIf(!CAN_LINK_FILE)(
    'a safe looking symlink to a blocked file inside the root',
    async () => {
      const target = await put(root, 'keys/id_rsa', 'not a real key');
      await symlink(target, path.join(root, 'train.jsonl'), 'file');
      expectRefusal(
        await refusalOf(['train.jsonl']),
        'train.jsonl',
        '"id_rsa" looks like a SSH key',
      );
    },
  );

  it.skipIf(!CAN_LINK_FILE)('a symlink with a blocked name, whatever it points at', async () => {
    const target = await put(root, 'train.jsonl');
    await symlink(target, path.join(root, 'passwords.txt'), 'file');
    expectRefusal(await refusalOf(['passwords.txt']), 'passwords.txt', 'password file');
  });

  it.skipIf(!CAN_LINK_DIR)(
    'a file reached through a linked folder with a blocked name',
    async () => {
      await put(root, 'data/train.jsonl');
      await symlink(path.join(root, 'data'), path.join(root, 'secrets'), 'junction');
      expectRefusal(await refusalOf(['secrets/train.jsonl']), 'secrets/train.jsonl', 'secret file');
    },
  );

  it.skipIf(!CAN_LINK_DIR)(
    'a file in a dot folder, even through a link with a plain name',
    async () => {
      await put(root, '.cache/train.jsonl');
      await symlink(path.join(root, '.cache'), path.join(root, 'data'), 'junction');
      expectRefusal(await refusalOf(['data/train.jsonl']), 'data/train.jsonl', 'dotfile');
    },
  );

  it('a directory', async () => {
    await mkdir(path.join(root, 'data'));
    expectRefusal(await refusalOf(['data']), 'data', 'not a regular file');
  });

  it('an empty file', async () => {
    await put(root, 'empty.jsonl', '');
    expectRefusal(await refusalOf(['empty.jsonl']), 'empty.jsonl', 'it is empty');
  });

  it('a file over 500 MB, and accepts one exactly at the limit', async (ctx) => {
    expect(MAX_UPLOAD_BYTES).toBe(500 * 1024 * 1024);
    // validateUploads reads the size from stat and never opens the file, so a sparse file
    // is enough. No 500 MB of data is written.
    const full = await put(root, 'big.bin', 'x');
    try {
      if (process.platform === 'win32') {
        try {
          // Without this flag NTFS reserves the whole size on disk until the file is removed.
          execFileSync('fsutil', ['sparse', 'setflag', full], { stdio: 'ignore' });
        } catch {
          // Best effort. The truncate below still works, it only reserves the space.
        }
      }
      await truncate(full, MAX_UPLOAD_BYTES);
    } catch (error) {
      ctx.skip(`this file system could not make a 500 MB sparse file: ${String(error)}`);
    }

    const atLimit = await validateUploads(['big.bin'], root);
    expect(atLimit[0]?.size).toBe(MAX_UPLOAD_BYTES);

    await truncate(full, MAX_UPLOAD_BYTES + 1);
    const error = await refusalOf(['big.bin']);
    expectRefusal(error, 'big.bin', 'above the limit');
    expect(error.message).toContain(String(MAX_UPLOAD_BYTES + 1));
    expect(error.message).toContain('500 MB');
  });

  it('more than 20 files', async () => {
    const names = Array.from({ length: MAX_UPLOAD_FILES + 1 }, (_, i) => `part-${i}.jsonl`);
    for (const name of names) await put(root, name);
    const error = await refusalOf(names);
    expect(error.kind).toBe('guardrail');
    expect(error.message).toContain('Too many files: 21');
    expect(error.message).toContain('at most 20');
    expect(error.message).toContain('Nothing was uploaded');
  });

  it('more than 20 paths before it looks at any of them', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `missing-${i}.jsonl`);
    const error = await refusalOf(names, path.join(base, 'does-not-exist'));
    expect(error.message).toContain('Too many files: 50');
  });

  it('two files with the same name in different folders', async () => {
    await put(root, 'a/data.jsonl', 'one');
    await put(root, 'b/data.jsonl', 'two');
    const error = await refusalOf(['a/data.jsonl', 'b/data.jsonl']);
    expectRefusal(error, 'b/data.jsonl', 'two files share the name "data.jsonl"');
    expect(error.message).toContain('Rename one');
  });

  it('the same file listed twice', async () => {
    const full = await put(root, 'data.jsonl');
    await mkdir(path.join(root, 'sub'));
    for (const second of ['data.jsonl', './data.jsonl', 'sub/../data.jsonl', full]) {
      expectRefusal(
        await refusalOf(['data.jsonl', second]),
        second,
        'the same file is listed twice',
      );
    }
  });

  it.runIf(process.platform === 'win32')(
    'the same file listed twice with different letter case on Windows',
    async () => {
      await put(root, 'data.jsonl');
      const error = await refusalOf(['data.jsonl', 'DATA.JSONL']);
      expect(error.kind).toBe('guardrail');
      expect(error.message).toMatch(/listed twice|share the name/);
    },
  );

  it.runIf(process.platform === 'win32')(
    'a blocked file addressed by another Windows spelling of its name',
    async () => {
      // "name::$DATA" opens the same file on NTFS, and Windows ignores trailing dots and
      // spaces. None of these spellings may get a key file past the name check.
      await put(root, 'server.pem', 'not a real key');
      await put(root, 'keys/id_rsa', 'not a real key');
      const spellings = [
        'server.pem::$DATA',
        'server.pem.',
        'server.pem ',
        'SERVER.PEM',
        'keys/id_rsa::$DATA',
        'keys\\ID_RSA',
      ];
      for (const requested of spellings) {
        const error = await refusalOf([requested]);
        expect(error.kind, requested).toBe('guardrail');
        expect(error.message).toContain('Nothing was uploaded');
      }
    },
  );

  it('any path part that starts with a dot', async () => {
    const dotted = [
      '.hidden.jsonl',
      '.data/train.jsonl',
      'data/.cache/train.jsonl',
      'data/.train.jsonl',
      '.git/config',
      '.ssh/config',
      '.aws/config',
    ];
    for (const relative of dotted) {
      await put(root, relative);
      const error = await refusalOf([relative]);
      expectRefusal(error, relative, 'looks like a dotfile');
      expect(error.message).toContain('never uploaded');
    }
  });

  it('a dot part even when the path is given as an absolute path', async () => {
    const full = await put(root, '.config/train.jsonl');
    expectRefusal(await refusalOf([full]), full, '".config" looks like a dotfile');
  });

  const BLOCKED_FILES: Array<[string, string]> = [
    ['.env', 'dotfile'],
    ['.env.local', 'dotfile'],
    ['.env.production', 'dotfile'],
    ['.npmrc', 'dotfile'],
    ['.netrc', 'dotfile'],
    ['.pypirc', 'dotfile'],
    ['.htpasswd', 'dotfile'],
    ['env', 'environment file'],
    ['env.local', 'environment file'],
    ['prod.env', 'environment file'],
    ['app.env.local', 'environment file'],
    ['id_rsa', 'SSH key'],
    ['id_rsa.pub', 'SSH key'],
    ['id_dsa', 'SSH key'],
    ['id_ecdsa', 'SSH key'],
    ['id_ed25519', 'SSH key'],
    ['authorized_keys', 'SSH file'],
    ['known_hosts', 'SSH file'],
    ['something.pem', 'key or keystore file'],
    ['server.key', 'key or keystore file'],
    ['cert.p12', 'key or keystore file'],
    ['cert.pfx', 'key or keystore file'],
    ['store.jks', 'key or keystore file'],
    ['release.keystore', 'key or keystore file'],
    ['putty.ppk', 'key or keystore file'],
    ['pubkey.asc', 'key or keystore file'],
    ['backup.gpg', 'key or keystore file'],
    ['mail.pgp', 'key or keystore file'],
    ['vault.kdbx', 'key or keystore file'],
    ['old.kdb', 'key or keystore file'],
    ['office.ovpn', 'key or keystore file'],
    ['credentials.json', 'credential file'],
    ['credentials', 'credential file'],
    ['aws_credentials.csv', 'credential file'],
    ['secrets.yaml', 'secret file'],
    ['client_secret.json', 'secret file'],
    ['passwords.txt', 'password file'],
    ['passwd', 'password file'],
    ['htpasswd', 'password file'],
    ['token.json', 'token file'],
    ['access_tokens.csv', 'token file'],
    ['api_key.txt', 'API key file'],
    ['apikeys.json', 'API key file'],
    ['openai-api-key', 'API key file'],
    ['service-account.json', 'service account file'],
    ['serviceaccount.json', 'service account file'],
    ['gcp_service_account.json', 'service account file'],
    ['npmrc', 'tool credential file'],
    ['netrc', 'tool credential file'],
    ['pypirc', 'tool credential file'],
    ['dockercfg', 'tool credential file'],
    ['work.npmrc', 'tool credential file'],
    ['old.netrc', 'tool credential file'],
    ['wallet', 'wallet or keychain file'],
    ['wallet.dat', 'wallet or keychain file'],
    ['keychain.db', 'wallet or keychain file'],
    // Names from the review that the first list let through.
    ['private_key.txt', 'private key file'],
    ['private-key.json', 'private key file'],
    ['privkey.txt', 'private key file'],
    ['ssh_host_rsa_key', 'SSH key'],
    ['accessKeys.csv', 'access key file'],
    ['rootkey.csv', 'access key file'],
    ['AuthKey_ABC123.p8', 'key or keystore file'],
    ['key.json', 'key file'],
    ['openai_key.txt', 'key file'],
    ['_netrc', 'tool credential file'],
    ['auth.json', 'tool credential file'],
    ['kubeconfig', 'cluster credential file'],
    ['terraform.tfstate', 'Terraform state or variables file'],
    ['terraform.tfvars', 'Terraform state or variables file'],
    ['logins.json', 'browser login store'],
    ['key4.db', 'browser login store'],
    ['cookies.sqlite', 'browser login store'],
    ['accesstoken.txt', 'token file'],
    ['my-app-firebase-adminsdk-ab12c-0123456789.json', 'service account file'],
    ['shadow', 'password file'],
    ['recovery-codes.txt', 'recovery code file'],
    // Names from the second review: Chromium logins, the macOS keychain, the Windows registry.
    ['Login Data', 'browser login store'],
    ['Cookies', 'browser login store'],
    ['Local State', 'browser login store'],
    ['Web Data', 'browser login store'],
    ['login.keychain-db', 'wallet or keychain file'],
    ['NTUSER.DAT', 'Windows user registry file'],
    ['rclone.conf', 'tool credential file'],
    // Names from the third review: saved database and file transfer passwords.
    ['pgpass.conf', 'password file'],
    ['pgpass', 'password file'],
    ['.pgpass', 'dotfile'],
    ['WinSCP.ini', 'tool credential file'],
    ['sitemanager.xml', 'tool credential file'],
    ['recentservers.xml', 'tool credential file'],
    ['Local Storage', 'browser login store'],
  ];

  it('each kind of blocked file name', async () => {
    for (const [name, why] of BLOCKED_FILES) {
      await put(root, name, 'not a real secret');
      const error = await refusalOf([name]);
      expectRefusal(error, name, `"${name}" looks like a ${why}`);
      expect(error.message, name).toContain('never uploaded');
    }
  });

  it('a blocked name in a sub folder, by relative and by absolute path', async () => {
    const full = await put(root, 'config/prod/credentials.json', '{}');
    expectRefusal(
      await refusalOf(['config/prod/credentials.json']),
      'config/prod/credentials.json',
      'credential file',
    );
    expectRefusal(await refusalOf([full]), full, 'credential file');
  });

  it('the login stores of a browser profile when the upload root is the home folder', async () => {
    const profile = 'AppData/Local/Google/Chrome/User Data/Default';
    for (const relative of [
      `${profile}/Login Data`,
      `${profile}/Network/Cookies`,
      `${profile}/Local Storage/leveldb/000005.ldb`,
      `${profile}/Local Storage/leveldb/LOG`,
      'AppData/Local/Google/Chrome/User Data/Local State',
      'AppData/Roaming/postgresql/pgpass.conf',
      'AppData/Roaming/FileZilla/sitemanager.xml',
      'AppData/Roaming/FileZilla/recentservers.xml',
      'AppData/Roaming/WinSCP.ini',
      'Library/Keychains/login.keychain-db',
      'NTUSER.DAT',
    ]) {
      await put(root, relative);
      const error = await refusalOf([relative]);
      expect(error.kind, relative).toBe('guardrail');
      expect(error.message, relative).toContain('never uploaded');
    }
    // A data file next to them is still accepted.
    await put(root, `${profile}/export.jsonl`);
    expect(await validateUploads([`${profile}/export.jsonl`], root)).toHaveLength(1);
  });

  it('a plain file inside a folder with a blocked name', async () => {
    for (const relative of [
      'secrets/train.jsonl',
      'credentials/train.jsonl',
      'my.env/train.jsonl',
      'tokens/train.jsonl',
      'api_keys/train.jsonl',
      'backup/id_rsa/train.jsonl',
    ]) {
      await put(root, relative);
      const error = await refusalOf([relative]);
      expect(error.kind, relative).toBe('guardrail');
      expect(error.message).toContain('never uploaded');
    }
  });

  it('every file under a folder named Local Storage, where Chromium keeps site data', async () => {
    for (const relative of [
      'Local Storage/leveldb/000005.ldb',
      'Local Storage/leveldb/CURRENT',
      'profile/Local Storage/train.jsonl',
      'export/local storage/rows.jsonl',
    ]) {
      await put(root, relative);
      const segment = relative.split('/').find((part) => /^local storage$/i.test(part));
      expectRefusal(
        await refusalOf([relative]),
        relative,
        `"${segment}" looks like a browser login store`,
      );
      const full = path.join(root, ...relative.split('/'));
      expectRefusal(await refusalOf([full]), full, 'browser login store');
    }
  });

  it('blocked names in any letter case', async () => {
    // Each name goes in its own folder, so this also works on a disk that ignores case.
    const names = ['ID_RSA', 'Server.PEM', 'Credentials.JSON', 'SECRETS.yaml', 'Prod.ENV'];
    for (const [index, name] of names.entries()) {
      const relative = `case-${index}/${name}`;
      await put(root, relative);
      const error = await refusalOf([relative]);
      expect(error.kind, name).toBe('guardrail');
      expect(error.message).toContain('never uploaded');
    }
  });

  it('the whole list when one file in it is blocked', async () => {
    await put(root, 'train.jsonl');
    await put(root, 'eval.jsonl');
    await put(root, 'secrets.yaml');
    const error = await refusalOf(['train.jsonl', 'secrets.yaml', 'eval.jsonl']);
    expectRefusal(error, 'secrets.yaml', 'secret file');
  });

  it('a file that does not exist', async () => {
    expectRefusal(await refusalOf(['missing.jsonl']), 'missing.jsonl', NOT_IN_ROOT);
  });

  it('a missing file and a file outside the root with the same words', async () => {
    // The answer must not tell whether a file outside the root exists.
    const existing = await put(outside, 'train.jsonl');
    const missing = path.join(outside, 'no-such-file.jsonl');
    const reasonOf = async (requested: string): Promise<string> => {
      const error = await refusalOf([requested]);
      expect(error.kind).toBe('guardrail');
      return error.message.split(requested).join('<path>');
    };
    const answers = new Set([
      await reasonOf(existing),
      await reasonOf(missing),
      await reasonOf('../outside/train.jsonl'),
      await reasonOf('../outside/no-such-file.jsonl'),
      await reasonOf('no-such-file.jsonl'),
      await reasonOf(path.join(root, 'sub', 'no-such-file.jsonl')),
    ]);
    expect([...answers]).toEqual([
      `Upload refused for "<path>": ${NOT_IN_ROOT} (${root}). Paths that lead outside that folder, network paths and device paths are not looked at. Nothing was uploaded.`,
    ]);
  });

  it.skipIf(!CAN_LINK_FILE)(
    'a link to a file outside the root with the same words as a missing file',
    async () => {
      const target = await put(outside, 'private.jsonl', 'private data');
      await symlink(target, path.join(root, 'there.jsonl'), 'file');
      await symlink(path.join(outside, 'gone.jsonl'), path.join(root, 'gone.jsonl'), 'file');
      const there = await refusalOf(['there.jsonl']);
      const gone = await refusalOf(['gone.jsonl']);
      expect(there.message.replace('there.jsonl', '<path>')).toBe(
        gone.message.replace('gone.jsonl', '<path>'),
      );
    },
  );

  it('a path that is not usable', async () => {
    await put(root, 'train.jsonl');
    const unusable: unknown[] = ['', '   ', 'train.jsonl\0.png', 42, null, undefined, {}];
    for (const requested of unusable) {
      const error = await refusalOf([requested as string]);
      expect(error.kind).toBe('guardrail');
      expect(error.message).toContain('not a usable path');
      expect(error.message).toContain('Nothing was uploaded');
    }
  });

  it('everything when the upload root does not exist', async () => {
    const missing = path.join(base, 'does-not-exist');
    const error = await refusalOf(['train.jsonl'], missing);
    expect(error.kind).toBe('guardrail');
    expect(error.message).toContain('does not exist');
    expect(error.message).toContain('FREESOLO_UPLOAD_ROOT');
    expect(error.message).toContain('Nothing was uploaded');
  });
});

describe('validateUploads looks at the text of a path before it touches the disk', () => {
  /** Validate with the call log switched on. Returns the refusal and every fs call that was made. */
  async function watchedRefusal(
    requested: string,
    blocked: RegExp,
  ): Promise<{ error: FreesoloError; calls: Array<{ fn: string; target: string }> }> {
    fsLog.calls.length = 0;
    fsLog.blocked = blocked;
    try {
      const error = await refusalOf([requested]);
      return { error, calls: [...fsLog.calls] };
    } finally {
      fsLog.blocked = undefined;
    }
  }

  /** The one call every validation makes: it resolves the upload root. */
  const rootOnly = () => [{ fn: 'realpath', target: root }];

  it('makes no file system call for an absolute path outside the root', async () => {
    const existing = await put(outside, 'train.jsonl');
    const missing = path.join(outside, 'no-such-file.jsonl');
    const guard = new RegExp(path.basename(outside));
    for (const requested of [existing, missing, path.join(base, 'root-other', 'train.jsonl')]) {
      const { error, calls } = await watchedRefusal(requested, guard);
      expectRefusal(error, requested, NOT_IN_ROOT);
      expect(calls, requested).toEqual(rootOnly());
    }
  });

  it('makes no file system call for a path that leaves the root with ".."', async () => {
    await put(outside, 'train.jsonl');
    await mkdir(path.join(root, 'sub'));
    const guard = new RegExp(path.basename(outside));
    for (const requested of ['../outside/train.jsonl', 'sub/../../outside/train.jsonl', '..']) {
      const { error, calls } = await watchedRefusal(requested, guard);
      expect(error.kind).toBe('guardrail');
      expect(error.message).toContain(NOT_IN_ROOT);
      expect(calls, requested).toEqual(rootOnly());
    }
  });

  it('makes no file system call for a network path written with forward slashes', async () => {
    // On Windows this is a file server. Elsewhere it is an absolute path outside the root.
    const requested = '//fileserver.invalid/share/train.jsonl';
    const { error, calls } = await watchedRefusal(requested, /fileserver\.invalid/);
    expectRefusal(error, requested, NOT_IN_ROOT);
    expect(calls).toEqual(rootOnly());
  });

  it.runIf(process.platform === 'win32')(
    'makes no file system call for a Windows network path or device path',
    async () => {
      const inside = await put(root, 'train.jsonl');
      const forms = [
        '\\\\fileserver.invalid\\share\\train.jsonl',
        '\\\\fileserver.invalid\\share\\no-such-file.jsonl',
        '/\\fileserver.invalid\\share\\train.jsonl',
        '\\/fileserver.invalid/share/train.jsonl',
        '\\\\localhost\\C$\\Windows\\win.ini',
        '\\\\?\\UNC\\fileserver.invalid\\share\\train.jsonl',
        '\\\\?\\C:\\Windows\\win.ini',
        '\\\\.\\C:\\Windows\\win.ini',
        '\\\\.\\PhysicalDrive0',
        '\\\\.\\pipe\\some-pipe',
        // Even a file inside the root is refused in these spellings.
        `\\\\?\\${inside}`,
        `\\\\.\\${inside}`,
      ];
      const answers = new Set<string>();
      for (const requested of forms) {
        // Every fs call for a path that starts with two slashes throws in this test.
        const { error, calls } = await watchedRefusal(requested, /^[\\/]{2}/);
        expectRefusal(error, requested, NOT_IN_ROOT);
        expect(calls, requested).toEqual(rootOnly());
        answers.add(error.message.split(requested).join('<path>'));
      }
      // The same words as for a file that is missing.
      const missing = await refusalOf(['missing.jsonl']);
      answers.add(missing.message.split('missing.jsonl').join('<path>'));
      expect(answers.size).toBe(1);
    },
  );

  it.runIf(process.platform === 'win32')(
    'refuses a device path even when the upload root was configured as one',
    async () => {
      // With the root written this way, the requested path is inside it as text. Only the
      // rule about two leading slashes stops it.
      const inside = await put(root, 'train.jsonl');
      const deviceRoot = `\\\\?\\${root}`;
      const requested = `\\\\?\\${inside}`;
      fsLog.calls.length = 0;
      const error = await refusalOf([requested], deviceRoot);
      expectRefusal(error, requested, NOT_IN_ROOT);
      // The configured root was resolved. The requested path was not looked at.
      expect(fsLog.calls).toEqual([{ fn: 'realpath', target: deviceRoot }]);
      // A path relative to that root still works.
      expect(await validateUploads(['train.jsonl'], deviceRoot)).toHaveLength(1);
    },
  );

  it.runIf(process.platform === 'win32')(
    'makes no file system call for a rooted path on the drive of the root',
    async () => {
      const requested = '\\Windows\\win.ini';
      const { error, calls } = await watchedRefusal(requested, /win\.ini/);
      expectRefusal(error, requested, NOT_IN_ROOT);
      expect(calls).toEqual(rootOnly());
    },
  );

  it.runIf(process.platform === 'win32')(
    'refuses an alternate data stream without a file system call',
    async () => {
      await put(root, 'data.jsonl', 'rows');
      for (const requested of ['data.jsonl:hidden', 'data.jsonl::$DATA', 'sub:stream/data.jsonl']) {
        const { error, calls } = await watchedRefusal(requested, /data\.jsonl/);
        expectRefusal(error, requested, 'alternate data stream');
        expect(calls, requested).toEqual(rootOnly());
      }
      // The plain name of the same file is accepted.
      expect(await validateUploads(['data.jsonl'], root)).toHaveLength(1);
    },
  );

  it('refuses a blocked name without looking for the file', async () => {
    for (const requested of ['.env', 'keys/id_rsa', 'config/credentials.json']) {
      const { error, calls } = await watchedRefusal(
        requested,
        /[\\/](\.env|id_rsa|credentials\.json)$/,
      );
      expect(error.kind).toBe('guardrail');
      expect(error.message).toContain('never uploaded');
      expect(calls, requested).toEqual(rootOnly());
    }
  });

  it('still resolves a path inside the root, and only that path', async () => {
    const full = await put(root, 'data/train.jsonl');
    fsLog.calls.length = 0;
    await validateUploads(['data/train.jsonl'], root);
    expect(fsLog.calls).toEqual([
      { fn: 'realpath', target: root },
      { fn: 'realpath', target: full },
      { fn: 'stat', target: full },
    ]);
  });

  it.skipIf(!CAN_LINK_DIR)(
    'accepts an absolute path that spells a linked root the way it was configured',
    async () => {
      const target = await put(outside, 'train.jsonl');
      const linkedRoot = path.join(base, 'linked-root');
      await symlink(outside, linkedRoot, 'junction');
      const files = await validateUploads([path.join(linkedRoot, 'train.jsonl')], linkedRoot);
      expect(files[0]).toMatchObject({ realPath: target, relativePath: 'train.jsonl' });
    },
  );
});

describe('validateUploads with protected paths', () => {
  it('refuses the protected file, whatever its name, and accepts the file next to it', async () => {
    const config = await put(root, 'flash-data/config.json', '{"api_key": "not a real key"}');
    await put(root, 'flash-data/train.jsonl');
    const options = { protectedPaths: [config] };

    // Without the option the name alone does not stop it. That was the finding.
    expect(await validateUploads(['flash-data/config.json'], root)).toHaveLength(1);

    for (const requested of [
      'flash-data/config.json',
      config,
      'flash-data/../flash-data/config.json',
    ]) {
      const error = await refusalOf([requested], root, options);
      expectRefusal(error, requested, 'reads the Freesolo API key from');
      expect(error.message).toContain('never uploaded');
    }
    const files = await validateUploads(['flash-data/train.jsonl'], root, options);
    expect(files.map((file) => file.name)).toEqual(['train.jsonl']);
  });

  it('refuses the whole list when the protected file is in it', async () => {
    const config = await put(root, 'flash-data/config.json', '{}');
    await put(root, 'train.jsonl');
    const error = await refusalOf(['train.jsonl', 'flash-data/config.json'], root, {
      protectedPaths: [config],
    });
    expectRefusal(error, 'flash-data/config.json', 'reads the Freesolo API key from');
  });

  it('matches a protected path that was written in another way', async () => {
    const config = await put(root, 'flash-data/config.json', '{}');
    const spellings = [
      path.join(root, 'flash-data', 'sub', '..', 'config.json'),
      `${path.join(root, 'flash-data')}${path.sep}${path.sep}config.json`,
    ];
    for (const spelling of spellings) {
      const error = await refusalOf([config], root, { protectedPaths: [spelling] });
      expectRefusal(error, config, 'reads the Freesolo API key from');
    }
  });

  it.runIf(process.platform === 'win32')('compares without letter case on Windows', async () => {
    const config = await put(root, 'flash-data/config.json', '{}');
    const error = await refusalOf(['FLASH-DATA/CONFIG.JSON'], root, { protectedPaths: [config] });
    expectRefusal(error, 'FLASH-DATA/CONFIG.JSON', 'reads the Freesolo API key from');
    const upper = await refusalOf(['flash-data/config.json'], root, {
      protectedPaths: [config.toUpperCase()],
    });
    expectRefusal(upper, 'flash-data/config.json', 'reads the Freesolo API key from');
  });

  it.skipIf(!CAN_LINK_DIR)('refuses the protected file through a linked folder', async () => {
    const config = await put(root, 'flash-data/config.json', '{}');
    await symlink(path.join(root, 'flash-data'), path.join(root, 'data'), 'junction');
    const error = await refusalOf(['data/config.json'], root, { protectedPaths: [config] });
    expectRefusal(error, 'data/config.json', 'reads the Freesolo API key from');
  });

  it.skipIf(!CAN_LINK_DIR)(
    'refuses the protected file when the protected path itself goes through a link',
    async () => {
      await put(root, 'flash-data/config.json', '{}');
      const alias = path.join(base, 'flash-alias');
      await symlink(path.join(root, 'flash-data'), alias, 'junction');
      const error = await refusalOf(['flash-data/config.json'], root, {
        protectedPaths: [path.join(alias, 'config.json')],
      });
      expectRefusal(error, 'flash-data/config.json', 'reads the Freesolo API key from');
    },
  );

  it('is not disturbed by a protected path that does not exist or is not usable', async () => {
    await put(root, 'train.jsonl');
    const files = await validateUploads(['train.jsonl'], root, {
      protectedPaths: [path.join(base, 'no-such-folder', 'config.json'), '', '   '],
    });
    expect(files).toHaveLength(1);
  });
});

describe('validateUploads with hard links', () => {
  it.skipIf(!CAN_HARD_LINK)('refuses a hard link to a file outside the root', async () => {
    const target = await put(outside, 'private.jsonl', 'private data');
    await link(target, path.join(root, 'train.jsonl'));
    const error = await refusalOf(['train.jsonl']);
    expectRefusal(error, 'train.jsonl', 'more than one hard link');
    expect(error.message).toContain('Copy it to a new file');
  });

  it.skipIf(!CAN_HARD_LINK)('refuses a file inside the root that has a second name', async () => {
    const full = await put(root, 'train.jsonl', 'rows');
    await link(full, path.join(root, 'copy.jsonl'));
    for (const requested of ['train.jsonl', 'copy.jsonl']) {
      expectRefusal(await refusalOf([requested]), requested, 'more than one hard link');
    }
    // With the second name gone it is a plain file again.
    await rm(path.join(root, 'copy.jsonl'));
    expect(await validateUploads(['train.jsonl'], root)).toHaveLength(1);
  });
});

describe('validateUploads with links', () => {
  it.skipIf(!CAN_LINK_FILE)(
    'follows a symlink that stays inside the root and reports the real file',
    async () => {
      const target = await put(root, 'data/train.jsonl', 'real');
      await symlink(target, path.join(root, 'latest.jsonl'), 'file');
      const files = await validateUploads(['latest.jsonl'], root);
      expect(files[0]).toMatchObject({
        requestedPath: 'latest.jsonl',
        realPath: target,
        relativePath: 'data/train.jsonl',
        name: 'train.jsonl',
        size: 4,
      });
    },
  );

  it.skipIf(!CAN_LINK_DIR)(
    'follows a linked folder that stays inside the root and reports the real file',
    async () => {
      const target = await put(root, 'data/train.jsonl', 'real');
      await symlink(path.join(root, 'data'), path.join(root, 'current'), 'junction');
      const files = await validateUploads(['current/train.jsonl'], root);
      expect(files[0]).toMatchObject({
        requestedPath: 'current/train.jsonl',
        realPath: target,
        relativePath: 'data/train.jsonl',
        name: 'train.jsonl',
      });
    },
  );

  it.skipIf(!CAN_LINK_DIR)('treats a file and a link to it as the same file', async () => {
    await put(root, 'data/train.jsonl');
    await symlink(path.join(root, 'data'), path.join(root, 'current'), 'junction');
    const error = await refusalOf(['data/train.jsonl', 'current/train.jsonl']);
    expectRefusal(error, 'current/train.jsonl', 'the same file is listed twice');
  });

  it.skipIf(!CAN_LINK_DIR)('accepts a root that is itself a link', async () => {
    const target = await put(outside, 'train.jsonl');
    const linkedRoot = path.join(base, 'linked-root');
    await symlink(outside, linkedRoot, 'junction');
    const files = await validateUploads(['train.jsonl'], linkedRoot);
    expect(files[0]).toMatchObject({ realPath: target, relativePath: 'train.jsonl' });
  });
});

describe('uploadFingerprint', () => {
  it('keeps the relative path, the size and the modified time, and nothing else', () => {
    const files: ValidatedUpload[] = [
      {
        requestedPath: './data/train.jsonl',
        realPath: path.join(root, 'data', 'train.jsonl'),
        relativePath: 'data/train.jsonl',
        name: 'train.jsonl',
        size: 1234,
        mtimeMs: 1_700_000_000_123,
        dev: '2049',
        ino: '1001',
      },
      {
        requestedPath: 'eval.jsonl',
        realPath: path.join(root, 'eval.jsonl'),
        relativePath: 'eval.jsonl',
        name: 'eval.jsonl',
        size: 56,
        mtimeMs: 1_700_000_000_456,
        dev: '2049',
        ino: '1002',
      },
    ];
    expect(uploadFingerprint(files)).toStrictEqual([
      { path: 'data/train.jsonl', size: 1234, mtimeMs: 1_700_000_000_123 },
      { path: 'eval.jsonl', size: 56, mtimeMs: 1_700_000_000_456 },
    ]);
  });

  it('is empty for no files', () => {
    expect(uploadFingerprint([])).toEqual([]);
  });

  it('does not depend on where the root is or how the path was written', async () => {
    const when = new Date(1_700_000_000_000);
    const one = await put(root, 'data/train.jsonl', 'same bytes');
    const two = await put(outside, 'data/train.jsonl', 'same bytes');
    await utimes(one, when, when);
    await utimes(two, when, when);
    const a = uploadFingerprint(await validateUploads(['data/train.jsonl'], root));
    const b = uploadFingerprint(await validateUploads([two], outside));
    expect(a).toStrictEqual(b);
    expect(JSON.stringify(a)).not.toContain(path.basename(base));
  });

  it('changes when the file is edited or touched after it was checked', async () => {
    const full = await put(root, 'train.jsonl', 'first version');
    const first = new Date(1_700_000_000_000);
    await utimes(full, first, first);
    const before = uploadFingerprint(await validateUploads(['train.jsonl'], root));

    // Same size, later modified time.
    const later = new Date(1_700_000_060_000);
    await writeFile(full, 'other version');
    await utimes(full, later, later);
    const touched = uploadFingerprint(await validateUploads(['train.jsonl'], root));
    expect(touched[0]?.size).toBe(before[0]?.size);
    expect(touched[0]?.mtimeMs).not.toBe(before[0]?.mtimeMs);

    // Same modified time, other size.
    await writeFile(full, 'first version plus more');
    await utimes(full, first, first);
    const grown = uploadFingerprint(await validateUploads(['train.jsonl'], root));
    expect(grown[0]?.mtimeMs).toBe(before[0]?.mtimeMs);
    expect(grown[0]?.size).not.toBe(before[0]?.size);
  });
});

describe('blockedNameReason', () => {
  it('allows ordinary data file names', () => {
    const good = [
      'data.jsonl',
      'train.csv',
      'eval_set.parquet',
      'README.md',
      'support tickets 2026.jsonl',
      'Dataset-V2.JSONL',
      'tokenizer.json',
      'environment.yaml',
      'envoy.yaml',
      'monkey.jsonl',
      'keys.jsonl',
      'apiary.csv',
      'identity.csv',
      'notes.txt',
      'a',
    ];
    for (const name of good) expect(blockedNameReason(name), name).toBeUndefined();
  });

  it('allows data file names that only resemble the newer blocked ones', () => {
    const good = [
      'train.jsonl',
      'keywords.csv',
      'monkey.json',
      'turkey.txt',
      'donkey.csv',
      'hockey.json',
      'hotkeys.md',
      'hotkeys.csv',
      'tokenizer.json',
      'keys.jsonl',
      'key_points.csv',
      'keyboard.txt',
      'keynote.txt',
      'config.json',
      'authors.json',
      'auth_logs.jsonl',
      'oauth.json',
      'access_log.csv',
      'accessibility.csv',
      'private_data.jsonl',
      'privacy.txt',
      'root.csv',
      'roots.txt',
      'shadow.csv',
      'shadows.jsonl',
      'recovery_plan.md',
      'cookies.csv',
      'logins.csv',
      'state.json',
      'tfidf.csv',
      'kube_events.jsonl',
      'admins.csv',
      'sdk_docs.jsonl',
      'ssh_logs.txt',
      'netrc_examples.md',
      'p8_scores.csv',
    ];
    for (const name of good) expect(blockedNameReason(name), name).toBeUndefined();
  });

  it('blocks private keys, access keys and plain key files', () => {
    for (const name of [
      'private_key.txt',
      'private-key.json',
      'privatekey',
      'privkey.txt',
      'priv.key.b64',
      'my_private_key_backup.txt',
      'PRIVATE_KEY.TXT',
    ]) {
      expect(blockedNameReason(name), name).toBe('private key file');
    }
    for (const name of ['accessKeys.csv', 'access_key.txt', 'access-keys', 'rootkey.csv']) {
      expect(blockedNameReason(name), name).toBe('access key file');
    }
    for (const name of [
      'key.json',
      'keys.txt',
      'KEY.CSV',
      'openai_key.txt',
      'stripe-keys.json',
      'prod.key.txt',
    ]) {
      expect(blockedNameReason(name), name).toBe('key file');
    }
    for (const name of ['ssh_host_rsa_key', 'ssh_host_ed25519_key', 'ssh_host_ecdsa_key.pub']) {
      expect(blockedNameReason(name), name).toBe('SSH key');
    }
    expect(blockedNameReason('AuthKey_ABC123.p8')).toBe('key or keystore file');
  });

  it('blocks tool, cluster, cloud and browser credential stores', () => {
    for (const name of ['_netrc', '_NETRC', 'auth.json', 'Auth.JSON']) {
      expect(blockedNameReason(name), name).toBe('tool credential file');
    }
    for (const name of ['kubeconfig', 'kubeconfig.yaml', 'prod-kubeconfig', 'my.kubeconfig.yml']) {
      expect(blockedNameReason(name), name).toBe('cluster credential file');
    }
    for (const name of [
      'terraform.tfstate',
      'terraform.tfstate.backup',
      'terraform.tfvars',
      'prod.tfvars.json',
      'PROD.TFVARS',
    ]) {
      expect(blockedNameReason(name), name).toBe('Terraform state or variables file');
    }
    for (const name of ['logins.json', 'key4.db', 'key3.db', 'cookies.sqlite']) {
      expect(blockedNameReason(name), name).toBe('browser login store');
    }
    for (const name of [
      'my-app-firebase-adminsdk-ab12c-0123456789.json',
      'firebase_adminsdk.json',
    ]) {
      expect(blockedNameReason(name), name).toBe('service account file');
    }
    for (const name of ['accesstoken.txt', 'AccessToken', 'gh-accesstokens.csv']) {
      expect(blockedNameReason(name), name).toBe('token file');
    }
    for (const name of ['shadow', 'gshadow', 'shadow-']) {
      expect(blockedNameReason(name), name).toBe('password file');
    }
    for (const name of ['recovery-codes.txt', 'recovery_code.txt', 'github-recovery-codes.txt']) {
      expect(blockedNameReason(name), name).toBe('recovery code file');
    }
  });

  it('blocks every name that starts with a dot', () => {
    const dotted = [
      '.env',
      '.env.local',
      '.npmrc',
      '.gitignore',
      '.DS_Store',
      '.data.jsonl',
      '.',
      '..',
    ];
    for (const name of dotted) expect(blockedNameReason(name), name).toBe('dotfile');
  });

  it('blocks environment files', () => {
    for (const name of ['env', 'ENV', 'env.local', 'env.production', 'prod.env', 'app.env.local']) {
      expect(blockedNameReason(name), name).toBe('environment file');
    }
  });

  it('blocks key and keystore files by extension', () => {
    const extensions = [
      'pem',
      'key',
      'p12',
      'pfx',
      'jks',
      'keystore',
      'ppk',
      'asc',
      'gpg',
      'pgp',
      'kdbx',
      'kdb',
      'ovpn',
    ];
    for (const extension of extensions) {
      expect(blockedNameReason(`something.${extension}`), extension).toBe('key or keystore file');
      expect(blockedNameReason(`SOMETHING.${extension.toUpperCase()}`), extension).toBe(
        'key or keystore file',
      );
    }
  });

  it('blocks SSH keys and SSH files', () => {
    const keys = [
      'id_rsa',
      'id_rsa.pub',
      'id_dsa',
      'id_ecdsa',
      'id_ed25519',
      'id_ed25519.pub',
      'ID_RSA',
    ];
    for (const name of keys) expect(blockedNameReason(name), name).toBe('SSH key');
    for (const name of ['authorized_keys', 'known_hosts']) {
      expect(blockedNameReason(name), name).toBe('SSH file');
    }
  });

  it('blocks credential, secret and password files', () => {
    for (const name of [
      'credentials.json',
      'credentials',
      'aws-credentials.csv',
      'Credential.txt',
    ]) {
      expect(blockedNameReason(name), name).toBe('credential file');
    }
    for (const name of ['secrets.yaml', 'secret.txt', 'client_secret.json', 'SECRETS.YML']) {
      expect(blockedNameReason(name), name).toBe('secret file');
    }
    for (const name of ['passwords.txt', 'password.csv', 'passwd', 'htpasswd', 'Passwords.xlsx']) {
      expect(blockedNameReason(name), name).toBe('password file');
    }
  });

  it('blocks token, API key and service account files', () => {
    for (const name of [
      'token',
      'token.json',
      'tokens.csv',
      'access_token.txt',
      'refresh-tokens.json',
    ]) {
      expect(blockedNameReason(name), name).toBe('token file');
    }
    const apiKeys = ['api_key.txt', 'api-key', 'apikey', 'apikeys.json', 'openai-api-keys.json'];
    for (const name of apiKeys) expect(blockedNameReason(name), name).toBe('API key file');
    const accounts = ['service-account.json', 'serviceaccount.json', 'gcp_service_account.json'];
    for (const name of accounts) expect(blockedNameReason(name), name).toBe('service account file');
  });

  it('blocks tool credential files, wallets and keychains', () => {
    for (const name of [
      'npmrc',
      'netrc',
      'pypirc',
      'dockercfg',
      'work.npmrc',
      'old.netrc',
      'my.pypirc',
    ]) {
      expect(blockedNameReason(name), name).toBe('tool credential file');
    }
    for (const name of ['wallet', 'wallet.dat', 'keychain', 'keychain.db']) {
      expect(blockedNameReason(name), name).toBe('wallet or keychain file');
    }
    for (const name of [
      'login.keychain-db',
      'login.keychain',
      'System.keychain',
      'metadata.KEYCHAIN-DB',
      'keychain-db',
    ]) {
      expect(blockedNameReason(name), name).toBe('wallet or keychain file');
    }
    expect(blockedNameReason('rclone.conf')).toBe('tool credential file');
    expect(blockedNameReason('RCLONE.CONF')).toBe('tool credential file');
  });

  it('blocks the login stores of Chrome, Edge and other Chromium browsers', () => {
    for (const name of [
      'Login Data',
      'Login Data For Account',
      'Login Data-journal',
      'Login Data For Account-journal',
      'Cookies',
      'Cookies-journal',
      'Extension Cookies',
      'Local State',
      'Web Data',
      'Web Data-journal',
      'Account Web Data',
      'Network Persistent State',
      'login data',
      'COOKIES',
    ]) {
      expect(blockedNameReason(name), name).toBe('browser login store');
      // These stores are files. A folder with the same name holds no store, so it is allowed.
      expect(blockedNameReason(name, { folder: true }), name).toBeUndefined();
    }
  });

  it('blocks the Chromium Local Storage folder, as a folder and as a name', () => {
    for (const name of ['Local Storage', 'local storage', 'LOCAL STORAGE']) {
      expect(blockedNameReason(name), name).toBe('browser login store');
      expect(blockedNameReason(name, { folder: true }), name).toBe('browser login store');
    }
    for (const name of ['Local Storage.csv', 'local_storage.json', 'localstorage', 'Storage']) {
      expect(blockedNameReason(name), name).toBeUndefined();
      expect(blockedNameReason(name, { folder: true }), name).toBeUndefined();
    }
  });

  it('blocks saved database and file transfer passwords', () => {
    for (const name of ['pgpass.conf', 'PGPASS.CONF', 'pgpass']) {
      expect(blockedNameReason(name), name).toBe('password file');
    }
    expect(blockedNameReason('.pgpass')).toBe('dotfile');
    for (const name of ['WinSCP.ini', 'winscp.ini', 'sitemanager.xml', 'recentservers.xml']) {
      expect(blockedNameReason(name), name).toBe('tool credential file');
    }
    for (const name of [
      'pgpass_notes.md',
      'pgpass.conf.example',
      'winscp_logs.txt',
      'WinSCP.ini.sample',
      'sitemanager.json',
      'recentservers.csv',
      'sitemap.xml',
    ]) {
      expect(blockedNameReason(name), name).toBeUndefined();
    }
  });

  it('applies every other rule to folders as well as files', () => {
    for (const [name, why] of [
      ['secrets', 'secret file'],
      ['credentials', 'credential file'],
      ['tokens', 'token file'],
      ['api_keys', 'API key file'],
      ['my.env', 'environment file'],
      ['.ssh', 'dotfile'],
      ['logins.json', 'browser login store'],
      ['pgpass.conf', 'password file'],
      ['WinSCP.ini', 'tool credential file'],
    ] as const) {
      expect(blockedNameReason(name, { folder: true }), name).toBe(why);
      expect(blockedNameReason(name, { folder: false }), name).toBe(why);
    }
  });

  it('blocks the Windows user registry and its logs', () => {
    for (const name of [
      'NTUSER.DAT',
      'ntuser.dat',
      'NTUSER.DAT.LOG1',
      'ntuser.dat.LOG2',
      'NTUSER.DAT{016888bd-6c6f-11de-8d1d-001e0bcde3ec}.TM.blf',
    ]) {
      expect(blockedNameReason(name), name).toBe('Windows user registry file');
    }
  });

  it('allows data files whose names only resemble a browser, keychain or registry file', () => {
    for (const name of [
      'cookies.csv',
      'cookies.json',
      'cookie_recipes.jsonl',
      'Cookies.txt',
      'login_data.csv',
      'Login Data.csv',
      'login data export.jsonl',
      'web_data.jsonl',
      'Web Data.parquet',
      'local_state.json',
      'Local State.json',
      'state.jsonl',
      'keychains.md',
      'keychain_notes.txt',
      'ntuser_stats.csv',
      'rclone.conf.example',
      'rclone_logs.txt',
    ]) {
      expect(blockedNameReason(name), name).toBeUndefined();
    }
  });
});
