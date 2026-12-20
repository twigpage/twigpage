#!/bin/sh
# Restores a backup made by backup.sh into the running postgres and storage services. Replaces the database.
#   ./restore.sh backups/20250101T020000Z
# The app is stopped during the restore and started again at the end.
set -eu
umask 077
cd "$(dirname "$0")"
AWS_CLI_IMAGE=${AWS_CLI_IMAGE:-amazon/aws-cli:2.44.2}
source_dir=${1:?usage: restore.sh <backup folder>}
network=$(docker inspect -f "{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}}{{end}}" "$(docker compose ps -q postgres)")
[ -f "$source_dir/database.dump" ] || { echo "no database.dump in $source_dir" >&2; exit 1; }
(cd "$source_dir" && sha256sum -c SHA256SUMS >/dev/null) || { echo "checksum does not match: backup damaged" >&2; exit 1; }

docker compose stop app
docker compose exec -T postgres psql -U twigpage -d postgres -v ON_ERROR_STOP=1 \
  -c 'drop database if exists twigpage with (force)' -c 'create database twigpage owner twigpage'
docker compose exec -T postgres pg_restore -U twigpage -d twigpage --no-owner --exit-on-error <"$source_dir/database.dump"
docker run --rm --network "$network" -v "$PWD/secrets:/secrets:ro" -v "$PWD/$source_dir/files:/in:ro" \
  --entrypoint sh "$AWS_CLI_IMAGE" -c '
    export AWS_ACCESS_KEY_ID=$(cat /secrets/s3_access_key) AWS_SECRET_ACCESS_KEY=$(cat /secrets/s3_secret_key) AWS_DEFAULT_REGION=us-east-1
    aws --endpoint-url http://twigpage-storage:9000 s3 mb s3://twigpage 2>/dev/null || true
    aws --endpoint-url http://twigpage-storage:9000 s3 sync /in s3://twigpage --only-show-errors'
docker compose start app
echo "Restored from $source_dir"
