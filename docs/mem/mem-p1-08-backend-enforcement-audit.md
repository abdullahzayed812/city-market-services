# MEM P1-08: Backend Enforcement: Audit

Status: **audit (historical record; no code changed by the audit itself).** Implemented in stages P1-08.1 to P1-08.8 on 2026-12-08 (uncommitted). Current state, approved decisions (D-B, D-D, D-K, schema change) and the runbook: `docs/mem/mem-p1-08-backend-enforcement.md`. Where this audit and the notes differ, the notes are current (e.g. the response field is `nextTransitionAt`, not `validUntil`; `blockStartedAt` was added).
Date: 2026-12-08. Branch `develop` @ `a5d0ac8`.
Inputs: `docs/mem/mem-phase-01-plan.md` (§2.1, §2.5, P1-08 sketch, F-8, R-7, R-8), `docs/mem/marketing-experience-audit.md`, `docs/mem/mem-public-app-config.md`, `docs/mem/mem-admin-app-experience.md`, `docs/mem/mem-app-experience-scheduler.md`, `docs/mem/mem-admin-permissions.md`, and the code cited below.

Labels used throughout:
- **[C] Confirmed** by reading the current code (file:line given).
- **[I] Inferred** from code, not executed or observed live.
- **[D] Decision**: needs a product or architecture call before implementation.

---

## 1. Git state and preservation of existing work

| Item | Value |
|---|---|
| Branch | `develop` |
| HEAD | `a5d0ac82f815a5c6d1a33daaac2c31350072cead` "MEM P1-07: scheduler, reconciler, event outbox and WebSocket routing" |
| Working tree at start | **clean** (`git status --porcelain -uall` printed nothing) |
| Modified / untracked files at start | none |

**Discrepancy with the task brief [C]:** the brief says P1-07 is "implemented but uncommitted". That's no longer true. P1-07 is **committed** as `a5d0ac8` (37 files: marketing-service scheduler/outbox/relay/confirming publisher, websocket-gateway app-experience routing, shared `RabbitMQBus` changes, `docs/mem/mem-app-experience-scheduler.md`). The P1-07 status lines in `docs/mem/mem-phase-01-plan.md` still say "uncommitted", so that doc is stale.

**What this audit did:** read files and ran `git`/`grep`/`find`/`sed`/`awk`. It did not reset, stash, check out, clean, commit or push. No Docker command, no DB access, no package install. One attempt to run the marketing-service unit tests (integration suites are env-gated and were not enabled) was refused by the session's permission policy, so **no tests were run** (§10). The only file this audit creates is this report.

---

## 2. Services and request-flow architecture

### 2.1 Edge → service
- Public traffic only enters through nginx (`nginx/nginx.conf`, `nginx.ssl.conf`, `nginx.dev.conf`) or, in dev, the api-gateway (`api-gateway/src/routes`). Both strip `/api/v1/<svc>`. `location /api/v1/orders` → order-service `/…` (`nginx.conf:84`), `location /api/v1/delivery` → delivery-service (`nginx.conf:91`). [C]
- order-service and delivery-service publish **no host ports** in `docker-compose.yml` / `docker-compose.override.yml` (only mysql/redis/rabbitmq on 127.0.0.1, nginx, and web dashboards are published). Bypassing nginx means getting onto the Docker network. [C]
- `/api/v1/marketing/internal` is refused at the edge in all three nginx configs (`location ~* ^/api/v1/marketing/+internal`). [C]

### 2.2 Identity
- `authenticate` (`shared/src/node/middlewares/auth.middleware.ts:66`) verifies either a **user token** (`{userId, role, email, sessionId, perms?}`, signed with `JWT_ACCESS_SECRET` by auth-service) or a **service token** (`{sub, scope, iss:"auth-service"}`, `JWT_SERVICE_ACCESS_SECRET`). The role is a signed claim set by auth-service from auth_db. [C]
- `authorize(...roles)` (`auth.middleware.ts:118`) **admits every service token whatever its scope** (line 121) and returns **401** (`UnauthorizedError`) for a wrong role, not 403. [C]
- Courier type (`OFFICE` / `FREELANCE`) is **not** in the JWT. It lives only in `delivery_db.couriers.courier_type` and is read server-side (`courierRepo.findByUserId` / `findByIdForUpdate`). [C]
- The `X-App-Key`, `X-App-Version`, `X-Platform` header constants exist (`shared/src/utils/app-experience/headers.ts`). **No backend service reads them** (grep across `services/*/src` finds none). [C]
- Service clients and scopes are fixed in `services/auth-service/src/config/env.ts:6-14`: `order` → order-service-id, `delivery` → delivery-service-id, etc. [C]

### 2.3 App Experience read path today
- marketing-service `GET /public/app-config/:appKey?platform&version` (P1-05): `PublicAppConfigService.get` loads a Redis snapshot `mem:appcfg:v1:{key}` (TTL 30 s, version-fenced, deleted on every admin write), falling back to MySQL. It resolves with the shared pure resolver **per request at `now`**, so a scheduled rule takes effect at its boundary without any write. Redis down → MySQL. MySQL down → `503 app_config_unavailable`. [C] (`services/marketing-service/src/application/services/public-app-config.service.ts`)
- `/internal/*` router exists, guarded by `authenticate` + `requireServiceScope("order","delivery")` (exact match), with **no endpoints yet**. [C] (`route-categories.ts:37,117`)
- P1-07 keeps `app_experience_effective_state` (one row per app, fingerprint of the version-less resolution) and an outbox that publishes `APP_CONFIG_CHANGED {appKey, configVersion, trigger}` to RabbitMQ (at least once, `EVENT_HANDOFF_MS = 3000`). [C]

