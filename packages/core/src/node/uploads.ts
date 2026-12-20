/**
 * Local file upload rules (PRD 9.8). Node only. The hosted server never imports this.
 *
 * A file may be uploaded only if all of these hold:
 *  - at most 20 files in one job
 *  - the path as written is inside the upload root. This is decided from the text of the
 *    path alone, before the disk or the network is touched for it
 *  - the real path (after following symlinks) is inside the upload root
 *  - it is not a file this server reads a key from
 *  - it is a regular file of 1 byte to 500 MB with a single hard link
 *  - no part of its path under the root starts with a dot
 *  - no part of its path under the root looks like an env file, a key, or a credential store.
 *    A few browser store names are only checked against the file name, because those stores are files
 *
 * Validation only reads metadata. Nothing is uploaded here.
 */

import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { guardrailRefusal } from '../errors.js';

export const MAX_UPLOAD_FILES = 20;
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

export interface ValidatedUpload {
  /** The path as the caller gave it. */
  requestedPath: string;
  /** Absolute path after symlink resolution. */
  realPath: string;
  /** Path relative to the upload root, with forward slashes. */
  relativePath: string;
  /** File name sent to Freesolo. */
  name: string;
  size: number;
  /** Last modified time in whole milliseconds. Part of the quote hash, so an edit after the quote is caught. */
  mtimeMs: number;
  /**
   * Device id and file id of the file that was checked, as decimal strings. The upload
   * compares them with the file it has open, so another file put under the same path is caught.
   */
  dev: string;
  ino: string;
}

export interface ValidateUploadsOptions {
  /** Absolute paths of files that are never uploaded, whatever their name. For example the file a key is read from. */
  protectedPaths?: readonly string[];
}

interface BlockedName {
  pattern: RegExp;
  why: string;
  /**
   * Match the file name only, never a folder on the way to it. For stores that are always
   * files, so a data folder that happens to share the name is not refused.
   */
  fileOnly?: boolean;
}

/** Every part of the path under the root is checked: folders as well as the file, unless `fileOnly` is set. */
const BLOCKED_NAME_PATTERNS: BlockedName[] = [
  { pattern: /^\.?env(\..*)?$/i, why: 'environment file' },
  { pattern: /\.env(\..*)?$/i, why: 'environment file' },
  {
    pattern: /\.(pem|key|p8|p12|pfx|jks|keystore|ppk|asc|gpg|pgp|kdbx|kdb|ovpn)$/i,
    why: 'key or keystore file',
  },
  { pattern: /^id_(rsa|dsa|ecdsa|ed25519)/i, why: 'SSH key' },
  { pattern: /^ssh_host_.*_key/i, why: 'SSH key' },
  { pattern: /^(authorized_keys|known_hosts)$/i, why: 'SSH file' },
  { pattern: /credential/i, why: 'credential file' },
  { pattern: /secret/i, why: 'secret file' },
  { pattern: /passw(or)?d/i, why: 'password file' },
  { pattern: /^g?shadow-?$/i, why: 'password file' },
  // The PostgreSQL password file. "pgpass.conf" on Windows, ".pgpass" elsewhere (a dotfile).
  { pattern: /^pgpass(\.conf)?$/i, why: 'password file' },
  { pattern: /(^|[._-])tokens?([._-]|$)/i, why: 'token file' },
  { pattern: /access[._-]?tokens?/i, why: 'token file' },
  { pattern: /(^|[._-])api[._-]?keys?([._-]|$)/i, why: 'API key file' },
  { pattern: /priv(ate)?[._-]?key/i, why: 'private key file' },
  { pattern: /access[._-]?keys?/i, why: 'access key file' },
  { pattern: /rootkey/i, why: 'access key file' },
  // "key.json", "keys.txt", "openai_key.txt". Not "monkey.json", "keywords.csv" or "keys.jsonl".
  { pattern: /(^|[._-])keys?\.(json|txt|csv)$/i, why: 'key file' },
  { pattern: /service[._-]?account/i, why: 'service account file' },
  { pattern: /adminsdk/i, why: 'service account file' },
  { pattern: /^(npmrc|netrc|pypirc|htpasswd|dockercfg)$/i, why: 'tool credential file' },
  { pattern: /\.(npmrc|netrc|pypirc)$/i, why: 'tool credential file' },
  { pattern: /^_netrc$/i, why: 'tool credential file' },
  { pattern: /^auth\.json$/i, why: 'tool credential file' },
  { pattern: /kubeconfig/i, why: 'cluster credential file' },
  { pattern: /\.(tfstate|tfvars)(\.|$)/i, why: 'Terraform state or variables file' },
  { pattern: /^rclone\.conf$/i, why: 'tool credential file' },
  // Saved passwords of WinSCP, and of FileZilla sites.
  { pattern: /^winscp\.ini$/i, why: 'tool credential file' },
  { pattern: /^(sitemanager|recentservers)\.xml$/i, why: 'tool credential file' },
  { pattern: /^(logins\.json|key[34]\.db|cookies\.sqlite)$/i, why: 'browser login store' },
  // Chrome, Edge and other Chromium browsers. Exact names only, so "cookies.csv" stays allowed.
  // These stores are files, so a folder named "cookies" or "web data" is not refused.
  {
    pattern:
      /^(Login Data( For Account)?|(Extension )?Cookies|Local State|(Account )?Web Data|Network Persistent State)(-journal)?$/i,
    why: 'browser login store',
    fileOnly: true,
  },
  // The Chromium folder that keeps the data of each site, login tokens too. Everything under it is refused.
  { pattern: /^Local Storage$/i, why: 'browser login store' },
  { pattern: /recovery[._-]?codes?/i, why: 'recovery code file' },
  { pattern: /^(wallet|keychain)(\..*)?$/i, why: 'wallet or keychain file' },
  // The macOS keychain, for example "login.keychain-db".
  { pattern: /(^|\.)keychain(-db)?$/i, why: 'wallet or keychain file' },
  // The Windows user registry and its logs, for example "NTUSER.DAT.LOG1".
  { pattern: /^ntuser\.dat/i, why: 'Windows user registry file' },
];

