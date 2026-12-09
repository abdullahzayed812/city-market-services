# MEM Phase 01: Architecture Foundations & App Experience Control: Execution Plan

Status: plan only. Not started. Waiting for approval.
Date: 2026-12-06. Base: `master` @ `5665718` + the pre-work auth fix (uncommitted).
Inputs: `docs/mem/marketing-experience-audit.md` (Phase 0 audit) and approved decisions D-1 … D-18.

---

## 0. Verified repository facts that shape this plan

| Fact | Evidence | Consequence |
|---|---|---|
| nginx **strips** `/api/v1/<svc>` before proxying (except media-service, which keeps `/media`) | `nginx/nginx.conf` `rewrite ^/api/v1/auth/?(.*)$ /$1` | marketing-service serves its routes at the root (`/public/...`, `/admin/...`, `/internal/...`), not under `/marketing/...` as the audit's §F tables show. Client URLs stay `/api/v1/marketing/...`. |
| api-gateway mirrors this (Express strips the mount path) | `api-gateway/src/middlewares/proxy.middleware.ts` | `router.use("/marketing", setupProxy("/marketing", url))`, no `targetPrefix`. |
| 3 nginx configs | `nginx/nginx.conf`, `nginx.ssl.conf`, `nginx.dev.conf` | All three get the new `location` and the `internal` deny. |
| `docker/mysql/init.sql` only runs on a **fresh** MySQL volume; `init-schemas.sh` runs on every `up` | `docker-compose.yml` `db-init` | `marketing_db` must be created **and granted** in `init-schemas.sh` (`CREATE DATABASE IF NOT EXISTS` + `GRANT`), not only in `init.sql`, or existing environments fail to start the service. |
| Shared `authorize()` admits **every** service token | `shared/src/node/middlewares/auth.middleware.ts:104` | Internal routes must use `requireScope(...)`. Admin routes must reject service tokens unless named. |
| Service clients and scopes are hard-coded in auth-service | `services/auth-service/src/config/env.ts` `registeredServiceClients` | Add `marketing-service-id` / scope `marketing`. |
| Access token = `{userId,email,role,sessionId}`, 15 min; `authenticate` does not check session revocation | `auth.service.ts:273`, `auth.middleware.ts` | Permissions as a JWT claim take effect at the next refresh (≤15 min). See risk R-3. |
| WebSocket handshake **requires** a JWT; rooms `user:`, `role:`, `vendor:`, `courier:`, `courier:freelance`, `office:` | `services/websocket-gateway/src/socket.ts` | Socket invalidation reaches only logged-in users. Pre-login screens rely on polling and foreground refresh. |
| Every mobile app starts with splash (2 s), then terms, then auth | e.g. `mobile/Courier/src/navigation/RootNavigator.tsx` | The gate goes after the splash. Courier key resolution needs `courierProfile` (already queried in `MainTabNavigator`). |
| Mobile apps depend on `@city-market/shared`; web apps do not | `mobile/*/package.json` | The pure resolver can live in `shared` and be reused by mobile. The web apps get a small copy, or a dependency (open question Q-6). |
| **`mobile/Admin` and `mobile/shared-ui` are not under any version control.** Customer/Vendor/Delivery/Courier each have their own nested git repo (gitignored by the root repo) | `git check-ignore`, `mobile/*/.git` | Mobile changes can't be reviewed as diffs in the root repo, and Admin + shared-ui changes have no history at all (open question Q-1). |
| iOS projects exist for all 5 apps (the audit listed this as UNKNOWN) | `mobile/*/ios` | Per-platform min versions are meaningful. Store URLs are needed for both platforms. |
| All Android builds are `versionCode 1 / versionName "1.0"` | `mobile/*/android/app/build.gradle` | FORCE_UPDATE can't be used meaningfully until a version strategy exists (pre-release gate F-4). |
| Test tooling: services use `node --test` + ts-node; MySQL integration tests are skipped unless `*_TEST_DB_HOST` is set (catalog). Mobile apps have the RN jest template. **Web apps and shared-ui have no test runner** | `services/*/package.json`, `catalog.mysql.test.ts` | Backend tests follow the existing pattern. Frontend tests need a runner decision (Q-5). |
| Ports in use: 3000 (gateway), 3001–3012 | `services/*/src/config/env.ts` | marketing-service → **3013**. |

### Audit vs. code / decisions: discrepancies and resolutions

