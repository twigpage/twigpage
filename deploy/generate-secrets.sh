#!/bin/sh
# Creates ./secrets with random keys for a new installation. Never prints a secret and never overwrites a file, so it is
# safe to run again. The client secret of your sign-in provider is yours to enter.
set -eu
umask 077
cd "$(dirname "$0")"
dir=secrets
mkdir -p "$dir"
chmod 700 "$dir"

random_hex() { head -c "$1" /dev/urandom | od -An -vtx1 | tr -d ' \n'; }

# Creates a file from standard input unless it exists. Mode 0444 inside the 0700 folder: the containers run as other
# users than you and must be able to read the file; the folder keeps everybody else on this host out.
create() {
  if [ -e "$dir/$1" ]; then
    echo "kept     $1"
    return
  fi
  cat >"$dir/$1"
  chmod 444 "$dir/$1"
  echo "created  $1"
}

db_password=$(random_hex 24)
if [ -e "$dir/postgres_password" ] || [ -e "$dir/database_url" ]; then
  # Never replace one of the two alone: they must fit together.
  if [ ! -e "$dir/postgres_password" ] || [ ! -e "$dir/database_url" ]; then
    echo "error: only one of postgres_password and database_url exists; remove both or restore both" >&2
    exit 1
  fi
  echo "kept     postgres_password"
  echo "kept     database_url"
else
  printf '%s' "$db_password" | create postgres_password
  printf 'postgres://twigpage:%s@twigpage-postgres:5432/twigpage' "$db_password" | create database_url
fi
head -c 32 /dev/urandom | base64 | tr -d '\n' | create master_key
random_hex 10 | create s3_access_key
random_hex 24 | create s3_secret_key
if [ ! -e "$dir/oidc_client_secret" ]; then
  : | create oidc_client_secret
  echo "note: put the client secret of your sign-in provider into $dir/oidc_client_secret"
fi
echo
echo "Back up $dir/master_key: without it, secrets saved in the app (for example SFTP keys) cannot be read again."
