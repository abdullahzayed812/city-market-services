import "./helpers/env";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { AddressInfo } from "net";
import * as mysql from "mysql2/promise";
import jwt from "jsonwebtoken";
import { AdminPermission, VendorApprovalStatus } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { applySchema } from "../infrastructure/database/schema-tools";
import { MarketingRepository } from "../infrastructure/repositories/marketing.repository";
import { createMarketingServices } from "../application/services/marketing-services";
import { createAuthPermissionVerifier } from "../infrastructure/http/auth-permission.verifier";
import { NoCache } from "../infrastructure/cache/redis-cache";
import { CatalogPort, CatalogProduct, MediaPort, VendorInfo, VendorPort } from "../infrastructure/http/service-clients";
import { createApp } from "../app";
import { fakeAuthFetch, makeAdmin, newAuthWorld, serviceToken } from "./helpers/admin-world";
import { PriceChangedConsumer } from "../application/events/price-changed.consumer";

// Phase 2 marketing platform on real MySQL, through HTTP: campaigns, merchant offers and the
// review workflow, overlap and limit rules, price-change auto-pause, internal effective
// offers, the homepage layout and feed, ads. catalog / vendor / media are in-memory fakes.
// Throwaway database marketing_it_*_mkt. Run with MARKETING_TEST_DB_HOST; skipped otherwise.
const host = process.env.MARKETING_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.MARKETING_TEST_DB_PORT ?? 3306),
  user: process.env.MARKETING_TEST_DB_USER ?? "root",
  password: process.env.MARKETING_TEST_DB_PASSWORD ?? "",
};
const dbName = `marketing_it_${randomUUID().replace(/-/g, "").slice(0, 10)}_mkt`;

