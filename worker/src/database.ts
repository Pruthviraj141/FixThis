import { CLOUD_LIMITS, DAY, type Metadata, type UploadReport } from '../../utils/cloud-contract';
import { hash, newToken } from './auth';
import { ApiError, unavailable } from './contracts';

const metadata = 'id, title, page_url AS pageUrl, captured_at AS capturedAt, created_at AS createdAt, expires_at AS expiresAt, schema_version AS schemaVersion, screenshot_mime IS NOT NULL AS hasScreenshot';
type Row = Omit<Metadata, 'hasScreenshot'> & { hasScreenshot: number };
const asMetadata = <T extends Row>(row: T) => ({ ...row, hasScreenshot: Boolean(row.hasScreenshot) });

export async function createWorkspace(db: D1Database, now: number) {
  const workspaceId = crypto.randomUUID();
  const managementToken = newToken('management');
  const readToken = newToken('read');
  const result = await db.prepare(`INSERT INTO workspaces (id, admin_token_hash, read_token_hash, created_at, last_active_at)
    SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM workspaces) < ?`)
    .bind(workspaceId, await hash(managementToken), await hash(readToken), now, now, CLOUD_LIMITS.workspaces).run();
  if (!result.meta.changes) throw new ApiError(503, 'CAPACITY', 'Workspace capacity has been reached. Try again later.', 3600);
  return { workspaceId, managementToken, readToken, reportRetentionHours: CLOUD_LIMITS.retentionHours };
}

export async function touch(db: D1Database, id: string, now: number) {
  await db.prepare('UPDATE workspaces SET last_active_at = ? WHERE id = ? AND last_active_at <= ?')
    .bind(now, id, now - DAY).run();
}

export async function workspaceStatus(db: D1Database, id: string, now: number) {
  const row = await db.prepare(`SELECT id AS workspaceId, created_at AS createdAt, last_active_at AS lastActiveAt,
    (SELECT COUNT(*) FROM reports WHERE workspace_id = workspaces.id AND expires_at > ?) AS reportCount
    FROM workspaces WHERE id = ?`).bind(now, id).first();
  if (!row) throw unavailable();
  return { ...row, limits: CLOUD_LIMITS };
}

export async function rotate(db: D1Database, id: string) {
  const readToken = newToken('read');
  const result = await db.prepare('UPDATE workspaces SET read_token_hash = ? WHERE id = ?')
    .bind(await hash(readToken), id).run();
  if (!result.meta.changes) throw unavailable();
  return { readToken };
}

export async function saveReport(db: D1Database, workspace: string, report: UploadReport, now: number) {
  const digest = await hash(JSON.stringify(report));
  const expiresAt = now + CLOUD_LIMITS.retentionHours * 3_600_000;
  const result = await db.prepare(`INSERT INTO reports (
    workspace_id, id, title, page_url, captured_at, created_at, expires_at, schema_version,
    report_markdown, content_hash, screenshot_mime, screenshot_base64
  ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND last_active_at > ?)
    AND (SELECT COUNT(*) FROM reports WHERE workspace_id = ? AND expires_at > ?) < ?
    AND (SELECT COUNT(*) FROM reports) < ?
    ON CONFLICT (workspace_id, id) DO NOTHING`)
    .bind(workspace, report.id, report.title, report.pageUrl ?? null, report.capturedAt, now, expiresAt,
      report.schemaVersion, report.reportMarkdown, digest, report.screenshot?.mimeType ?? null,
      report.screenshot?.base64 ?? null, workspace, now - CLOUD_LIMITS.inactivityDays * DAY,
      workspace, now, CLOUD_LIMITS.reportsPerWorkspace, CLOUD_LIMITS.reportsGlobal).run();
  if (result.meta.changes) return { status: 201, receipt: {
    id: report.id, createdAt: now, expiresAt, hasScreenshot: Boolean(report.screenshot),
  } };
  const existing = await db.prepare(`SELECT created_at AS createdAt, expires_at AS expiresAt,
    content_hash AS digest, screenshot_mime IS NOT NULL AS hasScreenshot FROM reports
    WHERE workspace_id = ? AND id = ? AND expires_at > ?`)
    .bind(workspace, report.id, now).first<{ createdAt: number; expiresAt: number; digest: string; hasScreenshot: number }>();
  if (existing) {
    if (existing.digest !== digest) throw new ApiError(409, 'REPORT_CONFLICT', 'Capture a new report before sending changed content.');
    return { status: 200, receipt: { id: report.id, createdAt: existing.createdAt, expiresAt: existing.expiresAt,
      hasScreenshot: Boolean(existing.hasScreenshot) } };
  }
  // The primary key also covers expired rows until cleanup. Never extend an expired report.
  const reserved = await db.prepare('SELECT 1 AS reserved FROM reports WHERE workspace_id = ? AND id = ? AND expires_at <= ?')
    .bind(workspace, report.id, now).first();
  if (reserved) throw unavailable();
  throw new ApiError(429, 'REPORT_QUOTA', 'Report storage is full. Delete an uploaded report or try again later.', 3600);
}

export async function listReports(db: D1Database, workspace: string, now: number, limit = CLOUD_LIMITS.reportsPerWorkspace) {
  const result = await db.prepare(`SELECT ${metadata} FROM reports WHERE workspace_id = ? AND expires_at > ?
    ORDER BY created_at DESC, id DESC LIMIT ?`).bind(workspace, now, limit).all<Row>();
  return result.results.map(asMetadata);
}

export async function reportDetails(db: D1Database, workspace: string, now: number, id?: string) {
  const sql = `SELECT ${metadata}, report_markdown AS reportMarkdown FROM reports
    WHERE workspace_id = ? AND expires_at > ?`;
  const stmt = id
    ? db.prepare(sql + ' AND id = ?').bind(workspace, now, id)
    : db.prepare(sql + ' ORDER BY created_at DESC, id DESC LIMIT 1').bind(workspace, now);
  const row = await stmt.first<Row & { reportMarkdown: string }>();
  return row ? asMetadata(row) : null;
}

export function getScreenshot(db: D1Database, workspace: string, id: string, now: number) {
  return db.prepare(`SELECT screenshot_mime AS mimeType, screenshot_base64 AS base64 FROM reports
    WHERE workspace_id = ? AND id = ? AND expires_at > ? AND screenshot_mime IS NOT NULL`)
    .bind(workspace, id, now).first<NonNullable<UploadReport['screenshot']>>();
}

export async function deleteReport(db: D1Database, workspace: string, id: string, now: number) {
  const result = await db.prepare('DELETE FROM reports WHERE workspace_id = ? AND id = ? AND expires_at > ?')
    .bind(workspace, id, now).run();
  if (!result.meta.changes) throw unavailable();
}

export async function deleteWorkspace(db: D1Database, id: string) {
  const result = await db.prepare('DELETE FROM workspaces WHERE id = ?').bind(id).run();
  if (!result.meta.changes) throw unavailable();
}
