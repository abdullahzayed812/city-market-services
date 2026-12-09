# MEM P1-18.1: Application Integration Audit

Read-only audit for P1-18 (Application Integration): how the nine CityMarket applications can consume
the public App Experience configuration (`GET /api/v1/marketing/public/app-config/:appKey`) and the
`APP_CONFIG_CHANGED` socket event, and react to them.

- Date: 2026-12-09
- Scope: inspection only. No code, configuration, dependency, database, Docker or Git change. This file is the only thing this task wrote.
- Related: `docs/mem/mem-public-app-config.md` (P1-05 contract), `docs/mem/mem-app-experience-scheduler.md` (P1-07 events), `docs/mem/mem-p1-08-backend-enforcement.md` (P1-08 enforcement), `docs/mem/mem-phase-01-plan.md` (P1-09 … P1-17 client plan).

**Labels used in this report**

- **[F] Verified fact:** seen in the repository, with its path.
- **[C] Conclusion:** reasoned from verified facts.
- **[U] Unknown:** needs investigation or a decision.

---

## 1. Executive summary

1. **[F] There are nine applications.** Five React Native 0.83.1 apps are under `mobile/`: Admin, Courier, Customer, Delivery, Vendor. Four Vite + React 19 apps are under `web/`: admin-dashboard, customer, delivery-dashboard, vendor-dashboard. `mobile/shared-ui` (`@city-market/mobile-ui`) is a shared library, not an app.
2. **[F] Only seven of the nine are gated.** By contract (`docs/mem/mem-public-app-config.md` §2, plan D-2), the two admin apps never call the endpoint and are never gated. The gateway gives admin sockets no app room (`services/websocket-gateway/src/app-experience-routing.ts`, `APP_KEYS_BY_ROLE`). For the admin apps, P1-18 means confirming that nothing was integrated. Their App Control *management* UI (P1-14/P1-15) is separate work.
3. **[F] None of the apps uses the system yet.** No client code fetches app config, sends `X-App-*` headers, listens for `APP_CONFIG_CHANGED`, or handles `503 app_unavailable`. A grep for `app-experience|AppExperience|APP_CONFIG|app_unavailable` over `web/*/src`, `mobile/*/src` and `mobile/shared-ui/src` finds nothing. The only App Experience–related client code is the admin `ADMIN_DATA_CHANGED` realtime handling.
4. **[F] The backend contract is implemented and matches its documentation**, apart from small differences listed in §5.11. `ANNOUNCEMENT` is **not** an effective mode: `effective.mode` is one of `NORMAL | COMING_SOON | MAINTENANCE | FORCE_UPDATE`, and the announcement comes in a separate `announcement` field.
5. **[C] Two shared implementations are justified: one for mobile, one for web, both built on one shared pure core.**
   - The four gated mobile apps have the same lifecycle structure. Their `services/api/apiClient.ts` files are byte-identical apart from whitespace. They already depend on `@city-market/shared` and `@city-market/mobile-ui`.
   - The three gated web apps already import `@city-market/shared` (through npm workspace hoisting, without declaring it).
   - `@city-market/shared` already holds the platform-neutral pieces: keys, `compareVersions`, `resolveCourierAppKey`, `APP_EXPERIENCE_HEADERS`, `RecentEventIds` and `EventType.APP_CONFIG_CHANGED`.
6. **[C] Realtime can only be an accelerator, not the main channel.**
   - The socket needs a user token, so nothing before login gets events.
   - Five of the seven gated apps have fragile socket lifecycles: a fixed token, 5 reconnect attempts, or no re-authentication after the server refuses a reconnect.
   - The reliable baseline is: fetch at startup, on return to the foreground or visible tab, every 5 minutes, and on `503 app_unavailable`.
7. **[F] Two blockers or preconditions are still open from the Phase 01 plan:**
   - **F-4:** every Android build is `versionCode 1 / versionName "1.0"`, so FORCE_UPDATE can't be used meaningfully.
   - **Q-1:** `mobile/Admin` and `mobile/shared-ui` are under no version control, and the four other mobile apps are separate nested repos.
   - **[U]** Q-5 (frontend test runners) and Q-6 (shared resolver on web) are still open. Q-6's premise is outdated (§7.3).
8. **[C] Two HTTP-caching problems need design decisions before implementation (§9):**
   - `Cache-Control: public, max-age=30` lets a browser, and possibly the iOS URL cache, return a stale answer for up to 30 s after an `APP_CONFIG_CHANGED` event.
   - The vendor and delivery dashboards are cross-origin to the API in production. Without `Access-Control-Expose-Headers`, their JavaScript can't read `ETag` or `Retry-After`.

---

## 2. Repository and Git safety baseline

### 2.1 Root repository (taken at the start of this task)

| Item | Value |
|---|---|
| Branch | `develop` [F] |
| HEAD | `a5d0ac82f815a5c6d1a33daaac2c31350072cead` ("MEM P1-07: scheduler, reconciler, event outbox and WebSocket routing") [F] |
| Working tree | 81 entries in `git status --porcelain`: modified and deleted docs, modified delivery/marketing/order-service and shared sources, untracked P1-08 sources, tests and the `docs/` reorganization. All treated as user-owned and untouched. [F] |
| Stash | empty [F] |
| `mobile/` | Ignored by the root repo (`.gitignore:10: mobile/`); `git ls-files mobile` → 0 files [F] |

### 2.2 Nested mobile repositories

| App | Has own repo | Branch | HEAD | Dirty entries |
|---|---|---|---|---|
| `mobile/Courier` | yes | `master` | `78ba31e` | 0 |
| `mobile/Customer` | yes | `master` | `6f53dd1` | 0 |
| `mobile/Delivery` | yes | `main` | `677fbe9` | 0 |
| `mobile/Vendor` | yes | `main` | `31f3ef5` | 0 |
| `mobile/Admin` | **no**: resolves to the root repo, which ignores it | – | – | – |
| `mobile/shared-ui` | **no**: same | – | – | – |

**[C] Consequence:** changes to `mobile/Admin` and `mobile/shared-ui` have no history and can't be reviewed as diffs (plan Q-1, R-6). P1-18's mobile shared module would live in `mobile/shared-ui`, so Q-1 must be settled before P1-18.4.

### 2.3 What this task did not do

The task ran no build, install, test, typecheck, migration, Docker or service command. Every command was a read: `git status`, `git rev-parse`, `git check-ignore`, `git ls-files`, `cat`, `grep`, `find`, `diff`, `ls`, and `node -e` reading `package.json`. The existing test suites were **not** run, to avoid writing build output (`shared/build/test`, `tsbuildinfo`, jest caches) into the working tree.

---

## 3. Inventory of the nine applications

| # | App | Path | Platform | Framework | App key (contract §2) | Gated |
|---|---|---|---|---|---|---|
| 1 | Customer mobile | `mobile/Customer` | Android, iOS | React Native 0.83.1, React 19.2.0 | `CUSTOMER` | yes |
| 2 | Vendor (merchant) mobile | `mobile/Vendor` | Android, iOS | RN 0.83.1 | `MERCHANT` | yes |
| 3 | Delivery office mobile | `mobile/Delivery` | Android, iOS | RN 0.83.1 | `DELIVERY_OFFICE` | yes |
| 4 | Courier mobile (office + freelance) | `mobile/Courier` | Android, iOS | RN 0.83.1 | `COURIER` → `FREE_COURIER` once the profile says `courierType === "FREELANCE"` | yes |
| 5 | Admin mobile | `mobile/Admin` | Android, iOS | RN 0.83.1 | none | **no** |
| 6 | Customer web | `web/customer` | Browser (PWA) | Vite ^8.0.12, React ^19.2.0, Tailwind 4, zustand 5 | `CUSTOMER` (`platform=web`) | yes |
| 7 | Vendor dashboard | `web/vendor-dashboard` | Browser | Vite ^7.3.1, React ^19.2.0, Tailwind 3, shadcn-style UI | `MERCHANT` (`web`) | yes |
| 8 | Delivery dashboard | `web/delivery-dashboard` | Browser | Vite ^7.3.1, React ^19.2.0, Tailwind 3 | `DELIVERY_OFFICE` (`web`) | yes |
| 9 | Admin dashboard | `web/admin-dashboard` | Browser | Vite ^7.3.1, React ^19.2.0, Tailwind 3 | none | **no** |

