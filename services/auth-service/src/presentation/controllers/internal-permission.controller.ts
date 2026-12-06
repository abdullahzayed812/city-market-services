import { Response, NextFunction } from "express";
import { ApiResponse } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { AdminPermissionService } from "../../application/services/admin-permission.service";

/** The one client allowed to call the internal permission check: exact id AND scope. */
export const PERMISSION_CHECK_CALLER = Object.freeze({ clientId: "marketing-service-id", scope: "marketing" });

// POST /internal/admin-permissions/check  (service callers only; see auth.routes.ts)
// Body {accessToken, permission}. The body is never logged: it carries a user's token.
export class InternalPermissionController {
  constructor(
    private readonly service: AdminPermissionService,
    private readonly accessSecret: string,
  ) {}

  check = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await this.service.checkForService(req.service!.scope, req.body?.accessToken, req.body?.permission, this.accessSecret);
      res.set("Cache-Control", "no-store");
      res.json(ApiResponse.success(result));
    } catch (err) {
      next(err);
    }
  };
}