const NOW = Date.parse("2030-03-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

interface World {
  products: Map<string, CatalogProduct>;
  vendors: Map<string, VendorInfo>;
  images: Map<string, string>; // private key → owner
  promoted: string[];
  deleted: string[];
}

const fakes = (w: World): { catalog: CatalogPort; vendors: VendorPort; media: MediaPort } => ({
  catalog: {
    productsByIds: async (ids) => ids.map((id) => w.products.get(id)).filter((p): p is CatalogProduct => !!p),
    bestSelling: async (_d, limit) => [...w.products.values()].slice(0, limit),
    search: async () => [...w.products.values()],
    globalCategories: async () => [{ id: "c0000000-0000-4000-8000-000000000001", name: "Fruit", iconUrl: null, color: null }],
  },
  vendors: {
    ownVendor: async (authorization) => {
      const claims = jwt.decode(authorization.replace(/^Bearer /, "")) as any;
      return [...w.vendors.values()].find((v) => v.userId === claims?.userId) ?? null;
    },
    vendorsByIds: async (ids) => ids.map((id) => w.vendors.get(id)).filter((v): v is VendorInfo => !!v),
    allVisible: async () => [...w.vendors.values()].filter((v) => v.isActive && v.status !== "SUSPENDED" && v.approvalStatus === "APPROVED"),
    nearby: async () => [...w.vendors.values()],
  },
  media: {
    statOfferImage: async (key) => ({ exists: w.images.has(key), ownerUserId: w.images.get(key) ?? null }),
    signOfferImages: async (keys) => Object.fromEntries(keys.map((k) => [k, `https://signed.test/${k}`])),
    promoteOfferImage: async (key) => {
      w.promoted.push(key);
      return `marketing/${randomUUID()}.webp`;
    },
    deleteObject: async (key) => {
      w.deleted.push(key);
    },
    publicUrl: (key) => (key ? `https://cdn.test/${key}` : null),
  },
});

const vendorUser = (userId: string) => jwt.sign({ userId, role: "VENDOR", email: "v@test" }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
const customerToken = () => jwt.sign({ userId: randomUUID(), role: "CUSTOMER", email: "c@test" }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });

describe("Phase 2 marketing platform on MySQL", { skip: !host && "set MARKETING_TEST_DB_HOST to run" }, () => {
  let conn: mysql.Connection;
  let db: Database;
  let base = "";
  let close: () => Promise<void> = async () => {};
  let consumer: PriceChangedConsumer;
  const rows = async (sql: string, params: unknown[] = []) => (await conn.query<mysql.RowDataPacket[]>(sql, params))[0];

  const w: World = { products: new Map(), vendors: new Map(), images: new Map(), promoted: [], deleted: [] };
  const auth = newAuthWorld();
  const manager = makeAdmin(auth, [AdminPermission.MARKETING_MANAGE]);
  const approver = makeAdmin(auth, [AdminPermission.MARKETING_APPROVE]);
  const appControl = makeAdmin(auth, [AdminPermission.APP_CONTROL]);

  const vendorA = { id: randomUUID(), userId: randomUUID() };
  const vendorB = { id: randomUUID(), userId: randomUUID() };
  const p1 = randomUUID();
  const p2 = randomUUID();
  const pB = randomUUID();

  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const campaignBody = (over: Record<string, unknown> = {}) => ({
    titleAr: "عروض الربيع",
    titleEn: "Spring deals",
    startsAt: iso(NOW - HOUR),
    endsAt: iso(NOW + 20 * DAY),
    participationDeadline: iso(NOW + 10 * DAY),
    maxDiscountPct: 30,
    minDiscountPct: 5,
    maxProductsPerVendor: 2,
    ...over,
  });

  before(async () => {
    conn = await mysql.createConnection(dbConfig);
    await applySchema(conn, dbName);
    db = new Database({ ...dbConfig, database: dbName });
    db.getPool().on("connection", (c: any) => {
      // Non-UTC sessions: every instant must still be stored and compared exactly
      c.query(`SET SESSION time_zone = '+05:30'`);
      c.query(`SET SESSION innodb_lock_wait_timeout = 2`);
    });
    for (const v of [vendorA, vendorB]) {
      w.vendors.set(v.id, {
        id: v.id,
        userId: v.userId,
        shopName: v === vendorA ? "Shop A" : "Shop B",
        storeImage: null,
        type: "GROCERY",
        status: "OPEN",
        isActive: true,
        approvalStatus: VendorApprovalStatus.APPROVED,
        averageRating: 4,
        totalRatings: 10,
        address: null,
      });
    }
    const product = (id: string, vendorId: string, price: number): CatalogProduct => ({
      id,
      vendorId,
      name: `Product ${id.slice(0, 4)}`,
      imageUrl: null,
      price,
      isAvailable: true,
      measurementType: "UNIT",
      weightUnit: null,
      globalCategoryId: "c0000000-0000-4000-8000-000000000001",
    });
    w.products.set(p1, product(p1, vendorA.id, 10));
    w.products.set(p2, product(p2, vendorA.id, 7.5));
    w.products.set(pB, product(pB, vendorB.id, 20));

    const f = fakes(w);
    const marketing = createMarketingServices({ repo: new MarketingRepository(db), ...f, cache: new NoCache(), clock: () => NOW });
    await marketing.ads.ensurePlacements();
    consumer = new PriceChangedConsumer(marketing.offers);
    const app = createApp({
      db,
      cache: new NoCache(),
      clock: () => NOW,
      marketing,
      permissionVerifier: createAuthPermissionVerifier({
        authServiceUrl: "http://auth.test:3001",
        timeoutMs: 2000,
        tokens: { getServiceToken: async () => "svc", invalidate: () => {} },
        fetchImpl: fakeAuthFetch(auth),
      }),
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise<void>((r) => server.close(() => r()));
  });

  after(async () => {
    await close();
    if (db) await db.close();
    if (!conn) return;
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.end();
  });

  let campaignId = "";
  let offerId = "";

  test("permissions: no implicit grants between marketing and App Experience", async () => {
    assert.equal((await call("GET", "/admin/marketing/campaigns", appControl.token)).status, 403);
    assert.equal((await call("POST", "/admin/marketing/campaigns", approver.token, campaignBody())).status, 403);
    assert.equal((await call("GET", "/admin/app-experience", manager.token)).status, 403);
    assert.equal((await call("GET", "/admin/marketing/campaigns", approver.token)).status, 200);
    // Merchant and customer routes refuse each other's tokens and service tokens
    assert.equal((await call("GET", "/merchant/campaigns", customerToken())).status, 403);
    assert.equal((await call("GET", "/customer/home", vendorUser(vendorA.userId))).status, 403);
    assert.equal((await call("GET", "/customer/home", serviceToken("order"))).status, 403);
    assert.equal((await call("POST", "/internal/offers/effective", serviceToken("delivery"), { vendorProductIds: [p1] })).status, 403);
  });

  test("campaign: create, publish (eligible stores notified through the outbox), rules frozen", async () => {
    const created = await call("POST", "/admin/marketing/campaigns", manager.token, campaignBody());
    assert.equal(created.status, 201, created.body?.message);
    campaignId = created.body.data.id;
    assert.equal(created.body.data.status, "DRAFT");
    // A draft is invisible to merchants
    assert.equal((await call("GET", `/merchant/campaigns/${campaignId}`, vendorUser(vendorA.userId))).status, 404);

    const stale = await call("POST", `/admin/marketing/campaigns/${campaignId}/publish`, manager.token, { expectedRevision: 9 });
    assert.equal(stale.status, 409);
    const pub = await call("POST", `/admin/marketing/campaigns/${campaignId}/publish`, manager.token, { expectedRevision: 1 });
    assert.equal(pub.status, 200, pub.body?.message);
    assert.equal(pub.body.data.status, "PUBLISHED");
    const ev = await rows(`SELECT payload FROM app_experience_event_outbox WHERE event_type = 'CAMPAIGN_PUBLISHED'`);
    assert.equal(ev.length, 1);
    const payload = typeof ev[0].payload === "string" ? JSON.parse(ev[0].payload) : ev[0].payload;
    assert.deepEqual([...payload.vendorUserIds].sort(), [vendorA.userId, vendorB.userId].sort());
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM admin_audit_log WHERE entity_type = 'CAMPAIGN' AND entity_id = ?`, [campaignId]))[0].n, 2);

    // Published: the rules merchants rely on can't change
    const frozen = await call("PUT", `/admin/marketing/campaigns/${campaignId}`, manager.token, { ...campaignBody({ maxDiscountPct: 50 }), expectedRevision: 2 });
    assert.equal(frozen.status, 409);
    assert.equal(frozen.body.message, "campaign_rules_frozen");
    const list = await call("GET", "/merchant/campaigns", vendorUser(vendorA.userId));
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    assert.equal(list.body.data[0].submissionBlock, null);
    assert.equal(list.body.data[0].eligibleVendorIds, undefined);
  });

  test("merchant offer: prices from the current catalog, campaign bounds and ownership enforced", async () => {
    const merchant = vendorUser(vendorA.userId);
    const body = (items: unknown[], over: Record<string, unknown> = {}) => ({ campaignId, startsAt: iso(NOW), endsAt: iso(NOW + 5 * DAY), items, ...over });
    // Above the campaign's 30 %
    let r = await call("POST", "/merchant/offers", merchant, body([{ vendorProductId: p1, discountType: "PERCENTAGE", value: 40 }]));
    assert.equal(r.status, 400);
    assert.equal(r.body.message, "offer_discount_above_max");
    // Another store's product looks like a missing one
    r = await call("POST", "/merchant/offers", merchant, body([{ vendorProductId: pB, discountType: "PERCENTAGE", value: 10 }]));
    assert.equal(r.status, 400);
    assert.equal(r.body.message, "offer_product_not_found");
    // Window longer than 30 days / outside the campaign
    r = await call("POST", "/merchant/offers", merchant, body([{ vendorProductId: p1, discountType: "PERCENTAGE", value: 10 }], { endsAt: iso(NOW + 25 * DAY) }));
    assert.equal(r.body.message, "offer_window_outside_campaign");
    // An image key of another user
    r = await call("POST", "/merchant/offers", merchant, body([{ vendorProductId: p1, discountType: "PERCENTAGE", value: 10 }], { imageKey: `offer-images/${vendorB.userId}/${randomUUID()}.webp` }));
    assert.equal(r.body.message, "invalid_image_key");

    const imageKey = `offer-images/${vendorA.userId}/${randomUUID()}.webp`;
    w.images.set(imageKey, vendorA.userId);
    r = await call(
      "POST",
      "/merchant/offers",
      merchant,
      body(
        [
          { vendorProductId: p1, discountType: "PERCENTAGE", value: 20 },
          { vendorProductId: p2, discountType: "FIXED_PRICE", value: 6 },
        ],
        { submit: true, imageKey, titleEn: "Spring" },
      ),
    );
    assert.equal(r.status, 201, r.body?.message);
    offerId = r.body.data.id;
    assert.equal(r.body.data.status, "PENDING_REVIEW");
    const items = await rows(`SELECT vendor_product_id, reference_price, sale_price, discount_pct FROM offer_items WHERE offer_id = ? ORDER BY sale_price`, [offerId]);
    assert.deepEqual(
      items.map((i) => [i.vendor_product_id, Number(i.reference_price), Number(i.sale_price), Number(i.discount_pct)]),
      [
        [p2, 7.5, 6, 20],
        [p1, 10, 8, 20],
      ],
    );
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM app_experience_event_outbox WHERE event_type = 'OFFER_SUBMITTED'`))[0].n, 1);

    // The other store can't see or touch it
    assert.equal((await call("GET", `/merchant/offers/${offerId}`, vendorUser(vendorB.userId))).status, 404);
    assert.equal((await call("POST", `/merchant/offers/${offerId}/withdraw`, vendorUser(vendorB.userId), { expectedRevision: 3 })).status, 404);
  });

  test("one live offer per product; per-vendor product limit", async () => {
    const merchant = vendorUser(vendorA.userId);
    const r = await call("POST", "/merchant/offers", merchant, { campaignId, startsAt: iso(NOW + DAY), endsAt: iso(NOW + 3 * DAY), items: [{ vendorProductId: p1, discountType: "PERCENTAGE", value: 10 }], submit: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.message, "product_already_in_live_offer");
    // Rolled back entirely: no draft left behind
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM offers`))[0].n, 1);

    // Campaign allows 2 products per store; store A already has 2 in its live offer
    const p3 = randomUUID();
    w.products.set(p3, { ...w.products.get(p1)!, id: p3, price: 4 });
    const limit = await call("POST", "/merchant/offers", merchant, { campaignId, startsAt: iso(NOW), endsAt: iso(NOW + DAY), items: [{ vendorProductId: p3, discountType: "PERCENTAGE", value: 10 }], submit: true });
    assert.equal(limit.status, 409);
    assert.equal(limit.body.message, "campaign_product_limit_reached");
  });

  test("concurrent submissions of the same product: exactly one becomes pending", async () => {
    const merchant = vendorUser(vendorB.userId);
    const submit = () =>
      call("POST", "/merchant/offers", merchant, { campaignId, startsAt: iso(NOW), endsAt: iso(NOW + 2 * DAY), items: [{ vendorProductId: pB, discountType: "PERCENTAGE", value: 10 }], submit: true });
    const results = await Promise.all([submit(), submit(), submit()]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => [r.status, r.body?.message])));
    for (const r of results.filter((x) => x.status !== 201)) assert.equal(r.status, 409);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM offers WHERE vendor_id = ? AND status = 'PENDING_REVIEW'`, [vendorB.id]))[0].n, 1);
    // Clean up: withdraw it so later tests see only store A's offer
    const o = (await rows(`SELECT id, revision FROM offers WHERE vendor_id = ? AND status = 'PENDING_REVIEW'`, [vendorB.id]))[0];
    assert.equal((await call("POST", `/merchant/offers/${o.id}/withdraw`, merchant, { expectedRevision: o.revision })).status, 200);
  });

  test("review: approve needs MARKETING_APPROVE and the reviewed revision; image promoted; servable", async () => {
    const current = (await rows(`SELECT revision FROM offers WHERE id = ?`, [offerId]))[0].revision;
    assert.equal((await call("POST", `/admin/marketing/offers/${offerId}/approve`, manager.token, { expectedRevision: current })).status, 403);
    const stale = await call("POST", `/admin/marketing/offers/${offerId}/approve`, approver.token, { expectedRevision: current - 1 });
    assert.equal(stale.status, 409);
    const shortReject = await call("POST", `/admin/marketing/offers/${offerId}/reject`, approver.token, { expectedRevision: current, note: "no" });
    assert.equal(shortReject.status, 400);

    const detail = await call("GET", `/admin/marketing/offers/${offerId}`, approver.token);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.data.currentProducts.every((p: any) => p.priceMatchesReference));

    const ok = await call("POST", `/admin/marketing/offers/${offerId}/approve`, approver.token, { expectedRevision: current, note: "Looks good" });
    assert.equal(ok.status, 200, ok.body?.message);
    assert.equal(ok.body.data.status, "APPROVED");
    assert.equal(ok.body.data.displayStatus, "ACTIVE");
    assert.equal(w.promoted.length, 1);
    assert.match(ok.body.data.imageUrl, /^https:\/\/cdn\.test\/marketing\//);

    const eff = await call("POST", "/internal/offers/effective", serviceToken("order"), { vendorProductIds: [p1, p2, pB] });
    assert.equal(eff.status, 200);
    assert.deepEqual(eff.body.data.items.map((i: any) => [i.vendorProductId, i.salePrice, i.referencePrice]).sort(), [
      [p1, 8, 10],
      [p2, 6, 7.5],
    ].sort());
    const lookup = await call("POST", "/customer/offers/lookup", customerToken(), { productIds: [p1, pB] });
    assert.deepEqual(lookup.body.data.items.map((i: any) => i.vendorProductId), [p1]);
    const offers = await call("GET", "/customer/offers", customerToken());
    assert.equal(offers.body.data.items.length, 2);
    assert.equal(offers.body.data.items[0].shopName, "Shop A");
  });

  test("price change: the offer is paused (PRICE_CHANGED), stops serving; redelivery is a no-op", async () => {
    w.products.get(p1)!.price = 12;
    await consumer.handle({ payload: { vendorProductId: p1, vendorId: vendorA.id, oldPrice: 10, newPrice: 12 } });
    const o = (await rows(`SELECT status, pause_reason, revision FROM offers WHERE id = ?`, [offerId]))[0];
    assert.equal(o.status, "PAUSED");
    assert.equal(o.pause_reason, "PRICE_CHANGED");
    await consumer.handle({ payload: { vendorProductId: p1, vendorId: vendorA.id, oldPrice: 10, newPrice: 12 } });
    assert.equal((await rows(`SELECT revision FROM offers WHERE id = ?`, [offerId]))[0].revision, o.revision);
    const ev = await rows(`SELECT payload FROM app_experience_event_outbox WHERE event_type = 'OFFER_STATUS_CHANGED'`);
    const payloads = ev.map((e) => (typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload)).filter((x) => x.action === "AUTO_PAUSED");
    assert.equal(payloads.length, 1);
    const payload = payloads[0];
    assert.equal(payload.reason, "PRICE_CHANGED");
    assert.equal(payload.vendorUserId, vendorA.userId);
    const eff = await call("POST", "/internal/offers/effective", serviceToken("order"), { vendorProductIds: [p1, p2] });
    assert.equal(eff.body.data.items.length, 0);
    // Neither the merchant nor an admin can just resume it: the price must be re-reviewed
    assert.equal((await call("POST", `/merchant/offers/${offerId}/resume`, vendorUser(vendorA.userId), { expectedRevision: o.revision })).body.message, "offer_not_resumable");
    await assert.rejects(consumer.handle({ payload: { vendorProductId: "nope", newPrice: 1 } }), (e: any) => e.name === "ValidationError" || e.statusCode === 400);
  });

  test("edit puts the offer back to DRAFT with today's prices; resubmit and approve again", async () => {
    const merchant = vendorUser(vendorA.userId);
    const rev = (await rows(`SELECT revision FROM offers WHERE id = ?`, [offerId]))[0].revision;
    const r = await call("PUT", `/merchant/offers/${offerId}`, merchant, {
      expectedRevision: rev,
      campaignId,
      startsAt: iso(NOW),
      endsAt: iso(NOW + 5 * DAY),
      items: [{ vendorProductId: p1, discountType: "PERCENTAGE", value: 25 }],
      submit: true,
    });
    assert.equal(r.status, 200, r.body?.message);
    assert.equal(r.body.data.status, "PENDING_REVIEW");
    assert.equal(r.body.data.items.length, 1);
    assert.equal(r.body.data.items[0].referencePrice, 12);
    assert.equal(r.body.data.items[0].salePrice, 9);
    // The old public image copy is deleted when a new revision replaces it
    assert.equal(w.deleted.length, 1);
    const ok = await call("POST", `/admin/marketing/offers/${offerId}/approve`, approver.token, { expectedRevision: r.body.data.revision });
    assert.equal(ok.status, 200, ok.body?.message);
  });

  test("homepage: default layout until published; draft → publish → rollback; customer feed resolves sections", async () => {
    const customer = customerToken();
    const home0 = await call("GET", "/customer/home", customer);
    assert.equal(home0.status, 200);
    assert.equal(home0.body.data.layoutVersion, 0);
    const types = home0.body.data.sections.map((s: any) => s.type);
    assert.ok(types.includes("OFFERS") && types.includes("STORES"));
    // Store cards show open/closed: the feed carries the shop status
    const storesSection = home0.body.data.sections.find((s: any) => s.type === "STORES");
    assert.ok(storesSection.items.every((v: any) => typeof v.status === "string" && v.status.length > 0));
    const offersSection = home0.body.data.sections.find((s: any) => s.type === "OFFERS");
    assert.equal(offersSection.items[0].offer.salePrice, 9);

    const draft = await call("GET", "/admin/marketing/home", manager.token);
    assert.equal(draft.body.data.isDefault, true);
    const invalid = await call("PUT", "/admin/marketing/home", manager.token, { expectedRevision: 0, sections: [{ id: "x", type: "NOPE" }] });
    assert.equal(invalid.status, 400);
    assert.ok(Array.isArray(invalid.body.data.issues));
    const sections = [
      { id: randomUUID(), type: "SEARCH", style: "LIST", source: { kind: "NONE" } },
      { id: randomUUID(), type: "OFFERS", style: "GRID", limit: 5, title: { ar: "عروض", en: "Deals" }, source: { kind: "OFFERS", mode: "CAMPAIGN", campaignId } },
      { id: randomUUID(), type: "PRODUCTS", style: "GRID", title: { ar: "جديد", en: "New" }, source: { kind: "PRODUCTS", mode: "NEW_ARRIVALS" }, visibility: { platforms: ["ios"] } },
    ];
    const saved = await call("PUT", "/admin/marketing/home", manager.token, { expectedRevision: 0, sections });
    assert.equal(saved.status, 200, saved.body?.message);
    const preview = await call("POST", "/admin/marketing/home/preview", manager.token, {});
    assert.equal(preview.status, 200);
    assert.equal(preview.body.data.sections.length, 3);
    // Not published yet: customers still get the default
    assert.equal((await call("GET", "/customer/home", customer)).body.data.layoutVersion, 0);
    const pub = await call("POST", "/admin/marketing/home/publish", manager.token, { expectedRevision: saved.body.data.draftRevision, note: "v1" });
    assert.equal(pub.status, 200, pub.body?.message);
    assert.equal(pub.body.data.publishedVersion, 1);
    const home1 = await call("GET", "/customer/home", customer);
    assert.equal(home1.body.data.layoutVersion, 1);
    assert.deepEqual(home1.body.data.sections.map((s: any) => s.type), ["SEARCH", "OFFERS", "PRODUCTS"]);
    // Platform visibility is applied per request
    const android = await fetch(`${base}/customer/home`, { headers: { authorization: `Bearer ${customer}`, "x-app-platform": "android" } }).then((r) => r.json() as any);
    assert.deepEqual(android.data.sections.map((s: any) => s.type), ["SEARCH", "OFFERS"]);
    // …also from the header the customer apps actually send (X-Platform)
    const fromClient = await fetch(`${base}/customer/home`, { headers: { authorization: `Bearer ${customer}`, "X-Platform": "android" } }).then((r) => r.json() as any);
    assert.deepEqual(fromClient.data.sections.map((s: any) => s.type), ["SEARCH", "OFFERS"]);

    const rb = await call("POST", "/admin/marketing/home/rollback", manager.token, { version: 1, expectedRevision: pub.body.data.draftRevision });
    assert.equal(rb.status, 200, rb.body?.message);
    assert.equal(rb.body.data.publishedVersion, 2);
    assert.equal((await call("GET", "/admin/marketing/home/versions", manager.token)).body.data.length, 2);
  });

  test("ads: merchant ads only where allowed, URL destinations https only, activation, placement serving", async () => {
    const imageKey = `marketing/${randomUUID()}.webp`;
    const ad = (over: Record<string, unknown> = {}) => ({ placementKey: "CUSTOMER_HOME_HERO", imageKey, startsAt: iso(NOW - HOUR), ...over });
    assert.equal((await call("POST", "/admin/marketing/ads", manager.token, ad({ imageKey: "https://evil.test/x.png" }))).body.message, "invalid_image_key");
    assert.equal((await call("POST", "/admin/marketing/ads", manager.token, ad({ destinationType: "URL", destinationRef: "http://x.test" }))).body.message, "destination_url_must_be_https");
    assert.equal((await call("POST", "/admin/marketing/ads", manager.token, ad({ placementKey: "VENDOR_DASHBOARD_BANNER", source: "MERCHANT", vendorId: vendorA.id }))).body.message, "placement_not_for_merchant_ads");
    const created = await call("POST", "/admin/marketing/ads", manager.token, ad({ source: "MERCHANT", vendorId: vendorA.id, destinationType: "CAMPAIGN", destinationRef: campaignId }));
    assert.equal(created.status, 201, created.body?.message);
    const customer = customerToken();
    assert.equal((await call("GET", "/customer/placements/CUSTOMER_HOME_HERO", customer)).body.data.length, 0);
    const act = await call("POST", `/admin/marketing/ads/${created.body.data.id}/status`, manager.token, { status: "ACTIVE", expectedRevision: 1 });
    assert.equal(act.status, 200, act.body?.message);
    const served = await call("GET", "/customer/placements/CUSTOMER_HOME_HERO", customer);
    assert.equal(served.body.data.length, 1);
    assert.equal(served.body.data[0].sponsored, true);
    // Disabling the placement hides it
    const placements = await call("GET", "/admin/marketing/placements", manager.token);
    const hero = placements.body.data.find((p: any) => p.key === "CUSTOMER_HOME_HERO");
    await call("PUT", "/admin/marketing/placements/CUSTOMER_HOME_HERO", manager.token, { isEnabled: false, expectedRevision: hero.revision });
    assert.equal((await call("GET", "/customer/placements/CUSTOMER_HOME_HERO", customer)).body.data.length, 0);
  });

  test("analytics: batched events counted per day; malformed events dropped", async () => {
    const customer = customerToken();
    const adId = (await rows(`SELECT id FROM ads LIMIT 1`))[0].id;
    const r = await call("POST", "/customer/events", customer, {
      events: [
        { type: "IMPRESSION", entityType: "AD", entityId: adId, placementKey: "CUSTOMER_HOME_HERO" },
        { type: "IMPRESSION", entityType: "AD", entityId: adId, placementKey: "CUSTOMER_HOME_HERO" },
        { type: "CLICK", entityType: "AD", entityId: adId, placementKey: "CUSTOMER_HOME_HERO" },
        { type: "CLICK", entityType: "USER", entityId: adId },
      ],
    });
    assert.equal(r.status, 202);
    assert.equal(r.body.data.accepted, 3);
    const stats = await call("GET", `/admin/marketing/stats?entityType=AD&ids=${adId}&from=2030-03-01&to=2030-03-01`, manager.token);
    assert.deepEqual(stats.body.data, [{ entityId: adId, impressions: 2, clicks: 1, ctr: 50 }]);
  });

  test("withdraw and campaign pause stop serving", async () => {
    const pause = await call("POST", `/admin/marketing/campaigns/${campaignId}/pause`, manager.token, { expectedRevision: 2 });
    assert.equal(pause.status, 200, pause.body?.message);
    assert.equal((await call("POST", "/internal/offers/effective", serviceToken("order"), { vendorProductIds: [p1] })).body.data.items.length, 0);
    const rev = (await rows(`SELECT revision FROM offers WHERE id = ?`, [offerId]))[0].revision;
    const wd = await call("POST", `/merchant/offers/${offerId}/withdraw`, vendorUser(vendorA.userId), { expectedRevision: rev });
    assert.equal(wd.status, 200, wd.body?.message);
    assert.equal(wd.body.data.status, "WITHDRAWN");
  });
});