Supporting packages:

- `@city-market/shared` (`shared/`): root workspace member. The mobile apps depend on it as `file:../../shared`. The web apps resolve it through the hoisted symlink `node_modules/@city-market/shared -> ../../shared` without listing it in their `package.json` [F].
- `@city-market/mobile-ui` (`mobile/shared-ui/`): every mobile app depends on it as `file:../shared-ui` [F].

---

## 4. Detailed audit per application

Facts shared by several apps are stated once in §4.0 and referred to afterwards.

### 4.0 Common facts

**Mobile (all five)** [F]
- Entry point: `index.js` registers the FCM background handler, then `AppRegistry.registerComponent(appName, () => App)`. The React tree starts at `App.tsx`.
- Versions: `android/app/build.gradle` has `versionCode 1`, `versionName "1.0"` in all five. iOS `Info.plist` uses `$(MARKETING_VERSION)` and `$(CURRENT_PROJECT_VERSION)`; the `project.pbxproj` sets `MARKETING_VERSION = 1.0`, `CURRENT_PROJECT_VERSION = 1`. There is no version-bump tooling (plan F-4 is still open).
- `react-native-device-info` ^15 is installed in all five. `DeviceInfo.getVersion()` is already used on the profile screens of Courier, Delivery and Vendor (`src/screens/ProfileScreen.tsx`). Platform comes from `Platform.OS`.
- Base URL: `src/utils/serverConfig.ts` calls `createServerConfig({ storage: AsyncStorage })` from `mobile/shared-ui/src/server/serverConfig.ts`. Release builds use `https://citymarket.tech`. Development uses the Metro host on :3000 (gateway) or :80 (docker), switchable from the dev menu. `.env` `API_URL` exists in Courier, Customer, Delivery and Vendor but is **not** read for the API base. `react-native-config` is used only for `GOOGLE_MAPS_API_KEY` (Customer `AddressesScreen.tsx:18`, Vendor `ProfileScreen.tsx:13`).
- Auth tokens: access and refresh tokens are kept in Keychain/Keystore (`src/services/secureStorage.ts`, `react-native-keychain`), and the user object in AsyncStorage `user`.
- i18n: `src/locales/i18n.ts`, i18next + react-i18next, Arabic by default. `restoreLanguage()` is called at module load in `App.tsx`. RTL uses `I18nManager.allowRTL/forceRTL` and takes effect from the next launch (`applyLanguage` returns `true` when a restart is needed).
- UI kit: `@city-market/mobile-ui` exports `AppText` (a fix for Android RTL truncation), `Button`, `Card`, `ScreenHeader`, `StatusBadge`, `EmptyState`, `ErrorState` (offline-aware via `isNetworkError`), `LoadingState`, `Skeleton`, theme `tokens`/`palette`, and `apiErrorMessage` (`mobile/shared-ui/src/index.ts`).
- Toasts: `react-native-toast-message` with an app-local `NotificationBanner` toast config, used for in-app notification banners.
- Server state: `@tanstack/react-query` 5. The `QueryClient` is in `src/app/APIProvider.tsx` (Admin: `src/app/queryClient.ts`). `refetchOnWindowFocus: false`. **No `focusManager`/`onlineManager` wiring** (grep).
- **No app uses `@react-native-community/netinfo`** (it is not installed in any app).
- **Only Admin uses `AppState`** (`mobile/Admin/src/app/RealtimeContext.tsx:139-151`).

**Gated mobile apps (Customer, Vendor, Delivery, Courier)** [F]
- `src/services/api/apiClient.ts` is identical in all four (whitespace-insensitive `diff`). It is an axios instance with **no `timeout`**. The request interceptor sets the base URL lazily, the Bearer token from SecureStorage and `Accept-Language`. The response interceptor refreshes on 401 with a queue (`/auth/refresh` with `{refreshToken, deviceId, platform}`) and calls `setSignOutCallback` when the refresh fails. It has no 503 handling.
- `__tests__/App.test.tsx` is the default RN template ("renders correctly"). It is the only test. `jest` ^29 is installed. Customer and Courier have an `npm test` script; **Delivery and Vendor don't**.
- The four nested repos are clean (§2.2).

**Gated web dashboards (vendor, delivery)** [F]
- `src/main.tsx` sets up `QueryClientProvider` → `LanguageProvider` → `AuthProvider` → `App`. `src/App.tsx` mounts **another** `AuthProvider` → `SocketProvider` → `BrowserRouter`. So two `AuthProvider`s are nested: vendor `main.tsx:17` and `App.tsx:23`, delivery `main.tsx:16` and `App.tsx:20`. The inner one is what the routes use. Both run the boot `silentRefresh()`, which the in-flight promise dedupes (`client.ts`, `silentRefresh`).
- `src/services/api/client.ts`: the two files differ only in `APP_ID`. It is an axios instance with `withCredentials`, **no timeout**, the access token in memory only, and the refresh token in an httpOnly cookie. The 401 interceptor refreshes and redirects to `/login` on failure. Base URL comes from `src/lib/server-config.ts` → `getWebServerUrls` (`shared/src/web/server-config.ts`).
- `src/contexts/SocketContext.tsx`: the two files are identical. `io(SOCKET_URL, {auth:{token}, reconnectionAttempts: 5, reconnectionDelay: 1000})` (line 35). The token is fixed at creation, the socket reconnects on every `[token, user]` change, and nothing is done on `connect_error` or visibility changes.
- i18n: `src/i18n.ts` hard-codes `lng: "ar"`, `fallbackLng: "en"`. `src/components/LanguageProvider.tsx` sets `document.documentElement.dir/lang`.
- UI: shadcn-style `src/components/ui/*` (`card`, `button`, `dialog`, `badge`, …) and `lucide-react`. Toasts: vendor uses `sonner`, delivery uses the shadcn `toaster`.
- Production hosting: separate subdomains `vendor.<domain>` / `delivery.<domain>` (`nginx/nginx.ssl.conf:253-330`). The API base comes from the build argument `VITE_API_URL` (`docker-compose.yml:606-653`, `Dockerfile.webapp:6`), so in production **API calls are cross-origin** [C].
- No test runner in `package.json` (no vitest, jest, testing-library or playwright).

### 4.1 Customer mobile (`mobile/Customer`)

**A. Identity.** `name: "Customer"`, applicationId `com.customer`. Entry: `index.js` → `App.tsx`. Env: `.env` and `.env.docker` (`API_URL`, `GOOGLE_MAPS_API_KEY`), with types in `react-native-config.d.ts`. Versions as in §4.0.

**B. API.**
- Client: `src/services/api/apiClient.ts` (§4.0), with services in `src/services/api/*Service.ts`.
- The public endpoint is unauthenticated and the shared client attaches a token when one exists. That is harmless, since the endpoint never reads it (contract §1). **[C]** It can be called safely with the existing client or with a separate bare axios/fetch call. A separate call is better: it keeps the 401-refresh and sign-out side effects away from a public read.
- Timeout and retry: no axios timeout. React Query uses `retry: 2` (`src/app/APIProvider.tsx`).

