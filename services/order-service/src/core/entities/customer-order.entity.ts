import { CustomerOrderStatus } from "@city-market/shared";

export interface CustomerOrder {
  id: string;
  customerId: string;
  status: CustomerOrderStatus;
  subtotal: number;
  deliveryFee: number;
  commissionAmount: number;
  /** What approved offers save on this order (the subtotal is already net of it). */
  offerDiscountAmount?: number;
  totalAmount: number;
  deliveryAddress: string;
  deliveryLatitude?: number;
  deliveryLongitude?: number;
  customerNotes?: string;
  cancellationReason?: string;
  customerDecisionDeadline?: Date;
  createdAt: Date;
  updatedAt: Date;
}
