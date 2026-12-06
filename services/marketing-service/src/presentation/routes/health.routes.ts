import { Router } from "express";
import { HealthController } from "../controllers/health.controller";

// Mounted before authenticate: orchestrators and nginx probe these without a token
export const createHealthRoutes = (controller: HealthController): Router => {
  const router = Router();
  router.get("/health/live", controller.live);
  router.get("/health/ready", controller.ready);
  // Same contract as /health/ready (other services expose GET /health)
  router.get("/health", controller.ready);
  return router;
};
