import { AppExperienceKey, UserRole } from "@city-market/shared";

// MEM P1-07: which sockets hear about App Experience changes.
//
// App rooms (`app:<KEY>`) are joined by the SERVER at connection time, from the role in the
// verified access token. There is no client subscribe message: a client can't name an app
// key, so it can't listen to another app's channel or to an admin channel. On reconnect the
// rooms are derived again from the new token; on disconnect socket.io drops them all.
//
// Mapping (docs/mem-public-app-config.md §2): customer → CUSTOMER, vendor (merchant) →
// MERCHANT, delivery manager → DELIVERY_OFFICE, courier → COURIER and FREE_COURIER (the
// Courier app picks its key from the courier profile, D-5; both configs are public data, so
// the client decides, as the approved plan says). Admins get no app room: they are never
// gated and hear about App Experience changes through ADMIN_DATA_CHANGED only.

export const appRoom = (appKey: AppExperienceKey) => `app:${appKey}`;

const APP_KEYS_BY_ROLE: Partial<Record<UserRole, readonly AppExperienceKey[]>> = {
  [UserRole.CUSTOMER]: [AppExperienceKey.CUSTOMER],
  [UserRole.VENDOR]: [AppExperienceKey.MERCHANT],
  [UserRole.DELIVERY_MANAGER]: [AppExperienceKey.DELIVERY_OFFICE],
  [UserRole.COURIER]: [AppExperienceKey.COURIER, AppExperienceKey.FREE_COURIER],
};

/** App rooms a socket of this (verified) role joins; none for admins or unknown roles. */
export const appRoomsForRole = (role: unknown): string[] =>
  Object.prototype.hasOwnProperty.call(APP_KEYS_BY_ROLE, role as string) ? APP_KEYS_BY_ROLE[role as UserRole]!.map(appRoom) : [];

/** Thrown for an event that can never be routed: the shared bus sends it straight to the DLQ. */
export class EventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const APP_KEYS = new Set<string>(Object.values(AppExperienceKey));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const EVENT_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/** The id a consumer dedupes by; an event without a usable id is malformed. */
export const eventIdOf = (event: unknown): string => {
  const id = isRecord(event) ? event.id : undefined;
  if (typeof id !== "string" || !EVENT_ID.test(id)) throw new EventValidationError("event without a valid id");
  return id;
};

const TRIGGERS = new Set(["ADMIN", "SCHEDULE"]);

/**
 * APP_CONFIG_CHANGED → what app sockets receive: {appKey, configVersion, eventId, trigger?},
 * rebuilt from the validated fields only (nothing else in a payload is ever forwarded to apps).
 * `trigger` (ADMIN | SCHEDULE) is forwarded when present and valid; events published before it
 * existed have none. configVersion does not change on a SCHEDULE event: clients re-fetch on
 * every event and dedupe by eventId only.
 */
export const appConfigChangedPayload = (
  event: unknown,
): { appKey: AppExperienceKey; configVersion: number; eventId: string; trigger?: "ADMIN" | "SCHEDULE" } => {
  const eventId = eventIdOf(event);
  const p = isRecord(event) ? event.payload : undefined;
  if (!isRecord(p)) throw new EventValidationError("APP_CONFIG_CHANGED without a payload");
  if (typeof p.appKey !== "string" || !APP_KEYS.has(p.appKey)) throw new EventValidationError("APP_CONFIG_CHANGED with an unknown appKey");
  const v = p.configVersion;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new EventValidationError("APP_CONFIG_CHANGED with an invalid configVersion");
  if (p.trigger !== undefined && (typeof p.trigger !== "string" || !TRIGGERS.has(p.trigger))) {
    throw new EventValidationError("APP_CONFIG_CHANGED with an invalid trigger");
  }
  const out: { appKey: AppExperienceKey; configVersion: number; eventId: string; trigger?: "ADMIN" | "SCHEDULE" } = {
    appKey: p.appKey as AppExperienceKey,
    configVersion: v,
    eventId,
  };
  if (p.trigger !== undefined) out.trigger = p.trigger as "ADMIN" | "SCHEDULE";
  return out;
};

/** ADMIN_DATA_CHANGED keeps its payload as it is (admin-service and marketing-service), plus eventId. */
export const adminDataChangedPayload = (event: unknown): Record<string, unknown> => {
  const eventId = eventIdOf(event);
  const p = isRecord(event) ? event.payload : undefined;
  if (!isRecord(p)) throw new EventValidationError("ADMIN_DATA_CHANGED without a payload");
  return { ...p, eventId };
};
