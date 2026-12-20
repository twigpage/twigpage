# Configuration

All settings are environment variables. For every variable `NAME` you can set `NAME_FILE` to the path of a file instead;
the app reads the value from the file and removes spaces and line breaks around it. Use files for secrets.

The app refuses to start when a setting is wrong. The message names the setting and the reason, never the value.

`tools/check-config-docs.mjs` fails when this table and `apps/server/src/config.ts` differ.

## Server

| Variable | Default | Meaning |
|---|---|---|
| `NODE_ENV` | `production` | `development`, `test` or `production`. Leave it on `production`. |
| `HOST` | `0.0.0.0` | Address the server listens on. |
| `PORT` | `3000` | Port the server listens on. |
| `PUBLIC_URL` | none, required | Address people use in the browser, for example `https://wiki.example.com`. A trailing slash is removed. Used for links in mail and for the sign-in redirect address. |
| `TRUST_PROXY` | `0` | Number of reverse proxies in front of the app. Needed for correct client addresses in logs, rate limits and the audit log. Set `1` for one proxy. A value that is too high lets clients fake their address. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Logs are JSON on standard output. |
| `WEB_ROOT` | empty | Folder with the built web app. The image sets `/app/web`. Empty means the web app is served elsewhere (development only). |

## Database

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | none, required | PostgreSQL connection URL, for example `postgres://user:password@host:5432/twigpage`. It contains a password: prefer `DATABASE_URL_FILE`. Migrations run at start. |
| `DATABASE_POOL_SIZE` | `20` | Largest number of connections to PostgreSQL, at least 8. |

## Secrets and appearance

| Variable | Default | Meaning |
|---|---|---|
| `MASTER_KEY` | none, required | 32 random bytes as base64. Encrypts secrets entered in the app. Create it with `head -c 32 /dev/urandom \| base64`. Keep a copy: without it those secrets cannot be read again. Prefer `MASTER_KEY_FILE`. |
| `INSTANCE_NAME` | `Twigpage` | Name shown in the app. |
| `INSTANCE_LOGO_URL` | empty | Address of a logo image. Empty means no logo. |
| `INSTANCE_ACCENT_COLOR` | empty | Accent colour, for example `#2f6fed`. Empty means the default colour. |
| `DEFAULT_LOCALE` | `en` | Language for people who have not chosen one: `en` or `de`. |
| `SOURCE_URL` | `https://github.com/twigpage/twigpage` | Address of the source code, linked on the sign-in page and in the settings. If you run a changed version, the licence asks you to offer its source code to the people who use it: set this to where they find it. |

## Sign-in

| Variable | Default | Meaning |
|---|---|---|
| `OIDC_ISSUER` | none, required | Address of the OpenID Connect provider. The app reads `<issuer>/.well-known/openid-configuration`. |
| `OIDC_CLIENT_ID` | none, required | Client ID registered at the provider. |
| `OIDC_CLIENT_SECRET` | empty | Client secret. Empty is for public clients that use PKCE only. Prefer `OIDC_CLIENT_SECRET_FILE`. |
| `OIDC_SCOPES` | `openid profile email` | Scopes requested at sign-in. Add the scope that makes the provider send groups, if it needs one. |
| `OIDC_LABEL` | `Sign in` | Text of the sign-in button. |
| `OIDC_CLAIM_NAME` | `name` | Claim with the display name. |
| `OIDC_CLAIM_EMAIL` | `email` | Claim with the email address. |
| `OIDC_CLAIM_GROUPS` | `groups` | Claim with the list of group names. Groups are updated at every sign-in. |
| `OIDC_TRUST_EMAIL` | `false` | `true` accepts email addresses in `ADMIN_USERS` although the provider sends no `email_verified` claim. Only if people cannot choose their address at the provider freely. |
| `OIDC_ALLOW_HTTP` | `false` | `true` allows a provider without HTTPS. Only for local tests. |
| `ADMIN_USERS` | empty | Comma separated subjects or email addresses (verified by the provider) that become administrators at sign-in. |
| `ADMIN_GROUPS` | empty | Comma separated group names. Members become administrators at sign-in. |
| `SESSION_DAYS` | `30` | A session ends this many days after sign-in. At least 1. |
| `SESSION_IDLE_DAYS` | `7` | A session ends after this many days without use. At least 1. |

## File storage

