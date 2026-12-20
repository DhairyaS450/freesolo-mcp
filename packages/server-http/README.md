# @freesolo-mcp/server-http

The hosted Streamable HTTP server for freesolo-mcp.

Unofficial and community-built. Not affiliated with Freesolo.

It is one web-standard function: a `Request` goes in and a `Response` comes out. The same code runs on Vercel, on Cloudflare Workers and behind the small local server in this package. All tool behavior lives in `@freesolo-mcp/core`. This package adds routing, the key header, limits and logging.

## Routes

| Route                            | Answer                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `POST /mcp`                      | MCP. Serves 2026-07-28 clients and 2025 clients. Stateless. No sessions.           |
| `POST /mcp/readonly`             | MCP in read-only mode. Only tools that read are listed. No header can change that. |
| Other methods on those two paths | `405` with `Allow: POST`                                                           |
| `GET /`                          | A small static page with setup steps                                               |
| `GET /health`                    | JSON: name, version, the Flash version, and whether the secrets are configured     |
| Anything else                    | `404`                                                                              |
| Any path with a key in the URL   | `400`, see below                                                                   |

## How the key is handled

- The client sends the Freesolo API key in a header with every request. Three forms are accepted: `Authorization: Bearer KEY`, `Authorization: KEY` and `X-Api-Key: KEY`.
- The server forwards the key to Freesolo as `Authorization: Bearer KEY`. The upstream hosts are fixed in code: `api.freesolo.co`, `flash.freesolo.co` and `serve.freesolo.co`. No request header, query string or environment value can change them.
- The key is held in memory while one request is handled. It is not stored and not logged.
- A key in the URL is refused with `400`, on every path (`/mcp`, `/mcp/readonly`, `/`, `/health` and any other) and for every method. URLs end up in logs and browser history, so the answer says to delete the key and create a new one, and the server writes a `key_in_url` log line. A query parameter counts as a key when its name is one such as `key`, `api_key` or `token`, or when its name or value looks like a key. The path counts when any part of it looks like a key, as in `/mcp/KEY`, `/KEY/mcp`, `/KEY` or `/mcp;api_key=KEY`, also when the key is percent-encoded. No route of this server has such a path, and the log line names the route `other`, never the path.
- This is an API key in a header. It is not MCP OAuth. The MCP authorization spec covers OAuth only and warns against passing a token for another service through a server. This server does exactly that with an API key, on purpose, and says so. Anyone who does not want that can run the local server (`npx -y freesolo-mcp`) or host this package themselves.
- The server never answers `401` and never sends `WWW-Authenticate`. In Claude those start an OAuth sign-in that cannot work here. A missing or rejected key comes back as a normal MCP answer: HTTP `200` with a tool result that has `isError: true` and says how to set the key.
- The server has no Freesolo key of its own. It does not read `FREESOLO_API_KEY`, `FREESOLO_BASE_URL`, `FLASH_API_URL` or `FREESOLO_SERVE_URL`. Do not set them on the deployment.

## Optional request headers

| Header                           | Effect                                                                |
| -------------------------------- | --------------------------------------------------------------------- |
| `X-Freesolo-Mcp-Mode: read-only` | Same as using `/mcp/readonly`. An unknown value also means read-only. |
| `X-Freesolo-Max-Job-Usd: 25`     | The most one training job may cost, in dollars. Default 100.          |

Write the spend cap as a plain number from 0 to 100000, for example `25` or `75.50`. A value the server cannot read, for example `$25` or `unlimited`, does not fall back to the default. Paid training jobs are then refused until the header is fixed: the quote returns no confirmation token and names the header. A free run can still start.

Claude.ai only sends a few standard header names, so use `/mcp/readonly` there.

## Other rules

