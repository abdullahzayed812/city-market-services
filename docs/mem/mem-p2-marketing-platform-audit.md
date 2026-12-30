# MEM Phase 2: Marketing Platform & Customer Home: Audit and Implementation Plan

Status: **audit and plan only.** No source, schema, config or dependency was changed.
Date: 2026-12-30. Repo: `master` @ `5d5d779` (clean). `mobile/` is entirely gitignored (see §7, G-14).

This continues the MEM program: the Phase 0 audit `marketing-experience-audit.md` and Phase 01 (App Experience Control, done). It answers the request "Marketing Platform & Customer Home Experience Enhancement" (dynamic homepage, ads and placements with R2 uploads, vendor-targeted campaigns, vendor offers and approval, customer offers) across the six surfaces Admin web/mobile, Vendor web/mobile and Customer web/mobile.

Labels: **[VERIFIED]** read in the code, with a reference · **[RECOMMENDATION]** proposed · **[DECISION]** needs your answer (§9).

---

## 1. Key finding: the request assumes features that don't exist yet

The request says to "review the latest implementation of advertisements and ad placements, marketing campaigns and merchant offers" and states that "vendors can currently view advertisements published by the Admin". **None of that exists in code.** [VERIFIED]

| Area | Real state |
|---|---|
| Maintenance mode / app availability | **Implemented** (P1-03…P1-18): `app_experience_configs/rules`, emergency override, scheduler + outbox, public `GET /public/app-config/:appKey`, backend `block_new_work` enforcement (order + delivery), gates in all 7 non-admin clients, admin web + mobile management. |
| App update / version management | **Implemented** in the same module (min/latest version per platform, store URLs, FORCE_UPDATE). |
| Advertisements, placements | **Not implemented.** Only designed (audit §D.E/§D.F, Phase 03). No table, endpoint or UI. |
| Campaigns | **Not implemented.** Designed (audit §D.B, Phase 02). |
| Merchant offers / discounts | **Not implemented.** Designed (audit §D.C + §H, Phase 04). Order pricing has no discount concept. |
| Coupons, campaign push, analytics | **Not implemented** (Phases 05/06). |

`marketing-service` today contains only App Experience code: 5 tables (`schema.sql`), routers `/public`, `/admin` (App Experience only), `/internal` (app availability). There's no customer-facing or merchant-facing route category.

So this is **new construction on top of the MEM foundations**. The Phase 0 audit and its approved decisions (D-1…D-18) remain the baseline, and this plan builds on them rather than introducing a competing model. Where the new request differs from the Phase 0 design, §8 says so.

The "attached screenshot" that the homepage redesign refers to **wasn't included** in the request. §5 is based on the textual section list.

---

## 2. What already exists and will be reused [VERIFIED]

### 2.1 marketing-service foundations
- Layering `core/application/infrastructure/presentation`. `ConfigLoader` env, MySQL pool, Redis cache (`infrastructure/cache/redis-cache.ts`), RabbitMQ confirm publisher.
- **Transactional outbox** (`app_experience_event_outbox`) + relay (`event-relay.service.ts`). It's keyed by `app_key`, so it needs a generalization (G-11).
- **MySQL reconciler pattern** (`app-experience-scheduler.service.ts`): next-boundary timer + 30 s poll + `FOR UPDATE SKIP LOCKED`, with state derived from time. This is the template for campaign/offer/ad windows. No BullMQ.
- `admin_audit_log` (MEM-wide, append-only, in-transaction).
- Guards (`access.middleware.ts`): `requireAdminUser`, `requireAnyPermission` + live auth-service permission verifier (fail closed), `requireServiceScope`.
- Optimistic concurrency convention: `expectedConfigVersion` required on every admin write (P1-06).
- `ADMIN_DATA_CHANGED` realtime to admin apps (resource `app-experience`).
- Edge: nginx `/api/v1/marketing/` → marketing-service, with `/internal` denied. Dev gateway proxies `/marketing` and blocks `/internal`.

### 2.2 Admin permissions (auth-service, P1-02)
`AdminPermission` already declares `MARKETING_MANAGE`, `MARKETING_APPROVE`, `COUPONS_MANAGE`, `ADS_PAYMENTS` (`shared/src/enums/admin-permission.enum.ts`). Nothing enforces them yet. Grants are explicit DB rows. Nobody holds a marketing permission unless seeded or granted.

### 2.3 Approval-workflow template
`product_submissions` + `product_submission_history` (catalog): revision number, `NEEDS_CHANGES`, review note, idempotent approve, generated-column unique "one open row" key. Merchant and admin UI for it exist in all four admin/vendor surfaces. Notifications `PRODUCT_SUBMISSION_CREATED` → admin push + badge, and `PRODUCT_SUBMISSION_REVIEWED` → merchant push (`notification-service/.../event.consumer.ts:397,486`).

### 2.4 Merchant identity and ownership
JWT role `VENDOR` + live `GET /vendors/me` (approved + active). `resolveWritableVendorId` / `assertOwnStore` in catalog (`vendor-access.ts`). marketing-service must copy this pattern. It has no vendor/catalog HTTP client yet.

---

## 3. Cloudflare R2 integration audit [VERIFIED]

`services/media-service` (port 3012) is the single storage gateway. No other service talks to R2.

