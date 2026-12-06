import {
  ADMIN_PERMISSION_CHECK_DECISIONS,
  ADMIN_PERMISSION_CHECK_PATH,
  AdminPermissionCheckDecision,
  Logger,
  PermissionCheck,
  PermissionCheckOutcome,
  PermissionVerifier,
} from "@city-market/shared/node";

/** What the verifier needs from ServiceAuthenticator. */
export interface ServiceTokenSource {
  getServiceToken(): Promise<string>;
  invalidate(token?: string): void;
}

export interface AuthPermissionVerifierOptions {
  /** auth-service base URL on the internal network, e.g. http://auth-service:3001 */
  authServiceUrl: string;
  /** Hard limit for the whole check, service-token fetch and retry included. */
  timeoutMs: number;
  tokens: ServiceTokenSource;
  fetchImpl?: typeof fetch;
}

/** Any failure that must not authorize: requirePermission turns it into 503. */
export class PermissionCheckUnavailable extends Error {}

const DECISIONS = new Set<string>(ADMIN_PERMISSION_CHECK_DECISIONS);

/**
 * PermissionVerifier for marketing-service (MEM P1-06 prerequisite). marketing-service can't
 * read auth_db, so every permission-gated request asks auth-service, which makes the final
 * decision from the original access token and auth_db as they are now. No result is cached.
 *
 * marketing-service's own checks (authenticate + requirePermission's claim checks) only
 * reject early. This verifier allows a request only when auth-service answers 200 with a
 * well-formed verdict "ok" that echoes the same user, session and permission marketing
 * verified locally. Everything else fails closed:
 * - 401 from auth-service (our service token is no longer accepted, e.g. after rotation):
 *   drop the cached token, fetch a new one, retry ONCE; a second 401 → unavailable
 * - 403 (auth-service doesn't accept this client/scope): log a configuration/security
 *   error, no retry → unavailable
 * - timeout (the whole check, timeoutMs), network error, other status, malformed body,
 *   unknown decision, echo mismatch → unavailable
 * Tokens and request bodies are never logged.
 */
export const createAuthPermissionVerifier = ({ authServiceUrl, timeoutMs, tokens, fetchImpl = fetch }: AuthPermissionVerifierOptions): PermissionVerifier => {
  if (!(timeoutMs > 0)) throw new Error("createAuthPermissionVerifier needs a positive timeoutMs");
  const url = new URL(ADMIN_PERMISSION_CHECK_PATH, authServiceUrl).toString();

  const withDeadline = <T>(p: Promise<T>, deadline: number, what: string): Promise<T> => {
    const ms = deadline - Date.now();
    if (ms <= 0) return Promise.reject(new PermissionCheckUnavailable(`${what}: timed out`));
    let timer: NodeJS.Timeout;
    return Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new PermissionCheckUnavailable(`${what}: timed out`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  const post = async (check: PermissionCheck, deadline: number, retried: boolean): Promise<AdminPermissionCheckDecision> => {
    const serviceToken = await withDeadline(tokens.getServiceToken(), deadline, "service token");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new PermissionCheckUnavailable("permission check: timed out");

    let res: Response;
    let body: any;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${serviceToken}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ accessToken: check.accessToken, permission: check.permission }),
        redirect: "error",
        signal: AbortSignal.timeout(remaining),
      });
      if (res.status === 401) {
        await res.body?.cancel().catch(() => {});
        if (retried) throw new PermissionCheckUnavailable("auth-service rejected a freshly fetched service token (401)");
        Logger.warn("[marketing] auth-service rejected the cached service token (401); fetching a new one and retrying once");
        tokens.invalidate(serviceToken);
        return post(check, deadline, true);
      }
      if (res.status === 403) {
        await res.body?.cancel().catch(() => {});
        Logger.error(
          "[marketing] SECURITY/CONFIG: auth-service refused marketing-service's permission check (403). The client id or scope of MARKETING_SERVICE_CLIENT_ID is not the one auth-service accepts. Permission-gated requests fail until this is fixed.",
        );
        throw new PermissionCheckUnavailable("auth-service refused this client (403)");
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new PermissionCheckUnavailable(`auth-service answered ${res.status}`);
      }
      body = await res.json();
    } catch (err) {
      if (err instanceof PermissionCheckUnavailable) throw err;
      // Network error, abort/timeout, invalid JSON. err.message holds no token or body.
      throw new PermissionCheckUnavailable(`permission check failed: ${err instanceof Error ? err.name : "error"}`);
    }

    const data = body?.success === true ? body.data : undefined;
    if (!data || typeof data !== "object" || !DECISIONS.has(data.decision) || data.permission !== check.permission) {
      throw new PermissionCheckUnavailable("malformed permission check response");
    }
    const decision = data.decision as AdminPermissionCheckDecision;
    if (decision === "token_invalid") {
      if (data.userId !== null || data.sessionId !== null) throw new PermissionCheckUnavailable("malformed permission check response");
      return decision;
    }
    // auth-service's identity must be exactly the one verified here
    if (data.userId !== check.userId || data.sessionId !== check.sessionId) {
      Logger.error("[marketing] SECURITY: auth-service's permission verdict names a different user or session than the request; refused");
      throw new PermissionCheckUnavailable("permission check identity mismatch");
    }
    return decision;
  };

  return async (check: PermissionCheck): Promise<PermissionCheckOutcome> => {
    try {
      return await post(check, Date.now() + timeoutMs, false);
    } catch (err) {
      Logger.warn("[marketing] permission check unavailable; request refused", { reason: err instanceof Error ? err.message : "error" });
      throw err;
    }
  };
};
