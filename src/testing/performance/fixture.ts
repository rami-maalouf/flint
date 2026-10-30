import { importSnapshotInTransaction, runCommand, setICloudSyncEnabled } from '@/core/domain/commands';
import type { BoardId, CommandId } from '@/core/domain/ids';
import type { DomainResult } from '@/core/domain/result';
import { err } from '@/core/domain/result';
import type { SqlExecutor } from '@/core/persistence/database';
import type { ProductCore } from '@/platform/database/product-core';
import { referenceAugust2026Draft } from '@/testing/fixtures/reference-august-2026';

export const FIXTURE_ID = 'reference-august-2026-perf-v1';
export const FIXTURE_CHECKS = referenceAugust2026Draft.checkIns.length;
export const FIXTURE_BOARD_IDS = referenceAugust2026Draft.boards.map(b => b.sourceId as BoardId);
export const FIXED_UTC = Date.UTC(2026, 7, 30, 16);
export const FIXED_ZONE = 'America/New_York';
export const COUNT_TABLES = ['boards', 'check_ins', 'habit_actions', 'coin_ledger', 'mutation_outbox', 'reminders', 'rewards'] as const;

export function unwrap<T>(result: DomainResult<T>): T {
  // never export database errors, which may contain content or account details.
  if (!result.ok) throw new Error(`domain:${result.error.code}`);
  return result.value;
}

export function benchmarkCore(core: ProductCore): ProductCore {
  return { ...core, clock: { nowUtcMs: () => FIXED_UTC, timeZoneId: () => FIXED_ZONE } };
}

export async function datasetCounts(db: SqlExecutor): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of COUNT_TABLES) {
    counts[table] = (await db.getFirstAsync<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`))?.n ?? 0;
  }
  return counts;
}

export async function assertFreshContainer(core: ProductCore): Promise<void> {
  // examine counts only. never read existing titles, notes, credentials, or exports.
  const tables = await core.db.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  for (const { name } of tables) {
    // startup reconciliation records receipts even when no product rows exist.
    if (['schema_migrations', 'app_settings', 'sync_state', 'command_receipts'].includes(name)) continue;
    if (!/^[a-z_]+$/.test(name)) throw new Error('fresh container required');
    const row = await core.db.getFirstAsync<{ n: number }>(`SELECT COUNT(*) n FROM ${name}`);
    if (row?.n) throw new Error('fresh container required');
  }
  const settings = await core.db.getFirstAsync<{ enabled: number }>('SELECT icloud_sync_enabled enabled FROM app_settings WHERE id = 1');
  if (settings?.enabled !== 0) throw new Error('fresh container with sync disabled required');
}

export async function seedFixture(core: ProductCore): Promise<void> {
  await assertFreshContainer(core);
  const deps = benchmarkCore(core);
  unwrap(await runCommand(deps, deps.ids.uuid() as CommandId, async context => {
    // repeat the critical board guard inside the import transaction.
    const count = await context.tx.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM boards');
    if (count?.n) return err('conflict', 'fresh container required');
    return importSnapshotInTransaction(deps, context, referenceAugust2026Draft, 'preserve-history');
  }));
  unwrap(await setICloudSyncEnabled(deps, { commandId: deps.ids.uuid() as CommandId, enabled: false }));
  await validateFixture(deps);
}

export async function validateFixture(core: ProductCore, addedChecks = 0): Promise<Record<string, number>> {
  const counts = await datasetCounts(core.db);
  const boards = await core.db.getAllAsync<{ id: string }>('SELECT id FROM boards');
  if (counts.boards !== 7 || counts.check_ins !== FIXTURE_CHECKS + addedChecks ||
    boards.some(b => !FIXTURE_BOARD_IDS.includes(b.id as BoardId)) || counts.reminders !== 0 || counts.rewards !== 0) {
    throw new Error('fixture counts or ownership mismatch');
  }
  return counts;
}
