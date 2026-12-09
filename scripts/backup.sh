#!/usr/bin/env bash
# Create a verified CouchDB backup.
#
#   ENV_FILE=.env ./scripts/backup.sh
#
# The archive and its .sha256 checksum are written to ./backups.
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE="${ENV_FILE:-.env}"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Environment file not found: $ENV_FILE" >&2
  echo "Copy .env.example to .env and fill in the values first." >&2
  exit 1
fi

exec docker compose --env-file "$ENV_FILE" --profile ops run --rm -T backup "$@"