**C. Lifecycle.**
- `App.tsx` mounts `SafeAreaProvider` → `AuthProvider` → `APIProvider` → `CartProvider` → `SocketProvider` → `AppContent` (`useNotifications(AppType.CUSTOMER)`) → `RootNavigator`.
- `src/navigation/RootNavigator.tsx:256-286` shows `SplashScreen` while `showSplash` (fixed 2 s timer), `isLoading` (auth bootstrap from Keychain) or terms are not yet loaded. It then shows `TermsAndConditionsScreen` if terms aren't accepted, then `NavigationContainer ref={navigationRef}` (line 288).
- Logged out, the stack has Login and Register only. Logged in, it has Main (tabs Home, Cart, Orders, Profile) plus StoreDetails, ProductDetails, OrderDetails, Checkout, Addresses, Search, LanguageSettings, AllStores, ReviewProposals, VendorReviews. There is **no guest browsing**.
- Auth bootstrap reads tokens only and makes no network call (`src/app/AuthContext.tsx`).
- Foreground handling: none (no `AppState`).
- App-level initialization service: none. Initialization is spread across providers.

**D. State and caching.**
- React Context for auth, cart and socket. React Query for server data. AsyncStorage for `user`, the terms flag `@citymarket_customer_terms_accepted` and the language `@citymarket_language`.
- No configuration or settings cache exists. No offline handling beyond per-screen `QueryError`.

**E. Realtime.**
- `src/app/SocketContext.tsx` creates `io(url, {auth:{token:userToken}, transports:['websocket'], reconnectionAttempts: 5})` (line 40). The token is fixed.
- Its cleanup (lines 65-68) disconnects the `socket` *state captured by the closure*, not the socket the effect just created. **[C]** This can leak a connection when `userToken` changes. After 5 failed attempts, or after a server-side auth refusal, the socket stays down until the token changes.
- Events are consumed in `src/hooks/useNotifications.ts`.
- **[C]** An `APP_CONFIG_CHANGED` listener can be added, but it is not reliable on its own. The customer socket joins `app:CUSTOMER` automatically (gateway).

**F. UI.**
- `src/screens/SplashScreen.tsx` is a full-screen image with a fade.
- There are no maintenance, unavailable, force-update or announcement screens.
- Reusable pieces: `src/components/common/QueryError.tsx`, `CustomModal.tsx`, `NotificationBanner.tsx`, and mobile-ui `ErrorState`/`EmptyState`/`Button`/`AppText`.
- Blocking can be done by rendering a gate in `RootNavigator` instead of the `NavigationContainer`, or as an overlay above it. `navigationRef.getCurrentRoute()` is available for allowlist checks.
- Active-work routes (plan §2.5): `Orders`, `OrderDetails`, `ReviewProposals`.

**G. Testing.** Template `__tests__/App.test.tsx` only. No lifecycle, API or state tests.

### 4.2 Vendor mobile (`mobile/Vendor`)

**A.** `VendorApp`, `com.vendor`. Env `.env` (`API_URL`, `GOOGLE_MAPS_API_KEY`).

**B.** Same API client as §4.0. Other services add a 60 s timeout for uploads only (`vendorService.ts:38`, `productSubmissionService.ts:30`).

**C. Lifecycle.**
- `App.tsx`: `AuthProvider` → `APIProvider` → `SocketProvider` → `AppContent` (`useNotifications(AppType.VENDOR)`).
- `src/navigation/RootNavigator.tsx:73-110`: while auth or terms are loading it shows an `ActivityIndicator`. There is **no SplashScreen component**. Then terms, then `NavigationContainer ref={navigationRef}` (line 101).
- `VendorGate` (lines 30-70) is a React Query `myVendor`-style gate: a 404 shows `StoreApplicationScreen`, a non-approved store shows `StoreStatusScreen`, and an approved store shows `MainTabNavigator`.
- No `AppState`.

**D.** As for Customer (§4.0, §4.1). `AuthContext` also holds `vendor`.

**E.**
- `src/app/SocketContext.tsx`: the token is read once from SecureStorage at connect time. Reconnection is on with the default infinite attempts, and there is no `connect_error` handler.
- **[C]** After a token refresh, a reconnect presents the expired token. The server's auth middleware then refuses it, and socket.io does not retry a middleware refusal by itself (Admin's `RealtimeContext.tsx:121-125` comments on this and handles it).
- Cleanup is correct (it disconnects the local `newSocket`).

**F.**
- Existing gate screens: `StoreStatusScreen`, `StoreApplicationScreen`. These are the closest existing "blocked" UX pattern.
- Tabs: DashboardTab, OrdersTab (OrdersList, OrderDetails), ProductsTab, EarningsTab, ProfileTab.
- Active-work routes: `OrdersList`, `OrderDetails`.

**G.** Template test only, and **no `test` script**.

### 4.3 Delivery office mobile (`mobile/Delivery`)

**A.** `DeliveryApp`, `com.delivery`. Env `.env` (`API_URL`).

**B.** Same API client. `deliveryService.ts:40` sets a 60 s timeout for uploads.

**C.**
- `App.tsx` is like Vendor's, with `useNotifications(AppType.DELIVERY_MANAGER)`.
- `src/navigation/RootNavigator.tsx:60-100`: `ActivityIndicator` while loading, then terms, then `NavigationContainer ref={navigationRef}` (line 88).
- `OfficeGate` (lines 27-58): a 404 shows `OfficeOnboardingScreen`, a non-approved office shows `OfficeStatusScreen`, and an approved office shows the tabs.
- No `AppState`.

**D.** As Vendor.

**E.** `SocketContext.tsx` is identical to Vendor's apart from a log string. It has the same expired-token weakness.

**F.**
- Tabs: DashboardTab (Dashboard, Ratings, Couriers, AddCourier), DeliveriesTab (DeliveriesList, DeliveryDetails), EarningsTab, ProfileTab.
- Active-work routes: `DeliveriesList`, `DeliveryDetails`.

**G.** Template test only, and **no `test` script**.

### 4.4 Courier mobile (`mobile/Courier`)

**A.** `Courier`, `com.courier`. Env `.env` (`API_URL`).

**B.** Same API client. `mediaService.ts:23` sets a 60 s timeout.

**C.**
- `App.tsx` is like Customer's, without `CartProvider` (`useNotifications(AppType.COURIER)`).
- `src/navigation/RootNavigator.tsx:119-180`: fixed 2 s `SplashScreen`, auth and terms, then `NavigationContainer`. Logged out shows `LoginStack` (Login, Signup); logged in shows `CourierGate`.
- `CourierGate` (lines 196-280) runs `useQuery(['courierProfile'], DeliveryService.getProfile)`. Its state goes `loading` (SplashScreen) → `onboarding` (404) → `error` (retry/logout) → `review` (`ApplicationStatusScreen`) → `ready`, which shows Tabs, MyRatings and DeliveryDetails.
- It reconnects the socket when the state becomes `ready`, because the gateway joins courier rooms only on connect.
- `MainTabNavigator` (lines 47-117) reads the same `['courierProfile']` query and drives `useLocationHeartbeat` for available freelancers. Tabs: Dashboard, Jobs, Deliveries, Earnings, Profile.

**D.** React Query `['courierProfile']` is the source for `resolveCourierAppKey(profile)` (`shared/src/utils/app-experience/courier.ts`). `AuthContext` clears the `queryClient` on sign-out.

**E.**
- `SocketContext.tsx` is identical to Customer's: fixed token, 5 attempts, stale-closure cleanup.
- The gateway joins courier sockets to **both** `app:COURIER` and `app:FREE_COURIER` (`APP_KEYS_BY_ROLE`), so the app receives events for both keys **[F]**. The handler must refetch for the app's *current* key; refetching on either event is harmless, at the cost of one extra conditional GET.

**F.**
- Existing gate screens: `ApplicationStatusScreen`, `FreelanceOnboardingScreen`, and the inline error view in `CourierGate`.
- Active-work routes: `Deliveries`, `DeliveryDetails`. Plan §2.5 hides the **Jobs** tab when `blockNewWork` applies to FREE_COURIER.

**G.** Template test plus an `npm test` script.

### 4.5 Admin mobile (`mobile/Admin`): not gated

**A.** `AdminApp`, `com.admin`. No `.env`. **No version control** (§2.2).

