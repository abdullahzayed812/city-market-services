// Spawned by service-clients.test.ts: loads the real config module (which exits on a bad
// secret) and prints only non-secret facts about it
import { config } from "../../config/env";

process.stdout.write(
  `${JSON.stringify({ clients: config.registeredServiceClients.map((c) => ({ clientId: c.clientId, scope: c.scope })) })}\n`,
);
