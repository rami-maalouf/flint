# Matched native performance experiment

Use both repositories' `performance-benchmark` EAS profiles. They embed the same gated harness, Release Hermes configuration and toolchain. The fullstack profile points at a disposable loopback backend, not production. The original app's cloud sync stays disabled. Ordinary builds redirect the benchmark route home.

Build through EAS. For JavaScript-only changes, `.eas/workflows/performance-repack.yml` accepts the matching source `build_id` and uses the same profile. Record the source commit, uncommitted source hashes, cloud build IDs, embedded bundle hashes and installed file hashes. The October 30 official repacks retained stale resource seals after replacing the bundle; extracted simulator apps were ad hoc resealed with metadata preserved, then verified with `codesign --verify --deep --strict`. Native executable hashes before resealing matched their source builds. This is simulator evidence, not physical-device signing proof.

Use a newly created dedicated simulator with adequate free disk space. Never reset an existing personal or QA container. Open the original `habitsystem://performance-benchmark?runId=<unique>` or fullstack `habitsystemfullstack://performance-benchmark?runId=<unique>` route. A run ID only names the export; it does not run automatically. Use a different ID for each idle or workload trial.

Press Prepare fresh synthetic container. The guard refuses existing product data, outbox entries, deferred changes or account binding. Internal command receipts are permitted because normal empty-app reminder reconciliation creates them. The container-bound marker then protects subsequent runs. Preparation imports seven boards and 75 check-ins through real domain commands; it never deletes existing data. Each workload adds 45 check-ins, five warmups plus 40 measured. Commands and queries use a fixed logical clock; product lifecycle effects use real wall time.

The matched order used here was:

1. Original disabled idle and workload at 75 check-ins.
2. Fullstack disabled idle and workload at 75.
3. Fullstack disabled workload at 120, then original disabled workload at 120.
4. Set up the isolated synthetic account and drain the fullstack outbox.
5. Original disabled workload at 165, then fullstack enabled idle and workload at 165.
6. Fullstack enabled workload at 210, then original disabled workload at 210.

Capture process memory during settled idle states at matched counts, bound to the exact simulator and process. Do not run compilation, tests, Metro, a profiler or runtime injection during the timed trials. Record host load and every interruption or failure. The device driver's remote daemon did not support flow recording; command and JSON evidence was retained instead.

## Isolated account setup

The product signup flow automatically enables sync. To preserve the benchmark's empty-account attestation requirement, this experiment uses `native-proxy.mjs` on loopback 4490 in front of a separate persisted Snapback staging deployment on loopback 4493. Start the deployment with the current schema and `snapback4 serve`; do not share its directory with another server. Start the proxy with `bun scripts/performance/native-proxy.mjs`.

The proxy initially refuses record uploads but permits auth, metadata, queries and observation. Create a brand-new random synthetic account through the product UI, disable sync, return to the benchmark, prepare its existing marked container, and attest the account. The harness verifies an empty remote changes stream and binds proof to the current principal and endpoint digest. It never exports credentials. Release the setup gate with a local POST to `http://127.0.0.1:4490/__benchmark/enable-uploads` without an Origin header. Enable sync and wait for `up_to_date`, nonbusy status and zero pending changes. Only then run enabled trials. Keep the same proxy hop for all enabled trials and disclose it in results.

The proxy is a disposable test utility. It is bound to loopback, has no public deployment role, and does not claim to enforce account ownership. The harness's account attestation and empty-stream/identity checks supply that guard. Stop both owned processes when the experiment ends.

## Evidence and boundaries

Exported JSON files are in each app's Documents directory as `habit-performance-<runId>.json`; the screen displays the URI. Copy them without changing the database or marker. Preserve build/config provenance and screenshots of the actual prepared and result states. Native summaries can be regenerated without running an app:

```sh
bun scripts/performance/summarize-native.mjs /path/to/saved/native/results
bun scripts/performance/render-report.mjs
```

The first command expects the output directory created by `summarize.mjs`. It verifies successful uninterrupted Release runs, dataset growth, sample counts, account proof and enabled drain completion, then writes distributions and raw CSV. It refuses a failed export; preserve failed attempts separately and disclose their exclusion instead of silently dropping them.

Measured operations are actual domain commit, mounted query publication, local SQLite count, home projection, heatmap and history queries, a JavaScript animation-frame callback, and timer lateness. They do not measure painted pixels or cold launch. Sync status events are React-observed snapshots; batching can hide short transitions. An enabled setting and a drained final queue do not prove network overlap with each commit. The after-workload drain wait is bounded at 30 seconds and recorded separately. It is not second-device convergence evidence.

This native fixture produces check-in/action records without the backend harness's advancing-day coin-ledger workload. Do not combine their timings or byte counts as though they measure the same command path. Disabled sync leaves the real outbox growing; enabled sync drains it, so later comparisons differ in queue depth even when product row counts match. Report per-run data sizes and medians alongside pooled distributions.
