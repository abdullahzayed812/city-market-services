#!/bin/sh
set -e

MYSQL="mysql -h mysql -uroot -p${MYSQL_ROOT_PASSWORD} --batch"

# Wait for MySQL TCP to be ready (healthcheck passes via socket, TCP may lag)
until $MYSQL -e "SELECT 1" >/dev/null 2>&1; do
  echo "[db-init] Waiting for MySQL TCP..."
  sleep 2
done
echo "[db-init] MySQL is ready."

# Application user that the services connect as (created by the mysql image from MYSQL_USER)
APP_DB_USER="${DB_USER:-citymarket}"
case "$APP_DB_USER" in
  ""|*[!A-Za-z0-9_]*) echo "[db-init] Invalid DB_USER: $APP_DB_USER"; exit 1 ;;
esac

# Databases added after the first deploy. init.sql only runs when the MySQL volume is
# created, so on an existing volume they would never exist or be granted. Creating and
# granting them here (both idempotent) lets an existing volume start the new service
# without a reset. Never drops or alters anything.
ensure_db() {
  db="$1"
  echo "[db-init] Ensuring database and grant: $db"
  $MYSQL -e "CREATE DATABASE IF NOT EXISTS \`$db\` CHARACTER SET utf8mb4; GRANT ALL PRIVILEGES ON \`$db\`.* TO '$APP_DB_USER'@'%';"
}

ensure_db marketing_db

apply() {
  local db="$1"
  local file="$2"
  echo "[db-init] Applying schema: $db"
  # Normalize all CREATE TABLE to CREATE TABLE IF NOT EXISTS (idempotent)
  sed 's/CREATE TABLE[[:space:]]\+\(IF NOT EXISTS[[:space:]]\+\)\?/CREATE TABLE IF NOT EXISTS /g' "$file" \
    | $MYSQL "$db"
}

apply auth_db         /schemas/auth-service.sql
apply user_db         /schemas/user-service.sql
apply vendor_db       /schemas/vendor-service.sql
apply catalog_db      /schemas/catalog-service.sql
apply order_db        /schemas/order-service.sql
apply delivery_db     /schemas/delivery-service.sql
apply notification_db /schemas/notification-service.sql
apply payment_db      /schemas/payment-service.sql
apply rating_db       /schemas/rating-service.sql
apply marketing_db    /schemas/marketing-service.sql

echo "[db-init] All schemas applied."
