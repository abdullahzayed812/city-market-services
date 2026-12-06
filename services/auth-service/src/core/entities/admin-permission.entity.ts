import { AdminPermission, UserRole } from "@city-market/shared";

/** An active assignment (admin_permissions row with revoked_at NULL). */
export interface AdminPermissionAssignment {
  userId: string;
  permission: AdminPermission;
  /** NULL = granted by the seed. */
  grantedBy: string | null;
  grantedAt: Date;
}

export type AdminPermissionAction = "GRANT" | "REVOKE";

export interface AdminPermissionAuditEntry {
  id: string;
  actorType: "ADMIN" | "SYSTEM";
  actorUserId: string | null;
  targetUserId: string;
  permission: AdminPermission;
  action: AdminPermissionAction;
  reason: string;
  sessionsRevoked: number;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
  createdAt: Date;
}

/** The parts of an account the permission rules look at. */
export interface PermissionTargetUser {
  id: string;
  role: UserRole;
  isActive: boolean;
}

/** Request facts recorded with each change. */
export interface AuditContext {
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
}
