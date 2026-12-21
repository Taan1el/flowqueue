# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.3.0] - 2026-12-21

### Added
- `GET /livez` (the process is up) and `GET /readyz` (the database answers; 503 while the server shuts down). `/api/health` stays. The container health check now calls `/livez`.
- `GET /api/queues/:id` returns one queue with a strong `ETag`. `PATCH /api/queues/:id` returns the new tag and honors `If-Match`, answering 412 when the queue changed since it was read. A request without `If-Match` is applied as before.
- `POST /api/jobs` accepts an `Idempotency-Key` header. A repeat of the key returns the first job (200); a repeat with a different request is refused with 422.
- Server settings `LOG_LEVEL`, `TRUST_PROXY`, `CORS_ORIGINS`, `RATE_LIMIT_ENQUEUE_PER_MINUTE`, `RATE_LIMIT_REPLAY_PER_MINUTE`, `RATE_LIMIT_WEBHOOK_PER_MINUTE`, `RATE_LIMIT_QUERY_PER_MINUTE`, `WEBHOOK_ALLOWED_HOSTS` and `SHUTDOWN_TIMEOUT_MS`, checked when the server starts.
- The enqueue form shows a "There is a problem" summary after a failed send. Focus moves to it, each line links to its field, the same words show beside the field, the page title starts with "Error: ", and nothing that was typed is lost.
- The workspace asks the browser for persistent storage after its first save and says plainly whether the browser agreed. A full browser store now says to export a backup file and free space, and that the data on screen is not lost until the page closes.

### Changed
- API errors are `application/problem+json` with `type`, `title`, `status`, `detail` and `instance` (the request id). The earlier `success` and `error` fields are still there. A server error returns a generic body; the stack stays in the log.
- Request bodies over 256 KB get 413 and bodies that are not JSON get 415. Enqueue, queue updates, subscriptions and the webhook test refuse fields they do not take, job lists refuse unknown query parameters, ids and search text have length limits, and a payload is limited to 10 levels and 5,000 values.
- The signing secret comes back as `********` and no longer shows its first four characters.
- The server writes JSON log lines with pino, one per request with a request id (a valid `X-Request-Id` is kept and echoed), and logs startup and shutdown. Credentials are redacted and query strings are not logged. `console` output is gone from the server.
- SQLite connections set `synchronous=NORMAL` along with WAL, a 5 second busy timeout and foreign keys. The schema is versioned with `PRAGMA user_version` (now 2), each step runs once in its own transaction, and a database from a newer build is refused.
- On SIGTERM or SIGINT the server reports not ready, stops taking requests, lets the running poll and webhook deliveries finish, closes the database and exits, and exits anyway after 10 seconds.
- Webhook deliveries read at most 16 KB of the reply and do not follow redirects. A blocked or failed delivery is recorded as status 504 with the reason.
- The dashboard build keeps fonts as files, so the server's Content-Security-Policy needs no data URLs.
- The arrivals chart has a visible line under its time axis that says a tap or a drag across the chart inspects a time span. Screen readers hear it with the chart description.

### Fixed
- After replaying a dead letter, closing the job inspector on a job that has left its list, or clearing the workspace, keyboard focus goes to the next item or a nearby control and no longer drops to the page body.
- A focused row in the jobs table is no longer hidden under the sticky header row.
- A drag across the arrivals chart on a touch screen keeps inspecting bars when the finger moves past the edge of the chart, and only the finger that started the drag moves the selection. Lifting or cancelling that touch ends the drag.
- The dashboard reads error answers sent as `application/problem+json`, and says what happened when a proxy answers with something that is not JSON, including how long to wait after a 429.

