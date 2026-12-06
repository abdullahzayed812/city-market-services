import { Response } from "express";
import { AuthenticatedRequest } from "@city-market/shared/node";
import { ExtraRoutes, RouteCategory } from "../../presentation/routes/route-categories";

// Test fixture: GET <category>/__probe behind each category's real guard. A 200 from it
// proves the request passed that guard. Never mounted by server.ts (see app.ts extraRoutes);
// nginx/tests/edge-upstream.js mounts the same probes for the real-nginx tests.
const probe = (category: RouteCategory) => (req: AuthenticatedRequest, res: Response) =>
  res.json({ success: true, data: { category, caller: req.service?.clientId ?? null, scope: req.service?.scope ?? null } });

export const probeRoutes: ExtraRoutes = {
  public: (r) => r.get("/__probe", probe("public")),
  admin: (r) => r.get("/__probe", probe("admin")),
  internal: (r) => r.get("/__probe", probe("internal")),
};
