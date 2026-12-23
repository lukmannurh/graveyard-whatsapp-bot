#!/usr/bin/env bash
# Jalankan ulang container yang status healthcheck-nya unhealthy.
#
# Docker sendiri tidak pernah me-restart container yang unhealthy. Kebijakan
# restart: unless-stopped hanya bekerja saat proses keluar. Skrip ini menutup
# celah itu.
#
# Pakai: bash scripts/docker-watchdog.sh
# Variabel: WA_CONTAINER (bawaan wa-bridge)
# Butuh akses ke socket Docker. Kalau pengguna belum masuk grup docker dan
# sesi belum login ulang, jalankan dengan sudo. Skrip ini tidak menutupi
# kegagalan akses: kode keluar 2 dan pesan jelas.
set -euo pipefail

NAME="${WA_CONTAINER:-wa-bridge}"

if ! state="$(docker inspect --format '{{.State.Health.Status}}' "$NAME" 2>/dev/null)"; then
  echo "GALAT: container '$NAME' tidak terbaca. Cek nama, atau akses socket Docker." >&2
  exit 2
fi

case "$state" in
  unhealthy)
    echo "unhealthy: restart $NAME"
    docker restart "$NAME" >/dev/null
    ;;
  healthy|starting|"")
    ;;
esac