### Security
- Webhook URLs may not point at private, loopback, link-local, multicast or reserved addresses, may not carry a user name or password, and are checked when a subscription is created and before every delivery. The name is resolved when the connection opens and every address it returns is checked, so a name that changes its answer is refused. `WEBHOOK_ALLOWED_HOSTS` allows chosen hosts, addresses or ranges. The seeded sample subscription points at `localhost`, so `docker-compose.yml` lists it.
- Responses carry HSTS, `X-Content-Type-Options`, a strict `Referrer-Policy`, a `Permissions-Policy` that turns off camera, microphone and geolocation, `Cross-Origin-Opener-Policy: same-origin` and no `X-Powered-By`; API responses are `no-store`; the dashboard page has a Content-Security-Policy with no inline script and no plugins.
- Job enqueue, dead-letter replay, job search, the queue profile, webhook test sends and subscription creation are rate limited per client address, answering 429 with `Retry-After`.
- CORS is off unless `CORS_ORIGINS` lists exact origins; it used to answer every origin. `TRUST_PROXY` takes a hop count and the server never trusts every forwarded address.
- Updated the packages Express pulls in (`body-parser`, `proxy-addr`, `qs`) so `npm audit --omit=dev` reports nothing.
- The image ignores `node_modules`, build output and env files at every level of the tree.

## [1.2.0] - 2026-12-13

### Added
- The Pages build has a Data source switch between Sample data and Your workspace. The sample demo works as before and is never overwritten; the workspace holds what you import. A line under the switch always says that data stays in this browser and that the page plans from files, does not sit in front of live queues and cannot deliver webhooks.
- Import a job history CSV (`job_id,queue,enqueued_at,started_at,finished_at,status,attempts`, optional `priority`) or a durations file (one `duration_ms` per line, with the jobs per minute and busiest minute typed in by hand). Times are ISO 8601 or epoch milliseconds, a byte order mark, CRLF line ends and quoted values are read, and a minority of bad rows is skipped and listed with its real line number. A file where half the rows or more are bad is refused with the first problem. Files over 25 MB or 400,000 rows are refused with a message that names the limit, and files over 256 KB are read in a worker.
- Per queue, an import measures the jobs per minute and the busiest minute, run time at p50, p95 and p99, the failed-run share, the dead share, the attempts per job and the wait of jobs that ran once. The workspace keeps these totals, not the rows.
- The planner can be fed from an import: busiest hour, busiest day or the whole history fill jobs per minute, run time and failed runs, and the busiest minute can size the plan. New sections answer how many slots keep the 95th percentile wait under a target at the busiest minute, how large a backlog builds over the busiest 24 hours at the chosen Capacity, how long a burst of a given size takes to clear and how long a job that keeps failing takes to be dead-lettered at the median and 95th percentile run time.
- The plan exports as JSON with its inputs, the measured numbers and the recommendations; the retry schedule and the backlog over the day export as CSV.
- The workspace is saved in IndexedDB with a versioned schema, writes that other tabs cannot overwrite unseen, and a readable message with a working Clear workspace when the saved data cannot be read. Planner settings are saved per queue. Export workspace and Import job history > Workspace file back it up and restore it, an import that replaces saved queues or the whole workspace says what it replaces before it does, and a quiet reminder asks for a backup after changes.
- The Pages build has a Content-Security-Policy that allows no other hosts, a web app manifest and an offline service worker. The app page is fetched from the network first with the cached copy as the offline fallback, a new version is offered with a "A new version is ready." notice and a Reload button, and the page never reloads by itself.

### Fixed
- On a touch screen, tapping or dragging across the arrivals chart selects a bar, and the readout keeps its time and count after the finger lifts instead of jumping back to the busiest bar. The arrow keys then step on from that bar.
- A bar reached with the arrow keys stays selected when the mouse passes over the chart and leaves again; hovering shows other bars only while the pointer is over them.
- Exported plan and schedule files get a safe file name when a queue name holds characters such as a slash.

## [1.1.0] - 2026-12-12

