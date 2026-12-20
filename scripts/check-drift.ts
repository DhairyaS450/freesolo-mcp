/**
 * Weekly drift check (PRD 13).
 *
 * Fetches both public Freesolo OpenAPI documents again and compares every route this
 * project calls against the snapshot in docs/api/. No API key is used.
 *
 *   pnpm check:drift                 print a report, exit 1 when a used route changed
 *   pnpm check:drift --out FILE      also write the report as Markdown
 *   pnpm check:drift --offline       compare the snapshot with itself (for tests)
 *
 * It does not update the snapshot. Run `pnpm snapshot:openapi` for that, after reading the diff.
 */

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTES, type Route } from '../packages/core/src/client/routes.js';
import { API_DOCS_DIR, fetchSpec, SPECS, sortKeys } from './snapshot-openapi.js';

type Json = Record<string, unknown>;

export interface RouteDrift {
  route: string;
  spec: 'flash' | 'platform';
  kind: 'removed' | 'changed' | 'not_in_snapshot';
  details: string[];
}

export interface DriftReport {
  checkedAt: string;
  versions: Record<string, { snapshot: string; live: string }>;
  used: RouteDrift[];
  addedPaths: string[];
  removedPaths: string[];
}

/** `/api/training/jobs/{job_id}` and `/api/training/jobs/{id}` are the same route. */
export function pathShape(template: string): string {
  return template.replace(/\{[^}]+\}/g, '{}');
}

function asObject(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

function findOperation(spec: Json, method: string, template: string): Json | undefined {
  const wanted = pathShape(template);
  for (const [candidate, item] of Object.entries(asObject(spec.paths))) {
    if (pathShape(candidate) === wanted) {
      const operation = asObject(item)[method.toLowerCase()];
      if (operation && typeof operation === 'object') return operation as Json;
    }
  }
  return undefined;
}

/** Replace every `$ref` with the thing it points at, so a change in a shared schema shows up. */
export function resolveRefs(
  node: unknown,
  spec: Json,
  seen: ReadonlySet<string> = new Set(),
): unknown {
  if (Array.isArray(node)) return node.map((item) => resolveRefs(item, spec, seen));
  if (!node || typeof node !== 'object') return node;
  const record = node as Json;
  const ref = record.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/')) {
    if (seen.has(ref)) return { $ref: ref, recursive: true };
    let target: unknown = spec;
    for (const part of ref.slice(2).split('/'))
      target = asObject(target)[part.replace(/~1/g, '/').replace(/~0/g, '~')];
    return resolveRefs(target, spec, new Set([...seen, ref]));
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, resolveRefs(value, spec, seen)]),
  );
}

/** The parts of an operation that can break a caller. Descriptions and summaries are left out. */
export function contractOf(operation: Json, spec: Json): Json {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(
      Object.entries(node as Json)
        .filter(
          ([key]) =>
            ![
              'description',
              'summary',
              'title',
              'examples',
              'example',
              'operationId',
              'tags',
            ].includes(key),
        )
        .map(([key, value]) => [key, strip(value)]),
    );
  };
  const resolved = resolveRefs(
    {
      parameters: operation.parameters ?? [],
      requestBody: operation.requestBody ?? null,
      responses: operation.responses ?? {},
    },
    spec,
  );
  return sortKeys(strip(resolved)) as Json;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
}

function describeChange(before: Json, after: Json): string[] {
  const details: string[] = [];
  for (const part of ['parameters', 'requestBody', 'responses'] as const) {
    if (hash(before[part]) !== hash(after[part]))
      details.push(`${part} changed (${hash(before[part])} -> ${hash(after[part])})`);
  }
  const names = (contract: Json) =>
    (Array.isArray(contract.parameters) ? contract.parameters : []).map(
      (p) => `${String(asObject(p).in)}:${String(asObject(p).name)}`,
    );
  const beforeNames = new Set(names(before));
  const afterNames = new Set(names(after));
  for (const name of afterNames) if (!beforeNames.has(name)) details.push(`new parameter ${name}`);
  for (const name of beforeNames)
    if (!afterNames.has(name)) details.push(`parameter ${name} removed`);
  const beforeStatus = new Set(Object.keys(asObject(before.responses)));
  const afterStatus = new Set(Object.keys(asObject(after.responses)));
  for (const status of afterStatus)
    if (!beforeStatus.has(status)) details.push(`new response status ${status}`);
  for (const status of beforeStatus)
    if (!afterStatus.has(status)) details.push(`response status ${status} removed`);
  return details;
}

