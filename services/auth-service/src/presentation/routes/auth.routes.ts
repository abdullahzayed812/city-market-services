import { Router } from "express";
import { AuthController } from "../controllers/auth.controller";
import { AdminPermission, ForbiddenError, UnauthorizedError, UserRole } from "@city-market/shared";
import { ADMIN_PERMISSION_CHECK_PATH, authenticate, AuthenticatedRequest, PermissionVerifier, requirePermission } from "@city-market/shared/node";
import { adminOrServices, requireServiceClient } from "../middlewares/admin-access";
import { AdminPermissionController } from "../controllers/admin-permission.controller";
import { InternalPermissionController } from "../controllers/internal-permission.controller";

export interface PermissionRoutes {
  controller: AdminPermissionController;
  verifier: PermissionVerifier;
  /** POST /internal/admin-permissions/check: the marketing-service client only. */
  internal: { controller: InternalPermissionController; caller: { clientId: string; scope: string } };
}

// A user token with role ADMIN (service tokens refused). The handler then checks the session
// against auth_db.
const adminUserOnly = (req: AuthenticatedRequest, _res: unknown, next: (err?: unknown) => void) => {
  if (req.authType !== "user" || !req.user || req.service) {
    return next(req.authType === "service" ? new ForbiddenError("insufficient_permissions") : new UnauthorizedError("unauthorized"));
  }
  if (req.user.role !== UserRole.ADMIN) return next(new ForbiddenError("insufficient_permissions"));
  next();
};

export const createAuthRoutes = (controller: AuthController, permissions: PermissionRoutes): Router => {
  const router = Router();

  // Public, but a service token (admin-service) may also register privileged roles.
  // A missing / stale token is ignored here: it just means a public signup.
  router.post("/register", (req, res, next) => (req.headers.authorization ? authenticate(req as any, res, () => next()) : next()), controller.register);
  router.post("/login", controller.login);
  router.post("/refresh", controller.refresh);
  router.post("/validate", controller.validate);
  router.post("/logout", authenticate, controller.logout);
  router.post("/logout-all", authenticate, controller.logoutAll);
  router.get("/sessions", authenticate, controller.sessions);
  // Account directory: ADMIN users, or the named internal services (see admin-access.ts)
  router.get("/users", authenticate, adminOrServices("admin", "notification"), controller.getUsers);
  router.get("/users/count", authenticate, adminOrServices("admin"), controller.getUsersCount);
  router.get("/users/:id", authenticate, adminOrServices("admin", "delivery"), controller.getUserById);
  router.patch("/users/:id/status", authenticate, adminOrServices("admin"), controller.updateUserStatus);
  router.post("/oauth/token", controller.issueServiceToken); // New route for service tokens

  // Admin permissions (MEM P1-02). Managing them needs ADMIN_PERMISSIONS_MANAGE, checked
  // against auth_db on every request (requirePermission + verifier).
  const manage = requirePermission(AdminPermission.ADMIN_PERMISSIONS_MANAGE, permissions.verifier);
  const pc = permissions.controller;
  router.get("/admin/permissions/me", authenticate, adminUserOnly, pc.me);
  router.get("/admin/users/:id/permissions", authenticate, manage, pc.list);
  router.get("/admin/users/:id/permissions/audit", authenticate, manage, pc.audit);
  router.post("/admin/users/:id/permissions", authenticate, manage, pc.grant);
  router.delete("/admin/users/:id/permissions/:permission", authenticate, manage, pc.revoke);

  // Cross-service permission check (MEM P1-06 prerequisite). Internal only: nginx and the
  // api-gateway refuse /api/v1/auth/internal/*; here, only the exact registered client.
  router.post(ADMIN_PERMISSION_CHECK_PATH, authenticate, requireServiceClient(permissions.internal.caller), permissions.internal.controller.check);

  return router;
};