| Concern | Public bucket (`R2_BUCKET`) | Private bucket (`R2_PRIVATE_BUCKET`) |
|---|---|---|
| Upload | `POST /media/upload` multipart `file, folder, entityId`. Roles VENDOR, ADMIN, COURIER, DELIVERY_MANAGER (`media.routes.ts`) | `POST /media/submission-images` (VENDOR only, per-user rate limit) |
| Validation | multer MIME allowlist jpeg/png/webp, 10 MB (`upload.middleware.ts`). **No magic-byte check, no dimension check** | Magic bytes, full decode, min 800×800, max 5 MB, max pixels, EXIF strip (`submission-image.validator.ts`) |
| Processing | `sharp` → one WebP ≤1200 px wide (`small/medium/large` all point to it) | WebP ≤1600 px square |
| Key | `{folder}/{entityId}/large.webp` with folder allowlist `products, categories, vendors, globals, *-documents` | `product-submissions/{uploaderUserId}/{uuid}.webp` (owner encoded in key) |
| Cache | `CacheControl: public, max-age=31536000, immutable` | signed URLs (TTL 600 s) |
| Stored on entity | **Full CDN URL** (`vendors.store_image`, `global_products.image_url`, `categories.icon_url`) | key, with signed URLs resolved on read via `/media/private/signed-urls` |
| Delete | `DELETE /media/file {key}` (VENDOR, ADMIN). `DELETE /media/folder` (ADMIN) | service-only `DELETE /media/private` |
| Publish | n/a | `POST /media/private/promote` copies to public `{folder}/{entityId}/large.webp` (service-only, used on submission approval) |
| Clients | admin web `ImageUploader` + `mediaService.upload`, admin mobile `ImageUploadButton` (`react-native-image-picker`), vendor web/mobile, courier, delivery | vendor web/mobile `SubmissionPhotoPicker` + rules endpoint `GET /media/submission-images/rules` |

**Problems that matter for marketing images:**
- **R-1 (stale CDN on replace):** same key + `immutable` means a replaced banner keeps being served from cache. Marketing images must use a **new server-generated id per upload**, so a replace gets a new key.
- **R-2 (caller-chosen entityId):** VENDOR chooses `entityId` for `products/` and `vendors/`. Known since Phase 0, still open.
- **R-3 (new, security): any VENDOR can delete any public object** except documents (`media.controller.ts` `deleteFile`): other stores' images, category icons, global product images. Not marketing-specific, but marketing images must not inherit it.
- **R-4:** the public path has no dimension/aspect validation, and the upload response has no width/height. Banners need per-placement aspect guidance and server-side checks.
- **R-5:** no "orphan" cleanup for public uploads that were never attached.
- **R-6:** App Experience rule images are a **manually typed URL** (`image_url`, admin web `MemDialogs.tsx:298`). That conflicts with the new mandatory "upload, don't type URLs" rule.

**Proposed marketing storage design** [RECOMMENDATION, reuses media-service, no second system]:
1. New public folder `marketing` (ADMIN only). Server-generated id per upload, key `marketing/{uuid}/large.webp`. Validated through the **existing strict validator** (magic bytes, decode, limits), with per-"purpose" min size and aspect tolerance (e.g. `HOME_HERO` 16:9 ±3 %, min 1200×675). Response includes `key, url, width, height, bytes`. `GET /media/marketing-images/rules?purpose=` mirrors the submission rules endpoint so both admin clients can pre-check and show recommended dimensions.
2. Vendor offer images: **private first, promote on approval.** A new private prefix `offer-images/{uploaderUserId}/{uuid}.webp` reuses the submission upload/stat/signed-url/promote pipeline. Unapproved vendor creatives are never publicly reachable.
3. marketing tables store the **object key** as the authoritative reference. The URL is resolved at read time from `CDN_URL` (public) or signed URLs (private, admin/vendor review only). This follows the private-bucket convention and avoids stored-URL drift. Catalog/vendor keep storing URLs, unchanged. [DECISION D-P5]
4. Delete: marketing-service deletes old objects **after** commit of a replace or removal (service-scoped `DELETE`). A daily orphan sweep handles `marketing/` keys not referenced by any row and older than 24 h.
5. App Experience rule image (R-6) moves to the same upload. The existing `image_url` column stays readable for compatibility. [DECISION D-P10]

---

## 4. Application surface inventory (six surfaces + courier)

| Surface | Path | Tracked in git | Marketing-relevant state today [VERIFIED] |
|---|---|---|---|
| Admin web | `web/admin-dashboard` | yes | App Experience pages, `ImageUploader`, submissions review, vitest set up |
| Admin mobile | `mobile/Admin` | **no** (`mobile/` gitignored) | `screens/mem` App Experience, `ImageUploadButton`, Review hub, submission review |
| Vendor web | `web/vendor-dashboard` | yes | Products, Inventory, ProductSubmissions, App Experience gate. No marketing pages |
| Vendor mobile | `mobile/Vendor` | **no** | 5 tabs. Products stack incl. Submissions. No marketing |
| Customer web | `web/customer` | yes | `HomePage.tsx`: static hero, categories, vendors grouped by type, "featured" = first 12 of `/catalog/products/search` (not curated) |
| Customer mobile | `mobile/Customer` | **no** | `HomeScreen.tsx`: header + search + categories row + vendor grid by `type`. `useHomeData` = `/catalog/categories/global` + `/vendors` |
| Courier mobile | `mobile/Courier` | **no** | Not affected by this scope (no courier placements requested). Gate only |

Shared code: `shared/` (TS, used by services and web, and copied into mobile through `@city-market/shared`), `mobile/shared-ui` (`@city-market/mobile-ui`: tokens, `AppText`, `SectionHeader`, `StatusBadge`, `EmptyState`, App Experience module).

---

## 5. Customer homepage: current gaps [VERIFIED]

