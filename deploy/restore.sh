#!/bin/sh
# Restores a backup made by backup.sh into the running postgres and storage services. Replaces the database.
#   ./restore.sh backups/20250101T020000Z
# A relative path is relative to this folder, wherever the script is started from.
# The app is stopped during the restore and started (or created, on a new server) at the end. If a step fails, the app
# stays stopped: run the script again once the cause is fixed.
set -eu
umask 077
cd "$(dirname "$0")"
AWS_CLI_IMAGE=${AWS_CLI_IMAGE:-amazon/aws-cli:2.44.2}
source_dir=${1:?usage: restore.sh <backup folder>}
[ -f "$source_dir/database.dump" ] || { echo "no database.dump in $source_dir" >&2; exit 1; }
[ -f "$source_dir/SHA256SUMS" ] || { echo "no SHA256SUMS in $source_dir: incomplete backup" >&2; exit 1; }
(cd "$source_dir" && sha256sum -c SHA256SUMS >/dev/null) || { echo "checksum does not match: backup damaged" >&2; exit 1; }
# Docker needs an absolute path, and the argument may be either.
source_dir=$(cd "$source_dir" && pwd)
count=$(find "$source_dir/files" -type f 2>/dev/null | wc -l | sed 's/^ *//')
[ "$count" = "$(cat "$source_dir/file-count")" ] ||
  { echo "$count files in $source_dir/files, but file-count says $(cat "$source_dir/file-count"): backup incomplete" >&2; exit 1; }
network=$(docker inspect -f "{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}}{{end}}" "$(docker compose ps -q postgres)")

docker compose stop app
docker compose exec -T postgres psql -U twigpage -d postgres -v ON_ERROR_STOP=1 \
  -c 'drop database if exists twigpage with (force)' -c 'create database twigpage owner twigpage'
docker compose exec -T postgres pg_restore -U twigpage -d twigpage --no-owner --exit-on-error <"$source_dir/database.dump"
docker run --rm --network "$network" -v "$PWD/secrets:/secrets:ro" -v "$source_dir/files:/in:ro" \
  --entrypoint sh "$AWS_CLI_IMAGE" -c '
    export AWS_ACCESS_KEY_ID=$(cat /secrets/s3_access_key) AWS_SECRET_ACCESS_KEY=$(cat /secrets/s3_secret_key) AWS_DEFAULT_REGION=us-east-1
    aws --endpoint-url http://twigpage-storage:9000 s3 mb s3://twigpage 2>/dev/null || true
    aws --endpoint-url http://twigpage-storage:9000 s3 sync /in s3://twigpage --only-show-errors'
# Not `start`: on a new server the app has no container yet.
docker compose up -d app
echo "Restored from $source_dir"
