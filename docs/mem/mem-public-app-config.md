# MEM P1-05: Public App Config API

How every gated CityMarket app reads its App Experience configuration (Coming Soon,
Maintenance, Force Update, Emergency, Announcement). Read-only, no authentication.

- Service: `marketing-service` (port 3013), route `GET /public/app-config/:appKey`.
- Public URL: `GET /api/v1/marketing/public/app-config/:appKey` (nginx and the dev api-gateway strip `/api/v1/marketing`).
- Resolution: the shared P1-01 resolver `resolveAppExperience()` (`shared/src/utils/app-experience/resolve.ts`). The service adds no resolution logic of its own.
- Plan: `docs/mem/mem-phase-01-plan.md` §2.1–2.4 and P1-05. The cache numbers are the approved Q-2 values.

## 1. Request

```
GET /api/v1/marketing/public/app-config/{appKey}?platform={platform}&version={version}
If-None-Match: "<etag>"        (optional)
```

| Part | Required | Rules |
|---|---|---|
| `appKey` (path) | yes | Exactly one of `CUSTOMER`, `MERCHANT`, `DELIVERY_OFFICE`, `COURIER`, `FREE_COURIER` (case-sensitive). Anything else → **404 `unknown_app_key`**. |
| `platform` | no | `android`, `ios` or `web`, any case, surrounding spaces trimmed. Any other value, an empty value, or a repeated parameter → **400 `invalid_platform`**. Missing → no version gating. |
| `version` | no | The installed app version (`versionName` / `CFBundleShortVersionString`). One value of 1–64 printable ASCII characters without spaces; otherwise → **400 `invalid_version`**. A well-formed value that is not a version (`banana`, `1.2.3.4`) is accepted and treated as *unknown*: force update is not applied (fail open), and every other mode is still served. Accepted versions: `[v]MAJOR[.MINOR[.PATCH]][-prerelease][+build]`, missing parts count as 0. |
| other query parameters | – | Ignored. |
| `Authorization` | – | Not needed and never evaluated: a bad or expired token does not change the answer. |

Only `GET` (and `HEAD`) are served. Other methods → 404.

Version gating applies only to `android` and `ios`. `web` has no minimum version.

## 2. App key mapping

| App | Key | Platform |
|---|---|---|
| Customer mobile / customer web | `CUSTOMER` | `android`/`ios` / `web` |
| Vendor (merchant) mobile / vendor web | `MERCHANT` | `android`/`ios` / `web` |
| Delivery office mobile / delivery web | `DELIVERY_OFFICE` | `android`/`ios` / `web` |
| Courier app, office courier, and before login | `COURIER` | `android`/`ios` |
| Courier app, freelance courier (`courierProfile.courierType === "FREELANCE"`) | `FREE_COURIER` | `android`/`ios` |
| Admin web / admin mobile | none: never gated, never call this endpoint | – |

Use `resolveCourierAppKey(profile)` from `@city-market/shared` in the Courier app (D-5). Keep
`COURIER` until the profile has loaded (no flash of another gate). The endpoint is public, so it
cannot and does not check which key a caller "really" is. Every key's configuration is public
information. Backend enforcement of `blockNewWork` (P1-08) keys on the caller's role/profile,
never on the key a client asked for.

## 3. Response

`200 OK`, `Content-Type: application/json`:

```json
{
  "success": true,
  "data": {
    "appKey": "COURIER",
    "configVersion": 4,
    "serverTime": "2030-03-01T12:00:00.000Z",
    "effective": {
      "mode": "MAINTENANCE",
      "source": "RULE",
      "blocking": true,
      "blockNewWork": true,
      "allowActiveWork": true,
      "ruleId": "6f1c…",
      "endsAt": "2030-03-01T14:00:00.000Z",
      "content": {
        "titleAr": "…", "titleEn": "Scheduled maintenance",
        "bodyAr": "…", "bodyEn": "We'll be back at 16:00.",
        "imageUrl": null, "countdownTo": null,
        "ctaLabelAr": null, "ctaLabelEn": null, "ctaUrl": null
      },
      "forceUpdate": null
    },
    "announcement": null,
    "upcoming": [
      { "ruleId": "a21e…", "mode": "ANNOUNCEMENT", "startsAt": "2030-03-02T08:00:00.000Z", "endsAt": null }
    ],
    "nextTransitionAt": "2030-03-01T14:00:00.000Z",
    "client": { "platform": "android", "version": "2.3.0" },
    "refreshIntervalSeconds": 300,
    "maxStaleSeconds": 7200
  }
}
```

