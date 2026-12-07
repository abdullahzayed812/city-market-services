import { AppExperienceKey } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { OutboxEvent, StateChangedBy } from "../../core/entities/app-experience-events.entity";
import { IAppExperienceAdminRepository } from "../../core/interfaces/app-experience-admin.repository";
import { adminDataChangedEvent, appConfigChangedEvent, recordEffectiveState, SCHEDULE_TRANSITION_ACTION } from "./app-experience-state";
import { EventDispatcher, realTimers, Timers } from "./event-relay.service";

// MEM P1-07: the App Experience scheduler / reconciler.
//
// A rule needs no write to start or end: the public endpoint resolves per request from the
// current time (P1-05). What needs the scheduler is TELLING connected clients, so they
// re-fetch at the boundary instead of at their next 5-minute poll.
//
// One cycle, per app, in one MySQL transaction:
//   1. lock the app's config row WITHOUT waiting (FOR UPDATE SKIP LOCKED). Held by an admin
//      write or another replica's cycle → skip the app now, look again in retryDelayMs.
//   2. resolve the current state with the shared resolver (app-experience-state.ts) and
//      compare its fingerprint with what was last announced (app_experience_effective_state)
//   3. different → store the new state and enqueue APP_CONFIG_CHANGED (+ ADMIN_DATA_CHANGED)
//      in the outbox, in the same transaction; equal → nothing to announce.
// After the commit the events are published (outbox relay). Because the comparison is with
// the last ANNOUNCED state, under the row lock, in the transaction that records it:
//   - a boundary produces one announcement however many replicas or overlapping cycles see it;
//   - a boundary passed while the service was down is announced by the first cycle after
//     start, once, as the current state (intermediate states are never replayed);
//   - a crash before the commit changes nothing (the next cycle redoes it); after the
//     commit the events are in the outbox and get published by any replica.
// Nothing is written to rules or configs (no historical record is modified), and
// config_version is not bumped: the Redis snapshot holds raw rows and stays valid.
//
// When cycles run: at start; at the earliest next rule start/end seen in the last cycle
// (+ a small margin); at least every pollIntervalMs (catches rules scheduled by another
// replica); retryDelayMs after a skipped app; errorRetryMs after a failure; and when nudged
// after a local admin write.

export interface AppExperienceSchedulerOptions {
  repo: IAppExperienceAdminRepository;
  dispatcher: EventDispatcher;
  clock?: () => number;
  timers?: Timers;
  appKeys?: readonly AppExperienceKey[];
  /** Upper bound between cycles. Default 30000 ms. */
  pollIntervalMs?: number;
  /** Next look at an app that was locked by someone else. Default 1000 ms. */
  retryDelayMs?: number;
  /** Next cycle after a database failure. Default 5000 ms. */
  errorRetryMs?: number;
  /** Fire this long after a boundary (timer granularity). Default 25 ms. */
  boundaryMarginMs?: number;
}

export type AppOutcome =
  | { appKey: AppExperienceKey; status: "unchanged"; nextTransitionAt: number | null }
  | { appKey: AppExperienceKey; status: "changed" | "initialized"; nextTransitionAt: number | null; events: OutboxEvent[] }
  | { appKey: AppExperienceKey; status: "locked" }
  | { appKey: AppExperienceKey; status: "missing" }
  | { appKey: AppExperienceKey; status: "error"; error: string };

export type CycleTrigger = "startup" | "boundary" | "poll" | "retry" | "nudge";

