// Imported first by tests that load config/env: values for the required settings, so the
// tests never depend on (or read secrets from) a local .env
import { randomBytes } from "crypto";

// Fresh strong, distinct secrets per run: config/env rejects short or placeholder values
export const strongSecret = () => randomBytes(48).toString("base64url");
process.env.JWT_ACCESS_SECRET = strongSecret();
process.env.JWT_SERVICE_ACCESS_SECRET = strongSecret();
process.env.DB_USER = process.env.MARKETING_TEST_DB_USER ?? "test";
process.env.DB_PASSWORD = process.env.MARKETING_TEST_DB_PASSWORD ?? "test";
process.env.MARKETING_SERVICE_CLIENT_SECRET = strongSecret();
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "error";
