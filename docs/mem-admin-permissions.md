# MEM P1-02: Admin permissions

Granular, backend-enforced permissions for ADMIN users (decision D-4). Storage, issuance and
management live in auth-service. Enforcement is the shared `requirePermission` middleware.

## 1. Permissions

The shared enum `AdminPermission` (`shared/src/enums/admin-permission.enum.ts`, P1-01),
unchanged:

| Permission | Meaning | Enforced from |
|---|---|---|
| `APP_CONTROL` | Ordinary App Experience management (baseline, rules) | P1-06 |
| `APP_EMERGENCY` | Turning an app's emergency mode on or off | P1-06 |
| `MARKETING_MANAGE` | Marketing content | later phases |
| `MARKETING_APPROVE` | Marketing approval only. Never a substitute for any other permission | later phases |
| `COUPONS_MANAGE`, `ADS_PAYMENTS` | Later phases | later phases |
| `ADMIN_PERMISSIONS_MANAGE` | Granting and revoking permissions (this document) | P1-02 |

Each permission is checked by exact name. None implies another, and the ADMIN role alone
grants none.

## 2. Storage (auth_db, `services/auth-service/src/infrastructure/database/schema.sql`)

**`admin_permissions`**: one row per (admin, permission), ever.

| Column | |
|---|---|
| `user_id` VARCHAR(36) | FK → `users.id` ON DELETE CASCADE |
| `permission` ENUM(the 7 names) | |
| `granted_by` VARCHAR(36) NULL | actor; NULL = the seed |
| `granted_at` TIMESTAMP | |
| `revoked_by` VARCHAR(36) NULL, `revoked_at` TIMESTAMP NULL | set on revoke; cleared on re-grant |
| `created_at`, `updated_at` | |

- `PRIMARY KEY (user_id, permission)`: unique assignment.
- `INDEX (permission, revoked_at)`.
- `CHECK chk_admin_permissions_revoked`: `revoked_by` only with `revoked_at`.
- Active = `revoked_at IS NULL`. Revoke keeps the row; a later grant re-activates it.

**`admin_permission_audit`**: append-only, no FKs, so the trail outlives the accounts it names.

| Column | |
|---|---|
| `id` | UUID |
| `actor_type` ENUM('ADMIN','SYSTEM'), `actor_user_id` NULL | `CHECK chk_perm_audit_actor`: SYSTEM has no actor, ADMIN must have one |
| `target_user_id`, `permission`, `action` ENUM('GRANT','REVOKE') | |
| `reason` VARCHAR(500) NOT NULL | |
| `sessions_revoked` INT | REVOKE: sessions ended with it |
| `ip`, `user_agent` (≤512), `correlation_id` (≤64, `[A-Za-z0-9._:-]` only, otherwise NULL) | |
| `created_at` TIMESTAMP(3) | |

- Indexes `(target_user_id, created_at)` and `(actor_user_id, created_at)`.
- Never stored: tokens, cookies, passwords or request bodies.

Both ENUMs must list exactly the shared enum's names. A MySQL test asserts this.

## 3. Tokens

- **Login, refresh, and register by admin-service:** an ADMIN's access token gets
  `perms: AdminPermission[]`, sorted by name. It is read from `admin_permissions` (active rows)
  at that moment. If the read fails, login or refresh fails (500); there is no fallback.
- **Other roles:** no `perms` claim; their payload is unchanged
  (`userId, email, role, sessionId, iat, exp`). A stray row for a non-ADMIN is ignored.
- **Service tokens:** `{sub, scope, iss, aud, jti}`, signed with `JWT_SERVICE_ACCESS_SECRET`,
  never `perms`. User tokens are signed with `JWT_ACCESS_SECRET`. The secrets are required to
  differ, so one kind can't verify as the other. `requirePermission` also refuses any request
  with a service identity.
- **Refresh:** rejects revoked or expired sessions (existing behaviour) and builds `perms`
  from the database again. A permission granted since the last token appears; a revoked one
  can't come back, because revoking also ended the session.

## 4. Enforcement: `requirePermission(permission, verifier)`

