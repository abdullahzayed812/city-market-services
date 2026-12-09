# MEM P1-06: App Experience admin API

How ADMIN users manage App Experience Control: each app's baseline (minimum and latest
versions, store links), its emergency switch, and its scheduled rules. Every write is
permission-checked, audited in the same transaction, and visible on the public endpoint
(`docs/mem/mem-public-app-config.md`) as soon as it commits.

- Service: `marketing-service`, routes under `/admin/app-experience`. Public URL:
  `/api/v1/marketing/admin/app-experience/...` (nginx and the dev api-gateway strip `/api/v1/marketing`).
- Callers: the admin web and mobile apps, directly, with the admin's own access token.
  admin-service is not in the path: a service token can't carry a person's permissions.
- No schema change of its own. Uses the P1-03 tables `app_experience_configs`, `app_experience_rules`
  and `admin_audit_log` as they are (P1-07 added the state and outbox tables its writes now fill).

## 1. Authorization

Every request goes through, in order:

1. `authenticate`: a valid access token.
2. `requireAdminUser`: a user token with role ADMIN. Service tokens (any scope, `marketing`
   and `admin` included) → 403. Other roles → 403.
3. The endpoint's permission guard (table below), via the P1-06 cross-service verifier:
   the token's `perms` claim is checked first, then auth-service confirms **on every
   request**, from auth_db, that the session is live and the permission is still held
   (`docs/mem/mem-admin-permissions.md` §10). Nothing is cached.

| Permission | Grants |
|---|---|
| `APP_CONTROL` | baseline update, rule create / update / schedule / cancel |
| `APP_EMERGENCY` | emergency activate and deactivate, **and nothing else** |
| either of the two | reads: app list, app config, rules, audit, preview |

Permissions are matched by exact name. `APP_CONTROL` never allows an emergency change,
`APP_EMERGENCY` never allows a baseline or rule change, and no other permission
(`MARKETING_APPROVE` included) opens any of these routes. For reads, the permissions named
in the token are tried in the order APP_CONTROL, APP_EMERGENCY: if auth-service says
APP_CONTROL was revoked but APP_EMERGENCY is held, the read is allowed.

Roles, permissions or user ids sent in headers, the query or the body are never read. The
actor recorded in the audit trail is always the verified token's user.

| Failure | Status / `message` |
|---|---|
| no or invalid token | 401 `unauthorized` |
| service token, non-ADMIN, permission not in the token | 403 `insufficient_permissions` |
| ADMIN token without a well-formed `perms` claim (issued before P1-02) | 401 `invalid_permission_claim` |
| auth-service: session revoked/expired, user inactive or no longer ADMIN | 401 `session_revoked` |
| auth-service: permission no longer held | 401 `stale_permission_claim` |
| auth-service unreachable, slow (2 s for the whole check), 5xx, 403, malformed | 503 `permission_check_unavailable` (fail closed: nothing is read or written) |

## 2. Endpoints

All paths below are relative to `/admin/app-experience`. `:appKey` is exactly one of
`CUSTOMER`, `MERCHANT`, `DELIVERY_OFFICE`, `COURIER`, `FREE_COURIER` (case-sensitive;
anything else → 404 `unknown_app_key`). `:ruleId` is a UUID (anything else, or a rule of
another app → 404 `rule_not_found`). Responses use the `{success, data, message}` envelope
and `Cache-Control: no-store`.

