import type { Hashing } from '../../core/domain/ports.ts';
import type { SqlDatabase } from '../../core/persistence/database.ts';
import { queueEveryRecord } from '../../core/sync/rebind.ts';
import { SyncTransportError } from '../../core/sync/transport.ts';
import type { Session } from './types.ts';

// the binding row for the snapback 6 server. a store bound earlier to snapback 4 keeps that row,
// which no longer matters: the old server is retired and its accounts did not move.
export const BACKEND_PROVIDER = 'snapback6';

export async function bindBackendAccount(
  core: { db: SqlDatabase; hashing: Hashing }, url: string, session: Session, now: () => number = Date.now,
): Promise<void> {
  const identity = JSON.stringify([url.replace(/\/+$/, ''), session.accountId]);
  const bytes = await core.hashing.sha256(new TextEncoder().encode(identity));
  const digest = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  await core.db.withExclusiveTransactionAsync(async tx => {
    const row = await tx.getFirstAsync<{ account_digest: string }>(
      'SELECT account_digest FROM sync_account_bindings WHERE provider = ?', [BACKEND_PROVIDER],
    );
    if (row && row.account_digest !== digest) {
      throw new SyncTransportError('signed_out', 'This device belongs to a different account. Sign in to the account originally used here.');
    }
    if (row) return;
    await tx.runAsync('INSERT INTO sync_account_bindings (provider, account_digest) VALUES (?, ?)', [BACKEND_PROVIDER, digest]);
    // a new account starts empty, so this store uploads everything it already holds.
    await queueEveryRecord(tx, now());
  });
}
