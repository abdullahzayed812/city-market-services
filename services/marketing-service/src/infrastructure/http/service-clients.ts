import { AppError } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";

// marketing-service → catalog / vendor / media. Service calls carry this service's token
// (client credentials, scope "marketing"); the merchant identity check forwards the merchant's
// own token to vendor-service (GET /vendors/me), exactly like catalog-service does.
// Any failure of a dependency is a 503 (dependency_unavailable), never a wrong answer.

export interface TokenSource {
  getServiceToken(): Promise<string>;
  invalidate(token?: string): void;
}

export interface CatalogProduct {
  id: string;
  vendorId: string;
  name: string;
  imageUrl: string | null;
  price: number;
  isAvailable: boolean;
  measurementType: "UNIT" | "WEIGHT";
  weightUnit: string | null;
  globalCategoryId: string | null;
  globalCategoryName?: string | null;
  createdAt?: string;
  soldOrders?: number;
}

export interface CatalogCategory {
  id: string;
  name: string;
  iconUrl: string | null;
  color: string | null;
}

export interface VendorInfo {
  id: string;
  userId: string;
  shopName: string;
  storeImage: string | null;
  type: string | null;
  status: string;
  isActive: boolean;
  approvalStatus: string;
  averageRating: number;
  totalRatings: number;
  address: string | null;
  distanceKm?: number;
}

export interface CatalogPort {
  productsByIds(ids: string[]): Promise<CatalogProduct[]>;
  bestSelling(days: number, limit: number): Promise<CatalogProduct[]>;
  search(params: Record<string, string | number>): Promise<CatalogProduct[]>;
  globalCategories(): Promise<CatalogCategory[]>;
}

export interface VendorPort {
  /** The merchant's own store, read with the merchant's token; null = no store profile. */
  ownVendor(authorization: string): Promise<VendorInfo | null>;
  vendorsByIds(ids: string[]): Promise<VendorInfo[]>;
  /** Customer-visible stores (approved, active, not suspended). */
  allVisible(): Promise<VendorInfo[]>;
  nearby(lat: number, lng: number, radiusKm: number, limit: number): Promise<VendorInfo[]>;
}

export interface MediaPort {
  /** Whether a private offer image exists, and who uploaded it. */
  statOfferImage(key: string): Promise<{ exists: boolean; ownerUserId: string | null }>;
  signOfferImages(keys: string[]): Promise<Record<string, string>>;
  /** Publishes an approved offer image; returns the new public key. */
  promoteOfferImage(key: string): Promise<string>;
  deleteObject(key: string): Promise<void>;
  publicUrl(key: string | null): string | null;
}

const unavailable = (what: string, detail: string) => {
  Logger.warn(`[marketing] ${what} failed`, { detail });
  return new AppError(503, "dependency_unavailable");
};

const toVendor = (v: any): VendorInfo => ({
  id: v.id,
  userId: v.userId,
  shopName: v.shopName,
  storeImage: v.storeImage ?? null,
  type: v.type ?? null,
  status: v.status,
  // MySQL BOOLEAN arrives as 0 / 1
  isActive: v.isActive === undefined || v.isActive === null ? true : Boolean(v.isActive),
  approvalStatus: v.approvalStatus,
  averageRating: Number(v.averageRating) || 0,
  totalRatings: Number(v.totalRatings) || 0,
  address: v.address ?? null,
  distanceKm: v.distanceKm === undefined ? undefined : Number(v.distanceKm),
});

const toProduct = (p: any): CatalogProduct => ({
  id: p.id,
  vendorId: p.vendorId,
  name: p.name,
  imageUrl: p.imageUrl ?? null,
  price: Number(p.price),
  isAvailable: Boolean(p.isAvailable),
  measurementType: p.measurementType,
  weightUnit: p.weightUnit ?? null,
  globalCategoryId: p.globalCategoryId ?? null,
  globalCategoryName: p.globalCategoryName ?? null,
  createdAt: p.createdAt,
  soldOrders: p.soldOrders === undefined ? undefined : Number(p.soldOrders),
});

export class HttpServiceClients implements CatalogPort, VendorPort, MediaPort {
  constructor(
    private readonly opts: {
      catalogUrl: string;
      vendorUrl: string;
      mediaUrl: string;
      cdnUrl: string;
      timeoutMs: number;
      tokens: TokenSource;
    },
  ) {}

