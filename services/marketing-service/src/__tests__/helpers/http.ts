import { AddressInfo } from "net";
import { Express } from "express";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";

export const startApp = async (app: Express) => {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { headers });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  return { get, close: () => new Promise<void>((r) => server.close(() => r())) };
};

export const userToken = (role: string) =>
  jwt.sign({ userId: randomUUID(), role, email: "x@test" }, process.env.JWT_ACCESS_SECRET!, { expiresIn: "5m" });
