# syntax=docker/dockerfile:1
#
# Multi-arch image (linux/amd64 + linux/arm64) on Node 26 LTS. Published to ghcr.io by
# .github/workflows/image.yml and used both by docker-compose and the Home Assistant add-on.

# --- Production dependencies for the target arch (better-sqlite3 is a native module) ---
FROM node:26-slim AS deps
WORKDIR /app
# Toolchain only as a fallback if no prebuilt better-sqlite3 binary exists for this platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@11
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# --- Runtime ---
FROM node:26-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 HOST=0.0.0.0
COPY --from=deps /app/node_modules ./node_modules
COPY src ./src
COPY package.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Starts as root only to fix /data ownership, then drops to the `node` user (see docker-entrypoint.sh).
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
# Node runs the TypeScript sources directly (native type stripping); there is no build step.
CMD ["node", "src/main.ts"]
