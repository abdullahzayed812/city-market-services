# MEM P1-18: Application Integration: Implementation Guide

Audit: `docs/mem/mem-p1-18-application-integration-audit.md` (P1-18.1). Final report: `docs/mem/mem-p1-18-final-report.md`.
Backend contract: `docs/mem/mem-public-app-config.md`. Backend enforcement (503 `app_unavailable`): `docs/mem/mem-p1-08-backend-enforcement.md`.

This guide describes how the seven gated client apps consume App Experience: the public app config, the gate UI, refreshes, cache and the 503 `app_unavailable` path. All work is in the working tree, uncommitted (2026-12-09).

| Stage | Scope | Status |
|---|---|---|
| P1-18.2 | Decisions and repository boundaries (§1, §2) | Done |
| P1-18.3 | Shared pure core in `@city-market/shared` (node:test, `test:tz`) (§3) | Done |
| P1-18.4 | React Native module in `@city-market/mobile-ui` (Jest) (§4) | Done |
| P1-18.5 | Customer mobile pilot (§6) | Done |
| P1-18.6 | Vendor and Delivery mobile (§6) | Done |
| P1-18.7 | Courier mobile: COURIER ↔ FREE_COURIER, Jobs tab (§6) | Done |
| P1-18.8 | Headless web store plus Customer web, including the PWA (§5, §6) | Done |
| P1-18.9 | Vendor and Delivery dashboards (cross-origin) (§5, §6) | Done |
| P1-18.10 | Admin mobile and Admin web stay exempt (§6) | Verified |
| P1-18.11 | Acceptance and documentation (final report) | Done; some live items need an authorized restart (final report §E, §F) |

---

## 1. Approved decisions (P1-18.2)

