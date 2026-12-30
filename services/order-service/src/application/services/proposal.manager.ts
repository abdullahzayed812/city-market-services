import { PoolConnection } from "mysql2/promise";
import { IVendorOrderRepository } from "../../core/interfaces/vendor-order.repository";
import { IVendorOrderItemRepository } from "../../core/interfaces/vendor-order-item.repository";
import { ICustomerOrderRepository } from "../../core/interfaces/customer-order.repository";
import { IOrderItemProposalRepository } from "../../core/interfaces/order-item-proposal.repository";
import { ProposeChangesDto } from "../../core/dto/order.dto";
import { OrderStateManager } from "./order-state.manager";
import { VendorHttpClient } from "../../infrastructure/http/vendor-http-client";
import { OrderPublisher } from "../../infrastructure/messaging/OrderPublisher";
import {
  VendorOrderStatus,
  CustomerOrderStatus,
  ProposalStatus,
  ProposalType,
  ValidationError,
  NotFoundError,
  MeasurementType,
  PricingStrategyFactory,
  roundMoney,
} from "@city-market/shared";
import { randomUUID } from "crypto";
import { CommissionCalculator } from "../utils/CommissionCalculator";
import { storedLineDiscount } from "../utils/order-pricing";
import { CommissionTierService } from "./commission-tier.service";
import { config } from "../../config/env";

const WEIGHT_TOLERANCE_GRAMS = 100;
const MAX_WEIGHT_DIFFERENCE_THRESHOLD = 0.3;

export class ProposalManager {
  constructor(
    private customerOrderRepo: ICustomerOrderRepository,
    private vendorOrderRepo: IVendorOrderRepository,
    private vendorOrderItemRepo: IVendorOrderItemRepository,
    private proposalRepo: IOrderItemProposalRepository,
    private vendorClient: VendorHttpClient,
    private publisher: OrderPublisher,
    private stateManager: OrderStateManager,
    private commissionTierService: CommissionTierService,
  ) {}