/**
 * Returns the reason a name is blocked, or undefined when it is allowed. By default the name
 * is a file name. With `folder: true` it is a folder on the way to the file, and the rules
 * for stores that are only ever files are skipped.
 */
export function blockedNameReason(
  name: string,
  options: { folder?: boolean } = {},
): string | undefined {
  if (name.startsWith('.')) return 'dotfile';
  for (const { pattern, why, fileOnly } of BLOCKED_NAME_PATTERNS) {
    if (fileOnly && options.folder) continue;
    if (pattern.test(name)) return why;
  }
  return undefined;
}

/**
 * A path that starts with two slashes of either kind: `\\server\share`, `\\?\C:\...` and
 * `\\.\C:\...`. Windows opens a network connection for the first form and a device for the others.
 */
const WINDOWS_NETWORK_OR_DEVICE = /^[\\/]{2}/;

function refuse(requestedPath: string, reason: string): never {
  throw guardrailRefusal(
    `Upload refused for "${requestedPath}": ${reason}. Nothing was uploaded.`,
    {
      upload_path: requestedPath,
    },
  );
}

/** The path of `target` relative to `root`, or undefined when `target` is not inside `root`. Works on text only. */
export function insideRoot(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return relative;
}

/** Checks each part of the path. Every part but the last is a folder. */
function refuseBlockedNames(requestedPath: string, relative: string): void {
  const segments = relative.split(path.sep);
  for (const [index, segment] of segments.entries()) {
    const why = blockedNameReason(segment, { folder: index < segments.length - 1 });
    if (why)
      refuse(requestedPath, `"${segment}" looks like a ${why}, and those are never uploaded`);
  }
}

/** The form of a path that is compared, for file systems that ignore letter case. */
function foldCase(target: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? target.toLowerCase()
    : target;
}

/** Every spelling of the protected paths: as written, and after symlink resolution when the file exists. */
async function protectedKeys(paths: readonly string[] | undefined): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const entry of paths ?? []) {
    if (typeof entry !== 'string' || entry.trim() === '') continue;
    const absolute = path.resolve(entry);
    keys.add(foldCase(absolute));
    // The file may not exist yet. Then only the path as written can be compared.
    const real = await realpath(absolute).catch(() => undefined);
    if (real) keys.add(foldCase(real));
  }
  return keys;
}

