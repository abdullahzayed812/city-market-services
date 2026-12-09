import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppAvailabilityClient, parseAvailabilityAnswer, parseAvailabilityEnforcement, resolveAvailabilitySettings } from "../app-availability-client.js";
import { Logger } from "../utils/logger.js";
import { AppExperienceKey } from "../../enums/app-experience.enum.js";
import { AppUnavailableError } from "../../utils/errors.js";

// MEM P1-08.3: the shared availability client. Fake HTTP and a fake clock; no network.

const KEY = AppExperienceKey.CUSTOMER;
const T0 = Date.parse("2030-03-01T12:00:00.000Z");
const SEC = 1000;
const MIN = 60 * SEC;
const iso = (ms: number) => new Date(ms).toISOString();

type Reply = { status?: number; body?: unknown; hang?: boolean; throws?: boolean };
const answer = (over: Record<string, unknown> = {}, evaluatedAt = T0) => ({
  success: true,
  data: {
    appKey: KEY,
    blockNewWork: false,
    mode: "NORMAL",
    source: "DEFAULT",
    ruleId: null,
    evaluatedAt: iso(evaluatedAt),
    nextTransitionAt: null,
    blockStartedAt: null,
    ...over,
  },
});
const blocked = (start: number, next: number | null, evaluatedAt = T0) =>
  answer({ blockNewWork: true, mode: "MAINTENANCE", source: "RULE", ruleId: "r1", blockStartedAt: iso(start), nextTransitionAt: next === null ? null : iso(next) }, evaluatedAt);

