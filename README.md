# FlowQueue

FlowQueue is a background job queue with capacity-aware workers, retries with exponential backoff, a dead-letter list with replay, and HMAC-signed webhooks for job events. It runs on one Node process and one SQLite file, and comes with a React dashboard to watch queues, inspect jobs, replay failures and check webhook deliveries.

It is meant for teams that want a small, inspectable queue next to their application database instead of operating a separate broker, and for anyone who wants to read a compact implementation of reservation, lease and retry logic.

[![CI](https://github.com/Taan1el/flowqueue/actions/workflows/ci.yml/badge.svg)](https://github.com/Taan1el/flowqueue/actions/workflows/ci.yml)
[![Pages](https://github.com/Taan1el/flowqueue/actions/workflows/pages.yml/badge.svg)](https://github.com/Taan1el/flowqueue/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Live demo:** https://taan1el.github.io/flowqueue/

The demo runs entirely in your browser. A small in-page engine applies the same queue rules as the server (slot reservation, backoff, dead-lettering, replay and the dashboard metrics come from `shared/queue-logic.ts`) over a fixed set of sample queues, jobs and webhook deliveries. billing-webhooks also starts with a day of finished charge webhooks (quiet at night, busier around midday, a renewal burst about 40 minutes ago and a nightly billing run seven hours ago, with a few rate-limited first runs that succeed on retry), so the planner has real traffic to measure. The history is the same on every load. Nothing is sent over the network.

## Use it with your own data

The Pages build is also a local tool for sizing and tuning a queue from your own job history. Open the demo, choose **Your workspace** under Data source and import a file. There is no server, no account and no key.

**What to import.**
- A job history CSV with one row per finished job and the header `job_id,queue,enqueued_at,started_at,finished_at,status,attempts`, plus an optional `priority` column. Columns may come in any order and extra columns are ignored. `status` is `ok`, `failed` or `dead`. Times are ISO 8601 or epoch milliseconds; a time with no zone is read as UTC. `started_at` and `finished_at` are those of the last run, so a run is `finished_at` minus `started_at`, and a job that ran once waited `started_at` minus `enqueued_at`. A byte order mark, CRLF line ends and quoted values (also with line breaks inside them) are fine.
- Or a durations file with one `duration_ms` number per line (the `duration_ms` header line is optional). It has no arrival times, so you can enter the jobs per minute and the jobs in the busiest minute by hand.

A minority of bad rows is skipped and listed with its line number in the file; a file where half the rows or more are bad is refused with the first problem. Files up to 25 MB (about 400,000 rows) are accepted, with a message that names the limit when a file is over it, and files over 256 KB are read in a worker so the page stays responsive. Importing a queue again replaces it after the import dialog says which saved queues it replaces.

**What you get.** For each queue: the jobs per minute and the busiest minute, run time at p50, p95 and p99, the share of runs that failed, the share of jobs that ended dead, the attempts per job and the wait of jobs that ran once. The existing planner is then filled from the file (busiest hour, busiest day or the whole history) and answers four questions:
- how many slots keep the 95th percentile wait under a target at the busiest minute (Erlang C, scaled for the spread of your run times, counting retries as extra runs);
- how large a backlog builds over the busiest 24 hours of your history at the Capacity you set, minute by minute;
- how long a burst of a chosen size takes to clear while steady traffic goes on;
- how long a job that keeps failing takes to reach the dead letters with the worker's backoff, at the median and the 95th percentile run time.

The plan exports as JSON (inputs, measured numbers and recommendations), the retry schedule as CSV and the backlog over the day as CSV.

**What stays on your machine.** Files are read in the browser and never uploaded. The workspace (what each import measured, not the rows, plus the planner settings you typed) is saved in this browser's IndexedDB. **Export workspace** writes it to a file and **Import job history > Workspace file** restores it; the page reminds you to back up after changes, and **Clear workspace** removes it. Sample data keeps working as before and is never touched by the workspace. The built page has a Content-Security-Policy that allows no other hosts, and it works offline after the first visit; a new version is offered with a Reload button and never applied on its own.

**What this is not.** It plans from files you give it. It does not sit in front of live queues and it cannot deliver webhooks from a browser. The wait and backlog figures are estimates from averages, the busiest minute and your run-time spread, not a replay of every job.

## Screenshot

![Operator console with queue tabs on the left, the jobs table in the middle and the event log on the right](docs/screenshots/01-dashboard.png)

More screenshots: [the job inspector](docs/screenshots/02-job-inspector.png), [dead letters and webhook deliveries](docs/screenshots/03-dead-letters-webhooks.png), [the dashboard at phone width](docs/screenshots/04-mobile.png), [the retry and capacity planner](docs/screenshots/05-planner.png).

## Features

- **Queues with capacity.** Each queue has a concurrency limit. A worker reserves only the free slots, so a queue never runs more jobs than its capacity, even with several worker processes on the same database.
- **Priorities and delays.** Jobs are ordered by priority (`high`, `normal`, `low`), then due time, then id. `delay_seconds` schedules a job for later.
- **Retries with backoff.** A failed run is retried after `backoff_base_sec * 2^(n-1)` seconds plus 0 or 1 second of jitter, until the job has used `max_retries` runs.
- **Dead letters and replay.** A job that used all of its runs moves to the dead letters with its error and full attempt history. Replaying it grants exactly one more run.
- **Worker leases.** A reserved job holds a lease. If the worker dies, the next poll returns the job to the queue and counts the lost run as a failed attempt.
- **Idempotency keys.** Enqueueing with a key that already exists returns the existing job instead of creating a second one.
- **Signed webhooks.** `job.completed`, `job.failed` and `job.dlq` are posted to subscribed endpoints with an `X-FlowQueue-Signature` HMAC-SHA256 header. Every delivery is logged with status, duration and signature.
- **Retry and capacity planner.** For the selected queue, enter jobs per minute, run time and the share of runs that fail to see the average slots in use, the capacity that keeps use at or under 80%, the share of jobs that end in the dead letters, and the full retry schedule with the worker's jitter. It warns when the queue cannot keep up, when runs outlast the lease, and when the worker's poll settings cap the start rate. The traffic fields start from what the queue did over a window picked above the summary (the last 15 minutes, hour or 24 hours; an hour by default): jobs created per minute, average run time and the share of finished runs that failed, with a button to go back to those measured values after editing. Switching the window reloads the numbers and refills the fields you have not typed in; a field the window has no data for goes back to its example value. When the busiest minute of that window saw more jobs than the average, the planner also shows the slots that minute would need, warns when it would outrun the capacity, and can size the plan for it in one click. A bar chart under the summary shows the jobs created in each minute of the window with the average as a dashed line, so the busiest minute can be read against the rest of the traffic; over 24 hours each bar is the busiest minute of a 24-minute span. Hovering a bar names its time and count, and on a touch screen a tap or drag selects a bar that stays in the readout after the finger lifts; from the keyboard, Tab focuses the chart, the left and right arrow keys step through the bars and Home and End jump to the first and last, with each bar read out to screen readers. A table lists every bar. Capacity and runs per job can be saved to the queue, and the schedule and plan (with the measured profile) export as CSV and JSON. The numbers are steady-state averages and assume each run fails independently; the busiest-minute row is the same average taken over that one minute, not a queueing simulation.
- **Job history planner.** Import a job history CSV or a durations file in the Pages build and size a queue from it: slots for a wait target, the backlog over the busiest day, burst drain time and dead-letter timing, all in the browser. See [Use it with your own data](#use-it-with-your-own-data).
- **Console.** A one-line telemetry bar, vertical queue tabs with depth, in-flight counts against capacity and pause controls, a jobs table with filters, search and Newer / Older pages of 50, a live event log (newest first), tabs under the table for dead letters, webhook deliveries, the enqueue form and the planner, and a job inspector with payload, result and attempts. Set in JetBrains Mono and Lexend with square corners and hairline rules.
- **Demo mode** for GitHub Pages that needs no server.

## Getting started

### Prerequisites

Node.js 22.13 or newer (the server uses the built-in `node:sqlite` module, which prints an experimental warning at start-up).

### Install

```bash
git clone https://github.com/Taan1el/flowqueue.git
cd flowqueue
npm install
```

### Run

```bash
npm run dev
```

This starts the API and worker on http://localhost:4000 and the Vite dev server on http://localhost:5173, which proxies `/api` to the server. On first start the database is created at `server/data/flowqueue.db` and filled with four sample queues, a few jobs and two webhook subscriptions.

To run the built version instead, the server serves the dashboard itself:

```bash
npm run build
npm start
```

Then open http://localhost:4000.

### Environment variables

Server (`server/.env.example`; the server reads the process environment, so export the values or use `node --env-file=.env`):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `DB_PATH` | `./data/flowqueue.db` | SQLite file, relative to the working directory |
| `LEASE_SECONDS` | `60` | How long a worker may hold a job before another poll recovers it |
| `WORKER_POLL_MS` | `1000` | Milliseconds between worker polls |
| `WORKER_BATCH_SIZE` | `5` | Most jobs one poll may reserve across all queues |
| `LOG_LEVEL` | `info` (`silent` under `NODE_ENV=test`) | One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. Logs are JSON lines on stdout |
| `TRUST_PROXY` | unset | How many reverse proxies sit in front of the server (a whole number, 1 to 10). Unset means the server is reached directly and `X-Forwarded-For` is ignored; it is never set to "trust everything" |
| `CORS_ORIGINS` | unset | Comma separated browser origins (for example `https://app.example.com`) allowed to call the API from another site. Unset turns CORS off. `*` and `null` are refused |
| `RATE_LIMIT_ENQUEUE_PER_MINUTE` | `600` | `POST /api/jobs` per client address |
| `RATE_LIMIT_REPLAY_PER_MINUTE` | `60` | `POST /api/jobs/:id/retry` per client address |
| `RATE_LIMIT_WEBHOOK_PER_MINUTE` | `30` | Webhook test sends and subscription creation per client address |
| `RATE_LIMIT_QUERY_PER_MINUTE` | `120` | Job search (`GET /api/jobs?search=`) and the queue profile per client address |
| `WEBHOOK_ALLOWED_HOSTS` | unset | Private destinations webhooks may reach: comma separated host names, IP addresses or CIDR ranges, for example `localhost,10.0.0.0/8` |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | How long a shutdown may take before the process exits anyway |

A bad value stops the server at start with a message that names the variable.

Client (`client/.env.example`, development only):

| Variable | Default | Meaning |
|---|---|---|
| `VITE_API_TARGET` | `http://localhost:4000` | Where the Vite dev server proxies `/api` |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API with worker and Vite dev server together |
| `npm run dev:server` / `npm run dev:client` | Either one alone |
| `npm run build` | Compiles the server and builds the dashboard |
| `npm run build:pages` | Builds the dashboard in demo mode with the `/flowqueue/` base path |
| `npm start` | Runs the compiled server, which also serves `client/dist` |
| `npm run lint` | Type-checks both workspaces |
| `npm test` | Server and client tests |

## How it works

```
React dashboard  --/api-->  Express routes --> controllers (validation) --> services
                                                                              |
                          worker poll loop (same process) ------------------>  repositories --> SQLite (WAL)
                                                                              |
                                           signed webhook deliveries <--------+
```

1. **Enqueue.** `POST /api/jobs` validates the body, resolves the queue by name, applies the idempotency key and stores the job as `queued` with its `run_at`.
2. **Reserve.** Each worker poll runs `BEGIN IMMEDIATE`, returns expired leases to the queue, then selects due jobs from unpaused queues. Per queue, only `concurrency - processing` jobs are eligible; the eligible jobs of all queues are ordered by priority, due time and id and cut to the batch size. Selected jobs become `processing` with `locked_by` and `locked_until` set, all in one transaction.
3. **Run.** The worker runs a handler for each reserved job. Handlers are looked up by job name in the `handlers` option of `WorkerService`; a job whose name has no handler runs a built-in simulated one (see limitations).
4. **Settle.** Completion or failure and the attempt record are written in one transaction, and only while the job is still `processing`. A late result from a worker that lost its lease is discarded.
5. **Retry or dead-letter.** On failure the job is requeued with backoff, or moved to `dlq` when it has used `max_retries` runs. Webhook events are posted in the background.

The rules that do not touch a database (priority weights, backoff, dead-letter and replay decisions, which jobs a poll may reserve, metrics definitions, the per-queue traffic profile, and the planner's retry schedule and capacity estimate) live in `shared/queue-logic.ts`. The server tests check them against the SQL implementation, and the demo engine in the browser uses the same functions.

Design records: [ADR-001 queue architecture](docs/adr/ADR-001-relational-task-queue-architecture.md), [ADR-002 backoff and dead letters](docs/adr/ADR-002-exponential-backoff-and-dlq-strategy.md), [ADR-003 webhook signatures](docs/adr/ADR-003-webhook-hmac-signatures-and-delivery-guarantees.md).

### Project layout

```
shared/                 types and queue-logic.ts, used by the server and the browser demo
server/src/
  app.ts                Express app factory, static serving of client/dist
  index.ts              entry point: reads the environment, starts API and worker
  db/                   connection, schema (with column migration), sample data
  repositories/         SQL for queues, jobs, attempts, webhooks
  services/             queue, worker, webhook and metrics logic
  controllers/ routes/  HTTP layer
  lib/                  config, input validation, problem+json, logger, address rules for webhook targets, shutdown
  middleware/           security headers, body limits, request log, rate limits, error handler
server/test/            API, worker, lease, webhook, shared-logic and static-serving tests
client/src/
  components/           header, telemetry bar, queue tabs, jobs table, event log, enqueue form, dead letters,
                        webhook panel, job inspector, demo banner
  local/                the Pages workspace: file readers (CSV, durations), measured stats, planner maths, IndexedDB workspace,
                        import worker, offline cache and update notice
  services/             api.ts (real), demoApi.ts (browser), index.ts (chooses by build mode)
  demo/engine.ts        in-browser queue engine for the Pages build
  styles/tokens.css     design tokens
  test/                 component, demo engine and helper tests
```

## API reference

Successful responses are `{ "success": true, "data": ... }`. Errors are `application/problem+json` (RFC 9457): `type`, `title`, `status`, `detail` and `instance` (the request id as `urn:flowqueue:request:<id>`), plus the earlier `success: false` and `error` fields. A server error never carries a stack trace, SQL or a file path in the body; the details are in the log. Invalid input returns 400, unknown ids 404, a replay of a job that is not dead-lettered 409, a body that is not JSON 415, a body over 256 KB 413, and a client over a rate limit 429 with `Retry-After`.

Every response carries an `X-Request-Id`; a valid one sent in the request (letters, digits, `.`, `_`, `-`, up to 64 characters) is kept and anything else is replaced. API responses are `Cache-Control: no-store`, and the server sends HSTS, `X-Content-Type-Options: nosniff`, a strict `Referrer-Policy`, a `Permissions-Policy` that turns off camera, microphone and geolocation, `Cross-Origin-Opener-Policy: same-origin` and, for the dashboard page, a Content-Security-Policy with no inline script.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/health` | Service status and uptime |
| `GET` | `/livez` | Liveness: answers 200 while the process runs, and touches nothing else |
| `GET` | `/readyz` | Readiness: 200 when the database answers, 503 when it does not and while the server is shutting down |
| `GET` | `/api/metrics` | Queued, running, completed today, failed attempts today, dead letters, average run time, jobs completed per minute over the last 10 minutes. "Today" starts at 00:00 UTC |
| `GET` | `/api/queues` | Queues with `active_jobs`, `queued_jobs` and `dlq_jobs` |
| `GET` | `/api/queues/:id/profile` | What the queue did over the last `window_minutes` (5 to 1440, default 60): `jobs_created`, `jobs_per_minute` (four decimals), `busiest_minute_jobs` and `busiest_minute_start` (the minute, counted back from now, with the most jobs created; `null` start when none were), `arrivals_per_minute` (jobs created in each minute of the window, oldest first, `window_minutes` entries) and `measured_at` (the end of the window), `finished_runs`, `failed_runs`, `failed_run_share` and `avg_run_ms` (the last two are `null` when no run finished) |
| `GET` | `/api/queues/:id` | One queue, with a strong `ETag` |
| `PATCH` | `/api/queues/:id` | Body with any of `is_paused` (boolean), `concurrency` (1 to 100), `max_retries` (1 to 20). Answers with the new `ETag`. Send `If-Match` with the tag you read to refuse the change (412) when someone else changed the queue since; without `If-Match` the change is applied as before |
| `POST` | `/api/jobs` | Enqueue. Body: `queue_name`, `name`, optional `payload` (object, up to 10 levels and 5,000 values), `priority`, `delay_seconds` (0 to 604800), `idempotency_key`, `max_retries` (1 to 20). Fields not listed are refused. The key can also be sent as an `Idempotency-Key` header. 201 when created, 200 with `meta.idempotent_duplicate: true` when the key exists. A key sent in the header and then reused for a different request is refused with 422 |
| `GET` | `/api/jobs` | Query: `queue_id`, `status` (`queued`, `processing`, `completed`, `dlq`), `priority`, `search` (name, payload or id), `limit` (1 to 200, default 50), and either `offset` or `cursor` (the `meta.next_cursor` of the previous page). Newest first. `meta.total` counts all matches, `meta.offset` is the position of the first row, `meta.next_cursor` is null on the last page. A cursor page stays on the same jobs while new ones arrive |
| `GET` | `/api/jobs/:id` | One job with `attempts_list` |
| `POST` | `/api/jobs/:id/retry` | Replay a dead-lettered job with one more run |
| `GET` | `/api/webhooks/subscriptions` | Subscriptions; the secret is masked |
| `POST` | `/api/webhooks/subscriptions` | Body: `name`, `url` (http or https, no user name or password, not a private, loopback or link-local address unless `WEBHOOK_ALLOWED_HOSTS` lists it), `secret`, `events` (1 to 50 names). The secret comes back masked as `********`, also in this answer |
| `GET` | `/api/webhooks/deliveries` | The 50 most recent deliveries |
| `POST` | `/api/webhooks/test` | Send one signed delivery now. Body: `subscription_id`, optional `event`, `payload` |
| `POST` | `/api/webhooks/test-receiver` | Sample endpoint that echoes the event and signature it receives; it does not verify them |

Webhook requests are `POST` with a JSON body `{ id, event, created_at, data }` and the headers `X-FlowQueue-Event`, `X-FlowQueue-Delivery` and `X-FlowQueue-Signature: sha256=<hex>`. The signature is the HMAC-SHA256 of the raw body keyed with the subscription secret. A receiver checks it like this:

```js
const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
const ok = expected.length === received.length &&
  crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
```

## Testing

```bash
npm test
```

516 tests: 269 on the server (Vitest and Supertest, in-memory SQLite) and 247 in the client (Vitest, React Testing Library). The server tests cover routes and input validation, ordering and capacity, backoff, dead-lettering and replay, leases, signatures and delivery, and check the shared rules against the SQL queries and the planner math. They also cover the response headers, body limits and problem+json errors, rate limits and CORS, ETag and If-Match, the probes and the shutdown order, schema upgrades from an old database, the Idempotency-Key header, the log redaction, and the webhook target rules against a real local receiver (a name that resolves to a private address, a redirect, a reply that is too large, a receiver that never answers). The client tests cover the main flows (filters, enqueueing, pausing, replay, the inspector, webhook tests, polling, planning from the measured profile, its window, its busiest minute and the arrivals chart, saving and exporting a plan) and run the whole app against the demo engine. They also cover the job history readers (byte order mark, CRLF, quotes, line numbers of skipped rows, size limits, the import worker and its fallback), the measured stats and the planner recommendations pinned against a synthetic fixture worked out by hand, the plan export read back against a recomputation, the IndexedDB workspace (revision checks, an unreadable record, the workspace file with path-and-value messages), a failed write and the persistent storage request, focus after a replay or a cleared workspace, the enqueue form error summary, and the Pages build itself (Content-Security-Policy, precache list, network-first page, cache clean-up). Tests use fake clocks and injected fetch and timers; none of them sleep.

The client suite includes automated accessibility checks (axe, WCAG 2 A and AA rules) for the queue tabs, the jobs table, the dead letters, webhooks, enqueue and planner tabs, the event log, the job inspector, the workspace bar, the import dialogs and the history console with its planner. jsdom cannot compute colors, so color contrast is checked outside it, from computed values in a real browser.

CI runs lint, tests, `build` and `build:pages` on Node 22 and 24, then builds the Docker image and checks that the container answers `/api/health`, `/livez` and `/readyz`, sends a Content-Security-Policy and serves the dashboard.

## Deployment

### Docker

```bash
docker compose up --build
```

The image builds the server and the dashboard, runs as the unprivileged `node` user, and serves both on http://localhost:4000. Its health check calls `/livez`. On SIGTERM or SIGINT the server reports not ready, stops taking requests, lets running jobs and webhook deliveries finish, closes the database and exits, and exits anyway after `SHUTDOWN_TIMEOUT_MS`. The SQLite file is `/app/data/flowqueue.db` on the `flowqueue-data` volume. The Dockerfile was written against the build output layout (`server/dist/server/src/index.js`); the CI docker job starts the image and requests both the API and the dashboard.

### GitHub Pages

`.github/workflows/pages.yml` builds `npm run build:pages` and deploys `client/dist` once the repository is public (the deploy job is skipped while it is private). The build uses base path `/flowqueue/` and demo mode; run `npx vite preview --mode pages` from `client/` to check it locally.

## Design notes and limitations

- **No authentication.** Anyone who can reach the API can enqueue, pause queues, replay jobs and read payloads. Webhook secrets are never returned or logged. Webhook URLs are checked when a subscription is created and again before every delivery: private, loopback, link-local, multicast and reserved addresses are refused (including IPv6 forms that carry an IPv4 address), the name is resolved at connect time and every address it resolves to is checked, redirects are not followed, a request times out after 6 seconds and only the first 16 KB of a reply is read. `WEBHOOK_ALLOWED_HOSTS` opens specific private targets on purpose; the seeded sample subscription points at `localhost`, so it is refused until `localhost` is listed (`docker-compose.yml` lists it). The rate limits are per client address and kept in memory, so they reset on restart. Keep the server on a private network or behind your own gateway.
- **Handlers are simulated unless you register real ones.** The built-in handler waits 150 ms and returns a made-up result chosen from the job name (`email`, `invoice`/`charge`, `report`); it fails on purpose when the payload has `should_fail: true` or `simulate_error: true`. Real handlers are registered in code through the `handlers` option of `WorkerService`; there is no plugin loading and no way to configure handlers over the API.
- **`max_retries` counts runs.** A job with `max_retries: 3` runs at most three times.
- **Webhooks are sent once.** A failed delivery is logged (status 504 for network errors and 6 s timeouts) and not retried. Replays of a captured request are possible because the signature has no timestamp.
- **Leases have no heartbeat.** A handler that runs longer than `LEASE_SECONDS` can be started again elsewhere, and its late result is discarded. Lease recovery does not send webhook events. Jobs that were `processing` before the lock columns existed are not recovered automatically.
- **One SQLite file.** Several processes can share the file on one host (the capacity tests cover two connections), but not over a network file system. Every state change is a disk write; throughput has not been measured.
- **Queues come from the sample data.** There is no endpoint or screen to create or delete queues, and subscriptions can only be added through the API.
- **Idempotency keys are global and permanent.** A repeated key returns the first job across all queues. Sent in the body, it does so even if the payload differs. Sent in the `Idempotency-Key` header, a repeat with a different request is refused with 422. There is no 409 for a request still in flight: enqueueing is one synchronous write, so a second request with the same key always sees the first one finished.
- **The dashboard polls every 3 seconds** and shows 50 matching jobs at a time in a frame that scrolls on its own, with Newer and Older buttons for the rest. The buttons page with the API's `created_at` cursor, so an open older page keeps its rows while new jobs arrive and only its range moves ("53 to 102" after two arrivals). Jobs that leave the filters, such as a queued job completing under a Queued filter, still drop out of an open page. Going back to the newest page shows the latest jobs, so any jobs between that page and the older page left open are reached again with Older.
- **`node:sqlite` is experimental** in Node 22 and 24 and prints a warning.
- **Demo mode** simulates the worker in the page. Webhook deliveries are generated locally with real HMAC-SHA256 signatures, but no request leaves the browser.

## Roadmap

- Retry webhook deliveries with backoff and a delivery id receivers can deduplicate on.
- Lease heartbeats so long handlers can extend their lease.
- API key for write requests.
- Create and delete queues, and add subscriptions, from the dashboard.
- Recurring (cron-style) jobs.
- Measure and publish throughput numbers for a typical single-host setup.

## License

MIT, see [LICENSE](LICENSE).
