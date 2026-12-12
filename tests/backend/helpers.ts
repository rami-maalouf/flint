import { createHash, randomUUID } from 'node:crypto';
import { SnapbackClient } from '@expo/snapback6';
import { startDev, type DevServerHandle } from '@expo/snapback6/test';

import { COMPILED_MANIFEST } from '../../snapback/generated/api.ts';
import { createBackendClient } from '../../src/platform/backend/client.ts';
import { createSnapbackTransport } from '../../src/platform/backend/transport.ts';
import type { BackendClient, Session } from '../../src/platform/backend/types.ts';

export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

// a real snapback 6 dev server on a private temporary directory, running the app's schema.
export function startBackend(): Promise<DevServerHandle> {
  return startDev({ schema: 'snapback/schema.ts', manifest: COMPILED_MANIFEST });
}

export type Account = { session: Session; client: BackendClient; email: string; password: string };

// a client whose network can be cut, the way a phone loses its connection. `cause` replaces the
// default failure, for example with a timed-out request.
export type Network = { offline: boolean; cause?: () => unknown };

export function clientFor(baseUrl: string, session?: Session, network: Network = { offline: false }): BackendClient {
  return createBackendClient(baseUrl, session, ((input: RequestInfo | URL, init?: RequestInit) => {
    if (network.offline) return Promise.reject(network.cause?.() ?? new TypeError('network unavailable'));
    return fetch(input, init);
  }) as typeof fetch);
}

export async function signUp(baseUrl: string, network?: Network): Promise<Account> {
  const email = `${randomUUID()}@example.test`;
  const password = randomUUID();
  const auth = await new SnapbackClient({ baseUrl, manifest: COMPILED_MANIFEST }).signUp({ email, password });
  const session = { accountId: auth.accountId!, token: auth.bearerToken!, expiresAt: Date.now() + 3_600_000 };
  return { session, client: clientFor(baseUrl, session, network), email, password };
}

export function transportFor(account: Account, isCurrent: () => boolean = () => true) {
  return createSnapbackTransport({
    connection: async () => ({ client: account.client, session: account.session, isCurrent }),
    bind: async () => {},
    hash: async value => sha256(value),
  });
}