`shared/src/node/middlewares/permission.middleware.ts`. Use it after `authenticate`.

| Check | Failure |
|---|---|
| No authenticated identity | 401 `unauthorized` |
| Service token (any scope) | 403 `insufficient_permissions` |
| Role is not ADMIN | 403 `insufficient_permissions` |
| `perms` missing or malformed (not an array, unknown or wrong-case name, duplicate, too long), or no `sessionId` | 401 `invalid_permission_claim` |
| Claim doesn't name the permission | 403 `insufficient_permissions` |
| **Verifier:** session unknown, revoked, expired or someone else's; user inactive or no longer ADMIN | 401 `session_revoked` |
| **Verifier:** permission no longer held | 401 `stale_permission_claim` |
| **Verifier (remote):** auth-service rejected the token itself | 401 `unauthorized` |
| Verifier throws or answers something unexpected | 503 `permission_check_unavailable` (fail closed) |

The verifier is mandatory. In auth-service it is `AdminPermissionService.verifier`: one
indexed query joining `sessions`, `users` and `admin_permissions`. Nothing is read from the
body, query string or headers. The actor is always the verified token's user.

**Other services (marketing-service):** they have no access to auth_db, so their verifier
asks auth-service on every request. See §10.

## 5. Endpoints (auth-service; public URL `/api/v1/auth/...`)

| Method and path | Guard | Body | Success |
|---|---|---|---|
| `GET /admin/permissions/me` | ADMIN user token whose session is live | – | 200 `{userId, permissions[], available[]}` read from auth_db, not the token |
| `GET /admin/users/:id/permissions` | `ADMIN_PERMISSIONS_MANAGE` | – | 200 `{userId, permissions: [{userId, permission, grantedBy, grantedAt}]}` |
| `GET /admin/users/:id/permissions/audit?limit=1..200` (default 50) | `ADMIN_PERMISSIONS_MANAGE` | – | 200 audit rows for the target, newest first |
| `POST /admin/users/:id/permissions` | `ADMIN_PERMISSIONS_MANAGE` | `{permission, reason}` | 201 assignment, `permission_granted` |
| `DELETE /admin/users/:id/permissions/:permission` | `ADMIN_PERMISSIONS_MANAGE` | `{reason}` | 200 `{permission, sessionsRevoked}`, `permission_revoked` |

Responses use the usual `{success, data, message}` envelope. nginx's `auth` zone (10/min per
IP, burst 20) applies.

### Policy

From the approved plan (P1-02), plus the explicit no-self-escalation rule:

1. Only an active ADMIN who holds `ADMIN_PERMISSIONS_MANAGE` **now** may grant or revoke. It is
   checked twice: by the verifier, and again inside the change's transaction.
2. Only ADMIN accounts can receive permissions, and grants need an active account. Revoking
   works for any account that holds the permission.
3. **No self-grant:** 403 `self_permission_grant_forbidden`, even for a manager. Revoking your
   own permission is allowed.
4. **No lockout:** the last active holder of `ADMIN_PERMISSIONS_MANAGE` can't lose it, whoever
   asks (409 `last_permission_manager`). Inactive or non-ADMIN holders don't count.
5. **Revoke** ends every live session of the target in the same transaction
   (`revoked_reason = 'permissions_revoked'`). **Grant** ends none; the target sees the new
   permission at its next login or refresh (≤ 15 min, the access-token lifetime).
6. `reason` is required: trimmed, 1–500 characters.

Two managers can still grant each other anything, including `ADMIN_PERMISSIONS_MANAGE`. The
approved model allows that, and the audit trail records it.

### Errors

| Status | `message` |
|---|---|
| 400 | `invalid_permission` (not an exact enum name), `reason_required`, `reason_too_long`, `invalid_user_id`, `target_not_admin`, `target_inactive`, `invalid_limit` |
| 401 | `unauthorized`, `invalid_permission_claim`, `session_revoked`, `stale_permission_claim` |
| 403 | `insufficient_permissions`, `self_permission_grant_forbidden` |
| 404 | `user_not_found` |
| 409 | `permission_already_granted`, `permission_not_granted`, `last_permission_manager`, `concurrent_modification` (a lock wait or deadlock with another change: retry) |
| 500 | the change was not made (for example, the audit row could not be written) |
| 503 | `permission_check_unavailable` |

