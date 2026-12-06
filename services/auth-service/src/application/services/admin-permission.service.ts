import { randomUUID } from "crypto";
import * as jwt from "jsonwebtoken";
import {
  AdminPermission,
  AppError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UserRole,
  ValidationError,
} from "@city-market/shared";
import { AdminPermissionCheckResult, isAdminPermission, PermissionVerifier } from "@city-market/shared/node";
import { AdminPermissionAssignment, AdminPermissionAuditEntry, AuditContext } from "../../core/entities/admin-permission.entity";
import { IAdminPermissionRepository } from "../../core/interfaces/admin-permission.repository";

export const MAX_REASON_LENGTH = 500;
export const MAX_AUDIT_PAGE = 200;
const USER_ID_RE = /^[A-Za-z0-9-]{1,36}$/;
const SEED_REASON = "seed: initial administrator";
/** Longest access token accepted by the internal check (ours are ~400 bytes). */
export const MAX_FORWARDED_TOKEN_LENGTH = 8192;
// Claims only service tokens carry: a token with any of them is not a user access token
const SERVICE_ONLY_CLAIMS = ["scope", "sub", "aud", "iss", "jti"];

/** Permissions each internal caller may ask about (least privilege; the caller's scope). */
export const PERMISSIONS_CHECKABLE_BY: Record<string, readonly AdminPermission[]> = {
  marketing: Object.values(AdminPermission).filter((p) => p !== AdminPermission.ADMIN_PERMISSIONS_MANAGE),
};

export interface PermissionChange {
  actorUserId: string;
  targetUserId: string;
  permission: unknown;
  reason: unknown;
  context: AuditContext;
}

const requireUserId = (v: unknown): string => {
  if (typeof v !== "string" || !USER_ID_RE.test(v)) throw new ValidationError("invalid_user_id");
  return v;
};

const requirePermissionName = (v: unknown): AdminPermission => {
  // Exact names of the shared enum only: no case folding, no wildcards
  if (!isAdminPermission(v)) throw new ValidationError("invalid_permission");
  return v;
};

const requireReason = (v: unknown): string => {
  if (typeof v !== "string") throw new ValidationError("reason_required");
  const reason = v.trim();
  if (reason.length === 0) throw new ValidationError("reason_required");
  if (reason.length > MAX_REASON_LENGTH) throw new ValidationError("reason_too_long");
  return reason;
};

// Policy (MEM plan P1-02, decision D-4, and the P1-02 task):
// - Only an active ADMIN who holds ADMIN_PERMISSIONS_MANAGE now (checked against auth_db,
//   inside the same transaction as the change) can grant or revoke.
// - Only ADMIN accounts can receive a permission; grants need an active account.
// - Nobody can grant a permission to themselves (no self-escalation). Revoking one's own
//   permission is allowed, except as below.
// - The last active holder of ADMIN_PERMISSIONS_MANAGE can't lose it (no lockout).
// - Revoking ends every session of the target (refresh can't bring the permission back, and
//   requirePermission refuses their current access token at once). Granting ends none:
//   the new permission appears at the target's next login or refresh.
// - Every change writes exactly one audit row in the same transaction.
export class AdminPermissionService {
  constructor(private readonly repo: IAdminPermissionRepository) {}

  /** The verifier requirePermission() uses in this service. */
  readonly verifier: PermissionVerifier = ({ userId, sessionId, permission }) => this.repo.checkAccess(userId, sessionId, permission);

  /**
   * Internal check for another service (POST /internal/admin-permissions/check). The caller
   * is already authenticated as a registered service client. Identity comes ONLY from the
   * forwarded access token, verified here with this service's key (HS256 only, unexpired,
   * user-token shape); the decision comes from auth_db now (session live and owned by that
   * user, active ADMIN in the database, permission held). The token's role/perms claims are
   * not used for the decision. Invalid input → 400/403 (never a 200 verdict).
   */
  async checkForService(callerScope: string, accessToken: unknown, permission: unknown, accessSecret: string): Promise<AdminPermissionCheckResult> {
    const perm = requirePermissionName(permission);
    if (!(PERMISSIONS_CHECKABLE_BY[callerScope] ?? []).includes(perm)) throw new ForbiddenError("permission_not_checkable");
    if (typeof accessToken !== "string" || accessToken.length === 0 || accessToken.length > MAX_FORWARDED_TOKEN_LENGTH) {
      throw new ValidationError("invalid_access_token");
    }

    const invalid: AdminPermissionCheckResult = { decision: "token_invalid", userId: null, sessionId: null, permission: perm };
    let payload: unknown;
    try {
      payload = jwt.verify(accessToken, accessSecret, { algorithms: ["HS256"] });
    } catch {
      return invalid;
    }
    if (!payload || typeof payload !== "object") return invalid;
    const p = payload as Record<string, unknown>;
    if (SERVICE_ONLY_CLAIMS.some((c) => c in p)) return invalid;
    if (typeof p.userId !== "string" || !USER_ID_RE.test(p.userId) || typeof p.role !== "string") return invalid;
    if (typeof p.sessionId !== "string" || !USER_ID_RE.test(p.sessionId)) return invalid;

    const outcome = await this.repo.checkAccess(p.userId, p.sessionId, perm);
    return { decision: outcome, userId: p.userId, sessionId: p.sessionId, permission: perm };
  }

