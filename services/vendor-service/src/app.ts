import express from "express";
import cors from "cors";
import { createVendorRoutes } from "./presentation/routes/vendor.routes";
import { VendorController } from "./presentation/controllers/vendor.controller";
import { VendorService } from "./application/services/vendor.service";
import { VendorRepository } from "./infrastructure/repositories/vendor.repository";
import { WorkingHoursRepository } from "./infrastructure/repositories/working-hours.repository";
import { VendorPublisher } from "./infrastructure/messaging/VendorPublisher";
import { errorHandler, Database, authenticate, rabbitMQBus, correlation } from "@city-market/shared/node";
import { EventType } from "@city-market/shared";
import { RatingConsumer } from "./application/events/rating.consumer";
import { config } from "./config/env";

export const createApp = () => {
  const app = express();

  // 1. Correlation ID for distributed tracing
  app.use(correlation);

  // Initialize Messaging
  rabbitMQBus.connect().catch((err) => {
    console.error("Failed to connect to RabbitMQ", err);
  });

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

  const vendorRepo = new VendorRepository(db);
  const workingHoursRepo = new WorkingHoursRepository(db);
  const publisher = new VendorPublisher(rabbitMQBus);

  const vendorService = new VendorService(vendorRepo, workingHoursRepo, publisher, db);

  const vendorController = new VendorController(vendorService);

  const ratingConsumer = new RatingConsumer(vendorService);
  rabbitMQBus.subscribe(EventType.VENDOR_RATING_UPDATED, "vendor_service_rating", (event) =>
    ratingConsumer.handle(event)
  );

  // Liveness probe: static, no data, so it stays ahead of the global authenticate (behind it,
  // it answered 401 and container health checks could never pass)
  app.get("/health", (req, res) => {
    res.json({ status: "healthy", service: "vendor-service" });
  });

  app.use(authenticate);

  app.use("/", createVendorRoutes(vendorController));

  app.use(errorHandler);

  return app;
};
