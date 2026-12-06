import { AppExperienceKey } from "../../enums/app-experience.enum.js";

/** The fields of a courier profile that decide the app key. */
export interface CourierProfileLike {
  courierType?: string | null;
}

/**
 * App key for the Courier app (decision D-5). One binary serves office and freelance couriers:
 * - before login, and until the courier profile has loaded → COURIER
 * - profile loaded with courierType "FREELANCE" → FREE_COURIER
 * - any other courier type → COURIER
 */
export function resolveCourierAppKey(profile?: CourierProfileLike | null): AppExperienceKey.COURIER | AppExperienceKey.FREE_COURIER {
  return profile?.courierType === "FREELANCE" ? AppExperienceKey.FREE_COURIER : AppExperienceKey.COURIER;
}
