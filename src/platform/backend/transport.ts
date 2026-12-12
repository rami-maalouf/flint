import type { ActionOutcome } from '@expo/snapback6';

import { captureSyncPage, SYNC_RECORD_BYTES } from '../../core/sync/sync-page.ts';
import { SyncTransportError, type SyncTransport, type WireSyncRecord } from '../../core/sync/transport.ts';
import type { BackendClient, BackendConnection, Session } from './types.ts';

type Options = {
  connection: () => Promise<BackendConnection>;
  bind: (session: Session) => Promise<void>;
  hash: (text: string) => Promise<string>;
};

// records up to this many utf-8 bytes travel inline; larger ones become a json asset.
// matches INLINE_PAYLOAD_BYTES in snapback/schema.ts.
export const INLINE_PAYLOAD_BYTES = 32_768;
const FACTS = new Set(['habit_action', 'ledger_entry']);
// the server answers these while it restarts or sits behind a proxy that cannot reach it.
const UNREACHABLE_STATUS = new Set([502, 503, 504]);

// `reason` is the server's refusal code, so a refusal that repeats on every retry can be diagnosed.
function failure(reason?: string): never {
  throw new SyncTransportError('failure',
    `Sync could not finish${reason ? ` (${reason})` : ''}. Your changes are still saved on this device.`);
}
// fetch rejects with a TypeError when the network fails, and with a DOMException named
// TimeoutError or AbortError when a request is timed out or cancelled.
function lostConnection(cause: unknown): boolean {
  if (cause instanceof TypeError) return true;
  const name = typeof cause === 'object' && cause !== null && 'name' in cause ? cause.name : null;
  return name === 'TimeoutError' || name === 'AbortError';
}

function offline(): never { throw new SyncTransportError('offline', 'Your changes will sync when the connection returns.'); }
function accepted(outcome: ActionOutcome): void {
  // a revoked or expired session refuses the op instead of failing the request.
  if (outcome.code === 'UNAUTHORIZED') throw new SyncTransportError('signed_out', 'Sign in again to resume sync.');
  if (outcome.status !== 'accepted') failure(outcome.code ?? outcome.status);
}

// the server stores each version under `type|id|variant`: the stamp for mutable records and the
// content digest for immutable facts, so a replay finds the same row.
export function recordKey(record: { entityType: string; entityId: string }, variant: string): string {
  return `${record.entityType}|${record.entityId}|${variant}`;
}

