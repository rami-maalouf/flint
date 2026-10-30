import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// analyze previously exported release trials without touching the simulator.
const input = resolve(process.argv[2] ?? '../habit-system-e2e/.artifacts/fullstack/performance/native/results');
const output = resolve(process.argv[3] ?? '.artifacts/fullstack/performance/report');
const names = (await readdir(input)).filter(n => /^habit-performance-.*\.json$/.test(n)).sort();
const stats = values => {
  const v = [...values].sort((a, b) => a - b), n = v.length;
  assert(n && v.every(Number.isFinite));
  return { n, min: v[0], median: (v[Math.floor((n - 1) / 2)] + v[Math.floor(n / 2)]) / 2,
    p95: n >= 20 ? v[Math.ceil(n * 0.95) - 1] : null, max: v[n - 1] };
};
const runs = [], groups = {}, csv = [['run', 'group', 'start_checks', 'kind', 'operation', 'phase', 'iteration', 'milliseconds']];
for (const name of names) {
  const raw = await readFile(resolve(input, name)), j = JSON.parse(raw);
  assert.equal(j.failure, null, name);
  assert.equal(j.interrupted, false, name);
  assert.equal(j.build.dev, false);
  assert.equal(j.build.hermes, true);
  assert.equal(j.before.schema, 12);
  assert.equal(j.before.dataset.boards, 7);
  const start = j.before.dataset.check_ins;
  const original = j.build.applicationId === 'studio.orbitlabs.habitsystem';
  const group = original ? (start < 165 ? 'original_early' : 'original_late')
    : j.condition.syncEnabled ? 'fullstack_enabled' : 'fullstack_disabled';
  const metrics = {};
  for (const s of j.samples) {
    assert.equal(s.error, null);
    csv.push([j.runId, group, start, s.kind, s.operation, s.phase, s.iteration, s.durationMs]);
    if (!['measured', 'idle', 'workload'].includes(s.phase)) continue;
    const key = `${s.kind}/${s.operation}/${s.phase}`;
    (metrics[key] ??= []).push(s.durationMs);
    ((groups[group] ??= {})[key] ??= []).push(s.durationMs);
  }
  if (j.mode === 'workload') {
    assert.equal(j.after.dataset.check_ins - start, 45);
    assert.equal(metrics['domainCommit/createCheckIn/measured'].length, 40);
  }
  if (j.condition.syncEnabled) {
    assert(j.syntheticAccountEvidence?.principalDigest);
    assert.equal(j.before.sync.pendingChanges, 0);
    assert.equal(j.drainEvidence.complete, true);
    assert.equal(j.drainEvidence.afterDrain.sync.pendingChanges, 0);
  } else assert.equal(j.condition.observationCount, 0);
  runs.push({ file: name, sha256: createHash('sha256').update(raw).digest('hex'), group, mode: j.mode,
    startedAtUtc: j.startedAtUtc, startingChecks: start, endingChecks: j.after.dataset.check_ins,
    before: j.before, after: j.after, drainEvidence: j.drainEvidence, syncEvents: j.syncEvents,
    build: j.build, condition: j.condition, metrics: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, stats(v)])) });
}
const summaries = Object.fromEntries(Object.entries(groups).map(([group, metrics]) => [group,
  Object.fromEntries(Object.entries(metrics).map(([key, v]) => [key, stats(v)]))]));
const f = n => n.toFixed(2);
const pairs = [['Fullstack sync disabled', 'original_early', 'fullstack_disabled'],
  ['Fullstack sync enabled; original remains disabled', 'original_late', 'fullstack_enabled']];
let html = '<p>Release Hermes on the same iPhone 17 Pro simulator, iOS 26.5. Seven boards; matched starting check-in counts. Timings are awaited operations, not displayed frames.</p>';
for (const [title, left, right] of pairs) {
  if (!summaries[left] || !summaries[right]) continue;
  html += '<h3>' + title + '</h3><div class="scroll"><table><thead><tr><th>Median (ms)</th><th>Original</th><th>Fullstack</th><th>Difference</th></tr></thead><tbody>';
  for (const [label, key] of [['Local commit', 'domainCommit/createCheckIn/measured'],
    ['Mounted query publication', 'queryReady/mountedHomeAfterInvalidate/measured'],
    ['Home query', 'queryReady/homeProjectionAwait/measured'], ['History query', 'queryReady/groupedHistoryAwait/measured']]) {
    const a = summaries[left][key], b = summaries[right][key];
    if (!a || !b) continue;
    html += '<tr><td>' + label + '</td><td>' + f(a.median) + '</td><td>' + f(b.median) + '</td><td>' + (b.median >= a.median ? '+' : '') + f(b.median - a.median) + ' ms</td></tr>';
  }
  html += '</tbody></table></div>';
}
html += '<p class="muted">Two runs per app/condition, 5 warmups then 40 measured check-ins per run. Early comparison starts at 75 and 120 check-ins; later starts at 165 and 210. Local sync uses a loopback test proxy. Configured sync does not prove upload overlap with every measured operation. Different outbox depths and run times remain confounders.</p>';
await writeFile(resolve(output, 'native-summary.json'), JSON.stringify({ runs, summaries, html }, null, 2) + '\n');
await writeFile(resolve(output, 'native-samples.csv'), csv.map(row => row.join(',')).join('\n') + '\n');
console.log(JSON.stringify({ verifiedRuns: runs.length, workloadRuns: runs.filter(r => r.mode === 'workload').length,
  measuredCommits: runs.reduce((n, r) => n + (r.metrics['domainCommit/createCheckIn/measured']?.n ?? 0), 0) }));