export interface CycleResult {
  trigger: CycleTrigger;
  at: number;
  outcomes: AppOutcome[];
  /** When the next cycle is due (epoch ms). */
  nextRunAt: number;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class AppExperienceScheduler {
  private readonly clock: () => number;
  private readonly timers: Timers;
  private readonly appKeys: readonly AppExperienceKey[];
  private readonly pollIntervalMs: number;
  private readonly retryDelayMs: number;
  private readonly errorRetryMs: number;
  private readonly marginMs: number;
  private timer: unknown = null;
  private timerAt: number | null = null;
  private running: Promise<CycleResult> | null = null;
  private rerun: CycleTrigger | null = null;
  private started = false;
  private failing = false;
  private missingLogged = new Set<AppExperienceKey>();

  constructor(private readonly o: AppExperienceSchedulerOptions) {
    this.clock = o.clock ?? Date.now;
    this.timers = o.timers ?? realTimers;
    this.appKeys = o.appKeys ?? Object.values(AppExperienceKey);
    // Floors: a misconfigured 0 must not turn into a hot loop against MySQL
    this.pollIntervalMs = Math.max(1000, o.pollIntervalMs ?? 30_000);
    this.retryDelayMs = Math.max(100, o.retryDelayMs ?? 1000);
    this.errorRetryMs = Math.max(500, o.errorRetryMs ?? 5000);
    this.marginMs = o.boundaryMarginMs ?? 25;
  }

  /** Reconciles one app. Exported for tests; the cycle calls it for every app. */
  async reconcileApp(appKey: AppExperienceKey, now: number): Promise<AppOutcome> {
    try {
      return await this.o.repo.transaction(async (tx): Promise<AppOutcome> => {
        const config = await tx.tryLockConfig(appKey);
        if (config === "locked") return { appKey, status: "locked" };
        if (config === null) return { appKey, status: "missing" };
        const { state, previous, changed } = await recordEffectiveState(tx, config, now, StateChangedBy.SCHEDULER);
        if (!changed) return { appKey, status: "unchanged", nextTransitionAt: state.nextTransitionAt };
        const events = [appConfigChangedEvent(appKey, config.configVersion, now, "SCHEDULE")];
        // Admin screens refresh too, unless this is the very first record of the app (nothing changed for them)
        if (previous) events.push(adminDataChangedEvent(appKey, appKey, SCHEDULE_TRANSITION_ACTION, null, now));
        await tx.enqueueEvents(events);
        return { appKey, status: previous ? "changed" : "initialized", nextTransitionAt: state.nextTransitionAt, events };
      });
    } catch (err) {
      return { appKey, status: "error", error: errorMessage(err) };
    }
  }

  /** One cycle over every app; at most one runs at a time in this process. */
  async runCycle(trigger: CycleTrigger): Promise<CycleResult> {
    if (this.running) {
      // Coalesce: one more cycle after the current one
      this.rerun = this.rerun ?? trigger;
      return this.running;
    }
    this.running = this.cycle(trigger).finally(() => {
      this.running = null;
    });
    const result = await this.running;
    if (this.rerun) {
      const next = this.rerun;
      this.rerun = null;
      return this.runCycle(next);
    }
    return result;
  }

  private async cycle(trigger: CycleTrigger): Promise<CycleResult> {
    const startedAt = this.clock();
    const now = startedAt;
    const outcomes: AppOutcome[] = [];
    // Sequential: five short transactions, never more than one connection
    for (const appKey of this.appKeys) outcomes.push(await this.reconcileApp(appKey, now));

    const events = outcomes.flatMap((o) => ("events" in o ? o.events : []));
    if (events.length > 0) await this.o.dispatcher.dispatch(events);

    const nextRunAt = this.planNext(now, outcomes);
    this.log(trigger, now, outcomes, events.length, nextRunAt);
    return { trigger, at: now, outcomes, nextRunAt };
  }

  /** Earliest of: next boundary (+ margin), the poll interval, a retry after skips/errors. */
  planNext(now: number, outcomes: readonly AppOutcome[]): number {
    let next = now + this.pollIntervalMs;
    for (const o of outcomes) {
      if (o.status === "locked") next = Math.min(next, now + this.retryDelayMs);
      else if (o.status === "error") next = Math.min(next, now + this.errorRetryMs);
      else if ((o.status === "unchanged" || o.status === "changed" || o.status === "initialized") && o.nextTransitionAt !== null) {
        next = Math.min(next, Math.max(now + 1, o.nextTransitionAt + this.marginMs));
      }
    }
    return next;
  }

  private log(trigger: CycleTrigger, now: number, outcomes: readonly AppOutcome[], events: number, nextRunAt: number) {
    const count = (s: AppOutcome["status"]) => outcomes.filter((o) => o.status === s).length;
    const changed = outcomes.filter((o) => o.status === "changed" || o.status === "initialized");
    const errors = outcomes.filter((o): o is Extract<AppOutcome, { status: "error" }> => o.status === "error");
    const summary = {
      trigger,
      appsChecked: outcomes.length,
      boundaries: count("changed"),
      initialized: count("initialized"),
      skippedLocked: count("locked"),
      missing: count("missing"),
      errors: errors.length,
      eventsQueued: events,
      changedApps: changed.map((o) => o.appKey),
      nextRunInMs: nextRunAt - now,
    };
    for (const o of outcomes) {
      if (o.status === "missing" && !this.missingLogged.has(o.appKey)) {
        this.missingLogged.add(o.appKey);
        Logger.error(`[marketing] app_experience_configs has no row for ${o.appKey}; run the marketing seed`);
      }
    }
    if (errors.length > 0) {
      // Logged on the first failing cycle; later ones go to debug until it recovers
      if (!this.failing) Logger.warn("[marketing] app-experience reconciliation failed; retrying", { ...summary, error: errors[0].error });
      else Logger.debug("[marketing] app-experience reconciliation still failing", { ...summary, error: errors[0].error });
      this.failing = true;
      return;
    }
    if (this.failing) {
      this.failing = false;
      Logger.info("[marketing] app-experience reconciliation recovered", summary);
    }
    if (trigger === "startup") Logger.info("[marketing] app-experience startup reconciliation", summary);
    else if (changed.length > 0) Logger.info("[marketing] app-experience boundary reconciled", summary);
    else Logger.debug("[marketing] app-experience reconciliation", summary);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle

  start(): void {
    if (this.started) return;
    this.started = true;
    this.arm("startup", this.clock());
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.timerAt = null;
  }

  /** A local admin write changed rules or config: plan again from the new state. */
  nudge(): void {
    if (this.started) this.arm("nudge", this.clock());
  }

  /** Waits for a cycle in progress (shutdown, tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
  }

  /** The next planned run (epoch ms), for tests and logs. */
  get nextRunAt(): number | null {
    return this.timerAt;
  }

  private arm(trigger: CycleTrigger, at: number): void {
    // Only ever move a planned run earlier (a nudge never postpones a boundary)
    if (this.timer !== null && this.timerAt !== null && this.timerAt <= at && trigger !== "startup") return;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timerAt = at;
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.timerAt = null;
      void this.runCycle(trigger).then(
        (r) => {
          if (!this.started) return;
          const outcomeTrigger: CycleTrigger = r.outcomes.some((o) => o.status === "locked" || o.status === "error")
            ? "retry"
            : r.outcomes.some((o) => "nextTransitionAt" in o && o.nextTransitionAt !== null && o.nextTransitionAt + this.marginMs <= r.nextRunAt)
              ? "boundary"
              : "poll";
          this.arm(outcomeTrigger, r.nextRunAt);
        },
        (err) => {
          Logger.error("[marketing] app-experience scheduler cycle crashed", err);
          if (this.started) this.arm("retry", this.clock() + this.errorRetryMs);
        },
      );
    }, Math.max(0, at - this.clock()));
  }
}
