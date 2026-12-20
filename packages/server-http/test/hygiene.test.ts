/**
 * Checks on the source and on the deployment files: the app has no file access and no
 * environment access of its own, and the Vercel layout is what the README describes.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TEST_KEY } from '../../core/test/helpers.js';
import { pickEnv } from '../src/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string): string => readFileSync(`${root}${path}`, 'utf8');
const sources = readdirSync(`${root}src`).filter((name) => name.endsWith('.ts'));

/** Source text with comments removed, so a rule can be explained in a comment without tripping its own check. */
function code(file: string): string {
  return read(`src/${file}`)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('source rules', () => {
  it('has the expected source files', () => {
    expect(sources.sort()).toEqual([
      'app.ts',
      'dev-server.ts',
      'index.ts',
      'landing.ts',
      'rate-limit.ts',
      'vercel.ts',
    ]);
  });

  it('only dev-server.ts imports a Node built-in, and only node:http', () => {
    for (const file of sources) {
      const imports = [
        ...code(file).matchAll(
          /from\s+'([^']+)'|import\(\s*'([^']+)'\s*\)|require\(\s*'([^']+)'\s*\)/g,
        ),
      ].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
      const builtins = imports.filter(
        (name) =>
          name.startsWith('node:') ||
          ['fs', 'http', 'https', 'path', 'os', 'child_process', 'net'].includes(name),
      );
      if (file === 'dev-server.ts') expect(builtins, file).toEqual(['node:http']);
      else expect(builtins, file).toEqual([]);
    }
  });

  it('never imports the Node-only part of core and has no file access', () => {
    for (const file of sources) {
      const text = code(file);
      expect(text, file).not.toContain('@freesolo-mcp/core/node');
      expect(text, file).not.toMatch(/\breadFile|\bwriteFile|\bcreateReadStream|\bnode:fs\b/);
      expect(text, file).not.toMatch(/\buploads\s*:/);
    }
  });

  it('reads process.env only in the two entry files, and only through pickEnv or PORT', () => {
    for (const file of sources) {
      const uses = code(file).match(/process\.env[^\s,;)]*/g) ?? [];
      if (file === 'vercel.ts') expect(uses, file).toEqual(['process.env']);
      else if (file === 'dev-server.ts')
        expect(uses.sort(), file).toEqual(['process.env', 'process.env.PORT']);
      else expect(uses, file).toEqual([]);
    }
    expect(code('vercel.ts')).toContain('pickEnv(process.env)');
    expect(code('dev-server.ts')).toContain('pickEnv(process.env)');
  });

  it('never reads a Freesolo key or an upstream address from the environment', () => {
    for (const file of sources) {
      const text = code(file);
      for (const name of [
        'FREESOLO_BASE_URL',
        'FLASH_API_URL',
        'FREESOLO_SERVE_URL',
        'FLASH_DATA_DIR',
        'config.json',
      ]) {
        expect(text, `${file} ${name}`).not.toContain(name);
      }
      // The key variable is named only in the setup text of the landing page.
      if (file !== 'landing.ts') expect(text, file).not.toContain('FREESOLO_API_KEY');
      expect(text, file).not.toMatch(/configFromEnv|parseBaseUrl/);
    }
  });

  it('pickEnv copies the four known settings and nothing else', () => {
    const picked = pickEnv({
      KEY_HASH_SALT: 'salt',
      CONFIRMATION_SECRET: 'secret',
      MCP_ALLOWED_ORIGINS: 'https://a.example',
      RATE_LIMIT_PER_MIN: '60',
      FREESOLO_API_KEY: TEST_KEY,
      FREESOLO_BASE_URL: 'https://evil.example',
      FLASH_API_URL: 'https://evil.example',
      PATH: '/usr/bin',
      EMPTY: undefined,
    });
    expect(picked).toEqual({
      KEY_HASH_SALT: 'salt',
      CONFIRMATION_SECRET: 'secret',
      MCP_ALLOWED_ORIGINS: 'https://a.example',
      RATE_LIMIT_PER_MIN: '60',
    });
    expect(pickEnv({})).toEqual({});
  });

  it('binds the dev server to 127.0.0.1 only', () => {
    const text = code('dev-server.ts');
    expect(text).toContain("const HOST = '127.0.0.1'");
    expect(text).toMatch(/\.listen\(requestedPort, HOST,/);
    expect(text).not.toContain('0.0.0.0');
  });
});

