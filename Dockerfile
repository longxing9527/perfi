# syntax=docker/dockerfile:1
# Perfi 服务器镜像：Node 24 单体服务 + 内置 node:sqlite，静态前端由同一服务托管。

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY server ./server
COPY web ./web
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PERFI_HOST=0.0.0.0 \
    PERFI_PORT=8787 \
    PERFI_DATA_DIR=/data \
    PERFI_WEB_DIR=/app/web/dist
WORKDIR /app
# ffmpeg 用于 M4A/WebM/浏览器麦克风录音等非 WAV 音频解码（WAV/MP3 本身可不依赖 ffmpeg）。
# ca-certificates 用于访问 HTTPS 的模型 API / Webhook / SMTP。
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
COPY README.md THIRD-PARTY-LICENSES.md ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/setup/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/dist/main.js"]
