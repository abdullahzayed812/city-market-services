import express from "express";
import cors from "cors";
import { createAdminRoutes } from "./presentation/routes/admin.routes";
import { AdminController } from "./presentation/controllers/admin.controller";
import { AdminService } from "./application/services/admin.service";
import { ServiceClient } from "./infrastructure/http/service-client";
import { authenticate, rabbitMQBus } from "@city-market/shared/node";
import { adminChangePublisher } from "./presentation/middlewares/admin-change-publisher";
import { errorHandler } from "./presentation/middlewares/error-handler";
import { config } from "./config/env";

export const createApp = () => {
  const app = express();

  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",") : true,
      credentials: true,
    }),
  );
  app.use(express.json());

  const serviceClient = new ServiceClient(
    config.orderServiceUrl,
    config.vendorServiceUrl,
    config.deliveryServiceUrl,
    config.userServiceUrl,
    config.authServiceUrl,
    config.catalogServiceUrl,
    config.ratingServiceUrl,
  );

  const adminService = new AdminService(serviceClient);
  const adminController = new AdminController(adminService);

  // Liveness probe: static, no data, so it stays ahead of the global authenticate (behind it,
  // it answered 401 and container health checks could never pass)
  app.get("/health", (req, res) => {
    res.json({ status: "healthy", service: "admin-service" });
  });

  app.use(authenticate);
  app.use(adminChangePublisher((event) => rabbitMQBus.publish(event)));

  app.use("/", createAdminRoutes(adminController));

  app.use(errorHandler);

  return app;
};
