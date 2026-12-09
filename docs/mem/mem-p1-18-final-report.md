# MEM P1-18: Application Integration: Final Report

Date: 2026-12-09 · Branch: `develop` (HEAD `a5d0ac8`, unchanged) · Nothing committed, staged or pushed in any repository.
Implementation guide: `docs/mem/mem-p1-18-application-integration.md`. Audit: `docs/mem/mem-p1-18-application-integration-audit.md`.

## A. Implementation summary

P1-18.2 through P1-18.11 are implemented. All seven gated apps (Customer, Vendor and Delivery on mobile and web, plus Courier mobile) now:

1. Load their public app config at startup. They wait at most 2 s, then fail open, honoring a valid cache.
2. Refresh on foreground or a visible tab, every 5 minutes while active, at scheduled transitions, on the socket `APP_CONFIG_CHANGED` event and on a 503 `app_unavailable`.
3. Show a gate: maintenance, coming soon with countdown, emergency, or force update with a store link. Allowlisted active-work screens stay usable when `allowActiveWork` is set, and an announcement banner appears while the app is not blocked.
4. Send `X-App-*` context headers. These are never used for authorization.
5. Turn a 503 `app_unavailable` into localized Arabic or English text.

All logic lives in one pure, tested core in `@city-market/shared`. React Native gets a provider and gate in `@city-market/mobile-ui`. Each web app has a small store and a gate built from its own UI kit.

The only backend change is CORS `exposedHeaders: ["ETag", "Retry-After"]` on marketing-service and the gateway, so cross-origin dashboards can read them. Courier follows the server profile (COURIER ↔ FREE_COURIER) with per-key cache isolation, and its Jobs tab is hidden during a FREE_COURIER `blockNewWork`. Admin mobile and Admin web stay exempt.

## B. Files changed

**Root repo**

