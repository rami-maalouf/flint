import { afterAll, beforeAll, expect, test } from 'bun:test';
import { SnapbackClient } from '@expo/snapback6';
import type { DevServerHandle } from '@expo/snapback6/test';

import { createCheckIn } from '@/core/domain/commands';
import { COMPILED_MANIFEST } from '../../snapback/generated/api.ts';
import { BACKEND_PROVIDER, bindBackendAccount } from '../../src/platform/backend/account-binding.ts';
import { BackendSession, refusalOf, type AuthPort } from '../../src/platform/backend/session.ts';
import type { BackendClient, Session, SignInRefusal } from '../../src/platform/backend/types.ts';
import { SyncTransportError } from '../../src/core/sync/transport.ts';
import { createBoardForTest } from '../product/helpers/product-fixtures';
import { createTestHarness } from '../product/helpers/test-db';
import { startBackend } from './helpers.ts';

const session: Session = { accountId: 'u_account_a', token: 'synthetic-token', expiresAt: Date.now() + 60_000 };
function port(): AuthPort & { saved: Session | null } {
  const auth = {
    saved: null as Session | null,
    restore: async () => auth.saved,
    authenticate: async () => ({ ok: true as const, session }),
    save: async (value: Session) => { auth.saved = value; },
    forget: async () => { auth.saved = null; },
    revoke: async () => {},
    client: () => ({ close: async () => {} }) as unknown as BackendClient,
  };
  return auth;
}

test('native session restoration needs no network and sign-out forgets the token', async () => {
  const auth = port();
  const first = new BackendSession(auth);
  let bound = false;
  await first.signIn('login', 'person@example.test', 'password', async () => { bound = true; });
  expect(bound).toBe(true);
  const reopened = new BackendSession(auth);
  await reopened.restore();
  const connection = await reopened.connection();
  expect(connection.session.accountId).toBe(session.accountId);
  auth.revoke = async () => { throw new Error('offline'); };
  await expect(reopened.signOut()).rejects.toThrow(/signed out on this device/i);
  expect(reopened.getSnapshot().session).toBeNull();
  expect(connection.isCurrent()).toBe(false);
  expect(await auth.restore()).toBeNull();
});

test('failed account binding never persists a new token', async () => {
  const auth = port();
  const manager = new BackendSession(auth);
  await expect(manager.signIn('signup', 'person@example.test', 'password', async () => {
    throw new SyncTransportError('signed_out', 'different account');
  })).rejects.toThrow(/different account/);
  expect(await auth.restore()).toBeNull();
  expect(manager.getSnapshot().session).toBeNull();
});

test('a refused sign-in names its real reason', async () => {
  const refused = async (mode: 'login' | 'signup', why: SignInRefusal) => {
    const auth = port();
    auth.authenticate = async () => ({ ok: false, why });
    const manager = new BackendSession(auth);
    const error = await manager.signIn(mode, 'person@example.test', 'password', async () => {}).then(() => null, (cause: Error) => cause);
    expect(manager.getSnapshot().busy).toBe(false);
    return error?.message;
  };
  const why = (kind: SignInRefusal['kind'], code: string, message = '') => ({ kind, code, message });
  expect(await refused('login', why('credentials', 'INVALID_CREDENTIALS'))).toBe('Sign-in was not accepted. Check your email and password.');
  expect(await refused('login', why('unreachable', 'NETWORK'))).toBe('The server could not be reached. Your local data is safe. Try again.');
  expect(await refused('signup', why('unreachable', 'NETWORK')))
    .toBe('The server could not be reached. Your local data is safe. Try again. If the account was created, sign in instead.');
  expect(await refused('login', why('busy', 'RATE_LIMIT'))).toBe('The server is busy. Wait a moment and try again.');
  expect(await refused('signup', why('taken', 'ACCOUNT_EXISTS'))).toBe('That email already has an account. Sign in instead.');
  expect(await refused('signup', why('input', 'INPUT', 'password must be 6..=256 characters'))).toBe('A password needs 6 to 256 characters.');
  expect(await refused('signup', why('input', 'INPUT', 'invalid email address'))).toBe('Enter a valid email address.');
  expect(await refused('signup', why('input', 'INPUT', 'internal detail'))).toBe('Flint could not sign you in (INPUT). Try again.');
  expect(await refused('login', why('other', 'FORBIDDEN'))).toBe('Flint could not sign you in (FORBIDDEN). Try again.');
});

test('a sign-in tells an unreachable server apart from a device that could not keep the session', async () => {
  const offline = port();
  offline.authenticate = async () => { throw new TypeError('network request failed'); };
  await expect(new BackendSession(offline).signIn('login', 'person@example.test', 'password', async () => {}))
    .rejects.toThrow(/server could not be reached/);
  const local = port();
  local.save = async () => { throw new Error('keychain unavailable'); };
  const manager = new BackendSession(local);
  await expect(manager.signIn('login', 'person@example.test', 'password', async () => {})).rejects.toThrow(/could not be saved on this device/);
  expect(manager.getSnapshot().busy).toBe(false);
  expect(manager.getSnapshot().session).toBeNull();
});

