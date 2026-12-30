import { Router } from "express";
import { MARKETING_IMAGE_MAX_BYTES, UserRole } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { ForbiddenError } from "@city-market/shared";
import { Response, NextFunction } from "express";
import { MarketingImageController } from "../controllers/marketing-image.controller";
import { submissionImageUpload } from "../middlewares/upload.middleware";
import { userRateLimit } from "../middlewares/user-rate-limit.middleware";

// A person's token with exactly this role. The shared authorize() would also let every
// service token through; uploads must carry a person's identity.
const userWithRole = (role: UserRole) => (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  if (req.authType !== "user" || req.user?.role !== role) return next(new ForbiddenError("insufficient_permissions"));
  next();
};

export interface MarketingImageRouteOptions {
  uploadLimit: number;
  uploadWindowMs: number;
}

export const createMarketingImageRoutes = (controller: MarketingImageController, options: MarketingImageRouteOptions): Router => {
  const router = Router();
  const upload = submissionImageUpload(MARKETING_IMAGE_MAX_BYTES);
  const limit = userRateLimit(options.uploadLimit, options.uploadWindowMs);

  // Size / aspect rules per purpose (shown next to the pickers in the admin and vendor apps)
  router.get("/media/marketing-images/rules", controller.rules);
  // Admin: ad, campaign and announcement images (public, served from the CDN)
  router.post("/media/marketing-images", userWithRole(UserRole.ADMIN), limit, upload, controller.uploadPublic);
  // Merchant: offer images (private until an admin approves the offer)
  router.post("/media/offer-images", userWithRole(UserRole.VENDOR), limit, upload, controller.uploadPrivate);

  // marketing-service only (checked in the controller)
  router.post("/media/marketing/private/stat", controller.statPrivate);
  router.post("/media/marketing/private/signed-urls", controller.signedUrls);
  router.post("/media/marketing/private/promote", controller.promote);
  router.delete("/media/marketing/object", controller.remove);

  return router;
};
