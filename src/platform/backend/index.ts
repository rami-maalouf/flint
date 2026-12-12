import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { getProductCore, type ProductCore } from '../database/product-core';
import { bindBackendAccount } from './account-binding';
import { createBackendClient } from './client';
import { observeRevisions } from './observation';
import { BackendSession, refusalOf } from './session';
import { createSnapbackTransport } from './transport';
import { SESSION_LIFETIME_MS, type Session } from './types';

export const backendUrl = (process.env.EXPO_PUBLIC_SNAPBACK_URL ??
  'https://habits.ramimaalouf.com').replace(/\/+$/, '');
const address = new URL(backendUrl);
if (address.protocol !== 'https:' && !(address.protocol === 'http:' &&
  ['localhost', '127.0.0.1', '10.0.2.2', '[::1]'].includes(address.hostname))) {
  throw new Error('Snapback requires an HTTPS URL outside local development.');
}
export const hashText = (text: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);

// one saved session per backend url, so a development server never reads the production sign-in.
const sessionKey = async () => `snapback6.${await hashText(backendUrl)}`;
const secureOptions = { keychainService: 'habit-system-fullstack', keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
let memorySession: string | null = null;
const sessionStore = Platform.OS === 'web' ? {
  get: async () => memorySession,
  set: async (value: string) => { memorySession = value; },
  delete: async () => { memorySession = null; },
} : {
  get: async () => SecureStore.getItemAsync(await sessionKey(), secureOptions),
  set: async (value: string) => SecureStore.setItemAsync(await sessionKey(), value, secureOptions),
  delete: async () => SecureStore.deleteItemAsync(await sessionKey(), secureOptions),
};

function parseSession(text: string | null): Session | null {
  if (text === null) return null;
  const value = JSON.parse(text) as Partial<Session>;
  if (typeof value.accountId !== 'string' || typeof value.token !== 'string' || typeof value.expiresAt !== 'number') {
    throw new Error('The saved session is malformed.');
  }
  return { accountId: value.accountId, token: value.token, expiresAt: value.expiresAt };
}

export const backendSession = new BackendSession({
  restore: async () => parseSession(await sessionStore.get()),
  authenticate: async (mode, email, password) => {
    const { snapback, close } = createBackendClient(backendUrl);
    try {
      const auth = mode === 'signup' ? await snapback.signUp({ email, password }) : await snapback.signIn({ email, password });
      if (!auth.accountId || !auth.bearerToken) return { ok: false, why: { kind: 'other', code: 'NO_SESSION', message: '' } };
      return { ok: true, session: { accountId: auth.accountId, token: auth.bearerToken, expiresAt: Date.now() + SESSION_LIFETIME_MS } };
    } catch (cause) {
      return { ok: false, why: refusalOf(cause) };
    } finally {
      close();
    }
  },
  save: session => sessionStore.set(JSON.stringify(session)),
  forget: () => sessionStore.delete(),
  revoke: async session => {
    const { snapback, close } = createBackendClient(backendUrl, session);
    try { await snapback.logout(); } finally { close(); }
  },
  // this manager owns token persistence and expiry.
  client: session => createBackendClient(backendUrl, session),
});

export const bindSession = (core: ProductCore, session: Session) => bindBackendAccount(core, backendUrl, session);
export const backendTransport = createSnapbackTransport({
  connection: backendSession.connection,
  hash: hashText,
  bind: async session => {
    const opened = await getProductCore();
    if (!opened.ok) throw new Error('The local database is unavailable.');
    await bindSession(opened.value, session);
  },
});

export async function observeBackendChanges(changed: () => void): Promise<() => void> {
  const connection = await backendSession.connection();
  return observeRevisions(
    receive => connection.client.api.live.ledger({ id: 'account' }, data => receive(data.row?.revision ?? null)),
    connection.isCurrent, changed,
  );
}
