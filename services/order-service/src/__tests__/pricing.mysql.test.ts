import "./helpers/env";
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as mysql from "mysql2/promise";
import { CustomerOrderStatus, MeasurementType, ProposalType, VendorOrderStatus } from "@city-market/shared";
import { Database } from "@city-market/shared/node";
import { CustomerOrderRepository } from "../infrastructure/repositories/customer-order.repository";
import { VendorOrderRepository } from "../infrastructure/repositories/vendor-order.repository";
import { VendorOrderItemRepository } from "../infrastructure/repositories/vendor-order-item.repository";
import { OrderItemProposalRepository } from "../infrastructure/repositories/order-item-proposal.repository";
import { OrderStatusHistoryRepository } from "../infrastructure/repositories/order-status-history.repository";
import { CommissionTierRepository } from "../infrastructure/repositories/commission-tier.repository";
import { SettlementRepository } from "../infrastructure/repositories/settlement.repository";
import { CommissionTierService } from "../application/services/commission-tier.service";
import { SettlementService } from "../application/services/settlement.service";
import { OrderService } from "../application/services/order.service";
import { OrderPublisher } from "../infrastructure/messaging/OrderPublisher";
import type { OfferLine, OffersPort } from "../infrastructure/http/marketing-offers-client";
import { storedLineDiscount } from "../application/utils/order-pricing";

// Order pricing characterization on real MySQL (MEM Phase 2 / Phase C gate, D-P1): what an
// order costs at creation, after each proposal type, after a partial delivery failure, and what
// the vendor is settled. The invariants every money path must keep:
//   item.total  = unit price × amount (rounded to the cent)
//   vo.subtotal = vo.total = Σ its items' totals;   commission = the vendor's tier on the subtotal
//   co.subtotal = Σ live vendor orders' subtotals;   co.total = co.subtotal + delivery fee (cash)
//   settlement  = Σ delivered subtotals − Σ their commissions
// catalog / vendor / user / event bus are in-memory fakes. Throwaway database order_it_*.
// Run with ORDER_TEST_DB_HOST (+ _PORT, _USER, _PASSWORD); skipped otherwise.
const host = process.env.ORDER_TEST_DB_HOST;
const dbConfig = {
  host: host ?? "",
  port: Number(process.env.ORDER_TEST_DB_PORT ?? 3306),
  user: process.env.ORDER_TEST_DB_USER ?? "root",
  password: process.env.ORDER_TEST_DB_PASSWORD ?? "",
};
const dbName = `order_it_${randomUUID().replace(/-/g, "").slice(0, 10)}`;

type Product = { id: string; vendorId: string; name: string; price: number; measurementType: MeasurementType };
const V_GLOBAL: string = randomUUID(); // global tiers only
const V_TYPED: string = randomUUID(); // type "Butcher" has its own tier
const V_OWN: string = randomUUID(); // has a vendor-specific tier
const vendors = new Map<string, { id: string; userId: string; shopName: string; type: string; latitude: number; longitude: number }>([
  [V_GLOBAL, { id: V_GLOBAL, userId: randomUUID(), shopName: "Grocer", type: "Supermarket", latitude: 30.05, longitude: 31.24 }],
  [V_TYPED, { id: V_TYPED, userId: randomUUID(), shopName: "Butcher", type: "Butcher", latitude: 30.051, longitude: 31.241 }],
  [V_OWN, { id: V_OWN, userId: randomUUID(), shopName: "Own tier", type: "Supermarket", latitude: 30.052, longitude: 31.242 }],
]);
const products = new Map<string, Product>();
const product = (vendorId: string, price: number, measurementType = MeasurementType.UNIT): Product => {
  const p = { id: randomUUID(), vendorId, name: `P ${products.size + 1}`, price, measurementType };
  products.set(p.id, p);
  return p;
};

