# MEM P1-07: Scheduler, reconciler and WebSocket event routing

How connected apps learn that their App Experience configuration changed, both through admin
writes (P1-06) and through scheduled rules starting or ending with no write at all. This
complements the public endpoint (`docs/mem/mem-public-app-config.md`); it does not replace it.
The public endpoint is correct on its own at any instant (it resolves per request from the
current time). P1-07 only makes clients re-fetch promptly.

## 1. Pieces

| Piece | Where |
|---|---|
| Effective-state fingerprint (shared resolver + public DTO) | `marketing-service/src/application/services/app-experience-state.ts` |
| Scheduler / reconciler | `…/application/services/app-experience-scheduler.service.ts` |
| Outbox relay and post-commit dispatch | `…/application/services/event-relay.service.ts` |
| RabbitMQ confirm-channel publisher | `…/infrastructure/messaging/confirming-publisher.ts` |
| MySQL: state, outbox, `FOR UPDATE SKIP LOCKED` | `…/infrastructure/repositories/app-experience-admin.repository.ts`, `event-outbox.repository.ts` |
| Gateway: app rooms, validation, dedupe | `websocket-gateway/src/app-experience-routing.ts`, `socket.ts`, `events.ts` |
| Shared bus: consumers restored after reconnect | `shared/src/node/messaging/rabbitmq-bus.ts` |

## 2. When is a change announced?

**Fingerprint.** For each app, the shared resolver (`resolveAppExperience`, P1-01) runs for a
client without platform or version, and its output goes through the public DTO. The fingerprint
is a sha256 of the `effective` block (mode, source, rule, flags, end, content) and the active
`announcement`. It is not a second resolver. It leaves out `upcoming` and `nextTransitionAt`,
which change at every boundary even when nothing the app shows or enforces does. Clients still
get those by polling.

So:

- A rule start or end that changes the mode, the winning rule, the content or the announcement
  → announced.
- A lower-priority rule starting under a higher one, or a maintenance rule starting during an
  emergency → **not** announced, because nothing the app shows changed.
- Force update depends only on the baseline minimum versions. Every baseline change is an admin
  write, and admin writes always announce themselves.

**What was last announced** is stored per app in `app_experience_effective_state`. An admin
write records it in its own transaction. The scheduler compares the current fingerprint with it.

## 3. Scheduler / reconciler

One cycle reconciles all five apps in turn. Each app gets its own short MySQL transaction:

