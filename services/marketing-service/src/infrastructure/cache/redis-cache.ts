import Redis, { RedisOptions } from "ioredis";
import { Logger } from "@city-market/shared/node";
import { ICache } from "../../core/interfaces/cache";

const KEY_PREFIX = "mem:";
/** The version fence of a key lives next to it: mem:<key>:fence. */
export const fenceKeyOf = (key: string) => `${key}:fence`;

// KEYS[1] value key, KEYS[2] fence key; ARGV[1] value, ARGV[2] ttl, ARGV[3] version.
// Refuses when the fence names a newer version than the value's own.
const SET_VERSIONED = `
local fence = redis.call('GET', KEYS[2])
if fence and tonumber(fence) > tonumber(ARGV[3]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1`;

// KEYS[1] value key, KEYS[2] fence key; ARGV[1] version, ARGV[2] fence ttl.
// The fence only ever moves up; its lifetime is renewed either way.
const FENCE_AND_DELETE = `
local fence = redis.call('GET', KEYS[2])
if (not fence) or tonumber(fence) < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
else
  redis.call('EXPIRE', KEYS[2], ARGV[2])
end
redis.call('DEL', KEYS[1])
return 1`;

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

  async setVersioned(key: string, value: unknown, ttlSeconds: number, version: number): Promise<boolean> {
    if (!(ttlSeconds > 0) || !Number.isSafeInteger(version)) return false;
    try {
      const stored = await this.client.eval(
        SET_VERSIONED,
        2,
        KEY_PREFIX + key,
        KEY_PREFIX + fenceKeyOf(key),
        JSON.stringify(value),
        Math.ceil(ttlSeconds),
        version,
      );
      return stored === 1;
    } catch (err) {
      this.markDown(err);
      return false;
    }
  }

  async fenceAndDelete(key: string, version: number, fenceTtlSeconds: number): Promise<boolean> {
    if (!(fenceTtlSeconds > 0) || !Number.isSafeInteger(version)) return false;
    try {
      await this.client.eval(FENCE_AND_DELETE, 2, KEY_PREFIX + key, KEY_PREFIX + fenceKeyOf(key), version, Math.ceil(fenceTtlSeconds));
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
  async setVersioned(): Promise<boolean> {
    return false;
  }
  async fenceAndDelete(): Promise<boolean> {
    return false;
  }
  async ping(): Promise<void> {}
  async readThrough<T>(_key: string, _ttl: number, loader: () => Promise<T>): Promise<T> {
    return loader();
  }
  async close(): Promise<void> {}
}
