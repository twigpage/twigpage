#!/usr/bin/env bash
# Runs the soak test from scratch: starts a throwaway installation of one image, works on it, writes the report, and
# removes the installation again, whatever happened. Ends with 0 only if every check passed.
#
#   SOAK_IMAGE=twigpage:test tests/soak/stack/run.sh [options of run.ts, for example --seed 7]
#
# Needs Docker with Compose, Node, and the installed packages of this repository. Everything is created in one Compose
# project of its own, with empty volumes and random keys.
#
#   SOAK_IMAGE      image to test
#   SOAK_MINUTES    how long people and agents work: 10. Starting, checking and the last kills take about 5 more.
#   SOAK_LIMITS_MS  other time limits, for example key=500,edit=2000,seen=3000 (see config.ts)
#   SOAK_OUT        folder for the report and the logs: test-results/soak
#   SOAK_HOST       Docker host as this machine AND its containers reach it: the first address of this machine
#   SOAK_SELF       this machine as the containers reach it, for webhooks: the same address
#   SOAK_PORT       first of three free ports on the Docker host: 3100
#   SOAK_NAME       name of the Compose project: twigpage-soak
#   SOAK_OVERRIDE   one more Compose file, for example with resource limits
set -euo pipefail

repository=$(cd "$(dirname "$0")/../../.." && pwd)
image=${SOAK_IMAGE:?set SOAK_IMAGE to the image to test}
minutes=${SOAK_MINUTES:-10}
out=${SOAK_OUT:-$repository/test-results/soak}
name=${SOAK_NAME:-twigpage-soak}
port=${SOAK_PORT:-3100}
address=$(hostname -I 2>/dev/null | cut -d' ' -f1 || true)
host=${SOAK_HOST:-$address}
self=${SOAK_SELF:-$address}
[ -n "$host" ] && [ -n "$self" ] || { echo "Set SOAK_HOST and SOAK_SELF: this machine's address is unknown." >&2; exit 2; }
[[ $name =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo "Bad SOAK_NAME: use a-z, 0-9, _ and -." >&2; exit 2; }
# At the end the project is deleted with its data, so it must not be anybody else's.
mine="label=com.docker.compose.project=$name"
existing=$(docker ps -aq --filter "$mine" && docker volume ls -q --filter "$mine")
if [ -n "$existing" ]; then
  echo "There are containers or volumes of a project $name already. Remove them, or set SOAK_NAME." >&2
  exit 2
fi

# Inside the repository, because a Docker host elsewhere (CI) shares only this folder.
work=$repository/.tmp/$name
rm -rf "$work"
mkdir -p "$work" "$out"
cp "$repository/deploy/compose.yaml" "$repository/deploy/generate-secrets.sh" "$work/"
"$work/generate-secrets.sh" >/dev/null
cat >"$work/.env" <<EOF
COMPOSE_PROJECT_NAME=$name
TWIGPAGE_IMAGE=$image
PUBLIC_URL=http://$host:$port
OIDC_ISSUER=http://$host:$((port + 1))
OIDC_CLIENT_ID=twigpage-soak
TWIGPAGE_BIND=0.0.0.0
TWIGPAGE_PORT=$port
TRUST_PROXY=0
SOAK_PUBLIC_HOST=$host
SOAK_WEBHOOK_HOST=$self
SOAK_SIGN_IN_PORT=$((port + 1))
SOAK_MAIL_PORT=$((port + 2))
SOAK_REPOSITORY=$repository
EOF

files=(-f "$work/compose.yaml" -f "$repository/tests/soak/stack/compose.override.yaml")
[ -z "${SOAK_OVERRIDE:-}" ] || files+=(-f "$SOAK_OVERRIDE")
compose() { docker compose -p "$name" --project-directory "$work" "${files[@]}" "$@"; }
finish() {
  code=$?
  trap - EXIT
  compose logs --no-color --timestamps >"$out/containers.log" 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || echo "The project $name could not be removed." >&2
  rm -rf "$work"
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT TERM

# PostgreSQL's first start can take longer than its health check allows when the disk is busy: then wait once more.
compose up -d --wait --quiet-pull || compose up -d --wait --quiet-pull

export SOAK_URL=http://$host:$port
export SOAK_KILL_APP="docker kill $name-app-1"
export SOAK_START_APP="docker start $name-app-1"
export SOAK_RESTART_DATABASE="docker restart $name-postgres-1"
export SOAK_RESTART_STORAGE="docker restart $name-storage-1"
# Own memory of the processes, without the shared pages of files.
export SOAK_APP_MEMORY="docker exec $name-app-1 sh -c 'cat /proc/[0-9]*/status' | awk '/^RssAnon/ { kb += \$2 } END { print kb * 1024 }'"
export SOAK_APP_LOG="docker logs $name-app-1 2>&1"
export SOAK_SQL="docker exec -i $name-postgres-1 psql -U twigpage -d twigpage -At"
export SOAK_WEBHOOK_URL=http://$self:${SOAK_WEBHOOK_PORT:-3190}/
export SOAK_MAIL_URL=http://$host:$((port + 2))
node "$repository/tests/soak/run.ts" --duration "${minutes}m" --out "$out" "$@"