1. `SELECT … FROM app_experience_configs WHERE app_key = ? FOR UPDATE SKIP LOCKED`.
   - If the row is held (by an admin write or another replica's cycle), the app is skipped and
     looked at again 1 s later. The scheduler never queues behind a lock.
2. Read the live rules, evaluate the fingerprint and compare it with the stored state.
3. If it differs, store the new state (`changed_by = SCHEDULER`) and insert `APP_CONFIG_CHANGED`
   and `ADMIN_DATA_CHANGED` into the outbox, both in this transaction. If it's equal, nothing is
   announced.
4. Commit, then publish (§5).

Nothing is written to rules or configs, and `config_version` is not bumped. History stays as it
was, and the P1-06 version fence is untouched (§6).

**When cycles run** (one replica's view):

| Trigger | Delay |
|---|---|
| Service start | immediately (startup reconciliation) |
| The earliest next rule start/end the last cycle saw | boundary + 25 ms |
| Poll (always armed) | `APP_EXPERIENCE_RECONCILE_INTERVAL_MS`, default 30 s (min 1 s) |
| An app was locked by someone else | 1 s |
| Database error | 5 s |
| An admin write committed in this replica | immediately (re-plan) |

Within one process, cycles never overlap: triggers that arrive during a cycle are merged into
one follow-up cycle.

### Timing guarantees (realistic, not exact)

| Situation | Delay from boundary to publish |
|---|---|
| Rule known to this replica (written here, or seen by an earlier cycle) | ≈ 25 ms timer margin + one MySQL transaction + the broker confirm. Typically well under 1 s. |
| Rule written through **another** replica after this replica's last cycle | ≤ poll interval (30 s) + the above |
| The replica that holds the timer dies before the boundary | the next cycle of any replica: ≤ poll interval (30 s), or at the next start |
| RabbitMQ unavailable | the event waits in the outbox; published within ≤ 60 s (max backoff) + relay poll (5 s) after the broker is back |
| Service down at the boundary | at the startup reconciliation |

There is no hard real-time guarantee. Event-loop stalls, MySQL latency and clock skew between
replicas (the boundary is judged by the replica's clock) add to these figures. The public
endpoint itself never lags: it caps HTTP `max-age` at `nextTransitionAt`.

### Restart recovery

The first cycle after a start compares the current state with the last announced one:

- Boundaries passed while the service was down → **one** announcement of the current state.
  Intermediate states are never replayed. A rule that both started and ended during the
  downtime produces nothing.
- Expired rules are simply no longer live. Cancelled rules are never live, so they can't be
  reactivated.
- If an app has no stored state yet (first deployment), its state is recorded and
  `APP_CONFIG_CHANGED` is sent once (no `ADMIN_DATA_CHANGED`).
- Outbox rows left PENDING by a crash are published by the relay, with their original event ids.

## 4. Multi-instance safety

| Hazard | Protection |
|---|---|
| Two replicas, or overlapping cycles, see the same boundary | Compare-and-record happens under the app's config row lock, in the transaction that inserts the events: the second one sees the state already recorded → no event. Tested on real MySQL with two pools racing. |
| A cycle and an admin write at the same time | Same row lock: `SKIP LOCKED` → skip and retry in 1 s. The admin write records its own state, so its change is announced once, by the write. |
| Crash during a reconciliation | Rolled back: no state, no outbox rows. The next cycle redoes it. |
| Crash after the commit, before the publish | The rows stay PENDING. Any replica's relay publishes them after the 3 s handoff window. |
| Two relays | `FOR UPDATE SKIP LOCKED` (READ COMMITTED, so there are no gap locks and writers never wait on a relay): a row is taken by one relay at a time. |

Inline publishing is an optimisation, not the guarantee. `runCycle()` publishes what it just
committed. `reconcileApp()` on its own only commits (production calls it from `runCycle()`
only), and its events go out through the relay after the handoff window. The invariant tested
on MySQL is "every committed event reaches the broker exactly once, inline or by the relay".
The earlier one-in-ten flaky test asserted the inline count instead: a race on which caller
won the row lock.

No process-local flag is relied on for correctness. The in-process "one cycle at a time" guard
only avoids wasted work.

## 5. Event publishing and delivery guarantee

- **Outbox** (`app_experience_event_outbox`). Admin writes (P1-06, now in the same transaction
  as the change and its audit row) and scheduler transitions insert their events here. The
  events exist exactly when the change committed.
- **Writer publishes first.** After the commit and the cache invalidation, the writer publishes
  its own events on a confirm channel and marks them `PUBLISHED`. Its rows are invisible to
  relays for 3 s (`available_at_ms`), so a client reacting to an event never races the snapshot
  deletion.
- **Relay.** Every 5 s (`APP_EXPERIENCE_OUTBOX_RELAY_INTERVAL_MS`), and at start, it publishes
  due PENDING rows in order. A failed publish is retried with backoff 1 s, 2 s, 4 s … capped at
  60 s. After a broker failure the rest of the batch is not attempted (no attempt is counted for
  them). An event the broker has not accepted after **24 h** becomes `FAILED` and is logged as an
  error. By then it is useless, because clients poll every 5 minutes.
- **Confirms.** `ConfirmingPublisher` resolves only on the broker's ack. A nack, no confirm
  within 5 s, a closed channel or no connection all reject, and nothing is marked published.
  Messages are `persistent`, with `messageId` set to the event id. It uses the shared bus's
  exchange (`citymarket_events`, topic, routing key = event type) and wire format
  (`{id, type, timestamp, payload}`), so consumers see no difference.
- **Guarantee: at least once.** A duplicate reaches the broker only if a publish was confirmed
  but marking it failed, or a relay died before its commit. It always carries the **same event
  id**, and the gateway (and admin clients) drop it by that id. Exactly-once is not claimed.
- **Retention.** `PUBLISHED` and `FAILED` rows are deleted after 7 days, once an hour, in
  batches of 1000. `PENDING` rows are never deleted.

### Contracts

```
APP_CONFIG_CHANGED  {appKey, configVersion, trigger}            trigger: "ADMIN" | "SCHEDULE"
ADMIN_DATA_CHANGED  {resource: "app-experience", resourceId, action, appKey, actorUserId}
```

- `trigger` was added in the P1-07 review. It is additive: P1-06's fields are unchanged, and
  the gateway forwards `trigger` when present (older events without it are still accepted).
- **`configVersion` means the persisted config version when the event was created, not a
  version of the effective state.** An admin write bumps it. A scheduled start or end does
  **not**: a `SCHEDULE` event repeats the previous event's `configVersion`. Clients must:
  - re-fetch on **every** `APP_CONFIG_CHANGED`, and never skip one because they have already
    seen that `configVersion`;
  - recognise duplicates by `eventId` only;
  - never compare `configVersion` to decide whether their cached config is current. The
    HTTP ETag (§6) is the authority for that.
- Scheduler transitions use `action: "SCHEDULE_TRANSITION"`, `resourceId: appKey` and
  `actorUserId: null`. A null actor means the system: no admin actor is ever invented.
- Neither event carries a reason, content, token or emergency detail.

## 6. Cache consistency

A boundary needs **no** cache invalidation. The Redis snapshot (`mem:appcfg:v1:{appKey}`)
holds raw rows (config plus live rules, which include rules that haven't started yet), and
every public request resolves it against the current time. A rule that starts at T therefore
applies from T whether or not the snapshot is cached. The scheduler never writes or deletes
snapshots and never bumps `config_version`, so the P1-06 version fence works exactly as before:
a scheduler event can't put an older snapshot over a newer one.

**HTTP validators across boundaries (verified in the P1-07 review, no code change needed).**
The P1-05 ETag is a hash of the whole resolved public body (`etagOf`). Only `serverTime`
and `maxStaleSeconds` are left out; `effective`, `announcement`, `upcoming`, `nextTransitionAt`
and `configVersion` are all in it. It is never derived from `config_version` alone, and it is
computed per request, after resolution against the current time. So:

| Scenario (old `If-None-Match` sent after the boundary) | Result |
|---|---|
| Rule starts | 200, new mode / rule; `configVersion` unchanged |
| Rule expires | 200, back to NORMAL |
| Overlap: higher-priority rule ends, lower one takes over | 200, new winning rule |
| Lower-priority rule starts under a higher one | 200: `effective` is identical, but `upcoming` / `nextTransitionAt` changed, so the body differs. **No `APP_CONFIG_CHANGED`** is sent. |
| Clock moves with no boundary crossed | 304 |
| Emergency on, then off (admin writes) | 200 each time; even the very first ETag no longer matches, because `configVersion` moved |

A 304 is therefore returned only when the resolved body is identical, and never stale across
a boundary. The lower-priority case is a 200 with an unchanged `effective`. That is the
correct, conservative direction (a small extra body, never a wrong answer), and the response
contract is unchanged. HTTP `max-age` is also capped at the next transition, so a
well-behaved HTTP cache revalidates at the boundary. Tests: `etag-boundaries.test.ts` (8 tests,
controllable clock), plus one on real MySQL + Redis in `scheduler.mysql.test.ts`.

Admin writes keep the P1-06 order: commit → fence and delete the affected app's snapshot →
publish. Only the affected app's keys are touched. Permission decisions are never cached.

## 7. WebSocket Gateway routing

- **App rooms come from the server, never from the client.** At connection, a socket joins
  `app:<KEY>` from the role in its verified access token:

  | Role | Rooms |
  |---|---|
  | CUSTOMER | `app:CUSTOMER` |
  | VENDOR | `app:MERCHANT` |
  | DELIVERY_MANAGER | `app:DELIVERY_OFFICE` |
  | COURIER | `app:COURIER` and `app:FREE_COURIER` (the Courier app picks its key from the profile, D-5; both configs are public) |
  | ADMIN | none |

  - There is no subscribe message. App keys or room names in the handshake (`auth`, `query`)
    or in any message are ignored (tested).
  - On disconnect socket.io removes every room. On reconnect the rooms are derived again from
    the new token only.
- **Handshake.** HS256 is pinned. The token must carry a `userId` and a known role, otherwise
  the connection is refused.
- **`APP_CONFIG_CHANGED`** goes to `app:<appKey>` only, never to admins or other apps. The
  payload is rebuilt as `{appKey, configVersion, eventId}`; anything else in the broker
  payload is dropped.
- **`ADMIN_DATA_CHANGED`** goes to `role:ADMIN` only, with its payload as published plus
  `eventId`.
- **Malformed events** (no valid id, unknown app key, bad version, non-object payload) raise a
  `ValidationError`. The shared bus dead-letters them at once (`websocket-gateway-queue_dlq`);
  there is no retry loop.
- **Duplicates** (behaviour confirmed in the P1-07 review):

  | Case | What happens |
  |---|---|
  | Same event delivered twice to one running gateway (relay re-publish, broker redelivery after a lost ack) | The second copy is dropped by id. Memory holds the last 5000 ids, FIFO. |
  | Gateway restarts, then receives an old duplicate (an unacked redelivery, or an outbox row re-published after the restart) | Forwarded again: the dedupe memory is per process and starts empty. |
  | Two gateway instances started by accident | Both consume the **same** queue (`websocket-gateway-queue`), so RabbitMQ gives each event to **one** of them (competing consumers). There are no duplicates, but sockets on the other instance **miss** the event and only catch up through polling (≤ 5 min) or a foreground refresh. Unsupported: see §11. |

  No distributed dedupe was added: within the supported single-gateway deployment, a
  duplicate can only come from a restart window, and its effect is one extra conditional GET
  (normally a 304).
- **Client rule:** clients **should** dedupe by `eventId` (keep the last few ids), and must
  tolerate a duplicate in any case: handling `APP_CONFIG_CHANGED` is idempotent (re-fetch
  with `If-None-Match`). Never dedupe by `configVersion` (§5).
- **Broker loss.** The shared `RabbitMQBus` now re-declares the queues and re-registers its
  consumers on every new channel (before this fix it reconnected but never consumed again).
  It runs a single reconnect timer, acks on the channel that delivered the message, and
  dead-letters non-JSON messages at once. This applies to every service that uses the shared
  bus. Its generic contract is tested on its own against a real broker in
  `shared/src/node/__tests__/rabbitmq-bus.test.ts` (11 tests), covering:
  - a connection reset gives exactly one reconnect, a new channel and exactly one consumer;
  - six alternating resets and broker-side `close_all_connections`;
  - several bindings on one queue;
  - a subscribe made while disconnected;
  - an in-flight message redelivered without its stale ack closing the new channel;
  - retry-once then DLQ, and immediate DLQ for ValidationError and non-JSON;
  - `close()` while a reconnect is pending or a connect is in flight;
  - broker unreachable at start.
- **Pre-existing DLQ fan-out (found in the review, not changed).** `citymarket_events_dlx`
  is a topic exchange and every `<queue>_dlq` is bound by event type, with no
  `x-dead-letter-routing-key`. A message rejected by one queue is therefore copied into every
  DLQ bound to the same event type. Nothing is lost and no handler runs twice, but DLQ
  counts are inflated and misattributed.
  - The fix (a per-queue dead-letter routing key) changes `x-dead-letter-*` on existing
    durable queues. RabbitMQ then refuses the re-declare (406 PRECONDITION_FAILED) until
    those queues are deleted, which is a data-affecting operation on the running broker.
  - It is left for a deliberate change. A test pins the current behaviour.

## 8. Audit and operations

Scheduler transitions are **not** admin audit rows: `admin_audit_log` needs a real actor, and
none is invented. What records them instead:

- the state row (`changed_by`, `changed_at_ms`, `evaluated_at_ms`, `next_transition_at_ms`,
  effective mode and rule);
- the outbox rows (7 days);
- structured logs:
  - `app-experience startup reconciliation` (info);
  - `boundary reconciled` (info, with `changedApps`, `boundaries`, `skippedLocked`,
    `eventsQueued`, `nextRunInMs`);
  - quiet cycles at debug;
  - failures as one warning when they start, then `recovered`;
  - `outbox relay batch` (published / retried / failed);
  - `RabbitMQ unavailable` and `reachable again` transitions;
  - retention purges.

Logs never contain tokens, the broker URL, reasons or rule content. No new health endpoint:
`/health` keeps its MySQL and Redis probes.

## 9. Schema

Two new tables in `schema.sql`: `app_experience_effective_state` and
`app_experience_event_outbox`.

- `CREATE TABLE IF NOT EXISTS` only, which is additive and repeatable. db-init applies them on
  the next `docker compose up` (`init-schemas.sh`, run on every start). No reset, no migration
  script, no change to existing rows (tested: a database holding P1-03..P1-06 data gets the
  new tables and keeps its rows).
- Instants are epoch-millisecond `BIGINT`s, so no session time zone can shift them.

## 10. Configuration

| Variable | Default | |
|---|---|---|
| `APP_EXPERIENCE_RECONCILE_INTERVAL_MS` | 30000 | max gap between cycles (min 1000) |
| `APP_EXPERIENCE_OUTBOX_RELAY_INTERVAL_MS` | 5000 | relay poll (min 500) |
| `RABBITMQ_URL` | (compose) | now used by marketing-service through the confirm publisher |

## 11. Limitations

- **One gateway instance.** All gateway replicas consume one shared queue, so each event
  reaches only one of them. Several gateway replicas would need per-instance queues or a
  socket.io adapter. This is pre-existing and not changed here.
- **Sockets outlive tokens.** A socket stays in its rooms until it disconnects, even after its
  token expires or the user is deactivated. Rooms are re-derived on every reconnect. This is
  pre-existing and affects every event. The App Experience payloads are public data or ids only.
- **Clients before login** (the Courier app before profile load, pre-login screens) have no
  socket. They rely on polling and foreground refresh (plan §0).
- **Partial failure.** An admin's write and its scheduler state are consistent, but if Redis
  fencing fails, the P1-06 caveat (≤ 30 s stale snapshot) still applies.
- **Dedupe memory is per gateway process and bounded.** A duplicate arriving after a gateway
  restart is forwarded; clients dedupe by `eventId` (§7).
- **`configVersion` is not a change counter for scheduled transitions** (§5). Clients that
  dedupe by it would miss boundaries.
- **Shared DLQ fan-out** (§7). This is pre-existing and was not changed.
- **Exactly-once is not provided** (§5).

## 12. Deployment (not performed)

1. Rebuild marketing-service and websocket-gateway. Rebuild every other service only when
   convenient, to pick up the shared bus fix.
2. db-init applies the two new tables on `docker compose up`, or run `npm run db:init` for
   marketing-service.
3. Restart order doesn't matter: events wait in the outbox until a relay can publish them.
