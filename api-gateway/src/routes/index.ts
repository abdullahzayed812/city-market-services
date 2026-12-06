import { Router } from "express";
import { config } from "../config/env";
import { setupProxy } from "../middlewares/proxy.middleware";
import { blockPathPrefixes } from "../middlewares/internal-block.middleware";

export const createRoutes = (): Router => {
  const router = Router();

  // auth-service /internal/* (cross-service permission check) is service-to-service only.
  // Lenient decoding here so every existing public auth path is proxied exactly as before.
  router.use("/auth", blockPathPrefixes(["/internal"], { refuseUndecodable: false }), setupProxy("/auth", config.authServiceUrl));
  router.use("/users", setupProxy("/users", config.userServiceUrl));
  router.use("/admin", setupProxy("/admin", config.adminServiceUrl));
  router.use("/orders", setupProxy("/orders", config.orderServiceUrl));
  router.use("/catalog", setupProxy("/catalog", config.catalogServiceUrl));
  router.use("/vendors", setupProxy("/vendors", config.vendorServiceUrl));
  router.use("/delivery", setupProxy("/delivery", config.deliveryServiceUrl));
  router.use("/notification", setupProxy("", config.notificationsServiceUrl));
  router.use("/ratings", setupProxy("", config.ratingServiceUrl));
  router.use("/media", setupProxy("/media", config.mediaServiceUrl, "/media"));
  // marketing-service (MEM). /internal/* is service-to-service only: refused here as in nginx,
  // and the service also requires a scoped service token there.
  router.use("/marketing", blockPathPrefixes(["/internal"]), setupProxy("/marketing", config.marketingServiceUrl));

  return router;
};