let db: Database;
let admin: mysql.Connection;
let service: OrderService;
let settlements: SettlementService;
let repos: { co: CustomerOrderRepository; vo: VendorOrderRepository; items: VendorOrderItemRepository; proposals: OrderItemProposalRepository };
const events: { type: string; payload: any }[] = [];
// What marketing-service serves (keyed by product); `down` = it can't be reached
const offerLines = new Map<string, OfferLine>();
let offersDown = false;
const offersPort: OffersPort = {
  effective: async (ids) => {
    if (offersDown) throw new Error("ECONNREFUSED");
    return new Map(ids.filter((id) => offerLines.has(id)).map((id) => [id, offerLines.get(id)!]));
  },
};
const offerFor = (p: Product, salePrice: number, over: Partial<OfferLine> = {}): OfferLine => {
  const line: OfferLine = {
    vendorProductId: p.id,
    offerId: randomUUID(),
    offerRevision: 3,
    vendorId: p.vendorId,
    referencePrice: p.price,
    salePrice,
    discountPct: Math.round((1 - salePrice / p.price) * 100),
    endsAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...over,
  };
  offerLines.set(p.id, line);
  return line;
};

const customer = randomUUID();
type Line = { p: Product; quantity?: number; weightGrams?: number };
const body = (items: Line[], quoteHash?: string) => ({
  customerId: customer,
  deliveryAddress: "Somewhere 1",
  deliveryLatitude: 30.06,
  deliveryLongitude: 31.25,
  items: items.map((i) => ({ vendorProductId: i.p.id, quantity: i.quantity, weightGrams: i.weightGrams })),
  quoteHash,
});
const order = (items: Line[], quoteHash?: string) => service.createOrder(body(items, quoteHash), undefined);
const quote = (items: Line[]) => service.quoteOrder(body(items), undefined);

const money = (n: number) => Math.round(n * 100) / 100;

/** Reads everything back from MySQL and checks the invariants; returns the rows for asserts. */
const check = async (customerOrderId: string) => {
  const co = (await repos.co.findById(customerOrderId))!;
  const vos = await repos.vo.findByCustomerOrder(customerOrderId);
  const tiers = await new CommissionTierRepository(db).findAll();
  let liveSubtotal = 0;
  let liveCommission = 0;
  let liveDiscount = 0;
  const out: Record<string, { subtotal: number; commission: number; discount: number; pct: number | undefined; items: { total: number; unit: number; original: number | null; offerId: string | null }[] }> = {};
  for (const vo of vos) {
    const items = await repos.items.findByVendorOrder(vo.id);
    const sum = money(items.reduce((s, i) => s + Number(i.totalPrice), 0));
    assert.equal(Number(vo.subtotal), sum, `vendor order ${vo.vendorId}: subtotal = Σ item totals`);
    assert.equal(Number(vo.totalAmount), Number(vo.subtotal), "vendor order total = subtotal");
    assert.equal(Number(vo.offerDiscountAmount ?? 0), money(items.reduce((s, i) => s + storedLineDiscount(i), 0)), "vendor offer saving = Σ line savings");
    for (const i of items) if (i.offerId) assert.ok(Number(i.unitPrice) < Number(i.originalUnitPrice), "offer line: sale price below the regular price");
    const v = vendors.get(vo.vendorId)!;
    const scoped = tiers.filter((t) => t.vendorId === vo.vendorId);
    const typed = tiers.filter((t) => t.vendorType === v.type && !t.vendorId);
    const scope = scoped.length ? scoped : typed.length ? typed : tiers.filter((t) => !t.vendorId && !t.vendorType);
    const tier = scope.find((t) => Number(vo.subtotal) >= Number(t.minAmount) && (t.maxAmount === null || Number(vo.subtotal) < Number(t.maxAmount)));
    assert.equal(Number(vo.commissionPercentage ?? 0), Number(tier?.percentage ?? 0), `vendor order ${v.shopName}: the vendor's own tier`);
    assert.equal(Number(vo.commissionAmount), money((Number(vo.subtotal) * Number(tier?.percentage ?? 0)) / 100), "commission = tier % of subtotal");
    if (vo.status !== VendorOrderStatus.CANCELLED) {
      liveSubtotal += Number(vo.subtotal);
      liveCommission += Number(vo.commissionAmount);
      liveDiscount += Number(vo.offerDiscountAmount ?? 0);
    }
    out[vo.vendorId] = {
      subtotal: Number(vo.subtotal),
      commission: Number(vo.commissionAmount),
      discount: Number(vo.offerDiscountAmount ?? 0),
      pct: vo.commissionPercentage,
      items: items.map((i) => ({ total: Number(i.totalPrice), unit: Number(i.unitPrice), original: i.originalUnitPrice ?? null, offerId: i.offerId ?? null })),
    };
  }
  assert.equal(Number(co.subtotal), money(liveSubtotal), "customer subtotal = Σ live vendor subtotals");
  assert.equal(Number(co.commissionAmount), money(liveCommission), "customer commission = Σ live vendor commissions");
  assert.equal(Number(co.offerDiscountAmount ?? 0), money(liveDiscount), "customer offer saving = Σ live vendor savings");
  assert.equal(Number(co.totalAmount), money(Number(co.subtotal) + Number(co.deliveryFee)), "cash to collect = subtotal + delivery fee");
  return { co, vos, byVendor: out };
};

