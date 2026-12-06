// Optional cache in front of the database. Implementations never throw from get/set/del:
// a cache failure is a miss, and the caller reads the database instead.
export interface ICache {
  readonly enabled: boolean;
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<boolean>;
  /** Throws when the cache is unreachable (used by the health check only). */
  ping(): Promise<void>;
  /** Cached value, or the loader's result (cached for next time). Loader errors propagate. */
  readThrough<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
