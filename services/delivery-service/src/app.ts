import express from "express";
import cors from "cors";
import { createDeliveryRoutes } from "./presentation/routes/delivery.routes";
import { createCourierSettlementRoutes } from "./presentation/routes/courier-settlement.routes";
import { createDeliveryOfficeSettlementRoutes } from "./presentation/routes/delivery-office-settlement.routes";
import { createDeliveryFeeTierRoutes } from "./presentation/routes/delivery-fee-tier.routes";
import { DeliveryController } from "./presentation/controllers/delivery.controller";
import { CourierSettlementController } from "./presentation/controllers/courier-settlement.controller";
import { DeliveryOfficeSettlementController } from "./presentation/controllers/delivery-office-settlement.controller";
import { DeliveryFeeTierController } from "./presentation/controllers/delivery-fee-tier.controller";
import { DeliveryService } from "./application/services/delivery.service";
import { CourierSettlementService } from "./application/services/courier-settlement.service";
import { DeliveryOfficeSettlementService } from "./application/services/delivery-office-settlement.service";
import { DeliveryFeeTierService } from "./application/services/delivery-fee-tier.service";
import { CourierRepository } from "./infrastructure/repositories/courier.repository";
import { DeliveryRepository } from "./infrastructure/repositories/delivery.repository";
import { CourierSettlementRepository } from "./infrastructure/repositories/courier-settlement.repository";
import { DeliveryOfficeSettlementRepository } from "./infrastructure/repositories/delivery-office-settlement.repository";
import { DeliveryOfficeRepository } from "./infrastructure/repositories/delivery-office.repository";
import { DeliveryFeeTierRepository } from "./infrastructure/repositories/delivery-fee-tier.repository";
import {
  errorHandler,
  Database,
  authenticate,
  rabbitMQBus,
  correlation,
  createSlaWorker,
  createAppAvailabilityClient,
} from "@city-market/shared/node";
import { DeliverySlaManager } from "./application/services/delivery-sla.manager";
import { DeliverySlaWorker } from "./application/workers/sla.worker";
import { AppExperienceKey, EventType } from "@city-market/shared";
import { OrderReadyConsumer } from "./application/events/order-ready.consumer";
import { OrderHttpClient } from "./infrastructure/http/order-http-client";
import { VendorHttpClient } from "./infrastructure/http/vendor-http-client";
import { UserHttpClient } from "./infrastructure/http/user-http-client";
import { AuthHttpClient } from "./infrastructure/http/auth-http-client";
import { FreelanceDispatcher } from "./application/services/freelance-dispatcher";
import { DeliveryRatingRepository } from "./infrastructure/repositories/delivery-rating.repository";
import { DeliveryPublisher } from "./infrastructure/messaging/DeliveryPublisher";
import { config, deliveryServiceAuthenticator } from "./config/env";
import { FreelanceClaimGate } from "./application/services/freelance-claim-gate";

