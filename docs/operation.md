# Operation

All commands run in the `deploy` folder next to `compose.yaml`.

## Health

- `GET /healthz` answers `200` while the process runs. The image's health check uses it, so `docker compose ps` shows
  `healthy` or `unhealthy`. A storage outage does not make the app unhealthy: restarting the app would not help.
- `GET /readyz` checks PostgreSQL (migrations applied) and the storage and answers `200` or `503` with the result of each
  check. Use it for monitoring and for a load balancer.
- Services start in order: PostgreSQL and storage first, the app when both are healthy. Restart policy is
  `unless-stopped`: after a reboot or a crash everything comes back.
- Memory limits are set in `.env` (`APP_MEMORY`, `POSTGRES_MEMORY`, `STORAGE_MEMORY`). Raise them for large installations.

## Logs

The app writes one JSON object per line to standard output:

```
docker compose logs -f app
docker compose logs --since 1h app | grep '"level":50'    # errors (level 50)
```

Levels are the usual numbers: 30 info, 40 warn, 50 error. Set `LOG_LEVEL=debug` temporarily for requests. Docker keeps
5 files of 20 MB per service. Secrets, cookies and authorization headers are never logged.

## Traces and metrics

The app can send traces and metrics to an OpenTelemetry collector (OTLP over HTTP, as JSON). This is off until you set
the address of the collector. With the Compose files, put a `compose.override.yaml` next to `compose.yaml`:

```yaml
services:
  app:
    environment:
      OTEL_EXPORTER_OTLP_ENDPOINT: http://collector.example.com:4318
      OTEL_EXPORTER_OTLP_HEADERS_FILE: /run/secrets/otel_headers   # only if the collector asks for a sign-in
      OTEL_TRACES_SAMPLER_ARG: "0.1"                               # every tenth trace; metrics count everything
    secrets: [otel_headers]
secrets:
  otel_headers: { file: ./secrets/otel_headers }                   # authorization=Bearer%20<token>
```

