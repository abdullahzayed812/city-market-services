import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AdminPermission } from "../../../enums/admin-permission.enum.js";
import { UserRole } from "../../../enums/roles.js";
import { AppError } from "../../../utils/errors.js";
import { ADMIN_PERMISSIONS, parsePermsClaim, PermissionCheck, PermissionVerifier, requirePermission } from "../permission.middleware.js";
import { bearerToken } from "../auth.middleware.js";

const { APP_CONTROL, APP_EMERGENCY, MARKETING_APPROVE, ADMIN_PERMISSIONS_MANAGE } = AdminPermission;

const adminReq = (perms: unknown, over: Record<string, unknown> = {}, authorization: string | null = "Bearer the.raw.token") =>
  ({ headers: authorization === null ? {} : { authorization }, authType: "user", user: { userId: "u1", role: UserRole.ADMIN, sessionId: "s1", perms, ...over } }) as any;

const run = async (mw: ReturnType<typeof requirePermission>, req: any): Promise<{ passed: boolean; status?: number; message?: string }> => {
  let result: any;
  await mw(req, {} as any, (err?: any) => (result = err));
  if (result === undefined) return { passed: true };
  assert.ok(result instanceof AppError, String(result));
  return { passed: false, status: result.statusCode, message: result.message };
};

const verifier = (outcome: Awaited<ReturnType<PermissionVerifier>> | "throw") => {
  const calls: PermissionCheck[] = [];
  const fn: PermissionVerifier = async (c) => {
    calls.push(c);
    if (outcome === "throw") throw new Error("db down");
    return outcome;
  };
  return Object.assign(fn, { calls });
};

describe("parsePermsClaim", () => {
  test("accepts a well-formed claim, including empty", () => {
    assert.deepEqual(parsePermsClaim([]), []);
    assert.deepEqual(parsePermsClaim([APP_CONTROL, APP_EMERGENCY]), [APP_CONTROL, APP_EMERGENCY]);
    assert.deepEqual(parsePermsClaim([...ADMIN_PERMISSIONS]), [...ADMIN_PERMISSIONS]);
  });
  test("rejects missing, non-array, unknown, wrong-case, duplicate and oversized claims", () => {
    for (const bad of [undefined, null, "APP_CONTROL", { 0: "APP_CONTROL" }, ["app_control"], ["APP_CONTROL", "APP_CONTROL"], ["*"], [1], ["APP_CONTROL", null], [...ADMIN_PERMISSIONS, "X"]]) {
      assert.equal(parsePermsClaim(bad), null, JSON.stringify(bad));
    }
  });
});