| Variable | Default | Meaning |
|---|---|---|
| `S3_ENDPOINT` | none, required | Address of the S3-compatible storage, for example `http://twigpage-storage:9000`. |
| `S3_REGION` | `us-east-1` | Region name. Most self-hosted storage ignores it. |
| `S3_BUCKET` | `twigpage` | Bucket for files. The app creates it if it is missing. |
| `S3_ACCESS_KEY` | none, required | Access key. Prefer `S3_ACCESS_KEY_FILE`. |
| `S3_SECRET_KEY` | none, required | Secret key. Prefer `S3_SECRET_KEY_FILE`. |
| `S3_FORCE_PATH_STYLE` | `true` | `true` puts the bucket in the path (`host/bucket`), which self-hosted storage needs. `false` uses `bucket.host`. |
| `MAX_UPLOAD_MB` | `200` | Largest file that can be uploaded, in MB. Your reverse proxy must allow it too. |
| `MAX_DOCUMENT_MB` | `20` | Largest size of one page's content, in MB. |
| `FILE_RETENTION_DAYS` | `60` | Deleted files stay in storage this long, so that a restored older database still finds them. Keep it longer than the time between a backup and the day you might restore it. |

## Mail

| Variable | Default | Meaning |
|---|---|---|
| `SMTP_URL` | empty | For example `smtp://user:password@mail.example.com:587`. Empty means no mail is sent. Contains a password if the server needs one: prefer `SMTP_URL_FILE`. |
| `MAIL_FROM` | empty | Sender address of mail, for example `wiki@example.com`. |
| `MAIL_DELAY_SECONDS` | `180` | Notifications wait this long before they are emailed, so that people who read them in the app get no email. `0` sends at once. |

## Network and publishing

| Variable | Default | Meaning |
|---|---|---|
| `OUTBOUND_ALLOW` | empty | Comma separated hosts or CIDR ranges in private networks that webhooks, imports and SFTP publishing targets may reach. By default requests to internal addresses are refused. |
| `IMPORT_API_URLS` | empty | Comma separated `source=address` pairs that replace the API address of an importer, for tests or a proxy. Normally empty. |
| `IMPORT_REQUESTS_PER_SECOND` | `0` | Requests per second an import sends to the source. `0` keeps the limit the source asks for; a higher value is only for load tests against a fake source or a proxy that may be loaded more. |
| `PUBLISH_FOLDER` | empty | Folder for publishing targets of kind `folder`. Empty means the kind is not available. The folder must be writable for the app's user (id 10001 in the image). |
| `PUBLISH_DELAY_SECONDS` | `5` | A site is published this long after the last change, so that changes made together go out together. |
| `PUBLISH_MAX_DELAY_SECONDS` | `60` | During constant editing a site is published at the latest this long after the first change. |
| `PUBLISH_RETRY_SECONDS` | `10` | First wait before an upload is tried again after a network error; it triples with each attempt (two retries per run). |
| `PUBLISH_CACHE_FOLDER` | empty | Local copies of published files by checksum, so that a run does not load every file from storage again. Empty: a folder in the system's temporary directory. |
| `CHROMIUM_PATH` | empty | Chromium that draws Mermaid diagrams of published pages. Empty: the usual system paths. Without Chromium, diagrams appear as code with a warning. |
| `TOKEN_RATE_LIMIT` | `600` | Requests per minute for one access token. At least 1. |

## Live editing and versions

| Variable | Default | Meaning |
|---|---|---|
| `SAVE_DEBOUNCE_MS` | `1000` | A live document is saved this long after the last change. |
| `SAVE_MAX_DEBOUNCE_MS` | `4000` | A live document is saved at the latest this long after the first unsaved change. |
| `VERSION_IDLE_MINUTES` | `10` | An automatic version is kept after this pause in editing. `0` turns it off. |
| `VERSION_INTERVAL_MINUTES` | `60` | While editing goes on, an automatic version is kept at this interval. `0` turns it off. |

## Traces and metrics

Off by default. What is sent and what is not: [Operation](operation.md#traces-and-metrics). The names are the standard
ones of OpenTelemetry.

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | empty | Address of an OpenTelemetry collector that takes OTLP over HTTP, for example `http://collector:4318`. The app adds `/v1/traces` and `/v1/metrics`. Empty means nothing is sent. |
| `OTEL_EXPORTER_OTLP_HEADERS` | empty | Headers for the collector, as comma separated `name=value` pairs with percent-encoded values, for example `authorization=Bearer%20<token>`. Contains a secret: prefer `OTEL_EXPORTER_OTLP_HEADERS_FILE`. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | The app waits this many milliseconds for the collector, repetitions included. |
| `OTEL_SERVICE_NAME` | `twigpage` | Name under which the app appears. |
| `OTEL_TRACES_SAMPLER_ARG` | `1` | Share of the traces that is sent, from `0` to `1`; `0.1` sends every tenth. A request with a `traceparent` header follows the decision of its caller instead. Metrics always count everything. |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Metrics are sent at this interval, in milliseconds. |
