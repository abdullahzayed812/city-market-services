import { AdminPermission } from "@city-market/shared";
import { PermissionCheckOutcome } from "@city-market/shared/node";
import { SessionRevokedReason } from "../entities/session.entity";
import {
  AdminPermissionAssignment,
  AdminPermissionAuditEntry,
  PermissionTargetUser,
} from "../entities/admin-permission.entity";

/**
 * Operations inside one database transaction. Every grant/revoke runs entirely in one: the
 * permission row, the audit row and (on revoke) the session revocation commit together or
 * not at all.
 */
export interface AdminPermissionTx {
  /**
   * Locks every ADMIN_PERMISSIONS_MANAGE row (a mutex that serializes all permission changes,
   * so two changes can't both pass the "last manager" check) and returns the users that can
   * act as managers now: active grant, active ADMIN account.
   */
  lockManagers(): Promise<string[]>;
  findUserForUpdate(userId: string): Promise<PermissionTargetUser | null>;
  /** null = never granted; active=false = granted once and revoked since. */
  findAssignmentForUpdate(userId: string, permission: AdminPermission): Promise<{ active: boolean } | null>;
  /** Insert, or re-activate a revoked row. */
  grant(userId: string, permission: AdminPermission, grantedBy: string | null): Promise<AdminPermissionAssignment>;
  revoke(userId: string, permission: AdminPermission, revokedBy: string): Promise<void>;
  /** Revokes every live session of the user; returns how many. */
  revokeAllSessions(userId: string, reason: SessionRevokedReason): Promise<number>;
  insertAudit(entry: Omit<AdminPermissionAuditEntry, "createdAt">): Promise<void>;
}

export interface IAdminPermissionRepository {
  /** Runs fn in a transaction; commits when it resolves, rolls back when it throws. */
  transaction<T>(fn: (tx: AdminPermissionTx) => Promise<T>): Promise<T>;
  /** Active permissions of a user, sorted by name. */
  listActive(userId: string): Promise<AdminPermission[]>;
  listAssignments(userId: string): Promise<AdminPermissionAssignment[]>;
  listAudit(targetUserId: string, limit: number): Promise<AdminPermissionAuditEntry[]>;
  /**
   * Authoritative check behind requirePermission: the session exists, belongs to userId, is
   * not revoked or expired, the user is an active ADMIN, and (when given) holds permission.
   */
  checkAccess(userId: string, sessionId: string, permission: AdminPermission | null): Promise<PermissionCheckOutcome>;
}
