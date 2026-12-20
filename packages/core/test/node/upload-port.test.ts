/**
 * The local file port (PRD 9.8): the one place that reads the bytes of a user file and
 * sends them to a signed upload URL. Every test uses an injected fetch and a new temp
 * folder. Nothing leaves the machine.
 */

import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  appendFile,
  type FileHandle,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UploadFile, UploadsPort } from '../../src/context.js';
import { FreesoloError } from '../../src/errors.js';
import {
  createUploadsPort,
  KEY_SCAN_BYTES,
  KEY_SCAN_OVERLAP_BYTES,
  START_READ_BYTES,
  UPLOAD_FILE_TIMEOUT_MS,
} from '../../src/node/upload-port.js';
import { TEST_KEY } from '../helpers.js';

/**
 * Every call into the two file system modules is written down here, with the path it was
 * made for. The calls still reach the real modules. Each file handle that `open` returns
 * is kept, so a test can see that it was closed, and `afterOpen` lets a test act at the
 * moment the port holds the file open.
 */
const fsWatch = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; target: string }>,
  handles: [] as Array<{ fd: number }>,
  afterOpen: undefined as undefined | ((handle: unknown) => void),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const watched: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value !== 'function') continue;
    const real = value as (...args: unknown[]) => unknown;
    watched[name] = (...args: unknown[]) => {
      fsWatch.calls.push({ fn: name, target: String(args[0]) });
      return real(...args);
    };
  }
  const realOpen = actual.open as (...args: unknown[]) => Promise<{ fd: number }>;
  watched.open = async (...args: unknown[]) => {
    fsWatch.calls.push({ fn: 'open', target: String(args[0]) });
    const handle = await realOpen(...args);
    fsWatch.handles.push(handle);
    fsWatch.afterOpen?.(handle);
    return handle;
  };
  return { ...watched, default: watched };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const watched: Record<string, unknown> = { ...actual };
  // Every way the callback and sync module can open or read a file by its path.
  for (const name of [
    'openAsBlob',
    'createReadStream',
    'open',
    'openSync',
    'readFile',
    'readFileSync',
  ]) {
    const real = (actual as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
    if (typeof real !== 'function') continue;
    watched[name] = (...args: unknown[]) => {
      fsWatch.calls.push({ fn: `fs.${name}`, target: String(args[0]) });
      return real(...args);
    };
  }
  return { ...watched, default: watched };
});

/** A signed URL as a storage host would hand it out. The query string is the credential. */
const SIGNATURE = 'SIGNED-URL-TOKEN-0123456789';
const UPLOAD_URL = `https://uploads.example.test/training-uploads/org/project/uuid-train.jsonl?X-Signature=${SIGNATURE}&X-Expires=600`;

/** A second made-up key, for the tests that put a key into a file. Not a real key. */
const OTHER_KEY = 'fslo_test_0000000000000000000000000000';
/** A secret that does not look like a Freesolo key. */
const PLAIN_SECRET = 'hunter2-not-a-real-secret';

interface RecordedCall {
  url: string;
  init: RequestInit;
  headers: Headers;
  /** The bytes of the request body, read while the request is in flight. */
  bytes: Uint8Array | undefined;
}

type Reply = (call: RecordedCall) => Response | Promise<Response>;

/** Read a request body the way a storage host would: all of it, in order. */
async function bodyBytes(body: unknown): Promise<Uint8Array | undefined> {
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof Uint8Array) return Uint8Array.from(body);
  if (body instanceof ReadableStream) {
    const parts: Uint8Array[] = [];
    for await (const part of body as ReadableStream<Uint8Array>) parts.push(part);
    return new Uint8Array(Buffer.concat(parts));
  }
  return undefined;
}

function recordingFetch(reply: Reply = () => new Response(null, { status: 200 })) {
  const calls: RecordedCall[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const call: RecordedCall = {
      url: String(input),
      init,
      headers: new Headers(init.headers),
      bytes: undefined,
    };
    calls.push(call);
    call.bytes = await bodyBytes(init.body);
    return reply(call);
  };
  return { fetch: impl as typeof fetch, calls };
}

/** A storage host that never answers. The only way out is the abort signal. */
function hangingFetch() {
  const calls: RequestInit[] = [];
  const impl = ((_input: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => {
      calls.push(init);
      const signal = init.signal as AbortSignal;
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })) as typeof fetch;
  return { fetch: impl, calls };
}

/** Whether this OS and user may link a folder. A junction needs no special right on Windows. */
function canLinkFolder(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'freesolo-mcp-linkprobe-'));
  try {
    mkdirSync(path.join(dir, 'target'));
    symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'junction');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CAN_LINK_DIR = canLinkFolder();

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

// A test that needs hard links is reported as skipped where there are none, not as passed.
const CAN_HARD_LINK = canHardLink();

let base: string;
let root: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'freesolo-mcp-upload-port-')));
  root = path.join(base, 'root');
  await mkdir(root);
  fsWatch.calls.length = 0;
  fsWatch.handles.length = 0;
  fsWatch.afterOpen = undefined;
});

afterEach(async () => {
  fsWatch.afterOpen = undefined;
  await rm(base, { recursive: true, force: true });
});

/** Write a file under the root and run it through the port's own validation. */
async function validated(
  port: UploadsPort,
  name = 'train.jsonl',
  content: string | Uint8Array = '{"input": "hi", "output": "hello"}\n',
): Promise<UploadFile> {
  await writeFile(path.join(root, name), content);
  const [file] = await port.validate([name]);
  if (!file) throw new Error('Validation returned no file.');
  return file;
}

/** Bytes for a file that is larger than the part the port keeps in memory. */
function largeContent(extraBytes = 700_000): Uint8Array {
  return Uint8Array.from({ length: START_READ_BYTES + extraBytes }, (_, i) => (i * 31 + 7) % 251);
}

async function failureOf(run: () => Promise<unknown>): Promise<FreesoloError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FreesoloError) return error;
    throw error;
  }
  throw new Error('Expected the upload to fail, but it passed.');
}

/** The file system calls that were made for one path since the log was last cleared. */
function callsFor(target: string): string[] {
  return fsWatch.calls.filter((call) => call.target === target).map((call) => call.fn);
}

/** Every file the port opened must be closed again, whatever the outcome. */
function expectAllHandlesClosed(opened: number): void {
  expect(fsWatch.handles).toHaveLength(opened);
  for (const handle of fsWatch.handles) expect(handle.fd).toBe(-1);
}