export function compareSpecs(
  name: 'flash' | 'platform',
  snapshot: Json,
  live: Json,
  routes: readonly Route[],
): { used: RouteDrift[]; addedPaths: string[]; removedPaths: string[] } {
  const used: RouteDrift[] = [];
  for (const route of routes) {
    const label = `${route.method} ${route.path}`;
    const before = findOperation(snapshot, route.method, route.path);
    const after = findOperation(live, route.method, route.path);
    if (!before) {
      used.push({
        route: label,
        spec: name,
        kind: 'not_in_snapshot',
        details: ['this route is not in the saved snapshot'],
      });
      continue;
    }
    if (!after) {
      used.push({
        route: label,
        spec: name,
        kind: 'removed',
        details: ['the live document no longer lists this route'],
      });
      continue;
    }
    const a = contractOf(before, snapshot);
    const b = contractOf(after, live);
    if (hash(a) !== hash(b))
      used.push({ route: label, spec: name, kind: 'changed', details: describeChange(a, b) });
  }
  const beforePaths = new Set(Object.keys(asObject(snapshot.paths)));
  const afterPaths = new Set(Object.keys(asObject(live.paths)));
  return {
    used,
    addedPaths: [...afterPaths].filter((p) => !beforePaths.has(p)).sort(),
    removedPaths: [...beforePaths].filter((p) => !afterPaths.has(p)).sort(),
  };
}

export function toMarkdown(report: DriftReport): string {
  const lines = ['# Freesolo API drift report', '', `Checked: ${report.checkedAt}`, ''];
  for (const [name, version] of Object.entries(report.versions)) {
    lines.push(`- ${name}: snapshot version ${version.snapshot}, live version ${version.live}`);
  }
  lines.push(
    '',
    `## Routes this project calls: ${report.used.length ? `${report.used.length} changed` : 'no change'}`,
    '',
  );
  for (const drift of report.used) {
    lines.push(`- **${drift.route}** (${drift.spec}): ${drift.kind}`);
    for (const detail of drift.details) lines.push(`  - ${detail}`);
  }
  lines.push('', `## Other paths added: ${report.addedPaths.length}`, '');
  for (const added of report.addedPaths) lines.push(`- ${added}`);
  lines.push('', `## Other paths removed: ${report.removedPaths.length}`, '');
  for (const removed of report.removedPaths) lines.push(`- ${removed}`);
  lines.push(
    '',
    'What to do: read the changed routes, update the client and the fixtures if needed, add a line to `docs/api/DRIFT.md`, then run `pnpm snapshot:openapi` to save the new snapshot.',
    '',
  );
  return lines.join('\n');
}

async function loadSnapshot(file: string): Promise<Json> {
  return JSON.parse(await readFile(path.join(API_DOCS_DIR, file), 'utf8')) as Json;
}

async function main(argv: string[]): Promise<number> {
  const offline = argv.includes('--offline');
  const outIndex = argv.indexOf('--out');
  const outFile = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  const report: DriftReport = {
    checkedAt: new Date().toISOString(),
    versions: {},
    used: [],
    addedPaths: [],
    removedPaths: [],
  };

  for (const spec of SPECS) {
    const snapshot = await loadSnapshot(spec.file);
    const live = offline ? snapshot : (sortKeys(await fetchSpec(spec.url)) as Json);
    const routes = Object.values(ROUTES).filter((route) => route.backend === spec.name);
    const result = compareSpecs(spec.name, snapshot, live, routes);
    report.versions[spec.name] = {
      snapshot: String(asObject(snapshot.info).version ?? 'unknown'),
      live: String(asObject(live.info).version ?? 'unknown'),
    };
    report.used.push(...result.used);
    report.addedPaths.push(...result.addedPaths.map((p) => `${spec.name} ${p}`));
    report.removedPaths.push(...result.removedPaths.map((p) => `${spec.name} ${p}`));
  }

  const markdown = toMarkdown(report);
  console.log(markdown);
  if (outFile) await writeFile(outFile, markdown, 'utf8');
  return report.used.length > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
