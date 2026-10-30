# Habit System: local app versus Snapback integration

Measured October 30, 2026. The experiment collected 320 measured native check-ins across eight successful Release workloads, three idle trials, and separate real-backend cohorts.

The installed integration showed little local-commit overhead with sync disabled. With sync enabled, local commit medians were about 3.0-3.7 ms slower in two matched runs, roughly 21% each. Oracle acknowledged a check-in in 119 ms median; a polled second client applied it in 226 ms. The largest demonstrated sensitivity is our serial upload design: 100 queued check-ins took 16.80 seconds when an artificial 50 ms wait was added to every request.

## What the experiment can answer

The app keeps SQLite as its local source of truth. A user command commits locally and appends to the outbox; network synchronization happens separately. The useful comparison therefore has two questions: whether installing and running the integration makes local work slower, and how much time and traffic it takes to replicate committed work.

The baseline is the original Habit System with cloud sync disabled. It is not an iCloud-versus-Snapback comparison. The fullstack control has Snapback disabled; its online condition has Snapback configured and running. Both retain the same local domain and persistence architecture. These are different product revisions, so any difference is the total integration difference, not an isolated SDK instruction cost.

Backend measurements exercise the actual app commands, sync engine and Snapback adapter through a controlled host harness. They are explicitly separate from native Expo SQLite and Hermes measurements. They evaluate our use of Snapback's online APIs, not Snapback's own native offline replication runtime. No Convex, Supabase or Firebase implementation was benchmarked.

## Backend latency

One coin-earning check-in generates three replicated records: check-in, immutable habit action and coin ledger entry. Each cohort below contains 30 successful measured single-check-in trials, with one warmup per condition excluded. Local and Oracle cohorts use the same sequence and account growth. Conditions rotate; datasets grow, and the two cohorts ran at different times on different server hardware and network paths.

| Boundary | Local persisted server median | Local p95 | Oracle HTTPS median | Oracle p95 |
| --- | ---: | ---: | ---: | ---: |
| Local command commit, host SQLite | 1.51 ms | 3.43 ms | 1.48 ms | 2.27 ms |
| Command start to final upload acknowledgment | 7.48 ms | 12.01 ms | 119.02 ms | 188.22 ms |
| Complete source sync pass | 8.01 ms | 14.73 ms | 171.42 ms | 238.53 ms |
| Command start to incremental peer apply | 12.04 ms | 21.67 ms | 226.49 ms | 298.63 ms |
| Warm profile API request | 0.64 ms | 0.95 ms | 48.49 ms | 106.79 ms |
| Empty sync pass | 0.83 ms | 2.45 ms | 48.84 ms | 78.54 ms |

The local commit performs no HTTP requests. These results demonstrate the separation of local persistence from network completion in this harness. They do not establish native UI responsiveness or contention during background sync.

Acknowledgment means the final upload call returned successfully. It is not an independent probe of server disk fsync. Command-to-ack includes one separately measured outbox-count query before upload, median 0.014 ms locally and 0.013 ms on the Oracle cohort. Complete source sync additionally fetches and applies changes. Peer apply explicitly polls a persistent second client after source sync; it does not include live-observer wakeup latency, app scheduling or rendering. Medians of component spans must not be added to reconstruct a median end-to-end time.

Fresh bootstrap into an empty second database was separately timed: 25.79 ms local median and 110.92 ms Oracle median, with p95 42.16 and 227.29 ms. Each sample had progressively more history, so these aggregate figures describe this growing experiment, not a fixed-size first-login promise.

## Where the network delay appears

The same authenticated profile query and synthetic account were measured over three paths to the same Oracle backend. Paths rotated, with three warmups and 30 measured queries per path.

| Path | Median | p95 |
| --- | ---: | ---: |
| Public HTTPS endpoint | 48.45 ms | 98.89 ms |
| Encrypted SSH tunnel directly to backend | 8.05 ms | 10.55 ms |
| Encrypted SSH tunnel through the socket bridge | 7.88 ms | 10.94 ms |

This makes the public request path a strong investigation target. It does not prove that Traefik consumes 40 ms: TLS, connection reuse, client transport and routing differ between the paths. The socket bridge alone did not reproduce the median public-path delay. An unauthenticated root request had about 8 ms median latency, but it performs different work and is not a database benchmark.