describe('createUploadsPort', () => {
  it('exposes the root it was given', () => {
    const port = createUploadsPort(root, { fetch: recordingFetch().fetch });
    expect(port.root).toBe(root);
  });

  it('validates with the upload rules', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    expect(file).toMatchObject({
      requestedPath: 'train.jsonl',
      realPath: path.join(root, 'train.jsonl'),
      relativePath: 'train.jsonl',
      name: 'train.jsonl',
    });
    await writeFile(path.join(base, 'outside.jsonl'), 'x');
    await writeFile(path.join(root, 'secrets.yaml'), 'x');
    await expect(port.validate(['../outside.jsonl'])).rejects.toThrow(
      /no such file inside the upload root/,
    );
    await expect(port.validate(['secrets.yaml'])).rejects.toThrow(/never uploaded/);
    // Validation reads metadata only. It sends nothing and opens no file.
    expect(calls).toHaveLength(0);
    expect(fsWatch.handles).toHaveLength(0);
  });

  it('never validates a protected path, and validates the file next to it', async () => {
    const config = path.join(root, 'flash-data', 'config.json');
    await mkdir(path.dirname(config));
    await writeFile(config, JSON.stringify({ api_key: OTHER_KEY }));
    await writeFile(path.join(root, 'flash-data', 'train.jsonl'), 'rows');

    const open = createUploadsPort(root, { fetch: recordingFetch().fetch });
    // Without the option the name alone does not stop it. That was the finding.
    expect(await open.validate(['flash-data/config.json'])).toHaveLength(1);

    const port = createUploadsPort(root, {
      fetch: recordingFetch().fetch,
      protectedPaths: [config],
    });
    const error = await failureOf(() => port.validate(['flash-data/config.json']));
    expect(error.kind).toBe('guardrail');
    expect(error.message).toContain('reads the Freesolo API key from');
    expect(error.message).toContain('Nothing was uploaded');
    expect(error.message).not.toContain(OTHER_KEY);
    expect(await port.validate(['flash-data/train.jsonl'])).toHaveLength(1);
  });

  it('allows 150 seconds for one file unless told otherwise', () => {
    expect(UPLOAD_FILE_TIMEOUT_MS).toBe(150_000);
  });
});

describe('upload', () => {
  it('sends one PUT to the signed URL', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    await expect(port.upload(file, UPLOAD_URL)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe('PUT');
    // The whole URL, query string included, exactly as Freesolo returned it.
    expect(calls[0]?.url).toBe(UPLOAD_URL);
  });

  it('sends Content-Type application/octet-stream and no other header', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    await port.upload(await validated(port), UPLOAD_URL);
    const headers = calls[0]?.headers as Headers;
    expect(headers.get('content-type')).toBe('application/octet-stream');
    expect([...headers.keys()]).toEqual(['content-type']);
  });

  it('sends no Authorization header and no key', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch, secrets: [TEST_KEY] });
    await port.upload(await validated(port), UPLOAD_URL);
    await port.upload(await validated(port, 'big.bin', largeContent()), UPLOAD_URL);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers.get('authorization')).toBeNull();
      expect(call.headers.get('x-api-key')).toBeNull();
      const sent = `${call.url} ${JSON.stringify([...call.headers.entries()])}`;
      expect(sent).not.toContain(TEST_KEY);
      expect(sent).not.toContain('fslo_');
      expect(sent.toLowerCase()).not.toContain('bearer');
    }
  });

  it('sends the file bytes unchanged', async () => {
    // Every byte value, so any text conversion on the way would show.
    const content = Uint8Array.from({ length: 1024 }, (_, i) => i % 256);
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'weights.bin', content);
    await port.upload(file, UPLOAD_URL);
    const call = calls[0] as RecordedCall;
    // A small file is sent from memory, so the request has a length of its own.
    expect(call.init.body).toBeInstanceOf(Uint8Array);
    expect((call.init.body as Uint8Array).byteLength).toBe(1024);
    expect(Buffer.from(call.bytes ?? [])).toEqual(Buffer.from(content));
  });

  it('sends text files byte for byte, including non-ASCII text', async () => {
    const text = '{"input": "naïve café, 日本語", "output": "ok"}\r\n';
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', text);
    await port.upload(file, UPLOAD_URL);
    expect(Buffer.from(calls[0]?.bytes ?? []).toString('utf8')).toBe(text);
    expect(calls[0]?.bytes?.byteLength).toBe(file.size);
  });

  it('sends a file of exactly the in-memory size from memory', async () => {
    // The first megabyte that is scanned, and the overlap read past it.
    expect(START_READ_BYTES).toBe(KEY_SCAN_BYTES + KEY_SCAN_OVERLAP_BYTES);
    const content = Uint8Array.from({ length: START_READ_BYTES }, (_, i) => (i * 7) % 256);
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    await port.upload(await validated(port, 'edge.bin', content), UPLOAD_URL);
    expect(calls[0]?.init.body).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(calls[0]?.bytes ?? []).equals(Buffer.from(content))).toBe(true);
  });

  it('streams a large file byte for byte and states its length', async () => {
    const content = largeContent();
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'big.bin', content);
    await expect(port.upload(file, UPLOAD_URL)).resolves.toBeUndefined();
    const call = calls[0] as RecordedCall;
    expect(call.init.body).toBeInstanceOf(ReadableStream);
    // Node needs this for a stream body. Without a length a signed PUT is refused by storage hosts.
    expect((call.init as { duplex?: string }).duplex).toBe('half');
    expect([...call.headers.keys()].sort()).toEqual(['content-length', 'content-type']);
    expect(call.headers.get('content-length')).toBe(String(content.byteLength));
    expect(call.headers.get('content-type')).toBe('application/octet-stream');
    expect(call.bytes?.byteLength).toBe(content.byteLength);
    expect(Buffer.from(call.bytes ?? []).equals(Buffer.from(content))).toBe(true);
  });

  it('streams a file that is one byte over the in-memory size', async () => {
    const content = largeContent(1);
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    await port.upload(await validated(port, 'edge.bin', content), UPLOAD_URL);
    expect(calls[0]?.init.body).toBeInstanceOf(ReadableStream);
    expect(calls[0]?.headers.get('content-length')).toBe(String(START_READ_BYTES + 1));
    expect(Buffer.from(calls[0]?.bytes ?? []).equals(Buffer.from(content))).toBe(true);
  });

  it('never follows a redirect and sets a time limit', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    await port.upload(await validated(port), UPLOAD_URL);
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.init.signal?.aborted).toBe(false);
  });

  it('accepts any 2xx answer', async () => {
    for (const status of [200, 201, 204]) {
      const { fetch, calls } = recordingFetch(() => new Response(null, { status }));
      const port = createUploadsPort(root, { fetch });
      await expect(port.upload(await validated(port), UPLOAD_URL)).resolves.toBeUndefined();
      expect(calls).toHaveLength(1);
    }
  });

  it('uploads each file to its own URL', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const train = await validated(port, 'train.jsonl', 'train rows');
    const evals = await validated(port, 'eval.jsonl', 'eval rows');
    await port.upload(train, 'https://uploads.example.test/a?sig=1');
    await port.upload(evals, 'https://uploads.example.test/b?sig=2');
    expect(calls.map((call) => call.url)).toEqual([
      'https://uploads.example.test/a?sig=1',
      'https://uploads.example.test/b?sig=2',
    ]);
    expect(calls.map((call) => Buffer.from(call.bytes ?? []).toString('utf8'))).toEqual([
      'train rows',
      'eval rows',
    ]);
  });

  it('accepts a copy of the file record, as long as it still says which file was checked', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', 'rows');
    const copy = JSON.parse(JSON.stringify(file)) as UploadFile;
    await expect(port.upload(copy, UPLOAD_URL)).resolves.toBeUndefined();
    expect(Buffer.from(calls[0]?.bytes ?? []).toString('utf8')).toBe('rows');
  });
});

