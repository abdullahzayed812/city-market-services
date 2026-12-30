import { Response, NextFunction } from "express";
import { CatalogService } from "../../application/services/catalog.service";
import { ApiResponse, ValidationError, ForbiddenError, MeasurementType, UserRole } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { VendorClient } from "../../infrastructure/http/vendor-client";
import { resolveWritableVendorId, assertOwnStore } from "../middlewares/vendor-access";

export class VendorProductController {
  constructor(
    private catalogService: CatalogService,
    private vendorClient: VendorClient = new VendorClient(),
  ) {}

  getAll = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const globalCategoryId = (req.query.globalCategoryId as string) || (req.query.categoryId as string);
      const vendorCategoryId = req.query.vendorCategoryId as string;
      const vendorId = req.query.vendorId as string;
      const search = req.query.search as string;

      const { products, total } = await this.catalogService.getAllVendorProducts(page, limit, globalCategoryId, vendorCategoryId, vendorId, search);
      res.json(
        ApiResponse.success({
          data: products,
          total,
          page,
          limit,
        }),
      );
    } catch (error) {
      next(error);
    }
  };

  create = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const ownVendorId = await resolveWritableVendorId(req);
      // Without a globalProductId this would create a new shared catalog product: admins only
      if (ownVendorId && !req.body?.globalProductId) throw new ForbiddenError("vendor_cannot_create_catalog_products");
      // A merchant always creates in their own store, whatever the body says
      const dto = ownVendorId ? { ...req.body, vendorId: ownVendorId } : req.body;
      const product = await this.catalogService.createVendorProduct(dto);
      Logger.info("Vendor product created", { productId: product.id });
      res.status(201).json(ApiResponse.success(product, "vendor_product_created"));
    } catch (error) {
      next(error);
    }
  };

  getById = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const product = await this.catalogService.getVendorProductById(req.params.id);
      res.json(ApiResponse.success(product));
    } catch (error) {
      next(error);
    }
  };

  getByVendor = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const vendorCategoryId = req.query.vendorCategoryId as string | undefined;
      const { products, total } = await this.catalogService.getVendorProductsByVendor(req.params.vendorId, page, limit, vendorCategoryId);
      res.json(
        ApiResponse.success({
          data: products,
          total,
          page,
          limit,
        }),
      );
    } catch (error) {
      next(error);
    }
  };

  getByCategory = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const { products, total } = await this.catalogService.getVendorProductsByCategory(req.params.categoryId, page, limit);
      res.json(
        ApiResponse.success({
          data: products,
          total,
          page,
          limit,
        }),
      );
    } catch (error) {
      next(error);
    }
  };

  // POST /products/bulk { ids: string[] (1..100) } → live products (any order; missing ids left out)
  getByIds = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const ids = req.body?.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every((i) => typeof i === "string" && i.length <= 36)) {
        throw new ValidationError("ids_must_be_an_array");
      }
      res.json(ApiResponse.success(await this.catalogService.getVendorProductsByIds(ids)));
    } catch (error) {
      next(error);
    }
  };

  // GET /products/best-selling?days=30&limit=20 → available products by delivered orders
  bestSelling = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const days = Math.min(90, Math.max(1, parseInt(req.query.days as string) || 30));
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
      res.json(ApiResponse.success(await this.catalogService.getBestSellingProducts(days, limit)));
    } catch (error) {
      next(error);
    }
  };

  search = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const filter = {
        vendorId: req.query.vendorId as string,
        globalCategoryId: (req.query.globalCategoryId as string) || (req.query.categoryId as string),
        vendorCategoryId: req.query.vendorCategoryId as string,
        search: req.query.search as string,
        minPrice: req.query.minPrice ? parseFloat(req.query.minPrice as string) : undefined,
        maxPrice: req.query.maxPrice ? parseFloat(req.query.maxPrice as string) : undefined,
        available: req.query.available === "true" ? true : req.query.available === "false" ? false : undefined,
      };
      const { products, total } = await this.catalogService.searchVendorProducts(filter, page, limit);
      res.json(
        ApiResponse.success({
          data: products,
          total,
          page,
          limit,
        }),
      );
    } catch (error) {
      next(error);
    }
  };

  update = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await this.assertCanWriteProduct(req);
      // vendorId is the product's store; it is never moved through an update
      const { vendorId: _ignored, ...data } = req.body ?? {};
      await this.catalogService.updateVendorProduct(req.params.id, data, req.user?.userId ?? null);
      res.json(ApiResponse.success(null, "vendor_product_updated"));
    } catch (error) {
      next(error);
    }
  };

  updateStock = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await this.assertCanWriteProduct(req);
      if (req.body.stock) {
        await this.catalogService.updateVendorStock(req.params.id, req.body.stock);
      } else if (req.body.weight) {
        await this.catalogService.updateVendorWeightStock(req.params.id, req.body.weight);
      } else {
        throw new ValidationError("stock_or_weight_must_be_provided");
      }
      res.json(ApiResponse.success(null, "vendor_stock_updated"));
    } catch (error) {
      next(error);
    }
  };

  updatePrice = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await this.assertCanWriteProduct(req);
      if (req.body.price) {
        await this.catalogService.updateVendorProductPrice(req.params.id, Number(req.body.price), req.user?.userId ?? null);
      } else {
        throw new ValidationError("price_must_be_provided");
      }
      res.json(ApiResponse.success(null, "vendor_product_price_updated"));
    } catch (error) {
      next(error);
    }
  };

  decrementStock = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { stock, weight } = req.body;
      if (stock) {
        await this.catalogService.decrementVendorStock(req.params.id, stock, MeasurementType.UNIT);
      } else if (weight) {
        await this.catalogService.decrementVendorStock(req.params.id, weight, MeasurementType.WEIGHT);
      } else {
        throw new ValidationError("stock_or_weight_must_be_provided");
      }
      res.json(ApiResponse.success(null, "vendor_stock_decremented"));
    } catch (error) {
      next(error);
    }
  };

  // reserveStock = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  //   try {
  //     const { quantity, weightGrams } = req.body;
  //     const success = await this.catalogService.reserveStock(req.params.id, quantity || 0, weightGrams || 0);
  //     if (!success) {
  //       throw new ValidationError("insufficient_stock_for_reservation");
  //     }
  //     res.json(ApiResponse.success(null, "vendor_stock_reserved"));
  //   } catch (error) {
  //     next(error);
  //   }
  // };

  releaseStock = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { quantity, weightGrams } = req.body;
      await this.catalogService.releaseStock(req.params.id, quantity || 0, weightGrams || 0);
      res.json(ApiResponse.success(null, "vendor_stock_released"));
    } catch (error) {
      next(error);
    }
  };

  // commitStock = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  //   try {
  //     const { quantity, weightGrams } = req.body;
  //     await this.catalogService.commitStock(req.params.id, quantity || 0, weightGrams || 0);
  //     res.json(ApiResponse.success(null, "vendor_stock_committed"));
  //   } catch (error) {
  //     next(error);
  //   }
  // };

  delete = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await this.assertCanWriteProduct(req);
      await this.catalogService.deleteVendorProduct(req.params.id);
      res.json(ApiResponse.success(null, "vendor_product_deleted"));
    } catch (error) {
      next(error);
    }
  };

  bulkAddFromGlobal = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { globalCategoryId, vendorCategoryId } = req.body as { globalCategoryId?: string; vendorCategoryId?: string };
      let items = (req.body as {
        items?: Array<{ globalProductId?: string; price?: number; stockQuantity?: number; stockWeightGrams?: number }>;
      }).items;

      if (globalCategoryId) {
        const categoryProducts = await this.catalogService.getGlobalProductsByCategory(globalCategoryId);
        items = categoryProducts.map((p) => ({ globalProductId: p.id }));
      }

      if (!Array.isArray(items) || items.length === 0) {
        throw new ValidationError("items_required");
      }
      const invalidIndex = items.findIndex((item) => !item.globalProductId);
      if (invalidIndex !== -1) {
        throw new ValidationError(`item_${invalidIndex}_missing_global_product_id`);
      }
      // Price and stock are optional (0 when left out) but must be sane when given
      const isAmount = (v: unknown) => v === undefined || v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
      if (items.some((item) => !isAmount(item.price) || (item.price ?? 0) > 1_000_000)) throw new ValidationError("invalid_price");
      if (items.some((item) => !isAmount(item.stockQuantity) || !isAmount(item.stockWeightGrams))) throw new ValidationError("invalid_stock");
      if (items.some((item) => item.stockQuantity != null && !Number.isInteger(item.stockQuantity))) throw new ValidationError("invalid_stock");

      // Approved merchants add to their own store only
      const ownVendorId = await resolveWritableVendorId(req);
      if (ownVendorId && ownVendorId !== req.params.vendorId) {
        throw new ForbiddenError("vendor_id_mismatch");
      }

      const result = await this.catalogService.bulkAddVendorProductsFromGlobal(
        req.params.vendorId,
        items as Array<{ globalProductId: string; price?: number; stockQuantity?: number; stockWeightGrams?: number }>,
        vendorCategoryId,
      );
      res.status(201).json(ApiResponse.success(result, "vendor_products_bulk_added"));
    } catch (error) {
      next(error);
    }
  };

  updateImage = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await this.assertCanWriteProduct(req);
      const { imageUrl } = req.body as { imageUrl?: string };
      if (!imageUrl || typeof imageUrl !== "string") {
        throw new ValidationError("image_url_required");
      }
      await this.catalogService.updateVendorProductImage(req.params.id, imageUrl);
      res.json(ApiResponse.success({ imageUrl }, "vendor_product_image_updated"));
    } catch (error) {
      next(error);
    }
  };

  // Approved merchant writing to a product of their own store, or an admin / service
  private async assertCanWriteProduct(req: AuthenticatedRequest): Promise<void> {
    const ownVendorId = await resolveWritableVendorId(req);
    if (!ownVendorId) return;
    const product = await this.catalogService.getVendorProductById(req.params.id);
    assertOwnStore(ownVendorId, product.vendorId);
  }
}
