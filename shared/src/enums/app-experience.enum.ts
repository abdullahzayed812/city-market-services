// App Experience Control (MEM Phase 01). These keys are MEM-level and separate from AppType:
// the Courier binary serves two keys (COURIER, FREE_COURIER), and admin apps have no key at all,
// because admin apps are never gated.
export enum AppExperienceKey {
  CUSTOMER = "CUSTOMER",
  MERCHANT = "MERCHANT",
  DELIVERY_OFFICE = "DELIVERY_OFFICE",
  COURIER = "COURIER",
  FREE_COURIER = "FREE_COURIER",
}

// The mode an app is in. Only NORMAL, COMING_SOON, MAINTENANCE and FORCE_UPDATE can be the
// effective (blocking) mode. ANNOUNCEMENT is non-blocking: it is resolved separately and can
// show while the app stays NORMAL.
export enum AppExperienceMode {
  NORMAL = "NORMAL",
  COMING_SOON = "COMING_SOON",
  MAINTENANCE = "MAINTENANCE",
  ANNOUNCEMENT = "ANNOUNCEMENT",
  FORCE_UPDATE = "FORCE_UPDATE",
}

// Modes a scheduled rule may have. FORCE_UPDATE is not one: it comes only from the
// platform's minimum supported version.
export enum AppExperienceRuleMode {
  COMING_SOON = "COMING_SOON",
  MAINTENANCE = "MAINTENANCE",
  ANNOUNCEMENT = "ANNOUNCEMENT",
}

// Only SCHEDULED rules take part in resolution. DRAFT and CANCELLED rules are ignored.
export enum AppExperienceRuleStatus {
  DRAFT = "DRAFT",
  SCHEDULED = "SCHEDULED",
  CANCELLED = "CANCELLED",
}

// Per-app emergency override. Anything other than NONE wins over every other mode.
export enum AppExperienceEmergencyMode {
  NONE = "NONE",
  MAINTENANCE = "MAINTENANCE",
  COMING_SOON = "COMING_SOON",
}

// Why the effective mode is what it is.
export enum AppExperienceModeSource {
  EMERGENCY = "EMERGENCY",
  FORCE_UPDATE = "FORCE_UPDATE",
  RULE = "RULE",
  DEFAULT = "DEFAULT",
}

// Platform reported by a client (X-Platform header / ?platform=). Lowercase on the wire;
// parseClientPlatform() accepts any case. Web has no minimum version.
export enum ClientPlatform {
  ANDROID = "android",
  IOS = "ios",
  WEB = "web",
}
