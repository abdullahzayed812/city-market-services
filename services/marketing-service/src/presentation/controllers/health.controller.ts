import { Request, Response, NextFunction } from "express";
import { HealthService } from "../../application/services/health.service";

export class HealthController {
  constructor(private readonly health: HealthService) {}

  // The process is up and serving HTTP. Checks no dependency, so a database or Redis
  // outage never gets the container restarted.
  live = (_req: Request, res: Response) => {
    res.json({ status: "alive", service: "marketing-service" });
  };

  // 200 when every required dependency is up (status "ready", or "degraded" when an optional
  // one such as Redis is down); 503 "unavailable" when a required one (database) is down.
  ready = async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const report = await this.health.readiness();
      res.status(report.status === "unavailable" ? 503 : 200).json(report);
    } catch (err) {
      next(err);
    }
  };
}
