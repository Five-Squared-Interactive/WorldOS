# The WorldOS process host, containerised to serve every MyWorld on the box
# from one process (`worldos serve --worlds /worlds`).
#
# Built from the REPOSITORY ROOT (the compose file and CI say so), because
# the package depends on a workspace sibling (@fivesqd/veml-parse) that a
# package-folder context could not see. `pnpm deploy` writes a self-contained
# copy of the package with its workspace dependencies resolved to real
# folders, which is what the slim image carries: dist/, the runtime deps, and
# nothing else.

# ---- build ----------------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/veml-parse/ ./packages/veml-parse/
COPY packages/worldsync/ ./packages/worldsync/
COPY packages/worldos/ ./packages/worldos/
# Only the three packages: the lockfile knows every importer, and pnpm installs
# the ones that are here.
RUN pnpm install --frozen-lockfile --filter @fivesqd/veml-parse --filter @fivesqd/worldsync --filter @fivesqd/worldos
RUN pnpm --filter @fivesqd/veml-parse build && pnpm --filter @fivesqd/worldsync build && pnpm --filter @fivesqd/worldos build
RUN pnpm --filter @fivesqd/worldos deploy --prod /out

# ---- runtime --------------------------------------------------------------
FROM node:22-alpine
WORKDIR /app
USER node
COPY --from=build --chown=node:node /out ./

# Every world's directory lives under here. ALWAYS mount a volume: without
# one the placements live in the container's writable layer and vanish with
# it. The publish service writes new worlds into the same volume.
VOLUME ["/worlds"]
EXPOSE 8792
# Healthy means ready, not merely alive: /readyz is 503 while the worlds root
# cannot be read, while a world is stuck opening, and while the process is
# stopping. The port is the CMD's; a command that changes it changes this too.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8792/readyz || exit 1
# SIGTERM starts the graceful stop, bounded at 10 s by default
# (--shutdown-timeout-ms); give the container longer than that to stop.
STOPSIGNAL SIGTERM
CMD ["node", "bin/worldos.mjs", "serve", "--worlds", "/worlds", "--host", "0.0.0.0", "--port", "8792"]
