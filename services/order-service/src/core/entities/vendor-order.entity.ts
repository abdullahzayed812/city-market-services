import { VendorOrderStatus } from "@city-market/shared";

export interface VendorOrder {
  id: string;
  customerOrderId: string;
  vendorId: string;
  /** Snapshot at creation; selects the commission tier on recalculation. */
  vendorType?: string | null;
  vendorUserId?: string;
  status: VendorOrderStatus;
  subtotal: number;
  commissionAmount: number;
  /** Merchant-funded offer saving (the subtotal is already net of it). */
  offerDiscountAmount?: number;
  commissionPercentage?: number;
  totalAmount: number;
  deliveryId?: string;
  settlementId?: string;
  cancellationReason?: string;
  vendorConfirmationDeadline?: Date;
  customerDecisionDeadline?: Date;
  createdAt: Date;
  updatedAt: Date;
}