describe('upload opens the file once', () => {
  it('resolves the path, opens it one time and closes it, for a small file', async () => {
    const { fetch } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', 'rows');
    fsWatch.calls.length = 0;
    await port.upload(file, UPLOAD_URL);
    // No stat, read or second open by path. Everything else goes through the one handle.
    expect(callsFor(file.realPath)).toEqual(['realpath', 'open']);
    expectAllHandlesClosed(1);
  });

  it('resolves the path, opens it one time and closes it, for a large file', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'big.bin', largeContent());
    fsWatch.calls.length = 0;
    await port.upload(file, UPLOAD_URL);
    expect(calls[0]?.bytes?.byteLength).toBe(file.size);
    expect(callsFor(file.realPath)).toEqual(['realpath', 'open']);
    expectAllHandlesClosed(1);
  });

  it('closes the file on every way out', async () => {
    const outcomes: Array<{
      name: string;
      fetch: typeof fetch;
      before?: (file: UploadFile) => Promise<void>;
      secrets?: string[];
      content?: string | Uint8Array;
    }> = [
      { name: 'HTTP 500', fetch: recordingFetch(() => new Response('no', { status: 500 })).fetch },
      {
        name: 'network error',
        fetch: recordingFetch(() => {
          throw new TypeError('fetch failed');
        }).fetch,
      },
      {
        name: 'HTTP 500 for a large file',
        fetch: recordingFetch(() => new Response('no', { status: 500 })).fetch,
        content: largeContent(),
      },
      { name: 'timeout', fetch: hangingFetch().fetch },
      { name: 'timeout for a large file', fetch: hangingFetch().fetch, content: largeContent() },
      { name: 'key in the file', fetch: recordingFetch().fetch, content: `key ${OTHER_KEY}\n` },
      {
        name: 'size changed',
        fetch: recordingFetch().fetch,
        before: async (file) => {
          await appendFile(file.realPath, 'more');
          await utimes(file.realPath, new Date(file.mtimeMs), new Date(file.mtimeMs));
        },
      },
    ];
    for (const outcome of outcomes) {
      fsWatch.handles.length = 0;
      const port = createUploadsPort(root, { fetch: outcome.fetch, timeoutMs: 30 });
      const file = await validated(port, 'train.jsonl', outcome.content);
      await outcome.before?.(file);
      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error, outcome.name).toBeInstanceOf(FreesoloError);
      expect(fsWatch.handles, outcome.name).toHaveLength(1);
      expect(fsWatch.handles[0]?.fd, outcome.name).toBe(-1);
    }
  });

  it('sends the file it checked, even when another file takes its path right after the check', async () => {
    const original = 'ROWS THAT WERE CHECKED\n';
    const planted = 'ROWS THAT WERE PLANTED\n';
    expect(planted).toHaveLength(original.length);
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', original);

    // Act like a second program on this machine: the moment the port has checked the open
    // file, move that file away and put another one of the same size and time in its place.
    let swapped = false;
    fsWatch.afterOpen = (opened) => {
      const handle = opened as FileHandle;
      const realStat = handle.stat.bind(handle) as (...args: unknown[]) => Promise<unknown>;
      (handle as unknown as { stat: unknown }).stat = async (...args: unknown[]) => {
        const info = await realStat(...args);
        if (!swapped) {
          swapped = true;
          await rename(file.realPath, path.join(base, 'moved-away.jsonl'));
          await writeFile(file.realPath, planted);
          await utimes(file.realPath, new Date(file.mtimeMs), new Date(file.mtimeMs));
        }
        return info;
      };
    };
    fsWatch.calls.length = 0;

    await expect(port.upload(file, UPLOAD_URL)).resolves.toBeUndefined();
    expect(swapped).toBe(true);
    expect(Buffer.from(calls[0]?.bytes ?? []).toString('utf8')).toBe(original);
    // One open. The path was not opened again after the swap.
    expect(fsWatch.calls.filter((call) => call.fn === 'open')).toHaveLength(1);
    expect(fsWatch.calls.filter((call) => call.fn.startsWith('fs.'))).toEqual([]);
    expectAllHandlesClosed(1);
  });

  it('streams the large file it checked, even when another file takes its path while it is sent', async () => {
    const content = largeContent();
    const planted = new Uint8Array(content.byteLength).fill(0x58);
    let sent: Uint8Array | undefined;
    const port = createUploadsPort(root, {
      // The storage host reads the body only after the path points at another file.
      fetch: (async (_input: string | URL | Request, init: RequestInit = {}) => {
        await rename(path.join(root, 'big.bin'), path.join(base, 'moved-away.bin'));
        await writeFile(path.join(root, 'big.bin'), planted);
        sent = await bodyBytes(init.body);
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    const file = await validated(port, 'big.bin', content);
    await expect(port.upload(file, UPLOAD_URL)).resolves.toBeUndefined();
    expect(sent?.byteLength).toBe(content.byteLength);
    expect(Buffer.from(sent ?? []).equals(Buffer.from(content))).toBe(true);
    expectAllHandlesClosed(1);
  });
});

describe('upload refuses', () => {
  it('a URL that is not https', async () => {
    const urls = [
      'http://uploads.example.test/training-uploads/train.jsonl?sig=abc',
      'HTTP://uploads.example.test/x',
      'http://localhost:9000/x',
      'ftp://uploads.example.test/x',
      'file:///tmp/train.jsonl',
      'ws://uploads.example.test/x',
      'data:text/plain,hello',
    ];
    for (const url of urls) {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch });
      const error = await failureOf(async () => port.upload(await validated(port), url));
      expect(error.kind, url).toBe('guardrail');
      expect(error.data).toMatchObject({ refusal: 'upload_not_https' });
      expect(error.message).toContain('not HTTPS');
      expect(error.message).toContain('train.jsonl');
      expect(error.message).toContain('Nothing was uploaded');
      expect(calls, url).toHaveLength(0);
    }
    // The file was not even opened.
    expect(fsWatch.handles).toHaveLength(0);
  });

  it('an upload address that is not a URL', async () => {
    for (const url of [
      '',
      'not a url',
      '/training-uploads/train.jsonl',
      'uploads.example.test/x',
    ]) {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch });
      const error = await failureOf(async () => port.upload(await validated(port), url));
      expect(error.kind, url).toBe('upstream');
      expect(error.message).toContain('not a URL');
      expect(error.message).toContain('Nothing was uploaded');
      expect(calls).toHaveLength(0);
    }
  });

  it('a file whose size changed after validation', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    await appendFile(file.realPath, '{"input": "one more row"}\n');
    // Put the modified time back, so only the size differs.
    await utimes(file.realPath, new Date(file.mtimeMs), new Date(file.mtimeMs));
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(error.message).toContain('train.jsonl changed after it was checked');
    expect(error.message).toContain('Nothing was uploaded');
    expect(error.message).toContain('freesolo_quote_training_job');
    expect(calls).toHaveLength(0);
  });

  it('a file whose modified time changed after validation, even with the same size', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const first = new Date(1_700_000_000_000);
    await writeFile(path.join(root, 'train.jsonl'), 'first version');
    await utimes(path.join(root, 'train.jsonl'), first, first);
    const [file] = await port.validate(['train.jsonl']);
    if (!file) throw new Error('Validation returned no file.');

    // Same length, other content, one minute later.
    const later = new Date(1_700_000_060_000);
    await writeFile(file.realPath, 'other version');
    await utimes(file.realPath, later, later);

    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(error.message).toContain('changed after it was checked');
    expect(error.message).toContain('Nothing was uploaded');
    expect(calls).toHaveLength(0);
  });

  it('another file of the same size and time that took the path after validation', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', 'PUBLIC!!!!');
    // Written next to it first and then moved over it, so it is a different file on disk
    // with the same path, size and modified time.
    const planted = path.join(root, 'planted.tmp');
    await writeFile(planted, 'PLANTED!!!');
    await utimes(planted, new Date(file.mtimeMs), new Date(file.mtimeMs));
    await rename(planted, file.realPath);

    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(error.message).toContain('Nothing was uploaded');
    expect(calls).toHaveLength(0);
    expectAllHandlesClosed(1);
  });

  it.skipIf(!CAN_HARD_LINK)(
    'a hard link to a file outside the root that took the path after validation',
    async () => {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch });
      const file = await validated(port, 'train.jsonl', 'PUBLIC!!!!');
      const outsideFile = path.join(base, 'private.txt');
      await writeFile(outsideFile, 'SECRET!!!!');
      await rm(file.realPath);
      await link(outsideFile, file.realPath);
      await utimes(file.realPath, new Date(file.mtimeMs), new Date(file.mtimeMs));

      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.kind).toBe('guardrail');
      expect(error.data).toMatchObject({ refusal: 'upload_changed' });
      expect(calls).toHaveLength(0);
      expectAllHandlesClosed(1);
    },
  );

  it.skipIf(!CAN_HARD_LINK)('a file that got a second hard link after validation', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', 'rows');
    // Same file, same size and time. Only the link count tells.
    await link(file.realPath, path.join(base, 'second-name.jsonl'));
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(calls).toHaveLength(0);
    expectAllHandlesClosed(1);
  });

  it.skipIf(!CAN_LINK_DIR)(
    'a file whose folder became a link to a folder outside the root after validation',
    async () => {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch });
      await mkdir(path.join(root, 'data'));
      await writeFile(path.join(root, 'data', 'train.jsonl'), 'INSIDE!!!!');
      const [file] = await port.validate(['data/train.jsonl']);
      if (!file) throw new Error('Validation returned no file.');

      const outside = path.join(base, 'outside');
      await mkdir(outside);
      await writeFile(path.join(outside, 'train.jsonl'), 'OUTSIDE!!!');
      await utimes(
        path.join(outside, 'train.jsonl'),
        new Date(file.mtimeMs),
        new Date(file.mtimeMs),
      );
      await rename(path.join(root, 'data'), path.join(root, 'data-moved'));
      await symlink(outside, path.join(root, 'data'), 'junction');

      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.kind).toBe('guardrail');
      expect(error.data).toMatchObject({ refusal: 'upload_changed' });
      expect(calls).toHaveLength(0);
      // The path now leads outside the root, so the file there was never opened.
      expect(fsWatch.handles).toHaveLength(0);
    },
  );

  it('a file that became a folder after validation', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    await rm(file.realPath);
    await mkdir(file.realPath);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(calls).toHaveLength(0);
    for (const handle of fsWatch.handles) expect(handle.fd).toBe(-1);
  });

  // A file that is gone counts as changed.
  it('a file that was deleted after validation', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    await rm(file.realPath);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(error.message).toContain('Nothing was uploaded');
    expect(calls).toHaveLength(0);
  });

  it('a file record that was edited to match nothing on disk', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    const record = file as UploadFile & { dev: string; ino: string };
    for (const forged of [
      { ...file, size: file.size + 1 },
      { ...file, mtimeMs: file.mtimeMs + 1000 },
      { ...record, ino: String(BigInt(record.ino) + 1n) },
      { ...record, dev: String(BigInt(record.dev) + 1n) },
    ]) {
      const error = await failureOf(() => port.upload(forged, UPLOAD_URL));
      expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    }
    expect(calls).toHaveLength(0);
  });

  it('a file record that points outside the root', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', 'rows');
    // A real file with a true record, but not under this port's root.
    const outsideFile = path.join(base, 'outside.jsonl');
    await rename(file.realPath, outsideFile);
    const forged = { ...file, realPath: outsideFile };
    const error = await failureOf(() => port.upload(forged, UPLOAD_URL));
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(calls).toHaveLength(0);
    expect(fsWatch.handles).toHaveLength(0);
  });

  it('a file record that does not say which file was checked', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    const bare: UploadFile = {
      requestedPath: file.requestedPath,
      realPath: file.realPath,
      relativePath: file.relativePath,
      name: file.name,
      size: file.size,
      mtimeMs: file.mtimeMs,
    };
    const error = await failureOf(() => port.upload(bare, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_not_checked' });
    expect(error.message).toContain('was not checked by this server');
    expect(error.message).toContain('Nothing was uploaded');
    expect(calls).toHaveLength(0);
    expect(fsWatch.handles).toHaveLength(0);
  });

  it('a large file that was written to while it was sent', async () => {
    const content = largeContent();
    const { fetch, calls } = recordingFetch(async () => {
      // The storage host has all the bytes. Now the file on disk is no longer what was sent.
      await appendFile(path.join(root, 'big.bin'), 'one more row\n');
      return new Response(null, { status: 200 });
    });
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'big.bin', content);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(error.message).toContain('big.bin changed while it was being uploaded');
    expect(error.message).toContain('not attached to any job');
    expect(error.message).toContain('freesolo_quote_training_job');
    expect(calls).toHaveLength(1);
    expectAllHandlesClosed(1);
  });

  it('a large file that got shorter while it was sent', async () => {
    const content = largeContent();
    const port = createUploadsPort(root, {
      fetch: (async (_input: string | URL | Request, init: RequestInit = {}) => {
        await truncate(path.join(root, 'big.bin'), START_READ_BYTES + 10);
        // Reading the body now runs into the new end of the file.
        await bodyBytes(init.body);
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    const file = await validated(port, 'big.bin', content);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_changed' });
    expect(error.message).toContain('big.bin changed while it was being uploaded');
    expect(error.message).toContain('not attached to any job');
    expectAllHandlesClosed(1);
  });
});

describe('upload refuses a file with a key in it', () => {
  /** The whole refusal as a caller could see it. */
  const shown = (error: FreesoloError): string =>
    `${error.message} ${JSON.stringify(error.data ?? {})} ${String(error.cause ?? '')}`;

  it('a file that contains one of the secrets, without printing it', async () => {
    for (const secret of [TEST_KEY, PLAIN_SECRET]) {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch, secrets: [secret] });
      const file = await validated(port, 'train.jsonl', `{"input": "hi"}\n{"note": "${secret}"}\n`);
      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.kind, secret).toBe('guardrail');
      expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
      expect(error.message).toContain('train.jsonl');
      expect(error.message).toContain('Nothing was uploaded');
      expect(shown(error)).not.toContain(secret);
      expect(shown(error)).not.toContain(secret.slice(5, 20));
      // Nothing left the machine.
      expect(calls).toHaveLength(0);
      expectAllHandlesClosed(1);
      fsWatch.handles.length = 0;
    }
  });

  it('a file with anything shaped like a Freesolo key, even with no secrets configured', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'config.json', JSON.stringify({ api_key: OTHER_KEY }));
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
    expect(shown(error)).not.toContain(OTHER_KEY);
    expect(shown(error)).not.toContain('fslo_');
    expect(calls).toHaveLength(0);
  });

  it('a key in a file saved as UTF-16', async () => {
    // Windows PowerShell 5 writes this encoding when output is sent to a file.
    for (const options of [{ secrets: [PLAIN_SECRET] }, {}]) {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch, ...options });
      const text = `\ufeffnotes\r\n${PLAIN_SECRET}\r\n${OTHER_KEY}\r\n`;
      const file = await validated(port, 'notes.txt', Buffer.from(text, 'utf16le'));
      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
      expect(calls).toHaveLength(0);
    }
  });

  it('a key near the end of the first megabyte of a large file', async () => {
    const content = Buffer.from(largeContent());
    content.write(OTHER_KEY, KEY_SCAN_BYTES - OTHER_KEY.length - 3, 'latin1');
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'big.bin', content);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
    expect(calls).toHaveLength(0);
    expectAllHandlesClosed(1);
  });

  it('a key that starts in the first megabyte and ends after it', async () => {
    const at = KEY_SCAN_BYTES - 12;
    const cases: Array<{ name: string; size: number; key: string; secrets?: string[] }> = [
      // 1 MiB and 100 bytes: small enough to be sent from memory.
      { name: 'caller key, file sent from memory', size: KEY_SCAN_BYTES + 100, key: TEST_KEY },
      { name: 'other key, file sent from memory', size: KEY_SCAN_BYTES + 100, key: OTHER_KEY },
      { name: 'caller key, file streamed', size: KEY_SCAN_BYTES + 700_000, key: TEST_KEY },
      { name: 'other key, file streamed', size: KEY_SCAN_BYTES + 700_000, key: OTHER_KEY },
    ];
    for (const { name, size, key } of cases) {
      const content = Buffer.alloc(size, 0x61);
      content.write(key, at, 'latin1');
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, {
        fetch,
        secrets: key === TEST_KEY ? [TEST_KEY] : [],
      });
      const file = await validated(port, 'train.jsonl', content);
      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.data, name).toMatchObject({ refusal: 'upload_contains_key' });
      expect(error.message, name).not.toContain('fslo_');
      expect(calls, name).toHaveLength(0);
    }
  });

  it('a UTF-16 key that starts in the first megabyte and ends after it', async () => {
    // The UTF-16 form of the key is twice as long, so more of it is past the mark.
    const content = Buffer.alloc(KEY_SCAN_BYTES + 700_000, 0);
    content.write(OTHER_KEY, KEY_SCAN_BYTES - 12, 'utf16le');
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'notes.txt', content);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
    expect(calls).toHaveLength(0);
  });

  it('a key in UTF-16 that starts at an odd byte, or in big-endian order', async () => {
    const bigEndian = (text: string): Buffer => Buffer.from(text, 'utf16le').swap16();
    const files: Array<[string, Buffer]> = [
      // A one byte header puts the UTF-16 text at an odd position.
      ['odd.bin', Buffer.concat([Buffer.from([0x07]), Buffer.from(`k=${OTHER_KEY}\n`, 'utf16le')])],
      ['be.txt', bigEndian(`\ufeffnotes\nk=${OTHER_KEY}`)],
      ['be-odd.bin', Buffer.concat([Buffer.from([0x07]), bigEndian(`k=${OTHER_KEY}\n`)])],
    ];
    for (const [name, content] of files) {
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch });
      const file = await validated(port, name, content);
      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.data, name).toMatchObject({ refusal: 'upload_contains_key' });
      expect(calls, name).toHaveLength(0);
    }
    // The caller's secret in big-endian UTF-16 at the very end of the file, with no key shape
    // to give it away. Earlier in the file the little-endian bytes would match one byte later.
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch, secrets: [PLAIN_SECRET] });
    const file = await validated(port, 'plain-be.txt', bigEndian(`x ${PLAIN_SECRET}`));
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
    expect(calls).toHaveLength(0);
  });

  it("the caller's key in base64, at any position and in either alphabet", async () => {
    // A Kubernetes Secret holds its values in base64.
    const manifest = [
      'apiVersion: v1',
      'kind: Secret',
      'data:',
      `  FREESOLO_API_KEY: ${Buffer.from(TEST_KEY).toString('base64')}`,
      '',
    ].join('\n');
    const cases: Array<{ secret: string; text: string }> = [{ secret: TEST_KEY, text: manifest }];
    // This secret has base64 text with "+" and "/", so the URL alphabet differs from the standard one.
    const symbols = 'not-a-key???>>>secret-value';
    for (const secret of [TEST_KEY, symbols]) {
      // Bytes in front of the secret move it to each of the three positions in a base64 group.
      for (const before of ['', 'a', 'ab']) {
        const encoded = Buffer.from(`${before}${secret}"}`).toString('base64');
        const urlSafe = encoded.replaceAll('+', '-').replaceAll('/', '_');
        if (secret === symbols) expect(urlSafe).not.toBe(encoded);
        cases.push({ secret, text: `{"blob": "${encoded}"}\n` });
        cases.push({ secret, text: `{"blob": "${urlSafe}"}\n` });
      }
    }
    for (const [index, { secret, text }] of cases.entries()) {
      // Nothing here has the key shape, so only the configured secret can find it.
      expect(text).not.toContain('fslo_');
      expect(text).not.toContain(secret);
      const { fetch, calls } = recordingFetch();
      const port = createUploadsPort(root, { fetch, secrets: [secret] });
      const file = await validated(port, `blob-${index}.jsonl`, text);
      const error = await failureOf(() => port.upload(file, UPLOAD_URL));
      expect(error.data, text).toMatchObject({ refusal: 'upload_contains_key' });
      expect(calls, text).toHaveLength(0);
    }
  });

  it("the caller's key in base64 that is wrapped into lines", async () => {
    // `base64` and MIME wrap at 76 characters, `openssl base64` at 64. A line break inside the
    // characters that carry the key splits them, so the scan also looks with the lines joined.
    const label = 'FREESOLO_API_KEY=';
    let index = 0;
    let split = 0;
    for (const width of [76, 64]) {
      for (const eol of ['\n', '\r\n']) {
        for (let at = 0; at < 60; at += 1) {
          const keyAt = at + label.length;
          const encoded = Buffer.from(`${'#'.repeat(at)}${label}${TEST_KEY}\n`).toString('base64');
          const text = `${(encoded.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(eol)}${eol}`;
          // The characters that carry the key run from its first group of 4 to its last.
          const first = Math.floor(keyAt / 3) * 4;
          const last = Math.ceil((keyAt + TEST_KEY.length) / 3) * 4 - 1;
          if (Math.floor(first / width) !== Math.floor(last / width)) split += 1;
          expect(text).not.toContain('fslo_');

          const { fetch, calls } = recordingFetch();
          const port = createUploadsPort(root, { fetch, secrets: [TEST_KEY] });
          const file = await validated(port, `wrapped-${index}.b64`, text);
          index += 1;
          const name = `width ${width}, ${JSON.stringify(eol)}, ${at} bytes before`;
          const error = await failureOf(() => port.upload(file, UPLOAD_URL));
          expect(error.data, name).toMatchObject({ refusal: 'upload_contains_key' });
          expect(shown(error), name).not.toContain(TEST_KEY);
          expect(calls, name).toHaveLength(0);
        }
      }
    }
    // Most cases put a line break inside the key's characters. Those are the ones this is about.
    expect(split).toBeGreaterThan(index / 2);
  });

  it("the caller's key in wrapped base64 that starts in the first megabyte and ends after it", async () => {
    const encoded = Buffer.from(`FREESOLO_API_KEY=${TEST_KEY}\n`).toString('base64');
    const text = `${(encoded.match(/.{1,20}/g) ?? []).join('\r\n')}\r\n`;
    const content = Buffer.alloc(KEY_SCAN_BYTES + 700_000, 0x41);
    content.write(text, KEY_SCAN_BYTES - 30, 'latin1');
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch, secrets: [TEST_KEY] });
    const file = await validated(port, 'big.b64', content);
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
    expect(calls).toHaveLength(0);
    expectAllHandlesClosed(1);
  });

  it('nothing when the file holds base64 of other text', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch, secrets: [TEST_KEY] });
    // Base64 of the first part of the key alone, and of a string that differs in one character.
    const text = [
      Buffer.from(TEST_KEY.slice(0, 10)).toString('base64'),
      Buffer.from(`${TEST_KEY.slice(0, -1)}Q`).toString('base64'),
    ].join('\n');
    await expect(
      port.upload(await validated(port, 'blobs.txt', text), UPLOAD_URL),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('nothing in random data, or in random base64 that is wrapped into lines', async () => {
    // xorshift32 with a fixed seed, so every run sees the same data.
    let state = 0x2545f491;
    const random = (length: number): Buffer => {
      const bytes = Buffer.alloc(length);
      for (let i = 0; i < length; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        bytes[i] = state & 0xff;
      }
      return bytes;
    };
    const wrap = (encoded: string, width: number, eol: string): string =>
      `${(encoded.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(eol)}${eol}`;
    // The key with one character in the middle changed, so the base64 of the whole key is never there.
    const near = `${TEST_KEY.slice(0, 18)}X${TEST_KEY.slice(19)}`;
    expect(near).not.toBe(TEST_KEY);

    const files: Array<[string, Buffer | string]> = [
      // Random bytes hold a line feed or a carriage return about every 128 bytes.
      ['random-0.bin', random(START_READ_BYTES)],
      ['random-1.bin', random(START_READ_BYTES)],
      ['random-76.b64', wrap(random(780_000).toString('base64'), 76, '\r\n')],
      ['random-64.b64', wrap(random(780_000).toString('base64'), 64, '\n')],
      ['random-url.b64', wrap(random(780_000).toString('base64url'), 76, '\n')],
    ];
    for (const at of [0, 1, 2, 7, 20, 33, 50]) {
      const encoded = Buffer.from(`${'#'.repeat(at)}FREESOLO_API_KEY=${near}\n`).toString('base64');
      files.push([`near-${at}.b64`, wrap(encoded, 76, '\n')]);
    }
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch, secrets: [TEST_KEY, PLAIN_SECRET] });
    for (const [name, content] of files) {
      await expect(
        port.upload(await validated(port, name, content), UPLOAD_URL),
        name,
      ).resolves.toBeUndefined();
    }
    expect(calls).toHaveLength(files.length);
  });

  it('the Flash CLI config when it is only reachable by its content', async () => {
    // The path is not protected here, so the content check is the last line.
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch, secrets: [TEST_KEY] });
    await mkdir(path.join(root, 'flash-data'));
    await writeFile(
      path.join(root, 'flash-data', 'config.json'),
      JSON.stringify({ api_key: TEST_KEY, api_url: 'https://flash.example.test' }),
    );
    const [file] = await port.validate(['flash-data/config.json']);
    if (!file) throw new Error('Validation returned no file.');
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.data).toMatchObject({ refusal: 'upload_contains_key' });
    expect(shown(error)).not.toContain(TEST_KEY);
    expect(calls).toHaveLength(0);
  });

  it('nothing when the file only has text that is close to a key', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, {
      fetch,
      // Entries that are not set, and entries too short to tell apart from data, are skipped.
      secrets: [TEST_KEY, undefined, null, '', 'abc'],
    });
    const text = [
      'fslo_ is the start of a Freesolo key.',
      'fslo_short is too short to be one.',
      'An abc is not a secret. Neither is the word key.',
      TEST_KEY.slice(0, 12),
    ].join('\n');
    await expect(
      port.upload(await validated(port, 'notes.txt', text), UPLOAD_URL),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe('upload time limits', () => {
  const expectOutOfTime = (error: FreesoloError, started: boolean): void => {
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'upload_timeout' });
    expect(error.message).toContain('train.jsonl');
    expect(error.message).toContain(
      started ? 'did not finish in time' : 'the upload was not started',
    );
    expect(error.message).toContain('The file is not attached to any job');
    expect(error.message).toContain('The training job was not started');
  };

  it('gives up after the configured time limit', async () => {
    const { fetch, calls } = hangingFetch();
    const port = createUploadsPort(root, { fetch, timeoutMs: 25 });
    const error = await failureOf(async () => port.upload(await validated(port), UPLOAD_URL));
    expectOutOfTime(error, true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(true);
    expectAllHandlesClosed(1);
  });

  // These tests use a clock that stands still, so "40 ms are left" stays true however long
  // the checks before the request take on a busy machine.
  const frozen = () => 5_000_000;

  it('gives up at the deadline when that comes before the limit for one file', async () => {
    const { fetch, calls } = hangingFetch();
    // The limit for one file is the default of 150 seconds. Only the deadline can end this in time.
    const port = createUploadsPort(root, { fetch, now: frozen });
    const file = await validated(port);
    const startedAt = Date.now();
    const error = await failureOf(() =>
      port.upload(file, UPLOAD_URL, { deadlineAtMs: frozen() + 40 }),
    );
    expectOutOfTime(error, true);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(true);
  });

  it('gives up at the limit for one file when that comes before the deadline', async () => {
    const { fetch, calls } = hangingFetch();
    const port = createUploadsPort(root, { fetch, now: frozen, timeoutMs: 40 });
    const file = await validated(port);
    const startedAt = Date.now();
    const error = await failureOf(() =>
      port.upload(file, UPLOAD_URL, { deadlineAtMs: frozen() + 600_000 }),
    );
    expectOutOfTime(error, true);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(calls).toHaveLength(1);
  });

  it('gives up on a large file that is still being sent at the deadline', async () => {
    const { fetch, calls } = hangingFetch();
    const port = createUploadsPort(root, { fetch, now: frozen });
    const file = await validated(port, 'train.jsonl', largeContent());
    const error = await failureOf(() =>
      port.upload(file, UPLOAD_URL, { deadlineAtMs: frozen() + 40 }),
    );
    expectOutOfTime(error, true);
    expect(calls).toHaveLength(1);
    expectAllHandlesClosed(1);
  });

  it('uses the real clock when no clock is given', async () => {
    const { fetch, calls } = hangingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    const startedAt = Date.now();
    const error = await failureOf(() =>
      port.upload(file, UPLOAD_URL, { deadlineAtMs: Date.now() + 500 }),
    );
    // On a very slow machine the half second can be over before the request starts.
    // Either way the call ends because of the deadline, long before the 150 second limit.
    expect(error.data).toMatchObject({ refusal: 'upload_timeout' });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(calls.length).toBeLessThanOrEqual(1);
  });

  it('does not start when the deadline has passed', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    fsWatch.calls.length = 0;
    for (const deadlineAtMs of [Date.now() - 1, Date.now() - 60_000, 0, Number.NaN]) {
      const error = await failureOf(() => port.upload(file, UPLOAD_URL, { deadlineAtMs }));
      expectOutOfTime(error, false);
    }
    // No request, and the file was not opened or even looked at.
    expect(calls).toHaveLength(0);
    expect(callsFor(file.realPath)).toEqual([]);
    expect(fsWatch.handles).toHaveLength(0);
  });

  it('reads the deadline against its own clock', async () => {
    // A clock that stands still far in the past. Only the port's `now` option can explain the results.
    const now = () => 1_000_000;
    const passed = recordingFetch();
    const stopped = createUploadsPort(root, { fetch: passed.fetch, now });
    const file = await validated(stopped);
    for (const deadlineAtMs of [1_000_000, 999_999]) {
      expectOutOfTime(
        await failureOf(() => stopped.upload(file, UPLOAD_URL, { deadlineAtMs })),
        false,
      );
    }
    expect(passed.calls).toHaveLength(0);

    // 40 ms are left on that clock, so the request starts and is stopped soon after.
    const hanging = hangingFetch();
    const running = createUploadsPort(root, { fetch: hanging.fetch, now, timeoutMs: 60_000 });
    const startedAt = Date.now();
    const error = await failureOf(() =>
      running.upload(file, UPLOAD_URL, { deadlineAtMs: 1_000_040 }),
    );
    expectOutOfTime(error, true);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(hanging.calls).toHaveLength(1);

    // With time left on that clock and a host that answers, the upload goes through.
    const answered = recordingFetch();
    const fine = createUploadsPort(root, { fetch: answered.fetch, now });
    await expect(
      fine.upload(file, UPLOAD_URL, { deadlineAtMs: 1_060_000 }),
    ).resolves.toBeUndefined();
    expect(answered.calls).toHaveLength(1);
  });

  it('treats a timeout raised by fetch itself the same way', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      const { fetch, calls } = recordingFetch(() => {
        throw new DOMException('The operation was aborted', name);
      });
      const port = createUploadsPort(root, { fetch });
      const error = await failureOf(async () => port.upload(await validated(port), UPLOAD_URL));
      expectOutOfTime(error, true);
      // One attempt. An upload is never retried.
      expect(calls).toHaveLength(1);
    }
  });
});

