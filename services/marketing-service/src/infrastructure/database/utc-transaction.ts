import { PoolConnection, RowDataPacket } from "mysql2/promise";
import { AppError } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";

// Lock wait timeout, deadlock: a concurrent change won; the caller may retry
const CONFLICT_ERRNOS = new Set([1205, 1213]);

/**
 * Runs fn in one transaction on a connection whose session zone is pinned to UTC (TIMESTAMP
 * values are read with UNIX_TIMESTAMP() and written with FROM_UNIXTIME()), and puts the zone
 * back before the connection returns to the pool. Lock conflicts become 409.
 * Same rules as AppExperienceAdminRepository.transaction.
 */
export async function runUtcTransaction<T>(db: Pick<IDatabase, "getPool">, fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await db.getPool().getConnection();
  let restoreZone: string | null = null;
  try {
    const [[zone]] = await conn.query<RowDataPacket[]>(`SELECT @@session.time_zone AS tz`);
    restoreZone = zone.tz;
    await conn.query(`SET time_zone = '+00:00'`);
    await conn.beginTransaction();
    try {
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err: any) {
      await conn.rollback().catch(() => {});
      if (CONFLICT_ERRNOS.has(err?.errno)) throw new AppError(409, "concurrent_modification");
      throw err;
    }
  } finally {
    if (restoreZone !== null) {
      try {
        await conn.query(`SET time_zone = ?`, [restoreZone]);
        conn.release();
      } catch {
        conn.destroy();
      }
    } else {
      conn.release();
    }
  }
}

/** Epoch ms ↔ the seconds that UNIX_TIMESTAMP / FROM_UNIXTIME use. */
export const msFromSeconds = (v: unknown): number | null => (v === null || v === undefined ? null : Math.round(Number(v) * 1000));
export const secondsFromMs = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / 1000));
