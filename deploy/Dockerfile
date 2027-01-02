# syntax=docker/dockerfile:1
# Server image for Acme AI Studio. Build context is the repository root:
#   docker build -f deploy/Dockerfile -t acme-studio-server:0.2.0 .
FROM node:24-alpine AS build
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine AS runtime
# ffmpeg + ffprobe are required by the server render engine (timeline rough cut & audio mux);
# Noto CJK fonts are required for local Chinese character-dossier drawtext rendering.
RUN apk add --no-cache ffmpeg font-noto-cjk fontconfig
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    WORKER_ENABLED=1 \
    MEDIA_STORAGE_DIR=/data/media \
    SECRET_KEY_FILE=/data/master.key
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# dist/db/migrate.js resolves ../../migrations -> /app/migrations
COPY --chown=node:node server/migrations ./migrations
RUN mkdir -p /data/media && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8787/health/ready').then(r=>r.json()).then(j=>process.exit(j.checks&&j.checks.database==='ok'?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