1. **Route prefix** (above): the audit writes `/marketing/admin/*`. With nginx stripping, the service routes are `/admin/*`, and the public URL is `/api/v1/marketing/admin/*`. No behavioral conflict.
2. **ETag = `config_version`** (audit §D.A, E.1) is **insufficient**. The effective mode is computed from time at read, so a scheduled rule that starts changes the response without any write. Resolution: ETag = hash of the *resolved* payload. Redis TTL = `min(30 s, seconds to next rule edge)`. `config_version` is kept for audit/debug only.
3. **Cached FORCE_UPDATE "persists until a newer config says otherwise"** (audit §D.A) conflicts with D-3 (cached emergency/force-update needs an expiry and recovery policy). Resolution in §2.4.
4. **FORCE_UPDATE as a scheduled rule mode** (audit E.1 `app_experience_rules.mode`): a rule has no version field, so "force update" by rule is undefined. Resolution: FORCE_UPDATE is **derived only** from the baseline `min_version_<platform>` vs. the client version. Rules support `COMING_SOON`, `MAINTENANCE`, `ANNOUNCEMENT`. (Scheduled min-version raises can be added later if needed.)
5. **D-13 conflicts with the audit**: the audit recommended marketing push on by default. D-13 (approved) says **opt-in, OFF by default**. Phase 05 follows D-13. Not Phase 01, recorded here so the audit isn't followed by mistake.
6. **Unprotected `/users/count`**: the audit listed 3 open routes. There were 4. Fixed in pre-work.
7. **Admin "change user status" is broken end to end** (not in the audit): admin web/mobile → `PATCH /admin/users/:id/status` → admin-service → **user-service** `/users/:id/status`, a route that doesn't exist. They also send `ACTIVE/INACTIVE/SUSPENDED`. Separate follow-up F-5.
8. **Audit memory note "monolith" is stale**: confirmed. Root `package.json` still has a dead `dev:monolith` script.

---

## 1. Follow-up tasks deliberately NOT done in pre-work

| ID | Finding | Where | Recommended slot |
|---|---|---|---|
| F-1 | `ProposalManager.recalculateTotals` calls `CommissionCalculator.calculate(newSubtotal, tiers)` without `vendorId`/`vendorType` | `services/order-service/src/application/services/proposal.manager.ts:382` | Before or as the first step of Phase 04, with characterization tests (it changes merchant money) |
| F-2 | VENDOR can upload to shared public folders with a caller-chosen `entityId` (overwrite another store's image) | `services/media-service/src/presentation/controllers/media.controller.ts:25-45` | Standalone security fix before Phase 03 (ads reuse media-service) |
| F-3 | `sendMulticastNotification` is unchunked (>500 tokens fails), ignores preferences, keeps no log | `notification-service/.../push.provider.ts`, `notification.service.ts` | Phase 05 (campaign push), or earlier if broadcasts are used |
| F-4 | All Android `versionCode 1`; no iOS build-number strategy | `mobile/*/android/app/build.gradle`, `ios/*` | **Pre-release gate for Phase 01**: needed before FORCE_UPDATE is used in production |
| F-5 | Admin user activate/deactivate routes to a non-existent user-service endpoint; enum mismatch | `admin-service/.../UserClient.ts:17`, `user-service` routes | Small standalone fix: point admin-service at auth-service's now-protected `PATCH /users/:id/status` (accepts `ACTIVE`/`INACTIVE` after pre-work) and decide what `SUSPENDED` means |
| F-6 | websocket-gateway logs the first 8 chars of `JWT_ACCESS_SECRET` and a token prefix on every failed handshake | `services/websocket-gateway/src/socket.ts:31` | Standalone, trivial; recommended before Phase 01's socket work |
| F-7 | Deactivating a user doesn't revoke sessions; access tokens stay valid ≤15 min | `auth.service.ts` `updateUserStatus` | With P1-02 (same file, same session machinery) |
| F-8 | `POST /orders` has no role check (relies on downstream lookups) | `order-service/.../order.routes.ts:11` | With P1-08 (same route gets the availability check) |

---

## 2. Design decisions applied in this plan

### 2.1 App keys and resolution
- Keys: `CUSTOMER`, `MERCHANT`, `DELIVERY_OFFICE`, `COURIER`, `FREE_COURIER` (new `AppExperienceKey` enum in `shared`; separate from `AppType`).
- Courier app: pre-login → `COURIER`. After login, once `courierProfile` loads: `courierType === 'FREELANCE'` → `FREE_COURIER`, else `COURIER`. Until the profile loads, keep the `COURIER` result (no flash of a different gate). D-5.
- Web: customer web → `CUSTOMER`, vendor web → `MERCHANT`, delivery web → `DELIVERY_OFFICE`, each with `platform=web` (no min version for web). Admin web/mobile: never gated, never subscribe. D-2.
- Backend enforcement is keyed on the **caller's role/profile**, never on client headers (headers are spoofable and old builds don't send them): `POST /orders` by a CUSTOMER → `CUSTOMER`; a claim by a FREELANCE courier → `FREE_COURIER`.

