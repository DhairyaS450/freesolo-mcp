# Phase 0 findings

Date: 2026-12-20. Flash control plane version at the time: 1.5.102.

How this was checked:

- `scripts/snapshot-openapi.ts` saved both OpenAPI documents to this folder.
- `scripts/phase0-probe.ts` called every read route in PRD section 7 and three dry runs with a real user key. It sent no other write. The scrubbed responses are in `fixtures/`.
- The Flash CLI source (Apache-2.0) and the Freesolo docs were read for anything the probe could not reach.

Each claim below is marked **live** (seen in a real response), **spec** (from the OpenAPI document), or **source** (from the CLI source or docs, not called).

The probe compared the account before and after its dry runs: balance 0 to 0 cents, free run available to available, jobs 1 to 1, deployments 0 to 0. Nothing changed.

## Routes with no fixture, and why

The test account has no manual Flash runs and no environments of its own, so these could not be called with a real id:

| Route | Reason |
|-|-|
| `GET /v1/runs/{run_id}` (success) | No runs exist. The 404 shape is captured. |
| `GET /v1/runs/{run_id}/logs` (success) | Same. The 404 shape is captured. |
| `GET /v1/runs/{run_id}/checkpoints` | Same. |
| `GET /v1/runs/{run_id}/deploy` (success) | Same. The 404 shape is captured. |
| `POST /v1/runs/{run_id}/deploy` dry run | Same. The body shape comes from the CLI source. |
| `GET /v1/env-files/{env_id}` (success) | No own environment. The demo environment answers 403. |

Never called, on purpose: any real start, real deploy, chat (billed per token, no dry run), message, stop, resume, cancel, undeploy, project create, upload.

## U1. Response shapes

All **live** unless marked.

- `GET /v1/health`: `{ok, service, version, capabilities, control_plane, training_providers}`.
- `GET /v1/me`: `{kind: "freesolo_api_key", key_prefix, email, user_id, org_id, org_slug, org_name, api_key_id}`.
- `GET /api/auth/verify`: `{ok, user_id, org_id, org: {id, slug, name}, org_slug, org_name, api_key_id, email}`.
- `GET /v1/models`: `{models: [{id, display_name, params, params_b, algos, quant, thinking: "none" | "hybrid", min_vram_gb, sft_min_vram_gb, grpo_min_vram_gb, min_disk_gb, recommended_gpu, notes, serving: {gpu, serve_model_id, ...}}]}`.
- `GET /v1/envs`: `{environments: []}`. The key is `environments`, not `envs`. Item shape not seen (**spec**).
- `GET /v1/runs`: `{runs: []}`. Item shape not seen (**spec**). The route takes no query parameters, so `limit` and `status` are applied by the tool.
- `GET /v1/deployments`: `{deployments: []}`. Item shape from **source**: `run_id, model, openai_model, endpoint_name, openai_base_url, checkpoint_id, checkpoint_step, state, verified_at, deployment_generation, updated_at, error, detail`.
- `GET /api/projects`: a bare array of `{id, name, description, created_at, train_mode: "agent" | "manual"}`.
- `GET /api/projects/{id}`: `{id, name, description, created_at}`. Not wrapped.
- `GET /api/billing/credits`: `{ok, balanceCents, hasCard, autoTopupEnabled, autoTopupAmountCents, freeRunAvailable, jobPriceCents: {"<model id>": cents}}`. Prices seen: 7500 for the 0.8B, 4B and 9B models, 10000 for the 27B and 35B models.
- `GET /api/training/researcher-models`: `{models: [{id, label, provider, enabled, default, observedRuns, elo, eloGames}]}`. No prices in this response.
- Quote (`POST /api/training/jobs` with `dryRun: true`): HTTP **200**, `{ok: true, dryRun: true, trainingTaskId, environment: null, quote: {priceCents, listPriceCents, freeRun, affordable, credits: {balanceCents, hasCard, autoTopupEnabled, autoTopupAmountCents}}}`. With the free run available, `priceCents` is 0 and `listPriceCents` is the normal price.
- `GET /api/training/jobs`: `{ok, jobs: [...]}`.
- Job object: the fields in PRD 7.1, confirmed. `result` holds `runs: [{run_id, algorithm, state, score, score_checkpoint, started_at, ended_at, scored_at}]`, `status`, `summary`, `end_reason`, `checkpoint_id`, `score_metric`, `baseline_score`, `frontier_score`, `frontier_model`, `baseline_scored_at`, `frontier_scored_at`, `hours_limit`, `hours_elapsed`, `training_open`, `gpu_hours_used`, `gpu_hours_budget`, `remaining_gpu_hours`, `active_gpu_count`, `waiting_gpu_count`. Times inside `result` are epoch seconds. Times on the job are ISO strings.
- `GET /api/training/jobs/{id}/page`: `{ok, job, jobs, messages, activity}`.
- Message: `{id, content, author: "user" | "agent", createdAt, deliveredAt, answeredAt}`.
- Activity row: `{id, org_id, training_job_id, content, created_at}`, newest first.
- `GET /api/traces/projects`: `{projects: [{id, name, updated_at}]}`.
- `GET /api/traces/export`: `{records, traces, skipped, format}`. A `records` item is `{input, output}`. A `prompts` item is `{input}`. A `raw` item is `{id, created_at, project_id, model, trace_title, metadata, score, success, scorers_data, spans}`.