| Requested section | Data available today | Gap |
|---|---|---|
| Delivery location header | user addresses with lat/lng (user-service) | not shown on home (mobile shows brand + cart) |
| Search bar | yes | – |
| Promotional banners | none | needs ads/placements |
| Shopping categories | `/catalog/categories/global` | – |
| Nearby / featured stores | `/vendors` | **no distance query, no curation**. `findAll` **ignores page/limit** and **doesn't filter `is_active`** (`vendor.repository.ts:70-73`), so customers can get inactive stores. Open/closed is the manual `vendors.status` only. Working hours are stored but don't drive status |
| Offers / discounts | none | needs offers + pricing |
| Best-selling products | **no sales data anywhere in catalog** | needs a counter. catalog already consumes `ORDER_DELIVERED` (`catalog app.ts:67`), the natural hook |
| Recently added | `vendor_products.created_at`, search default sort `created_at DESC` | catalog can't see vendor status (other DB), so products of closed/unapproved stores can appear |
| Additional categories | yes | – |
| Product "sizes" | `measurement_type`, `weight_unit` only | **no size/variant model.** Show unit/weight info only (no catalog change proposed) |

Other homepage findings:
- Section order and content are hardcoded on both platforms. Mobile groups stores by the free-text `vendors.type`.
- Customer mobile has no image-caching library (plain `Image` via `ImageWithPlaceholder`). Banner and product carousels will need sized (WebP ≤1200 px) URLs and lazy rendering (`FlatList` windowing).
- Skeleton, empty and error components exist on both platforms (`HomeScreenSkeleton`, `QueryError`, `EmptyState`; web `HomePageSkeleton`).

---

## 6. Pricing: the hard constraint [VERIFIED]

- `order-creation.manager.ts:140-161`: `unit_price` = `vendor_products.price` fetched server-side, then `PricingStrategy` × qty/grams. No discount field anywhere in order_db (`vendor_order_items`: `unit_price`, `total_price` only).
- Cart totals on **both** customer clients are computed **client-side from cached prices** (`mobile/Customer/src/app/CartContext.tsx:99`, `web/customer/src/store/cartStore.ts:89`). There's no `POST /orders/quote`.
- The commission recalculation bug from Phase 0 is **still present**: `proposal.manager.ts:382` calls `CommissionCalculator.calculate(newSubtotal, tiers)` without vendor/type.
- order-service now has a test harness (P1-08: `src/__tests__/*`), but **no characterization tests of pricing** (create totals, proposals, partial failure, settlement).
- catalog emits no price-change event. `PATCH /products/:id/price` keeps no history.

**Consequence:** "approved offers appear in the Customer apps" and "prices shown match the order price" **can't both hold** unless order-service applies the approved offer price at order creation. That's the approved Phase 0 design (§H: merchant-funded, `vendor_orders.subtotal` = net, so settlement and courier cash stay correct with no code change). A customer-visible discount without order-service integration would be a false price. This is the riskiest part of the plan (§10, Phase C). [DECISION D-P1]

---

## 7. Gaps, bugs and limitations (consolidated)

| # | Finding | Severity | Plan |
|---|---|---|---|
| G-1 | Ads, placements, campaigns, offers don't exist (request premise) | – | build (§10) |
| G-2 | No order-service offer pricing, no server quote, client-side cart totals | **High** | Phase C |
| G-3 | No customer/merchant route categories or catalog/vendor clients in marketing-service | Med | Phase A |
| G-4 | Vendor list: no pagination, no `is_active` filter for customers, no distance | Med (bug) | Phase A (vendor-service) |
| G-5 | No sales data for "best-selling" | Med | Phase A (catalog daily sales counter on `ORDER_DELIVERED`) |
| G-6 | Catalog product lists can't exclude closed/unapproved/inactive stores | Med | home feed filters via vendor-service batch lookup (§10 A.6) |
| G-7 | R-1 stale CDN on replace | Med | server ids for marketing |
| G-8 | R-3 any VENDOR can delete any public media object | **High (security, pre-existing)** | [DECISION D-P9]: fix now (restrict VENDOR delete to keys it owns) or separately |
| G-9 | R-2 caller-chosen entityId for VENDOR uploads | Med (pre-existing) | not needed for marketing. Separate fix |
| G-10 | App Experience image is a typed URL | Low | D-P10 |
| G-11 | Outbox table keyed by `app_key` ENUM, so marketing events can't use it as is | Med | generalize: nullable `app_key` + `aggregate_type/aggregate_id` (schema.sql edit + `marketing_db` reset, per [no-migrations rule]) |
| G-12 | Commission recalc ignores vendor/type tiers (`proposal.manager.ts:382`) | Med (pre-existing) | Phase C fixes it with tests (offers make proposals on discounted lines common) |
| G-13 | No marketing push opt-in (`marketing_push_enabled`) in notification-service, though D-13 says opt-in OFF | – | **customer campaign push stays out of scope** (no rule is broken if nothing is sent). Vendor campaign-invite notifications treated as operational (D-P7) |
| G-14 | All mobile apps (`mobile/`) are gitignored: 3 of 6 surfaces have no version control, review diff or rollback | **High (process)** | [DECISION D-P11] |
| G-15 | Older mobile builds can't render new section types | Med | clients **skip unknown section types**. Sections carry `minAppVersion` per platform |
| G-16 | `VENDOR_STATUS_UPDATED` is declared in `EventType` but never published | Low | not needed (feed reads status live, cached 30 s) |

---

## 8. Differences from the Phase 0 design (documented reasons)