**B.** `src/services/apiClient.ts`: axios with `timeout: 30_000` (line 15) and refresh with a 15 s timeout (line 46). `refreshAccessToken()` is exported (line 36).

**C.**
- `App.tsx`: `QueryClientProvider` → `AuthProvider` → `RealtimeProvider` → `PushProvider` → `RootNavigator`.
- `RootNavigator.tsx:46-58` shows a spinner while loading, then a `NavigationContainer` with deep `linking`.

**E.** `src/app/RealtimeContext.tsx` is **the most robust realtime layer in the repository** [F]:
- `auth` is a callback, so every attempt reads the current token (lines 86-89).
- On `connect_error` it refreshes the token at most every 30 s, with a manual retry after a middleware refusal (lines 104-126).
- It closes the socket in the background and reconnects and resyncs in the foreground via `AppState` (lines 139-151).
- It dedupes by `eventId` with `RecentEventIds`.
- It is covered by `__tests__/realtime.test.tsx`, which uses a fake socket.io.

**P1-18 action:** none (never gated). Its `RealtimeContext` and its test harness are the reference patterns to copy.

**G.** Real jest tests: `__tests__/realtime.test.tsx`, `__tests__/logic.test.ts`, and `jest.config.js` with a `@city-market` transform allowance and `modulePaths` set up for `shared-ui`.

### 4.6 Customer web (`web/customer`)

**A.**
- `name: customer`. Vite ^8.0.12, React ^19.2.0, react-router-dom ^7.15, TanStack Query ^5.100, zustand ^5, Tailwind ^4.3, TypeScript ~6.0.2.
- Entry `src/main.tsx` → `BrowserRouter` → `QueryProvider` → `NotificationProvider` → `AppRouter` (`src/app/Router.tsx`).
- Env: `.env`, `.env.development` (`VITE_DEV_SERVER_MODE`), with `VITE_API_URL`/`VITE_WEBSOCKET_URL` as Docker build arguments. Version: `0.0.0` and no web build identifier.

**B.**
- `src/services/api/apiClient.ts` is like the dashboards' client, with `APP_ID = "customer-web"`, no `Accept-Language` and no timeout.
- Served from the main domain with the API on the same domain in production (`nginx/nginx.ssl.conf:206`, `VITE_API_URL`). **[C]** Same-origin, so `ETag` is readable.

**C.**
- `useAuthBootstrap()` (`src/app/Router.tsx`) calls `silentRefresh()` before rendering any route, showing `PageLoader` meanwhile.
- Routes: `GuestOnly` covers `/login` and `/register`, `/terms` is public, and `RequireAuth` → `Layout` covers everything else. There is no guest browsing.
- No `visibilitychange` handling.

**D.**
- zustand `authStore` is held in memory. `cartStore` is persisted as `citymarket-cart` and `notificationStore` as `cm-notification-prefs` (`persist`).
- React Query: `retry: 2`, `refetchOnWindowFocus: false`, `staleTime: 2 min`.

**E.**
- `src/hooks/useSocket.ts` is mounted from `NotificationProvider`. It is created only when authenticated, with `reconnectionAttempts: Infinity` and `timeout: 10_000`, and listens for a fixed list of `CUSTOMER_EVENTS`.
- The token is fixed per connection, and it reconnects on token change.
- **[C]** It is a good place to add one more listener.

**F.**
- **It is a PWA.** `public/firebase-messaging-sw.js` caches documents, scripts, styles and images network-first and falls back to `/index.html` offline (lines 156-189). `/api/` is skipped.
- **[C]** An offline launch can render the app shell, so the cached-config policy (contract §5) matters on web too.
- Existing banner pattern: `NotificationPermissionBanner` in `Layout`. `TermsModal` is a modal pattern.
- UI: `src/components/ui/{Button,Modal,Badge,Skeleton}.tsx`.
- RTL: `src/locales/i18n.ts` sets `document.documentElement.dir` from localStorage `lang`, and `useLanguage()` switches it.
- Active-work routes: `/orders`, `/orders/:orderId`, `/orders/:orderId/proposals`.

**G.** No test runner.

### 4.7 Vendor dashboard (`web/vendor-dashboard`)

**A.** `vendor-dashboard`, Vite ^7.3.1, React ^19.2.0. Entry and env as in §4.0.

**B.** `src/services/api/client.ts` (§4.0). It sets `Accept-Language` from localStorage `i18nextLng`.

**C.**
- Boot: the `AuthProvider` effect runs `silentRefresh()`, then `vendorService.getMyProfile()`.
- `ProtectedRoute` shows a spinner while `isLoading`, then redirects to `/login` when there is no token.
- `VendorGate` (`src/components/VendorGate.tsx`) is a React Query gate keyed `["myVendor"]`. It invalidates on the `VENDOR_APPROVAL_UPDATED` socket event and offers LoadError/Application/Status pages with Retry and Logout.
- **[C]** This is the exact pattern an App Experience gate should follow: query, socket-driven invalidation, full-page states built from `Card`/`Button`.

**D–E.** As in §4.0. Socket: fixed token and 5 attempts.

**F.**
- Active-work routes: `/orders`.
- RTL via `LanguageProvider`.
- UI kit: `src/components/ui/*`, `sonner`.

**G.** None.

### 4.8 Delivery dashboard (`web/delivery-dashboard`)

Same as the vendor dashboard, with these differences:

- `APP_ID = "delivery-dashboard"`.
- `OfficeGate` (`src/components/OfficeGate.tsx`) replaces `VendorGate`.
- Routes: `/`, `/deliveries`, `/couriers`, `/settlements`, `/ratings`, `/settings`.
- Toasts: shadcn `toaster`.
- Active-work routes: `/deliveries`.
- Tests: none.

### 4.9 Admin dashboard (`web/admin-dashboard`): not gated

**A.** Vite ^7.3.1, React ^19.2.0.

**B.** `src/services/api/axios-instance.ts`.

**C.**
- `src/main.tsx` sets `QueryClient` defaults `retry: 1`, `refetchOnWindowFocus: false`.
- `src/App.tsx` mounts one `AuthProvider` → `SocketProvider` → `Router`.

**E.**
- `src/contexts/SocketContext.tsx` is robust:
  - `auth: (cb) => cb({ token: getAccessToken() })`
  - a `connect_error` refresh at most every 30 s
  - `reconnectionDelayMax: 15000`
  - a `visibilitychange` reconnect
  - full query invalidation on reconnect
  - `useAdminRealtime` with `RecentEventIds` dedupe (`src/hooks/useAdminRealtime.ts`)
- **[C]** This is the reference web socket pattern.

**P1-18 action:** none (never gated).

**G.** None.

---

## 5. Backend contract verification

Sources: implementation under `services/marketing-service/src/`, `services/websocket-gateway/src/`, `shared/src/`, compared with `docs/mem/mem-public-app-config.md` and `docs/mem/mem-app-experience-scheduler.md`.

### 5.1 Route [F]
- Service: `GET /public/app-config/:appKey` (`presentation/routes/route-categories.ts:60`, `createPublicRoutes`). Express also answers `HEAD` for a `GET` route.
- Public URL: `/api/v1/marketing/public/app-config/:appKey`.
  - The dev api-gateway strips `/marketing` and blocks `/internal` (`api-gateway/src/routes/index.ts:23`; test `api-gateway/src/__tests__/routing.test.ts:88-93`).
  - nginx: `location /api/v1/marketing/public/` with `limit_req zone=marketing_public burst=60` (`nginx/nginx.conf:164-167`, `nginx.dev.conf:136`, `nginx.ssl.conf:179`).
- Middleware order: default `Cache-Control: no-store` → per-IP rate limit → handler → `notFound` → `Retry-After: 30` on any 503 (`route-categories.ts:53-70`).

