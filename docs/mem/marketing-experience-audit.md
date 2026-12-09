# Marketing & Experience Management (MEM): Phase 0 Audit and Implementation Plan

Status: audit only. No source, schema, config or dependency changes were made.
Date: 2026-12-04. Repo state: `master` @ `5665718` (clean).

Labels used in this document:
- **[VERIFIED]**: read in the source, with a file reference.
- **[RECOMMENDATION]**: proposed design. Nothing like it exists yet.
- **[ASSUMPTION]**: believed true, but not proven from code.
- **[UNKNOWN]**: could not be checked here. The text says what would settle it.

---

## A. Executive summary

CityMarket is a **TypeScript/Express microservice backend**: 12 services, each with its own MySQL 8 database, plus RabbitMQ events, Redis, BullMQ and a Socket.IO gateway. Around it sit **5 React Native apps** (Admin, Customer, Vendor, Delivery office, Courier) and **4 React web apps** (admin, vendor and delivery dashboards, and a customer web app). Nothing marketing-related exists today: no campaigns, offers, coupons, banners, ads, placements, app modes, version gating or analytics. A repo-wide search for coupon/campaign/promo/discount/advert/banner/maintenance/force-update finds only notification "banners", meaning in-app push toasts.

MEM is **feasible**, and most of the infrastructure it needs is already there:

| Need | Existing building block |
|---|---|
| Scheduling and auto-transitions | BullMQ delayed jobs (`shared/src/node/queues/sla-queue.ts`) + Redis |
| Event propagation | RabbitMQ bus (`shared/src/node/messaging/rabbitmq-bus.ts`), `EventType` enum |
| Live config invalidation | Socket.IO gateway with `role:*`, `user:*`, `vendor:*`, `courier:freelance` rooms (`services/websocket-gateway/src/socket.ts:41-84`) |
| Push | FCM via firebase-admin, per-user preferences, `dedupe_key` (notification-service) |
| Images | media-service → Cloudflare R2 (public bucket) plus a private bucket with signed URLs |
| Approval workflow pattern | `product_submissions` + `product_submission_history` (revision, review note, NEEDS_CHANGES, idempotent approval) |
| Admin realtime and audit line | `admin-change-publisher` middleware (`ADMIN_DATA_CHANGED` + log line) |

These are the blockers and high-risk areas you need to know about before Phase 01:

1. **Money must stay merchant-funded by construction.** Vendor settlement pays `SUM(vendor_orders.subtotal) − SUM(commission_amount)` (`order-service/.../settlement.service.ts:36-38`). The courier collects `deliveries.total_price + delivery_fee` in cash (`delivery-service/.../delivery.service.ts:1072`), and `total_price` is the sum of vendor-order `totalAmount`. If a discount reduced only what the customer pays while `subtotal` stayed gross, **CityMarket would silently fund every discount**. The design in §H keeps `vendor_orders.subtotal` = *net, merchant-funded amount*, so the existing settlement and cash math stay correct without changes.
2. **Order pricing has three recalculation paths** besides creation: quantity reduction, weight adjustment, and unavailable items (`proposal.manager.ts:167-206, 366-407`), plus partial delivery failure (`order.service.ts:423-470`). Every path recomputes `unit_price × qty`. Any discount has to survive these paths, and Buy-X-Get-Y can't be expressed as a unit price.
3. **order-service has zero automated tests.** The services that have tests are catalog, media, notification, admin and websocket-gateway. Phase 04 must not change pricing until characterization tests pin today's behavior.
4. **The RBAC is too coarse for "authorized administrators".** There is a single `ADMIN` role. `authorize()` lets *any* service token through (`shared/src/node/middlewares/auth.middleware.ts:104-108`). There are no permissions or scopes for admins.
5. **Pre-existing security gap (still open):** auth-service `GET /users`, `GET /users/:id` and `PATCH /users/:id/status` have no authentication (`auth-service/src/presentation/routes/auth.routes.ts:17-20`). Anyone who can reach the service can deactivate users. Fix this before adding more admin-only power.
6. **There is no separate "Free Courier App".** One Courier binary serves both `OFFICE` and `FREELANCE` couriers, switching on `profile.courierType` (`mobile/Courier/src/navigation/RootNavigator.tsx:53-88`). `AppType` has only `COURIER`. Per-app config for "Free Courier" therefore resolves only **after login**.
7. **There is no geographic model.** No zones or districts exist, and service-area geofencing is planned but not built (`docs/features/service-area-geofencing.md`). "Geographic targeting" needs a new, minimal zone model, or should be deferred.
8. **Free delivery can't be funded today without new rules.** The courier and office are paid from `deliveries.delivery_fee`. A free-delivery offer that zeroes the fee would leave the courier unpaid unless a funder is defined and the delivery-service cash math changes.

**Overall verdict:** build MEM as **one new `marketing-service`** (own `marketing_db`) for definitions, workflow, placements, app config and analytics. Keep **order-service as the only place money is computed and recorded**, with promotion snapshots and usage counters inside its existing order transaction. Estimated total effort is about 10–14 developer-weeks across 6 phases (see §K). Each phase can ship and be tested on its own.

---

## B. Existing architecture map [VERIFIED]

### B.1 Backend services

| Service | DB | Role relevant to MEM |
|---|---|---|
| `api-gateway` | – | Dev-only reverse proxy (`api-gateway/src/routes/index.ts`). **In production nginx routes `/api/v1/<svc>` straight to each service** (`nginx/nginx.ssl.conf:61-150`). A new service needs entries in gateway, nginx (3 confs), docker-compose and `.env.example`. |
| `auth-service` | auth_db | Users (`role` ENUM), sessions, JWT, service tokens (`/oauth/token`). |
| `user-service` | user_db | Customers, addresses (lat/lng only, no district), penalties, device info including `device_app_version`. |
| `vendor-service` | vendor_db | Vendors (lat/lng, `type`, `approval_status`), working hours, approval history. |
| `catalog-service` | catalog_db | Categories (GLOBAL/VENDOR), `global_products`, `vendor_products` (price, stock, reserved stock), product submissions. Atomic conditional stock updates (`vendor-product.repository.ts:184-234`). |
| `order-service` | order_db | `customer_orders` → `vendor_orders` → `vendor_order_items`, proposals, commission tiers, vendor settlements, status history. BullMQ SLA worker. **The pricing engine lives here.** |
| `delivery-service` | delivery_db | Deliveries (fee snapshot + courier/office/platform split), fee-split tiers, freelance dispatch, courier/office settlements, BullMQ SLA. |
| `notification-service` | notification_db | `notifications` (with `dedupe_key`), `notification_preferences` (`push_enabled` only), `device_tokens` (`app_type` ENUM), FCM provider. |
| `media-service` | – (R2) | Public upload (folders allowlist), private submission images + signed URLs, `sharp` → **one 1200px-wide WebP** (small/medium/large all point to it). |
| `admin-service` | – | BFF/facade over the other services (81 routes), audit log line + `ADMIN_DATA_CHANGED`. |
| `rating-service` | rating_db | Vendor ratings. |
| `payment-service` | payment_db | **Stub.** A `payments` table and a health route only. COD is the only flow, and there are no refunds. |
| `websocket-gateway` | – | Socket.IO. JWT handshake required. Rooms `user:`, `role:`, `vendor:`, `courier:`, `courier:freelance`, `office:`. |

Infrastructure (`docker-compose.yml`): mysql:8.0, redis:7, rabbitmq:3.13, nginx, all services, 4 web apps.
Schema convention: each service's `src/infrastructure/database/schema.sql`, edited directly. No migrations (your standing rule). DBs are reset with `npm run db:reset && npm run db:seed`.
Shared package `@city-market/shared`: enums, events, errors, `PricingStrategyFactory`, `translate()` with `locales/{ar,en}.json`; `./node` = DB, RabbitMQ, middlewares, BullMQ helpers; `./web` = server-URL helper.
Service conventions: `core/{entities,dto,interfaces}`, `application/{services,events,workers}`, `infrastructure/{repositories,http,messaging,database}`, `presentation/{routes,controllers,middlewares}`. Events are published after commit (`order-service/.../messaging/after-commit.ts`). Errors are i18n keys (`ValidationError("insufficient_stock")`).

Note: the memory note about a "monolith" migration is stale. There is no `monolith/` directory, and the system runs as microservices.

### B.2 Applications

| App | Path | Stack | Notes |
|---|---|---|---|
| Admin mobile | `mobile/Admin` (gitignored) | RN 0.83.1, React Navigation 7, TanStack Query, i18next, FCM, socket.io | 5 tabs (Dashboard, Orders, Review, Catalog, More), about 35 screens, unread badges |
| Customer mobile | `mobile/Customer` | same | **Login required** before any screen. Home = header + search + categories row + vendor grid by type. Cart is in AsyncStorage with client prices. Push-tap routing switches on `data.type` (`hooks/useNotifications.ts:107-118`). No in-app notifications screen. |
| Merchant mobile | `mobile/Vendor` | same | Tabs: Dashboard, Orders, Products (+ Submissions stack), Earnings, Profile. Gate screen for approval status. |
| Delivery office mobile | `mobile/Delivery` | same | Tabs: Dashboard, Deliveries, Earnings, Profile. Office gate/onboarding. |
| Courier mobile (office + freelance) | `mobile/Courier` | same | Tabs: Dashboard, **Jobs (freelance only)**, Deliveries, Earnings, Profile. Signup/onboarding for freelancers. |
| Shared RN UI | `mobile/shared-ui` | `AppText`, `Button`, `Layout`, `StateViews`, tokens, `createServerConfig` | consumed as built `dist/` |
| Admin web | `web/admin-dashboard` | React 19, RR7, TanStack Query, Tailwind 3, shadcn-style `ui/*`, i18next with `dir` switch | `ImageUploader`, `CdnImage`, `ListToolbar`, tables, dialogs |
| Vendor web | `web/vendor-dashboard` | React 19, RHF + zod 4, Tailwind 3 | Products, Inventory, Submissions, Payouts |
| Delivery web | `web/delivery-dashboard` | React 19, Tailwind 3 | |
| Customer web | `web/customer` | React 19, Zustand, zod 3, Tailwind 4 | Static hero on HomePage (not configurable) |

All mobile apps start with a **2-second splash timer → terms gate → auth gate** (for example `mobile/Courier/src/navigation/RootNavigator.tsx:118-140`). That is the natural hook for App Experience Control. Every app already depends on `react-native-device-info` and AsyncStorage, which covers the version read and the offline cache. All Android builds are `versionCode 1 / versionName "1.0"`.

### B.3 Integrations

