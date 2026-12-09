# MEM P1-08: Backend Enforcement: Implementation Notes

Audit: `docs/mem/mem-p1-08-backend-enforcement-audit.md` (findings C-1, H-1, H-2, M-1…M-6, decisions D-A…D-J).
P1-08 is built in small stages. This file records the approved decisions and what each stage delivered.

| Stage | Scope | Status |
|---|---|---|
| P1-08.1 | Shared `AppUnavailableError` contract (503 `app_unavailable`, optional `Retry-After`, ar/en text) | Done 2026-12-08, uncommitted (§2) |
| P1-08.2 | Marketing `GET /internal/app-availability/:appKey` + block-period tracking (2 columns on `app_experience_effective_state`) | Done 2026-12-08, uncommitted; local `marketing_db` reset (authorized) (§3) |
| P1-08.3 | Shared `AppAvailabilityClient` (5 s cache capped at the next transition, LKG ≤ 10 min, fail open, single-flight, rollout switch, default `shadow`) | Done 2026-12-08, uncommitted (§4) |
| P1-08.4 | order-service test harness + `POST /` CUSTOMER-only (audit H-1, plan F-8) | Done 2026-12-08, uncommitted (§5) |
| P1-08.5 | order-service: CUSTOMER availability first in `createOrder` | Done 2026-12-08, uncommitted (§5) |
| P1-08.6 | delivery-service test harness + freelance claim gate (D-D, D-K; conservative whole-second comparison) | Done 2026-12-08, uncommitted (§6) |
| P1-08.7 | New freelance job notification suppression (D-G); SLA interaction (audit step 7) | D-G done 2026-12-08, uncommitted (§7). SLA unchanged per D-K; handling in §3.7 |
| P1-08.8 | Cross-check: only the gated paths ask availability (audit T31); rollout / existing-work regression | Done 2026-12-08 (§7, §9) |
| P1-08.9 | Documentation: plan statuses, audit → notes, runbook, compose env | Done 2026-12-08 (§8) |
| Remediation | D-G, D-I default `shadow`, compose `MARKETING_SERVICE_URL`, conservative timestamps, `blockStartedAt` review | Done 2026-12-08, uncommitted (§9) |
| P1-17 | Compose-stack lifecycle check (audit step 11) | Not started: needs the stack rebuilt, which these stages don't do |

---

## 1. Approved decisions (2026-12-08)

### D-B: Behaviour during a marketing-service outage (Last-Known-Good, then fail open)
- On a failed or timed-out availability check, the caller may use the **last successful answer** (Last-Known-Good, LKG).
- An LKG answer may be used for **at most 10 minutes from the time it was fetched**.
- **The next policy transition always wins.** An LKG answer stops being valid at its `nextTransitionAt`, even if fewer than 10 minutes have passed. A cached block must never be kept past its scheduled end, and a cached "allowed" must never be kept past a scheduled start. The 10-minute limit doesn't extend anything.
- An LKG answer that is no longer valid (transition reached, or 10 minutes elapsed), or no LKG at all → **fail open** (allow, with a warning log).
- Two separate deadlines, never merged:
  - `cacheUntil`: the short refresh deadline of the normal cache (the audit recommends ≤ 5 s, D-C, still to confirm). After it the caller must try to re-fetch. Being past `cacheUntil` alone never invalidates an answer for LKG use.
  - `nextTransitionAt`: when the policy itself changes (rule start/end). It bounds every use of the answer, both cache and LKG.
- So an LKG answer is usable while `now < min(fetchedAt + 10 min, nextTransitionAt)`.
- This supersedes the plan's "fail open on error" (plan P1-08 sketch, R-8) and the audit's M-2 options.

### D-D: Freelance claims during a FREE_COURIER block (existing orders only)
- While FREE_COURIER `blockNewWork` is on, a freelance courier may claim a delivery **only if its original customer order was created before the current continuous block period began**.
- Deliveries of orders created **during** the block can't be claimed.
- **Never use `delivery.createdAt` as a stand-in for the order's creation time.** A delivery is created later than its order (at ORDER_READY), and is re-pooled on release or SLA expiry. The implementation must get the **original customer order's creation timestamp** reliably (from order-service data, not from the client).
- **The start of a continuous block period is preserved when the blocking source changes.** For example, scheduled MAINTENANCE turning into an EMERGENCY, or one maintenance rule handing over to another, without any unblocked interval in between, keeps the original start. Only an actual unblocked interval ends a period.
- This resolves audit H-2 (option 2). Block start: §3.3. Order timestamp and the comparison: §6.
- **Conservative comparison (approved 2026-12-08):** `orders.created_at` has whole-second precision, `blockStartedAt` millisecond precision. A claim is allowed only when the order is provably older: `orderCreatedAtMs + 1000 <= blockStartedAtMs`. An order in the same stored second as the block start is **ambiguous → refused** (`order_created_at_ambiguous`).

### D-K: Unknown block start (approved 2026-12-08)
- When `blockNewWork === true` and `blockStartedAt === null` (the start is unknown), a FREE_COURIER claim is **rejected**.
- Never substitute deployment time, `evaluatedAt`, a rule's original start, or any invented instant.
- The condition must be visible: marketing-service logs `block_start_unknown` / `app_availability_block_start_unknown` (warn). The project has no metrics library; the log lines are the signal.
- A rejected pre-block claim must not silently cancel an order by SLA timeout: see §3.7 for the interaction and the operational handling. SLA behaviour is not changed without a separate approval.

### Schema change approved (2026-12-08)
`block_new_work` and `block_started_at_ms` on `app_experience_effective_state` (§3). The local `marketing_db` reset was authorized for this; other databases were not touched.

