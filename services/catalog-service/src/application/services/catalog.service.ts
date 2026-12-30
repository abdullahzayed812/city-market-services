import { randomUUID } from "crypto";
import { IVendorProductRepository } from "../../core/interfaces/vendor-product.repository";
import { ICategoryRepository } from "../../core/interfaces/category.repository";
import { IGlobalProductRepository } from "../../core/interfaces/global-product.repository";
import { VendorProduct } from "../../core/entities/vendor-product.entity";
import { GlobalProduct } from "../../core/entities/global-product.entity";
import { CreateVendorProductDto, UpdateVendorProductDto, VendorProductFilter } from "../../core/dto/vendor-product.dto";
import {
  NotFoundError,
  CategoryType,
  MeasurementType,
  WeightUnit,
  EventType,
  ValidationError,
  type BulkAddVendorProductsFromGlobalItem,
  type BulkAddVendorProductsFromGlobalResult,
} from "@city-market/shared";
import { Logger, rabbitMQBus } from "@city-market/shared/node";
import { MediaClient } from "../../infrastructure/http/media-client";

const LOW_STOCK_THRESHOLD_UNITS = 10;
const LOW_STOCK_THRESHOLD_GRAMS = 1000;
const BULK_IMPORT_CONCURRENCY = 5;

export interface BulkGlobalProductImportItem {
  name: string;
  description?: string;
  imageUrl?: string;
}

export interface BulkGlobalProductImportRowResult {
  index: number;
  name: string;
  status: "ok" | "image_failed" | "error";
  globalProductId?: string;
  error?: string;
}

export interface BulkGlobalProductImportResult {
  created: number;
  failed: number;
  results: BulkGlobalProductImportRowResult[];
}

export class CatalogService {
  constructor(
    private vendorProductRepo: IVendorProductRepository,
    private categoryRepo: ICategoryRepository,
    private globalProductRepo: IGlobalProductRepository,
    private mediaClient: MediaClient = new MediaClient(),
  ) {}