### 2.2 Model (marketing_db)
- `app_experience_configs` (one row per key): `min_version_android`, `min_version_ios`, `latest_version_android`, `latest_version_ios`, `store_url_android`, `store_url_ios`, `emergency_mode ENUM('NONE','MAINTENANCE','COMING_SOON')`, `emergency_reason`, `emergency_block_new_work BOOL DEFAULT TRUE`, `emergency_set_by`, `emergency_set_at`, `config_version`, `updated_by`, timestamps.
- `app_experience_rules`: `mode ENUM('COMING_SOON','MAINTENANCE','ANNOUNCEMENT')`, `title_ar/en`, `body_ar/en`, `image_url`, `countdown_to`, `cta_label_ar/en`, `cta_url`, `starts_at`, `ends_at NULL`, `priority`, `allow_active_work DEFAULT TRUE`, `block_new_work DEFAULT TRUE` (D-18), `dismissible` (announcements only), `status ENUM('DRAFT','SCHEDULED','CANCELLED')`, `created_by`, `updated_by`.
- `admin_audit_log` (append-only, MEM-wide): `actor_user_id`, `actor_role`, `entity_type`, `entity_id`, `action`, `before JSON`, `after JSON`, `reason`, `ip`, `user_agent`, `correlation_id`, `created_at(3)`. Written **in the same transaction** as the change.

### 2.3 Precedence (deterministic, from the audit)
`EMERGENCY` > `FORCE_UPDATE` (client version < platform min) > `MAINTENANCE` > `COMING_SOON` > `ANNOUNCEMENT` > `NORMAL`.
Among rules of the same mode active at `now`: higher `priority`, then later `starts_at`, then `id` (total order, so the result never depends on DB row order). ANNOUNCEMENT is non-blocking and can show together with NORMAL. Unknown/missing version → FORCE_UPDATE is not applied (fail open). `block_new_work` = the winning blocking mode's flag (emergency → `emergency_block_new_work`).

### 2.4 Client cache policy (D-3, needs your OK on the numbers: Q-2)
The response carries `serverTime`, `nextTransitionAt` (next rule edge or null), and `maxStaleSeconds`.
- No network, no cache → **NORMAL** (fail open).
- No network, cache present:
  - Cached MAINTENANCE/COMING_SOON from a rule: honored until the rule's `ends_at` (if any) **or** `fetchedAt + 24 h`, whichever is first. Then NORMAL.
  - Cached EMERGENCY: honored for at most 24 h from `fetchedAt`. Then NORMAL. (Backend enforcement still blocks new work if it really is still on.)
  - Cached FORCE_UPDATE: re-evaluated **locally** against the *currently installed* version (so updating the app clears it at once). Honored for up to 7 days from `fetchedAt`. Then NORMAL.
  - ANNOUNCEMENT: shown only while inside its window.
- Every blocking screen has a **Retry** button. Any successful fetch replaces the cache. A corrupt cache is discarded (→ NORMAL).
- Refresh triggers: app start, foreground (`AppState`), every 5 min while open, socket `APP_CONFIG_CHANGED`, and any API response `503 app_unavailable`.

### 2.5 Maintenance allowlists (D-18, audit §D.A)
Overlay blocks the app **except** essential screens when `allow_active_work=true`:
- Customer: OrderDetails / ReviewProposals for non-terminal orders, plus the orders list needed to reach them.
- Courier / Free Courier: current delivery, DeliveryDetails, Deliveries list. **Jobs tab hidden** when `block_new_work`.
- Delivery office: Deliveries list/details.
- Merchant: Orders / OrderDetails for open vendor orders.
- Backend blocks only: new customer orders, new freelance claims. No state transition of an existing order/delivery is ever blocked.

### 2.6 Admin permissions (D-4)
- `AdminPermission` enum in `shared`: `APP_CONTROL`, `APP_EMERGENCY`, `MARKETING_MANAGE`, `MARKETING_APPROVE`, `COUPONS_MANAGE`, `ADS_PAYMENTS`, `ADMIN_PERMISSIONS_MANAGE`. Phase 01 enforces `APP_CONTROL`, `APP_EMERGENCY`, `ADMIN_PERMISSIONS_MANAGE`. The rest are defined now and enforced in their phases.
- auth_db: `admin_permissions (user_id, permission, granted_by, granted_at) PK(user_id, permission)` + `admin_permission_audit` (append-only).
- Access token gets `perms: string[]` (ADMIN only), added at login **and** refresh.
- New shared middleware `requirePermission(...perms)`: user token with role ADMIN and the perm → pass; **service tokens rejected**; others 403 `insufficient_permissions`.
- Existing admin-service routes keep `authorize(ADMIN)`, so current admin features are unaffected.
- Preproduction (D-1): `schema.sql` edited directly, then DB reset by you. The seed admin gets all permissions (Q-3 covers new admins).

---

## 3. Task breakdown

Legend: **Seq** = must follow its dependencies. **Par** = can run in parallel with the tasks listed.

