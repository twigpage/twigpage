# Soak test

Five agents (through `/mcp`), seven people in real browsers and two programs (through the API) work on the same pages at
the same time. Meanwhile the app is killed, the database and the storage restart, somebody loses the network, an old
version is restored, a page is deleted for good, and one person loses access while typing. Two people have a wrong clock.

At the end, everything that was confirmed must be there exactly once, and browsers, API, search and database must agree.
Then the app is killed several times in the moment a browser says "Saved": what the label promised must be in the
database.

## Run it

```
pnpm install
SOAK_IMAGE=twigpage:test tests/soak/stack/run.sh
```

This starts a throwaway installation with Docker Compose, runs the test, and removes the installation again. The exit
code is 0 only if every check passed. The report is in `test-results/soak`: `report.md` to read, `report.json` for
programs, and the logs of the containers.

| Variable         | Default               |                                                                                         |
| ---------------- | --------------------- | --------------------------------------------------------------------------------------- |
| `SOAK_IMAGE`     | required              | Image to test                                                                           |
| `SOAK_MINUTES`   | `10`                  | How long everybody works. `1` is a quick try, in which not everything gets its turn.    |
| `SOAK_LIMITS_MS` | `key=300,edit=1000,seen=1500` | 95 % of the times must be below: a key on the screen, an edit of an agent, an edit of an agent in the browsers of others. Name only those that change. |
| `SOAK_HOST`      | this machine's address | The Docker host, as this machine and the containers reach it, if Docker runs elsewhere |
| `SOAK_SELF`      | this machine's address | This machine, as the containers reach it: the app sends webhooks here, to port 3190     |
| `CHROMIUM_PATH`  | Playwright's own      | Another Chromium                                                                        |

More settings are described at the top of `stack/run.sh`. Options at the end go to the test itself, for example
`--seed 7` (the same choices as in another run with this seed, though not the same moments), `--kills 20` or
`--without storage`.

For an installation that already runs, set the variables at the top of `run.ts` and start `node tests/soak/run.ts`. Never
use one with real content.

## When a check fails

`report.md` names the texts and pages. `ledger.json` says who wrote each text and when it was confirmed, `events.jsonl`
what everybody did, `pages.json` how the pages ended. A fault excuses failed requests only while it lasts and shortly
after.

In the pipeline the job `soak` runs on a schedule. It needs a runner that allows privileged services, because it starts
its own Docker daemon.
