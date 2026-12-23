#!/usr/bin/env bash
# Pasang bot di Linux biasa, tanpa Docker dan tanpa agen.
#
# Pakai: bash scripts/install.sh
#
# Skrip ini tidak menyentuh berkas rahasia. Ia hanya memeriksa alat,
# memasang dependensi Node, dan menjalankan pemeriksaan mandiri.
set -euo pipefail

say() { printf '%s\n' "$*"; }
die() { printf 'GAGAL: %s\n' "$*" >&2; exit 1; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
say "repo: $REPO"

# ── Node ────────────────────────────────────────────────────────────────────
cara_pasang_node() {
  cat >&2 <<'TUTUP'
Cara memasang Node 20 atau 22:

  Debian/Ubuntu (Node bawaan repo sering 18):
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs

  Fedora:
    sudo dnf module install nodejs:22

  Arch:
    sudo pacman -S nodejs npm

  Tanpa hak root (nvm):
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    . "$HOME/.nvm/nvm.sh" && nvm install 22

Setelah itu ulangi: bash scripts/install.sh
TUTUP
}

if ! command -v node >/dev/null 2>&1; then
  echo "GAGAL: node tidak ada." >&2
  cara_pasang_node
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "GAGAL: Node $NODE_MAJOR terlalu tua. Butuh Node 20 atau lebih baru." >&2
  cara_pasang_node
  exit 1
fi
say "ok: node $(node -v)"

# ── Dependensi Node ─────────────────────────────────────────────────────────
if [ -d node_modules ] && [ -f node_modules/.package-lock.json ]; then
  say "ok: node_modules sudah ada"
else
  command -v npm >/dev/null 2>&1 || die "npm tidak ada. Pasang bersama Node."

  # better-sqlite3 dan sharp adalah modul native. Tanpa prebuild, npm memanggil
  # node-gyp, dan node-gyp butuh make, g++, dan python3.
  kurang=""
  command -v make >/dev/null 2>&1 || kurang="$kurang make"
  command -v g++  >/dev/null 2>&1 || command -v cc >/dev/null 2>&1 || kurang="$kurang g++"
  command -v python3 >/dev/null 2>&1 || kurang="$kurang python3"
  if [ -n "$kurang" ]; then
    echo "GAGAL: alat build tidak lengkap:$kurang" >&2
    cat >&2 <<'TUTUP'
Modul native (better-sqlite3, sharp) perlu dikompilasi bila prebuild tidak ada.

  Debian/Ubuntu:  sudo apt-get install -y build-essential python3
  Fedora:         sudo dnf groupinstall -y "Development Tools" && sudo dnf install -y python3
  Arch:           sudo pacman -S --needed base-devel python
  Alpine:         apk add --no-cache build-base python3

Setelah itu ulangi: bash scripts/install.sh
TUTUP
    exit 1
  fi
  say "pasang dependensi (npm ci)…"
  npm ci --omit=dev --no-audit --no-fund
fi

# ── Alat opsional ───────────────────────────────────────────────────────────
missing=""
for tool in python3 ffmpeg ffprobe yt-dlp; do
  if command -v "$tool" >/dev/null 2>&1; then
    say "ok: $tool"
  else
    say "peringatan: $tool tidak ada. Fitur yang memakainya akan mati."
    missing="$missing $tool"
  fi
done

# ── Pemeriksaan mandiri ─────────────────────────────────────────────────────
say "jalankan pemeriksaan mandiri…"
node index.js --self-test >/dev/null || die "pemeriksaan mandiri gagal. Jalankan 'node index.js --self-test' untuk melihat sebabnya."
say "ok: pemeriksaan mandiri lolos"

# ── Langkah berikutnya ──────────────────────────────────────────────────────
cat <<'TUTUP'

Langkah berikutnya:
1. Isi kredensial.
     cp .env.example .env
     lalu isi ROUTER_API_KEY
2. Nyalakan.
     npm start
3. Sambungkan WhatsApp.
     Kode pairing tercetak di log. Masukkan lewat
     WhatsApp → Perangkat tertaut → Tautkan dengan nomor telepon.

Satu nomor hanya boleh punya satu sesi. Hentikan proses lama sebelum
menjalankan yang baru, termasuk container yang memakai auth-state sama.
TUTUP

if [ -n "$missing" ]; then
  say ""
  say "Alat yang belum ada:$missing"
  say "Pasang dengan paket distro, misalnya: apt install ffmpeg python3 && pip install yt-dlp"
fi