### P1-01: Shared contracts and pure resolver
- **Objective:** one tested source of truth for keys, modes, precedence, version compare and courier key resolution.
- **Backend:** `shared/src/enums/app-experience.enum.ts` (`AppExperienceKey`, `AppExperienceMode`, `ClientPlatform`), `shared/src/enums/admin-permission.enum.ts`, `EventType.APP_CONFIG_CHANGED`, `shared/src/utils/app-experience/resolve.ts` (pure: `resolveAppExperience(config, rules, {now, platform, version})`, `compareVersions`, `resolveCourierAppKey(profile?)`, `nextTransitionAt`), header name constants (`X-App-Key`, `X-App-Version`, `X-Platform`), locale keys `app_unavailable`, `insufficient_permissions` (exists).
- **DB:** none. **Clients:** none (consumed later).
- **Deps:** none. **Par:** P1-02, P1-03 skeleton.
- **Acceptance:** precedence table and tie-breaks hold for every pair of modes. Version compare handles `1.10.0 > 1.9.9`, missing/invalid → "unknown". The resolver is pure (no Date.now inside).
- **Tests:** `shared` unit tests (add `node --test` script to shared): precedence matrix, window edges (inclusive start / exclusive end), timezone independence (UTC instants), version gating per platform, courier resolution.
- **Risks:** low. Rebuild `shared/dist` and the mobile apps' copies.

