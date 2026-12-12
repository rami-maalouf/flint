import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { createBackendClient } from '../../../src/platform/backend/client.ts';
import { SESSION_LIFETIME_MS } from '../../../src/platform/backend/types.ts';
import { derivedUuid } from '../src/tools/schemas.ts';
import { accountIdFor, Credentials, endSession, SignInRefused, verifySignIn } from '../src/snapback.ts';
import { NodeSqlDatabase } from '../src/sqlite.ts';
import { createAccount, startBackend } from './helpers.ts';

test('transactions commit together, roll back together, and keep nul text intact', async () => {
  const db = new NodeSqlDatabase();
  await db.execAsync('CREATE TABLE notes (body TEXT NOT NULL)');
  await db.withExclusiveTransactionAsync(async tx => {
    await tx.runAsync('INSERT INTO notes VALUES (?)', ['before\0after']);
  });
  await assert.rejects(db.withExclusiveTransactionAsync(async tx => {
    await tx.runAsync('INSERT INTO notes VALUES (?)', ['lost']);
    throw new Error('abort');
  }), /abort/);
  assert.deepEqual((await db.getAllAsync<{ body: string }>('SELECT body FROM notes')).map(row => row.body), ['before\0after']);
  // a failed transaction leaves the lane usable.
  assert.equal((await db.getFirstAsync<{ count: number }>('SELECT COUNT(*) AS count FROM notes'))?.count, 1);
  await db.closeAsync();
  await assert.rejects(db.getAllAsync('SELECT 1'), /closed/);
});

test('derived ids are stable uuid v4 values scoped by every part', () => {
  const id = derivedUuid('claim_reward', 'op', 'ledger');
  assert.equal(id, derivedUuid('claim_reward', 'op', 'ledger'));
  assert.notEqual(id, derivedUuid('claim_reward', 'op'));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('a sign-in proves its session, and logging out ends it on the server', async t => {
  const backendUrl = await startBackend(t);
  const account = await createAccount(backendUrl);
  const before = Date.now();
  const verified = await verifySignIn(backendUrl, account.email, account.password);
  // the browser identity is the digest the phone binds its replica to.
  assert.equal(verified.principal, account.session.accountId);
  assert.equal(verified.accountId, accountIdFor(backendUrl, account.session.accountId));
  assert.equal(verified.session.accountId, account.session.accountId);
  assert.notEqual(verified.session.token, account.session.token);
  assert.ok(verified.session.expiresAt >= before + SESSION_LIFETIME_MS && verified.session.expiresAt <= Date.now() + SESSION_LIFETIME_MS);

  const client = createBackendClient(backendUrl, verified.session);
  t.after(() => client.close());
  await client.api.queries.ledger({ id: 'account' });
  await endSession(backendUrl, verified.session);
  await assert.rejects(client.api.queries.ledger({ id: 'account' }), (cause: { status?: number }) => cause.status === 401);
  // logging out a session that already ended, or on a backend that is down, never throws.
  await endSession(backendUrl, verified.session);
  await endSession('http://127.0.0.1:9', verified.session);
});

test('a refused sign-in says whether snapback judged the password', async t => {
  const backendUrl = await startBackend(t);
  const account = await createAccount(backendUrl);
  const refusal = (cause: unknown) => cause instanceof SignInRefused ? [cause.kind, cause.code] : String(cause);
  await assert.rejects(verifySignIn(backendUrl, account.email, 'wrong'),
    cause => { assert.deepEqual(refusal(cause), ['credentials', 'INVALID_CREDENTIALS']); return true; });
  // nothing listens on the discard port, as when the backend is down.
  await assert.rejects(verifySignIn('http://127.0.0.1:9', account.email, account.password),
    cause => { assert.deepEqual(refusal(cause), ['unreachable', 'NETWORK']); return true; });
  const limited: typeof fetch = async () => Response.json({ denied: { code: 'RATE_LIMITED', message: 'slow down' } }, { status: 429 });
  await assert.rejects(verifySignIn(backendUrl, account.email, account.password, limited),
    cause => { assert.equal((cause as SignInRefused).kind, 'busy'); return true; });
  const outage: typeof fetch = async () => new Response('bad gateway', { status: 502 });
  await assert.rejects(verifySignIn(backendUrl, account.email, account.password, outage),
    cause => { assert.equal((cause as SignInRefused).kind, 'unreachable'); return true; });
});

test('stored sessions are sealed and bound to their account', async t => {
  const backendUrl = await startBackend(t);
  const account = await createAccount(backendUrl);
  const db = new DatabaseSync(':memory:');
  const credentials = new Credentials(db, 'x'.repeat(32));
  assert.equal(credentials.save('account', account.session), null);
  const stored = db.prepare('SELECT sealed FROM flint_accounts').get() as { sealed: Uint8Array };
  assert.ok(!Buffer.from(stored.sealed).toString('utf8').includes(account.session.token));
  assert.deepEqual(credentials.current('account'), account.session);
  // another key cannot open the session.
  assert.equal(new Credentials(db, 'y'.repeat(32)).load('account'), null);
  // a seal moved to another account does not open there.
  db.exec(`INSERT INTO flint_accounts (account_id, principal, nonce, sealed, expires_at, updated_at)
    SELECT 'other', principal, nonce, sealed, expires_at, updated_at FROM flint_accounts WHERE account_id = 'account'`);
  assert.equal(credentials.load('other'), null);
  // a newer sign-in returns the session it replaced, so it can be logged out.
  const newer = { ...account.session, token: 'newer-token' };
  assert.deepEqual(credentials.save('account', newer), account.session);
  assert.equal(credentials.save('account', newer), null);
});

test('a session works until it expires, then it is dropped and must be reconnected', async () => {
  let now = Date.now();
  const credentials = new Credentials(new DatabaseSync(':memory:'), 'x'.repeat(32), () => now);
  const session = { accountId: 'u_1', token: 'token-1', expiresAt: now + SESSION_LIFETIME_MS };
  credentials.save('account', session);
  now = session.expiresAt - 1;
  assert.deepEqual(credentials.current('account'), session);
  now = session.expiresAt;
  assert.equal(credentials.current('account'), null);
  assert.equal(credentials.load('account'), null);
  assert.equal(credentials.grantGeneration('account'), undefined);

  // maintenance drops idle expired sessions and keeps the rest.
  now = Date.now();
  credentials.save('idle', { accountId: 'u_2', token: 'token-2', expiresAt: now - 1 });
  credentials.save('active', { accountId: 'u_3', token: 'token-3', expiresAt: now + 1000 });
  assert.equal(credentials.dropExpired(), 1);
  assert.deepEqual(credentials.list().map(row => row.accountId), ['active']);
  // a newer sign-in is never removed by the failure of an older token.
  assert.equal(await credentials.deleteIfCurrent('active', 'older-token'), false);
  assert.ok(credentials.load('active'));
  assert.equal(await credentials.deleteIfCurrent('active', 'token-3'), true);
  assert.equal(credentials.load('active'), null);
});
