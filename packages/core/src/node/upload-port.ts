/**
 * The local file port for the stdio server (PRD 9.8). Node only.
 *
 * `validate` reads metadata. `upload` is the only function in this project that reads the
 * bytes of a user file, and it is only reachable from `freesolo_start_training_job` after
 * the quote token and the fresh price check have passed.
 *
 * `upload` opens the file once. The checks, the scan for a key and the bytes that are sent
 * all use that one open file, so a file that is put under the same path after the check is
 * never the one that is sent.
 */

import { constants, type FileHandle, open, realpath } from 'node:fs/promises';
import type { UploadFile, UploadOptions, UploadsPort } from '../context.js';
import { FreesoloError, guardrailRefusal } from '../errors.js';
import { insideRoot, type ValidatedUpload, validateUploads } from './uploads.js';

/**
 * Longest time one file may take to send. Clients give up on a tool call after 240 seconds,
 * so an upload that needs longer than this cannot be part of one call.
 */
export const UPLOAD_FILE_TIMEOUT_MS = 150_000;

/** A key that starts in the first megabyte (1 MiB) of a file is found before anything is sent. */
export const KEY_SCAN_BYTES = 1024 * 1024;

/**
 * Bytes read past KEY_SCAN_BYTES, so a key that starts before that mark and ends after it is
 * found too. A Freesolo key is far shorter than this, also as UTF-16 or base64.
 */
export const KEY_SCAN_OVERLAP_BYTES = 512;

/** How much of the start of a file is read and scanned. A file up to this size is sent from memory. */
export const START_READ_BYTES = KEY_SCAN_BYTES + KEY_SCAN_OVERLAP_BYTES;

/** Size of one read while a large file is sent. */
const CHUNK_BYTES = 256 * 1024;

/** Largest delay `AbortSignal.timeout` accepts. */
const MAX_TIMER_MS = 2 ** 32 - 1;

/** Anything shaped like a Freesolo key. The same shape the redactor removes from results. */
const KEY_PATTERN = /fslo_[A-Za-z0-9_-]{8,}/;

/** A shorter string would match ordinary data by chance. */
const MIN_SECRET_LENGTH = 8;

// Read only. O_NOFOLLOW refuses a link as the last path part. O_NONBLOCK keeps the open from
// waiting forever when a pipe was put in place of the file. Windows has neither flag.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface UploadsPortOptions {
  fetch?: typeof fetch;
  /** Longest time for one file, in milliseconds. Default: 150 seconds. */
  timeoutMs?: number;
  /** The clock that a deadline is compared with. Default: `Date.now`. */
  now?: () => number;
  /** Absolute paths of files that are never uploaded, for example the file a key was read from. */
  protectedPaths?: readonly string[];
  /** Strings that must never be inside an uploaded file, for example the API key. Entries that are not set are skipped. */
  secrets?: ReadonlyArray<string | undefined | null>;
}

/**
 * The base64 text of `bytes` wherever they sit in the encoded data. Base64 turns 3 bytes into
 * 4 characters, so the text depends on where the bytes start in a group of 3. For each of the
 * three starts, only the characters that come from `bytes` alone are kept: the first ones mix
 * in the bytes before, and the last group that is not full mixes in the bytes after.
 */
function base64Forms(bytes: Buffer): Buffer[] {
  const forms: Buffer[] = [];
  for (const [offset, mixed] of [
    [0, 0],
    [1, 2],
    [2, 3],
  ] as const) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const text = padded.toString('base64').slice(mixed, Math.floor(padded.length / 3) * 4);
    // The standard alphabet, and the URL alphabet that uses "-" and "_".
    forms.push(Buffer.from(text, 'latin1'));
    forms.push(Buffer.from(text.replaceAll('+', '-').replaceAll('/', '_'), 'latin1'));
  }
  return forms;
}

/**
 * The plain forms of a secret that are searched for: UTF-8, and UTF-16 in both byte orders
 * (Windows PowerShell writes UTF-16 by default).
 */
function textForms(secret: string): Buffer[] {
  const utf16le = Buffer.from(secret, 'utf16le');
  return [Buffer.from(secret, 'utf8'), utf16le, Buffer.from(utf16le).swap16()];
}

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * A copy of `bytes` with every line feed and carriage return taken out. Tools that write
 * base64 break it into lines: `base64` and MIME after 76 characters, `openssl base64` after
 * 64. A break can fall inside the characters of a key, so those are searched for in this copy too.
 */
function withoutLineBreaks(bytes: Buffer): Buffer {
  const joined = Buffer.alloc(bytes.length);
  let length = 0;
  // An index loop. It is several times faster than for...of on a buffer of a megabyte.
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] as number;
    if (byte !== LINE_FEED && byte !== CARRIAGE_RETURN) joined[length++] = byte;
  }
  return joined.subarray(0, length);
}