### 5.2 Parameters [F] (`presentation/controllers/public-app-config.controller.ts`)
| Parameter | Rule | Error |
|---|---|---|
| `appKey` (path) | `parseAppExperienceKey`: exactly `CUSTOMER`, `MERCHANT`, `DELIVERY_OFFICE`, `COURIER`, `FREE_COURIER` | 404 `unknown_app_key` |
| `platform` (query, optional) | `parseClientPlatform`: `android`, `ios`, `web`, any case, trimmed. It must be a single string. | 400 `invalid_platform` |
| `version` (query, optional) | A single string of 1–64 printable ASCII characters (`/^[\x21-\x7e]+$/`). A well-formed value that isn't a version → treated as unknown, with no force update. | 400 `invalid_version` |
| `If-None-Match` | `*`, lists and `W/` are accepted. A match → 304. | – |
| `Authorization` | Ignored | – |

### 5.3 App keys and platforms [F]
`shared/src/enums/app-experience.enum.ts` defines `AppExperienceKey` (5 values) and `ClientPlatform` (`android|ios|web`). Version gating applies only to `android`/`ios` (resolver). Mapping: contract §2 and §3 of this report.

### 5.4 Response [F] (`application/dto/public-app-config.dto.ts`, `toPublicAppConfig`)
```
{ success: true, data: {
  appKey, configVersion, serverTime,
  effective: { mode, source, blocking, blockNewWork, allowActiveWork, ruleId, endsAt,
               content: {titleAr,titleEn,bodyAr,bodyEn,imageUrl,countdownTo,ctaLabelAr,ctaLabelEn,ctaUrl} | null,
               forceUpdate: {platform, minVersion, latestVersion, storeUrl} | null },
  announcement: { ruleId, startsAt, endsAt, dismissible, content } | null,
  upcoming: [{ ruleId, mode, startsAt, endsAt }]   // at most 10 (MAX_PUBLIC_UPCOMING)
  nextTransitionAt: string | null,
  client: { platform, version },
  refreshIntervalSeconds,   // 300 (REFRESH_INTERVAL_SECONDS)
  maxStaleSeconds } }
```
- **Modes:** `effective.mode` is an `AppExperienceBlockingMode`: `NORMAL | COMING_SOON | MAINTENANCE | FORCE_UPDATE` (`shared/src/utils/app-experience/resolve.ts:94-98`). `source`: `EMERGENCY | FORCE_UPDATE | RULE | DEFAULT`. `blocking` is true for everything except NORMAL.
- **Announcement:** returned *even while blocking*. The client shows it only when `effective.blocking` is false (`resolve.ts:146-151`). It carries `dismissible`; dismissals are remembered per `ruleId` (contract §3).
- **Force update:** `effective.forceUpdate` is set only when `mode === FORCE_UPDATE`. It is never set for `web`. `blockNewWork` is false and `allowActiveWork` true for FORCE_UPDATE. Comparison helpers: `compareVersions`, `isVersionBelowMinimum` (`shared/src/utils/app-experience/version.ts:83,94`).
- **`nextTransitionAt`:** the next instant a rule starts or ends, or `null`. The answer can't change from time alone before then. **[F]** It also lowers `max-age` (§5.5).
- **`maxStaleSeconds`** (`application/services/public-app-config.service.ts:195-200`): 7 days for FORCE_UPDATE; for RULE with `endsAt`, `min(24 h, endsAt − now)`; otherwise 24 h.

### 5.5 Caching headers [F]
- 200: `Cache-Control: public, max-age=<30, lowered to the seconds left until nextTransitionAt>`, plus a strong `ETag` (sha256 of the body without `serverTime`/`maxStaleSeconds`; `etagOf`, `public-app-config.service.ts:206-209`).
- 304: same `ETag` and `Cache-Control`, no body.
- Errors: `no-store`.
- CORS (`services/marketing-service/src/app.ts:108-113` and `api-gateway/src/app.ts:30-35`): `cors({origin: ALLOWED_ORIGINS or true, credentials: true})`. There is **no `exposedHeaders`**, so cross-origin JavaScript can't read `ETag` or `Retry-After` (§9, R-3).

### 5.6 Authentication [F]
None. The token is never evaluated.

### 5.7 Errors [F]
All error bodies are `{"success": false, "message": "<code>"}` (`shared/src/utils/response.ts`, `errorHandler`).

| Status | Code |
|---|---|
| 400 | `invalid_platform`, `invalid_version` |
| 404 | `unknown_app_key`, `route_not_found` |
| 429 | `too_many_requests` (with `Retry-After`) |
| 503 | `app_config_unavailable` (with `Retry-After: 30`) |
| 500 | `Internal server error` |

### 5.8 `503 app_unavailable` from other services [F]
- Thrown as `AppUnavailableError` (`shared/src/utils/errors.ts:52-63`). The wire body is `{"success":false,"message":"app_unavailable"}`, plus `Retry-After` when a transition is scheduled (`shared/src/node/middlewares/error-handler.middleware.ts`).
- Emitted by order-service `createOrder` (CUSTOMER) and delivery-service freelance claims (FREE_COURIER), only while `APP_AVAILABILITY_ENFORCEMENT=on`.
- The `message` is a stable code and the server does **not** translate it. The ar/en text lives in `shared/src/locales/{ar,en}.json:215`.
- **[C]** Today every client would show the raw code or a generic error: mobile `apiErrorMessage` returns `response.data.message` verbatim (`mobile/shared-ui/src/utils/format.ts:66-72`).

### 5.9 `APP_CONFIG_CHANGED` event [F]
- Producer: marketing-service writes an outbox row on every admin change and at every scheduled boundary that changes the public fingerprint (`application/services/app-experience-state.ts:172-186`, `app-experience-scheduler.service.ts`).
- Routing: `services/websocket-gateway/src/events.ts:72-80` sends `io.to("app:<appKey>").emit("APP_CONFIG_CHANGED", payload)`, after per-process dedupe through `RecentEventIds(5000)`.
- Payload (`app-experience-routing.ts:50-77`, `appConfigChangedPayload`): `{ appKey, configVersion, eventId, trigger?: "ADMIN" | "SCHEDULE" }`.
- Rooms: joined by the server from the verified JWT role at connection, with no client subscribe (`socket.ts:56-58`). CUSTOMER → `app:CUSTOMER`; VENDOR → `app:MERCHANT`; DELIVERY_MANAGER → `app:DELIVERY_OFFICE`; COURIER → `app:COURIER` and `app:FREE_COURIER`; ADMIN → none.
- Handshake: a token is required (`socket.ts:21-43`). **Unauthenticated clients can't connect and get no events.**
- Client rules (scheduler doc §7):
  - Re-fetch on every event, using `If-None-Match`.
  - Dedupe by `eventId` only, never by `configVersion`, which does not change on SCHEDULE events.
  - Delivery is at least once.
  - There is no real-time guarantee: writer rows are held 3 s before relays, and the relay runs every 5 s.

### 5.10 Shared client-usable helpers already present [F]
`@city-market/shared` root export (`shared/src/index.ts`, "Frontend-safe exports only"):
- `AppExperienceKey`, `AppExperienceMode`, `AppExperienceModeSource`, `ClientPlatform`
- `parseClientPlatform`, `parseAppExperienceKey`
- `compareVersions`, `isVersionBelowMinimum`, `parseVersion`
- `resolveCourierAppKey`
- `APP_EXPERIENCE_HEADERS` (`X-App-Key`, `X-App-Version`, `X-Platform`)
- `EventType.APP_CONFIG_CHANGED`
- `RecentEventIds` (`shared/src/utils/admin-realtime.ts:138`)
- `AppUnavailableError.CODE`
- the resolver types (`AppExperienceContent`, `AppExperienceForceUpdate`, …)

**Missing:** the public *response* type (`PublicAppConfig`) exists only in `services/marketing-service/src/application/dto/public-app-config.dto.ts`, so no client can import it today. `shared/dist/utils/app-experience/*` is built locally (gitignored).

