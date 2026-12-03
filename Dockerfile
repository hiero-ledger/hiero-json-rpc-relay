# syntax=docker/dockerfile:1

# ── Build ─────────────────────────────────────────────────────────────────────
# Use bookworm-slim (glibc) for the build stage to avoid QEMU/musl crashes
# when cross-compiling for linux/arm64 on amd64 CI runners.
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

WORKDIR /home/node/app

COPY package.json package-lock.json ./

# Install dependencies using npm ci for deterministic builds.
# --ignore-scripts blocks third-party lifecycle hooks (preinstall/postinstall),
# --omit=dev/optional/--production flags are intentionally skipped here 
# as production pruning is handled by the build-standalone script.
RUN npm ci --ignore-scripts

# Copy source code and configurations for compilation.
COPY tsconfig.json ./
COPY src/ src/
COPY scripts/ scripts/

# Copy OpenRPC document for runtime access by /openrpc endpoint.
COPY docs/openrpc.json docs/

# Compile the single package.
RUN npm run build

# Stores npm_package_version required by ConfigService.
RUN node -p "'npm_package_version=' + require('./package.json').version" > .env.release

# Post-build automatically trace using @vercel/nft to generate
# the most minimal standalone build with only required files at run time.
RUN node scripts/build-standalone.js

# ── Runtime ───────────────────────────────────────────────────────────────────
# Base image: node:24-alpine3.24 for a secure, minimal footprint and fast downloads.
FROM node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS runtime

# Standard security headers and runtime-only variables.
ENV NODE_ENV=production
ENV HEALTHCHECK_PORT=7546

WORKDIR /home/node/app

# Remove unnecessary Node.js toolchains from the final runtime image.
RUN rm -rf \
    /usr/local/lib/node_modules \
    /usr/local/bin/npm          \
    /usr/local/bin/npx          \
    /usr/local/bin/corepack     \
    /usr/local/bin/yarn         \
    /usr/local/bin/yarnpkg

# Copy the dynamically minimal traced standalone bundle & the .env.release file from the build stage.
COPY --from=build --chown=node:node /home/node/app/.standalone   ./
COPY --from=build --chown=node:node /home/node/app/.env.release ./.env.release

# expose ports for the relay and WebSocket server.
EXPOSE 7546
EXPOSE 8546
EXPOSE 8547

# Drop root privileges by switching to the node user for security in containerized applications.
USER node

# Configure a health check to monitor the container's health status.
HEALTHCHECK --interval=10s --retries=3 --start-period=25s --timeout=2s \
    CMD wget -q -O- http://localhost:${HEALTHCHECK_PORT}/health/liveness || exit 1

# Execute Node.js as PID 1 to ensure proper signal handling (SIGTERM, SIGINT).
# Explicitly loads .env.release at startup.
ENTRYPOINT ["node", "--env-file=/home/node/app/.env.release"]
CMD ["dist/index.js"]
