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
  marketingServiceClientId: string;
  marketingServiceClientSecret: string;
  // Timeout for each dependency check in /health/ready
  healthCheckTimeoutMs: number;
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
  jwtAccessSecret: { env: "JWT_ACCESS_SECRET", required: true, sensitive: true },
  jwtServiceAccessSecret: { env: "JWT_SERVICE_ACCESS_SECRET", required: true, sensitive: true },
  authServiceTokenUrl: { env: "AUTH_SERVICE_TOKEN_URL", default: "http://localhost:3001/oauth/token" },
  marketingServiceClientId: { env: "MARKETING_SERVICE_CLIENT_ID", default: "marketing-service-id" },
  marketingServiceClientSecret: { env: "MARKETING_SERVICE_CLIENT_SECRET", required: true, sensitive: true },
  healthCheckTimeoutMs: { env: "HEALTH_CHECK_TIMEOUT_MS", default: 2000 },
});

// Service-to-service identity (client credentials → token with scope "marketing").
// No token is fetched until something calls getServiceToken().
export const marketingServiceAuthenticator = new ServiceAuthenticator(
  config.marketingServiceClientId,
  config.marketingServiceClientSecret,
  config.authServiceTokenUrl,
  "MarketingService",
);
