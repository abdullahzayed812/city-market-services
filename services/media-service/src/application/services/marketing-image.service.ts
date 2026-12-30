import { randomUUID } from "crypto";
import {
  AppError,
  checkMarketingImage,
  MARKETING_IMAGE_MAX_BYTES,
  MARKETING_IMAGE_RULES,
  MarketingImagePurpose,
  ValidationError,
} from "@city-market/shared";
import { IPrivateStorageService, IStorageService } from "../../core/interfaces/storage.interface";
import { validateAndNormalizeSubmissionImage } from "./submission-image.validator";

// MEM marketing images (ads, campaign banners, offer images).
//
// - Admin uploads go straight to the PUBLIC bucket under marketing/<random id>.webp. A new id per
//   upload (never a caller-chosen one) means a replaced image is a new object: the CDN's
//   immutable cache can never serve the old picture for the new one.
// - Merchant offer images go to the PRIVATE bucket under offer-images/<uploader id>/<id>.webp
//   (the owner is part of the key) and are only published by marketing-service when an admin
//   approves the offer (promote copies them to marketing/<new id>.webp).
// Every file passes the strict content checks of product-proposal photos (magic bytes, full
// decode, pixel limit, EXIF orientation, metadata stripped, WebP re-encode), then the size and
// aspect-ratio rule of its purpose (shared MARKETING_IMAGE_RULES).

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const MARKETING_PUBLIC_PREFIX = "marketing/";
export const OFFER_IMAGE_PREFIX = "offer-images/";
export const MARKETING_PUBLIC_KEY_REGEX = new RegExp(`^marketing/${UUID}\\.webp$`, "i");
export const OFFER_IMAGE_KEY_REGEX = new RegExp(`^offer-images/(${UUID})/${UUID}\\.webp$`, "i");

const assertKey = (key: unknown, re: RegExp): string => {
  if (typeof key !== "string" || !re.test(key)) throw new ValidationError("invalid_key");
  return key;
};

export interface MarketingImageUpload {
  key: string;
  width: number;
  height: number;
  bytes: number;
  /** Public CDN URL (admin uploads) or a short-lived signed URL (merchant uploads). */
  url: string;
}

export class MarketingImageService {
  constructor(
    private readonly publicStorage: IStorageService,
    private readonly privateStorage: IPrivateStorageService,
    private readonly opts: { maxPixels: number; outputMaxSide: number; signedUrlTtlSeconds: number },
  ) {}

  getRules() {
    return {
      formats: ["jpeg", "png", "webp"],
      mimeTypes: ["image/jpeg", "image/png", "image/webp"],
      maxBytes: MARKETING_IMAGE_MAX_BYTES,
      purposes: MARKETING_IMAGE_RULES,
    };
  }

  private async normalize(buffer: Buffer, mime: string | undefined, purpose: MarketingImagePurpose) {
    const rule = MARKETING_IMAGE_RULES[purpose];
    const image = await validateAndNormalizeSubmissionImage(buffer, mime, {
      formats: ["jpeg", "png", "webp"],
      minWidth: rule.minWidth,
      minHeight: rule.minHeight,
      maxBytes: MARKETING_IMAGE_MAX_BYTES,
      maxPixels: this.opts.maxPixels,
      outputMaxSide: this.opts.outputMaxSide,
    });
    const problem = checkMarketingImage(purpose, image.sourceWidth, image.sourceHeight);
    if (problem) throw new ValidationError(problem);
    return image;
  }

  async uploadPublic(buffer: Buffer, mime: string | undefined, purpose: MarketingImagePurpose): Promise<MarketingImageUpload> {
    const image = await this.normalize(buffer, mime, purpose);
    const key = `${MARKETING_PUBLIC_PREFIX}${randomUUID()}.webp`;
    const stored = await this.publicStorage.upload(image.buffer, key, image.contentType);
    return { key, width: image.width, height: image.height, bytes: image.buffer.length, url: stored.url };
  }

  async uploadPrivate(buffer: Buffer, mime: string | undefined, uploaderUserId: string): Promise<MarketingImageUpload> {
    if (!this.privateStorage.isConfigured()) throw new AppError(503, "private_storage_not_configured");
    const image = await this.normalize(buffer, mime, MarketingImagePurpose.OFFER_IMAGE);
    const key = `${OFFER_IMAGE_PREFIX}${uploaderUserId}/${randomUUID()}.webp`;
    await this.privateStorage.upload(image.buffer, key, image.contentType, { width: String(image.width), height: String(image.height) });
    return {
      key,
      width: image.width,
      height: image.height,
      bytes: image.buffer.length,
      url: await this.privateStorage.signedUrl(key, this.opts.signedUrlTtlSeconds),
    };
  }

  /** The private object exists (and its uploader, from the key). */
  async statPrivate(key: unknown): Promise<{ exists: boolean; ownerUserId: string | null }> {
    const k = assertKey(key, OFFER_IMAGE_KEY_REGEX);
    const info = await this.privateStorage.stat(k);
    return { exists: !!info, ownerUserId: OFFER_IMAGE_KEY_REGEX.exec(k)?.[1]?.toLowerCase() ?? null };
  }

  async signedUrls(keys: unknown[]): Promise<{ urls: Record<string, string>; expiresAt: string }> {
    const valid = keys.map((k) => assertKey(k, OFFER_IMAGE_KEY_REGEX));
    const urls: Record<string, string> = {};
    for (const key of valid) urls[key] = await this.privateStorage.signedUrl(key, this.opts.signedUrlTtlSeconds);
    return { urls, expiresAt: new Date(Date.now() + this.opts.signedUrlTtlSeconds * 1000).toISOString() };
  }

  /** Publishes an approved merchant image as a new public object; the private copy stays until deleted. */
  async promote(key: unknown): Promise<{ key: string; url: string }> {
    const k = assertKey(key, OFFER_IMAGE_KEY_REGEX);
    const buffer = await this.privateStorage.get(k);
    if (!buffer) throw new AppError(404, "offer_image_missing");
    const publicKey = `${MARKETING_PUBLIC_PREFIX}${randomUUID()}.webp`;
    const stored = await this.publicStorage.upload(buffer, publicKey, "image/webp");
    return { key: publicKey, url: stored.url };
  }

  async deletePrivate(key: unknown): Promise<void> {
    await this.privateStorage.delete(assertKey(key, OFFER_IMAGE_KEY_REGEX));
  }

  async deletePublic(key: unknown): Promise<void> {
    await this.publicStorage.delete(assertKey(key, MARKETING_PUBLIC_KEY_REGEX));
  }
}