### 2.4 Resolver semantics that matter for enforcement [C] (`shared/src/utils/app-experience/resolve.ts`)
- Precedence: EMERGENCY > FORCE_UPDATE > MAINTENANCE > COMING_SOON > NORMAL.
- EMERGENCY → `blockNewWork = config.emergencyBlockNewWork` (default **true**, schema default `TRUE`) (line 342).
- FORCE_UPDATE → `blockNewWork=false, allowActiveWork=true` (lines 363-374). It applies only when platform ∈ {android, ios} **and** a valid version is given.
- Rule MAINTENANCE **or COMING_SOON** → `blockNewWork = rule.blockNewWork` (default **true**, schema default `TRUE`).
- No platform/version → FORCE_UPDATE is never applied → a MAINTENANCE rule wins. P1-07's `evaluateEffectiveState` already resolves this way (`app-experience-state.ts`, `resolveAppExperience(config, rules, { now })`).

### 2.5 Order and delivery lifecycle (where new work starts)
```text
Customer app ── POST /orders ──► order-service createOrder ─► customer_order DRAFT + vendor orders
                                     │  (events after commit)
                                     ▼
            vendor accept/propose, customer proposal decisions, stock events (existing work)
                                     │ ORDER_READY (RabbitMQ)
                                     ▼
delivery-service createDeliveryFromOrder ─► delivery PENDING (office-priority window, then freelance pool)
    ├─ office: PATCH /deliveries/:id/accept (DELIVERY_MANAGER) ─► POST /:id/assign (office courier)
    └─ freelance: PATCH /deliveries/:id/claim (COURIER with courier_type=FREELANCE)
                                     │
            PATCH /deliveries/:id/status (pickup, on the way, delivered, failed), release, cancel
                                     │ ORDER_PICKED_UP / ORDER_DELIVERED / DELIVERY_FAILED
                                     ▼
                       order-service consumers advance or cancel the customer order
```
Only two operations start **new work** under the approved policy: **creating a customer order** and **a freelance courier claiming a delivery**. Everything else continues an order that already exists.

---

## 3. Enforcement endpoint inventory

Columns: **Auth** = what the route requires today. **New?** = creates new work (N) or continues existing work (E). **Block?** = should `blockNewWork` block it. **Key** = app key whose availability applies. **State** = SAFE / INCOMPLETE / VULNERABLE.

### 3.1 order-service (`services/order-service/src/presentation/routes/order.routes.ts`, global `authenticate` in `app.ts`)

| Method + route | Auth / role check today | Handler → service | New? | Block? | Key | State |
|---|---|---|---|---|---|---|
| `POST /` (public `/api/v1/orders`) | `authenticate` only. **No role check** (line 11) | `OrderController.create` → `OrderService.createOrder` (`order.service.ts:73`) → `OrderCreationManager.create` | **N** | **Yes** | CUSTOMER | **VULNERABLE** (no role check, no availability check) |
| `GET /delivery-fee` | authenticate only | `getDeliveryFeePreview` | read | No | — | SAFE (read; checkout preview) |
| `GET /customer-orders` | authenticate only, scoped to `req.user.userId` | `getMyOrders` | read | No | — | SAFE (L-2) |
| `GET /customer-orders/:id` | owner / ADMIN / service (`assertCustomerOrderAccess`) | `getCustomerOrderById` | read | No | — | SAFE |
| `POST /customer-orders/batch` | `authorize(ADMIN)` (+ any service token) | `getCustomerOrdersBatch` | read | No | — | SAFE |
| `GET /customer-orders/:id/proposals` | owner / ADMIN / service | `getOrderProposals` | read | No | — | SAFE |
| `POST /customer-orders/:id/resolve-cancellation` | owner / ADMIN / service | `resolveVendorCancellation` | **E** | **No** | CUSTOMER | SAFE |
| `PATCH /customer-orders/:id/status` | `authorize(ADMIN)` | `updateCustomerOrderStatus` | E | No | admin | SAFE |
| `GET /vendor/:vendorId`, `/vendor/:vendorId/financials`, `GET /vendor-orders/:id` | `authorize(VENDOR, ADMIN)` + own approved store | — | read | No | — | SAFE |
| `POST /vendor-orders/:id/accept`, `/propose`; `PATCH /vendor-orders/:id/status` | `authorize(VENDOR, ADMIN)` + own store (`assertVendorOrderAccess`) | — | **E** | **No** | MERCHANT | SAFE |
| `POST /proposals/:id/accept`, `/reject` | owner / ADMIN / service (`getProposalOwnerId`) | — | **E** | **No** | CUSTOMER | SAFE |
| `GET /stats`, `GET /` | `authorize(ADMIN)` | — | read | No | admin | SAFE |
| `/commission-tiers/*`, `/settlements/*` | `authorize(ADMIN)` / `(ADMIN, VENDOR)` | — | admin / finance | No | admin | SAFE |
| RabbitMQ consumers: `ORDER_PICKED_UP`, `ORDER_ON_THE_WAY`, `ORDER_DELIVERED`, `DELIVERY_FAILED`, `DELIVERY_CANCELLED_BY_COURIER`, `STOCK_RESERVED`, `STOCK_REJECTED` (`app.ts`) | broker | consumers | **E** | **Never** | — | SAFE (must stay unguarded) |
| BullMQ `sla-order` worker | internal | `OrderSlaWorker` | **E** | **Never** | — | SAFE |

**Alternate order-creation paths searched for [C]:** admin-service `OrderClient` posts only to `/commission-tiers` and `/settlements`. delivery-service's `OrderHttpClient` posts only to `/customer-orders/batch`. rating-service, user-service (`GET /`) and websocket-gateway (`GET /customer-orders/:id`) only read. payment/vendor/catalog/user services have no `createOrder` / `customer_orders` reference. websocket-gateway registers no client→server handlers except `disconnect`. **`POST /` is the only way to create an order.**

### 3.2 delivery-service (`services/delivery-service/src/presentation/routes/delivery.routes.ts`, global `authenticate` in `app.ts:132`)

