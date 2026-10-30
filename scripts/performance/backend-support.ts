import { resolve } from 'node:path';

export function parseOptions(args: string[]) {
  const values = new Map<string, string>();
  const allowed = new Set(['repeat', 'warmup', 'backlog-repeat', 'backlogs', 'url', 'remote-low-load',
    'request-timeout-ms', 'sample-timeout-ms', 'latency-ms', 'output', 'smoke', 'help', 'deployment']);
  for (const arg of args) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match || !allowed.has(match[1]) || values.has(match[1])) throw new Error('invalid or duplicate option');
    values.set(match[1], match[2] ?? 'true');
  }
  for (const flag of ['remote-low-load', 'smoke', 'help']) {
    if (values.has(flag) && values.get(flag) !== 'true') throw new Error(`invalid --${flag}`);
  }
  const remote = values.has('url');
  if (remote !== values.has('remote-low-load')) throw new Error('remote requires --url and --remote-low-load together');
  if (remote && values.has('deployment')) throw new Error('deployment is local only');
  if (remote) {
    const url = new URL(values.get('url')!);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('remote requires a credential-free https origin');
    }
  }
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = values.get(key) ?? String(fallback);
    if (!/^\d+$/.test(raw) || +raw < min || +raw > max) throw new Error(`invalid --${key}`);
    return +raw;
  };
  const smoke = values.has('smoke');
  const repeat = integer('repeat', smoke ? 1 : remote ? 3 : 30, 1, remote ? 30 : 100);
  const warmup = integer('warmup', smoke ? 0 : remote ? 1 : 3, 0, remote ? 2 : 20);
  const backlogRepeat = integer('backlog-repeat', smoke || remote ? 1 : 3, 1, remote ? 1 : 10);
  const backlogs = (values.get('backlogs') ?? (smoke ? '2' : remote ? '3' : '10,50,100')).split(',').map(raw => {
    if (!/^\d+$/.test(raw) || +raw < 1 || +raw > (remote ? 10 : 100)) throw new Error('invalid --backlogs');
    return +raw;
  });
  if (backlogs.length > 5 || new Set(backlogs).size !== backlogs.length) throw new Error('invalid --backlogs');
  if (remote && 3 * (repeat + warmup) + (backlogRepeat + warmup) * backlogs.reduce((a, b) => a + b, 0) > 150) {
    throw new Error('remote workload exceeds 150 synthetic check-ins');
  }
  return { remote, url: remote ? new URL(values.get('url')!).origin : null,
    deployment: values.has('deployment') ? resolve(values.get('deployment')!) : null, smoke, repeat, warmup, backlogRepeat, backlogs,
    requestTimeoutMs: integer('request-timeout-ms', 10_000, 100, 30_000),
    sampleTimeoutMs: integer('sample-timeout-ms', 120_000, 1000, 300_000),
    latencyMs: integer('latency-ms', 0, 0, 1000), help: values.has('help'),
    output: resolve(values.get('output') ?? `.artifacts/fullstack/performance/backend-${Date.now()}.json`),
  };
}

export type HttpEvent = {
  phase: string; route: string; method: string; queuedAtMs: number; startedAtMs: number;
  endedAtMs: number; queueMs: number; artificialDelayMs: number; networkMs: number;
  requestBytes: number; responseBytes: number; status: number | null; sent: boolean; error: string | null; refusalCode: string | null;
};

// only classify errors; sdk messages may contain server bodies or credentials.
export function errorCode(cause: unknown): string {
  if (cause instanceof Error && cause.name === 'TimeoutError') return 'timeout';
  if (cause instanceof TypeError) return 'network_or_artificial_offline';
  if (cause instanceof Error && cause.name === 'AbortError') return 'aborted';
  return 'operation_failed';
}

export class HttpMeter {
  readonly events: HttpEvent[] = [];
  readonly aborter = new AbortController();
  phase = 'setup';
  offline = false;
  private queue: Promise<unknown> = Promise.resolve();
  private attempts = 0;
  private readonly epoch = performance.now();

  constructor(private readonly options: {
    requestTimeoutMs: number; latencyMs: number; maxRequests: number; fetcher?: typeof fetch;
  }) {}

  now() { return performance.now() - this.epoch; }

