# Snapback 4 feedback report

Written 2026-11-02 from the Flint integration. Flint is the habit-system fork that replaced iCloud sync with a self-hosted Snapback 4 backend on Oracle, migrated a real phone's data, measured the result, and then added a remote MCP server on top.

This report merges three sources of feedback, cross-checks every gap against the upstream repository as of today, and proposes what to build next and how.

## 1. Summary

Snapback 4's engine held up. Every correctness claim we tested was true: owner isolation, idempotent replay, stamp ordering, immutable variants, restore fidelity, and a 222-record phone migration with every digest matching. The service runs in under 50 MB on a shared VPS.

The cost sat around the engine, not inside it. Our app arrived with its own SQLite store, so Snapback had to serve as a durable change log, and the framework has no primitive for that. The SDK refused every write on Expo until we patched one line. There was no Linux ARM64 binary. Identity stops at passwords. Operations, observability and recovery are the application's problem.

Upstream is moving fast and listens to field reports. Three releases shipped since our pin, one of them built from another builder's hosting report. Several of our findings are already on the roadmap. Several are explicitly excluded by design. A few were not found anywhere.

The single highest-leverage item remains the same in both reviews: a supported path for an application that already owns its local data.

## 2. Sources and method

| Source | What it contributed |
| --- | --- |
| Flint checkpoints F1 to F6 and M1 (`checkpoints.md`) | What was built, what broke, what was verified |
| `ops/README.md`, `snapback/schema.q`, `src/platform/backend/` | The integration surface and its workarounds |
| `docs/performance-2026-10-30.md` | 320 native check-ins, backend latency, backlog amplification |
| Claude review (thread "Backend Framework Product Assessment", 2026-10-30) | Gap list with priorities, package and guide inspection |
| Codex review (thread "Backend Framework Product Engineering Review", 2026-10-30) | Eight recommendations, attribution of app faults versus framework faults, competitor baselines |
| Upstream `expo/snapback` main at `18c70392`, 2026-11-02 | Changelog 0.4.50 to 0.4.52, `snapback4/NOT-DOING.md`, open issues, LLP 3000 family, journal |

Pinned version in Flint: `snapback4@0.4.49`, runtime source `2a58bf4b`. Latest published: `0.4.52` (2026-11-01).

One rule governs attribution. Several defects we fixed were ours: the initial digest validation, malformed stamp handling, noncanonical multipart parts, and the observer subscription race. Our session manager also chose not to use the SDK's session refresh. Those are not framework findings. The React Native admission failure was.

Things we did not exercise and describe only from documentation: Postgres mode, the `snapback4-expo` native device, jobs, effects, presence, native Rust jobs.

## 3. What the integration cost

Snapback's model assumes it owns the replica. Flint already had SQLite, an outbox, Hybrid Logical Clock stamps and a conflict engine. The only path was to use Snapback as an authorized, durable change log. That meant:

- A generic `records` table with owner, entity type, stamp, SHA-256 digest, an 8,192-character text payload and a per-owner revision counter. Four tables, 143 lines of Quarry.
- A hand-built chunked upload pipeline (`beginUpload`, `uploadPart`, `finishUpload`, `bodyParts`) because `text` tops out at 8,192 characters and the asset tier is media-oriented.
- A stamp validator written as `slice` loops over each character, because Quarry has no pattern builtin.
- A one-line patch to the SDK's `dist/admission.js`. Expo defines `window.location`, so the SDK classified React Native as a browser and refused every write with `E_ADMISSION`.
- A 13-minute Rust build on the VPS, because npm ships only `darwin-arm64` and `linux-x64`.
- Seven ops files: systemd units, a socket bridge into Traefik, a backup script and timer.

| Item | Observed |
| --- | ---: |
| Schema lines | 143 |
| Transport adapter lines | 150 |
| Guide card lines | 2,053 |
| Reference doc lines | 6,595 |
| Linux ARM64 source build | about 13 min |
| Server binary | 72 MB |
| Live memory, current / peak | 46.8 MB / 48.1 MB |

## 4. What the measurements say

From `docs/performance-2026-10-30.md`. Medians unless noted.

