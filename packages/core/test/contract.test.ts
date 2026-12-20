/**
 * Contract tests (PRD 13). What the clients really send is checked against the OpenAPI
 * documents saved in docs/api. Nothing here reaches a real host: requests go to a fake
 * fetch and are then compared with the snapshot.
 *
 * The JSON Schema checker below covers only the keywords the two documents use in request
 * schemas. It throws on a keyword it does not know, so a new snapshot cannot pass by accident.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { StartJobParams } from '../src/client/platform.js';
import { ROUTES, type Route } from '../src/client/routes.js';
import type { ToolContext } from '../src/context.js';
import { authorizePaidStart, type PaidStartAuthorization } from '../src/guardrails/paid.js';
import {
  DEFAULT_BASE_MODEL,
  DEFAULT_INCLUDE_TRACES,
  DEFAULT_RESEARCHER_MODEL,
  DEFAULT_THINKING,
} from '../src/tools/jobs-write.js';
import {
  fixtureBody,
  JOB_ID,
  type MockCall,
  type MockHandler,
  makeContext,
  NOW,
  PROJECT_ID,
  TASK_ID,
} from './helpers.js';

// ---------------------------------------------------------------------------
// The snapshots
// ---------------------------------------------------------------------------

type JsonSchema = Record<string, unknown>;

interface SpecParameter {
  in: string;
  name: string;
  required?: boolean;
  schema?: JsonSchema;
}

interface SpecOperation {
  parameters?: SpecParameter[];
  requestBody?: { required?: boolean; content?: Record<string, { schema?: JsonSchema }> };
}

interface SpecDocument {
  openapi: string;
  paths: Record<string, Record<string, SpecOperation>>;
  components?: { schemas?: Record<string, JsonSchema> };
}

function loadSpec(file: string): SpecDocument {
  const location = fileURLToPath(new URL(`../../../docs/api/${file}`, import.meta.url));
  return JSON.parse(readFileSync(location, 'utf8')) as SpecDocument;
}

const SPECS = {
  platform: loadSpec('openapi-platform.json'),
  flash: loadSpec('openapi-flash.json'),
} as const;

type SpecName = keyof typeof SPECS;

/** `/api/x/{job_id}/y` and `/api/x/{id}/y` have the same shape. Parameter names may differ. */
function shapeOf(template: string): string {
  return template.replace(/\{[^}]+\}/g, '{}');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Find the operation in a snapshot that a real request path and method belong to. */