describe("requirePermission", () => {
  test("refuses to be built with an unknown permission or without a verifier", () => {
    assert.throws(() => requirePermission("SUPER_ADMIN" as any, async () => "ok"));
    assert.throws(() => requirePermission(APP_CONTROL, undefined as any));
  });

  test("passes only with the claim AND a fresh authoritative check", async () => {
    const v = verifier("ok");
    assert.deepEqual(await run(requirePermission(APP_CONTROL, v), adminReq([APP_CONTROL])), { passed: true });
    assert.deepEqual(v.calls, [{ userId: "u1", sessionId: "s1", permission: APP_CONTROL, accessToken: "the.raw.token" }]);
  });

  test("the verifier gets exactly the bearer token authenticate read; no token → 401 without a call", async () => {
    const v = verifier("ok");
    await run(requirePermission(APP_CONTROL, v), adminReq([APP_CONTROL], {}, "Bearer   spaced.token  "));
    assert.equal(v.calls[0].accessToken, "spaced.token");
    assert.equal(bearerToken({ headers: { authorization: "Bearer   spaced.token  " } } as any), "spaced.token");
    for (const auth of [null, "Bearer ", ""]) {
      const r = await run(requirePermission(APP_CONTROL, v), adminReq([APP_CONTROL], {}, auth));
      assert.deepEqual([r.status, r.message], [401, "unauthorized"], String(auth));
    }
    assert.equal(v.calls.length, 1);
  });

  test("APP_CONTROL and APP_EMERGENCY are independent; MARKETING_APPROVE substitutes for neither", async () => {
    const v = verifier("ok");
    assert.equal((await run(requirePermission(APP_EMERGENCY, v), adminReq([APP_CONTROL]))).status, 403);
    assert.equal((await run(requirePermission(APP_CONTROL, v), adminReq([APP_EMERGENCY]))).status, 403);
    for (const p of [APP_CONTROL, APP_EMERGENCY, ADMIN_PERMISSIONS_MANAGE]) {
      assert.equal((await run(requirePermission(p, v), adminReq([MARKETING_APPROVE]))).message, "insufficient_permissions");
    }
    assert.equal(v.calls.length, 0, "the verifier is not consulted when the claim already says no");
  });

  test("service tokens are refused whatever they carry", async () => {
    const v = verifier("ok");
    const mw = requirePermission(APP_CONTROL, v);
    const svc = { authType: "service", service: { clientId: "admin-service-id", scope: "admin" } } as any;
    assert.equal((await run(mw, svc)).status, 403);
    // A request that somehow has both identities is refused too
    assert.equal((await run(mw, { ...adminReq([APP_CONTROL]), service: { clientId: "x", scope: "admin" } })).status, 403);
    assert.equal(v.calls.length, 0);
  });

  test("non-ADMIN users are refused even with a perms claim", async () => {
    for (const role of [UserRole.CUSTOMER, UserRole.VENDOR, UserRole.COURIER, UserRole.DELIVERY_MANAGER]) {
      const r = await run(requirePermission(APP_CONTROL, verifier("ok")), adminReq([APP_CONTROL], { role }));
      assert.equal(r.status, 403, role);
    }
  });

  test("unauthenticated → 401", async () => {
    assert.equal((await run(requirePermission(APP_CONTROL, verifier("ok")), {} as any)).status, 401);
  });

  test("missing or malformed claim, or no session id → 401 invalid_permission_claim", async () => {
    const mw = requirePermission(APP_CONTROL, verifier("ok"));
    for (const req of [adminReq(undefined), adminReq("APP_CONTROL"), adminReq(["APP_CONTROL", "GOD_MODE"]), adminReq([APP_CONTROL], { sessionId: undefined }), adminReq([APP_CONTROL], { sessionId: 7 })]) {
      assert.deepEqual(await run(mw, req), { passed: false, status: 401, message: "invalid_permission_claim" });
    }
  });

  test("stale claims fail closed: revoked session → 401 session_revoked, revoked permission → 401 stale_permission_claim", async () => {
    assert.deepEqual(await run(requirePermission(APP_CONTROL, verifier("session_invalid")), adminReq([APP_CONTROL])), {
      passed: false, status: 401, message: "session_revoked",
    });
    assert.deepEqual(await run(requirePermission(APP_CONTROL, verifier("permission_missing")), adminReq([APP_CONTROL])), {
      passed: false, status: 401, message: "stale_permission_claim",
    });
  });

  test("token_invalid from the verifier → 401 unauthorized", async () => {
    assert.deepEqual(await run(requirePermission(APP_CONTROL, verifier("token_invalid")), adminReq([APP_CONTROL])), {
      passed: false, status: 401, message: "unauthorized",
    });
  });

  test("verifier errors or unexpected answers → 503 (never let through)", async () => {
    assert.deepEqual(await run(requirePermission(APP_CONTROL, verifier("throw")), adminReq([APP_CONTROL])), {
      passed: false, status: 503, message: "permission_check_unavailable",
    });
    const weird: PermissionVerifier = async () => "yes" as any;
    assert.equal((await run(requirePermission(APP_CONTROL, weird), adminReq([APP_CONTROL]))).status, 503);
  });
});
