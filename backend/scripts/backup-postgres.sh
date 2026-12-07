#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${BACKUP_DATABASE_URL:?Set BACKUP_DATABASE_URL}"
: "${BACKUP_AGE_RECIPIENT:?Set BACKUP_AGE_RECIPIENT}"
output=${1:?Specify the encrypted output file}
tmp=$(mktemp -d)
trap 'rm -f -- "$tmp/database.dump"; rmdir -- "$tmp"' EXIT

export BACKUP_DATABASE_URL
export PGSSLMODE=${PGSSLMODE:-require}
docker run --rm --network host -e BACKUP_DATABASE_URL -e PGSSLMODE postgres:18 \
  sh -c 'exec pg_dump --no-password --format=custom --dbname="$BACKUP_DATABASE_URL"' > "$tmp/database.dump"
docker run --rm -i postgres:18 pg_restore --list < "$tmp/database.dump" > /dev/null
age --recipient "$BACKUP_AGE_RECIPIENT" --output "$output" "$tmp/database.dump"
test -s "$output"
