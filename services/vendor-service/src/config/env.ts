import { ConfigLoader, ServiceAuthenticator } from "@city-market/shared/node";

export const config = ConfigLoader.load<{
  port: number;
  dbHost: string;
  dbPort: number;
  dbUser: string;
  dbPassword: string;
  dbName: string;
  authServiceUrl: string;
  vendorServiceClientId: string;
  vendorServiceClientSecret: string;
  authServiceTokenUrl: string;
  mediaServiceUrl: string;
}>({
  port: { env: "PORT", default: 3003 },
  dbHost: { env: "DB_HOST", default: "localhost" },
  dbPort: { env: "DB_PORT", default: 3306 },
  dbUser: { env: "DB_USER", required: true },
  dbPassword: { env: "DB_PASSWORD", required: true, sensitive: true },
  dbName: { env: "DB_NAME", default: "vendor_db" },
  // JWT verification keys (read by the shared authenticate): strict secrets, so a missing,
  // placeholder or weak key stops the service at startup
  jwtAccessSecret: { env: "JWT_ACCESS_SECRET", secret: true, sensitive: true },
  jwtServiceAccessSecret: { env: "JWT_SERVICE_ACCESS_SECRET", secret: true, sensitive: true },
  authServiceUrl: { env: "AUTH_SERVICE_URL", default: "http://localhost:3001" },
  mediaServiceUrl: { env: "MEDIA_SERVICE_URL", default: "http://localhost:3012" },
  vendorServiceClientId: { env: "VENDOR_SERVICE_CLIENT_ID", default: "vendor-service-id" },
  vendorServiceClientSecret: { env: "VENDOR_SERVICE_CLIENT_SECRET", secret: true, sensitive: true },
  authServiceTokenUrl: { env: "AUTH_SERVICE_TOKEN_URL", default: "http://localhost:3001/oauth/token" },
});

export const vendorServiceAuthenticator = new ServiceAuthenticator(
  config.vendorServiceClientId,
  config.vendorServiceClientSecret,
  config.authServiceTokenUrl,
  "VendorService"
);