/** What `validate` recorded about the file on disk, when this port made the record. */
function checkedIdentity(file: UploadFile): { dev: string; ino: string } | undefined {
  const { dev, ino } = file as Partial<ValidatedUpload>;
  return typeof dev === 'string' && typeof ino === 'string' ? { dev, ino } : undefined;
}

/** Read `length` bytes from the start of the open file. Returns fewer when the file is shorter. */
async function readStart(handle: FileHandle, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** What happened while a large file was read for the request body. */
interface SendProgress {
  /** The open file could not be read to the length that was checked. */
  readProblem: boolean;
  /** Every byte of the file was handed to the request. */
  complete: boolean;
}

/**
 * The request body for a file that is larger than the part already in memory. It reads from
 * the open file, never from the path, and stops at `size` bytes.
 */
function restOfFile(
  handle: FileHandle,
  start: Uint8Array,
  size: number,
  progress: SendProgress,
): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (position === 0) {
          position = start.byteLength;
          controller.enqueue(start);
          return;
        }
        const want = Math.min(CHUNK_BYTES, size - position);
        const chunk = new Uint8Array(want);
        const { bytesRead } = await handle.read(chunk, 0, want, position);
        if (bytesRead === 0) throw new Error('The file ended early.');
        position += bytesRead;
        controller.enqueue(chunk.subarray(0, bytesRead));
        if (position >= size) {
          progress.complete = true;
          controller.close();
        }
      } catch (error) {
        progress.readProblem = true;
        controller.error(error);
      }
    },
  });
}

