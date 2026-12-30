import { PoolConnection } from "mysql2/promise";
import { VendorApprovalStatus } from "@city-market/shared";
import { Vendor, VendorApprovalHistoryEntry } from "../entities/vendor.entity";

export interface VendorRegistrationFields {
  shopName: string;
  shopDescription?: string;
  ownerName: string;
  phone: string;
  address: string;
  latitude: number;
  longitude: number;
  type: string;
  ownerNationalIdUrl: string;
  commercialRegisterUrl: string;
  taxCardUrl: string | null;
}

export interface IVendorRepository {
  create(vendor: Vendor, connection?: PoolConnection): Promise<Vendor>;
  findById(id: string, connection?: PoolConnection): Promise<Vendor | null>;
  findByIdForUpdate(id: string, connection: PoolConnection): Promise<Vendor | null>;
  findByUserId(userId: string): Promise<Vendor | null>;
  /** customerVisible: only active stores that aren't suspended (what non-admin users may see). */
  findAll(limit: number, offset: number, approvalStatus?: VendorApprovalStatus, customerVisible?: boolean): Promise<Vendor[]>;
  /** Approved, active, not suspended stores with coordinates within radiusKm, nearest first. */
  findNearby(lat: number, lng: number, radiusKm: number, limit: number): Promise<Array<Vendor & { distanceKm: number }>>;
  countAll(): Promise<number>;
  findByIds(ids: string[]): Promise<Vendor[]>;
  findByStatus(status: string): Promise<Vendor[]>;
  update(id: string, data: Partial<Vendor>): Promise<void>;
  updateStatus(id: string, status: string, connection?: PoolConnection): Promise<void>;
  updateRating(id: string, averageRating: number, totalRatings: number): Promise<void>;
  // A rejected merchant's corrected application; back to PENDING_REVIEW
  resubmitRegistration(id: string, fields: VendorRegistrationFields, connection: PoolConnection): Promise<void>;
  setApproval(id: string, status: VendorApprovalStatus, note: string | null, connection: PoolConnection): Promise<void>;
  addApprovalHistory(entry: VendorApprovalHistoryEntry, connection: PoolConnection): Promise<void>;
  findApprovalHistory(vendorId: string): Promise<VendorApprovalHistoryEntry[]>;
}
