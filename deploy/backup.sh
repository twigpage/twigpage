#!/bin/sh
# Backs up PostgreSQL and file storage into a new folder below BACKUP_DIR (default ./backups).
#   ./backup.sh            app keeps running: database first, then files. A restore of that pair is consistent
#                          because files are only deleted after FILE_RETENTION_DAYS.
#   ./backup.sh --stop     stops the app for the time of the backup: one exact point in time.
# A relative BACKUP_DIR is relative to this folder, wherever the script is started from.
# Needs docker compose and the running postgres and storage services of this folder. Never prints a secret.
set -eu
umask 077
cd "$(dirname "$0")"
AWS_CLI_IMAGE=${AWS_CLI_IMAGE:-amazon/aws-cli:2.44.2}
BACKUP_DIR=${BACKUP_DIR:-./backups}
# Postgres joins only the internal network, so this is its name.
network=$(docker inspect -f "{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}}{{end}}" "$(docker compose ps -q postgres)")
stamp=$(date -u +%Y%m%dT%H%M%SZ)
target="$BACKUP_DIR/$stamp"
stopped=0
# Whatever happens, an app that this script stopped is started again. SHA256SUMS is written last: without it the folder
# is no backup, and restore.sh refuses it.
trap '[ -f "$target/SHA256SUMS" ] || echo "Backup failed: $target is incomplete" >&2
  [ "$stopped" = 1 ] && docker compose start app >/dev/null || true' EXIT
trap 'exit 130' INT TERM HUP
if [ "${1:-}" = "--stop" ]; then
  stopped=1
  docker compose stop app
fi

mkdir -p "$target/files"
# Docker needs an absolute path, and BACKUP_DIR may be either.
files=$(cd "$target/files" && pwd)
docker compose exec -T postgres pg_dump -U twigpage -d twigpage --format=custom --no-owner >"$target/database.dump"
# Files after the database: everything the database knows is in the copy.
docker run --rm --network "$network" -v "$PWD/secrets:/secrets:ro" -v "$files:/out" \
  --entrypoint sh "$AWS_CLI_IMAGE" -c '
    export AWS_ACCESS_KEY_ID=$(cat /secrets/s3_access_key) AWS_SECRET_ACCESS_KEY=$(cat /secrets/s3_secret_key) AWS_DEFAULT_REGION=us-east-1
    aws --endpoint-url http://twigpage-storage:9000 s3 sync s3://twigpage /out --only-show-errors'
# What was backed up, so that a restore can check it.
(cd "$target" && find files -type f | sort | wc -l | sed 's/^ *//' >file-count && sha256sum database.dump >SHA256SUMS)
echo "Backup written to $target ($(cat "$target/file-count") files)"