### 5.11 Differences between documentation, plan and implementation
| # | Item | Documentation / request | Implementation | Impact |
|---|---|---|---|---|
| D-1 | ANNOUNCEMENT as a "mode" | This task's brief lists ANNOUNCEMENT next to the modes | It is a separate `announcement` field, never `effective.mode`; it is shown only when not blocking | Clients must model it as an overlay on NORMAL, not as a state |
| D-2 | Socket payload | `mem-app-experience-scheduler.md` §7: `{appKey, configVersion, eventId}` | Also forwards an optional `trigger` (`ADMIN` or `SCHEDULE`) | Doc is slightly out of date; harmless |
| D-3 | Courier platform | Contract §2 lists COURIER/FREE_COURIER as android/ios only | The endpoint accepts `platform=web` for any key | Harmless; there is no courier web app |
| D-4 | Announcement shape | Contract §3 describes it in prose; the example shows `null` | DTO: `{ruleId, startsAt, endsAt, dismissible, content}` | Under-documented only |
| D-5 | Cross-origin headers | Contract §5 tells clients to send `If-None-Match` with the cached ETag and honour `Retry-After` | No `Access-Control-Expose-Headers`; vendor and delivery dashboards are cross-origin in production | Those two web apps can't do manual ETag handling (§9 R-3) |
| D-6 | Web and `@city-market/shared` | Plan Q-6: "web apps don't depend on `@city-market/shared`" | All four web apps import it (for example `web/vendor-dashboard/src/components/VendorGate.tsx:5`, `src/lib/server-config.ts:1`) through the workspace, without declaring it | Q-6 can be answered "reuse shared"; the undeclared dependency is a hygiene risk |
| D-7 | Web reload on new build | Plan P1-16: "when `configVersion` changes and a new web build is deployed, offer reload" | There is no web build identifier in any response; `configVersion` counts admin changes, not deployments | No contract; [U] decide whether to drop it or design it separately |
| D-8 | Latency target | Plan P1-10…13: "mode switch ≤ 5 s with socket" | Scheduler doc: no hard guarantee, 3 s writer hold and 5 s relay; HTTP `max-age` up to 30 s can return a stale answer (§9 R-2) | The acceptance target must account for HTTP caching |
| D-9 | Old doc path | – | `docs/mem-public-app-config.md` is a pointer still cited in code comments (DTO header, gateway) | Cosmetic |

---

## 6. Cross-application comparison matrix

| Aspect | Customer M | Vendor M | Delivery M | Courier M | Admin M | Customer W | Vendor W | Delivery W | Admin W |
|---|---|---|---|---|---|---|---|---|---|
| Gated / key | CUSTOMER | MERCHANT | DELIVERY_OFFICE | COURIER / FREE_COURIER | – | CUSTOMER | MERCHANT | DELIVERY_OFFICE | – |
| Version control | nested repo | nested repo | nested repo | nested repo | **none** | root | root | root | root |
| Depends on `@city-market/shared` | declared | declared | declared | declared | declared | hoisted, undeclared | hoisted, undeclared | hoisted, undeclared | hoisted, undeclared |
| State | Context + RQ | Context + RQ | Context + RQ | Context + RQ | Context + RQ | zustand + RQ | Context + RQ | Context + RQ | Context + RQ |
| Persistent storage | AsyncStorage + Keychain | same | same | same | same | localStorage (zustand persist) | localStorage | localStorage | localStorage |
| API timeout | none | none (uploads 60 s) | none (uploads 60 s) | none (media 60 s) | 30 s | none | none (upload 60 s) | none | none (bulk 130 s) |
| Splash / boot UI | 2 s SplashScreen | spinner | spinner | 2 s SplashScreen | spinner | PageLoader | spinner | spinner | spinner |
| Foreground / visibility handling | none | none | none | none | AppState | none | none | none | visibilitychange |
| Network-state API | none | none | none | none | none | none | none | none | none |
| Socket token on reconnect | fixed | fixed | fixed | fixed | per attempt | fixed per token | fixed | fixed | per attempt |
| Reconnect attempts | 5 | ∞ | ∞ | 5 | ∞ + manual | ∞ | 5 | 5 | ∞ + manual |
| Auth-refusal recovery | no | no | no | no | yes | no | no | no | yes |
| Existing gate pattern | terms | VendorGate (store status) | OfficeGate | CourierGate | – | RequireAuth | VendorGate | OfficeGate | – |
| Offline app shell | native | native | native | native | native | **PWA SW** | no | no | no |
| Production origin vs API | n/a | n/a | n/a | n/a | n/a | same-origin | **cross-origin** | **cross-origin** | cross-origin |
| RTL | I18nManager (restart) | same | same | same | same | `dir` live | `dir` live | `dir` live | `dir` live |
| Tests | template | template, no script | template, no script | template | real jest | none | none | none | none |

---

## 7. Reusable infrastructure and shared-package assessment

### 7.1 What already exists and should be reused [F]
- `@city-market/shared`:
  - enums, version comparison, courier key resolution, header names, `RecentEventIds`, `EventType.APP_CONFIG_CHANGED`, `AppUnavailableError.CODE`, ar/en `app_unavailable` text
  - `getWebServerUrls` (web) and the resolver types
  - The package is documented as frontend-safe and platform-neutral (`shared/src/utils/app-experience/index.ts:1`).
  - It already has a test runner (`node --test`, plus `test:tz` across 4 time zones; `shared/package.json`), which suits time-based cache logic.
- `@city-market/mobile-ui`:
  - `createServerConfig` with a `KeyValueStorage` abstraction (it already avoids depending on AsyncStorage)
  - `AppText` (RTL-safe), `Button`, `Card`, `ErrorState`, `EmptyState`, `LoadingState`, `tokens`
  - `isNetworkError`, `apiErrorMessage`
- Realtime references: Admin mobile `RealtimeContext.tsx` and admin web `SocketContext.tsx`.
- Gate references: web `VendorGate.tsx` and `OfficeGate.tsx`; mobile `VendorGate`/`OfficeGate`/`CourierGate` in `RootNavigator.tsx`.
- Test reference: Admin mobile `__tests__/realtime.test.tsx` (fake socket.io), and `jest.config.js` with the `@city-market` transform and `modulePaths`.

### 7.2 Is a common client package justified? [C]
- **A pure core in `@city-market/shared`: yes.** Every client needs the same logic, and it is easy to get wrong:
  - the response type and a defensive parser that discards a corrupt cache
  - the contract §5 validity rules (per-mode expiry, `endsAt` capped with `serverTime` skew, local FORCE_UPDATE re-check against the installed version, never applying `upcoming`)
  - the announcement window check
  - the next-refresh computation (`min(refreshIntervalSeconds, nextTransitionAt)`)
  - eventId dedupe

  All seven gated apps already resolve `@city-market/shared`. The package has a time-zone-aware test runner and is already the home of the server-side resolver. Writing this logic seven times, or even twice, would put fail-open behaviour at risk.
- **Mobile React layer in `@city-market/mobile-ui`: yes.**
  - The four gated mobile apps have the same provider layout (`AuthProvider` → `APIProvider` → `SocketProvider` → `RootNavigator`), the same `apiClient.ts` and the same navigation library.
  - Plan P1-09 already places the module there.
  - Precondition: Q-1 (no VCS), plus a jest setup in `shared-ui` (Q-5).
- **Web React layer: a small shared module is justified, but not a new package.**
  - The three gated web apps differ (zustand versus Context, Tailwind 3 versus 4, two toast libraries), but the provider, hook and fetcher logic is framework-level React with no UI dependency.
  - Recommendation: put a headless `@city-market/shared/web` addition (provider-agnostic store, fetcher using `fetch` with `cache: 'no-cache'`, visibility and online listeners) next to `getWebServerUrls`. Each app then builds its own full-page screens from its own UI kit.
  - **[U]** Whether `shared` may hold React code: today `shared/web` holds plain DOM code only. A framework-free store with a `subscribe` API, consumed through `useSyncExternalStore` in each app, avoids adding React to `shared`.
