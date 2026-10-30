import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

// read-only analysis of saved evidence; this never contacts a backend or device.
const root = resolve(process.argv[2] ?? '.artifacts/fullstack/performance');
const names = ['backend-local-matched-final.json', 'backend-oracle-final.json',
  'backend-local-release-final.json', 'backend-local-plus50ms-final.json', 'network-paths-confirmation.json'];
const stats = values => {
  assert(values.length && values.every(Number.isFinite));
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return { n, min: sorted[0], median: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    p95: n >= 20 ? sorted[Math.ceil(n * 0.95) - 1] : null, max: sorted[n - 1] };
};
const files = {};
const rows = [];
const csv = [['file', 'condition', 'warmup', 'index', 'check_ins', 'starting_check_ins', 'metric', 'milliseconds']];
for (const name of names) {
  const raw = await readFile(resolve(root, name));
  const data = JSON.parse(raw);
  assert.equal(data.status, 'passed', `${name} failed`);
  const samples = data.samples;
  const groups = new Map();
  for (const sample of samples) {
    assert.equal(sample.error, null, `${name} sample failure`);
    if (sample.invariants) assert(Object.values(sample.invariants).every(value => value === true));
    const condition = `${sample.kind}:${sample.checkIns}`;
    const metrics = sample.spans.map(span => [span.name, span.durationMs]);
    for (const key of ['commandToServerAckMs', 'commandToSecondClientApplyMs']) {
      if (Number.isFinite(sample[key])) metrics.push([key, sample[key]]);
    }
    for (const [metric, duration] of metrics) {
      csv.push([name, condition, sample.warmup, sample.index, sample.checkIns, sample.countsBefore?.check_ins ?? '', metric, duration]);
      if (sample.warmup) continue;
      const key = `${condition}/${metric}`;
      if (!groups.has(key)) groups.set(key, { condition, metric, values: [] });
      groups.get(key).values.push(duration);
    }
  }
  for (const group of groups.values()) {
    const summary = stats(group.values);
    const recorded = data.summary[group.condition][group.metric];
    assert.equal(summary.n, recorded.n);
    assert(Math.abs(summary.median - recorded.medianMs) < 1e-8);
    assert.equal(summary.p95, recorded.p95Ms);
    rows.push({ file: name, condition: group.condition, metric: group.metric, ...summary });
  }
  files[name] = { sha256: createHash('sha256').update(raw).digest('hex'), status: data.status,
    samples: samples.length, measuredSamples: samples.filter(s => !s.warmup).length,
    createdAt: data.createdAt, environment: data.environment, options: data.options,
    sourceSync: samples.filter(s => !s.warmup && ['warm_write', 'backlog'].includes(s.kind)).map(s => {
      const span = s.spans.find(x => x.name === 'source_sync');
      const routes = Object.values(span.http.routes);
      return { kind: s.kind, index: s.index, checks: s.checkIns, startChecks: s.countsBefore.check_ins,
        uploaded: s.sourceSync.uploaded, requests: span.http.sent, durationMs: span.durationMs,
        artificialDelayMs: span.http.artificialDelayMs, networkMs: span.http.networkMs,
        requestPayloadBytes: routes.reduce((n, route) => n + route.requestBytes, 0),
        decodedResponseBytes: routes.reduce((n, route) => n + route.responseBytes, 0) };
    }) };
}
await mkdir(resolve(root, 'report'), { recursive: true });
await writeFile(resolve(root, 'report/backend-summary.json'), JSON.stringify({ files, rows }, null, 2) + '\n');
await writeFile(resolve(root, 'report/backend-samples.csv'), csv.map(row => row.join(',')).join('\n') + '\n');
console.log(JSON.stringify({ inputFiles: names.length, verifiedDistributions: rows.length, rawMetricRows: csv.length - 1,
  output: resolve(root, 'report') }));
