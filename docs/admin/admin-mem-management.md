# App Experience (MEM) management in the admin apps

Status: implemented 2026-12-09, uncommitted, **not tested against a live stack** (see §9).
Applies to the admin web dashboard (`web/admin-dashboard`) and the admin mobile app
(`mobile/Admin`), which have the same capabilities.

Related: [admin API (P1-06)](../mem/mem-admin-app-experience.md) ·
[permissions (P1-02)](../mem/mem-admin-permissions.md) ·
[scheduler and WebSocket routing (P1-07)](../mem/mem-app-experience-scheduler.md) ·
[client integration of the gated apps (P1-18)](../mem/mem-p1-18-application-integration.md)

## 1. What it is, and what it is not

Admins see and change the App Experience of the **five public app keys**: `CUSTOMER`,
`MERCHANT`, `DELIVERY_OFFICE`, `COURIER`, `FREE_COURIER`. There is no `ADMIN` key, and an
unknown or `ADMIN` key in a web URL sends the admin back to the overview.

The admin apps are **clients of the existing marketing-service admin API**. They add no
configuration store, no rule evaluation and no enforcement:

- The **effective state** (mode, reason, blocking, active rule, announcement, next transition)
  always comes from `GET …/preview`, which runs the same resolver as the public endpoint.
  Neither UI decides whether a rule applies.
- **Validation** (lengths, URLs, windows, which fields a mode accepts, version formats,
  emergency reason) is the backend's. The UI sends what was typed and shows the backend's
  answer. The only client-side check is that a typed date can be turned into an instant.
- **Authorization** is the backend's. Hiding a control is a convenience, not a boundary.
- Neither admin app calls `/public/app-config/*` or `/internal/app-availability/*`, and
  neither has an App Experience gate. Tests assert both. Admin apps keep working during any
  emergency.

## 2. Where it is

| | Web dashboard | Mobile app |
|---|---|---|
| Entry | Sidebar → **App Experience** (`/app-experience`) | More → **App Experience** |
| Overview | `pages/AppExperience.tsx` | `screens/mem/MemOverviewScreen.tsx` |
| One app | `pages/AppExperienceApp.tsx` (`/app-experience/:appKey`), tabs: State & emergency · Schedules · Force update · Preview · History | `MemAppScreen` (state, emergency, force update, schedules) → `MemEmergency`, `MemForceUpdate`, `MemRule`, `MemRuleForm`, `MemPreview`, `MemHistory` |
| Data hooks | `features/app-experience/mem.ts` | `features/mem/memHooks.ts` |
| Display pieces | `features/app-experience/MemBits.tsx`, `MemDialogs.tsx` | `features/mem/MemBits.tsx` |

Both apps use **one shared client**, `shared/src/utils/app-experience/admin-client.ts`
(exported from `@city-market/shared`). It contains:

- the endpoint calls and their bodies;
- the response types;
- permission → capability mapping;
- error classification and error-text keys;
- form ↔ request shaping (only changed fields on edits; only the fields a mode accepts);
- the app list.

The strings live in the `mem` section of `web/admin-dashboard/src/locales/{en,ar}/translation.json`,
which is byte-identical to `mobile/Admin/src/locales/{en,ar}/web.json` (a test checks this).

## 3. Capabilities

| Capability | How |
|---|---|
| Overview of every app | `GET /` + `GET /:appKey/preview` per app: mode, source (rule / emergency / minimum version / nothing), new work blocked, active rule, announcement, next transition, `configVersion`, last change |
| Modes NORMAL / MAINTENANCE / COMING_SOON | Through **rules**. NORMAL is "no applicable rule and no emergency". To return an app to NORMAL, cancel the active rule (its id is in the preview) or turn the emergency off. There is no separate "set mode" API, and none was invented. |
| EMERGENCY | `POST` / `DELETE /:appKey/emergency`. Form (mode, block new work, reason), then an explicit confirmation step naming the app and its effect. Reason rules are the backend's (`reason_too_short`, …). |
| Scheduled rules | List (filter by status and kind), create as draft or create-and-schedule, edit (changed fields only), schedule (confirmed), cancel (confirmed, optional reason), per-rule history |
| "Delete" | Not supported by the backend: a rule is **cancelled** (`DELETE …/rules/:id` sets CANCELLED and keeps the row). The UI says so. |
| Announcements | Rules with mode `ANNOUNCEMENT`, separate from blocking modes: their own "New announcement" action and a kind filter. They never change the app's mode. |
| Force update | `PUT /:appKey` with the six baseline fields. A permanent notice explains that **every current mobile build reports version 1.0**: a minimum above 1.0 would block every installed app with no newer build to update to. Typing such a minimum shows a warning, and saving it needs a confirmation. No version is ever filled in by the UI. Web has no minimum. |
| Preview / impact | `GET /:appKey/preview` with optional platform, version, instant and "include this rule as if scheduled" (draft impact before scheduling). The result is the server's answer, described in words (full-screen page or not, new work blocked, announcement shown). Nothing is saved. |
| History | `GET /:appKey/history` (new, §5): the app's settings/emergency entries and every rule's entries, newest first, with actor, time, reason, `configVersion` and changed fields. Read-only: no edit/delete control exists and the API has none. |

