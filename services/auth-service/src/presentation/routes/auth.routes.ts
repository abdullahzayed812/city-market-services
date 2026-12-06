import { Router } from "express";
import { AuthController } from "../controllers/auth.controller";
import { authenticate } from "@city-market/shared/node";
import { adminOrServices } from "../middlewares/admin-access";

export const createAuthRoutes = (controller: AuthController): Router => {
  const router = Router();

  // Public, but a service token (admin-service) may also register privileged roles.
  // A missing / stale token is ignored here: it just means a public signup.
  router.post("/register", (req, res, next) => (req.headers.authorization ? authenticate(req as any, res, () => next()) : next()), controller.register);
  router.post("/login", controller.login);
  router.post("/refresh", controller.refresh);
  router.post("/validate", controller.validate);
  router.post("/logout", authenticate, controller.logout);
  router.post("/logout-all", authenticate, controller.logoutAll);
  router.get("/sessions", authenticate, controller.sessions);
  // Account directory: ADMIN users, or the named internal services (see admin-access.ts)
  router.get("/users", authenticate, adminOrServices("admin", "notification"), controller.getUsers);
  router.get("/users/count", authenticate, adminOrServices("admin"), controller.getUsersCount);
  router.get("/users/:id", authenticate, adminOrServices("admin", "delivery"), controller.getUserById);
  router.patch("/users/:id/status", authenticate, adminOrServices("admin"), controller.updateUserStatus);
  router.post("/oauth/token", controller.issueServiceToken); // New route for service tokens

  return router;
};
