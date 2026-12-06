import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { createAuthRoutes } from "./presentation/routes/auth.routes";
import { AuthController } from "./presentation/controllers/auth.controller";
import { AuthService } from "./application/services/auth.service";
import { UserRepository } from "./infrastructure/repositories/user.repository";
import { SessionRepository } from "./infrastructure/repositories/session.repository";
import { AdminPermissionRepository } from "./infrastructure/repositories/admin-permission.repository";
import { AdminPermissionService } from "./application/services/admin-permission.service";
import { AdminPermissionController } from "./presentation/controllers/admin-permission.controller";
import { InternalPermissionController, PERMISSION_CHECK_CALLER } from "./presentation/controllers/internal-permission.controller";
import { correlation, errorHandler, Database, Logger } from "@city-market/shared/node";
import { config } from "./config/env";

export const createApp = () => {
  const app = express();

  // auth-service sits behind api-gateway/nginx; trust the first proxy hop so
  // req.ip reflects the real client IP (recorded on each session row).
  app.set("trust proxy", 1);
  // X-Correlation-ID on every response; recorded in permission audit rows
  app.use(correlation);

  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",") : true,
      credentials: true,
    }),
  );
  app.use(express.json());
  app.use(express.urlencoded({ extended: true })); // Add this line for form-urlencoded bodies
  app.use(cookieParser());

  const db = new Database({
    host: config.dbHost,
    port: config.dbPort,
    user: config.dbUser,
    password: config.dbPassword,
    database: config.dbName,
  });

  // Repositories
  const userRepo = new UserRepository(db);
  const sessionRepo = new SessionRepository(db);
  const permissionRepo = new AdminPermissionRepository(db);

  // Services
  const authService = new AuthService(userRepo, sessionRepo, permissionRepo);
  const permissionService = new AdminPermissionService(permissionRepo);

  // Controllers
  const authController = new AuthController(authService);
  const permissionController = new AdminPermissionController(permissionService);

  // Routes
  // The only caller of the internal permission check: exactly the registered client
  // marketing-service-id with scope marketing (both are checked on every request)
  const marketingClient = config.registeredServiceClients.find((c) => c.clientId === PERMISSION_CHECK_CALLER.clientId && c.scope === PERMISSION_CHECK_CALLER.scope);
  if (!marketingClient) {
    throw new Error(`${PERMISSION_CHECK_CALLER.clientId} (scope ${PERMISSION_CHECK_CALLER.scope}) is not a registered service client; set MARKETING_SERVICE_CLIENT_ID=${PERMISSION_CHECK_CALLER.clientId}`);
  }
  app.use(
    "/",
    createAuthRoutes(authController, {
      controller: permissionController,
      verifier: permissionService.verifier,
      internal: {
        controller: new InternalPermissionController(permissionService, config.jwtAccessSecret),
        caller: { clientId: marketingClient.clientId, scope: marketingClient.scope },
      },
    }),
  );

  // Health check
  app.get("/health", (req, res) => {
    res.json({ status: "healthy", service: "auth-service" });
  });

  // Error handler
  app.use(errorHandler);

  return app;
};