| Field | Meaning |
|---|---|
| `appKey` | The requested key. |
| `configVersion` | Bumped on every admin change (debug/audit only; do not use it for caching). |
| `serverTime` | Server clock when the answer was computed (ISO-8601 UTC). Use it to correct for device clock skew. |
| `effective.mode` | `NORMAL`, `COMING_SOON`, `MAINTENANCE` or `FORCE_UPDATE`. Precedence: emergency > force update > maintenance > coming soon > normal. |
| `effective.source` | `EMERGENCY`, `FORCE_UPDATE`, `RULE` or `DEFAULT`. Decides the offline lifetime (§5). |
| `effective.blocking` | `true` for every mode except `NORMAL`. |
| `effective.blockNewWork` | The backend refuses new work (new orders, freelance claims) while true (P1-08). Always `false` for `FORCE_UPDATE`. |
| `effective.allowActiveWork` | Essential screens for work already in progress stay usable (plan §2.5). Always `true` for `FORCE_UPDATE` and emergencies. |
| `effective.ruleId`, `endsAt`, `content` | Set when `source` is `RULE`. `endsAt: null` means open-ended. Emergencies carry no content: show the app's built-in text. |
| `effective.forceUpdate` | Set when `mode` is `FORCE_UPDATE`: `{platform, minVersion, latestVersion, storeUrl}`. |
| `announcement` | The active announcement or `null`. It is independent of the blocking mode: show it only while `effective.blocking` is false. `dismissible` dismissals are remembered per `ruleId`. |
| `upcoming` | Up to 10 scheduled rules that start later, earliest first (`ruleId`, `mode`, `startsAt`, `endsAt`). Informational: a client never applies an upcoming rule on its own. |
| `nextTransitionAt` | Next instant a rule starts or ends, or `null`. The answer can't change from time alone before then. |
| `client` | The platform and the normalized version the server used (`version: null` = unknown, no gating). |
| `refreshIntervalSeconds` | 300: re-fetch interval while the app is open (§6). |
| `maxStaleSeconds` | How long, from fetch time, this answer may be used when the app cannot refresh (§5). |

Never part of the response: emergency reason, who set an emergency or edited a rule, rule
status or priority, audit records, raw min/latest versions and store links of other
platforms, timestamps of admin edits. The response is built field by field from an
allowlist (`application/dto/public-app-config.dto.ts`). A test scans every mode for
forbidden keys and values.

### Force update behaviour

`FORCE_UPDATE` is derived only from the platform's minimum version (Q-4) and always returns
`allowActiveWork: true` and `blockNewWork: false`. The client may hide normal and new-work UI,
but must keep the essential active-work routes (current orders, current deliveries), so that
work already in progress can be completed. The backend never refuses requests because of an
app version: it can't tell an old client from an updated one, and old builds don't send
version headers.

## 4. Errors

All error bodies are `{"success": false, "message": "<code>"}` with `Cache-Control: no-store`.

