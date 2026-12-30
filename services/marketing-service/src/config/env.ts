import { ConfigLoader, ServiceAuthenticator } from "@city-market/shared/node";

export interface MarketingConfig {
  port: number;
  dbHost: string;
  dbPort: number;
  dbUser: string;
  dbPassword: string;
  dbName: string;
  redisUrl: string;
  // false = run without Redis (every read goes to the database)
  redisEnabled: boolean;
  rabbitMqUrl: string;
  jwtAccessSecret: string;
  jwtServiceAccessSecret: string;
  authServiceTokenUrl: string;
  // auth-service base URL (internal network): the admin permission check (P1-06 prerequisite)
  authServiceUrl: string;
  // Hard limit for one permission check, service-token fetch and retry included
  permissionCheckTimeoutMs: number;
  marketingServiceClientId: string;
  marketingServiceClientSecret: string;
  // Timeout for each dependency check in /health/ready
  healthCheckTimeoutMs: number;
  // Per-IP limit on /public/* (second line behind the edge's own per-IP limit)
  publicRateLimitMax: number;
  publicRateLimitWindowMs: number;
  // P1-07: longest gap between two App Experience reconciliation cycles (boundaries known to
  // this replica fire on their own timer; this bounds rules scheduled through another replica)
  reconcileIntervalMs: number;
  // P1-07: how often the outbox relay looks for events that are still unpublished
  outboxRelayIntervalMs: number;
  // Marketing platform (Phase 2): other services this one reads from, and the public image base
  catalogServiceUrl: string;
  vendorServiceUrl: string;
  mediaServiceUrl: string;
  cdnUrl: string;
  // Timeout of one call to catalog / vendor / media
  dependencyTimeoutMs: number;
}

export const config = ConfigLoader.load<MarketingConfig>({
  port: { env: "PORT", default: 3013 },
  dbHost: { env: "DB_HOST", default: "localhost" },
  dbPort: { env: "DB_PORT", default: 3306 },
  dbUser: { env: "DB_USER", required: true },
  dbPassword: { env: "DB_PASSWORD", required: true, sensitive: true },
  dbName: { env: "DB_NAME", default: "marketing_db" },
  redisUrl: { env: "REDIS_URL", default: "redis://localhost:6379" },
  redisEnabled: { env: "REDIS_ENABLED", default: true },
  rabbitMqUrl: { env: "RABBITMQ_URL", default: "amqp://localhost" },
  // The shared authenticate middleware reads these from process.env on each request; they
  // are required here so a missing secret stops the service at startup, not at the first call
  jwtAccessSecret: { env: "JWT_ACCESS_SECRET", secret: true, sensitive: true },
  jwtServiceAccessSecret: { env: "JWT_SERVICE_ACCESS_SECRET", secret: true, sensitive: true },
  authServiceTokenUrl: { env: "AUTH_SERVICE_TOKEN_URL", default: "http://localhost:3001/oauth/token" },
  authServiceUrl: { env: "AUTH_SERVICE_URL", default: "http://localhost:3001" },
  permissionCheckTimeoutMs: { env: "PERMISSION_CHECK_TIMEOUT_MS", default: 2000 },
  marketingServiceClientId: { env: "MARKETING_SERVICE_CLIENT_ID", default: "marketing-service-id" },
  marketingServiceClientSecret: { env: "MARKETING_SERVICE_CLIENT_SECRET", secret: true, sensitive: true },
  healthCheckTimeoutMs: { env: "HEALTH_CHECK_TIMEOUT_MS", default: 2000 },
  publicRateLimitMax: { env: "PUBLIC_RATE_LIMIT_MAX", default: 300 },
  publicRateLimitWindowMs: { env: "PUBLIC_RATE_LIMIT_WINDOW_MS", default: 60000 },
  reconcileIntervalMs: { env: "APP_EXPERIENCE_RECONCILE_INTERVAL_MS", default: 30000 },
  outboxRelayIntervalMs: { env: "APP_EXPERIENCE_OUTBOX_RELAY_INTERVAL_MS", default: 5000 },
  catalogServiceUrl: { env: "CATALOG_SERVICE_URL", default: "http://localhost:3004" },
  vendorServiceUrl: { env: "VENDOR_SERVICE_URL", default: "http://localhost:3003" },
  mediaServiceUrl: { env: "MEDIA_SERVICE_URL", default: "http://localhost:3012" },
  cdnUrl: { env: "CDN_URL", default: "https://pub-7511c1b2d5e34cdb8067140032d3eec0.r2.dev" },
  dependencyTimeoutMs: { env: "MARKETING_DEPENDENCY_TIMEOUT_MS", default: 3000 },
});

// Service-to-service identity (client credentials → token with scope "marketing").
// No token is fetched until something calls getServiceToken().
export const marketingServiceAuthenticator = new ServiceAuthenticator(
  config.marketingServiceClientId,
  config.marketingServiceClientSecret,
  config.authServiceTokenUrl,
  "MarketingService",
);
