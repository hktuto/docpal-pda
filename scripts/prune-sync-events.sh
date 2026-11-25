#!/usr/bin/env bash
# Prune old sync_events rows from the local docker Postgres clones
# (docpal-pda-db-1). Safe ONLY for local clones — the real sync_events
# feed lives on the remote server DB, where pruning must respect the
# upstream sync service's cursor (do NOT run this against prod as-is).
#
# Usage: scripts/prune-sync-events.sh [retention_days]
#   retention_days  keep events newer than N days (default 30)
set -euo pipefail

CONTAINER="${SYNC_PRUNE_CONTAINER:-docpal-pda-db-1}"
PSQL_USER="${SYNC_PRUNE_USER:-warehouse}"
RETENTION_DAYS="${1:-${SYNC_PRUNE_DAYS:-30}}"

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  echo "container $CONTAINER is not running — skipping" >&2
  exit 0
fi

for DB in warehouse_hk warehouse_sz; do
  echo "== $DB (keep last ${RETENTION_DAYS} days) =="
  docker exec "$CONTAINER" psql -U "$PSQL_USER" -d "$DB" -v ON_ERROR_STOP=1 <<SQL
DELETE FROM sync_events
WHERE id IN (
  SELECT id FROM sync_events
  WHERE created_date < (SELECT max(created_date) FROM sync_events) - interval '${RETENTION_DAYS} days'
  LIMIT 200000
);
VACUUM ANALYZE sync_events;
SQL
  echo
done

docker exec "$CONTAINER" psql -U "$PSQL_USER" -c "CHECKPOINT;" >/dev/null
echo "done."
