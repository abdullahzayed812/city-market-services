import { NextFunction, Request, Response, Router } from "express";
import { authenticate, PermissionVerifier } from "@city-market/shared/node";
import { PublicAppConfigController } from "../controllers/public-app-config.controller";
import { publicRateLimit, PublicRateLimitOptions } from "../middlewares/public-rate-limit.middleware";
import { requireAdminUser, requireServiceScope } from "../middlewares/access.middleware";
import { notFound } from "../middlewares/not-found.middleware";

// The three route categories. nginx and the dev api-gateway strip /api/v1/marketing, so
// this service sees /public/*, /admin/* and /internal/*. Later Phase 01 tasks add their
// endpoints to these routers (P1-05 public, P1-06 admin, P1-07/P1-08 internal); each
// router's guard then applies to them automatically. Every path that passes a guard and
// matches no endpoint ends in that router's 404.

export type RouteCategory = "public" | "admin" | "internal";

/**
 * Extra handlers mounted inside a category router, after its guard and before its 404.
 * For tests and test fixtures only (they prove a request that passes the guard reaches a
 * handler); server.ts never sets it, so production serves no such routes.
 */
export type ExtraRoutes = {
  /** Public routes never check permissions, so they get no verifier. */
  public?: (router: Router) => void;
  admin?: (router: Router, ctx: { permissionVerifier: PermissionVerifier }) => void;
  internal?: (router: Router, ctx: { permissionVerifier: PermissionVerifier }) => void;
};

/**
 * Service scopes allowed on /internal/* (exact match). Per the Phase 01 plan the callers are
 * order-service and delivery-service (new-work availability checks, P1-08). In auth-service
 * each scope belongs to exactly one registered client (order-service-id, delivery-service-id)
 * and is fixed by the registry, never chosen by the caller. A later route may narrow this
 * with its own requireServiceScope; it can never widen it.
 */
export const INTERNAL_CALLER_SCOPES = ["order", "delivery"] as const;

export interface PublicRouteDeps {
  appConfig: PublicAppConfigController;
  rateLimit: PublicRateLimitOptions;
}

/** Seconds a client waits before retrying after a 503 from /public/*. */
export const PUBLIC_RETRY_AFTER_SECONDS = 30;

/**
 * /public/*: no token, read-only (GET/HEAD only). Must only ever serve data that is safe for
 * anyone to read. Rate limited per IP. Responses are not cacheable unless a handler says so
 * (errors, 404s and 429s are never cached).
 */
export const createPublicRoutes = (deps: PublicRouteDeps, extra?: ExtraRoutes["public"]): Router => {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(publicRateLimit(deps.rateLimit));
  router.get("/app-config/:appKey", deps.appConfig.get);
  extra?.(router);
  router.use(notFound);
  // A failed read tells the client when to try again; the shared errorHandler writes the body
  router.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (err?.statusCode === 503) res.set("Retry-After", String(PUBLIC_RETRY_AFTER_SECONDS));
    next(err);
  });
  return router;
};

/**
 * /admin/*: ADMIN user tokens only. Each P1-06 endpoint adds
 * requirePermission(<permission>, permissionVerifier), which asks auth-service on every
 * request (auth-permission.verifier.ts).
 */
export const createAdminRoutes = (permissionVerifier: PermissionVerifier, extra?: ExtraRoutes["admin"]): Router => {
  const router = Router();
  router.use(authenticate, requireAdminUser);
  extra?.(router, { permissionVerifier });
  router.use(notFound);
  return router;
};

/** /internal/*: service tokens with one of INTERNAL_CALLER_SCOPES only. Never routed by the edge. */
export const createInternalRoutes = (permissionVerifier: PermissionVerifier, extra?: ExtraRoutes["internal"]): Router => {
  const router = Router();
  router.use(authenticate, requireServiceScope(...INTERNAL_CALLER_SCOPES));
  extra?.(router, { permissionVerifier });
  router.use(notFound);
  return router;
};