  async createVendorProduct(dto: CreateVendorProductDto): Promise<VendorProduct> {
    const globalCat = await this.categoryRepo.findById(dto.globalCategoryId);
    if (!globalCat || globalCat.type !== CategoryType.GLOBAL) {
      throw new Error("invalid_global_category");
    }

    const vendorCat = await this.categoryRepo.findById(dto.vendorCategoryId);
    if (!vendorCat || vendorCat.type !== CategoryType.VENDOR || vendorCat.vendorId !== dto.vendorId) {
      throw new Error("invalid_vendor_category");
    }

    let globalProductId = dto.globalProductId;

    // Backward compatibility: If no globalProductId, create a new GlobalProduct
    if (!globalProductId) {
      const globalProduct: GlobalProduct = {
        id: randomUUID(),
        name: dto.name,
        description: dto.description,
        imageUrl: dto.imageUrl,
        globalCategoryId: dto.globalCategoryId,
        measurementType: dto.measurementType || MeasurementType.UNIT,
        weightUnit: dto.weightUnit,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      await this.globalProductRepo.create(globalProduct);
      globalProductId = globalProduct.id;
    } else {
      const existingGlobal = await this.globalProductRepo.findById(globalProductId);
      if (!existingGlobal) {
        throw new Error("global_product_not_found");
      }
    }

    const product: VendorProduct = {
      id: randomUUID(),
      vendorId: dto.vendorId,
      globalProductId: globalProductId,
      globalCategoryId: dto.globalCategoryId,
      vendorCategoryId: dto.vendorCategoryId,
      name: dto.name,
      description: dto.description,
      price: dto.price,
      stockQuantity: dto.stockQuantity || 0,
      stockWeightGrams: dto.stockWeightGrams || 0,
      imageUrl: dto.imageUrl,
      isAvailable: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any;

    return this.vendorProductRepo.create(product);
  }

  async getVendorProductById(id: string): Promise<VendorProduct> {
    const product = await this.vendorProductRepo.findById(id);
    if (!product) {
      throw new NotFoundError("vendor_product_not_found");
    }
    return product;
  }

  async getAllVendorProducts(
    page: number,
    limit: number,
    globalCategoryId?: string,
    vendorCategoryId?: string,
    vendorId?: string,
    search?: string,
  ): Promise<{ products: VendorProduct[]; total: number }> {
    const offset = (page - 1) * limit;
    const filters: VendorProductFilter = { globalCategoryId, vendorCategoryId, vendorId, search };
    const [products, total] = await Promise.all([this.vendorProductRepo.findByFilter(filters, limit, offset), this.vendorProductRepo.countByFilter(filters)]);
    return { products, total };
  }

  async getVendorProductsByVendor(
    vendorId: string,
    page: number,
    limit: number,
    vendorCategoryId?: string,
  ): Promise<{ products: VendorProduct[]; total: number }> {
    const offset = (page - 1) * limit;
    const filter: VendorProductFilter = { vendorId, vendorCategoryId };
    const [products, total] = await Promise.all([this.vendorProductRepo.findByFilter(filter, limit, offset), this.vendorProductRepo.countByFilter(filter)]);
    return { products, total };
  }

  async getVendorProductsByCategory(categoryId: string, page: number, limit: number): Promise<{ products: VendorProduct[]; total: number }> {
    const offset = (page - 1) * limit;
    const [products, total] = await Promise.all([
      this.vendorProductRepo.findByCategory(categoryId, limit, offset),
      this.vendorProductRepo.countByFilter({ globalCategoryId: categoryId }),
    ]);
    return { products, total };
  }

  async searchVendorProducts(filter: VendorProductFilter, page: number, limit: number): Promise<{ products: VendorProduct[]; total: number }> {
    const offset = (page - 1) * limit;
    const [products, total] = await Promise.all([this.vendorProductRepo.findByFilter(filter, limit, offset), this.vendorProductRepo.countByFilter(filter)]);
    return { products, total };
  }

  async updateVendorProduct(id: string, data: UpdateVendorProductDto, changedBy: string | null = null): Promise<void> {
    const product = await this.getVendorProductById(id);

    if (data.globalCategoryId) {
      const globalCat = await this.categoryRepo.findById(data.globalCategoryId);
      if (!globalCat || globalCat.type !== CategoryType.GLOBAL) {
        throw new Error("invalid_global_category");
      }
    }

    if (data.vendorCategoryId) {
      const vendorCat = await this.categoryRepo.findById(data.vendorCategoryId);
      if (!vendorCat || vendorCat.type !== CategoryType.VENDOR || vendorCat.vendorId !== product.vendorId) {
        throw new Error("invalid_vendor_category");
      }
    }

    if (data.globalProductId) {
      const globalProduct = await this.globalProductRepo.findById(data.globalProductId);
      if (!globalProduct) {
        throw new Error("global_product_not_found");
      }
    }

    // A price change goes through changePrice (history + event); the rest is a plain update
    if (data.price !== undefined && data.price !== null) {
      await this.updateVendorProductPrice(id, Number(data.price), changedBy);
    }
    const vendorUpdate: Partial<VendorProduct> = {
      stockQuantity: data.stockQuantity,
      stockWeightGrams: data.stockWeightGrams,
      isAvailable: (data?.stockQuantity as number) > 0 || (data?.stockWeightGrams as number) > 0,
      vendorCategoryId: data.vendorCategoryId || undefined,
      globalProductId: data.globalProductId || undefined,
    };

    await this.vendorProductRepo.update(id, vendorUpdate);
  }

  async updateVendorStock(id: string, stock: number, updateAvailability?: boolean): Promise<void> {
    await this.getVendorProductById(id);
    await this.vendorProductRepo.updateStock(id, stock, updateAvailability);
  }

  async updateVendorWeightStock(id: string, weight: number, updateAvailability?: boolean): Promise<void> {
    await this.getVendorProductById(id);
    await this.vendorProductRepo.updateWeightStock(id, weight, updateAvailability);
  }

  // MEM marketing: every real price change is recorded and announced. marketing-service pauses
  // any offer on the product (its reference price no longer matches); order-service also refuses
  // to apply an offer whose reference price differs from the current price, so a lost event can
  // never let a stale discount through.
  async updateVendorProductPrice(id: string, price: number, changedBy: string | null = null): Promise<void> {
    if (!Number.isFinite(price) || price <= 0) throw new ValidationError("invalid_price");
    const changed = await this.vendorProductRepo.changePrice(id, price, changedBy);
    if (!changed) {
      await this.getVendorProductById(id); // 404 for a missing product; same price is a no-op
      return;
    }
    try {
      await rabbitMQBus.publish({
        type: EventType.VENDOR_PRODUCT_PRICE_CHANGED,
        payload: { vendorProductId: id, vendorId: changed.vendorId, oldPrice: changed.oldPrice, newPrice: price },
        createdAt: new Date(),
      });
    } catch (error) {
      Logger.error(`[CatalogService] could not announce the price change of ${id}`, error);
    }
  }

  async getVendorProductsByIds(ids: string[]): Promise<VendorProduct[]> {
    return this.vendorProductRepo.findByIds(Array.from(new Set(ids)));
  }

  async getBestSellingProducts(days: number, limit: number) {
    return this.vendorProductRepo.findBestSelling(days, limit);
  }

  async recordDeliveredSales(customerOrderId: string, lines: Array<{ vendorProductId: string; units: number; grams: number }>): Promise<boolean> {
    return this.vendorProductRepo.recordSales(customerOrderId, lines);
  }

  async decrementVendorStock(id: string, amount: number, type: MeasurementType = MeasurementType.UNIT, vendorUserId?: string): Promise<void> {
    // await this.getVendorProductById(id);
    if (type === MeasurementType.UNIT) {
      await this.vendorProductRepo.decrementStock(id, amount);
    } else {
      await this.vendorProductRepo.decrementWeightStock(id, amount);
    }

    // Check for low stock after decrement
    try {
      const product = await this.getVendorProductById(id);
      await this.checkLowStock(product, vendorUserId);
    } catch (error) {
      Logger.error(`Failed to check low stock for product ${id}`, error);
    }
  }

  private async checkLowStock(product: VendorProduct, vendorUserId?: string): Promise<void> {
    let isLow = false;
    let remaining = 0;

    if (product.measurementType === MeasurementType.UNIT) {
      isLow = product.stockQuantity <= LOW_STOCK_THRESHOLD_UNITS;
      remaining = product.stockQuantity;
    } else {
      isLow = (product.stockWeightGrams || 0) <= LOW_STOCK_THRESHOLD_GRAMS;
      remaining = product.stockWeightGrams || 0;
    }

    if (isLow && product.isAvailable) {
      Logger.info(`[CatalogService] Low stock detected for product ${product.name} (${product.id}). Remaining: ${remaining}`);

      await rabbitMQBus.publish({
        type: EventType.LOW_STOCK,
        payload: {
          vendorProductId: product.id,
          vendorId: product.vendorId,
          vendorUserId,
          productName: product.name,
          remaining,
          measurementType: product.measurementType,
        },
        createdAt: new Date(),
      });
    }
  }

  async reserveVendorWeightStock(id: string, weightGrams: number): Promise<void> {
    await this.getVendorProductById(id);
    await this.vendorProductRepo.reserveWeightStock(id, weightGrams);
  }

  async releaseVendorWeightStock(id: string, weightGrams: number): Promise<void> {
    await this.getVendorProductById(id);
    await this.vendorProductRepo.releaseWeightStock(id, weightGrams);
  }

  async commitVendorWeightStock(id: string, actualWeightGrams: number, reservedWeightGrams: number): Promise<void> {
    await this.getVendorProductById(id);
    await this.vendorProductRepo.commitWeightStock(id, actualWeightGrams, reservedWeightGrams);
  }

  async updateVendorProductImage(id: string, imageUrl: string): Promise<void> {
    const product = await this.getVendorProductById(id);
    const globalProduct = await this.globalProductRepo.findById(product.globalProductId);
    await this.globalProductRepo.update(product.globalProductId, { imageUrl });
    await this.mediaClient.deleteOldImage(globalProduct?.imageUrl, imageUrl);
  }

  async reserveStock(id: string, quantity: number, weightGrams: number): Promise<boolean> {
    const success = await this.vendorProductRepo.reserveStock(id, quantity, weightGrams);
    if (success) {
      await this.checkAndSyncAvailability(id);
    }
    return success;
  }

  async releaseStock(id: string, quantity: number, weightGrams: number): Promise<void> {
    await this.vendorProductRepo.releaseStock(id, quantity, weightGrams);
    await this.checkAndSyncAvailability(id);
  }

  async commitStock(id: string, quantity: number, actualWeightGrams: number, reservedWeightGrams: number): Promise<void> {
    await this.vendorProductRepo.commitStock(id, quantity, actualWeightGrams, reservedWeightGrams);
    await this.checkAndSyncAvailability(id);
  }

  private async checkAndSyncAvailability(id: string): Promise<void> {
    const product = await this.vendorProductRepo.findById(id);
    if (!product) return;

    const available =
      product.measurementType === MeasurementType.UNIT
        ? product.stockQuantity - product.reservedQuantity
        : (product.stockWeightGrams || 0) - (product.reservedWeightGrams || 0);

    const shouldBeAvailable = available > 0;

    if (product.isAvailable !== shouldBeAvailable) {
      Logger.info(`[CatalogService] Toggling availability for product ${product.id} to ${shouldBeAvailable} (available: ${available})`);
      await this.vendorProductRepo.update(id, { isAvailable: shouldBeAvailable });

      await rabbitMQBus.publish({
        type: EventType.PRODUCT_AVAILABILITY_CHANGED,
        payload: {
          vendorProductId: product.id,
          vendorId: product.vendorId,
          isAvailable: shouldBeAvailable,
          availableAmount: available,
        },
        createdAt: new Date(),
      });
    }
  }

  async deleteVendorProduct(id: string): Promise<void> {
    await this.getVendorProductById(id);
    await this.vendorProductRepo.delete(id);
  }

  async bulkAddVendorProductsFromGlobal(
    vendorId: string,
    items: BulkAddVendorProductsFromGlobalItem[],
    vendorCategoryId?: string,
  ): Promise<BulkAddVendorProductsFromGlobalResult> {
    // Only trust a vendorCategoryId that's actually one of this vendor's own VENDOR-type
    // categories — otherwise silently drop it rather than failing the whole batch.
    let validatedVendorCategoryId: string | undefined;
    if (vendorCategoryId) {
      const ownVendorCategories = await this.categoryRepo.findByType(CategoryType.VENDOR, vendorId);
      if (ownVendorCategories.some((c) => c.id === vendorCategoryId)) {
        validatedVendorCategoryId = vendorCategoryId;
      }
    }

    const seen = new Set<string>();
    const uniqueItems = items
      .filter((item) => {
        if (seen.has(item.globalProductId)) return false;
        seen.add(item.globalProductId);
        return true;
      })
      .map((item) => ({ ...item, vendorCategoryId: validatedVendorCategoryId }));

    const { addedIds, skippedIds } = await this.vendorProductRepo.bulkAddFromGlobalProducts(vendorId, uniqueItems);
    return {
      added: addedIds.length,
      skipped: skippedIds.length,
      addedProductIds: addedIds,
      skippedProductIds: skippedIds,
    };
  }

  // --- Global Product Management ---

  async createGlobalProduct(data: Partial<GlobalProduct>): Promise<GlobalProduct> {
    const globalProduct: GlobalProduct = {
      id: randomUUID(),
      name: data.name!,
      description: data.description,
      imageUrl: data.imageUrl,
      globalCategoryId: data.globalCategoryId!,
      measurementType: data.measurementType || MeasurementType.UNIT,
      weightUnit: data.weightUnit,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    return this.globalProductRepo.create(globalProduct);
  }

  async bulkCreateGlobalProducts(
    items: BulkGlobalProductImportItem[],
    globalCategoryId: string,
    measurementType: MeasurementType,
    weightUnit?: WeightUnit,
  ): Promise<BulkGlobalProductImportResult> {
    const category = await this.categoryRepo.findById(globalCategoryId);
    if (!category || category.type !== CategoryType.GLOBAL) {
      throw new Error("invalid_global_category");
    }

    const results: BulkGlobalProductImportRowResult[] = new Array(items.length);

    for (let start = 0; start < items.length; start += BULK_IMPORT_CONCURRENCY) {
      const batch = items.slice(start, start + BULK_IMPORT_CONCURRENCY);
      await Promise.all(
        batch.map(async (item, offset) => {
          const index = start + offset;
          try {
            const globalProduct = await this.createGlobalProduct({
              name: item.name,
              description: item.description,
              globalCategoryId,
              measurementType,
              weightUnit,
            });

            if (!item.imageUrl) {
              results[index] = { index, name: item.name, status: "ok", globalProductId: globalProduct.id };
              return;
            }

            try {
              const uploaded = await this.mediaClient.uploadImageFromUrl(item.imageUrl, "globals", globalProduct.id);
              await this.globalProductRepo.update(globalProduct.id, { imageUrl: uploaded.url });
              results[index] = { index, name: item.name, status: "ok", globalProductId: globalProduct.id };
            } catch (imageError: any) {
              results[index] = {
                index,
                name: item.name,
                status: "image_failed",
                globalProductId: globalProduct.id,
                error: imageError?.message || "image_download_failed",
              };
            }
          } catch (error: any) {
            results[index] = { index, name: item.name, status: "error", error: error?.message || "create_failed" };
          }
        }),
      );
    }

    const failed = results.filter((r) => r.status === "error").length;
    return { created: results.length - failed, failed, results };
  }

  async getGlobalProductsByCategory(globalCategoryId: string): Promise<GlobalProduct[]> {
    return this.globalProductRepo.findAllByCategory(globalCategoryId);
  }

  async getAllGlobalProducts(page: number, limit: number, search?: string, globalCategoryId?: string): Promise<{ data: GlobalProduct[]; total: number }> {
    const offset = (page - 1) * limit;
    const [items, total] = await Promise.all([
      this.globalProductRepo.findAll(limit, offset, search, globalCategoryId),
      this.globalProductRepo.count(search, globalCategoryId),
    ]);
    return { data: items, total };
  }

  async getGlobalProductById(id: string): Promise<GlobalProduct> {
    const item = await this.globalProductRepo.findById(id);
    if (!item) {
      throw new NotFoundError("global_product_not_found");
    }
    return item;
  }

  async updateGlobalProduct(id: string, data: Partial<GlobalProduct>): Promise<void> {
    const existing = await this.getGlobalProductById(id);
    await this.globalProductRepo.update(id, data);
    if (data.imageUrl) {
      await this.mediaClient.deleteOldImage(existing.imageUrl, data.imageUrl);
    }
  }

  async deleteGlobalProduct(id: string): Promise<void> {
    await this.getGlobalProductById(id);
    await this.globalProductRepo.delete(id);
  }
}
