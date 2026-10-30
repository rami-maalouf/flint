import { createTestHarness } from '../../../tests/product/helpers/test-db';
import { FakeReminderScheduler } from '../../../tests/product/helpers/fake-scheduler';
import { createBoard, setICloudSyncEnabled } from '@/core/domain/commands';
import { reconcileReminderSchedules } from '@/core/domain/reminder-commands';
import { assertFreshContainer, seedFixture, validateFixture, FIXTURE_CHECKS, unwrap } from './fixture';

it('accepts startup reconciliation receipts in an otherwise fresh container', async () => {
  const h = await createTestHarness();
  try {
    const scheduler = new FakeReminderScheduler();
    for (let index = 0; index < 3; index += 1) {
      expect(unwrap(await reconcileReminderSchedules({ ...h.deps, scheduler },
        { commandId: h.ids.nextCommandId() }))).toEqual({ updated: 0 });
    }
    expect((await h.db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM command_receipts'))?.n).toBe(3);
    await assertFreshContainer(h.deps);
    await seedFixture(h.deps);
    expect((await validateFixture(h.deps)).check_ins).toBe(FIXTURE_CHECKS);
  } finally { await h.db.closeAsync(); }
});

it('imports the synthetic fixture through real commands and validates persisted counts', async () => {
  const h = await createTestHarness();
  try {
    await assertFreshContainer(h.deps);
    await seedFixture(h.deps);
    const counts = await validateFixture(h.deps);
    expect(counts.boards).toBe(7);
    expect(counts.check_ins).toBe(FIXTURE_CHECKS);
    expect(FIXTURE_CHECKS).toBe(75);
    await expect(assertFreshContainer(h.deps)).rejects.toThrow('fresh');
  } finally { await h.db.closeAsync(); }
});

it('refuses a container with any existing board without changing it', async () => {
  const h = await createTestHarness();
  try {
    unwrap(await createBoard(h.deps, { commandId: h.ids.nextCommandId(), title: 'existing', symbol: 'calendar',
      accentHex: '#70A7FF', usesTintedBackground: true, tracksAmount: false, tracksTime: false,
      startOfDayMinute: 0, metricsEnabled: true }));
    await expect(seedFixture(h.deps)).rejects.toThrow('fresh');
    expect((await h.db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM boards'))?.n).toBe(1);
  } finally { await h.db.closeAsync(); }
});

it.each([
  ['mutation_outbox', "INSERT INTO mutation_outbox (entity_type, entity_id, mutation_stamp, created_at) VALUES ('board', 'existing', 'stamp', 0)"],
  ['sync_deferred', "INSERT INTO sync_deferred VALUES ('board', 'existing', 'stamp', '{}', 0)"],
  ['sync_account_bindings', "INSERT INTO sync_account_bindings VALUES ('existing', 'digest')"],
])('refuses existing %s rows without changing them', async (table, insert) => {
  const h = await createTestHarness();
  try {
    await h.db.runAsync(insert);
    await expect(seedFixture(h.deps)).rejects.toThrow('fresh');
    expect((await h.db.getFirstAsync<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`))?.n).toBe(1);
    expect((await h.db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM boards'))?.n).toBe(0);
  } finally { await h.db.closeAsync(); }
});

it('refuses a receipt-bearing fresh container while sync is enabled', async () => {
  const h = await createTestHarness();
  try {
    unwrap(await setICloudSyncEnabled(h.deps, { commandId: h.ids.nextCommandId(), enabled: true }));
    await expect(seedFixture(h.deps)).rejects.toThrow('fresh container with sync disabled required');
    expect((await h.db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM boards'))?.n).toBe(0);
  } finally { await h.db.closeAsync(); }
});
