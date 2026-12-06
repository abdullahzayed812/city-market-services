# Secret rotation: JWT signing keys and service-client secrets

Rotates `JWT_ACCESS_SECRET`, `JWT_SERVICE_ACCESS_SECRET` and the ten `*_CLIENT_SECRET`s
(admin, order, delivery, websocket-gateway, rating, payment, catalog, notification, vendor,
marketing). It does not cover database, Redis, RabbitMQ or R2 credentials: the MySQL and
RabbitMQ passwords live inside their volumes and need their own procedure.

## Rules every service enforces at startup

Each of these secrets must be set, must not be a placeholder (`change_me…`, `REPLACE_WITH…`),
a known public value (the old hard-coded fallbacks) or weak (under 32 characters, low variety),
and no two may be equal. A service with a bad value exits at startup and names the variable,
never the value. Docker Compose refuses to render the stack when one is unset
(`${VAR:?…}`), so an empty value can never reach a service.

## 1. Rotate the env file

```
npm run secrets:check            # names + status only
npm run secrets:rotate           # backs up .env, writes new secrets, verifies
```

- New values: `crypto.randomBytes(48).toString('base64url')`, all distinct, validated with the
  same rules the services use. Nothing is printed except variable names.
- Backup: `~/.citymarket/env-backups/.env.<timestamp>.bak`, mode 600, outside the repository.
- The script refuses to write into a file tracked by git and leaves every other line unchanged.
- `--only NAME,NAME` rotates a subset (only for a client secret: see "partial rotation").

## 2. What breaks, and who must restart together

| Rotated | Becomes invalid at once | Restart together |
|---|---|---|
| `JWT_ACCESS_SECRET` | every user access token (15 min) | auth-service + every service that verifies user tokens (all app services, websocket-gateway, media-service) |
| `JWT_SERVICE_ACCESS_SECRET` | every service token | auth-service + every service that calls or verifies other services: all app services |
| one `*_CLIENT_SECRET` | that client's ability to get new tokens | auth-service + that client |

Callers cache a service token until shortly before it expires and do not refetch on a 401,
so a verifier restarted alone keeps rejecting the callers' cached old-key tokens. Restart
everything at once.

Users are not logged out: refresh sessions are random values stored hashed in auth_db, not
JWTs, so apps get a new access token through `/refresh`. Open sockets drop when
websocket-gateway restarts and reconnect with a fresh token.

## 3. Recreate the application containers (infrastructure untouched)

Requires MySQL, Redis and RabbitMQ to be **already running**. `--no-deps` stops Compose from
starting or recreating them and from running `db-init` / `db-seed`:

```
docker compose config -q
docker compose build auth-service user-service vendor-service catalog-service order-service \
  delivery-service admin-service notification-service payment-service rating-service \
  websocket-gateway media-service marketing-service
docker compose up -d --no-deps --force-recreate auth-service user-service vendor-service \
  catalog-service order-service delivery-service admin-service notification-service \
  payment-service rating-service websocket-gateway media-service marketing-service
docker compose up -d --no-deps --force-recreate nginx
```

marketing-service additionally needs `marketing_db`. On a volume created before it existed,
that is a separate, explicitly approved schema step.

## 4. Verify

- `docker compose ps`: every application service running and healthy.
- `/health/ready` of each service.
- Each client obtains a token with its own scope; another client's secret is refused.
- A token signed with the old key gets 401.

## Rollback

```
cp ~/.citymarket/env-backups/.env.<timestamp>.bak .env && chmod 600 .env
```

Then run the same recreate commands. Rollback brings back the exposed secrets, so treat it as
temporary.

## Local `npm run dev` env files

`npm run dev` starts each service in its own folder, where dotenv reads `./.env`. Those files
are gitignored and generated from the root `.env`. Regenerate them after every rotation:

```bash
npm run env:dev            # writes services/*/.env and api-gateway/.env (mode 600)
npm run env:dev -- --dry-run   # variable names only
```

`scripts/dev-env.mjs` reads `docker compose config` (so the values are exactly what Docker
uses) and rewrites Docker hostnames to loopback: MySQL 127.0.0.1:3317, RabbitMQ 5673, Redis
6390 (published by the local `docker-compose.override.yml`), services on `localhost:<port>`.
It refuses to write into a path that isn't gitignored or a secret the services would reject,
keeps `LOG_LEVEL`/`ALLOWED_ORIGINS` from the existing file, backs the old files up to
`~/.citymarket/env-backups/dev-env-<timestamp>/`, and never prints a value.

The api-gateway stays on :3000 (the web and mobile apps expect it there), so nothing else
may hold that port. Running services under `npm run dev` while the Compose stack's copies
are up makes both consume the same RabbitMQ queues: stop the stack's app services first.
