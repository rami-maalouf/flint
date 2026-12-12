import { collection, defineQuery, defineSchema, e, f, group } from '@expo/snapback6/schema';

// the provider-neutral sync record types the app and the mcp server exchange.
const ENTITY_TYPES = ['board', 'activity_period', 'check_in', 'reminder', 'settings', 'reward', 'habit_action', 'ledger_entry'] as const;

// a record whose json is larger than this travels as an asset instead of inline text.
// matches INLINE_PAYLOAD_BYTES in src/platform/backend/transport.ts.
const INLINE_PAYLOAD_BYTES = 32_768;
// matches SYNC_RECORD_BYTES in src/core/sync/sync-page.ts.
const RECORD_BYTES = 6 * 786_432 + 8_192;

const app = defineSchema({
  allowGuests: false,
  opsOnly: true,
  groups: {
    vault: group({
      audience: 'Account',
      collections: {
        // one row per account, keyed `account`: the newest revision, so pagination never skips a change.
        ledgers: collection({ fields: { revision: f.int({ min: 0, required: true }) } }),
        // every version a device uploaded, keyed by entity and variant. snapback cannot order text,
        // so the server keeps each version once and the clients pick the newest stamp.
        records: collection({
          fields: {
            entity_type: f.text({ minChars: 1, maxChars: 32, format: 'handle', required: true }),
            entity_id: f.text({ minChars: 1, maxChars: 255, required: true }),
            mutation_stamp: f.text({ minChars: 22, maxChars: 255, format: 'ascii', required: true }),
            schema_version: f.int({ min: 1, max: 2, required: true }),
            deleted: f.bool({ required: true }),
            payload: f.text({ maxLen: INLINE_PAYLOAD_BYTES }),
            body: f.userAsset({ maxBytes: RECORD_BYTES, contentTypes: ['application/json'] }),
            digest: f.text({ minChars: 64, maxChars: 64, required: true }),
            revision: f.int({ min: 1, required: true }),
          },
        }),
      },
    }),
  },
  queries: {
    changes: defineQuery({
      audience: 'Authenticated',
      readsGroups: ['vault'],
      params: { after: 'Int' },
      plan: {
        collection: 'records',
        filters: [{ field: 'revision', op: 'Gt', param: 'after' }],
        orderBy: [{ field: 'revision' }],
        defaultLimit: 200,
        maxLimit: 200,
      },
    }),
    // the newest version of one record. a reader uses it to skip an older version whose body
    // will never arrive, because its author moved on to a newer one.
    latest: defineQuery({
      audience: 'Authenticated',
      readsGroups: ['vault'],
      params: { entity_type: 'Text', entity_id: 'Text' },
      plan: {
        collection: 'records',
        filters: [
          { field: 'entity_type', op: 'Eq', param: 'entity_type' },
          { field: 'entity_id', op: 'Eq', param: 'entity_id' },
        ],
        orderBy: [{ field: 'revision', descending: true }],
        defaultLimit: 1,
        maxLimit: 1,
      },
    }),
  },
});

app.getQuery('ledger', 'ledgers');
// finds the version a replayed upload already stored, so the client can finish its asset.
app.getQuery('record', 'records');

// mutable records are keyed by their stamp and immutable facts by their content digest,
// so a replay is a no-op and a different body under the same key is refused.
app
  .op('uploadRecord', {
    params: {
      entity_type: 'Text',
      entity_id: 'Text',
      variant: 'Text',
      mutation_stamp: 'Text',
      schema_version: 'Int',
      deleted: 'Bool',
      payload: { type: 'Text', nullable: true },
      body: { type: 'Bytes', nullable: true },
      digest: 'Text',
    },
  })
  .reads((r, p) => [
    r.row('ledger', { collection: 'ledgers', key: 'account' }),
    r.row('record', { collection: 'records', key: e.key(p.entity_type, p.entity_id, p.variant) }),
  ])
  .let((ex, { params, rows }) => ({
    fact: ex.or(params.entity_type.eq('habit_action'), params.entity_type.eq('ledger_entry')),
    next: rows.ledger.revision.coalesce(0).add(1),
  }))
  .guards((ex, { params, rows, lets }) => [
    [ex.or(...ENTITY_TYPES.map(type => params.entity_type.eq(type)) as [never, never]), 'INVALID_TYPE'],
    [ex.implies(lets.fact, ex.and(params.schema_version.eq(2), params.deleted.not(), params.variant.eq(params.digest))), 'INVALID_FACT'],
    [ex.implies(lets.fact.not(), params.variant.eq(params.mutation_stamp)), 'INVALID_VARIANT'],
    [ex.ne(params.payload.isNull(), params.body.isNull()), 'INVALID_PAYLOAD'],
    [ex.implies(rows.record.exists(), ex.and(
      rows.record.digest.eq(params.digest), rows.record.mutation_stamp.eq(params.mutation_stamp),
      rows.record.deleted.eq(params.deleted), rows.record.schema_version.eq(params.schema_version),
    )), 'STAMP_CONFLICT'],
  ])
  .writes((w, { params, rows, lets }) => {
    const absent = rows.record.exists().not();
    return [
      w.putIf(absent, 'record', {
        entity_type: params.entity_type, entity_id: params.entity_id, mutation_stamp: params.mutation_stamp,
        schema_version: params.schema_version, deleted: params.deleted, payload: params.payload,
        body: params.body, digest: params.digest, revision: lets.next,
      }),
      w.putIf(absent, 'ledger', { revision: lets.next }),
    ];
  })
  .build();

export default app;
