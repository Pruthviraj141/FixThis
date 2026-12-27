import { CLOUD_LIMITS, DAY, managementToken, readToken } from '../../utils/cloud-contract';

export type Role = 'management' | 'read';
export type Principal = { workspaceId: string; role: Role; lastActiveAt: number };

export function parseToken(header: string | null) {
  const token = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
  if (managementToken.safeParse(token).success) return { token: token!, role: 'management' as const };
  if (readToken.safeParse(token).success) return { token: token!, role: 'read' as const };
  return null;
}

export function newToken(role: Role) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return (role === 'management' ? 'fxt_w_' : 'fxt_r_') +
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hash(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function authenticate(request: Request, db: D1Database, now: number): Promise<Principal | null> {
  const credential = parseToken(request.headers.get('Authorization'));
  if (!credential) return null;
  const sql = credential.role === 'management'
    ? 'SELECT id, last_active_at AS lastActiveAt FROM workspaces WHERE admin_token_hash = ? AND last_active_at > ?'
    : 'SELECT id, last_active_at AS lastActiveAt FROM workspaces WHERE read_token_hash = ? AND last_active_at > ?';
  const row = await db.prepare(sql).bind(await hash(credential.token), now - CLOUD_LIMITS.inactivityDays * DAY)
    .first<{ id: string; lastActiveAt: number }>();
  return row ? { workspaceId: row.id, role: credential.role, lastActiveAt: row.lastActiveAt } : null;
}