const itemsOf = async (customerOrderId: string, vendorId: string) => {
  const vo = (await repos.vo.findByCustomerOrder(customerOrderId)).find((v) => v.vendorId === vendorId)!;
  return { vo, items: await repos.items.findByVendorOrder(vo.id) };
};
const pendingProposal = async (itemId: string) => (await repos.proposals.findByVendorOrderItem(itemId)).find((p) => p.status === "PENDING")!;

describe("order pricing on MySQL (characterization)", { skip: !host }, () => {
  before(async () => {
    admin = await mysql.createConnection({ ...dbConfig, multipleStatements: true });
    await admin.query(`CREATE DATABASE \`${dbName}\``);
    await admin.query(`USE \`${dbName}\``);
    const schema = fs.readFileSync(path.join(__dirname, "../infrastructure/database/schema.sql"), "utf8");
    for (const stmt of schema.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await admin.query(stmt);
    // Global: 10% below 100, 8% from 100. Butcher type: 5%. V_OWN: 2%.
    await admin.query(
      `INSERT INTO commission_tiers (id, vendor_id, vendor_type, min_amount, max_amount, percentage) VALUES
       (UUID(), NULL, NULL, 0, 100, 10), (UUID(), NULL, NULL, 100, NULL, 8),
       (UUID(), NULL, 'Butcher', 0, NULL, 5), (UUID(), ?, NULL, 0, NULL, 2)`,
      [V_OWN],
    );
    db = new Database({ ...dbConfig, database: dbName });
    repos = { co: new CustomerOrderRepository(db), vo: new VendorOrderRepository(db), items: new VendorOrderItemRepository(db), proposals: new OrderItemProposalRepository(db) };
    const bus = { publish: async (e: any) => void events.push({ type: e.type, payload: e.payload }) };
    const catalog = { getVendorProduct: async (id: string) => ({ ...products.get(id)!, isAvailable: true, stockQuantity: 1000, stockWeightGrams: 1_000_000, reservedWeightGrams: 0 }) };
    const vendorClient = { getVendor: async (id: string) => vendors.get(id) ?? null };
    service = new OrderService(
      repos.co,
      repos.vo,
      repos.items,
      repos.proposals,
      new OrderStatusHistoryRepository(db),
      catalog as any,
      vendorClient as any,
      new OrderPublisher(bus as any),
      new CommissionTierService(new CommissionTierRepository(db)),
      db,
      { hasActivePenalty: async () => false } as any,
      undefined,
      offersPort,
    );
    settlements = new SettlementService(new SettlementRepository(db), repos.vo, db);
  });

  after(async () => {
    await db?.close();
    await admin?.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await admin?.end();
  });

  beforeEach(() => {
    events.length = 0;
    offerLines.clear();
    offersDown = false;
  });

  test("create: unit and weight lines, per-vendor commission tiers, delivery fee in the total", async () => {
    const rice = product(V_GLOBAL, 12.5); // × 3 = 37.50
    const oil = product(V_GLOBAL, 70); // × 1 = 70 → vendor 107.50 ≥ 100 → 8 %
    const beef = product(V_TYPED, 320, MeasurementType.WEIGHT); // 750 g = 240.00 → Butcher 5 %
    const tea = product(V_OWN, 19.99); // × 2 = 39.98 → own 2 %
    const r = await order([{ p: rice, quantity: 3 }, { p: oil, quantity: 1 }, { p: beef, weightGrams: 750 }, { p: tea, quantity: 2 }]);
    const { co, byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_GLOBAL].subtotal, 107.5);
    assert.equal(byVendor[V_GLOBAL].commission, 8.6);
    assert.equal(byVendor[V_TYPED].subtotal, 240);
    assert.equal(byVendor[V_TYPED].commission, 12);
    assert.equal(byVendor[V_OWN].subtotal, 39.98);
    assert.equal(byVendor[V_OWN].commission, 0.8);
    assert.equal(Number(co.subtotal), 387.48);
    assert.ok(Number(co.deliveryFee) >= 5 && Number(co.deliveryFee) <= 45);
    assert.equal(co.status, CustomerOrderStatus.DRAFT);
  });

  test("create: weight lines with a fractional cent round per line, and the subtotal is the sum of the lines", async () => {
    const cheese = product(V_GLOBAL, 12.5, MeasurementType.WEIGHT); // 750 g = 9.375 per line
    const olives = product(V_GLOBAL, 12.5, MeasurementType.WEIGHT);
    const r = await order([{ p: cheese, weightGrams: 750 }, { p: olives, weightGrams: 750 }]);
    const { byVendor } = await check(r.order.id);
    assert.deepEqual(byVendor[V_GLOBAL].items.map((i) => i.total).sort(), [9.38, 9.38]);
    assert.equal(byVendor[V_GLOBAL].subtotal, 18.76);
  });

  test("quantity reduction accepted: line, vendor and order totals follow; the vendor keeps its own tier", async () => {
    const lamb = product(V_TYPED, 50); // × 4 = 200 → 5 %
    const r = await order([{ p: lamb, quantity: 4 }]);
    const { items } = await itemsOf(r.order.id, V_TYPED);
    await service.proposeChanges(items[0].vendorOrderId, [{ itemId: items[0].id, type: ProposalType.QUANTITY_REDUCTION, proposedQuantity: 1 }]);
    await service.acceptProposal((await pendingProposal(items[0].id)).id);
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_TYPED].subtotal, 50);
    assert.equal(byVendor[V_TYPED].commission, 2.5);
  });

  test("weight adjustment within tolerance: priced at the actual weight at once, no customer decision", async () => {
    const mince = product(V_OWN, 200, MeasurementType.WEIGHT); // 1000 g = 200
    const r = await order([{ p: mince, weightGrams: 1000 }]);
    const { items } = await itemsOf(r.order.id, V_OWN);
    await service.proposeChanges(items[0].vendorOrderId, [{ itemId: items[0].id, type: ProposalType.WEIGHT_ADJUSTMENT, requestedWeightGrams: 1000, proposedWeightGrams: 950 }]);
    assert.equal(await pendingProposal(items[0].id), undefined);
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_OWN].subtotal, 190);
    assert.equal(byVendor[V_OWN].commission, 3.8);
  });

  test("weight adjustment above tolerance accepted: priced at the actual weight", async () => {
    const liver = product(V_TYPED, 300, MeasurementType.WEIGHT); // 1000 g = 300
    const r = await order([{ p: liver, weightGrams: 1000 }]);
    const { items } = await itemsOf(r.order.id, V_TYPED);
    await service.proposeChanges(items[0].vendorOrderId, [{ itemId: items[0].id, type: ProposalType.WEIGHT_ADJUSTMENT, requestedWeightGrams: 1000, proposedWeightGrams: 800 }]);
    await service.acceptProposal((await pendingProposal(items[0].id)).id);
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_TYPED].subtotal, 240);
    assert.equal(byVendor[V_TYPED].commission, 12);
  });

  test("unavailable accepted: the line costs nothing and leaves the totals", async () => {
    const a = product(V_GLOBAL, 30);
    const b = product(V_GLOBAL, 20);
    const r = await order([{ p: a, quantity: 1 }, { p: b, quantity: 2 }]); // 70
    const { items } = await itemsOf(r.order.id, V_GLOBAL);
    const line = items.find((i) => i.vendorProductId === a.id)!;
    await service.proposeChanges(line.vendorOrderId, [{ itemId: line.id, type: ProposalType.UNAVAILABLE }]);
    await service.acceptProposal((await pendingProposal(line.id)).id);
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_GLOBAL].subtotal, 40);
    assert.equal(byVendor[V_GLOBAL].commission, 4);
    const after = (await repos.items.findById(line.id))!;
    assert.equal(Number(after.totalPrice), 0);
    assert.equal(after.quantity ?? 0, 0);
  });

  test("proposal rejected: prices unchanged", async () => {
    const p = product(V_OWN, 15);
    const r = await order([{ p, quantity: 4 }]);
    const { items } = await itemsOf(r.order.id, V_OWN);
    await service.proposeChanges(items[0].vendorOrderId, [{ itemId: items[0].id, type: ProposalType.QUANTITY_REDUCTION, proposedQuantity: 2 }]);
    await service.rejectProposal((await pendingProposal(items[0].id)).id, false);
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_OWN].subtotal, 60);
  });

  test("partial delivery failure: the failed vendor leaves the order totals; the rest is unchanged", async () => {
    const x = product(V_GLOBAL, 40);
    const y = product(V_TYPED, 100);
    const r = await order([{ p: x, quantity: 1 }, { p: y, quantity: 1 }]);
    const vos = await repos.vo.findByCustomerOrder(r.order.id);
    for (const vo of vos) await repos.vo.updateStatus(vo.id, VendorOrderStatus.PICKED_UP);
    await repos.co.updateStatus(r.order.id, CustomerOrderStatus.IN_DELIVERY);
    const failed = vos.find((v) => v.vendorId === V_GLOBAL)!;
    await service.cancelOrderDueToDeliveryFailure(r.order.id, "Shop closed", [failed.id]);
    const { co } = await check(r.order.id);
    assert.equal(Number(co.subtotal), 100);
    assert.equal(Number(co.commissionAmount), 5);
  });

  test("settlement pays Σ delivered subtotals − Σ their commissions", async () => {
    const vendor = V_OWN;
    const p1 = product(vendor, 100);
    const r1 = await order([{ p: p1, quantity: 1 }]); // 100, 2 % = 2
    const r2 = await order([{ p: p1, quantity: 3 }]); // 300, 6
    for (const r of [r1, r2]) for (const vo of await repos.vo.findByCustomerOrder(r.order.id)) await repos.vo.updateStatus(vo.id, VendorOrderStatus.DELIVERED);
    // A day either side: the window is compared in the process time zone, MySQL stores UTC
    const s = await settlements.createSettlement({ vendorId: vendor, periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 86_400_000) } as any);
    assert.equal(Number(s.totalVendorRevenue), 400);
    assert.equal(Number(s.totalCommission), 8);
    assert.equal(Number(s.netPayout), 392);
  });

  // ── Approved offers (D-P1 / D-P3): merchant-funded, applied only at the approved price ──

  test("offer applied: line at the sale price, regular price kept; vendor net, commission on net, cash = net + fee", async () => {
    const milk = product(V_GLOBAL, 40); // regular 2 × 40 = 80
    const bread = product(V_GLOBAL, 10); // no offer
    const line = offerFor(milk, 30); // 25 % off
    const r = await order([{ p: milk, quantity: 2 }, { p: bread, quantity: 1 }]);
    const { co, byVendor } = await check(r.order.id);
    const milkLine = byVendor[V_GLOBAL].items.find((i) => i.offerId)!;
    assert.deepEqual(milkLine, { total: 60, unit: 30, original: 40, offerId: line.offerId });
    assert.equal(byVendor[V_GLOBAL].subtotal, 70); // 60 + 10 net
    assert.equal(byVendor[V_GLOBAL].discount, 20);
    assert.equal(byVendor[V_GLOBAL].commission, 7); // 10 % of the net 70
    assert.equal(Number(co.offerDiscountAmount), 20);
    assert.equal(Number(co.totalAmount), money(70 + Number(co.deliveryFee)));
    const stored = (await repos.items.findByVendorOrder(r.vendorOrders[0].id)).find((i) => i.offerId)!;
    assert.equal(stored.offerRevision, 3);
  });

  test("weight offer: the sale price is per kg", async () => {
    const beef = product(V_TYPED, 400, MeasurementType.WEIGHT);
    offerFor(beef, 300);
    const r = await order([{ p: beef, weightGrams: 1500 }]); // 450 instead of 600
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_TYPED].subtotal, 450);
    assert.equal(byVendor[V_TYPED].discount, 150);
    assert.equal(byVendor[V_TYPED].commission, 22.5); // Butcher 5 %
  });

  test("not applied: price changed since approval, offer ended, another store's line, or not cheaper", async () => {
    const a = product(V_GLOBAL, 50);
    offerFor(a, 40, { referencePrice: 45 }); // approved at 45, the product costs 50 now
    const b = product(V_GLOBAL, 50);
    offerFor(b, 40, { endsAt: new Date(Date.now() - 1000).toISOString() });
    const c = product(V_GLOBAL, 50);
    offerFor(c, 40, { vendorId: V_OWN });
    const d = product(V_GLOBAL, 50);
    offerFor(d, 50);
    const r = await order([a, b, c, d].map((p) => ({ p, quantity: 1 })));
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_GLOBAL].subtotal, 200);
    assert.equal(byVendor[V_GLOBAL].discount, 0);
    assert.ok(byVendor[V_GLOBAL].items.every((i) => i.offerId === null && i.original === null));
  });

  test("quote = order: same lines and totals; the quoteHash is accepted", async () => {
    const tea = product(V_OWN, 25);
    offerFor(tea, 20);
    const items = [{ p: tea, quantity: 3 }];
    const q = await quote(items);
    assert.equal(q.subtotal, 60);
    assert.equal(q.offerDiscountAmount, 15);
    assert.deepEqual(
      q.vendors[0].items.map((i: any) => [i.unitPrice, i.originalUnitPrice, i.totalPrice]),
      [[20, 25, 60]],
    );
    const r = await order(items, q.quoteHash);
    const { co } = await check(r.order.id);
    assert.equal(Number(co.subtotal), q.subtotal);
    assert.equal(Number(co.totalAmount), q.totalAmount);
    assert.equal(Number(co.deliveryFee), q.deliveryFee);
  });

  test("the price changed after the quote (offer ended, marketing down): 409 prices_changed, nothing written", async () => {
    const jam = product(V_GLOBAL, 30);
    const line = offerFor(jam, 24);
    const items = [{ p: jam, quantity: 1 }];
    const q = await quote(items);
    const before = (await admin.query("SELECT COUNT(*) AS n FROM customer_orders"))[0] as any[];
    offerLines.delete(line.vendorProductId);
    await assert.rejects(order(items, q.quoteHash), (e: any) => e.statusCode === 409 && e.message === "prices_changed");
    offerFor(jam, 24);
    offersDown = true;
    await assert.rejects(order(items, q.quoteHash), (e: any) => e.statusCode === 409 && e.message === "prices_changed");
    const after = (await admin.query("SELECT COUNT(*) AS n FROM customer_orders"))[0] as any[];
    assert.equal(after[0].n, before[0].n);
  });

  test("marketing unreachable without a quote: regular prices; the quote says offers were unavailable", async () => {
    const oil = product(V_GLOBAL, 80);
    offerFor(oil, 60);
    offersDown = true;
    const q = await quote([{ p: oil, quantity: 1 }]);
    assert.equal(q.offersUnavailable, true);
    assert.equal(q.subtotal, 80);
    const r = await order([{ p: oil, quantity: 1 }]);
    const { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_GLOBAL].subtotal, 80);
  });

  test("proposals on offer lines keep the sale price; the saving follows the new amount", async () => {
    const eggs = product(V_OWN, 6); // sale 5
    offerFor(eggs, 5);
    const chicken = product(V_OWN, 200, MeasurementType.WEIGHT); // sale 150 / kg
    offerFor(chicken, 150);
    const r = await order([{ p: eggs, quantity: 10 }, { p: chicken, weightGrams: 1000 }]); // 50 + 150, saving 10 + 50
    let { byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_OWN].subtotal, 200);
    assert.equal(byVendor[V_OWN].discount, 60);
    const { items } = await itemsOf(r.order.id, V_OWN);
    const eggLine = items.find((i) => i.vendorProductId === eggs.id)!;
    const chickenLine = items.find((i) => i.vendorProductId === chicken.id)!;
    await service.proposeChanges(eggLine.vendorOrderId, [
      { itemId: eggLine.id, type: ProposalType.QUANTITY_REDUCTION, proposedQuantity: 6 },
      { itemId: chickenLine.id, type: ProposalType.WEIGHT_ADJUSTMENT, requestedWeightGrams: 1000, proposedWeightGrams: 800 },
    ]);
    await service.acceptProposal((await pendingProposal(eggLine.id)).id);
    await service.acceptProposal((await pendingProposal(chickenLine.id)).id);
    ({ byVendor } = await check(r.order.id));
    assert.equal(byVendor[V_OWN].subtotal, 150); // 6 × 5 + 0.8 kg × 150
    assert.equal(byVendor[V_OWN].discount, 46); // 6 × 1 + 0.8 × 50
    assert.equal(byVendor[V_OWN].commission, 3); // 2 % of the net
    assert.ok(byVendor[V_OWN].items.every((i) => i.offerId !== null));
  });

  test("an offer line that becomes unavailable saves nothing and costs nothing", async () => {
    const x = product(V_GLOBAL, 20);
    offerFor(x, 15);
    const y = product(V_GLOBAL, 30);
    const r = await order([{ p: x, quantity: 2 }, { p: y, quantity: 1 }]); // 30 + 30, saving 10
    const { items } = await itemsOf(r.order.id, V_GLOBAL);
    const line = items.find((i) => i.vendorProductId === x.id)!;
    await service.proposeChanges(line.vendorOrderId, [{ itemId: line.id, type: ProposalType.UNAVAILABLE }]);
    await service.acceptProposal((await pendingProposal(line.id)).id);
    const { co, byVendor } = await check(r.order.id);
    assert.equal(byVendor[V_GLOBAL].subtotal, 30);
    assert.equal(byVendor[V_GLOBAL].discount, 0);
    assert.equal(Number(co.offerDiscountAmount), 0);
  });

  test("settlement of offer orders pays the merchant the net amount (merchant-funded)", async () => {
    const vendorId = V_TYPED;
    const lamb = product(vendorId, 100);
    offerFor(lamb, 80);
    const r = await order([{ p: lamb, quantity: 5 }]); // 400 net (saving 100), Butcher 5 % = 20
    for (const vo of await repos.vo.findByCustomerOrder(r.order.id)) await repos.vo.updateStatus(vo.id, VendorOrderStatus.DELIVERED);
    const s = await settlements.createSettlement({ vendorId, periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 86_400_000) } as any);
    assert.equal(Number(s.totalVendorRevenue), 400);
    assert.equal(Number(s.totalCommission), 20);
    assert.equal(Number(s.netPayout), 380);
  });
});
