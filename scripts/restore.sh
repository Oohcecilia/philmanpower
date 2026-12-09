#!/usr/bin/env bash
# Restore a CouchDB backup produced by scripts/backup.sh.
#
#   ENV_FILE=.env ./scripts/restore.sh --file /app/backups/couchdb-backup-....json.gz --yes
#
# Paths are resolved inside the restore container, where ./backups is mounted
# at /app/backups.
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE="${ENV_FILE:-.env}"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Environment file not found: $ENV_FILE" >&2
  echo "Copy .env.example to .env and fill in the values first." >&2
  exit 1
fi

exec docker compose --env-file "$ENV_FILE" --profile ops run --rm -T restore "$@"
