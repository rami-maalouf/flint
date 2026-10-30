import { Button, Host, Column } from '@expo/ui';
import * as Application from 'expo-application';
import { Link, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AppState, Platform, ScrollView, View } from 'react-native';

import { AppText } from '@/components/foundation/app-text';
import { setICloudSyncEnabled } from '@/core/domain/commands';
import type { CommandId } from '@/core/domain/ids';
import { getHomeBoardProjection, getSyncSummary } from '@/core/domain/queries';
import { ok } from '@/core/domain/result';
import { useProduct, useProductQuery } from '@/features/product-store/context';
import { benchmarkCore, unwrap } from './fixture';
import { conditionState, attestSyntheticAccount, verifySyntheticAccount } from './condition';
import { exportResult, prepareContainer, readMarker, resultExists, saveMarker } from './storage';
import { idleProbe, runSnapshot, runWorkload, workloadIdentity, type Sample } from './runner';

const moduleEvaluatedAt = performance.now();
type SyncEvent = { atMonotonicMs: number; status: string; busy: boolean; observationCount: number };
type PendingQuery = { afterVersion: number; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
const hermes = () => !!(globalThis as typeof globalThis & { HermesInternal?: unknown }).HermesInternal;

export default function PerformanceScreen() {
  const product = useProduct();
  const latest = useRef(product);
  useEffect(() => { latest.current = product; }, [product]);
  const { runId } = useLocalSearchParams<{ runId?: string }>();
  const pending = useRef<PendingQuery | null>(null);
  const lock = useRef(false);
  const syncEvents = useRef<SyncEvent[] | null>(null);
  useEffect(() => { syncEvents.current?.push({ atMonotonicMs: performance.now(), status: product.sync.status,
    busy: product.sync.busy, observationCount: conditionState().observationCount }); }, [product.sync.status, product.sync.busy]);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState('Use a newly created, dedicated simulator. Preparation refuses existing data.');
  const [path, setPath] = useState('');
  const mountedAt = useRef<number | null>(null);
  useEffect(() => { mountedAt.current = performance.now(); }, []);
  const requestedVersion = product.version;
  const home = useProductQuery(async core => {
    // this query does not inspect data until the container has been approved.
    if (!ready) return ok({ version: requestedVersion, cards: 0 });
    const result = await getHomeBoardProjection(benchmarkCore(core));
    return result.ok ? ok({ version: requestedVersion, cards: result.value.length }) : result;
  }, [ready]);
  useEffect(() => {
    const wait = pending.current;
    if (!wait || home.status === 'loading') return;
    if (home.status === 'error') {
      pending.current = null;
      clearTimeout(wait.timer);
      wait.reject(new Error('mounted query failed'));
    } else if (home.value.version > wait.afterVersion) {
      pending.current = null;
      clearTimeout(wait.timer);
      wait.resolve();
    }
  }, [home]);
  useEffect(() => () => {
    const wait = pending.current;
    if (wait) { clearTimeout(wait.timer); wait.reject(new Error('benchmark route unmounted')); pending.current = null; }
  }, []);

  const act = (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    void work().catch(() => setStatus('Action refused or failed. Check the dedicated container, account, and sync state. No existing data is cleared.'))
      .finally(() => { lock.current = false; setBusy(false); });
  };
  const prepare = async () => {
    if (latest.current.scope.kind !== 'real') throw new Error('real scope required');
    const dispatch = await latest.current.scope.run(async ({ core }) => { await prepareContainer(core); });
    if (!dispatch.started) throw new Error('inactive scope');
    setReady(true);
    latest.current.invalidate();
    setStatus('Synthetic fixture ready: 7 boards, 75 initial check-ins. Sync is initially disabled.');
  };
  const setSync = async (enabled: boolean) => {
    const p = latest.current;
    const marker = await readMarker(p.core);
    const condition = conditionState();
    if (enabled && (!condition.enabledSupported || !condition.accountReady)) throw new Error('isolated account required');
    if (enabled) await verifySyntheticAccount(p.core, true);
    if (!enabled) p.pauseSync();
    try { unwrap(await setICloudSyncEnabled(p.core, { commandId: p.core.ids.uuid() as CommandId, enabled })); }
    finally { if (!enabled) p.resumeSync(); }
    if (enabled && marker.accountProof) { marker.accountProof.firstEnabledAtUtc ??= new Date().toISOString(); saveMarker(marker); }
    p.invalidate();
    setStatus(enabled ? 'Sync enabled. Wait for up_to_date and an empty queue before measuring.' : 'Sync disabled through the real domain setting.');
  };
  const run = async (mode: 'idle' | 'workload') => {
    const p = latest.current;
    if (__DEV__ || !hermes() || Platform.OS !== 'ios' || p.scope.kind !== 'real') throw new Error('Hermes iOS Release required');
    const id = runId ?? `${mode}-${Date.now()}`;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || resultExists(id)) throw new Error('unique run id required');
    const marker = await readMarker(p.core);
    const sync = unwrap(await getSyncSummary(p.core));
    if (!sync.enabled) {
      // let the real runtime consume the persisted setting and close its observer.
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      if (conditionState().observationCount !== 0) throw new Error('observation still active; retry after it closes');
    }
    const condition = conditionState();
    if (sync.enabled && (!condition.enabledSupported || !condition.accountReady || sync.pendingChanges !== 0 ||
      p.sync.busy || p.sync.status !== 'up_to_date')) throw new Error('enabled sync must be isolated and drained');
    if (sync.enabled) await verifySyntheticAccount(p.core);
    const before = await runSnapshot(p.core);
    const samples: Sample[] = [];
    const startedAtUtc = new Date().toISOString();
    const startedAtMonotonicMs = performance.now();
    const events: SyncEvent[] = [{ atMonotonicMs: startedAtMonotonicMs, status: latest.current.sync.status,
      busy: latest.current.sync.busy, observationCount: conditionState().observationCount }];
    syncEvents.current = events;
    let failure: string | null = null;
    let interrupted = AppState.currentState !== 'active';
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') interrupted = true; });
    setStatus(`Running ${mode}: ${sync.enabled ? 'sync enabled' : 'sync disabled'}. Keep this screen foregrounded.`);
    const dispatch = await p.scope.run(async () => {
      let timer: ReturnType<typeof setInterval> | null = null;
      try {
        if (mode === 'idle') await idleProbe(samples);
        else {
          let last = performance.now();
          let iteration = 0;
          timer = setInterval(() => {
            const now = performance.now();
            samples.push({ kind: 'eventLoopTimerGap', operation: 'setInterval(20)', phase: 'workload', iteration: iteration++, startMonotonicMs: last, endMonotonicMs: now, durationMs: now - last - 20, error: null });
            last = now;
          }, 20);
          await runWorkload({ core: p.core,
            queryReady: () => new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => { pending.current = null; reject(new Error('query timeout')); }, 10000);
              pending.current = { afterVersion: latest.current.version, resolve, reject, timer };
              latest.current.invalidate();
            }),
            nextFrame: () => new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => { cancelAnimationFrame(frame); reject(new Error('frame callback timeout')); }, 10000);
              const frame = requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
            }),
          }, samples, marker.addedChecks, () => { marker.addedChecks++; saveMarker(marker); });
        }
      } catch { failure = 'benchmark operation failed; inspect sample errors and counts'; }
      finally {
        if (timer !== null) clearInterval(timer);
        subscription.remove();
        saveMarker(marker);
      }
    });
    if (!dispatch.started) { subscription.remove(); throw new Error('inactive scope'); }
    const workloadEndedAtMonotonicMs = performance.now();
    const after = await runSnapshot(p.core);
    const drainStartedAtMonotonicMs = performance.now();
    let afterDrain = after;
    if (sync.enabled) {
      while (performance.now() - drainStartedAtMonotonicMs < 30000) {
        afterDrain = await runSnapshot(p.core);
        if (afterDrain.sync.pendingChanges === 0 && !latest.current.sync.busy && latest.current.sync.status === 'up_to_date') break;
        await new Promise<void>(resolve => setTimeout(resolve, 100));
      }
    }
    const drainEndedAtMonotonicMs = performance.now();
    syncEvents.current = null;
    events.push({ atMonotonicMs: drainEndedAtMonotonicMs, status: latest.current.sync.status,
      busy: latest.current.sync.busy, observationCount: conditionState().observationCount });
    const drainComplete = sync.enabled ? afterDrain.sync.pendingChanges === 0 && !latest.current.sync.busy && latest.current.sync.status === 'up_to_date' : null;
    const uri = exportResult(id, {
      formatVersion: 2, runId: id, mode, startedAtUtc, startedAtMonotonicMs, workloadEndedAtMonotonicMs,
      condition: { ...condition, syncEnabled: sync.enabled, label: sync.enabled ? 'sync configured enabled; correlate observed busy intervals separately' : 'sync disabled' },
      syntheticAccountEvidence: marker.accountProof ?? null, syncEvents: events,
      drainEvidence: { startedAtMonotonicMs: drainStartedAtMonotonicMs, endedAtMonotonicMs: drainEndedAtMonotonicMs, complete: drainComplete, afterDrain },
      build: { applicationId: Application.applicationId, version: Application.nativeApplicationVersion,
        buildNumber: Application.nativeBuildVersion, sourceBase: process.env.EXPO_PUBLIC_PERFORMANCE_SOURCE_BASE,
        profile: process.env.EXPO_PUBLIC_PERFORMANCE_PROFILE, image: process.env.EXPO_PUBLIC_PERFORMANCE_IMAGE,
        instrumentVersion: '2', dev: __DEV__, hermes: hermes(), platform: Platform.OS, os: Platform.Version },
      workload: workloadIdentity, before, after, samples, failure, interrupted,
      startupMarks: { kind: 'JSRouteModuleAndMountOnly', moduleEvaluatedAt, firstEffectAt: mountedAt.current,
        limitation: 'not native startup or cold launch; route can load lazily' },
      syncStatusBefore: p.sync.status, syncStatusAfter: latest.current.sync.status,
    });
    setPath(uri);
    setStatus(failure || interrupted ? 'Exported with failure or interruption. Do not treat as a successful trial.' : `Exported ${samples.length} raw samples.`);
  };
  const condition = conditionState();
  return <>
    <Stack.Screen options={{ title: 'Performance benchmark', headerShown: true }} />
    <ScrollView contentContainerStyle={{ padding: 20, gap: 16, paddingBottom: 48 }}>
      <AppText variant="title2">Synthetic native benchmark</AppText>
      <AppText>Hermes Release only. Each workload adds 45 check-ins: 5 warmup and 40 measured. Use matching fresh fixtures for each comparison.</AppText>
      <AppText testID="performance-status" accessibilityLiveRegion="polite">{status}</AppText>
      <AppText testID="performance-sync-state">{condition.provider}: {product.sync.status}{product.sync.busy ? ' (busy)' : ''}. Account ready: {String(condition.accountReady)}. Open or opening observations: {condition.observationCount}.</AppText>
      <Host matchContents><Column spacing={12}>
        <Button label="Prepare fresh synthetic container" testID="performance-prepare" disabled={busy} onPress={() => act(prepare)} />
        <Button label="Disable sync" testID="performance-sync-disable" disabled={busy || !ready} onPress={() => act(() => setSync(false))} />
        {condition.enabledSupported && <Button label="Attest new synthetic account" testID="performance-attest-account" disabled={busy || !ready} onPress={() => act(async () => {
          await attestSyntheticAccount(latest.current.core); setStatus('New synthetic account attested and empty remote stream verified.');
        })} />}
        {condition.enabledSupported && <Button label="Enable isolated synthetic account sync" testID="performance-sync-enable" disabled={busy || !ready} onPress={() => act(() => setSync(true))} />}
        <Button label="Measure 5 seconds idle" testID="performance-run-idle" disabled={busy || !ready} onPress={() => act(() => run('idle'))} />
        <Button label="Run 40 measured check-ins" testID="performance-run-workload" disabled={busy || !ready} onPress={() => act(() => run('workload'))} />
      </Column></Host>
      {condition.enabledSupported && <View><Link href="/settings/sync">Set up the isolated synthetic account manually</Link>
        <AppText>Create a brand-new synthetic account on the disposable loopback backend, leave sync disabled, return here and attest before enabling. Existing accounts are forbidden. No credentials are collected by this harness.</AppText></View>}
      <AppText>Timings describe awaited commits, queries, and JS callbacks. They do not measure displayed pixels or backend convergence.</AppText>
      {path !== '' && <AppText testID="performance-export-path">{path}</AppText>}
    </ScrollView>
  </>;
}
