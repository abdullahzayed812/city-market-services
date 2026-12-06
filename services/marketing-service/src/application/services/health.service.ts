import { Logger } from "@city-market/shared/node";
import { DependencyProbe, DependencyReport, ReadinessReport } from "../../core/interfaces/health";

const withTimeout = <T>(p: Promise<T>, ms: number, name: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} check timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

// Readiness = every required dependency is up. Optional dependencies that are down only
// degrade the report: the service still serves requests (Redis → database fallback).
export class HealthService {
  constructor(
    private readonly probes: readonly DependencyProbe[],
    private readonly timeoutMs: number,
  ) {}

  async readiness(): Promise<ReadinessReport> {
    const entries = await Promise.all(
      this.probes.map(async (probe): Promise<[string, DependencyReport]> => {
        if (!probe.enabled) return [probe.name, { status: "disabled", required: probe.required, latencyMs: null }];
        const started = Date.now();
        try {
          await withTimeout(probe.check(), this.timeoutMs, probe.name);
          return [probe.name, { status: "up", required: probe.required, latencyMs: Date.now() - started }];
        } catch (err) {
          // Details stay in the log; the response only says "down"
          Logger.warn(`[marketing] Health check failed: ${probe.name}`, { error: err instanceof Error ? err.message : String(err) });
          return [probe.name, { status: "down", required: probe.required, latencyMs: null }];
        }
      }),
    );
    const checks = Object.fromEntries(entries);
    const requiredDown = entries.some(([, r]) => r.required && r.status === "down");
    const optionalDown = entries.some(([, r]) => !r.required && r.status === "down");
    return {
      status: requiredDown ? "unavailable" : optionalDown ? "degraded" : "ready",
      service: "marketing-service",
      checks,
    };
  }
}
