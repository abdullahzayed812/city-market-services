import { randomUUID } from "crypto";
import { EventType } from "@city-market/shared";
import { Logger } from "@city-market/shared/node";
import { AuditContext, AuditEntry } from "../../core/entities/app-experience-admin.entity";
import { OutboxEvent } from "../../core/entities/app-experience-events.entity";
import { ICache } from "../../core/interfaces/cache";
import { EventDispatcher } from "./event-relay.service";
import { EVENT_HANDOFF_MS } from "./app-experience-state";

// Small helpers shared by the marketing services. Events go through the same outbox as App
// Experience events (inserted in the write's transaction, published after the commit, retried
// by the relay), with app_key NULL.

export const marketingEvent = (type: EventType, payload: Record<string, unknown>, nowMs: number): OutboxEvent => ({
  eventId: randomUUID(),
  type,
  appKey: null,
  payload,
  createdAt: nowMs,
  availableAt: nowMs + EVENT_HANDOFF_MS,
});

/** ADMIN_DATA_CHANGED for the admin apps (resource "marketing"; see shared admin-realtime). */
export const marketingAdminChanged = (entity: string, entityId: string, action: string, actorUserId: string | null, nowMs: number) =>
  marketingEvent(EventType.ADMIN_DATA_CHANGED, { resource: "marketing", resourceId: entityId, entity, action, actorUserId }, nowMs);

export const auditEntry = (
  ctx: AuditContext,
  entityType: string,
  entityId: string,
  action: string,
  before: unknown,
  after: unknown,
  reason: string | null = null,
): AuditEntry => ({
  id: randomUUID(),
  actorUserId: ctx.actorUserId,
  actorRole: ctx.actorRole,
  entityType: entityType as AuditEntry["entityType"],
  entityId,
  action: action as AuditEntry["action"],
  before: (before ?? null) as Record<string, unknown> | null,
  after: (after ?? null) as Record<string, unknown> | null,
  reason,
  ip: ctx.ip,
  userAgent: ctx.userAgent,
  correlationId: ctx.correlationId,
});

/** Publishes the events of a committed write now (the relay retries what fails). */
export const dispatchAfterCommit = (dispatcher: EventDispatcher | undefined, events: readonly OutboxEvent[]) => {
  if (!dispatcher || events.length === 0) return;
  void dispatcher.dispatch(events).catch(() => {});
};

// Customer-facing marketing content (feed, placements, offers) is cached under a generation
// number; every marketing write moves the generation, so no cached view outlives a change by
// more than the read that was already running.
export const CONTENT_GENERATION_KEY = "mem:mkt:v1:gen";

export async function bumpContentGeneration(cache: ICache, nowMs: number): Promise<void> {
  const ok = await cache.setJson(CONTENT_GENERATION_KEY, nowMs, 7 * 24 * 3600);
  if (!ok && cache.enabled) Logger.warn("[marketing] could not move the content cache generation; cached views expire on their TTL");
}

export async function contentGeneration(cache: ICache): Promise<number> {
  return (await cache.getJson<number>(CONTENT_GENERATION_KEY)) ?? 0;
}

/** Deletes replaced images after the commit; a failure only leaves an unreferenced object. */
export const deleteReplacedImage = (media: { deleteObject(key: string): Promise<void> }, oldKey: string | null, newKey: string | null) => {
  if (!oldKey || oldKey === newKey) return;
  void media.deleteObject(oldKey).catch((err) => Logger.warn("[marketing] could not delete a replaced image", { key: oldKey, error: String(err?.message ?? err) }));
};
