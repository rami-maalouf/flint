import type { SnapbackClient } from '@expo/snapback6';

import type { createTypedApi } from '../../../snapback/generated/api.ts';

// a password session on the snapback 6 server. the server keeps it for 30 days and has no
// refresh, so the app records when it will lapse and asks for a new sign-in after that.
export type Session = { accountId: string; token: string; expiresAt: number };
export const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

// why a sign-in was refused, reduced to what the person can act on.
export type SignInRefusal = {
  kind: 'unreachable' | 'busy' | 'credentials' | 'taken' | 'input' | 'other';
  code: string;
  message: string;
};
export type SignIn = { ok: true; session: Session } | { ok: false; why: SignInRefusal };

export type BackendApi = ReturnType<typeof createTypedApi>;
export type BackendClient = { snapback: SnapbackClient; api: BackendApi; close: () => Promise<void> };
export type BackendConnection = { client: BackendClient; session: Session; isCurrent: () => boolean };
