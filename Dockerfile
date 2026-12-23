# syntax=docker/dockerfile:1
#
# Dua target:
#   runtime       Node + ffmpeg + yt-dlp. Semua fitur jalan.  (~330 MB)
#   runtime-slim  Node saja. Tanpa stiker, tanpa split video, tanpa .dl. (~200 MB)
#
# Semua path lewat variabel lingkungan, jadi volume bisa dipasang di mana saja.

FROM node:22-alpine AS deps
WORKDIR /app
# Alat bangun untuk better-sqlite3 dan sharp di musl. Tidak ikut ke image akhir.
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ── Target penuh ────────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    WA_DATA_DIR=/data \
    WA_AUTH_DIR=/auth \
    WA_MEDIA_TMP=/tmp/wa-media \
    TMPDIR=/tmp
WORKDIR /app
RUN apk add --no-cache ffmpeg yt-dlp tzdata
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node . .
# chown -R pada /app menyalin seluruh pohon dan menambah ~120 MB. Cukup dua
# direktori data yang memang ditulis proses.
RUN mkdir -p /data /auth && chown node:node /data /auth
USER node
VOLUME ["/data", "/auth"]
HEALTHCHECK --interval=60s --timeout=10s --start-period=120s --retries=3 \
    CMD node index.js --self-test >/dev/null || exit 1
CMD ["node", "index.js"]

# ── Target ringan ───────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime-slim
ENV NODE_ENV=production \
    WA_DATA_DIR=/data \
    WA_AUTH_DIR=/auth \
    WA_MEDIA_TMP=/tmp/wa-media \
    TMPDIR=/tmp
WORKDIR /app
RUN apk add --no-cache tzdata
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node . .
# chown -R pada /app menyalin seluruh pohon dan menambah ~120 MB. Cukup dua
# direktori data yang memang ditulis proses.
RUN mkdir -p /data /auth && chown node:node /data /auth
USER node
VOLUME ["/data", "/auth"]
HEALTHCHECK --interval=60s --timeout=10s --start-period=120s --retries=3 \
    CMD node index.js --self-test >/dev/null || exit 1
CMD ["node", "index.js"]