| Area | Files |
|---|---|
| shared (new) | `src/utils/app-experience/client-config.ts`, `client-text.ts`, `client-controller.ts`, `client-axios.ts`; `src/web/app-experience.ts`; tests `src/utils/app-experience/__tests__/client-config.test.ts`, `client-controller.test.ts`, `client-fixtures.ts`, `src/web/__tests__/app-experience.test.ts` |
| shared (modified) | `src/utils/app-experience/index.ts` (+exports), `src/web/index.ts` (+export), `package.json` (test globs), `tsconfig.test.json` (+`src/web/**/*`) |
| api-gateway | `src/app.ts` (CORS `exposedHeaders`) |
| marketing-service | `src/app.ts` (CORS `exposedHeaders`; the file's other hunks are P1-08 work); new `src/__tests__/client-contract.test.ts` |
| web/customer | new `src/lib/appExperience.ts`, `src/components/AppExperienceGate.tsx`, `src/__tests__/appExperience.test.tsx`, `vitest.config.ts`; modified `src/main.tsx`, `src/app/Router.tsx`, `src/services/api/apiClient.ts`, `src/hooks/useSocket.ts`, `package.json`, `tsconfig.node.json` |
| web/vendor-dashboard, web/delivery-dashboard | new `src/lib/appExperience.ts`, `src/components/AppExperienceGate.tsx`, `src/__tests__/appExperience.test.tsx`, `vitest.config.ts`; modified `src/main.tsx`, `src/App.tsx`, `src/services/api/client.ts`, `src/contexts/SocketContext.tsx`, `package.json`, `tsconfig.node.json` |
| root | `package-lock.json`: additive only (73 packages added, 0 removed, 0 version changes) |
| docs | `docs/mem/mem-p1-18-application-integration.md`, `docs/mem/mem-p1-18-final-report.md` |

**mobile/shared-ui** (local repo, untracked): new `src/appExperience/mobile.ts`, `AppExperienceProvider.tsx`, `AppExperienceGate.tsx`, `__tests__/appExperience.test.tsx`, `jest.config.cjs`, `babel.config.cjs`; modified `src/index.ts` (+exports), `tsconfig.json` (`@city-market/shared` path, tests excluded), `package.json` (`test`, `typecheck` scripts).

**mobile/Customer, Vendor, Delivery, Courier** (each in its own repo): new `src/app/appExperience.ts`, `__tests__/appExperience.test.tsx`, `jest.setup.js`; modified `App.tsx`, `src/navigation/RootNavigator.tsx`, `src/services/api/apiClient.ts`, `src/app/SocketContext.tsx`, `jest.config.js`.

## C. Repository boundaries

- Root repo: changes only in the paths listed above. Other uncommitted user work was left untouched: the `docs/` deletions and reorganization, P1-08 files and the delivery and order service changes. Nothing was reset, cleaned, stashed or checked out. Baselines were taken from `git archive HEAD` copies in the session scratchpad and from `git show HEAD:<file> | eslint --stdin`.
- The four gated mobile repos were clean before and now contain only the files above.
- `mobile/shared-ui` and `mobile/Admin` are local repos with no remote and no commits. Admin files were not modified.
- No database, Docker, environment or production configuration change. No service restart, deploy or publish.

## D. Test evidence (2026-12-09, final sweep)

| Package | Result |
|---|---|
| shared `npm test` | 345 / 345 pass |
| shared `npm run test:tz` (UTC, America/St_Johns, Asia/Kathmandu, Pacific/Kiritimati) | 285 / 285 in each zone |
| shared `typecheck`, `build` | OK |
| marketing-service `npm test`, `typecheck` | 313 / 313 (8 new contract tests), OK |
| api-gateway `npm test`, `tsc` | 28 / 28, OK |
| mobile-ui `npm test`, `tsc`, `build` | 14 / 14, OK, OK |
| Customer / Vendor / Delivery / Courier mobile wiring tests | 4 / 4 / 4 / 8 pass |
| Mobile `tsc --noEmit` | Customer, Delivery, Courier clean. Vendor has 2 errors in `OrderPreparationModal.tsx`, identical at HEAD. |
| Mobile lint (changed and new files) | Same problem count as HEAD for every app (Customer 3, Vendor 3, Delivery 3, Courier 15); no new problems |
| Admin mobile `jest`, `tsc` | 19 / 19, clean (unaffected by the mobile-ui exports) |
| Customer / Vendor / Delivery web `vitest`, `build` | 14 / 14 each, build OK |
| Web lint (new files) | Clean. Problems in modified files predate this work: `git show HEAD` gives the same findings. |
| Live, read-only: shared parser against `http://localhost/api/v1` | 15 / 15 PARSED (5 keys × web/android/ios). ETag present and 304 on revalidation. ADMIN gives 404 `unknown_app_key`, `no-store`. |

Pre-existing failure, not counted as a regression: the template `__tests__/App.test.tsx` in the four gated mobile apps fails at HEAD (`AsyncStorage is null`).

## E. Acceptance matrix

| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | Startup with a hanging request: ready at exactly 2 s, NORMAL, fetch continues | PASS | controller test "hanging request" |
| 2 | Startup honors a valid cached block; expired or corrupt cache never shown, corrupt one removed | PASS | controller tests |
| 3 | Fail open on network error, invalid body, 5xx | PASS | controller tests |
| 4 | Every mode parses from the real endpoint code (NORMAL+announcement, MAINTENANCE, EMERGENCY, FORCE_UPDATE android/ios, COMING_SOON) | PASS | `client-contract.test.ts` |
| 5 | Every key parses from the live local stack | PASS (NORMAL only) | live read-only check |
| 6 | Blocking modes from the live stack | NOT TESTED | Needs admin rules or emergency in the running environment; not done without authorization |
| 7 | Cache expiry: maxStale, endsAt, nextTransitionAt, earliest wins, exact boundaries, skew, DST and offsets | PASS | config tests, `test:tz` |
| 8 | Scheduled NORMAL→MAINTENANCE and MAINTENANCE→NORMAL while open, with no socket | PASS | controller "expiry and transitions" |
| 9 | Polling every 5 min while active; none in background or hidden tab; one refresh on resume | PASS | controller and web adapter tests |
| 10 | Socket: right key refreshes; duplicate and other-key events ignored; single flight with one follow-up | PASS | controller tests; app wiring tests (listener registered) |
| 11 | 503 `app_unavailable`: localized, `code` kept, throttled refresh; other 503s untouched | PASS | controller, axios and per-app tests |
| 12 | `X-App-*` headers on API requests (mobile with version, web without) | PASS | per-app tests |
| 13 | Gate UI: screen, inert hidden app, limited notice on allowlisted routes, continue-current-work navigation, allowActiveWork=false blocks all | PASS | mobile-ui and web tests |
| 14 | Arabic RTL and English LTR; emergency and force update use built-in text | PASS | mobile-ui and web tests |
| 15 | Force update: store link opens; cleared when installed ≥ min | PASS | mobile-ui test; config tests |
| 16 | Announcement: window edges, hidden while blocked, dismissal persists per ruleId, new rule shows again | PASS | config, controller, UI tests |
| 17 | Courier COURIER ↔ FREE_COURIER from the profile; no cache or state leak; late answers for an old key dropped | PASS | controller key-switch tests; Courier tests |
| 18 | Courier Jobs tab hidden during a FREE_COURIER blockNewWork | PASS (unit and source) | `isJobsTabBlocked` tests. Not checked on a device. |
| 19 | Login and register gated (web and mobile) | PASS | web test "login is gated too"; gate wraps the whole navigator |
| 20 | CORS: ETag and Retry-After exposed; preflight with `X-App-*` allowed | PASS (in process) | contract test against marketing `createApp` |
| 21 | CORS on the running stack | NOT TESTED | Running containers predate the change; needs an authorized rebuild or restart |
| 22 | Cross-origin dashboards read the config in a real browser | NOT TESTED | Depends on 21 |
| 23 | PWA: config request bypasses the service worker | PASS (by inspection) | `firebase-messaging-sw.js` returns early for `/api/` |
| 24 | Admin mobile and Admin web exempt | PASS | grep: no fetch, no gate; Admin 19/19 |
| 25 | Real devices (Android/iOS) and real browsers end to end | NOT TESTED | No device or browser session in this run |
| 26 | Builds: shared, mobile-ui, 3 web apps | PASS | final sweep |

No scenario FAILED.

## F. Remaining issues

1. **Needs your authorization:** rebuild and restart `api-gateway` and `marketing-service` so the running stack serves `Access-Control-Expose-Headers: ETag,Retry-After` (rows 21 and 22). Production also needs the same deploy before the dashboards can read those headers.
2. Live blocking scenarios (row 6) and device or browser runs (row 25) need an admin rule or emergency in an environment you choose, and a device or browser session.
3. F-4 (still open): every mobile build reports version `1.0`, so FORCE_UPDATE cannot target builds yet.
4. Courier is COURIER until the profile loads (D-5). A FREE_COURIER-only block shows after the profile query returns.
5. Pre-existing and left alone: the mobile template `App.test.tsx` failures, Vendor mobile `OrderPreparationModal.tsx` type errors, and lint findings in modified files.
6. Build order: `shared` (dist) must be built before `mobile-ui`, and `mobile-ui` before the mobile apps bundle.

## G. Final Git state

- Root repo: branch `develop`, HEAD `a5d0ac8` (unchanged), 0 staged files. P1-18 changes are listed in B, and the other pre-existing uncommitted work is unchanged.
- `mobile/Customer` (HEAD `6f53dd1`), `mobile/Vendor` (`31f3ef5`), `mobile/Delivery` (`677fbe9`), `mobile/Courier` (`78ba31e`): HEADs unchanged, 0 staged, only the files in B.
- `mobile/shared-ui`, `mobile/Admin`: no commits, no remotes, 0 staged.
- No commit, push, remote creation, publish, deploy, restart, database or Docker change.
