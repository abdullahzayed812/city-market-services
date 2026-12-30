import express, { Express, NextFunction, Request, Response } from "express";
import { AppError } from "@city-market/shared";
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
import { IAppExperienceAdminRepository } from "./core/interfaces/app-experience-admin.repository";
import { AppExperienceAdminRepository } from "./infrastructure/repositories/app-experience-admin.repository";
import { AppExperienceAdminService } from "./application/services/app-experience-admin.service";
import { AppExperienceAdminController } from "./presentation/controllers/app-experience-admin.controller";
import { EventBus } from "./infrastructure/messaging/marketing-event.publisher";
import { IEventOutboxRepository } from "./core/interfaces/event-outbox.repository";
import { EventOutboxRepository } from "./infrastructure/repositories/event-outbox.repository";
import { EventDispatcher, OutboxRelay } from "./application/services/event-relay.service";
import { IAppAvailabilityRepository } from "./core/interfaces/app-availability.repository";
import { AppAvailabilityRepository } from "./infrastructure/repositories/app-availability.repository";
import { AppAvailabilityService } from "./application/services/app-availability.service";
import { AppAvailabilityController } from "./presentation/controllers/app-availability.controller";
import { MarketingServices } from "./application/services/marketing-services";
import { CustomerMarketingController, InternalOffersController, MarketingAdminController, MerchantMarketingController } from "./presentation/controllers/marketing.controller";
import { createCustomerRoutes, createMerchantRoutes } from "./presentation/routes/route-categories";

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
  repositories?: {
    configs: IAppExperienceConfigRepository;
    rules: IAppExperienceRuleRepository;
    admin?: IAppExperienceAdminRepository;
    outbox?: IEventOutboxRepository;
    /** P1-08.2 internal availability reads. */
    availability?: IAppAvailabilityRepository;
  };
  /**
   * Publishes the App Experience events of committed admin writes (P1-07; server.ts passes
   * the outbox relay). Default: an outbox relay over `events`, without its retry loop.
   */
  dispatcher?: EventDispatcher;
  /** RabbitMQ bus for the default dispatcher. Without both, events stay in the outbox. */
  events?: EventBus;
  /** After every committed admin write (server.ts: the scheduler re-plans). */
  onAdminWrite?: (appKey: string) => void;
  /** Tests only: delay of the second snapshot delete after an admin write (default 1000 ms). */
  secondInvalidationDelayMs?: number;
  /** Tests and test fixtures only: handlers behind each category's guard. Never set in server.ts. */
  extraRoutes?: ExtraRoutes;
  /**
   * Phase 2 marketing platform (campaigns, ads, offers, homepage). server.ts builds it with
   * createMarketingServices (the dispatcher passed there should be this app's dispatcher).
   * Without it the /admin/marketing, /merchant, /customer and /internal/offers routes don't exist.
   */
  marketing?: MarketingServices;
  /** Per-user limit on POST /customer/events (default 120 per minute per IP). */
  customerEventsRateLimit?: Omit<PublicRateLimitOptions, "clock">;
}

// The service's HTTP surface: health, then the three route categories, each with its own
// guard (see route-categories.ts). /public serves the app config (P1-05), /admin the App
// Experience admin API (P1-06), /internal the new-work availability check (P1-08.2).
export const DEFAULT_PUBLIC_RATE_LIMIT = { max: 300, windowMs: 60_000 };

// express.json() failures are client errors, not 500s: malformed JSON → 400, too large → 413
const bodyParserErrors = (err: any, _req: Request, _res: Response, next: NextFunction) => {
  if (err?.type === "entity.parse.failed") return next(new AppError(400, "invalid_json"));
  if (err?.type === "entity.too.large") return next(new AppError(413, "payload_too_large"));
  next(err);
};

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
  events,
  dispatcher,
  onAdminWrite,
  secondInvalidationDelayMs,
  extraRoutes = {},
  marketing,
  customerEventsRateLimit = { max: 120, windowMs: 60_000 },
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
      // MEM P1-18: cross-origin web apps (vendor./delivery. dashboards) read these two on the
      // public app config: ETag (cache identity) and Retry-After (429/503 backoff). Nothing else is
      // exposed; origins, credentials and allowed request headers are unchanged (the X-App-* request
      // headers are already accepted: cors() reflects Access-Control-Request-Headers).
      exposedHeaders: ["ETag", "Retry-After"],
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  const health = new HealthService([databaseProbe(db), redisProbe(cache)], healthCheckTimeoutMs);
  app.use(createHealthRoutes(new HealthController(health)));

  // Express matches mount paths case-insensitively, so /INTERNAL/... hits the internal
  // router and its guard too. The routers run in this order and never fall through to each
  // other: each one ends in its own 404.
  const repos: NonNullable<AppDependencies["repositories"]> = repositories ?? {
    configs: new AppExperienceConfigRepository(db),
    rules: new AppExperienceRuleRepository(db),
  };
  const appConfig = new PublicAppConfigController(new PublicAppConfigService({ ...repos, cache, clock }));
  app.use("/public", createPublicRoutes({ appConfig, rateLimit: { ...publicRateLimit, clock } }, extraRoutes.public));
  const adminService = new AppExperienceAdminService({
    repo: repos.admin ?? new AppExperienceAdminRepository(db),
    liveRules: repos.rules,
    cache,
    dispatcher: dispatcher ?? new OutboxRelay({ outbox: repos.outbox ?? new EventOutboxRepository(db), bus: events, clock }),
    onCommitted: onAdminWrite,
    clock,
    secondInvalidationDelayMs,
  });
  app.use(
    "/admin",
    createAdminRoutes(permissionVerifier, new AppExperienceAdminController(adminService), extraRoutes.admin, marketing ? new MarketingAdminController(marketing) : undefined),
  );
  if (marketing) {
    app.use("/merchant", createMerchantRoutes(new MerchantMarketingController(marketing)));
    app.use("/customer", createCustomerRoutes(new CustomerMarketingController(marketing), { ...customerEventsRateLimit, clock }));
  }
  const availability = new AppAvailabilityController(
    new AppAvailabilityService({ repo: repos.availability ?? new AppAvailabilityRepository(db), clock }),
  );
  app.use("/internal", createInternalRoutes(permissionVerifier, extraRoutes.internal, availability, marketing ? new InternalOffersController(marketing.offers) : undefined));

  // Everything below requires a user or service token
  app.use(authenticate);
  app.use(notFound);
  app.use(bodyParserErrors);
  app.use(errorHandler);

  return app;
};
