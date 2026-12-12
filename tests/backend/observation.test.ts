import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { DevServerHandle } from '@expo/snapback6/test';

import { observeRevisions } from '../../src/platform/backend/observation.ts';
import { sha256, signUp, startBackend } from './helpers.ts';

test('reconciles changes during subscription setup and ignores duplicate snapshots', () => {
  let receive: ((revision: number | null) => void) | undefined;
  let calls = 0;
  let current = true;
  let stopped = false;
  const stop = observeRevisions(next => { receive = next; return () => { stopped = true; }; }, () => current, () => { calls++; });
  receive!(null);
  expect(calls).toBe(1);
  receive!(null); expect(calls).toBe(1);
  receive!(3); expect(calls).toBe(2);
  receive!(3); expect(calls).toBe(2);
  current = false;
  receive!(4); expect(calls).toBe(2);
  current = true;
  stop(); expect(stopped).toBe(true);
  receive!(5); expect(calls).toBe(2);
});

let dev: DevServerHandle;
beforeAll(async () => { dev = await startBackend(); });
afterAll(async () => { await dev.stop(); });

test('a write from another device reaches a live observer', async () => {
  const phone = await signUp(dev.baseUrl);
  const seen: (number | null)[] = [];
  const stop = observeRevisions(
    receive => phone.client.api.live.ledger({ id: 'account' }, data => receive(data.row?.revision ?? null)),
    () => true, () => { seen.push(seen.length); },
  );
  const deadline = Date.now() + 10_000;
  while (seen.length < 1 && Date.now() < deadline) await Bun.sleep(25);
  const payload = '{"title":"From the assistant"}';
  const stamp = '01790000000000-00001-device-b';
  const outcome = await phone.client.api.ops.uploadRecord({
    entity_type: 'board', entity_id: crypto.randomUUID(), variant: stamp, mutation_stamp: stamp,
    schema_version: 2, deleted: false, payload, digest: sha256(payload),
  });
  expect(outcome.status).toBe('accepted');
  while (seen.length < 2 && Date.now() < deadline) await Bun.sleep(25);
  stop();
  expect(seen.length).toBe(2);
}, 30_000);