| Method and path | Permission | Body / query | Success |
|---|---|---|---|
| `GET /` | either | – | 200 `{apps: [config]}` (5 apps) |
| `GET /:appKey` | either | – | 200 `{config}` |
| `PUT /:appKey` | `APP_CONTROL` | baseline fields (§3) | 200 `{config, configVersion, cacheInvalidated}`, `app_config_updated` |
| `POST /:appKey/emergency` | `APP_EMERGENCY` | `{mode, reason, blockNewWork?}` (§4) | 200 `{config, …}`, `emergency_activated` |
| `DELETE /:appKey/emergency` | `APP_EMERGENCY` | `{reason}` | 200 `{config, …}`, `emergency_deactivated` |
| `GET /:appKey/audit?limit=` | either | limit 1–200, default 50 | 200 `{entries}` (baseline and emergency trail, newest first) |
| `GET /:appKey/history?limit=` | either | limit 1–200, default 50 | 200 `{entries}`: the app's baseline/emergency entries **and** the entries of every rule of that app, newest first (read-only; added for the admin apps, [admin-mem-management.md](../admin/admin-mem-management.md)) |
| `GET /:appKey/preview?platform=&version=&at=&includeRuleId=` | either | §6 | 200 `{at, includedRuleIds, response}` |
| `GET /:appKey/rules?status=&limit=&offset=` | either | status DRAFT/SCHEDULED/CANCELLED; limit 1–200 (50); offset 0–100000 | 200 `{rules, total, limit, offset}`, newest start first, every status |
| `POST /:appKey/rules` | `APP_CONTROL` | rule (§5) | 201 `{rule, configVersion, cacheInvalidated}`, `rule_created` |
| `GET /:appKey/rules/:ruleId` | either | – | 200 `{rule}` |
| `PUT /:appKey/rules/:ruleId` | `APP_CONTROL` | rule fields to change (§5) | 200 `{rule, …}`, `rule_updated` |
| `POST /:appKey/rules/:ruleId/schedule` | `APP_CONTROL` | `{reason?}` | 200 `{rule, …}`, `rule_scheduled` |
| `DELETE /:appKey/rules/:ruleId` | `APP_CONTROL` | `{reason?}` | 200 `{rule, …}`, `rule_cancelled`: status CANCELLED, the row is kept |
| `GET /:appKey/rules/:ruleId/audit?limit=` | either | as above | 200 `{entries}` |

Every write also takes:

- `expectedConfigVersion` (**required**, integer 1 … 2³²−1): the app's `configVersion` the
  client last read (`GET /:appKey`, or the `configVersion` of its last write). Missing →
  400 `expected_config_version_required`; not such an integer → 400
  `invalid_expected_config_version`. It is compared inside the write's transaction, after
  the app's config row is locked; a mismatch → 409 `config_version_conflict`, and nothing
  is written, audited, invalidated or published. The version check runs before any state
  check, so a retried emergency activation is a version conflict, not `emergency_already_active`.
- `reason` (optional, ≤ 500 characters) on baseline and rule writes; recorded in the audit.
  Required on emergency writes (§4).

### Retry protection: what `expectedConfigVersion` guarantees

Every successful write bumps the app's `config_version` exactly once, in the same transaction
as the change and its audit row. Therefore, for a request sent with version *v*:

- **Retry after a lost response or timeout:** if the original committed, the version is now
  *v + 1* and the retry gets 409; if the original rolled back or never arrived, the retry
  applies. A write is never applied twice.
- **Original still in flight:** the retry waits on the row lock, then sees *v + 1* → 409.
  Exactly one applies (tested on real MySQL).
- **Two admins from the same version:** the first wins, the second gets 409 and must re-read
  (no lost update).

It is **not** an idempotency-key mechanism:

