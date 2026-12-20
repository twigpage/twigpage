# Twigpage

A self-hosted team wiki. Pages in a tree, live editing for several people at once, full version history, permissions
for spaces and pages, databases with views, access for agents through MCP, and publishing as a static site.

It runs as one container, with PostgreSQL and S3-compatible storage. People sign in through an OpenID Connect provider
you already have.

What it is for and why: [docs/plans/PLAN.md](docs/plans/PLAN.md). How the code is organised: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

A one-minute tour:

https://github.com/user-attachments/assets/d4df05fa-ed21-4b66-90ed-49873a258f30

## Status: early, use it internally

This is a first version. Please know what has and has not been done before you rely on it:

- It has many automated tests, but **no exhaustive manual testing**.
- It had a general security review, but **no penetration test**.

We suggest installing it only where the public cannot reach it, for example on an internal server or behind a VPN.
Keep backups, and report what you find: [SECURITY.md](SECURITY.md).

![A page in the editor, with the page tree on the left](docs/images/editor.png)

| | |
|---|---|
| ![Two people writing on the same page](docs/images/live-editing.png) Several people write on a page at once | ![A database as a table](docs/images/database.png) Databases with table and board views |
| ![Comments beside a page](docs/images/comments.png) Comments on any passage | ![Who may read and edit a page](docs/images/share.png) Permissions for spaces and pages |
| ![Search with results](docs/images/search.png) Search across everything you may read | ![A page in the dark theme](docs/images/dark.png) Light and dark |

## Quick start

Try it on a development machine (Node 24, pnpm 12, Docker):

```
docker compose -f deploy/dev.compose.yaml up -d   # PostgreSQL, storage, mail catcher, SFTP: test data only
pnpm install
pnpm dev
```

Install it for real (server, secrets, sign-in, proxy): [docs/installation.md](docs/installation.md). The example in
`deploy/compose.yaml` starts the app, PostgreSQL 18 and storage in a few minutes.

```
docker build -t twigpage .
cd deploy && ./generate-secrets.sh && cp .env.example .env   # edit .env, then:
docker compose up -d
```

## Guides

- [Installation](docs/installation.md): requirements, sign-in provider, first administrator, reverse proxy.
- [Sign-in](docs/sign-in.md): settings for common providers, groups, usual problems.
- [Operation](docs/operation.md): backup and restore, updates, logs, health, storage problems, deleting for good.
- [Configuration](docs/configuration.md): every setting.
- [Agents and MCP](docs/agents.md): access tokens, tools, examples for the HTTP API.
- [Markdown](docs/markdown.md): what the API, agents and exports read and write.
- [Publishing](docs/publishing.md): pages as a static site, through SFTP or into a folder.
- [Webhooks](docs/webhooks.md): events for other programs.
- Import from another product: the guides `docs/import-*.md`.
- [Development](docs/development.md), [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md).

## Licence

Copyright The Twigpage authors.

Twigpage is free software: you can use, change and share it under the terms of the GNU Affero General Public License,
version 3 ([LICENSE](LICENSE)). If you change it and let other people use your version over a network, you must offer
them the source code of that version.

It comes without any warranty. The licences of the packages it uses are listed by `pnpm check:licences --notices`.
