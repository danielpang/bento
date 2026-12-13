# The server and the web console, built and shipped from one image.
#
# Used by docker-compose.yml for the whole-stack local run and by
# infra/fly for deployment, so there is one definition of what a Bento
# server image contains rather than two that drift.
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml turbo.json tsconfig.base.json ./
# pnpm reads patch files even when their package is outside this workspace subset.
COPY patches ./patches
COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web

RUN pnpm install --frozen-lockfile
# Also the console's build id (apps/web/src/build-id.ts).
ARG SOURCE_COMMIT
RUN pnpm --filter @bento/server... build && pnpm --filter @bento/web... build

# Upload the maps, then delete them even if the upload was skipped: the
# final stage copies this one whole and the server serves /assets, so a
# shipped .map publishes the source.
# POSTHOG_HOST only for a deployment off PostHog US cloud.
ARG POSTHOG_HOST
ARG POSTHOG_PROJECT_ID
RUN --mount=type=secret,id=posthog_api_key \
    set -eu; \
    if [ -s /run/secrets/posthog_api_key ] && [ -n "${POSTHOG_PROJECT_ID:-}" ]; then \
      POSTHOG_CLI_API_KEY="$(cat /run/secrets/posthog_api_key)" \
      POSTHOG_CLI_PROJECT_ID="${POSTHOG_PROJECT_ID}" \
      npx --yes @posthog/cli@0.18.1 ${POSTHOG_HOST:+--host "${POSTHOG_HOST}"} \
        sourcemap process --directory apps/web/dist/assets --delete-after \
        --release-name bento-web --release-version "${SOURCE_COMMIT:-unknown}"; \
    else \
      echo "No PostHog credentials for this build: browser exceptions from it will stay minified."; \
    fi; \
    find apps/web/dist -name '*.map' -delete

# The installer for the agent CLIs a hosted server asks for their models
# (apps/server/src/agent-models.ts), rendered while the build has the
# workspace's dependencies. The final stage runs it only when asked.
RUN node --input-type=module -e "const m = await import('./apps/server/dist/agent-models.js'); process.stdout.write(m.modelListerToolchainScript())" > /app/model-lister-clis.sh

RUN pnpm prune --prod

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
# BENTO_ENVIRONMENT is set per deployment (infra/fly/*.toml), not here:
# an image that claimed production labelled development that way too.

# The server makes the git worktrees agents work in, and it makes them
# itself rather than inside the sandbox, so git has to exist here. The
# slim image has none, and without it provisioning fails with a bare
# "spawn git ENOENT" before any sandbox is started.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /app ./

# A hosted server lists each harness's models by asking its CLI, as a
# local one does, so the pickers offer what a run can actually use
# rather than a catalog that trails releases. Its runs happen in
# sandboxes, and starting one to read a list would cost a machine, so
# the image carries the four CLIs that can list (Claude Code, Codex,
# opencode, pi), installed by the same script and installers a sandbox
# uses. Off unless MODEL_LISTER_CLIS=1 (the hosted deploy sets it):
# the whole-stack docker compose run is local mode on Docker, where the
# server never asks, and would carry about a gigabyte of CLIs for
# nothing. A CLI whose installer fails is left out rather than failing
# the build; the server then serves the catalog for it.
# GIT_CONFIG_SYSTEM keeps the script's sandbox git identity and
# safe.directory out of this image's /etc/gitconfig, since the server
# makes worktrees with git itself. pi is an npm package the script
# installs with a private Node; this image's own Node 22 passes that
# Node's version check, so it is lent instead of downloading another
# 200 MB copy.
ARG MODEL_LISTER_CLIS
RUN set -eu; \
    if [ "${MODEL_LISTER_CLIS:-}" = "1" ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends curl tar unzip xz-utils bash; \
      mkdir -p /opt/bento; ln -s /usr/local /opt/bento/node; \
      GIT_CONFIG_SYSTEM=/tmp/bento-discard.gitconfig sh /app/model-lister-clis.sh; \
      rm -rf /var/lib/apt/lists/* /tmp/bento-*; \
    fi; \
    rm -f /app/model-lister-clis.sh
EXPOSE 8080
# Migrations run at boot, guarded by an advisory lock so concurrent
# machines cannot race the same DDL.
CMD ["sh", "-c", "node packages/db/dist/migrate.js && node apps/server/dist/index.js"]