## Offline backlog and request amplification

The larger backlog experiment uses the local persisted release, avoiding production load. The ordinary local figures are medians of three trials per size. The delayed column is one illustrative trial per size with an artificial 50 ms wait before every serialized HTTP request, not an observed mobile-network measurement.

| Check-ins queued | Replicated records | Source HTTP requests | Local source sync median | With artificial 50 ms per request |
| --- | ---: | ---: | ---: | ---: |
| 10 | 30 | 31 | 38.75 ms | 1,755.98 ms |
| 50 | 150 | 151 | 195.93 ms | 8,387.01 ms |
| 100 | 300 | 302 | 389.76 ms | 16,796.55 ms |

The artificial waits alone account for about 15.37 seconds of the 16.80-second 100-check-in run. That is direct evidence of sensitivity to request count. It is not evidence that Snapback needs 16 seconds of server computation. No p95 is reported for these small cohorts.

A normal single-check-in source pass sends four requests: three uploads and one changes query. Its median request payload is about 3.38 KB and decoded response payload about 7.81 KB. A 100-check-in source pass sends roughly 336 KB and receives 756 KB. These counts exclude HTTP headers, TLS, framing and compression. Our schema returns full rows on upload and our source then reads changes; that response shape is an application choice. The harness deliberately serializes all requests, including multipart requests that the adapter would ordinarily parallelize. The measured workloads use inline records.

The framework conclusion is a need for an efficient, easy-to-use batched ingestion path and examples that preserve per-record validation, identity and replay semantics. The immediate application change to test is batching our uploads and returning minimal acknowledgments. This experiment does not establish that Snapback cannot implement such a mutation today.

## Offline correctness and operational footprint

The disabled and artificial-offline conditions retained pending outbox entries without sending HTTP, then converged after an explicit reconnect. In the Oracle cohort, their host local-commit medians were 1.60 ms disabled and 1.47 ms artificial-offline. Explicit reconnect source-sync medians were 183.94 and 182.97 ms. This does not measure airplane mode, automatic retry backoff, process death or OS background delivery.

The primary local and Oracle cohorts each passed 95 trials including warmups. The larger local cohort passed 117; the delayed illustration passed six. Every completed trial checked database convergence, drained queues, durable file reopen and replay without duplicate ledger entries. The Oracle run recorded 1,517 HTTP attempts, of which 31 were deliberately rejected locally by the artificial-offline injector; all 1,486 actual sends completed without an unexpected HTTP error. These totals include bootstrap and replay checks and must not be presented as the cost of a normal check-in.

Oracle has four ARM cores and 24 GB RAM. The backend was limited to one CPU and 512 MiB. Its observed cgroup memory rose from about 55 MiB to 85 MiB across the session; this includes cache and is not an app heap or leak measurement. More than 20 GiB host memory remained available, and the backend cgroup recorded no CPU throttling. This small serial workload showed no resource pressure. It does not establish concurrent-user capacity, peak throughput or long-term storage growth.

## Native comparison

Both apps used Release Hermes on the same dedicated iPhone 17 Pro simulator running iOS 26.5. EAS build profiles matched the Xcode image, Node and Bun versions. Installed bundles and all 97 files per app matched their manifests. The measured repacks are original `2a0174b4-06c7-4881-9adf-cef16414227c` and fullstack `89394ffc-292e-489b-8b1d-a1a72e552ce9`. Their raw native executables matched the respective source builds before metadata-preserving ad hoc resource resealing. These are simulator artifacts, not physical-phone or App Store size measurements.

Each table pools two runs per app, each with five excluded warmups and 40 measured check-ins: n=80 per operation per column. Run order alternated. All eight workloads and three idle exports reported no failure or interruption; each workload added exactly 45 check-ins. All queries below run against actual native Expo SQLite.

### Original versus fullstack with sync disabled

Both runs started at 75 and 120 check-ins respectively, with seven boards. Values are **median / p95 in milliseconds**.

