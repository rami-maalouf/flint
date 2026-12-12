import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { DevServerHandle } from '@expo/snapback6/test';

import { clientFor, sha256, signUp, startBackend } from './helpers.ts';

let dev: DevServerHandle;
beforeAll(async () => { dev = await startBackend(); });
beforeEach(async () => { await dev.reset(); });
afterAll(async () => { await dev.stop(); });

const STAMP = '01790000000000-00001-device-a';
const record = (overrides: Record<string, unknown> = {}) => {
  const payload = (overrides.payload as string | undefined) ?? JSON.stringify({ title: 'Read' });
  const mutationStamp = (overrides.mutation_stamp as string | undefined) ?? STAMP;
  return {
    entity_type: 'board', entity_id: randomUUID(), variant: mutationStamp, mutation_stamp: mutationStamp,
    schema_version: 2, deleted: false, payload, digest: sha256(payload), ...overrides,
  };
};

test('accounts are isolated and every version is kept once', async () => {
  const alice = await signUp(dev.baseUrl), bob = await signUp(dev.baseUrl);
  const read = async (account: typeof alice, after = 0) => (await account.client.api.queries.changes({ after })).data.rows;
  const first = record();
  expect((await alice.client.api.ops.uploadRecord(first)).status).toBe('accepted');
  expect(await read(bob)).toEqual([]);
  const replay = await alice.client.api.ops.uploadRecord(first);
  expect(replay).toMatchObject({ status: 'accepted', noop: true });
  // an older or newer version of the same entity is a separate row; clients keep the newest stamp.
  const newerPayload = JSON.stringify({ title: 'Write' });
  const newerStamp = '01790000000001-00000-device-b';
  const newer = { ...first, variant: newerStamp, mutation_stamp: newerStamp, payload: newerPayload, digest: sha256(newerPayload) };
  expect((await alice.client.api.ops.uploadRecord(newer)).status).toBe('accepted');
  const rows = await read(alice);
  expect(rows.map(row => [row.mutation_stamp, row.revision])).toEqual([[STAMP, 1], [newerStamp, 2]]);
  expect((await alice.client.api.queries.ledger({ id: 'account' })).data.row?.revision).toBe(2);
  // the same stamp with a different body is ambiguous and refused.
  const ambiguous = await alice.client.api.ops.uploadRecord({ ...newer, payload: '{"title":"Other"}', digest: sha256('{"title":"Other"}') });
  expect(ambiguous.code).toBe('STAMP_CONFLICT');
  expect(await read(alice, 2)).toEqual([]);
}, 120_000);

test('immutable facts keep conflicting evidence under their content digest', async () => {
  const alice = await signUp(dev.baseUrl);
  const factPayload = '{"kind":"complete"}';
  const fact = record({ entity_type: 'habit_action', payload: factPayload, digest: sha256(factPayload), variant: sha256(factPayload) });
  expect((await alice.client.api.ops.uploadRecord(fact)).status).toBe('accepted');
  const otherPayload = '{"kind":"undo"}';
  const other = { ...fact, payload: otherPayload, digest: sha256(otherPayload), variant: sha256(otherPayload) };
  expect((await alice.client.api.ops.uploadRecord(other)).status).toBe('accepted');
  expect((await alice.client.api.ops.uploadRecord(fact)).noop).toBe(true);
  expect((await alice.client.api.queries.changes({ after: 0 })).data.rows).toHaveLength(2);
  expect((await alice.client.api.ops.uploadRecord({ ...fact, deleted: true })).code).toBe('INVALID_FACT');
  expect((await alice.client.api.ops.uploadRecord({ ...fact, schema_version: 1 })).code).toBe('INVALID_FACT');
  expect((await alice.client.api.ops.uploadRecord({ ...fact, variant: STAMP })).code).toBe('INVALID_FACT');
}, 120_000);

test('malformed uploads are refused', async () => {
  const alice = await signUp(dev.baseUrl);
  const ops = alice.client.api.ops;
  expect((await ops.uploadRecord(record({ entity_type: 'profile' }))).code).toBe('INVALID_TYPE');
  expect((await ops.uploadRecord(record({ variant: 'something-else' }))).code).toBe('INVALID_VARIANT');
  expect((await ops.uploadRecord(record({ payload: undefined }))).code).toBe('INVALID_PAYLOAD');
  expect((await ops.uploadRecord(record({ payload: 'a'.repeat(32_769) }))).status).toBe('refused');
  expect((await ops.uploadRecord(record({ mutation_stamp: 'short', variant: 'short' }))).status).toBe('refused');
  expect((await ops.uploadRecord(record({ digest: 'abc' }))).status).toBe('refused');
  // the vault is closed to raw row writes; only the upload op may change it.
  expect(alice.client.api).not.toHaveProperty('write');
}, 120_000);

test('signed-out clients cannot read or write', async () => {
  const anonymous = clientFor(dev.baseUrl);
  expect((await anonymous.api.tryQueries.changes({ after: 0 })).ok).toBe(false);
  const alice = await signUp(dev.baseUrl);
  await alice.client.snapback.logout();
  expect((await alice.client.api.tryQueries.changes({ after: 0 })).ok).toBe(false);
}, 120_000);

test('pagination cannot skip tied or concurrent changes', async () => {
  const bob = await signUp(dev.baseUrl);
  for (let offset = 0; offset < 205; offset += 5) {
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => bob.client.api.ops.uploadRecord(record())));
    for (const outcome of outcomes) expect(outcome.status).toBe('accepted');
  }
  const page = (await bob.client.api.queries.changes({ after: 0 })).data;
  expect(page.rows).toHaveLength(200);
  expect(page.has_more).toBe(true);
  await bob.client.api.ops.uploadRecord(record());
  const next = (await bob.client.api.queries.changes({ after: page.rows.at(-1)!.revision })).data;
  expect(next.rows).toHaveLength(6);
  expect(next.has_more).toBe(false);
  const all = [...page.rows, ...next.rows];
  expect(new Set(all.map(row => row.revision)).size).toBe(206);
}, 120_000);
