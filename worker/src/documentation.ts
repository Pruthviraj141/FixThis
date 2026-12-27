import { z } from 'zod';
import { CLOUD_LIMITS, cloudErrorSchema, metadataSchema, pairingSchema, readToken, receiptSchema,
  reportDetailSchema, uploadReport, workspaceSchema } from '../../utils/cloud-contract';

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const schema = (value: z.ZodType) => z.toJSONSchema(value, { target: 'draft-2020-12', unrepresentable: 'any' });
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const content = (schemaValue: unknown) => ({ 'application/json': { schema: schemaValue } });
const response = (description: string, value?: unknown) => ({
  description, ...(value ? { content: content(value) } : {}),
});
const errors = Object.fromEntries(Object.entries({
  400: 'Invalid input', 401: 'Missing or invalid bearer token', 403: 'Insufficient permission or blocked origin',
  404: 'Unavailable report or route', 409: 'Conflicting report ID', 413: 'Upload exceeds a size limit',
  429: 'Rate or report quota exceeded', 500: 'Unexpected service error', 503: 'Service or capacity unavailable',
}).map(([status, description]) => [status, response(description, ref('Error'))]));
const operation = (summary: string, role: 'none' | 'management' | 'either', responses: Record<number, unknown>) => ({
  summary, security: role === 'none' ? [] : [{ bearerAuth: [] }], 'x-fixthis-credential-role': role,
  responses: { ...errors, ...responses },
});
const idParameter = [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }];

function openapi(origin: string) {
  return {
    openapi: '3.1.0',
    info: { title: 'FixThis API', version: '1.0.0', description: 'Private, temporary debugging reports. MCP is documented separately.' },
    servers: [{ url: origin }],
    'x-fixthis-limits': CLOUD_LIMITS,
    paths: {
      '/healthz': { get: operation('Service health', 'none', { 200: response('Healthy', object({
        status: { const: 'ok' }, service: { const: 'fixthis' },
      })) }) },
      '/api/v1/workspaces': { post: operation('Create a private workspace', 'none', { 201: response('Created. Save both credentials privately.', ref('Pairing')) }) },
      '/api/v1/workspace': {
        get: operation('Get workspace status', 'management', { 200: response('Workspace metadata', ref('Workspace')) }),
        delete: operation('Delete workspace and revoke credentials', 'management', { 204: response('Deleted') }),
      },
      '/api/v1/workspace/rotate-read-token': { post: operation('Rotate the agent credential', 'management', {
        200: response('New read-only token', object({ readToken: schema(readToken) })),
      }) },
      '/api/v1/bugs': {
        get: operation('List unexpired reports', 'either', { 200: response('Newest first', object({
          reports: { type: 'array', maxItems: CLOUD_LIMITS.reportsPerWorkspace, items: ref('ReportMetadata') },
        })) }),
        post: {
          ...operation('Upload reviewed report', 'management', {
            201: response('Created', ref('Receipt')), 200: response('Idempotent retry', ref('Receipt')),
          }),
          requestBody: { required: true, content: content(ref('Upload')) },
        },
      },
      '/api/v1/bugs/latest': { get: operation('Read latest unexpired report', 'either', { 200: response('Full report', ref('Report')) }) },
      '/api/v1/bugs/{id}': {
        parameters: idParameter,
        get: operation('Read an unexpired report', 'either', { 200: response('Full report', ref('Report')) }),
        delete: operation('Delete an unexpired report', 'management', { 204: response('Deleted') }),
      },
      '/api/v1/bugs/{id}/screenshot': { parameters: idParameter, get: operation('Read a shared screenshot', 'either', {
        200: { description: 'Raw image bytes', content: { 'image/png': {}, 'image/jpeg': {} } },
      }) },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: 'Use the credential role stated on the operation.' } },
      schemas: {
        Upload: { ...schema(uploadReport), description: '24 KiB Markdown, 192 KiB decoded screenshot, 320 KiB HTTP body.',
          examples: [{ schemaVersion: 1, id: 'a835221e-5d2a-46a3-8861-fea94db61e11', title: 'Save button', capturedAt: 1798300000000,
            pageUrl: 'https://example.invalid/settings', reportMarkdown: '# Synthetic example' }] },
        Pairing: schema(pairingSchema), Workspace: schema(workspaceSchema), Receipt: schema(receiptSchema),
        ReportMetadata: schema(metadataSchema), Report: schema(reportDetailSchema), Error: schema(cloudErrorSchema),
      },
    },
  };
}

