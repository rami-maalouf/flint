import { createCheckIn, dismissMetricsEducation, setICloudSyncEnabled } from '@/core/domain/commands';
import { runSync } from '@/core/sync/engine';
import { queueEveryRecord } from '@/core/sync/rebind';

import { FakeSyncTransport } from '../helpers/fake-transport';
import { createBoardForTest } from '../helpers/product-fixtures';
import { createTestHarness, type TestHarness } from '../helpers/test-db';

describe('moving a synced store to a new backend account', () => {
  let h: TestHarness;
  beforeEach(async () => {
    h = await createTestHarness();
    expect(await setICloudSyncEnabled(h.deps, { commandId: h.ids.nextCommandId(), enabled: true })).toMatchObject({ ok: true });
  });
  afterEach(async () => { await h.db.closeAsync(); });

  it('uploads every stamped record again, parents first, and restarts the change feed', async () => {
    const boardId = await createBoardForTest(h, { title: 'Read', earnsCoins: true });
    expect((await createCheckIn(h.deps, { commandId: h.ids.nextCommandId(), boardId, source: 'app' })).ok).toBe(true);
    expect((await dismissMetricsEducation(h.deps, { commandId: h.ids.nextCommandId(), boardId })).ok).toBe(true);
    const previous = new FakeSyncTransport();
    expect(await runSync({ ...h.deps, transport: previous, random: () => 0.5 })).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    expect(await h.db.getAllAsync('SELECT id FROM mutation_outbox')).toEqual([]);

    const queued = await h.db.withExclusiveTransactionAsync(tx => queueEveryRecord(tx, 7));
    const rows = await h.db.getAllAsync<{ entity_type: string; entity_id: string; created_at: number }>(
      'SELECT entity_type, entity_id, created_at FROM mutation_outbox ORDER BY id');
    expect(rows).toHaveLength(queued);
    expect([...new Set(rows.map(row => row.entity_type))])
      .toEqual(['settings', 'board', 'activity_period', 'check_in', 'habit_action', 'ledger_entry']);
    expect(rows[0]).toEqual({ entity_type: 'settings', entity_id: 'app-settings', created_at: 7 });
    expect(await h.db.getFirstAsync('SELECT change_token, zone_created, retry_state, last_success_at FROM sync_state WHERE id = 1'))
      .toEqual({ change_token: null, zone_created: 0, retry_state: null, last_success_at: null });

    // the new account receives exactly what the previous one already held.
    const next = new FakeSyncTransport();
    expect(await runSync({ ...h.deps, transport: next, random: () => 0.5 })).toMatchObject({ ok: true, value: { status: 'up_to_date' } });
    expect(next.store).toEqual(previous.store);
  });

  it('queues nothing for an untouched store but still restarts the change feed', async () => {
    await h.db.runAsync('UPDATE sync_state SET change_token = ? WHERE id = 1', ['12']);
    expect(await h.db.withExclusiveTransactionAsync(tx => queueEveryRecord(tx, 1))).toBe(0);
    expect(await h.db.getFirstAsync('SELECT change_token FROM sync_state WHERE id = 1')).toEqual({ change_token: null });
  });
});