### Other audit decisions, as applied (audit §11)
| ID | Applied | Basis |
|---|---|---|
| D-A | `POST /` CUSTOMER user tokens only; service tokens and other roles 403 | Phase 01 plan F-8 ("role must be CUSTOMER"), audit recommendation |
| D-C | Caller cache 5 s, always capped at `nextTransitionAt` | Audit recommendation (plan's 15 s + RabbitMQ invalidation superseded by audit M-1) |
| D-E | Enforce on `blockNewWork`, whatever the mode (COMING_SOON / emergency included) | P1-08.2 instruction ("effective `blockNewWork`, not mode names") |
| D-F | No backend effect for MERCHANT / DELIVERY_OFFICE / COURIER | Approved policy (new orders + freelance claims only) |
| D-G | During an effective FREE_COURIER block, no "new freelance job" announcement (`DELIVERY_OPEN_TO_FREELANCE`: push + realtime pool signal) is published. Pool stays readable; assigned-work, status, claim and returned-to-pool events untouched (§7) | Approved 2026-12-08 |
| D-H | Registration not blocked | Nothing changed |
| D-I | `APP_AVAILABILITY_ENFORCEMENT=off\|shadow\|on`, **default `shadow`**; missing/invalid → `shadow` (never `on`); missing/invalid `MARKETING_SERVICE_URL` → checks disabled (§4, §8) | Approved 2026-12-08 |
| D-J | `POST /deliveries` untouched | Out of P1-08 |

---

## 2. P1-08.1: Shared App Unavailable error contract

### What was added
- `shared/src/utils/errors.ts`
  - `AppUnavailableError extends AppError`: `statusCode 503`, `message` = stable code `"app_unavailable"` (`AppUnavailableError.CODE`), optional `retryAfterSeconds`. Constructor: `new AppUnavailableError({ retryAfterSeconds? })`. No default delay.
  - `normalizeRetryAfterSeconds(value)`: a finite number ≥ 0 → integer seconds (fractions round up, clamped to `MAX_RETRY_AFTER_SECONDS` = 86400). Anything else (negative, NaN, ±Infinity, strings, null) → `undefined`, meaning no header and no exception.
  - It restores its own prototype after `super()`, because `AppError`'s constructor pins instances to `AppError.prototype`. So `instanceof AppUnavailableError` works and `instanceof AppError` still holds. `AppError` itself is unchanged.
- `shared/src/node/middlewares/error-handler.middleware.ts`: for an `AppUnavailableError` with `retryAfterSeconds` set, it sends `Retry-After: <seconds>`. Everything else behaves as before.
- `shared/src/locales/en.json`, `ar.json`: key `app_unavailable`.
- Exported through the existing barrels. `@city-market/shared` exports `AppUnavailableError`, `normalizeRetryAfterSeconds` and `MAX_RETRY_AFTER_SECONDS` via `utils/index.ts` → `errors.ts`. `errorHandler` stays under `@city-market/shared/node`.

### Wire shape (the existing `ApiResponse.error` convention: `message` carries the stable key, clients translate it)
```http
HTTP/1.1 503 Service Unavailable
Retry-After: 45
Content-Type: application/json

{"success":false,"message":"app_unavailable"}
```
Without a delay, the response is the same minus the `Retry-After` line.

### Text
| Key | en | ar |
|---|---|---|
| `app_unavailable` | New orders and requests are paused right now. Anything already in progress isn't affected. Please try again later. | الطلبات الجديدة متوقفة مؤقتاً الآن. ما هو قيد التنفيذ لن يتأثر. يرجى المحاولة لاحقاً. |

The wording is mode-neutral on purpose, because the error also covers emergencies and COMING_SOON with block-new-work, and is shown to customers and couriers alike.

### Tests
`shared/src/node/middlewares/__tests__/app-unavailable-error.test.ts` (in the existing shared `npm test` glob) covers:
- status, code and `instanceof`
- valid, fractional, clamped and invalid delays
- ar/en text present and distinct
- handler with and without `Retry-After`, and with an invalid delay
- unchanged behaviour for `ValidationError`, `ForbiddenError`, a plain 503 `AppError`, and non-AppError 500

### Notes for later stages
- Services consume `@city-market/shared` from `shared/dist`. `dist` was rebuilt locally during P1-08.3 (gitignored); a deployment builds it in the image.
- marketing-service's public router still adds its own `Retry-After: 30` to its 503s (`app_config_unavailable`). Unrelated to this error, and unchanged.
- Thrown by `AppAvailabilityClient` (P1-08.3) for blocked new orders (P1-08.5) and refused freelance claims (P1-08.6).

---

## 3. P1-08.2: Internal availability endpoint and block-period tracking

The first attempt stopped before code because a reliable `blockStartedAt` needed persisted state (the gap analysis is kept in §3.8). With the schema change approved, it is implemented as proposed.

### 3.1 Endpoint
`GET /internal/app-availability/:appKey` on marketing-service's `/internal` router (never routed by nginx: `/internal` is refused at the edge, unchanged).

| Check | Result |
|---|---|
| No / malformed / forged / expired token | 401 `unauthorized` (shared `authenticate`) |
| User token, any role incl. ADMIN | 403 `insufficient_permissions` (router guard `requireServiceScope("order","delivery")`, unchanged) |
| Service token with another scope | 403 |
| `appKey` not one of the five keys (exact, case-sensitive) | 404 `unknown_app_key` |
| Scope `order` → only `CUSTOMER`; scope `delivery` → only `FREE_COURIER` (`AVAILABILITY_KEY_BY_SCOPE`) | any other pairing 403 |
| Database read fails / config row missing | 503 `app_config_unavailable` (the caller applies D-B) |

Query parameters are ignored: resolution never uses a platform or version, so a force-update baseline can't hide a block (and never blocks by itself). `Cache-Control: no-store`.

```json
{ "success": true, "data": {
  "appKey": "FREE_COURIER", "blockNewWork": true, "mode": "MAINTENANCE", "source": "RULE",
  "ruleId": "6f1c…", "evaluatedAt": "2030-03-01T12:30:00.000Z",
  "nextTransitionAt": "2030-03-01T13:00:00.000Z", "blockStartedAt": "2030-03-01T12:10:00.000Z" } }
```
Normal: `"blockNewWork": false, "mode": "NORMAL", "source": "DEFAULT", "ruleId": null, "nextTransitionAt": null, "blockStartedAt": null`.
Exactly these eight fields: no content, reason, actor, version or announcement data.

- `blockNewWork`, `mode`, `source`, `ruleId` come from the shared resolver (`resolveAppExperience(config, rules, { now })`), evaluated **live** on the raw rows, never from the stored row.
- `nextTransitionAt`: the next rule edge (from the resolver's own `nextTransitionAt`) at which any of `blockNewWork`, `mode`, `source`, `ruleId` actually changes; edges that change none of them (announcements, a lower-priority rule under the winner) are skipped. `null` when nothing scheduled changes the answer (e.g. only an emergency applies). It is a policy transition, not a cache deadline; there is no `cacheUntil` in this contract (that belongs to the caller, D-B/D-C). An admin write can change the answer at any time.
- `blockStartedAt`: §3.3. `null` whenever `blockNewWork` is false; also `null` while blocked since an unknown instant (D-K).

### 3.2 Reads are one consistent snapshot
`AppAvailabilityRepository.read` reads the config row, the effective-state row and the live rules in one `REPEATABLE READ`, `READ ONLY` transaction `WITH CONSISTENT SNAPSHOT`, with plain SELECTs (no locks: it never waits for an admin write or the scheduler; tested on MySQL while a writer holds both rows). No Redis on this path.

### 3.3 How `block_started_at_ms` is maintained
`blockNewWork(t)` (versionless resolver) can change only at an admin write (inputs change) or at a rule edge (time). Every admin write already records the effective state in its own transaction (P1-07), so **the stored row plus the current inputs describe the whole history since the row's `evaluated_at_ms`**. Advancing the state from the row to an instant walks the rule edges in between, in order (`block-period.ts`):
- at each edge (and at the target instant), `blocked` and previously unblocked → start = **that edge** (exact, however late the scheduler or request runs);
- blocked and previously blocked → **keep** the start (any change of source, mode or rule, e.g. MAINTENANCE → EMERGENCY, rule → rule handover);
- not blocked → clear.

Writers (all under the app's config row lock, P1-07):
- **Admin writes** (`mutate`): before changing anything, the state is advanced to the write's instant with the **old** inputs (`carryBlockState`); after the change the write's own effect is applied at that same instant. So an edit, cancel, emergency activation or deactivation starts or ends the period exactly at the write, and history before the write is never rewritten by it (an edited `startsAt` can't move a block that already ran).
- **Scheduler** (`reconcileApp`): advances from the row with the current inputs (edges missed while it was late or down are processed at their own instants).
- The row is rewritten when either block field changes (added to P1-07's "stale" check); no new events.
- The endpoint performs the same advance read-only, so its answer never depends on scheduler lag.

The rules needed for a walk are the live rules at `min(row.evaluated_at_ms, now)` (the existing live-rules query; bounded because the row is rewritten by every admin write).

### 3.4 Unknown start (D-K)
`blockStartedAt` stays `null` while blocked when there is no usable history:
- no state row yet, or a row written before the columns existed (`block_new_work IS NULL`), and the app is blocked;
- an admin write on an app with no row whose inputs were already blocking just before the write (if they were not, the start is the write's instant: exact);
- the config's `config_version` differs from the row's (a change made outside the admin API): logged `block_tracking_history_unknown`.

It stays unknown for as long as the block continues (through any source change) and becomes exact again only after a genuine unblocked instant. `block_start_unknown` (scheduler/admin, once on entering) and `app_availability_block_start_unknown` (each endpoint answer) are warn logs.

**Recovery procedure:** an unknown start resolves itself when the block ends. To resolve it sooner, an admin ends the block (cancel the rule / deactivate the emergency) and starts it again; the new period's start is exact. Note the consequence under D-D: orders created during the earlier (unknown) block become claimable once the new period has started, because they predate it. Do this only when that is acceptable; otherwise leave the block running and use offices (§3.7).

### 3.5 Schema
`app_experience_effective_state` (canonical `schema.sql`):
```sql
block_new_work BOOLEAN NULL DEFAULT NULL,       -- NULL = tracking not initialized (no history)
block_started_at_ms BIGINT NULL DEFAULT NULL,   -- NULL when not blocked, or start unknown
CONSTRAINT chk_app_state_block_start CHECK (block_started_at_ms IS NULL OR block_new_work = TRUE)
```

### 3.6 Migration path and deployment
- **The project has no migration mechanism** (`schema.sql` is applied with `CREATE TABLE IF NOT EXISTS`, which never adds a column to an existing table; project rule: no migration framework). Per the approval, none was invented.
- **This environment:** the local `marketing_db` was reset with the project's guarded script and re-seeded (authorized, marketing only, 2026-12-08). Before: 5 baseline config rows (all NORMAL, version 1), 0 rules, 0 audit rows, and only the 3 pre-P1-07 tables. After: 5 tables, both columns present (`tinyint(1)` / `bigint`, nullable, default NULL), the CHECK present, 5 seed rows. No other database, the `mysql_data` volume and no container were touched.
  ```sh
  # from services/marketing-service, with DB_USER/DB_PASSWORD from the root .env
  DB_HOST=127.0.0.1 DB_PORT=3317 DB_NAME=marketing_db npx ts-node --transpile-only src/infrastructure/database/reset-db.ts --confirm=marketing_db
  DB_HOST=127.0.0.1 DB_PORT=3317 DB_NAME=marketing_db npx ts-node --transpile-only src/infrastructure/database/seed-db.ts
  ```
- **An existing installation that must keep its data** (staging/production): apply this forward-only, additive statement once, manually, before deploying the new marketing-service image. It only adds nullable columns and a constraint that every existing row satisfies; existing rows are preserved and read as "not tracked yet" (§3.4). Running it twice is refused as a whole (MySQL 3822/1060) and changes nothing. Tested on a disposable MySQL 8.0 against the P1-07 table shape with rows (`availability.mysql.test.ts`).
  ```sql
  ALTER TABLE app_experience_effective_state
    ADD COLUMN block_new_work BOOLEAN NULL DEFAULT NULL,
    ADD COLUMN block_started_at_ms BIGINT NULL DEFAULT NULL,
    ADD CONSTRAINT chk_app_state_block_start CHECK (block_started_at_ms IS NULL OR block_new_work = TRUE);
  ```
  Order: back up `marketing_db` → run the ALTER (or let db-init create the table on a database that has no P1-07 tables yet) → deploy marketing-service. Don't run old and new marketing-service versions side by side: the old code rewrites the row without the block columns. With a single replica (compose) a normal restart is enough.
- **The running container still has the old image** (not rebuilt, per the boundaries). Its writes leave the new columns NULL, which the new code treats as "no history" (never a guessed start).

### 3.7 SLA interaction (D-K, D-D) — inspected, not changed
- A delivery waits in `PENDING` for an office to accept or (after the office-priority window, `freelance_open`) a freelancer to claim. `delivery_acceptance` expiry (`DeliverySlaWorker.handleAcceptanceExpired`) sets it `FAILED` and publishes `DELIVERY_FAILED`; order-service then reverts/cancels the customer order.
- A FREE_COURIER block does **not** block delivery offices (only the FREE_COURIER key, D-F), so offices can still accept such deliveries; only the freelance path is closed.
- So a refused pre-block claim (D-K unknown start, or an order timestamp that can't be verified) can let the acceptance SLA fail an order **only when no office accepts it in time**.
- Operational handling until an SLA change is approved: watch the `block_start_unknown` warnings and the SLA `delivery_acceptance expired` warnings during FREE_COURIER blocks; have delivery offices take PENDING deliveries; keep FREE_COURIER blocks short, or run the recovery procedure (§3.4) when an unknown start is acceptable to reset. An SLA pause/extension for pool deliveries during a block is the audit's step 7 option 1, not approved.
- With D-G on, freelancers are not pushed about **any** pool delivery during a FREE_COURIER block, including pre-block ones they could still claim (they see them by opening the pool). This makes office acceptance during a block more important; watch the same SLA warnings.

### 3.8 Why persisted state was needed (gap analysis kept from the first attempt)
Active rules can be edited (window, `block_new_work`) and cancelled in place; a cancel time is only in `updated_at`; ended emergencies leave no trace (`emergency_set_at` is cleared); the P1-07 row had no block flag and its `changed_at_ms` resets on any visible change; audit-log JSON summaries are not a contract. Four concrete cases (maintenance → emergency → cancel; emergency → rule handover; `false → true` edit; a non-blocking emergency hiding a blocking rule) produced starts that were too late or too early. Each is now a test (§3.9).

### 3.9 Tests
- `src/__tests__/app-availability.test.ts` (in-memory repositories with real transaction semantics, real Express app, real admin API, real scheduler, fake clock): 44 tests. Policy: normal; maintenance blocking / non-blocking; emergency blocking / non-blocking; coming soon; force-update baseline neither hides a block nor blocks; scheduled start/end at their exact instants with no write or scheduler run; `nextTransitionAt` (skips announcement and hidden edges); `null` with no transition / under an emergency; DB failure → 503. Block periods: continuous; source changes keep the start (maintenance → emergency → cancel → rule; emergency → rule handover); real gap → new start; late scheduler (edges at their own instants, ended block cleared); admin edit after missed edges doesn't rewrite history; `blockNewWork` edit false → true / true → false; cancel; emergency on/off; non-blocking emergency hiding a rule; keys independent. D-K: first record while blocked → null and kept through a source change; recovery after a real end; admin write with no row (blocked before → null, unblocked before → exact); pre-column row; config changed outside the API. Access: order → CUSTOMER only; delivery → FREE_COURIER only; exact mapping; other scopes (incl. `__proto__`, `constructor`); user tokens incl. ADMIN; missing/malformed/forged/expired; unknown/lowercase keys → 404; other methods/paths → internal 404; no public-config fields leak.
- `src/__tests__/availability.mysql.test.ts` (disposable MySQL): column types/nullability; CHECK refuses a start without a block; `recordEffectiveState` round trip with a late scheduler (start = the rule edge); endpoint service on real rows; read takes no locks; additive ALTER on the P1-07 table shape preserves rows, new columns NULL, repeat refused without change, canonical schema still a no-op.
- Remediation review (+5 in memory, +2 on MySQL; §9): scheduler down across several blocks, gaps and handovers in one catch-up; non-ending admin edits during a block (extend, content/priority, edit under an emergency) keep the start; a blocking emergency hiding a rule that ends under it; reads never write (state, audit, outbox, commits; also with an unknown start); concurrent admin writes vs scheduler runs incl. a lagging replica; on MySQL: reads leave the row unchanged, 8 concurrent scheduler transactions with out-of-order clocks agree on one start.
- Regression: whole marketing unit suite 305/305; all MySQL suites on a disposable MySQL 8.0 (tmpfs, no volume) 35 passed, 2 skipped (they need Redis; unrelated), 0 failed.

---

## 4. P1-08.3: `AppAvailabilityClient` (`shared/src/node/app-availability-client.ts`)
Exported from `@city-market/shared/node` (backend only). One instance per (service, app key); the key is fixed by the calling service, never taken from a request.
- `check()` never throws: `{ blockNewWork, blockStartedAt, nextTransitionAt, origin: fresh|cache|lkg|fail_open|off }`.
- **Cache (D-C):** an answer is reused for ≤ `cacheTtlMs` (5 s) and never at or past its `nextTransitionAt`, so a scheduled start/end applies on time. This `cacheUntil` is the refresh deadline only.
- **Outage (D-B):** timeout (1 s, token included), network error, non-200 or a malformed body → use the last good answer while `now − fetchedAt < 10 min` AND `now < nextTransitionAt`; otherwise fail open (`blockNewWork:false`). Both cases log a warning with the age. Past `cacheUntil` alone never disqualifies an LKG answer.
- **Single-flight:** concurrent checks share one request. **401:** the token is invalidated and the call retried once.
- **Failure backoff (added in P1-17, §10.3):** after a failed refresh the client sends no request to marketing-service for `failureBackoffMs` (5 s). During that window it applies the outage rule above (LKG, or fail open) and logs `reason: "… (retry after backoff)"`. Decisions are unchanged; only the request rate during an outage is.
- **Clock skew:** `nextTransitionAt` is converted to the local clock relative to `evaluatedAt`. `blockStartedAt` stays marketing-service's absolute instant (it is compared with order-service's absolute `createdAt`).
- **Strict parsing:** wrong `appKey`, non-boolean flag, non-ISO instants, a start without a block, a start after `evaluatedAt`, or a transition not after `evaluatedAt` → treated as an error.
- `assertNewWorkAllowed()`: `on` → throws `AppUnavailableError` with `Retry-After` = seconds to `nextTransitionAt` (omitted when unknown); `shadow` → logs "would refuse", allows; `off` → doesn't ask.
- **Rollout (D-I):** `off` → `check()` never calls marketing-service (no evaluation, no shadow log); `shadow` (**default**) → evaluates and logs, never refuses or suppresses; `on` → enforces. `parseAvailabilityEnforcement` maps anything other than `off`/`shadow`/`on` (any case) to `shadow`.
- **Settings:** `createAppAvailabilityClient({url, enforcement}, …)` (used by both services) validates via `resolveAvailabilitySettings`: URL must be absolute http(s) without credentials, query or fragment; missing/invalid URL → client `off` + startup warning ("checks are DISABLED"); missing/invalid mode → `shadow` + warning. Warnings never echo the URL. One `enforcement=<mode>` info line at startup.
- Tests: `shared/src/node/__tests__/app-availability-client.test.ts`, 26 (failure backoff ×2 added in P1-17; cache 5 s, capped at a transition, skew, single-flight, per-app-key cache, fail open, connection failure and 5xx, LKG within 10 min, LKG > 10 min, LKG with no transition, transition beats 10 min for a block and for an "allowed", timeout, 9 malformed bodies, 401 retry, Retry-After, D-K null passthrough, rollout parsing incl. invalid → shadow, default shadow, off never asks, settings validation, no token in logs, contract fields).

## 5. P1-08.4 / P1-08.5: order-service
- `presentation/middlewares/customer-access.ts` `requireCustomerUser` on `POST /` only: no token 401; service tokens (any scope) and VENDOR / DELIVERY / DELIVERY_OFFICE / ADMIN 403 `insufficient_permissions`. Other routes unchanged (their existing shared `authorize` still answers 401 for a wrong role: pre-existing, not changed).
- `OrderService.createOrder` calls `availability.assertNewWorkAllowed()` **first**, before the penalty check, catalog/vendor reads and the transaction. No other operation asks (proposals, cancellation resolution, vendor actions, delivery events, SLA workers).
- Wiring: `app.ts` calls `createAppAvailabilityClient` (CUSTOMER, `orderServiceAuthenticator`, scope `order`). Config: `MARKETING_SERVICE_URL`, `APP_AVAILABILITY_ENFORCEMENT`; **no defaults** in `config/env.ts` (§4 Settings).
- Harness: `npm test` (`node --test` + ts-node, no new dependencies). Tests: `order-routes-access.test.ts` (6), `order-availability.test.ts` (6: NORMAL proceeds; blocked → 503 before any other call with Retry-After; fail open; shadow/off; other operations never ask; end-to-end 503 wire shape), `availability-rollout.test.ts` (7: on refuses; shadow logs and creates; off never asks; missing mode → shadow; invalid modes → shadow; missing/invalid/credentialed URL → disabled even with `on`, no secret in warnings; env schema has no defaults), `availability-cross-check.test.ts` (3).

## 6. P1-08.6: delivery-service freelance claim gate
`application/services/freelance-claim-gate.ts`, called in `claimDelivery` after `requireCourier` and **before** the claim transaction:
1. key = `resolveCourierAppKey(courier row)`; not FREE_COURIER → no check (office couriers untouched).
2. `off` → no check. Not blocked → allowed.
3. Blocked: start unknown (`blockStartedAt` null) → **refused** (D-K, reason `block_start_unknown`); else the **original customer order's** `createdAt` from order-service (`GET /customer-orders/:id` with the delivery service token, 2 s timeout; never `delivery.createdAt`), compared conservatively (`compareOrderToBlock`):
   - `createdAt + 1000 <= blockStartedAt` → allowed (provably before: `orders.created_at` is `TIMESTAMP DEFAULT CURRENT_TIMESTAMP`, so the real instant is in `[stored, stored + 1 s)`);
   - `createdAt < blockStartedAt < createdAt + 1000` → refused `order_created_at_ambiguous` (structured warn: `customerOrderId`, `orderCreatedAt`, `blockStartedAt`, `precisionMs`; no personal data);
   - `createdAt >= blockStartedAt` → refused `order_created_during_block`;
   - missing / malformed / zone-less / unreadable → refused `order_created_at_unavailable`. `parseOrderCreatedAt` accepts ISO 8601 with `Z` or `±hh:mm` only, so a zone-less string is never read as local time.
4. Refusal = 503 `app_unavailable` (+ `Retry-After` when a transition is scheduled); `shadow` logs and allows.
- Wiring: `app.ts` creates one FREE_COURIER client (`createAppAvailabilityClient`, `deliveryServiceAuthenticator`, scope `delivery`), shared by the claim gate and the dispatcher (D-G). Same two env settings as order-service.
- The existing claim transaction (row lock, status check) is unchanged; the gate only refuses earlier, so two concurrent claims still can't both succeed.
- Tests: `freelance-claim-gate.test.ts` (11: not blocked; pre-block order allowed; at/after refused; order time decides, not delivery time, incl. a re-pooled delivery; D-K refused without asking order-service; order time missing / order-service down refused; office courier never checked; fail open; shadow/off; claimDelivery refuses before its transaction; allowed reaches the transaction), `claim-timestamps.test.ts` (11: boundaries definitely-older / previous second / same second / exact boundary / newer; ISO with Z and offsets; missing, malformed, zone-less, numeric → null; ambiguous refused with a structured reason and only the expected fields; newer refused; missing / NaN / Infinity / order-service down refused; unknown start refused without asking order-service; shadow logs the ambiguous reason and allows), `availability-cross-check.test.ts` (3).

## 7. P1-08.7 / P1-08.8
### D-G: new freelance job notifications
- **Every path:** `FreelanceDispatcher.notifyDeliveryOpen` is the only producer of `DELIVERY_OPEN_TO_FREELANCE`. Its callers: delivery creation with no office window (`DeliveryService` after ORDER_READY), office-priority window over (`DeliverySlaWorker.handleFreelanceOpen`), courier release of a freelance delivery (`DeliveryService`), office assignment SLA / freelancer pickup SLA re-pool (`DeliverySlaWorker.notifyFreelancers`). Consumers: notification-service (push `DELIVERY_POOL` to the listed freelancers) and websocket-gateway (`courier:freelance` room pool refresh) and admin realtime.
- **Behaviour:** before reading the freelancer list, the dispatcher asks the FREE_COURIER client. `blockNewWork` true and `on` → nothing is published (info log `new-job notification suppressed for delivery:<id>`). `shadow` → info log `(shadow) would suppress …`, published. `off` → not asked. Marketing outage → the client's LKG, then fail open (published).
- **Not changed:** the pool `GET` endpoints; `DELIVERY_RETURNED_TO_POOL`, `DELIVERY_CLAIMED`, `DELIVERY_ACCEPTED`, assignment, status and SLA events; office paths; notification-service and the gateway (no code change there); retry semantics (the notify step is post-commit and swallowed errors as before; a suppressed notification is simply not sent, never queued or retried).
- **Consequence:** during a block freelancers are not pushed about pre-block deliveries either (still claimable from the pool, D-D). The realtime "open" signal is not sent, so a freelancer's pool screen refreshes on other pool events or when reopened.
- Tests: `freelance-notifications.test.ts` (12): normal announces; blocked MAINTENANCE / COMING_SOON / EMERGENCY suppress without reading freelancers; MAINTENANCE with `blockNewWork=false` announces; shadow; off; fail open with no LKG; valid LKG keeps suppressing, LKG > 10 min / past `nextTransitionAt` announces; freelance disabled unchanged; SLA worker during a block: freelancer pickup expiry still frees the courier and publishes the SLA + returned-to-pool events, office pickup expiry unchanged and never asks, office window over sends nothing while the acceptance SLA still fails the delivery; control in the normal state.

### SLA (audit step 7)
No code. D-D option 2 is the claim gate; the acceptance SLA is unchanged (D-K). Interaction and operational handling: §3.7.

### Cross-check (P1-08.8)
Static tests in both services assert: `assertNewWorkAllowed` only in `createOrder`; the claim gate only in `claimDelivery`; in delivery-service availability is read only by the gate and the dispatcher's new-job path, and the publisher never asks; exactly one client per service, built in `app.ts` for its own key only; only `POST /` carries `requireCustomerUser`.

## 8. Operations runbook (P1-08.9)

### Configuration
| Variable | Services | Value | Missing / invalid |
|---|---|---|---|
| `MARKETING_SERVICE_URL` | order-service, delivery-service | `http://marketing-service:3013` (compose); `http://localhost:3013` for local dev (`.env.example`) | Checks **disabled** (no enforcement, no shadow logs, no D-G suppression) + startup warning `MARKETING_SERVICE_URL is not set / is invalid … DISABLED`. Credentials, query or fragment in the URL count as invalid |
| `APP_AVAILABILITY_ENFORCEMENT` | order-service, delivery-service | `off` \| `shadow` \| `on`; compose: `${APP_AVAILABILITY_ENFORCEMENT:-shadow}` | `shadow` + startup warning. Never `on` |

`docker-compose.yml` sets both for order-service and delivery-service (2026-12-08). `docker-compose.override.yml` doesn't define these services. Verified with `docker compose config` (both resolve to `http://marketing-service:3013` / `shadow`). The running containers were **not** recreated: they get the variables on the next `docker compose up -d --build` of those services.

### Deploy order (nothing here was deployed)
1. **marketing_db:** existing data → back up, then run the additive ALTER (§3.6); local dev → the reset already done is enough.
2. **Rebuild `shared/dist`** (`npm run build` in `shared`; images build it), then build and deploy **marketing-service** (internal endpoint + block tracking). Single replica, no old/new overlap (§3.6).
3. Build and deploy **order-service** and **delivery-service** (compose already carries the variables; default mode `shadow`). Check each startup log for `app availability (CUSTOMER|FREE_COURIER): enforcement=shadow` and **no** `MARKETING_SERVICE_URL … DISABLED` warning.
4. **Shadow monitoring:** run at least one scheduled block in shadow per app. Expect `app availability (shadow): would refuse new work` (order; verified live in P1-17), `would refuse freelance claim` with a `reason` (delivery) and `(shadow) would suppress new-job notification` (delivery) only while the block is effective, and no `failing open` warnings.
5. **Activate:** set `APP_AVAILABILITY_ENFORCEMENT=on` in the root `.env` (compose substitutes it into both services) or per service, then recreate only those two services (`docker compose up -d order-service delivery-service`). Confirm `enforcement=on` in their startup logs.

### Rollback
- Fast: `APP_AVAILABILITY_ENFORCEMENT=shadow` (keeps evaluation logs) or `off` (no calls at all), then recreate order-service and delivery-service. No data change.
- Schema: none needed; the two columns are additive and ignored by older code.
- Code: redeploy the previous images; marketing-service's internal endpoint is unused by older services.
- Client apps don't handle `app_unavailable` yet (P1-10..16): during a block they show a generic error on checkout / claim.

### What to watch (warn logs; no metrics library in the project)
| Log text | Service | Meaning |
|---|---|---|
| `app availability check failed; using last-known-good answer` | order / delivery | marketing unreachable, cached answer used (≤ 10 min, never past a transition) |
| `app availability check failed; failing open (new work allowed)` | order / delivery | marketing unreachable and no usable LKG: **new work allowed, notifications sent** |
| `app availability (shadow): would refuse …` | order / delivery | shadow mode would have refused |
| `app availability (<KEY>): MARKETING_SERVICE_URL is not set / is invalid … DISABLED` | order / delivery (startup) | **no enforcement at all**; fix the configuration |
| `app availability (<KEY>): APP_AVAILABILITY_ENFORCEMENT is not set / has an invalid value` | order / delivery (startup) | running in `shadow` |
| `app availability (<KEY>): enforcement=<mode>` | order / delivery (startup, info) | effective mode |
| `freelance claim refused during a FREE_COURIER block (<reason>)` | delivery | `block_start_unknown`, `order_created_at_ambiguous`, `order_created_during_block` or `order_created_at_unavailable` |
| `order creation time is within the same second as the FREE_COURIER block start` | delivery | ambiguous order refused (conservative rule) |
| `new-job notification suppressed` / `(shadow) would suppress new-job notification` | delivery (info) | D-G active / would be active |
| `block_start_unknown` / `app_availability_block_start_unknown` | marketing | blocked since an unknown instant: all freelance claims refused (D-K) |
| `block_tracking_history_unknown` | marketing | config changed outside the admin API; start treated as unknown |
| `[SLA] delivery_acceptance expired` | delivery | during a FREE_COURIER block: a pool delivery no office took (§3.7) |

### Unknown block start
See §3.4 (recovery) and §3.7 (SLA). Offices remain able to accept pool deliveries throughout.

### Tests to run
- marketing: `npm test` (unit); MySQL suites with `MARKETING_TEST_DB_HOST/PORT/USER/PASSWORD` pointing at a **disposable** MySQL (never the dev stack's).
- shared: `npm run test:build`, then `node --test build/test/node/__tests__/app-availability-client.test.js` (and the existing unit globs).
- order-service, delivery-service: `npm test`. Focused: `node --test -r ts-node/register/transpile-only src/__tests__/<file>.test.ts`.

### Manual integration check (not run: needs the rebuilt stack)
With the stack rebuilt and `APP_AVAILABILITY_ENFORCEMENT=on` on a **non-production** environment:
1. NORMAL: a customer order succeeds; a freelancer can claim a pool delivery.
2. Create an active CUSTOMER maintenance rule (`blockNewWork` true) in the admin app → `POST /api/orders` answers 503 `{"success":false,"message":"app_unavailable"}` (with `Retry-After` when the rule has an end); existing orders still load and can be cancelled; vendors can still accept/update.
3. Cancel the rule → orders succeed again within ≤ 5 s.
4. Active FREE_COURIER rule: an order created before the rule's start (≥ 1 s) can still be claimed; one created during it → 503; office couriers unaffected; no `DELIVERY_POOL` push for new deliveries (delivery log `new-job notification suppressed`); assigned-delivery notifications continue.
5. Stop marketing-service: within 10 min (and before the rule's end) the last answer is used (`using last-known-good answer`); after that `failing open`. Start it again.

---

## 9. Remediation (2026-12-08)
Review items closed before declaring P1-08 complete:
1. **D-G** implemented (§7): `freelance-dispatcher.ts`, wiring in delivery `app.ts`, `freelance-notifications.test.ts`.
2. **D-I** default `shadow` (§4): `parseAvailabilityEnforcement`, `resolveAvailabilitySettings`, `createAppAvailabilityClient` in shared; no defaults in both services' `config/env.ts`; `off` no longer evaluates; tests in shared and `availability-rollout.test.ts`.
3. **Compose** (§8): `MARKETING_SERVICE_URL` and `APP_AVAILABILITY_ENFORCEMENT` for order-service and delivery-service in `docker-compose.yml`; both `.env.example` files documented. Not applied to running containers.
4. **Conservative timestamps** (§6, D-D): `compareOrderToBlock`, strict `parseOrderCreatedAt`, reason `order_created_at_ambiguous`; `claim-timestamps.test.ts`.
5. **`blockStartedAt` review** (§3.9): no design change needed; the approved edge-walk design held on every case. Added tests for the uncovered cases (multi-boundary catch-up, non-ending edits during a block, emergency hiding a rule that ends, reads never write, concurrency in memory and on MySQL).

P1-08 status: implementation and tests complete (unit, in-memory integration, disposable-MySQL). Not verified on the running stack (P1-17), not committed, not deployed.

## 10. P1-17 live lifecycle results (2026-12-08)

Run on the local Docker stack after the Phase 1 rebuild. Harness: throwaway scripts outside the repo, which log in with the development seed accounts.

- Allowed requests: `POST /api/v1/orders` with the non-existent vendor product `00000000-0000-4000-8000-000000000000` returns 400 `product_not_found`. **No order rows are created.**
- Blocked requests return 503 `app_unavailable`.
- Timing-sensitive polling runs inside the order-service container against `127.0.0.1:3005`. Through nginx, the `api` zone (60 r/m per IP) answers 429 after about 60 requests.
- Marketing read counts come from `performance_schema` digest `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`, which only the availability repository issues.

### 10.1 Results

| ID | Scenario | Mode | Result |
|---|---|---|---|
| F-shadow | CUSTOMER emergency, order request | shadow | **PASS.** The order is allowed (400). The log reads `app availability (shadow): would refuse new work {"appKey":"CUSTOMER","origin":"fresh"}`. |
| B1 | CUSTOMER emergency, order request | on | **PASS.** 503 `{"success":false,"message":"app_unavailable"}`. No Retry-After, because an emergency has no `nextTransitionAt`. |
| E-singleflight | 20 concurrent requests after the cache expired | on | **PASS.** All 20 get 503, from **1** marketing read. |
| E-cache5s | 12 sequential requests within 3.5 s, then one more after 5 s | on | **PASS.** 0 reads inside the window, 1 after it. |
| E-cache-change | Emergency lifted while a block is cached | on | **PASS.** The stale block was still visible 4.5 s after the admin write, within the 5 s limit. |
| E-transitions | Rule `11:41:30`–`11:42:00` | on | **PASS.** Before the start, the probe showed NORMAL with `nextTransitionAt` = the start. The first 503 came **97 ms** after `startsAt`, with `Retry-After: 30`. The first allowed request came **96 ms** after `endsAt`. The cache did not hold either answer past the transition. |
| F-outage-transition | Marketing stopped mid-rule (2 min) | on | **PASS** after the fix in §10.3. LKG kept the block until `endsAt`; the first allowed request came 577 ms after it. Latency stayed at or below 1.04 s; there were no errors. |
| F-outage-lkg10 | Emergency (no end), marketing stopped 637 s | on | **PASS.** The block was held for 600.5 s after the last good fetch, then failed open. The warning logs say `using last-known-good` and then `failing open`. |
| F-outage-recovery | Marketing restarted (healthy in 6 s) | on | **PASS.** The startup reconciliation found 0 errors. The block came back fresh. After the emergency was lifted, orders were allowed again within 4.9 s. |
| B-blockstart (FREE_COURIER, via the internal probe) | Rule start, then emergency, then emergency off with the rule active, then cancel, then a new emergency | on | **PASS, 8/8.** `blockStartedAt` is the rule's exact `startsAt`. The start was kept through rule → emergency and through emergency off while the rule was still active. Cancelling cleared both the start and the persisted row. A new block after the gap got a new start (the write instant). |
| F-off | CUSTOMER emergency, order request | off | **PASS.** The order is allowed, with 0 marketing reads and no availability log lines. |
| Unknown `blockStartedAt` (D-K) | — | — | **Not run live.** It needs a DB write outside the API. Unit tests cover it (`claim-timestamps.test.ts`, `freelance-claim-gate.test.ts`). |

Restore: the line added for these tests was removed from `.env`, whose hash now matches the pre-test value. order-service and delivery-service were recreated and log `enforcement=shadow`. All five apps are NORMAL.

### 10.2 Test entities (kept, as instructed; nothing was deleted)

- **CUSTOMER rules:**
  - `b0a69127-f31f-4545-ae79-de9f1e61432b`
  - `da01d528-c6a8-4af6-85da-b8ecf248b9e1`
  - `6946bf0e-170f-42b5-9628-22ca54211dda`

  All three have expired. Their stored status stays `SCHEDULED`; their effect is driven by their time window.
- **FREE_COURIER rule** `edd35758-0270-4e4e-9e85-94ca04b2d14e`: CANCELLED.
- **Emergency switches** turned on and off several times. CUSTOMER `configVersion` went 1 → 14 and FREE_COURIER 1 → 7. There are 19 audit rows and 57 outbox events, all PUBLISHED.
- **Auth sessions** for deviceIds `p1-17-test-admin` and `p1-17-test-customer`.
- **Business data:** 0 orders, 0 deliveries. `device_tokens` stayed at 0, so no push was possible.

### 10.3 Defect found and fixed: outage starved DNS lookups

When marketing-service is stopped, looking up its Docker DNS name takes about 5 s to fail with `EAI_AGAIN`, measured from inside order-service.

- **Cause.** The client times out after 1 s and abandons the request, but the `getaddrinfo` call keeps a libuv thread-pool worker busy; Node has 4 by default. With one abandoned lookup per request after the cache expired, every other lookup in the process queued behind them. A lookup of `catalog-service` took 8.9 s, and allowed orders took about 18 s; one poll timed out at 5 s.
- **Effect.** This hit all of order-service's outbound calls during a marketing outage, not just MEM.
- **Fix.** After a failed refresh, the client waits 5 s (`failureBackoffMs`) before asking marketing-service again. At most one lookup per 5 s per client is now left behind.
- **Retest.** Latency during the outage stayed at or below 1.04 s. Every decision (LKG, transition, fail open) was unchanged.
- **Trade-off.** Recovery after marketing comes back can take up to 5 s longer.
- **Tests.** 2 new tests in `app-availability-client.test.ts`.
- **Rebuilt.** order-service and delivery-service only.


### 10.4 Order-flow tests: blocked by a pre-existing RabbitMQ consumer loss (2026-12-08)

Test catalog data was created through the normal APIs, as approved:
- global product `d8e0a859-a083-4458-98b4-7576120d7c93`, named "P1-17 TEST PRODUCT (do not sell)", grocery category;
- supermarket1 vendor product `6ee12f48-2b1b-4afa-aa43-ca80563b9014`, price 10, stock 100.

**The first order stuck in DRAFT.** Order O1 `545947dc-08a4-4d80-af5d-a3e00dc45a36`, vendor order `3288a578-8c31-41bc-81b9-e432bb66b987`, never left DRAFT.

**Cause.** catalog-service, notification-service, user-service and vendor-service have **no RabbitMQ consumers**, although their health checks pass.
- Their images date from 2026-12-06 and contain an older `rabbitmq-bus` that doesn't re-subscribe after a reconnect.
- At stack start (07:23 UTC), RabbitMQ wasn't ready yet, so their first subscriptions failed and were never restored.
- The current `shared/src/node/messaging/rabbitmq-bus.ts` (committed in a5d0ac8) does restore them. order-service and delivery-service, rebuilt for P1-17, are fine.
- This predates P1-17 and isn't caused by MEM.

**Waiting messages:** `catalog_service_stock_check` (1, O1's stock check), `notification_vendor_order_created` (1), `notification_admin_new_order` (1).

**Smallest fix, awaiting approval.** `docker compose restart` those four containers, with the same images, no rebuild and no code change. They would subscribe on the first connect and process the waiting messages.

**Restart result (2026-12-08, approved).** user-service, vendor-service and notification-service were restarted one at a time, with the same images and no rebuild.
- All three are healthy with 0 restarts and **subscribed: 1, 1 and 38 queues**, with no errors. device_tokens was 0 before and after.
- **The two queued notification messages were acknowledged without being processed.**
  - There are no notification rows, no handler logs and nothing in the dead-letter queues.
  - Cause: the bus in these 2026-12-06 images (`/app/shared/dist/node/messaging/rabbitmq-bus.js`, the same file in all four) calls `channel.consume()` before adding the handler to `this.handlers`.
  - A message already waiting is delivered to an empty handler list and acknowledged.
  - The current `shared/src/node/messaging/rabbitmq-bus.ts` registers the handler first (line 166, before 174).
- **catalog-service was NOT restarted.** It has the same bus, so a restart would drop O1's stock check the same way.
- State: O1 and its vendor order are still DRAFT; stock is 100 with 0 reserved; there are no deliveries; `catalog_service_stock_check` still holds 1 message with 0 consumers.

**catalog-service rebuild (2026-12-08, approved, option A).** Only catalog-service was rebuilt from the current source and recreated (`--no-deps`): image `00c908d84a4a` → `370e8c4473af`, which contains the handler-first bus.
- It became healthy with 0 restarts and subscribed to its 3 queues, each with 1 consumer.
- The waiting O1 stock check was processed once, at 13:56:26 UTC:
  - catalog logged `All items reserved`, the vendor product's `reserved_quantity` went 0 → 1 (stock stays 100), and catalog published `STOCK_RESERVED`;
  - order-service moved O1 to `PENDING_VENDOR_CONFIRMATION`, with its vendor order `PENDING`;
  - order-service scheduled the vendor-confirmation SLA (deadline 14:06:26 UTC; if the vendor doesn't confirm by then, the SLA worker cancels the vendor order).
- Queues and dead-letter queues are empty, there are no deliveries yet (one is created only after the vendor confirms), and device_tokens is 0.

**O1 vendor confirmation (2026-12-08, approved).** Preflight at 13:59:12 UTC, about 7 min before the deadline, found O1 `PENDING_VENDOR_CONFIRMATION`, its vendor order `PENDING`, 1 unit reserved, no delivery, 0 device tokens, and the SLA job still delayed.

Steps, as supermarket1 through the vendor API:
- `POST /orders/vendor-orders/3288a578…/accept` at 13:59:26.971: 200 `vendor_order_accepted`.
- `PATCH /orders/vendor-orders/3288a578…/status {CONFIRMED}` at 13:59:27.030: 200 `vendor_order_status_updated`.

Each step happened once:
- **Events:** order-service published `VENDOR_ORDER_CONFIRMED`, `ORDER_PREPARING` and `ORDER_READY`, and cancelled the vendor-confirmation SLA (its Redis job is gone).
- **Order:** the vendor order went PENDING → PREPARING → CONFIRMED; the customer order went to PREPARING, then READY.
- **Delivery:** delivery-service created delivery `5635a91f-0bd4-44a8-a777-81cb8e78e85b` (PENDING, no office or courier, open to freelancers at 14:01:27).
  - It published `DELIVERY_CREATED` and scheduled the jobs `freelance_open` (14:01:27) and `delivery_acceptance` (14:06:27; if no one has accepted the delivery by then, it is marked FAILED).
- **Stock:** 100, with 1 reserved; it was not changed by the confirmation.
- **Notifications:** 2 rows for the customer: "Order Item Confirmed" and "Order Ready". Email is log-only (`[EmailProvider] Should send email …`). The delivery-manager broadcast has no tokens, so it returned with no row.
- **Safety:** device_tokens is 0, so no push was sent. No queue holds messages, there are no dead letters, and consumer counts are unchanged.

### 10.5 Final acceptance status (2026-12-08 14:13 UTC)

**O1 outcome.**
- 14:01:27: the delivery was opened to freelancers in shadow mode with no block, reaching "0 nearby freelancer(s)" (sami's last location, from 12:47, was past the 10-minute cutoff).
- 14:06:27: the acceptance timer expired, so delivery `5635a91f…` went FAILED, O1 and its vendor order went CANCELLED ("No delivery office accepted the order in time"), and the stock reservation was released (reserved back to 0).
- Admin notification rows: ADMIN_ORDER_CANCELLED and ADMIN_DELIVERY_ISSUE ×2. No delayed timer jobs remain.

**D-G pool readability, live in `on` mode.**
- Steps: `.env` set to `on`, then order-service and delivery-service recreated, then a FREE_COURIER emergency switched on at 14:11:20.538.
- Result: effective `blockNewWork:true`, `blockStartedAt 14:11:20.512Z`. sami's `GET /deliveries/freelance/available` returned 200 before the block and twice during it (the list was empty because no deliveries are open). No notification rows were added.
- Restore: emergency off, the line removed from `.env` (hash identical), services recreated, both logging `shadow`. All five apps are NORMAL with no active or future rules.
- FREE_COURIER `configVersion` went 7 → 9. The counter only increases, so it can't be returned to 7.

| Requirement | Status | Evidence |
|---|---|---|
| Rollout modes shadow / on / off | PASS (live) | §10.1 |
| CUSTOMER block → 503 `app_unavailable` with Retry-After | PASS (live) | B1, E-transitions |
| 5 s cache, single-flight, capped at the next transition | PASS (live) | E-cache5s, E-singleflight, E-transitions |
| Outage: last good answer for at most 10 min, transition wins, fail open, recovery | PASS (live) | F-outage-* (after the §10.3 fix) |
| FREE_COURIER `blockStartedAt` tracking | PASS (live, via the internal probe) | B-blockstart 8/8 |
| Unknown `blockStartedAt` (D-K) refuses claims | PASS (automated tests only) | delivery claim-gate and claim-timestamps tests. It can't be produced through the API. |
| Order lifecycle: order → stock → vendor → READY → delivery | PASS (live) | O1, §10.4 |
| Expiry when no one accepts | PASS (live, observed) | O1, 14:06:27 |
| Freelancer claim: normal, pre-block, during the block, same second | **BLOCKED** (automated tests PASS) | Needs a new order and a fresh freelancer location |
| Office workflow unaffected by a FREE_COURIER block | **BLOCKED** | Needs a new order |
| D-G: new-job notification suppressed in `on`, logged only in shadow | **BLOCKED** live (automated tests PASS) | Needs a delivery reaching the freelancer pool during a block |
| D-G: pool stays readable during a block | PASS (live, empty pool) | Above |
| D-G: assigned-work notifications continue | **BLOCKED** live (automated tests PASS) | Needs a claimed or assigned delivery |
| No real push sent | PASS (live) | device_tokens 0 throughout |

**Message-bus incident** (§10.4).
- user-service, vendor-service and notification-service still run their 2026-12-06 images, whose bus starts consuming before registering the handler.
- The two queued notification messages (vendor order created, admin new order) were acknowledged without processing when notification-service restarted. They were not republished and produced no rows.
- catalog-service was rebuilt from the current source and processed O1's stock check exactly once.
- **Before any future restart, rebuild those three services from the current source.**

### 10.6 Remaining live acceptance (2026-12-08 14:20–14:36 UTC, four approved orders)

Each scenario ran with `on`: a `.env` line plus recreating order-service and delivery-service with `--no-deps`. Afterwards the emergency was switched off, the line removed (the `.env` hash matches the original) and the services recreated in `shadow`. All five apps were NORMAL with no emergencies and no live rules after every scenario. device_tokens stayed at 0 throughout, and there were 0 `DELIVERY_POOL` rows.

| # | Order (created) / delivery | Block start | Result |
|---|---|---|---|
| S1 | `d17a845f-4131-4773-bd7c-e254fb60882d` (14:21:30) / `3dfbca68-0148-4165-a3c8-1b95a4878d56` | 14:21:32.533 | **PASS.** At the 14:23:32 open: `new-job notification suppressed`, no `DELIVERY_OPEN_TO_FREELANCE` published, 0 pool rows. The pool was readable (200, delivery listed). The claim returned 200 (`order predates the block`), so the delivery went ASSIGNED / FREELANCE, and `COURIER_ASSIGNED` and `DELIVERY_CLAIMED` were each published once. Assigned-work notifications went out: DELIVERY_ASSIGNMENT (sami) and DELIVERY_UPDATE (customer). During the block, PICKED_UP → ON_THE_WAY → DELIVERED each returned 200; the order ended COMPLETED and stock was committed once (100/1 → 99/0). |
| S2 | `3915f8de-be62-4708-8d72-f8d3d3a1bee2` (14:25:16) / `e060c720-c640-45ed-9736-e0d85c68a886` | 14:25:13.565 | **PASS.** Suppressed at the open, and the pool was readable. The claim returned 503 `app_unavailable` with reason `order_created_during_block`. Nothing was published and the state was unchanged. (The first attempt got 401 from an expired login token, before any claim logic; it was retried once.) The acceptance timer expired at 14:32:18, so the delivery went FAILED, the order CANCELLED and its stock was released. |
| S3 | `cbd1f5f0-4b15-4700-a5c9-f6fc37df655e` (stored 14:28:53, whole second) / `47e66251-27f7-47e1-876b-a3c4ba8a8c6c` | 14:28:53.212 (same second, +212 ms) | **PASS on the single attempt.** Suppressed at the open. The claim returned 503 with the structured warning `order_created_at_ambiguous` (orderCreatedAt …53.000Z, blockStartedAt …53.212Z, precisionMs 1000). The state was unchanged. The acceptance timer expired at 14:35:56, so the delivery went FAILED, the order CANCELLED and its stock was released. |
| S4 | `52340c28-c669-446f-af23-7557de0a2c33` (14:32:06) / `24832775-42a2-4e30-80e7-03ff6628ee47` | 14:32:09.176 | **PASS.** The block had no effect on the office path (D-F). Office accept returned 200 and the delivery went ACCEPTED (office `f1eebc99…b01`, OFFICE). Courier assignment returned 200 and it went ASSIGNED (courier `e0eebc99…a51`). PICKED_UP, ON_THE_WAY and DELIVERED each returned 200, while the order went PICKED_UP → IN_DELIVERY → COMPLETED. Stock was committed once. |

**Final state.**
- Stock: **98/0**, which is 100 minus the 2 delivered units; every reservation was either committed or released.
- Orders: 5 (2 COMPLETED, 3 CANCELLED after their deliveries expired). Deliveries: 5. No duplicates.
- Message queues: all empty, 0 dead-lettered, every queue has a consumer. Delayed SLA jobs: none.
- Automated tests re-run afterwards: shared 228, marketing 305, order 22, delivery 37, notification 11. All pass with 0 typecheck errors.

**Still automated-test evidence only:**
- unknown `blockStartedAt` (D-K), which can't be produced through the API;
- D-G shadow behaviour (logged, still sent), which the scenarios didn't exercise live.
