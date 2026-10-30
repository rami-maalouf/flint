import { expect, test } from 'bun:test';
import { HttpMeter, parseOptions, summarize } from './backend-support';

test('remote mode is explicit and bounded before any network work', () => {
  expect(parseOptions([]).remote).toBe(false);
  expect(() => parseOptions(['--url=https://example.test'])).toThrow();
  expect(parseOptions(['--remote-low-load', '--url=https://example.test', '--repeat=30']).repeat).toBe(30);
  expect(() => parseOptions(['--remote-low-load', '--url=https://example.test', '--repeat=31'])).toThrow();
  expect(() => parseOptions(['--repeat=0'])).toThrow();
  expect(() => parseOptions(['--unknown=1'])).toThrow();
  expect(() => parseOptions(['--remote-low-load', '--url=https://example.test', '--deployment=/tmp/staging'])).toThrow();
  expect(parseOptions(['--deployment=/tmp/staging']).deployment).toBe('/tmp/staging');
  expect(() => parseOptions(['--remote-low-load=false', '--url=https://example.test'])).toThrow();
  expect(() => parseOptions(['--remote-low-load', '--url=https://example.test', '--repeat=30', '--warmup=2', '--backlogs=10,9,8'])).toThrow();
  expect(parseOptions(['--remote-low-load', '--url=https://example.test']).repeat).toBe(3);
});

test('server overload aborts the run without additional sends', async () => {
  const meter = new HttpMeter({ requestTimeoutMs: 100, latencyMs: 0, maxRequests: 10,
    fetcher: async () => new Response('{"denied":{"code":"E_RATE_LIMIT","message":"private"}}', { status: 429 }) });
  await expect(meter.fetch('https://example.test/m/uploadRecord')).rejects.toThrow();
  expect(meter.aborter.signal.aborted).toBe(true);
  expect(meter.events[0].refusalCode).toBe('E_RATE_LIMIT');
  expect(JSON.stringify(meter.events)).not.toContain('private');
  await expect(meter.fetch('https://example.test/m/uploadRecord')).rejects.toThrow();
  expect(meter.events.filter(event => event.sent).length).toBe(1);
});

test('request deadline cancels the actual fetch', async () => {
  const meter = new HttpMeter({ requestTimeoutMs: 10, latencyMs: 0, maxRequests: 10,
    fetcher: async request => new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    }) });
  await expect(meter.fetch('https://example.test/q/profile')).rejects.toThrow();
  expect(meter.events[0].error).toBe('timeout');
  expect(meter.events[0].networkMs).toBeGreaterThanOrEqual(0);
});

test('summary excludes warmups and failed samples, keeping backlog sizes separate', () => {
  const sample = (durationMs, overrides = {}) => ({ kind: 'warm_write', checkIns: 1, warmup: false,
    error: null, spans: [{ name: 'local_commit', durationMs }], ...overrides });
  const summary = summarize([sample(1), sample(3), sample(100, { warmup: true }), sample(999, { error: 'failed' }),
    sample(10, { kind: 'backlog', checkIns: 10 })]);
  expect(summary['warm_write:1'].local_commit).toEqual({ n: 2, minMs: 1, medianMs: 2, p95Ms: null, maxMs: 3 });
  expect(summary['backlog:10'].local_commit.n).toBe(1);
  const enough = summarize(Array.from({ length: 20 }, (_, i) => sample(i + 1)));
  expect(enough['warm_write:1'].local_commit.p95Ms).toBe(19);
});

test('http evidence is serialized, byte counted and excludes secrets and query strings', async () => {
  let active = 0, maximum = 0;
  const meter = new HttpMeter({ requestTimeoutMs: 1000, latencyMs: 0, maxRequests: 10,
    fetcher: async () => {
      active++; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return new Response('secret-response', { status: 200 });
    } });
  meter.phase = 'probe';
  const responses = await Promise.all([1, 2].map(() => meter.fetch('https://example.test/q/profile?token=secret', {
    method: 'POST', headers: { authorization: 'secret-token' }, body: 'private-body',
  })));
  expect(await responses[0].text()).toBe('secret-response');
  expect(maximum).toBe(1);
  expect(meter.events.length).toBe(2);
  expect(meter.events[0].requestBytes).toBe(12);
  expect(meter.events[0].responseBytes).toBe(15);
  expect(meter.events[0].networkMs).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(meter.events)).not.toContain('secret');
  expect(JSON.stringify(meter.events)).not.toContain('private-body');
  expect(meter.events[0].route).toBe('/q/profile');
});

test('offline injection sends no HTTP and request budget is terminal', async () => {
  let calls = 0;
  const meter = new HttpMeter({ requestTimeoutMs: 100, latencyMs: 0, maxRequests: 1,
    fetcher: async () => { calls++; return new Response('{}'); } });
  meter.offline = true;
  await expect(meter.fetch('https://example.test/q/profile')).rejects.toThrow();
  expect(calls).toBe(0);
  expect(meter.events[0].sent).toBe(false);
  meter.offline = false;
  await expect(meter.fetch('https://example.test/q/profile')).rejects.toThrow();
  expect(calls).toBe(0);
});
