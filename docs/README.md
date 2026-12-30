# CityMarket documentation

Project-level guides stay at the repository root: [`README.md`](../README.md), [`DEPLOYMENT.md`](../DEPLOYMENT.md), [`PRODUCTION_CHECKLIST.md`](../PRODUCTION_CHECKLIST.md). Load-test suite details: [`load-tests/README.md`](../load-tests/README.md).

## Architecture
System-wide design and analysis.
- [Order & stock validation (saga) architecture](architecture/status-flow.md)
- [Delivery flow refactor: architectural analysis](architecture/newflow.md)
- [SLA timer system](architecture/SLA-system.md)
- [Notification system](architecture/notification-system.md)

## Features
Specs, plans and audits per feature.
- [Admin mobile app, real-time admin screens, admin notifications](features/admin-mobile.md)
- [Customer web app](features/customer-web-app.md)
- [Merchant onboarding](features/merchant-onboarding.md)
- [Merchant product proposals](features/product-submissions.md)
- [Product catalog (global products)](features/product-catalog.md)
- [Delivery service audit & freelance couriers](features/freelance-couriers-audit.md)
- [Maps, delivery fees & service area](features/maps-delivery-fee-and-service-area.md) (supersedes [service-area geofencing](features/service-area-geofencing.md), kept as history)
- [Mobile UI/UX redesign](features/mobile-ui-redesign.md)

## MEM: Marketing & Experience Management
Read in this order:
1. [Phase 0 audit and plan](mem/marketing-experience-audit.md)
2. [Phase 01 execution plan](mem/mem-phase-01-plan.md) (task statuses)
3. [P1-02 admin permissions](mem/mem-admin-permissions.md)
4. [P1-05 public app config API](mem/mem-public-app-config.md)
5. [P1-06 App Experience admin API](mem/mem-admin-app-experience.md)
6. [P1-07 scheduler, reconciler, WebSocket routing](mem/mem-app-experience-scheduler.md)
7. P1-08 backend enforcement: [implementation notes, decisions and operations runbook](mem/mem-p1-08-backend-enforcement.md) (deploy order, env vars, shadow default, activation, monitoring, rollback: §8), with the [audit](mem/mem-p1-08-backend-enforcement-audit.md) as a historical record
8. [P1-18 client integration of the seven gated apps](mem/mem-p1-18-application-integration.md), with its [final report](mem/mem-p1-18-final-report.md)
9. [Phase 2 marketing platform and customer home: audit and plan](mem/mem-p2-marketing-platform-audit.md) (ads, placements, R2 uploads, vendor campaigns and offers, dynamic homepage)

## Admin
- [App Experience (MEM) management in the admin web dashboard and admin mobile app](admin/admin-mem-management.md): screens, permissions, API mapping, real-time sync, tests

## Deployment
- [Docker](deployment/docker.md)
- [Nginx](deployment/nginx.md)
- [Scripts](deployment/scripts.md)
- [Production setup explained](deployment/production-setup-explained.md)
- [Preparing for production (readiness review)](deployment/preparing-production.md)

## Security
- [Secret rotation](security/secret-rotation.md)
- [Token handling analysis](security/token_handling_analysis.md)

## Testing
- [Load testing: running against each environment](testing/load-testing.md)
- [Load testing guide](testing/load-testing-guide.md)
- [Load test results (2026-10-09)](testing/load-test-results.md)

## Incidents
Root-cause write-ups, kept as historical records.
- [Cancelled vendor orders leaking into delivery data](incidents/cancelled-vendor-order-in-delivery-fix.md)
- [Session refresh race condition](incidents/session-refresh-race-condition.md)
- [VPS-only refresh token 401](incidents/vps-refresh-401-root-cause.md)

## Pointers at old paths
`load-testing.md`, `freelance-couriers-audit.md`, `mem-public-app-config.md` and `mem-p1-08-backend-enforcement.md` in this folder are short "moved" pointers kept for code, scripts and configuration that still mention the old paths.
