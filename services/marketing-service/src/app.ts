import express, { Express } from "express";
import cors from "cors";
import { authenticate, correlation, errorHandler, IDatabase, PermissionVerifier } from "@city-market/shared/node";
import { ICache } from "./core/interfaces/cache";
import { HealthService } from "./application/services/health.service";
import { HealthController } from "./presentation/controllers/health.controller";
import { createHealthRoutes } from "./presentation/routes/health.routes";
import { notFound } from "./presentation/middlewares/not-found.middleware";
import { createAdminRoutes, createInternalRoutes, createPublicRoutes, ExtraRoutes } from "./presentation/routes/route-categories";
import { databaseProbe, redisProbe } from "./infrastructure/health-probes";
import { IAppExperienceConfigRepository } from "./core/interfaces/app-experience-config.repository";
import { IAppExperienceRuleRepository } from "./core/interfaces/app-experience-rule.repository";
import { AppExperienceConfigRepository } from "./infrastructure/repositories/app-experience-config.repository";
import { AppExperienceRuleRepository } from "./infrastructure/repositories/app-experience-rule.repository";
import { PublicAppConfigService } from "./application/services/public-app-config.service";
import { PublicAppConfigController } from "./presentation/controllers/public-app-config.controller";
import { PublicRateLimitOptions } from "./presentation/middlewares/public-rate-limit.middleware";

export interface AppDependencies {
  db: Pick<IDatabase, "getPool">;
  cache: ICache;
  healthCheckTimeoutMs?: number;
  /** Per-IP limit on /public/* (default 300 requests per minute). */
  publicRateLimit?: Omit<PublicRateLimitOptions, "clock">;
  /**
   * Admin permission checks through auth-service (server.ts passes the real one). Without it
   * every permission-gated request fails closed (503).
   */
  permissionVerifier?: PermissionVerifier;
  /** Tests only: a fake clock (epoch ms) and repositories. Defaults: Date.now and MySQL. */
  clock?: () => number;
  repositories?: { configs: IAppExperienceConfigRepository; rules: IAppExperienceRuleRepository };
  /** Tests and test fixtures only: handlers behind each category's guard. Never set in server.ts. */
  extraRoutes?: ExtraRoutes;
}

// The service's HTTP surface: health, then the three route categories, each with its own
// guard (see route-categories.ts). /public serves the app config (P1-05); the admin and
// internal endpoints are added by later Phase 01 tasks.
export const DEFAULT_PUBLIC_RATE_LIMIT = { max: 300, windowMs: 60_000 };

const unconfiguredVerifier: PermissionVerifier = async () => {
  throw new Error("permission verifier not configured");
};

export const createApp = ({
  db,
  cache,
  healthCheckTimeoutMs = 2000,
  publicRateLimit = DEFAULT_PUBLIC_RATE_LIMIT,
  clock = Date.now,
  repositories,
  permissionVerifier = unconfiguredVerifier,
  extraRoutes = {},
}: AppDependencies): Express => {
  const app = express();
  app.disable("x-powered-by");
  // The public endpoint sets its own ETag over the resolved payload (see the controller)
  app.set("etag", false);
  // req.ip = the client address that the edge (nginx / the dev api-gateway, on a private
  // network) puts in X-Forwarded-For. Hops on public addresses are never trusted, so a caller
  // can't choose its own rate-limit key. The service is not published outside Docker.
  app.set("trust proxy", "loopback, linklocal, uniquelocal");

  app.use(correlation);
  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",") : true,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  const health = new HealthService([databaseProbe(db), redisProbe(cache)], healthCheckTimeoutMs);
  app.use(createHealthRoutes(new HealthController(health)));

  // Express matches mount paths case-insensitively, so /INTERNAL/... hits the internal
  // router and its guard too. The routers run in this order and never fall through to each
  // other: each one ends in its own 404.
  const repos = repositories ?? { configs: new AppExperienceConfigRepository(db), rules: new AppExperienceRuleRepository(db) };
  const appConfig = new PublicAppConfigController(new PublicAppConfigService({ ...repos, cache, clock }));
  app.use("/public", createPublicRoutes({ appConfig, rateLimit: { ...publicRateLimit, clock } }, extraRoutes.public));
  app.use("/admin", createAdminRoutes(permissionVerifier, extraRoutes.admin));
  app.use("/internal", createInternalRoutes(permissionVerifier, extraRoutes.internal));

  // Everything below requires a user or service token
  app.use(authenticate);
  app.use(notFound);
  app.use(errorHandler);

  return app;
};