## 4. Permissions

The apps read `GET /api/v1/auth/admin/permissions/me` (auth_db, not the token) only to decide
what to **show**. marketing-service enforces every request on its own (token `perms` claim +
live auth-service check, fail closed).

| Holds | Sees | Can |
|---|---|---|
| neither `APP_CONTROL` nor `APP_EMERGENCY` | an explanation of the required permissions; no MEM request is made | nothing |
| `APP_EMERGENCY` only | everything (read) | emergency on/off. Rules and force update are read-only with an explanation. |
| `APP_CONTROL` only | everything (read) | rules (create/edit/schedule/cancel), announcements, force update. The emergency switch is hidden with an explanation. |
| both | everything | everything |

No permission is granted automatically. A newly granted permission is in the access token only
after the next sign-in or refresh. A 403 `insufficient_permissions` or 401
`stale_permission_claim` / `invalid_permission_claim` shows the backend's error plus
"sign in again to refresh them", and re-reads `permissions/me`. MFA, session expiry and sign-out
are unchanged (the existing axios clients are used as they are).

## 5. Backend change (one, read-only)

`GET /api/v1/marketing/admin/app-experience/:appKey/history?limit=1..200` (default 50), either
permission. It reads the existing `admin_audit_log` rows: the app's `APP_EXPERIENCE_CONFIG`
entries plus the `APP_EXPERIENCE_RULE` entries of the rules whose `app_key` is that app (a rule
never changes app). These are two index range reads (`idx_audit_entity`), each bounded by the
limit, merged newest first. Same view shape as `…/audit`. No schema change and no write path.
Only `GET` is routed; `POST/PUT/PATCH/DELETE` are refused (404/405, tested).

Files:
- `core/interfaces/app-experience-admin.repository.ts` (`listAppHistory`)
- `infrastructure/repositories/app-experience-admin.repository.ts`
- `application/services/app-experience-admin.service.ts` (`appHistory`)
- `presentation/controllers/app-experience-admin.controller.ts`
- `presentation/routes/route-categories.ts`

Documented in [mem-admin-app-experience.md](../mem/mem-admin-app-experience.md).

## 6. API mapping

All paths are relative to the admin apps' API base (`/api/v1`).

| UI action | Request | Notes |
|---|---|---|
| Permissions | `GET /auth/admin/permissions/me` | show/hide only |
| Overview | `GET /marketing/admin/app-experience` + `GET …/:appKey/preview` ×5 | |
| App state | `GET …/:appKey` + `GET …/:appKey/preview` | |
| Force update | `PUT …/:appKey` `{changed baseline fields, expectedConfigVersion, reason?}` | emptied field → `null` |
| Emergency on | `POST …/:appKey/emergency` `{mode, reason, blockNewWork, expectedConfigVersion}` | after confirmation |
| Emergency off | `DELETE …/:appKey/emergency` `{reason, expectedConfigVersion}` | after confirmation |
| Rules list | `GET …/:appKey/rules?status=&limit=200&offset=0` | kind filter is client-side over the page |
| New rule | `POST …/:appKey/rules` `{mode, status: DRAFT\|SCHEDULED, fields of that mode, expectedConfigVersion, reason?}` | |
| Edit rule | `PUT …/:appKey/rules/:id` `{changed fields, expectedConfigVersion, reason?}` | mode never sent |
| Schedule | `POST …/:appKey/rules/:id/schedule` `{expectedConfigVersion, reason?}` | after confirmation |
| Cancel | `DELETE …/:appKey/rules/:id` `{expectedConfigVersion, reason?}` | after confirmation |
| Rule history | `GET …/:appKey/rules/:id/audit?limit=` | |
| Preview | `GET …/:appKey/preview?platform=&version=&at=&includeRuleId=` | `includeRuleId` repeated |
| History | `GET …/:appKey/history?limit=200` | new |