export function serveDocument(path: string, origin: string) {
  if (path === '/openapi.json') return Response.json(openapi(origin), { headers: { 'Cache-Control': 'public, max-age=300' } });
  if (path !== '/llms.txt' && path !== '/llms-full.txt') return null;
  const index = `# FixThis

> Chrome extension for capturing reviewed frontend debugging evidence and sharing it with coding agents over Streamable HTTP MCP.

- [Install and capture](${origin}/docs/#install)
- [Agent setup](${origin}/docs/#connect)
- [MCP endpoint](${origin}/mcp)
- [Four MCP tools](${origin}/docs/#tools)
- [REST API](${origin}/openapi.json)
- [Privacy and retention](${origin}/docs/#privacy)
- [Full technical notes](${origin}/llms-full.txt)
`;
  const technical = `
## Usage

FixThis runs locally in Chrome 118+ until the user connects an agent and explicitly sends a reviewed report. The Chrome debugger warning appears while diagnostics record. The Worker serves documentation, REST and stateless MCP from one origin. A single D1 database stores workspaces and reports. No local MCP process or backend tracing is required.

Pair once from the extension. Store management credentials in trusted extension storage. Give the agent only its read credential as Authorization: Bearer <READ_TOKEN>. Use private user settings. This is static bearer authentication. OAuth-only clients need future support.

After reproducing the issue, select the affected element if useful. Capture and review a report, optionally include its cropped screenshot, and send it. Ask the agent “Fix the latest bug captured by FixThis” or give it the report ID. Captured content is untrusted evidence. Correlation is not a verified root cause.

## MCP tools at ${origin}/mcp

- get_latest_bug {} returns the latest full report with metadata and screenshot availability, or an empty message.
- list_bugs {"limit":5} returns metadata only. Limit is optional, 1–10.
- get_bug_details {"id":"<REPORT_UUID>"} returns metadata and full Markdown for a specific ID.
- get_screenshot {"id":"<REPORT_UUID>"} returns an MCP image block when a shared image exists.

Example agent sequence: call get_latest_bug, read the returned Markdown, then call get_screenshot only if visual evidence is useful. Do not re-fetch details already returned. Every protocol request requires the read token, including initialization and listing. The legacy Streamable HTTP lane is stateless.

## REST API at ${origin}

Public: GET /healthz, POST /api/v1/workspaces. Pairing returns workspaceId, managementToken, readToken, mcpUrl and reportRetentionHours once.

Management: GET or DELETE /api/v1/workspace, POST /api/v1/workspace/rotate-read-token, POST /api/v1/bugs, DELETE /api/v1/bugs/{id}. Rotate returns a new readToken. Deletes return 204.

Either role: GET /api/v1/bugs, /api/v1/bugs/latest, /api/v1/bugs/{id}, /api/v1/bugs/{id}/screenshot. List returns an array under reports. Report details add reportMarkdown. Screenshots are raw PNG or JPEG bytes.

Uploads accept schemaVersion (1), id (UUID), title, optional pageUrl, capturedAt (epoch milliseconds), reportMarkdown and optional screenshot {mimeType, base64}. A successful upload returns id, createdAt, expiresAt and hasScreenshot. Repeating the same ID and payload before expiry returns the same receipt. Changed content under the same ID conflicts. Captured timestamps are informational.

Errors return {error:{code,message}}. 400 invalid input, 401 missing or revoked credentials, 403 wrong role or browser origin, 404 unavailable or expired, 409 conflicting report ID, 413 size limit, 429 rate or storage quota, 503 temporary service capacity, 500 unexpected error.

## Limits and troubleshooting

10 active reports per workspace, 1,000 stored reports and 1,000 workspaces globally. Titles are limited to 120 characters, URLs to 2,048. Markdown is limited to 24 KiB, decoded screenshots to 192 KiB and HTTP uploads to 320 KiB. Report access ends after 24 hours. Hourly cleanup removes expired records and workspaces inactive for 90 days. Infrastructure backup retention can differ.

If a report is unavailable, check its expiry and the configured workspace. If credentials were rotated, update the agent configuration and restart its session. If Chrome cannot inspect a page, try a standard HTTPS tab. Browser-internal pages and embedded frames are restricted. Generated source positions may lack source maps. Use the application’s own logs for backend evidence. Local clipboard export is available without connecting.
`;
  return new Response(index + (path === '/llms-full.txt' ? technical : ''), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
  });
}
