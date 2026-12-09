import { AppExperienceKey, resolveCourierAppKey } from "@city-market/shared";
import { AvailabilityDecision, AvailabilityEnforcement, Logger } from "@city-market/shared/node";

// MEM P1-08.6: may this courier claim this delivery while FREE_COURIER new work is blocked?
//
// D-D: during a FREE_COURIER block a freelance claim is allowed only when the ORIGINAL
// customer order was created before the current continuous block period began. The order's
// creation time comes from order-service (never delivery.createdAt: a delivery is created at
// ORDER_READY and re-pooled on release / SLA expiry, so it is later than the order).
// D-K: blocked with an unknown block start (blockStartedAt null) → refused.
// An order timestamp that can't be read, or that falls in the same stored second as the block
// start (orders.created_at has whole-second precision), is refused too: the claim can't be
// shown to be for a pre-block order. The key comes from the courier row (resolveCourierAppKey), never the client.

/** The FREE_COURIER availability client (AppAvailabilityClient). */
export interface ClaimAvailability {
  readonly enforcement: AvailabilityEnforcement;
  check(): Promise<AvailabilityDecision>;
  unavailableError(d: AvailabilityDecision): Error;
  logWouldBlock(what: string, d: AvailabilityDecision, extra?: Record<string, unknown>): void;
}

/** Creation instant (epoch ms) of a customer order, as order-service stores it; null when unknown. */
export interface OrderCreatedAtSource {
  getCustomerOrderCreatedAt(customerOrderId: string): Promise<number | null>;
}

export type ClaimRefusal =
  | "block_start_unknown"
  | "order_created_at_unavailable"
  | "order_created_at_ambiguous"
  | "order_created_during_block";

/**
 * orders.created_at is a whole-second TIMESTAMP (DEFAULT CURRENT_TIMESTAMP, truncated), so
 * the real creation instant lies in [stored, stored + 1 s). blockStartedAt is exact (ms).
 */
export const ORDER_CREATED_AT_PRECISION_MS = 1000;

/** ISO 8601 with an explicit zone (Z or ±hh:mm). A zone-less string would be read as local time. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** Epoch ms of an order-service createdAt, or null when missing / malformed / zone-less. */
export const parseOrderCreatedAt = (value: unknown): number | null => {
  if (typeof value !== "string" || !ISO_WITH_ZONE.test(value)) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
};

/**
 * D-D, conservatively: allowed only when the order is provably older than the block, i.e.
 * even the latest real instant its stored second allows is before the block start:
 * createdAtMs + 1000 <= blockStartedAtMs. Same stored second as the block start → ambiguous.
 */
export const compareOrderToBlock = (createdAtMs: number, blockStartedAtMs: number): "before" | "ambiguous" | "during" => {
  if (createdAtMs + ORDER_CREATED_AT_PRECISION_MS <= blockStartedAtMs) return "before";
  if (createdAtMs < blockStartedAtMs) return "ambiguous";
  return "during";
};

export class FreelanceClaimGate {
  constructor(
    private readonly availability: ClaimAvailability,
    private readonly orders: OrderCreatedAtSource,
  ) {}

  /** Throws AppUnavailableError (503 app_unavailable) when the claim must be refused. */
  async assertClaimAllowed(courier: { courierType?: string | null }, delivery: { id: string; customerOrderId: string }): Promise<void> {
    if (resolveCourierAppKey(courier) !== AppExperienceKey.FREE_COURIER) return;
    if (this.availability.enforcement === "off") return;
    const d = await this.availability.check();
    if (!d.blockNewWork) return;

    const refusal = await this.refusal(d, delivery.customerOrderId);
    if (refusal === null) {
      Logger.info("[delivery] freelance claim allowed during a FREE_COURIER block: order predates the block", { deliveryId: delivery.id });
      return;
    }
    const log = { deliveryId: delivery.id, customerOrderId: delivery.customerOrderId, reason: refusal, origin: d.origin };
    if (this.availability.enforcement === "shadow") {
      this.availability.logWouldBlock("freelance claim", d, log);
      return;
    }
    Logger.warn(`[delivery] freelance claim refused during a FREE_COURIER block (${refusal})`, log);
    throw this.availability.unavailableError(d);
  }

  private async refusal(d: AvailabilityDecision, customerOrderId: string): Promise<ClaimRefusal | null> {
    if (d.blockStartedAt === null) return "block_start_unknown";
    let createdAt: number | null = null;
    try {
      createdAt = await this.orders.getCustomerOrderCreatedAt(customerOrderId);
    } catch (err) {
      Logger.warn("[delivery] could not read the customer order's creation time", {
        customerOrderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (createdAt === null || !Number.isFinite(createdAt)) return "order_created_at_unavailable";
    const position = compareOrderToBlock(createdAt, d.blockStartedAt);
    if (position === "before") return null;
    if (position === "ambiguous") {
      // Structured, no personal data: ids and the two instants only
      Logger.warn("[delivery] order creation time is within the same second as the FREE_COURIER block start: treated as during the block", {
        customerOrderId,
        reason: "order_created_at_ambiguous",
        orderCreatedAt: new Date(createdAt).toISOString(),
        blockStartedAt: new Date(d.blockStartedAt).toISOString(),
        precisionMs: ORDER_CREATED_AT_PRECISION_MS,
      });
      return "order_created_at_ambiguous";
    }
    return "order_created_during_block";
  }
}
