import { NextFunction, Response } from "express";
import { AppError, ApiResponse, AppExperienceKey, ForbiddenError, parseAppExperienceKey } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { AppAvailabilityService } from "../../application/services/app-availability.service";

/**
 * The one app key each internal caller may ask about (MEM P1-08.2). Scopes are fixed per
 * service client in auth-service: order-service checks CUSTOMER (new orders), delivery-service
 * checks FREE_COURIER (freelance claims). Every other pairing is refused.
 */
export const AVAILABILITY_KEY_BY_SCOPE: Readonly<Record<string, AppExperienceKey>> = Object.freeze({
  order: AppExperienceKey.CUSTOMER,
  delivery: AppExperienceKey.FREE_COURIER,
});

// GET /internal/app-availability/:appKey. Behind the internal router's guard (service token,
// scope order|delivery). appKey must be one of the five gated keys exactly (else 404), and
// the one this caller's scope maps to (else 403). No query parameter is read: platform and
// version never take part.
export class AppAvailabilityController {
  constructor(private readonly service: AppAvailabilityService) {}

  get = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const appKey = parseAppExperienceKey(req.params.appKey);
      if (!appKey) throw new AppError(404, "unknown_app_key");
      const scope = req.authType === "service" ? req.service?.scope : undefined;
      const allowed = typeof scope === "string" && Object.prototype.hasOwnProperty.call(AVAILABILITY_KEY_BY_SCOPE, scope) ? AVAILABILITY_KEY_BY_SCOPE[scope] : null;
      if (allowed !== appKey) throw new ForbiddenError("insufficient_permissions");
      const data = await this.service.get(appKey);
      res.set("Cache-Control", "no-store");
      res.status(200).json(ApiResponse.success(data));
    } catch (err) {
      next(err);
    }
  };
}
