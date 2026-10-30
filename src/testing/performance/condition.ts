import { api } from '../../../snapback/generated/api';
import { getSyncSummary } from '@/core/domain/queries';
import type { ProductCore } from '@/platform/database/product-core';
import { backendSession, backendUrl, hashText } from '@/platform/backend';
import { unwrap } from './fixture';
import { benchmarkObservationCount } from './runtime-state';
import { readMarker, saveMarker } from './storage';

export function conditionState() {
  const url = new URL(backendUrl);
  const isolated = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return { observationCount: benchmarkObservationCount(), provider: 'snapback', enabledSupported: isolated,
    accountReady: isolated && backendSession.getSnapshot().session !== null, endpoint: backendUrl };
}
async function connectionIdentity() {
  if (!conditionState().enabledSupported) throw new Error('loopback backend required');
  const connection = await backendSession.connection();
  const principalDigest = await hashText(JSON.stringify([backendUrl, connection.session.principal]));
  return { connection, principalDigest };
}
async function assertEmptyRemote(connection: Awaited<ReturnType<typeof backendSession.connection>>) {
  const result = await connection.client.query(api.changes, { after: 0 });
  if ('denied' in result || !result.complete || !Array.isArray(result.data) || result.data.length !== 0 || !connection.isCurrent()) {
    throw new Error('new synthetic account must have an empty remote record stream');
  }
}
export async function attestSyntheticAccount(core: ProductCore): Promise<void> {
  const marker = await readMarker(core);
  if (unwrap(await getSyncSummary(core)).enabled || marker.accountProof?.firstEnabledAtUtc) throw new Error('attest before first enable only');
  const { connection, principalDigest } = await connectionIdentity();
  await assertEmptyRemote(connection);
  marker.accountProof = { kind: 'operator-attested-new-synthetic-account', principalDigest, endpoint: backendUrl,
    remoteEmptyVerifiedAtUtc: new Date().toISOString(), remoteCount: 0 };
  saveMarker(marker);
}
export async function verifySyntheticAccount(core: ProductCore, beforeEnable = false): Promise<void> {
  const marker = await readMarker(core);
  const { connection, principalDigest } = await connectionIdentity();
  const proof = marker.accountProof;
  if (proof?.kind !== 'operator-attested-new-synthetic-account' || proof.principalDigest !== principalDigest ||
    proof.endpoint !== backendUrl || proof.remoteCount !== 0) throw new Error('synthetic account attestation required');
  if (beforeEnable && !proof.firstEnabledAtUtc) await assertEmptyRemote(connection);
  else if (!proof.firstEnabledAtUtc) throw new Error('first enable evidence missing');
}