  /** The caller's own current permissions (auth_db, not the token). Any active ADMIN session. */
  async listOwn(userId: string, sessionId: string | undefined): Promise<AdminPermission[]> {
    if (typeof sessionId !== "string" || !sessionId) throw new UnauthorizedError("invalid_permission_claim");
    const outcome = await this.repo.checkAccess(userId, sessionId, null);
    if (outcome !== "ok") throw new UnauthorizedError("session_revoked");
    return this.repo.listActive(userId);
  }

  async listForUser(targetUserId: unknown): Promise<AdminPermissionAssignment[]> {
    return this.repo.listAssignments(requireUserId(targetUserId));
  }

  async listAudit(targetUserId: unknown, limit: unknown): Promise<AdminPermissionAuditEntry[]> {
    let n = 50;
    if (limit !== undefined) {
      n = Number(limit);
      if (typeof limit !== "string" || !/^\d{1,3}$/.test(limit) || n < 1 || n > MAX_AUDIT_PAGE) throw new ValidationError("invalid_limit");
    }
    return this.repo.listAudit(requireUserId(targetUserId), n);
  }

  async grant(change: PermissionChange): Promise<AdminPermissionAssignment> {
    const targetUserId = requireUserId(change.targetUserId);
    const permission = requirePermissionName(change.permission);
    const reason = requireReason(change.reason);
    if (change.actorUserId === targetUserId) throw new ForbiddenError("self_permission_grant_forbidden");

    return this.repo.transaction(async (tx) => {
      const managers = await tx.lockManagers();
      if (!managers.includes(change.actorUserId)) throw new ForbiddenError("insufficient_permissions");

      const target = await tx.findUserForUpdate(targetUserId);
      if (!target) throw new NotFoundError("user_not_found");
      if (target.role !== UserRole.ADMIN) throw new ValidationError("target_not_admin");
      if (!target.isActive) throw new ValidationError("target_inactive");

      const existing = await tx.findAssignmentForUpdate(targetUserId, permission);
      if (existing?.active) throw new AppError(409, "permission_already_granted");

      const assignment = await tx.grant(targetUserId, permission, change.actorUserId);
      await tx.insertAudit({
        id: randomUUID(),
        actorType: "ADMIN",
        actorUserId: change.actorUserId,
        targetUserId,
        permission,
        action: "GRANT",
        reason,
        sessionsRevoked: 0,
        ...change.context,
      });
      return assignment;
    });
  }

  async revoke(change: PermissionChange): Promise<{ permission: AdminPermission; sessionsRevoked: number }> {
    const targetUserId = requireUserId(change.targetUserId);
    const permission = requirePermissionName(change.permission);
    const reason = requireReason(change.reason);

    return this.repo.transaction(async (tx) => {
      const managers = await tx.lockManagers();
      if (!managers.includes(change.actorUserId)) throw new ForbiddenError("insufficient_permissions");

      const target = await tx.findUserForUpdate(targetUserId);
      if (!target) throw new NotFoundError("user_not_found");

      const existing = await tx.findAssignmentForUpdate(targetUserId, permission);
      if (!existing?.active) throw new AppError(409, "permission_not_granted");

      if (permission === AdminPermission.ADMIN_PERMISSIONS_MANAGE && managers.filter((id) => id !== targetUserId).length === 0) {
        throw new AppError(409, "last_permission_manager");
      }

      await tx.revoke(targetUserId, permission, change.actorUserId);
      const sessionsRevoked = await tx.revokeAllSessions(targetUserId, "permissions_revoked");
      await tx.insertAudit({
        id: randomUUID(),
        actorType: "ADMIN",
        actorUserId: change.actorUserId,
        targetUserId,
        permission,
        action: "REVOKE",
        reason,
        sessionsRevoked,
        ...change.context,
      });
      return { permission, sessionsRevoked };
    });
  }

  /**
   * Seed: gives the designated seed ADMIN every permission it has never held. A permission
   * that was granted and later revoked is left revoked, so re-running the seed never undoes
   * an administrator's decision. Idempotent; one SYSTEM audit row per actual grant.
   * Returns the permissions granted now.
   */
  async seedAll(seedAdminId: string): Promise<AdminPermission[]> {
    return this.repo.transaction(async (tx) => {
      await tx.lockManagers();
      const user = await tx.findUserForUpdate(seedAdminId);
      if (!user || user.role !== UserRole.ADMIN || !user.isActive) return [];
      const granted: AdminPermission[] = [];
      for (const permission of Object.values(AdminPermission)) {
        if (await tx.findAssignmentForUpdate(seedAdminId, permission)) continue;
        await tx.grant(seedAdminId, permission, null);
        await tx.insertAudit({
          id: randomUUID(),
          actorType: "SYSTEM",
          actorUserId: null,
          targetUserId: seedAdminId,
          permission,
          action: "GRANT",
          reason: SEED_REASON,
          sessionsRevoked: 0,
          ip: null,
          userAgent: null,
          correlationId: null,
        });
        granted.push(permission);
      }
      return granted;
    });
  }
}