| Boundary | Local server | Oracle over HTTPS |
| --- | ---: | ---: |
| Local command commit | 1.51 ms | 1.48 ms |
| Command to upload acknowledgment | 7.48 ms | 119.02 ms |
| Command to second client apply | 12.04 ms | 226.49 ms |
| Warm API request | 0.64 ms | 48.49 ms |
| Same request over SSH tunnel | | 8.05 ms |

| Check-ins queued offline | HTTP requests to drain | With 50 ms per request |
| ---: | ---: | ---: |
| 10 | 31 | 1.76 s |
| 50 | 151 | 8.39 s |
| 100 | 302 | 16.80 s |

Native local commit with sync enabled was about 3 to 3.7 ms slower than the original app, about 21 percent. Sync disabled showed no consistent difference.

Two conclusions matter for the framework. One request per record makes offline catch-up linear in round trips, so a batched ingestion mutation with per-record validation is the missing piece. The public HTTPS path costs about 40 ms more than a tunnel to the same process, which points at our Traefik and TLS path rather than at Snapback.

## 5. Cross-check against upstream

Status as of `expo/snapback` main `18c70392`, 2026-11-02.

| Gap | Raised by | Upstream status | Verdict |
| --- | --- | --- | --- |
| React Native admission misclassification | Both, verified on device | `snapback4/packages/snapback4/src/admission.ts:17` still has the browser predicate unchanged | Not fixed |
| Linux ARM64 binary | Both | Resolver and publish script still list `darwin-arm64` and `linux-x64` only | Not found |
| Reference self-host recipe | Both | 0.4.51 added `guide production --section hosting` with a Fly.io Dockerfile, `--trusted-proxy`, `GET /auth/config` health check, `POST /auth/delete` | Landed, partial |
| Bring-your-own local store contract | Both | LLP 3000.011.003 covers offline app responsibilities for Snapback-owned replicas only; nothing for application-owned databases | Not found |
| Batched ingestion mutation | Benchmark | Not found; `/changes` as an SSE event stream is a Draft RFC (3000.036.005) for the read side | Not found |
| OAuth, Apple, magic links, MFA | Both | `NOT-DOING.md`: "No phone, OAuth, magic links or MFA in the engine: an application's worker verifies those and mints the session" | Excluded by design |
| Password reset, email verification | Claude | Not found in guide sources | Not found |
| Session renewal | Claude | `refreshSession` and `logoutEverywhere` exist in `snapback4/auth`; Flint chose the bearer-token option | Exists, our choice |
| Account deletion | Not raised by us | Landed 2026-10-31 after a Fly builder's report | Landed |
| Hot backup, retention, replication | Both | Issue 20260916 "durable record retention has no coordinated lifecycle" open at P2; no online backup verb found | Open, no owner |
| Device recovery after backend restore | Codex | Sync guide documents "fresh device store and outbox" as the next step | Not found |
| Guest to permanent account continuity | Codex | LLP 3000.011.003.000.001 states guest intents stay bound to the old principal | Known boundary, no work item |
| Postgres parity | Claude | On the doing-list since 2026-10-20; live graduation RFC 3000.009.001.001 is Draft; G5/G6 read reuse landed | In progress |
| Admin console, metrics, tracing | Both | `NOT-DOING.md`: "an admin console ... after the clock, on evidence"; "general metrics, tracing infrastructure and an admin console remain excluded" | Excluded by design |
| Coherent sync diagnostic report | Codex | `why`, `trace`, `logs`, `data`, `sql`, operation latency exist; no cross-boundary report | Not found |
| MCP for Snapback 4 | Both | No MCP in v4 source; LLP 0042 is Snapback 1; read-only client mode (LLP 3000.033) is implemented and is the right credential for it | Not found |
| Guide reading state hidden across sessions | Claude | 0.4.52: history expires after 30 minutes and resets when copied to another project; `--full` prints up to 18,000 bytes | Landed, partial |
| Vocabulary and learning cost | Claude | LLP 3000.011.000 "Quarry's recurring learning cost" is Active; issue 20260918 records six of eight builders losing their first loop to the missing root export | Known, in progress |
| Release churn | Claude | Three releases in three days; `NOT-DOING.md` still says "No API stability before the clock" | By design, stale text |
| Pattern matching in Quarry | Claude | Not found; `format handle` and `format url` exist; editor grammar landed 2026-11-01 | Not found |
| Security review ceremony | Claude | Large investment (LLP 3000.036.004 family); `check --quick` landed 2026-11-01 as a sub-second static verdict | In progress |
| Orphaned upload parts | Claude | Asset tier has an unclaimed sweep; app-owned part tables do not | Falls away with the log primitive |

