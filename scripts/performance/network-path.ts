import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { signup } from 'snapback4/auth';
import { createClient } from 'snapback4/client';
import { api } from '../../snapback/generated/api';
import { HttpMeter, summarize } from './backend-support';

// these loopback ports must be encrypted ssh forwards to the same oracle service.
const paths = [
  { name: 'public_https', url: 'https://habits.ramimaalouf.com' },
  { name: 'ssh_direct', url: 'http://127.0.0.1:4491' },
  { name: 'ssh_socket_proxy', url: 'http://127.0.0.1:4492' },
];
const output = resolve(process.argv[2] ?? '.artifacts/fullstack/performance/network-paths.json');
await mkdir(dirname(output), { recursive: true });
await writeFile(output, '{}\n', { flag: 'wx', mode: 0o600 });
const meter = new HttpMeter({ requestTimeoutMs: 10000, latencyMs: 0, maxRequests: 200 });
const samples: { kind: string; checkIns: number; warmup: boolean; error: string | null;
  iteration: number; startedAtMs: number; endedAtMs: number; spans: { name: string; durationMs: number }[] }[] = [];
const report = { createdAt: new Date().toISOString(), status: 'running',
  semantics: 'same new synthetic account and API query; rotated path order; 3 warmups and 30 observations per path; ssh changes transport/encryption as well as bypassing public proxy, so differences are not isolated proxy CPU measurements',
  paths, samples, http: meter.events, summary: {} };
const clients: ReturnType<typeof createClient>[] = [];
try {
  const auth = await signup(paths[0].url, `network-benchmark-${randomUUID()}@example.test`, randomUUID(),
    { timeoutMs: 10000, signal: meter.aborter.signal }, meter.fetch);
  if (!auth.ok) throw new Error('signup failed');
  for (const path of paths) clients.push(createClient({ url: path.url, token: auth.session.token, fetch: meter.fetch }));
  const ensured = await clients[0].mutate(api.ensureAccount, {});
  if (ensured.state !== 'sent') throw new Error('setup failed');
  for (let i = -3; i < 30; i++) {
    for (let j = 0; j < paths.length; j++) {
      const index = (j + i + 3) % paths.length;
      const sample = { kind: paths[index].name, checkIns: 0, warmup: i < 0, error: null as string | null,
        iteration: i, startedAtMs: meter.now(), endedAtMs: 0, spans: [] as { name: string; durationMs: number }[] };
      samples.push(sample);
      meter.phase = `${paths[index].name}:${i}`;
      try {
        const value = await clients[index].query(api.profile, {});
        if (!('data' in value) || value.data === null || !value.complete) throw new Error('query failed');
      } catch { sample.error = 'query failed'; throw new Error('query failed'); }
      finally {
        sample.endedAtMs = meter.now();
        sample.spans.push({ name: 'profile_query', durationMs: sample.endedAtMs - sample.startedAtMs });
      }
    }
  }
  report.status = 'passed';
} catch { report.status = 'failed'; process.exitCode = 1; }
finally {
  meter.aborter.abort();
  for (const client of clients) await client.close();
  report.summary = summarize(samples);
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ status: report.status, output, summary: report.summary }));
}
