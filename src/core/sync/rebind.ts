import type { SqlExecutor } from '../persistence/database';
import { appendOutbox, saveSyncState } from '../persistence/repositories/support';
import { schema2SpecFor, type Schema2SyncEntityType } from './schema-2-records';

// parents first, so a fresh device can apply each page without waiting for a later one.
const UPLOAD_ORDER: Schema2SyncEntityType[] = [
  'settings', 'board', 'activity_period', 'reminder', 'reward', 'check_in', 'habit_action', 'ledger_entry',
];

// a store that starts syncing with a new backend account owes that account everything it holds:
// the outbox only remembers changes the previous backend had not received yet. this queues every
// stamped row again and restarts the change feed. uploads are idempotent, so a repeat is harmless.
export async function queueEveryRecord(tx: SqlExecutor, createdAt: number): Promise<number> {
  let queued = 0;
  for (const entityType of UPLOAD_ORDER) {
    const spec = schema2SpecFor(entityType);
    const stamp = entityType === 'settings' ? 'settings_mutation_stamp' : 'mutation_stamp';
    const rows = await tx.getAllAsync<{ id: string | number; stamp: string }>(
      `SELECT ${spec.idColumn} AS id, ${stamp} AS stamp FROM ${spec.table} WHERE ${stamp} IS NOT NULL ORDER BY ${spec.idColumn}`,
    );
    for (const row of rows) {
      // the settings singleton syncs under its stable id; every other row under its own key.
      await appendOutbox(tx, entityType, entityType === 'settings' ? 'app-settings' : String(row.id), row.stamp, createdAt);
      queued++;
    }
  }
  await saveSyncState(tx, { changeToken: null, zoneCreated: false, retryState: null, lastSuccessAtUtc: null });
  return queued;
}
