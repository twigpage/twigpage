# Installation

> Twigpage is an early version: a general security review, no penetration test, no exhaustive manual testing. We
> suggest installing it only where the public cannot reach it, for example on an internal server or behind a VPN.

This guide sets up Twigpage on one server with Docker Compose. The example in `deploy/compose.yaml` runs the app,
PostgreSQL 18 and S3-compatible storage (RustFS).

## What you need

- A server with Docker Engine 25 or newer and the Compose plugin. 2 CPU cores and 4 GB of memory are enough to start.
- A name for the wiki, for example `wiki.example.com`, with a TLS certificate. Run a reverse proxy in front of the app.
- A sign-in provider that speaks OpenID Connect (see below). Twigpage has no passwords of its own.
- An outgoing mail server (optional). Without it nobody gets mail notifications.

## 1. Get the image and the example

Build the image from this repository, or use the image your operator publishes:

```
docker build -t twigpage:1 .
```

Copy the `deploy` folder to the server. Everything below happens in that folder.

## 2. Create the secrets

```
./generate-secrets.sh
```

This creates the folder `secrets` with random keys for the database, the storage and the app's master key. It prints
only file names, never the keys. Running it again keeps existing files.

Copy the master key (`secrets/master_key`) to a safe place that is not this server. Without it, secrets entered in the
app (such as SFTP keys of publishing targets) cannot be read after a restore.

## 3. Set up the sign-in provider

Create a client ("application") at your provider with these values:

| Setting at the provider | Value |
|---|---|
| Type | Web application, authorization code flow with PKCE |
| Redirect address | `<PUBLIC_URL>/api/v1/auth/callback`, for example `https://wiki.example.com/api/v1/auth/callback` |
| Scopes | `openid`, `profile`, `email` and, if your provider needs one to send groups, that scope |

The provider must send these claims in the ID token or at the user info endpoint:

| Claim | Needed | Meaning |
|---|---|---|
| `sub` | yes | Stable ID of the person. People are matched by issuer and `sub`, never by email alone. |
| `email` | recommended | Email address. For `ADMIN_USERS` it counts only when the provider also sends `email_verified: true`. If your provider checks addresses but leaves that claim out, use the `sub` value in `ADMIN_USERS`, use `ADMIN_GROUPS`, or set `OIDC_TRUST_EMAIL=true`. |
| `name` | recommended | Display name. Falls back to `preferred_username`, then the email address. |
| `groups` | optional | List of group names. They are linked to Twigpage groups at every sign-in. If the provider leaves the claim out because the list is too long, memberships stay as they were. |

Step by step for Microsoft Entra ID and Keycloak: [sign-in.md](sign-in.md).

If your provider uses other claim names, set `OIDC_CLAIM_NAME`, `OIDC_CLAIM_EMAIL` and `OIDC_CLAIM_GROUPS`. A dotted name such as `roles.list` reads a nested claim.

Put the client secret into `secrets/oidc_client_secret` (the file made by the script is empty). For a client without a
secret, leave it empty.

## 4. Configure and start

```
cp .env.example .env
```

Edit `.env`: `PUBLIC_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `ADMIN_USERS` at least. All settings are in
[configuration.md](configuration.md). The compose file passes on those that `.env.example` names; for another one, add
a line under `environment:` of the service `app`. Then:

```
docker compose up -d
docker compose ps          # all services should become "healthy"
```

On first start the app creates its tables and the storage bucket. Watch it with `docker compose logs -f app`.

## 5. First administrator

Everybody who signs in with an address (or subject) listed in `ADMIN_USERS`, or who is in a group listed in
`ADMIN_GROUPS`, becomes administrator at sign-in. Open `PUBLIC_URL`, sign in, and create the first space and the groups.
After that you can remove `ADMIN_USERS` and give administrator rights in the app.

Administrators do not automatically read restricted pages. They can give themselves access, and the audit log records it.

## 6. Reverse proxy

The app speaks plain HTTP on the published port (default `127.0.0.1:3000`). The proxy must:

- terminate TLS and send `X-Forwarded-For`, `X-Forwarded-Proto` and `Host` (and set `TRUST_PROXY=1` for one proxy);
- pass **WebSockets** (live editing, path `/collab`) with `Upgrade` and `Connection` headers, and not cut idle
  connections early (use at least 1 hour);
- pass **server-sent events** (`/api/v1/events`) without buffering and with a long read timeout;
- allow request bodies as large as `MAX_UPLOAD_MB`.

Example for nginx:

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    http2 on;
    server_name wiki.example.com;
    ssl_certificate     /etc/ssl/wiki.example.com.pem;
    ssl_certificate_key /etc/ssl/wiki.example.com.key;

    client_max_body_size 200m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        # Server-sent events must reach people at once.
        proxy_buffering off;
    }
}
```

For Caddy, `reverse_proxy 127.0.0.1:3000` is enough: WebSockets and event streams work without more settings.

If the proxy runs in another container, put it on the network `outer` of the compose file (never on `internal`) and
proxy to `app:3000`, then remove the published port.

## 7. Check

- `https://wiki.example.com/healthz` answers `200`, and `/readyz` shows `ok` for database and storage.
- Sign in, create a page, open it in a second browser: changes appear live.
- Upload a file to a page.
- Make a first backup and a test restore (see [operation.md](operation.md)).

## Without Compose

The app is one container. It needs the settings in [configuration.md](configuration.md), a PostgreSQL 18 database and S3
compatible storage. It runs as user ID 10001, with a read-only root file system if you like; it needs a writable `/tmp`.
Mount secret files readable for that user and give them with the `_FILE` variables.
