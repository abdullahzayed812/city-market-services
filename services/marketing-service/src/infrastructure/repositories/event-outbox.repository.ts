import { RowDataPacket } from "mysql2/promise";
import { AppExperienceKey } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";
import { OutboxOutcome, OutboxRow } from "../../core/entities/app-experience-events.entity";
import { IEventOutboxRepository } from "../../core/interfaces/event-outbox.repository";

const parsePayload = (v: unknown): Record<string, unknown> => {
  if (typeof v === "string") return JSON.parse(v);
  return (v ?? {}) as Record<string, unknown>;
};

const toRow = (r: RowDataPacket): OutboxRow => ({
  seq: Number(r.seq),
  eventId: r.event_id,
  type: r.event_type,
  appKey: (r.app_key ?? null) as AppExperienceKey | null,
  payload: parsePayload(r.payload),
  attempts: Number(r.attempts),
  availableAt: Number(r.available_at_ms),
  createdAt: Number(r.created_at_ms),
});

/** Error text stored on a row: bounded, single line (driver messages only, never payloads). */
const errorText = (e: string) => e.replace(/\s+/g, " ").slice(0, 255);

// MySQL side of the App Experience event outbox (MEM P1-07). Instants are epoch ms columns.
export class EventOutboxRepository implements IEventOutboxRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  async markPublished(eventIds: readonly string[], nowMs: number): Promise<void> {
    if (eventIds.length === 0) return;
    await this.db
      .getPool()
      .query(`UPDATE app_experience_event_outbox SET status = 'PUBLISHED', published_at_ms = ? WHERE status = 'PENDING' AND event_id IN (?)`, [
        nowMs,
        eventIds,
      ]);
  }

  async processDue(limit: number, nowMs: number, publish: (rows: OutboxRow[]) => Promise<OutboxOutcome[]>): Promise<number> {
    const conn = await this.db.getPool().getConnection();
    try {
      // READ COMMITTED: the locking read takes record locks only (no gap locks), so the
      // inserts of concurrent admin writes and reconciliations never wait on a relay.
      await conn.query(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
      await conn.beginTransaction();
      try {
        const [found] = await conn.query<RowDataPacket[]>(
          `SELECT seq, event_id, event_type, app_key, payload, attempts, available_at_ms, created_at_ms
             FROM app_experience_event_outbox
            WHERE status = 'PENDING' AND available_at_ms <= ?
            ORDER BY seq ASC LIMIT ?
            FOR UPDATE SKIP LOCKED`,
          [nowMs, limit],
        );
        if (found.length === 0) {
          await conn.commit();
          return 0;
        }
        const rows = found.map(toRow);
        const outcomes = await publish(rows);
        for (const o of outcomes) {
          if (o.result === "published") {
            await conn.query(`UPDATE app_experience_event_outbox SET status = 'PUBLISHED', published_at_ms = ?, attempts = attempts + 1 WHERE seq = ?`, [
              nowMs,
              o.seq,
            ]);
          } else if (o.result === "retry") {
            await conn.query(
              `UPDATE app_experience_event_outbox SET attempts = attempts + 1, available_at_ms = ?, last_error = ? WHERE seq = ?`,
              [o.nextAttemptAt, errorText(o.error), o.seq],
            );
          } else if (o.result === "failed") {
            await conn.query(`UPDATE app_experience_event_outbox SET status = 'FAILED', attempts = attempts + 1, last_error = ? WHERE seq = ?`, [
              errorText(o.error),
              o.seq,
            ]);
          }
        }
        await conn.commit();
        return rows.length;
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      }
    } finally {
      conn.release();
    }
  }

  async purge(beforeMs: number, limit: number): Promise<number> {
    const [res]: any = await this.db
      .getPool()
      .query(`DELETE FROM app_experience_event_outbox WHERE status IN ('PUBLISHED', 'FAILED') AND created_at_ms < ? LIMIT ?`, [beforeMs, limit]);
    return Number(res.affectedRows ?? 0);
  }
}
