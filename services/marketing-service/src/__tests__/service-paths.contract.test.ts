import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { HttpServiceClients } from "../infrastructure/http/service-clients";

// Every path marketing-service calls on catalog/vendor/media must be a route those services
// actually serve (all mount their routers at "/"). Regression: "/vendors/..." paths 404'd, so the
// customer homepage lost its stores/products/offers sections and merchants couldn't be identified.

const SERVICES = path.resolve(__dirname, "../../..");
const routesOf = (service: string) =>
  readdirSync(path.join(SERVICES, service, "src/presentation/routes"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => readFileSync(path.join(SERVICES, service, "src/presentation/routes", f), "utf8"))
    .join("\n");

test("internal calls use routes the target services serve", async () => {
  const calls: Array<{ base: string; method: string; path: string }> = [];
  const server = http.createServer((req, res) => {
    const [base, ...rest] = (req.url ?? "").split("/").filter(Boolean);
    calls.push({ base, method: req.method!.toLowerCase(), path: "/" + rest.join("/").split("?")[0] });
    res.setHeader("Content-Type", "application/json");
    const body = req.url!.includes("promote") ? { key: "k" } : req.url!.includes("/me") ? { id: "v1", isActive: true } : [];
    res.end(JSON.stringify({ success: true, data: body }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const root = `http://127.0.0.1:${port}`;
  try {
    const c = new HttpServiceClients({
      catalogUrl: `${root}/catalog`,
      vendorUrl: `${root}/vendor`,
      mediaUrl: `${root}/media`,
      cdnUrl: "https://cdn.test",
      timeoutMs: 2000,
      tokens: { getServiceToken: async () => "t", invalidate: () => {} },
    } as any);
    await c.productsByIds(["p1"]);
    await c.bestSelling(30, 10);
    await c.search({ available: "true" });
    await c.globalCategories();
    await c.ownVendor("Bearer u");
    await c.vendorsByIds(["v1"]);
    await c.allVisible();
    await c.nearby(30, 31, 10, 5);
    await c.statOfferImage("k");
    await c.signOfferImages(["k"]);
    await c.promoteOfferImage("k").catch(() => undefined);
    await c.deleteObject("k");
  } finally {
    server.close();
  }
  const routes: Record<string, string> = { catalog: routesOf("catalog-service"), vendor: routesOf("vendor-service"), media: routesOf("media-service") };
  assert.ok(calls.length >= 12, `calls: ${calls.length}`);
  for (const call of calls) {
    const declared = new RegExp(`router\\.${call.method}\\(\\s*["']${call.path.replace(/[/.*?]/g, "\\$&")}["']`);
    assert.match(routes[call.base], declared, `${call.method.toUpperCase()} ${call.path} is not a ${call.base}-service route`);
  }
});