  private async call(base: string, path: string, init: { method?: string; body?: unknown; authorization?: string } = {}, retried = false): Promise<any> {
    const token = init.authorization ? null : await this.opts.tokens.getServiceToken();
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Authorization: init.authorization ?? `Bearer ${token}`,
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      throw unavailable(`${init.method ?? "GET"} ${path}`, err instanceof Error ? err.message : String(err));
    }
    // An expired / rotated service token: fetch a new one once
    if (res.status === 401 && token && !retried) {
      this.opts.tokens.invalidate(token);
      return this.call(base, path, init, true);
    }
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const err: any = unavailable(`${init.method ?? "GET"} ${path}`, `HTTP ${res.status}`);
      err.upstreamStatus = res.status;
      throw err;
    }
    return body?.data;
  }

  // ── catalog ──
  async productsByIds(ids: string[]): Promise<CatalogProduct[]> {
    const unique = Array.from(new Set(ids));
    const out: CatalogProduct[] = [];
    for (let i = 0; i < unique.length; i += 100) {
      const data = await this.call(this.opts.catalogUrl, `/products/bulk`, { method: "POST", body: { ids: unique.slice(i, i + 100) } });
      out.push(...(Array.isArray(data) ? data.map(toProduct) : []));
    }
    return out;
  }

  async bestSelling(days: number, limit: number): Promise<CatalogProduct[]> {
    const data = await this.call(this.opts.catalogUrl, `/products/best-selling?days=${days}&limit=${limit}`);
    return Array.isArray(data) ? data.map(toProduct) : [];
  }

  async search(params: Record<string, string | number>): Promise<CatalogProduct[]> {
    const q = new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)])).toString();
    const data = await this.call(this.opts.catalogUrl, `/products/search?${q}`);
    return Array.isArray(data?.data) ? data.data.map(toProduct) : [];
  }

  async globalCategories(): Promise<CatalogCategory[]> {
    const data = await this.call(this.opts.catalogUrl, `/categories/global`);
    return Array.isArray(data) ? data.map((c: any) => ({ id: c.id, name: c.name, iconUrl: c.iconUrl ?? null, color: c.color ?? null })) : [];
  }

  // ── vendor ──
  async ownVendor(authorization: string): Promise<VendorInfo | null> {
    try {
      const data = await this.call(this.opts.vendorUrl, `/vendors/me`, { authorization });
      return data ? toVendor(data) : null;
    } catch (err: any) {
      if (err?.upstreamStatus === 404) return null;
      if (err?.upstreamStatus === 401 || err?.upstreamStatus === 403) throw new AppError(403, "vendor_profile_required");
      throw err;
    }
  }

  async vendorsByIds(ids: string[]): Promise<VendorInfo[]> {
    const unique = Array.from(new Set(ids));
    if (unique.length === 0) return [];
    const data = await this.call(this.opts.vendorUrl, `/vendors/bulk`, { method: "POST", body: { ids: unique } });
    return Array.isArray(data) ? data.map(toVendor) : [];
  }

  async allVisible(): Promise<VendorInfo[]> {
    // A service token lists every store: keep only what a customer may see
    const data = await this.call(this.opts.vendorUrl, `/vendors?approvalStatus=APPROVED`);
    return (Array.isArray(data) ? data.map(toVendor) : []).filter((v: VendorInfo) => v.isActive && v.status !== "SUSPENDED");
  }

  async nearby(lat: number, lng: number, radiusKm: number, limit: number): Promise<VendorInfo[]> {
    const data = await this.call(this.opts.vendorUrl, `/vendors/nearby?lat=${lat}&lng=${lng}&radiusKm=${radiusKm}&limit=${limit}`);
    return Array.isArray(data) ? data.map(toVendor) : [];
  }

  // ── media ──
  async statOfferImage(key: string) {
    const data = await this.call(this.opts.mediaUrl, `/media/marketing/private/stat`, { method: "POST", body: { key } });
    return { exists: Boolean(data?.exists), ownerUserId: data?.ownerUserId ?? null };
  }

  async signOfferImages(keys: string[]): Promise<Record<string, string>> {
    if (keys.length === 0) return {};
    const data = await this.call(this.opts.mediaUrl, `/media/marketing/private/signed-urls`, { method: "POST", body: { keys } });
    return data?.urls ?? {};
  }

  async promoteOfferImage(key: string): Promise<string> {
    const data = await this.call(this.opts.mediaUrl, `/media/marketing/private/promote`, { method: "POST", body: { key } });
    if (!data?.key) throw unavailable("promote", "no key");
    return data.key;
  }

  async deleteObject(key: string): Promise<void> {
    await this.call(this.opts.mediaUrl, `/media/marketing/object`, { method: "DELETE", body: { key } });
  }

  publicUrl(key: string | null): string | null {
    return key ? `${this.opts.cdnUrl.replace(/\/$/, "")}/${key}` : null;
  }
}