- **One package for both web and mobile React: no.** Navigation (React Navigation versus react-router), storage (AsyncStorage versus localStorage), lifecycle (`AppState` versus `visibilitychange`), UI primitives (RN versus DOM) and RTL (restart versus live `dir`) all differ.

### 7.3 Mobile and web need separate implementations [C]
Yes for the React, storage, lifecycle and UI layers. They should share the pure core in §7.2.

---

## 8. Identified gaps

| # | Gap | Apps | Evidence |
|---|---|---|---|
| G-1 | No app-config fetch, cache, gate, screens or announcement UI | all 7 gated | grep (§1.3) |
| G-2 | No `X-App-Key`/`X-App-Version`/`X-Platform` headers on API calls | all 7 gated | `apiClient.ts`, `client.ts` |
| G-3 | No `503 app_unavailable` handling (refresh plus localized message) | all 7 gated | §5.8 |
| G-4 | No foreground or tab-visibility refresh trigger | 7 gated | §6 matrix |
| G-5 | No network-state detection (offline/online) | all 9 | not installed; no `navigator.onLine` use |
| G-6 | Socket fragile after token expiry or reconnect failure | Customer M, Courier M (5 attempts, stale cleanup), Vendor M, Delivery M (fixed token), Vendor W, Delivery W (fixed token, 5 attempts), Customer W (fixed token) | §4 |
| G-7 | No version strategy (F-4) | 5 mobile | `build.gradle`, `project.pbxproj` |
| G-8 | `PublicAppConfig` type not available to clients | all | §5.10 |
| G-9 | No frontend tests for lifecycle, API or state | 4 web, 4 gated mobile, shared-ui | §6 |
| G-10 | No API request timeout, so a hung config fetch could hold a boot gate | 6 of 7 gated (Admin mobile has one) | §6 |
| G-11 | Delivery and Vendor mobile have no `test` script | 2 | `package.json` |
| G-12 | No ar/en strings for maintenance, coming soon, force update, announcement or retry (emergency content is null, so built-in text is needed) | 7 gated | locale files |
| G-13 | `upcoming` and `countdownTo` UI (COMING_SOON countdown) | 7 gated | – |

---

## 9. Risks and dependencies

| # | Risk | Detail | Mitigation (for later stages) |
|---|---|---|---|
| R-1 | **Boot deadlock or lockout** | Putting the config fetch *in front of* the 2 s splash or auth bootstrap without a timeout could keep users on the splash screen indefinitely when the network is slow. | Fetch in parallel with the splash. Bound the wait (for example ≤ the splash duration plus a few seconds). On timeout, apply the cache or NORMAL (fail open, contract §5 rule 1) and keep refreshing in the background. Never wait on the socket. |
| R-2 | **Stale HTTP cache after an event** | `Cache-Control: public, max-age=30` (§5.5). A browser `fetch`/XHR, and possibly iOS `NSURLCache` behind RN `fetch`, can serve the previous answer for up to 30 s without contacting the server, so event-, Retry- and 503-triggered refreshes may change nothing. | Event, Retry and 503 refreshes must bypass the local HTTP cache: web `fetch(url, {cache: 'no-cache'})` (the browser revalidates with its own ETag); mobile sends `Cache-Control: no-cache` or manages `If-None-Match` explicitly. [U] Verify iOS RN cache behaviour on a device. |
| R-3 | **Cross-origin header visibility** | Vendor and delivery dashboards call `https://<domain>/api/v1` from `vendor.`/`delivery.` subdomains. `ETag` and `Retry-After` are not CORS-exposed, so JavaScript can't read them. | Rely on browser-managed revalidation (`cache: 'no-cache'`) instead of manual ETag on web. Use a fixed 30 s backoff when `Retry-After` can't be read. Or decide, as a backend change outside this audit, to add `exposedHeaders: ['ETag','Retry-After']`. |
| R-4 | **No socket before login** | Pre-login screens (Login, Register, Terms) and the Courier app before its profile loads get no events. | Polling, foreground refresh and the timer at `nextTransitionAt` cover them (scheduler doc §11). |
| R-5 | **Socket fragility** (G-6) | Events may be missed for long periods. | Treat the socket as an accelerator. Optionally harden the sockets with the Admin pattern; that is a separate change, recommended but not required for correctness. |
| R-6 | **Courier key switch** | The key changes from COURIER to FREE_COURIER only after `['courierProfile']` loads (inside `CourierGate`). The first fetch uses COURIER. A freelancer could briefly see COURIER's mode. | Contract §2 says to keep COURIER until the profile loads. Cache per key. Re-fetch when the key changes. Hide the gate until the first answer for the new key. |
| R-7 | **Allowlist versus navigator structure** | Allowlisted routes are nested: Vendor `OrdersTab > OrdersList/OrderDetails`, Delivery `DeliveriesTab > …`, Courier `Tabs` plus root `DeliveryDetails`. A full-screen replacement of the navigator would unmount in-progress work screens. | Use an overlay or route-level guard that checks `navigationRef.getCurrentRoute()?.name` against an allowlist, not a navigator swap, whenever `allowActiveWork` is true. |
| R-8 | **Double AuthProvider** (vendor and delivery web) | A gate that reads auth must sit inside the *inner* provider (`App.tsx`). | Place the App Experience provider independently of auth, since the endpoint is public, and above both. |
| R-9 | **RTL on mobile requires a restart** | A blocking screen shown in the "wrong" direction after a language change until relaunch. | Pre-existing behaviour. Use `AppText` and logical styles (`start`/`end`). |
| R-10 | **FORCE_UPDATE unusable before F-4** | Every installed build reports `1.0`. Any `minVersion > 1.0` would lock every user out until a store update exists. | Precondition: F-4 done and real versions shipped before any production `minVersion` is set. Test only with local builds. |
| R-11 | **No VCS for `mobile/Admin`, `mobile/shared-ui`** | The mobile shared module would have no history or review. | Settle Q-1 first. |
| R-12 | **`shared/dist` and `shared-ui/dist` are built artifacts** | Apps consume `dist`; a stale build means stale behaviour. Mobile needs `shared-ui` rebuilt per change (plan P1-09). | Add the build step to the P1-18 runbooks. |
| R-13 | **Rate limit behind NAT** | Contract §6: about 600 devices per IP at a 5-minute poll. | Keep the poll at `refreshIntervalSeconds`. Don't add extra polling. Add jitter. |
| R-14 | **PWA offline shell (customer web)** | The app can open offline with no config. | Same cache policy as mobile, with localStorage. |
| R-15 | **Clock skew** | `endsAt` and expiry are in server time. | Use `serverTime` skew (contract §5). The shared core is tested under `test:tz`. |

**Dependencies:**
- P1-05 and P1-07 are deployed (done).
- P1-08 enforcement mode `on` is needed only for 503 testing.
- F-4 is needed before force update is used in production.
- Q-1, Q-5 and Q-6 decisions are needed before 18.3–18.4.

---

## 10. Recommended integration architecture

```
@city-market/shared  (pure, platform-neutral, node:test + test:tz)
  └─ utils/app-experience/client/*
       PublicAppConfig type + parsePublicAppConfig()       (moved/duplicated from marketing DTO)
       evaluateCached(cache, nowDevice, installedVersion)  → {config | NORMAL, validUntil}
       nextRefreshAt(cache, now)                           → min(fetchedAt+refreshInterval, nextTransitionAt, validUntil)
       isAnnouncementVisible(config, now, dismissedIds)
       appKey helpers (resolveCourierAppKey already exists), header builder

@city-market/mobile-ui  (React Native)                @city-market/shared/web  (headless DOM)
  AppExperienceProvider (AsyncStorage, AppState,        createAppExperienceStore (localStorage,
    5-min timer, socket hook-in, refresh())               visibilitychange, online, timer, refresh())
  useAppExperience()                                   → each app: small provider + useSyncExternalStore
  AppExperienceGate (overlay + route allowlist)        → each app: full-page screens from its UI kit
  Maintenance / ComingSoon / ForceUpdate / Banner
  attachAppExperience(axios) (headers + 503→refresh)   → same interceptor in each web client.ts
```

