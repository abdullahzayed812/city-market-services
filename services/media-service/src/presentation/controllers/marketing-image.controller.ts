import { Response, NextFunction } from "express";
import { ApiResponse, ForbiddenError, isMarketingImagePurpose, ValidationError } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { MarketingImageService } from "../../application/services/marketing-image.service";

// The service-side operations (sign, promote, delete) belong to marketing-service alone: a
// service token with scope "marketing". Other services' tokens are refused.
const assertMarketingService = (req: AuthenticatedRequest) => {
  if (req.authType !== "service" || !req.service || req.service.scope !== "marketing") throw new ForbiddenError("insufficient_permissions");
};

export class MarketingImageController {
  constructor(private readonly service: MarketingImageService) {}

  rules = (_req: AuthenticatedRequest, res: Response) => {
    res.json(ApiResponse.success(this.service.getRules()));
  };

  // Admin: multipart file + purpose → public object
  uploadPublic = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.file) throw new ValidationError("no_file_provided");
      const purpose = req.body?.purpose;
      if (!isMarketingImagePurpose(purpose)) throw new ValidationError("invalid_image_purpose");
      const result = await this.service.uploadPublic(req.file.buffer, req.file.mimetype, purpose);
      res.status(201).json(ApiResponse.success(result, "media_uploaded"));
    } catch (error) {
      next(error);
    }
  };

  // Merchant: multipart file → private object owned by the uploader
  uploadPrivate = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.user) throw new ForbiddenError("insufficient_permissions");
      if (!req.file) throw new ValidationError("no_file_provided");
      const result = await this.service.uploadPrivate(req.file.buffer, req.file.mimetype, req.user.userId);
      res.status(201).json(ApiResponse.success(result, "media_uploaded"));
    } catch (error) {
      next(error);
    }
  };

  statPrivate = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      assertMarketingService(req);
      res.json(ApiResponse.success(await this.service.statPrivate(req.body?.key)));
    } catch (error) {
      next(error);
    }
  };

  signedUrls = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      assertMarketingService(req);
      const keys = req.body?.keys;
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > 100) throw new ValidationError("keys_required");
      res.json(ApiResponse.success(await this.service.signedUrls(keys)));
    } catch (error) {
      next(error);
    }
  };

  promote = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      assertMarketingService(req);
      res.status(201).json(ApiResponse.success(await this.service.promote(req.body?.key), "media_uploaded"));
    } catch (error) {
      next(error);
    }
  };

  remove = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      assertMarketingService(req);
      const key = req.body?.key;
      if (typeof key === "string" && key.startsWith("offer-images/")) await this.service.deletePrivate(key);
      else await this.service.deletePublic(key);
      res.json(ApiResponse.success(null, "media_deleted"));
    } catch (error) {
      next(error);
    }
  };
}
