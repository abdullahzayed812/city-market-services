import { Request, Response } from "express";
import { ApiResponse } from "@city-market/shared";

// Authenticated requests to a path this service doesn't serve
export const notFound = (_req: Request, res: Response) => {
  res.status(404).json(ApiResponse.error("route_not_found"));
};
