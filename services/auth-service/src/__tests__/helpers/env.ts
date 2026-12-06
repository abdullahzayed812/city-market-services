// Imported first by every test that loads config/env. Each run gets fresh, strong, distinct
// random secrets (config/env rejects short, placeholder or shared values), so no test depends
// on, or could leak, a secret from a local .env (dotenv never overrides values set here).
import { randomBytes } from "crypto";

export const strongSecret = () => randomBytes(48).toString("base64url");

const NAMES = [
  "JWT_ACCESS_SECRET",
  "JWT_SERVICE_ACCESS_SECRET",
  "ADMIN_SERVICE_CLIENT_SECRET",
  "ORDER_SERVICE_CLIENT_SECRET",
  "DELIVERY_SERVICE_CLIENT_SECRET",
  "WEBSOCKET_GATEWAY_CLIENT_SECRET",
  "RATING_SERVICE_CLIENT_SECRET",
  "PAYMENT_SERVICE_CLIENT_SECRET",
  "CATALOG_SERVICE_CLIENT_SECRET",
  "NOTIFICATION_SERVICE_CLIENT_SECRET",
  "VENDOR_SERVICE_CLIENT_SECRET",
  "MARKETING_SERVICE_CLIENT_SECRET",
] as const;

export type SecretName = (typeof NAMES)[number];
export const SECRET_NAMES: readonly SecretName[] = NAMES;

export const TEST_SECRETS = Object.fromEntries(NAMES.map((n) => [n, strongSecret()])) as Record<SecretName, string>;

/** A complete, valid environment for auth-service config (for child processes too). */
export const validAuthEnv = (): Record<string, string> => ({
  DB_USER: "unused",
  DB_PASSWORD: "unused",
  ...TEST_SECRETS,
});

for (const [name, value] of Object.entries(validAuthEnv())) process.env[name] = value;
for (const id of ["ADMIN_SERVICE", "ORDER_SERVICE", "DELIVERY_SERVICE", "RATING_SERVICE", "PAYMENT_SERVICE", "CATALOG_SERVICE", "NOTIFICATION_SERVICE", "VENDOR_SERVICE", "MARKETING_SERVICE"]) {
  delete process.env[`${id}_CLIENT_ID`];
}
delete process.env.WEBSOCKET_GATEWAY_CLIENT_ID;
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "error";
