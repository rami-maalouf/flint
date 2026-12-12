import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { createBackendClient } from '../../../src/platform/backend/client.ts';
import { refusalOf } from '../../../src/platform/backend/session.ts';
import { SESSION_LIFETIME_MS, type Session, type SignInRefusal } from '../../../src/platform/backend/types.ts';

// kind 'credentials' means snapback judged the email and password; 'busy' means it limited the
// attempts. every other kind leaves the password unjudged.
export class SignInRefused extends Error {
  constructor(readonly code: string, readonly kind: SignInRefusal['kind']) { super(code); }
}

export type VerifiedAccount = { accountId: string; principal: string; session: Session };

// the same digest the phone binds its replica to: sha256 of [backend url, principal].
export function accountIdFor(backendUrl: string, principal: string): string {
  return createHash('sha256').update(JSON.stringify([backendUrl, principal])).digest('hex');
}

// bounds each request, so a stalled backend cannot hold a sign-in or a logout open.
function withTimeout(fetcher: typeof fetch, ms: number): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms) })) as typeof fetch;
}

// signs into the existing snapback account and proves the bearer works for that account.
// the password is used for this request only and never stored.
export async function verifySignIn(backendUrl: string, email: string, password: string,
  fetcher: typeof fetch = fetch): Promise<VerifiedAccount> {
  const timed = withTimeout(fetcher, 15_000);
  const anonymous = createBackendClient(backendUrl, undefined, timed);
  let signedIn;
  try {
    signedIn = await anonymous.snapback.signIn({ email, password });
  } catch (cause) {
    const why = refusalOf(cause);
    throw new SignInRefused(why.code, why.kind);
  } finally {
    await anonymous.close();
  }
  if (!signedIn.accountId || !signedIn.bearerToken) throw new SignInRefused('NO_SESSION', 'other');
  // snapback keeps a password session for a fixed lifetime and offers no refresh.
  const session: Session = { accountId: signedIn.accountId, token: signedIn.bearerToken, expiresAt: Date.now() + SESSION_LIFETIME_MS };
  const client = createBackendClient(backendUrl, session, timed);
  try {
    // an empty account has no ledger row, so the authenticated read itself is the proof.
    await client.api.queries.ledger({ id: 'account' });
  } catch (cause) {
    // the password was already accepted, so a failed proof never blames it.
    const why = refusalOf(cause);
    if (why.kind === 'unreachable') throw new SignInRefused(why.code, why.kind);
    throw new SignInRefused('IDENTITY', 'other');
  } finally {
    await client.close();
  }
  return { accountId: accountIdFor(backendUrl, session.accountId), principal: session.accountId, session };
}

export async function endSession(backendUrl: string, session: Session, fetcher: typeof fetch = fetch): Promise<void> {
  const client = createBackendClient(backendUrl, session, withTimeout(fetcher, 5_000));
  try {
    await client.snapback.logout();
  } catch { /* best effort: the local credential is already gone. */ } finally {
    await client.close();
  }
}

type Row = { principal: string; nonce: Uint8Array; sealed: Uint8Array; expires_at: number };

// one snapback session per account, sealed with aes-256-gcm and bound to its account id.
// sessions cannot be refreshed, so an expired one is dropped and its connections are redone.
export class Credentials {
  private readonly key: Buffer;

  constructor(private readonly db: DatabaseSync, secret: string, private readonly now: () => number = Date.now) {
    this.key = Buffer.from(hkdfSync('sha256', secret, 'flint-mcp', 'snapback-session', 32));
    db.exec(`CREATE TABLE IF NOT EXISTS flint_accounts (
      account_id TEXT PRIMARY KEY, principal TEXT NOT NULL, nonce BLOB NOT NULL, sealed BLOB NOT NULL,
      expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    // existing credentials retain their grants until the credential is dropped.
    if (!db.prepare('PRAGMA table_info(flint_accounts)').all().some(column => column.name === 'grant_generation')) {
      db.exec('ALTER TABLE flint_accounts ADD COLUMN grant_generation TEXT');
    }
  }

  grantGeneration(accountId: string): string | null | undefined {
    const row = this.db.prepare('SELECT grant_generation FROM flint_accounts WHERE account_id = ?')
      .get(accountId) as { grant_generation: string | null } | undefined;
    return row?.grant_generation;
  }

  // stores the newest session and returns the one it replaced, for logout.
  save(accountId: string, session: Session): Session | null {
    const previous = this.load(accountId);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce).setAAD(Buffer.from(accountId));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    this.db.prepare(`INSERT INTO flint_accounts (account_id, principal, nonce, sealed, expires_at, updated_at, grant_generation)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET
      principal = excluded.principal, nonce = excluded.nonce, sealed = excluded.sealed,
      expires_at = excluded.expires_at, updated_at = excluded.updated_at`)
      .run(accountId, session.accountId, nonce, sealed, session.expiresAt, this.now(), randomUUID());
    return previous && previous.token !== session.token ? previous : null;
  }

  // a seal that no longer opens, for example after the secret changed, counts as no session.
  // so does a session stored by an earlier backend, whose shape names no account.
  load(accountId: string): Session | null {
    const row = this.db.prepare('SELECT principal, nonce, sealed, expires_at FROM flint_accounts WHERE account_id = ?')
      .get(accountId) as Row | undefined;
    if (!row) return null;
    try {
      const sealed = Buffer.from(row.sealed);
      const decipher = createDecipheriv('aes-256-gcm', this.key, row.nonce).setAAD(Buffer.from(accountId));
      decipher.setAuthTag(sealed.subarray(-16));
      const session = JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString('utf8')) as Session;
      return session.accountId === row.principal ? session : null;
    } catch {
      return null;
    }
  }

  delete(accountId: string): Session | null {
    const session = this.load(accountId);
    this.db.prepare('DELETE FROM flint_accounts WHERE account_id = ?').run(accountId);
    return session;
  }

  // forgets a session the backend refused, unless a newer sign-in already replaced it. the
  // account's oauth refresh tokens go too, so clients start sign-in instead of looping on 401s.
  async deleteIfCurrent(accountId: string, token: string): Promise<boolean> {
    if (this.load(accountId)?.token !== token) return false;
    this.delete(accountId);
    return true;
  }

  list(): { accountId: string; savedAt: number; expiresAt: number }[] {
    return (this.db.prepare('SELECT account_id, updated_at, expires_at FROM flint_accounts').all() as
      { account_id: string; updated_at: number; expires_at: number }[])
      .map(row => ({ accountId: row.account_id, savedAt: row.updated_at, expiresAt: row.expires_at }));
  }

  // the usable session. null means the user must reconnect: an expired session is dropped
  // with its grants, the same way as one the backend refused.
  current(accountId: string): Session | null {
    const session = this.load(accountId);
    if (!session) return null;
    if (session.expiresAt > this.now()) return session;
    this.db.prepare('DELETE FROM flint_accounts WHERE account_id = ?').run(accountId);
    return null;
  }

  // drops every expired session, even for accounts that are idle, so their clients start
  // sign-in at their next request. snapback has already ended these sessions itself.
  dropExpired(): number {
    return Number(this.db.prepare('DELETE FROM flint_accounts WHERE expires_at <= ?').run(this.now()).changes);
  }
}