1. **Campaigns are vendor-targeted invitations first** (request §5), not customer landing pages. The Phase 0 `campaigns` + `campaign_merchants` model fits, with additions: objectives, instructions, participation deadline, eligible vendor types/vendors, eligible global categories, `max_discount_pct`, offer type rules (`STANDARD` ≤30 d / `FLASH` ≤24 h), terms (ar/en), optional benefits (featured placement). A campaign gets **two independent audience flags**: `vendor_visible` (invitation) and `customer_visible` (landing/offers section). Ads stay separate entities that may *link* to a campaign. This keeps "campaign ≠ advertisement".
2. **Offer types narrowed for v1** to `PERCENTAGE` and `FIXED_PRICE` (the vendor "sets the promotional price or discount"), each per product line. The flash rule comes from the campaign (`FLASH` ⇒ window ≤24 h). Buy-X-Get-Y, quantity caps and coupons are deferred (they need the usage ledger). [DECISION D-P2]
3. **Offer statuses as requested.** Stored: `DRAFT, PENDING_REVIEW, APPROVED, REJECTED, PAUSED, WITHDRAWN`. Derived from time on read and in order-service: `SCHEDULED` (approved, before start), `ACTIVE`, `EXPIRED` (after end, or campaign ended). Same rule as App Experience: state is never a flag a missed job can leave stale. The API exposes the requested 8 states as `displayStatus`. Phase 0 `NEEDS_CHANGES` is dropped unless you want it.
4. **No separate admin-mobile "approvals only" limit (D-11).** The request says Admin mobile must manage without the web. Proposal: mobile gets full review, campaign create/edit, ad create/edit with upload, and homepage section enable/disable/reorder/publish. The drag-and-drop layout builder and live side-by-side preview stay web-first, with a simpler preview on mobile. [DECISION D-P6]
5. **Merchant-created ads:** the request preserves the rule (merchant ads → Customer app only) but asks only for admin ad management. Proposal: the schema enforces the rule (`source=MERCHANT` ⇒ placement app must be `CUSTOMER`, CHECK + validation), but **merchant ad submission UI/payment (Phase 0 Phase 03) is out of scope** here. [DECISION D-P4]
6. **Placements** stay code-defined and seeded, not admin-creatable (Phase 0 §D.F), because a placement needs client code. The homepage, however, becomes admin-configurable: a home section of type `BANNER` *references* a placement, so the admin controls where banners appear on the homepage without new placements. Placement additions: `HOME_INLINE_1..3` (3:1), and `VENDOR_DASHBOARD_BANNER` (Vendor web + mobile, platform ads only).

---

## 9. Decisions needed before Phase 2 starts

| ID | Question | Recommendation |
|---|---|---|
| **D-P1 ★** | Integrate approved offer prices into order-service pricing now (snapshot columns, server quote, cart/checkout from quote)? Without it, customer-visible offers can't be honest. | **Yes**, minimal subset of Phase 0 §H: per-line `original_unit_price`, `offer_id`, `offer_revision`. `unit_price` = effective price. `vendor_orders.gross_subtotal`/`offer_discount_amount`. `POST /orders/quote`. Gate: pricing characterization tests first. |
| **D-P2 ★** | Offer types v1: PERCENTAGE + FIXED_PRICE per product, flash via campaign (≤24 h)? Defer BXGY/caps/coupons? | Yes |
| **D-P3 ★** | When the merchant changes the product's price during an approved offer? | order-service applies the offer **only if the current price equals the reference price captured at approval** (synchronous, can't be bypassed). catalog emits `VENDOR_PRODUCT_PRICE_CHANGED`, and marketing auto-pauses (`PAUSED/PRICE_CHANGED`) and notifies the merchant |
| **D-P4** | Merchant-created ad UI + manual payment in scope now? | No. Enforce the rule in the schema, build later |
| **D-P5** | Store R2 object **keys** in marketing tables (URL resolved at read)? | Yes |
| **D-P6** | Admin mobile scope (see §8.4) | As proposed |
| **D-P7** | Vendor campaign-invitation notifications: operational (always sent, in-app + push) rather than "marketing push" under opt-in? | Operational. Customer campaign push stays out of scope |
| **D-P8** | Material edit of an APPROVED offer: (a) goes back to PENDING_REVIEW and **stops serving** until re-approved, or (b) keeps the approved revision live while the new revision is reviewed? | (a), simpler and can't be bypassed. Pause/withdraw always allowed without review |
| **D-P9** | Fix R-3 (any vendor can delete any public media) in this work? | Yes, small and high-value |
| **D-P10** | Replace the App Experience typed image URL with the upload? | Yes (keep column, add `image_key`) |
| **D-P11 ★** | `mobile/` is gitignored. Should the 4 RN apps + shared-ui be versioned (separate repo or un-ignore) before changing them? I won't change git config without your OK. | Version them first. Otherwise I'll keep a dated backup copy before edits |
| **D-P12** | New permission for homepage layout, or reuse `MARKETING_MANAGE`? Offer review = `MARKETING_APPROVE`? Who gets grants (no implicit grants)? | Reuse `MARKETING_MANAGE` (layout, ads, placements, campaigns) and `MARKETING_APPROVE` (offer review). You grant them explicitly via the existing permissions API |
| **D-P13** | "Nearby": radius default (e.g. 5 km) from the customer's selected address; fall back to all active stores when no address? | Yes |
| **D-P14** | Best-selling window: last 30 days of DELIVERED quantities, per product, ties by recency? | Yes |
| **D-P15** | Max one live offer per vendor product across all campaigns? | Yes (generated-column unique key) |
| D-P16 | Customer web is guest-browsable? Then the home feed must be public (no token). Mobile requires login | Feed endpoint available to anonymous web visitors **without** personalization. Confirm |

(★ = blocks the start of Phase A.)

---

## 10. Implementation plan [RECOMMENDATION]

Work proceeds in stages with a stop for review after each, as in Phase 01. All schema changes go into `schema.sql` directly, plus an authorized reset of the affected DB only (no migrations).

### Phase A: Backend foundations (marketing, media, catalog, vendor)

