process.env.JWT_ACCESS_SECRET = require("crypto").randomBytes(48).toString("base64url");
process.env.JWT_SERVICE_ACCESS_SECRET = require("crypto").randomBytes(48).toString("base64url");

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import sharp from "sharp";
import { UserRole } from "@city-market/shared";
import { authenticate, errorHandler } from "@city-market/shared/node";
import { IPrivateStorageService, IStorageService, PrivateObjectInfo } from "../core/interfaces/storage.interface";
import { MediaService } from "../application/services/media.service";
import { ImageOptimizerService } from "../application/services/image-optimizer.service";
import { MarketingImageService } from "../application/services/marketing-image.service";
import { MarketingImageController } from "../presentation/controllers/marketing-image.controller";
import { createMarketingImageRoutes } from "../presentation/routes/marketing-image.routes";
import { createMediaRoutes } from "../presentation/routes/media.routes";
import { MediaController } from "../presentation/controllers/media.controller";

class MemoryPrivate implements IPrivateStorageService {
  objects = new Map<string, Buffer>();
  isConfigured() {
    return true;
  }
  async upload(buffer: Buffer, key: string) {
    this.objects.set(key, buffer);
  }
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
  async stat(key: string): Promise<PrivateObjectInfo | null> {
    const o = this.objects.get(key);
    return o ? { key, bytes: o.length, lastModified: new Date() } : null;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async list() {
    return [];
  }
  async signedUrl(key: string) {
    return `https://private.example/${key}?sig=1`;
  }
}

class MemoryPublic implements IStorageService {
  objects = new Map<string, Buffer>();
  async upload(buffer: Buffer, key: string) {
    this.objects.set(key, buffer);
    return { key, url: this.getPublicUrl(key) };
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async deleteFolder() {}
  getPublicUrl(key: string) {
    return `https://cdn.example/${key}`;
  }
}

const priv = new MemoryPrivate();
const pub = new MemoryPublic();
const service = new MarketingImageService(pub, priv, { maxPixels: 40_000_000, outputMaxSide: 1600, signedUrlTtlSeconds: 600 });

const userToken = (userId: string, role: UserRole) => jwt.sign({ userId, role, email: "x@test" }, process.env.JWT_ACCESS_SECRET!);
const svc = (scope: string) => jwt.sign({ sub: `${scope}-service-id`, scope, iss: "auth-service" }, process.env.JWT_SERVICE_ACCESS_SECRET!);
const admin = userToken(randomUUID(), UserRole.ADMIN);
const vendorId = randomUUID();
const vendor = userToken(vendorId, UserRole.VENDOR);
const customer = userToken(randomUUID(), UserRole.CUSTOMER);
const marketing = svc("marketing");
const catalog = svc("catalog");

let base = "";
let close: () => Promise<void>;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use(authenticate);
  app.use("/", createMediaRoutes(new MediaController(new MediaService(pub, new ImageOptimizerService()))));
  app.use("/", createMarketingImageRoutes(new MarketingImageController(service), { uploadLimit: 50, uploadWindowMs: 60_000 }));
  app.use(errorHandler);
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise((r) => server.close(() => r()));
});
after(() => close());

const image = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: "#e53" } }).jpeg().toBuffer();

const upload = async (path: string, token: string, file: Buffer, purpose?: string) => {
  const form = new FormData();
  form.append("file", new Blob([file], { type: "image/jpeg" }), "x.jpg");
  if (purpose) form.append("purpose", purpose);
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: res.status, body: (await res.json()) as any };
};