export function createUploadsPort(root: string, options: UploadsPortOptions = {}): UploadsPort {
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const perFileMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : UPLOAD_FILE_TIMEOUT_MS;
  const secrets = (options.secrets ?? []).filter(
    (secret): secret is string => typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH,
  );
  const plainBytes = secrets.flatMap(textForms);
  // Base64 as in a Kubernetes Secret, or as a tool writes it.
  const base64Bytes = secrets.flatMap((secret) => base64Forms(Buffer.from(secret, 'utf8')));

  const holdsKey = (start: Buffer): boolean => {
    if (plainBytes.some((bytes) => start.includes(bytes))) return true;
    if (base64Bytes.some((bytes) => start.includes(bytes))) return true;
    // Only the base64 forms are looked for with the lines joined. A match there needs the whole
    // base64 text of a configured secret, which ordinary data does not hold by chance. The plain
    // forms are not, because the end of one line and the start of the next could spell a short secret.
    if (base64Bytes.length > 0 && (start.includes(LINE_FEED) || start.includes(CARRIAGE_RETURN))) {
      const joined = withoutLineBreaks(start);
      if (base64Bytes.some((bytes) => joined.includes(bytes))) return true;
    }
    // latin1 maps one byte to one character, so the pattern sees the bytes as they are. UTF-16
    // is read from the first byte and from the second, which also reads big-endian UTF-16.
    return (
      KEY_PATTERN.test(start.toString('latin1')) ||
      KEY_PATTERN.test(start.toString('utf16le')) ||
      KEY_PATTERN.test(start.subarray(1).toString('utf16le'))
    );
  };

  return {
    root,
    validate: (paths) => validateUploads(paths, root, { protectedPaths: options.protectedPaths }),
    async upload(file: UploadFile, uploadUrl: string, limits: UploadOptions = {}): Promise<void> {
      let url: URL;
      try {
        url = new URL(uploadUrl);
      } catch {
        throw new FreesoloError({
          kind: 'upstream',
          backend: 'platform',
          message: `Freesolo returned an upload address for ${file.name} that is not a URL. Nothing was uploaded.`,
        });
      }
      if (url.protocol !== 'https:') {
        throw guardrailRefusal(
          `Refused to upload ${file.name} over a connection that is not HTTPS. Nothing was uploaded.`,
          {
            refusal: 'upload_not_https',
          },
        );
      }

      const cancelled = (sending: boolean) =>
        guardrailRefusal(
          `The client cancelled this call, so ${sending ? `the upload of ${file.name} was stopped` : `${file.name} was not uploaded`}. ` +
            'The file is not attached to any job. The training job was not started.',
          { refusal: 'cancelled' },
        );
      const outOfTime = (sending: boolean) =>
        guardrailRefusal(
          (sending
            ? `Uploading ${file.name} did not finish in time, so it was stopped. `
            : `No time was left in this call to upload ${file.name}, so the upload was not started. `) +
            'The file is not attached to any job. Use smaller files or a faster connection. The training job was not started.',
          { refusal: 'upload_timeout' },
        );
      /** Milliseconds this upload may still take. Undefined when the deadline has passed or cannot be read. */
      const timeLeft = (): number | undefined => {
        if (limits.deadlineAtMs === undefined) return perFileMs;
        const left = limits.deadlineAtMs - now();
        return left > 0 ? Math.min(perFileMs, left) : undefined;
      };
      const refuseIfStopped = (): void => {
        if (limits.signal?.aborted) throw cancelled(false);
        if (timeLeft() === undefined) throw outOfTime(false);
      };
      refuseIfStopped();

      // The file was checked when the price was quoted. Check again that it is still the same file.
      const changed = () =>
        guardrailRefusal(
          `${file.requestedPath} changed after it was checked. Nothing was uploaded. Get a new quote with freesolo_quote_training_job.`,
          { refusal: 'upload_changed' },
        );
      const changedWhileSending = () =>
        guardrailRefusal(
          `${file.requestedPath} changed while it was being uploaded. The upload is not attached to any job. Get a new quote with freesolo_quote_training_job.`,
          { refusal: 'upload_changed' },
        );
      const checked = checkedIdentity(file);
      if (!checked) {
        throw guardrailRefusal(
          `${file.requestedPath} was not checked by this server before the upload. Nothing was uploaded. Get a new quote with freesolo_quote_training_job.`,
          { refusal: 'upload_not_checked' },
        );
      }

      // Resolve the path again. It must still be the same real path, inside the upload root.
      // A file that was deleted or made unreadable since the check counts as changed.
      const realRoot = await realpath(root).catch(() => undefined);
      const realNow = await realpath(file.realPath).catch(() => undefined);
      if (!realRoot || realNow !== file.realPath || !insideRoot(realRoot, realNow)) throw changed();

      // The one and only open of the file. Everything below uses this handle, not the path.
      const handle = await open(realNow, OPEN_FLAGS).catch(() => undefined);
      if (!handle) throw changed();
      try {
        const before = await handle.stat({ bigint: true });
        if (
          !before.isFile() ||
          before.nlink > 1n ||
          String(before.dev) !== checked.dev ||
          String(before.ino) !== checked.ino ||
          Number(before.size) !== file.size ||
          Number(before.mtimeMs) !== file.mtimeMs
        ) {
          throw changed();
        }
        const sameAsBefore = async (): Promise<boolean> => {
          const info = await handle.stat({ bigint: true });
          return info.size === before.size && info.mtimeNs === before.mtimeNs;
        };

        const startLength = Math.min(file.size, START_READ_BYTES);
        const start = await readStart(handle, startLength);
        if (start.byteLength !== startLength) throw changed();
        if (holdsKey(start)) {
          // The key itself is not put into the message.
          throw guardrailRefusal(
            `${file.requestedPath} contains a Freesolo API key, or text that looks like one. A key is never uploaded. ` +
              'Remove it from the file. Nothing was uploaded.',
            { refusal: 'upload_contains_key' },
          );
        }

        const whole = file.size <= start.byteLength;
        // A small file is in memory now. Make sure it was not written to while it was read.
        if (whole && !(await sameAsBefore())) throw changed();

        refuseIfStopped();
        const allowedMs = timeLeft() ?? 0;
        const timeout = AbortSignal.timeout(
          Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(allowedMs))),
        );
        const signal = limits.signal ? AbortSignal.any([limits.signal, timeout]) : timeout;

        const progress: SendProgress = { readProblem: false, complete: false };
        let response: Response;
        try {
          // No Authorization header: the signed URL is the credential, and the API key must not go to the storage host.
          response = await fetchImpl(
            url,
            whole
              ? {
                  method: 'PUT',
                  body: start,
                  headers: { 'content-type': 'application/octet-stream' },
                  redirect: 'error',
                  signal,
                }
              : {
                  method: 'PUT',
                  body: restOfFile(handle, start, file.size, progress),
                  // A stream has no length of its own. Storage hosts need one for a signed PUT.
                  headers: {
                    'content-type': 'application/octet-stream',
                    'content-length': String(file.size),
                  },
                  duplex: 'half',
                  redirect: 'error',
                  signal,
                },
          );
        } catch (cause) {
          if (limits.signal?.aborted) throw cancelled(true);
          const timedOut =
            timeout.aborted ||
            (cause instanceof Error &&
              (cause.name === 'TimeoutError' || cause.name === 'AbortError'));
          if (timedOut) throw outOfTime(true);
          // The open file could not be read to its checked length, for example because it was cut short.
          if (progress.readProblem) throw changedWhileSending();
          throw new FreesoloError({
            kind: 'network',
            message: `Uploading ${file.name} failed because of a network error. The training job was not started.`,
            mayHaveHappened: false,
          });
        }
        if (!response.ok) {
          throw new FreesoloError({
            kind: 'upstream',
            status: response.status,
            message: `Uploading ${file.name} failed with HTTP ${response.status} from the storage host. The training job was not started.`,
          });
        }
        if (!whole && !progress.complete) {
          // The host said yes before it had read the whole file, so its copy cannot be complete.
          throw new FreesoloError({
            kind: 'upstream',
            status: response.status,
            message: `Uploading ${file.name} failed: the storage host answered before the whole file was sent. The training job was not started.`,
          });
        }
        // A large file was read while it was sent. If it was written to in that time, the copy
        // on the storage host is a mix of old and new data and must not be used.
        if (!whole && !(await sameAsBefore())) throw changedWhileSending();
      } finally {
        await handle.close().catch(() => undefined);
      }
    },
  };
}