test('expired sessions cannot start a sync', async () => {
  const auth = port();
  await auth.save({ ...session, expiresAt: 1 });
  await expect(new BackendSession(auth).connection()).rejects.toMatchObject({ code: 'signed_out' });
});

let dev: DevServerHandle;
beforeAll(async () => { dev = await startBackend(); });
afterAll(async () => { await dev.stop(); });

test('real server refusals map to the reasons a person can act on', async () => {
  const client = () => new SnapbackClient({ baseUrl: dev.baseUrl, manifest: COMPILED_MANIFEST });
  const email = `${crypto.randomUUID()}@example.test`;
  await client().signUp({ email, password: 'correct-horse-battery' });
  const caught = (run: () => Promise<unknown>) => run().then(() => { throw new Error('accepted'); }, (cause: unknown) => refusalOf(cause));
  expect(await caught(() => client().signUp({ email, password: 'correct-horse-battery' }))).toMatchObject({ kind: 'taken' });
  expect(await caught(() => client().signIn({ email, password: 'wrong-password' }))).toMatchObject({ kind: 'credentials' });
  expect(await caught(() => client().signUp({ email: `x${email}`, password: 'abc' })))
    .toMatchObject({ kind: 'input', message: 'password must be 6..=256 characters' });
  expect(await caught(() => client().signUp({ email: 'not-an-email', password: 'correct-horse-battery' })))
    .toMatchObject({ kind: 'input', message: 'invalid email address' });
  const unreachable = new SnapbackClient({ baseUrl: 'http://127.0.0.1:1', manifest: COMPILED_MANIFEST });
  expect(await caught(() => unreachable.signIn({ email, password: 'x' }))).toMatchObject({ kind: 'unreachable' });
  expect(refusalOf({ status: 429, code: 'RATE_LIMIT', body: 'Too Many Requests' })).toMatchObject({ kind: 'busy' });
  expect(refusalOf({ status: 502, body: '<html>bad gateway</html>' })).toMatchObject({ kind: 'unreachable', code: 'UNKNOWN' });
  expect(refusalOf({ status: 403, code: 'FORBIDDEN', body: '{}' })).toMatchObject({ kind: 'other', code: 'FORBIDDEN' });
}, 120_000);

test('the first binding uploads everything the store holds and later bindings reject another account', async () => {
  const harness = await createTestHarness();
  const core = { db: harness.db, hashing: harness.deps.hashing };
  try {
    const boardId = await createBoardForTest(harness, { title: 'Read' });
    expect((await createCheckIn(harness.deps, { commandId: harness.ids.nextCommandId(), boardId, source: 'app' })).ok).toBe(true);
    // a store that synced with snapback 4 drained its outbox and advanced its change token.
    await harness.db.runAsync('DELETE FROM mutation_outbox');
    await harness.db.runAsync(`INSERT INTO sync_account_bindings (provider, account_digest) VALUES ('snapback4', ?)`, ['f'.repeat(64)]);
    await harness.db.runAsync('UPDATE sync_state SET change_token = ?, zone_created = 1, last_success_at = 5 WHERE id = 1', ['206']);
    await bindBackendAccount(core, 'https://habits.example.test', session, () => 42);
    const queued = await harness.db.getAllAsync<{ entity_type: string; created_at: number }>('SELECT entity_type, created_at FROM mutation_outbox ORDER BY id');
    // parents first; untouched settings have no stamp and nothing to sync.
    expect(queued.map(row => row.entity_type)).toEqual(['board', 'activity_period', 'check_in', 'habit_action']);
    expect(queued.every(row => row.created_at === 42)).toBe(true);
    expect(await harness.db.getFirstAsync('SELECT change_token, zone_created, last_success_at FROM sync_state WHERE id = 1'))
      .toEqual({ change_token: null, zone_created: 0, last_success_at: null });
    // the same account again changes nothing; the outbox is not queued twice.
    await bindBackendAccount(core, 'https://habits.example.test/', session);
    expect(await harness.db.getAllAsync('SELECT id FROM mutation_outbox')).toHaveLength(queued.length);
    await expect(bindBackendAccount(core, 'https://habits.example.test', { ...session, accountId: 'u_account_b' })).rejects.toThrow(/different account/);
    await expect(bindBackendAccount(core, 'https://other.example.test', session)).rejects.toThrow(/different account/);
    const row = await harness.db.getFirstAsync<{ account_digest: string }>('SELECT account_digest FROM sync_account_bindings WHERE provider = ?', [BACKEND_PROVIDER]);
    expect(row?.account_digest).toHaveLength(64);
    expect(row?.account_digest.includes(session.accountId)).toBe(false);
  } finally {
    await harness.db.closeAsync();
  }
});
