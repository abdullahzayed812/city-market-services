import { NextFunction, Response } from "express";
import { AppError, ApiResponse, AppExperienceKey, parseAppExperienceKey } from "@city-market/shared";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { AppExperienceAdminService, MutationResult } from "../../application/services/app-experience-admin.service";
import { AuditContext } from "../../core/entities/app-experience-admin.entity";
import {
  parseBaselineUpdate,
  parseEmergencyActivation,
  parseEmergencyDeactivation,
  parseLimit,
  parseListQuery,
  parseOptionalReasonBody,
  parsePreviewQuery,
  parseRuleCreate,
  parseRuleUpdate,
  requireExpectedConfigVersion,
  RULE_ID_RE,
} from "../../application/validation/app-experience-admin.validation";

const CORRELATION_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * What the audit row records about the request. The actor is always the verified token's
 * user (the permission guard ran first); ids or roles in the body, query or headers are
 * never read. Client-supplied values are bounded and filtered; tokens, cookies and bodies
 * are never recorded.
 */
export const auditContext = (req: AuthenticatedRequest, res: Response): AuditContext => {
  const correlation = String(res.getHeader("X-Correlation-ID") ?? "");
  const ua = req.get("user-agent");
  return {
    actorUserId: req.user!.userId,
    actorRole: req.user!.role,
    ip: req.ip ? req.ip.slice(0, 45) : null,
    userAgent: ua ? ua.slice(0, 512) : null,
    correlationId: CORRELATION_RE.test(correlation) ? correlation : null,
  };
};

const appKeyOf = (req: AuthenticatedRequest): AppExperienceKey => {
  const key = parseAppExperienceKey(req.params.appKey);
  if (!key) throw new AppError(404, "unknown_app_key");
  return key;
};

const ruleIdOf = (req: AuthenticatedRequest): string => {
  const id = req.params.ruleId;
  if (typeof id !== "string" || !RULE_ID_RE.test(id)) throw new AppError(404, "rule_not_found");
  return id.toLowerCase();
};

const mutationBody = <T>(r: MutationResult<T>, key: "config" | "rule") => ({
  [key]: r.data,
  configVersion: r.configVersion,
  cacheInvalidated: r.cacheInvalidated,
});

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;
const wrap = (h: Handler) => (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "no-store");
  h(req, res).catch(next);
};

// /admin/app-experience/* (MEM P1-06). Permission guards are applied in route-categories.ts.
export class AppExperienceAdminController {
  constructor(private readonly service: AppExperienceAdminService) {}

  listConfigs = wrap(async (_req, res) => {
    res.json(ApiResponse.success({ apps: await this.service.listConfigs() }));
  });

  getConfig = wrap(async (req, res) => {
    res.json(ApiResponse.success({ config: await this.service.getConfig(appKeyOf(req)) }));
  });

  updateConfig = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const result = await this.service.updateBaseline(appKey, parseBaselineUpdate(req.body), auditContext(req, res));
    res.json(ApiResponse.success(mutationBody(result, "config"), "app_config_updated"));
  });

  activateEmergency = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const result = await this.service.activateEmergency(appKey, parseEmergencyActivation(req.body), auditContext(req, res));
    res.json(ApiResponse.success(mutationBody(result, "config"), "emergency_activated"));
  });

  deactivateEmergency = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const result = await this.service.deactivateEmergency(appKey, parseEmergencyDeactivation(req.body), auditContext(req, res));
    res.json(ApiResponse.success(mutationBody(result, "config"), "emergency_deactivated"));
  });

  configAudit = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    res.json(ApiResponse.success({ entries: await this.service.configAudit(appKey, parseLimit(req.query.limit)) }));
  });

  /** Admin history view (MEM admin integration): config + rule entries of one app, newest first. */
  appHistory = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    res.json(ApiResponse.success({ entries: await this.service.appHistory(appKey, parseLimit(req.query.limit)) }));
  });

  listRules = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    res.json(ApiResponse.success(await this.service.listRules(appKey, parseListQuery(req.query))));
  });

  getRule = wrap(async (req, res) => {
    res.json(ApiResponse.success({ rule: await this.service.getRule(appKeyOf(req), ruleIdOf(req)) }));
  });

  createRule = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const result = await this.service.createRule(appKey, parseRuleCreate(req.body), auditContext(req, res));
    res.status(201).json(ApiResponse.success(mutationBody(result, "rule"), "rule_created"));
  });

  updateRule = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const ruleId = ruleIdOf(req);
    // expectedConfigVersion is checked under the app lock, before the rest of the body is
    // validated against the rule's current mode
    const expected = requireExpectedConfigVersion(req.body);
    const result = await this.service.updateRule(appKey, ruleId, (current) => parseRuleUpdate(req.body, current), auditContext(req, res), expected);
    res.json(ApiResponse.success(mutationBody(result, "rule"), "rule_updated"));
  });

  scheduleRule = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const ruleId = ruleIdOf(req);
    const result = await this.service.scheduleRule(appKey, ruleId, parseOptionalReasonBody(req.body), auditContext(req, res));
    res.json(ApiResponse.success(mutationBody(result, "rule"), "rule_scheduled"));
  });

  cancelRule = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const ruleId = ruleIdOf(req);
    const result = await this.service.cancelRule(appKey, ruleId, parseOptionalReasonBody(req.body), auditContext(req, res));
    res.json(ApiResponse.success(mutationBody(result, "rule"), "rule_cancelled"));
  });

  ruleAudit = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    const ruleId = ruleIdOf(req);
    res.json(ApiResponse.success({ entries: await this.service.ruleAudit(appKey, ruleId, parseLimit(req.query.limit)) }));
  });

  preview = wrap(async (req, res) => {
    const appKey = appKeyOf(req);
    res.json(ApiResponse.success(await this.service.preview(appKey, parsePreviewQuery(req.query))));
  });
}