Dates are entered in the device's time zone (web `datetime-local`; mobile `YYYY-MM-DD HH:mm`,
there is no date picker in the app) and sent as ISO-8601 UTC. The backend requires a zone and
rejects anything else.

## 7. Concurrency

Every write sends the `configVersion` the screen last read as `expectedConfigVersion`. The backend
locks the app row and answers 409 `config_version_conflict` (or `concurrent_modification`) when
another admin, the other app, or the scheduler changed the app in between. The UI then re-reads
everything (invalidates the `memAdmin` queries), shows "someone else changed this app…", and
keeps the dialog open so the admin can review and retry. The force-update form restarts from
the server values. **There is no frontend locking**: the backend's version check is the only
concurrency control, and it covers every write.

## 8. Real-time sync (web ↔ mobile ↔ scheduler)

No new socket protocol. Every MEM write and every scheduler transition already puts
`ADMIN_DATA_CHANGED {resource: "app-experience", resourceId, action, appKey, actorUserId}`
in the outbox (`actorUserId` is null for the scheduler). websocket-gateway forwards it to the
`role:ADMIN` room. The shared mapping now has `"app-experience" → ["memAdmin"]`
(`AdminQueryKeys.appExperience`, `shared/src/utils/admin-realtime.ts`). Both admin apps already
use this mapping, so every open MEM screen refetches within ~250 ms. Duplicate events are dropped
by event id (existing `RecentEventIds`).

Fallbacks:
- **Reconnect:** both apps already invalidate all queries on socket reconnect; mobile also does so
  on returning to the foreground.
- **Polling:** config and preview queries refetch every 60 s.
- **Schedule boundaries:** a timer refetches at the server's `nextTransitionAt` (+1 s).

The overview shows "Live updates" or "Refreshing every minute" from the socket status.
`APP_CONFIG_CHANGED` goes to app rooms only and is ignored by admins.

## 9. Tests and verification

| Suite | Result |
|---|---|
| shared `npm test` (incl. new `admin-client.test.ts`: endpoints, bodies, parsing, capabilities, errors, forms, force-update warning, date conversion, rule actions, realtime mapping) | 360/360 |
| marketing-service `npm test` (incl. history tests in `admin-app-experience.test.ts`, the new endpoint in the permission matrix, and the new cross-app contract test `admin-client-contract.test.ts`) | 320/320 |
| marketing-service `admin.mysql.test.ts` on a disposable MySQL 8.0 container (removed afterwards) | 8 pass, 1 skipped (Redis not configured) |
| mobile/Admin `jest` (new `mem.test.tsx` 14 tests + 1 MEM case in `realtime.test.tsx`) | 34/34, `tsc` clean, eslint clean for new files |
| web/admin-dashboard `npm test` (new, `src/__tests__/appExperience.test.tsx`, 13 tests) | 13/13 |
| web/admin-dashboard `npm run build` | OK |
| web/admin-dashboard `eslint .` | 147 errors, all pre-existing, unchanged; 0 in new files |

The **cross-app contract test** runs the shared admin client (the code both admin apps use)
against the real marketing-service app with an in-memory store:
- the full workflow;
- the conflict, permission and validation codes;
- the outbox events and their realtime mapping;
- that every error code met has a text in both admin locales.

**Not done:** no live run against the running stack, and no browser or device session. The live
services were not rebuilt or restarted (not authorized), and no live MEM configuration was
changed. Before using it live:
1. Rebuild/restart marketing-service so it serves `/history`.
2. Deploy the admin web build.
3. Build the admin mobile app.

The admin screens use `/history` only on the History views; everything else works with the
currently running service.

Web test setup note: `web/admin-dashboard` pins its own `react`/`react-dom` 19.2.0, while the
React libraries it uses are hoisted to the workspace root next to 19.2.6. `vitest.config.ts`
points tests at the root React (and inlines `@radix-ui`, which is installed locally) so there is
one React; the production build is unchanged (vite `dedupe`).

## 10. Known limits and risks

- **Force update cannot be used meaningfully** until mobile builds report real versions (audit
  F-4); the UI says so and warns on any minimum above 1.0.
- **No hard delete** of rules (by design); cancel keeps history.
- **No multi-app actions**: each app is changed separately (the API is per app).
- **No localized force-update message**: the gated apps use their built-in text.
- **Rules list**: the kind filter applies to up to 200 rules per status filter (the API's page
  size); older ones beyond that are not shown.
- **Actor names**: history shows actor user ids (the audit stores ids; no name lookup was
  added).
- **`permissions/me` is advisory**: if it fails, the screens show the error and no controls; the
  backend still decides every request.
