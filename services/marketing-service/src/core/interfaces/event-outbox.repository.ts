import { OutboxOutcome, OutboxRow } from "../entities/app-experience-events.entity";

/**
 * The relay side of the App Experience event outbox (MEM P1-07). Rows are inserted by the
 * transaction that causes them (AppExperienceAdminTx.enqueueEvents).
 */
export interface IEventOutboxRepository {
  /** Marks these events PUBLISHED (rows that are still PENDING only). */
  markPublished(eventIds: readonly string[], nowMs: number): Promise<void>;
  /**
   * In ONE transaction: locks up to `limit` PENDING rows whose available_at has passed,
   * oldest first, skipping rows another relay holds (FOR UPDATE SKIP LOCKED); hands them to
   * `publish` (which talks to the broker while the rows stay locked) and stores the outcome of
   * each. A crash before the commit leaves every row PENDING for the next relay. Returns the
   * number of rows handed out.
   */
  processDue(limit: number, nowMs: number, publish: (rows: OutboxRow[]) => Promise<OutboxOutcome[]>): Promise<number>;
  /** Deletes up to `limit` PUBLISHED / FAILED rows created before `beforeMs`. */
  purge(beforeMs: number, limit: number): Promise<number>;
}