- Origin: a request with no `Origin` header passes. A request whose `Origin` is not allowed gets `403`. The server's own origin is always allowed. The other allowed origins are `https://claude.ai` and `https://claude.com`, or the list in `MCP_ALLOWED_ORIGINS` when that is set. No CORS headers are sent.
- Request bodies over 1 MB get `413`. The server reads the body once, stops reading at the limit, and hands the bytes it read to the MCP library. A body that cannot be read gets `400`.
- One JSON-RPC message per request. A body that is a JSON array is a batch, and a batch gets `400` with the JSON-RPC error `-32600` and the text "JSON-RPC batches are not supported. Send one request at a time." Nothing in a refused batch is run and nothing is sent to Freesolo. Without this rule one HTTP request could carry 100 tool calls and count as one request in the HTTP limits.
- File uploads are off. The quote and start tools have no `files` field here, and this package has no code that reads a file.

## Rate limits

- 120 tool calls per minute for each key. `RATE_LIMIT_PER_MIN` changes the number. The call after the limit is an error result that says how many seconds to wait.
- A coarser limit on HTTP requests to the MCP routes: 600 per minute for each key, and 120 per minute for each client address when no key is sent. Over that the answer is `429` with `Retry-After`.
- 600 requests per minute for each client address with keys that this instance has not seen Freesolo accept, and 3000 per minute for each IPv6 /48 network. See "Keys not seen accepted" below.
- 20 rejected keys per minute for each client address, and 200 per minute for each IPv6 /48 network. See "Rejected keys" below.

A client address is what `clientAddress` returns, see "Other hosts" below. An IPv6 address counts as its /64 network: one client usually has a whole /64 and can send each request from a new address in it. An IPv4 address written in IPv6 form, such as `::ffff:192.0.2.1`, counts as the IPv4 address.

The /64 is not always the whole client. Tunnel brokers give away /48 networks, and many home and server providers hand out a /56 or a /48. Such a client could send each request from a new /64 and get a full bucket every time. So the two limits on keys that this instance has not seen accepted also count the /48 network that holds an IPv6 address, with larger buckets. A request needs a unit from the bucket of its /64 and from the bucket of its /48. When either one is empty, the request gets the `429`, and a unit already taken from the other one is given back. The larger buckets leave room for the many customers of one provider who can share a /48. The numbers are `REJECTED_KEYS_PER_IPV6_48_PER_MIN` and `UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN` in `src/app.ts`. The limit for requests with no key and the tool call limit count the /64 only. IPv4 addresses are counted one by one, with no wider network.

These limits are best effort. The counters live in the memory of one server instance. A serverless host can run several instances and can restart any of them, so a key can go over the limit. The limits slow down runaway loops. They are not a quota and they do not protect money. The quote step and the spend cap in core do that. Freesolo's own API limits still apply.

The counters hold salted hashes and numbers only. Each limiter keeps at most 10,000 entries and drops the oldest first.

### Rejected keys

The tool call limit and the HTTP limit for requests with a key are counted per key. Someone who sends a new made-up key with every request would get a new counter every time, and each of those requests would reach Freesolo from this server's address. So keys that Freesolo rejects are counted per client address:

