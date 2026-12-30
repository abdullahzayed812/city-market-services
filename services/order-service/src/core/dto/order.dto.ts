import { CustomerOrderStatus, VendorOrderStatus } from "@city-market/shared";
import { VendorOrderItem } from "../entities/vendor-order-item.entity";
import { CustomerOrder } from "../entities/customer-order.entity";
import { VendorOrder } from "../entities/vendor-order.entity";
import { OrderItemProposal } from "../entities/order-item-proposal.entity";

export interface CreateOrderItemDto {
  vendorProductId: string;
  quantity?: number;
  weight?: number;
  weightGrams?: number;
}

export interface CreateOrderDto {
  customerId: string;
  items: CreateOrderItemDto[];
  deliveryAddress: string;
  deliveryLatitude?: number;
  deliveryLongitude?: number;
  customerNotes?: string;
  /** From POST /orders/quote: the order is refused (409 prices_changed) if pricing changed since. */
  quoteHash?: string;
}

export interface UpdateCustomerOrderStatusDto {
  status: CustomerOrderStatus;
  notes?: string;
}

export interface UpdateVendorOrderStatusDto {
  status: VendorOrderStatus;
  notes?: string;
  itemWeights?: { itemId: string; actualWeight?: number; actualWeightGrams?: number }[];
}

export interface ProposeChangesDto {
  itemId: string;
  type: "QUANTITY_REDUCTION" | "WEIGHT_ADJUSTMENT" | "UNAVAILABLE";
  proposedQuantity?: number;
  actualQuantity?: number;
  proposedWeight?: number;
  requestedWeightGrams?: number;
  proposedWeightGrams?: number;
}

export interface OrderWithItems {
  order: CustomerOrder & { customerName?: string };
  vendorOrders: (VendorOrder & { items: VendorOrderItem[] })[];
}

export interface VendorOrderWithItemsDto extends VendorOrder {
  items: VendorOrderItem[];
  customerId?: string;
  customerName?: string;
}
