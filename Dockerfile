# syntax=docker/dockerfile:1
#
# Target:
#   runtime       Node + python3 + ffmpeg + yt-dlp. Semua fitur jalan.
#   runtime-slim  Node + python3 saja. Tanpa stiker, split video, dan .dl.
#
# Bahan dipilih seringan mungkin: basis alpine dan Node dari paket apk.
# Image node resmi 240 MB sebelum satu baris kode pun masuk.
#
# Semua path lewat variabel lingkungan, jadi volume bisa dipasang di mana saja.

ARG ALPINE=3.21
# UID dan GID pengguna di dalam image. Samakan dengan pemilik volume di host
# bila berbeda dari 1000: docker build --build-arg UID=$(id -u) --build-arg GID=$(id -g)
ARG UID=1000
ARG GID=1000

# ── Dependensi Node ─────────────────────────────────────────────────────────
FROM alpine:${ALPINE} AS deps
RUN apk add --no-cache nodejs npm python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ── Target penuh ────────────────────────────────────────────────────────────
FROM alpine:${ALPINE} AS runtime
# ARG sebelum FROM tidak terbaca di dalam stage. Ulangi di sini.
ARG UID=1000
ARG GID=1000
ENV NODE_ENV=production \
    HOME=/data \
    WA_DATA_DIR=/data \
    WA_AUTH_DIR=/auth \
    WA_MEDIA_TMP=/tmp/wa-media \
    TMPDIR=/tmp
WORKDIR /app
# Pengguna dibuat lebih dulu supaya COPY bisa memakai --chown. Chown setelah
# salin akan menyalin seluruh pohon dan menambah ~120 MB per image.
RUN apk add --no-cache nodejs python3 ffmpeg yt-dlp tzdata \
 && addgroup -g ${GID} bot \
 && adduser -D -u ${UID} -G bot bot \
 && mkdir -p /data /auth \
 && chown bot /data /auth
COPY --from=deps --chown=bot:bot /app/node_modules ./node_modules
COPY --chown=bot:bot . .
USER bot
VOLUME ["/data", "/auth"]
HEALTHCHECK --interval=60s --timeout=10s --start-period=120s --retries=3 \
    CMD node index.js --self-test >/dev/null || exit 1
CMD ["node", "index.js"]

# ── Target ringan ───────────────────────────────────────────────────────────
FROM alpine:${ALPINE} AS runtime-slim
ARG UID=1000
ARG GID=1000
ENV NODE_ENV=production \
    HOME=/data \
    WA_DATA_DIR=/data \
    WA_AUTH_DIR=/auth \
    WA_MEDIA_TMP=/tmp/wa-media \
    TMPDIR=/tmp
WORKDIR /app
RUN apk add --no-cache nodejs python3 tzdata \
 && addgroup -g ${GID} bot \
 && adduser -D -u ${UID} -G bot bot \
 && mkdir -p /data /auth \
 && chown bot /data /auth
COPY --from=deps --chown=bot:bot /app/node_modules ./node_modules
COPY --chown=bot:bot . .
USER bot
VOLUME ["/data", "/auth"]
HEALTHCHECK --interval=60s --timeout=10s --start-period=120s --retries=3 \
    CMD node index.js --self-test >/dev/null || exit 1
CMD ["node", "index.js"]