- The retry receives 409, not the original response. The client learns the outcome by
  reading again (`GET /:appKey`, the rule list, or the audit trail, which records the
  request's `X-Correlation-ID`). A UI should re-read and show the current state after a 409.
- The version is per app, not per resource: any other committed change to the same app
  (another rule, the baseline, an emergency) also makes a pending request stale. Such false
  conflicts are safe (nothing is written) but need a re-read and resubmit.
- An emergency change needs the current version too, so an operator's screen must have read
  the app first (one extra GET in an incident; the admin UI already holds it).
- Nothing stops a client from reading the version again and sending a duplicate on purpose;
  the guarantee covers retries of one request with its original body.

Any other body field → 400 `unknown_field`. Malformed JSON → 400 `invalid_json`. Body over
100 kB → 413 `payload_too_large`.

`cacheInvalidated: false` means the change is saved but the Redis snapshot could not be
deleted; the public answer may lag for up to 30 s (§8).

### Config view

```json
{
  "appKey": "COURIER",
  "minVersionAndroid": "2.0.0", "minVersionIos": null,
  "latestVersionAndroid": "2.3.1", "latestVersionIos": null,
  "storeUrlAndroid": "https://play.google.com/…", "storeUrlIos": null,
  "emergency": { "active": true, "mode": "MAINTENANCE", "reason": "…", "blockNewWork": true,
                 "setBy": "<admin id>", "setAt": "2030-03-01T12:00:00.000Z" },
  "configVersion": 7, "updatedBy": "<admin id>", "updatedAt": "…"
}
```

The emergency reason and actor ids are admin-only: they never reach the public endpoint or
its Redis snapshot.

## 3. Baseline (`PUT /:appKey`)

Fields: `minVersionAndroid`, `minVersionIos`, `latestVersionAndroid`, `latestVersionIos`,
`storeUrlAndroid`, `storeUrlIos`. An omitted field keeps its value; `null` clears it. At least
one field (400 `no_fields`); a request that changes nothing → 400 `no_changes` (no audit, no
version bump).

| Rule | Error |
|---|---|
| Versions: the shared parser's format (`[v]MAJOR[.MINOR[.PATCH]][-pre][+build]`), stored normalized (`v2.0` → `2.0.0`, build metadata dropped), ≤ 32 characters | `invalid_min_version_android`, … |
| Store links: `https://` only, valid URL, no credentials, no whitespace, ≤ 512 characters | `invalid_store_url_android`, `invalid_store_url_ios` |
| Per platform, on the merged result: latest ≥ minimum when both are set | `latest_below_minimum_android` / `_ios` |
| Per platform, on the merged result: a minimum needs that platform's store link (a forced update must lead somewhere) | `store_url_required_android` / `_ios` |

Force update stays derived from the minimum versions only (Q-4); there is no force-update rule.

## 4. Emergency (`POST` / `DELETE /:appKey/emergency`)

The per-app switch on `app_experience_configs`, not a rule. While on, it wins over every
other mode (public `source: EMERGENCY`, `maxStaleSeconds` 24 h, no content).

- Activate: `{"mode": "MAINTENANCE" | "COMING_SOON", "reason": "...", "blockNewWork": true}`.
  Other modes (`NONE`, `FORCE_UPDATE`, lower case, …) → 400 `invalid_emergency_mode`.
  `blockNewWork` defaults to `true` (D-18). Already on → 409 `emergency_already_active`
  (deactivate first to change it).
- Deactivate: `{"reason": "..."}`. Not on → 409 `emergency_not_active`. Clears the mode,
  reason, actor and time on the config row; the activation reason stays in the audit trail
  (`before.emergencyReason` of the deactivation entry).
- **Reason, both directions** (the approved plan's `DELETE …/emergency {reason}`): trimmed,
  10–1000 characters, at least 5 letters or digits (any script), no control characters
  other than line breaks. Missing/blank → `reason_required`; shorter → `reason_too_short`;
  longer → `reason_too_long`.
- `APP_EMERGENCY` is required for both. Nothing else allows either.

## 5. Rules

Modes: `MAINTENANCE`, `COMING_SOON`, `ANNOUNCEMENT` only (anything else, `NORMAL`,
`EMERGENCY` and `FORCE_UPDATE` included → 400 `invalid_mode`). No platform or version
targeting: a body field whose name mentions platform, version, target, audience or segment →
400 `targeting_not_supported`.

### Fields

| Field | Create | Rules |
|---|---|---|
| `mode` | required | immutable afterwards (`mode_immutable`) |
| `titleAr`, `titleEn` | required | trimmed, 1–200 characters, single line |
| `bodyAr`, `bodyEn` | required | trimmed, 1–2000 characters, line breaks allowed |
| `startsAt` | required | ISO-8601 with `Z` or an offset (zone-less → `invalid_starts_at`); a real calendar date; 2000-01-01 … 2038-01-19T03:14:07Z (`starts_at_out_of_range`); truncated to whole seconds; stored in UTC |
| `endsAt` | optional (null = open-ended) | same format; must be after `startsAt` (`invalid_window`). Active window is `startsAt ≤ now < endsAt` |
| `priority` | 0 | integer −1000…1000; ties among active rules of one mode: higher priority, later start, smaller id |
| `allowActiveWork`, `blockNewWork` | true, true (D-18) | MAINTENANCE and COMING_SOON only (`field_not_allowed_for_mode`) |
| `dismissible` | true | ANNOUNCEMENT only |
| `countdownTo` | null | COMING_SOON only; same instant format |
| `imageUrl` | null | `https://`, ≤ 1024 |
| `ctaLabelAr`, `ctaLabelEn`, `ctaUrl` | null | all three or none (`cta_incomplete`); labels ≤ 100, URL `https://` ≤ 1024 |
| `status` (create only) | `DRAFT` | `DRAFT` or `SCHEDULED` (`invalid_status`); not editable with PUT (`status_not_editable`) |

`PUT` takes any subset of the fields above except `mode` and `status`; omitted fields keep
their value, `null` clears an optional one. The merged rule is validated as a whole.
No change → 400 `no_changes`.

There is no maximum duration: the approved model has none (open-ended rules are allowed).
The one existing limit is the public read path's cap of 500 live rules per app
(`MAX_LIVE_RULES`): scheduling past it → 409 `too_many_scheduled_rules`.

### Status model

```
DRAFT ──schedule──▶ SCHEDULED ──cancel──▶ CANCELLED (final)
  └──────────────cancel──────────────────▶
```

| Operation | Allowed from | Otherwise |
|---|---|---|
| update | DRAFT; SCHEDULED whose window hasn't ended | CANCELLED → 409 `rule_cancelled`; ended → 409 `rule_ended` |
| schedule | DRAFT | SCHEDULED → 409 `invalid_status_transition`; CANCELLED → 409 `rule_cancelled` |
| cancel | DRAFT; SCHEDULED whose window hasn't ended | as update |

- Scheduling (on create with `status: SCHEDULED`, or later) needs a window that hasn't
  ended: `endsAt` in the past → 400 `rule_window_ended`. A start in the past is allowed
  (the rule applies at once). Editing a scheduled rule's end into the past → same error.
- A SCHEDULED rule whose `endsAt` has passed is history: it can't be edited or cancelled,
  so the record of what users saw stays as it was.
- Nothing is ever deleted. `DELETE …/rules/:ruleId` sets CANCELLED; the row, its content
  and its audit trail stay readable through the API.
- Only SCHEDULED rules reach the public answer; DRAFT and CANCELLED never do. A scheduled
  rule applies from its start without any further write (P1-05 resolves per request).

## 6. Preview

`GET /:appKey/preview?platform=&version=&at=&includeRuleId=…`

Answers exactly what `GET /public/app-config/:appKey` would return, as `response` (same DTO,
same shared resolver `resolveAppExperience`, no logic of its own), with these differences:

- `at`: any ISO-8601 instant with a zone (default now) → `invalid_at` otherwise.
- `includeRuleId` (repeatable, ≤ 10, UUIDs): DRAFT rules of this app taken into account
  as if they were scheduled. Unknown → 404 `rule_not_found`; CANCELLED → 400 `rule_not_previewable`.
- Read from MySQL, never from the Redis snapshot, so it shows the committed state.
- Uses the rules' **current** statuses: a past `at` does not reconstruct rules that were
  cancelled since.
- `platform` and `version` follow the public endpoint's rules (`invalid_platform`, `invalid_version`).

Nothing is written or audited.

## 7. Transactions and audit

Each write is one MySQL transaction (`AppExperienceAdminRepository.transaction`):

1. `SELECT … FROM app_experience_configs WHERE app_key = ? FOR UPDATE`: every write to one
   app (baseline, emergency, rules) is serialized on that row; different apps never wait
   for each other.
2. `expectedConfigVersion` check.
3. Rule writes also lock the rule row; transition and validation checks run on the locked state.
4. The change, plus `config_version = config_version + 1` and `updated_by`.
5. One `admin_audit_log` row.
6. Commit.

Any error, including a failed audit insert, rolls everything back and the request fails
(500, generic message): a change is never reported without its audit row. Lock wait
timeouts and deadlocks → 409 `concurrent_modification` (retry). The session time zone is
pinned to UTC for the transaction and restored before the connection returns to the pool.

**Audit row** (`admin_audit_log`):

| Column | Value |
|---|---|
| `actor_user_id`, `actor_role` | the verified token's user and role (ADMIN) |
| `entity_type`, `entity_id` | `APP_EXPERIENCE_CONFIG` + app key (baseline, emergency), or `APP_EXPERIENCE_RULE` + rule id |
| `action` | `APP_CONFIG_UPDATE`, `EMERGENCY_ACTIVATE`, `EMERGENCY_DEACTIVATE`, `RULE_CREATE`, `RULE_UPDATE`, `RULE_SCHEDULE`, `RULE_CANCEL` |
| `before_data`, `after_data` | JSON: the edited fields only (baseline fields; emergency mode/flag/actor/time; rule fields + status + appKey), each with `configVersion`. `before_data` is null on create |
| `reason` | emergency reason (required), or the optional reason of other writes |
| `correlation_id` | the request's `X-Correlation-ID` (generated when absent); recorded only if it matches `[A-Za-z0-9._:-]{1,64}` |
| `ip`, `user_agent` | bounded (45 / 512) |
| `created_at` | `TIMESTAMP(3)`, set by MySQL |

Never stored: tokens, cookies, request bodies or headers other than the user agent.

## 8. Cache invalidation and events

After the commit (never before, never inside the transaction):

1. **Redis**: one atomic step (Lua) on the affected app only: raise its version fence
   `mem:appcfg:v1:{appKey}:fence` to the committed `config_version` (TTL 1 h, renewed on
   every write, never lowered) and delete its snapshot `mem:appcfg:v1:{appKey}`. That
   snapshot is the one raw copy the public read path keeps per app; every platform/version
   variant is resolved per request from it, so this covers all variants. No other app's
   keys are touched.
   - **Race protection:** the public read path stores a snapshot only through an atomic
     "set unless the fence is newer" (Lua). A public read that loaded rows before a commit
     and tries to store them after it, however late, is refused; it can't recreate or
     replace the newer state. Its own response (it started before the commit) is the old
     one. The read path loads the config row first and the rules second, so a snapshot's
     version label is never newer than its data; a mixed read (old config, new rules) is
     labelled old and refused.
   - A failed fence-and-delete is retried once, and once more 1 s later. If all fail, the
     response says `cacheInvalidated: false` and a warning is logged; a snapshot written
     before the commit still expires by its own 30 s TTL.
   - With Redis down, the public path reads MySQL directly, so the change is visible at once.
   - HTTP caches (`Cache-Control: max-age ≤ 30`) can still hold a public answer for up to
     30 s, as approved in P1-05.
   - Limitation: the fence only protects what it has seen. If every fence attempt fails while
     Redis stays reachable for public reads (a partial outage), a read that loaded old rows
     before the commit could still store them, for one 30 s TTL. After a database reset the
     fence can be higher than the new versions for up to 1 h: snapshot writes are then
     refused and reads go to MySQL (slower, never wrong).
2. **Events** (P1-07, `docs/mem/mem-app-experience-scheduler.md`): `APP_CONFIG_CHANGED {appKey, configVersion, trigger: "ADMIN"}`
   and `ADMIN_DATA_CHANGED {resource: "app-experience", resourceId, action, appKey, actorUserId}`
   are inserted into the event outbox **inside the write's transaction** (with the app's new
   effective state), and published after the cache step on a RabbitMQ confirm channel. A broker
   failure never fails the request: the events stay in the outbox and the relay publishes them
   (at least once, same event ids). Neither carries a reason or content. The websocket-gateway
   routes `APP_CONFIG_CHANGED` to the affected app's sockets and `ADMIN_DATA_CHANGED` to admins.

Permission decisions are never cached (§1).

## 9. Code

| Piece | File (in `services/marketing-service/src/`) |
|---|---|
| Routes and permission guards | `presentation/routes/route-categories.ts` (`createAdminRoutes`) |
| "Either permission" guard | `presentation/middlewares/access.middleware.ts` (`requireAnyPermission`) |
| HTTP handling, audit context | `presentation/controllers/app-experience-admin.controller.ts` |
| Input validation, status transitions | `application/validation/app-experience-admin.validation.ts` |
| Transaction template, audit, invalidation, events, preview | `application/services/app-experience-admin.service.ts` |
| MySQL (locks, UTC instants, audit insert) | `infrastructure/repositories/app-experience-admin.repository.ts` |
| Tests | `__tests__/admin-app-experience.test.ts` (fakes), `__tests__/admin.mysql.test.ts` (real MySQL, needs `MARKETING_TEST_DB_HOST`) |

## 10. Deployment (not performed)

Rebuild and recreate marketing-service only (`docker compose build marketing-service`, then
`docker compose up -d --no-deps marketing-service`). No schema change, no migration, no
reset. auth-service must already run the P1-06 prerequisite (`/internal/admin-permissions/check`),
and admins need a token issued after P1-02 (log in again) that names the permission.
