import { SyncTransportError } from '../../core/sync/transport.ts';
import type { BackendClient, BackendConnection, Session, SignIn, SignInRefusal } from './types.ts';

export type SessionSnapshot = {
  status: 'loading' | 'ready' | 'error'; session: Session | null; busy: boolean; error: string | null;
};
export type AuthPort = {
  restore: () => Promise<Session | null>;
  authenticate: (mode: 'login' | 'signup', email: string, password: string) => Promise<SignIn>;
  save: (session: Session) => Promise<void>;
  forget: () => Promise<void>;
  revoke: (session: Session) => Promise<void>;
  client: (session: Session) => BackendClient;
};
class SignInRefused extends Error {}

const UNREACHABLE = 'The server could not be reached. Your local data is safe. Try again.';

// the server's own wording for a field it refused, kept only where it reads well to a person.
const INPUT_MESSAGES: [RegExp, string][] = [
  [/password must be (\d+)\.\.=?(\d+) characters/i, 'A password needs $1 to $2 characters.'],
  [/invalid email/i, 'Enter a valid email address.'],
];

// reduces a refused or failed snapback sign-in to what the person can act on.
export function refusalOf(cause: unknown): SignInRefusal {
  if (cause instanceof TypeError) return { kind: 'unreachable', code: 'NETWORK', message: cause.message };
  const status = typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : null;
  const code = typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : 'UNKNOWN';
  let message = '';
  const body = typeof cause === 'object' && cause !== null && 'body' in cause && typeof cause.body === 'string' ? cause.body : '';
  try {
    const denied = (JSON.parse(body) as { denied?: { message?: unknown } }).denied?.message;
    if (typeof denied === 'string') message = denied;
  } catch { /* a proxy page, not a snapback refusal */ }
  if (typeof status !== 'number' || status >= 500) return { kind: 'unreachable', code, message };
  if (status === 429) return { kind: 'busy', code, message };
  if (status === 401) return { kind: 'credentials', code, message };
  if (status === 409) return { kind: 'taken', code, message };
  if (status === 400) return { kind: 'input', code, message };
  return { kind: 'other', code, message };
}

function refusalMessage(mode: 'login' | 'signup', why: SignInRefusal): string {
  // a signup can reach the server even when its answer is lost, so the account may already exist.
  if (why.kind === 'unreachable') return mode === 'signup' ? `${UNREACHABLE} If the account was created, sign in instead.` : UNREACHABLE;
  if (why.kind === 'busy') return 'The server is busy. Wait a moment and try again.';
  if (why.kind === 'credentials' && mode === 'login') return 'Sign-in was not accepted. Check your email and password.';
  if (why.kind === 'taken') return 'That email already has an account. Sign in instead.';
  if (why.kind === 'input') {
    for (const [pattern, text] of INPUT_MESSAGES) {
      const match = pattern.exec(why.message);
      if (match) return text.replace(/\$(\d)/g, (_, index: string) => match[Number(index)]);
    }
  }
  return `Flint could not sign you in (${why.code}). Try again.`;
}

export class BackendSession {
  private auth: AuthPort;
  private snapshot: SessionSnapshot = { status: 'loading', session: null, busy: false, error: null };
  private listeners = new Set<() => void>();
  private opening: Promise<void> | null = null;
  private client: BackendClient | null = null;
  private generation = 0;

  constructor(auth: AuthPort) { this.auth = auth; }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(next: SessionSnapshot) {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
  restore = (): Promise<void> => {
    if (this.opening) return this.opening;
    this.opening = this.auth.restore().then(session => {
      this.publish({ status: 'ready', session, busy: false, error: null });
    }).catch(() => {
      this.opening = null;
      this.publish({ status: 'error', session: null, busy: false, error: 'Your saved sign-in could not be opened. Try again.' });
    });
    return this.opening;
  };
  signIn = async (
    mode: 'login' | 'signup', email: string, password: string, bind: (session: Session) => Promise<void>,
  ): Promise<void> => {
    await this.restore();
    if (this.snapshot.busy) return;
    this.publish({ ...this.snapshot, busy: true, error: null });
    try {
      const result = await this.auth.authenticate(mode, email.trim(), password)
        .catch(() => { throw new SignInRefused(UNREACHABLE); });
      if (!result.ok) throw new SignInRefused(refusalMessage(mode, result.why));
      await bind(result.session);
      await this.auth.save(result.session);
      this.generation++;
      await this.client?.close();
      this.client = null;
      this.publish({ status: 'ready', session: result.session, busy: false, error: null });
    } catch (cause) {
      this.publish({ ...this.snapshot, busy: false });
      if (cause instanceof SyncTransportError || cause instanceof SignInRefused) throw cause;
      // the server accepted the sign-in; only this device failed to keep it.
      throw new Error('Your sign-in could not be saved on this device. Try again.');
    }
  };
  signOut = async (): Promise<void> => {
    if (this.snapshot.busy) return;
    const session = this.snapshot.session;
    await this.auth.forget();
    this.generation++;
    const client = this.client;
    this.client = null;
    this.publish({ status: 'ready', session: null, busy: false, error: null });
    await client?.close();
    if (session) {
      try { await this.auth.revoke(session); }
      catch { throw new Error('You are signed out on this device. The server session could not be revoked while offline.'); }
    }
  };
  connection = async (): Promise<BackendConnection> => {
    await this.restore();
    const session = this.snapshot.session;
    if (this.snapshot.status === 'error') throw new SyncTransportError('unavailable', 'Your saved sign-in could not be opened.');
    if (session && session.expiresAt <= Date.now()) {
      await this.auth.forget();
      this.generation++;
      const client = this.client;
      this.client = null;
      this.publish({ status: 'ready', session: null, busy: false, error: null });
      await client?.close();
    }
    if (!session || session.expiresAt <= Date.now()) throw new SyncTransportError('signed_out', 'Sign in to sync your saved data.');
    const generation = this.generation;
    this.client ??= this.auth.client(session);
    return { client: this.client, session, isCurrent: () => generation === this.generation &&
      this.snapshot.session?.token === session.token && session.expiresAt > Date.now() };
  };
}
