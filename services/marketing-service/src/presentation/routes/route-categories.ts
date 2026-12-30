import { NextFunction, Request, Response, Router } from "express";
import { AdminPermission } from "@city-market/shared";
import { authenticate, PermissionVerifier, requirePermission } from "@city-market/shared/node";
import { PublicAppConfigController } from "../controllers/public-app-config.controller";
import { AppExperienceAdminController } from "../controllers/app-experience-admin.controller";
import { AppAvailabilityController } from "../controllers/app-availability.controller";
import { publicRateLimit, PublicRateLimitOptions } from "../middlewares/public-rate-limit.middleware";
import { requireAdminUser, requireAnyPermission, requireServiceScope, requireUserRole } from "../middlewares/access.middleware";
import { CustomerMarketingController, InternalOffersController, MarketingAdminController, MerchantMarketingController } from "../controllers/marketing.controller";
import { UserRole } from "@city-market/shared";
import { notFound } from "../middlewares/not-found.middleware";

// The three route categories. nginx and the dev api-gateway strip /api/v1/marketing, so
// this service sees /public/*, /admin/* and /internal/*. Later Phase 01 tasks add their
// endpoints to these routers (P1-05 public, P1-06 admin, P1-07/P1-08 internal); each
// router's guard then applies to them automatically. Every path that passes a guard and
// matches no endpoint ends in that router's 404.

export type RouteCategory = "public" | "admin" | "internal" | "merchant" | "customer";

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
 * /admin/*: ADMIN user tokens only, then a permission per endpoint. Every permission check
 * asks auth-service on every request (auth-permission.verifier.ts); nothing is cached.
 *
 * App Experience Control (P1-06):
 * - APP_CONTROL: baseline (versions, store links) and rules
 * - APP_EMERGENCY: emergency on/off, and nothing else
 * - reads (configs, rules, audit, preview): either of the two
 * No other permission (MARKETING_APPROVE included) opens any of these routes.
 */
export const createAdminRoutes = (
  permissionVerifier: PermissionVerifier,
  appExperience?: AppExperienceAdminController,
  extra?: ExtraRoutes["admin"],
  marketing?: MarketingAdminController,
): Router => {
  const router = Router();
  router.use(authenticate, requireAdminUser);

  if (appExperience) {
    const c = appExperience;
    const read = requireAnyPermission([AdminPermission.APP_CONTROL, AdminPermission.APP_EMERGENCY], permissionVerifier);
    const control = requirePermission(AdminPermission.APP_CONTROL, permissionVerifier);
    const emergency = requirePermission(AdminPermission.APP_EMERGENCY, permissionVerifier);
    const base = "/app-experience";
    router.get(base, read, c.listConfigs);
    router.get(`${base}/:appKey`, read, c.getConfig);
    router.put(`${base}/:appKey`, control, c.updateConfig);
    router.post(`${base}/:appKey/emergency`, emergency, c.activateEmergency);
    router.delete(`${base}/:appKey/emergency`, emergency, c.deactivateEmergency);
    router.get(`${base}/:appKey/audit`, read, c.configAudit);
    // Read-only, either permission: the app's config and rule audit entries in one timeline
    router.get(`${base}/:appKey/history`, read, c.appHistory);
    router.get(`${base}/:appKey/preview`, read, c.preview);
    router.get(`${base}/:appKey/rules`, read, c.listRules);
    router.post(`${base}/:appKey/rules`, control, c.createRule);
    router.get(`${base}/:appKey/rules/:ruleId`, read, c.getRule);
    router.put(`${base}/:appKey/rules/:ruleId`, control, c.updateRule);
    // Cancel: status CANCELLED, the row and its audit trail stay
    router.delete(`${base}/:appKey/rules/:ruleId`, control, c.cancelRule);
    router.post(`${base}/:appKey/rules/:ruleId/schedule`, control, c.scheduleRule);
    router.get(`${base}/:appKey/rules/:ruleId/audit`, read, c.ruleAudit);
  }

  if (marketing) mountMarketingAdmin(router, marketing, permissionVerifier);

  extra?.(router, { permissionVerifier });
  router.use(notFound);
  return router;
};

/**
 * /admin/marketing/* (Phase 2, D-P12):
 * - MARKETING_MANAGE: campaigns, ads, placements, homepage layout, stats
 * - MARKETING_APPROVE: offer decisions (approve, reject, pause, resume)
 * - reads of campaigns and offers: either (a reviewer needs the campaign's rules)
 * No implicit grants: APP_CONTROL / APP_EMERGENCY open none of these.
 */
