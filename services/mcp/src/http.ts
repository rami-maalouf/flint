import type { IncomingMessage, ServerResponse } from 'node:http';
import { toNodeHandler, type FetchLikeMcpHandler } from '@modelcontextprotocol/node';

const browserForms = new Set(['/mcp/sign-in', '/mcp/consent', '/mcp/connections']);
const MAX_FORM_BYTES = 16_384;

export function httpHandler(app: FetchLikeMcpHandler) {
  const form = toNodeHandler(app, { maxRequestBodySize: MAX_FORM_BYTES });
  const other = toNodeHandler(app);
  return (request: IncomingMessage, response: ServerResponse) => {
    const target = request.url ?? '/';
    if (!target.startsWith('/')) {
      response.writeHead(400).end();
      return;
    }
    const pathname = new URL('http://localhost' + target).pathname;
    const handler = browserForms.has(pathname) ? form : other;
    return handler(request, response);
  };
}
