# Backend integration benchmark

Run from the repository with its pinned Bun dependencies installed. No device, Metro, native build, personal database, or existing account is used. The real `createCheckIn`, `runSync`, and `createSnapbackTransport` execute against Snapback HTTP. This adapts `tests/backend/domain-convergence.test.js`.

```sh
# small local harness proof, not performance evidence
bun scripts/performance/backend-benchmark.ts --smoke

# quantitative local run: 30 samples per single-write condition, 3 per backlog size
# warmups are additional samples, retained and flagged in raw JSON
bun scripts/performance/backend-benchmark.ts --repeat=30 --warmup=3 --backlog-repeat=3 --backlogs=10,50,100

# focused correctness checks for the benchmark itself
bun test scripts/performance/backend-support.test.js
```

The default host is an ephemeral Snapback development server with an in-memory server database. It binds locally, runs without a watcher, and is stopped on exit. Its readiness/provenance requests made internally by `startDev` are outside application HTTP evidence. SDK auth, metadata, uploads, queries, and retries use the metered fetch. Output defaults to a new private JSON file under `.artifacts/fullstack/performance/`. Explicit `--output=path.json` refuses overwrites. Raw samples are checkpointed after each trial; a hard process kill can still lose the current trial.

For a persisted release comparison, deploy an isolated staging directory with the current schema, then pass it explicitly. The harness starts and stops its own `startServe` process. It does not deploy, reset, or delete the supplied directory, and each run leaves a new synthetic account there. Never point two processes at the same deployment directory.

```sh
# choose a new empty directory exclusively owned by this run
bunx snapback4 deploy /absolute/path/to/new/isolated-release --staging
bun scripts/performance/backend-benchmark.ts --deployment=/absolute/path/to/new/isolated-release --repeat=30 --warmup=3 --backlog-repeat=3 --backlogs=10,50,100
```

Remote execution must be initiated by the operator. No remote run was used to validate this harness. The remote mode always signs up a new random account, accepts no supplied credentials, and caps the entire run at 150 check-ins and 3,000 HTTP attempts, including warmups/replay. Defaults remain three repetitions, one warmup, one backlog repetition of size three. Explicit 30 repetitions are supported. Backlogs are capped at ten each in remote mode. Every HTTP request is serialized, including SDK metadata and multipart requests. Any HTTP refusal or overload aborts the run rather than retrying load. Credentials and session remain in memory only; no account identifiers, passwords, tokens, headers, request/response bodies, or exception messages are written to evidence. Remote accounts remain on the server; no account-deletion API is invoked.

```sh
# operator only: intentionally creates a new small synthetic account
bun scripts/performance/backend-benchmark.ts --remote-low-load --url=https://habits.ramimaalouf.com --repeat=30 --warmup=1 --backlog-repeat=1 --backlogs=3
```

Every sample records monotonic start/end times and durations, domain row counts, outbox depth immediately after local commit, uploaded/applied record counts, safe error classifications, and HTTP attempts/bytes/status/refusal codes by route. Individual HTTP events retain their sample phase. Summary distributions exclude warmups and failed samples, group backlog sizes separately, and report min, median, max, and nearest-rank p95 only with at least 20 successful non-warmup samples. Smaller groups emit `p95Ms: null`; raw observations remain available. Three backlog samples do not provide a tail estimate.

The timed boundaries are:

- `local_commit`: awaited command transaction on private file-backed `node:sqlite` through Bun, using DELETE journal and FULL synchronous. File reopen afterward verifies committed check-ins and an empty drained outbox. This is a SQLite durability boundary, not a power-loss experiment or native Expo SQLite timing.
- `serverAcknowledgedAtMs`: return of the last real transport upload, after all associated record HTTP acknowledgments. Source fetch/apply follows as part of `source_sync`. Command-to-ack includes the separately timed `outbox_probe` SQL count between commit and upload. Each sync settling pass also includes one outbox-count probe. These are instrumented harness timings, not an independent server disk-fsync measurement.
- `incremental_second_client_apply`: the real engine applies changes to a persistent already-synced second database. `commandToSecondClientApplyMs` includes local commit, source upload/fetch/apply, and this explicit peer poll. It excludes live observation scheduling, UI rendering, and app coordinator work.
- `fresh_second_client_bootstrap`: separately timed full bootstrap into a fresh empty database and new SDK connection, after incremental apply. Database initialization is prepared before the command. This span includes account initialization, metadata, all historical records, and apply. It is not incremental peer delay.
- `local_query_list_active_boards`, `warm_api_profile_rtt`, and `empty_sync`: separate local query, real API request, and no-change engine pass. Empty sync asserts zero uploaded/applied records and drained outbox.
- `disabled_sync_attempt` and `offline_sync_attempt`: zero real HTTP sends, pending outbox retained, then one explicit reconnect using a new source SDK connection. Offline is an artificial fetch failure, not a measured network outage. Reconnect and acknowledgment timings for these conditions include the deliberate failure/enable/connection-replacement steps; compare `local_commit` for local responsiveness.
- `replay_upload` and `replay_apply`: replay the exact captured records through the real transport and reset the fresh client's change token to force a full refetch/reapply. Ledger rows must remain identical, all three databases must converge on the exercised domain tables, and every outbox must be empty. Replay costs are separate from normal acknowledgment/apply timings.

HTTP byte counts are serialized request payload and decoded response payload sizes. They exclude headers, TLS, compression and transport framing. The meter buffers response bodies, counts bytes, and reconstructs responses for the SDK. `networkMs` includes actual fetch and complete response read, so it is HTTP round-trip service time, not pure propagation latency. `serialNonNetworkMs` subtracts serialized HTTP time and artificial delay from a span; it includes SQL, SDK, hashing, queueing, and metering overhead, not pure CPU time. Unknown paths are redacted; known app API routes and `/schema` are counted individually.

All modes deliberately permit only one HTTP request inflight, including the app adapter's normally parallel multipart uploads. This is a controlled serialized benchmark; it can overstate multipart runtime relative to the app. Keep that constraint when comparing local and remote runs. `--latency-ms=N` optionally inserts a fixed artificial delay before each actual fetch. Its measured sleep duration is recorded separately from HTTP `networkMs`; do not present it as observed network RTT. It defaults to zero.

Conditions rotate deterministically by repetition instead of running in three groups. Backlog sizes rotate within each repetition too. Each command advances a fixed logical date by one day, earning one coin without daily-cap saturation. The single board/account dataset grows across trials, so bootstrap time, admission costs, and later repetitions have a known growth confounder. Counts and sample order are evidence; this does not provide a constant-size randomized experiment. Source and incremental-peer connections are warm except explicit offline/disabled reconnects; fresh bootstrap connections are cold. Native connections, background effects, UI, concurrency, power loss, real outage recovery, and production load capacity are outside this benchmark.

Request timeout defaults to 10 seconds, each sample has a 120-second deadline, and the entire run has a 15-minute deadline. On abort, active SDK clients close and HTTP stops. There is no coordinator retry scheduler or large seeded sample generator. A successful `up_to_date` engine pass can create follow-up repair outbox rows during paginated apply; each sync operation permits at most three successful passes to drain those rows. Every pass remains inside the timed span and its outcome is retained. An error is never retried by the benchmark. SDK attempts remain visible and bounded by deadlines/request caps. Failures stop the run, retain safe raw evidence, and return exit 1. Temporary local databases and host logs live in a private directory and are removed at exit. Public production work must remain a small serial integration measurement, not a stress test.
