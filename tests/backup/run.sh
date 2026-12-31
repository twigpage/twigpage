#!/usr/bin/env bash
# Runs deploy/backup.sh and deploy/restore.sh for real, the way the operator documentation says, against throwaway
# installations of one image. Removes everything again, whatever happened. Ends with 0 only if every check passed.
#
#   BACKUP_TEST_IMAGE=twigpage:test tests/backup/run.sh
#
# Needs Docker with Compose, GNU coreutils, and the installed packages of this repository. Nothing is published on a
# port: the checks run in a container on each installation's network.
#
#   BACKUP_TEST_IMAGE       image to test
#   BACKUP_TEST_NAME        Compose project name, and the prefix of the two more that the test needs: twigpage-backuptest
#   BACKUP_TEST_NODE_IMAGE  image for the sign-in provider and the checks: node:24-bookworm-slim
#   AWS_CLI_IMAGE           as in backup.sh and restore.sh, also used for looking into the storage
set -euo pipefail

repository=$(cd "$(dirname "$0")/../.." && pwd)
image=${BACKUP_TEST_IMAGE:?set BACKUP_TEST_IMAGE to the image to test}
name=${BACKUP_TEST_NAME:-twigpage-backuptest}
node_image=${BACKUP_TEST_NODE_IMAGE:-node:24-bookworm-slim}
aws_image=${AWS_CLI_IMAGE:-amazon/aws-cli:2.44.2}
[[ $name =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo "Bad BACKUP_TEST_NAME: use a-z, 0-9, _ and -." >&2; exit 2; }
# One installation for backup and restore in place, one new with the same secrets, one new with other secrets.
site=$name new=$name-new other=$name-other
# At the end the projects are deleted with their data, so they must not be anybody else's.
for project in "$site" "$new" "$other"; do
  mine="label=com.docker.compose.project=$project"
  if [ -n "$(docker ps -aq --filter "$mine")$(docker volume ls -q --filter "$mine")" ]; then
    echo "There are containers or volumes of a project $project already. Remove them, or set BACKUP_TEST_NAME." >&2
    exit 2
  fi
done

# Inside the repository, because a Docker host elsewhere shares only this folder.
work=$repository/.tmp/$name
rm -rf "$work"
mkdir -p "$work"
started=$(date +%s)
failed=0
pass() { echo "ok    $*"; }
fail() {
  echo "FAIL  $*"
  failed=$((failed + 1))
}
note() { echo "      $*"; }
# expect <what> <command...>: one check from the exit code of a command.
expect() {
  local what=$1
  shift
  if "$@"; then pass "$what"; else fail "$what"; fi
}

# Docker Compose in an installation's folder, as an operator types it there.
dc() { (cd "$work/$1" && docker compose --progress quiet "${@:2}"); }

finish() {
  local code=$?
  trap - EXIT
  for project in "$site" "$new" "$other"; do
    if [ -f "$work/$project/.env" ]; then
      dc "$project" --profile test down -v --remove-orphans >/dev/null 2>&1 || true
    fi
    # Whatever Compose did not remove, by the project's label only.
    mine="label=com.docker.compose.project=$project"
    docker ps -aq --filter "$mine" | xargs -r docker rm -f >/dev/null 2>&1 || true
    docker volume ls -q --filter "$mine" | xargs -r docker volume rm >/dev/null 2>&1 || true
    docker network ls -q --filter "$mine" | xargs -r docker network rm >/dev/null 2>&1 || true
    if [ -n "$(docker ps -aq --filter "$mine")$(docker volume ls -q --filter "$mine")" ]; then
      echo "The project $project could not be removed." >&2
    fi
  done
  # Files written in containers may belong to another user: remove them in a container.
  docker run --rm --name "$name-cleanup" -v "$work:/work" "$node_image" find /work -mindepth 1 -delete >/dev/null 2>&1 ||
    true
  rm -rf "$work"
  echo
  echo "Took $(($(date +%s) - started)) s."
  if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then
    echo "The test stopped early (exit code $code)."
  elif [ "$failed" -gt 0 ]; then
    echo "$failed checks failed."
    code=1
  else
    echo "All checks passed."
  fi
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT TERM

# A folder like `deploy` on a server: the files an operator copies, the test's add-on as compose.override.yaml, .env.
install() {
  local dir=$work/$1
  mkdir -p "$dir"
  cp "$repository"/deploy/{compose.yaml,generate-secrets.sh,backup.sh,restore.sh} "$dir/"
  cp "$repository/tests/backup/compose.override.yaml" "$dir/compose.override.yaml"
  cat >"$dir/.env" <<EOF
COMPOSE_PROJECT_NAME=$1
TWIGPAGE_IMAGE=$image
PUBLIC_URL=http://twigpage-backuptest-app:3000
OIDC_ISSUER=http://twigpage-backuptest-sign-in:3101
OIDC_CLIENT_ID=twigpage-backuptest
TRUST_PROXY=0
BACKUP_TEST_REPOSITORY=$repository
BACKUP_TEST_WORK=$work
BACKUP_TEST_NODE_IMAGE=$node_image
EOF
}

# PostgreSQL's first start can take longer than its health check allows when the disk is busy: then wait once more.
up() { dc "$1" up -d --wait --quiet-pull "${@:2}" || dc "$1" up -d --wait --quiet-pull "${@:2}"; }

app_container() { dc "$1" ps -aq app; }
healthy() {
  local id end=$(($(date +%s) + 180))
  while [ "$(date +%s)" -lt "$end" ]; do
    id=$(app_container "$1")
    [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy ] && return 0
    sleep 1
  done
  return 1
}
running() { [ "$(docker inspect -f '{{.State.Running}}' "$(app_container "$1")" 2>/dev/null)" = true ]; }
# Seconds since 1970 of a container time or of a file's last change.
when() { docker inspect -f "{{.State.$2}}" "$(app_container "$1")" | xargs -I{} date -d {} +%s.%N; }
changed() { stat -c %.9Y "$1"; }
before() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a < b) }'; }