| Awaited operation | Original, sync disabled | Fullstack, sync disabled |
| --- | ---: | ---: |
| Local domain commit | 9.92 / 13.55 | 9.53 / 11.95 |
| Mounted home-query publication after invalidation | 5.01 / 5.69 | 6.04 / 6.89 |
| Local SQLite count | 0.13 / 0.20 | 0.17 / 1.02 |
| Home projection query | 1.52 / 1.94 | 0.84 / 1.18 |
| 365-day heatmap query | 1.29 / 1.85 | 1.34 / 1.83 |
| Grouped history query, limit 100 | 0.98 / 1.64 | 1.39 / 2.64 |
| Next JavaScript animation-frame callback | 0.11 / 10.51 | 1.07 / 11.21 |

There is no consistent broad slowdown from merely installing the integration in this sample. The mounted query publication is about 1.03 ms slower; commit median is 0.39 ms lower, and individual query differences go in both directions. This is descriptive evidence from two runs, not proof of zero cost or a performance improvement.

### Original versus fullstack with sync configured enabled

Both runs started at 165 and 210 check-ins. The fullstack backend was a local persisted Snapback deployment through the disclosed loopback setup proxy. This measures native integration behavior with a fast local backend, not native traffic over Oracle's public HTTPS path.

| Awaited operation | Original, sync disabled | Fullstack, sync enabled |
| --- | ---: | ---: |
| Local domain commit | 15.91 / 20.49 | 19.87 / 25.21 |
| Mounted home-query publication after invalidation | 5.30 / 6.61 | 5.62 / 6.98 |
| Local SQLite count | 0.12 / 0.22 | 0.15 / 0.50 |
| Home projection query | 0.73 / 2.14 | 1.15 / 2.04 |
| 365-day heatmap query | 1.10 / 2.15 | 1.93 / 3.77 |
| Grouped history query, limit 100 | 2.43 / 3.94 | 3.10 / 4.71 |
| Next JavaScript animation-frame callback | 6.84 / 10.28 | 3.18 / 12.57 |

Per-run local-commit medians expose the growth and avoid hiding it in pooled statistics:

| Starting check-ins | Original median | Fullstack median | Fullstack condition | Difference |
| --- | ---: | ---: | --- | ---: |
| 75 | 8.02 ms | 7.22 ms | Disabled | -0.81 ms |
| 120 | 11.56 ms | 10.62 ms | Disabled | -0.94 ms |
| 165 | 14.29 ms | 17.28 ms | Enabled | +2.99 ms, +20.9% |
| 210 | 16.96 ms | 20.63 ms | Enabled | +3.67 ms, +21.7% |

The pooled enabled-condition commit difference is +3.96 ms, or +24.9%; pooled medians need not equal the average of per-run medians. All 80 measured enabled commits intersect a React-observed `busy=true` sync interval. This supports actual concurrent coordinator activity, but does not prove a wire request overlapped each commit or identify whether SQL, SDK, hashing, React updates or other runtime work caused the difference. Both enabled runs started with zero pending changes, had two pending changes at the immediate post-workload snapshot, and drained successfully within the next 106.29 and 115.93 ms of the bounded polling check. Those are two after-workload observations, not per-check-in acknowledgment or peer-convergence estimates.

A major confounder is explicit: the original's outbox started at 344 and 434 entries in these later runs, while fullstack started at zero. Product counts match, queue depth and run time do not. The two earlier disabled runs also use smaller datasets. Do not subtract early disabled from later enabled results and call the difference pure sync overhead. Native checks create check-in/action records without the host harness's advancing-day coin-ledger work, so host and native commit numbers must not be compared as identical workloads.

Idle timer lateness was effectively identical: median 13.33 ms beyond the requested 20 ms interval in original disabled, fullstack disabled and fullstack enabled trials. This describes the runtime's timer scheduling, not frame rate or a 13 ms UI freeze. The animation-frame measurement is a JavaScript callback wait, not paint. No startup, tap-to-visible-frame, physical-phone battery, thermal or CPU profile was measured.

### Memory and package size

Three process-RSS snapshots were collected outside timed trials, constrained to the dedicated simulator's PID. At 120 check-ins with sync disabled, medians were 321.55 MiB original and 335.16 MiB fullstack, a 13.61 MiB difference. At 165 check-ins, original disabled was 330.88 MiB and fullstack enabled was 409.63 MiB, a 78.75 MiB difference. These are short host-process snapshots. Fullstack had visited authentication and restarted its process; navigation history, lifetime and OS page reclamation differ. They are a useful memory-profiling lead, not an isolated SDK allocation cost or leak diagnosis. The initial ambiguous-process probe was excluded.