- **FCM:** `notification-service/src/infrastructure/providers/push.provider.ts`. Supports per-token `send` and `sendEachForMulticast`. **Multicast is not chunked**, and FCM caps it at 500 tokens. `sendMulticastNotification(appType)` (broadcast to every device of an app type) **ignores user preferences and keeps no log.** Titles and bodies come from translation keys in `shared/src/locales`, so free-text campaign copy isn't supported yet.
- **R2:** public bucket for catalog/vendor images (the CDN URL is stored on the entity). Private bucket (`R2_PRIVATE_BUCKET`) for submission photos with signed URLs.
- **Logging/analytics:** `Logger` (console/structured) only. No analytics store, no event tracking, no metrics pipeline.

---

## C. Existing feature reuse matrix

| Capability | Classification | Evidence / what to reuse |
|---|---|---|
| Per-app modes (maintenance, coming soon, announcement) | **New** | Nothing exists. Splash/terms gates are the hook. |
| Force update by min version | **New** (partial input) | `device-info` installed. Customer app sends `appVersion` to user-service only for device fingerprinting (`user.service.ts:78`). |
| Public (pre-login) config endpoint | **New** | Every service does `app.use(authenticate)` globally. The pattern of mounting public routes before it exists (auth `register`). |
| Offline config fallback | **New** | AsyncStorage present in every app. |
| Admin audit log (DB) | **Partial** | Only a log line + `ADMIN_DATA_CHANGED` (`admin-change-publisher.ts:8-25`). DB history tables exist per domain (`vendor_approval_history`, `product_submission_history`) and are the pattern to copy. |
| Scheduling and auto-transition | **Requires extension** | BullMQ (`sla-queue.ts`) is typed to `SlaType`. Add a generic marketing queue. |
| Campaigns | **New** | – |
| Placement registry | **New** | – |
| Ads (admin and merchant) | **New** | Reuse media-service upload, the submission approval pattern and ADMIN realtime badges. |
| Manual ad payment status | **New** | payment-service is a stub. Don't build on it. |
| Product offers (%/fixed/flash) | **New** (pricing engine needs extension) | `PricingStrategyFactory` (shared), `OrderCreationManager.calculateTotals`, `ProposalManager.recalculateTotals`. |
| Buy X Get Y | **New** + pricing changes | No line-level discount concept exists. |
| Free delivery | **Requires extension in 2 services + funding decision** | `customer_orders.delivery_fee` → `ORDER_READY.deliveryFee` → `deliveries.delivery_fee` split + cash. |
| Coupons | **New** + order changes | – |
| Merchant ownership checks | **Already implemented** | `resolveWritableVendorId` / `assertOwnStore` (`catalog-service/.../vendor-access.ts`). The order-service equivalent exists too. Approval is enforced with a live `GET /vendors/me`. |
| Stock-respecting checks | **Already implemented** | `fetchAndValidateProducts` + atomic reservation in catalog. Flash-sale quotas need a new counter. |
| Original price preservation | **Partial** | `vendor_order_items.unit_price` is a snapshot at order time, but there is no "original vs paid" split. |
| Campaign push | **Requires extension** | notification-service: preferences, dedupe, tokens by app type. Needs chunking, logs, free-text copy, marketing opt-in. |
| Deep links | **Partial** | Push-tap switch on `data.type` exists in each app. There is no `Linking` config, so new types need an app release. |
| Realtime config refresh | **Requires extension** | Socket rooms exist, but only for authenticated sockets. |
| Analytics (impressions, clicks, CTR) | **New** | – |
| Orders, discount and coupon metrics | **New** (cheap once snapshots exist) | Derived from order_db snapshot columns. |
| Merchant performance reports | **New** | Vendor dashboard/app have earnings screens to place them next to. |
| i18n / RTL | **Already implemented** | i18next in every app. Admin web sets `document.dir`. RN `AppText` fixes Arabic truncation. |
| Fine-grained admin permissions | **New** | Single ADMIN role. |

---

## D. Module-by-module gap analysis

### D.A App Experience Control

**Current state [VERIFIED]:** none. No app reads remote config. App version isn't sent on API calls.

**Gaps and design [RECOMMENDATION]:**
- **App keys.** `CUSTOMER`, `MERCHANT`, `DELIVERY_OFFICE`, `COURIER`, `FREE_COURIER` (MEM-level keys, separate from `AppType`). Courier-app resolution: before login, use `COURIER`. After login, use `FREE_COURIER` when `courierType=FREELANCE`, otherwise `COURIER`. **Admin apps are excluded** so an admin can never lock themselves out.
- **Model.** For each app: one `app_experience_configs` row for the current baseline (`NORMAL` + `min_supported_version` per platform + store URLs), plus zero or more **scheduled `app_experience_rules`** with mode, content, window, and priority. The **effective mode is computed from time at read**, so it is never stored as a mutable flag that a missed job could leave stale. Precedence: `EMERGENCY override` > `FORCE_UPDATE` (version below minimum) > `MAINTENANCE` > `COMING_SOON` > `ANNOUNCEMENT` (non-blocking, dismissible) > `NORMAL`.
- **Emergency override.** A single flag per app that wins over everything, with a mandatory reason. It is audited and broadcast immediately.
- **Users already inside the app.** On each config fetch (foreground via `AppState`, every 5 minutes while open, and on socket `APP_CONFIG_CHANGED`) the app re-evaluates. Blocking modes show a full-screen overlay **except on an allowlist of essential screens**, which stay usable during `MAINTENANCE` if `allow_active_work=true` (the default):
  - Customer: OrderDetails/ReviewProposals for non-terminal orders (the customer must be able to accept or reject proposals; SLAs keep running server-side).
  - Courier/Free courier: the current delivery and DeliveryDetails (the cash is already in hand).
  - Delivery office: Deliveries list/details for in-flight deliveries.
  - Merchant: Orders/OrderDetails for open vendor orders (vendor confirmation SLA).
- **Backend enforcement (optional per rule, `block_new_work`).** order-service rejects `POST /orders` with `app_unavailable` while Customer is in MAINTENANCE/COMING_SOON. delivery-service rejects new claims while the Free Courier app is blocked. Without this, a stale or modified client could still order. Existing order/delivery state transitions are **never** blocked, so SLAs and money flows complete.
- **Caching/offline.** The public endpoint returns `ETag` and `Cache-Control: max-age=30`. marketing-service caches the resolved config in Redis (`mem:appcfg:{app}`), invalidated on write. Clients persist the last good config in AsyncStorage. With no network, they use the cached config. With no cache at all, they **fail open to NORMAL**, except that a cached FORCE_UPDATE persists until a newer config says otherwise. (Decision D-3.)
- **Version reporting.** Clients send `X-App-Key`, `X-App-Version`, `X-Platform` headers on every request (axios interceptor already exists in each app). This also feeds analytics.
- **Release cost.** The **first** integration needs one release of each of the 4 non-admin mobile apps. After that, all mode, content and schedule changes are config only. Content is rendered from a fixed template set (title, body, image, countdown, CTA), so no release is needed per announcement.
- **Web apps.** UNKNOWN whether the vendor/delivery/customer web apps are in scope (D-2). The same endpoint works for them.

### D.B Campaign management

**Current:** none. **Design:** `campaigns` (admin-only CRUD), status machine `DRAFT → SCHEDULED → ACTIVE → PAUSED → ENDED → ARCHIVED`. ACTIVE/ENDED are derived from the window, and PAUSED/ARCHIVED are manual. Targeting covers apps (multi), categories (global category ids), zones (optional, see D-6), and participation mode `OPEN | INVITE_ONLY`. Child links: `campaign_merchants` (invitation/request/approval), and offers, coupons and ads referencing `campaign_id`. Images go through media-service, using a new `marketing` folder with server-generated ids. Optional push is defined as a `campaign_notifications` row (D.H). Customer surfaces: `GET /marketing/campaigns/:id` landing (banner, description, participating stores, linked offers and coupons).

Rule: a campaign never changes prices by itself. Only approved offers and coupons do.

### D.C Offers and discounts engine

**Current [VERIFIED]:** prices come from `vendor_products.price`, fetched server-side per item at order time (`order-creation.manager.ts:103`). Client cart prices are display-only, which is correct and must stay that way. `PATCH /products/:id/price` lets the merchant change price at any time with no history.

**Design [RECOMMENDATION]:**
- An offer targets **vendor products only** (never `global_products`, which are shared by every store). Rows: `offers` (vendor_id, type, value, window, limits, campaign_id, status) + `offer_items` (vendor_product_id, reference_price captured at approval, optional per-item override).
- Types:
  - `PERCENTAGE`: unit price × (1 − p). Min/max set by admin policy.
  - `FIXED_AMOUNT`: unit price − amount, floored at a policy minimum (never ≤ 0).
  - `FIXED_PRICE` ("product discount"): explicit sale price below the reference price.
  - `FLASH_SALE`: any of the above + a short window + **`quantity_cap`** (units or grams at the sale price, enforced by an atomic counter; see §H.4).
  - `BUY_X_GET_Y`: same product only in v1 (buy X, get Y free or at Z%). UNIT products only. A line-level discount, not a unit price.
  - `FREE_DELIVERY`: **deferred** until D-9 is decided (see §H.6).
- Workflow: merchant `DRAFT → PENDING_REVIEW → (NEEDS_CHANGES ↔ PENDING_REVIEW) → APPROVED → [SCHEDULED/ACTIVE/EXPIRED derived] → PAUSED/CANCELLED`. Each edit bumps `revision`. Admin decisions name the revision they reviewed, as in product submissions. History in `offer_history`.
- Policies (`pricing_policies`, admin-managed): max discount % (global, per vendor type, per category), min sale price, max concurrent offers per product (v1: **1 active offer per vendor product**), max duration, stacking rules.
- **Fake-discount protection:**
  1. `reference_price` = the price at approval, which must equal the current price.
  2. While an offer is approved/active, a merchant price change on that product **auto-pauses** the offer (catalog emits `VENDOR_PRODUCT_PRICE_CHANGED`) and needs re-approval.
  3. Add a new `vendor_product_price_history` table in catalog so the admin can see the 30-day price history during review.
- Stock: offers never reserve stock. Normal stock checks stay authoritative. Flash caps are an additional limit.
- Expiry: the quote uses `starts_at ≤ now < ends_at AND status ∈ {APPROVED}` evaluated **at order creation in the DB**, so an expired offer can't apply even if a scheduled job is late. Orders already created keep their snapshot (D-8).
- Display: see §F.3 (catalog read-projection).

### D.D Coupon management