function mountMarketingAdmin(router: Router, c: MarketingAdminController, verifier: PermissionVerifier) {
  const manage = requirePermission(AdminPermission.MARKETING_MANAGE, verifier);
  const approve = requirePermission(AdminPermission.MARKETING_APPROVE, verifier);
  const read = requireAnyPermission([AdminPermission.MARKETING_MANAGE, AdminPermission.MARKETING_APPROVE], verifier);
  const m = "/marketing";
  router.get(`${m}/campaigns`, read, c.listCampaigns);
  router.post(`${m}/campaigns`, manage, c.createCampaign);
  router.get(`${m}/campaigns/:id`, read, c.getCampaign);
  router.put(`${m}/campaigns/:id`, manage, c.updateCampaign);
  router.post(`${m}/campaigns/:id/publish`, manage, c.publishCampaign);
  router.post(`${m}/campaigns/:id/pause`, manage, c.pauseCampaign);
  router.post(`${m}/campaigns/:id/archive`, manage, c.archiveCampaign);

  router.get(`${m}/placements`, manage, c.listPlacements);
  router.put(`${m}/placements/:key`, manage, c.updatePlacement);
  router.get(`${m}/ads`, manage, c.listAds);
  router.post(`${m}/ads`, manage, c.createAd);
  router.get(`${m}/ads/:id`, manage, c.getAd);
  router.put(`${m}/ads/:id`, manage, c.updateAd);
  router.post(`${m}/ads/:id/status`, manage, c.setAdStatus);

  router.get(`${m}/offers`, read, c.listOffers);
  router.get(`${m}/offers/:id`, read, c.getOffer);
  router.post(`${m}/offers/:id/approve`, approve, c.approveOffer);
  router.post(`${m}/offers/:id/reject`, approve, c.rejectOffer);
  router.post(`${m}/offers/:id/pause`, approve, c.pauseOffer);
  router.post(`${m}/offers/:id/resume`, approve, c.resumeOffer);

  router.get(`${m}/home`, manage, c.getHomeDraft);
  router.put(`${m}/home`, manage, c.saveHomeDraft);
  router.post(`${m}/home/publish`, manage, c.publishHome);
  router.post(`${m}/home/rollback`, manage, c.rollbackHome);
  router.post(`${m}/home/preview`, manage, c.previewHome);
  router.get(`${m}/home/versions`, manage, c.homeVersions);
  router.get(`${m}/home/versions/:version`, manage, c.homeVersion);

  router.get(`${m}/stats`, manage, c.stats);
}

/** /merchant/*: VENDOR user tokens; the store is resolved from the token (controller). */
export const createMerchantRoutes = (c: MerchantMarketingController): Router => {
  const router = Router();
  router.use(authenticate, requireUserRole(UserRole.VENDOR));
  router.get("/campaigns", c.campaigns);
  router.get("/campaigns/:id", c.campaign);
  router.get("/offers", c.listOffers);
  router.post("/offers", c.createOffer);
  router.post("/offers/preview", c.previewOffer);
  router.get("/offers/:id", c.getOffer);
  router.put("/offers/:id", c.updateOffer);
  router.post("/offers/:id/submit", c.submitOffer);
  router.post("/offers/:id/withdraw", c.withdrawOffer);
  router.post("/offers/:id/pause", c.pauseOffer);
  router.post("/offers/:id/resume", c.resumeOffer);
  router.use(notFound);
  return router;
};

/** /customer/*: CUSTOMER (and ADMIN, for support) user tokens. Analytics events are rate limited. */
export const createCustomerRoutes = (c: CustomerMarketingController, rateLimit: PublicRateLimitOptions): Router => {
  const router = Router();
  router.use(authenticate, requireUserRole(UserRole.CUSTOMER, UserRole.ADMIN));
  router.get("/home", c.home);
  router.get("/placements/:key", c.placement);
  router.get("/offers", c.offers);
  router.post("/offers/lookup", c.lookup);
  router.get("/campaigns/:id", c.campaign);
  router.post("/events", publicRateLimit(rateLimit), c.events);
  router.use(notFound);
  return router;
};

/**
 * /internal/*: service tokens with one of INTERNAL_CALLER_SCOPES only. Never routed by the edge.
 *
 * - GET /app-availability/:appKey (P1-08.2): new-work availability for backend enforcement.
 *   Narrowed per scope by the controller: order → CUSTOMER, delivery → FREE_COURIER only.
 */
export const createInternalRoutes = (
  permissionVerifier: PermissionVerifier,
  extra?: ExtraRoutes["internal"],
  availability?: AppAvailabilityController,
  offers?: InternalOffersController,
): Router => {
  const router = Router();
  router.use(authenticate, requireServiceScope(...INTERNAL_CALLER_SCOPES));
  if (availability) router.get("/app-availability/:appKey", availability.get);
  // Phase 2: effective offer lines for order pricing, order-service only
  if (offers) router.post("/offers/effective", requireServiceScope("order"), offers.effective);
  extra?.(router, { permissionVerifier });
  router.use(notFound);
  return router;
};
