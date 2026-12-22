# freesolo-mcp

An MCP server and Claude Code plugin for [Freesolo](https://freesolo.co): check credits, price and start Agent Training jobs, follow them, answer the training agent, deploy a checkpoint and chat with it, all from a chat client.

**Unofficial. Community-built. Not affiliated with, endorsed by, or supported by Freesolo.** It calls the same public API routes that Freesolo's own open-source `flash` CLI calls. If Freesolo asks for a rename or a change, it will happen.

> Status: 0.1.1. The npm package is [`freesolo-mcp`](https://www.npmjs.com/package/freesolo-mcp) and the hosted server is `https://freesolo-mcp.vercel.app`.

## Quickstart

You need a Freesolo API key. Create one at [gym.freesolo.co](https://gym.freesolo.co) under Settings > API keys. Keys start with `fslo_`. Put it in the `FREESOLO_API_KEY` environment variable. Do not paste it into a chat.

### Claude Code

As a plugin (MCP server plus two skills and two commands):

```
claude plugin marketplace add DhairyaS450/freesolo-mcp
claude plugin install freesolo@freesolo-mcp
```

Or the MCP server alone:

```
claude mcp add freesolo -- npx -y freesolo-mcp
```

Both read `FREESOLO_API_KEY` from the environment Claude Code was started in. If you have used `flash login`, the server finds that saved login too.

Then ask: "Who am I on Freesolo, and how much credit do I have?"

### Claude.ai and Claude Desktop

Uses the hosted server. Open Settings > Connectors > Add custom connector.

- URL: `https://freesolo-mcp.vercel.app/mcp`
- Sign-in: choose **API key**, paste the key, send as `Authorization: Bearer`.
- If there is no API key choice: choose **No sign-in** and add a request header `authorization` with the value `Bearer <your key>`.

For a connector that can only read, use `https://freesolo-mcp.vercel.app/mcp/readonly`.

### Cursor

Local server, in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "freesolo": {
      "command": "npx",
      "args": ["-y", "freesolo-mcp"],
      "env": { "FREESOLO_API_KEY": "${env:FREESOLO_API_KEY}" }
    }
  }
}
```

Hosted server:

```json
{
  "mcpServers": {
    "freesolo": {
      "url": "https://freesolo-mcp.vercel.app/mcp",
      "headers": { "Authorization": "Bearer ${env:FREESOLO_API_KEY}" }
    }
  }
}
```

### Claude Code with the hosted server

In `.mcp.json`:

```json
{
  "mcpServers": {
    "freesolo": {
      "type": "http",
      "url": "https://freesolo-mcp.vercel.app/mcp",
      "headers": { "Authorization": "Bearer ${FREESOLO_API_KEY}" }
    }
  }
}
```

## Demo

The plugin was tested on one real Agent Training job, started from Claude Code on the account's free run. The job trained Qwen3.5-4B to sort failing CI logs into nine causes. It ran for 26.5 hours and 32 training runs, and the delivered checkpoint scored 0.890 macro F1 on 2,248 test logs. A video of those sessions will be linked here.

## Tools

All tool names start with `freesolo_`. Every tool returns short text plus structured data with ids.

| Group | Tool | Kind | What it does |
|-|-|-|-|
| Account | `freesolo_whoami` | read | Check the key. Show the account, the Flash version and this server's settings. |
| | `freesolo_get_credits` | read | Balance, free run, card on file, job prices. |
| | `freesolo_list_models` | read | Base models and researcher models. |
| | `freesolo_list_projects` | read | Projects and their mode. |
| | `freesolo_create_project` | write | Create a project. |
| Agent Training | `freesolo_quote_training_job` | read | Price a job. Starts nothing. Returns a confirmation token. |
| | `freesolo_start_training_job` | **paid** | Start a job. Needs the token from a fresh quote. |
| | `freesolo_list_training_jobs` | read | Recent jobs. |
| | `freesolo_get_training_job` | read | Digest of one job: status, needs attention, scores, checkpoint, recent activity, next step. |
| | `freesolo_get_job_messages` | read | The thread with the training agent. |
| | `freesolo_send_job_message` | write | Answer the training agent. |
| | `freesolo_stop_training_job` | write | Stop a job. |
| | `freesolo_resume_training_job` | write | Resume a stopped, failed or blocked job. |
| | `freesolo_deploy_training_job` | **paid** | Deploy a job's checkpoint. Dry run by default. |
| | `freesolo_get_job_deployment` | read | State of a job's deployment. |
| Manual runs | `freesolo_list_runs` | read | Flash runs. |
| | `freesolo_get_run` | read | One run. |
| | `freesolo_get_run_logs` | read | The last lines of a run's log. |
| | `freesolo_list_run_checkpoints` | read | Checkpoints of a run. |
| | `freesolo_cancel_run` | write | Cancel a run. |
| Environments | `freesolo_list_environments` | read | Published environments. |
| | `freesolo_get_environment_file` | read | List or read the files of one of your environments. |
| Serving | `freesolo_list_deployments` | read | Deployed checkpoints of manual runs. |
| | `freesolo_deploy_checkpoint` | **paid** | Deploy a run checkpoint. Dry run by default. |
| | `freesolo_undeploy_checkpoint` | write | Undeploy a run checkpoint. |
| | `freesolo_chat` | **paid** | Send one chat request to a deployed checkpoint. |
| Traces | `freesolo_list_trace_projects` | read | Projects that have traces. |
| | `freesolo_export_traces` | read | Export recent traces. |

Prompts: `train_a_model` and `check_my_jobs`.

The Claude Code plugin adds the skills `freesolo-train` and `freesolo-build-environment` and the commands `/freesolo:train` and `/freesolo:status`.

## Guardrails

Four tools can cost money: starting a job (a fixed price per base model, or your one free run), the two deploy tools (serving is billed per token once deployed), and chat (per token).

What the server does:

- **Quote before pay.** `freesolo_start_training_job` needs a `confirmation_token` from `freesolo_quote_training_job`. The token is signed, expires after 10 minutes, and is tied to the exact parameters and to your key. Before the real request the server asks for the price again and refuses if it went up, if the free run it quoted is gone, if you cannot afford it, or if any parameter changed. When files are uploaded first, it asks once more after the uploads.
- **One quote, one job.** A token starts at most one job. A second start with the same token is refused. Within one server process, starts for the same key run one at a time, so two starts there cannot both use the one free run.
- **Spend cap.** A job that costs more than `FREESOLO_MAX_JOB_USD` (default 100) is refused. A free run always passes. If the value is set but cannot be read as a number, every paid job is refused until it is fixed.
- **Never retry a paid request.** If the start request times out, the server does not send it again. It looks in your recent jobs for one new job with the same prompt and settings. A base model, researcher model, thinking or traces setting you left out counts as Freesolo's default. When exactly one such job is there, it reports that job. When it cannot be sure (more than one such job, none yet, or a job that also has a name, repository or environment you did not set), it says the outcome is unknown or uncertain and asks you to check again before you get a new quote. It never says a job was not started when it cannot know. A real deploy or chat call that ends with a server error says it may have gone through.
- **The start call has a time limit.** When a start has run for 145 seconds, waiting for another start included, the start request is not sent. That leaves room for the 60 second start request and one look at the job list before the client's 240 second limit. If the limit passes before the quote is used, the same `confirmation_token` still works in a new call.
- **Cancel is honored before money moves.** If your client cancels a call before the paid request is sent, the request is not sent. Once it is sent, it cannot be taken back.
- **Dry run by default.** Both deploy tools preview unless `dry_run` is set to `false`.
- **Read-only mode.** With `FREESOLO_MCP_MODE=read-only` the write and paid tools do not exist. They are not in the tool list.
- **No secrets in parameters.** No tool takes a secret. Job environment variables and project secrets are set in the Freesolo dashboard or with the `flash` CLI.
- **Redaction.** Your key, anything shaped like a Freesolo key, and `Authorization` values are removed from every result and error.
- **Untrusted content is labeled.** Job messages, activity, logs, environment files, traces and model replies are returned as marked data, and the tool descriptions tell the model not to follow instructions inside them. Text that imitates the markers is rewritten. Hidden tag characters (invisible to people, readable by models) are removed from every result. No tool calls another tool.
- **Allowlist of routes.** The server can only call a fixed list of routes on three Freesolo hosts. A second list of routes it must never call (billing changes, deletes, internal routes) is checked on every request.
- **File uploads are local only and fenced in.** Only the local server can upload dataset files. A file must be inside `FREESOLO_UPLOAD_ROOT`, must not be a dotfile, an env file, a key or a common credential file (browser login stores and keychains included; the list is not complete), must not be the Flash CLI config, and its first megabyte must not contain anything shaped like a Freesolo key. It is only uploaded after the token and price checks pass. All uploads of one start share a limit of 100 seconds. For larger data, put it in the repository the job reads or use the `flash` CLI.
- **No tool can create, change or delete an environment.**

What this does not guarantee:

- **It does not prove a human said yes.** A model that decides to call quote and then start can do so. The token guarantees that a price was fetched, that the parameters did not change after it, and that there is a clear paid step for clients that ask you to approve tool calls. Keep tool approval on in your client for the paid tools.
- The spend cap is per job. It is not a budget across jobs.
- "One quote, one job" and "one start at a time" are exact within one server process. The hosted server runs as several instances that share no memory, and you may run more than one local server with the same key (for example in two apps). Every start also reads your job list first and refuses when a job with the same inputs was created after the quote. That check only sees jobs that already exist: while a first start request is still on its way (up to a minute), the same token sent to another instance or process can start a second job. Two different free-run quotes started in two places at once can both pass the price check, and the second job is then charged its list price. The result says so on its first line.
- The spend cap does not apply to a free run, also not to its list price. If the free run is used up elsewhere between the last price check and the start, the job is charged its list price without a cap check, and the result warns you first.
- The local server sends your key to the address in `FREESOLO_BASE_URL`, `FLASH_API_URL` or `FREESOLO_SERVE_URL` when one of them is set. They exist for testing. The server says at startup and in `freesolo_whoami` when one is set and which host gets the key.
- Deploy and chat have no token step. Their protection is the dry-run default, the tool descriptions, and your client's approval prompt.
- Labeling untrusted content lowers the risk of prompt injection. It does not remove it.
- The checks run in this server. They are not enforced by Freesolo. Someone with your key can call the API directly.

If you only want to look, use read-only mode.

## Hosted server and your key

The hosted server exists for clients that cannot run a local process, such as Claude.ai.

- Your key travels in a request header on every call. The server forwards it to Freesolo and drops it when the request ends.
- It stores nothing on disk. No database, no sessions. In memory, each instance keeps rate limit counters, salted hashes of keys that Freesolo accepted (to tell working keys from made-up ones) and the ids of used quotes. It keeps no key and no client address.
- It logs one line per tool call (time, tool name, outcome, duration), one line per call it makes to Freesolo (which API, route name, method, status, duration, attempt), and one line with a fixed reason when it refuses a request. Lines carry the first 12 characters of a salted hash of the key, which is also what rate limiting uses. It never logs a request body, a response body, a header, a tool argument, or the key.
- It only talks to `api.freesolo.co`, `flash.freesolo.co` and `serve.freesolo.co`. A request cannot point it anywhere else.
- It cannot read files, so the `files` input does not exist there.
- This is an API key in a header. It is not MCP OAuth. The server passes your key through to Freesolo on your behalf.
- The rate limit is 120 tool calls per minute per key, counted per server instance, so it is approximate. A client address may send 20 keys Freesolo rejects; after that it gets HTTP 429, and one more key is allowed every 3 seconds. A rejected key means a 401, or a 403 when the key itself is checked, and one request pays for at most one. A 403 because a resource is not yours (for example an environment in another namespace) does not count against a key that already worked. Requests with a key the instance has not seen accepted are also limited to 600 per minute per address. An IPv6 address counts as its /64, and these two limits also count its /48 (200 rejected keys and 3000 requests per minute). A working key can get the 429 when more than 20 requests with it are in flight before Freesolo has accepted it. Keys that already worked on that instance are counted per key only.
- A JSON-RPC batch (a request body that is an array) is refused with HTTP 400. Send one request at a time.
- If a client can only send one of the two headers, `X-Api-Key` is used when `Authorization` holds no usable key.

You are trusting whoever runs the hosted server with your key while a request is in flight. If you would rather not, run the local server (`npx -y freesolo-mcp`), which talks to Freesolo directly, or host it yourself: see [packages/server-http](packages/server-http/README.md). The source for both is in this repository.

## Configuration

Local server (environment variables):

| Variable | Default | Meaning |
|-|-|-|
| `FREESOLO_API_KEY` | none | Your key. If unset, the saved `flash login` in `~/.flash/config.json` is used (read only). |
| `FREESOLO_MCP_MODE` | `standard` | `standard` or `read-only`. An unknown value means `read-only`. |
| `FREESOLO_MAX_JOB_USD` | `100` | Highest price of one training job, in dollars. |
| `FREESOLO_UPLOAD_ROOT` | current folder | Dataset files must be inside this folder. The server warns at startup when it is a drive root or your home folder. |
| `FLASH_DATA_DIR` | `~/.flash` | Where the `flash` CLI keeps its login. |
| `FREESOLO_BASE_URL`, `FLASH_API_URL`, `FREESOLO_SERVE_URL` | production | Other API hosts. HTTPS only, except localhost. For testing. |
| `FREESOLO_MCP_DEBUG` | off | `1` writes one log line per call to stderr. |

With no key the server still starts and lists its tools. Every call then explains how to set the key.

Hosted server (request headers):

| Header | Meaning |
|-|-|
| `Authorization: Bearer <key>` | Your key. A bare key and `X-Api-Key` are also accepted. A key anywhere in the URL, query or path, is refused. |
| `X-Freesolo-Mcp-Mode: read-only` | Read-only mode. Or use the `/mcp/readonly` address. |
| `X-Freesolo-Max-Job-Usd: <number>` | Spend cap for this client. |

## Limitations

- Freesolo ships often and this project is not theirs. A route can change without notice. A weekly job compares their OpenAPI documents with a saved copy and opens an issue when a route used here changes. Known differences are in [docs/api/DRIFT.md](docs/api/DRIFT.md).
- `freesolo_chat` and real deploys have not been run against the live API yet, because they cost money. Their request shapes come from Freesolo's CLI source and docs.
- The rule for "this job needs your attention" is a best guess until it has been seen on a real question from a training agent. See [docs/api/FINDINGS.md](docs/api/FINDINGS.md).
- A checkpoint from an Agent Training job cannot be undeployed through the API. Use the dashboard.
- No tool waits for a job. Ask again later, or use `/freesolo:status`.
- ChatGPT is not supported. It accepts only OAuth.
- Job environment variables, secrets, billing changes and environment uploads are out of scope on purpose.

## Development and testing

```
corepack pnpm install
corepack pnpm build
corepack pnpm test
corepack pnpm lint
corepack pnpm typecheck
```

Node 22 or newer for development. The built local server runs on Node 20.3 or newer.

- `packages/core`: API clients, guardrails, tools. No transport code.
- `packages/server-stdio`: the local server, published as `freesolo-mcp`.
- `packages/server-http`: the hosted server. Web-standard `Request` to `Response`.
- `plugin`: the Claude Code plugin.
- `docs/api`: OpenAPI snapshots, scrubbed real responses, findings, drift log.

Run the local server from source: `node packages/server-stdio/dist/cli.js` after a build.

Tests never touch the real API. Every HTTP call goes to a fake that fails the test on an unexpected request, so no test can spend money.

`LIVE=1 corepack pnpm smoke:live` runs the read tools and dry runs against the real API with your key. It refuses, in code, to send anything except GET requests and dry-run POSTs, and it checks that your balance, free run, jobs and deployments are unchanged afterwards. It never runs in CI.

Design notes are in [docs/DECISIONS.md](docs/DECISIONS.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The built server bundles third-party software. The build writes the license texts to `packages/server-stdio/dist/THIRD_PARTY_LICENSES.txt`.