Two things in that table deserve a sentence. Upstream turned a builder's Fly hosting report into shipped features in one day, so field reports land. And three of our top gaps are explicit non-goals, which means the useful ask is not "build it in the engine" but "ship the reference worker or recipe that the non-goal points at".

## 6. Recommendations

Each item names why it matters, what exists upstream, what to build next, and how we would validate it from Flint.

### P0-1. Fix React Native host admission and test every public entry path

Why. A supported runtime must be identified before application logic runs. Today a native developer receives a browser storage error. The predicate is unchanged on main, so every new Expo adopter hits it.

Exists. Our patch `patches/snapback4@0.4.49.patch` and the regression test `tests/backend/native-host.test.mjs`, which sets React Native's real globals and asserts that browsers still require admission.

Next. Replace the predicate with an explicit host capability check and add a test matrix: browser, Node, Expo online client, Expo native device, each with the globals that runtime really exposes.

How. Submit the patch and test upstream as one pull request. Keep our patch pinned until a release includes it, then drop the patch and the Bun override together.

### P0-2. A supported contract for an application that already owns its data

Why. Most real apps arrive with local data. Replacing their store touches migrations, native writers and years of records. We rebuilt content addressing, idempotent upsert, per-owner ordering, pagination and blob chunking by hand, and two review rounds were needed to make it right. Today the custom bridge also hides how much of Snapback's local-first advantage an adopter can get.

Exists. The Expo package and starter for new apps. Postgres graduation work shows upstream can move data between stores. Nothing for an application-owned database.

Next. Two documented paths, as Codex proposed:

1. Adopt Snapback's replica with a resumable migration from the existing database.
2. Keep the existing database and use a small versioned "application log" contract.

For path 2, one new table kind would remove most of our schema: a per-owner append log with opaque bytes up to a sane limit, server revision, content identity, replay safety, and a batched `append(records: [..])` mutation that validates each record. It should also state who owns durable enqueueing, request identity, acknowledgment, incremental fetch, account binding and cancellation.

How. Flint is the reference integration. Acceptance: an existing Expo SQLite app connects, survives process death, converges across two devices and keeps its native writers, without inventing a protocol. Measure the 100-check-in backlog again; the target is one request, not 302.

### P0-3. Publish every platform binary and a bare-VPS operating profile

Why. Self-hosting hands operations to the adopter. A 13-minute Rust build is the first thing an Oracle, Hetzner or Raspberry Pi user meets. The 0.4.51 Fly recipe is good, but it runs `npx snapback4` inside `node:24-slim`, which only works where a prebuilt binary exists.

Exists. `snapback4-darwin-arm64` and `snapback4-linux-x64` optional dependencies; the Fly recipe; `--trusted-proxy`; `GET /auth/config`; graceful SIGTERM exit 143.

Next. Add `snapback4-linux-arm64` to the publish script and resolver. Add a second hosting section for a plain Linux host: unprivileged user, persistent directory, systemd unit, TLS terminator with long-poll settings, `--trusted-proxy`, health check, upgrade, rollback, backup drill.

How. Our `ops/` directory is that section already, minus `--trusted-proxy`. Contribute it. Validate on Oracle by replacing the source-built binary with the npm artifact and rerunning the restore drill.

### P1-4. One maintained mobile identity recipe

Why. Password-only identity blocks any consumer launch. Apple requires Sign in with Apple beside other social logins. Password reset and email verification are table stakes. Firebase Auth and Supabase Auth ship all of this.

Exists. The engine deliberately delegates identity. `mintSession` and `revokeSessions` in `snapback4/worker` let an application worker verify any provider and mint sessions. `refreshSession` exists. Flint's MCP server (checkpoint M1) built a full OAuth flow with refresh tokens, revocation and rate-limit handling on top of this.

