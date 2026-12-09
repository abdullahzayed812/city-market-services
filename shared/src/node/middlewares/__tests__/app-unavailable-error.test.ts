import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  AppUnavailableError,
  ForbiddenError,
  MAX_RETRY_AFTER_SECONDS,
  normalizeRetryAfterSeconds,
  ValidationError,
} from "../../../utils/errors.js";
import { dictionaries, translate } from "../../../utils/translator.js";
import { errorHandler } from "../error-handler.middleware.js";

// A minimal Express response that records what the handler did
const fakeRes = () => {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    set(name: string, value: string) {
      this.headers[name] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res;
};

const handle = (err: Error) => {
  const res = fakeRes();
  let nextCalled = false;
  errorHandler(err, {} as any, res as any, () => (nextCalled = true));
  assert.equal(nextCalled, false);
  return res;
};

describe("AppUnavailableError", () => {
  test("is a 503 AppError with the stable code app_unavailable", () => {
    const err = new AppUnavailableError();
    assert.equal(err.statusCode, 503);
    assert.equal(err.message, "app_unavailable");
    assert.equal(AppUnavailableError.CODE, "app_unavailable");
    assert.equal(err.isOperational, true);
    assert.equal(err.name, "AppUnavailableError");
    assert.ok(err instanceof AppUnavailableError);
    assert.ok(err instanceof AppError);
    assert.ok(err instanceof Error);
    assert.equal(err.retryAfterSeconds, undefined);
  });

  test("keeps a valid retry delay", () => {
    assert.equal(new AppUnavailableError({ retryAfterSeconds: 120 }).retryAfterSeconds, 120);
    assert.equal(new AppUnavailableError({ retryAfterSeconds: 0 }).retryAfterSeconds, 0);
  });

  test("normalizes or drops invalid retry delays instead of throwing", () => {
    assert.equal(new AppUnavailableError({ retryAfterSeconds: 1.2 }).retryAfterSeconds, 2);
    assert.equal(new AppUnavailableError({ retryAfterSeconds: MAX_RETRY_AFTER_SECONDS * 10 }).retryAfterSeconds, MAX_RETRY_AFTER_SECONDS);
    for (const bad of [-1, -0.5, NaN, Infinity, -Infinity, "60", null, {}] as any[]) {
      assert.equal(new AppUnavailableError({ retryAfterSeconds: bad }).retryAfterSeconds, undefined, String(bad));
    }
  });
});

describe("normalizeRetryAfterSeconds", () => {
  test("returns a non-negative integer or undefined", () => {
    assert.equal(normalizeRetryAfterSeconds(30), 30);
    assert.equal(normalizeRetryAfterSeconds(0), 0);
    assert.equal(normalizeRetryAfterSeconds(0.01), 1);
    assert.equal(normalizeRetryAfterSeconds(MAX_RETRY_AFTER_SECONDS + 1), MAX_RETRY_AFTER_SECONDS);
    assert.equal(normalizeRetryAfterSeconds(undefined), undefined);
    assert.equal(normalizeRetryAfterSeconds("30"), undefined);
    assert.equal(normalizeRetryAfterSeconds(-5), undefined);
    assert.equal(normalizeRetryAfterSeconds(Number.NaN), undefined);
  });
});

describe("app_unavailable translations", () => {
  test("Arabic and English messages exist and differ from the key", () => {
    const en = translate("app_unavailable", "en");
    const ar = translate("app_unavailable", "ar");
    assert.ok(en && en !== "app_unavailable", en);
    assert.ok(ar && ar !== "app_unavailable", ar);
    assert.notEqual(en, ar);
    assert.match(ar, /[؀-ۿ]/);
  });

  test("both dictionaries carry the key (no silent fallback to Arabic for English)", () => {
    const dict = (d: any) => d?.default ?? d;
    assert.equal(typeof dict(dictionaries.en).app_unavailable, "string");
    assert.equal(typeof dict(dictionaries.ar).app_unavailable, "string");
  });
});

describe("errorHandler", () => {
  test("AppUnavailableError → 503, standard error body, no Retry-After when omitted", () => {
    const res = handle(new AppUnavailableError());
    assert.equal(res.statusCode, 503);
    assert.deepEqual(JSON.parse(JSON.stringify(res.body)), { success: false, message: "app_unavailable" });
    assert.equal("Retry-After" in res.headers, false);
  });

  test("AppUnavailableError with a delay → Retry-After in whole seconds", () => {
    const res = handle(new AppUnavailableError({ retryAfterSeconds: 45 }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["Retry-After"], "45");
    assert.deepEqual(JSON.parse(JSON.stringify(res.body)), { success: false, message: "app_unavailable" });
  });

  test("an invalid delay sends no Retry-After header", () => {
    const res = handle(new AppUnavailableError({ retryAfterSeconds: -10 }));
    assert.equal(res.statusCode, 503);
    assert.equal("Retry-After" in res.headers, false);
  });

  test("unrelated errors are unchanged", () => {
    const validation = handle(new ValidationError("invalid_quantity"));
    assert.equal(validation.statusCode, 400);
    assert.deepEqual(JSON.parse(JSON.stringify(validation.body)), { success: false, message: "invalid_quantity" });
    assert.deepEqual(validation.headers, {});

    const forbidden = handle(new ForbiddenError("insufficient_permissions"));
    assert.equal(forbidden.statusCode, 403);
    assert.deepEqual(forbidden.headers, {});

    // A plain 503 AppError (e.g. marketing's app_config_unavailable) gets no header from the handler
    const plain503 = handle(new AppError(503, "app_config_unavailable"));
    assert.equal(plain503.statusCode, 503);
    assert.deepEqual(JSON.parse(JSON.stringify(plain503.body)), { success: false, message: "app_config_unavailable" });
    assert.deepEqual(plain503.headers, {});

    const crash = handle(new Error("boom"));
    assert.equal(crash.statusCode, 500);
    assert.deepEqual(JSON.parse(JSON.stringify(crash.body)), { success: false, message: "Internal server error" });
    assert.deepEqual(crash.headers, {});
  });
});
