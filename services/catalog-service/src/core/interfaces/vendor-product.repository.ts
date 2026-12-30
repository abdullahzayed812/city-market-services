import { VendorProduct } from "../entities/vendor-product.entity";
import { VendorProductFilter } from "../dto/vendor-product.dto";

export interface IVendorProductRepository {
  create(product: VendorProduct): Promise<VendorProduct>;
  findAll(limit: number, offset: number): Promise<VendorProduct[]>;
  countAll(): Promise<number>;
  countByFilter(filter: VendorProductFilter): Promise<number>;
  findById(id: string): Promise<VendorProduct | null>;
  findByVendor(vendorId: string, limit: number, offset: number): Promise<VendorProduct[]>;
  findByCategory(categoryId: string, limit: number, offset: number): Promise<VendorProduct[]>;
  findByFilter(filter: VendorProductFilter, limit: number, offset: number): Promise<VendorProduct[]>;
  update(id: string, data: Partial<VendorProduct>): Promise<void>;
  updateStock(id: string, quantity: number, updateAvailability?: boolean): Promise<void>;
  updateWeightStock(id: string, weight: number, updateAvailability?: boolean): Promise<void>;
  updatePrice(id: string, price: number): Promise<void>;
  /**
   * Sets the price and records the change in vendor_product_price_history, in one transaction.
   * Returns the old price, or null when the product doesn't exist or the price didn't change.
   */
  changePrice(id: string, price: number, changedBy: string | null): Promise<{ oldPrice: number; vendorId: string } | null>;
  /** Live (not deleted) products by id, in no particular order. */
  findByIds(ids: string[]): Promise<VendorProduct[]>;
  /** Available products ranked by delivered orders over the last `days` UTC days. */
  findBestSelling(days: number, limit: number): Promise<Array<VendorProduct & { soldOrders: number }>>;
  /** Counts a delivered order's lines once (false = this order was already counted). */
  recordSales(customerOrderId: string, lines: Array<{ vendorProductId: string; units: number; grams: number }>): Promise<boolean>;
  delete(id: string): Promise<void>;
  decrementStock(id: string, quantity: number): Promise<void>;
  decrementWeightStock(id: string, weight: number): Promise<void>;
  reserveStock(id: string, quantity: number, weightGrams: number): Promise<boolean>;
  releaseStock(id: string, quantity: number, weightGrams: number): Promise<void>;
  commitStock(id: string, quantity: number, actualWeightGrams: number, reservedWeightGrams: number): Promise<void>;
  reserveWeightStock(id: string, weight: number): Promise<void>;
  releaseWeightStock(id: string, weight: number): Promise<void>;
  commitWeightStock(id: string, actualWeight: number, reservedWeight: number): Promise<void>;
  bulkAddFromGlobalProducts(
    vendorId: string,
    items: Array<{ globalProductId: string; price?: number; stockQuantity?: number; stockWeightGrams?: number; vendorCategoryId?: string }>,
  ): Promise<{ addedIds: string[]; skippedIds: string[] }>;
}
