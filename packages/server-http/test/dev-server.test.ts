/**
 * The local dev server, over a real socket on 127.0.0.1 with a port picked by the system.
 * Upstream calls still go to the fake fetch, so nothing leaves this machine.
 */

import { request as httpRequest } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { FLASH, mockFetch, TEST_KEY } from '../../core/test/helpers.js';
import { type DevServer, startDevServer } from '../src/dev-server.js';
import { MAX_BODY_BYTES } from '../src/index.js';
import { registryNames, whoamiRoutes } from './harness.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function start(): Promise<{ server: DevServer; mock: ReturnType<typeof mockFetch> }> {
  const mock = mockFetch(whoamiRoutes());
  const server = await startDevServer({ port: 0, fetch: mock.fetch, logger: () => undefined });
  cleanups.push(() => server.close());
  return { server, mock };
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A request with full control over the Host header, which fetch does not allow. */
function raw(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('dev server', () => {
  it('listens on 127.0.0.1 and serves the landing page', async () => {
    const { server } = await start();
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
    expect(server.port).toBeGreaterThan(0);
    const response = await fetch(`${server.url}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('unofficial');
    expect(html).toContain(`${server.url}/mcp`);
  });

  it('accepts localhost as the Host name too', async () => {
    const { server } = await start();
    const response = await raw(server.port, { headers: { host: `localhost:${server.port}` } });
    expect(response.status).toBe(200);
  });

  it('refuses a Host header that is not this server', async () => {
    const { server, mock } = await start();
    const hosts = [
      'evil.example',
      `evil.example:${server.port}`,
      '127.0.0.1:1',
      'localhost',
      `[::1]:${server.port}`,
    ];
    for (const host of hosts) {
      const response = await raw(server.port, {
        method: 'POST',
        path: '/mcp',
        headers: { host, 'content-type': 'application/json', authorization: `Bearer ${TEST_KEY}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'freesolo_whoami', arguments: {} },
        }),
      });
      expect(response.status, host).toBe(403);
      expect(response.body, host).toContain('Host header is not allowed');
    }
    expect(mock.calls).toHaveLength(0);
  });

  it('serves MCP to a real client over HTTP and passes the key through', async () => {
    const { server, mock } = await start();
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_KEY}` } },
    });
    const client = new Client(
      { name: 'dev-server-test', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(transport);
    cleanups.push(() => client.close());

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(registryNames('standard'));
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.structuredContent).toMatchObject({
      email: 'user@example.com',
      server: { transport: 'http' },
    });
    expect(mock.callsTo('GET', FLASH, '/v1/me')[0]?.headers.get('authorization')).toBe(
      `Bearer ${TEST_KEY}`,
    );
  });

  it('serves a 2025 client, whose answers are streamed', async () => {
    const { server } = await start();
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp/readonly`));
    const client = new Client(
      { name: 'dev-server-test', version: '0.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    await client.connect(transport);
    cleanups.push(() => client.close());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(registryNames('read-only'));
  });

  it('answers 405 for GET /mcp, 404 for an unknown path and 413 for a large body', async () => {
    const { server } = await start();
    const host = `127.0.0.1:${server.port}`;
    const get = await raw(server.port, { path: '/mcp', headers: { host } });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST');
    expect((await raw(server.port, { path: '/nope', headers: { host } })).status).toBe(404);

    const large = await raw(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { host, 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_BODY_BYTES + 1),
    });
    expect(large.status).toBe(413);
  });
});