| Status | `message` | When | Client action |
|---|---|---|---|
| 400 | `invalid_platform` / `invalid_version` | Malformed parameter (§1) | Client bug: fix the request. Meanwhile behave as for 503. |
| 404 | `unknown_app_key` | Not one of the five keys | Client bug. |
| 404 | `route_not_found` | Any other path or method | – |
| 429 | `too_many_requests` | Per-IP rate limit; `Retry-After: <s>` | Behave as for 503, retry after `Retry-After`. |
| 503 | `app_config_unavailable` | The configuration could not be read (database unreachable and no snapshot in Redis, or the app's baseline row is missing); `Retry-After: 30` | Use the cache if still valid, else **NORMAL** (§5). |
| 500 | `Internal server error` | Unexpected failure | As for 503. |

Internal error details (database hosts, driver messages) are logged, never returned.

## 5. Caching

### HTTP (CDN, proxies, client HTTP stack)

- `Cache-Control: public, max-age=30`. The max-age is lowered to the seconds left until
  `nextTransitionAt`, so no HTTP cache holds an answer past a scheduled start or end.
- `ETag`: strong, a hash of the resolved payload without `serverTime` and `maxStaleSeconds`.
  It changes only when what the app must show changes, including a scheduled rule taking
  effect with no admin write. `If-None-Match` with a matching tag (also `W/"…"`, lists and `*`)
  → `304 Not Modified` with the same `ETag` and `Cache-Control`, no body.
- Different `platform` / `version` query strings are different resources.
- Errors, 404s and 429s are `no-store`.

### Server side

- Redis key `mem:appcfg:v1:{appKey}` holds a snapshot of the raw rows the resolver needs:
  the baseline (versions, store links, emergency mode and flag, `configVersion`) and the
  SCHEDULED rules that have not ended. Never a resolved answer, and no admin-only data.
  TTL 30 s. Admin writes (P1-06) delete it after their commit (only the affected app's key)
  and raise the app's version fence (`mem:appcfg:v1:{appKey}:fence`). A snapshot is stored
  only if no newer version is fenced (atomic), so a read that loaded rows before a commit
  can't store them after it. The config row is read before the rules for the same reason.
- The answer is computed on every request from the snapshot and the current time. An ended
  maintenance or emergency rule is therefore never served from a cache, and a rule
  starting at T applies from T with no write.
- Redis down → every request reads MySQL (one warning on the up-to-down transition). MySQL
  down → served from a valid snapshot when there is one, otherwise 503.
- Rule instants are read with `UNIX_TIMESTAMP()`, so they don't depend on the MySQL session
  time zone or the Node process time zone.

### Client cache and offline fallback (contract for P1-09 … P1-16; not implemented in this task)

Store the last 200 body with `fetchedAt` (device clock) and `skew = serverTime − device time
at fetch`. A cached answer is **valid until the earliest of**:

| Cached mode | Valid until |
|---|---|
| `MAINTENANCE` / `COMING_SOON` from a rule (`source: RULE`) | `fetchedAt + maxStaleSeconds` (the server already caps this at the rule's end and at 24 h) and `effective.endsAt` (server time, corrected by `skew`) |
| `MAINTENANCE` / `COMING_SOON` from an emergency (`source: EMERGENCY`) | `fetchedAt + maxStaleSeconds` (24 h) |
| `FORCE_UPDATE` | `fetchedAt + maxStaleSeconds` (7 days). **Re-evaluate locally against the installed version** on every start: if the installed version is ≥ `forceUpdate.minVersion` (`compareVersions` from `@city-market/shared`), the force update no longer applies, so updating the app clears the gate at once. |
| `NORMAL` | `fetchedAt + maxStaleSeconds` (24 h). An announcement is shown only inside its own `startsAt`…`endsAt` window. |

Rules:

1. **Fetch fails and no valid cache → NORMAL.** This covers network errors, timeouts, 5xx,
   429 and a corrupt or unreadable cache. Fail open.
2. Fetch fails and a valid cache exists → keep using the cache until it expires, then NORMAL.
3. An expired cached MAINTENANCE / COMING_SOON / EMERGENCY / FORCE_UPDATE is never shown.
4. Any successful 200 replaces the cache. A 304 renews `fetchedAt` only. The expiry stays
   capped by `effective.endsAt`, which a 304 doesn't change.
5. Never apply `upcoming` rules offline.
6. Every blocking screen has a Retry button that fetches again.

Refresh triggers: app start (after the splash), return to the foreground, **every 5 minutes
while open** (`refreshIntervalSeconds`), the `APP_CONFIG_CHANGED` socket event (P1-07: sent to
the app's sockets on every admin change and at every scheduled start/end that changes what the
app shows; `docs/mem/mem-app-experience-scheduler.md`; its `configVersion` is NOT bumped by a scheduled
boundary, so clients re-fetch on every event and rely on the ETag, never on `configVersion`), and any
API response `503 app_unavailable` (P1-08). Send `If-None-Match` with the cached ETag.

## 6. Rate limiting

- **Edge (first line):** nginx zone `marketing_public`, 120 requests/min per IP, burst 60,
  status 429 (all three nginx configs). In development the api-gateway applies its global
  per-IP limit.
- **Service (second line):** per IP, fixed window, in memory per instance:
  `PUBLIC_RATE_LIMIT_MAX` (default 300) per `PUBLIC_RATE_LIMIT_WINDOW_MS` (default 60000).
  It is higher than the edge's limit, so it matters only if the edge is bypassed.
  `/health` is not limited. The client IP is taken from `X-Forwarded-For` only through
  private-network proxies (`trust proxy: loopback, linklocal, uniquelocal`). A caller can't
  pick its own bucket by sending the header: only the address nginx appends counts.
- A normal app makes one request at start, one per foreground and one every 5 minutes, and
  304s are cheap. At the edge limit (120/min per IP), about 600 devices polling every 5
  minutes can share one address (for example a carrier NAT) before they are limited. A
  limited client falls back exactly as for a 503 (§5). If a larger NAT population is
  expected, raise the `marketing_public` zone rate.

## 7. Examples

```bash
# Normal
curl -s https://citymarket.tech/api/v1/marketing/public/app-config/CUSTOMER?platform=android\&version=1.4.0
# → 200 {"success":true,"data":{"appKey":"CUSTOMER","effective":{"mode":"NORMAL","source":"DEFAULT",…},…}}
#   Cache-Control: public, max-age=30   ETag: "kq3…"

# Conditional
curl -s -o /dev/null -w '%{http_code}\n' -H 'If-None-Match: "kq3…"' \
  https://citymarket.tech/api/v1/marketing/public/app-config/CUSTOMER?platform=android\&version=1.4.0
# → 304

# Force update (android minimum 2.0.0)
# → effective: {"mode":"FORCE_UPDATE","source":"FORCE_UPDATE","blocking":true,"blockNewWork":false,
#               "allowActiveWork":true,"forceUpdate":{"platform":"android","minVersion":"2.0.0",
#               "latestVersion":"2.3.1","storeUrl":"https://play.google.com/…"}, …}, "maxStaleSeconds":604800

# Emergency maintenance
# → effective: {"mode":"MAINTENANCE","source":"EMERGENCY","blocking":true,"blockNewWork":true,
#               "allowActiveWork":true,"content":null, …}, "maxStaleSeconds":86400

# Errors
curl -s …/public/app-config/ADMIN                         # 404 {"success":false,"message":"unknown_app_key"}
curl -s '…/public/app-config/CUSTOMER?platform=windows'   # 400 {"success":false,"message":"invalid_platform"}
# database unreachable, no snapshot                       # 503 {"success":false,"message":"app_config_unavailable"}, Retry-After: 30
```

## 8. Code

| Piece | File (in `services/marketing-service/src/`) |
|---|---|
| Route registration, no-store default, rate limit, 503 Retry-After | `presentation/routes/route-categories.ts` (`createPublicRoutes`) |
| Parameter validation, ETag / 304, Cache-Control | `presentation/controllers/public-app-config.controller.ts` |
| Snapshot cache, resolution, max-age / maxStale, ETag | `application/services/public-app-config.service.ts` |
| Public response allowlist | `application/dto/public-app-config.dto.ts` |
| Rule reads (UTC epoch, SCHEDULED, not ended) | `infrastructure/repositories/app-experience-rule.repository.ts` |
| Per-IP limit | `presentation/middlewares/public-rate-limit.middleware.ts` |
| Tests | `__tests__/public-app-config.test.ts`, `__tests__/database.mysql.test.ts`, `nginx/tests/marketing-edge-matrix.js` |

## 9. Known limitations

- Without Redis, every request reads MySQL (2 indexed queries). The edge rate limit is the
  bound.
- After an admin write, HTTP caches may serve the old answer for up to 30 s (`max-age`). The
  server-side snapshot is deleted after every admin write (P1-06, `docs/mem/mem-admin-app-experience.md` §8);
  if that delete fails, the snapshot's own 30 s TTL bounds the lag.
- The service rate limiter is per instance and in memory. Several replicas each allow the
  full limit.
- There is no last-known-good copy in process memory: with MySQL and Redis both unavailable,
  the endpoint answers 503 and clients fall back as in §5.