  async propose(vendorOrderId: string, dto: ProposeChangesDto[], connection: PoolConnection): Promise<void> {
    // 1. Fetch vendor order without lock to get customerOrderId
    const vo = await this.vendorOrderRepo.findById(vendorOrderId, connection);
    if (!vo) throw new NotFoundError("vendor_order_not_found");

    // 2. Lock Parent (CustomerOrder) FIRST
    const co = await this.customerOrderRepo.findByIdWithLock(vo.customerOrderId, connection);
    if (!co) throw new NotFoundError("customer_order_not_found");

    // 3. Lock Child (VendorOrder) SECOND
    const lockedVo = await this.vendorOrderRepo.findByIdWithLock(vendorOrderId, connection);
    if (!lockedVo) throw new NotFoundError("vendor_order_not_found");

    let statusChangedToProposal = false;
    let autoAcceptedAny = false;

    for (let item of dto) {
      const existingProposals = await this.proposalRepo.findByVendorOrderItem(item.itemId, connection);
      if (existingProposals.some((p) => p.status === ProposalStatus.PENDING)) {
        throw new ValidationError("vendor_order_item_has_pending_proposal");
      }

      const orderItem = await this.vendorOrderItemRepo.findByIdWithLock(item.itemId, connection);
      if (!orderItem) throw new NotFoundError(`order_item_${item.itemId}_not_found`);

      if (item.type === ProposalType.WEIGHT_ADJUSTMENT && item.proposedWeightGrams) {
        if (!orderItem.requestedWeightGrams) throw new ValidationError(`item_${item.itemId}_is_not_weight_based`);

        const diffGrams = Math.abs(item.proposedWeightGrams - orderItem.requestedWeightGrams);
        const diffRatio = diffGrams / orderItem.requestedWeightGrams;

        if (diffRatio > MAX_WEIGHT_DIFFERENCE_THRESHOLD) {
          throw new ValidationError(`weight_adjustment_exceeds_threshold_for_item_${item.itemId}`);
        }

        // Always update the actual weight and price on the item immediately
        const strategy = PricingStrategyFactory.getStrategy(MeasurementType.WEIGHT);
        const newTotalPrice = roundMoney(strategy.calculateTotal(orderItem.unitPrice, item.proposedWeightGrams));
        await this.vendorOrderItemRepo.update(
          orderItem.id,
          {
            actualWeightGrams: item.proposedWeightGrams,
            totalPrice: newTotalPrice,
          },
          connection,
        );
        autoAcceptedAny = true;

        if (diffGrams <= WEIGHT_TOLERANCE_GRAMS) {
          // Within tolerance: No need to create a proposal for customer approval
          continue;
        }
      }

      const proposal: any = {
        id: randomUUID(),
        vendorOrderItemId: item.itemId,
        type: item.type as ProposalType,
        proposedQuantity: item.proposedQuantity,
        actualQuantity: item.actualQuantity,
        requestedWeightGrams: item.requestedWeightGrams,
        proposedWeightGrams: item.proposedWeightGrams,
        status: ProposalStatus.PENDING,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await this.proposalRepo.create(proposal, connection);

      if (item.type === ProposalType.QUANTITY_REDUCTION && item.proposedQuantity) {
        await this.vendorOrderItemRepo.update(item.itemId, { proposedQuantity: item.proposedQuantity }, connection);
      }

      statusChangedToProposal = true;
    }

    if (autoAcceptedAny) {
      await this.recalculateTotals(vendorOrderId, connection);
    }

    if (statusChangedToProposal) {
      await this.vendorOrderRepo.updateStatus(vendorOrderId, VendorOrderStatus.PROPOSAL_SENT, connection);
      await this.stateManager.recordStatusChange({ vendorOrderId }, VendorOrderStatus.PROPOSAL_SENT, `Proposals sent.`, connection);

      // Cancel vendor confirmation SLA (vendor responded) + schedule customer decision SLA
      this.stateManager.cancelVendorConfirmationSla(vendorOrderId);
      this.stateManager.scheduleCustomerDecisionSla(vendorOrderId, lockedVo.vendorId, lockedVo.customerOrderId, co.customerId).catch(() => {});

      await this.publisher.publishVendorOrderProposed({
        vendorOrderId,
        customerOrderId: lockedVo.customerOrderId,
        vendorId: lockedVo.vendorId,
        customerId: co.customerId,
      });

      await this.customerOrderRepo.updateStatus(lockedVo.customerOrderId, CustomerOrderStatus.WAITING_CUSTOMER_DECISION, connection);
      await this.stateManager.recordStatusChange(
        { customerOrderId: lockedVo.customerOrderId },
        CustomerOrderStatus.WAITING_CUSTOMER_DECISION,
        `Waiting customer decision`,
        connection,
      );
    }
  }

  async accept(proposalId: string, connection: PoolConnection): Promise<void> {
    const proposal = await this.proposalRepo.findByIdWithLock(proposalId, connection);
    if (!proposal) throw new NotFoundError("proposal_not_found");
    if (proposal.status !== ProposalStatus.PENDING) throw new ValidationError("proposal_already_processed");

    const item = await this.vendorOrderItemRepo.findById(proposal.vendorOrderItemId, connection); // Non-locking to find IDs
    if (!item) throw new NotFoundError("vendor_order_item_not_found");
    const vo = await this.vendorOrderRepo.findById(item.vendorOrderId, connection); // Non-locking to find IDs
    if (!vo) throw new NotFoundError("vendor_order_not_found");

    // 1. Lock Parent (CustomerOrder) FIRST
    const co = await this.customerOrderRepo.findByIdWithLock(vo.customerOrderId, connection);
    if (!co) throw new NotFoundError("customer_order_not_found");

    // 2. Lock Child (VendorOrder) SECOND
    const lockedVo = await this.vendorOrderRepo.findByIdWithLock(vo.id, connection);
    if (!lockedVo) throw new NotFoundError("vendor_order_not_found");

    // 3. Lock Item
    const lockedItem = await this.vendorOrderItemRepo.findByIdWithLock(item.id, connection);
    if (!lockedItem) throw new NotFoundError("vendor_order_item_not_found");

    if (proposal.type === ProposalType.QUANTITY_REDUCTION && proposal.proposedQuantity) {
      const diff = lockedItem.quantity! - proposal.proposedQuantity;
      await this.publisher.publishOrderStockReleaseRequested({
        orderId: co.id,
        items: [{ vendorProductId: lockedItem.vendorProductId, quantity: diff, weightGrams: 0 }],
      });

      await this.vendorOrderItemRepo.update(
        lockedItem.id,
        {
          quantity: proposal.proposedQuantity,
          totalPrice: roundMoney(lockedItem.unitPrice * proposal.proposedQuantity),
          proposedQuantity: null as any,
        },
        connection,
      );
    } else if (proposal.type === ProposalType.WEIGHT_ADJUSTMENT && proposal.proposedWeightGrams) {
      await this.publisher.publishOrderStockReleaseRequested({
        orderId: co.id,
        items: [{ vendorProductId: lockedItem.vendorProductId, quantity: 0, weightGrams: lockedItem.requestedWeightGrams! }],
      });
      const strategy = PricingStrategyFactory.getStrategy(MeasurementType.WEIGHT);
      const newTotalPrice = roundMoney(strategy.calculateTotal(lockedItem.unitPrice, proposal.proposedWeightGrams));
      await this.vendorOrderItemRepo.update(
        lockedItem.id,
        {
          actualWeightGrams: proposal.proposedWeightGrams,
          totalPrice: newTotalPrice,
        },
        connection,
      );
    } else if (proposal.type === ProposalType.UNAVAILABLE) {
      await this.publisher.publishOrderStockReleaseRequested({
        orderId: co.id,
        items: [{ vendorProductId: lockedItem.vendorProductId, quantity: lockedItem.quantity || 0, weightGrams: lockedItem.requestedWeightGrams || 0 }],
      });
      await this.vendorOrderItemRepo.update(lockedItem.id, { quantity: 0, requestedWeightGrams: 0, totalPrice: 0, proposedQuantity: null as any }, connection);
    }

    await this.recalculateTotals(lockedVo.id, connection);
    await this.proposalRepo.updateStatus(proposalId, ProposalStatus.ACCEPTED, connection);

    const vendor = await this.vendorClient.getVendor(lockedVo.vendorId);
    await this.publisher.publishProposalAccepted({
      proposalId,
      vendorOrderId: lockedVo.id,
      customerOrderId: co.id,
      vendorId: lockedVo.vendorId,
      customerId: co.customerId,
      vendorUserId: vendor?.userId,
    });

    await this.stateManager.syncVendorOrderStatus(lockedVo.id, connection);
    await this.stateManager.syncCustomerOrderStatus(co.id, connection);
  }

  async reject(proposalId: string, cancelEntireOrder: boolean, connection: PoolConnection): Promise<void> {
    const proposal = await this.proposalRepo.findByIdWithLock(proposalId, connection);
    if (!proposal) throw new NotFoundError("proposal_not_found");
    if (proposal.status !== ProposalStatus.PENDING) throw new ValidationError("proposal_already_processed");

    const item = await this.vendorOrderItemRepo.findById(proposal.vendorOrderItemId, connection);
    if (!item) throw new NotFoundError("vendor_order_item_not_found");
    const vo = await this.vendorOrderRepo.findById(item.vendorOrderId, connection);
    if (!vo) throw new NotFoundError("vendor_order_not_found");

    // 1. Lock Parent (CustomerOrder) FIRST
    const co = await this.customerOrderRepo.findByIdWithLock(vo.customerOrderId, connection);
    if (!co) throw new NotFoundError("customer_order_not_found");

    // 2. Lock Child (VendorOrder) SECOND
    const lockedVo = await this.vendorOrderRepo.findByIdWithLock(vo.id, connection);
    if (!lockedVo) throw new NotFoundError("vendor_order_not_found");

    await this.publisher.publishOrderStockReleaseRequested({
      orderId: co.id,
      items: [{ vendorProductId: item.vendorProductId, quantity: item.quantity || 0, weightGrams: item.requestedWeightGrams || 0 }],
    });

    await this.proposalRepo.updateStatus(proposalId, ProposalStatus.REJECTED, connection);

    const vendor = await this.vendorClient.getVendor(lockedVo.vendorId);
    await this.publisher.publishProposalRejected({
      proposalId,
      vendorOrderId: lockedVo.id,
      customerOrderId: co.id,
      vendorId: lockedVo.vendorId,
      customerId: co.customerId,
      vendorUserId: vendor?.userId,
    });

    if (cancelEntireOrder) {
      await this.cancelOrder(co, connection);
    } else {
      await this.stateManager.syncVendorOrderStatus(lockedVo.id, connection);
      // A shop order cancelled by the rejection no longer counts in what the customer pays
      await this.recalculateTotals(lockedVo.id, connection);
      await this.stateManager.syncCustomerOrderStatus(co.id, connection);
    }
  }

  /**
   * A vendor cancelled their entire sub-order (as opposed to proposing item-level changes).
   * Releases stock, records the reason, recalculates order totals, and — if other vendors are
   * still active on this order — puts the customer order into WAITING_CUSTOMER_DECISION with an
   * SLA timer so the customer can choose to continue without this vendor or cancel everything.
   */
  async handleVendorCancellation(vendorOrderId: string, reason: string | undefined, connection: PoolConnection): Promise<void> {
    const vo = await this.vendorOrderRepo.findById(vendorOrderId, connection);
    if (!vo) return;

    const co = await this.customerOrderRepo.findByIdWithLock(vo.customerOrderId, connection);
    if (!co) return;

    const lockedVo = await this.vendorOrderRepo.findByIdWithLock(vendorOrderId, connection);
    if (!lockedVo) return;

    const items = await this.vendorOrderItemRepo.findByVendorOrder(vendorOrderId, connection);
    for (const item of items) {
      await this.publisher.publishOrderStockReleaseRequested({
        orderId: co.id,
        items: [{ vendorProductId: item.vendorProductId, quantity: item.quantity || 0, weightGrams: item.requestedWeightGrams || 0 }],
      });
    }

    await this.vendorOrderRepo.update(vendorOrderId, { cancellationReason: reason || "Cancelled by vendor" }, connection);

    await this.publisher.publishVendorOrderCancelled({
      vendorOrderId,
      customerOrderId: co.id,
      vendorId: lockedVo.vendorId,
      customerId: co.customerId,
    });

    await this.recalculateTotals(vendorOrderId, connection);

    const siblings = await this.vendorOrderRepo.findByCustomerOrder(co.id, connection);
    const stillActive = siblings.some((s) => s.id !== vendorOrderId && s.status !== VendorOrderStatus.CANCELLED);

    if (stillActive) {
      const deadline = new Date(Date.now() + config.customerDecisionSlaMins * 60_000);
      await this.vendorOrderRepo.setDeadline(vendorOrderId, "customerDecisionDeadline", deadline, connection);
      this.stateManager.scheduleVendorCancellationDecisionSla(vendorOrderId, lockedVo.vendorId, co.id, co.customerId).catch(() => {});
    }
  }

  /**
   * Customer's response to a vendor cancellation: continue with the remaining vendors, or cancel
   * the whole order. Mirrors the two-path branch in reject() for proposal rejections.
   */
  async resolveVendorCancellation(customerOrderId: string, continueOrder: boolean, connection: PoolConnection): Promise<void> {
    const co = await this.customerOrderRepo.findByIdWithLock(customerOrderId, connection);
    if (!co) throw new NotFoundError("customer_order_not_found");

    const vendorOrders = await this.vendorOrderRepo.findByCustomerOrder(customerOrderId, connection);
    const pending = vendorOrders.filter((vo) => vo.status === VendorOrderStatus.CANCELLED && vo.customerDecisionDeadline);
    if (pending.length === 0) throw new ValidationError("no_pending_vendor_cancellation_decision");

    if (continueOrder) {
      for (const vo of pending) {
        await this.vendorOrderRepo.setDeadline(vo.id, "customerDecisionDeadline", null, connection);
        this.stateManager.cancelVendorCancellationDecisionSla(vo.id).catch(() => {});
      }
      await this.stateManager.syncCustomerOrderStatus(co.id, connection);
    } else {
      for (const vo of pending) {
        this.stateManager.cancelVendorCancellationDecisionSla(vo.id).catch(() => {});
      }
      await this.cancelOrder(co, connection);
    }
  }

  async cancelOrder(co: any, connection: PoolConnection) {
    await this.customerOrderRepo.updateStatus(co.id, CustomerOrderStatus.CANCELLED, connection);
    await this.stateManager.recordStatusChange({ customerOrderId: co.id }, CustomerOrderStatus.CANCELLED, "Order cancelled on proposal rejection", connection);
    await this.publisher.publishOrderCancelled(co.id, co.customerId);

    const relatedVendorOrders = await this.vendorOrderRepo.findByCustomerOrder(co.id, connection);
    for (const rvo of relatedVendorOrders) {
      if (rvo.status !== VendorOrderStatus.CANCELLED) {
        // Release reservations for all items in this vendor order
        const items = await this.vendorOrderItemRepo.findByVendorOrder(rvo.id, connection);
        for (const item of items) {
          await this.publisher.publishOrderStockReleaseRequested({
            orderId: co.id,
            items: [{ vendorProductId: item.vendorProductId, quantity: item.quantity || 0, weightGrams: item.requestedWeightGrams || 0 }],
          });
        }

        await this.vendorOrderRepo.updateStatus(rvo.id, VendorOrderStatus.CANCELLED, connection);
        await this.stateManager.recordStatusChange({ vendorOrderId: rvo.id }, VendorOrderStatus.CANCELLED, "Customer order cancelled", connection);
        await this.publisher.publishVendorOrderCancelled({
          vendorOrderId: rvo.id,
          customerOrderId: co.id,
          vendorId: rvo.vendorId,
          customerId: co.customerId,
        });
      }
    }
  }

  async recalculateTotals(vendorOrderId: string, connection: PoolConnection): Promise<void> {
    const vo = await this.vendorOrderRepo.findById(vendorOrderId, connection);
    if (!vo) return;

    // 1. Lock Parent FIRST
    const co = await this.customerOrderRepo.findByIdWithLock(vo.customerOrderId, connection);
    if (!co) return;

    // 2. Lock Child SECOND
    const lockedVo = await this.vendorOrderRepo.findByIdWithLock(vendorOrderId, connection);
    if (!lockedVo) return;

    // On this transaction's connection: a second pool connection could wait forever (pool deadlock)
    const tiers = await this.commissionTierService.getAllTiers(connection);

    const items = await this.vendorOrderItemRepo.findByVendorOrder(vendorOrderId, connection);
    const newSubtotal = roundMoney(items.reduce((sum, item) => sum + Number(item.totalPrice), 0));
    // The vendor's own tier (vendor, then type, then global), as when the order was placed
    const { amount: commissionAmount, percentage: commissionPercentage } = CommissionCalculator.calculate(
      newSubtotal,
      tiers,
      lockedVo.vendorId,
      lockedVo.vendorType ?? undefined,
    );

    // Lines keep their unit price (the offer's sale price when one applied); the saving follows the amounts
    const offerDiscountAmount = roundMoney(items.reduce((sum, item) => sum + storedLineDiscount(item), 0));

    await this.vendorOrderRepo.update(
      vendorOrderId,
      {
        subtotal: newSubtotal,
        totalAmount: newSubtotal,
        commissionAmount,
        commissionPercentage,
        offerDiscountAmount,
      },
      connection,
    );

    const allVo = await this.vendorOrderRepo.findByCustomerOrder(co.id, connection);
    const live = allVo.filter((v) => v.status !== VendorOrderStatus.CANCELLED);
    const customerSubtotal = roundMoney(live.reduce((sum, v) => sum + Number(v.subtotal), 0));
    const customerCommissionAmount = roundMoney(live.reduce((sum, v) => sum + Number(v.commissionAmount), 0));
    const customerOfferDiscount = roundMoney(live.reduce((sum, v) => sum + Number(v.offerDiscountAmount ?? 0), 0));

    await this.customerOrderRepo.update(
      co.id,
      {
        subtotal: customerSubtotal,
        totalAmount: roundMoney(customerSubtotal + Number(co.deliveryFee)),
        commissionAmount: customerCommissionAmount,
        offerDiscountAmount: customerOfferDiscount,
      },
      connection,
    );
  }
}
