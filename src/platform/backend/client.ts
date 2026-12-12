import { SnapbackClient } from '@expo/snapback6';

import { COMPILED_MANIFEST, createTypedApi } from '../../../snapback/generated/api.ts';
import type { BackendClient, Session } from './types.ts';

// a snapback 6 client for the app's schema. without a session it can only sign in or sign up.
// the app, the mcp server and the tests share this, so they all speak the same release.
export function createBackendClient(baseUrl: string, session?: Session, fetchImpl?: typeof fetch): BackendClient {
  const snapback = new SnapbackClient({ baseUrl, manifest: COMPILED_MANIFEST, ...(fetchImpl ? { fetchImpl } : {}) });
  if (session) snapback.setSession(session.token, session.accountId);
  return { snapback, api: createTypedApi(snapback), close: async () => { snapback.stopHintLoop(); } };
}