Error shapes (**live**):

| Case | Status | Body |
|-|-|-|
| Platform, no key or bad key | 401 | `{"detail": "Unauthorized"}` |
| Flash, no key or bad key | 401 | `{"detail": "invalid or missing API key; ..."}` |
| Platform, unknown job | 404 | `{"detail": "Training job not found"}` |
| Platform, unknown project | 404 | `{"detail": "project not found"}` |
| Platform, malformed id | 422 | FastAPI list, `loc: ["path", "project_id"]`, `type: "uuid_parsing"` |
| Platform, prompt too short | 422 | FastAPI list, `loc: ["body", "prompt"]`, `type: "string_too_short"` |
| Flash, unknown run | 404 | `{"detail": "unknown run_id: <id>"}` |
| Platform, job deploy for an unknown run | 404 | `{"detail": "The deployment service doesn't know this run."}` |
| Flash, environment in another namespace | 403 | `{"detail": "you can only download environments in your own namespace (...)"}` |

## U2. How a pending agent question looks

**Live, partly answered.** A message has no "question" flag and no role beyond `author`. The only extra fields are `deliveredAt` and `answeredAt`. In the demo thread the user message has `deliveredAt` set and `answeredAt` null, and the agent reply has both null. No real pending question exists on the account, so what `answeredAt` looks like on a question is not known yet.

The `needs_attention` rule used until Phase 4:

1. The job status is `blocked`. Or
2. the job is `queued` or `running`, the newest message is from the agent, and it contains a question mark.

The rule lives in one function, `needsAttention` in `packages/core/src/tools/shared.ts`. **Deferred to Phase 4:** confirm it against a real question and check whether `answeredAt` gives a cleaner signal.

## U3. Is the dashboard demo job readable through the API?

**Live: yes.** The "Support desk" job is returned by `GET /api/training/jobs`, by the single job route, by `/page` and by `/messages`. It is mapped onto the account's own project. Its deployment routes answer 404 ("The deployment service doesn't know this run."), for both the status read and the deploy dry run, so it cannot be deployed.

The demo environment `n-a/example/example` is not readable: 403, own namespace only.

## U4. Chat with a deployed checkpoint

**Not called. Chat is billed per token and has no dry run.** From **source** and docs:

- `POST https://api.freesolo.co/v1/chat/completions` is the trace recording proxy. Nothing in the CLI calls it for inference.
- A deployed Agent Training checkpoint answers on the serving host: `POST {deployment.openai_base_url}/chat/completions`, where the base is `https://serve.freesolo.co/v1` in production, with `model` set to the checkpoint id and the user's key as the Bearer token.
- A deployed checkpoint of a manual Flash run answers on `POST https://flash.freesolo.co/v1/runs/{run_id}/chat`. Flash answers 404 for run ids that came from Agent Training jobs.

What `freesolo_chat` does: it reads `GET /v1/runs/{run_id}/deploy` first, which is free. If Flash knows the run it uses the Flash chat route. If Flash answers 404 it uses the serving host. It sends at most one billed request per call. **Deferred to Phase 4:** the first real chat.

## U5. Rate limits on the control APIs

**Not found.** The probe kept any `Retry-After`, `RateLimit-*` and `X-RateLimit-*` response header. None came back on any of its 40 recorded responses, and no request was limited. That is one short run, so it does not show where the limit is. The docs only state 600 requests per minute per org for hosted serving. The client honors `Retry-After` on 429 and 503 and retries GET requests at most twice.

