import { PoolConnection } from "mysql2/promise";
import { ICustomerOrderRepository } from "../../core/interfaces/customer-order.repository";
import { IVendorOrderRepository } from "../../core/interfaces/vendor-order.repository";
import { IVendorOrderItemRepository } from "../../core/interfaces/vendor-order-item.repository";
import { CreateOrderDto } from "../../core/dto/order.dto";
import { CatalogHttpClient, ProductInfo } from "../../infrastructure/http/catalog-http-client";
import { VendorHttpClient } from "../../infrastructure/http/vendor-http-client";
import { OrderPublisher } from "../../infrastructure/messaging/OrderPublisher";
import { OrderStateManager } from "./order-state.manager";
import { AppError, CustomerOrderStatus, VendorOrderStatus, ValidationError, MeasurementType, roundMoney } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { randomUUID } from "crypto";
import { CustomerOrder } from "../../core/entities/customer-order.entity";
import { VendorOrder } from "../../core/entities/vendor-order.entity";
import { VendorOrderItem } from "../../core/entities/vendor-order-item.entity";

import { CommissionCalculator } from "../utils/CommissionCalculator";
import { CommissionTierService } from "./commission-tier.service";
import { DeliveryFeeCalculator } from "../utils/DeliveryFeeCalculator";
import { applicableOffer, priceLine, quoteHash } from "../utils/order-pricing";
import type { OfferLine, OffersPort } from "../../infrastructure/http/marketing-offers-client";

/** An order priced now, before anything is written (what /orders/quote shows, what create stores). */
export interface PricedOrder {
  vendorOrdersData: any[];
  vendorInfosMap: Map<string, any>;
  totalSubtotal: number;
  totalCommissionAmount: number;
  totalOfferDiscount: number;
  deliveryFee: number;
  totalAmount: number;
  quoteHash: string;
  /** marketing-service could not be asked: regular prices only. */
  offersUnavailable: boolean;
}

export class OrderCreationManager {
  constructor(
    private customerOrderRepo: ICustomerOrderRepository,
    private vendorOrderRepo: IVendorOrderRepository,
    private vendorOrderItemRepo: IVendorOrderItemRepository,
    private catalogClient: CatalogHttpClient,
    private vendorClient: VendorHttpClient,
    private publisher: OrderPublisher,
    private stateManager: OrderStateManager,
    private commissionTierService: CommissionTierService,
    /** Approved offers (marketing-service). Absent: regular prices only. */
    private offers?: OffersPort,
    private clock: () => number = Date.now,
  ) {}

  // Reads (catalog, vendor, commission tiers) run before the transaction opens.
  // getAllTiers() reads through the pool, so calling it while holding a transaction
  // connection deadlocked the pool once connectionLimit orders were mid-create: each
  // waited forever for another connection.
  async create(
    dto: CreateOrderDto,
    userId: string | undefined,
    runInTransaction: <T>(fn: (connection: PoolConnection) => Promise<T>) => Promise<T>,
  ): Promise<{ order: CustomerOrder; vendorOrders: (VendorOrder & { items: VendorOrderItem[] })[] }> {
    const priced = await this.price(dto, userId);
    // The customer confirmed a quote: never charge a different price than the one shown
    if (dto.quoteHash !== undefined && dto.quoteHash !== priced.quoteHash) throw new AppError(409, "prices_changed");
    const { vendorOrdersData, vendorInfosMap } = priced;

    // runInTransaction is withTransactionAndEvents: these publishes are queued and go
    // out only after the commit. A failed publish is logged rather than failing the
    // request, so a customer never gets a 500 (and retries) for an order that exists.
    const { customerOrder, createdVendorOrders } = await runInTransaction(async (connection) => {
      const customerOrder = await this.createCustomerOrderRecords(dto, priced, connection);
      const createdVendorOrders = await this.createVendorOrderRecords(customerOrder, vendorOrdersData, vendorInfosMap, connection);

      await this.publisher.publishOrderStockCheckRequested({
        orderId: customerOrder.id,
        items: dto.items,
      });

      for (const vo of createdVendorOrders) {
        const vendorInfo = vendorInfosMap.get(vo.vendorId);
        await this.publisher.publishVendorOrderCreated({
          vendorOrderId: vo.id,
          vendorId: vo.vendorId,
          vendorUserId: vendorInfo?.userId,
          customerOrderId: customerOrder.id,
          customerId: customerOrder.customerId,
        });
      }
      return { customerOrder, createdVendorOrders };
    });

    return { order: customerOrder, vendorOrders: createdVendorOrders };
  }

  /** Prices an order as it would be created now: validation, offers, totals, delivery fee. No writes. */
  async price(dto: CreateOrderDto, userId: string | undefined): Promise<PricedOrder> {
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new ValidationError("order_must_have_at_least_one_item");
    }

    const productInfos = await this.fetchAndValidateProducts(dto, userId);
    const vendorItemsMap = this.groupByVendor(dto, productInfos);

