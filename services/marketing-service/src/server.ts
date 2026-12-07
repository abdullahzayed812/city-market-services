import { Database, Logger, rabbitMQBus } from "@city-market/shared/node";
import { config, marketingServiceAuthenticator } from "./config/env";
import { createAuthPermissionVerifier } from "./infrastructure/http/auth-permission.verifier";
import { createApp } from "./app";
import { NoCache, RedisCache } from "./infrastructure/cache/redis-cache";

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

  // Reconnects on its own when RabbitMQ is not up yet; never throws here
  await rabbitMQBus.connect();

  const app = createApp({
    db,
    cache,
    healthCheckTimeoutMs: config.healthCheckTimeoutMs,
    publicRateLimit: { max: config.publicRateLimitMax, windowMs: config.publicRateLimitWindowMs },
    events: rabbitMQBus,
    permissionVerifier: createAuthPermissionVerifier({
      authServiceUrl: config.authServiceUrl,
      timeoutMs: config.permissionCheckTimeoutMs,
      tokens: marketingServiceAuthenticator,
    }),
  });
  const server = app.listen(config.port, () => {
    Logger.info(`Marketing Service running on port ${config.port}`);
  });

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    Logger.info(`[marketing] ${signal} received, shutting down`);
    server.close(async () => {
      await Promise.allSettled([cache.close(), db.close()]);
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
