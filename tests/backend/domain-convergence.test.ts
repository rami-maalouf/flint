import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { DevServerHandle } from '@expo/snapback6/test';

import { createCheckIn, setICloudSyncEnabled, updateBoard } from '@/core/domain/commands';
import { getBoardById } from '@/core/persistence/repositories/boards';
import { runSync } from '@/core/sync/engine';
import { bindBackendAccount } from '../../src/platform/backend/account-binding';
import type { SyncTransport, WireSyncRecord } from '../../src/core/sync/transport';
import { createBoardForTest } from '../product/helpers/product-fixtures';
import { createTestHarness } from '../product/helpers/test-db';
import { clientFor, signUp, startBackend, transportFor, type Account } from './helpers';

let dev: DevServerHandle;
beforeAll(async () => { dev = await startBackend(); });
afterAll(async () => { await dev.stop(); });

type Harness = Awaited<ReturnType<typeof createTestHarness>>;
const sync = (harness: Harness, transport: SyncTransport<WireSyncRecord>) =>
  runSync({ ...harness.deps, transport, random: () => 0.5 });

async function prepare(harness: Harness) {
  harness.ids.uuid = randomUUID;
  await harness.db.runAsync('UPDATE app_settings SET device_id = ? WHERE id = 1', [randomUUID()]);
  expect((await setICloudSyncEnabled(harness.deps, { commandId: harness.ids.nextCommandId(), enabled: true })).ok).toBe(true);
}

test('two local databases converge after offline edits and transport restart without duplicating facts', async () => {
  const source = await createTestHarness();
  const destination = await createTestHarness();
  try {
    const network = { offline: false };
    const account = await signUp(dev.baseUrl, network);
    for (const harness of [source, destination]) await prepare(harness);
    const boardId = await createBoardForTest(source, { title: 'Offline reading', earnsCoins: true });
    expect((await createCheckIn(source.deps, { commandId: source.ids.nextCommandId(), boardId,
      source: 'app', note: 'written offline' })).ok).toBe(true);
    network.offline = true;
    expect(await sync(source, transportFor(account))).toMatchObject({ ok: true, value: { status: 'offline' } });
    expect((await source.db.getAllAsync('SELECT * FROM mutation_outbox')).length).toBeGreaterThan(0);
    network.offline = false;
    // a fresh client, the way the app reconnects after a restart.
    const reconnected: Account = { ...account, client: clientFor(dev.baseUrl, account.session) };
    source.clock.advanceMinutes(5);
    expect(await sync(source, transportFor(reconnected))).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    expect(await sync(destination, transportFor(reconnected))).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    for (const table of ['boards', 'habit_actions', 'coin_ledger']) {
      expect(await destination.db.getAllAsync(`SELECT * FROM ${table} ORDER BY id`))
        .toEqual(await source.db.getAllAsync(`SELECT * FROM ${table} ORDER BY id`));
    }
    const before = await destination.db.getAllAsync('SELECT * FROM coin_ledger ORDER BY id');
    expect(await sync(destination, transportFor(reconnected))).toMatchObject({ ok: true, value: { uploaded: 0, applied: 0 } });
    expect(await destination.db.getAllAsync('SELECT * FROM coin_ledger ORDER BY id')).toEqual(before);
    expect(await source.db.getAllAsync('SELECT * FROM mutation_outbox')).toEqual([]);
  } finally {
    await source.db.closeAsync(); await destination.db.closeAsync();
  }
}, 120_000);

test('a stale edit uploaded late never overwrites the newer one on any device', async () => {
  const first = await createTestHarness();
  const second = await createTestHarness();
  const fresh = await createTestHarness();
  try {
    const account = await signUp(dev.baseUrl);
    const transport = transportFor(account);
    for (const harness of [first, second, fresh]) await prepare(harness);
    const boardId = await createBoardForTest(first, { title: 'Original' });
    expect(await sync(first, transport)).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    expect(await sync(second, transport)).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    // the first device edits offline, then the second device edits later and syncs first.
    const rename = async (harness: Harness, title: string) => {
      const board = await getBoardById(harness.db, boardId);
      if (!board) throw new Error('missing board');
      const result = await updateBoard(harness.deps, {
        ...board, commandId: harness.ids.nextCommandId(), boardId, expectedMutationStamp: board.mutationStamp, title,
      });
      expect(result.ok).toBe(true);
    };
    await rename(first, 'Older edit');
    second.clock.advanceMinutes(10);
    await rename(second, 'Newer edit');
    expect(await sync(second, transport)).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    expect(await sync(first, transport)).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    expect(await sync(second, transport)).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    // a device that starts from nothing replays both versions and keeps the newer one.
    expect(await sync(fresh, transport)).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    for (const harness of [first, second, fresh]) {
      expect(await harness.db.getFirstAsync('SELECT title FROM boards WHERE id = ?', [boardId])).toEqual({ title: 'Newer edit' });
    }
  } finally {
    await first.db.closeAsync(); await second.db.closeAsync(); await fresh.db.closeAsync();
  }
}, 120_000);

test('a store moving from snapback 4 uploads its whole history to the new account', async () => {
  const phone = await createTestHarness();
  const fresh = await createTestHarness();
  try {
    const account = await signUp(dev.baseUrl);
    for (const harness of [phone, fresh]) await prepare(harness);
    const boardId = await createBoardForTest(phone, { title: 'Kept across the move', earnsCoins: true });
    expect((await createCheckIn(phone.deps, { commandId: phone.ids.nextCommandId(), boardId, source: 'app' })).ok).toBe(true);
    // snapback 4 had already received all of it: empty outbox, advanced change token.
    await phone.db.runAsync('DELETE FROM mutation_outbox');
    await phone.db.runAsync('UPDATE sync_state SET change_token = ?, zone_created = 1 WHERE id = 1', ['981']);
    const bind = (harness: Harness) => bindBackendAccount({ db: harness.db, hashing: harness.deps.hashing }, dev.baseUrl, account.session);
    await bind(phone);
    expect(await sync(phone, transportFor(account))).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    await bind(fresh);
    expect(await sync(fresh, transportFor(account))).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    for (const table of ['boards', 'check_ins', 'habit_actions', 'coin_ledger']) {
      expect(await fresh.db.getAllAsync(`SELECT * FROM ${table} ORDER BY id`)).toEqual(await phone.db.getAllAsync(`SELECT * FROM ${table} ORDER BY id`));
    }
  } finally {
    await phone.db.closeAsync(); await fresh.db.closeAsync();
  }
}, 120_000);