## 6. Transactions and audit

Each grant or revoke is one MySQL transaction:

1. Lock every `ADMIN_PERMISSIONS_MANAGE` row (`SELECT … FOR UPDATE`). This serializes all
   permission changes, so concurrent revokes can't both pass the last-manager check.
2. Lock the target user and assignment rows.
3. Write the permission row, end the sessions (revoke only), and insert the audit row.
4. Commit.

Any error, including a failed audit insert, rolls everything back, and the request fails. A
change is never reported as successful without its audit row. Lock waits and deadlocks
become 409 `concurrent_modification`.

## 7. Revocation guarantees, honestly stated

- Permission-gated routes (`requirePermission`) refuse a revoked ADMIN's existing access
  token **immediately**, because the verifier checks the session and the permission on every
  request.
- Refresh tokens of the ended sessions are refused (401). A new login gets only the
  remaining permissions.
- **Not immediate:** routes guarded only by `authenticate` and a role check (for example
  admin-service's existing `authorize(ADMIN)` routes) don't consult the session. A revoked
  ADMIN's access token still works there until it expires (≤ 15 min). This is the existing
  behaviour of every user token (plan F-7), and it grants no MEM permission.
- Deactivating a user still doesn't end their sessions (F-7). Permission-gated routes refuse
  them anyway, because the verifier requires an active account.

## 8. Seed

- `seed-admin-permissions.ts` gives the designated seed ADMIN (`SEED_DATA.USERS.ADMIN`,
  `admin@citymarket.com`) every permission it has **never** held, with one SYSTEM audit row
  each.
- Idempotent. Existing rows, held or revoked, are left alone, so re-seeding never undoes a
  revocation.
- Does nothing if that account is missing, inactive or not an ADMIN.
- Runs as part of `db:seed` (fresh database) and on its own as
  `npm run db:seed:admin-permissions`.
- No other account is ever granted anything. ADMINs created later (by admin-service through
  `/register`) start with none.

## 9. Preproduction steps (not performed)

1. **Schema:** the two tables are `CREATE TABLE IF NOT EXISTS`. They are created on the next
   `docker compose up` by `db-init` (`docker/mysql/init-schemas.sh`), or with `npm run db:init`
   in auth-service. A reset is not needed.
2. **Seed admin on the existing database:** `db-seed` skips all seeds once users exist, so
   run once, with the rebuilt image:
   `docker compose build db-seed && docker compose run --rm --no-deps -e DB_NAME=auth_db db-seed node /app/services/auth-service/dist/infrastructure/database/seed-admin-permissions.js`
   (the image's `CMD` is replaced; MySQL must be running). Or, from the host,
   `cd services/auth-service && npm run db:seed:admin-permissions` with the DB variables.
   Alternatively, reset auth_db (D-1) and let the fresh-database seed run.
3. **Rebuild and recreate** auth-service. The other services only need a rebuild when they
   start using `requirePermission`.
4. Existing ADMIN sessions keep tokens without `perms` until their next refresh; permission
   routes answer 401 `invalid_permission_claim` until then.

## 10. Cross-service verification (P1-06 prerequisite)

marketing-service enforces `requirePermission` through auth-service, which alone can read
auth_db. Its own checks only reject early; **auth-service makes the final decision**, from the
original access token and auth_db as they are at that moment.

### Endpoint (auth-service, internal only)

```
POST /internal/admin-permissions/check
Authorization: Bearer <service token of marketing-service-id, scope marketing>
{ "accessToken": "<the ADMIN's access token, exactly as received>", "permission": "APP_CONTROL" }
```

| Answer | When |
|---|---|
| 200 `{decision, userId, sessionId, permission}`, `Cache-Control: no-store` | a verdict about the forwarded token |
| 401 | no caller token, or an invalid one |
| 403 `insufficient_permissions` | a user token (ADMIN included), or any service token that is not exactly client `marketing-service-id` **and** scope `marketing` |
| 403 `permission_not_checkable` | `ADMIN_PERMISSIONS_MANAGE` (not checkable by marketing) |
| 400 `invalid_permission`, `invalid_access_token` | not an exact enum name; token missing, not a string, or over 8 KB |
| 5xx | auth_db unavailable: never a verdict |

Decisions: `ok`, `token_invalid` (userId/sessionId `null`), `session_invalid`,
`permission_missing`. Caller problems are never a 200, so they can't be mistaken for a verdict.

**Caller identity:** both the client id and the scope must match exactly. auth-service pins
`marketing-service-id`, and refuses to start unless that id is registered with scope
`marketing` (`MARKETING_SERVICE_CLIENT_ID`). auth-service signs both claims, so a caller
can't choose them.

**User identity** comes only from the forwarded token: `jwt.verify` with
`JWT_ACCESS_SECRET` and `algorithms: ["HS256"]`, unexpired, string `userId`/`sessionId`, a
`role`, and none of the service-only claims (`scope`, `sub`, `aud`, `iss`, `jti`). Otherwise
the decision is `token_invalid`; this covers `alg: none`, HS512, a token signed with the
service key, and a service token. Fields in the body, query or headers that name a user,
session, role or permissions are ignored. The decision is `checkAccess` (§4): the session is
live and owned by that user, the database role is ADMIN, the account is active, and the
permission is held now. The token's `role` and `perms` claims don't decide anything.

### marketing-service verifier

`services/marketing-service/src/infrastructure/http/auth-permission.verifier.ts`, wired in
`server.ts` and passed to admin/internal route builders as `ctx.permissionVerifier`. Without
it (`createApp` with no verifier), every gated request fails closed with 503.

1. `authenticate` + the admin router's ADMIN guard + `requirePermission`'s claim checks
   (early rejection; no call to auth-service).
2. POST as above, with the same raw bearer token `authenticate` verified (`bearerToken()`).
3. **Allowed only** on 200, `success: true`, a known decision `ok`, and an echo of exactly the
   same `userId`, `sessionId` and `permission`.

| Outcome | Result |
|---|---|
| `token_invalid` / `session_invalid` / `permission_missing` | 401 `unauthorized` / `session_revoked` / `stale_permission_claim` |
| 401 from auth-service | drop that cached service token, fetch a new one, retry **once**; a second 401 → 503 |
| 403 from auth-service | 503, no retry, `SECURITY/CONFIG` error logged |
| timeout (2 s for the whole check, token fetch and retry included; `PERMISSION_CHECK_TIMEOUT_MS`), network error, other status, redirect, malformed body, unknown decision, echo mismatch (logged as `SECURITY`) | 503 `permission_check_unavailable` |

No permission result is cached: a revoked permission or session is refused on the next
request. Only marketing's own service token is cached (`ServiceAuthenticator`, with the new
`invalidate(token?)`). Logs carry reason codes only, never a user token, a service token or a
request body.

Config: `AUTH_SERVICE_URL` (Compose: `http://auth-service:3001`; default
`http://localhost:3001`) and `PERMISSION_CHECK_TIMEOUT_MS` (default 2000).

### Edge

`/api/v1/auth/internal*` is never reachable from outside:

- nginx (all three configs): `location ~* ^/api/v1/auth/*internal { return 404; }`, a regex,
  so it wins over the `/api/v1/auth` prefix location and matches the normalized URI (`//`,
  `./`, `../`, `%`-encodings, mixed case). `/*` rather than `/+`: the auth location's rewrite
  makes the slash optional, so `/api/v1/authinternal/...` would otherwise reach auth-service
  as `/internal/...`.
- api-gateway: an app-level `blockPathPrefixes(["/api/v1/auth/internal"])` and `/internal`
  under the `/auth` mount (lenient decoding, so every existing auth path is proxied as
  before).
- auth-service: the exact-caller guard above.

The marketing public endpoint never calls auth-service.

### Deployment (not performed)

Rebuild shared, auth-service, marketing-service and nginx (and the dev api-gateway), then
recreate auth-service, marketing-service and nginx. No schema change; the P1-02 preproduction
steps (§9) still apply.
