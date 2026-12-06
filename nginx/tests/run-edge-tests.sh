#!/usr/bin/env bash
# Real-nginx integration tests for the marketing edge routing (MEM P1-04).
#
#   bash nginx/tests/run-edge-tests.sh
#
# Everything runs in throwaway containers on a throwaway network (all named mem-edge-*),
# removed on exit. It never touches the real compose stack, its volumes or its images:
# the nginx image is built under its own tag (mem-edge-nginx:test).
#
# For each of the three configs: `nginx -t`, then marketing-edge-matrix.js against nginx
# in front of edge-upstream.js (the real marketing-service app + echo stubs).
# Needs: docker, node, and a built marketing-service (npm run build:marketing).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
NET=mem-edge-net
UP=mem-edge-upstream
NODE_IMAGE=node:20-alpine
NGINX_IMAGE=mem-edge-nginx:test
# Fresh strong, distinct secrets per run: the shared authenticate refuses short, placeholder
# or known values (secret-validation.ts), so fixed literals would make every token check 500
gen_secret() { node -e 'process.stdout.write(require("crypto").randomBytes(48).toString("base64url"))'; }
ACCESS="$(gen_secret)"
SERVICE="$(gen_secret)"
ALIASES="auth-service user-service vendor-service catalog-service order-service delivery-service admin-service notification-service payment-service rating-service media-service websocket-gateway marketing-service customer-web"

cleanup() {
  docker rm -f $UP mem-edge-nginx mem-edge-nginx-ssl mem-edge-nginx-dev >/dev/null 2>&1 || true
  docker network rm $NET >/dev/null 2>&1 || true
  docker image rm $NGINX_IMAGE >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT
cleanup

[ -f "$REPO/services/marketing-service/dist/app.js" ] || { echo "Build marketing-service first: npm run build:marketing"; exit 1; }

FAIL=0
step() { echo; echo "=== $*"; }

wait_http() { # url [host]
  for _ in $(seq 1 50); do
    curl -sk -o /dev/null -H "Host: ${2:-localhost}" "$1" && return 0
    sleep 0.2
  done
  echo "timeout waiting for $1"; return 1
}

matrix() { # url host [extra env...]
  local url="$1" host="$2"; shift 2
  env EDGE_URL="$url" EDGE_HOST="$host" EDGE_UPSTREAM=stub EDGE_RATE_LIMIT=1 \
    EDGE_JWT_ACCESS_SECRET=$ACCESS EDGE_JWT_SERVICE_ACCESS_SECRET=$SERVICE "$@" \
    node "$REPO/nginx/tests/marketing-edge-matrix.js" || FAIL=1
}

step "network + upstream (real marketing-service app on :3013, echo stubs elsewhere)"
docker network create $NET >/dev/null
ALIAS_ARGS=(); for a in $ALIASES; do ALIAS_ARGS+=(--network-alias "$a"); done
# :8080 is published for the dev config, whose nginx shares this container's network
docker run -d --name $UP --network $NET "${ALIAS_ARGS[@]}" -p 127.0.0.1:18488:8080 \
  -v "$REPO:$REPO:ro" -e REPO_DIR="$REPO" -e LOG_LEVEL=error \
  -e JWT_ACCESS_SECRET=$ACCESS -e JWT_SERVICE_ACCESS_SECRET=$SERVICE \
  $NODE_IMAGE node "$REPO/nginx/tests/edge-upstream.js" >/dev/null
sleep 2
docker logs $UP 2>&1 | tail -3

step "nginx.conf (image built from nginx/Dockerfile, ENABLE_SSL=false)"
docker build -q -t $NGINX_IMAGE --build-arg ENABLE_SSL=false "$REPO/nginx" >/dev/null
docker run --rm $NGINX_IMAGE nginx -t 2>&1 | tail -2 || FAIL=1
docker run -d --name mem-edge-nginx --network $NET -p 127.0.0.1:18480:80 $NGINX_IMAGE >/dev/null
wait_http http://127.0.0.1:18480/health
matrix http://127.0.0.1:18480 localhost

step "nginx.ssl.conf (DOMAIN=edge.test, self-signed certificate)"
mkdir -p "$TMP/le/live/edge.test"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=edge.test" \
  -addext "subjectAltName=DNS:edge.test,DNS:admin.edge.test,DNS:vendor.edge.test,DNS:delivery.edge.test" \
  -keyout "$TMP/le/live/edge.test/privkey.pem" -out "$TMP/le/live/edge.test/fullchain.pem" 2>/dev/null
cp "$TMP/le/live/edge.test/fullchain.pem" "$TMP/le/live/edge.test/chain.pem"
chmod -R a+rX "$TMP"
sed "s/DOMAIN_PLACEHOLDER/edge.test/g" "$REPO/nginx/nginx.ssl.conf" > "$TMP/ssl.conf"
SSL_ARGS=(-v "$TMP/ssl.conf:/etc/nginx/conf.d/default.conf:ro" -v "$TMP/le:/etc/letsencrypt:ro")
docker run --rm --network $NET "${SSL_ARGS[@]}" nginx:1.27-alpine nginx -t 2>&1 | grep -v "ssl_stapling" | tail -2 || FAIL=1
docker run -d --name mem-edge-nginx-ssl --network $NET -p 127.0.0.1:18443:443 "${SSL_ARGS[@]}" nginx:1.27-alpine >/dev/null
wait_http https://127.0.0.1:18443/health edge.test
matrix https://127.0.0.1:18443 edge.test

step "nginx.dev.conf (upstreams on 127.0.0.1: shares the upstream container's network)"
DEV_ARGS=(-v "$REPO/nginx/nginx.dev.conf:/etc/nginx/conf.d/default.conf:ro")
docker run --rm --network container:$UP "${DEV_ARGS[@]}" nginx:1.27-alpine nginx -t 2>&1 | tail -2 || FAIL=1
docker run -d --name mem-edge-nginx-dev --network container:$UP "${DEV_ARGS[@]}" nginx:1.27-alpine >/dev/null
wait_http http://127.0.0.1:18488/health
matrix http://127.0.0.1:18488 localhost EDGE_DEV_CONF=1

echo
if [ $FAIL -eq 0 ]; then echo "[edge] ALL PASSED"; else echo "[edge] FAILURES (see above)"; fi
exit $FAIL
