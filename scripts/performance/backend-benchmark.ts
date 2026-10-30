#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, platform, release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signup } from 'snapback4/auth';
import { createClient, type Client } from 'snapback4/client';
import { bounded, startDev, startServe, type ProofHost } from 'snapback4/proof';

import { api } from '../../snapback/generated/api';
import { createCheckIn, setICloudSyncEnabled } from '../../src/core/domain/commands';
import type { BoardId } from '../../src/core/domain/ids';
import { listActiveBoards } from '../../src/core/domain/queries';
import type { DomainResult } from '../../src/core/domain/result';
import { initializeProductDatabase } from '../../src/core/persistence/bootstrap';
import { runSync, type SyncOutcome } from '../../src/core/sync/engine';
import type { SyncTransport, WireSyncRecord } from '../../src/core/sync/transport';
import { createSnapbackTransport } from '../../src/platform/backend/transport';
import { createBoardForTest } from '../../tests/product/helpers/product-fixtures';
import { createTestHashing, NodeSqlDatabase, TestClock, TestIds, type TestHarness } from '../../tests/product/helpers/test-db';
import { errorCode, HttpMeter, httpSummary, parseOptions, summarize } from './backend-support';

const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);

class CheckFailed extends Error {}
function check(value: unknown, label: string): asserts value {
  if (!value) throw new CheckFailed(label);
}
function unwrap<T>(result: DomainResult<T>): T {
  check(result.ok, 'domain_result');
  return result.value;
}
const tables = ['boards', 'check_ins', 'habit_actions', 'coin_ledger', 'board_activity_periods', 'rewards', 'reminders', 'mutation_outbox'] as const;
async function counts(harness: TestHarness) {
  const result: Record<string, number> = {};
  for (const table of tables) result[table] = (await harness.db.getFirstAsync<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n;
  return result;
}
async function outboxDepth(harness: TestHarness) {
  return (await harness.db.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM mutation_outbox'))!.n;
}
async function sameFacts(left: TestHarness, right: TestHarness) {
  for (const table of tables.filter(table => table !== 'mutation_outbox')) {
    const rows = async (h: TestHarness) => {
      const result = await h.db.getAllAsync<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`);
      // activity-period integer ids are local aliases, not sync identities.
      return table === 'board_activity_periods' ? result.map(({ id: _id, ...rest }) => rest)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : result;
    };
    check(JSON.stringify(await rows(left)) === JSON.stringify(await rows(right)), `convergence_${table}`);
  }
  check((await counts(left)).mutation_outbox === 0 && (await counts(right)).mutation_outbox === 0, 'empty_outboxes');
}

type Span = { name: string; startedAtMs: number; endedAtMs: number; durationMs: number;
  http: ReturnType<typeof httpSummary>; serialNonNetworkMs: number; error: string | null };
type SettledSync = SyncOutcome & { passes: SyncOutcome[] };
type Sample = { kind: string; index: number; warmup: boolean; checkIns: number; startedAtMs: number; endedAtMs: number;
  spans: Span[]; countsBefore?: Record<string, number>; countsAfter?: Record<string, number>;
  sourceSync?: SettledSync; destinationSync?: SettledSync; bootstrapSync?: SettledSync; localCommitAtMs?: number;
  serverAcknowledgedAtMs?: number; secondClientAppliedAtMs?: number; commandStartedAtMs?: number;
  commandToServerAckMs?: number; commandToSecondClientApplyMs?: number; capturedUploadRecords?: number; outboxAfterLocalCommit?: number;
  freshBootstrapCompletedAtMs?: number;
  invariants?: { durableFileReopen: boolean; converged: boolean; emptyOutboxes: boolean; replayLedgerUnchanged: boolean };
  error: string | null; failedCheck?: string; http?: ReturnType<typeof httpSummary> };

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(`bun scripts/performance/backend-benchmark.ts [--smoke] [--repeat=30] [--warmup=3]
  [--backlog-repeat=3] [--backlogs=10,50,100] [--latency-ms=0]
  [--request-timeout-ms=10000] [--sample-timeout-ms=120000] [--output=path.json]
  [--deployment=/absolute/path/to/isolated/staging-release] (local persisted startServe instead of dev memory)
remote only: --remote-low-load --url=https://host (defaults: repeat=3, warmup=1, backlog=3 once)
remote always creates a new account, caps at 150 check-ins / 3000 requests, and permits one HTTP request inflight.
see scripts/performance/backend-readme.md for measurement boundaries.`);
    return;
  }
  await mkdir(dirname(options.output), { recursive: true });
  // refuse overwrites and establish a private artifact before contacting any host.
  await writeFile(options.output, '{}\n', { flag: 'wx', mode: 0o600 });
  const temporary = await mkdtemp(join(tmpdir(), 'habit-backend-benchmark-'));
  await chmod(temporary, 0o700);
  const meter = new HttpMeter({ ...options, maxRequests: options.remote ? 3000 : 100_000 });
  const clients = new Set<Client>();
  const databases = new Set<NodeSqlDatabase>();
  const samples: Sample[] = [];
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const digest = async (path: string) => createHash('sha256').update(await readFile(join(root, path))).digest('hex');
  const report = {
    formatVersion: 1, status: 'running', purpose: options.smoke ? 'harness_smoke_not_final_timings' : 'benchmark',
    createdAt: new Date().toISOString(), revision,
    dirty: execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).length > 0,
    environment: { runtime: process.versions, platform: platform(), release: release(), arch: arch(),
      sqlite: 'node:sqlite DatabaseSync under Bun, file-backed, single connection, DELETE journal, FULL synchronous',
      server: options.remote ? 'remote operator-provided origin' : options.deployment ? 'local persisted Snapback release via startServe' : 'ephemeral local Snapback dev --memory --no-watch --unsafe-dev-doors',
      backendUrl: options.url, credentials: 'new random account; password and session in memory only',
      ...Object.fromEntries(await Promise.all(['scripts/performance/backend-benchmark.ts', 'scripts/performance/backend-support.ts',
        'snapback/schema.q', 'bun.lock'].map(async path => [path, await digest(path)]))),
    }, options,
    semantics: {
      clock: 'performance.now monotonic milliseconds since meter creation; fixed domain clock advanced one day per command so every command earns a coin without daily-cap order effects',
      commit: 'awaited real createCheckIn transaction on file-backed SQLite FULL synchronous; verified by independent file reopen',
      ack: 'last real transport.upload return after all records acknowledged, before source fetch/apply; command-to-ack includes the separately timed outbox_probe SQL count; not an independent server disk-fsync probe',
      apply: 'incremental runSync completion on persistent previously synced second DB; explicitly polled after source sync returns, not live observation/push scheduling',
      bootstrap: 'separately timed runSync on fresh empty file-backed DB and new SDK connection, after incremental peer apply; full account bootstrap, not peer delay',
      http: 'all SDK fetch attempts, including auth/metadata/retries; payload bytes only, decoded response body, excludes headers/TLS/compression; response buffering adds overhead',
      serialNonNetworkMs: 'span duration minus serialized HTTP network and artificial delay; includes DB, SDK, hashing, queueing and meter overhead, not pure CPU',
      offline: 'artificial fetch failure; no real outage or retry wait. one runSync attempt, then explicit reconnect with a new SDK client',
      workload: 'one isolated account per run, one coin-earning count board, cumulative dataset; per-sample counts expose growth; no large sample generator',
      order: 'warm_write/disabled/offline rotate by repetition; backlog sizes rotate by repetition; deterministic order, cumulative growth remains a confounder',
      settling: 'at most three engine passes per up_to_date operation to drain follow-up repair outbox rows created during paginated apply; all passes and one outbox-count probe per pass included in span timing, never retry an error',
      warmup: 'warmup samples retained and flagged; every backlog size gets configured warmups as well as repetitions',
      percentiles: 'nearest-rank p95 only for groups with at least 20 successful non-warmup samples; otherwise null; raw observations retained',
    }, samples, http: meter.events, error: null as string | null, failedCheck: null as string | null, cleanupErrors: [] as string[],
  };
  const save = () => writeFile(options.output, JSON.stringify({ ...report,
    httpTotals: httpSummary(meter.events), summary: summarize(samples) }, null, 2) + '\n', { mode: 0o600 });
  let host: ProofHost | undefined;
  const closeOnAbort = () => { for (const client of clients) void client.close().catch(() => undefined); };
  meter.aborter.signal.addEventListener('abort', closeOnAbort, { once: true });
  const totalTimer = setTimeout(() => meter.aborter.abort(), 15 * 60_000);
  const onSignal = () => meter.aborter.abort();
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  try {
    if (!options.remote) {
      const hostOptions = { cwd: root, timeoutMs: 20_000, stopTimeoutMs: 10_000,
        logsDir: join(temporary, 'host-logs'), secret: true };
      host = options.deployment ? await startServe(options.deployment, hostOptions)
        : await startDev({ ...hostOptions, args: ['--memory', '--no-watch', '--unsafe-dev-doors'] });
    }
    const url = options.url ?? host!.url;
    // never accept credentials or a pre-existing principal as input.
    const signedIn = await signup(url, `backend-benchmark-${randomUUID()}@example.test`, randomUUID(),
      { timeoutMs: options.requestTimeoutMs, signal: meter.aborter.signal }, meter.fetch);
    check(signedIn.ok, 'synthetic_signup');
    const session = signedIn.session;
    const connect = () => {
      const client = createClient({ url, token: session.token, fetch: meter.fetch });
      clients.add(client);
      const transport = createSnapbackTransport({ connection: async () => ({ client, session,
        isCurrent: () => !meter.aborter.signal.aborted }), bind: async () => {},
      hash: async text => createHash('sha256').update(text).digest('hex') });
      return { client, transport };
    };
    const closeClient = async (client: Client) => { await bounded(client.close(), 10_000, 'client close'); clients.delete(client); };
    let number = 0;
    const open = async () => {
      const path = join(temporary, `client-${++number}.sqlite`);
      const db = new NodeSqlDatabase(path); databases.add(db);
      await db.execAsync('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
      const ids = new TestIds(); ids.uuid = randomUUID;
      const clock = new TestClock(); const hashing = createTestHashing();
      unwrap(await initializeProductDatabase(db, ids, hashing));
      const harness: TestHarness = { db, ids, clock, deps: { db, ids, clock, hashing } };
      unwrap(await setICloudSyncEnabled(harness.deps, { commandId: ids.nextCommandId(), enabled: true }));
      return { harness, path };
    };
    const sourceFile = await open();
    const source = sourceFile.harness;
    const boardId: BoardId = await createBoardForTest(source, { title: 'Synthetic backend benchmark', earnsCoins: true });
    let connection = connect();
    const sync = async (h: TestHarness, transport: SyncTransport<WireSyncRecord>, expected = 'up_to_date') => {
      const passes: SyncOutcome[] = [];
      for (let pass = 0; pass < 3; pass++) {
        const value = unwrap(await runSync({ ...h.deps, transport, random: () => 0.5,
          shouldContinue: () => !meter.aborter.signal.aborted }));
        passes.push(value);
        check(value.status === expected && !meter.aborter.signal.aborted, `sync_expected_${expected}_actual_${value.status}`);
        if (expected !== 'up_to_date' || await outboxDepth(h) === 0) {
          return { ...value, uploaded: passes.reduce((sum, step) => sum + step.uploaded, 0),
            applied: passes.reduce((sum, step) => sum + step.applied, 0),
            localChanged: passes.some(step => step.localChanged), passes };
        }
      }
      throw new CheckFailed('three_pass_settling_budget');
    };
    // a new principal must start empty; never append benchmark data to an existing account.
    check((await connection.transport.fetchChanges(null)).records.length === 0, 'new_account_empty');
    await sync(source, connection.transport);
    const peer = (await open()).harness;
    const peerConnection = connect();
    await sync(peer, peerConnection.transport);
    await sameFacts(source, peer);

    const trial = async (kind: string, index: number, warmup: boolean, size: number) => {
      meter.aborter.signal.throwIfAborted();
      const sample: Sample = { kind, index, warmup, checkIns: size, startedAtMs: meter.now(), endedAtMs: 0, spans: [], error: null };
      samples.push(sample);
      const eventStart = meter.events.length;
      const timer = setTimeout(() => meter.aborter.abort(), options.sampleTimeoutMs);
      let destination: TestHarness | undefined;
      let target: ReturnType<typeof connect> | undefined;
      const span = async <T>(name: string, work: () => Promise<T>) => {
        meter.phase = `${samples.length}:${kind}:${name}`;
        const startedAtMs = meter.now(), from = meter.events.length;
        let error: string | null = null;
        try { return await work(); } catch (cause) { error = errorCode(cause); throw cause; }
        finally {
          const endedAtMs = meter.now(), http = httpSummary(meter.events.slice(from));
          sample.spans.push({ name, startedAtMs, endedAtMs, durationMs: endedAtMs - startedAtMs, http,
            serialNonNetworkMs: Math.max(0, endedAtMs - startedAtMs - http.networkMs - http.artificialDelayMs), error });
        }
      };
      try {
        sample.countsBefore = await counts(source);
        // prepare empty second DB before the timed command, open its network connection only when needed.
        destination = (await open()).harness;
        if (kind === 'disabled') unwrap(await setICloudSyncEnabled(source.deps, { commandId: source.ids.nextCommandId(), enabled: false }));
        if (kind === 'offline') meter.offline = true;
        sample.commandStartedAtMs = meter.now();
        await span('local_commit', async () => {
          for (let i = 0; i < size; i++) {
            source.clock.advanceDays(1);
            unwrap(await createCheckIn(source.deps, { commandId: source.ids.nextCommandId(), boardId, source: 'app' }));
          }
        });
        sample.localCommitAtMs = meter.now();
        sample.outboxAfterLocalCommit = await span('outbox_probe', () => outboxDepth(source));
        const records: WireSyncRecord[] = [];
        const measuredTransport: SyncTransport<WireSyncRecord> = {
          ensureZone: () => connection.transport.ensureZone(),
          fetchChanges: (token, guard) => connection.transport.fetchChanges(token, guard),
          upload: async (page, guard) => {
            await connection.transport.upload(page, guard);
            records.push(...page);
            sample.serverAcknowledgedAtMs = meter.now();
          },
        };
        if (kind === 'disabled' || kind === 'offline') {
          await span(`${kind}_sync_attempt`, () => sync(source, measuredTransport, kind === 'disabled' ? 'idle' : 'offline'));
          check(meter.events.slice(eventStart).every(event => !event.sent), 'local_commands_no_http');
          check(await outboxDepth(source) > 0, 'local_commands_retained_outbox');
          meter.offline = false;
          if (kind === 'disabled') unwrap(await setICloudSyncEnabled(source.deps, { commandId: source.ids.nextCommandId(), enabled: true }));
          // discard the sdk's offline pending delivery, then use the app outbox to reconnect once.
          await closeClient(connection.client); connection = connect();
        }
        sample.sourceSync = await span(kind === 'disabled' || kind === 'offline' ? 'reconnect_source_sync' : 'source_sync',
          () => sync(source, measuredTransport));
        check(sample.serverAcknowledgedAtMs !== undefined && records.length > 0, 'upload_acknowledged');
        sample.commandToServerAckMs = sample.serverAcknowledgedAtMs - sample.commandStartedAtMs;
        sample.destinationSync = await span('incremental_second_client_apply', () => sync(peer, peerConnection.transport));
        sample.secondClientAppliedAtMs = meter.now();
        sample.commandToSecondClientApplyMs = sample.secondClientAppliedAtMs - sample.commandStartedAtMs;
        await sameFacts(source, peer);
        target = connect();
        sample.bootstrapSync = await span('fresh_second_client_bootstrap', () => sync(destination!, target!.transport));
        sample.freshBootstrapCompletedAtMs = meter.now();
        sample.capturedUploadRecords = records.length;
        await sameFacts(source, destination);
        await sameFacts(source, peer);
        check((await counts(source)).check_ins === sample.countsBefore.check_ins + size, 'expected_check_in_count');
        await span('local_query_list_active_boards', async () => { check(unwrap(await listActiveBoards(source.deps)).length === 1, 'local_query'); });
        await span('warm_api_profile_rtt', async () => {
          const result = await connection.client.query(api.profile, {});
          check('data' in result && result.data !== null && result.complete, 'api_query');
        });
        await span('empty_sync', async () => {
          const value = await sync(source, connection.transport);
          check(value.uploaded === 0 && value.applied === 0, 'empty_sync_counts');
        });
        const ledger = await destination.db.getAllAsync('SELECT * FROM coin_ledger ORDER BY id');
        await span('replay_upload', async () => {
          for (let offset = 0; offset < records.length; offset += 200) await connection.transport.upload(records.slice(offset, offset + 200));
        });
        // force an actual full fetch/reapply, rather than checking an already-advanced cursor.
        await destination.db.runAsync('UPDATE sync_state SET change_token = NULL WHERE id = 1');
        await span('replay_apply', () => sync(destination!, target!.transport));
        check(JSON.stringify(ledger) === JSON.stringify(await destination.db.getAllAsync('SELECT * FROM coin_ledger ORDER BY id')), 'replay_no_duplicate_ledger');
        await sameFacts(source, destination);
        const reopened = new NodeSqlDatabase(sourceFile.path);
        try {
          const durable = await reopened.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM check_ins');
          check(durable!.n === sample.countsBefore.check_ins + size, 'file_reopen_durability');
          check((await reopened.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM mutation_outbox'))!.n === 0, 'durable_empty_outbox');
        } finally { await reopened.closeAsync(); }
        sample.countsAfter = await counts(source);
        sample.invariants = { durableFileReopen: true, converged: true, emptyOutboxes: true, replayLedgerUnchanged: true };
      } catch (cause) {
        sample.error = errorCode(cause);
        if (cause instanceof CheckFailed) sample.failedCheck = cause.message;
        throw cause;
      } finally {
        clearTimeout(timer); meter.offline = false;
        if (target) await closeClient(target.client);
        if (destination) { await destination.db.closeAsync(); databases.delete(destination.db); }
        sample.endedAtMs = meter.now(); sample.http = httpSummary(meter.events.slice(eventStart));
        meter.phase = 'between_samples';
        await save();
      }
    };
    for (let i = -options.warmup; i < options.repeat; i++) {
      const kinds = ['warm_write', 'disabled', 'offline'];
      const rotate = (i + options.warmup) % kinds.length;
      for (const kind of [...kinds.slice(rotate), ...kinds.slice(0, rotate)]) await trial(kind, i, i < 0, 1);
    }
    for (let i = -options.warmup; i < options.backlogRepeat; i++) {
      const rotate = (i + options.warmup) % options.backlogs.length;
      for (const size of [...options.backlogs.slice(rotate), ...options.backlogs.slice(0, rotate)]) await trial('backlog', i, i < 0, size);
    }
    report.status = 'passed';
  } catch (cause) {
    report.status = 'failed'; report.error = errorCode(cause); process.exitCode = 1;
    if (cause instanceof CheckFailed) report.failedCheck = cause.message;
  } finally {
    clearTimeout(totalTimer); meter.aborter.abort();
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    for (const client of clients) { try { await bounded(client.close(), 10_000, 'client close'); } catch { report.cleanupErrors.push('client_close'); } }
    for (const db of databases) { try { await db.closeAsync(); } catch { report.cleanupErrors.push('database_close'); } }
    try { await host?.stop(); } catch { report.cleanupErrors.push('local_host_stop'); }
    try { await rm(temporary, { recursive: true, force: true }); } catch { report.cleanupErrors.push('temporary_files_remove'); }
    if (report.cleanupErrors.length) { report.status = 'failed'; process.exitCode = 1; }
    await save();
    console.log(JSON.stringify({ status: report.status, artifact: options.output, samples: samples.length,
      purpose: report.purpose, error: report.error, cleanupErrors: report.cleanupErrors }));
  }
}

void main().catch(() => { console.error('benchmark setup failed; check CLI options and output path'); process.exitCode = 1; });
