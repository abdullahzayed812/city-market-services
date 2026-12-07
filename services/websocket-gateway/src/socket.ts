import { Server, Socket } from "socket.io";
import * as jwt from "jsonwebtoken";
import axios from "axios";
import { UserRole } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { config } from "./config/env";
import { appRoomsForRole } from "./app-experience-routing";

// Validated at startup by config/env (strict secret, no fallback)
const JWT_SECRET = config.jwtAccessSecret;
const VENDOR_SERVICE_URL = process.env.VENDOR_SERVICE_URL || "http://localhost:3003";
const DELIVERY_SERVICE_URL = process.env.DELIVERY_SERVICE_URL || "http://localhost:3006";

interface DecodedToken {
  userId: string;
  email: string;
  role: UserRole;
}

export const setupSocketServer = (io: Server) => {
  io.use(async (socket: Socket, next: (err?: any) => void) => {
    let token = socket.handshake.auth.token || socket.handshake.query.token;
    if (token) token = (token as string).trim();

    if (!token) {
      return next(new Error("Authentication error: No token provided"));
    }

    try {
      // auth-service signs access tokens with HS256; nothing else is accepted
      const decoded = jwt.verify(token as string, JWT_SECRET, { algorithms: ["HS256"] }) as DecodedToken;
      // Rooms (app rooms included) come from these claims: a user token must name a known role
      if (typeof decoded?.userId !== "string" || !decoded.userId || !Object.values(UserRole).includes(decoded.role)) {
        Logger.warn("[WS Auth] token rejected: not a user access token");
        return next(new Error("Authentication error: Invalid token"));
      }
      socket.data.user = decoded;
      next();
    } catch (err: any) {
      // Never log the key or the token, not even a fragment
      Logger.warn(`[WS Auth] token rejected: ${err?.name ?? "Error"}`);
      next(new Error("Authentication error: Invalid token"));
    }
  });

  io.on("connection", async (socket: Socket) => {
    const user = socket.data.user as DecodedToken;
    console.log(`User connected: ${user.email} (${user.role})`);

    // Join user-specific room
    socket.join(`user:${user.userId}`);

    // Join role-specific room
    socket.join(`role:${user.role}`);

    // MEM P1-07: App Experience rooms, from the verified role only (never from client input).
    // Joined before any await so an APP_CONFIG_CHANGED right after connecting is not missed.
    for (const room of appRoomsForRole(user.role)) socket.join(room);

    // Join specific entity rooms based on role
    if (user.role === UserRole.VENDOR) {
      try {
        const response = await axios.get(`${VENDOR_SERVICE_URL}/me`, {
          headers: { Authorization: `Bearer ${socket.handshake.auth.token || socket.handshake.query.token}` },
        });
        if (response?.data?.data && response?.data?.data?.id) {
          socket.join(`vendor:${response?.data?.data?.id}`);
          console.log(`Vendor ${user.email} joined room: vendor:${response?.data?.data?.id}`);
        }
      } catch (error: any) {
        console.error(`Failed to fetch vendor profile for user ${user.userId}:`, error.message);
      }
    } else if (user.role === UserRole.COURIER) {
      try {
        const response = await axios.get(`${DELIVERY_SERVICE_URL}/couriers/me`, {
          headers: { Authorization: `Bearer ${socket.handshake.auth.token || socket.handshake.query.token}` },
        });
        const courier = response?.data?.data;
        if (courier?.id) {
          socket.join(`courier:${courier.id}`);
          console.log(`Courier ${user.email} joined room: courier:${courier.id}`);
          // Approved freelancers hear about pool jobs (claimable deliveries)
          if (courier.courierType === "FREELANCE" && courier.approvalStatus === "APPROVED") {
            socket.join("courier:freelance");
          }
        }
      } catch (error: any) {
        console.error(`Failed to fetch courier profile for user ${user.userId}:`, error.message);
      }
    } else if (user.role === UserRole.DELIVERY_MANAGER) {
      // S6: full delivery events go to the owning office's room only
      try {
        const response = await axios.get(`${DELIVERY_SERVICE_URL}/delivery-offices/me`, {
          headers: { Authorization: `Bearer ${socket.handshake.auth.token || socket.handshake.query.token}` },
        });
        const officeId = response?.data?.data?.id;
        if (officeId) {
          socket.join(`office:${officeId}`);
          console.log(`Delivery manager ${user.email} joined room: office:${officeId}`);
        }
      } catch (error: any) {
        console.error(`Failed to fetch delivery office for user ${user.userId}:`, error.message);
      }
    }

    socket.on("disconnect", () => {
      console.log(`User disconnected: ${user.email}`);
    });
  });
};