const world = (opts: { timeoutMs?: number; enforcement?: "off" | "shadow" | "on" } = {}) => {
  const w = {
    now: T0,
    replies: [] as Reply[],
    calls: [] as { url: string; auth: string | null }[],
    tokens: ["tok-1", "tok-2"],
    invalidated: [] as (string | undefined)[],
    pendingResolvers: [] as (() => void)[],
  };
  const fetchImpl = (async (url: any, init: any) => {
    w.calls.push({ url: String(url), auth: init?.headers?.authorization ?? null });
    const r = w.replies.shift() ?? { status: 500 };
    if (r.throws) throw new Error("ECONNREFUSED");
    if (r.hang) {
      await new Promise<void>((resolve, reject) => {
        w.pendingResolvers.push(resolve);
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return {
      status: r.status ?? 200,
      json: async () => {
        if (r.body === "garbage") throw new SyntaxError("bad json");
        return r.body;
      },
    } as any;
  }) as typeof fetch;
  const client = new AppAvailabilityClient({
    baseUrl: "http://marketing.test:3013/",
    appKey: KEY,
    tokens: { getServiceToken: async () => w.tokens[0], invalidate: (t) => { w.invalidated.push(t); w.tokens.shift(); } },
    fetchImpl,
    clock: () => w.now,
    timeoutMs: opts.timeoutMs ?? 100,
    serviceName: "test",
    enforcement: opts.enforcement ?? "on",
  });
  return { w, client };
};

describe("AppAvailabilityClient", () => {
  test("fresh answer: URL, bearer token, decision fields", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - 10 * MIN, T0 + 30 * MIN) });
    const d = await client.check();
    assert.equal(w.calls[0].url, "http://marketing.test:3013/internal/app-availability/CUSTOMER");
    assert.equal(w.calls[0].auth, "Bearer tok-1");
    assert.deepEqual(d, { appKey: KEY, blockNewWork: true, blockStartedAt: T0 - 10 * MIN, nextTransitionAt: T0 + 30 * MIN, origin: "fresh" });
  });

  test("cache: reused for at most 5 s (D-C)", async () => {
    const { w, client } = world();
    w.replies.push({ body: answer() }, { body: answer({}, T0 + 5 * SEC) });
    await client.check();
    w.now = T0 + 4999;
    assert.equal((await client.check()).origin, "cache");
    assert.equal(w.calls.length, 1);
    w.now = T0 + 5000;
    assert.equal((await client.check()).origin, "fresh");
    assert.equal(w.calls.length, 2);
  });

  test("cache never outlives nextTransitionAt: a scheduled start is honoured on time", async () => {
    const { w, client } = world();
    w.replies.push({ body: answer({ nextTransitionAt: iso(T0 + 2 * SEC) }) }, { body: blocked(T0 + 2 * SEC, null, T0 + 2 * SEC) });
    assert.equal((await client.check()).blockNewWork, false);
    w.now = T0 + 2 * SEC;
    const d = await client.check();
    assert.equal(d.origin, "fresh");
    assert.equal(d.blockNewWork, true);
  });

  test("nextTransitionAt is converted relative to evaluatedAt (clock skew); blockStartedAt stays absolute", async () => {
    const { w, client } = world();
    // marketing-service's clock is 1 h ahead of ours
    w.replies.push({ body: blocked(T0 + HOURS(1) - 10 * MIN, T0 + HOURS(1) + 20 * MIN, T0 + HOURS(1)) });
    const d = await client.check();
    assert.equal(d.nextTransitionAt, T0 + 20 * MIN);
    assert.equal(d.blockStartedAt, T0 + HOURS(1) - 10 * MIN);
  });

  test("single-flight: concurrent checks share one request", async () => {
    const { w, client } = world();
    w.replies.push({ body: answer() });
    const all = await Promise.all(Array.from({ length: 50 }, () => client.check()));
    assert.equal(w.calls.length, 1);
    assert.ok(all.every((d) => d.blockNewWork === false));
  });

  test("outage with no previous answer → fail open", async () => {
    const { w, client } = world();
    w.replies.push({ throws: true });
    const d = await client.check();
    assert.deepEqual(d, { appKey: KEY, blockNewWork: false, blockStartedAt: null, nextTransitionAt: null, origin: "fail_open" });
  });

  test("outage: LKG blocked answer holds within 10 min and before its transition (D-B)", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - MIN, T0 + HOURS(1)) });
    await client.check();
    w.now = T0 + 9 * MIN + 59 * SEC;
    w.replies.push({ status: 503, body: { success: false, message: "app_config_unavailable" } });
    const d = await client.check();
    assert.equal(d.origin, "lkg");
    assert.equal(d.blockNewWork, true);
    assert.equal(d.blockStartedAt, T0 - MIN);
  });

  test("outage: LKG older than 10 min → fail open", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - MIN, null) });
    await client.check();
    w.now = T0 + 10 * MIN;
    w.replies.push({ throws: true });
    const d = await client.check();
    assert.equal(d.origin, "fail_open");
    assert.equal(d.blockNewWork, false);
  });

  test("outage: the next transition wins over the 10 min: a cached block is never kept past its end", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - MIN, T0 + 3 * MIN) });
    await client.check();
    w.now = T0 + 3 * MIN; // block scheduled to end now; marketing is down
    w.replies.push({ throws: true });
    assert.equal((await client.check()).origin, "fail_open");
  });

  test("outage: a cached 'allowed' is never kept past a scheduled start either", async () => {
    const { w, client } = world();
    w.replies.push({ body: answer({ nextTransitionAt: iso(T0 + 3 * MIN) }) });
    await client.check();
    w.now = T0 + MIN;
    w.replies.push({ throws: true });
    assert.equal((await client.check()).origin, "lkg");
    w.now = T0 + 3 * MIN;
    w.replies.push({ throws: true });
    assert.equal((await client.check()).origin, "fail_open");
  });

  test("timeout → treated as an outage", async () => {
    const { w, client } = world({ timeoutMs: 50 });
    w.replies.push({ hang: true });
    const d = await client.check();
    assert.equal(d.origin, "fail_open");
  });

  test("malformed bodies are errors, never answers", async () => {
    const bad: unknown[] = [
      "garbage",
      null,
      { success: false },
      answer({ appKey: AppExperienceKey.FREE_COURIER }),
      answer({ blockNewWork: "true" }),
      answer({ evaluatedAt: "yesterday" }),
      answer({ nextTransitionAt: iso(T0 - 1) }),
      answer({ blockStartedAt: iso(T0 - MIN) }), // a start without a block
      blocked(T0 + MIN, null), // start after evaluatedAt
    ];
    for (const body of bad) {
      const { w, client } = world();
      w.replies.push({ body });
      assert.equal((await client.check()).origin, "fail_open", JSON.stringify(body));
    }
  });

  test("401 → the token is dropped and the call retried once", async () => {
    const { w, client } = world();
    w.replies.push({ status: 401, body: {} }, { body: answer() });
    const d = await client.check();
    assert.equal(d.origin, "fresh");
    assert.deepEqual(w.invalidated, ["tok-1"]);
    assert.equal(w.calls[1].auth, "Bearer tok-2");
  });

  test("assertNewWorkAllowed: 503 app_unavailable with Retry-After to the next transition, none when unknown", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - MIN, T0 + 90 * SEC) });
    await assert.rejects(client.assertNewWorkAllowed(), (e: any) => e instanceof AppUnavailableError && e.statusCode === 503 && e.retryAfterSeconds === 90);
    const other = world();
    other.w.replies.push({ body: blocked(T0 - MIN, null) });
    await assert.rejects(other.client.assertNewWorkAllowed(), (e: any) => e instanceof AppUnavailableError && e.retryAfterSeconds === undefined);
    const ok = world();
    ok.w.replies.push({ body: answer() });
    assert.equal((await ok.client.assertNewWorkAllowed()).blockNewWork, false);
  });

  test("unknown block start (D-K) is passed through as null while blocked", async () => {
    const { w, client } = world();
    w.replies.push({ body: answer({ blockNewWork: true, mode: "MAINTENANCE", source: "EMERGENCY" }) });
    const d = await client.check();
    assert.equal(d.blockNewWork, true);
    assert.equal(d.blockStartedAt, null);
  });

  test("rollout switch: off never asks; shadow asks and allows; parse defaults to on", async () => {
    const off = world({ enforcement: "off" });
    off.w.replies.push({ body: blocked(T0 - MIN, null) });
    assert.equal((await off.client.assertNewWorkAllowed()).origin, "off");
    assert.equal(off.w.calls.length, 0);

    const shadow = world({ enforcement: "shadow" });
    shadow.w.replies.push({ body: blocked(T0 - MIN, null) });
    const d = await shadow.client.assertNewWorkAllowed();
    assert.equal(d.blockNewWork, true); // reported, not enforced
    assert.equal(shadow.w.calls.length, 1);

    assert.equal(parseAvailabilityEnforcement(" SHADOW "), "shadow");
    assert.equal(parseAvailabilityEnforcement("off"), "off");
    assert.equal(parseAvailabilityEnforcement("ON"), "on");
    // Missing or invalid never enables enforcement (D-I default: shadow)
    for (const v of [undefined, null, "", "yes", "enabled", "true", "1", 1]) assert.equal(parseAvailabilityEnforcement(v), "shadow", String(v));
  });

  test("default mode is shadow: a blocked answer is reported, never thrown", async () => {
    const w = { calls: 0 };
    const client = new AppAvailabilityClient({
      baseUrl: "http://marketing.test:3013",
      appKey: KEY,
      tokens: { getServiceToken: async () => "tok" },
      fetchImpl: (async () => { w.calls++; return { status: 200, json: async () => blocked(T0 - MIN, null) } as any; }) as typeof fetch,
      clock: () => T0,
    });
    assert.equal(client.enforcement, "shadow");
    const d = await client.assertNewWorkAllowed();
    assert.equal(d.blockNewWork, true);
    assert.equal(w.calls, 1);
  });

  test("off: check() itself never asks marketing-service; a client without a URL is allowed only when off", async () => {
    const off = world({ enforcement: "off" });
    assert.equal((await off.client.check()).origin, "off");
    assert.equal(off.w.calls.length, 0);
    assert.doesNotThrow(() => new AppAvailabilityClient({ baseUrl: "", appKey: KEY, tokens: { getServiceToken: async () => "t" }, enforcement: "off" }));
    assert.throws(() => new AppAvailabilityClient({ baseUrl: "", appKey: KEY, tokens: { getServiceToken: async () => "t" } }));
  });

  test("resolveAvailabilitySettings: URL and mode validation, warnings never echo the URL", () => {
    const ok = resolveAvailabilitySettings({ url: "http://marketing-service:3013/", enforcement: "on" });
    assert.deepEqual(ok, { baseUrl: "http://marketing-service:3013", enforcement: "on", warnings: [] });
    const missing = resolveAvailabilitySettings({ url: undefined, enforcement: undefined });
    assert.equal(missing.baseUrl, null);
    assert.equal(missing.enforcement, "off");
    assert.equal(missing.warnings.length, 2);
    for (const bad of ["marketing-service:3013", "ftp://m:21", "http://user:s3cret@marketing-service:3013", "http://m:3013/?token=abc", "not a url"]) {
      const r = resolveAvailabilitySettings({ url: bad, enforcement: "on" });
      assert.equal(r.baseUrl, null, bad);
      assert.equal(r.enforcement, "off", bad);
      assert.ok(r.warnings.some((w) => w.includes("invalid")), bad);
      assert.ok(!r.warnings.join(" ").includes("s3cret") && !r.warnings.join(" ").includes("abc"), bad);
    }
    const invalidMode = resolveAvailabilitySettings({ url: "http://marketing-service:3013", enforcement: "enforce" });
    assert.equal(invalidMode.enforcement, "shadow");
    assert.ok(invalidMode.warnings[0].includes("invalid value"));
    assert.equal(resolveAvailabilitySettings({ url: "https://m.internal:443", enforcement: " OFF " }).enforcement, "off");
  });

  test("cache is per app key: two clients never share answers", async () => {
    const replies: Record<string, unknown> = {
      CUSTOMER: blocked(T0 - MIN, null),
      FREE_COURIER: { success: true, data: { ...answer().data, appKey: "FREE_COURIER" } },
    };
    const urls: string[] = [];
    const fetchImpl = (async (url: any) => {
      urls.push(String(url));
      const key = String(url).split("/").pop()!;
      return { status: 200, json: async () => replies[key] } as any;
    }) as typeof fetch;
    const mk = (appKey: AppExperienceKey) =>
      new AppAvailabilityClient({ baseUrl: "http://m:3013", appKey, tokens: { getServiceToken: async () => "t" }, fetchImpl, clock: () => T0, enforcement: "on" });
    const customer = mk(AppExperienceKey.CUSTOMER);
    const free = mk(AppExperienceKey.FREE_COURIER);
    assert.equal((await customer.check()).blockNewWork, true);
    assert.equal((await free.check()).blockNewWork, false);
    assert.equal((await customer.check()).origin, "cache");
    assert.equal((await free.check()).origin, "cache");
    assert.deepEqual(urls, ["http://m:3013/internal/app-availability/CUSTOMER", "http://m:3013/internal/app-availability/FREE_COURIER"]);
  });

  test("HTTP 5xx and connection failure are outages (LKG / fail open), never answers", async () => {
    for (const r of [{ status: 500, body: answer() }, { status: 502, body: "garbage" }, { throws: true }] as Reply[]) {
      const { w, client } = world();
      w.replies.push(r);
      assert.equal((await client.check()).origin, "fail_open", JSON.stringify(r));
    }
  });

  test("LKG with no nextTransitionAt: only the 10-minute limit applies", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - MIN, null) });
    await client.check();
    w.now = T0 + 10 * MIN - 1;
    w.replies.push({ throws: true });
    const d = await client.check();
    assert.equal(d.origin, "lkg");
    assert.equal(d.blockNewWork, true);
  });

  test("failure backoff (P1-17): after a failed refresh no request for 5 s; outage rules apply meanwhile; then it asks again", async () => {
    const { w, client } = world();
    w.replies.push({ body: blocked(T0 - MIN, T0 + 14 * SEC) });
    await client.check(); // fresh block, transition at +14 s
    w.now = T0 + 6 * SEC;
    w.replies.push({ throws: true });
    assert.equal((await client.check()).origin, "lkg");
    const asked = w.calls.length;
    for (const dt of [6.5, 8, 10.9]) {
      w.now = T0 + dt * SEC;
      const d = await client.check();
      assert.equal(d.origin, "lkg", String(dt));
      assert.equal(d.blockNewWork, true);
    }
    assert.equal(w.calls.length, asked, "no request during the backoff");
    // Backoff over → asks again; still failing → LKG still valid
    w.now = T0 + 11 * SEC;
    w.replies.push({ throws: true });
    assert.equal((await client.check()).origin, "lkg");
    assert.equal(w.calls.length, asked + 1);
    // Inside the next backoff (11–16 s) the transition passes: the LKG block is no longer valid → fail open, still no request
    w.now = T0 + 14 * SEC;
    const d = await client.check();
    assert.deepEqual([d.origin, d.blockNewWork], ["fail_open", false]);
    assert.equal(w.calls.length, asked + 1);
    // Recovery: first check after the backoff gets a fresh answer
    w.now = T0 + 16 * SEC;
    w.replies.push({ body: answer({}, T0 + 16 * SEC) });
    assert.equal((await client.check()).origin, "fresh");
  });

  test("failure backoff: concurrent callers share one timed-out request and its cooldown; none waits past the timeout", async () => {
    const { w, client } = world({ timeoutMs: 100 });
    w.replies.push({ body: blocked(T0 - MIN, null) });
    await client.check();
    w.now = T0 + 6 * SEC; // cache expired, LKG still valid
    w.replies.push({ hang: true });
    const started = Date.now();
    const ds = await Promise.all(Array.from({ length: 10 }, () => client.check()));
    const waited = Date.now() - started;
    assert.equal(w.calls.length, 2, "one shared request for 10 concurrent callers");
    assert.ok(ds.every((d) => d.origin === "lkg" && d.blockNewWork), JSON.stringify(ds));
    assert.ok(waited < 1000, `waited ${waited} ms`);
    // All of them are in the same cooldown: the next 10 neither ask nor wait
    w.now = T0 + 7 * SEC;
    const t2 = Date.now();
    const ds2 = await Promise.all(Array.from({ length: 10 }, () => client.check()));
    assert.ok(Date.now() - t2 < 50);
    assert.equal(w.calls.length, 2);
    assert.ok(ds2.every((d) => d.origin === "lkg"));
  });

  test("failure backoff with no previous answer: fail open without asking until the backoff ends", async () => {
    const { w, client } = world();
    w.replies.push({ throws: true });
    assert.equal((await client.check()).origin, "fail_open");
    w.now = T0 + 4999;
    assert.equal((await client.check()).origin, "fail_open");
    assert.equal(w.calls.length, 1);
    w.now = T0 + 5000;
    w.replies.push({ body: answer() });
    assert.equal((await client.check()).origin, "fresh");
    assert.equal(w.calls.length, 2);
  });

  test("logs never contain the service token or authorization header", async () => {
    const lines: string[] = [];
    const orig = { warn: Logger.warn, info: Logger.info, error: Logger.error };
    (Logger as any).warn = (m: string, meta?: unknown) => lines.push(`${m} ${JSON.stringify(meta ?? {})}`);
    (Logger as any).info = (m: string, meta?: unknown) => lines.push(`${m} ${JSON.stringify(meta ?? {})}`);
    (Logger as any).error = (m: string, meta?: unknown) => lines.push(`${m} ${JSON.stringify(meta ?? {})}`);
    try {
      const { w, client } = world();
      w.tokens = ["SECRET-TOKEN-123", "SECRET-TOKEN-456"];
      w.replies.push({ body: blocked(T0 - MIN, T0 + HOURS(1)) }, { status: 401, body: {} }, { status: 401, body: {} });
      await client.check();
      w.now = T0 + 6 * SEC;
      await client.check(); // 401 twice → outage → LKG warning
      w.now = T0 + 11 * MIN;
      w.replies.push({ throws: true });
      await client.check(); // fail-open warning
      assert.ok(lines.length >= 2, "outages are logged");
      const all = lines.join("\n");
      assert.ok(!all.includes("SECRET-TOKEN"), all);
      assert.ok(!/bearer/i.test(all), all);
    } finally {
      Object.assign(Logger, orig);
    }
  });

  test("parseAvailabilityAnswer keeps only the contract fields", () => {
    const a = parseAvailabilityAnswer({ success: true, data: { ...answer().data, extra: "x" } }, KEY);
    assert.deepEqual(Object.keys(a!).sort(), ["appKey", "blockNewWork", "blockStartedAt", "evaluatedAt", "mode", "nextTransitionAt", "ruleId", "source"]);
  });
});

function HOURS(n: number) {
  return n * 60 * MIN;
}