### Added
- A Planner tab under the jobs table. For the selected queue it estimates average slots in use, the capacity for 80% use, runs per job and the dead-letter share from jobs per minute, run time and failed-run share, and lists the retry schedule with the worker's 0 or 1 second jitter. It warns when the queue cannot keep up, when runs outlast the lease and when the worker's poll settings limit starts. Capacity and runs per job can be saved to the queue; the schedule exports as CSV and the plan as JSON.
- `GET /api/queues/:id/profile` reports what a queue did over a trailing window (5 to 1440 minutes, default 60): jobs created per minute, finished and failed runs, the failed-run share and the average run time. The in-browser demo answers the same call from its own jobs.
- The planner fills jobs per minute, run time and failed runs from the last hour of the selected queue, says what it measured, keeps any value typed before the numbers arrive, and has a "Use measured values" button to restore them. The exported plan includes the measured profile. Figures too small for their precision, such as slots in use under light traffic, read "< 0.01" instead of 0.
- The queue profile also reports the busiest minute of the window (`busiest_minute_jobs` and `busiest_minute_start`, counted back from now). When that minute is above the average, the planner shows the slots in use and the capacity for 80% use at that rate, warns when the burst would outrun the capacity or push it past 80%, and has a "Size for the busiest minute" button that fills jobs per minute with it. The exported plan includes the busiest-minute result.
- The planner can measure traffic over the last 15 minutes, hour or 24 hours. Switching the window reloads the profile and refills the traffic fields that were not typed in, and a field the new window has no data for goes back to its example value instead of keeping the previous window's number.
- The queue profile returns `arrivals_per_minute`, the jobs created in each minute of the window (oldest first), and `measured_at`, the end of the window. The planner draws them as a bar chart under the measured summary with the average rate as a dashed line; over 24 hours each bar is the busiest minute of a 24-minute span. Hovering a bar names its time and count, and the bars are also listed in a table. Quiet windows show no chart.
- The arrivals chart can be read from the keyboard. Tab focuses it with the accent outline, the left and right arrow keys step through the bars, Home and End jump to the first and last, and the time and count of the bar reached are announced to screen readers. Switching the window or the queue starts again from the busiest bar.
- `planRetrySchedule` and `planCapacity` in `shared/queue-logic.ts`, built on the same backoff and dead-letter rules as the worker.
- The in-browser demo starts billing-webhooks with a day of finished charge webhooks: quieter at night, busier around midday, a renewal burst about 40 minutes ago and a nightly billing run seven hours ago, with a few rate-limited first runs that succeed after the queue backoff. The planner's arrivals chart and busiest-minute sizing now have real traffic to measure in the demo. The server's sample data is unchanged.
- Newer and Older buttons under the jobs table step through every matching job 50 at a time; the note above the table names the range shown ("Showing 51 to 100, newest first."). The buttons page with a cursor, so an open older page holds its rows while jobs arrive and its range moves down ("Showing 53 to 102"). Changing a filter returns to the newest page, the event log keeps showing the newest activity while an older page is open, and a refresh of the same page keeps the table's scroll position. The in-browser demo accepts `limit` and `offset` with the server's bounds.
- `GET /api/jobs` accepts a `cursor` taken from `meta.next_cursor` and returns the jobs after that one, newest first. Unlike `offset`, a cursor page keeps the same jobs while new ones arrive. Responses report `meta.offset`, the position of the first job, also for cursor requests, and `meta.next_cursor`, which is null on the last page. A cursor with an offset, or a cursor that is not valid, is a 400. The in-browser demo applies the same rules.
- The demo page has a description, a theme color, social sharing tags and a favicon.

### Changed
- The jobs table scrolls inside its own frame with a sticky header, so the dead letters, webhooks, enqueue and planner tabs stay about one screen below the list however many jobs match.
- When more jobs match than the table holds, the note above it says so ("593 jobs match the filters. Showing the newest 50."), and a single match reads "1 job matches".
- New visual identity: the dashboard is now an operator console. Queues are vertical tabs on the left, the selected queue's jobs fill the middle, and a newest-first event log runs down the right. Dead letters, webhook deliveries and the enqueue form moved into tabs under the jobs table, and the stats strip became a single telemetry line. Text is set in JetBrains Mono and Lexend on a pale green-grey page with square corners, hairline rules and square status marks. The tabs can be moved between with the arrow keys.

