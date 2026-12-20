# syntax=docker/dockerfile:1.12
#
# Builds the web app and the server bundle, and leaves an image with only what runs.
# Build:  docker build -t twigpage .
# Build arguments VERSION, REVISION and CREATED only fill the labels; leave CREATED empty for a reproducible image.
# DIAGRAMS=false leaves out Chromium (about 400 MB), which only draws the diagrams of published sites. Without it they
# appear there as their source code; in the app, the browser draws them in any case.

ARG NODE_IMAGE=node:24-bookworm-slim

# ---- tini: a tiny init, so that SIGTERM reaches the app and no zombie processes stay
FROM ${NODE_IMAGE} AS init
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
    && apt-get update \
    && apt-get install -y --no-install-recommends tini

# ---- build
FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=1
ENV PATH=$PNPM_HOME:$PATH
RUN npm install -g pnpm@12.29.0
WORKDIR /src
# Fetch from the lockfile alone first: this layer only changes when dependencies change.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch --store-dir /pnpm/store
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir /pnpm/store
RUN pnpm --filter @twigpage/web run build \
    && pnpm --filter @twigpage/server run build
# The server finds its migrations next to the bundle.
RUN test -f apps/server/dist/main.js \
    && mkdir -p apps/server/dist/migrations \
    && cp -n apps/server/src/db/migrations/*.sql apps/server/dist/migrations/ \
    && test -f apps/web/dist/index.html
# The licences of all packages in the build. The web app links the file, and it lies next to the server.
RUN node tools/check-licences.mjs --notices > apps/web/dist/third-party-notices.txt \
    && test -s apps/web/dist/third-party-notices.txt \
    && chmod -R a+rX apps/server/dist apps/web/dist

# ---- run
FROM ${NODE_IMAGE} AS run
ARG VERSION=0.0.0
ARG REVISION=unknown
ARG CREATED=
LABEL org.opencontainers.image.title="Twigpage" \
      org.opencontainers.image.description="Self-hosted team wiki" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.base.name="docker.io/library/node:24-bookworm-slim"
COPY --from=init /usr/bin/tini /usr/bin/tini
ARG DIAGRAMS=true
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked --mount=type=cache,target=/var/lib/apt,sharing=locked \
    if [ "$DIAGRAMS" = true ]; then \
      rm -f /etc/apt/apt.conf.d/docker-clean \
      && apt-get update \
      && apt-get install -y --no-install-recommends chromium fonts-liberation; \
    fi
# Fixed id, so that mounted folders can be given to it. The home folder is not needed.
RUN groupadd --system --gid 10001 twigpage \
    && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin twigpage \
    && install -d -o 10001 -g 10001 /cache
WORKDIR /app
COPY --from=build /src/apps/server/dist/ ./server/
COPY --from=build /src/apps/web/dist/ ./web/
COPY --from=build --chmod=644 /src/LICENSE /src/apps/web/dist/third-party-notices.txt ./
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    WEB_ROOT=/app/web \
    PUBLISH_CACHE_FOLDER=/cache \
    HOME=/tmp
USER 10001:10001
EXPOSE 3000
# The root file system can be read-only; the app only needs /tmp, /cache and, if used, the publish folder. /cache holds
# copies of published files and can be emptied at any time.
# Database migrations run before the app answers. Failed checks count only after the start period, which ends with the
# first success, so that an update of a large database is not taken for a failure.
HEALTHCHECK --interval=15s --timeout=5s --start-period=300s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--enable-source-maps", "/app/server/main.js"]
