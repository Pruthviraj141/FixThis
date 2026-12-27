import { CLOUD_LIMITS, DAY } from '../../utils/cloud-contract';

export async function cleanup(db: D1Database, now: number) {
  for (let i = 0; i < 4; i++) {
    const results = await db.batch([
      db.prepare('DELETE FROM reports WHERE rowid IN (SELECT rowid FROM reports WHERE expires_at <= ? ORDER BY expires_at LIMIT 100)')
        .bind(now),
      db.prepare('DELETE FROM workspaces WHERE id IN (SELECT id FROM workspaces WHERE last_active_at <= ? ORDER BY last_active_at LIMIT 50)')
        .bind(now - CLOUD_LIMITS.inactivityDays * DAY),
    ]);
    if ((results[0]?.meta.changes ?? 0) < 100 && (results[1]?.meta.changes ?? 0) < 50) break;
  }
}