### Fixed
- At phone width the jobs table no longer breaks job names one or two letters per line or cuts off its right-hand columns. Names wrap only after an underscore, dot or dash, the queue and run time move under the job name, and Replay shows only its icon, so the table fits a 390 px screen without sideways scrolling.
- The queue profile reports jobs per minute with four decimals instead of two, so a few jobs over a long window (3 in 24 hours is 0.0021) no longer read as 0 per minute or prefill the planner with 0.
- The jobs table, the attempts table and the payload, result and error blocks in the job inspector can now be scrolled with the keyboard on narrow screens, with a name for screen readers and the accent focus outline.

## [1.0.0] - 2026-10-02

### Added
- Job queue on SQLite (`node:sqlite`, WAL mode) with named queues, per-queue concurrency, priorities (`high`, `normal`, `low`), delayed jobs and idempotency keys.
- Worker that reserves due jobs in one `BEGIN IMMEDIATE` transaction and only takes the free slots of each queue, so a queue never runs more jobs than its capacity, even across several connections.
- Retries with exponential backoff and a small jitter, a dead-letter list with replay, and a full attempt history per job.
- Worker leases: a job whose worker died is returned to the queue when its lease expires, and the lost run counts as a failed attempt. A late result from a worker that lost its lease is discarded. `LEASE_SECONDS` sets the lease length.
- `handlers` option on `WorkerService` for registering real job handlers by job name.
- Signed webhooks for `job.completed`, `job.failed` and `job.dlq` with an `X-FlowQueue-Signature` HMAC-SHA256 header, a delivery log, a test-delivery endpoint and a sample receiver endpoint.
- Input validation on every write endpoint, with 400, 404 and 409 responses instead of generic errors.
- `shared/queue-logic.ts` with the pure queue rules (priority weights, backoff, dead-lettering, replay budget, reservation order, metrics) used by both the server and the browser demo.
- React dashboard: stats strip, queues table, jobs table with filters and search, enqueue form, dead letters, webhook deliveries and a job inspector.
- In-browser demo mode for GitHub Pages with deterministic sample data, served under `/flowqueue/`, with a demo bar and a reset action.
- Docker image and Compose file, GitHub Actions CI (lint, tests, build, Pages build and a Docker smoke test on Node 22 and 24) and a Pages workflow.
- Server and client test suites, including fake-clock tests for retries, leases and the demo engine.
- MIT license, `.env.example` files for the server and the client, and architecture decision records.

### Changed
- Redesigned the dashboard with a light paper theme and one teal accent, Sora, Geist and Geist Mono fonts, tables with status dots instead of cards, a single stats strip, and an enqueue form beside the jobs table instead of a modal. Emoji, gradients and shadows were removed.
- Job and queue API errors now carry the right HTTP status: unknown queue 404, replay of a job that is not dead-lettered 409, malformed input 400.
- `GET /api/webhooks/subscriptions` and subscription creation no longer return the signing secret, only its first characters.

### Fixed
- The `start` script and the Docker entry point pointed at `dist/index.js`, but the build writes `dist/server/src/index.js`.
- The Docker image did not contain a server route for the dashboard, so `/` returned 404. The server now serves `client/dist` when it exists.
- `.gitignore` started with a byte order mark and only matched a top-level `data/` folder, so the SQLite file written to `server/data/` was not ignored.
- "Completed today" counted every completed job ever, and "failed today" counted every failed attempt ever. Both now count from 00:00 UTC.
- Replaying a dead-lettered job left it with no runs to spare, so it failed once and went straight back to the dead letters. A replay now grants one more run.
- Replay accepted a `failed` status that no code ever sets; only dead-lettered jobs can be replayed.
- Searching for `%` or `_` matched every job because LIKE wildcards were not escaped.
- Invalid enqueue bodies (negative delay, unknown priority, non-object payload) and unknown queues produced 500 responses or stored bad values.
- Signature verification now compares lengths before `timingSafeEqual`.
- The seeded webhook delivery carried a made-up signature; it is now a real HMAC of its body.
- The enqueue form sent the default queue name instead of the queue shown first in the list until the user touched the field.
- Removed claims the code could not back: sub-millisecond polling, "zero lost tasks", at-least-once webhook delivery and signature verification in the sample receiver.
