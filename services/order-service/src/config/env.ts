import { ConfigLoader, ServiceAuthenticator } from "@city-market/shared/node";

export const config = ConfigLoader.load<{
  port: number;
  dbHost: string;
  dbPort: number;
  dbUser: string;
  dbPassword: string;
  dbName: string;
  catalogServiceUrl: string;
  vendorServiceUrl: string;
  userServiceUrl: string;
  authServiceUrl: string;
  orderServiceClientId: string;
  orderServiceClientSecret: string;
  authServiceTokenUrl: string;
  rabbitMqUrl: string;
  redisUrl: string;
  vendorConfirmationSlaMins: number;
  customerDecisionSlaMins: number;
  marketingServiceUrl?: string;
  appAvailabilityEnforcement?: string;
}>({
  port: { env: "PORT", default: 3005 },
  dbHost: { env: "DB_HOST", default: "localhost" },
  dbPort: { env: "DB_PORT", default: 3306 },
  dbUser: { env: "DB_USER", required: true },
  dbPassword: { env: "DB_PASSWORD", required: true, sensitive: true },
  dbName: { env: "DB_NAME", default: "order_db" },
  // JWT verification keys (read by the shared authenticate): strict secrets, so a missing,
  // placeholder or weak key stops the service at startup
  jwtAccessSecret: { env: "JWT_ACCESS_SECRET", secret: true, sensitive: true },
  jwtServiceAccessSecret: { env: "JWT_SERVICE_ACCESS_SECRET", secret: true, sensitive: true },
  catalogServiceUrl: { env: "CATALOG_SERVICE_URL", default: "http://localhost:3004" },
  vendorServiceUrl: { env: "VENDOR_SERVICE_URL", default: "http://localhost:3003" },
  userServiceUrl: { env: "USER_SERVICE_URL", default: "http://localhost:3002" },
  authServiceUrl: { env: "AUTH_SERVICE_URL", default: "http://localhost:3001" },
  orderServiceClientId: { env: "ORDER_SERVICE_CLIENT_ID", default: "order-service-id" },
  orderServiceClientSecret: { env: "ORDER_SERVICE_CLIENT_SECRET", secret: true, sensitive: true },
  authServiceTokenUrl: { env: "AUTH_SERVICE_TOKEN_URL", default: "http://localhost:3001/oauth/token" },
  rabbitMqUrl: { env: "RABBITMQ_URL", default: "amqp://localhost" },
  redisUrl: { env: "REDIS_URL", default: "redis://localhost:6379" },
  vendorConfirmationSlaMins: { env: "VENDOR_CONFIRMATION_SLA_MINUTES", default: 10 },
  customerDecisionSlaMins: { env: "CUSTOMER_DECISION_SLA_MINUTES", default: 15 },
  // MEM P1-08.5: CUSTOMER new-work availability (marketing-service /internal, scope "order")
  // MEM P1-08: no defaults on purpose. Validated by resolveAvailabilitySettings (shared): a missing or
  // invalid URL disables checks with a startup warning; a missing or invalid mode means "shadow".
  marketingServiceUrl: { env: "MARKETING_SERVICE_URL" },
  appAvailabilityEnforcement: { env: "APP_AVAILABILITY_ENFORCEMENT" },
});

export const orderServiceAuthenticator = new ServiceAuthenticator(
  config.orderServiceClientId,
  config.orderServiceClientSecret,
  config.authServiceTokenUrl,
  "OrderService"
);