Next. Not an engine change. Ship one reference worker package: Sign in with Apple and Google verification, password reset through an `effect` that sends email, email verification, and session renewal in the Expo starter. Document it as the production identity path.

How. Extract the OAuth and session custody code from `services/mcp` on `feat/flint-mcp` as the first draft. Switch Flint's session manager to `refreshSession` and remove "sign in again on expiry".

### P1-5. Recovery workflows: restored backend, guest upgrade, account export

Why. A correct engine still leaves three consequential workflows to the application. A phone offline during a backend restore holds unsent and uncertain work; the documented next step is a fresh store. A guest who creates an account loses continuity by contract. Account-level export and verified import exist only as the private script we wrote for the phone migration.

Exists. Sequence regression detection with a preserved old watermark; backup and restore procedures; read-only `sql` against an extracted backup; the Postgres graduation format for moving stores.

Next. In priority order: a recovery mechanism that preserves the old journal, separates known-unsent from uncertain work and lets the application reconcile before reacquiring; guest-to-account upgrade that keeps the principal; a resumable account export and import with verification receipts.

How. Acceptance tests exist in prose in the Codex review and are reproducible on Flint: restore yesterday's backup while a simulator holds queued check-ins, then recover without loss or a duplicated coin.

### P1-6. Online backup, retention and a Postgres path with parity

Why. Our daily backup stops the service, so sync pauses every night. Retention and off-host copies are shell scripts. Postgres mode refuses token minting, SQL inspection, rollback, preview, prune and staging, so the more durable store is the less capable one.

Exists. Postgres is on the doing-list with a live graduation RFC. The retention issue is open at P2 with a proposal but no owner.

Next. A `backup` verb that takes a consistent online snapshot through SQLite's backup API, a retention policy, and a documented off-host transfer step. Bring Postgres to feature parity before promoting graduation.

How. Replace `ops/backup-oracle.sh` with the verb when it lands and prove the restore drill still matches digests.

### P1-7. A coherent sync diagnostic, then an MCP surface over it

Why. The recurring support question is "why is this change missing on my other phone". The facts exist across `why`, `trace`, `logs`, `data` and `sql`, but an expert has to join them. An admin console is a non-goal; a structured report is not.

Exists. Diagnostic verbs with `--json`; read-only client mode (LLP 3000.033) as a safe credential; Snapback 1's MCP design (LLP 0042) as reference; Flint's app-level MCP server as a working OAuth-fronted example.

Next. First a CLI report: given a principal and an operation id, produce a redacted timeline across admission, session, transport attempts, server acceptance, revision and recipient state, with uncertainty kept explicit. Then wrap `guide`, `why`, `check`, `doctor`, `data` and that report as MCP tools for development, and the read-scoped session for production investigation.

How. Flint already runs `flint-mcp.service` behind Traefik with consent, read-only grants and rate-limited refresh. Its authorization code is the reference for the production tier.

### P1-8. Documentation: keep the cards, add a glossary and a plain docs site

Why. The guide system is clever but costly to learn. In a fresh agent session `guide api auth` printed "new: 0 blocks" and hid its content. `--find` with zero hits prints "Guide selection failed". The vocabulary is private: admission, custody, witness, horizon, persona, seat, card, residency, acquisition. We spent many tool calls translating.

Exists. 0.4.52 expires reading history after 30 minutes and resets it per project. LLP 3000.011.000 tracks learning cost. The root-export issue shows upstream measures first-loop losses.

Next. One glossary card that maps each term to the industry word once. A conventional docs site generated from the same compiled cards, so a human can read linearly and an agent can still fetch one section. Make `--find` with zero hits return the nearest sections instead of a failure.

### P1-9. A compatibility matrix and a stable line

Why. Three releases in three days, one unpublished, with notes that say "rebuild clients and restart servers". We pinned a patch version and a source commit to build a binary. `NOT-DOING.md` still says every publish is `0.0.x`.

Next. Publish an engine, device and wire compatibility matrix per release, name one line as stable, and update the stability sentence.

### P2-10. Quarry ergonomics

A `matches` builtin or `format` patterns would have replaced our character loop. A larger `bytes` or `json` column would have avoided chunking. Both are defensible omissions under the meter, so this stays P2 behind the log primitive.

### P2-11. Security review calibration

