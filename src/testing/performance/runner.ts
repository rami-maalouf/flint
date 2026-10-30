import { createCheckIn } from '@/core/domain/commands';
import type { CommandId } from '@/core/domain/ids';
import { getHomeBoardProjection, getBoardHeatmap, getGroupedCheckInHistory, getSyncSummary } from '@/core/domain/queries';
import type { ProductCore } from '@/platform/database/product-core';
import { benchmarkCore, datasetCounts, FIXED_UTC, FIXED_ZONE, FIXTURE_BOARD_IDS, FIXTURE_ID, unwrap, validateFixture } from './fixture';

export const WARMUP = 5;
export const REPETITIONS = 40;
export type Sample = { kind: string; operation: string; phase: 'warmup' | 'measured' | 'idle' | 'workload'; iteration: number; startMonotonicMs: number; endMonotonicMs: number; durationMs: number; error: string | null };
export type Probe = { core: ProductCore; queryReady(): Promise<void>; nextFrame(): Promise<void> };

export async function timeSample<T>(samples: Sample[], kind: string, operation: string, phase: Sample['phase'], iteration: number, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let error: string | null = null;
  try { return await run(); } catch (cause) {
    error = cause instanceof Error && /^domain:[a-z_]+$/.test(cause.message) ? cause.message : 'operation failed';
    throw cause;
  } finally { const end = performance.now(); samples.push({ kind, operation, phase, iteration, startMonotonicMs: start, endMonotonicMs: end, durationMs: end - start, error }); }
}

export async function idleProbe(samples: Sample[], durationMs = 5000): Promise<void> {
  const end = performance.now() + durationMs;
  let iteration = 0;
  while (performance.now() < end) {
    const start = performance.now();
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    samples.push({ kind: 'eventLoopTimerGap', operation: 'setTimeout(20)', phase: 'idle', iteration: iteration++,
      startMonotonicMs: start, endMonotonicMs: performance.now(), durationMs: performance.now() - start - 20, error: null });
  }
}

export async function runWorkload(probe: Probe, samples: Sample[], addedChecks: number, committed: () => void): Promise<void> {
  const core = benchmarkCore(probe.core);
  await validateFixture(core, addedChecks);
  for (let i = 0; i < WARMUP + REPETITIONS; i++) {
    const phase = i < WARMUP ? 'warmup' : 'measured';
    const result = await timeSample(samples, 'domainCommit', 'createCheckIn', phase, i, async () =>
      unwrap(await createCheckIn(core, { commandId: core.ids.uuid() as CommandId, boardId: FIXTURE_BOARD_IDS[0],
        source: 'app', note: 'synthetic performance check-in' })));
    if (!result.created) throw new Error('expected a new count check-in');
    committed();
    await timeSample(samples, 'queryReady', 'mountedHomeAfterInvalidate', phase, i, probe.queryReady);
    await timeSample(samples, 'nextJSFrameCallback', 'requestAnimationFrame', phase, i, probe.nextFrame);
    await timeSample(samples, 'nativeSQLite', 'countCheckInsAwait', phase, i, () =>
      core.db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM check_ins'));
    await timeSample(samples, 'queryReady', 'homeProjectionAwait', phase, i, async () => unwrap(await getHomeBoardProjection(core)));
    await timeSample(samples, 'queryReady', 'boardHeatmapAwait', phase, i, async () => unwrap(await getBoardHeatmap(core, FIXTURE_BOARD_IDS[0], { days: 365 })));
    await timeSample(samples, 'queryReady', 'groupedHistoryAwait', phase, i, async () => unwrap(await getGroupedCheckInHistory(core, FIXTURE_BOARD_IDS[0], { limit: 100 })));
  }
}

export async function runSnapshot(core: ProductCore) {
  const settings = await core.db.getFirstAsync<{ schema_revision: number }>('SELECT schema_revision FROM app_settings WHERE id = 1');
  return { dataset: await datasetCounts(core.db), sync: unwrap(await getSyncSummary(core)), schema: settings?.schema_revision };
}
export const workloadIdentity = { fixture: FIXTURE_ID, clockUtc: FIXED_UTC, timeZone: FIXED_ZONE, warmup: WARMUP,
  repetitions: REPETITIONS, checkInsPerRun: WARMUP + REPETITIONS, historyLimit: 100, heatmapDays: 365,
  timing: 'performance.now around each actual await; mounted query publication observed in React effect; RAF is a JS callback, never pixels',
  limitations: 'product runtime side effects use wall clock; benchmark domain commands and queries use the fixed logical clock; runtime ids are random; no native launch or paint timing' };
