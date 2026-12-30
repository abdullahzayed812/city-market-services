import { CustomerOrderStatus, MeasurementType, VendorOrderStatus } from "../enums";
import { ProposalType, ProposalStatus } from "../enums/proposal-enums";

export interface CustomerOrder {
  id: string;
  customerId: string;
  customerName?: string;
  status: CustomerOrderStatus;
  subtotal: number;
  deliveryFee: number;
  commissionAmount: number;
  /** What approved offers save on this order; subtotal and totalAmount are already net of it. */
  offerDiscountAmount?: number;
  totalAmount: number;
  deliveryAddress: string;
  deliveryLatitude?: number;
  deliveryLongitude?: number;
  customerNotes?: string;
  cancellationReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface VendorOrder {
  id: string;
  customerOrderId: string;
  vendorId: string;
  status: VendorOrderStatus;
  subtotal: number;
  commissionAmount: number;
  /** Merchant-funded offer saving; subtotal is already net of it. */
  offerDiscountAmount?: number;
  totalAmount: number;
  deliveryId?: string;
  cancellationReason?: string;
  vendorConfirmationDeadline?: Date;
  customerDecisionDeadline?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface VendorOrderItem {
  id: string;
  vendorOrderId: string;
  vendorProductId: string;
  productName: string;
  unitPrice: number;
  totalPrice: number;
  quantity?: number;
  proposedQuantity?: number;
  measurementType?: MeasurementType;
  requestedWeightGrams?: number;
  actualWeightGrams?: number;
  requestedWeight?: number; // Computed for API (KG)
  actualWeight?: number; // Computed for API (KG)
  /** Regular price when an approved offer priced the line (unitPrice is then the sale price). */
  originalUnitPrice?: number | null;
  offerId?: string | null;
}

export interface OrderItemProposal {
  id: string;
  vendorOrderItemId: string;
  type: ProposalType;
  actualQuantity?: number;
  proposedQuantity?: number;
  requestedWeightGrams?: number;
  proposedWeightGrams?: number;
  proposedWeight?: number; // Computed for API (KG)
  requestedWeight?: number; // Computed for API (KG)
  status: ProposalStatus;
  createdAt: Date;
  updatedAt: Date;
  vendorName?: string;
  productName?: string;
}

export interface OrderWithItems {
  order: CustomerOrder;
  vendorOrders: (VendorOrder & { items: VendorOrderItem[]; vendorName?: string; proposals?: OrderItemProposal[] })[];
}

export interface CreateOrderItemDto {
  vendorProductId: string;
  quantity?: number;
  weightGrams?: number;
}

export interface CreateOrderDto {
  customerId?: string;
  items: CreateOrderItemDto[];
  deliveryAddress: string;
  deliveryLatitude?: number;
  deliveryLongitude?: number;
  customerNotes?: string;
  /** From POST /orders/quote: refused with 409 prices_changed if the prices are no longer the same. */
  quoteHash?: string;
}

export interface UpdateCustomerOrderStatusDto {
  status: CustomerOrderStatus;
  notes?: string;
}

export interface UpdateVendorOrderStatusDto {
  status: VendorOrderStatus;
  notes?: string;
  actualWeightGrams?: number;
}

export interface ProposeChangesDto {
  itemId: string;
  type: ProposalType;
  actualQuantity?: number;
  proposedQuantity?: number;
  requestedWeightGrams?: number;
  proposedWeightGrams?: number;
}

export interface VendorOrderWithItemsDto extends VendorOrder {
  items: VendorOrderItem[];
  customerId?: string;
  customerName?: string;
}
