// Spawned by config.test.ts: loads the real config module and prints the non-secret fields
import { config } from "../../config/env";

const { dbPassword, jwtAccessSecret, jwtServiceAccessSecret, marketingServiceClientSecret, ...publicFields } = config;
void dbPassword;
void jwtAccessSecret;
void jwtServiceAccessSecret;
void marketingServiceClientSecret;
process.stdout.write(`${JSON.stringify(publicFields)}\n`);
