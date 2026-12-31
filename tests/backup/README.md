# Backup test

Runs `deploy/backup.sh` and `deploy/restore.sh` for real, as [operation.md](../../docs/operation.md) tells an operator
to: in a folder like `deploy` on a server, with plain `docker compose`. Nothing of the two scripts is rewritten for the
test; they are copied next to the Compose file, as an operator has them.

1. Starts a throwaway installation from `deploy/compose.yaml` with fresh secrets and empty volumes.
2. Puts data in through the API, as a signed-in person and with an access token: a space, a tree of pages, two files
   (one of 12 MB, which the storage receives in parts), a database with properties and rows, a comment, a named
   version, a webhook. Adds 1,100 small objects straight into the bucket, so that listing it takes several pages.
3. `backup.sh` while the app runs, with `--stop`, with a failing copy of the files, with an absolute and a relative
   `BACKUP_DIR`. Checks the dump, its checksum, `file-count` and the bytes of every uploaded file.
4. Edits a page, deletes another for good, uploads a file, deletes a row and changes a value. Then `restore.sh`.
5. Checks that everything is as at the backup: health, the old token, a new sign-in of the same person, every page with
   its place and content, the files byte for byte, the database, the comment, the version, search, an edit through the
   API that survives a restart, and a webhook for a change after the restore.
6. Checks that `restore.sh` refuses an altered dump, a missing folder, a folder without `database.dump`, a backup
   without its files and the folder of a failed backup, without touching the running installation.
7. Restores into a new installation with the same secrets (as the documentation says for a new server), and into one
   with other secrets: everything works there except what needs the master key, such as signing webhooks.

Every check prints one line. Everything is removed at the end, whatever happened; the exit code is 0 only if every
check passed.

## Run it

```
pnpm install
docker build -t twigpage:test .
BACKUP_TEST_IMAGE=twigpage:test tests/backup/run.sh
```

It takes about 7 minutes and needs Compose 2.24 or newer. No port is published: the sign-in provider and the program
that checks ([check.ts](check.ts)) run in containers on each installation's own network, so the test needs no free port
and no host name. The repository must be visible to the Docker daemon under the same path, as for the soak test.

The folder is no package of its own, because it needs none: Node's built-in modules are enough. `pnpm typecheck` checks
it with its own `tsconfig.json`.

| Variable                 | Default                 |                                                                    |
| ------------------------ | ----------------------- | ------------------------------------------------------------------ |
| `BACKUP_TEST_IMAGE`      | required                | Image to test                                                      |
| `BACKUP_TEST_NAME`       | `twigpage-backuptest`   | Compose project, and the prefix of the two more that the test uses |
| `BACKUP_TEST_NODE_IMAGE` | `node:24-bookworm-slim` | Image of the sign-in provider and of the checks                    |
| `AWS_CLI_IMAGE`          | as in `backup.sh`       | Used by the scripts and by the test to look into the storage       |

The work folder is `.tmp/<name>` in the repository. It is deleted at the end; files that containers wrote as another
user are deleted through a container.

## What it found out

- A backup carries no passwords of PostgreSQL and no keys of the storage, so a new server may have new ones. Only
  `secrets/master_key` must be the old one: with another key the app works, but webhooks are not sent, because their
  secrets cannot be decrypted. A new secret for the webhook makes it work again.
- Objects uploaded after the backup stay in the storage after a restore, unknown to the database. Nothing shows them.
  The weekly clean-up removes them once they are older than `FILE_RETENTION_DAYS` (the test cannot wait for that).
- The test server burns 50,000 transaction ids before it starts, so that a restore into a new server meets events
  with ids that server has not reached yet. The app lines them up at its start (`adoptRestoredEvents`), and a change
  after the restore reaches the webhook.