Installed file-byte sums were 154,846,381 bytes original versus 155,373,568 fullstack: **527,187 additional bytes, about 0.34%**. Embedded Hermes bundles were 3,702,248 versus 4,125,592 bytes: **423,344 additional bytes, about 11.4%**. These benchmark-enabled simulator artifacts include the harness and differ in app identity; they are not production download sizes or a standalone SDK size measurement.

Both clean home launches passed. The initial benchmark route crashed because the new harness supplied plain string children to Expo UI's iOS button; replacing them with label props fixed the launch. A second preparation issue incorrectly treated internal startup command receipts as user data. These were harness defects, not measured Snapback runtime regressions. Installation also encountered disk exhaustion before space recovered; the timed runs were collected afterward. Failed attempts and their exclusions remain preserved. Final rendered benchmark and home screens were inspected on the actual simulator.

## Priorities supported by the measurements

1. **P1: reduce serialized upload round trips.** A 100-check-in backlog currently needs about 300 uploads. The injected-delay experiment demonstrates why reducing round trips matters more than shaving a fraction of a millisecond off a local query. Validate a batched implementation against the same correctness checks and real network paths before adopting it.
2. **P1: profile local writes while sync is active.** The two later native runs show about 21% higher commit medians, or 3-4 ms. Repeat a fixed-size, matched-queue crossover in the same fullstack build and capture JS/native/SQL profiles to attribute that cost before optimizing. The higher RSS snapshots justify a controlled allocation and retention investigation alongside it.
3. **P1: isolate the public HTTPS delay.** Repeat the same authenticated request with controlled connection reuse and transport, then correlate reverse-proxy and server timings. A repeatable 48 ms public median versus 8 ms tunneled median is actionable, but attribution remains unresolved.
4. **P1: add sync performance visibility.** Report queued records, payload bytes, request count, acknowledgment time and observer-to-apply time separately. Without these boundaries, a slow backlog can be mistaken for a slow database. This is framework product feedback, not a claim that a current upstream issue is unassigned.
5. **P2: reduce duplicated response payload.** Our current full-row upload responses and subsequent changes fetch exchange much more than the visible check-in value. Measure minimal acknowledgment responses and actual compressed wire bytes.
6. **P2: broaden the mobile matrix after this baseline.** Physical iPhone, Android, real network outages, app suspension/relaunch, longer histories and concurrent clients are necessary before making broad performance or reliability promises.

## Reproduction and evidence

Backend commands, exact boundaries and constraints: [backend benchmark instructions](../scripts/performance/backend-readme.md). Run `bun scripts/performance/summarize.mjs` to independently recompute and verify all saved backend distributions and export raw metric CSV. Analysis never contacts a backend.

Native setup, account guards, matched run order and analysis commands: [native benchmark instructions](../scripts/performance/native-readme.md). Eleven raw exports and installed provenance live in the original repository's `.artifacts/fullstack/performance/native/results/`. `summarize-native.mjs` verifies all successful trials and writes `report/native-summary.json` and `report/native-samples.csv` beside the backend analysis. The source manifest verifies 32 source/config file hashes across both repositories.

Primary ignored evidence under `.artifacts/fullstack/performance/`:

- `backend-local-matched-final.json`: matched local comparator.
- `backend-oracle-final.json`: bounded Oracle integration cohort.
- `backend-local-release-final.json`: repeated larger local backlogs.
- `backend-local-plus50ms-final.json`: artificial-delay illustration.
- `network-paths-confirmation.json`: rotated same-query path experiment.
- `report/backend-summary.json` and `report/backend-samples.csv`: independently recomputed distributions, file hashes and raw points.

Old preliminary artifacts remain preserved but are excluded from the primary tables. Final backend inputs identify exact harness/schema/lockfile SHA-256 hashes. Backend scripts ran under Bun 1.4.3 with file-backed host SQLite, DELETE journal and FULL synchronous mode on an ARM Mac. Snapback was pinned to 0.4.49. All accounts and data were newly created synthetic fixtures. No personal database was used and no production load test was run.

Nearest-rank p95 is shown only when at least 20 successful non-warmup observations exist. Thirty observations still give a noisy tail estimate. These are within-session descriptive results, not population confidence intervals. Host disk pressure and background activity are further reasons to avoid treating small timing differences as universal framework effects.
