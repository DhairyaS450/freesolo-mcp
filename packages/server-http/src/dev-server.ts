/**
 * Local dev server: a small node:http adapter around `createApp`, for checks with the
 * MCP Inspector or curl. Not used in production. Vercel runs `vercel.ts` instead.
 *
 * It listens on 127.0.0.1 only and refuses any request whose Host header is not
 * 127.0.0.1 or localhost with the right port. That stops DNS rebinding, where a web page
 * points its own domain at this machine to reach a local server.
 *
 * This file is the only place in the package that uses node:http, and one of the two
 * entry files that read `process.env` (the other is `vercel.ts`).
 *
 * A tool call made with a key goes to the real Freesolo API, exactly as on the hosted server.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { type CreateAppOptions, createApp, MAX_BODY_BYTES, pickEnv } from './app.js';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

export interface DevServerOptions extends CreateAppOptions {
  /** Port to listen on. 0 picks a free port. Default 8787. */
  port?: number;
}

export interface DevServer {
  /** For example http://127.0.0.1:8787 */
  url: string;
  port: number;
  close(): Promise<void>;
}

function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  try {
    const url = new URL(`http://${hostHeader}`);
    const hostPort = url.port === '' ? 80 : Number(url.port);
    return (url.hostname === '127.0.0.1' || url.hostname === 'localhost') && hostPort === port;
  } catch {
    return false;
  }
}

function sendJson(res: ServerResponse, status: number, message: string): void {
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * Read the request body into memory, up to the limit. Returns undefined when it is larger.
 * A larger body is still read to its end, without being kept, so the 413 answer can be
 * sent on a connection the client is no longer writing to.
 */
async function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = chunk as Uint8Array;
    size += bytes.byteLength;
    if (size > limit) chunks.length = 0;
    else chunks.push(bytes);
  }
  if (size > limit) return undefined;
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  // Send the headers now so a streamed answer starts at once.
  res.flushHeaders();
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } finally {
    res.end();
  }
}

export async function startDevServer(options: DevServerOptions = {}): Promise<DevServer> {
  const { port: requestedPort = DEFAULT_PORT, ...appOptions } = options;
  // There is no proxy in front of this server, so address headers cannot be trusted.
  // Every request without a key shares one rate limit bucket.
  const app = createApp({ clientAddress: () => 'local', ...appOptions });
  let port = requestedPort;

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (!hostAllowed(req.headers.host, port)) {
          // Let any body drain unread, then refuse.
          req.resume();
          sendJson(res, 403, 'This Host header is not allowed. Use 127.0.0.1 or localhost.');
          return;
        }
        const method = (req.method ?? 'GET').toUpperCase();
        const hasBody = method !== 'GET' && method !== 'HEAD';
        let body: Uint8Array | undefined;
        if (hasBody) {
          body = await readBody(req, MAX_BODY_BYTES);
          if (body === undefined) {
            sendJson(
              res,
              413,
              `Payload too large. The request body must not exceed ${MAX_BODY_BYTES} bytes.`,
            );
            return;
          }
        }
        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        const request = new Request(`http://${req.headers.host}${req.url ?? '/'}`, {
          method,
          headers: toHeaders(req),
          body: hasBody ? body : undefined,
          signal: controller.signal,
        });
        await writeResponse(res, await app.fetch(request));
      } catch {
        if (res.headersSent) res.end();
        else sendJson(res, 500, 'Internal server error.');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address && typeof address === 'object') port = address.port;

  return {
    url: `http://${HOST}:${port}`,
    port,
    close: async () => {
      await app.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const port = /^\d{1,5}$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a whole number from 1 to 65535.');
  }
  return port;
}

// Start only when this file is the program that was run, not when a test imports it.
if (/[\\/]dev-server\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  startDevServer({ port: parsePort(process.env.PORT), env: pickEnv(process.env) }).then(
    (server) => {
      console.log(`freesolo-mcp dev server listening on ${server.url}`);
      console.log(`MCP endpoint:      ${server.url}/mcp`);
      console.log(`Read-only address: ${server.url}/mcp/readonly`);
      console.log('Tool calls made with a key go to the real Freesolo API.');
      process.once('SIGINT', () => {
        void server.close().then(() => process.exit(0));
      });
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'The dev server could not start.');
      process.exitCode = 1;
    },
  );
}
