# syntax=docker/dockerfile:1.6
#
# Multi-stage build for the Ring Camera Fleet dashboard.
# Works out of the box on:
#   - Mac mini (Intel  → linux/amd64)
#   - Mac mini (Apple Silicon → linux/arm64)
#   - Raspberry Pi 4 (64-bit Pi OS → linux/arm64; 32-bit → linux/arm/v7)
#   - Synology DSM (typically linux/amd64 or linux/arm64)
#
# Build is done on the host's native architecture by default.
# better-sqlite3 has prebuilt binaries for most platforms; if not, the
# builder stage compiles it (python3 + g++ + make are present).

# -------- Stage 1: dependencies ---------------------------------------
FROM node:20-alpine AS builder
WORKDIR /app

# Toolchain for any native module that needs to compile (better-sqlite3, etc.)
RUN apk add --no-cache python3 make g++ git

COPY package.json package-lock.json* ./
# Use ci when a lockfile is present, fall back to install otherwise.
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev --no-audit --no-fund ; \
    else \
      npm install --omit=dev --no-audit --no-fund ; \
    fi

# -------- Stage 2: runtime --------------------------------------------
FROM node:20-alpine AS runtime
WORKDIR /app

# tini = small init so SIGTERM reaches Node cleanly (graceful shutdown, no zombies)
# wget = used by the compose healthcheck (busybox wget is sufficient)
RUN apk add --no-cache tini wget

COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY server  ./server
COPY scripts ./scripts
COPY public  ./public

# Pre-create the data dir so the (unprivileged) node user owns it.
# When the host mounts ./data into here, the bind mount inherits ownership.
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV PORT=3030
EXPOSE 3030

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