**Behaviour, identical on every gated app (from contract §5):**
1. **Start:** read the cache and evaluate it immediately: valid cache → its mode, otherwise NORMAL. Fetch in parallel with the splash, with a short timeout. Never block indefinitely (R-1).
2. **Refresh triggers:**
   - the 5-minute timer
   - `nextTransitionAt`
   - mobile foreground (`AppState` `active`) or web tab visible (`visibilitychange`)
   - network back online (web `online` event; mobile has no NetInfo, so rely on foreground and the timer unless NetInfo is added [U])
   - `APP_CONFIG_CHANGED`, deduped by `eventId`; Courier refetches for its current key
   - any `503 app_unavailable`
   - the Retry button

   Event, Retry and 503 refreshes bypass the local HTTP cache (R-2).
3. **Fetch failure:** keep a valid cache, otherwise NORMAL. Honour `Retry-After` when it can be read.
4. **Gate:**
   - `blocking && !allowActiveWork` → full blocking screen.
   - `blocking && allowActiveWork` → overlay on every route except the app's active-work allowlist (§4).
   - FORCE_UPDATE → store button (`Linking.openURL(storeUrl)`), re-evaluated locally against `DeviceInfo.getVersion()`.
   - Announcement banner only when `!blocking`, with dismissal remembered per `ruleId`.
   - Emergency (`content === null`) → built-in ar/en text.
5. **Headers:** add `X-App-Key`, `X-App-Version` (mobile) and `X-Platform` to API calls. They are informational only and are never treated as security.
6. **Admin apps:** no integration.

**Placement per app [C]:**
- Mobile: the provider wraps `RootNavigator` inside `AuthProvider` (Courier: it needs the query client for the profile key). The gate sits after the splash and before terms (plan P1-10…13).
- Web: the provider sits above the router (customer: in `main.tsx` beside `QueryProvider`; dashboards: in `main.tsx` above the outer `AuthProvider`). The gate wraps the routes so that `/login` is gated too (COMING_SOON applies before login).

---

## 11. Proposed implementation sequence (P1-18.2 onward)

Each step is small and reviewable, and is stopped for approval as in previous phases.

| Step | Content | Output | Depends on |
|---|---|---|---|
| **P1-18.2** | **Decisions:** Q-1 (VCS for `mobile/Admin`/`shared-ui`); Q-5 (jest in shared-ui, vitest in web, or manual); Q-6 (answer: reuse shared, and declare the dependency in each web `package.json`); R-2 fetch strategy; R-3 (CORS expose: yes/no); D-7 (web reload: drop?); boot timeout value; whether to add NetInfo; whether socket hardening is in scope | Decision record in this doc's successor | – |
| **P1-18.3** | Shared pure core in `@city-market/shared` (`PublicAppConfig` type and parser, cache evaluation, next refresh, announcement visibility, header builder) + `node:test` (+ `test:tz`) | Code + tests | 18.2 |
| **P1-18.4** | Mobile module in `@city-market/mobile-ui` (P1-09): provider, AsyncStorage adapter, AppState, timer, socket hook-in, axios helper (headers + 503), gate, overlay, screens, banner; jest | Code + tests | 18.3, Q-1, Q-5 |
| **P1-18.5** | Pilot: **Customer mobile** (P1-10). Simplest key, no guest mode; validates the boot path with the 2 s splash | App change in the Customer repo | 18.4 |
| **P1-18.6** | **Vendor** and **Delivery** mobile (P1-11/12): spinner boot, nested allowlist routes | Two app changes | 18.5 accepted |
| **P1-18.7** | **Courier** mobile (P1-13): key switch, both rooms, Jobs tab hidden on FREE_COURIER `blockNewWork` | App change | 18.5 |
| **P1-18.8** | Web core (`@city-market/shared/web` headless store) + **customer web** pilot (PWA offline, same-origin) | Code + (vitest if approved) | 18.3 |
| **P1-18.9** | **Vendor** and **delivery** dashboards (cross-origin, R-3/R-8) | Two app changes | 18.8 |
| **P1-18.10** | Admin web and mobile: confirm no integration (no fetch, no headers, no gate). Optional socket hardening for weak apps if approved in 18.2 | Verification note | – |
| **P1-18.11** | End-to-end acceptance on the compose stack and devices (§12), runbook | Report | all |

Precondition for any **production** FORCE_UPDATE: F-4 (real version codes and names, store releases).

---

## 12. Acceptance criteria for the eventual integration

**Applies to every gated app (7)**
1. With no cache, a fetch failure (offline, timeout, 5xx, 429, malformed body) → NORMAL, and the app is fully usable (fail open).
2. A valid cached MAINTENANCE or COMING_SOON is honoured offline until the earliest of `fetchedAt + maxStaleSeconds` and `endsAt` (skew-corrected), and never after. An expired blocking cache is never shown. A corrupt cache is discarded.
3. An admin mode change is visible without user action: about 5–35 s with a live socket (relay, plus the HTTP cache if not bypassed); ≤ 5 min with no socket; at once on foreground or tab focus and on Retry.
4. A scheduled start or end applies at `nextTransitionAt` (±5 s) with the socket and the worker stopped (timer trigger).
5. With `allowActiveWork` true, every allowlisted active-work route stays usable. Everything else shows the blocking overlay. Placing a new order or claiming a job surfaces `503 app_unavailable` as localized text and triggers a refresh.
6. An announcement shows only while not blocking and inside its window. A dismissible one stays dismissed per `ruleId` across restarts.
7. Emergency modes show built-in ar/en text. RULE modes show the rule's ar/en content according to the app language.
8. Arabic (RTL) and English (LTR) render correctly on every new screen. Mobile uses `AppText`.
9. A duplicate `APP_CONFIG_CHANGED` causes at most one extra conditional request. Events for another key change nothing visible.
10. Requests carry `X-App-Key`, `X-Platform` and (mobile) `X-App-Version`. Nothing relies on them for security.
11. Steady-state traffic is one request at start, one per foreground or tab focus, one per 5 minutes, and one per event. There are no retry storms on 429 or 503.

**Mobile only**
12. When the installed version is below `minVersion` (android and ios separately), the ForceUpdate screen opens the correct `storeUrl`. After updating, the gate clears at the next start without network (local re-evaluation). Active-work routes stay usable.
13. Courier: before login and before the profile loads the key is COURIER; a freelance profile switches to FREE_COURIER without showing another key's gate; the Jobs tab is hidden while FREE_COURIER has `blockNewWork`.
14. The boot never exceeds the agreed timeout because of the config fetch.

**Web only**
15. `/login` and `/register` are gated in COMING_SOON and MAINTENANCE (customer, vendor, delivery).
16. Customer web PWA offline launch follows criteria 1 and 2 using localStorage.
17. Vendor and delivery dashboards work cross-origin. Refreshes are not served stale from the browser HTTP cache.

**Admin apps**
18. Admin web and admin mobile make no app-config request and are never gated, in any mode.

---

## Appendix A. Unknowns requiring investigation or decision

- **[U-1]** Whether React Native `fetch`/XHR on iOS (NSURLSession default cache) honours `max-age=30` for this endpoint. It must be verified on a device; Android OkHttp has no cache unless one is configured.
- **[U-2]** Q-1, Q-5, Q-6, D-7 and R-3: decisions (§11, P1-18.2).
- **[U-3]** Store URLs and real `minVersion` values per platform: these are admin data, and none are configured for real builds yet (F-4).
- **[U-4]** Whether the existing jest suites in the four gated mobile apps pass today. They were not run (§2.3).
- **[U-5]** The `X-App-*` headers trigger a CORS preflight on cross-origin dashboards. The API already allows the headers each request asks for (the `cors()` default), so this should work, but it has not been tested.