- Freesolo rejects a key when it answers `401` on any route that takes the key, or `403` on a route whose only job is to check the key: `/v1/me` on Flash and `/api/auth/verify` on the platform. Each rejected key costs the client address one unit. A request carries one key, so it costs one unit at most, also when its tool asks two Freesolo routes at once and both reject the key, as `freesolo_list_models` does. The bucket holds 20 units and fills at 20 per minute. The number is `REJECTED_KEYS_PER_CLIENT_PER_MIN` in `src/app.ts`.
- For an IPv6 address, the same unit is also taken from the bucket of its /48 network, which holds 200 units and fills at 200 per minute (`REJECTED_KEYS_PER_IPV6_48_PER_MIN`). Every step below acts on both buckets.
- A `403` on any other route is about one thing the key may not read, for example an environment outside the caller's namespace. It does nothing to a key that Freesolo has accepted on this instance: the key stays accepted and the address pays nothing. A key that this instance has not seen accepted still pays one unit for it, so a made-up key cannot use such a route to get past the limit.
- When the bucket is empty, a request with a key that this instance has not seen Freesolo accept is answered before the MCP library runs: `429` with `Retry-After` and a JSON-RPC error. It is never a `401`. Nothing is sent to Freesolo. The error text says that too many requests from this address had keys that this server has not seen Freesolo accept yet, and that some of them may have been rejected. It does not say that the key of this request was rejected, because a working key can get the same answer (see below).
- A request reserves one unit when it arrives. It gets the unit back as soon as Freesolo accepts the key. Otherwise it gets it back only when the exchange is over and no tool run of the request is still going. The exchange is over when the answer was sent in full or the client went away. A 2025 client gets its answer to a tool call as a stream that can start before the tool has run, so the end of that stream counts, not its start. Only a tool call can reach Freesolo, so other streams, such as a listen stream that stays open, do not keep the unit. Requests that arrive at the same moment, requests whose body the client does not read, and requests whose client goes away early are therefore held to the same number.
- A rejection that still arrives after the unit went back, for example from a Freesolo call that the tool did not wait for, is charged anyway, unless the request already paid for a rejection. The bucket can then go below zero, down to minus one minute of refill (minus 20 for an address, minus 200 for a /48), and the address waits longer.
- A key that Freesolo has accepted on this instance is not checked against this limit. It stays counted per key only. People who share an address with a misbehaving client keep working, and so does a key that worked before the bucket ran empty.
- A working key that this instance has not seen yet cannot be told from a made-up one. If it arrives while the bucket for its address is empty, it gets the `429`. It works once the bucket has a unit again, which takes three seconds when nothing else from that address uses it. While a flood of made-up keys from the same address goes on, a new key from that address can keep getting the `429`. A working key also gets the `429` when more than 20 requests with it are in flight before Freesolo has answered the first one, because each of them holds a unit.
- A key that worked and is then deleted at Freesolo is counted like any other rejected key from then on.

The server remembers accepted keys as salted hashes, at most 10,000 of them, in memory only. The client address comes from `clientAddress`, see "Other hosts" below. On a host where a caller can set that address freely, this limit does not hold.

### Keys not seen accepted

A request with a key that this instance has not seen Freesolo accept also takes one unit from a second bucket of its client address: 600 per minute, `UNSEEN_KEY_HTTP_PER_CLIENT_PER_MIN` in `src/app.ts`. For an IPv6 address it also takes one unit from the bucket of its /48 network: 3000 per minute, `UNSEEN_KEY_HTTP_PER_IPV6_48_PER_MIN`. The unit is spent even when nothing reaches Freesolo, for example for a tool list or for a start with a forged confirmation token. Without this limit a new made-up key with every request would get past the other limits, because each new key starts a new per-key count and a request that reaches nobody costs nothing in the rejected-key limit.

- Over the limit the answer is `429` with `Retry-After` and a JSON-RPC error, never a `401`. The log reason is `unseen_keys_rate_limited`.
- The limit is larger than the 120 for requests with no key because many people can share one outgoing address, such as the addresses that Claude.ai sends from, and each of them sends a few requests before Freesolo has accepted the key.
- Keys that Freesolo accepted on this instance are counted per key only.

## One quote, one job

A confirmation token is a signed statement, so the same token can be sent twice: by a client that repeats a call after a lost answer, or by two calls at the same moment. The start tool in core therefore asks a start gate before it sends a real start. The gate remembers used quotes and lets one start per key run at a time.

This server builds a new context for every HTTP request, so the gate cannot live in the context. `createApp` makes one gate and every request of that app instance uses it. On one instance, one quote starts at most one job, whichever connection the second call comes from. The second call gets an error result that says the quote was already used.

Instances do not share memory. For a start that reaches another instance, the start tool also reads the job list before it sends. That check is in core and is described in `docs/DECISIONS.md`. It only sees jobs that already exist. While a first start request is still on its way (up to 60 seconds), plus the time until its job shows in the list, the same token sent to another instance can start a second job, and that job is charged.

The gate holds ids of used quotes until they expire, at most 50,000. The ids are built from hashes. The gate never holds a key.

## What is logged

One JSON line per tool call, one per call to Freesolo and one per refused request, written with `console.log`:

```json
{"ts":"2026-12-20T12:00:00.000Z","event":"upstream","backend":"flash","route":"me","method":"GET","status":200,"duration_ms":41,"attempt":1,"key":"3f9a0c1d2e4b"}
{"ts":"2026-12-20T12:00:00.050Z","event":"tool","tool":"freesolo_whoami","outcome":"ok","upstream_status":200,"duration_ms":45,"key":"3f9a0c1d2e4b"}
```