# The checking program of check.ts in a container on the installation's network. Its lines count as checks.
step() {
  local code
  set +e
  dc "$1" run --rm -T --use-aliases --quiet-pull runner "${@:2}" 2>&1 | tee "$work/step.log"
  code=${PIPESTATUS[0]}
  set -e
  failed=$((failed + $(grep -c '^FAIL' "$work/step.log" || true)))
  return "$code"
}

# The AWS CLI in the storage network of an installation, as backup.sh uses it.
s3() {
  local network
  network=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$(dc "$1" ps -q postgres)")
  docker run --rm --network "$network" -v "$work/$1/secrets:/secrets:ro" -v "$work:/work:ro" --entrypoint sh \
    "$aws_image" -c 'export AWS_ACCESS_KEY_ID=$(cat /secrets/s3_access_key) AWS_SECRET_ACCESS_KEY=$(cat /secrets/s3_secret_key)
      AWS_DEFAULT_REGION=us-east-1; aws --endpoint-url http://twigpage-storage:9000 "$@"' sh "${@:2}"
}
objects() { s3 "$1" s3 ls --recursive s3://twigpage | wc -l; }

# The script under test in the installation's folder, with its output kept for the checks. Never shows a secret.
operator() {
  local dir=$1
  shift
  set +e
  (cd "$work/$dir" && "$@") >"$work/operator.log" 2>&1
  local code=$?
  set -e
  sed 's/^/      | /' "$work/operator.log"
  return "$code"
}
newest() { find "$1" -mindepth 1 -maxdepth 1 -type d -newer "$work/mark" | sort | tail -n 1; }

# backup <what> <folder> <objects>: what backup.sh wrote is complete.
check_backup() {
  local what=$1 folder=$2 count=$3
  if [ -z "$folder" ] || [ ! -d "$folder" ]; then
    fail "$what: no backup folder"
    return
  fi
  expect "$what: database.dump and its checksum" sh -c "[ -s '$folder/database.dump' ] && cd '$folder' && sha256sum -c --quiet SHA256SUMS"
  local tables listed found
  tables=$(dc "$site" exec -T postgres pg_restore -l <"$folder/database.dump" | grep -cE 'TABLE DATA public (pages|files|users|events) ' || true)
  expect "$what: the dump holds the data of pages, files, users and events" [ "$tables" = 4 ]
  listed=$(cat "$folder/file-count" 2>/dev/null || echo none)
  found=$(find "$folder/files" -type f 2>/dev/null | wc -l)
  if [ "$listed" = "$count" ] && [ "$found" = "$count" ]; then
    pass "$what: every object of the storage is in it ($count, as file-count says)"
  else
    fail "$what: $count objects in the storage, $found in the backup, file-count says $listed"
  fi
}

echo "Backup test of $image in $work"
echo
echo "== A running installation"
install "$site"
(cd "$work/$site" && ./generate-secrets.sh >/dev/null)
up "$site"
# A long-used server has far higher transaction ids than a new one. The events of the backup carry such ids, which a
# restore into a new installation must cope with (adoptRestoredEvents). In the maintenance database, not in the dump.
dc "$site" exec -T postgres psql -q -U twigpage -d postgres -v ON_ERROR_STOP=1 \
  -c 'create procedure burn_xids() language plpgsql as $$ begin for i in 1..50000 loop perform pg_current_xact_id(); commit; end loop; end $$' \
  -c 'call burn_xids()' -c 'drop procedure burn_xids()'
step "$site" fill
# More than 1,000 objects, so that listing the storage needs several pages. Straight into the bucket: the app ignores
# objects outside files/.
mkdir -p "$work/bulk"
for n in $(seq 1100); do echo "object $n" >"$work/bulk/$n.txt"; done
s3 "$site" s3 cp --recursive --only-show-errors /work/bulk s3://twigpage/backup-test-bulk/
count=$(objects "$site")
note "$count objects in the storage"

echo
echo "== backup.sh while the app runs"
touch "$work/mark"
sleep 1
expect "backup.sh ends without error" operator "$site" ./backup.sh
backup=$(newest "$work/$site/backups")
check_backup "backup" "$backup" "$count"
step "$site" backup "/work/${backup#"$work/"}" || true
expect "the app kept running" running "$site"

echo
echo "== backup.sh --stop"
touch "$work/mark"
sleep 1
expect "backup.sh --stop ends without error" operator "$site" ./backup.sh --stop
stopped=$(newest "$work/$site/backups")
check_backup "backup --stop" "$stopped" "$count"
if [ -n "$stopped" ] && before "$(when "$site" FinishedAt)" "$(changed "$stopped/database.dump")" &&
  before "$(changed "$stopped/file-count")" "$(when "$site" StartedAt)"; then
  pass "the app was stopped from before the dump until after the files"
else
  fail "the app was not stopped for the whole time of the backup"
fi
expect "the app runs again after backup.sh --stop" healthy "$site"
# The copy of the files fails: the AWS CLI is missing from this image.
touch "$work/mark"
sleep 1
if operator "$site" env AWS_CLI_IMAGE="$node_image" ./backup.sh --stop; then
  fail "backup.sh --stop reports a failed copy of the files"
elif grep -q 'Backup failed: .* is incomplete' "$work/operator.log"; then
  pass "backup.sh --stop reports a failed copy of the files (\"$(grep -m 1 'Backup failed' "$work/operator.log")\")"
else
  fail "backup.sh --stop fails, but does not say that the backup is incomplete"
fi
broken=$(newest "$work/$site/backups")
expect "the app runs again after a failed backup.sh --stop" healthy "$site"

echo
echo "== BACKUP_DIR"
touch "$work/mark"
sleep 1
expect "backup.sh with an absolute BACKUP_DIR ends without error" operator "$site" env BACKUP_DIR="$work/absolute" ./backup.sh
absolute=$(newest "$work/absolute" 2>/dev/null || true)
check_backup "backup to an absolute BACKUP_DIR" "$absolute" "$count"
expect "no stray folder below the installation" sh -c "[ ! -e '$work/$site/${work#/}' ]"
# Started from another folder: a relative BACKUP_DIR is relative to the folder of the script, as everything it does.
expect "backup.sh with a relative BACKUP_DIR, started elsewhere, ends without error" \
  sh -c "cd '$work' && BACKUP_DIR=relative '$work/$site/backup.sh' >/dev/null 2>&1"
relative=$(newest "$work/$site/relative" 2>/dev/null || true)
check_backup "backup to a relative BACKUP_DIR" "$relative" "$count"

echo
echo "== Changes after the backup"
step "$site" change
extra=$(sed -n '/"extraFile"/{n;s/.*"id": "\(.*\)".*/\1/p}' "$work/changes.json")

echo
echo "== restore.sh in the same installation"
before_restore=$(date +%s.%N)
expect "restore.sh ends without error" operator "$site" ./restore.sh "backups/$(basename "$backup")"
expect "the app runs after restore.sh" healthy "$site"
note "the app was stopped for $(awk -v a="$(when "$site" FinishedAt)" -v b="$(when "$site" StartedAt)" 'BEGIN { printf "%.0f", b - a }') s," \
  "healthy $(awk -v a="$before_restore" -v b="$(date +%s.%N)" 'BEGIN { printf "%.0f", b - a }') s after restore.sh started"
if s3 "$site" s3 ls "s3://twigpage/files/$extra" >/dev/null 2>&1; then
  note "the object of the file uploaded after the backup stays in the storage, unknown to the database"
else
  note "the object of the file uploaded after the backup is gone from the storage"
fi
step "$site" verify in-place || true
dc "$site" restart app >/dev/null 2>&1
expect "the app runs after a restart" healthy "$site"
step "$site" probe in-place || true
jobs=$(dc "$site" exec -T postgres psql -U twigpage -d twigpage -At -c \
  "select coalesce(string_agg(state || ' ' || n, ', '), 'none') from (select state, count(*) n from jobs.job group by state) s" 2>&1 || true)
note "jobs after the restore: $jobs"

echo
echo "== restore.sh refuses damaged and incomplete backups"
started_at=$(when "$site" StartedAt)
cp -r "$backup" "$work/$site/backups/altered"
offset=4096
byte=$(dd if="$work/$site/backups/altered/database.dump" bs=1 skip=$offset count=1 status=none | od -An -tx1 | tr -d ' ')
printf "\\x$([ "$byte" = 00 ] && echo ff || echo 00)" |
  dd of="$work/$site/backups/altered/database.dump" bs=1 seek=$offset conv=notrunc status=none
refused() {
  local what=$1 folder=$2 says=$3
  if operator "$site" ./restore.sh "$folder"; then
    fail "restore.sh refuses $what"
  elif grep -q "$says" "$work/operator.log"; then
    pass "restore.sh refuses $what (\"$(tail -n 1 "$work/operator.log")\")"
  else
    fail "restore.sh refuses $what, but does not say why: $(tail -n 1 "$work/operator.log")"
  fi
}
refused "a dump that was altered" backups/altered checksum
refused "a folder that does not exist" backups/missing "no database.dump"
cp -r "$backup" "$work/$site/backups/no-dump"
rm "$work/$site/backups/no-dump/database.dump"
refused "a folder without database.dump" backups/no-dump "no database.dump"
cp -r "$backup" "$work/$site/backups/no-files"
find "$work/$site/backups/no-files/files" -mindepth 1 -delete 2>/dev/null ||
  docker run --rm -v "$work:/work" "$node_image" find "/work/$site/backups/no-files/files" -mindepth 1 -delete
refused "a backup whose files are missing" backups/no-files "files"
if [ -n "$broken" ]; then
  refused "the folder of a failed backup" "backups/$(basename "$broken")" "incomplete"
else
  fail "the failed backup left no folder to try"
fi
expect "the app was not stopped by the refused restores" [ "$(when "$site" StartedAt)" = "$started_at" ]
step "$site" probe in-place || true
dc "$site" --profile test down -v --remove-orphans >/dev/null 2>&1

echo
echo "== restore.sh into a new installation with the same secrets"
install "$new"
cp -a "$work/$site/secrets" "$work/$new/"
up "$new" postgres storage
expect "restore.sh with an absolute path ends without error" operator "$new" ./restore.sh "$absolute"
expect "the app runs after restore.sh" healthy "$new"
expect "the storage has as many objects as at the time of the backup ($count)" [ "$(objects "$new")" = "$count" ]
# Into a file first: grep -q stops reading early, which pipefail would count as a failure.
dc "$new" logs app >"$work/app.log" 2>&1
if grep -q 'open events were lined up again' "$work/app.log"; then
  pass "the app lined up the events of the database from another server"
else
  fail "the app did not line up the events of the database from another server"
fi
step "$new" verify new-installation || true
dc "$new" --profile test down -v --remove-orphans >/dev/null 2>&1

echo
echo "== restore.sh into a new installation with other secrets"
install "$other"
(cd "$work/$other" && ./generate-secrets.sh >/dev/null)
up "$other" postgres storage
expect "restore.sh ends without error" operator "$other" ./restore.sh "$backup"
expect "the app runs after restore.sh" healthy "$other"
step "$other" verify other-secrets --other-secrets || true
dc "$other" logs app >"$work/app.log" 2>&1
if grep -q 'Unsupported state or unable to authenticate data' "$work/app.log"; then
  note "the app's log says why: the webhook's secret cannot be decrypted with this master key"
fi
