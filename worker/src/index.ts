import publicConfig from '../../utils/cloud-config.json';
import { cleanup } from './cleanup';
import { failure, json, unavailable } from './contracts';
import { serveDocument } from './documentation';
import { routes } from './routes';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET') return json({ status: 'ok', service: 'fixthis' });
    if (url.pathname === '/api' || url.pathname.startsWith('/api/') ||
        url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) return routes(request, env, ctx, url);
    if (request.method === 'GET' || request.method === 'HEAD') {
      const document = serveDocument(url.pathname, publicConfig.origin || url.origin);
      if (document) return request.method === 'HEAD'
        ? new Response(null, { status: document.status, headers: document.headers }) : document;
      return env.ASSETS.fetch(request);
    }
    return failure(unavailable());
  },
  async scheduled(_controller, env) {
    await cleanup(env.DB, Date.now());
  },
} satisfies ExportedHandler<Env>;
