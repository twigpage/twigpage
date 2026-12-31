# Security

## Reporting a problem

Please do not open a public issue for a security problem. Report it privately, in one of two ways:

- On GitHub: the tab "Security" of the repository, then "Report a vulnerability".
- By mail to `twigpage@proton.me`.

Please include what you found, how to repeat it, and which version or commit you used. Do not include real personal data.

## What to expect

We confirm receipt within a few working days, tell you when a fix is planned, and mention you in the notes of the fix if
you wish. Please give us reasonable time to fix a problem before you tell others.

## Supported versions

Only the newest release receives security fixes.

## What the product does for security

The ideas are written down in [docs/plans/PLAN.md](docs/plans/PLAN.md), chapter "Security": strict Content Security
Policy, protection against cross-site requests, origin check on WebSocket connections, permissions checked in one place,
secrets read from files and stored encrypted, protection of server-side requests, and limits for uploads, document size and
requests.

The packages Twigpage is built from are checked against two databases of known security issues with every change and
once a week, each one's signature of the registry is verified, and none is installed in its first week or may run a
script at installation ([CONTRIBUTING.md](CONTRIBUTING.md), "How we work").

## Running it safely

Twigpage had a general security review, but no penetration test, and no exhaustive manual testing. We suggest
installing it only where the public cannot reach it, for example on an internal server or behind a VPN.

- Put it behind HTTPS and keep `secrets` readable only for administrators of the host.
- Back up `secrets/master_key` separately from the data.
- Set `TRUST_PROXY` to the real number of proxies.
- Keep the image, PostgreSQL and the storage updated. Backups contain deleted data: handle them like the data itself.