**A.1 marketing_db schema** (all `CREATE TABLE IF NOT EXISTS`, inline indexes/CHECKs):
- `ad_placements` (seeded from a `shared` constant: key, app_key, surface, aspect, min px, max_items, allowed destinations, `allow_merchant`). Admin may PATCH `is_enabled/max_items/rotation` only.
- `ads` (source PLATFORM|MERCHANT, placement_key, campaign_id NULL, title/body ar+en, `image_key`, `image_width/height`, destination type+ref, window, priority, status `DRAFT|SCHEDULED|PAUSED|ARCHIVED` (+derived ACTIVE/ENDED), `revision`). Index `(placement_key, status, starts_at, ends_at, priority)`. CHECK merchant ⇒ vendor_id.
- `campaigns` (name/description/objectives/instructions/terms ar+en, `banner_image_key`, status `DRAFT|PUBLISHED|PAUSED|ARCHIVED` + derived, `starts_at, ends_at, participation_deadline`, `offer_kind STANDARD|FLASH`, `max_discount_pct ≤ 50`, `max_products_per_vendor`, `vendor_visible`, `customer_visible`, `featured_benefit` JSON, `revision`). CHECKs: `participation_deadline ≤ ends_at`, window ≤ kind limit.
- `campaign_eligibility` (campaign_id, kind `VENDOR_TYPE|VENDOR|GLOBAL_CATEGORY`, ref). Unique.
- `campaign_participations` (campaign_id, vendor_id, status, joined_at). Unique (campaign, vendor).
- `offers` (campaign_id NOT NULL, vendor_id, status, revision, starts_at, ends_at, description ar+en, `image_key` NULL (private until approved), `public_image_key`, review note/by/at, `pause_reason`, submitted_by). Index `(vendor_id, status)`, `(campaign_id, status)`, `(status, starts_at, ends_at)`.
- `offer_items` (offer_id, vendor_product_id, `discount_type PERCENTAGE|FIXED_PRICE`, value, `reference_price` (snapshot at submit, re-checked at approve), `sale_price` (computed and stored at submit by the shared pure function, then validated), `discount_pct`, `live_flag` generated). `UNIQUE(vendor_product_id, live_flag)` = one live offer per product (D-P15). CHECK `sale_price < reference_price`, `discount_pct ≤ 50`.
- `offer_history` (snapshot per status change/revision, like `product_submission_history`).
- `home_layouts` (app_key `CUSTOMER`, `draft_version`, `published_version`, published_at/by) + `home_sections` (layout version, position, type, style, title ar+en, `data_source` JSON, limits, visibility JSON: platforms, `minAppVersion` per platform, window, `hideWhenEmpty`). Publish = copy the draft into an immutable published version (one row per version, ETag = version). Rollback = re-publish an older version.
- `marketing_events` (raw impressions/clicks, 90-day retention) + `marketing_daily_stats`.
- Outbox generalization (G-11).

**A.2 Pure shared logic** (`shared/src/utils/marketing/`, unit-tested, used by marketing, order and both clients):
`computeOfferPrice(referencePrice, type, value) → {salePrice, discountPct}` with 2-dp rounding. Offer/campaign `displayStatus(now)`. Section/visibility resolver (platform, version, window). Placement registry constant. Validation limits (50 %, 30 d, 24 h).

**A.3 marketing-service APIs** (new route categories with their own guards):
- `/admin/*` (+ permission): placements, ads CRUD/schedule/pause, campaigns CRUD/publish/pause/archive, eligibility, participations list, offers review queue + `approve|reject {expectedRevision, note}`, home layout draft edit/reorder/publish/rollback, `preview` (resolves the **draft** exactly as the public feed would), analytics summaries. All writes carry `expectedRevision`, are audited and emit `ADMIN_DATA_CHANGED` (resource `marketing`).
- `/merchant/*` (VENDOR + live `GET /vendors/me` approved/active): campaigns visible to me (eligibility + window + not past deadline for new offers), campaign detail, join, offers CRUD (draft), `submit`, `withdraw`, `pause`, eligible products (`catalog` lookup: own store, eligible category, available, not in another live offer). **vendorId is resolved server-side only.**
- `/customer/*` + public read (D-P16): `GET /customer/home?platform&version&lat&lng`: published layout + resolved marketing content (banner items, offer cards hydrated through catalog/vendor batch calls with closed/inactive/unavailable filtering). `GET /customer/placements/:key/items`. `GET /customer/campaigns/:id`. `POST /customer/offers/lookup {vendorProductIds≤100}` (strikethrough prices on any product card). `POST /customer/events/batch`. Redis cache 30–60 s with fence-delete on write (existing pattern).
- `/internal/*`: `POST /internal/offers/effective {vendorProductIds, at}` for order-service (scope `order`): returns the approved, in-window offer line (`offerId, revision, referencePrice, discountType, value`). **No price math here.** order-service computes with the shared function.
- Scheduler: extend the reconciler to emit `OFFER_ACTIVATED/EXPIRED`, `CAMPAIGN_*` boundary events and bust caches at window edges.

**A.4 media-service:** `marketing` folder (ADMIN, server ids, strict validator + purpose rules), `offer-images/` private prefix (VENDOR) + promote. Rules endpoint. R-3 fix (D-P9).

**A.5 catalog-service:** `vendor_product_sales_daily` counter on `ORDER_DELIVERED` (idempotent by order id) + `GET /products/best-selling?days&limit`. `GET /products/new-arrivals`. Batch `POST /products/bulk` if not present. `VENDOR_PRODUCT_PRICE_CHANGED` event + `vendor_product_price_history`.

**A.6 vendor-service:** fix `findAll` pagination + exclude `is_active=false` / non-approved for non-admins. `GET /vendors/nearby?lat&lng&radiusKm&limit` (haversine with a bounding-box prefilter on lat/lng index).

**A.7 notification-service:** consumers for `CAMPAIGN_PUBLISHED` (eligible vendors, D-P7), `OFFER_REVIEWED` (vendor), `OFFER_SUBMITTED` (admin badge, `MARKETING_APPROVE` holders), `OFFER_AUTO_PAUSED`. Dedupe keys `{event}:{id}:r{revision}`. ar/en locale keys.

