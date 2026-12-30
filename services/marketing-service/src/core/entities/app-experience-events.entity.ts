import { AppExperienceKey, EventType } from "@city-market/shared";

// MEM P1-07: what was last announced per app, and the event outbox.
// Instants are epoch milliseconds.

/** Who recorded an effective-state change: an admin write, or the scheduler at a rule boundary. */
export enum StateChangedBy {
  ADMIN = "ADMIN",
  SCHEDULER = "SCHEDULER",
}

/** One app_experience_effective_state row. */
export interface EffectiveStateRecord {
  appKey: AppExperienceKey;
  /** "v1:" + sha256 of the effective mode/rule/content and the active announcement. */
  fingerprint: string;
  configVersion: number;
  effectiveMode: string;
  effectiveRuleId: string | null;
  announcementRuleId: string | null;
  nextTransitionAt: number | null;
  evaluatedAt: number;
  changedAt: number;
  changedBy: StateChangedBy;
  /**
   * P1-08.2: versionless effective.blockNewWork at evaluatedAt. null = block tracking not
   * initialized for this row (a row written before the column existed): treated as no history.
   */
  blockNewWork: boolean | null;
  /**
   * P1-08.2: start (epoch ms) of the current continuous block. null when not blocked, and
   * also while blocked since an unknown instant (D-K: never guessed).
   */
  blockStartedAt: number | null;
}

/** An event to publish, as stored in app_experience_event_outbox. */
export interface OutboxEvent {
  /** The event's id on the wire; consumers drop duplicates by it. */
  eventId: string;
  type: EventType;
  /** The gated app it concerns; null for marketing events (campaigns, offers, ads). */
  appKey: AppExperienceKey | null;
  payload: Record<string, unknown>;
  createdAt: number;
  /** The relay leaves the row alone before this instant (the writer publishes it first). */
  availableAt: number;
}

export interface OutboxRow extends OutboxEvent {
  seq: number;
  attempts: number;
}

export type OutboxOutcome =
  | { seq: number; result: "published" }
  /** Publish failed: try again from nextAttemptAt. */
  | { seq: number; result: "retry"; nextAttemptAt: number; error: string }
  /** Gave up (too old to be useful); kept as FAILED until the retention purge. */
  | { seq: number; result: "failed"; error: string }
  /** Not attempted in this batch (the broker already failed for an earlier row). */
  | { seq: number; result: "skipped" };