export const createApp = () => {
  const app = express();

  app.use(correlation);
  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",") : true,
      credentials: true,
    }),
  );
  app.use(express.json());

  const db = new Database({
    host: config.dbHost,
    port: config.dbPort,
    user: config.dbUser,
    password: config.dbPassword,
    database: config.dbName,
  });

  const courierRepo = new CourierRepository(db);
  const deliveryRepo = new DeliveryRepository(db);
  const settlementRepo = new CourierSettlementRepository(db);
  const deliveryOfficeRepo = new DeliveryOfficeRepository(db);
  const feeTierRepo = new DeliveryFeeTierRepository(db);

  const orderClient = new OrderHttpClient(config.orderServiceUrl);
  const vendorClient = new VendorHttpClient(config.vendorServiceUrl);
  const userClient = new UserHttpClient(config.userServiceUrl);
  const authClient = new AuthHttpClient(config.authServiceUrl);
  const publisher = new DeliveryPublisher(rabbitMQBus);

  // MEM P1-08: FREE_COURIER availability, shared by the claim gate (D-D/D-K) and the
  // new-job notification suppression (D-G). Settings validated, warnings logged at startup.
  const freeCourierAvailability = createAppAvailabilityClient(
    { url: config.marketingServiceUrl, enforcement: config.appAvailabilityEnforcement },
    { appKey: AppExperienceKey.FREE_COURIER, tokens: deliveryServiceAuthenticator, serviceName: "delivery-service" },
  );

  const dispatcher = new FreelanceDispatcher(
    {
      freelanceEnabled: config.freelanceEnabled,
      officePriorityWindowMins: config.officePriorityWindowMins,
      freelanceRadiusKm: config.freelanceRadiusKm,
      freelanceMaxCashHeld: config.freelanceMaxCashHeld,
      courierLocationStaleMins: config.courierLocationStaleMins,
    },
    courierRepo,
    publisher,
    freeCourierAvailability,
  );

  const deliveryService = new DeliveryService(
    courierRepo,
    deliveryRepo,
    publisher,
    orderClient,
    vendorClient,
    userClient,
    authClient,
    db,
    feeTierRepo,
    deliveryOfficeRepo,
    dispatcher,
    new DeliveryRatingRepository(db),
    // MEM P1-08.6: freelance claims during a FREE_COURIER block (D-D, D-K)
    new FreelanceClaimGate(freeCourierAvailability, orderClient),
  );

  const parsedRedisUrl = new URL(config.redisUrl || "redis://localhost:6379");
  const redisConnection = { host: parsedRedisUrl.hostname || "localhost", port: parseInt(parsedRedisUrl.port || "6379", 10), password: parsedRedisUrl.password || undefined };

  const slaManager = new DeliverySlaManager(deliveryRepo, publisher, config.redisUrl, config.deliveryAcceptanceSlaMins, config.courierAssignmentSlaMins, config.courierPickupSlaMins);
  deliveryService.setSlaManager(slaManager);

  const slaWorkerInstance = new DeliverySlaWorker(deliveryRepo, courierRepo, publisher, db, slaManager, dispatcher);
  createSlaWorker("sla-delivery", (job) => slaWorkerInstance.handle(job), redisConnection);

  setTimeout(() => slaManager.runStartupRecovery((job) => slaWorkerInstance.handle(job)).catch(console.error), 5000);

  const deliveryController = new DeliveryController(deliveryService);

  const officeSettlementRepo = new DeliveryOfficeSettlementRepository(db);

  const settlementService = new CourierSettlementService(settlementRepo, deliveryRepo, deliveryOfficeRepo, courierRepo, db);
  const settlementController = new CourierSettlementController(settlementService);

  const officeSettlementService = new DeliveryOfficeSettlementService(officeSettlementRepo, deliveryOfficeRepo, deliveryRepo, db);
  const officeSettlementController = new DeliveryOfficeSettlementController(officeSettlementService);

  // SLA timers handled by BullMQ — see DeliverySlaManager and DeliverySlaWorker above

  // Register Event Consumers
  const orderReadyConsumer = new OrderReadyConsumer(deliveryService);
  rabbitMQBus.subscribe(EventType.ORDER_READY, "delivery_service_order_ready", (event) => orderReadyConsumer.handle(event));

  app.use((req, res, next) => {
    console.log(`[delivery-service] ${req.method} ${req.url}`);
    next();
  });

  // Liveness probe: static, no data, so it stays ahead of the global authenticate (behind it,
  // it answered 401 and container health checks could never pass)
  app.get("/health", (req, res) => {
    res.json({ status: "healthy", service: "delivery-service" });
  });

  app.use(authenticate);

  const feeTierService = new DeliveryFeeTierService(feeTierRepo);
  const feeTierController = new DeliveryFeeTierController(feeTierService);

  app.use("/", createDeliveryRoutes(deliveryController, deliveryOfficeRepo));
  app.use("/courier-settlements", createCourierSettlementRoutes(settlementController));
  app.use("/office-settlements", createDeliveryOfficeSettlementRoutes(officeSettlementController));
  app.use("/delivery-fee-tiers", createDeliveryFeeTierRoutes(feeTierController));

  app.use(errorHandler);

  return app;
};
