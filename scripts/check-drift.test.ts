import { describe, expect, it } from 'vitest';
import type { Route } from '../packages/core/src/client/routes.js';
import { compareSpecs, contractOf, pathShape, resolveRefs, toMarkdown } from './check-drift.js';

const route = (method: Route['method'], path: string): Route =>
  ({ backend: 'platform', method, path, class: 'read', auth: true, timeoutMs: 1000 }) as Route;

function spec(overrides: Record<string, unknown> = {}) {
  return {
    info: { version: '1' },
    paths: {
      '/api/things/{thing_id}': {
        get: {
          summary: 'Read a thing',
          parameters: [
            { in: 'path', name: 'thing_id', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Thing' } } },
            },
          },
        },
      },
      '/api/things': {
        post: {
          requestBody: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ThingIn' } } },
          },
          responses: { '201': {} },
        },
      },
      ...((overrides.paths as object) ?? {}),
    },
    components: {
      schemas: {
        Thing: { type: 'object', properties: { id: { type: 'string' } } },
        ThingIn: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', description: 'old words' } },
        },
        ...((overrides.schemas as object) ?? {}),
      },
    },
  };
}

const routes = [route('GET', '/api/things/{id}'), route('POST', '/api/things')];

describe('drift check', () => {
  it('treats differently named path parameters as the same route', () => {
    expect(pathShape('/a/{job_id}/b/{x}')).toBe(pathShape('/a/{id}/b/{y}'));
  });

  it('reports nothing when the documents match', () => {
    const result = compareSpecs('platform', spec(), spec(), routes);
    expect(result).toEqual({ used: [], addedPaths: [], removedPaths: [] });
  });

  it('ignores a change that is only words', () => {
    const live = spec({
      schemas: {
        ThingIn: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', description: 'new words' } },
        },
      },
    });
    expect(compareSpecs('platform', spec(), live, routes).used).toEqual([]);
  });

  it('reports a change inside a referenced schema', () => {
    const live = spec({
      schemas: {
        ThingIn: {
          type: 'object',
          required: ['name', 'kind'],
          properties: { name: { type: 'string' } },
        },
      },
    });
    const used = compareSpecs('platform', spec(), live, routes).used;
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ route: 'POST /api/things', kind: 'changed' });
    expect(used[0]?.details.join(' ')).toContain('requestBody changed');
  });

  it('reports a removed route and other added paths', () => {
    const live = spec({ paths: { '/api/new': { get: { responses: {} } } } });
    delete (live.paths as Record<string, unknown>)['/api/things'];
    const result = compareSpecs('platform', spec(), live, routes);
    expect(result.used).toMatchObject([{ route: 'POST /api/things', kind: 'removed' }]);
    expect(result.addedPaths).toEqual(['/api/new']);
    expect(result.removedPaths).toEqual(['/api/things']);
  });

  it('reports a route that the snapshot never had', () => {
    const used = compareSpecs('platform', spec(), spec(), [
      route('DELETE', '/api/things/{id}'),
    ]).used;
    expect(used).toMatchObject([{ kind: 'not_in_snapshot' }]);
  });

  it('reports new parameters and response codes by name', () => {
    const live = spec();
    const get = (
      live.paths['/api/things/{thing_id}'] as {
        get: { parameters: unknown[]; responses: Record<string, unknown> };
      }
    ).get;
    get.parameters.push({ in: 'query', name: 'verbose', schema: { type: 'boolean' } });
    get.responses['404'] = {};
    const details =
      compareSpecs('platform', spec(), live, routes).used[0]?.details.join(' | ') ?? '';
    expect(details).toContain('new parameter query:verbose');
    expect(details).toContain('new response status 404');
  });

  it('cuts reference cycles', () => {
    const cyclic = {
      components: {
        schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } },
      },
    };
    const resolved = resolveRefs({ $ref: '#/components/schemas/Node' }, cyclic);
    expect(JSON.stringify(resolved)).toContain('"recursive":true');
    expect(contractOf({ responses: {} }, cyclic)).toBeTruthy();
  });

  it('writes a readable report', () => {
    const text = toMarkdown({
      checkedAt: '2026-12-20T00:00:00Z',
      versions: { flash: { snapshot: '1', live: '2' } },
      used: [{ route: 'GET /x', spec: 'flash', kind: 'changed', details: ['parameters changed'] }],
      addedPaths: ['flash /y'],
      removedPaths: [],
    });
    expect(text).toContain('1 changed');
    expect(text).toContain('**GET /x**');
    expect(text).toContain('flash /y');
  });
});
