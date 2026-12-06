import { ConfigLoader, ConfigSchema } from "@city-market/shared/node";

// Every registered service client: its id (not a secret, so it may default), its secret and
// its scope. The scope comes only from here; a token request can never choose it.
export const SERVICE_CLIENTS = [
  { key: "admin", idEnv: "ADMIN_SERVICE_CLIENT_ID", defaultId: "admin-service-id", secretEnv: "ADMIN_SERVICE_CLIENT_SECRET", scope: "admin" },
  { key: "order", idEnv: "ORDER_SERVICE_CLIENT_ID", defaultId: "order-service-id", secretEnv: "ORDER_SERVICE_CLIENT_SECRET", scope: "order" },
  { key: "delivery", idEnv: "DELIVERY_SERVICE_CLIENT_ID", defaultId: "delivery-service-id", secretEnv: "DELIVERY_SERVICE_CLIENT_SECRET", scope: "delivery" },
  { key: "websocket", idEnv: "WEBSOCKET_GATEWAY_CLIENT_ID", defaultId: "websocket-gateway-id", secretEnv: "WEBSOCKET_GATEWAY_CLIENT_SECRET", scope: "websocket" },
  { key: "rating", idEnv: "RATING_SERVICE_CLIENT_ID", defaultId: "rating-service-id", secretEnv: "RATING_SERVICE_CLIENT_SECRET", scope: "rating" },
  { key: "payment", idEnv: "PAYMENT_SERVICE_CLIENT_ID", defaultId: "payment-service-id", secretEnv: "PAYMENT_SERVICE_CLIENT_SECRET", scope: "payment" },
  { key: "catalog", idEnv: "CATALOG_SERVICE_CLIENT_ID", defaultId: "catalog-service-id", secretEnv: "CATALOG_SERVICE_CLIENT_SECRET", scope: "catalog" },
  { key: "notification", idEnv: "NOTIFICATION_SERVICE_CLIENT_ID", defaultId: "notification-service-id", secretEnv: "NOTIFICATION_SERVICE_CLIENT_SECRET", scope: "notification" },
  { key: "vendor", idEnv: "VENDOR_SERVICE_CLIENT_ID", defaultId: "vendor-service-id", secretEnv: "VENDOR_SERVICE_CLIENT_SECRET", scope: "vendor" },
  { key: "marketing", idEnv: "MARKETING_SERVICE_CLIENT_ID", defaultId: "marketing-service-id", secretEnv: "MARKETING_SERVICE_CLIENT_SECRET", scope: "marketing" },
] as const;

export interface RegisteredServiceClient {
  clientId: string;
  clientSecret: string;
  scope: string;
}

type AuthConfig = {
  port: number;
  dbHost: string;
  dbPort: number;
  dbUser: string;
  dbPassword: string;
  dbName: string;
  jwtAccessSecret: string;
  jwtServiceAccessSecret: string;
  jwtAccessExpiry: string;
  // refresh tokens are opaque random strings now (not JWTs), so this is the
  // session/refresh-token lifetime, not a JWT expiry — kept on the same
  // JWT_REFRESH_EXPIRY env var for backward-compatible env configuration.
  refreshExpiry: string;
  jwtServiceAccessExpiry: string;
  [clientField: string]: unknown;
};

// Both JWT signing keys and every client secret are `secret`: required, never defaulted,
// rejected when empty, a placeholder, a known public value or weak, and all distinct from
// each other (a client secret equal to a signing key would let that client forge tokens).
export const authConfigSchema: ConfigSchema = {
  port: { env: "PORT", default: 3001 },
  dbHost: { env: "DB_HOST", default: "localhost" },
  dbPort: { env: "DB_PORT", default: 3306 },
  dbUser: { env: "DB_USER", required: true },
  dbPassword: { env: "DB_PASSWORD", required: true, sensitive: true },
  dbName: { env: "DB_NAME", default: "auth_db" },
  jwtAccessSecret: { env: "JWT_ACCESS_SECRET", secret: true, sensitive: true },
  jwtServiceAccessSecret: { env: "JWT_SERVICE_ACCESS_SECRET", secret: true, sensitive: true },
  jwtAccessExpiry: { env: "JWT_ACCESS_EXPIRY", default: "15m" },
  refreshExpiry: { env: "JWT_REFRESH_EXPIRY", default: "30d" },
  jwtServiceAccessExpiry: { env: "JWT_SERVICE_ACCESS_EXPIRY", default: "15m" },
  ...Object.fromEntries(
    SERVICE_CLIENTS.flatMap((c) => [
      [`${c.key}ClientId`, { env: c.idEnv, default: c.defaultId }],
      [`${c.key}ClientSecret`, { env: c.secretEnv, secret: true, sensitive: true }],
    ]),
  ),
};

export const buildServiceClients = (cfg: Record<string, unknown>): RegisteredServiceClient[] =>
  SERVICE_CLIENTS.map((c) => ({
    clientId: cfg[`${c.key}ClientId`] as string,
    clientSecret: cfg[`${c.key}ClientSecret`] as string,
    scope: c.scope,
  }));

const loadedConfig = ConfigLoader.load<AuthConfig>(authConfigSchema);

export const config = {
  ...loadedConfig,
  registeredServiceClients: buildServiceClients(loadedConfig),
};