### Phase B: Admin web + Admin mobile
Shared typed client `shared/src/utils/marketing/admin-client.ts` (same pattern as App Experience `admin-client.ts`). Admin web: "Marketing" sidebar group with Home Layout (section list, drag reorder, per-type editor, draft/published badge, device-frame preview of draft for mobile and web widths, publish/rollback), Placements, Ads (editor with `AspectImageUploader`: pick, preview, replace, remove, progress, type/size/dimension validation, recommended size per placement, placement preview), Campaigns (editor, eligibility, banner upload, participants), Offers review queue (product, original vs offer price, discount %, price history, approve/reject with reason), Analytics. Admin mobile: the same workflows per D-P6, using `react-native-image-picker` + upload progress (axios `onUploadProgress`), Review hub gains an **Offers** queue with badge.

### Phase C: Order pricing integration (gate: characterization tests)
1. Characterization tests for order create totals, each proposal type, partial delivery failure, settlement and cash. Fix G-12 with a test.
2. order-service calls `/internal/offers/effective` **before** the transaction (1.5 s timeout). Applies only if `current price == referencePrice` (D-P3) and the offer is in window at `now`. `unit_price` = sale price, plus snapshot columns. Commission on net (D-7). Marketing unreachable ⇒ regular price, **but** the client sent a `quoteHash`, so a mismatch returns 409 `prices_changed`, and the customer never pays a price they didn't see.
3. `POST /orders/quote` (same body as create) returns per-line original/effective/discount + totals. Both customer clients compute cart/checkout totals from it, with client totals as a fallback display only.
4. Proposal/weight/unavailable recalculation keeps `unit_price` (already the effective price), so no change in `priceLine` for these two offer types. Tests prove it.
5. Invariants as tests: settlement = Σ net − commission. Cash = Σ net + fee. Expired offer never applies. Price changed ⇒ not applied.

### Phase D: Vendor web + Vendor mobile
"Marketing" entry (Vendor mobile: Dashboard card + Profile row, no 6th tab. Vendor web: sidebar item): campaign list (status chips, deadline countdown), campaign detail (objectives, eligibility, limits, terms, Participate), offer wizard (eligible own products, discount % or price, live original → sale preview with policy-limit errors, window inside campaign limits, optional image via private upload, review screen, submit), My offers (8 display states, admin feedback, withdraw/pause, edit ⇒ re-review per D-P8). `VENDOR_DASHBOARD_BANNER` placement. Same shared client and query keys on both.

### Phase E: Customer web + Customer mobile
Shared home-feed contract + section renderer registry (unknown type ⇒ skip). Section components: LocationHeader (selected address + change), Search, BannerCarousel (aspect-locked, RTL paging, impression ≥50 % for ≥1 s), Categories (chips/grid), Stores (nearby/featured/by type, open/closed/unavailable states, no placeholder tiles), Products (best-selling/new/offers/campaign, image, name, unit/weight, price, strikethrough + badge, merchant name), CampaignHighlight. Skeleton per section, hide-when-empty, per-section error with retry, horizontal pagination ("see all" → paged list). Product cards everywhere use `offers/lookup` for display, and cart/checkout use `/orders/quote`. Design tokens: mobile `@city-market/mobile-ui` tokens. Web: Tailwind theme tokens aligned to the same spacing/type scale and card sizes.

### Phase F: Verification
Automated: shared pure functions; marketing unit + disposable-MySQL integration (authz matrix, vendor isolation 403s, status transitions under concurrency, one-live-offer unique key, expectedRevision conflicts, scheduler boundaries, cache fencing); media (folder auth, validation, server ids, promote, delete authz); catalog sales counter idempotency; vendor nearby; order pricing invariants; notification consumers; client tests (vitest on 3 web apps, Jest for RN where the toolchain exists). Regression: the existing App Experience, availability, scheduler and client gate suites. Live E2E (needs your authorization for rebuild/restart and real R2): admin uploads banner + creates campaign → vendor sees it (web + mobile) → submits offer → admin approves (web and mobile) → offer on customer home (web + mobile) → product opens → order placed at offer price → settlement net checked. Device/browser runs for the 6 surfaces.

### Ordering and sizing
A (≈2 wk) → B and D UI in parallel with C (≈2–3 wk, C is the critical path) → E (≈2 wk) → F (≈1 wk). Native release needed for each mobile app once B/D/E UI lands. After that, homepage, banner and campaign content changes are config-only.

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Money correctness in order-service | Characterization tests first. Shared pure price function. Reference-price guard. Merchant-funded by construction (net subtotal) |
| Stale prices in carts | Server quote + `quoteHash` 409 |
| Fake discounts (raise then discount) | Reference price at submit/approve, price history in review, auto-pause on change, 50 % cap |
| Vendor data leakage | vendorId only from server, repository methods require vendorId, cross-store 403 tests |
| Image abuse / stale CDN | Strict validator, server ids, private until approval, orphan sweep |
| Old app builds and new section types | Skip unknown types, `minAppVersion` per section |
| Home feed latency (fan-out to catalog/vendor) | Batched calls, Redis 30–60 s, stale-while-revalidate, per-section failure isolation |
| Unversioned mobile code | D-P11 |

---

**End of Phase 1.** Nothing was implemented. Waiting for your answers to §9 (★ first) and approval of the plan before Phase A.

---

## Phase A — implemented (2026-12-30, uncommitted, not yet deployed)

**marketing-service** (all under `/api/v1/marketing`):

