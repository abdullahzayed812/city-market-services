import { Database, Logger } from "@city-market/shared/node";
import { config, marketingServiceAuthenticator } from "./config/env";
import { createAuthPermissionVerifier } from "./infrastructure/http/auth-permission.verifier";
import { createApp } from "./app";
import { NoCache, RedisCache } from "./infrastructure/cache/redis-cache";
import { ConfirmingPublisher } from "./infrastructure/messaging/confirming-publisher";
import { EventOutboxRepository } from "./infrastructure/repositories/event-outbox.repository";
import { AppExperienceAdminRepository } from "./infrastructure/repositories/app-experience-admin.repository";
import { OutboxRelay } from "./application/services/event-relay.service";
import { AppExperienceScheduler } from "./application/services/app-experience-scheduler.service";

const start = async () => {
  const db = Database.getInstance({
    host: config.dbHost,
    port: config.dbPort,
    user: config.dbUser,
    password: config.dbPassword,
    database: config.dbName,
  });

  const cache = config.redisEnabled ? new RedisCache(config.redisUrl) : new NoCache();
  if (!config.redisEnabled) Logger.warn("[marketing] REDIS_ENABLED=false: running without a cache (database only)");

  // P1-07: App Experience events go through the MySQL outbox and a RabbitMQ confirm channel.
  // The publisher connects on first use and again after a drop; the outbox keeps every event
  // until the broker confirmed it.
  const publisher = new ConfirmingPublisher({ url: config.rabbitMqUrl });
  const relay = new OutboxRelay({
    outbox: new EventOutboxRepository(db),
    bus: publisher,
    idleIntervalMs: config.outboxRelayIntervalMs,
  });
  const scheduler = new AppExperienceScheduler({
    repo: new AppExperienceAdminRepository(db),
    dispatcher: relay,
    pollIntervalMs: config.reconcileIntervalMs,
  });

  const app = createApp({
    db,
    cache,
    healthCheckTimeoutMs: config.healthCheckTimeoutMs,
    publicRateLimit: { max: config.publicRateLimitMax, windowMs: config.publicRateLimitWindowMs },
    dispatcher: relay,
    onAdminWrite: () => scheduler.nudge(),
    permissionVerifier: createAuthPermissionVerifier({
      authServiceUrl: config.authServiceUrl,
      timeoutMs: config.permissionCheckTimeoutMs,
      tokens: marketingServiceAuthenticator,
    }),
  });
  const server = app.listen(config.port, () => {
    Logger.info(`Marketing Service running on port ${config.port}`);
  });
  // Startup reconciliation first (announces boundaries passed while the service was down),
  // then the relay publishes anything still pending, from this run or an earlier one
  scheduler.start();
  relay.start();

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    Logger.info(`[marketing] ${signal} received, shutting down`);
    scheduler.stop();
    relay.stop();
    server.close(async () => {
      // Unfinished work stays in MySQL (outbox rows, unannounced state) for the next start
      await Promise.allSettled([scheduler.idle(), relay.idle()]);
      await Promise.allSettled([publisher.close(), cache.close(), db.close()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
};

start().catch((error) => {
  Logger.error("Failed to start Marketing Service", error);
  process.exit(1);
});