**Design:** admin-only. `coupons` (code unique case-insensitive, type `ORDER | MERCHANT | PRODUCT_CATEGORY`, `PERCENTAGE | FIXED`, min order value, max discount, total limit, per-customer limit, window, campaign_id, active flag, `funding = MERCHANT` (the only value allowed in v1)), plus `coupon_merchants` (vendor_id, **merchant consent status** `INVITED/ACCEPTED/DECLINED`, optional cap), and `coupon_scope_items` (vendor_product_ids or global category ids).
- **MERCHANT coupon:** applies to one vendor's vendor order and is funded by that vendor.
- **PRODUCT_CATEGORY coupon:** applies to eligible lines of *consenting* merchants only.
- **ORDER coupon (multi-merchant):** eligible base = sum of subtotals of **consenting** vendors in the order. Discount = rule(base). **Allocation is proportional to each consenting vendor's eligible subtotal**, rounded to 0.01 with largest-remainder so the sum is exact. Non-consenting vendors are excluded from both the base and the allocation. If no vendor in the cart consents, the coupon is rejected with `coupon_not_applicable`.
- One coupon per order in v1. Stacking with offers: the coupon applies to the **post-offer** amount (D-10).
- No CityMarket-funded coupons: the schema allows `funding = MERCHANT` only, enforced by validation and a CHECK.
- Delivery-fee coupons: not in v1. They need the funding policy in §H.6.

### D.E Advertisement management

**Design:** `ads` (source `PLATFORM | MERCHANT`, vendor_id for merchant ads, placement_key, creative (image key/url + `aspect`), title/description ar+en, destination `{type: CAMPAIGN | VENDOR | VENDOR_PRODUCT | CATEGORY | EXTERNAL_URL(platform only) | NONE, id/url}`, target apps follow from the placement, zones optional, window, priority, status, **payment_status `UNPAID | PAID | WAIVED | REFUNDED_MANUAL`**, `price_amount`, `payment_reference`, admin notes). Merchant ads follow the submission workflow, and **cannot go ACTIVE unless APPROVED and payment_status ∈ {PAID, WAIVED}**. Merchant destinations are limited to *their own* store or products (enforced server-side).
- Images: reuse media-service. Two gaps to fix:
  1. Uploads overwrite `${folder}/${entityId}/large.webp`. Replacing a creative at the same id would be **served stale from CDN cache**, so use a new server-generated id per upload (as courier documents already do).
  2. VENDOR may upload to `products/`/`vendors/` with a **caller-chosen entityId** (`media.controller.ts:25-45`), so one merchant could overwrite another's object. Ad creatives must use server ids. Fixing the existing hole is recommended separately.
- Merchant creatives under review should not be publicly reachable before approval. Recommended: upload to the private bucket (the submission pattern), then copy to public on approval. The existing approve flow already does this for product submissions.
- Size: media-service resizes to 1200px width, which is fine for 16:9 and 3:1 banners on phones. Aspect ratio is validated per placement at upload (± 2%).

### D.F Advertisement placement registry

Placements are **code-defined** (seeded into `ad_placements` from a constant in `shared`). Admin can edit `is_enabled`, `max_items`, `rotation`, `allow_paid` and `min_priority`. Admin **cannot create keys**, because the API exposes no POST. Proposed registry, based on the actual screens:

| Key | App | Screen / location | Content | Aspect | Max | Destinations | Paid? | Exists? |
|---|---|---|---|---|---|---|---|---|
| `HOME_HERO` | Customer (+web) | `HomeScreen` list header, between search bar and categories row | Image banner carousel | 16:9 (1200×675) | 5 | CAMPAIGN, VENDOR, VENDOR_PRODUCT, CATEGORY | Yes | Needs FE |
| `HOME_SECONDARY` | Customer (+web) | `HomeScreen` between vendor-type sections (after 1st section) | Single banner | 3:1 (1200×400) | 3 (rotating) | same | Yes | Needs FE |
| `SPONSORED_STORES` | Customer | `HomeScreen` top of first vendor grid / `AllStoresScreen` top | "Sponsored" store tile (reuses `VendorItem`) | n/a (store image) | 4 | VENDOR | Yes | Needs FE |
| `CATEGORY_BANNER` | Customer | `SearchScreen` when opened with `categoryId` (there is no dedicated category screen) | Banner | 3:1 | 1 | CAMPAIGN, VENDOR, VENDOR_PRODUCT | Yes | Needs FE |
| `SPONSORED_PRODUCTS` | Customer | `SearchScreen` results top (marked "Sponsored") | Product rows (reuses `ProductRow`) | n/a | 3 | VENDOR_PRODUCT | Yes | Needs FE. **Recommend Phase 06+**: needs relevance rules. |
| `STORE_TOP_BANNER` | Customer | `StoreDetailsScreen` under `StoreHeader` | Banner (own-store offers/campaign) | 3:1 | 1 | CAMPAIGN, VENDOR_PRODUCT (same vendor) | Merchant-own only | Needs FE |
| `CART_UPSELL` | Customer | – | – | – | – | – | **Not recommended**: checkout is COD with fee states and must stay uncluttered. | – |
| `MERCHANT_DASHBOARD_BANNER` | Merchant (+vendor web) | `Vendor/DashboardScreen` below shop-status card | Platform announcement/campaign invite | 3:1 | 1 | CAMPAIGN, INTERNAL_SCREEN(Marketing) | **No** (platform only) | Needs FE |
| `DELIVERY_DASHBOARD_BANNER` | Delivery office (+web) | `Delivery/DashboardScreen` below "needs action" | Platform notice | 3:1 | 1 | NONE, EXTERNAL_URL | No | Needs FE |
| `COURIER_DASHBOARD_BANNER` | Courier (OFFICE) | `Courier/DashboardScreen` **only when no current task** | Platform notice | 3:1 | 1 | NONE, EXTERNAL_URL | No | Needs FE |
| `FREE_COURIER_DASHBOARD_BANNER` | Courier (FREELANCE) | same screen, freelance branch | Platform notice (incentives) | 3:1 | 1 | NONE, EXTERNAL_URL | No | Needs FE |

UX rule for courier and office placements: never shown over an active task, and never on Jobs/Deliveries lists, where they would compete with time-critical actions. Paid third-party or merchant ads are **not recommended** on courier, office or merchant apps (D-12).

### D.G Merchant participation and approval

**Current [VERIFIED]:** merchant identity = JWT role VENDOR + live `GET /vendors/me` (approved + active) on each write. Product-submission screens in the Vendor app and vendor web are a ready template (list, form, detail with review note, resubmit).

**Design:** a new **"Marketing" entry** in the Vendor app Profile/Dashboard (not a 6th tab: there are already 5) → stack with Campaigns, My Offers, My Ads, My Submissions (unified list of offer/ad/participation requests with status and review notes), and Performance. Every merchant call is checked server-side in marketing-service with the same `resolveWritableVendorId` logic (copy the helper; the HTTP call to vendor-service is cached 30s per token). Offer creation lets the merchant pick only **their own** vendor products (marketing-service validates via a catalog call `GET /products/:id` → `vendorId` match). Vendor web gets the same pages.

### D.H Campaign push notifications

**Current [VERIFIED]:** per-user send with preferences + dedupe, and per-app-type broadcast without preferences or logs. No chunking (>500 tokens fails). Copy comes from translation keys only.

**Design:** extend notification-service (no parallel system):
1. New consumer for `CAMPAIGN_NOTIFICATION_DISPATCH_REQUESTED {campaignNotificationId, appKey, audience, title{ar,en}, body{ar,en}, deepLink}`.
2. Audience resolution: device tokens by `app_type` (+ courier sub-type via delivery-service where needed) **joined with preferences**.
3. New `notification_preferences.marketing_push_enabled` (default **FALSE** or TRUE; see D-13, a legal/UX decision).
4. Chunk to 500 per multicast, with a rate limit.
5. `campaign_notification_deliveries` log (counts: targeted, sent, failed, stale-removed).
6. Dedupe by `dedupe_key = campaign_notification:{id}` per user. Do **not** create an in-app `notifications` row per user for broadcasts (that would mean millions of rows). Store one row in a `broadcasts` table, and have the app's notification list merge it in.
7. Frequency cap: at most N marketing pushes per user per 24h/7d (Redis counter `mem:push:{userId}:{yyyymmdd}`).
8. Payload carries `type: "CAMPAIGN"` + `campaignId`. Apps add a `CAMPAIGN` branch to `handleNotificationNavigation`. Scheduling uses a BullMQ delayed job in marketing-service with jobId = `campaign_push:{id}`, which is idempotent. A preview endpoint renders both languages.

### D.I Marketing analytics

| Metric | Measurable with existing data? | Needs |
|---|---|---|
| Discount totals, coupon usage, orders with promotions, merchant-funded amounts | **Yes, once Phase 04/05 snapshot columns exist** (order_db) | SQL over `order_promotions` |
| Orders attributed to campaign/offer | Offer/coupon: **yes** (direct link). Campaign via ad click: **new** | Attribution token |
| Ad/campaign impressions, clicks, CTR | **No** | New event ingestion |
| Offer views/interactions | **No** | Same ingestion |
| Conversion rate | **No** | impressions/clicks + orders |
| Merchant ad performance | **No** | aggregates per ad/vendor |

**Tracking design:**
- `POST /marketing/events/batch` (auth required; the Customer app is login-only, so every event has a user). Up to 50 events per call, each with `{eventId(uuid v4, client), type: IMPRESSION|CLICK|OFFER_VIEW, entityType, entityId, placementKey, occurredAt}`.
- Server-side controls:
  - Idempotency on `eventId` (Redis `SET NX`, 48h).
  - **Impression dedupe**: 1 per (user, ad, placement) per 30 min.
  - Click dedupe: 1 per (user, ad) per 10 min.
  - Per-user rate limit (the media-service `user-rate-limit` middleware is the pattern).
  - Reject `occurredAt` > 10 min in the future or > 24h in the past.
  - Reject entities not currently servable to that app/placement.