| # | Decision |
|---|---|
| A-1 | Seven gated apps: Customer mobile and web (`CUSTOMER`), Vendor mobile and web (`MERCHANT`), Delivery mobile and web (`DELIVERY_OFFICE`), Courier mobile (`COURIER` → `FREE_COURIER`). Admin mobile and Admin web are **exempt**: no config fetch, no gate. |
| A-2 | Test runners: node:test for `shared`; Jest for `mobile-ui` and the mobile apps (Customer's RN toolchain); Vitest + React Testing Library + jsdom for web. |
| A-3 | Refresh triggers: startup; foreground or visible tab; every `refreshIntervalSeconds` (300 s, ±10% jitter) while active; 503 `app_unavailable`; socket `APP_CONFIG_CHANGED`. The socket only speeds things up; correctness never depends on it. |
| A-4 | Startup waits **at most 2 s**, then fails open. A valid cache is honored, and the fetch continues in the background. |
| A-5 | Cache expiry is the earliest of `fetchedAt + maxStaleSeconds`, `effective.endsAt` (RULE) and `nextTransitionAt` (RULE/DEFAULT). A corrupt, wrong-key or wrong-schema cache is discarded and removed. |
| A-6 | Web uses `fetch` with `cache: 'no-cache'` and `credentials: 'omit'`, plus a single `Accept` header, so the GET stays a CORS-simple request with no preflight. Mobile sends `Cache-Control: no-cache`, `Pragma: no-cache` and `If-None-Match`. |
| A-7 | CORS: `exposedHeaders: ["ETag", "Retry-After"]` on marketing-service and the gateway. `X-App-*` request headers are already accepted, because `cors()` reflects `Access-Control-Request-Headers`. |
| A-8 | No automatic reload when `configVersion` changes (the audit's D-7 was dropped). |
| A-9 | No NetInfo and no new network-status dependency. Web listens for the browser `online` event. |
| A-10 | Minimal socket changes: subscribe, validate, ignore other keys, dedupe by `eventId`, refresh. |
| A-11 | Announcements show only when the app is not blocked and is inside the announcement's window. Dismissal persists per `ruleId` and only for dismissible announcements. |
| A-12 | Built-in Arabic and English text for emergency, force update and fallbacks. RTL and LTR layouts. |
| A-13 | Every 503 is checked for `message === "app_unavailable"`. Other 503s (for example `app_config_unavailable`) are not app blocks. |
| A-14 | `X-App-Key`, `X-Platform` and `X-App-Version` describe the client only. They are never trusted for authorization, and the backend's own enforcement (P1-08) is unchanged. |

Design choices made during implementation:

- **D-18.1** The `nextTransitionAt` expiry applies only to sources RULE and DEFAULT. EMERGENCY and FORCE_UPDATE outrank rules, so a rule edge cannot end them.
- **D-18.2** A cached FORCE_UPDATE is re-evaluated locally against the installed version, so updating the app clears it without waiting for the network.
- **D-18.3** Under the overlay, active-work routes stay usable: the app stays mounted, and a "Continue current work" button navigates to the allowlisted entry route.
- **D-18.4** The axios helper replaces the 503 message with localized text, keeps `code: "app_unavailable"` and sets `error.appUnavailable = true`. Existing screens that show `response.data.message` therefore show readable text with no per-screen change.
- **D-18.5** The Courier key starts as COURIER. That covers signed-out users and the time before the profile loads, as decided in D-5. After that it follows the server's `courierType`.

## 2. Repository boundaries

| Area | Repository | Notes |
|---|---|---|
| `shared/`, `api-gateway/`, `services/marketing-service/`, `web/*`, `package-lock.json`, `docs/mem/` | root repo (`develop`) | Uncommitted. The lockfile change only adds packages (73 added, 0 removed or changed). |
| `mobile/Customer`, `mobile/Vendor`, `mobile/Delivery`, `mobile/Courier` | their own existing local repos | Uncommitted. They were clean before P1-18. |
| `mobile/shared-ui` | new local repo (approved): no remote, no commits | Every file is untracked. |
| `mobile/Admin` | new local repo (approved): no remote, no commits | Not modified by P1-18. |

## 3. Shared core (`@city-market/shared`)

Pure, framework-free modules, all importable from React Native and the browser:

| File | Contents |
|---|---|
| `src/utils/app-experience/client-config.ts` | Strict parser for the public response (`parsePublicAppConfig[Response]`); cache records (`createCacheRecord`, `renewCacheRecord`, `parseCacheRecord`, skew from `serverTime`); expiry (`cacheExpiresAt`, `isCacheValid`); `evaluateAppExperience` → `AppExperienceView`; force-update comparison; announcement visibility; scheduling (`failureBackoffMs`, `nextRefreshAt`, `transitionFetchAt`, `nextWakeAt`); request helpers (`buildAppConfigPath`, `buildAppExperienceHeaders`, `parseRetryAfter`, `isAppUnavailableResponse`); socket payload parsing; route matching (`matchesRoute`, `decideGate`). |
| `src/utils/app-experience/client-text.ts` | Built-in ar/en text, `localizeGateContent`, `localizeAnnouncement`, countdown formatting. |
| `src/utils/app-experience/client-controller.ts` | `AppExperienceController`, the single runtime store. It has injected fetch, storage, clock and timers; idempotent `start()` with ready ≤ 2 s; single-flight refresh with one queued follow-up; `setActive`; `setAppKey` with a generation counter; `handleSocketEvent`, `handleApiResponse` and `dismissAnnouncement`; and a fingerprint so an unchanged view never republishes. |
| `src/utils/app-experience/client-axios.ts` | `attachAppExperienceToAxios` (request headers plus 503 handling) and `isAppUnavailableError`. |
| `src/web/app-experience.ts` (`@city-market/shared/web`) | Browser adapter: localStorage with an in-memory fallback; `fetch` transport; listeners for `visibilitychange`, `online` and `pageshow` (bfcache). |

Storage keys: `citymarket:appcfg:v1:<KEY>` (cache) and `citymarket:appcfg:dismissed:v1:<KEY>` (dismissals, newest 50).

Strictness: an unknown mode or source, a `blocking` value that contradicts the mode, a FORCE_UPDATE without its data (or force-update data on another mode), zone-less instants and a wrong `appKey` are all rejected. A rejected answer counts as a failed request, and the client falls back to its valid cache or to NORMAL. Unknown extra fields are dropped. All time math uses absolute epoch milliseconds, and `test:tz` runs the suite under 4 time zones, including offsets of :30 and :45 minutes and +14.

## 4. React Native module (`@city-market/mobile-ui`, `src/appExperience/`)

| Export | Purpose |
|---|---|
| `createMobileAppExperience({ appKey, version, getApiBaseURL, storage })` | Controller with the RN transport: no-cache headers plus `If-None-Match`, `Platform.OS`, AsyncStorage. |
| `AppExperienceProvider` | Starts the controller. AppState `active` calls `setActive(true)`, which triggers one refresh; `background` stops polling; iOS `inactive` is ignored. |
| `useAppExperience`, `useAppExperienceController` | `useSyncExternalStore` snapshot and the controller. |
| `AppExperienceGate` | Wraps the app root and takes `routeName`, `allowlist`, `language`, `onOpenActiveWork`, `activeWorkAvailable` and the insets. Before the controller is ready it renders the children; the app's splash covers that wait. |
| `AppExperienceScreen`, `AppExperienceBanner`, `AppExperienceLimitedNotice` | Maintenance, coming soon (with countdown), emergency, force update (opens the store URL), CTA and retry; the announcement banner; the limited notice. |

When blocked, the children stay mounted with `pointerEvents="none"` and are hidden from accessibility, and the screen is drawn over them.

Jest runs on Customer's toolchain (`jest.config.cjs`, `babel.config.cjs`), with react and react-native pinned to one copy. shared-ui installs no React of its own, so Admin's tests keep a single React. tsconfig maps `@city-market/shared` to `../../shared/dist`, so **build `shared` before building `mobile-ui`**.

## 5. Web store and gate (P1-18.8, P1-18.9)

Each web app has:

- `src/lib/appExperience.ts`: `createWebAppExperience({ appKey, apiBaseUrl: API_BASE_URL })`, `ACTIVE_WORK_PATHS`, `ACTIVE_WORK_HOME` and the `useAppExperience` hook.
- `src/components/AppExperienceGate.tsx`: the gate, using the app's own `Button` (customer `components/ui/Button`, dashboards' shadcn `components/ui/button`) and lucide-react icons. While blocked, the app stays mounted inside `display:none` and `inert`, and a full-page `role="alertdialog"` screen with `dir`/`lang` is shown. Until ready (≤ 2 s) it shows a spinner.
- `main.tsx` calls `void webAppExperience.start()` before the first render.
- The gate wraps every route, login and register included: Customer in `app/Router.tsx` (`AppRouter`), dashboards in `App.tsx` (`AppExperienceBoundary` inside `BrowserRouter`).
- `@city-market/shared` is declared as a direct dependency (`^1.0.0`; the workspace symlink is unchanged). Vitest, jsdom 26, RTL 16 and @testing-library/dom 10 were chosen because they support Node 20.
- PWA: `public/firebase-messaging-sw.js` already skips `/api/` requests, so the config request never goes through the service worker cache. No service-worker change was needed.

## 6. Per-app status

| App | Key | Allowlist (active work) | "Continue current work" goes to | Notes |
|---|---|---|---|---|
| Customer mobile | CUSTOMER | `Orders`, `OrderDetails`, `ReviewProposals` | `Main › Orders` | Splash waits for `ready` (≤ 2 s, within the existing 2 s splash). |
| Vendor mobile | MERCHANT | `OrdersList`, `OrderDetails` | `Main › OrdersTab › OrdersList` | |
| Delivery mobile | DELIVERY_OFFICE | `DeliveriesList`, `DeliveryDetails` | `Main › DeliveriesTab › DeliveriesList` | |
| Courier mobile | COURIER / FREE_COURIER | `Deliveries`, `DeliveryDetails` | `Courier › Tabs › Deliveries` | `syncCourierAppKey(profile)` in `CourierGate`; resets to COURIER on sign-out. The Jobs tab is hidden while FREE_COURIER `blocking && blockNewWork` (`isJobsTabBlocked`). |
| Customer web | CUSTOMER | `/orders`, `/orders/:orderId`, `/orders/:orderId/proposals` | `/orders` | Same origin; PWA. |
| Vendor web | MERCHANT | `/orders` | `/orders` | Cross-origin (`vendor.` subdomain): needs the CORS expose change deployed. |
| Delivery web | DELIVERY_OFFICE | `/deliveries` | `/deliveries` | Cross-origin (`delivery.` subdomain). |
| Admin mobile | none | none | none | Exempt: no fetch, no gate (verified by grep; its 19 tests pass). |
| Admin web | none | none | none | Exempt: no fetch, no gate (verified by grep). |

Wiring in every gated app:

- `apiClient` calls `attachAppExperienceToAxios(apiClient, appExperience, { getLanguage: () => i18n.language })`.
- The socket provider adds `on("APP_CONFIG_CHANGED", payload => appExperience.handleSocketEvent(payload))`.
- The root is wrapped in the provider (mobile) or the controller is started in `main.tsx` (web).

## 7. Contract and headers

- Request: `GET {API}/marketing/public/app-config/<KEY>?platform=<android|ios|web>[&version=<installed>]`. Web never sends a version, and no Authorization header is sent.
- On normal API calls: `X-App-Key`, `X-Platform` and `X-App-Version` (mobile only; dropped when the value would be refused). These are context only (A-14).
- Responses: `200` with `Cache-Control: public, max-age≤30` and a strong `ETag`; `304` on a matching `If-None-Match`; errors are `no-store`; `503 app_config_unavailable` comes with `Retry-After: 30`.
- `services/marketing-service/src/__tests__/client-contract.test.ts` feeds the real endpoint's answers for every mode through the shared client parser, and checks the CORS exposure and the `X-App-*` preflight.

## 8. Cache, polling, socket, startup

| Event | Behavior |
|---|---|
| Start | Read the cache: keep it if valid, otherwise remove it. Fetch, sending `If-None-Match` when a cache exists. `ready` becomes true at the first answer or after 2 s. |
| 200 | Parse, store, re-evaluate. |
| 304 | Renew `fetchedAt` only. |
| Failure | Backoff of 15 s doubling up to 5 min, or `Retry-After` when that is longer (capped at 1 h). Keep the valid cache, otherwise NORMAL. |
| While active | Refresh every `refreshIntervalSeconds` ±10%. The timer also wakes at cache expiry and announcement edges (at most every 60 s). It fetches 1 s after `nextTransitionAt`. |
| Background / hidden tab | No polling. Returning to the foreground or a visible tab triggers one refresh. |
| `APP_CONFIG_CHANGED` | Validate, ignore other keys, dedupe by `eventId` (last 100 kept), then refresh. During an in-flight request, exactly one follow-up is queued. |
| 503 `app_unavailable` | Refresh, at most once every 5 s. |
| Retry button | Refresh, at most once per second. |
| Request timeout | 10 s (`AbortController`). |

## 9. Testing

| Package | Command | Result (2026-12-09) |
|---|---|---|
| `shared` | `npm test`, `npm run test:tz`, `npm run typecheck`, `npm run build` | 345/345; 4 zones × 285/285; OK; OK |
| `services/marketing-service` | `npm test`, `npm run typecheck` | 313/313 (8 new contract tests); OK |
| `api-gateway` | `npm test`, `npx tsc --noEmit` | 28/28; OK |
| `mobile/shared-ui` | `npm test`, `npx tsc --noEmit`, `npm run build` | 14/14; OK; OK |
| Customer / Vendor / Delivery / Courier mobile | `npx jest __tests__/appExperience.test.tsx`, `npx tsc --noEmit` | 4 / 4 / 4 / 8 pass; tsc clean (Vendor: 2 errors that already exist at HEAD) |
| Admin mobile | `npx jest`, `npx tsc --noEmit` | 19/19; clean |
| Customer / Vendor / Delivery web | `npm test`, `npm run build` | 14/14 each; build OK |

The template `__tests__/App.test.tsx` in the four gated mobile apps fails **at HEAD as well** (`AsyncStorage is null`, checked on a `git archive HEAD` copy). With the new `jest.setup.js` it gets further and then stops on untransformed native modules such as `react-native-config`. It was left as is and not weakened.

## 10. Troubleshooting

| Symptom | Check |
|---|---|
| Dashboard never leaves NORMAL in production | The browser console shows a CORS error on `/marketing/public/app-config/…`. The gateway or marketing-service is missing `exposedHeaders`, or `ALLOWED_ORIGINS` lacks the dashboard origin. |
| Gate stays after maintenance ended | Look at the cache key `citymarket:appcfg:v1:<KEY>` (localStorage or AsyncStorage). It expires by itself at `endsAt`/`nextTransitionAt`. Pressing Retry asks the server. |
| Courier sees the wrong gate | Check `appExperience.getAppKey()` against the profile's `courierType`. The key is COURIER until the profile loads. |
| A 503 shows "service unavailable" text | Only `message: "app_unavailable"` is localized. Other 503s are real outages (A-13). |
| Announcement does not come back | It was dismissed. Clear `citymarket:appcfg:dismissed:v1:<KEY>`, or publish it as a new rule (a new `ruleId`). |

## 11. Rollback

The change is client-only apart from the two CORS lines, and every piece is removable on its own:

1. Remove the gate wrapper (mobile `RootNavigator`, web `Router.tsx`/`App.tsx`) and the provider or `start()` call. The app then behaves exactly as before.
2. Remove the `attachAppExperienceToAxios` line from each API client. The backend still answers 503 `app_unavailable` and the generic error path shows it.
3. Remove the `APP_CONFIG_CHANGED` listener.
4. Revert `exposedHeaders` in `api-gateway/src/app.ts` and `services/marketing-service/src/app.ts`. This is harmless, because no other client reads those headers.

No database or schema change belongs to P1-18.

## 12. Limitations

- Every mobile build reports version `1.0` (F-4, still open), so FORCE_UPDATE cannot tell builds apart until versioning is fixed.
- The Courier key is COURIER before the profile loads. A FREE_COURIER-only block therefore appears only after the profile query returns.
- Web dashboards depend on the CORS expose change being deployed. Without it they still work, but they cannot read the `ETag` or `Retry-After` headers.
- Mobile has no network-status listener (A-9): reconnecting relies on the next poll, on foregrounding or on Retry.
