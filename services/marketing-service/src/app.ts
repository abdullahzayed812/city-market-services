import express, { Express } from "express";
import cors from "cors";
import { authenticate, correlation, errorHandler, IDatabase } from "@city-market/shared/node";
import { ICache } from "./core/interfaces/cache";
import { HealthService } from "./application/services/health.service";
import { HealthController } from "./presentation/controllers/health.controller";
import { createHealthRoutes } from "./presentation/routes/health.routes";
import { notFound } from "./presentation/middlewares/not-found.middleware";
import { databaseProbe, redisProbe } from "./infrastructure/health-probes";

export interface AppDependencies {
  db: Pick<IDatabase, "getPool">;
  cache: ICache;
  healthCheckTimeoutMs?: number;
}

// The service's HTTP surface. P1-03 serves health only; the public, admin and internal
// routes are added by later Phase 01 tasks behind the same middleware chain.
export const createApp = ({ db, cache, healthCheckTimeoutMs = 2000 }: AppDependencies): Express => {
  const app = express();
  app.disable("x-powered-by");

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

  // Everything below requires a user or service token
  app.use(authenticate);
  app.use(notFound);
  app.use(errorHandler);

  return app;
};