- Impressions count only when ≥50% of the banner is visible for ≥1s (client rule).
- Storage: raw `marketing_events` (partition-friendly, **90-day retention**, purged by a daily job) + `marketing_daily_stats` (entity, date, placement, impressions, unique_users, clicks) upserted by a minute-level aggregator.
- Attribution: a click returns a short-lived signed `attributionToken` (24h). The customer app keeps the last one, and `POST /orders` sends it. order-service stores `attribution_campaign_id/ad_id` after verifying the signature. This is last-click, 24h window (D-14).
- Fraud: merchants can't see raw events, only aggregates. A merchant's own user impressions are excluded (vendor users can't log into the Customer app with the same account, since roles are distinct). [ASSUMPTION: one role per user. `users.role` is a single ENUM, verified.]

---

## E. Database design proposal [RECOMMENDATION]

All new tables follow existing conventions: `VARCHAR(36)` UUID ids, InnoDB/utf8mb4, `created_at/updated_at`, ENUMs, JSON for snapshots, history tables, generated-column unique keys for "one open row" rules. **Migration strategy: per your standing rule, edit each service's `schema.sql` directly and reset DBs. No migration scripts.** (If production data must be kept by then, that rule needs revisiting; see D-1.)

### E.1 `marketing_db` (new, marketing-service)

```text
app_experience_configs
  app_key ENUM('CUSTOMER','MERCHANT','DELIVERY_OFFICE','COURIER','FREE_COURIER') PK
  min_version_android VARCHAR(20), min_version_ios VARCHAR(20), latest_version_* , store_url_android, store_url_ios
  emergency_mode ENUM('NONE','MAINTENANCE','COMING_SOON') DEFAULT 'NONE', emergency_reason TEXT, emergency_set_by, emergency_set_at
  config_version INT  -- bumped on any change (ETag)
app_experience_rules
  id, app_key, mode ENUM('COMING_SOON','MAINTENANCE','ANNOUNCEMENT','FORCE_UPDATE'),
  title_ar, title_en, body_ar, body_en, image_url, countdown_to TIMESTAMP NULL, cta_label_*, cta_url,
  starts_at, ends_at NULL, priority INT, allow_active_work BOOL DEFAULT TRUE, block_new_work BOOL DEFAULT TRUE,
  dismissible BOOL (announcements), status ENUM('DRAFT','SCHEDULED','CANCELLED'), created_by
  INDEX (app_key, status, starts_at, ends_at)
admin_audit_log                     -- MEM-wide, append-only
  id, actor_user_id, actor_role, entity_type, entity_id, action, before JSON, after JSON, reason TEXT, ip, created_at(3)
  INDEX (entity_type, entity_id, created_at), INDEX (actor_user_id, created_at)

campaigns
  id, name_ar, name_en, description_ar, description_en, banner_url, status ENUM('DRAFT','SCHEDULED','PAUSED','ENDED','ARCHIVED'),
  starts_at, ends_at, participation ENUM('OPEN','INVITE_ONLY'), target_apps JSON, created_by, archived_at
campaign_targets       (campaign_id, target_type ENUM('CATEGORY','ZONE'), target_id)  UNIQUE(campaign_id,target_type,target_id)
campaign_merchants     (id, campaign_id, vendor_id, status ENUM('INVITED','REQUESTED','APPROVED','REJECTED','WITHDRAWN'),
                        note, decided_by, decided_at)  UNIQUE(campaign_id, vendor_id)

ad_placements          (placement_key PK, app_key, screen, content_type, aspect_ratio, max_items, allow_paid, is_enabled,
                        rotation ENUM('PRIORITY','ROUND_ROBIN'), destinations JSON)   -- seeded; no create API
ads
  id, source ENUM('PLATFORM','MERCHANT'), vendor_id NULL, campaign_id NULL, placement_key FK,
  title_ar, title_en, body_ar, body_en, image_key, image_url, aspect_ratio,
  destination_type ENUM('CAMPAIGN','VENDOR','VENDOR_PRODUCT','CATEGORY','EXTERNAL_URL','INTERNAL_SCREEN','NONE'), destination_ref,
  target_zones JSON NULL, starts_at, ends_at, priority INT,
  status ENUM('DRAFT','PENDING_REVIEW','NEEDS_CHANGES','APPROVED','REJECTED','PAUSED','CANCELLED'), revision INT,
  payment_status ENUM('NOT_REQUIRED','UNPAID','PAID','WAIVED','REFUNDED_MANUAL'), price_amount DECIMAL(10,2), payment_reference, paid_marked_by, paid_marked_at,
  review_note, reviewed_by, reviewed_at, created_by
  CHECK (source='PLATFORM' OR vendor_id IS NOT NULL)
  INDEX (placement_key, status, starts_at, ends_at, priority), INDEX (vendor_id, status)
ad_history             (id, ad_id, action, status, revision, note, actor_user_id, actor_role, snapshot JSON, created_at(3))

pricing_policies       (id, scope ENUM('GLOBAL','VENDOR_TYPE','CATEGORY','VENDOR'), scope_ref NULL, max_discount_pct, min_sale_price_pct,
                        max_offer_days, max_active_offers_per_product DEFAULT 1, allow_bxgy BOOL)  UNIQUE(scope, scope_ref)
offers
  id, vendor_id, campaign_id NULL, type ENUM('PERCENTAGE','FIXED_AMOUNT','FIXED_PRICE','FLASH_SALE','BUY_X_GET_Y'),
  value DECIMAL(10,2), flash_base_type NULL, buy_qty INT NULL, get_qty INT NULL, get_discount_pct NULL,
  quantity_cap INT NULL, per_customer_limit INT NULL, starts_at, ends_at,
  status ENUM('DRAFT','PENDING_REVIEW','NEEDS_CHANGES','APPROVED','REJECTED','PAUSED','CANCELLED'), revision INT,
  pause_reason ENUM('ADMIN','MERCHANT','PRICE_CHANGED','PRODUCT_REMOVED') NULL, review_note, reviewed_by, reviewed_at, submitted_by
  INDEX (vendor_id, status), INDEX (status, starts_at, ends_at)
offer_items            (id, offer_id, vendor_product_id, reference_price DECIMAL(10,2), sale_price DECIMAL(10,2) NULL,
                        measurement_type, -- snapshot
                        live_flag GENERATED (1 while offer APPROVED/PENDING), UNIQUE(vendor_product_id, live_flag) -- 1 live offer/product
offer_history          (same shape as ad_history)

coupons
  id, code VARCHAR(40), code_normalized UNIQUE, type ENUM('ORDER','MERCHANT','PRODUCT_CATEGORY'),
  discount_type ENUM('PERCENTAGE','FIXED'), value, min_order_value, max_discount, total_limit NULL, per_customer_limit DEFAULT 1,
  starts_at, ends_at, is_active, campaign_id NULL, funding ENUM('MERCHANT') NOT NULL DEFAULT 'MERCHANT', created_by
coupon_merchants       (coupon_id, vendor_id, consent ENUM('INVITED','ACCEPTED','DECLINED'), max_funded_amount NULL, decided_at) PK(coupon_id,vendor_id)
coupon_scope_items     (coupon_id, scope_type ENUM('VENDOR_PRODUCT','CATEGORY'), scope_ref)  PK(...)

campaign_notifications (id, campaign_id, app_key, audience JSON, title_ar, title_en, body_ar, body_en, deep_link JSON,
                        scheduled_at, status ENUM('DRAFT','SCHEDULED','SENDING','SENT','CANCELLED','FAILED'),
                        UNIQUE(campaign_id, app_key, scheduled_at))  -- duplicate guard
marketing_events       (id = client eventId PK, user_id, app_key, type, entity_type, entity_id, placement_key, occurred_at, received_at)
                        INDEX (entity_type, entity_id, occurred_at) -- 90-day retention
marketing_daily_stats  (stat_date, entity_type, entity_id, placement_key, impressions, unique_users, clicks)  PK(all dims)
zones (optional, D-6)  (id, name_ar, name_en, center_lat, center_lng, radius_km, is_active)
```

### E.2 Extensions to existing schemas

**order_db** (`order-service/.../schema.sql`):
- `vendor_order_items` + `original_unit_price DECIMAL(10,2) NULL`, `offer_id VARCHAR(36) NULL`, `promotion_snapshot JSON NULL`, `line_discount_amount DECIMAL(10,2) DEFAULT 0`. **`unit_price` keeps its meaning of "price the customer pays per unit"** (discounted for %/fixed/flash). `total_price` stays net.
- `vendor_orders` + `gross_subtotal DECIMAL(10,2) NULL`, `offer_discount_amount DECIMAL(10,2) DEFAULT 0`, `coupon_discount_amount DECIMAL(10,2) DEFAULT 0`. **`subtotal` = net, merchant-funded amount** (what the settlement already reads).
- `customer_orders` + `gross_subtotal`, `discount_total`, `coupon_id NULL`, `coupon_code NULL`, `attribution_campaign_id NULL`, `attribution_ad_id NULL`.
- New `order_promotions` (id, customer_order_id, vendor_order_id, vendor_order_item_id NULL, promotion_type ENUM('OFFER','COUPON'), promotion_id, revision, funded_by ENUM('MERCHANT'), amount, rule_snapshot JSON, status ENUM('APPLIED','REVERSED')). This is the financial ledger of every discount.
- New `promotion_usage` (promotion_type, promotion_id, scope ENUM('TOTAL','CUSTOMER'), customer_id ('' for TOTAL), used INT, limit_value INT NULL) PK(type,id,scope,customer_id). Atomic `UPDATE … SET used=used+? WHERE … AND (limit_value IS NULL OR used+? <= limit_value)`.
- New `promotion_redemptions` (promotion_type, promotion_id, customer_order_id, customer_id, qty, status ENUM('ACTIVE','RELEASED')) UNIQUE(promotion_type, promotion_id, customer_order_id). This makes release idempotent.

**catalog_db:**
- `vendor_products` + **display-only projection** `promo_offer_id NULL`, `promo_price DECIMAL(10,2) NULL`, `promo_label VARCHAR(40) NULL`, `promo_ends_at TIMESTAMP NULL`. Read queries expose it only when `promo_ends_at > NOW()`. **Order pricing never reads these columns.**
- New `vendor_product_price_history` (vendor_product_id, old_price, new_price, changed_by, created_at).

**notification_db:** `notification_preferences.marketing_push_enabled BOOL`. New `broadcasts` (id, app_key, title_*, body_*, data JSON, created_at) and `broadcast_deliveries` (broadcast_id, targeted, sent, failed, stale_removed, finished_at).

**auth_db (D-4):** `admin_permissions` (user_id, permission ENUM('MARKETING_MANAGE','MARKETING_APPROVE','APP_CONTROL','APP_EMERGENCY','COUPONS_MANAGE','ADS_PAYMENTS')), included in the access-token claims at login.

**Isolation:** every merchant-facing table has `vendor_id`, and every merchant query filters by the vendor id resolved server-side. Never trust a vendorId from the body or path. Cross-DB references are logical (no FKs across services, same as today).

**Retention:** raw events 90 days. Daily stats kept indefinitely. History and audit kept indefinitely. Ended campaigns can be archived (soft) after 180 days, never deleted while referenced by `order_promotions`.

---

## F. API design proposal [RECOMMENDATION]

Base path `/api/v1/marketing` → marketing-service (new gateway route + nginx `location /api/v1/marketing`). Admin endpoints live **directly in marketing-service under `/marketing/admin/*`** with `authorize(ADMIN)` + permission check, instead of via admin-service. This follows the precedent of catalog's `/admin/product-submissions`. Apply the `admin-change-publisher` middleware there so admin realtime and audit stay consistent. All writes accept `x-idempotency-key` (the existing middleware).

### F.1 Public / any role

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/marketing/public/app-config/:appKey` | **none** (mounted before `authenticate`) | Query `platform, version`. Returns `{configVersion, effective:{mode, rule?, forceUpdate?}, upcoming[], storeUrl}`. ETag, max-age 30, rate-limited by IP. |
| GET | `/marketing/placements/:placementKey/items` | user | Servable ads for the caller's app/zone. Cached 60s per (placement, zone). |
| GET | `/marketing/campaigns/active` | user | For Customer (or role-filtered). |
| GET | `/marketing/campaigns/:id` | user | Landing: banner, stores, offers, coupons. |
| POST | `/marketing/events/batch` | user | Analytics ingestion (D.I). |
| POST | `/marketing/coupons/validate` | CUSTOMER | Preview only. Never authoritative. |

### F.2 Merchant (`authorize(VENDOR)` + approved/active store)

`GET /marketing/merchant/campaigns` (open + invited) · `POST /marketing/merchant/campaigns/:id/participation` · `DELETE …/participation`
`GET|POST /marketing/merchant/offers` · `GET|PUT /marketing/merchant/offers/:id` · `POST …/:id/submit` · `POST …/:id/cancel` · `POST …/:id/pause`
`GET|POST /marketing/merchant/ads` · `GET|PUT …/:id` · `POST …/:id/submit` · `POST …/:id/cancel`
`GET /marketing/merchant/coupons` (invitations) · `POST /marketing/merchant/coupons/:id/consent` `{accept:boolean}`
`GET /marketing/merchant/submissions` (unified) · `GET /marketing/merchant/performance?from&to` (aggregates only)

Validation: offer items must belong to the caller's store (catalog lookup). Value must be within the effective `pricing_policies`. Window must be in the future and ≤ max days. No overlap with another live offer on the same product (the unique key enforces this). Ad destination must be the caller's own store or products. The creative's aspect must match the placement.

### F.3 Admin (`authorize(ADMIN)` + permission)

| Area | Endpoints | Permission |
|---|---|---|
| App control | `GET /admin/app-experience` · `PUT /admin/app-experience/:appKey` (versions, URLs) · `POST|PUT|DELETE /admin/app-experience/:appKey/rules[/:id]` · `POST /admin/app-experience/:appKey/emergency` `{mode, reason}` · `GET /admin/app-experience/:appKey/preview?version=` | APP_CONTROL / APP_EMERGENCY |
| Campaigns | CRUD `/admin/campaigns` · `POST …/:id/{publish,pause,resume,archive}` · `GET|POST …/:id/merchants` (invite) · `POST …/:id/merchants/:vendorId/{approve,reject}` | MARKETING_MANAGE |
| Placements | `GET /admin/placements` · `PATCH /admin/placements/:key` (no POST/DELETE) | MARKETING_MANAGE |
| Ads | CRUD `/admin/ads` (platform) · review `POST /admin/ads/:id/{approve,reject,request-changes}` `{revision, note}` · `PATCH /admin/ads/:id/payment` | MARKETING_APPROVE / ADS_PAYMENTS |
| Offers | `GET /admin/offers?status=` · `POST /admin/offers/:id/{approve,reject,request-changes,pause}` `{revision, note}` · CRUD `/admin/pricing-policies` | MARKETING_APPROVE |
| Coupons | CRUD `/admin/coupons` · `POST …/:id/{activate,deactivate}` · `POST …/:id/merchants` (invite) · `GET …/:id/usage` | COUPONS_MANAGE |
| Push | CRUD `/admin/campaigns/:id/notifications` · `POST …/:nid/{schedule,cancel}` · `GET …/:nid/preview` · `GET …/:nid/delivery` | MARKETING_MANAGE |
| Analytics | `GET /admin/analytics/{overview,campaigns/:id,ads/:id,offers/:id,coupons/:id}` | MARKETING_MANAGE |
| Audit | `GET /admin/audit?entityType&entityId` | any marketing perm |

### F.4 Internal (service token)

- `POST /marketing/internal/pricing/quote` (order-service → marketing). Body: `{customerId, items:[{vendorProductId, vendorId, globalCategoryId, measurementType, unitPrice, qty|weightGrams}], couponCode?, at}`. Response: `{lines:[{vendorProductId, offerId, revision, effectiveUnitPrice, lineDiscount, ruleSnapshot}], coupon?:{couponId, allocations:[{vendorId, amount}], ruleSnapshot}, rejected:[{code, reason}]}`. **Pure. No side effects.** order-service enforces limits.
- `GET /marketing/internal/offers/active-by-products?ids=` for catalog projection repair.
- order-service changes: `POST /orders` accepts `couponCode?`, `attributionToken?`. New **`POST /orders/quote`** (same body as create) returns the full priced breakdown for cart/checkout, replacing client-side math. The existing `GET /orders/delivery-fee` stays.
- catalog-service: product list/detail responses include `promo: {price, label, endsAt} | null` from the projection.
- notification-service: consumer for `CAMPAIGN_NOTIFICATION_DISPATCH_REQUESTED`. `PATCH /notifications/preferences` accepts `marketingPushEnabled`.

### F.5 Events (new `EventType` values)

`APP_CONFIG_CHANGED`, `CAMPAIGN_STATUS_CHANGED`, `OFFER_ACTIVATED`, `OFFER_DEACTIVATED` (expired, paused or cancelled; carries vendorProductIds), `AD_STATUS_CHANGED`, `MARKETING_SUBMISSION_CREATED` / `_REVIEWED` (admin badges + merchant notification, mirroring PRODUCT_SUBMISSION_*), `COUPON_MERCHANT_INVITED`, `CAMPAIGN_NOTIFICATION_DISPATCH_REQUESTED`, `VENDOR_PRODUCT_PRICE_CHANGED` (catalog → marketing auto-pause).

### F.6 Background jobs (marketing-service, BullMQ queue `marketing`)

- `activate:{type}:{id}` / `expire:{type}:{id}` delayed jobs at window edges. They emit events, update the catalog projection and bump `config_version`.
- **Reconciler every 60s**: recomputes what should be active and fixes drift. Jobs are an optimization, and correctness comes from time-based reads.
- `campaign_push:{id}` dispatch. `analytics_aggregate` every minute. `events_purge` daily.

### F.7 Caching

| Data | Where | TTL / invalidation |
|---|---|---|
| Resolved app config | Redis `mem:appcfg:{app}` + HTTP ETag + client AsyncStorage | Invalidated on write, socket broadcast `APP_CONFIG_CHANGED` to `role:*` rooms |
| Placement items | Redis `mem:placement:{key}:{zone}` | 60s + delete on ad change |
| Active offers per product | catalog projection columns | Event-driven + reconciler + `promo_ends_at` guard |
| Merchant identity | in-process LRU per token | 30s |

---

## G. Frontend implementation matrix

Common to every RN app (one-time):
- `mobile/shared-ui`: new `AppExperienceGate` (fetch/cached config → overlay with Maintenance, ComingSoon (countdown), ForceUpdate (store link) and Announcement (dismissible, remembered per rule id)). Also new `PromoBanner` / `BannerCarousel` (aspect-locked image, skeleton, RTL-aware paging, a11y labels, impression observer), `useMarketingEvents` (batched queue persisted in AsyncStorage, flushed on interval/background), plus axios header helpers. All text through `AppText`. Built `dist/` per the existing pattern.
- Each app: wrap the navigator in the gate (after splash, before terms). Add `X-App-*` headers. Add a socket listener for `APP_CONFIG_CHANGED`. Add `ar/en` keys. Loading = existing splash. Error = cached config or NORMAL.

| App | Existing | New screens | New/changed components | API | State | Notes |
|---|---|---|---|---|---|---|
| **Admin web** | 16 pages, `ImageUploader`, `CdnImage`, tables, dialogs, `ListToolbar` | App Control (per-app cards + rules timeline + emergency button with confirm/reason), Campaigns (list/editor/merchants tab/push tab), Placements, Ads (platform editor + review queue + payment), Offers review queue + Pricing Policies, Coupons (editor, merchant invitations, usage), Marketing Analytics, Audit log viewer | `DateTimeRangePicker`, `BilingualTextFields` (ar/en side by side, `dir` per field), `AspectImageUploader` (validates ratio), `StatusTimeline` (history), `PushPreview` (both languages, phone mock) | §F.3 | TanStack Query keys per resource; realtime via existing `ADMIN_DATA_CHANGED` | Sidebar group "Marketing". Reuse the submissions review layout. |
| **Admin mobile** | Review hub with badges, Submissions review, image viewer | Review hub gains **Offers** and **Ads** queues (approve / reject / request changes), Campaign participation requests, **App Control** screen (view status, emergency toggle, enable/disable a scheduled rule), Coupon activate/deactivate, Ad payment mark-paid | Reuse `PagedList`, `ActionSheet`, `Fields`, `NewBadge` | §F.3 subset | Unread summary extended with `offer`, `ad`, `participation` screens | Full editors (campaign builder, coupon editor) stay web-only (D-11). |
| **Merchant app** | Dashboard, Products, Submissions screens | `Marketing` hub, `CampaignsList`, `CampaignDetail` (request to join), `OffersList`, `OfferForm` (pick own products, type, value, live preview of sale price and the policy limit), `OfferDetail` (status, history, review note), `AdsList`, `AdForm` (placement picker limited to paid-allowed placements, image picker already installed, destination = own store/product), `AdDetail` (payment status), `CouponInvitations`, `MarketingPerformance` | Status chips reuse submission styles. `MERCHANT_DASHBOARD_BANNER` on Dashboard. | §F.2 | Query keys `['marketing', …]` | Entry from Dashboard card + Profile row (no 6th tab). |
| **Vendor web** | Products, Submissions, Payouts | Same set as the merchant app (pages) | Reuse the vendor web `ImageUploader` | §F.2 | | If in scope (D-2) |
| **Customer app** | Home (header/search/categories/vendor grid), Store, Search, Cart (client totals), Checkout (fee states, COD) | `CampaignScreen` (landing), `OffersScreen` (optional "All offers") | `HOME_HERO` carousel + `HOME_SECONDARY` in Home list header/sections; `CATEGORY_BANNER` in Search with `categoryId`; `STORE_TOP_BANNER`; **price display** (strikethrough original + sale price + badge) in `ProductCard`, `ProductRow`, ProductDetails, Search rows; **Cart/Checkout totals from `POST /orders/quote`** (discount lines, coupon field with apply/remove and error keys); OrderDetails shows original vs paid and discount lines; push `CAMPAIGN` routing; marketing push toggle in Profile | §F.1, `/orders/quote`, catalog `promo` | Cart stores items only, totals come from the server; the attribution token is held in memory/AsyncStorage | Login-only app: deep links open after auth (store the pending link) |
| **Customer web** | Static hero, Cart/Checkout pages | Same as the Customer app | Replace or augment the static hero with `HOME_HERO` | same | Zustand cart → server quote | If in scope (D-2) |
| **Delivery office app** | Dashboard, Deliveries, Earnings | none | Gate + `DELIVERY_DASHBOARD_BANNER` | config + placement | | Maintenance allowlist: Deliveries stack |
| **Courier app (office)** | Dashboard (current task), Deliveries | none | Gate + `COURIER_DASHBOARD_BANNER` (hidden while a task is active) | | Resolve app key after `courierProfile` loads | Allowlist: current delivery + DeliveryDetails |
| **Courier app (freelance = "Free Courier")** | + Jobs tab | none | `FREE_COURIER_DASHBOARD_BANNER`. Gate also blocks Jobs when `block_new_work` is set | | | Backend refuses claims while blocked |

Localization and RTL: every MEM text entity stores `*_ar` and `*_en`. The client picks by `i18n.language`, falling back to `ar` (same default as `translate()`). Banners must not embed text that needs mirroring. Carousels reverse their paging direction in RTL. Prices use the existing `useFormat`.

---

## H. Business logic and financial impact

### H.1 How money works today [VERIFIED]

```text
item.total_price      = PricingStrategy(unit_price, qty | grams)          (vendor_products.price at order time)
vendor_order.subtotal = Σ item.total_price           = vendor_order.total_amount
commission_amount     = CommissionCalculator(subtotal, tiers, vendorId, vendorType)
customer_order.total  = Σ vendor subtotal + delivery_fee   (delivery_fee: order-service DeliveryFeeCalculator, base 5 + 2/km, max 45)
cash collected        = delivery.total_price (Σ vendor totalAmount) + delivery.delivery_fee        (COD)
vendor payout         = Σ subtotal − Σ commission      (DELIVERED, unsettled vendor orders)
courier/office payout = split of delivery_fee by fee-split tier; courier owes collected cash
refunds               = none (COD only; payment-service is a stub)
```

### H.2 The rule that keeps discounts merchant-funded

**Keep `vendor_orders.subtotal` (and `total_amount`) = the net amount the customer pays for that vendor's goods after offers and the vendor's coupon allocation.** Store the gross in new columns for reporting. Consequences:
- Settlement (`subtotal − commission`) automatically deducts the discount from the merchant. **No settlement code change is needed.**
- Courier cash (`Σ totalAmount + fee`) automatically matches what the customer pays. **No delivery-service change is needed** (except for free delivery).
- The platform never pays a discount, so rule 16 is satisfied by construction.
- Commission defaults to the **net** subtotal (current calculator, unchanged). If you want commission on gross (D-7), `CommissionCalculator` gets `gross_subtotal` instead. That one-line change needs approval because it alters merchant economics.

### H.3 Integration into order creation (order-service)

1. `fetchAndValidateProducts` (unchanged) → product infos with **server** prices.
2. **New:** `marketingClient.quote(...)` with those server prices. If marketing-service is unreachable, either **fail closed for the coupon** (`coupon_unavailable_try_later`) and **open without offers** (order at regular price), or block. Recommended: order at regular prices *only if the client confirmed the quote it saw* (the client sends `quoteHash`; a mismatch returns 409 `prices_changed`, so the customer never pays more than shown without seeing it).
3. `calculateTotals` uses `effectiveUnitPrice` for unit-priced offers, then applies BXGY line discounts and coupon allocations per vendor. Commission is computed on the net subtotal.
4. Inside the **existing transaction**: insert orders/items with snapshots, insert `order_promotions`, then **atomically consume** `promotion_usage` (total + per-customer, and flash `quantity_cap` in units/grams) and insert `promotion_redemptions`. Any limit failure rolls back the whole order with a precise error (`coupon_usage_limit_reached`, `flash_sale_sold_out`). Locks are row-level on the counter rows and taken in a fixed order (sorted promotion ids) to avoid deadlocks. The existing comment about pool deadlocks (`order-creation.manager.ts:32-35`) is respected because the quote happens *before* the transaction.

### H.4 Changes after creation (the existing recalculation paths)

`ProposalManager.recalculateTotals` and the quantity/weight branches must call **one shared pure function** `priceLine(snapshot, unitPrice, qty|grams)` (in `shared`, unit-tested):
- %/fixed/flash: `unit_price` already holds the effective price, so the existing `unit_price × qty` and weight strategy stay correct.
- BXGY: line discount recomputed from the snapshot for the new quantity (buy 2 get 1, qty 3 → 2 reduces the free item to 0).
- Coupon: recompute this vendor's allocation from the snapshot on the new subtotal. Rules: never exceed the new subtotal. If the new subtotal falls below `min_order_value`, **keep honoring** the coupon (recommended, D-10), because the customer didn't cause the reduction.
- Flash-cap / usage counters: decrement when a line becomes UNAVAILABLE, a quantity is reduced, or a vendor order is cancelled.

**Pre-existing bug found:** `recalculateTotals` calls `CommissionCalculator.calculate(newSubtotal, tiers)` **without `vendorId`/`vendorType`** (`proposal.manager.ts:382`). So after any accepted proposal, a vendor with a vendor-specific or type-specific tier is re-charged at the *global* tier. Fix it in Phase 04 (or earlier) because discounts make this path more frequent.

### H.5 Cancellation, failure and "refunds"

- No money is captured before delivery (COD), so cancellation means **releasing usage counters** (`promotion_redemptions.status=RELEASED`, decrement `promotion_usage`) and marking `order_promotions.status=REVERSED`.
- Release paths [VERIFIED as separate code paths, so each needs the hook, or better, a single new choke point `OrderStateManager.markCancelled()` that they all call]: stock rejected (`stock-rejected.consumer.ts:32`), proposal rejection (`proposal.manager.ts:338`), whole-order delivery failure (`order.service.ts:483`), partial delivery failure (`order.service.ts:423-470`, release only the failed vendor orders' promotions), all-vendors-cancelled sync (`order-state.manager.ts:62`), SLA expiries (`sla.worker.ts`).
- Policy decision D-15: does a cancelled order give the customer their coupon use back? Recommended: yes, unless the cancellation is customer-caused *and* a penalty applies.
- Post-delivery refunds don't exist in the platform today, so there's nothing to change. If they are added later, `order_promotions` gives the exact merchant-funded amount to reverse.

### H.6 Free delivery (needs a funding decision, D-9)

Today the courier and office are paid from `deliveries.delivery_fee`, and the cash collected includes it. Options:
- **(a) Merchant-funded free delivery (recommended if wanted):** the customer pays 0 fee. `customer_orders.delivery_fee` stays the *full* fee, and a new `delivery_fee_discount` is set. order-service sends `deliveryFee` (full) and `customerDeliveryFee` (0) in `ORDER_READY`. delivery-service computes the split from the full fee and the **cash from `customerDeliveryFee`**. The funding merchant's vendor order is charged `delivery_fee_discount` as an extra settlement deduction (new `vendor_orders.delivery_subsidy_amount`; settlement net = subtotal − commission − subsidy). For multi-vendor orders, only the offering merchant funds it, so the offer applies only when the cart is single-vendor or that merchant funds it fully (D-9b).
- **(b) Platform-funded:** violates "no automatic CityMarket-funded discounts", so it needs explicit approval.
- **(c) Defer** (recommended for v1): ship Phases 01–05 without free delivery.

### H.7 Summary of financial invariants (become automated tests)

1. `Σ order_promotions.amount (APPLIED) = customer_order.gross_subtotal − customer_order.subtotal`.
2. `vendor_order.subtotal = gross_subtotal − offer_discount − coupon_discount ≥ 0`.
3. Settlement net payout for a vendor = Σ(net subtotal) − Σ commission (unchanged formula).
4. Cash collected per delivery = Σ vendor `total_amount` + customer-paid fee.
5. Platform discount exposure = 0 (`funded_by` is only MERCHANT).
6. `promotion_usage.used = COUNT(ACTIVE redemptions)` (reconciler check).
7. An expired offer never appears in an order created after `ends_at`.

---

## I. Security and risk assessment

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| 1 | Unauthenticated auth-service `/users*` routes (**existing**) | **Critical** | Add `authenticate + authorize(ADMIN)` (service tokens still pass) **before Phase 01**. |
| 2 | Any service token passes every `authorize()` (**existing**) | High | Use `requireScope` (already in shared, unused) on marketing internal routes. Keep the pricing quote internal-only. Don't expose it via nginx (`/marketing/internal/*` → `deny` in nginx). |
| 3 | Single ADMIN role (no least privilege) | High | `admin_permissions` (D-4). Emergency app control gated by a separate permission + reason + audit. |
| 4 | Client-side price manipulation | High | Already server-priced. Keep the quote server-side. Never accept `unitPrice`/discount from the client. `quoteHash` returns a 409 on change. |
| 5 | Merchant fake discount (raise then discount) | High | Reference price at approval, price-change auto-pause, price history in review, max % policy. |
| 6 | Coupon brute force / enumeration | Medium | Per-user rate limit on validate/quote (Redis), codes ≥ 8 chars for public codes, generic error after N failures. |
| 7 | Coupon replay / over-redemption under concurrency | High | Atomic conditional counter updates in the order transaction + `promotion_redemptions` unique key. Idempotency key on `POST /orders` (middleware exists). |
| 8 | Multi-account coupon abuse | Medium | Per-customer limit + optional device-id limit (user-service already stores `device_id`, used for penalties). |
| 9 | Flash-sale oversell | Medium | `quantity_cap` counter + existing atomic stock reservation. Both must pass. |
| 10 | Merchant data leakage (other merchants' offers/stats) | High | vendor_id resolved server-side. Repository methods always take `vendorId`. Tests for cross-store access → 403. |
| 11 | Ad creative overwrite / stale CDN | Medium | Server-generated object ids per upload. Private bucket until approved. |
| 12 | Malicious ad destinations | Medium | Merchants: own store/product only. External URLs: platform ads only, https allowlist. |
| 13 | Scheduling drift (missed jobs) | Medium | Time-based effective state at read + 60s reconciler. Jobs are idempotent by jobId. |
| 14 | App lockout (bad config) | High | Admin apps excluded. Emergency override audited. Preview endpoint. Fail-open on fetch error (except cached force-update). Confirmation dialog quoting the affected app. |
| 15 | Maintenance strands active orders | High | `allow_active_work` allowlist. Backend never blocks state transitions. SLAs unaffected. |
| 16 | Notification spam / duplicates | Medium | Marketing opt-in, frequency cap, unique (campaign, app, scheduled_at), jobId idempotency, per-user dedupe key, chunked multicast. |
| 17 | Analytics inflation | Medium | Client eventId idempotency, dedupe windows, rate limits, server-side servability check, merchants see aggregates only. |
| 18 | Pricing regressions (no order-service tests) | **High** | Characterization tests for create, proposals, partial failure and settlement **before** touching pricing (Phase 04 gate). |
| 19 | Commission recalc bug (existing) | Medium | Fix with tests in Phase 04 (§H.4). |
| 20 | Performance: extra hop at order creation | Low–Med | One batched quote call (≈ 1 query per offer table with `IN`). Timeout of 1.5s. Measured in the existing load-test suite (`load-tests/`). |
| 21 | Public config endpoint abuse | Low | Tiny response, Redis cache, IP rate limit, CDN-cacheable. |

**Existing test coverage:** catalog (submissions, MySQL, names), media (private storage, validator, routes), notification (service), admin (change publisher), websocket (events). **None** in order, delivery, vendor, user, auth or rating. Mobile/web have none. Load tests exist (`load-tests/`, artillery-style scenarios + CI workflow).

---

## J. Phased implementation roadmap

Complexity scale: S (≤3 dev-days), M (1–2 weeks), L (2–3 weeks).

### Phase 01: Architecture foundations and App Experience Control (**M–L**)

- **Scope:** pre-work security fixes, the marketing-service skeleton, admin permissions, the MEM audit log, app configs/rules/emergency, the public config endpoint, the gate in 4 mobile apps (+ web if in scope), version headers, and backend `block_new_work` checks.
- **Backend:**
  - Fix auth `/users*` auth.
  - Scaffold `services/marketing-service` (copy the conventions: config/env, Database, rabbitMQBus, errorHandler, correlation, idempotency).
  - Public route before `authenticate`. Redis cache. BullMQ `marketing` queue + reconciler.
  - `APP_CONFIG_CHANGED` event + websocket broadcast to `role:CUSTOMER|VENDOR|COURIER|DELIVERY_MANAGER`.
  - order-service `POST /orders` + delivery-service claim check via cached config (fail-open).
  - auth-service permissions in the JWT.
- **Database:** new `marketing_db` (`app_experience_configs`, `app_experience_rules`, `admin_audit_log`). auth_db `admin_permissions`. `docker/mysql` init + `db:init/reset/seed` scripts.
- **Frontend:**
  - shared-ui `AppExperienceGate`.
  - Wire into Customer, Vendor, Delivery, Courier (key resolution after profile).
  - Admin web App Control pages. Admin mobile App Control screen.
  - i18n ar/en.
- **Apps affected:** all 5 RN apps (Admin for management), admin web (+ optional vendor/delivery/customer web).
- **Dependencies:** D-1…D-5 answered.
- **Acceptance:**
  - Each app switches mode within ≤60s of a change (≤5s when the socket is connected) without a release.
  - Scheduled rules start and stop on time even with the worker stopped (reconciler).
  - Force update blocks versions below the minimum per platform.
  - Offline launch uses the cached config.
  - Active deliveries and orders stay operable in maintenance.
  - `POST /orders` is refused while the Customer app is blocked.
  - Every admin change has an audit row with before/after.
  - Admin apps are never gated.
- **Tests:**
  - Unit: mode precedence, semver compare, time windows, key resolution.
  - Integration (disposable MySQL/Redis, the same approach as catalog): public endpoint, ETag, cache invalidation, reconciler, audit, permission denials.
  - E2E/manual: device matrix (Android release build), airplane mode, socket push.
- **Risks:** native release needed once per app. Lockout from misconfiguration. The gateway/nginx/compose wiring is spread across 6+ files.

### Phase 02: Campaign management and placement registry (**M**)

- **Scope:** campaigns CRUD/status, merchant invitations/participation, the placement registry (seeded) with admin edit, the campaign landing API, the `marketing` media folder with server ids.
- **Backend:** marketing-service campaigns, campaign_merchants, ad_placements; media-service folder + server-generated ids; events `CAMPAIGN_STATUS_CHANGED`, `MARKETING_SUBMISSION_*` (participation) → notification-service (merchant + admin badges) + websocket.
- **Database:** `campaigns`, `campaign_targets`, `campaign_merchants`, `ad_placements`, (`zones` if D-6 = yes).
- **Frontend:** admin web campaigns + placements; admin mobile participation queue; Merchant app Campaigns list/detail/join; Customer `CampaignScreen` (reachable from push and banners later).
- **Dependencies:** Phase 01 (service, audit, permissions).
- **Acceptance:** admin-only creation (merchant → 403); INVITE_ONLY hides from uninvited merchants; status auto-transitions; registry can't gain keys via API; participation decisions notify the merchant.
- **Tests:** unit for the status machine; integration for authz matrix and isolation; E2E for the merchant join → admin approve → visible on landing.
- **Risks:** scope creep into targeting. Keep zones optional.

### Phase 03: Advertisement engine and merchant advertising (**M–L**)

- **Scope:** platform + merchant ads, the review workflow, manual payment status, placement serving, banner components in all apps per registry, impression/click capture (raw only; aggregation in Phase 06).
- **Backend:**
  - Ads + history.
  - Private-then-public creative handling (reuse the submission copy-on-approve pattern).
  - Serving endpoint with Redis cache + priority/rotation.
  - `/events/batch` ingestion with dedupe/rate limits.
- **Database:** `ads`, `ad_history`, `marketing_events`.
- **Frontend:**
  - shared-ui `BannerCarousel`/`PromoBanner`/`useMarketingEvents`.
  - Customer `HOME_HERO`, `HOME_SECONDARY`, `CATEGORY_BANNER`, `STORE_TOP_BANNER`, `SPONSORED_STORES`.
  - Merchant `MERCHANT_DASHBOARD_BANNER`; Delivery/Courier/Free-courier dashboard banners.
  - Merchant Ads screens; admin web ads editor/review/payment; admin mobile ad review + mark paid.
  - Customer web hero.
- **Dependencies:** Phase 02 (placements, campaign destinations).
- **Acceptance:** a merchant ad needs APPROVED + PAID/WAIVED to serve; merchant destination is restricted to their own store; aspect validation; ≤ max items per placement; replacing a creative is visible immediately (no CDN staleness); impressions deduped per the rules.
- **Tests:** unit for the serving selection and dedupe; integration for creative pipeline (MinIO, as already done for submissions) and authz; E2E for submit → review → pay → serve → click.
- **Risks:** second native release for banners. Image weight on low-end phones (use 1200px WebP, already produced).

### Phase 04: Offers and discounts engine (**L**, highest risk)

- **Scope:**
  - Merchant offer proposals, admin review and policies, scheduling.
  - Catalog display projection + price history + auto-pause on price change.
  - **order-service pricing integration** with snapshots, BXGY, flash caps, usage ledger.
  - `POST /orders/quote`, customer price display, cart/checkout from the quote.
  - Fix the commission recalc bug.
- **Prerequisite gate:** characterization tests for order-service (create, each proposal type, partial delivery failure, settlement creation, cash on DELIVERED) must pass *before* any pricing change.
- **Backend:**
  - marketing offers/policies/quote.
  - catalog projection consumer + `VENDOR_PRODUCT_PRICE_CHANGED`.
  - order-service quote client, `calculateTotals` + `recalculateTotals` via shared `priceLine`, `order_promotions`, `promotion_usage`/`redemptions`, release hooks / `markCancelled` choke point.
- **Database:** marketing `pricing_policies`, `offers`, `offer_items`, `offer_history`; order_db columns + 3 tables; catalog projection columns + price history.
- **Frontend:**
  - Merchant offer screens (app + vendor web).
  - Admin web offers queue + policies; admin mobile offer review.
  - Customer strikethrough prices everywhere products appear; cart/checkout totals from the quote; OrderDetails discount lines (Customer app/web, Merchant order details, Admin order details).
- **Dependencies:** Phase 01 (service/permissions). Phase 02 only for campaign linking (optional).
- **Acceptance:**
  - Invariants H.7 hold in tests.
  - The merchant settlement equals the expected net.
  - An expired offer never applies.
  - A price change pauses the offer.
  - Flash cap can't be oversold under 50 concurrent orders (load test).
  - Multi-vendor orders price each vendor independently.
  - Proposals and partial failures keep discounts consistent.
- **Tests:**
  - Unit: `priceLine`, every offer type × UNIT/WEIGHT, rounding.
  - Integration: order create with offers in disposable MySQL, concurrency on counters.
  - E2E: merchant proposes → admin approves → customer orders → proposal accepted → delivered → settlement.
  - Load: the existing `load-tests` order scenario with offers.
- **Risks:** money correctness, the cross-service quote dependency, and a third native release (price display).

### Phase 05: Coupons and campaign push notifications (**M–L**)

- **Scope:** coupons (3 types), merchant consent, allocation, usage limits, the checkout coupon field; campaign push with marketing opt-in, scheduling, preview, chunked delivery, logs, frequency caps, deep links.
- **Backend:**
  - marketing coupons + consent.
  - Quote returns allocations; order-service applies them (reusing the Phase 04 ledger).
  - notification-service broadcast consumer, chunking (500), preferences join, `broadcasts` log, frequency cap.
  - marketing push scheduling jobs.
- **Database:** `coupons`, `coupon_merchants`, `coupon_scope_items`, `campaign_notifications`; notification `marketing_push_enabled`, `broadcasts`, `broadcast_deliveries`.
- **Frontend:**
  - Customer coupon input (app/web), `CAMPAIGN` push routing, marketing toggle in Profile.
  - Merchant coupon invitations.
  - Admin web coupon editor/usage + push composer/preview/delivery report; admin mobile coupon toggle.
- **Dependencies:** Phase 04 (ledger, quote). Phase 02 (campaigns for push).
- **Acceptance:**
  - Allocations sum exactly to the discount.
  - Non-consenting merchants are never charged.
  - Per-customer/total limits hold under concurrency.
  - A cancelled order releases its usage (per D-15).
  - Push respects opt-out and the frequency cap and is never sent twice for the same schedule.
  - Delivery counts are logged.
  - Deep link opens the campaign after login.
- **Tests:**
  - Unit: allocation rounding, eligibility, min-order logic.
  - Integration: concurrency, release paths, notification chunking with a fake FCM.
  - E2E: coupon on a 3-vendor order through settlement; scheduled push.
- **Risks:** allocation disputes (needs a clear merchant agreement), FCM quotas, push consent law (D-13).

### Phase 06: Analytics, integration and end-to-end testing (**M**)

- **Scope:** aggregation jobs, dashboards (admin overview, per-campaign/ad/offer/coupon, merchant performance), attribution token, retention jobs, the full regression suite, load tests, docs.
- **Backend:** aggregator, purge, analytics endpoints, signed attribution tokens, order-service attribution columns.
- **Database:** `marketing_daily_stats`, order attribution columns.
- **Frontend:** admin web analytics pages; merchant Performance (app + vendor web); optional admin mobile summary cards.
- **Dependencies:** Phases 03–05.
- **Acceptance:** CTR, conversion and discount totals match SQL ground truth on seeded data; merchants see only their own aggregates; raw events purged after 90 days; load test passes the existing tier thresholds with MEM enabled.
- **Tests:** unit for aggregation math; integration for event dedupe/fraud rules; E2E for the full journey (ad impression → click → order → attribution → report).
- **Risks:** event volume (bounded by dedupe; MySQL is adequate at current scale [ASSUMPTION: single-city traffic]).

---

## K. Dependency and execution order

```text
Pre-work (S): auth /users fix · decide D-1..D-5
      │
Phase 01 (service skeleton, permissions, audit, app control)
      │
      ├──────────────┬────────────────────────────┐
Phase 02 (campaigns, placements)          Phase 04 prerequisite:
      │                                    order-service characterization tests (can start Day 1, parallel)
Phase 03 (ads)                                     │
      │                                    Phase 04 (offers + pricing)   ← needs 01 only (02 optional)
      │                                            │
      └──────────────┬─────────────────────────────┘
                Phase 05 (coupons needs 04; push needs 02)
                     │
                Phase 06 (analytics needs 03–05)
```

- **Can run in parallel:**
  - order-service characterization tests (start immediately).
  - Phase 02/03 (UI-heavy) alongside Phase 04 backend (money-heavy) after Phase 01.
  - The shared-ui gate component alongside the marketing-service skeleton.
- **Strictly sequential:** 04 → 05 coupons (shared ledger), 01 → everything, 03 + 05 → 06.
- **Native release batching:** to minimize store releases, ship the gate (01) as soon as possible. Then bundle banner components (03) and price display (04) into one release where the timeline allows. All later content changes are config-only.

| Phase | Complexity | Rough effort | Services touched | Apps touched |
|---|---|---|---|---|
| Pre-work | S | 1–2 d | auth | – |
| 01 | M–L | 2–2.5 wk | marketing (new), auth, order, delivery, websocket, gateway/nginx/compose | Customer, Vendor, Delivery, Courier, Admin, admin web |
| 02 | M | 1.5 wk | marketing, media, notification, websocket | admin web, Admin, Vendor (+web), Customer |
| 03 | M–L | 2 wk | marketing, media | all RN apps, admin web, vendor web, customer web |
| 04 | L | 3 wk (+1 wk tests prerequisite) | marketing, order, catalog, shared | Customer (+web), Vendor (+web), Admin, admin web |
| 05 | M–L | 2 wk | marketing, order, notification | Customer (+web), Vendor (+web), Admin, admin web |
| 06 | M | 1.5 wk | marketing, order | admin web, Vendor (+web), Admin |

### Files and areas expected to change, per phase

- **Pre-work:** `services/auth-service/src/presentation/routes/auth.routes.ts`.
- **01:**
  - New: `services/marketing-service/**`.
  - `shared/src/{enums,events/event-types.ts,locales/*.json}`, `shared/src/node/queues/*` (generic queue helper).
  - `services/auth-service/src/{application/services/auth.service.ts,infrastructure/database/schema.sql}`.
  - `services/order-service/src/application/services/order.service.ts` (block check).
  - `services/delivery-service/src/application/services/freelance-dispatcher.ts` or the claim path.
  - `services/websocket-gateway/src/events.ts`.
  - `api-gateway/src/{routes/index.ts,config/env.ts}`, `nginx/nginx*.conf`, `docker-compose.yml`, `.env.example`, `package.json` (scripts), `docker/mysql/*`.
  - `mobile/shared-ui/src/components/*`.
  - `mobile/{Customer,Vendor,Delivery,Courier}/src/{navigation/RootNavigator.tsx,services/api/apiClient.ts,app/SocketContext.tsx,locales/*}`.
  - `mobile/Admin/src/{navigation,screens}/*`.
  - `web/admin-dashboard/src/{pages,features,services,locales}`.
- **02:**
  - marketing-service.
  - `services/media-service/src/{core/entities/media.entity.ts,presentation/controllers/media.controller.ts}`.
  - `services/notification-service/src/presentation/consumers/event.consumer.ts` + `admin-directory`/unread-summary.
  - websocket `events.ts`.
  - Admin web/mobile; `mobile/Vendor/src/{navigation/MainTabNavigator.tsx,screens/*}`; `mobile/Customer/src/{navigation,screens}`.
- **03:**
  - marketing-service; media-service (private→public creative copy).
  - shared-ui banners.
  - Customer: `HomeScreen.tsx`, `SearchScreen.tsx`, `StoreDetailsScreen.tsx`, `AllStoresScreen.tsx`.
  - Vendor/Delivery/Courier `DashboardScreen.tsx`.
  - `web/customer/src/pages/HomePage.tsx`; admin web; vendor web.
- **04:**
  - marketing-service.
  - `shared/src/utils/pricing-strategy.ts` (+ new `promotion-pricing.ts`).
  - `services/order-service/src/{application/services/{order-creation.manager.ts,proposal.manager.ts,order.service.ts,order-state.manager.ts},application/events/stock-rejected.consumer.ts,application/workers/sla.worker.ts,core/{entities,dto},infrastructure/{repositories,http/marketing-http-client.ts},presentation/{routes,controllers}/order.*,infrastructure/database/schema.sql}`.
  - `services/catalog-service/src/{infrastructure/database/schema.sql,infrastructure/repositories/vendor-product.repository.ts,application/services/catalog.service.ts,application/events/*}`.
  - Customer: `features/store/components/{ProductCard,ProductRow}.tsx`, `ProductDetailsScreen`, `SearchScreen`, `CartScreen`, `CheckoutScreen`, `OrderDetailsScreen`, `app/CartContext.tsx`.
  - Customer web equivalents; Vendor app/web offer screens + order details; Admin order details.
- **05:**
  - marketing-service; order-service (coupon fields, allocation).
  - `services/notification-service/src/{application/services/notification.service.ts,infrastructure/providers/push.provider.ts,infrastructure/repositories/*,infrastructure/database/schema.sql,presentation/consumers/event.consumer.ts,app.ts}`.
  - Every app's `hooks/useNotifications.ts` (CAMPAIGN routing); Customer Profile/Checkout; web equivalents; admin web/mobile.
- **06:** marketing-service; order-service attribution; admin web analytics; Vendor app/web Performance; `load-tests/scenarios/*`; `docs/*`.

---

## L. Final recommendations and decisions needing your approval

### L.1 Critical decisions (please answer before Phase 01 starts; ★ = blocks Phase 01)

| ID | Decision | My recommendation |
|---|---|---|
| D-1 ★ | Keep "edit schema.sql + reset DB, no migrations" for MEM? Is there production data that must survive? | Keep it while pre-production. Revisit before go-live. |
| D-2 ★ | Are the **web** apps (customer web, vendor dashboard, delivery dashboard) in MEM scope (app control + placements + merchant marketing)? | Yes for vendor web (merchant marketing) and customer web (prices/coupons must match mobile, or customers will see different totals). Delivery web: app-control only. |
| D-3 ★ | App-config fetch failure with no cache: fail **open** (NORMAL) or **closed**? | Fail open. A cached FORCE_UPDATE persists. |
| D-4 ★ | Granular admin permissions now (new `admin_permissions`), or every ADMIN can do everything? | Add permissions (small cost, big safety). At minimum separate `APP_EMERGENCY` and `MARKETING_APPROVE`. |
| D-5 ★ | Is "Free Courier" config resolved after login in the shared Courier app (pre-login uses COURIER config), or is a separate app binary planned? | Post-login resolution in the same app. |
| D-6 | Geographic targeting: build a minimal `zones` model (center + radius) now, or defer (single city today)? | Defer targeting to "all of New Borg El Arab". Add zones when there is a second area. |
| D-7 | Commission base after discount: **net** (default, no code change) or **gross**? | Net. Otherwise merchants pay commission on money they never received. |
| D-8 | When an offer expires mid-order (order created before expiry, then a proposal changes qty), keep the snapshot price? | Yes, the snapshot governs the order for its lifetime. |
| D-9 | Free delivery: (a) merchant-funded via settlement deduction, (b) platform-funded, (c) defer? And for multi-vendor carts? | (c) defer for v1; later (a), single-vendor carts only. |
| D-10 | Stacking: coupon on top of offers? Coupon kept when proposals drop the subtotal below the minimum? | Coupon on post-offer amount, one coupon per order, keep honoring below the minimum (capped at the subtotal). |
| D-11 | Admin mobile scope: approvals + toggles only, or full editors? | Approvals, emergency/app toggles, payment marking, coupon on/off. Editors on web. |
| D-12 | Paid/merchant ads allowed only in the Customer app? (Merchant/office/courier banners platform-only.) | Yes. |
| D-13 | Marketing push consent default: opt-in (off by default) or opt-out (on)? Frequency cap values? | Separate toggle, **on by default with a clear switch** (your call given local law). Cap: 1/day, 3/week. |
| D-14 | Attribution: last-click 24h window acceptable? | Yes. |
| D-15 | Does an order cancellation return the coupon use? | Yes, except for customer-caused cancellations that incur a penalty. |
| D-16 | Max discount policy defaults (e.g. 50%), min sale price, max offer duration (e.g. 30 days), flash-sale max duration (e.g. 24h)? | Need your numbers. |
| D-17 | Ad pricing model for manual payments (fixed per placement per day? negotiated?) and refund handling on rejection after payment? | Negotiated per ad with `price_amount` recorded. Rejection before payment only; post-payment rejection = `REFUNDED_MANUAL`. |
| D-18 | Should backend enforcement (`block_new_work`) be on by default for MAINTENANCE? | Yes for Customer ordering and freelance claims. |

### L.2 Architectural concerns

1. **One new service, not several.** All MEM definitions in `marketing-service`. All money in order-service. Display projection in catalog. Push delivery in notification-service. No new technologies (MySQL, Redis, RabbitMQ, BullMQ, Socket.IO, FCM, R2 are all already present).
2. **Production routing:** nginx, not the api-gateway, fronts production. Remember the three nginx confs and a `deny` for `/api/v1/marketing/internal/`.
3. **Courier settlement/cash logic and vendor settlement code stay untouched** under the net-subtotal design (except free delivery, deferred).
4. **The order-service test debt is the critical path** for Phase 04. Budget for it explicitly.
5. **Native releases:** Phase 01 needs one release of each of 4 apps. Phases 03–05 add UI that also needs releases. App Experience Control removes the need for releases for *content and mode*, not for new UI.
6. **Pre-existing issues found during this audit**, to fix independently of MEM:
   - Unauthenticated auth `/users*` routes.
   - Commission recalculation ignores vendor/type tiers after proposals (`proposal.manager.ts:382`).
   - Media upload lets a VENDOR choose `entityId` in shared public folders (possible overwrite of another store's image).
   - `sendMulticastNotification` is unchunked (>500 tokens fails) and ignores preferences.
   - Every Android `versionCode` is 1, so set real versions before force-update can be used.

### L.3 UNKNOWN items and how to settle them

| Item | Why unknown | To verify |
|---|---|---|
| iOS builds/App Store presence | Only Android `build.gradle` inspected. No evidence of iOS release. | Check `mobile/*/ios` and the store accounts. |
| Production traffic volume | Load-test reports exist, but production metrics aren't in the repo. | Production monitoring / `load-tests/reports`. |
| Whether vendor/delivery web apps are used in production by merchants/offices | Built and deployed in compose, usage unknown. | Ask the team / nginx access logs. |
| Legal requirements for marketing push consent in Egypt | Not a code question. | Legal review (D-13). |
| FCM project quotas | Not in repo. | Firebase console. |
| Whether the customer web app should support guest browsing (affects deep links/analytics identity) | Mobile requires login. Web not fully checked. | Product decision. |

---

**End of Phase 0 audit.** No implementation has been started. Waiting for your answers to the decisions in L.1 (★ items first) and your approval of the roadmap before Phase 01.
