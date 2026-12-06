// Granular admin permissions (MEM decision D-4). Held by ADMIN users only and carried in the
// access token's `perms` claim. Phase 01 enforces APP_CONTROL, APP_EMERGENCY and
// ADMIN_PERMISSIONS_MANAGE; the others are enforced in the phases that add their features.
export enum AdminPermission {
  APP_CONTROL = "APP_CONTROL",
  APP_EMERGENCY = "APP_EMERGENCY",
  MARKETING_MANAGE = "MARKETING_MANAGE",
  MARKETING_APPROVE = "MARKETING_APPROVE",
  COUPONS_MANAGE = "COUPONS_MANAGE",
  ADS_PAYMENTS = "ADS_PAYMENTS",
  ADMIN_PERMISSIONS_MANAGE = "ADMIN_PERMISSIONS_MANAGE",
}
