import { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { AdminPermission, AppError, UserRole } from "@city-market/shared";
import { IDatabase, PermissionCheckOutcome } from "@city-market/shared/node";
import { SessionRevokedReason } from "../../core/entities/session.entity";
import {
  AdminPermissionAssignment,
  AdminPermissionAuditEntry,
  PermissionTargetUser,
} from "../../core/entities/admin-permission.entity";
import { AdminPermissionTx, IAdminPermissionRepository } from "../../core/interfaces/admin-permission.repository";

// MySQL lock wait timeout / deadlock: another permission change won the race.
// (ORDER BY on an ENUM column sorts by declaration order, so lists cast to CHAR to sort by name.)
const CONFLICT_ERRNOS = new Set([1205, 1213]);

const toAssignment = (r: RowDataPacket): AdminPermissionAssignment => ({
  userId: r.user_id,
  permission: r.permission as AdminPermission,
  grantedBy: r.granted_by ?? null,
  grantedAt: r.granted_at,
});

const toAudit = (r: RowDataPacket): AdminPermissionAuditEntry => ({
  id: r.id,
  actorType: r.actor_type,
  actorUserId: r.actor_user_id ?? null,
  targetUserId: r.target_user_id,
  permission: r.permission as AdminPermission,
  action: r.action,
  reason: r.reason,
  sessionsRevoked: Number(r.sessions_revoked),
  ip: r.ip ?? null,
  userAgent: r.user_agent ?? null,
  correlationId: r.correlation_id ?? null,
  createdAt: r.created_at,
});

class MySqlAdminPermissionTx implements AdminPermissionTx {
  constructor(private readonly conn: PoolConnection) {}

  async lockManagers(): Promise<string[]> {
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT ap.user_id, ap.revoked_at IS NULL AS active, u.role, u.is_active
         FROM admin_permissions ap JOIN users u ON u.id = ap.user_id
        WHERE ap.permission = 'ADMIN_PERMISSIONS_MANAGE'
        ORDER BY ap.user_id
          FOR UPDATE`,
    );
    return rows.filter((r) => Number(r.active) === 1 && r.role === UserRole.ADMIN && Boolean(r.is_active)).map((r) => r.user_id);
  }

  async findUserForUpdate(userId: string): Promise<PermissionTargetUser | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT id, role, is_active FROM users WHERE id = ? FOR UPDATE`, [userId]);
    return rows[0] ? { id: rows[0].id, role: rows[0].role as UserRole, isActive: Boolean(rows[0].is_active) } : null;
  }

  async findAssignmentForUpdate(userId: string, permission: AdminPermission): Promise<{ active: boolean } | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT revoked_at IS NULL AS active FROM admin_permissions WHERE user_id = ? AND permission = ? FOR UPDATE`,
      [userId, permission],
    );
    return rows[0] ? { active: Number(rows[0].active) === 1 } : null;
  }

  async grant(userId: string, permission: AdminPermission, grantedBy: string | null): Promise<AdminPermissionAssignment> {
    await this.conn.query(
      `INSERT INTO admin_permissions (user_id, permission, granted_by, granted_at) VALUES (?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE granted_by = ?, granted_at = NOW(), revoked_by = NULL, revoked_at = NULL`,
      [userId, permission, grantedBy, grantedBy],
    );
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT user_id, permission, granted_by, granted_at FROM admin_permissions WHERE user_id = ? AND permission = ?`,
      [userId, permission],
    );
    return toAssignment(rows[0]);
  }

  async revoke(userId: string, permission: AdminPermission, revokedBy: string): Promise<void> {
    await this.conn.query(
      `UPDATE admin_permissions SET revoked_by = ?, revoked_at = NOW() WHERE user_id = ? AND permission = ? AND revoked_at IS NULL`,
      [revokedBy, userId, permission],
    );
  }

  async revokeAllSessions(userId: string, reason: SessionRevokedReason): Promise<number> {
    const [res] = await this.conn.query<ResultSetHeader>(
      `UPDATE sessions SET revoked = TRUE, revoked_reason = ?, revoked_at = NOW() WHERE user_id = ? AND revoked = FALSE`,
      [reason, userId],
    );
    return res.affectedRows;
  }

  async insertAudit(e: Omit<AdminPermissionAuditEntry, "createdAt">): Promise<void> {
    await this.conn.query(
      `INSERT INTO admin_permission_audit
         (id, actor_type, actor_user_id, target_user_id, permission, action, reason, sessions_revoked, ip, user_agent, correlation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [e.id, e.actorType, e.actorUserId, e.targetUserId, e.permission, e.action, e.reason, e.sessionsRevoked, e.ip, e.userAgent, e.correlationId],
    );
  }
}

export class AdminPermissionRepository implements IAdminPermissionRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  async transaction<T>(fn: (tx: AdminPermissionTx) => Promise<T>): Promise<T> {
    const conn = await this.db.getPool().getConnection();
    try {
      await conn.beginTransaction();
      try {
        const result = await fn(new MySqlAdminPermissionTx(conn));
        await conn.commit();
        return result;
      } catch (err: any) {
        await conn.rollback().catch(() => {});
        if (CONFLICT_ERRNOS.has(err?.errno)) throw new AppError(409, "concurrent_modification");
        throw err;
      }
    } finally {
      conn.release();
    }
  }

  async listActive(userId: string): Promise<AdminPermission[]> {
    const [rows] = await this.db
      .getPool()
      .query<RowDataPacket[]>(`SELECT permission FROM admin_permissions WHERE user_id = ? AND revoked_at IS NULL ORDER BY CAST(permission AS CHAR)`, [userId]);
    return rows.map((r) => r.permission as AdminPermission);
  }

  async listAssignments(userId: string): Promise<AdminPermissionAssignment[]> {
    const [rows] = await this.db
      .getPool()
      .query<RowDataPacket[]>(
        `SELECT user_id, permission, granted_by, granted_at FROM admin_permissions WHERE user_id = ? AND revoked_at IS NULL ORDER BY CAST(permission AS CHAR)`,
        [userId],
      );
    return rows.map(toAssignment);
  }

  async listAudit(targetUserId: string, limit: number): Promise<AdminPermissionAuditEntry[]> {
    const [rows] = await this.db
      .getPool()
      .query<RowDataPacket[]>(`SELECT * FROM admin_permission_audit WHERE target_user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [
        targetUserId,
        limit,
      ]);
    return rows.map(toAudit);
  }

  async checkAccess(userId: string, sessionId: string, permission: AdminPermission | null): Promise<PermissionCheckOutcome> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(
      `SELECT s.revoked, s.expires_at > NOW() AS live, u.role, u.is_active,
              EXISTS (SELECT 1 FROM admin_permissions ap
                       WHERE ap.user_id = u.id AND ap.permission = ? AND ap.revoked_at IS NULL) AS has_perm
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.user_id = ?`,
      [permission ?? "", sessionId, userId],
    );
    const r = rows[0];
    if (!r || Boolean(r.revoked) || Number(r.live) !== 1 || !Boolean(r.is_active) || r.role !== UserRole.ADMIN) return "session_invalid";
    if (permission !== null && Number(r.has_perm) !== 1) return "permission_missing";
    return "ok";
  }
}