- The tool line has the time, the tool name, the outcome, the kind of error if there was one, the status Freesolo answered with, and the duration.
- The upstream line has the backend (which Freesolo service), the route name, the method, the status, the duration and the attempt number. `status` is a number, or `timeout` or `network` when no answer came.
- `key` is the first 12 characters of a salted SHA-256 hash of the API key. It is `none` when no key was sent.
- `route` is the name of a route in the code, never a path with ids in it. In a line for a refused request it is `/mcp`, `/mcp/readonly`, `/`, `/health`, `other` for any other path, or `unknown`.
- A refused request gets one line with a fixed reason, for example `{"event":"http","route":"/mcp","status":403,"reason":"origin_not_allowed"}`. The reasons are `origin_not_allowed`, `key_in_url`, `body_too_large`, `body_unreadable`, `batch_not_supported`, `http_rate_limited`, `unseen_keys_rate_limited`, `rejected_keys_rate_limited`, `blocked_401` and `internal_error`.
- A request that the MCP library rejects gets one line with a fixed label, for example `{"event":"sdk_error","name":"Error","reason":"envelope-invalid"}`.

Never logged: the key, any header, the query string, tool arguments, request bodies, response bodies, error messages, client addresses.

The landing page at `GET /` says the same in its privacy section. Keep the two in step when the log lines change.

Kept in memory between requests, on one instance, and never written anywhere: the rate limit counters, the salted hashes of keys that Freesolo accepted, the ids of used quotes, and a short cache of the Flash health answer for `/health`. None of it holds a key or a client address.

The hosting provider keeps its own request logs. This project does not control those. Leave log drains and request tracing off unless you know what they record.

## Run it locally

```sh
corepack pnpm --filter @freesolo-mcp/server-http run dev
```

This starts `src/dev-server.ts` on `http://127.0.0.1:8787`. Set `PORT` to use another port. The server listens on 127.0.0.1 only and refuses requests whose `Host` header is not `127.0.0.1` or `localhost` with that port.

Checks that touch nothing outside your machine:

```sh
curl -i http://127.0.0.1:8787/
curl -i http://127.0.0.1:8787/mcp
curl -s -X POST http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:8787/mcp --transport http --method tools/list
```

`GET /health` calls the public Flash health route. A tool call with a key goes to the real Freesolo API, and the billable tools can cost money, exactly as on the hosted server.

The Inspector web page must use its proxy connection. A direct connection from the browser needs CORS headers, which this server does not send. If the proxy forwards an `Origin` header, add it, for example `MCP_ALLOWED_ORIGINS=http://localhost:6274`.

The tests use a fake `fetch` and never reach Freesolo:

```sh
corepack pnpm vitest run packages/server-http
```

## Deploy to Vercel

Files that matter:

- `vercel.json`: no framework, the build and install commands, a 300 second limit for the function, and a rewrite of every path to `/api/index`.
- `api/index.js`: one line that re-exports `dist/vercel.js`.
- `dist/vercel.js`: written by `pnpm run build` (tsup). One file with core and every dependency bundled in, so Vercel does not have to compile TypeScript or follow workspace links.
- `public/`: holds only `robots.txt`. Without this folder Vercel would serve the package's source files as static files.

Steps:

1. Create a Vercel project from the repository. Set **Root Directory** to `packages/server-http`. Leave "Include files outside the root directory in the Build Step" on, because the build reads `packages/core`.
2. Framework preset: Other. `vercel.json` already sets this.
3. Node version: 24.x. `package.json` sets this with `engines.node`.
4. The repository pins its pnpm version with `packageManager`. Set `ENABLE_EXPERIMENTAL_COREPACK=1` on the project so Vercel uses that version.
5. Set the environment values from the table below.
6. Deploy. The first deployment of a new Vercel project goes to production.
7. Run the checks below against your own deployment.
8. Give users the production domain, with the path `/mcp`. Do not put a redirect in front of it. Claude drops the `Authorization` header when it follows a redirect to another host. Preview addresses can be behind Vercel's Deployment Protection and then do not work in Claude.ai.