function findOperation(
  spec: SpecDocument,
  method: string,
  pathname: string,
): { template: string; operation: SpecOperation } | undefined {
  const verb = method.toLowerCase();
  const exact = spec.paths[pathname]?.[verb];
  if (exact) return { template: pathname, operation: exact };
  for (const [template, item] of Object.entries(spec.paths)) {
    const pattern = new RegExp(
      `^${template
        .split(/\{[^}]+\}/)
        .map(escapeRegExp)
        .join('[^/]+')}$`,
    );
    const operation = item[verb];
    if (operation && pattern.test(pathname)) return { template, operation };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// A small JSON Schema checker
// ---------------------------------------------------------------------------

/** Keywords that describe a schema but do not constrain a value. */
const ANNOTATIONS = new Set(['title', 'description', 'default', 'format', 'examples']);

/** Keywords that `checkSchema` enforces. Keep in step with its switch. */
const CHECKED_KEYWORDS = new Set([
  '$ref',
  'type',
  'const',
  'enum',
  'anyOf',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'items',
  'maxItems',
  'minItems',
  'required',
  'properties',
  'additionalProperties',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every keyword in a schema, at any depth, that `checkSchema` neither enforces nor may
 * ignore. `checkSchema` only reaches the parts of a schema that the value has, so this walk
 * is what proves a whole schema is understood.
 */
function unsupportedKeywords(schema: unknown, root: unknown, seen = new Set<unknown>()): string[] {
  if (!isRecord(schema) || seen.has(schema)) return [];
  seen.add(schema);
  const found: string[] = [];
  for (const [keyword, rule] of Object.entries(schema)) {
    if (!CHECKED_KEYWORDS.has(keyword) && !ANNOTATIONS.has(keyword)) found.push(keyword);
    if (keyword === '$ref') {
      found.push(...unsupportedKeywords(resolveRef(root, rule), root, seen));
    } else if (keyword === 'properties' && isRecord(rule)) {
      for (const child of Object.values(rule)) {
        found.push(...unsupportedKeywords(child, root, seen));
      }
    } else if (keyword === 'items' || keyword === 'additionalProperties') {
      found.push(...unsupportedKeywords(rule, root, seen));
    } else if (keyword === 'anyOf' && Array.isArray(rule)) {
      for (const branch of rule) found.push(...unsupportedKeywords(branch, root, seen));
    }
  }
  return found;
}

function resolveRef(root: unknown, ref: unknown): JsonSchema {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new Error(`Unsupported $ref: ${String(ref)}`);
  }
  let node: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    node = isRecord(node) ? node[key] : undefined;
  }
  if (!isRecord(node)) throw new Error(`$ref does not point at a schema: ${ref}`);
  return node;
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isRecord(value);
    default:
      throw new Error(`Unsupported schema type: ${String(type)}`);
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function show(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 60 ? `${text.slice(0, 60)}...` : text;
}

/**
 * Check `value` against `schema`. Returns a list of problems, empty when the value is valid.
 * `root` is the whole document, used to follow `$ref`.
 */
function checkSchema(schema: unknown, value: unknown, root: unknown, at = '$'): string[] {
  if (schema === true) return [];
  if (schema === false) return [`${at}: no value is allowed here`];
  if (!isRecord(schema)) throw new Error(`The schema at ${at} is not an object.`);

  const problems: string[] = [];
  for (const [keyword, rule] of Object.entries(schema)) {
    switch (keyword) {
      case '$ref':
        problems.push(...checkSchema(resolveRef(root, rule), value, root, at));
        break;
      case 'type': {
        const types = Array.isArray(rule) ? rule : [rule];
        if (!types.some((type) => matchesType(type, value))) {
          problems.push(`${at}: expected ${types.join(' or ')}, got ${show(value)}`);
        }
        break;
      }
      case 'const':
        if (!sameJson(value, rule))
          problems.push(`${at}: must be ${show(rule)}, got ${show(value)}`);
        break;
      case 'enum':
        if (!Array.isArray(rule)) throw new Error(`enum at ${at} is not a list.`);
        if (!rule.some((option) => sameJson(option, value))) {
          problems.push(`${at}: must be one of ${show(rule)}, got ${show(value)}`);
        }
        break;
      case 'anyOf': {
        if (!Array.isArray(rule)) throw new Error(`anyOf at ${at} is not a list.`);
        const branches = rule.map((branch) => checkSchema(branch, value, root, at));
        if (!branches.some((branch) => branch.length === 0)) {
          problems.push(
            `${at}: fits none of the allowed forms (${branches.map((b) => b[0]).join(' | ')})`,
          );
        }
        break;
      }
      case 'minLength':
        if (typeof value === 'string' && [...value].length < Number(rule)) {
          problems.push(`${at}: shorter than ${String(rule)} characters`);
        }
        break;
      case 'maxLength':
        if (typeof value === 'string' && [...value].length > Number(rule)) {
          problems.push(`${at}: longer than ${String(rule)} characters`);
        }
        break;
      case 'minimum':
        if (typeof value === 'number' && value < Number(rule)) {
          problems.push(`${at}: below the minimum of ${String(rule)}`);
        }
        break;
      case 'maximum':
        if (typeof value === 'number' && value > Number(rule)) {
          problems.push(`${at}: above the maximum of ${String(rule)}`);
        }
        break;
      case 'exclusiveMinimum':
        if (typeof value === 'number' && value <= Number(rule)) {
          problems.push(`${at}: must be greater than ${String(rule)}`);
        }
        break;
      case 'exclusiveMaximum':
        if (typeof value === 'number' && value >= Number(rule)) {
          problems.push(`${at}: must be less than ${String(rule)}`);
        }
        break;
      case 'items':
        if (Array.isArray(value)) {
          value.forEach((item, index) => {
            problems.push(...checkSchema(rule, item, root, `${at}[${index}]`));
          });
        }
        break;
      case 'maxItems':
        if (Array.isArray(value) && value.length > Number(rule)) {
          problems.push(`${at}: more than ${String(rule)} items`);
        }
        break;
      case 'minItems':
        if (Array.isArray(value) && value.length < Number(rule)) {
          problems.push(`${at}: fewer than ${String(rule)} items`);
        }
        break;
      case 'required':
        if (!Array.isArray(rule)) throw new Error(`required at ${at} is not a list.`);
        if (isRecord(value)) {
          for (const name of rule) {
            if (!Object.hasOwn(value, String(name))) {
              problems.push(`${at}: missing required key "${String(name)}"`);
            }
          }
        }
        break;
      case 'properties':
        if (!isRecord(rule)) throw new Error(`properties at ${at} is not an object.`);
        if (isRecord(value)) {
          for (const [name, child] of Object.entries(rule)) {
            if (Object.hasOwn(value, name)) {
              problems.push(...checkSchema(child, value[name], root, `${at}.${name}`));
            }
          }
        }
        break;
      case 'additionalProperties':
        if (isRecord(value)) {
          const declared = isRecord(schema.properties) ? schema.properties : {};
          for (const [name, child] of Object.entries(value)) {
            if (Object.hasOwn(declared, name)) continue;
            if (rule === false) problems.push(`${at}: unknown key "${name}"`);
            else problems.push(...checkSchema(rule, child, root, `${at}.${name}`));
          }
        }
        break;
      default:
        if (!ANNOTATIONS.has(keyword)) {
          throw new Error(
            `The schema at ${at} uses "${keyword}", which this checker does not support. ` +
              'Add it to checkSchema before trusting the result.',
          );
        }
    }
  }
  return problems;
}

/** True when a schema, or one of its anyOf branches, allows the given type. */
function allowsType(schema: JsonSchema, type: string, root: unknown): boolean {
  if ('$ref' in schema) return allowsType(resolveRef(root, schema.$ref), type, root);
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes(type)) return true;
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some((branch) => isRecord(branch) && allowsType(branch, type, root));
  }
  return false;
}

/** Turn the text values of one query parameter into the value its schema describes. */
function readQueryValue(schema: JsonSchema, values: string[], root: unknown): unknown {
  if (allowsType(schema, 'array', root)) return values;
  if (values.length !== 1) return values;
  const text = values[0] as string;
  const numeric = allowsType(schema, 'integer', root) || allowsType(schema, 'number', root);
  if (numeric && /^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (allowsType(schema, 'boolean', root) && (text === 'true' || text === 'false')) {
    return text === 'true';
  }
  return text;
}

// ---------------------------------------------------------------------------
// Capturing what the clients send
// ---------------------------------------------------------------------------

/**
 * A route table that answers every request. The contract tests do not name the route up
 * front: they look at what was really sent and then find it in the snapshot.
 */
function anyRoute(reply: MockHandler): Record<string, MockHandler> {
  return new Proxy({} as Record<string, MockHandler>, { get: () => reply });
}

async function capture(
  run: (ctx: ToolContext) => Promise<unknown>,
  reply: MockHandler = { json: { ok: true } },
): Promise<MockCall> {
  const { ctx, mock } = makeContext(anyRoute(reply));
  await run(ctx);
  expect(mock.calls).toHaveLength(1);
  return mock.calls[0] as MockCall;
}

const SCOPE = { projectId: PROJECT_ID, trainingTaskId: TASK_ID };
const RUN_ID = 'run_0123456789abcdef';
const CHECKPOINT_ID = `${RUN_ID}/final`;
const ENV_ID = 'example-org/support-env';
const TRACE_IDS = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
const PROMPT = 'Classify a customer support message into one of: billing, bug, how-to, other.';
const HASH = 'd'.repeat(64);

const MINIMAL: StartJobParams = { projectId: PROJECT_ID, prompt: PROMPT };
const FULL: StartJobParams = {
  projectId: PROJECT_ID,
  prompt: PROMPT,
  name: 'support-classifier',
  sourceRepoUrl: 'https://github.com/example/support-bot',
  environmentSlug: 'example-org/support-env',
  baseModel: 'Qwen/Qwen3.5-9B',
  thinking: true,
  researcherModel: 'gpt-6.3-astra',
  includeTraces: true,
  datasetUploads: [
    { name: 'train.jsonl', path: 'org/project/uuid-train.jsonl', size: 1234 },
    { name: 'eval.jsonl', path: 'org/project/uuid-eval.jsonl', size: 56 },
  ],
};

const quoteReply = (): MockHandler => ({ json: fixtureBody('platform-job-quote-dry-run') });
const jobReply = (): MockHandler => ({ json: { ok: true, job: { jobId: JOB_ID } } });

function authorize(request: StartJobParams): PaidStartAuthorization {
  return authorizePaidStart({
    request,
    quoted: {
      v: 1,
      paramsHash: HASH,
      priceCents: 7500,
      freeRun: false,
      exp: Math.floor(NOW / 1000) + 600,
    },
    paramsHash: HASH,
    freshPriceCents: 7500,
    freshFreeRun: false,
    maxJobCents: 10_000,
    raiseCapHint: 'Raise the cap.',
  });
}

// ---------------------------------------------------------------------------
// 1. Routes
// ---------------------------------------------------------------------------

describe('contract: every allowed route exists in the snapshot', () => {
  const entries = Object.entries(ROUTES) as Array<[string, Route]>;

  // The serve route is exempt. docs/api has no OpenAPI snapshot for serve.freesolo.co, so
  // there is nothing to compare it with. That route comes from the Flash CLI source and the
  // Freesolo docs (docs/api/DRIFT.md, entry 1). The platform document does list a
  // POST /v1/chat/completions, but that one is the trace recording proxy on api.freesolo.co,
  // a different host, so it proves nothing about the serving host.
  const checked = entries.filter(([, route]) => route.backend !== 'serve');

  it.each(checked)('%s', (_name, route) => {
    const spec = SPECS[route.backend as SpecName];
    const matches = Object.entries(spec.paths).filter(
      ([template]) => shapeOf(template) === shapeOf(route.path),
    );
    expect(matches, `${route.path} is not in the ${route.backend} snapshot`).toHaveLength(1);
    const [template, item] = matches[0] as [string, Record<string, SpecOperation>];
    expect(
      Object.keys(item),
      `${template} has no ${route.method} in the ${route.backend} snapshot`,
    ).toContain(route.method.toLowerCase());
  });

  it('checks both backends, and more than a handful of routes', () => {
    const backends = new Set(checked.map(([, route]) => route.backend));
    expect([...backends].sort()).toEqual(['flash', 'platform']);
    expect(checked.length).toBeGreaterThanOrEqual(30);
  });

  it('exempts exactly one route, the serving host chat route', () => {
    const exempt = entries.filter(([, route]) => route.backend === 'serve');
    expect(exempt.map(([name]) => name)).toEqual(['serveChat']);
    expect(exempt[0]?.[1]).toMatchObject({ method: 'POST', path: '/v1/chat/completions' });
  });

  it('never allows a route that the snapshot marks as internal', () => {
    for (const [name, route] of entries) {
      expect(route.path, name).not.toMatch(/\/internal(\/|$)/);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Request bodies
// ---------------------------------------------------------------------------

interface BodyCase {
  name: string;
  /** The component schema this request is expected to be checked against. */
  schema: string;
  run: (ctx: ToolContext) => Promise<unknown>;
  reply?: MockHandler;
}

const PLATFORM_BODIES: BodyCase[] = [
  {
    name: 'project create, name only',
    schema: 'ProjectCreateBody',
    run: (ctx) => ctx.platform.createProject({ name: 'support-bot' }),
  },
  {
    name: 'project create, every field, agent mode',
    schema: 'ProjectCreateBody',
    run: (ctx) =>
      ctx.platform.createProject({
        name: 'support-bot',
        description: 'Answers support tickets',
        trainMode: 'agent',
      }),
  },
  {
    name: 'project create, manual mode',
    schema: 'ProjectCreateBody',
    run: (ctx) => ctx.platform.createProject({ name: 'manual-runs', trainMode: 'manual' }),
  },
  {
    name: 'job start, dry run, no optional field',
    schema: 'TrainingRunRequest',
    run: (ctx) => ctx.platform.quoteJob(MINIMAL),
    reply: quoteReply(),
  },
  {
    name: 'job start, dry run, every optional field',
    schema: 'TrainingRunRequest',
    run: (ctx) => ctx.platform.quoteJob(FULL),
    reply: quoteReply(),
  },
  {
    name: 'job start, real, no optional field',
    schema: 'TrainingRunRequest',
    run: (ctx) => ctx.platform.startPaidJob(authorize(MINIMAL)),
    reply: jobReply(),
  },
  {
    name: 'job start, real, every optional field',
    schema: 'TrainingRunRequest',
    run: (ctx) => ctx.platform.startPaidJob(authorize(FULL)),
    reply: jobReply(),
  },
  {
    name: 'job message',
    schema: 'TrainingJobMessageRequest',
    run: (ctx) => ctx.platform.sendJobMessage(JOB_ID, SCOPE, 'Please always ask first.'),
  },
  {
    name: 'stop',
    schema: 'TrainingAgentStopRequest',
    run: (ctx) => ctx.platform.stopJob(JOB_ID, SCOPE),
    reply: jobReply(),
  },
  {
    name: 'resume, no message',
    schema: 'TrainingJobResumeRequest',
    run: (ctx) => ctx.platform.resumeJob(JOB_ID, SCOPE),
    reply: jobReply(),
  },
  {
    name: 'resume, with a message',
    schema: 'TrainingJobResumeRequest',
    run: (ctx) => ctx.platform.resumeJob(JOB_ID, SCOPE, 'Try a larger eval set.'),
    reply: jobReply(),
  },
  {
    name: 'job deploy, dry run',
    schema: 'TrainingJobDeployRequest',
    run: (ctx) => ctx.platform.deployJob(JOB_ID, { dryRun: true }),
  },
  {
    name: 'job deploy, real',
    schema: 'TrainingJobDeployRequest',
    run: (ctx) => ctx.platform.deployJob(JOB_ID, { dryRun: false }),
  },
  {
    name: 'upload-url',
    schema: 'TrainingUploadUrlRequest',
    run: (ctx) =>
      ctx.platform.mintUploadUrl({ projectId: PROJECT_ID, fileName: 'train.jsonl', size: 1234 }),
    reply: {
      json: {
        uploadUrl: 'https://uploads.example.test/signed',
        path: 'org/project/uuid-train.jsonl',
      },
    },
  },
];

/** The JSON request schema of an operation, or a failed expectation when it has none. */
function requestSchemaOf(operation: SpecOperation, label: string): JsonSchema {
  const schema = operation.requestBody?.content?.['application/json']?.schema;
  expect(schema, `${label} has no JSON request body in the snapshot`).toBeDefined();
  return schema as JsonSchema;
}

describe('contract: platform request bodies match the snapshot schemas', () => {
  const spec = SPECS.platform;

  it.each(PLATFORM_BODIES)('$name', async (c) => {
    const call = await capture(c.run, c.reply);
    const found = findOperation(spec, call.method, call.url.pathname);
    expect(
      found,
      `${call.method} ${call.url.pathname} is not in the platform snapshot`,
    ).toBeDefined();
    if (!found) return;

    const schema = requestSchemaOf(found.operation, `${call.method} ${found.template}`);
    // Make sure the body was checked against the schema this case is about.
    expect(schema).toEqual({ $ref: `#/components/schemas/${c.schema}` });
    expect(call.headers.get('content-type')).toBe('application/json');
    expect(isRecord(call.body), 'the body is a JSON object').toBe(true);
    expect(checkSchema(schema, call.body, spec)).toEqual([]);
  });

  it('covers every platform route that takes a JSON body', () => {
    const withBody = Object.values(ROUTES).filter(
      (route) =>
        route.backend === 'platform' &&
        route.method !== 'GET' &&
        findOperation(spec, route.method, route.path)?.operation.requestBody !== undefined,
    );
    const covered = new Set(PLATFORM_BODIES.map((c) => c.schema));
    for (const route of withBody) {
      const schema = findOperation(spec, route.method, route.path)?.operation.requestBody
        ?.content?.['application/json']?.schema;
      const name = String(schema?.$ref ?? '')
        .split('/')
        .pop();
      expect(covered, `${route.method} ${route.path}`).toContain(name);
    }
    expect(withBody.length).toBeGreaterThanOrEqual(7);
  });

  it('the start schema still rejects unknown keys and still defaults dryRun to false', () => {
    // These two facts are why the client sends only declared keys and always sends dryRun.
    const start = spec.components?.schemas?.TrainingRunRequest as JsonSchema;
    expect(start.additionalProperties).toBe(false);
    expect((start.properties as Record<string, JsonSchema>).dryRun).toMatchObject({
      type: 'boolean',
      default: false,
    });
    const deploy = spec.components?.schemas?.TrainingJobDeployRequest as JsonSchema;
    expect(deploy.additionalProperties).toBe(false);
    expect((deploy.properties as Record<string, JsonSchema>).dryRun).toMatchObject({
      type: 'boolean',
      default: false,
    });
  });

  // The start tool compares a job with a request field it leaves out against these defaults.
  it('the start schema still has the defaults that the start tool compares jobs with', () => {
    const start = spec.components?.schemas?.TrainingRunRequest as JsonSchema;
    const properties = start.properties as Record<string, JsonSchema>;
    expect(properties.baseModel?.default).toBe(DEFAULT_BASE_MODEL);
    expect(properties.researcherModel?.default).toBe(DEFAULT_RESEARCHER_MODEL);
    expect(properties.thinking?.default).toBe(DEFAULT_THINKING);
    expect(properties.includeTraces?.default).toBe(DEFAULT_INCLUDE_TRACES);
    // Name, repository and environment have no default, so the tool does not assume one.
    for (const field of ['name', 'sourceRepoUrl', 'environmentSlug']) {
      expect(properties[field], field).toBeDefined();
      expect(properties[field]?.default, field).toBeUndefined();
    }
  });

  it('a start body with a null optional field would be refused by the API for some fields', () => {
    // Shows why optional fields are omitted and never sent as null.
    const start = { $ref: '#/components/schemas/TrainingRunRequest' };
    const base = { action: 'training', projectId: PROJECT_ID, prompt: PROMPT, dryRun: true };
    for (const field of [
      'baseModel',
      'thinking',
      'researcherModel',
      'includeTraces',
      'datasetUploads',
    ]) {
      expect(checkSchema(start, { ...base, [field]: null }, spec), field).not.toEqual([]);
    }
  });
});

describe('contract: flash request bodies match the snapshot schemas', () => {
  const spec = SPECS.flash;
  const cases: Array<Omit<BodyCase, 'schema'>> = [
    {
      name: 'run deploy, dry run',
      run: (ctx) => ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: true }),
    },
    {
      name: 'run deploy, real',
      run: (ctx) => ctx.flash.deployRun(RUN_ID, { checkpointId: CHECKPOINT_ID, dryRun: false }),
    },
    {
      name: 'run chat',
      run: (ctx) =>
        ctx.flash.runChat(RUN_ID, {
          checkpoint_id: CHECKPOINT_ID,
          messages: [{ role: 'user', content: 'Where is my order?' }],
          max_tokens: 64,
          temperature: 0,
        }),
    },
  ];

  // The Flash document types these bodies as a free-form object, so this only proves that
  // an object is sent to a route that takes one. The key names come from the Flash CLI source.
  it.each(cases)('$name', async (c) => {
    const call = await capture(c.run, c.reply);
    const found = findOperation(spec, call.method, call.url.pathname);
    expect(found, `${call.method} ${call.url.pathname} is not in the flash snapshot`).toBeDefined();
    if (!found) return;
    const schema = requestSchemaOf(found.operation, `${call.method} ${found.template}`);
    expect(isRecord(call.body)).toBe(true);
    expect(checkSchema(schema, call.body, spec)).toEqual([]);
  });

  it('sends no body where the snapshot declares none', async () => {
    const cancel = await capture((ctx) => ctx.flash.cancelRun(RUN_ID));
    const undeploy = await capture((ctx) => ctx.flash.undeployRun(RUN_ID, CHECKPOINT_ID));
    for (const call of [cancel, undeploy]) {
      const found = findOperation(spec, call.method, call.url.pathname);
      expect(found, `${call.method} ${call.url.pathname}`).toBeDefined();
      expect(found?.operation.requestBody).toBeUndefined();
      expect(call.body).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Query parameters
// ---------------------------------------------------------------------------

interface QueryCase {
  name: string;
  spec: SpecName;
  run: (ctx: ToolContext) => Promise<unknown>;
  reply?: MockHandler;
  /** Query names this call is expected to send. Guards against a case that sends nothing. */
  sends: string[];
}

const QUERY_CASES: QueryCase[] = [
  // Platform, every GET method of the client.
  { name: 'verifyAuth', spec: 'platform', run: (ctx) => ctx.platform.verifyAuth(), sends: [] },
  { name: 'getCredits', spec: 'platform', run: (ctx) => ctx.platform.getCredits(), sends: [] },
  { name: 'listProjects', spec: 'platform', run: (ctx) => ctx.platform.listProjects(), sends: [] },
  {
    name: 'getProject',
    spec: 'platform',
    run: (ctx) => ctx.platform.getProject(PROJECT_ID),
    sends: [],
  },
  {
    name: 'listResearcherModels',
    spec: 'platform',
    run: (ctx) => ctx.platform.listResearcherModels(),
    sends: [],
  },
  {
    name: 'listJobs with every filter',
    spec: 'platform',
    run: (ctx) => ctx.platform.listJobs({ limit: 5, ...SCOPE }),
    sends: ['limit', 'projectId', 'trainingTaskId'],
  },
  { name: 'getJob', spec: 'platform', run: (ctx) => ctx.platform.getJob(JOB_ID), sends: [] },
  {
    name: 'getJobPage',
    spec: 'platform',
    run: (ctx) => ctx.platform.getJobPage(JOB_ID, SCOPE, 40),
    sends: ['activityLimit', 'limit', 'projectId', 'trainingTaskId'],
  },
  {
    name: 'listJobMessages',
    spec: 'platform',
    run: (ctx) => ctx.platform.listJobMessages(JOB_ID, SCOPE),
    sends: ['projectId', 'trainingTaskId'],
  },
  {
    name: 'getJobDeployment',
    spec: 'platform',
    run: (ctx) => ctx.platform.getJobDeployment(JOB_ID),
    sends: [],
  },
  {
    name: 'listTraceProjects',
    spec: 'platform',
    run: (ctx) => ctx.platform.listTraceProjects(),
    sends: [],
  },
  {
    name: 'exportTraces with trace ids',
    spec: 'platform',
    run: (ctx) =>
      ctx.platform.exportTraces({
        projectId: PROJECT_ID,
        limit: 25,
        format: 'records',
        traceIds: TRACE_IDS,
      }),
    sends: ['format', 'limit', 'project_id', 'trace_id'],
  },
  // Flash, every GET method of the client.
  { name: 'health', spec: 'flash', run: (ctx) => ctx.flash.health(), sends: [] },
  { name: 'me', spec: 'flash', run: (ctx) => ctx.flash.me(), sends: [] },
  { name: 'listModels', spec: 'flash', run: (ctx) => ctx.flash.listModels(), sends: [] },
  {
    name: 'listEnvironments',
    spec: 'flash',
    run: (ctx) => ctx.flash.listEnvironments(),
    sends: [],
  },
  {
    name: 'listEnvironmentFiles',
    spec: 'flash',
    run: (ctx) => ctx.flash.listEnvironmentFiles(ENV_ID),
    sends: [],
  },
  {
    name: 'getEnvironmentFile',
    spec: 'flash',
    run: (ctx) => ctx.flash.getEnvironmentFile(ENV_ID, 'src/env.py'),
    reply: { text: 'print("hello")\n' },
    sends: ['file'],
  },
  { name: 'listRuns', spec: 'flash', run: (ctx) => ctx.flash.listRuns(), sends: [] },
  { name: 'getRun', spec: 'flash', run: (ctx) => ctx.flash.getRun(RUN_ID), sends: [] },
  {
    name: 'getRunLogs with an offset',
    spec: 'flash',
    run: (ctx) => ctx.flash.getRunLogs(RUN_ID, 4096),
    sends: ['offset'],
  },
  {
    name: 'getRunLogs without the rotated older log',
    spec: 'flash',
    run: (ctx) => ctx.flash.getRunLogs(RUN_ID, 0, { archives: false }),
    sends: ['archives', 'offset'],
  },
  {
    name: 'listRunCheckpoints',
    spec: 'flash',
    run: (ctx) => ctx.flash.listRunCheckpoints(RUN_ID),
    sends: [],
  },
  { name: 'listDeployments', spec: 'flash', run: (ctx) => ctx.flash.listDeployments(), sends: [] },
  {
    name: 'getRunDeployment for one checkpoint',
    spec: 'flash',
    run: (ctx) => ctx.flash.getRunDeployment(RUN_ID, CHECKPOINT_ID),
    sends: ['checkpoint_id'],
  },
  // Not a GET, but it carries its one argument in the query, so it is checked the same way.
  {
    name: 'undeployRun (DELETE)',
    spec: 'flash',
    run: (ctx) => ctx.flash.undeployRun(RUN_ID, CHECKPOINT_ID),
    sends: ['checkpoint_id'],
  },
];

describe('contract: query parameters are declared in the snapshot', () => {
  it.each(QUERY_CASES)('$name', async (c) => {
    const spec = SPECS[c.spec];
    const call = await capture(c.run, c.reply);
    const found = findOperation(spec, call.method, call.url.pathname);
    expect(
      found,
      `${call.method} ${call.url.pathname} is not in the ${c.spec} snapshot`,
    ).toBeDefined();
    if (!found) return;

    const declared = (found.operation.parameters ?? []).filter((p) => p.in === 'query');
    const declaredNames = declared.map((p) => p.name);
    const sent = [...new Set(call.url.searchParams.keys())].sort();
    expect(sent).toEqual(c.sends);

    for (const name of sent) {
      expect(declaredNames, `${name} on ${call.method} ${found.template}`).toContain(name);
    }
    for (const parameter of declared) {
      if (parameter.required) {
        expect(sent, `${parameter.name} is required on ${found.template}`).toContain(
          parameter.name,
        );
      }
    }
    // The values also have to fit the declared types and limits.
    for (const parameter of declared) {
      const values = call.url.searchParams.getAll(parameter.name);
      if (values.length === 0 || !parameter.schema) continue;
      const value = readQueryValue(parameter.schema, values, spec);
      expect(
        checkSchema(parameter.schema, value, spec, `query.${parameter.name}`),
        `${parameter.name}=${values.join(',')}`,
      ).toEqual([]);
    }
  });

  it('covers every GET route of both backends', async () => {
    const seen = new Set<string>();
    for (const c of QUERY_CASES) {
      const call = await capture(c.run, c.reply);
      const found = findOperation(SPECS[c.spec], call.method, call.url.pathname);
      if (found) seen.add(`${c.spec} ${call.method} ${shapeOf(found.template)}`);
    }
    for (const [name, route] of Object.entries(ROUTES)) {
      if (route.method !== 'GET' || route.backend === 'serve') continue;
      expect(seen, name).toContain(`${route.backend} GET ${shapeOf(route.path)}`);
    }
  });

  it('routes the snapshot gives no query parameters get none', async () => {
    // The Flash list routes take no query parameters. Limits are applied by the tools.
    for (const path of ['/v1/runs', '/v1/envs', '/v1/models', '/v1/deployments']) {
      const declared = (SPECS.flash.paths[path]?.get?.parameters ?? []).filter(
        (p) => p.in === 'query',
      );
      expect(declared, path).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. The checker itself
// ---------------------------------------------------------------------------

describe('contract: the schema checker catches what it should', () => {
  const spec = SPECS.platform;
  const start = { $ref: '#/components/schemas/TrainingRunRequest' };
  const valid = { action: 'training', projectId: PROJECT_ID, prompt: PROMPT, dryRun: true };

  it('accepts a valid body', () => {
    expect(checkSchema(start, valid, spec)).toEqual([]);
  });

  it('rejects a body with an unknown key', () => {
    const problems = checkSchema(start, { ...valid, surprise: true }, spec);
    expect(problems).toEqual(['$: unknown key "surprise"']);
    expect(checkSchema(start, { ...valid, dry_run: true }, spec)).toEqual([
      '$: unknown key "dry_run"',
    ]);
  });

  it('rejects a body that misses a required key', () => {
    const { prompt: _prompt, ...withoutPrompt } = valid;
    expect(checkSchema(start, withoutPrompt, spec)).toEqual(['$: missing required key "prompt"']);
    const { projectId: _projectId, ...withoutProject } = valid;
    expect(checkSchema(start, withoutProject, spec)).toEqual([
      '$: missing required key "projectId"',
    ]);
    expect(checkSchema(start, {}, spec)).toHaveLength(2);
  });

  it('rejects a wrong type', () => {
    expect(checkSchema(start, { ...valid, dryRun: 'true' }, spec)).toHaveLength(1);
    expect(checkSchema(start, { ...valid, thinking: 1 }, spec)).toHaveLength(1);
    expect(checkSchema(start, 'not an object', spec)).toHaveLength(1);
    expect(checkSchema(start, [valid], spec)).toHaveLength(1);
    expect(checkSchema(start, null, spec)).toHaveLength(1);
  });

  it('rejects a wrong const', () => {
    expect(checkSchema(start, { ...valid, action: 'deploy' }, spec)).toHaveLength(1);
  });

  it('checks minLength and maxLength', () => {
    expect(checkSchema(start, { ...valid, prompt: 'too short' }, spec)).toHaveLength(1);
    expect(checkSchema(start, { ...valid, prompt: 'x'.repeat(8001) }, spec)).toHaveLength(1);
    expect(checkSchema(start, { ...valid, prompt: 'x'.repeat(8000) }, spec)).toEqual([]);
    expect(checkSchema(start, { ...valid, prompt: 'x'.repeat(20) }, spec)).toEqual([]);
  });

  it('checks anyOf', () => {
    expect(checkSchema(start, { ...valid, name: null }, spec)).toEqual([]);
    expect(checkSchema(start, { ...valid, name: 'ok' }, spec)).toEqual([]);
    expect(checkSchema(start, { ...valid, name: 42 }, spec)).toHaveLength(1);
    expect(checkSchema(start, { ...valid, name: 'x'.repeat(101) }, spec)).toHaveLength(1);
    expect(checkSchema(start, { ...valid, environmentSlug: '' }, spec)).toHaveLength(1);
  });

  it('checks items, maxItems and nested $ref', () => {
    const upload = { name: 'a.jsonl', path: 'org/project/a.jsonl', size: 10 };
    expect(checkSchema(start, { ...valid, datasetUploads: [upload] }, spec)).toEqual([]);
    expect(
      checkSchema(start, { ...valid, datasetUploads: [{ ...upload, extra: 1 }] }, spec),
    ).toEqual(['$.datasetUploads[0]: unknown key "extra"']);
    expect(
      checkSchema(
        start,
        { ...valid, datasetUploads: [upload, { name: 'b.jsonl', size: 1 }] },
        spec,
      ),
    ).toEqual(['$.datasetUploads[1]: missing required key "path"']);
    expect(
      checkSchema(
        start,
        { ...valid, datasetUploads: Array.from({ length: 21 }, () => upload) },
        spec,
      ),
    ).toHaveLength(1);
    expect(checkSchema(start, { ...valid, datasetUploads: 'train.jsonl' }, spec)).toHaveLength(1);
  });

  it('checks minimum, maximum and exclusiveMinimum', () => {
    const upload = { name: 'a.jsonl', path: 'org/project/a.jsonl', size: -1 };
    expect(checkSchema(start, { ...valid, datasetUploads: [upload] }, spec)).toHaveLength(1);
    const uploadUrl = { $ref: '#/components/schemas/TrainingUploadUrlRequest' };
    const body = { projectId: PROJECT_ID, fileName: 'train.jsonl', size: 1 };
    expect(checkSchema(uploadUrl, body, spec)).toEqual([]);
    expect(checkSchema(uploadUrl, { ...body, size: 0 }, spec)).toHaveLength(1);
    expect(checkSchema(uploadUrl, { ...body, size: 1.5 }, spec)).toHaveLength(1);
    expect(checkSchema({ type: 'integer', minimum: 1, maximum: 200 }, 0, spec)).toHaveLength(1);
    expect(checkSchema({ type: 'integer', minimum: 1, maximum: 200 }, 201, spec)).toHaveLength(1);
    expect(checkSchema({ type: 'integer', minimum: 1, maximum: 200 }, 200, spec)).toEqual([]);
  });

  it('checks enum', () => {
    const project = { $ref: '#/components/schemas/ProjectCreateBody' };
    expect(checkSchema(project, { name: 'p', trainMode: 'agent' }, spec)).toEqual([]);
    expect(checkSchema(project, { name: 'p', trainMode: 'auto' }, spec)).toHaveLength(1);
    expect(checkSchema(project, { name: '' }, spec)).toHaveLength(1);
  });

  it('checks typed additionalProperties', () => {
    const schema = { type: 'object', additionalProperties: { type: 'string' } };
    expect(checkSchema(schema, { A: 'x', B: 'y' }, spec)).toEqual([]);
    expect(checkSchema(schema, { A: 'x', B: 2 }, spec)).toHaveLength(1);
    expect(checkSchema({ type: 'object', additionalProperties: true }, { A: 1 }, spec)).toEqual([]);
  });

  it('refuses to guess at a keyword it does not know', () => {
    expect(() => checkSchema({ type: 'string', pattern: '^a' }, 'abc', spec)).toThrow(/pattern/);
    expect(() => checkSchema({ oneOf: [{ type: 'string' }] }, 'abc', spec)).toThrow(/oneOf/);
    expect(() => checkSchema({ $ref: '#/components/schemas/Missing' }, {}, spec)).toThrow(/\$ref/);
    expect(() => checkSchema({ type: 'date' }, 'x', spec)).toThrow(/type/);
  });

  it('finds unsupported keywords at any depth', () => {
    expect(unsupportedKeywords({ type: 'string', title: 'T', default: 'x' }, spec)).toEqual([]);
    expect(unsupportedKeywords({ type: 'string', pattern: '^a' }, spec)).toEqual(['pattern']);
    const deep = {
      type: 'object',
      properties: {
        a: {
          anyOf: [{ type: 'array', items: { type: 'string', pattern: '^a' } }, { type: 'null' }],
        },
        b: { additionalProperties: { oneOf: [] } },
      },
    };
    expect(unsupportedKeywords(deep, spec).sort()).toEqual(['oneOf', 'pattern']);
    expect(unsupportedKeywords(start, spec)).toEqual([]);
  });

  it('understands every keyword in the schemas of the routes this project calls', () => {
    // Body schemas and query parameter schemas of every allowed route, walked to the bottom.
    // This fails as soon as a new snapshot brings in a keyword the checker does not enforce.
    let walked = 0;
    for (const [name, route] of Object.entries(ROUTES)) {
      if (route.backend === 'serve') continue;
      const document = SPECS[route.backend as SpecName];
      const found = findOperation(document, route.method, route.path);
      expect(found, name).toBeDefined();
      if (!found) continue;
      const schemas: unknown[] = [
        found.operation.requestBody?.content?.['application/json']?.schema,
        ...(found.operation.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.schema),
      ];
      for (const schema of schemas) {
        if (schema === undefined) continue;
        walked += 1;
        expect(unsupportedKeywords(schema, document), `${route.method} ${route.path}`).toEqual([]);
      }
    }
    expect(walked).toBeGreaterThanOrEqual(20);
  });
});
