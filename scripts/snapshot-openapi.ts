/**
 * Save both public Freesolo OpenAPI documents to docs/api/.
 * No API key is used. These two URLs are public.
 *
 *   pnpm snapshot:openapi
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SPECS = [
  { name: 'flash', url: 'https://flash.freesolo.co/openapi.json', file: 'openapi-flash.json' },
  { name: 'platform', url: 'https://api.freesolo.co/openapi.json', file: 'openapi-platform.json' },
] as const;

export const API_DOCS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'docs',
  'api',
);

/** Stable key order, so a snapshot diff shows real changes only. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

export async function fetchSpec(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('paths' in body)) {
    throw new Error(`GET ${url} did not return an OpenAPI document`);
  }
  return body as Record<string, unknown>;
}

async function main(): Promise<void> {
  await mkdir(API_DOCS_DIR, { recursive: true });
  const meta: Record<string, unknown> = { fetchedAt: new Date().toISOString() };
  for (const spec of SPECS) {
    const doc = await fetchSpec(spec.url);
    const text = `${JSON.stringify(sortKeys(doc), null, 2)}\n`;
    await writeFile(path.join(API_DOCS_DIR, spec.file), text, 'utf8');
    const info = (doc.info ?? {}) as Record<string, unknown>;
    const paths = Object.keys((doc.paths ?? {}) as Record<string, unknown>).length;
    meta[spec.name] = {
      url: spec.url,
      file: spec.file,
      version: info.version ?? null,
      paths,
      sha256: createHash('sha256').update(text).digest('hex'),
    };
    console.log(
      `${spec.name}: version ${String(info.version)}, ${paths} paths -> docs/api/${spec.file}`,
    );
  }
  await writeFile(
    path.join(API_DOCS_DIR, 'openapi-meta.json'),
    `${JSON.stringify(meta, null, 2)}\n`,
    'utf8',
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
