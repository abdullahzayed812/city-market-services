// config/env.ts requires this at import time; imported before ../events
// Strong, distinct per-run secrets (always set: config/env rejects short or placeholder values)
import { randomBytes } from "crypto";
process.env.WEBSOCKET_GATEWAY_CLIENT_SECRET = randomBytes(48).toString("base64url");
process.env.JWT_ACCESS_SECRET = randomBytes(48).toString("base64url");