All settings: [Configuration](configuration.md#traces-and-metrics).

**What is sent.** Durations and results of:

- HTTP requests, by route (`/api/v1/pages/:id`), method and status. Health checks and event streams are left out.
- Database statements, by operation and table, and the number of connections.
- Background jobs, deliveries to webhooks, publishing runs with their parts, and tool calls of agents, by name.
- Loading and saving documents, the document workers, and the number of open documents and editor connections.

Traces also hold ids of pages and publishing sites, sizes and counts, and codes of errors. A request with a `traceparent`
header continues the trace of its caller. If people outside should not decide which requests are traced, let your reverse
proxy remove that header. While this is on, log lines carry `trace_id` and `span_id`.

**What is never sent.** Titles, content, search words, file names, names and email addresses of people, tokens, cookies,
headers, IP addresses, addresses of requests and webhooks, SQL text, and messages of errors. For those, look into the log.

If the collector is slow or away, the app works on as usual. It keeps a limited number of traces and drops the others,
writes one warning to the log, and a line when the collector answers again.

## Backup

Back up three things:

1. **PostgreSQL**: pages, versions, permissions, users.
2. **File storage**: uploaded files.
3. **`secrets/master_key`** and the rest of `secrets`, and your `.env` (once, when you create them).

`./backup.sh` makes the first two:

```
./backup.sh            # the app keeps running
./backup.sh --stop     # the app stops for the time of the backup (exact point in time)
```

It writes `backups/<time>/` with `database.dump`, `files/` and checksums. Copy that folder to another machine.
`BACKUP_DIR=/srv/backups ./backup.sh` writes below another folder; a relative path there is relative to the folder of
the script, wherever you start it from.

If the script ends with an error, it says `Backup failed: <folder> is incomplete`. That folder has no `SHA256SUMS`, and
`restore.sh` refuses it: delete it. With `--stop` the app is started again in any case.

Both parts must come from the same point in time. Without stopping the app this is safe as long as the database is
dumped first and the files after it, which the script does: deleted files stay in storage for `FILE_RETENTION_DAYS`
(default 60), so everything the older database refers to is still in the newer copy. Keep your oldest backup younger
than that value, or raise it. Use `--stop` when you want no doubt, for example before a large change.

If you use other tools: dump with `pg_dump --format=custom`, copy the bucket with any S3 client, database first.
Do not copy the files of a running PostgreSQL or RustFS data folder.

**What a backup needs besides its folder.** The dump holds no password of PostgreSQL and no key of the storage, so a
new server may have new ones. It does need the old `secrets/master_key`: the app encrypts the secrets entered in it
with that key (the signing secrets of webhooks, the SSH keys of publishing targets, the tokens of running imports).
With another key everything else works, but webhooks are no longer sent and publishing over SFTP fails, until each
webhook gets a new secret (`POST /api/v1/webhooks/<id>/secret`) and each website a new key.

## Restore

```
./restore.sh backups/20250101T020000Z
```

This checks the backup, stops the app, replaces the database with the dump, copies the files back and starts the app.
It asks nothing: the current database is gone afterwards. A relative path is relative to the folder of the script.

It refuses a backup whose `database.dump` does not match its checksum, that has no `SHA256SUMS` (an incomplete
backup), or whose `files` folder holds another number of files than `file-count` says, and then changes nothing. The
checksum covers only the dump; the files are counted, not compared. If a later step fails, the app stays stopped: fix
the cause and run the script again.

The app is down from the start of the script until it is ready again: about 20 seconds with little data, more with a
large dump and with many files to copy back (only files that are missing in the storage or differ in size are copied).

Files uploaded after the backup stay in the storage. The restored database does not know them, so nobody sees them,
and the weekly clean-up removes them once they are older than `FILE_RETENTION_DAYS` (see the table below). Files that
were deleted after the backup come back with it.

Browsers that still have a page open know changes the restored database does not have. Nothing of them comes back into
the page: they must load the page again, and people are offered their own unsaved text for copying.

On a new server: install as usual, but do not run `generate-secrets.sh`: copy your old `secrets` folder, at least
`master_key` (see above), and your `.env`. Start `postgres` and `storage` with `docker compose up -d postgres storage`,
then run `restore.sh`. It creates and starts the app at the end.

Check afterwards: sign in, open a page with files, and look at the version history of a page.

Version restore inside the app (a page back to an older version) needs no backup. It is a new change, and the state before
stays available.

## Updates

1. Make a backup.
2. Pull or build the new image and set `TWIGPAGE_IMAGE` in `.env` to it.
3. `docker compose up -d app`

The app migrates the database at start. Read the release notes first. The old app stops with a 30 second grace period:
open edits are saved. Going back to an older image is only safe if you restore the backup from before the update, because
migrations are not reversed. Update PostgreSQL and the storage image separately, one at a time, each after a backup;
a new major version of PostgreSQL needs a dump and restore into a new volume.

## Stopping and restarting

`docker compose stop app` (or a restart) sends SIGTERM. The app stops taking requests, saves the documents people are
editing, finishes running jobs and exits. People see "reconnecting" and their browser keeps unsaved changes and sends
them when the app is back. Stop the whole stack with `docker compose stop`.

## If the storage is down

- Pages, comments, search and permissions keep working: they live in PostgreSQL.
- Uploading and opening files fails with an error message; everything else is unaffected. `/readyz` answers `503` and names
  the storage as failed; the app itself stays up.
- Check `docker compose logs storage` and `docker compose ps storage`, then `docker compose restart storage`. When the
  storage answers again the app recovers by itself, without a restart. Files are not lost: they are on its volume.
- If the volume is lost, restore the files from the last backup. Files uploaded after that backup are gone.

## Deleting for good

- Deleting a page puts it in the trash. Everybody who may edit it restores it from there.
- A restored page whose parent is still in the trash goes to the top level of its space. If it had its rights from a
  restricted page above it, it keeps them as its own, so nobody sees it who could not see it before.
- Deleting a space hides it and all its pages from everybody, administrators included: in the page tree, the search,
  links, relations, notifications and files. Websites that publish its pages go offline. Nothing is removed yet.
- Administrators see deleted spaces under **Administration > Spaces**, with who deleted them and when. **Restore**
  brings a space back as it was, with its pages, trash, permissions, favourites and databases, and websites publish it
  again. If another space has the same name by then, the restored one gets a number, such as "Handbook (2)".
- **Delete permanently** in the same list removes a deleted space for good. It asks for the name of the space. The work
  happens in the background in small portions, so that others can go on working, and continues after a restart of the
  app. 50,000 pages take about a minute. A space with the start page of a website is refused until the website is removed.
- Only administrators delete a page from the trash for good; full access to the page is not enough. They need no access
  to the page for it, which helps when a page must go that they may not read (`DELETE /api/v1/pages/<id>/permanently`).
  The page, everything below it, all versions, comments and log entries leave the database at once. The audit log
  records who did it and the title of the page, but no content.
- Files of pages and spaces that were deleted for good are removed from storage after `FILE_RETENTION_DAYS`. This
  waiting period protects restores of older backups. If you must remove a file at once, an administrator deletes it in
  the app and you remove the object from the bucket by hand with an S3 client.
- A file that another page shows as well is not removed. Shortly after the deletion it belongs to that page, and who may
  see that page may open the file. Remove it from the other pages too if it must go.
- Old versions of a page are removed with the page, not before.
- **Backups still contain deleted data.** Delete old backups according to your own rules.

## What the app cleans up by itself

| What | When |
|---|---|
| Files that nothing uses any more | `FILE_RETENTION_DAYS` after the daily clean-up found them unused |
| Objects in the storage that no file knows about, left by a crash or a restored database | weekly, when older than `FILE_RETENTION_DAYS` |
| Expired sessions | every hour |
| Access tokens | 30 days after they expired or were revoked |
| Webhook deliveries and stored events | after 30 days |
| Records of imports and publishing runs | after 90 days, except the latest 20 (of each site) |

The bucket must belong to one installation alone: files of another one in the same bucket would look like left-overs.
If more objects look lost than not, the app removes nothing and writes a warning to the log.

The trash, deleted spaces, old versions and the audit log are kept until somebody deletes them.

## The audit log

**Administration > Audit log** lists who changed people, groups, access tokens, permissions, spaces, pages in the trash,
webhooks, websites and imports. Every entry keeps the name of what it is about as it was at that moment: the name of
the person, group, space, webhook, token or website, and the title of a page. So an entry still says what it was about
when that was renamed or deleted later. Entries also keep the names of the people and groups in a list of permissions,
the space of a page, the name before a rename and similar details, which the list shows below each entry. Entries
written before an update that brought this keep only ids; for them the list shows today's name, if there still is one.

Page titles are therefore visible to administrators in the audit log, also titles of pages they may not open, and they
stay there after the page was deleted for good. The content of pages is never recorded, nor keys and secrets; of a
webhook's address only the scheme and host are kept, because paths and queries often carry the receiver's secret.
Reading a page, signing in, exports and ordinary edits are not recorded.

Every entry of the audit log holds the address the request came from (IPv4 or IPv6), next to who did what and when.
Such addresses are personal data, and they stay as long as the entry: decide how long you may keep them, and delete
older entries from the table `audit_log` if your rules ask for it. Behind a reverse proxy the entries name the visitors
only if `TRUST_PROXY` is set (see [configuration.md](configuration.md)); otherwise each one names the proxy. What the
server does by itself has no address.

## Secrets

To rotate a secret, replace its file in `secrets` and run `docker compose up -d`. A changed `postgres_password` also
needs `ALTER USER` in PostgreSQL and the matching `database_url`; changed storage keys need a restart of `storage`.
Never change `master_key` without a plan: secrets saved in the app can no longer be read and must be entered again.
