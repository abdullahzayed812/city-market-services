import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";

// MEM P1-08.8 (audit T31): FREE_COURIER availability is consulted in exactly two places in
// delivery-service: claimDelivery (claim gate, D-D/D-K) and the dispatcher's new-job
// announcement (D-G). Status updates, release, cancellation, office accept / assign, SLA
// workers and event consumers never ask, so work already in progress always continues.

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

test("only claimDelivery uses the claim gate, once", () => {
  const svc = sources.find((s) => s.file === "application/services/delivery.service.ts")!.text;
  assert.equal(svc.match(/claimGate\.assertClaimAllowed\(/g)!.length, 1);
  const claim = svc.slice(svc.indexOf("async claimDelivery("));
  const body = claim.slice(0, claim.indexOf("\n  }\n"));
  assert.match(body, /claimGate\.assertClaimAllowed\(/);
  assert.deepEqual(using(/assertClaimAllowed\(/), ["application/services/delivery.service.ts", "application/services/freelance-claim-gate.ts"]);
});

test("availability is read only by the gate and the dispatcher; one client, built in app.ts, for FREE_COURIER", () => {
  assert.deepEqual(using(/new AppAvailabilityClient\(|createAppAvailabilityClient\(/), ["app.ts"]);
  const app = sources.find((s) => s.file === "app.ts")!.text;
  assert.equal(app.match(/createAppAvailabilityClient\(/g)!.length, 1);
  assert.match(app, /appKey: AppExperienceKey\.FREE_COURIER/);
  assert.doesNotMatch(app, /AppExperienceKey\.CUSTOMER/);
  assert.deepEqual(using(/availability\.check\(|assertNewWorkAllowed\(/), [
    "application/services/freelance-claim-gate.ts",
    "application/services/freelance-dispatcher.ts",
  ]);
});

test("D-G: the dispatcher asks only on the new-job path, and that path is the only DELIVERY_OPEN_TO_FREELANCE producer", () => {
  const d = sources.find((s) => s.file === "application/services/freelance-dispatcher.ts")!.text;
  assert.equal(d.match(/availability\.check\(/g)!.length, 1);
  const notify = d.slice(d.indexOf("async notifyDeliveryOpen("));
  assert.match(notify.slice(0, notify.indexOf("\n  }\n")), /suppressedByBlock\(/);
  assert.deepEqual(using(/publishDeliveryOpenToFreelance\(/), ["application/services/freelance-dispatcher.ts", "infrastructure/messaging/DeliveryPublisher.ts"]);
  // The publisher itself (assigned / status / claim / returned-to-pool events) never asks
  assert.doesNotMatch(sources.find((s) => s.file === "infrastructure/messaging/DeliveryPublisher.ts")!.text, /availability/i);
});
