import Redis, { RedisOptions } from "ioredis";
import { Logger } from "@city-market/shared/node";
import { ICache } from "../../core/interfaces/cache";

const KEY_PREFIX = "mem:";

/**
 * Redis-backed cache that degrades instead of failing. Commands never queue while Redis is
 * unreachable (enableOfflineQueue: false): they fail at once, the call is treated as a miss,
 * and the caller falls back to the database. ioredis keeps reconnecting in the background.
 */
export class RedisCache implements ICache {
  readonly enabled = true;
  private readonly client: Redis;
  private healthy = true;

  constructor(url: string, options: RedisOptions = {}) {
    this.client = new Redis(url, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      retryStrategy: (times) => Math.min(times * 500, 5000),
      ...options,
    });
    // Without a listener ioredis reports every failed reconnect as an unhandled error
    this.client.on("error", (err) => this.markDown(err));
    this.client.on("ready", () => {
      if (!this.healthy) Logger.info("[marketing] Redis is reachable again; cache re-enabled");
      this.healthy = true;
    });
  }

  // Logs on the up→down transition only, so a long outage doesn't flood the log
  private markDown(err: unknown): void {
    if (this.healthy) {
      Logger.warn("[marketing] Redis unavailable; reading from the database until it is back", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.healthy = false;
  }

  async getJson<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.client.get(KEY_PREFIX + key);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        // A corrupt entry is a miss; drop it so the next read rebuilds it
        await this.del(key);
        return null;
      }
    } catch (err) {
      this.markDown(err);
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    if (!(ttlSeconds > 0)) return false;
    try {
      await this.client.set(KEY_PREFIX + key, JSON.stringify(value), "EX", Math.ceil(ttlSeconds));
      return true;
    } catch (err) {
      this.markDown(err);
      return false;
    }
  }

  async del(key: string): Promise<boolean> {
    try {
      await this.client.del(KEY_PREFIX + key);
      return true;
    } catch (err) {
      this.markDown(err);
      return false;
    }
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }

  async readThrough<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T> {
    const cached = await this.getJson<T>(key);
    if (cached !== null) return cached;
    const fresh = await loader();
    await this.setJson(key, fresh, ttlSeconds);
    return fresh;
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}

/** Used when REDIS_ENABLED=false: every read goes to the loader (the database). */
export class NoCache implements ICache {
  readonly enabled = false;
  async getJson<T>(_key: string): Promise<T | null> {
    return null;
  }
  async setJson(_key: string, _value: unknown, _ttlSeconds: number): Promise<boolean> {
    return false;
  }
  async del(_key: string): Promise<boolean> {
    return false;
  }
  async ping(): Promise<void> {}
  async readThrough<T>(_key: string, _ttl: number, loader: () => Promise<T>): Promise<T> {
    return loader();
  }
  async close(): Promise<void> {}
}
