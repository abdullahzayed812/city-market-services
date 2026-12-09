// Imported first by every test: settings the code under test reads, so tests never depend
// on (or read secrets from) a local .env. Fresh strong secrets per run.
import { randomBytes } from "crypto";

const strong = () => randomBytes(48).toString("base64url");
process.env.JWT_ACCESS_SECRET = strong();
process.env.JWT_SERVICE_ACCESS_SECRET = strong();
process.env.DB_USER = process.env.DB_USER ?? "test";
process.env.DB_PASSWORD = process.env.DB_PASSWORD ?? "test";
process.env.DELIVERY_SERVICE_CLIENT_SECRET = strong();
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "error";