### Environment values

| Name                  | Type   | Meaning                                                                                                                                                                                                                                                                   |
| --------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KEY_HASH_SALT`       | Secret | Salt for the key hashes in logs and rate limit counters. 16 bytes or more. If it is missing, each server instance makes a random one, and hashes then differ between instances and after a restart.                                                                       |
| `CONFIRMATION_SECRET` | Secret | Signs the confirmation token that a quote returns. 16 bytes or more. If it is missing, each server instance makes a random one. A quote made on one instance may then fail to confirm on another, and the user has to ask for a new quote. Set it on any real deployment. |
| `MCP_ALLOWED_ORIGINS` | Plain  | Comma separated origins, for example `https://claude.ai,https://claude.com`. Replaces the default list. The server's own origin is always allowed. A bare host name means https.                                                                                          |
| `RATE_LIMIT_PER_MIN`  | Plain  | Tool calls per minute for each key. Default 120.                                                                                                                                                                                                                          |

Make a secret with `openssl rand -hex 32`.

Do not set `FREESOLO_API_KEY`, `FREESOLO_BASE_URL`, `FLASH_API_URL` or `FREESOLO_SERVE_URL`. The server does not read them, and a deployment has no reason to hold a Freesolo key.

After a change to an environment value, deploy again. Running deployments keep the old values.

### Checks after a deploy

Replace `HOST` with your own deployment. None of these needs a key.

```sh
curl -i https://HOST/health          # 200, JSON. confirmation_secret and key_hash_salt say "configured", warnings is empty.
curl -i https://HOST/                # 200, HTML
curl -i https://HOST/mcp             # 405, Allow: POST
curl -i 'https://HOST/health?api_key=x'                     # 400, a key in the URL is refused on every path
curl -i https://HOST/.well-known/oauth-protected-resource    # 404
curl -i -X POST https://HOST/mcp \
  -H 'Origin: https://evil.example' -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'        # 403
curl -s -X POST https://HOST/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'        # 200, a list of tools
curl -i -X POST https://HOST/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]'      # 400, batches are not supported
```

### Not yet checked on a real deployment

Nothing in this package has been deployed. These points come from the Vercel documentation and need one look after the first deploy:

- That the function sees the public path (`/mcp`, `/health`) after the rewrite, not `/api/index`. If `/health` answers `404`, this is the cause.
- That the build command runs before Vercel bundles `api/index.js`, so `dist/vercel.js` exists.
- Which `Origin` header, if any, Claude.ai sends. If Claude.ai cannot connect, look for `"reason":"origin_not_allowed"` in the function logs and add the origin to `MCP_ALLOWED_ORIGINS`.

## Other hosts

`createApp` needs only web-standard APIs. A Cloudflare Worker entry would look like this. It has not been run.

```ts
import { type App, createApp, type HostedEnv, pickEnv } from '@freesolo-mcp/server-http';

let app: App | undefined;

export default {
  fetch(request: Request, env: Record<string, string | undefined>): Promise<Response> {
    app ??= createApp({
      env: pickEnv(env) satisfies HostedEnv,
      // Cloudflare sets this header itself. A caller cannot forge it. It can hold an IPv6
      // address. The limits count an IPv6 address as its /64 network, and the two limits on
      // keys not seen accepted also count its /48 network.
      clientAddress: (req) => req.headers.get('cf-connecting-ip') ?? undefined,
    });
    return app.fetch(request);
  },
};
```

On Workers, set the compatibility date to 2026-12-22 or later, or add the `fetch_redirect_error` flag. Core relies on `redirect: "error"` so the key can never follow a redirect to another host.

On any host that does not overwrite `x-real-ip` and `x-forwarded-for`, pass `clientAddress`. The default reads those two headers, which is right for Vercel. Whatever `clientAddress` returns, an IPv6 address is counted as its /64 network, because one client can send from any address in its /64 and would otherwise get a new bucket with each request. The two limits on keys not seen accepted also count its /48 network, because a client that holds a /56 or a /48 could otherwise get a new bucket with each /64.
