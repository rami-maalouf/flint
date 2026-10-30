import { createTestHarness } from '../../../tests/product/helpers/test-db';
import { seedFixture, validateFixture } from './fixture';
import { runWorkload, timeSample, type Sample } from './runner';

it('performs 5 warmup and 40 real committed check-ins and records every await separately', async () => {
  const h = await createTestHarness();
  try {
    await seedFixture(h.deps);
    const samples: Sample[] = [];
    let committed = 0;
    await runWorkload({ core: h.deps, queryReady: async () => {}, nextFrame: async () => {} }, samples, 0, () => committed++);
    expect(committed).toBe(45);
    expect((await validateFixture(h.deps, committed)).check_ins).toBe(120);
    expect(samples.filter(s => s.kind === 'domainCommit' && s.phase === 'measured')).toHaveLength(40);
    expect(samples.filter(s => s.phase === 'warmup')).toHaveLength(35);
    expect(samples).toHaveLength(315);
    expect(samples.every(s => s.durationMs >= 0 && s.endMonotonicMs - s.startMonotonicMs === s.durationMs && s.error === null)).toBe(true);
  } finally { await h.db.closeAsync(); }
});

it('retains a failed sample without serializing arbitrary error content', async () => {
  const samples: Sample[] = [];
  await expect(timeSample(samples, 'domainCommit', 'failure', 'measured', 0, async () => {
    throw new Error('private error detail');
  })).rejects.toThrow();
  expect(samples[0].error).toBe('operation failed');
});
