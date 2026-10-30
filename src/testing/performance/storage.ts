import { File, Paths } from 'expo-file-system';
import type { ProductCore } from '@/platform/database/product-core';
import { FIXTURE_ID, assertFreshContainer, seedFixture, validateFixture } from './fixture';

const markerFile = () => new File(Paths.document, 'habit-performance-container-v1.json');
export type ContainerMarker = { fixture: string; deviceId: string; addedChecks: number; state: 'preparing' | 'ready'; accountProof?: { kind: 'operator-attested-new-synthetic-account'; principalDigest: string; endpoint: string; remoteEmptyVerifiedAtUtc: string; remoteCount: 0; firstEnabledAtUtc?: string } };
export const enabled = () => process.env.EXPO_PUBLIC_PERFORMANCE_BENCHMARK === '1';
export function requireBenchmark(): void {
  if (!enabled()) throw new Error('benchmark unavailable');
}
async function deviceId(core: ProductCore): Promise<string> {
  const row = await core.db.getFirstAsync<{ device_id: string }>('SELECT device_id FROM app_settings WHERE id = 1');
  if (!row) throw new Error('container identity unavailable');
  return row.device_id;
}
export async function readMarker(core: ProductCore): Promise<ContainerMarker> {
  requireBenchmark();
  if (!markerFile().exists) throw new Error('prepare a fresh dedicated benchmark container first');
  const marker: ContainerMarker = JSON.parse(await markerFile().text());
  if (marker.fixture !== FIXTURE_ID || marker.deviceId !== await deviceId(core) || marker.state !== 'ready' ||
    !Number.isSafeInteger(marker.addedChecks) || marker.addedChecks < 0) throw new Error('benchmark container marker mismatch');
  await validateFixture(core, marker.addedChecks);
  return marker;
}
export function saveMarker(marker: ContainerMarker): void {
  requireBenchmark();
  markerFile().write(JSON.stringify(marker));
}
export async function prepareContainer(core: ProductCore): Promise<ContainerMarker> {
  requireBenchmark();
  if (markerFile().exists) return readMarker(core);
  await assertFreshContainer(core);
  const marker: ContainerMarker = { fixture: FIXTURE_ID, deviceId: await deviceId(core), addedChecks: 0, state: 'preparing' };
  saveMarker(marker);
  await seedFixture(core);
  marker.state = 'ready';
  saveMarker(marker);
  return marker;
}
export function exportResult(runId: string, value: unknown): string {
  requireBenchmark();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runId)) throw new Error('invalid run id');
  const file = new File(Paths.document, `habit-performance-${runId}.json`);
  if (file.exists) throw new Error('run id already exported');
  file.write(JSON.stringify(value, null, 2));
  return file.uri;
}
export const resultExists = (runId: string) => new File(Paths.document, `habit-performance-${runId}.json`).exists;