    const vendorInfosMap = new Map<string, any>();
    await Promise.all(
      Array.from(vendorItemsMap.keys()).map(async (vendorId) => {
        vendorInfosMap.set(vendorId, await this.vendorClient.getVendor(vendorId, userId));
      }),
    );

    const { lines, unavailable } = await this.offerLines(productInfos.map((p) => p.id));
    const tiers = await this.commissionTierService.getAllTiers();
    const totals = this.calculateTotals(vendorItemsMap, tiers, vendorInfosMap, lines);

    const vendorLocations = Array.from(vendorInfosMap.values()).map((v) => ({ latitude: v.latitude, longitude: v.longitude }));
    // To the cent, as stored and shown (the calculator returns a raw distance-based amount)
    const deliveryFee = roundMoney(DeliveryFeeCalculator.calculate(dto.deliveryLatitude, dto.deliveryLongitude, vendorLocations));
    const hashLines = totals.vendorOrdersData.flatMap((vo) =>
      vo.items.map((i: any) => ({ vendorProductId: i.vendorProductId, amount: i.quantity ?? i.requestedWeightGrams, unitPrice: i.unitPrice, offerId: i.offerId })),
    );
    return {
      ...totals,
      vendorInfosMap,
      deliveryFee,
      totalAmount: roundMoney(totals.totalSubtotal + deliveryFee),
      quoteHash: quoteHash(hashLines, deliveryFee),
      offersUnavailable: unavailable,
    };
  }

  /** Approved offer lines for the products, or none when marketing-service can't answer (regular prices). */
  private async offerLines(productIds: string[]): Promise<{ lines: Map<string, OfferLine>; unavailable: boolean }> {
    if (!this.offers) return { lines: new Map(), unavailable: false };
    try {
      return { lines: await this.offers.effective(productIds), unavailable: false };
    } catch (err) {
      Logger.warn("[orders] offers unavailable; pricing at regular prices", { reason: err instanceof Error ? err.message : String(err) });
      return { lines: new Map(), unavailable: true };
    }
  }

  private async fetchAndValidateProducts(dto: CreateOrderDto, userId?: string) {
    const productInfos = await Promise.all(dto.items.map((item) => this.catalogClient.getVendorProduct(item.vendorProductId, userId)));

    for (let i = 0; i < productInfos.length; i++) {
      const product = productInfos[i];
      const requestedItem = dto.items[i];

      if (!product) throw new ValidationError("product_not_found");
      if (!product.isAvailable) throw new ValidationError("product_not_available");

      if (product.measurementType === MeasurementType.UNIT) {
        if (requestedItem.weight || requestedItem.weightGrams) {
          throw new ValidationError("unit_product_cannot_have_weight");
        }
        if (!requestedItem.quantity || requestedItem.quantity <= 0) {
          throw new ValidationError("invalid_quantity");
        }
        if (product.stockQuantity < requestedItem.quantity) {
          throw new ValidationError("insufficient_stock");
        }
      } else if (product.measurementType === MeasurementType.WEIGHT) {
        if (requestedItem.quantity) {
          throw new ValidationError("weight_product_cannot_have_quantity");
        }
        const weightGrams = requestedItem.weightGrams || (requestedItem.weight ? Math.round(requestedItem.weight * 1000) : undefined);
        if (!weightGrams || weightGrams <= 0) throw new ValidationError("invalid_weight");

        const availableWeight = (product.stockWeightGrams || 0) - (product.reservedWeightGrams || 0);
        if (availableWeight < weightGrams) throw new ValidationError("insufficient_stock");

        requestedItem.weightGrams = weightGrams;
      }
    }
    return productInfos as ProductInfo[];
  }

  private groupByVendor(dto: CreateOrderDto, productInfos: ProductInfo[]) {
    const vendorItemsMap = new Map<string, { product: ProductInfo; amount: number }[]>();
    for (let i = 0; i < productInfos.length; i++) {
      const product = productInfos[i];
      const requestedItem = dto.items[i];
      const amount = product.measurementType === MeasurementType.UNIT ? requestedItem.quantity! : requestedItem.weightGrams!;
      const vendorItems = vendorItemsMap.get(product.vendorId) || [];
      vendorItems.push({ product, amount });
      vendorItemsMap.set(product.vendorId, vendorItems);
    }
    return vendorItemsMap;
  }

  private calculateTotals(
    vendorItemsMap: Map<string, { product: ProductInfo; amount: number }[]>,
    tiers: any[],
    vendorInfosMap: Map<string, any>,
    offers: Map<string, OfferLine>,
  ) {
    let totalSubtotal = 0;
    let totalCommissionAmount = 0;
    let totalOfferDiscount = 0;
    const vendorOrdersData: any[] = [];
    const now = this.clock();

    for (const [vendorId, items] of vendorItemsMap.entries()) {
      let vendorSubtotal = 0;
      let vendorDiscount = 0;
      const vendorItemsData: VendorOrderItem[] = [];

      for (const item of items) {
        // Each line is rounded to the cent; the vendor subtotal is the sum of the stored lines.
        // An approved offer prices the line at its sale price (merchant-funded: the subtotal is net).
        const line = priceLine(item.product, item.amount, applicableOffer(item.product, offers.get(item.product.id), now));
        vendorSubtotal = roundMoney(vendorSubtotal + line.totalPrice);
        vendorDiscount = roundMoney(vendorDiscount + line.discount);

        vendorItemsData.push({
          id: randomUUID(),
          vendorOrderId: "",
          vendorProductId: item.product.id,
          productName: item.product.name,
          quantity: item.product.measurementType === MeasurementType.UNIT ? item.amount : undefined,
          requestedWeightGrams: item.product.measurementType === MeasurementType.WEIGHT ? item.amount : undefined,
          unitPrice: line.unitPrice,
          totalPrice: line.totalPrice,
          originalUnitPrice: line.originalUnitPrice,
          offerId: line.offerId,
          offerRevision: line.offerRevision,
        } as any);
      }

      const vendorInfo = vendorInfosMap.get(vendorId);
      const { amount: commissionAmount, percentage: commissionPercentage } = CommissionCalculator.calculate(vendorSubtotal, tiers, vendorId, vendorInfo?.type);
      totalSubtotal = roundMoney(totalSubtotal + vendorSubtotal);
      totalCommissionAmount = roundMoney(totalCommissionAmount + commissionAmount);
      totalOfferDiscount = roundMoney(totalOfferDiscount + vendorDiscount);
      vendorOrdersData.push({
        id: randomUUID(),
        vendorId,
        vendorType: vendorInfo?.type ?? null,
        subtotal: vendorSubtotal,
        commissionAmount,
        commissionPercentage,
        totalAmount: vendorSubtotal,
        offerDiscountAmount: vendorDiscount,
        items: vendorItemsData,
      });
    }
    return { totalSubtotal, totalCommissionAmount, totalOfferDiscount, vendorOrdersData };
  }

  private async createCustomerOrderRecords(dto: CreateOrderDto, priced: PricedOrder, connection: PoolConnection): Promise<CustomerOrder> {
    const customerOrder: CustomerOrder = {
      id: randomUUID(),
      customerId: dto.customerId!,
      status: CustomerOrderStatus.DRAFT,
      subtotal: priced.totalSubtotal,
      deliveryFee: priced.deliveryFee,
      totalAmount: priced.totalAmount,
      commissionAmount: priced.totalCommissionAmount,
      offerDiscountAmount: priced.totalOfferDiscount,
      deliveryAddress: dto.deliveryAddress,
      deliveryLatitude: dto.deliveryLatitude,
      deliveryLongitude: dto.deliveryLongitude,
      customerNotes: dto.customerNotes,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const created = await this.customerOrderRepo.create(customerOrder, connection);
    await this.stateManager.recordStatusChange({ customerOrderId: customerOrder.id }, CustomerOrderStatus.DRAFT, undefined, connection);
    return created;
  }

  private async createVendorOrderRecords(customerOrder: CustomerOrder, vendorOrdersData: any[], vendorInfosMap: Map<string, any>, connection: PoolConnection) {
    const createdVendorOrders: (VendorOrder & { items: VendorOrderItem[] })[] = [];

    for (const voData of vendorOrdersData) {
      const vendorOrder: VendorOrder = {
        id: voData.id,
        customerOrderId: customerOrder.id,
        vendorId: voData.vendorId,
        vendorType: voData.vendorType,
        status: VendorOrderStatus.DRAFT,
        subtotal: voData.subtotal,
        commissionAmount: voData.commissionAmount,
        commissionPercentage: voData.commissionPercentage,
        offerDiscountAmount: voData.offerDiscountAmount,
        totalAmount: voData.totalAmount,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await this.vendorOrderRepo.create(vendorOrder, connection);
      await this.stateManager.recordStatusChange({ vendorOrderId: vendorOrder.id }, VendorOrderStatus.DRAFT, undefined, connection);

      const uniqueItems = this.mergeDuplicateItems(voData.items, vendorOrder.id);
      for (const item of uniqueItems) {
        await this.vendorOrderItemRepo.create(item, connection);
      }

      createdVendorOrders.push({ ...vendorOrder, items: uniqueItems });
    }
    return createdVendorOrders;
  }

  private mergeDuplicateItems(items: VendorOrderItem[], vendorOrderId: string): VendorOrderItem[] {
    const mergedItems = new Map<string, VendorOrderItem>();
    for (const item of items) {
      const existing = mergedItems.get(item.vendorProductId);
      if (existing) {
        if (item.quantity) existing.quantity! += item.quantity;
        if (item.requestedWeightGrams) {
          existing.requestedWeightGrams! += item.requestedWeightGrams;
        }
        existing.totalPrice = roundMoney(Number(existing.totalPrice) + Number(item.totalPrice));
      } else {
        item.vendorOrderId = vendorOrderId;
        mergedItems.set(item.vendorProductId, { ...item });
      }
    }
    return Array.from(mergedItems.values());
  }
}
