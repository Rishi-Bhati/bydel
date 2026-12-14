# syntax=docker/dockerfile:1

# Stage 1: bundle the TypeScript runtime into a standalone Node ESM file.
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
COPY platform/node ./platform/node
COPY embed ./embed

RUN npm run build:node

# Stage 2: minimal runtime image with built-in node:sqlite (no native addons, no node_modules).
FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    BYDEL_DB_PATH=/data/bydel.sqlite \
    BYDEL_MIGRATIONS_DIR=/app/migrations \
    BYDEL_PUBLIC_DIR=/app/public \
    ENVIRONMENT=production \
    MAIL_MODE=outbox

RUN mkdir -p /data && chown -R node:node /data /app

COPY --from=builder --chown=node:node /app/dist-node/server.mjs ./dist-node/server.mjs
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node public ./public

USER node

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist-node/server.mjs"]
