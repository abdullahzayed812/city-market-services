import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";

// MEM P1-08.8 (audit T31): new-work availability is enforced in exactly one place in
// order-service: createOrder, reached only by POST / (CUSTOMER only). Everything else
// (proposals, cancellations, vendor and delivery events, SLA workers, admin) never asks, so
// work already in progress always continues.

const SRC = path.join(__dirname, "..");
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : files(p);
    return p.endsWith(".ts") ? [p] : [];
  });
const rel = (p: string) => path.relative(SRC, p);
const sources = files(SRC).map((p) => ({ file: rel(p), text: fs.readFileSync(p, "utf8") }));
const using = (needle: RegExp) => sources.filter((s) => needle.test(s.text)).map((s) => s.file).sort();

test("only createOrder calls assertNewWorkAllowed, once", () => {
  assert.deepEqual(using(/\.assertNewWorkAllowed\(/), ["application/services/order.service.ts"]);
  const svc = sources.find((s) => s.file === "application/services/order.service.ts")!.text;
  assert.equal(svc.match(/\.assertNewWorkAllowed\(\)/g)!.length, 1);
  const create = svc.slice(svc.indexOf("async createOrder("));
  const body = create.slice(0, create.indexOf("\n  }\n"));
  assert.match(body, /this\.availability\?\.assertNewWorkAllowed\(\)/);
});

test("the availability client is built only in app.ts, for CUSTOMER", () => {
  assert.deepEqual(using(/new AppAvailabilityClient\(|createAppAvailabilityClient\(/), ["app.ts"]);
  const app = sources.find((s) => s.file === "app.ts")!.text;
  assert.equal(app.match(/createAppAvailabilityClient\(/g)!.length, 1);
  assert.match(app, /appKey: AppExperienceKey\.CUSTOMER/);
  assert.doesNotMatch(app, /AppExperienceKey\.FREE_COURIER/);
});

// POST /quote (MEM Phase 2) is CUSTOMER-only too but writes nothing, so it is not gated:
// quoteOrder never calls assertNewWorkAllowed (checked above: createOrder is the only caller).
test("only POST / and POST /quote carry requireCustomerUser", () => {
  const routes = sources.find((s) => s.file === "presentation/routes/order.routes.ts")!.text;
  const lines = routes.split("\n").filter((l) => l.includes("requireCustomerUser") && !l.trim().startsWith("import"));
  assert.deepEqual(
    lines.map((l) => l.trim()),
    ['router.post("/", requireCustomerUser, controller.create);', 'router.post("/quote", requireCustomerUser, controller.quote);'],
  );
});
