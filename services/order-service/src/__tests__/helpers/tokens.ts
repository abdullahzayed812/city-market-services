import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";

export const userToken = (role: string, userId: string = randomUUID()) =>
  jwt.sign({ userId, role, email: "x@test" }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });

export const serviceToken = (scope: string) =>
  jwt.sign({ sub: `${scope}-service-id`, scope, iss: "auth-service", jti: randomUUID() }, process.env.JWT_SERVICE_ACCESS_SECRET!, { expiresIn: 300 });