const json = async (method: string, path: string, token: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

describe("admin marketing images (public)", () => {
  test("stores under a new server id per upload and returns key, url, size", async () => {
    const a = await upload("/media/marketing-images", admin, await image(1600, 900), "HERO_BANNER");
    const b = await upload("/media/marketing-images", admin, await image(1600, 900), "HERO_BANNER");
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.match(a.body.data.key, /^marketing\/[0-9a-f-]{36}\.webp$/);
    assert.notEqual(a.body.data.key, b.body.data.key, "a replacement is a new object (no stale CDN copy)");
    assert.equal(a.body.data.url, `https://cdn.example/${a.body.data.key}`);
    assert.equal(a.body.data.width, 1600);
    assert.equal(a.body.data.height, 900);
    assert.ok(pub.objects.has(a.body.data.key));
  });

  test("checks purpose, minimum size and aspect ratio", async () => {
    assert.equal((await upload("/media/marketing-images", admin, await image(1600, 900))).body.message, "invalid_image_purpose");
    assert.equal((await upload("/media/marketing-images", admin, await image(800, 450), "HERO_BANNER")).body.message, "image_too_small");
    assert.equal((await upload("/media/marketing-images", admin, await image(1600, 1600), "HERO_BANNER")).body.message, "image_aspect_ratio_mismatch");
    assert.equal((await upload("/media/marketing-images", admin, await image(1500, 500), "STRIP_BANNER")).status, 201);
  });

  test("only admins (no merchants, customers or service tokens)", async () => {
    for (const t of [vendor, customer, marketing]) {
      assert.equal((await upload("/media/marketing-images", t, await image(1600, 900), "HERO_BANNER")).status, 403);
    }
  });

  test("rules endpoint lists every purpose", async () => {
    const res = await json("GET", "/media/marketing-images/rules", vendor);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.purposes.HERO_BANNER.aspectLabel, "16:9");
    assert.equal(res.body.data.maxBytes, 5 * 1024 * 1024);
  });
});

describe("merchant offer images (private) and the marketing-service operations", () => {
  test("upload is private, owned by the uploader; publish needs marketing-service", async () => {
    const up = await upload("/media/offer-images", vendor, await image(1000, 1000));
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const key = up.body.data.key;
    assert.match(key, new RegExp(`^offer-images/${vendorId}/[0-9a-f-]{36}\\.webp$`));
    assert.ok(priv.objects.has(key));
    assert.ok(![...pub.objects.keys()].some((k) => k.includes(key)), "not public before approval");

    assert.equal((await json("POST", "/media/marketing/private/promote", catalog, { key })).status, 403);
    assert.equal((await json("POST", "/media/marketing/private/promote", vendor, { key })).status, 403);
    assert.equal((await json("POST", "/media/marketing/private/promote", admin, { key })).status, 403);

    const stat = await json("POST", "/media/marketing/private/stat", marketing, { key });
    assert.deepEqual(stat.body.data, { exists: true, ownerUserId: vendorId });
    const signed = await json("POST", "/media/marketing/private/signed-urls", marketing, { keys: [key] });
    assert.match(signed.body.data.urls[key], /^https:\/\/private\.example\//);

    const promoted = await json("POST", "/media/marketing/private/promote", marketing, { key });
    assert.equal(promoted.status, 201);
    assert.match(promoted.body.data.key, /^marketing\/[0-9a-f-]{36}\.webp$/);
    assert.ok(pub.objects.has(promoted.body.data.key));

    assert.equal((await json("DELETE", "/media/marketing/object", marketing, { key })).status, 200);
    assert.ok(!priv.objects.has(key));
    assert.equal((await json("DELETE", "/media/marketing/object", marketing, { key: promoted.body.data.key })).status, 200);
    assert.ok(!pub.objects.has(promoted.body.data.key));
    assert.equal((await json("DELETE", "/media/marketing/object", marketing, { key: "products/x/large.webp" })).body.message, "invalid_key");
  });

  test("offer images: merchants only, square rule applies", async () => {
    assert.equal((await upload("/media/offer-images", admin, await image(1000, 1000))).status, 403);
    assert.equal((await upload("/media/offer-images", vendor, await image(1600, 900))).body.message, "image_aspect_ratio_mismatch");
  });
});

describe("DELETE /media/file (R-3)", () => {
  test("merchants can no longer delete public objects", async () => {
    pub.objects.set("products/11111111-1111-4111-8111-111111111111/large.webp", Buffer.from("x"));
    const res = await json("DELETE", "/media/file", vendor, { key: "products/11111111-1111-4111-8111-111111111111/large.webp" });
    assert.equal(res.status, 403);
    assert.ok(pub.objects.has("products/11111111-1111-4111-8111-111111111111/large.webp"));
  });

  test("admins and services still can, except marketing objects", async () => {
    assert.equal((await json("DELETE", "/media/file", catalog, { key: "products/11111111-1111-4111-8111-111111111111/large.webp" })).status, 200);
    assert.equal((await json("DELETE", "/media/file", admin, { key: "marketing/11111111-1111-4111-8111-111111111111.webp" })).status, 403);
  });
});