/**
 * PRD 7.3. Every request to Freesolo goes through the HTTP client in core, which checks the
 * route against the allowlist and the deny list. Code in this package that opened a network
 * connection of its own would skip both checks. So no source file here may make a network
 * call. What is allowed: the `fetch` method of the app object, calls of a `fetch` method
 * such as `app.fetch(request)` and `handler.fetch(request)`, the `fetch` test seam that is
 * passed on to core, and `node:http` in the local dev server, which only listens.
 */
describe('no network call of its own (PRD 7.3)', () => {
  /** What the scan finds in one source text, as short labels. Empty when the text is clean. */
  function networkCalls(file: string, source: string): string[] {
    const text = source
      // The declaration of the app's own method, in the App interface.
      .replace(/\bfetch\(request: Request\): Promise<Response>/g, '')
      // The name of the type of the global function. A type cannot send anything.
      .replace(/\btypeof fetch\b/g, '');
    const found: string[] = [];
    const check = (label: string, pattern: RegExp): void => {
      if (pattern.test(text)) found.push(label);
    };
    // `fetch(` with nothing before it is a call of the global function. `x.fetch(` is a method call.
    check('fetch(', /(?<![.\w$])fetch\s*(\?\.\s*)?\(/);
    // The global function used as a value, for example `const send = fetch` or `?? fetch`.
    check('fetch as a value', /(?<![.\w$'"`])fetch\b(?!\s*[?:(]|['"`\w$])/);
    check('globalThis.fetch', /\b(globalThis|self|window|global)\s*(\.\s*fetch\b|\[\s*['"`]fetch)/);
    // A module that is loaded with `from`, `import(...)` or `require(...)`, in any kind of
    // quotes. The word 'http' alone is also a log event and a config value, so the check
    // looks at module names only.
    const loads = (names: string): RegExp =>
      new RegExp(`\\b(?:from|import|require)\\s*\\(?\\s*['"\`](?:node:)?(?:${names})['"\`]`);
    check('node:https', loads('https'));
    if (file !== 'dev-server.ts') check('node:http', loads('http'));
    check('other network module', loads('http2|net|tls|dgram|dns|dns/promises'));
    check('undici', /\bundici\b/);
    check('XMLHttpRequest', /\bXMLHttpRequest\b/);
    check('WebSocket', /\b(WebSocket|EventSource)\b/);
    check('sendBeacon', /\bsendBeacon\b/);
    return found;
  }

  it('no source file makes a network call', () => {
    for (const file of sources) expect(networkCalls(file, code(file)), file).toEqual([]);
  });

  it('the scan sees a network call when one is added', () => {
    const added: Array<[string, string]> = [
      ["const r = await fetch(`https://api.freesolo.co/v1/runs`, { method: 'POST' });", 'fetch('],
      ['return fetch (url, init);', 'fetch('],
      ['return fetch?.(url, init);', 'fetch('],
      ['const send = options.fetch ?? fetch;', 'fetch as a value'],
      ['const send = fetch;', 'fetch as a value'],
      ['await globalThis.fetch(url);', 'globalThis.fetch'],
      ["await globalThis['fetch'](url);", 'globalThis.fetch'],
      ["import { request } from 'node:https';", 'node:https'],
      ["const https = await import('https');", 'node:https'],
      ["import { request } from 'node:http';", 'node:http'],
      ["import { connect } from 'node:net';", 'other network module'],
      ["import { request } from 'undici';", 'undici'],
      ['const xhr = new XMLHttpRequest();', 'XMLHttpRequest'],
      ["const socket = new WebSocket('wss://flash.freesolo.co');", 'WebSocket'],
      ['navigator.sendBeacon(url, body);', 'sendBeacon'],
    ];
    for (const [line, label] of added) {
      // Added to the real source of the app, as a later change would add it.
      const changed = `${code('app.ts')}\n${line}\n`;
      expect(networkCalls('app.ts', changed), line).toContain(label);
    }
    // node:http is allowed in the dev server, which listens and never connects out. node:https is not.
    expect(networkCalls('dev-server.ts', "import { createServer } from 'node:http';")).toEqual([]);
    expect(networkCalls('dev-server.ts', "import { request } from 'node:https';")).toEqual([
      'node:https',
    ]);
  });

  it('the scan allows the fetch method of the app and calls of a fetch method', () => {
    const allowed = [
      'fetch(request: Request): Promise<Response>;',
      'const response = await app.fetch(request);',
      'const response = await handler.fetch(forwarded, undefined);',
      'fetch: (request: Request): Promise<Response> => app.fetch(request),',
      'fetch: async (request: Request): Promise<Response> => route(request),',
      'fetch?: typeof fetch;',
      'fetch: options.fetch,',
      'await standardHandler.fetch(request);',
    ];
    for (const line of allowed) expect(networkCalls('app.ts', line), line).toEqual([]);
  });
});

describe('Vercel layout', () => {
  it('vercel.json sends every path to one function', () => {
    const config = JSON.parse(read('vercel.json')) as Record<string, unknown>;
    expect(config.framework).toBeNull();
    expect(config.rewrites).toEqual([{ source: '/(.*)', destination: '/api/index' }]);
    const functions = config.functions as Record<string, { maxDuration: number }>;
    expect(Object.keys(functions)).toEqual(['api/index.js']);
    expect(functions['api/index.js']?.maxDuration).toBeGreaterThanOrEqual(240);
    expect(functions['api/index.js']?.maxDuration).toBeLessThanOrEqual(300);
    expect(config.outputDirectory).toBe('public');
    // Response headers are set in code so they are the same on every host. No CORS here either.
    expect(JSON.stringify(config)).not.toMatch(/access-control/i);
  });

  it('api/index.js re-exports the bundle and nothing else', () => {
    const lines = read('api/index.js')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('//'));
    expect(lines).toEqual(["export { default } from '../dist/vercel.js';"]);
    expect(readdirSync(`${root}api`)).toEqual(['index.js']);
  });

  it('keeps a near-empty public folder so source files are not served as static files', () => {
    expect(readdirSync(`${root}public`)).toEqual(['robots.txt']);
  });

  it('package.json pins Node 24 and has the build and dev scripts', () => {
    const pkg = JSON.parse(read('package.json')) as {
      name: string;
      type: string;
      engines: { node: string };
      scripts: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe('@freesolo-mcp/server-http');
    expect(pkg.type).toBe('module');
    expect(pkg.engines.node).toBe('24.x');
    expect(pkg.scripts.build).toBe('tsup');
    expect(pkg.scripts.dev).toBe('tsx src/dev-server.ts');
    // Everything is bundled, so the deployed function needs no runtime dependencies.
    expect(pkg.dependencies).toBeUndefined();
  });

  it('the Vercel entry exports a fetch handler', async () => {
    const entry = (await import('../src/vercel.js')) as {
      default: { fetch(request: Request): Promise<Response> };
    };
    expect(Object.keys(entry.default)).toEqual(['fetch']);
    const response = await entry.default.fetch(new Request('https://deployment.example/'));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('unofficial');
    const notAllowed = await entry.default.fetch(new Request('https://deployment.example/mcp'));
    expect(notAllowed.status).toBe(405);
  });
});
