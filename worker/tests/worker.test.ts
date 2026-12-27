import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { authenticate, hash, newToken, parseToken } from '../src/auth';
import { createWorkspace, deleteWorkspace, listReports, reportDetails, rotate, saveReport } from '../src/database';
import { imageBytes, readUpload } from '../src/contracts';
import { CLOUD_LIMITS, DAY, type UploadReport } from '../../utils/cloud-contract';

const now = 1_800_000_000_000;
let sqlite: DatabaseSync;
let d1: Parameters<typeof createWorkspace>[0];

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  sqlite.exec(readFileSync(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  d1 = {
    prepare(sql: string) {
      const query = sqlite.prepare(sql);
      return { bind(...params: Parameters<typeof query.run>) {
        return {
          run: async () => ({ meta: { changes: Number(query.run(...params).changes) } }),
          first: async () => query.get(...params) ?? null,
          all: async () => ({ results: query.all(...params) }),
        };
      } };
    },
  } as unknown as typeof d1;
});
afterEach(() => sqlite.close());

const synthetic = (overrides: Partial<UploadReport> = {}): UploadReport => ({
  schemaVersion: 1, id: crypto.randomUUID(), title: 'Sample', capturedAt: now - 100,
  reportMarkdown: '# Sample report', ...overrides,
});
const bearer = (token: string) => new Request('https://example.invalid/api/', { headers: { Authorization: 'Bearer ' + token } });

it('uses independent credentials, stores only SHA-256 hashes and invalidates a rotated read token', async () => {
  const workspace = await createWorkspace(d1, now);
  expect(parseToken('Bearer ' + workspace.managementToken)?.role).toBe('management');
  expect(parseToken('Bearer ' + workspace.readToken)?.role).toBe('read');
  expect(parseToken('Bearer ' + newToken('read') + '=')).toBeNull();
  expect(await hash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const row = sqlite.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspace.workspaceId);
  expect(row?.read_token_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(row?.admin_token_hash).not.toBe(row?.read_token_hash);
  expect(await authenticate(bearer(workspace.readToken), d1, now)).toMatchObject({ role: 'read' });
  const rotated = await rotate(d1, workspace.workspaceId);
  expect(await authenticate(bearer(workspace.readToken), d1, now)).toBeNull();
  expect(await authenticate(bearer(rotated.readToken), d1, now)).toMatchObject({ role: 'read' });
  expect(await authenticate(bearer(workspace.managementToken), d1, now)).toMatchObject({ role: 'management' });
});

it('bounds streamed bytes and validates and redacts upload documents', async () => {
  const upload = (body: object) => new Request('https://example.invalid/api/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const report = await readUpload(upload(synthetic({ pageUrl: 'https://name:pw@example.invalid/?token=hidden',
    reportMarkdown: '## Evidence\nAuthorization: Bearer shortsecret\npassword="private"' })));
  expect(report.reportMarkdown).toBe('## Evidence\n[redacted]\n[redacted]');
  expect(report.pageUrl).toBe('https://example.invalid/');
  await expect(readUpload(upload(synthetic({ reportMarkdown: 'é'.repeat(13_000) })))).rejects.toMatchObject({ status: 413 });
  await expect(readUpload(upload({ ...synthetic(), raw: 'x'.repeat(CLOUD_LIMITS.bodyBytes) }))).rejects.toMatchObject({ status: 413 });
  await expect(readUpload(upload({ ...synthetic(), workspaceId: crypto.randomUUID() }))).rejects.toMatchObject({ status: 400 });
  expect(() => imageBytes({ mimeType: 'image/png', base64: btoa('<svg />') })).toThrow('declared PNG or JPEG');
});

it('scopes reports by workspace, excludes expiry and makes retries idempotent', async () => {
  const first = await createWorkspace(d1, now);
  const second = await createWorkspace(d1, now);
  const report = synthetic();
  const saved = await saveReport(d1, first.workspaceId, report, now);
  expect(saved.status).toBe(201);
  expect(await saveReport(d1, first.workspaceId, report, now + 50)).toEqual({ ...saved, status: 200 });
  await expect(saveReport(d1, first.workspaceId, { ...report, title: 'Changed' }, now + 50)).rejects.toMatchObject({ status: 409 });
  expect(await reportDetails(d1, second.workspaceId, now, report.id)).toBeNull();
  expect(await reportDetails(d1, first.workspaceId, now + DAY, report.id)).toBeNull();
  expect(await listReports(d1, first.workspaceId, now + DAY)).toEqual([]);
  expect(await authenticate(bearer(first.managementToken), d1, now + DAY * 90)).toBeNull();
  await deleteWorkspace(d1, first.workspaceId);
  expect(sqlite.prepare('SELECT COUNT(*) AS count FROM reports').get()?.count).toBe(0);
});

it('keeps the workspace quota and counts expired records toward global storage capacity', async () => {
  const workspace = await createWorkspace(d1, now);
  for (let i = 0; i < CLOUD_LIMITS.reportsPerWorkspace; i++) await saveReport(d1, workspace.workspaceId, synthetic(), now);
  await expect(saveReport(d1, workspace.workspaceId, synthetic(), now)).rejects.toMatchObject({ status: 429 });
  const insert = sqlite.prepare(`INSERT INTO reports (workspace_id,id,title,captured_at,created_at,expires_at,schema_version,report_markdown,content_hash)
    VALUES (?,?,'fixture',0,0,0,1,'fixture','hash')`);
  for (let i = CLOUD_LIMITS.reportsPerWorkspace; i < CLOUD_LIMITS.reportsGlobal; i++) insert.run(workspace.workspaceId, String(i));
  await expect(saveReport(d1, workspace.workspaceId, synthetic(), now + DAY)).rejects.toMatchObject({ status: 429 });
});
