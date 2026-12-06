import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { UnauthorizedError } from "../../utils/errors.js";
import { UserRole } from "../../enums/roles.js";
import { secretProblem } from "../utils/secret-validation.js";

// Services declare both JWT secrets as `secret` in their ConfigLoader schema, so a bad value
// stops them at startup. This is a backstop: never verify with a missing or weak key.
const verificationKey = (name: "JWT_SERVICE_ACCESS_SECRET" | "JWT_ACCESS_SECRET"): string => {
  const value = process.env[name];
  const problem = secretProblem(value);
  if (problem) throw new Error(`${name} is not configured correctly (${problem})`);
  return value as string;
};

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    role: UserRole;
    email?: string;
    sessionId?: string;
    /**
     * The raw `perms` claim (ADMIN tokens only), unvalidated. Never read it directly:
     * requirePermission() validates it and checks it against auth_db.
     */
    perms?: unknown;
  };
  service?: {
    clientId: string;
    scope: string;
  };
  authType?: "user" | "service";
}

export interface UserTokenPayload {
  userId: string;
  email: string;
  role: UserRole;
  sessionId?: string;
  /** ADMIN tokens only: permissions held when the token was issued (see permission.middleware). */
  perms?: string[];
  iat?: number;
  exp?: number;
}

export interface ServiceTokenPayload {
  sub: string; // clientId
  scope: string;
  iss: string;
  aud?: string;
  jti?: string;
  iat?: number;
  exp?: number;
}

/**
 * The raw bearer token of a request, read exactly as `authenticate` reads it, or undefined.
 * Anything that needs "the token authenticate verified" (requirePermission forwarding it to
 * auth-service) must use this, so both always see the same string.
 */
export const bearerToken = (req: Pick<Request, "headers">): string | undefined => {
  const token = req.headers.authorization?.replace("Bearer ", "").trim();
  return token ? token : undefined;
};

export const authenticate = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const token = bearerToken(req);
    if (!token) {
      throw new UnauthorizedError("No token provided");
    }

    const decoded = jwt.decode(token) as any;
    if (!decoded) {
      throw new UnauthorizedError("Invalid token format");
    }

    const isServiceToken = decoded.sub && decoded.scope && decoded.iss === "auth-service";
    const isUserToken = decoded.userId && decoded.role;

    if (isServiceToken) {
      const servicePayload = jwt.verify(token, verificationKey("JWT_SERVICE_ACCESS_SECRET")) as ServiceTokenPayload;

      req.service = {
        clientId: servicePayload.sub,
        scope: servicePayload.scope,
      };

      req.authType = "service";
    } else if (isUserToken) {
      const userPayload = jwt.verify(token, verificationKey("JWT_ACCESS_SECRET")) as UserTokenPayload;

      req.user = {
        userId: userPayload.userId,
        role: userPayload.role,
        email: userPayload.email,
        sessionId: userPayload.sessionId,
        ...(userPayload.perms !== undefined ? { perms: userPayload.perms } : {}),
      };

      req.authType = "user";
    } else {
      throw new UnauthorizedError("Unknown token type");
    }

    next();
  } catch (error: any) {
    if (error instanceof jwt.TokenExpiredError) {
      next(new UnauthorizedError("Token expired"));
    } else if (error instanceof jwt.JsonWebTokenError) {
      next(new UnauthorizedError("Invalid token"));
    } else {
      next(error);
    }
  }
};

export const authorize = (...allowedRoles: UserRole[]) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    // If it's a service token, we allow it (could be refined with scope checks)
    if (req.authType === "service" && req.service) {
      return next();
    }

    if (!req.user) {
      return next(new UnauthorizedError("Not authenticated"));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(new UnauthorizedError("Insufficient permissions"));
    }

    next();
  };
};

// Opt-in scope check for service-to-service calls. Not wired into any route by
// default — services that want to restrict which service clients may call a
// given route can add this after `authenticate` themselves.
export const requireScope = (...allowedScopes: string[]) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.authType !== "service" || !req.service) {
      return next(new UnauthorizedError("Service token required"));
    }

    if (!allowedScopes.includes(req.service.scope)) {
      return next(new UnauthorizedError("Insufficient scope"));
    }

    next();
  };
};
