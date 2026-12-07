import { ICache } from "../../core/interfaces/cache";

export const fakeDb = (behavior: "up" | "down" | "hang" = "up") => ({
  queries: 0,
  getPool() {
    const self = this;
    return {
      query: async () => {
        self.queries++;
        if (behavior === "down") throw new Error("connect ECONNREFUSED 10.0.0.9:3306 (secret-host-detail)");
        if (behavior === "hang") return new Promise(() => {});
        return [[{ 1: 1 }]];
      },
    } as any;
  },
});

export const fakeCache = (behavior: "up" | "down" | "disabled" = "up"): ICache => ({
  enabled: behavior !== "disabled",
  getJson: async () => null,
  setJson: async () => behavior === "up",
  del: async () => behavior === "up",
  setVersioned: async () => behavior === "up",
  fenceAndDelete: async () => behavior === "up",
  ping: async () => {
    if (behavior === "down") throw new Error("Connection is closed.");
  },
  readThrough: async (_k, _t, loader) => loader(),
  close: async () => {},
});