### P1-02: Admin permissions in auth-service
- **Status:** implemented 2026-12-06, committed in `dfaa841`. See `docs/mem/mem-admin-permissions.md`. F-7 not folded in (documented there).
- **Objective:** granular, backend-enforced admin permissions with an audit trail.
- **Backend:** auth `schema.sql` (+2 tables), repository, `perms` claim at login/refresh, endpoints `GET /admin/permissions/me`, `GET /admin/users/:id/permissions`, `PUT /admin/users/:id/permissions {permissions[], reason}` (`requirePermission(ADMIN_PERMISSIONS_MANAGE)`, can't remove own `ADMIN_PERMISSIONS_MANAGE` if last holder), shared `requirePermission` middleware, seed grants all to the seed admin. Revoking any permission also revokes that admin's sessions (forces a re-login, which bounds the stale-claim window to the access-token lifetime). Fold in F-7.
- **DB:** `admin_permissions`, `admin_permission_audit` (auth_db, reset).
- **Clients:** admin web Users → permissions editor (can ship with P1-14).
- **Deps:** P1-01 (enum). **Par:** P1-03.
- **Acceptance:** non-admin → 403. Admin without the perm → 403. Service token → 403 on permission-gated routes. Grant/revoke audited with actor, before/after, reason. The last permission manager can't lock everyone out.
- **Tests:** auth-service route tests in the pre-work style (fake repos), plus a JWT claim test on login and refresh.
- **Risks:** R-3 (claim staleness). Admin-service calls with a service token can't carry perms, so MEM admin endpoints are called directly by admin apps (by design).

### P1-03: marketing-service skeleton and infrastructure wiring
- **Objective:** a running, health-checked, empty service wired into every environment.
- **Backend:** `services/marketing-service/` with the standard layout (`config/env.ts` via `ConfigLoader`, `app.ts`, `server.ts`, `core/`, `application/`, `infrastructure/{database,repositories,messaging,http}`, `presentation/{routes,controllers,middlewares}`), `correlation`, `errorHandler`, `Logger`, `Database`, `rabbitMQBus`, Redis (ioredis, already in shared), `/health` (DB + Redis ping, `503` when degraded), `schema.sql` + `init-db.ts` / `reset-db.ts` / `seed-db.ts` (seed: 5 NORMAL configs), `package.json` with `test`.
- **Infra:** `docker-compose.yml` service (port 3013, `rabbitmq-service` defaults), `db-init` volume for the schema, `init-schemas.sh` (create + grant `marketing_db`, then apply), `init.sql`, `Dockerfile.seed` (add dist + seed step in `seed-runner.sh`), root `package.json` (`dev`, `dev:marketing`, `db:init/seed/reset:marketing`, add to aggregate scripts), auth `registeredServiceClients` (`marketing` scope) + `MARKETING_SERVICE_CLIENT_SECRET`, `.env.example`.
- **DB:** `marketing_db` (empty tables from §2.2).
- **Deps:** none (enum import from P1-01 can be added when it lands). **Par:** P1-01, P1-02.
- **Acceptance:** `docker compose up` on an **existing** volume starts the service healthy. `npm run dev` starts it. `db:reset:marketing` refuses to run when `NODE_ENV=production` or the host is not local unless `--force` is given. (The existing reset scripts have no such guard. D-1 says to verify the environment before any reset.)
- **Tests:** health route test, config load test.
- **Risks:** wiring spread over ~10 files. Mitigated by one checklist PR.

### P1-04: Edge routing and internal-route protection
- **Objective:** public and admin routes reachable through nginx and the gateway, internal routes never reachable from outside.
- **Infra:** api-gateway `/marketing` route + `MARKETING_SERVICE_URL`. All 3 nginx confs: `location ^~ /api/v1/marketing/internal { return 404; }` **before** `location /api/v1/marketing { ... rewrite ^/api/v1/marketing/?(.*)$ /$1 break; }`. A dedicated `limit_req` zone for `/api/v1/marketing/public/` (IP based). The gateway also blocks `/marketing/internal` (dev parity).
- **Backend:** every `/internal/*` route: `authenticate` + `requireScope("order","delivery",...)`. Belt and braces: the service refuses internal routes when `X-Forwarded-For`/`X-Real-IP` show an edge hop (optional, Q-7).
- **Deps:** P1-03. **Par:** P1-05.
- **Acceptance:** `curl https://<host>/api/v1/marketing/internal/...` → 404 (also with `//`, `%2F`, `/./`, mixed case). Public endpoint → 200. Admin endpoints → 401 without a token.
- **Tests:** nginx config test (`nginx -t` in the existing image) + a scripted curl matrix against the compose stack. Service-side scope tests.
- **Risks:** nginx location ordering mistakes. The curl matrix is the guard.

### P1-05: App Experience read path (public endpoint and cache)
- **Status:** implemented 2026-12-06, committed in `dfaa841`. API contract: `docs/mem/mem-public-app-config.md`.
- **Objective:** a fast, cacheable, correct public config endpoint.
- **Backend:** repositories. `GET /public/app-config/:appKey?platform=&version=` mounted **before** `authenticate`. Response `{appKey, configVersion, serverTime, effective:{mode, blocking, blockNewWork, allowActiveWork, content?, forceUpdate?:{minVersion, storeUrl}}, announcement?, upcoming[], nextTransitionAt, maxStaleSeconds}`. ETag = hash of the resolved payload minus `serverTime`, `If-None-Match` → 304. `Cache-Control: public, max-age=30`. Redis `mem:appcfg:{key}` holds config + active/upcoming rules (not the per-version result), TTL `min(30 s, nextTransitionAt − now)`, deleted on write. Redis down → read DB (log warn). Unknown appKey → 404. Bad platform/version → treated as unknown (fail open), never 500.
- **Deps:** P1-01, P1-03. **Par:** P1-04, P1-06.
- **Acceptance:** a rule starting at T is served by T+1 s without any write. 304 when unchanged. p95 < 20 ms from cache.
- **Tests:** route tests with fake repo + fake clock. MySQL integration (skipped without `MARKETING_TEST_DB_HOST`, as in catalog). Redis-down fallback.
- **Risks:** clock skew between hosts. Rely on NTP-synced server clocks; the resolver takes `now` once per request.

### P1-06: Admin App Control API and audit
- **Prerequisite done 2026-12-06 (committed in `dfaa841`):** cross-service permission verification (marketing-service → auth-service `POST /internal/admin-permissions/check`, live auth_db check, no cache; edge blocks for `/api/v1/auth/internal`). See `docs/mem/mem-admin-permissions.md` §10.
- **Status:** implemented 2026-12-07, committed in `7092a29`. API, validation, status model, audit and cache behaviour: `docs/mem/mem-admin-app-experience.md`. Deviations from the bullets below: no `idempotency` middleware (every write requires `expectedConfigVersion`, checked under the app's row lock, so a retry gets 409 rather than a second change; final review 2026-12-07); rule cancel is `DELETE …/rules/:id` and scheduling is `POST …/rules/:id/schedule`; the audit read is per app and per rule (`GET …/:appKey/audit`, `GET …/rules/:id/audit`) instead of a generic `GET /admin/audit`; emergency activation while one is already on → 409 (deactivate first).
- **Objective:** permission-gated, audited admin writes.
- **Backend:** `GET /admin/app-experience` (any of APP_CONTROL/APP_EMERGENCY), `PUT /admin/app-experience/:appKey` baseline (APP_CONTROL), `POST/PUT/DELETE /admin/app-experience/:appKey/rules[/:id]` (APP_CONTROL; DELETE = status CANCELLED), `POST /admin/app-experience/:appKey/emergency {mode, reason, blockNewWork}` and `DELETE …/emergency {reason}` (APP_EMERGENCY; reason ≥ 10 chars, mandatory), `GET /admin/app-experience/:appKey/preview?platform&version&at`, `GET /admin/audit?entityType&entityId`. Validation: semver, https store URLs, `ends_at > starts_at`, ar+en title/body required for blocking/announcement content, COMING_SOON countdown optional. `idempotency` middleware on writes. Audit row + `config_version++` + Redis delete + `APP_CONFIG_CHANGED` publish (after commit) on every change. ADMIN realtime (`ADMIN_DATA_CHANGED`) so other admin screens refresh.
- **DB:** uses §2.2 tables.
- **Deps:** P1-02 (`requirePermission`), P1-05. **Par:** P1-07, P1-08.
- **Acceptance:** each write produces exactly one audit row with before/after/reason/actor. Emergency without a reason → 400. APP_CONTROL alone can't set emergency. VENDOR/CUSTOMER/service token → 403.
- **Tests:** full authz matrix (role × permission × endpoint), validation, audit content, idempotent retry produces one audit row.

### P1-07: Scheduling, reconciler and socket invalidation
- **Objective:** clients learn about changes, including time-based ones, within seconds.
- **Backend:** BullMQ queue `marketing` (generalize `sla-queue.ts` into a typed `createQueue<T>` helper in shared, keeping SLA behavior identical). Delayed jobs at each rule's `starts_at`/`ends_at` (jobId `appcfg:{ruleId}:{edge}`). Reconciler every 60 s: computes each app's effective-state hash, publishes `APP_CONFIG_CHANGED {appKey, configVersion}` when it differs from the last published hash (stored in Redis). websocket-gateway: forward `APP_CONFIG_CHANGED` to `role:CUSTOMER` / `role:VENDOR` / `role:COURIER` / `role:DELIVERY_MANAGER` by app key (both COURIER and FREE_COURIER go to `role:COURIER`; the client decides). **Never to `role:ADMIN`** except as `ADMIN_DATA_CHANGED`.
- **Deps:** P1-05, P1-06. **Par:** P1-08.
- **Acceptance:** with the worker stopped, the public endpoint is still correct (time-based read). The reconciler alone publishes the edge within 60 s. With the worker running, within ~1 s. No duplicate publish for the same state.
- **Tests:** reconciler unit test with fake clock and fake bus. websocket-gateway event routing test (existing `__tests__` pattern).
- **Status:** implemented 2026-12-07, committed in `a5d0ac8`. See `docs/mem/mem-app-experience-scheduler.md`. Deviation from the sketch above: no BullMQ jobs and no Redis hash. A MySQL-backed reconciler (next-boundary timer + 30 s poll, `FOR UPDATE SKIP LOCKED`, last-announced state row) plus a transactional event outbox published on a RabbitMQ confirm channel (at least once, same event ids), so duplicates are controlled by the database and nothing committed is lost while the broker is down. App rooms are server-assigned from the token role (courier sockets get both COURIER and FREE_COURIER, as planned).

### P1-08: Backend enforcement of `block_new_work`
- **Status (2026-12-08):** P1-08.1 to P1-08.9 and the review remediation implemented and tested (unit, in-memory integration, disposable MySQL), uncommitted; not yet verified on the running stack (P1-17). Audit `docs/mem/mem-p1-08-backend-enforcement-audit.md`; implementation notes, approved decisions (D-A..D-K, schema) and the operations runbook `docs/mem/mem-p1-08-backend-enforcement.md`. Differences from the sketch below: availability comes from marketing `GET /internal/app-availability/:appKey` → `{blockNewWork, mode, source, ruleId, evaluatedAt, nextTransitionAt, blockStartedAt}` (scope `order` → CUSTOMER only, `delivery` → FREE_COURIER only); the client caches ≤ 5 s capped at `nextTransitionAt`, no RabbitMQ invalidation (audit M-1); on error it uses Last-Known-Good ≤ 10 min bounded by the next transition, then fails open (D-B); freelance claims during a FREE_COURIER block are allowed only for orders provably created before the block began (`createdAt + 1 s <= blockStartedAt`, D-D), refused when the block start is unknown (D-K); new freelance job notifications are suppressed during a FREE_COURIER block (D-G); rollout switch `APP_AVAILABILITY_ENFORCEMENT=off|shadow|on`, default and fallback `shadow` (D-I); compose sets `MARKETING_SERVICE_URL=http://marketing-service:3013` for order-service and delivery-service.
- **Objective:** a stale or modified client can't create new work during maintenance.
- **Backend:** marketing `GET /internal/app-availability/:appKey` → `{blockNewWork, mode}` (requireScope `order`,`delivery`). Shared `AppAvailabilityClient` (service token, in-process cache 15 s, invalidated on `APP_CONFIG_CHANGED` via RabbitMQ, **fail open** on error/timeout 1 s with a warn log). order-service `POST /orders`: role must be CUSTOMER (F-8), then CUSTOMER availability → `503 app_unavailable` (+`Retry-After`). delivery-service `claimDelivery`: FREELANCE courier → FREE_COURIER availability. Check before the transaction.
- **Deps:** P1-05 (+P1-07 for fast invalidation). **Par:** P1-06, P1-07.
- **Acceptance:** blocked → 503 for new orders/claims. Accept/reject proposals, vendor confirm, office accept, pickup, deliver, fail: all still succeed during MAINTENANCE (allowlist test). marketing-service down → orders still succeed.
- **Tests:** order-service has no tests today. Add focused route/service tests for the check only (fake client), not a pricing characterization. delivery-service same. A cross-check test listing every order/delivery transition route and asserting none uses the availability check.
- **Risks:** order-service test harness bootstrapping cost.

### P1-09: shared-ui App Experience module (mobile)
- **Objective:** one reusable mobile implementation.
- **Mobile:** `mobile/shared-ui/src/appExperience/`: `AppExperienceProvider` (fetch, AsyncStorage cache per §2.4, AppState + 5 min poll, `refresh()`, socket hook-in point), `useAppExperience()`, `AppExperienceGate` (renders children, or overlay: Maintenance, ComingSoon with countdown, ForceUpdate with store link via `Linking`, Announcement banner/dismiss remembered per rule id), `isAllowlisted(routeName)` helper, axios `attachAppHeaders(instance, getKey)`. All text via `AppText`. Strings passed in by each app's i18n (`t`) so shared-ui stays i18n-agnostic. RTL: `I18nManager`-aware layout, countdown digits via existing `format.ts`.
- **Deps:** P1-01 (resolver contract). Can start against a mocked endpoint. **Par:** P1-03…P1-08.
- **Acceptance:** fail-open/no-cache, cache expiry rules and FORCE_UPDATE local re-evaluation behave per §2.4. Overlay never blocks allowlisted routes when `allowActiveWork`.
- **Tests:** jest in shared-ui (needs Q-5): cache policy, provider state machine, overlay selection. Rendering in ar and en.
- **Risks:** shared-ui has no VCS (Q-1). Must rebuild `dist/` for each app.

### P1-10 … P1-13: Mobile app integration (Customer, Vendor, Delivery, Courier)
- **Objective:** each app honors App Experience Control.
- **Mobile (each):** wrap the navigator with the provider and gate after the splash, before terms. `attachAppHeaders` in `services/api/apiClient.ts`. `APP_CONFIG_CHANGED` listener in `app/SocketContext.tsx`. Response interceptor: `503 app_unavailable` → `refresh()`. Allowlist route names (§2.5). ar/en locale keys. Courier: key via `resolveCourierAppKey(courierProfile)` from the existing `['courierProfile']` query; hide Jobs when `blockNewWork` on FREE_COURIER.
- **Deps:** P1-09, P1-05 deployed (or mock). **Par:** the four apps are independent of each other.
- **Acceptance:** per app: mode switch ≤5 s with socket, ≤5 min without (immediate on foreground). Offline launch uses cache. Allowlisted screens usable in MAINTENANCE. Version below min → ForceUpdate with the right store URL per platform.
- **Tests:** jest for app-specific wiring (key resolution, allowlist names). Manual device matrix (§4).
- **Risks:** needs one native release per app. F-4 (version codes) must be done first for FORCE_UPDATE to be meaningful.

### P1-14: Admin web App Control
- **Objective:** full App Control management UI.
- **Web:** sidebar group "Marketing" → "App Control": per-app cards (effective mode now, emergency state), baseline editor, rules list/timeline with create/edit/cancel, `BilingualTextFields` (ar/en side by side, `dir` per field), `DateTimeRangePicker`, emergency dialog (mode, reason, block-new-work, typed confirmation of the app name), preview (platform/version/at), audit viewer. Permission-aware UI from `GET /admin/permissions/me` (backend still enforces). Users page: permissions editor (P1-02). Calls `/api/v1/marketing/admin/*` and `/api/v1/auth/admin/*` directly with the admin's user token. Realtime refresh via `ADMIN_DATA_CHANGED`.
- **Deps:** P1-06 (+P1-02). **Par:** P1-15, P1-16.
- **Acceptance:** every API capability reachable. Controls hidden/disabled without permission, and the backend rejects anyway. Works in ar (RTL) and en (LTR).
- **Tests:** Q-5 (no runner today). Otherwise manual checklist.

### P1-15: Admin mobile App Control
- **Mobile:** More → "App Control": per-app status, emergency on/off with reason (APP_EMERGENCY), enable/cancel a scheduled rule (APP_CONTROL). No editors (D-11). Not gated itself.
- **Deps:** P1-06. **Par:** P1-14, P1-16.
- **Risks:** `mobile/Admin` has no VCS (Q-1).

### P1-16: Web app gates (customer, vendor, delivery)
- **Web (each):** small `AppExperienceProvider` + full-page overlay with the same precedence (no FORCE_UPDATE on web; when `configVersion` changes and a new web build is deployed, offer reload). localStorage cache with the §2.4 policy. Headers via the existing axios client. Socket listener where the app already has a socket (all four have `socket.io-client`). Allowlist routes: customer order details/proposals, vendor orders, delivery deliveries.
- **Deps:** P1-05, P1-07; Q-6 (shared resolver for web). **Par:** P1-10…P1-15.

### P1-17: End-to-end verification and release checklist
- Device matrix (Android release build + iOS where available): airplane-mode launch, cache expiry, emergency on/off, scheduled start/stop with the worker stopped, force update per platform, Courier office vs. freelance, Arabic/English, RTL/LTR. Compose stack: curl matrix (P1-04), maintenance allowlist run (place order → set MAINTENANCE → complete the order's lifecycle; new order → 503). Docs: runbook "how to set/clear emergency", rollback.
- **Deps:** all. Pre-release gate: F-4 done.

### Dependency graph

```text
P1-01 ─┬─ P1-02 ───────────────┐
       ├─ P1-09 ── P1-10..13   │
P1-03 ─┼─ P1-04                │
       └─ P1-05 ─┬─ P1-06 ─────┴─ P1-14, P1-15
                 ├─ P1-07 ── P1-16
                 └─ P1-08
                              all ── P1-17
```
- Parallel lanes after P1-01/P1-03: **backend** (P1-02, P1-04 → P1-05 → P1-06/07/08), **mobile** (P1-09 → P1-10..13), **admin UI** (P1-14/15 once P1-06 lands).
- Strictly sequential: P1-05 before 06/07/08. P1-02 before P1-06. P1-09 before the app integrations. F-4 before any production FORCE_UPDATE.
- Rough effort: backend ~7–8 dev-days, mobile ~5–6, admin/web UI ~4–5, E2E ~2 (consistent with the audit's 2–2.5 weeks).

---

## 4. Test strategy summary (maps to the requested list)

| Requirement | Where tested |
|---|---|
| Public config access | P1-05 route tests, P1-04 curl matrix |
| Authenticated admin changes, permission enforcement | P1-02, P1-06 authz matrix |
| Emergency override | P1-06 (reason, permission), P1-01 precedence, P1-17 device |
| Scheduled rules | P1-05 fake-clock, P1-07 reconciler with worker stopped |
| Mode precedence, version gating | P1-01 unit matrix |
| Fail open without cache, cached behavior and expiry | P1-09 jest, P1-16, P1-17 airplane mode |
| Maintenance behavior, existing-work allowlists, backend rejection | P1-08 tests + transition cross-check, P1-10..13, P1-17 lifecycle run |
| Socket invalidation | P1-07 gateway test, P1-17 device |
| Courier/Free Courier resolution | P1-01 unit, P1-13 jest, P1-17 |
| Web and mobile integration | P1-10..16, P1-17 |
| Arabic/English, RTL/LTR | P1-09 render tests, P1-14/16 manual, P1-17 |

---

## 5. Risks

| ID | Risk | Mitigation |
|---|---|---|
| R-1 | Lockout from a bad config | Admin apps excluded; preview endpoint; typed confirmation; fail-open; cache expiry caps; Retry button |
| R-2 | Stranded active orders in maintenance | Allowlists + backend never blocks transitions + cross-check test |
| R-3 | Revoked permission still in a live access token (≤15 min) | Session revocation on revoke; short access TTL; audit shows every use |
| R-4 | Wiring mistakes across gateway/nginx×3/compose/init scripts | One infra PR with checklist + curl matrix + fresh and existing volume test |
| R-5 | Native release needed for each of 4 apps; version codes are all 1 | F-4 first; ship the gate in the first release |
| R-6 | No VCS for Admin mobile and shared-ui | Q-1 |
| R-7 | order-service/delivery-service have no test harness | P1-08 adds a minimal harness for the check only |
| R-8 | marketing-service outage | Fail-open everywhere; public endpoint served from Redis; order/claim checks fail open |

---

## 6. Open questions (need your approval)

- **Q-1 (VCS for mobile):** `mobile/Admin` and `mobile/shared-ui` have no version control; the other four apps have nested repos ignored by the root. Should I `git init` Admin and shared-ui (local only) before touching them, or are they tracked somewhere else?
- **Q-2 (cache numbers, D-3):** OK with: cached MAINTENANCE/COMING_SOON/EMERGENCY honored offline ≤24 h (or until the rule's `ends_at`); cached FORCE_UPDATE ≤7 days and re-evaluated against the installed version; poll every 5 min; HTTP max-age 30 s?
- **Q-3 (new admins):** newly created ADMIN accounts get **no** MEM permissions by default (granted explicitly by a holder of `ADMIN_PERMISSIONS_MANAGE`), and the seed admin gets all. OK?
- **Q-4 (FORCE_UPDATE by schedule):** OK to derive FORCE_UPDATE only from the baseline min versions (no scheduled force-update rules in v1)?
- **Q-5 (frontend test runner):** web apps and shared-ui have no test runner. Add `vitest` (web) and `jest` (shared-ui, already used by the RN apps) as dev dependencies, or keep frontend verification manual in Phase 01?
- **Q-6 (resolver reuse on web):** web apps don't depend on `@city-market/shared`. Add it as a dependency (as the mobile apps do), or keep a small duplicated client-side resolver (the server already resolves; the web client only needs the cache policy)?
- **Q-7 (optional):** also reject `/internal/*` in the service when the request carries edge-proxy headers (defense in depth beyond the nginx deny), or rely on nginx + `requireScope`?

---

## 7. Recommended first task

**P1-01 (shared contracts and pure resolver)** together with **P1-03 (marketing-service skeleton and wiring)** as two small PRs. They are independent, unblock every other lane, and change no existing behavior. If you want a single first task: **P1-01**.
