import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const origin = new URL(process.argv[2] ?? 'http://127.0.0.1:48913').origin;
assert.ok(origin.startsWith('https://') || origin.startsWith('http://127.0.0.1:'));
const api = '/api/v1';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=';
const report = {
  schemaVersion: 1, id: crypto.randomUUID(), title: 'Synthetic FixThis check',
  pageUrl: 'https://example.invalid/app?token=private', capturedAt: Date.now(),
  reportMarkdown: '# Synthetic report\n\nExpected: Save finishes.\n\nObserved: HTTP 403.',
  screenshot: { mimeType: 'image/png', base64: image },
};
const workspaces = [];

async function call(path, status, { method = 'GET', token, body } = {}) {
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (body) headers.set('Content-Type', 'application/json');
  const response = await fetch(origin + path, { method, headers, body: body ? JSON.stringify(body) : undefined,
    redirect: 'error', signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

async function pair() {
  const workspace = await (await call(api + '/workspaces', 201, { method: 'POST' })).json();
  workspaces.push(workspace.managementToken);
  assert.equal(workspace.mcpUrl, origin + '/mcp');
  return workspace;
}

async function mcp(token, mode, operation) {
  const client = new Client({ name: 'fixthis-smoke', version: '1.0.0' }, { versionNegotiation: { mode } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(25_000) },
    }));
    await operation(client);
  } finally { await client.close(); }
}

try {
  assert.deepEqual(await (await call('/healthz', 200)).json(), { status: 'ok', service: 'fixthis' });
  const first = await pair();
  const second = await pair();
  const upload = { method: 'POST', token: first.managementToken, body: report };
  const receipt = await (await call(api + '/bugs', 201, upload)).json();
  assert.equal(receipt.hasScreenshot, true);
  assert.deepEqual(await (await call(api + '/bugs', 200, upload)).json(), receipt);
  const latest = await (await call(api + '/bugs/latest', 200, { token: first.readToken })).json();
  assert.equal(latest.id, report.id);
  assert.equal(latest.pageUrl, 'https://example.invalid/app');
  assert.equal('screenshot' in latest, false);
  const screenshot = await call(api + '/bugs/' + report.id + '/screenshot', 200, { token: first.readToken });
  assert.equal(screenshot.headers.get('Content-Type'), 'image/png');
  assert.equal(Buffer.from(await screenshot.arrayBuffer()).toString('base64'), image);

  await mcp(first.readToken, { pin: '2026-07-28' }, async (client) => {
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['get_bug_details', 'get_latest_bug', 'get_screenshot', 'list_bugs']);
    assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
    const result = await client.callTool({ name: 'get_latest_bug', arguments: {} });
    assert.ok(result.content[0]?.text.includes(report.id));
    const details = await client.callTool({ name: 'get_bug_details', arguments: { id: report.id } });
    assert.ok(details.content[0]?.text.includes(report.reportMarkdown.split('\n')[0]));
    assert.ok(!details.content.some((item) => item.type === 'image'));
    const screenshotResult = await client.callTool({ name: 'get_screenshot', arguments: { id: report.id } });
    assert.deepEqual(screenshotResult.content, [{ type: 'image', mimeType: 'image/png', data: image }]);
  });
  await mcp(first.readToken, 'legacy', async (client) => {
    const result = await client.callTool({ name: 'get_latest_bug', arguments: {} });
    assert.ok(result.content[0]?.text.includes(report.id));
  });
  await mcp(second.readToken, 'legacy', async (client) => {
    assert.equal((await client.callTool({ name: 'get_bug_details', arguments: { id: report.id } })).isError, true);
  });
  await call(api + '/bugs/' + report.id, 404, { token: second.readToken });
  await call(api + '/bugs', 403, { ...upload, token: first.readToken });
  await call(api + '/bugs/' + report.id, 403, { method: 'DELETE', token: first.readToken });
  await call(api + '/workspace/rotate-read-token', 403, { method: 'POST', token: first.readToken });
  await call(api + '/workspace', 403, { method: 'DELETE', token: first.readToken });
  await call('/mcp', 401);
  await call('/mcp', 403, { token: first.managementToken });
  const rotation = await (await call(api + '/workspace/rotate-read-token', 200, {
    method: 'POST', token: first.managementToken,
  })).json();
  await call(api + '/bugs/latest', 401, { token: first.readToken });
  await call(api + '/bugs/latest', 200, { token: rotation.readToken });
  for (const path of ['/', '/docs/', '/llms.txt', '/llms-full.txt', '/openapi.json']) {
    const doc = await call(path, 200);
    if (path === '/openapi.json') assert.equal((await doc.json()).servers[0].url, origin);
    else assert.ok((await doc.text()).includes('FixThis'));
  }
} finally {
  let cleanupFailed = false;
  for (const token of workspaces) {
    try { await call(api + '/workspace', 204, { method: 'DELETE', token }); }
    catch { cleanupFailed = true; }
  }
  if (cleanupFailed) throw new Error('A synthetic workspace could not be cleaned up.');
}
console.log('REST upload and immediate reads, modern and legacy MCP, screenshot, isolation, rotation, cleanup and documentation passed.');
