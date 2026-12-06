import { Request, Response, NextFunction } from "express";
import { ApiResponse } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";

export interface PublicRateLimitOptions {
  /** Requests allowed per client IP per window. */
  max: number;
  windowMs: number;
  /** Epoch ms; tests pass a fake clock. */
  clock?: () => number;
}

// Above this many tracked IPs, expired windows are swept; if that isn't enough the table is
// cleared (fails open for a moment rather than growing without bound).
const SWEEP_AT = 10_000;
const HARD_CAP = 100_000;

/**
 * Per-IP fixed-window limit for /public/*, in memory per instance. It is the second line:
 * the edge already limits per IP (nginx zone marketing_public: 120 r/min, burst 60; the dev
 * api-gateway: its global limit), so the default here is higher than the edge's and only
 * matters when the edge is bypassed or misconfigured. A normal client makes one request at
 * start, one per foreground and one every 5 minutes, far below either limit.
 *
 * The IP is req.ip, which honors X-Forwarded-For only from the proxies trusted in app.ts
 * (private-network hops such as nginx), so an outside caller can't pick its own key.
 */
export const publicRateLimit = ({ max, windowMs, clock = Date.now }: PublicRateLimitOptions) => {
  if (!(max > 0) || !(windowMs > 0)) throw new Error("publicRateLimit needs a positive max and windowMs");
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = clock();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (hits.size >= SWEEP_AT) {
        for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
        if (hits.size >= HARD_CAP) {
          Logger.warn("[marketing] public rate-limit table full; cleared");
          hits.clear();
        }
      }
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      res.set("Cache-Control", "no-store");
      res.status(429).json(ApiResponse.error("too_many_requests"));
      return;
    }
    entry.count++;
    next();
  };
};