| Method + route | Auth today | Handler → service | New? | Block? | Key | State |
|---|---|---|---|---|---|---|
| `PATCH /deliveries/:id/claim` (public `/api/v1/delivery/deliveries/:id/claim`) | `authorize(COURIER)` (line 40); service: `assertFreelanceEnabled`, `requireCourier`, then inside tx `findByIdForUpdate` + `assertApprovedFreelancer` (type FREELANCE, APPROVED, active) | `DeliveryController.claimDelivery` → `DeliveryService.claimDelivery` (`delivery.service.ts:1209`) → `deliveryRepo.claimDelivery` (conditional UPDATE) | **N** | **Yes** | FREE_COURIER | **INCOMPLETE** (identity sound, no availability check) |
| `GET /deliveries/freelance/available` | `authorize(COURIER)` | `getFreelancePool` (`:864`) | read (feeds claims) | No (optional, [D] D-G) | FREE_COURIER | SAFE / see M-3 |
| `PATCH /deliveries/:id/accept` | `authorize(DELIVERY_MANAGER)`; approved, active office | `acceptDelivery` (`:1111`) | **E** (takes a delivery of an existing order) | **No** (plan acceptance list) | DELIVERY_OFFICE | SAFE |
| `POST /deliveries/:id/assign` | `authorize(ADMIN, DELIVERY_MANAGER)`; own office, office courier | `assignCourier` (`:1154`) | **E** | **No** | DELIVERY_OFFICE / COURIER | SAFE |
| `PATCH /deliveries/:id/status` | `authorize(COURIER, ADMIN, DELIVERY_MANAGER)` + access check | `updateDeliveryStatus` (`:1032`) | **E** | **No** | COURIER / FREE_COURIER | SAFE |
| `PATCH /deliveries/:id/release` | `authorize(COURIER)`, own delivery, ASSIGNED | `releaseDeliveryByCourier` (`:1306`) | **E** | **No** | COURIER / FREE_COURIER | SAFE (see H-2: freelance release returns to a pool nobody may claim from) |
| `PATCH /deliveries/:id/cancel-by-courier` | `authorize(COURIER)`, own, ASSIGNED | `cancelDeliveryByCourier` | **E** | **No** | COURIER / FREE_COURIER | SAFE |
| `PATCH /deliveries/:id/cancel-by-manager` | `authorize(DELIVERY_MANAGER)`, own office | `cancelDeliveryByManager` | **E** | **No** | DELIVERY_OFFICE | SAFE |
| `POST /deliveries/:id/rating` | `authorize(CUSTOMER)` | `rateDelivery` | E (post-delivery) | No | CUSTOMER | SAFE |
| `GET /deliveries/:id`, `/my-deliveries`, `/pending`, `/by-order/:id/couriers`, `/deliveries`, analytics, ratings | role-scoped reads | — | read | No | — | SAFE |
| `POST /deliveries` | `authorize(ADMIN, DELIVERY_MANAGER)` | `createDelivery` (`:583`): inserts a PENDING delivery from the request body | creates a delivery, not a customer order | Not per policy | — | **Pre-existing concern** (M-6) |
| `PATCH /couriers/me/availability`, `/couriers/:id/availability`, `/couriers/me/location` | `authorize(COURIER)` | — | precondition for claims, not a claim | No | COURIER / FREE_COURIER | SAFE |
| `POST /couriers/freelance/register` | `authorize(COURIER)` | `registerFreelancer` | onboarding, not work | No ([D] D-H) | FREE_COURIER | SAFE |
| Courier/office admin routes (`/couriers*`, `/delivery-offices*`, settlements, fee tiers) | ADMIN / DELIVERY_MANAGER | — | admin / onboarding | No | admin | SAFE |
| RabbitMQ `ORDER_READY` → `createDeliveryFromOrder` (`:618`) | broker | `OrderReadyConsumer` | **E** (delivery for an existing order) | **Never** | — | SAFE (must stay unguarded) |
| BullMQ `sla-delivery` worker: `delivery_acceptance`, `courier_assignment`, `courier_pickup`, `freelance_open` (`sla.worker.ts`) | internal | — | **E** | **Never** | — | SAFE, but see H-2 |
| `FreelanceDispatcher.notifyDeliveryOpen` (`freelance-dispatcher.ts:40`) | internal | pushes "delivery open" to nearby freelancers | invites new claims | [D] D-G | FREE_COURIER | see M-3 |

### 3.3 Other services

| Service | New-work endpoint? | Notes |
|---|---|---|
| vendor-service | No (store profile, onboarding, products) | Merchant actions on orders live in order-service (above). Vendor registration isn't "new work" under the policy. |
| user-service | No | `GET /customers/:id` penalty lookup used by `createOrder` (fails open, `user-http-client.ts:17-25`). |
| auth-service | No | Issues the role claim. Admin routes unaffected. |
| marketing-service | Owns the config. `/internal/*` router (empty) is the planned enforcement source. | |
| admin-service | No order creation. Proxies admin reads/writes with an admin service token. | Admins are never on a gated path. |
| websocket-gateway | No | Only server→client events. |
| catalog / payment / rating / notification / media | No | Stock reservation is event-driven existing work. |

---

## 4. Findings

### CRITICAL

**C-1. No backend enforcement of `blockNewWork` exists. [C]**
- Evidence: nothing in order-service or delivery-service references marketing-service, App Experience, `blockNewWork` or the `X-App-*` headers (grep). `OrderController.create` (`order.controller.ts:11-20`) goes straight to `OrderService.createOrder` (`order.service.ts:73-81`). `DeliveryService.claimDelivery` (`delivery.service.ts:1209-1277`) checks only `freelanceEnabled`, courier type/approval/availability, cash cap and radius. marketing-service's `/internal` router has no endpoints (`route-categories.ts:117-123`). Neither order-service nor delivery-service has a `MARKETING_SERVICE_URL` in `config/env.ts` or `docker-compose.yml`.
- Impact: during MAINTENANCE (or a COMING_SOON/EMERGENCY with block-new-work on), any client that doesn't gate (every currently shipped mobile and web build, since P1-09…P1-16 aren't done; modified clients; direct API calls) can create customer orders and claim freelance deliveries. Today the policy is display-only.
- This is the gap P1-08 exists to close, not a regression.

### HIGH

