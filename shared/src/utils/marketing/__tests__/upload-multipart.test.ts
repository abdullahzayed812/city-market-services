import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { createMarketingAdminApi } from "../admin-client.js";
import { createMarketingMerchantApi } from "../merchant-client.js";
import { MarketingImagePurpose } from "../placements.js";

// Regression: the admin/vendor axios instances default to JSON, which made axios turn the upload
// FormData into JSON (no file reached media-service: 400 no_file_provided).

const jsonAxios = () => {
  const sent: unknown[] = [];
  const http = axios.create({
    headers: { "Content-Type": "application/json" },
    adapter: async (config) => {
      sent.push(config.data);
      return { data: { success: true, data: { url: "https://img.test/x.webp" } }, status: 201, statusText: "Created", headers: {}, config };
    },
  });
  return { http, sent };
};

test("image uploads reach the server as multipart form data, the file included", async () => {
  const { http, sent } = jsonAxios();
  const file = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  await createMarketingAdminApi(http as any).uploadImage(file, Object.values(MarketingImagePurpose)[0]);
  await createMarketingMerchantApi(http as any).uploadOfferImage(file);
  assert.equal(sent.length, 2);
  for (const body of sent) {
    assert.ok(body instanceof FormData, `sent as ${typeof body}`);
    assert.ok((body as FormData).get("file") instanceof Blob);
  }
});
