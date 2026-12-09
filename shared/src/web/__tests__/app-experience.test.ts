import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey } from "../../enums/app-experience.enum.js";
import { browserAppExperienceStorage, createBrowserConfigFetcher, createWebAppExperience } from "../app-experience.js";
import { FakeEnv, body, data } from "../../utils/app-experience/__tests__/client-fixtures.js";

const response = (status: number, json: unknown, headers: Record<string, string> = {}) => ({
  status,
  headers: { get: (k: string) => headers[k] ?? headers[k.toLowerCase()] ?? null },
  json: async () => {
    if (json === undefined) throw new Error("no body");
    return json;
  },
});

class FakeTarget {
  listeners = new Map<string, Set<(e: any) => void>>();
  visibilityState: "visible" | "hidden" = "visible";
  addEventListener(t: string, f: any) {
    (this.listeners.get(t) ?? this.listeners.set(t, new Set()).get(t)!).add(f);
  }
  removeEventListener(t: string, f: any) {
    this.listeners.get(t)?.delete(f);
  }
  emit(t: string, e: any = {}) {
    for (const f of this.listeners.get(t) ?? []) f(e);
  }
}

describe("browser config fetcher", () => {
  test("GET with cache: no-cache, no credentials, no custom headers (simple CORS request), web platform, no version", async () => {
    const seen: any[] = [];
    const f = createBrowserConfigFetcher("https://api.example/api/v1/", (async (url: string, init: any) => {
      seen.push({ url, init });
      return response(200, body(data()), { ETag: '"e"', "Retry-After": "30" });
    }) as any);
    const r = await f({ appKey: AppExperienceKey.MERCHANT, platform: "web" as any, version: "9.9", etag: '"old"', reason: "startup" });
    assert.equal(seen[0].url, "https://api.example/api/v1/marketing/public/app-config/MERCHANT?platform=web");
    assert.equal(seen[0].init.cache, "no-cache");
    assert.equal(seen[0].init.credentials, "omit");
    assert.deepEqual(seen[0].init.headers, { Accept: "application/json" });
    assert.equal(r.status, 200);
    assert.equal(r.etag, '"e"');
    assert.equal(r.retryAfter, "30");
  });

  test("non-JSON error body → body undefined (counted as failure by the controller)", async () => {
    const f = createBrowserConfigFetcher("https://x/api/v1", (async () => response(502, undefined)) as any);
    const r = await f({ appKey: AppExperienceKey.CUSTOMER, platform: "web" as any, version: null, etag: null, reason: "timer" });
    assert.equal(r.status, 502);
    assert.equal(r.body, undefined);
  });
});

describe("createWebAppExperience lifecycle", () => {
  test("visibility hidden stops polling; visible refreshes once; online refreshes; dispose removes listeners", async () => {
    const env = new FakeEnv();
    const doc = new FakeTarget();
    const win = new FakeTarget();
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return response(200, body(data()), {});
    }) as any;
    const web = createWebAppExperience({
      appKey: AppExperienceKey.CUSTOMER,
      apiBaseUrl: "https://x/api/v1",
      fetchImpl,
      storage: env.storage,
      doc: doc as any,
      win: win as any,
      controller: { now: () => env.now, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout, random: () => 0.5 },
    });
    void web.start();
    await env.flush();
    assert.equal(calls, 1);
    doc.visibilityState = "hidden";
    doc.emit("visibilitychange");
    await env.advance(20 * 60_000);
    assert.equal(calls, 1, "no polling while hidden");
    doc.visibilityState = "visible";
    doc.emit("visibilitychange");
    await env.flush();
    assert.equal(calls, 2);
    await env.advance(2_000);
    win.emit("online");
    await env.flush();
    assert.equal(calls, 3);
    win.emit("pageshow", { persisted: false });
    await env.flush();
    assert.equal(calls, 3, "normal pageshow: no extra request");
    web.dispose();
    assert.equal(doc.listeners.get("visibilitychange")?.size, 0);
    assert.equal(win.listeners.get("online")?.size, 0);
  });

  test("starting in a hidden tab: one startup request, no polling until visible", async () => {
    const env = new FakeEnv();
    const doc = new FakeTarget();
    doc.visibilityState = "hidden";
    let calls = 0;
    const web = createWebAppExperience({
      appKey: AppExperienceKey.CUSTOMER,
      apiBaseUrl: "https://x/api/v1",
      fetchImpl: (async () => (calls++, response(200, body(data()), {}))) as any,
      storage: env.storage,
      doc: doc as any,
      win: new FakeTarget() as any,
      controller: { now: () => env.now, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout },
    });
    void web.start();
    await env.advance(30 * 60_000);
    assert.equal(calls, 1);
  });
});

describe("browser storage", () => {
  test("falls back to memory when localStorage is missing", () => {
    const s = browserAppExperienceStorage();
    s.setItem("k", "v");
    assert.equal(s.getItem("k"), "v");
    s.removeItem("k");
    assert.equal(s.getItem("k"), null);
  });
});
