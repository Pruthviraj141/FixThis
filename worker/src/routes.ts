import { z } from 'zod';
import { CLOUD_LIMITS, DAY } from '../../utils/cloud-contract';
import { authenticate, type Role } from './auth';
import { ApiError, failure, imageBytes, invalid, json, noStore, readUpload, unavailable } from './contracts';
import { createWorkspace, deleteReport, deleteWorkspace, getScreenshot, listReports,
  reportDetails, rotate, saveReport, touch, workspaceStatus } from './database';
import { serveMcp } from './mcp';

async function rate(limiter: RateLimit | undefined, key: string) {
  let allowed: boolean;
  try {
    if (!limiter) throw new Error('Rate limiter is unavailable');
    allowed = (await limiter.limit({ key })).success;
  } catch {
    throw new ApiError(503, 'LIMITER_UNAVAILABLE', 'Request protection is temporarily unavailable.', 60);
  }
  if (!allowed) throw new ApiError(429, 'RATE_LIMIT', 'Too many requests. Wait a minute and try again.', 60);
}

function requireRole(role: Role, expected: Role) {
  if (role !== expected) throw new ApiError(403, 'FORBIDDEN', `This operation requires the ${expected} credential.`);
}

function permittedOrigin(origin: string | null, service: string, mcp: boolean) {
  return !origin || origin === service || (!mcp && /^chrome-extension:\/\/[a-p]{32}$/.test(origin));
}

function protectedResponse(response: Response, origin: string | null, preflight = false) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(noStore)) headers.set(key, value);
  // The Worker validates exact browser origins before invoking the MCP transport.
  headers.delete('Access-Control-Allow-Origin');
  headers.delete('Access-Control-Allow-Credentials');
  headers.append('Vary', 'Origin');
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    if (preflight) {
      headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, Mcp-Method, Mcp-Name');
      headers.set('Access-Control-Max-Age', '600');
    }
  }
  return new Response(response.body, { status: response.status, headers });
}

export async function routes(request: Request, env: Env, ctx: ExecutionContext, url: URL) {
  const { pathname, origin: service } = url;
  const mcp = pathname === '/mcp';
  const origin = request.headers.get('Origin');
  const allowed = permittedOrigin(origin, service, mcp);
  const { method } = request;
  try {
    if (!allowed) throw new ApiError(403, 'ORIGIN_DENIED', 'The browser origin is unavailable for this route.');
    if (url.search) throw invalid('Query parameters are unsupported. Send credentials in the Authorization header.');
    const collection = '/api/v1/bugs';
    const workspace = '/api/v1/workspace';
    const match = /^\/api\/v1\/bugs\/([^/]+)(\/screenshot)?$/.exec(pathname);
    const latest = pathname === collection + '/latest';
    const pairing = pathname === '/api/v1/workspaces';
    const rotation = pathname === workspace + '/rotate-read-token';
    if (!mcp && !pairing && !rotation && pathname !== workspace && pathname !== collection && !match) throw unavailable();
    if (method === 'OPTIONS') return protectedResponse(new Response(null, { status: 204 }), origin, true);
    const methods = mcp ? ['GET', 'POST', 'DELETE'] : pairing || rotation ? ['POST'] :
      pathname === workspace ? ['GET', 'DELETE'] : pathname === collection ? ['GET', 'POST'] :
      latest || match?.[2] ? ['GET'] : ['GET', 'DELETE'];
    if (!methods.includes(method)) {
      const response = failure(new ApiError(405, 'METHOD_NOT_ALLOWED', 'This method is unavailable for the requested route.'));
      response.headers.set('Allow', methods.join(', '));
      return protectedResponse(response, origin);
    }
    const address = request.headers.get('CF-Connecting-IP') ??
      (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.protocol === 'http:' ? 'local-development' : null);
    if (!address) throw new ApiError(503, 'LIMITER_UNAVAILABLE', 'Request protection is temporarily unavailable.', 60);
    await rate(env.PREAUTH_LIMIT, address);
    const now = Date.now();
    if (pairing) {
      if (env.PAIRING_ENABLED !== 'true') throw new ApiError(503, 'PAIRING_DISABLED', 'New workspace pairing is temporarily disabled.');
      await rate(env.PAIRING_LIMIT, address);
      return protectedResponse(json({ ...await createWorkspace(env.DB, now), mcpUrl: service + '/mcp' }, 201), origin);
    }
    const principal = await authenticate(request, env.DB, now);
    if (!principal) throw new ApiError(401, 'UNAUTHORIZED', 'Supply a valid FixThis bearer credential.');
    const id = principal.workspaceId;
    await rate(env.WORKSPACE_LIMIT, id);
    let response: Response;
    if (mcp) {
      requireRole(principal.role, 'read');
      response = await serveMcp(request, env.DB, id, env, ctx);
    } else if (pathname === workspace || rotation || method !== 'GET') {
      requireRole(principal.role, 'management');
      if (pathname === workspace && method === 'GET') response = json(await workspaceStatus(env.DB, id, now));
      else if (rotation) response = json(await rotate(env.DB, id));
      else if (pathname === workspace) {
        await deleteWorkspace(env.DB, id);
        return protectedResponse(new Response(null, { status: 204 }), origin);
      } else if (pathname === collection) {
        await rate(env.UPLOAD_LIMIT, id);
        const report = await readUpload(request);
        const saved = await saveReport(env.DB, id, report, Date.now());
        response = json(saved.receipt, saved.status);
      } else {
        const bugId = z.uuid().safeParse(match?.[1]);
        if (!bugId.success) throw invalid('Use a valid report UUID.');
        await deleteReport(env.DB, id, bugId.data, now);
        response = new Response(null, { status: 204 });
      }
    } else if (pathname === collection) response = json({ reports: await listReports(env.DB, id, now) });
    else if (latest) {
      const report = await reportDetails(env.DB, id, now);
      if (!report) throw unavailable();
      response = json(report);
    } else {
      const bugId = z.uuid().safeParse(match?.[1]);
      if (!bugId.success) throw invalid('Use a valid report UUID.');
      if (match?.[2]) {
        const screenshot = await getScreenshot(env.DB, id, bugId.data, now);
        if (!screenshot) throw unavailable();
        response = new Response(imageBytes(screenshot), {
          headers: { 'Content-Type': screenshot.mimeType, 'Content-Disposition': 'inline', 'Content-Security-Policy': "default-src 'none'; sandbox" },
        });
      } else {
        const report = await reportDetails(env.DB, id, now, bugId.data);
        if (!report) throw unavailable();
        response = json(report);
      }
    }
    if (response.ok && principal.lastActiveAt <= now - DAY) ctx.waitUntil(touch(env.DB, id, now).catch(() => {}));
    return protectedResponse(response, origin);
  } catch (error) {
    return protectedResponse(failure(error), allowed ? origin : null);
  }
}
