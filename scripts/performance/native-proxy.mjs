import { serve } from 'bun';

// isolated benchmark setup only; never expose this listener beyond loopback.
let uploadsEnabled = false;
const held = new Set(['/m/uploadRecord', '/m/beginUpload', '/m/uploadPart', '/m/finishUpload']);
const server = serve({
  hostname: '127.0.0.1', port: 4490, idleTimeout: 255,
  async fetch(request) {
    const source = new URL(request.url);
    if (source.pathname === '/__benchmark/enable-uploads') {
      if (request.method !== 'POST' || request.headers.has('origin')) return new Response(null, { status: 403 });
      uploadsEnabled = true;
      return Response.json({ uploadsEnabled });
    }
    if (source.pathname === '/__benchmark/status') return Response.json({ uploadsEnabled });
    if (!uploadsEnabled && held.has(source.pathname)) {
      return Response.json({ denied: { code: 'E_BENCHMARK_SETUP', message: 'Synthetic account setup holds uploads.' } }, { status: 403 });
    }
    source.hostname = '127.0.0.1'; source.port = '4493';
    try {
      return await fetch(new Request(source, request), { signal: request.signal });
    } catch { return new Response(null, { status: 502 }); }
  },
});
console.log(JSON.stringify({ url: server.url.href, upstream: 'http://127.0.0.1:4493', uploadsEnabled,
  purpose: 'fresh synthetic account signup without initial uploads; enable after empty-stream attestation' }));
