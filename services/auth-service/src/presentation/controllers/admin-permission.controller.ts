import { Response, NextFunction } from "express";
import { AdminPermission, ApiResponse } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { AdminPermissionService } from "../../application/services/admin-permission.service";
import { AuditContext } from "../../core/entities/admin-permission.entity";

const CORRELATION_RE = /^[A-Za-z0-9._:-]{1,64}$/;

// What the audit row records about the request. Client-supplied values are bounded and
// filtered; tokens, cookies and bodies are never recorded.
const auditContext = (req: AuthenticatedRequest, res: Response): AuditContext => {
  const correlation = String(res.getHeader("X-Correlation-ID") ?? req.get("x-correlation-id") ?? "");
  const ua = req.get("user-agent");
  return {
    ip: req.ip ? req.ip.slice(0, 45) : null,
    userAgent: ua ? ua.slice(0, 512) : null,
    correlationId: CORRELATION_RE.test(correlation) ? correlation : null,
  };
};

// The actor is always the verified token's user (requirePermission ran first); roles,
// permissions or actor ids in the body, query or headers are never read.
export class AdminPermissionController {
  constructor(private readonly service: AdminPermissionService) {}

  me = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const permissions = await this.service.listOwn(req.user!.userId, req.user!.sessionId);
      res.json(ApiResponse.success({ userId: req.user!.userId, permissions, available: Object.values(AdminPermission) }));
    } catch (err) {
      next(err);
    }
  };

  list = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const assignments = await this.service.listForUser(req.params.id);
      res.json(ApiResponse.success({ userId: req.params.id, permissions: assignments }));
    } catch (err) {
      next(err);
    }
  };

  audit = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      res.json(ApiResponse.success(await this.service.listAudit(req.params.id, req.query.limit)));
    } catch (err) {
      next(err);
    }
  };

  grant = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const assignment = await this.service.grant({
        actorUserId: req.user!.userId,
        targetUserId: req.params.id,
        permission: req.body?.permission,
        reason: req.body?.reason,
        context: auditContext(req, res),
      });
      res.status(201).json(ApiResponse.success(assignment, "permission_granted"));
    } catch (err) {
      next(err);
    }
  };

  revoke = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await this.service.revoke({
        actorUserId: req.user!.userId,
        targetUserId: req.params.id,
        permission: req.params.permission,
        reason: req.body?.reason,
        context: auditContext(req, res),
      });
      res.json(ApiResponse.success(result, "permission_revoked"));
    } catch (err) {
      next(err);
    }
  };
}