For four tables `check` produced seven notes, four advisories, two hash-keyed acknowledgements, 17 coverage gaps and eight uncovered exposures. The analyzer is a real differentiator and `check --quick` helps iteration. It still needs a small-app profile so teams do not learn to ignore it.

### P2-12. Public path latency on our side

The 40 ms gap between public HTTPS and the tunnel is ours to investigate: Traefik keep-alive, HTTP/2 and TLS resumption. Not a framework item. Listed so it is not mistaken for one.

## 7. What Flint should do next

In order, with the reason.

1. Upgrade the pin to 0.4.52. Keep the admission patch; the predicate is unchanged. Rerun `tests/backend/native-host.test.mjs`.
2. Pass `--trusted-proxy` to `serve`. Today every phone behind Traefik shares one 30-per-minute sign-in budget keyed by the bridge's socket peer. Harmless with one user, wrong with two.
3. Add `uploadRecords(records: [..] <=N)` to the schema and batch the outbox drain. Rerun the backlog benchmark.
4. Switch the session manager to `refreshSession`. Remove "sign in again on expiry".
5. Adopt `deleteAccount` in Account & Sync. Add `GET /auth/config` as the systemd and Traefik health check.
6. Contribute upstream: the admission patch with its test, the bare-VPS hosting section from `ops/`, and the ARM64 build recipe.
7. File this report as a field report upstream. The Fly report on 2026-10-31 shipped as 0.4.51 the same day, so the intake path works.

## 8. How it felt to build on this

The user asked whether the agents enjoyed this. An honest answer, in two parts.

From the Codex build thread, recorded in its own words: "I spent too long hardening the backend before finishing the frontend connection." The first native check found a failure the Node tests could not show. A temporary source checkout for the ARM build filled the disk. Two review rounds caught defects in the hand-rolled digest and stamp code. None of that was the engine's fault. All of it was work the engine could have absorbed.

From the review sessions, mine. The good part was real. Every check we ran passed. Every refusal arrived with a code, a site and a rewrite. `startDev` from `snapback4/proof` gave a real server inside a unit test in under a second. The whole backend ran locally with no services. The release model is more careful than anything the competitors ship. That part was a pleasure, because care was rewarded.

The hard part was the dialect. I spent most of my tool calls learning what the words meant, not what the system did. The guide told me not to read things, then hid sections it believed I had seen. Finding whether OAuth existed took four searches and a clone of the repository. Upstream's own research agrees: the learning cost is the recurring friction, and six of eight builders lost their first loop to a packaging detail.

So: a good time at the engine, a tiring time at the surface. The fix for the second part is in P0-2 and P1-8, and it is the same fix for humans and agents. Give the system one way in, name things with words people already know, and let an existing app connect without rebuilding infrastructure.

## 9. Evidence index

- Flint: `checkpoints.md` F1 to F6 and M1; `ops/README.md`; `snapback/schema.q`; `src/platform/backend/transport.ts`; `patches/snapback4@0.4.49.patch`; `tests/backend/native-host.test.mjs`; `docs/performance-2026-10-30.md`.
- Upstream, main `18c70392` on 2026-11-02: `snapback4/NOT-DOING.md`; `snapback4/packages/snapback4/src/admission.ts`; `snapback4/packages/snapback4/reference/CHANGELOG.md`; `snapback4/crates/snapback4-lang/src/guide/production.md` hosting section; `snapback4/JOURNAL.md` entry "Fly-hosted Exact app report"; `issues/20260916-snapback4-durable-record-retention.md`; `issues/20260918-snapback4-no-root-export-...md`; `issues/20261008-snapback4-changes-event-stream.md`; `llp/3000.009.001.001-graduating-a-live-store-to-postgres.rfc.md`; `llp/3000.011.000-quarry-learning-cost.research.md`; `llp/3000.011.003.000.001-production-and-release-shells.rfc.md`; `llp/3000.033-read-only-client-mode.rfc.md`; `llp/3000.036.005-changes-as-an-event-stream.rfc.md`; `llp/0042-agent-mcp-surface.rfc.md`.
- Reviews: T3 threads "Backend Framework Product Assessment" (Claude) and "Backend Framework Product Engineering Review" (Codex), both 2026-10-30.