describe('upload and a cancelled call', () => {
  const expectCancelled = (error: FreesoloError, started: boolean): void => {
    expect(error.kind).toBe('guardrail');
    expect(error.data).toMatchObject({ refusal: 'cancelled' });
    expect(error.message).toContain('The client cancelled this call');
    expect(error.message).toContain(
      started ? 'the upload of train.jsonl was stopped' : 'train.jsonl was not uploaded',
    );
    expect(error.message).toContain('The file is not attached to any job');
    expect(error.message).toContain('The training job was not started');
  };

  it('does not start when the call was cancelled before', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    fsWatch.calls.length = 0;
    const controller = new AbortController();
    controller.abort();
    const error = await failureOf(() =>
      port.upload(file, UPLOAD_URL, { signal: controller.signal }),
    );
    expectCancelled(error, false);
    expect(calls).toHaveLength(0);
    expect(callsFor(file.realPath)).toEqual([]);
    expect(fsWatch.handles).toHaveLength(0);
  });

  it('stops a request that is in flight when the call is cancelled', async () => {
    const { fetch, calls } = hangingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = failureOf(() => port.upload(file, UPLOAD_URL, { signal: controller.signal }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.signal?.aborted).toBe(false);
    controller.abort();
    const error = await pending;
    expectCancelled(error, true);
    // Stopped by the cancel, long before the 150 second limit.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(calls[0]?.signal?.aborted).toBe(true);
    expectAllHandlesClosed(1);
  });

  it('stops a large upload that is in flight when the call is cancelled', async () => {
    const { fetch, calls } = hangingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', largeContent());
    const controller = new AbortController();
    const pending = failureOf(() =>
      port.upload(file, UPLOAD_URL, {
        signal: controller.signal,
        deadlineAtMs: Date.now() + 600_000,
      }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort();
    expectCancelled(await pending, true);
    expectAllHandlesClosed(1);
  });

  it('says cancelled, not out of time, when both are true', async () => {
    const { fetch } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    const controller = new AbortController();
    controller.abort();
    const error = await failureOf(() =>
      port.upload(file, UPLOAD_URL, { signal: controller.signal, deadlineAtMs: Date.now() - 1 }),
    );
    expectCancelled(error, false);
  });

  it('uploads normally with a signal that is never aborted and a deadline that is far away', async () => {
    const { fetch, calls } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port, 'train.jsonl', 'rows');
    const controller = new AbortController();
    await expect(
      port.upload(file, UPLOAD_URL, {
        signal: controller.signal,
        deadlineAtMs: Date.now() + 600_000,
      }),
    ).resolves.toBeUndefined();
    expect(Buffer.from(calls[0]?.bytes ?? []).toString('utf8')).toBe('rows');
    expect(calls[0]?.init.signal?.aborted).toBe(false);
  });
});

describe('upload failures', () => {
  it('maps a non-2xx answer to a clear error that says the job was not started', async () => {
    for (const status of [400, 403, 404, 413, 500, 503]) {
      const { fetch, calls } = recordingFetch(
        () => new Response('<Error><Code>AccessDenied</Code></Error>', { status }),
      );
      const port = createUploadsPort(root, { fetch });
      const error = await failureOf(async () => port.upload(await validated(port), UPLOAD_URL));
      expect(error.kind, String(status)).toBe('upstream');
      expect(error.status).toBe(status);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).toContain('train.jsonl');
      expect(error.message).toContain('The training job was not started');
      // One attempt. An upload is never retried.
      expect(calls).toHaveLength(1);
    }
  });

  it('treats a yes that comes before the whole large file was read as a failure', async () => {
    // A host that answers 200 without reading the body cannot hold the whole file.
    const port = createUploadsPort(root, {
      fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
    });
    const file = await validated(port, 'train.jsonl', largeContent());
    const error = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(error.kind).toBe('upstream');
    expect(error.message).toContain('answered before the whole file was sent');
    expect(error.message).toContain('The training job was not started');
    expectAllHandlesClosed(1);
  });

  it('treats a redirect answer as a failure', async () => {
    const { fetch } = recordingFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example.test/' },
        }),
    );
    const port = createUploadsPort(root, { fetch });
    const error = await failureOf(async () => port.upload(await validated(port), UPLOAD_URL));
    expect(error.kind).toBe('upstream');
    expect(error.message).toContain('The training job was not started');
  });

  it('maps a network error to a clear error that says the job was not started', async () => {
    for (const content of ['rows', largeContent()]) {
      const { fetch, calls } = recordingFetch(() => {
        throw new TypeError('fetch failed');
      });
      const port = createUploadsPort(root, { fetch });
      const error = await failureOf(async () =>
        port.upload(await validated(port, 'train.jsonl', content), UPLOAD_URL),
      );
      expect(error.kind).toBe('network');
      expect(error.message).toContain('network error');
      expect(error.message).toContain('train.jsonl');
      expect(error.message).toContain('The training job was not started');
      expect(error.mayHaveHappened).toBe(false);
      expect(calls).toHaveLength(1);
    }
  });

  it('never puts the signed URL in an error', async () => {
    const leaky = [
      recordingFetch(() => new Response(`denied for ${UPLOAD_URL}`, { status: 403 })),
      recordingFetch(() => {
        throw new TypeError(`fetch failed: connect ECONNREFUSED ${UPLOAD_URL}`);
      }),
      recordingFetch(() => {
        throw new DOMException(`timeout while sending to ${UPLOAD_URL}`, 'TimeoutError');
      }),
      hangingFetch(),
    ];
    for (const { fetch } of leaky) {
      const port = createUploadsPort(root, { fetch, timeoutMs: 25 });
      const error = await failureOf(async () => port.upload(await validated(port), UPLOAD_URL));
      const text = `${error.message} ${JSON.stringify(error.data ?? {})} ${String(error.cause ?? '')}`;
      expect(text).not.toContain(SIGNATURE);
      expect(text).not.toContain('uploads.example.test');
    }
  });

  it('never puts the signed URL in a refusal either', async () => {
    const { fetch } = recordingFetch();
    const port = createUploadsPort(root, { fetch });
    const file = await validated(port);
    const insecure = `http://uploads.example.test/x?X-Signature=${SIGNATURE}`;
    const notHttps = await failureOf(() => port.upload(file, insecure));
    expect(notHttps.message).not.toContain(SIGNATURE);
    const late = await failureOf(() => port.upload(file, UPLOAD_URL, { deadlineAtMs: 0 }));
    expect(late.message).not.toContain(SIGNATURE);
    await appendFile(file.realPath, 'more');
    const changed = await failureOf(() => port.upload(file, UPLOAD_URL));
    expect(changed.message).not.toContain(SIGNATURE);
  });
});
