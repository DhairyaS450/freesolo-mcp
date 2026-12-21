# API drift log

Places where the PRD and the live Freesolo API disagree. The live API wins (PRD section 0, rule 5).

"PRD" means this project's own design spec. It is not published. Section numbers are kept so the choices can be traced.

Each entry: what the PRD said, what is true, what this project does about it. All entries were found on 2026-12-20 during Phase 0 unless a date is given. Evidence is in `FINDINGS.md` and `fixtures/`.

## API

| # | PRD said | What is true | What this project does |
|-|-|-|-|
| 1 | Chat is `POST /v1/chat/completions` on `api.freesolo.co` (7.1, 10.5). | That route is the trace recording proxy. Deployed checkpoints answer on the serving host, `https://serve.freesolo.co/v1/chat/completions`. Not called live, taken from the CLI source and docs. | A third fixed host, `serve.freesolo.co`, with one allowed route. The key is only ever sent to the three known hosts. A deployment that reports another inference address is refused. |
| 2 | Flash `/v1/runs/{id}/chat` is the fallback chat route. | It is the only chat route for manual Flash runs, and it answers 404 for Agent Training checkpoints. | `freesolo_chat` reads the run's deployment first (free), then picks one route. It never sends two billed requests. |
| 3 | A dry run returns `{ok, dryRun, ...}` (status not stated, spec says 202). | A dry run returns HTTP 200. | Any 2xx with `dryRun: true` and no `job` is a quote. Anything else is refused as a quote. |
| 4 | `quote` shape unknown. | `{priceCents, listPriceCents, freeRun, affordable, credits}`. With the free run, `priceCents` is 0. | The quote tool shows both the charge and the list price. |
| 5 | Credits: the free run is locked until a card is added (Appendix A). | Credits can report `hasCard: true` with `freeRunAvailable: true`. A paid job can then be charged to the card. | Credits and quote text say when a card is on file and that it may be charged. |
| 6 | `GET /v1/envs` returns published environments. | The key is `environments`. | The client accepts `environments`, `envs`, or a bare array. |
| 7 | `GET /v1/runs` and the logs route page on the server. | `/v1/runs` takes no query parameters. Logs take a byte `offset` only. | `limit`, `status` and `tail_lines` are applied in the tool. |
| 8 | Environment files are readable by id. | Only environments in the caller's own namespace. The demo environment answers 403. | The 403 reason is passed through. |
| 9 | `GET /api/projects/{id}` "may be wrapped as `{project}`". | It is not wrapped. | The client accepts both. |
| 10 | Messages are `{messages: []}` with unknown item shape. | Items are `{id, content, author, createdAt, deliveredAt, answeredAt}`. No question flag. | See the `needs_attention` rule in `FINDINGS.md`, U2. |
| 11 | `GET /api/training/researcher-models` returns models "with prices". | No prices in that response. Prices per base model are in the credits response. | `freesolo_get_credits` shows the price list. |
| 12 | Send `X-Freesolo-Org-Id` and `X-Freesolo-Project-Id` if needed (7.2). | Not needed. Honored only for Freesolo's internal key. | Never sent. |
| 13 | There is an undeploy tool for checkpoints (10.5). | Only for manual Flash runs. No API route undeploys an Agent Training checkpoint. | `freesolo_undeploy_checkpoint` explains this on a Flash 404 and points to the dashboard. |
| 14 | The demo job may be a UI-only fixture (U3). | It is readable through the API but cannot be deployed. | Used as a read fixture. Deploy tools explain the 404. |
| 14a | Job scores and progress are in the job's `result` (10.2). Found 2026-12-21 on the Phase 4 job. | `result` is `null` until the job ends. While it runs, progress and scores are a JSON string in `liveStatus`, also sent as `message`. | Since 0.1.1, `freesolo_get_training_job` reads scores and progress from `liveStatus` (or `message`) while the job runs, and never shows the raw object. |

## MCP SDK, clients and hosting

| # | PRD said | What is true | What this project does |
|-|-|-|-|
| 15 | "Official MCP TypeScript SDK (latest stable)". | The stable line is version 2, split into `@modelcontextprotocol/server` and `@modelcontextprotocol/client`. It serves the 2026-07-28 revision and 2025 clients from one factory. | Built on `@modelcontextprotocol/server` 2.6. |
| 16 | Node 20+ everywhere (6.1). | The published stdio server runs on Node 20. The test tooling needs Node 22. Vercel no longer offers Node 20. | CI builds on 22 and 24 and starts the built server on 20. The hosted package pins Node 24. |
| 17 | Optional headers `X-Freesolo-Mcp-Mode` and `X-Freesolo-Max-Job-Usd` select the mode (8.2). | Claude.ai custom connectors cannot send custom header names. | A second address, `POST /mcp/readonly`, forces read-only mode. The headers still work for clients that can send them. |
| 18 | The key is sent as `Authorization: Bearer fslo_...` (8.2). | Some clients send the bare key, or `X-Api-Key`. | All three forms are accepted. A key anywhere in the URL is refused. |
| 19 | Reject a bad key with an auth error. | A 401 with `WWW-Authenticate` makes Claude start an OAuth flow that cannot succeed. | The hosted server never answers 401. A missing or rejected key is a tool result with `isError: true`. |
| 20 | Trace export may run for 300 seconds (6.3). | Claude clients give up on a tool call after 240 seconds. | The export timeout is 230 seconds. |
| 21 | Rate limit of 120 tool calls per minute per key (8.2). | A stateless server on shared instances cannot count exactly. | The limit is best effort per instance and the README says so. |
