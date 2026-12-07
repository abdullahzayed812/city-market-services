// Optional cache in front of the database. Implementations never throw from get/set/del:
// a cache failure is a miss, and the caller reads the database instead.
export interface ICache {
  readonly enabled: boolean;
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<boolean>;
  /**
   * Version-fenced write: stores `value` under `key` only if no NEWER version has been fenced
   * for that key (see fenceAndDelete). Check and write are one atomic step. false = refused
   * (a newer version exists) or the cache is unavailable; never throws.
   */
  setVersioned(key: string, value: unknown, ttlSeconds: number, version: number): Promise<boolean>;
  /**
   * After a change that produced `version`: atomically raise the key's fence to at least
   * `version` (kept fenceTtlSeconds) and delete the key. From then on setVersioned refuses
   * every older value for that key. false = the cache is unavailable; never throws.
   */
  fenceAndDelete(key: string, version: number, fenceTtlSeconds: number): Promise<boolean>;
  /** Throws when the cache is unreachable (used by the health check only). */
  ping(): Promise<void>;
  /** Cached value, or the loader's result (cached for next time). Loader errors propagate. */
  readThrough<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