export async function validateUploads(
  paths: readonly string[],
  uploadRoot: string,
  options: ValidateUploadsOptions = {},
): Promise<ValidatedUpload[]> {
  if (paths.length === 0) return [];
  if (paths.length > MAX_UPLOAD_FILES) {
    throw guardrailRefusal(
      `Too many files: ${paths.length}. A job accepts at most ${MAX_UPLOAD_FILES}. Nothing was uploaded.`,
    );
  }

  let realRoot: string;
  try {
    realRoot = await realpath(uploadRoot);
  } catch {
    throw guardrailRefusal(
      `The upload root "${uploadRoot}" does not exist. Set FREESOLO_UPLOAD_ROOT to a real folder. Nothing was uploaded.`,
    );
  }
  // The root as it was configured. When the root is a link, an absolute path may spell it this way.
  const writtenRoot = path.resolve(uploadRoot);
  const neverUploaded = await protectedKeys(options.protectedPaths);
  const windows = process.platform === 'win32';

  // One answer for "no such file", "outside the root" and "network or device path", so the
  // answer does not tell whether a file outside the root exists.
  const notInRoot = `there is no such file inside the upload root (${realRoot}). Paths that lead outside that folder, network paths and device paths are not looked at`;

  const results: ValidatedUpload[] = [];
  const seen = new Set<string>();

  for (const requestedPath of paths) {
    if (
      typeof requestedPath !== 'string' ||
      requestedPath.trim() === '' ||
      requestedPath.includes('\0')
    ) {
      refuse(String(requestedPath), 'not a usable path');
    }

    // From here to the realpath call only the text of the path is looked at. A path that
    // fails one of these checks causes no file system call and no network connection.
    if (windows && WINDOWS_NETWORK_OR_DEVICE.test(requestedPath)) refuse(requestedPath, notInRoot);
    const lexical = path.resolve(realRoot, requestedPath);
    const lexicalRelative = insideRoot(realRoot, lexical) ?? insideRoot(writtenRoot, lexical);
    if (!lexicalRelative) refuse(requestedPath, notInRoot);
    if (windows && lexicalRelative.includes(':')) {
      refuse(
        requestedPath,
        'a ":" after the drive letter names an alternate data stream, and those are never uploaded',
      );
    }
    // Check the path as written as well as the real path below, so a symlink named safely
    // cannot hide a blocked target and a blocked name cannot hide behind a safe-looking link.
    refuseBlockedNames(requestedPath, lexicalRelative);

    let real: string;
    try {
      real = await realpath(lexical);
    } catch {
      refuse(requestedPath, notInRoot);
    }

    const relative = insideRoot(realRoot, real);
    if (!relative) refuse(requestedPath, notInRoot);

    if (neverUploaded.has(foldCase(real))) {
      refuse(
        requestedPath,
        'it is a file this server reads the Freesolo API key from, and it is never uploaded',
      );
    }
    refuseBlockedNames(requestedPath, relative);

    const info = await stat(real, { bigint: true }).catch(() => undefined);
    if (!info) refuse(requestedPath, notInRoot);
    if (!info.isFile()) refuse(requestedPath, 'it is not a regular file');
    if (info.size < 1n) refuse(requestedPath, 'it is empty');
    if (info.size > BigInt(MAX_UPLOAD_BYTES)) {
      refuse(
        requestedPath,
        `it is ${info.size} bytes, above the limit of ${MAX_UPLOAD_BYTES} bytes (500 MB)`,
      );
    }
    if (info.nlink > 1n) {
      // A hard link looks like a plain file, but its data may belong to a file outside the root.
      refuse(
        requestedPath,
        'it has more than one hard link, so its data is also reachable under another path. Copy it to a new file and give the copy',
      );
    }

    const dedupeKey = windows ? real.toLowerCase() : real;
    if (seen.has(dedupeKey)) refuse(requestedPath, 'the same file is listed twice');
    seen.add(dedupeKey);

    results.push({
      requestedPath,
      realPath: real,
      relativePath: relative.split(path.sep).join('/'),
      name: path.basename(real),
      size: Number(info.size),
      mtimeMs: Number(info.mtimeMs),
      dev: String(info.dev),
      ino: String(info.ino),
    });
  }

  const names = new Set<string>();
  for (const file of results) {
    if (names.has(file.name)) {
      refuse(
        file.requestedPath,
        `two files share the name "${file.name}". Rename one so the names are unique`,
      );
    }
    names.add(file.name);
  }
  return results;
}

/** The part of a validated file that goes into the quote hash. */
export function uploadFingerprint(
  files: readonly ValidatedUpload[],
): Array<{ path: string; size: number; mtimeMs: number }> {
  return files.map((file) => ({ path: file.relativePath, size: file.size, mtimeMs: file.mtimeMs }));
}
