export type DependencyStatus = "up" | "down" | "disabled";

// One dependency checked by /health/ready. A required dependency that is down makes the
// service unavailable (503); an optional one only marks it degraded (still 200).
export interface DependencyProbe {
  name: string;
  required: boolean;
  /** false = intentionally not configured; reported as "disabled", never as degraded. */
  enabled: boolean;
  check(): Promise<void>;
}

export interface DependencyReport {
  status: DependencyStatus;
  required: boolean;
  latencyMs: number | null;
}

export interface ReadinessReport {
  status: "ready" | "degraded" | "unavailable";
  service: "marketing-service";
  checks: Record<string, DependencyReport>;
}
