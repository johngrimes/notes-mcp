# syntax=docker/dockerfile:1

# notes-mcp runs on Bun (`bun run src/server.ts`; Bun executes TypeScript
# natively) and shells out to `ob` (obsidian-headless), which runs on Node.
# The runtime is therefore Debian Node 22 with the Bun binary added.
#
# The image contains no obsidian-headless code: the package has no licence,
# so it is not redistributed. The Helm chart's init container installs the
# pinned version from npm into the data volume at pod start.

# The Bun binary, copied into the Node images below.
FROM oven/bun:1.3.14 AS bun

# Stage 1: production dependencies only.
FROM node:22-bookworm-slim AS deps

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Stage 2: runtime.
FROM node:22-bookworm-slim AS runtime

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock ./
COPY src ./src
# SQL migrations are read from disk at startup (src/db/migrate.ts resolves
# them relative to src/).
COPY migrations ./migrations
# Gambol design system assets served by the pages.
COPY public ./public
# Apache 2.0 section 4: redistributions carry the licence.
COPY LICENSE ./

# The server listens on NOTES_MCP_PORT (default 3000).
EXPOSE 3000

# The node image's non-root user (UID 1000).
USER node

CMD ["bun", "run", "src/server.ts"]
