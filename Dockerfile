# syntax=docker/dockerfile:1
ARG BUN_IMAGE=oven/bun:1.5
ARG BUN_SLIM_IMAGE=oven/bun:1.5-slim

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
# bunfig.toml too, so the image installs as every checkout does: its hoisting is what puts meo-canvas's
# platform addon where the build's trace looks for it
COPY package.json bun.lock bunfig.toml ./
# The examples workspaces too: the build runs the home page's demo in examples/4.1
COPY --parents examples/*/package.json ./
RUN bun install --frozen-lockfile

FROM ${BUN_IMAGE} AS builder
WORKDIR /app
# meo-canvas reads /etc/fonts/fonts.conf at startup, even though it registers its fonts by path.
RUN apt-get update && apt-get install -y --no-install-recommends fontconfig-config && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
# Each workspace's node_modules links into the store above
COPY --from=deps /app/examples ./examples
COPY . .
# Read at build, so the site is indexable only when the build that publishes it says so
ARG SITE_INDEXABLE=false
ENV NEXT_TELEMETRY_DISABLED=1 SITE_INDEXABLE=${SITE_INDEXABLE}
RUN bun run build

# What the e2e suite compares the image's responses with: `--target e2e-files --output .` writes it into a checkout
FROM scratch AS e2e-files
COPY --from=builder /app/.search /.search
COPY --from=builder /app/.playground /.playground
COPY --from=builder /app/.api-routes.json /
COPY --from=builder /app/.next/static /.next/static
COPY --from=builder /app/public /public

# The server and the proxy as executables, compiled at /app because they find their pages only where they were compiled
FROM ${BUN_SLIM_IMAGE} AS executables
WORKDIR /app
# Without the prerendered pages: gigabytes the compiler has no use for
COPY --from=builder --exclude=**/*.html --exclude=**/*.rsc --exclude=**/*.meta --exclude=**/*.segments /app/.next/standalone ./
COPY --from=builder /app/scripts/csp-hash-proxy.mjs /app/scripts/csp-proxy-server.mjs /app/scripts/csp-hash.mjs /app/scripts/process-tree.mjs ./
COPY --from=builder /app/scripts/compile-standalone.ts /tmp/
RUN bun /tmp/compile-standalone.ts

FROM ${BUN_SLIM_IMAGE} AS runner
WORKDIR /app

# The Vulkan loader and what NVIDIA's driver links against: its Vulkan ICD is libGLX_nvidia, which
# needs the X, glvnd and EGL libraries, and the container toolkit mounts only the driver. Without a
# GPU, meo-canvas falls back to its CPU path. fontconfig-config is for its config file, as above.
RUN apt-get update && apt-get install -y --no-install-recommends \
    fontconfig-config \
    libegl1 \
    libglvnd0 \
    libvulkan1 \
    libx11-6 \
    libxext6 \
 && rm -rf /var/lib/apt/lists/*

ARG BUILD_VERSION=dev
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    BUILD_VERSION=${BUILD_VERSION} \
    PORT=3000 \
    UPSTREAM_PORT=3001 \
    CSP_PROXY_CHILD=./docs-server

COPY --from=builder --chown=bun:bun --exclude=**/*.js --exclude=node_modules /app/.next/standalone ./
COPY --from=executables --chown=bun:bun /app ./
COPY --from=builder --chown=bun:bun /app/.next/static ./.next/static
COPY --from=builder --chown=bun:bun /app/public ./public

USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# The proxy is PID 1 and supervises Next on UPSTREAM_PORT, bound to loopback.
CMD ["./docs-proxy"]