| Category | Guard | Endpoints |
|---|---|---|
| `/admin/marketing/*` | ADMIN user + live permission check | campaigns CRUD/publish/pause/archive, ads CRUD/status, placements, offers review (approve/reject/pause/resume), home draft/publish/rollback/preview/versions, stats |
| `/merchant/*` | VENDOR user; store resolved from the token via vendor-service `/vendors/me` | open campaigns, offers CRUD, preview, submit, withdraw, pause, resume |
| `/customer/*` | CUSTOMER or ADMIN user (D-P16) | `GET /home`, `GET /placements/:key`, `GET /offers`, `POST /offers/lookup`, `GET /campaigns/:id`, `POST /events` (rate limited) |
| `/internal/offers/effective` | service scope `order` only | servable offer lines (data only; order-service checks the reference price and computes the order, Phase C) |

Permissions (D-P12): `MARKETING_MANAGE` = campaigns, ads, placements, homepage, stats; `MARKETING_APPROVE` = offer decisions; reads of campaigns/offers = either. No implicit grants either way with APP_CONTROL / APP_EMERGENCY.

Rules enforced server-side: max 50 % (and the campaign's own min/max), 30-day / 24-hour (FLASH) windows inside the campaign, participation deadline, eligibility (types / ids / categories), per-store product limit, one live offer per product (locking read at submit and approve), revision checks on every decision, any edit returns the offer to DRAFT (D-P8 a), reference price re-checked at approval, published campaign rules frozen. D-P3: catalog `VENDOR_PRODUCT_PRICE_CHANGED` → offer auto-paused `PRICE_CHANGED`, merchant notified; the customer feed and lookup also hide any line whose reference price ≠ current price.

Events (outbox, `app_key` NULL): `CAMPAIGN_PUBLISHED` (eligible store users), `OFFER_SUBMITTED` (admins), `OFFER_STATUS_CHANGED` (merchant), `ADMIN_DATA_CHANGED` resource `marketing`. notification-service consumers dedupe on `{event}:{id}:r{revision}`; ar/en keys added. Admin notification target `offer` added (admin web links it from Phase B).

Homepage: customers get `DEFAULT_HOME_SECTIONS` (today's page) until the first publish.

**Other services:** catalog — price history, sales counters (`order.delivered`, once per order), `GET /products/best-selling`, `POST /products/bulk`, price changes published; vendor — `GET /vendors/nearby`, non-admin lists exclude inactive/suspended stores; media — marketing image uploads (admin public, merchant private + promote), `DELETE /media/file` admin/service only (R-3).

Not in Phase A: order pricing (Phase C), client UIs (B, D, E).

## Phase B — implemented (2026-12-30): Admin web + Admin mobile

**Shared client** `shared/src/utils/marketing/admin-client.ts` (used by both admin apps): typed API for campaigns, placements, ads, offers, homepage, stats and image upload; `marketingAdminCapabilities` (MANAGE / APPROVE independent, either reads); per-state action helpers mirroring marketing-service (`offerAdminActions`, `campaignAdminActions`, `adAdminActions`); `isMarketingConflict`; `MarketingHomeLayoutError` (server issues per section). `home-layout.ts` gained `newHomeSection`, `HOME_SOURCE_MODES`, `homeSourceWithMode` so both editors start sections the same way.

**Admin web** `/marketing` (sidebar "Marketing"; tabs follow permissions, `?tab=` deep links):
- Offer review: queue filters, line table (price at submission vs current catalog price vs offer price), approve disabled on any mismatch or when the catalog is unavailable, reject needs a reason (≥ 5 letters/digits), pause/resume, history. Notification `ADMIN_OFFER_REVIEW` opens `/marketing?tab=offers&offer=<id>`.
- Campaigns: list, form (bilingual texts, R2 banner upload, window/deadline, kind, discount bounds, product limit, eligibility by type/store/category, visibility), publish/pause/archive with confirmation; rules read-only after publish.
- Ads & placements: placement on/off and item limit; ads with R2 upload for the placement's shape, destination pickers (https-only links), window, priority, status actions, 30-day views/clicks/CTR.
- Customer homepage: section editor (add, remove, reorder, enable, titles, style, limit, source and its fields, visibility), save draft, live preview, publish with note, versions and restore. Server layout issues are shown on the affected section.

**Admin mobile** (`mobile/Admin`, own repo): More → Marketing hub; offer queue and review (also in Review hub with unread badge; push tap and `citymarketadmin://offers/<id>` open the review), campaigns list/form with banner upload, ads/placements and ad form with upload, homepage editor (reorder, on/off, edit, add, remove, save, preview, publish, restore). Section visibility is shown and preserved on mobile; it is edited on the web.

**Fix:** mobile unread summary treats a missing list as empty (a notification-service older than the app no longer crashes the Review hub).

**Tests:** shared 381/381 (+7 admin-client); admin web vitest 23/23 (+10 marketing), typecheck/lint/build clean; admin mobile jest 43/43 (+9 marketing), typecheck clean, lint 0 errors (5 pre-existing MainTabs warnings). Not verified on a device or against the live stack.

## Phase C — implemented (2026-12-30): order pricing with approved offers (order-service)

**Characterization first** (`src/__tests__/pricing.mysql.test.ts`, real MySQL, real repositories and `OrderService`). These tests were run against the code before any change. They exposed four existing bugs, now fixed:
- **Rounding drift:** line totals, sums, commission and order totals were not rounded to the cent (lines 9.38 + 9.38 gave a subtotal of 18.75). Fixed with `roundMoney` everywhere a total is computed.
- **G-12, tier lost on recalculation:** after a proposal, commission fell back to the global tier. `vendor_orders.vendor_type` is now snapshotted at creation and used. Tiers are now read on the transaction connection.
- **UNAVAILABLE accepted did nothing:** the falsy guards in `VendorOrderItemRepository.update` dropped writes of 0. They now check for `undefined`.
- **Rejected proposal left totals stale:** a cancelled vendor order still counted in the customer order. Rejection now recalculates; customer totals sum live vendor orders only.

**Offers (D-P1/D-P2/D-P3), merchant-funded:**
- Before the transaction, order-service asks marketing-service for offer lines: `POST /internal/offers/effective`, service scope `order`, 1.5 s timeout, 401 → new token once, batches of at most 200 ids.
- A line is priced at the sale price only if all of these hold:
  - it is the same store's product;
  - it is still in its window;
  - it is cheaper than the current price;
  - the product's current price equals the reference price the offer was approved at.
- Otherwise the regular price applies. D-P3's automatic pause is marketing-service's job: Phase A detects price changes there. order-service never charges an offer against a changed price.
- Weight lines use the sale price per kg.
- **Snapshot columns** (`schema.sql`, no migrations):
  - `vendor_order_items`: `original_unit_price`, `offer_id`, `offer_revision`, plus a CHECK that the sale price is below the original;
  - `vendor_orders` and `customer_orders`: `offer_discount_amount`.
  - Subtotals are net, so commission, settlement and courier cash are unchanged. The saving is kept up to date through proposals and partial delivery failure.
- **`POST /orders/quote`** (CUSTOMER):
  - Request body: the same as create.
  - Writes nothing.
  - Not gated by app availability.
  - Response: per-line regular and charged price, vendor subtotals and savings, delivery fee, total, `quoteHash`, and `offersUnavailable`.
- **Create with a `quoteHash`:** if the price is no longer the one quoted, create returns **409 `prices_changed`** and writes nothing. Without a quoteHash, an unreachable marketing-service means regular prices.
- The delivery fee is now rounded to the cent (the quote and the stored order differed by fractions of a cent).
- Shared `CustomerOrder`/`VendorOrder`/`VendorOrderItem` gained optional `offerDiscountAmount` / `originalUnitPrice` / `offerId`.

**Tests:** order-service 48/48 with the MySQL env:
- 18 pricing/integration tests: 9 characterization + 9 offer scenarios. The offer scenarios cover: applied, weight, not applied in 4 cases, quote = create, 409, marketing down, proposals on offer lines, unavailable offer line, and settlement of an offer order.
- 8 client/pricing unit tests.
- The availability cross-check now allows `POST /quote` (it never calls `assertNewWorkAllowed`).

Build clean. Not run against the live stack.

**Open (business):** in a vendor order with some proposals accepted and some rejected, the vendor order stays CONFIRMED and a rejected item stays priced, although its stock was released. This behaviour is unchanged (it predates Phase C). Decide in Phase E with the customer UI.

## Phase D — implemented (2026-12-30): Vendor web + Vendor mobile offers

**Shared** `shared/src/utils/marketing/merchant-client.ts`, used by both vendor apps:
- `createMarketingMerchantApi`: open campaigns, own offers, preview, create/update (draft or submit), submit/withdraw/pause/resume with the expected revision, and the private offer-image upload.
- `offerMerchantActions`: what each state allows, the same rules as marketing-service. It includes `needsResubmit` for a `PRICE_CHANGED` pause.
- `previewOfferLine` and `offerWindowProblem`: form pre-checks with the server's error codes, based on the shared `computeOfferLine`.

**Vendor web** (`/offers`, sidebar "Offers & campaigns"):
- Open campaigns: rules, window, deadline, discount range, product limit, instructions, terms. When a campaign is blocked, the reason is shown.
- The offer editor:
  - picks from the store's products, limited to the campaign's categories;
  - each line takes a percentage off or an offer price, with a live preview of the offer price (per kg for weight products);
  - offer window, bilingual title and description, square R2 image uploaded privately;
  - save as draft or submit;
  - warns that editing a live offer takes it off until re-approved.
- My offers: filtered by status. The detail view shows the status explanation, the reviewer's note, the pause reason and history, and the actions allowed in that state. On a revision conflict, it reloads and says so.

**Vendor mobile** (own repo): the same flow in the Products stack (Offers / OfferForm / OfferDetail), with an entry in the Products header. Push taps: `MARKETING_OFFER` opens the offer; `MARKETING_CAMPAIGN` opens open campaigns. Dates are typed as `YYYY-MM-DD HH:MM` (the app has no date picker). The image upload uses React Native multipart with a 60 s timeout.

**Fixes:** mobile/Vendor's existing type error in `OrderPreparationModal` (proposal list typing; behaviour unchanged) and an unused import in the same file.

**Tests:**

| Package | Result |
|---|---|
| shared | 386/386 (+5 merchant client) |
| vendor web | vitest 21/21 (+7 offers); typecheck and build clean; my files lint clean (71 lint problems in other files, unchanged) |
| vendor mobile | jest 11/11 (+7 offers) and tsc clean. `App.test.tsx` fails to load `react-native-config`; it failed the same way before this phase. |

Not verified on a device or against the live stack.

## Phase E — implemented (2026-12-30)

- marketing-service: audience platform/version read from `X-Platform` / `X-App-Version` (the headers clients send); test added.
- shared: `utils/marketing/customer-client.ts` (feed types, `createMarketingCustomerApi`, `adTarget`, `localizedText`, batched/deduped event tracker, `OrderQuote` types, `isPricesChanged`); `CreateOrderDto.quoteHash`.
- Customer web: feed-driven homepage (legacy fallback on error/empty), offer prices on cards/product page, `/offers`, `/campaigns/:id`, cart/checkout priced by `POST /orders/quote`, order sent with `quoteHash`, 409 `prices_changed` re-quotes and asks to confirm; impressions/clicks tracked. 18/18 vitest, build OK.
- Customer mobile (own repo): same features (HomeFeed, Offers/Campaign screens, quote-priced cart/checkout). tsc OK; existing jest 4/4 (App.test.tsx suite fails to load as at baseline). New mobile tests not written yet.
- Open: mixed accepted/rejected proposals keep the rejected item priced (business decision pending). Next: Phase F end-to-end.