**H-1 (= plan F-8). `POST /orders` has no role check. [C]**
- Evidence: `order.routes.ts:11` `router.post("/", controller.create)`, with only the global `authenticate` in front (`app.ts`). The controller sets `customerId = req.user?.userId` (`order.controller.ts:13`), overwriting any body `customerId`, which is good: the body can't choose the customer. But any role passes.
- Impact [C/I]:
  - A VENDOR, COURIER, DELIVERY_MANAGER or ADMIN user token can place a customer order **as themselves** (their userId becomes `customer_id`) [C]. Downstream (penalty lookup in user-service, customer naming, customer notifications) assumes a customer profile [I].
  - **Maintenance bypass once enforcement lands:** if enforcement maps the caller's role to an app key (§2.1 of the plan), a VENDOR token maps to MERCHANT, not CUSTOMER, and would skip the CUSTOMER block. Fixing H-1 first (CUSTOMER only) closes this [I].
  - A service token of any scope passes too (`authenticate` accepts it, there's no `authorize`). `req.user` is then undefined, so `customerId` is `undefined`, the penalty check is skipped (`order.service.ts:74`), catalog/vendor reads run, and the insert fails on `customer_id NOT NULL` (order `schema.sql:3`) or on mysql2's undefined-bind check → 500 [I]. No order is created, but it's an error path, not a refusal.
- Fix direction: dedicated `requireCustomerUser` (user token, role CUSTOMER, refuse service tokens with 403). Don't use the shared `authorize`, which admits service tokens. [D] D-A: CUSTOMER only (recommended; matches plan P1-08 "role must be CUSTOMER") or also ADMIN (no admin UI creates orders today).

**H-2. Blocking freelance claims can strand or cancel existing orders. [C mechanism / D policy]**
- Evidence:
  - A delivery for an already-placed order starts PENDING. It needs an office `accept` or a freelance `claim` (`createDeliveryFromOrder`, `delivery.service.ts:618`).
  - When no office is active, `officePriorityWindow()` returns 0 (`:612-616`), so the delivery is **freelance-only** from the start.
  - When the acceptance SLA expires with the delivery still PENDING, `handleAcceptanceExpired` marks it FAILED and publishes `DELIVERY_FAILED` (`sla.worker.ts:44-64`), and order-service then cancels or reverts the customer order.
  - Freelance `release` (`delivery.service.ts:1316`), pickup-SLA expiry (`sla.worker.ts:~110-128`) and assignment-SLA expiry (`returnToPending`) all put a delivery **back in the pool**, where under the block nobody can claim it.
- Impact: blocking "new freelance claims" literally means a customer order placed **before** maintenance can be cancelled **because of** maintenance. That conflicts with "allow existing orders and deliveries to continue". It's worst in areas or periods with no active offices.
- [D] D-D, options:
  1. Block all claims (literal policy), and pause or extend the acceptance SLA for pool deliveries while FREE_COURIER is blocked (extra delivery-service work, time-coupling).
  2. Allow a claim when the delivery belongs to an order created before the block started (needs the block's start time in the availability answer; a stricter version of "existing work").
  3. Block all claims and accept SLA cancellations, documenting them (simplest, contradicts the policy for edge cases).
  - Recommendation: **option 1 or 2** (2 is less code). This needs a product call before step 6 (§7).

### MEDIUM

**M-1. The plan's cache and invalidation design doesn't hold as written. [C]**
- The plan sketch (P1-08) has an in-process cache of 15 s "invalidated on `APP_CONFIG_CHANGED` via RabbitMQ".
  - `RabbitMQBus.subscribe(eventType, queueName, …)` asserts a **durable named queue** (`shared/src/node/messaging/rabbitmq-bus.ts:157,191`). With more than one replica of order-service or delivery-service, the replicas **compete** for each message, so only one replica's cache is invalidated. Per-instance (exclusive / auto-delete) queues would mean changing `RabbitMQBus`, a P1-07 file. [C]
  - Events arrive up to `EVENT_HANDOFF_MS` (3 s) later, or later still while the broker is down (outbox retries). So invalidation is best-effort, not a guarantee. [C]
  - A **scheduled** maintenance start emits an event only when the reconciler sees the boundary (timer + 30 s poll, `docs/mem/mem-app-experience-scheduler.md`). A plain TTL cache that stored NORMAL just before `startsAt` keeps allowing new work for up to the TTL after the start. [I]
- Recommendation (§6): short TTL (≤5 s), **capped at the answer's `validUntil` (next transition)**, single-flight. No event dependency for correctness. Events can be added later as an optimization.

**M-2. "Fail open" lets new work through whenever marketing-service is unreachable during maintenance. [C plan / D]**
- Plan R-8 and the P1-08 sketch say "fail open on error/timeout 1 s". That keeps orders flowing during a marketing outage (good), but a marketing outage **during** maintenance re-opens new work at once. The prompt asks for safe failure and no stale allowance.
- [D] D-B options: (a) pure fail-open (plan); (b) **last-known-good** ("stale-if-error"): on failure, reuse the last successful answer while it's within its `validUntil` and at most N minutes old (e.g. 10), then fail open; (c) fail closed (marketing-service becomes a hard dependency of revenue; not recommended).
- Recommendation: **(b)**. It keeps an active block in force through short outages without blocking orders indefinitely.

**M-3. Freelancers keep being invited to claim during a block. [C]**
- `notifyDeliveryOpen` is called on creation (`delivery.service.ts:~631`), `freelance_open` (`sla.worker.ts:136`), assignment and pickup expiry, and release. None of these knows about availability. The pool listing (`getFreelancePool`) also keeps returning claimable deliveries.
- Effect: under a FREE_COURIER block, freelancers get push/socket "job available" messages and every claim then fails with 503. That's confusing, though not a security problem.
- [D] D-G: suppress dispatcher notifications while FREE_COURIER `blockNewWork` is on (recommended). The pool can stay visible, since the client hides the Jobs tab (plan §2.5); or the backend can return it with `claimsBlocked: true`.

**M-4. The enforcement check must resolve without client platform/version, and must key on `blockNewWork`, not on the mode name. [C resolver / I design]**
- Forwarding a client's version to the resolver would let a FORCE_UPDATE result (`blockNewWork=false`, `resolve.ts:363-374`) **hide** an active MAINTENANCE rule (FORCE_UPDATE wins precedence). A client could then send a very old version to get new work through. Headers are also spoofable and old builds don't send them (`headers.ts` comment).
- COMING_SOON rules and emergencies also default to `blockNewWork=true`. Checking `mode === "MAINTENANCE"` would miss them. The check must use `effective.blockNewWork` from a version-less resolution, which is exactly what P1-07's `evaluateEffectiveState` already does.
- Force Update stays a client-only gate. This matches the approved behaviour (`allowActiveWork=true, blockNewWork=false`).

**M-5. order-service and delivery-service have no test harness. [C]**
- No `test` script in either `package.json`, and no `__tests__` directory (plan R-7). Every P1-08 assertion needs a minimal `node --test` + ts-node harness, the same pattern as the other services. `ts-node` is already in the root `node_modules/.bin` [C]. Adding a `test` script edits `package.json`, which implementation must be authorised to do.

**M-6. `POST /deliveries` lets a DELIVERY_MANAGER insert arbitrary PENDING deliveries. [C, pre-existing, outside P1-08 scope]**
- `delivery.routes.ts:32`, `DeliveryService.createDelivery` (`:583-608`). The body supplies customerId, customerOrderId, pickup locations, fees and `openToFreelanceAt`, with no check against order-service. These rows enter the freelance pool (`findFreelancePool` has no order linkage). No client calls this route (grep of `mobile/*`, `web/*`) [C].
- It isn't a customer-order bypass, and freelance claims on it will be gated. It is still a way to create "work" that skips the order flow. Recommend a separate ticket (restrict to ADMIN or remove). Don't fold it into P1-08.

### LOW

**L-1. COURIER / DELIVERY_MANAGER routes admit service tokens and then crash. [C]** `authorize()` passes any service token (`auth.middleware.ts:121`). Handlers then dereference `req.user!.userId` (e.g. `delivery.controller.ts:297,306,343`), so the result is a TypeError → 500. That's not a bypass (no user, no courier), but the new availability checks shouldn't be placed where they could be skipped by this path. Put them in the service layer after identity is resolved.

**L-2. Customer read routes have no role check. [C]** `GET /customer-orders` lists orders for `req.user.userId`, so other roles get their own (normally empty) list. Harmless. Not P1-08.

**L-3. A deactivated customer keeps a valid access token for up to 15 min (plan F-7). [C, doc]** They can still create orders in that window. Not P1-08.

**L-4. Check-then-act race at a maintenance boundary. [I]** The check runs before the order/claim transaction (plan: "check before the transaction"). A request that passed the check just before activation can commit just after it. The window is about one request's latency (catalog/vendor reads plus the transaction, typically under 1 s) plus the cache TTL (M-1). Recommend documenting it as accepted. Closing it fully would need a check inside the transaction against a shared store. That isn't worth it here: maintenance is announced, and existing orders are allowed anyway.

**L-5. No `app_unavailable` error class, locale key or `Retry-After` support. [C]** `shared/src/locales/{en,ar}.json` have no `app_unavailable`. The shared `errorHandler` writes only status + message (`error-handler.middleware.ts`) and can't set headers. The plan's client contract (P1-10..13: "503 app_unavailable → refresh()") depends on that exact key.

**L-6. The penalty check fails open (`user-http-client.ts:22-25`). [C]** Mentioned only as precedent: the order path already tolerates a downstream outage by allowing the order.

### ALREADY SAFE

- **S-1. Freelance identity is server-side and race-safe. [C]** `claimDelivery` locks the courier row (`findByIdForUpdate`) and asserts `courierType === "FREELANCE"`, `APPROVED` and active **inside the transaction** (`delivery.service.ts:107-111,1218-1220`). Office couriers can't claim (`freelance_couriers_only`). No client input chooses courier type. Claim races are decided by a conditional UPDATE (`delivery.repository.ts:373-385`). Office couriers only get work through `assignCourier` (office courier of the same office, `:1177`).
- **S-2. Role identity is a signed claim. [C]** The role comes from the auth-service JWT. No backend trusts `X-App-Key`, `X-App-Version`, `X-Platform`, a body role, a body `customerId` (overwritten, `order.controller.ts:13`) or a body courier type.
- **S-3. One order-creation path. [C]** (§3.1). Services aren't host-published. The only external route is nginx/gateway → `POST /`.
- **S-4. Existing-work operations are already authorised per actor. [C]** Customer proposal and cancellation decisions check ownership (`assertCustomerOrderAccess`). Merchant actions check own approved store (`resolveOwnVendorId`). Delivery transitions check `resolveDeliveryAccess`. Order status changes from deliveries are event-driven. **None of these needs an availability check, and none should get one.**
- **S-5. marketing-service internal guard. [C]** `/internal/*` requires a service token with scope exactly `order` or `delivery`, is denied at the edge in all 3 nginx configs, and is covered by `route-access.test.ts` (guard covers every method/path, alternate path forms, other scopes → 403). Scopes `order`/`delivery` are fixed per client in auth-service.
- **S-6. Resolver flags. [C]** FORCE_UPDATE never blocks new work. Rule and emergency `blockNewWork` default to true (D-18). Missing version → no force update. Covered in `shared/src/utils/app-experience/__tests__/resolve.test.ts` (e.g. lines 124-150, 180).
- **S-7. Admins are never on a gated path. [C]** Admin apps have no app key. No admin-service or admin route creates orders or claims. Admin transitions (`PATCH /customer-orders/:id/status`, `assign`, `status`) aren't new work. Admin App Control writes go to marketing-service `/admin/*`, which the enforcement check never touches.
- **S-8. Delivery creation from `ORDER_READY` and all SLA workers are event/timer-driven existing work. [C]** They must not get the check (cross-check test, §8).

---

## 5. What the backend should treat as "new work"

| Operation | Classification | Backend block under `blockNewWork` | Basis |
|---|---|---|---|
| Create customer order (`POST /orders`) | New work | **Yes** (CUSTOMER key) | Approved policy |
| Freelance claim (`PATCH /deliveries/:id/claim`) | New work for the courier; continues an existing customer order | **Yes** (FREE_COURIER key), **subject to D-D** | Approved policy + H-2 |
| Office accept of a pending delivery | Continues an existing order | No | Plan §2.5, P1-08 acceptance list |
| Office assigns its courier | Continues | No | same |
| Vendor accept / propose / status | Continues | No | same |
| Customer proposal accept/reject, resolve-cancellation | Continues | No | same |
| Delivery status, release, cancel | Continues | No | same |
| Courier availability / location | Neither | No | — |
| Freelance / office / vendor registration | Onboarding | No ([D] D-H) | not in policy |
| Admin anything | Admin | **Never** | Approved policy |
| `blockNewWork` on MERCHANT, DELIVERY_OFFICE, COURIER keys | — | **No backend effect** (client gate only) ([D] D-F) | Policy names only orders and freelance claims |

---

## 6. Recommended enforcement architecture

### 6.1 Source of truth: a marketing-service internal endpoint [C feasibility / I design]
`GET /internal/app-availability/:appKey`, on the existing guarded `/internal` router.
- Per-route narrowing (allowed by `route-categories.ts`, "may narrow, never widen"): scope `order` may ask only for `CUSTOMER`, scope `delivery` only for `FREE_COURIER`. A leaked order-service token then can't probe other keys. [D] minor.
- Implementation: reuse `PublicAppConfigService`'s snapshot loading (Redis snapshot deleted on every admin write and version-fenced, MySQL fallback). Resolve with `resolveAppExperience(config, rules, { now })`: **no platform, no version** (M-4). It's the same evaluation P1-07 fingerprints.
- Response, minimal: `{ appKey, blockNewWork, mode, source, ruleId, evaluatedAt, validUntil }`, where `validUntil = min(now + maxCacheSeconds, nextTransitionAt)`. No content, no reason.
- Why not the public endpoint [C]: it's rate-limited per IP (all calls from one service IP would share one bucket), takes client platform/version semantics, carries display content, and is cached for 30 s by HTTP and the edge. Why not a direct read of marketing_db or the P1-07 `app_experience_effective_state` row [I]: it crosses service DB boundaries, and the effective-state row is updated by the reconciler only at boundaries (timer + 30 s poll), so it can lag a scheduled start. The per-request resolution doesn't lag.
- Errors: snapshot unreadable → 503 (the caller applies D-B).

### 6.2 Caller side: a shared `AppAvailabilityClient` (`shared/src/node`) [I]
- Service token via the existing `ServiceAuthenticator` (`shared/src/node/service-auth.ts`). order-service and delivery-service already hold `order` and `delivery` service clients.
- Timeout about 1 s. Single-flight (one in-flight request per key per process).
- In-process cache with TTL ≤ 5 s ([D] D-C; the plan says 15 s), **always capped at `validUntil`**, so a scheduled start is honoured on time (M-1).
- On error or timeout: D-B (recommended: last-known-good while it's within `validUntil` + grace and ≤ N min old, else fail open), with a `warn` log and a counter, so an outage is visible.
- No RabbitMQ dependency for correctness (M-1). Optional later: invalidate on `APP_CONFIG_CHANGED` once the bus supports per-instance queues (that's a P1-07 file, so out of scope now).
- Load [I]: order creation already makes N catalog + M vendor + 1 user HTTP calls per order. One more cached call is negligible.

### 6.3 Enforcement points (service layer, not broad middleware)
1. **order-service, route:** a new `requireCustomerUser` on `POST /` only. User token, role CUSTOMER; service tokens and other roles → 403 `insufficient_permissions` (H-1).
2. **order-service, service layer:** at the top of `OrderService.createOrder`, before the penalty, catalog and vendor reads and before the transaction: `await availability.assertNewWorkAllowed(AppExperienceKey.CUSTOMER)` → `AppUnavailableError` (503, `app_unavailable`, `Retry-After`). It's in the service, so any future caller of `createOrder` is covered too.
3. **delivery-service, service layer:** in `claimDelivery`, after `requireCourier(userId)` and before the transaction: key = `resolveCourierAppKey(own)` (shared, from the DB courier row, never the client). If the key is FREE_COURIER, assert availability. Claims are freelance-only, so this is effectively always FREE_COURIER, but keying on the profile keeps it right if that ever changes. Placement and exceptions depend on D-D.
4. **No check anywhere else.** Back this with a cross-check test (§8).
5. Optional (D-G): `FreelanceDispatcher.notifyDeliveryOpen` skips notifications while FREE_COURIER is blocked (read through the same client; fail open = notify).

### 6.4 Error contract
- `503 { success:false, message:"app_unavailable" }` + `Retry-After: <seconds to validUntil, min 30>`. Add the `app_unavailable` key to `shared/src/locales/{en,ar}.json`.
- `errorHandler` can't set headers today (L-5). Either set the header in a small route-level error hook (as marketing's public router does for 503) or teach `errorHandler` an optional `headers` field on `AppError`. [D] minor; the second is a shared change.
- 503 (not 403) matches the plan and the mobile interceptor design (P1-10..13), and tells clients to refresh the config.

### 6.5 Rollout switch [I]
`APP_AVAILABILITY_ENFORCEMENT = off | shadow | on` (env, per service, default `shadow` on first deploy). `shadow` makes the call and logs "would block" without blocking. That shows false positives and latency before turning it on. [D] whether to add it.

---

## 7. Proposed implementation steps (small, independently testable)

| # | Step | Files (expected) | Depends on | Test |
|---|---|---|---|---|
| 0 | Decisions D-A…D-H answered | — | — | — |
| 1 | `AppUnavailableError` (503, `app_unavailable`) + locale keys ar/en + `Retry-After` support | `shared/src/utils/errors.ts`, `shared/src/locales/*.json`, (maybe) `error-handler.middleware.ts` | — | shared unit |
| 2 | marketing `GET /internal/app-availability/:appKey` with per-scope key narrowing, version-less resolution, `validUntil` | `route-categories.ts`, new controller/service in marketing-service | — | route-access style (scopes, user tokens, unknown key), fake-clock boundaries, Redis down → MySQL, MySQL down → 503 |
| 3 | `AppAvailabilityClient` (token, timeout, single-flight, TTL capped at `validUntil`, D-B fallback, metrics/logs) | `shared/src/node/…` | 2 (contract) | unit with fake HTTP + fake clock |
| 4 | order-service test harness + **H-1** `requireCustomerUser` on `POST /` | `order.routes.ts`, new middleware, `package.json` test script | — (can ship first) | role matrix incl. service token |
| 5 | order-service availability check in `createOrder` + config `MARKETING_SERVICE_URL` + compose env | `order.service.ts`, `app.ts`, `config/env.ts`, `docker-compose.yml` | 1, 3 | fake client: NORMAL ok, blocked → 503 before any catalog call, error → D-B |
| 6 | delivery-service test harness + claim check (per D-D) | `delivery.service.ts`, `app.ts`, `config/env.ts`, compose, `package.json` | 1, 3, D-D | fake client + fake repos |
| 7 | (D-D option 1) SLA pause/extend for pool deliveries while blocked, or (option 2) pre-block-order exception | delivery-service SLA manager/worker or claim | 6 | worker unit tests |
| 8 | (D-G) dispatcher suppression | `freelance-dispatcher.ts` | 3 | unit |
| 9 | Cross-check test: every order/delivery route and consumer except the two gated ones never calls the availability client | both services | 5, 6 | static/route enumeration test |
| 10 | Docs: update plan statuses (P1-07 committed), runbook, this audit → implementation notes | `docs/` | all | — |
| 11 | Compose-stack lifecycle check (part of P1-17): place order → MAINTENANCE → finish lifecycle; new order → 503; freelance claim → 503 | manual / curl | all | manual |

Steps 1, 2 and 4 are independent of each other. Step 4 (H-1) has value on its own and is the lowest-risk first PR.

---

## 8. Test matrix

**Existing coverage [C]:** order-service **none**, delivery-service **none**. marketing-service: route-access (internal guard), public-app-config, etag-boundaries, scheduler, admin. shared: resolver/courier/version tests, service-auth, rabbitmq-bus. websocket-gateway: app-experience routing. None of these covers backend enforcement. (Counts from grep; none run in this audit.)

| # | Case | Expected | Exists? | Level |
|---|---|---|---|---|
| T1 | CUSTOMER creates order, CUSTOMER NORMAL | 201 | No | order-service unit (fake client) |
| T2 | CUSTOMER creates order, CUSTOMER MAINTENANCE (rule, blockNewWork=true) | 503 `app_unavailable` + Retry-After; no catalog/vendor call, no DB write | No | order unit |
| T3 | Same, emergency MAINTENANCE with blockNewWork=true / false | 503 / 201 | No | order unit + marketing internal |
| T4 | Same, COMING_SOON rule with blockNewWork default | 503 | No | marketing internal + order unit |
| T5 | Rule with blockNewWork=false (announcement-only maintenance) | 201 | No | marketing internal |
| T6 | MAINTENANCE on MERCHANT / COURIER / DELIVERY_OFFICE only | Order 201, claim allowed (D-F) | No | unit |
| T7 | During CUSTOMER MAINTENANCE: proposal accept/reject, resolve-cancellation, GET order(s) | 200 | No | order unit + cross-check |
| T8 | During MAINTENANCE: vendor accept / propose / status | 200 | No | order unit + cross-check |
| T9 | During MAINTENANCE: office accept, assign, office courier status → PICKED_UP → ON_THE_WAY → DELIVERED, cancel-by-manager | 200 | No | delivery unit + cross-check |
| T10 | FREE_COURIER MAINTENANCE: freelancer claims | 503 (or D-D exception) | No | delivery unit |
| T11 | FREE_COURIER MAINTENANCE: freelancer continues already-claimed delivery (status, release, cancel-by-courier) | 200 | No | delivery unit |
| T12 | FREE_COURIER MAINTENANCE: office courier operations | unaffected | No | delivery unit |
| T13 | COURIER (office) MAINTENANCE, FREE_COURIER NORMAL: freelancer claims | 201/200 (keys are independent) | No | delivery unit |
| T14 | Admin operations during any MAINTENANCE (order status, assign, App Control writes) | 200, never call the client | No | cross-check |
| T15 | `POST /orders` no token / bad token / expired | 401 | Partial (shared auth, not order-service) | order unit |
| T16 | `POST /orders` as VENDOR / COURIER / DELIVERY_MANAGER / ADMIN user token | 403 (D-A) | No | order unit |
| T17 | `POST /orders` with any service token | 403 | No | order unit |
| T18 | Body carries `customerId` / `role` / `appKey`; headers `X-App-Key: MERCHANT`, `X-App-Version: 0.0.1`, `X-Platform: android` during CUSTOMER MAINTENANCE | 503; order customer = token user | No | order unit |
| T19 | Office courier calls claim | 403 `freelance_couriers_only` (also during maintenance; check order D-D) | No | delivery unit |
| T20 | Courier sends a fake courier type in the body | ignored, DB type used | No | delivery unit |
| T21 | marketing internal: user token (any role incl. ADMIN) → 403; scope `admin`/`websocket` → 403; `order` asking FREE_COURIER → 403 (narrowing) | as stated | Guard yes (`route-access.test.ts`), endpoint no | marketing |
| T22 | Internal endpoint ignores platform/version; FORCE_UPDATE baseline + MAINTENANCE rule → blockNewWork=true | true | Resolver yes, endpoint no | marketing |
| T23 | Scheduled start at T: answer before T has `validUntil = T`; client cache expires at T; request at T+1 s is blocked | blocked at T | No | client unit (fake clock) + marketing |
| T24 | Admin activates emergency: next request after cache TTL is blocked (≤ TTL) | ≤ 5 s | No | client unit |
| T25 | marketing down / timeout, no previous answer | allowed + warn (D-B) | No | client unit |
| T26 | marketing down, last answer = blocked and still valid | blocked (D-B option b) | No | client unit |
| T27 | marketing down, last answer older than N min | allowed (D-B) | No | client unit |
| T28 | marketing returns malformed body | treated as error (D-B) | No | client unit |
| T29 | Single-flight: 50 concurrent orders → 1 marketing call | 1 | No | client unit |
| T30 | Force Update baseline set (min version above every client), no rule | orders + claims allowed; active work unaffected | Resolver yes (`blockNewWork=false`) | marketing internal + order unit |
| T31 | Cross-check: enumerate order/delivery routes and RabbitMQ/BullMQ handlers; only `POST /orders` and claim use the client | holds | No | static test |
| T32 | H-2: under FREE_COURIER block, pool delivery of a pre-block order reaches acceptance SLA | per D-D (paused / claimable / fails, documented) | No | delivery worker unit |
| T33 | D-G: dispatcher sends no "delivery open" while FREE_COURIER blocked | 0 notifications | No | delivery unit |
| T34 | Shadow mode logs "would block" and allows | allowed + log | No | unit |
| T35 | Lifecycle on compose stack: order placed in NORMAL completes fully after MAINTENANCE starts | completes | No | P1-17 manual |

---

## 9. Risks, compatibility and deployment

- **Old and current clients get a 503 they don't understand.** No shipped app handles `app_unavailable` yet (P1-10..16 pending), so customers will see a generic error on checkout during maintenance. That's acceptable (the alternative is no enforcement), but the message should be readable. [I]
- **H-1 changes behaviour for non-customer tokens.** No client app sends `POST /orders` with a non-customer token [C: only `mobile/Customer` and `web/customer` call it]. The load-test smoke flow registers a new user through `/auth/register` before ordering, presumably as CUSTOMER [I, not verified]. Any internal script ordering as admin/vendor would break [I: none found].
- **Marketing outage during maintenance** (M-2): with fail-open, new work resumes. With last-known-good, the block holds for up to N minutes. Make the outage visible either way (warn log; metrics if available).
- **Replicas:** the in-process cache is per replica, so the ≤ TTL staleness is per replica, independent of RabbitMQ (M-1). [I]
- **Clock skew:** `validUntil` is computed by marketing-service. Callers should treat it as relative (`receivedAt + (validUntil − evaluatedAt)`) so a skewed order-service clock can't stretch it. [I]
- **Deploy order:** (1) marketing-service with the internal endpoint, (2) shared rebuilt (`shared/dist`), (3) order-service and delivery-service with `MARKETING_SERVICE_URL` and enforcement in `shadow`, (4) switch to `on`. Rolling back = set `off`, no schema change. [I]
- **No schema changes are expected** for steps 1-6 and 8-9. D-D option 1 or 2 may need a timestamp in delivery-service or the availability answer (decide first). Per project rules, any schema change edits `schema.sql` directly, with no migrations.
- **Mobile rebuild:** `shared` changes (error class, locale keys) need `shared/dist` rebuilt for the services. Mobile apps consume `shared` too, but nothing they use changes. [I]
- **R-7 harness cost:** bootstrapping `node --test` in two services adds `package.json` edits (test script only, no new dependencies expected: `ts-node` is hoisted at the root).

---

## 10. Not verified

- **No tests were run.** The attempt to run the marketing-service unit suite was refused by the session's permission policy. The test counts above come from grep only.
- **Nothing was observed live.** No running stack, so no confirmation of actual HTTP status codes, of the 500 on `POST /orders` with a service token (H-1, inferred from `customer_id NOT NULL` and mysql2 behaviour), or of how order-service reacts to `DELIVERY_FAILED` from an acceptance SLA (H-2, traced from the publisher side only).
- **Replica count in production** is unknown. `docker-compose.yml` defines one of each, so the competing-consumer concern (M-1) applies only if services are scaled.
- **The role used by load-test flows** (`load-tests/tests/smoke.yml`) wasn't confirmed.
- **Mobile and web code** was only grepped for who calls `POST /orders` and claim. The gate implementations (P1-09..16) don't exist yet.
- **`mobile/*` nested repos and `mobile/Admin` / `mobile/shared-ui`** weren't inspected for alternate endpoints beyond the grep.
- **Production nginx** may differ from the repo's three configs (not checked).
- Whether a deactivated or suspended **customer** can still order within the token lifetime (L-3) wasn't exercised.

---

## 11. Decisions needed before implementation

| ID | Question | Recommendation |
|---|---|---|
| D-A | Who may `POST /orders`? | CUSTOMER user tokens only. Service tokens and every other role → 403 |
| D-B | Behaviour when availability can't be verified | **Approved 2026-12-08:** Last-Known-Good for at most 10 min from fetch, never past `nextTransitionAt`, then fail open. `cacheUntil` stays separate from `nextTransitionAt`. See implementation notes §1 |
| D-C | Caller cache TTL | ≤ 5 s, always capped at `validUntil` (the plan said 15 s) |
| D-D | Freelance claims vs existing orders (H-2) | **Approved 2026-12-08:** option 2. Claimable only if the original customer order (not `delivery.createdAt`) was created before the continuous block period began. The period start survives source changes. See implementation notes §1 |
| D-E | Does COMING_SOON / emergency with `blockNewWork` also block? | Yes: enforce on `blockNewWork`, whatever the mode |
| D-F | Backend effect of `blockNewWork` on MERCHANT / DELIVERY_OFFICE / COURIER | None (client gate only), per the approved policy |
| D-G | Freelance pool listing and "delivery open" notifications while FREE_COURIER is blocked | Suppress notifications. The pool may stay readable (client hides it) |
| D-H | Freelance / office / vendor self-registration during maintenance | Not blocked |
| D-I | Rollout switch `off/shadow/on` | Yes, start in `shadow` |
| D-J | `M-6` `POST /deliveries` | Separate ticket, outside P1-08 |