  // serialize even multipart requests and sdk metadata calls, including response reads.
  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const queuedAtMs = this.now();
    const phase = this.phase;
    const work = async () => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const route = ['/', '/schema', '/probe'].includes(path) || /^\/(?:q|m)\/[a-zA-Z_][a-zA-Z_0-9]*$/.test(path) || /^\/auth\/(?:signup|config)$/.test(path)
        ? path : '/other';
      const event: HttpEvent = { phase, route, method: request.method, queuedAtMs, startedAtMs: this.now(), endedAtMs: 0,
        queueMs: 0, artificialDelayMs: 0, networkMs: 0, requestBytes: 0, responseBytes: 0, status: null, sent: false, error: null, refusalCode: null };
      event.queueMs = event.startedAtMs - queuedAtMs;
      this.events.push(event);
      let networkStart: number | null = null;
      try {
        if (++this.attempts > this.options.maxRequests) { this.aborter.abort(); throw new Error('request budget'); }
        this.aborter.signal.throwIfAborted();
        if (this.offline) throw new TypeError('artificial offline');
        event.requestBytes = request.body ? (await request.clone().arrayBuffer()).byteLength : 0;
        if (this.options.latencyMs) {
          const start = this.now();
          await new Promise(resolve => setTimeout(resolve, this.options.latencyMs));
          event.artificialDelayMs = this.now() - start;
        }
        this.aborter.signal.throwIfAborted();
        const signal = AbortSignal.any([request.signal, this.aborter.signal, AbortSignal.timeout(this.options.requestTimeoutMs)]);
        networkStart = this.now();
        event.sent = true;
        const response = await (this.options.fetcher ?? fetch)(new Request(request, { signal }));
        event.status = response.status;
        const bytes = await response.arrayBuffer();
        event.responseBytes = bytes.byteLength;
        event.networkMs = this.now() - networkStart;
        try {
          const json = JSON.parse(new TextDecoder().decode(bytes));
          const code = (json.denied ?? json.why)?.code;
          if (typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code)) event.refusalCode = code;
        } catch { /* non-json responses have no refusal code */ }
        if (!response.ok || event.refusalCode) {
          // fail fast on refusals and overload; do not let sdk retry loops generate load.
          this.aborter.abort();
          throw new Error('http refusal');
        }
        // buffering counts decoded payload bytes and adds harness overhead; no wire/TLS/header claim.
        return new Response(response.status === 204 || response.status === 304 ? null : bytes,
          { status: response.status, statusText: response.statusText, headers: response.headers });
      } catch (cause) {
        event.error = errorCode(cause);
        throw cause;
      } finally {
        event.endedAtMs = this.now();
        if (!event.networkMs) event.networkMs = networkStart === null ? 0 : event.endedAtMs - networkStart;
      }
    };
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }) as typeof fetch;
}

export function httpSummary(events: HttpEvent[]) {
  const routes: Record<string, { calls: number; sent: number; errors: number; requestBytes: number; responseBytes: number; networkMs: number }> = {};
  for (const event of events) {
    const row = routes[event.route] ??= { calls: 0, sent: 0, errors: 0, requestBytes: 0, responseBytes: 0, networkMs: 0 };
    row.calls++; row.sent += Number(event.sent); row.errors += Number(event.error !== null || (event.status ?? 0) >= 400);
    row.requestBytes += event.requestBytes; row.responseBytes += event.responseBytes; row.networkMs += event.networkMs;
  }
  return { attempts: events.length, sent: events.filter(event => event.sent).length, maxInflight: events.some(event => event.sent) ? 1 : 0,
    networkMs: events.reduce((sum, event) => sum + event.networkMs, 0),
    artificialDelayMs: events.reduce((sum, event) => sum + event.artificialDelayMs, 0),
    queueMs: events.reduce((sum, event) => sum + event.queueMs, 0), routes };
}

export function summarize(samples: {
  kind: string; checkIns: number; warmup: boolean; error: string | null;
  spans: { name: string; durationMs: number }[]; commandToServerAckMs?: number; commandToSecondClientApplyMs?: number;
}[]) {
  const groups: Record<string, Record<string, number[]>> = {};
  for (const sample of samples) {
    if (sample.warmup || sample.error) continue;
    const group = groups[`${sample.kind}:${sample.checkIns}`] ??= {};
    for (const span of sample.spans) (group[span.name] ??= []).push(span.durationMs);
    for (const name of ['commandToServerAckMs', 'commandToSecondClientApplyMs'] as const) {
      if (sample[name] !== undefined) (group[name] ??= []).push(sample[name]!);
    }
  }
  const distribution = (values: number[]) => {
    const sorted = values.toSorted((a, b) => a - b), n = sorted.length;
    return { n, minMs: sorted[0], medianMs: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
      p95Ms: n >= 20 ? sorted[Math.ceil(n * 0.95) - 1] : null, maxMs: sorted[n - 1] };
  };
  return Object.fromEntries(Object.entries(groups).map(([name, group]) =>
    [name, Object.fromEntries(Object.entries(group).map(([span, values]) => [span, distribution(values)]))]));
}