## U6. Can a user key read every route? Are the org and project headers needed?

**Live: a user key reads every route in section 7 that could be reached. No extra header is needed.** From **source**: `X-Freesolo-Org-Id` and `X-Freesolo-Project-Id` are honored only for Freesolo's own internal key. This project never sends them.

Two routes are scoped more tightly than the PRD implied: environment files (own namespace only) and Flash run routes (own manual runs only, never Agent Training runs).

## Other things worth knowing

- **Credits can report `hasCard: true` together with `freeRunAvailable: true`.** The PRD appendix assumed the free run stays locked until a card is added, and did not say what happens after. With a card on file, a real start uses the free run when there is one, and a later paid job can be charged to the card. The credits and quote tools say so in their text.
- Percent-encoding the environment id into one path part works (`n-a%2Fexample%2Fexample`). The raw form with slashes gives the same answer.
- Dataset upload (**source**): `POST /api/training/datasets/upload-url` with `{projectId, fileName, size}` gives `{uploadUrl, path}`. The bytes go to `uploadUrl` with `PUT`, `Content-Type: application/octet-stream`, and no Authorization header.
- Both dry runs returned the same `trainingTaskId`. Whether a dry run creates a task row is not known. No job was created.

## Phase 4. One real job (CI triage, free run, 21 Dec 2026)

**Live.** One Agent Training job was started on the account's free run, at $0.00 (list price $75). What it showed:

- **Progress is not in `result` while a job runs.** `result` stays `null` until the job ends. Progress comes as a JSON string in `liveStatus`, and the same string is also sent as `message`. Its fields: `text` (the agent's current step), `turn`, `hours_elapsed`, `hours_limit`, `gpu_hours_used`, `gpu_hours_budget`, `remaining_gpu_hours`, `refunded_gpu_hours`, `active_gpu_count`, `waiting_gpu_count`, `training_open`, `checkpoint_id`, `runs` (each with `run_id`, `state`, `algorithm`, `started_at`, and once scored `score`, `scored_at`, `score_checkpoint`, `ended_at`), `score_metric`, `baseline_score`, `baseline_scored_at`, `frontier_score`, `frontier_scored_at`, `frontier_model`.
- Release 0.1.0 read scores only from `result`, so `freesolo_get_training_job` showed no scores while a job ran, and showed the raw JSON as the status message. 0.1.1 reads `liveStatus` (or `message`) for scores, adds a progress line, and shows the agent's current step instead of the raw object. The finished `result` still wins once the job ends.
- How 0.1.1 reads progress: it parses the object as Freesolo sent it, then removes the key from the parsed object, then shortens text. Removing the key first could break the JSON, because a step that ends in an `Authorization` header loses its closing quote. The metric and model names are written by the job, so 0.1.1 shows them in a data block, not in the plain Scores line. For a blocked job, the agent's own message is the blocking reason; the current step is used only when nothing else says why.
- Limits seen on this job: `hours_limit` 30 and `gpu_hours_budget` 24 for Qwen3.5-4B. The earlier demo job ended after about 6 hours. This one was still training after 12, with 20 runs, so the 6 hours in the PRD is not a fixed length.
- The untrained baseline and the frontier model both scored 0 on this job's metric (macro F1 over nine labels). The training agent's second message gives the reason: both wrote explanations instead of one label, and the task only accepts one exact label. So the 0 comes from the task's strict output format, not from a scoring fault.
- **How it ended.** The job succeeded after 26.5 hours, when it had used 23.88 of its 24 GPU hours (`end_reason` `gpu_budget`). It ran 32 training runs. The delivered checkpoint scored 0.8901 macro F1 (2,001 of 2,248 test logs right). Cost: $0.00 on the free run, and the balance stayed at $0.
- **The finished `result`.** It has `status`, `summary`, `end_reason`, `checkpoint_id`, `runs` (32 entries), `score_metric`, `baseline_score`, `frontier_model`, `frontier_score`, the scored-at times, and the same hour and GPU fields as `liveStatus`, including `refunded_gpu_hours` (10.43 here). It has no `best_score` field, so the best score comes from the scored runs. `message` holds the summary once the job ends.
- **`needs_attention` (U2) was not tested.** The agent sent 12 progress messages and asked no question, and the job was never `blocked`.
