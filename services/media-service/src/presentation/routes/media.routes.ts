import { Router } from "express";
import { MediaController } from "../controllers/media.controller";
import { UserRole } from "@city-market/shared";
import { authorize } from "@city-market/shared/node";
import { uploadMemory } from "../middlewares/upload.middleware";
import { ForbiddenError } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { NextFunction, Response } from "express";

// Admins and services (catalog / vendor-service remove replaced images). Anyone else: 403.
const adminOrService = (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  if (req.authType === "service" && req.service) return next();
  if (req.user?.role === UserRole.ADMIN) return next();
  next(new ForbiddenError("insufficient_permissions"));
};

export const createMediaRoutes = (controller: MediaController): Router => {
  const router = Router();

  // POST /media/upload  — multipart/form-data: file, folder, entityId
  router.post(
    "/media/upload",
    // COURIER / DELIVERY_MANAGER: their signup-documents folder only (checked in the controller)
    authorize(UserRole.VENDOR, UserRole.ADMIN, UserRole.COURIER, UserRole.DELIVERY_MANAGER),
    uploadMemory.single("file"),
    controller.upload,
  );

  // POST /media/upload-from-url  — body: { imageUrl, folder, entityId } — admin only (bulk import)
  router.post(
    "/media/upload-from-url",
    authorize(UserRole.ADMIN),
    controller.uploadFromUrl,
  );

  // DELETE /media/file  — body: { key: string }. Admins and services only: no app deletes
  // through it, and a merchant could otherwise delete any public object (other stores' images,
  // category icons, global product images).
  router.delete(
    "/media/file",
    adminOrService,
    controller.deleteFile,
  );

  // DELETE /media/folder  — body: { folder, entityId }
  router.delete(
    "/media/folder",
    authorize(UserRole.ADMIN),
    controller.deleteFolder,
  );

  return router;
};
