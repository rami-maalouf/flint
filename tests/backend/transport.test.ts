import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { DevServerHandle } from '@expo/snapback6/test';

import { INLINE_PAYLOAD_BYTES, recordKey } from '../../src/platform/backend/transport.ts';
import { type Network, sha256, signUp, startBackend, transportFor } from './helpers.ts';

let dev: DevServerHandle;
beforeAll(async () => { dev = await startBackend(); });
beforeEach(async () => { await dev.reset(); });
afterAll(async () => { await dev.stop(); });

// key order matches the normalized record the transport encodes, so a test can hash it the same way.
const make = (fields: Record<string, string | number | null>, overrides: { entityType?: 'board' | 'activity_period'; entityId?: string } = {}) => ({
  schemaVersion: 2, entityType: overrides.entityType ?? 'board' as const, entityId: overrides.entityId ?? randomUUID(),
  mutationStamp: '01790000000000-00001-device-a', deleted: false, fields,
});

test('round-trips small and large unicode records and ignores replays', async () => {
  const network: Network = { offline: false };
  const account = await signUp(dev.baseUrl, network);
  let current = true;
  const transport = transportFor(account, () => current);
  await transport.ensureZone();
  const small = make({ title: 'Read' });
  // over the inline limit, so it travels as an asset.
  const large = make({ note: 'a😀é'.repeat(180_000) });
  expect(new TextEncoder().encode(JSON.stringify(large)).byteLength).toBeGreaterThan(INLINE_PAYLOAD_BYTES);
  await transport.upload([small, large]);
  const first = await transport.fetchChanges(null);
  expect(first.records).toEqual([small, large]);
  expect(first.more).toBe(false);
  await transport.upload([small, large]);
  expect((await transport.fetchChanges(first.nextToken)).records).toEqual([]);
  network.offline = true;
  await expect(transport.upload([make({ title: 'Offline' })])).rejects.toMatchObject({ code: 'offline' });
  await expect(transport.fetchChanges(first.nextToken)).rejects.toMatchObject({ code: 'offline' });
  // a request that times out or is cancelled is a lost connection too, not a server refusal.
  for (const name of ['TimeoutError', 'AbortError']) {
    network.cause = () => new DOMException('the request did not finish', name);
    await expect(transport.fetchChanges(first.nextToken)).rejects.toMatchObject({ code: 'offline' });
  }
  network.cause = undefined;
  network.offline = false;
  current = false;
  await expect(transport.fetchChanges(first.nextToken)).rejects.toMatchObject({ code: 'signed_out' });
}, 120_000);

test('a retry finishes a large record whose upload stopped after its row committed', async () => {
  const account = await signUp(dev.baseUrl);
  const transport = transportFor(account);
  const large = make({ note: 'b'.repeat(INLINE_PAYLOAD_BYTES + 10) });
  const encoded = JSON.stringify(large);
  const bytes = new TextEncoder().encode(encoded);
  // the first attempt commits the row and loses the asset upload.
  const intent = account.client.snapback.mintAssetIntent(bytes, 'application/json');
  const outcome = await account.client.api.ops.uploadRecord({
    entity_type: 'board', entity_id: large.entityId, variant: large.mutationStamp, mutation_stamp: large.mutationStamp,
    schema_version: 2, deleted: false, body: intent.fieldBytes, digest: sha256(encoded),
  });
  expect(outcome.status).toBe('accepted');
  expect((await account.client.snapback.tryFetchAsset(intent.assetIdHex)).code).toBe('PENDING');
  // a device that pulls now cannot read the body yet, and says so instead of skipping it.
  await expect(transport.fetchChanges(null)).rejects.toMatchObject({ code: 'failure' });
  await transport.upload([large]);
  const stored = await account.client.api.queries.record({ id: recordKey(large, large.mutationStamp) });
  expect(stored.data.row?.body?.assetIdHex).toBe(intent.assetIdHex);
  expect((await transport.fetchChanges(null)).records).toEqual([large]);
}, 120_000);

test('a newer version replaces a large version whose body was never uploaded', async () => {
  const account = await signUp(dev.baseUrl);
  const transport = transportFor(account);
  const stale = make({ note: 'c'.repeat(INLINE_PAYLOAD_BYTES + 10) });
  const encoded = JSON.stringify(stale);
  // the phone commits the row, loses the asset upload, and edits the record before it retries,
  // so it never sends that version's body again.
  const intent = account.client.snapback.mintAssetIntent(new TextEncoder().encode(encoded), 'application/json');
  await account.client.api.ops.uploadRecord({
    entity_type: 'board', entity_id: stale.entityId, variant: stale.mutationStamp, mutation_stamp: stale.mutationStamp,
    schema_version: 2, deleted: false, body: intent.fieldBytes, digest: sha256(encoded),
  });
  const other = make({ title: 'Other' });
  const newer = { ...stale, mutationStamp: '01790000000001-00000-device-a', fields: { note: 'edited' } };
  await transport.upload([other, newer]);
  // every device skips the stale version instead of waiting for it forever.
  const page = await transport.fetchChanges(null);
  expect(page.records).toEqual([other, newer]);
  expect(page.more).toBe(false);
}, 120_000);

test('a refused upload names the server reason', async () => {
  const account = await signUp(dev.baseUrl);
  const transport = transportFor(account);
  const first = make({ title: 'A' });
  await transport.upload([first]);
  // the same stamp with different content can never be stored, so the person sees why sync stopped.
  await expect(transport.upload([{ ...first, fields: { title: 'B' } }])).rejects.toMatchObject({
    code: 'failure', message: expect.stringContaining('STAMP_CONFLICT'),
  });
}, 120_000);

test('a stale session is reported as signed out', async () => {
  const account = await signUp(dev.baseUrl);
  await account.client.snapback.logout();
  const transport = transportFor(account);
  await expect(transport.ensureZone()).rejects.toMatchObject({ code: 'signed_out' });
  await expect(transport.upload([make({ title: 'Late' })])).rejects.toMatchObject({ code: 'signed_out' });
}, 120_000);

test('activity periods keep their composite id in the record key', async () => {
  const account = await signUp(dev.baseUrl);
  const transport = transportFor(account);
  const period = make({ board_id: 'b', start_date: '2026-12-01' }, { entityType: 'activity_period', entityId: `${randomUUID()}|2026-12-01` });
  await transport.upload([period]);
  const stored = await account.client.api.queries.record({ id: recordKey(period, period.mutationStamp) });
  expect(stored.data.row?.entity_id).toBe(period.entityId);
  expect((await transport.fetchChanges(null)).records).toEqual([period]);
}, 120_000);

test('a react native runtime with window.location can sync', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: 'habitsystemfullstack://' } } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { product: 'ReactNative' } });
    const account = await signUp(dev.baseUrl);
    const transport = transportFor(account);
    const record = make({ title: 'Native' });
    await transport.upload([record]);
    expect((await transport.fetchChanges(null)).records).toEqual([record]);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else Reflect.deleteProperty(globalThis, 'window');
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator); else Reflect.deleteProperty(globalThis, 'navigator');
  }
}, 120_000);