export function createSnapbackTransport(options: Options): SyncTransport<WireSyncRecord> {
  const connected = async <T>(work: (client: BackendClient, guard: () => void) => Promise<T>, shouldContinue?: () => boolean): Promise<T> => {
    try {
      const connection = await options.connection();
      const guard = () => {
        if (shouldContinue?.() === false) throw new SyncTransportError('unavailable', 'Sync was paused.');
        if (!connection.isCurrent()) throw new SyncTransportError('signed_out', 'Sign in again to resume sync.');
      };
      guard();
      await options.bind(connection.session);
      guard();
      const value = await work(connection.client, guard);
      guard();
      return value;
    } catch (cause) {
      if (cause instanceof SyncTransportError) throw cause;
      if (lostConnection(cause)) offline();
      const status = typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : null;
      if (status === 401) throw new SyncTransportError('signed_out', 'Sign in again to resume sync.');
      if (typeof status === 'number' && UNREACHABLE_STATUS.has(status)) offline();
      return failure();
    }
  };

  // finishes the asset that holds a large record, also when an earlier attempt committed its row
  // but lost the upload.
  const sendBody = async (client: BackendClient, key: string, assetId: string | undefined, bytes: Uint8Array, guard: () => void) => {
    let target = assetId;
    if (!target) {
      const stored = await client.api.queries.record({ id: key });
      guard();
      target = stored.data.row?.body?.assetIdHex;
    }
    if (!target) failure();
    const state = await client.snapback.tryFetchAsset(target, { range: 'bytes=0-0' });
    guard();
    if (state.code === 'NETWORK_ERROR') offline();
    if (state.code === 'READY') return;
    if (state.code !== 'PENDING') failure();
    await client.snapback.uploadAssetDirect(target, bytes);
  };

  // the body text, or null while its upload has not finished.
  const bodyOf = async (client: BackendClient, body: { assetIdHex: string; byteLen: number }, guard: () => void): Promise<string | null> => {
    if (body.byteLen > SYNC_RECORD_BYTES) failure();
    const fetched = await client.snapback.tryFetchAsset(body.assetIdHex);
    guard();
    if (fetched.code === 'NETWORK_ERROR') offline();
    if (fetched.code === 'PENDING') return null;
    if (!fetched.ok || !fetched.bytes || fetched.bytes.byteLength > SYNC_RECORD_BYTES) failure();
    return new TextDecoder().decode(fetched.bytes);
  };

  // a mutable record whose author already stored a newer version never needs this one, and its
  // author may never finish this body. a fact cannot change, so its author always finishes it.
  const superseded = async (client: BackendClient, row: { entity_type: string; entity_id: string; revision: number }, guard: () => void) => {
    if (FACTS.has(row.entity_type)) return false;
    const newest = (await client.api.queries.latest({ entity_type: row.entity_type, entity_id: row.entity_id })).data.rows[0];
    guard();
    return newest !== undefined && newest.revision > row.revision;
  };

  return {
    // the vault needs no setup; this proves the session before the first upload.
    ensureZone: () => connected(async (client, guard) => {
      await client.api.queries.ledger({ id: 'account' });
      guard();
    }),
    upload: (records, shouldContinue) => connected(async (client, guard) => {
      const captured = captureSyncPage({ records, nextToken: null, more: false }, null).records;
      for (const record of captured) {
        const encoded = JSON.stringify(record);
        const digest = await options.hash(encoded);
        const variant = FACTS.has(record.entityType) ? digest : record.mutationStamp;
        const base = {
          entity_type: record.entityType, entity_id: record.entityId, variant, mutation_stamp: record.mutationStamp,
          schema_version: record.schemaVersion, deleted: record.deleted, digest,
        };
        const bytes = new TextEncoder().encode(encoded);
        guard();
        if (bytes.byteLength <= INLINE_PAYLOAD_BYTES) {
          accepted(await client.api.ops.uploadRecord({ ...base, payload: encoded }));
          guard();
          continue;
        }
        const intent = client.snapback.mintAssetIntent(bytes, 'application/json');
        const outcome = await client.api.ops.uploadRecord({ ...base, body: intent.fieldBytes });
        guard();
        accepted(outcome);
        await sendBody(client, recordKey(record, variant), outcome.noop ? undefined : intent.assetIdHex, bytes, guard);
        guard();
      }
    }, shouldContinue),
    fetchChanges: (token, shouldContinue) => connected(async (client, guard) => {
      if (token !== null && !/^(0|[1-9][0-9]{0,15})$/.test(token)) failure();
      const after = Number(token ?? 0);
      if (!Number.isSafeInteger(after)) failure();
      const page = (await client.api.queries.changes({ after })).data;
      guard();
      let cursor = after;
      const records: WireSyncRecord[] = [];
      for (const row of page.rows) {
        if (!Number.isSafeInteger(row.revision) || row.revision <= cursor) failure();
        if ((row.body === undefined) === (row.payload === undefined || row.payload === null)) failure();
        const encoded = row.body ? await bodyOf(client, row.body, guard) : row.payload as string;
        if (encoded === null) {
          // the body is still uploading; the next sync retries unless a newer version replaces it.
          if (!await superseded(client, row, guard)) failure();
          cursor = row.revision;
          continue;
        }
        if (await options.hash(encoded) !== row.digest) failure();
        const captured = captureSyncPage({ records: [JSON.parse(encoded) as unknown], nextToken: null, more: false }, null).records[0];
        if (captured.entityType !== row.entity_type || captured.entityId !== row.entity_id ||
          captured.schemaVersion !== row.schema_version || captured.mutationStamp !== row.mutation_stamp ||
          captured.deleted !== row.deleted) failure();
        records.push(captured);
        cursor = row.revision;
      }
      if (page.has_more && cursor === after) failure();
      return { records, nextToken: String(cursor), more: page.has_more };
    }, shouldContinue),
  };
}
