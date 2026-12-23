# Menjalankan dengan Docker

Image ini membungkus Node, dependensi, ffmpeg, dan yt-dlp. Tidak ada path
pemilik mesin di dalamnya. Semua path diatur lewat variabel lingkungan.

## Ukuran

Diukur dengan `docker images` pada build 23 Desember 2026:

- `runtime` **547 MB**. Semua fitur jalan: stiker, potong video, unduh.
- `runtime-slim` **318 MB**. Tanpa ffmpeg dan yt-dlp. Stiker, potong video,
  dan `.dl` mati. Sisanya jalan.

Rincian `runtime`: basis alpine 12 MB, paket apk 106 MB (node, python3,
ffmpeg, yt-dlp, tzdata), `node_modules` 112 MB, sisanya kode dan lapisan
image.

Catatan jujur: 547 MB bukan image kecil. Batas bawahnya ditentukan ffmpeg.
Pasang `runtime-slim` kalau mesin target sempit dan fitur media tidak dipakai.

## Mulai

```bash
cp .env.example .env      # isi ROUTER_API_KEY
mkdir -p data auth-state
docker compose up -d --build
docker compose logs -f bot
```

## Login WhatsApp

Bot mencetak **kode pairing**, bukan QR, bila tidak ada sesi tersimpan:

```bash
docker compose logs -f bot | grep -A4 "PAIRING CODE"
```

Masukkan kode 8 huruf itu di WhatsApp: Perangkat tertaut → Tautkan dengan
nomor telepon. Kode berlaku sekitar 60 detik. Kalau lewat, tunggu kode
berikutnya di log.

Sesi tersimpan di volume `auth-state`. Setelah berhasil, container berikutnya
langsung tersambung tanpa kode.

## Volume dan izin

- `./data` — basis data pesan, antrian Drive, media.
- `./auth-state` — sesi WhatsApp, berkas mode 600.

Container harus berjalan dengan uid yang sama seperti pemilik dua folder itu.
Kalau tidak, SQLite berhenti dengan `SQLITE_READONLY_DIRECTORY`. Isi di `.env`:

```
WA_UID=1002
WA_GID=1003
```

Nilai itu hasil `id -u` dan `id -g` di host. Compose memakai keduanya pada
baris `user:`. Uji cepat:

```bash
docker compose run --rm bot node index.js --self-test
```

Kalau `--self-test` mencetak `"ok":true`, izin sudah benar.

Di dalam image, `HOME` diarahkan ke `/data` supaya direktori cache tidak
jatuh ke akar yang tidak bisa ditulis. `src/paths.js` juga menolak `HOME="/"`
sebagai nilai sah.

## Satu sesi, satu nomor

Jangan jalankan container dan pm2 dengan `auth-state` yang sama pada waktu
bersamaan. Sesi lama akan terputus, sesi baru menunggu kode pairing.

## Mode jaringan

Compose memakai `network_mode: host`. Alasannya, router model biasanya
mendengarkan di `127.0.0.1:20128` mesin induk. Di mode bridge, alamat itu
tidak terjangkau.

Kalau router berada di mesin lain, hapus `network_mode: host` dan isi:

```
ROUTER_ENDPOINT=http://192.0.2.10:20128/v1/chat/completions
```

## Perintah berguna

```bash
docker compose ps                                    # status dan health
docker compose exec bot node index.js --self-test     # periksa path dan DB
docker compose exec bot node tests/run.js --murni     # uji cepat di image
docker compose restart bot
docker compose down
```

## Memindahkan pemasangan ke mesin lain

1. Salin repo.
2. Salin `data/` dan `auth-state/` dari mesin lama.
3. `cp .env.example .env`, isi `ROUTER_API_KEY`.
4. `docker compose up -d --build`.

Tidak ada langkah pasang Node, ffmpeg, atau python.

## Batasan

- `network_mode: host` hanya untuk Linux. Docker Desktop versi baru mendukung
  mode ini, versi lama tidak.
- Hermes CLI, kredensial Google, dan memori agen tidak ikut ke image. Fitur
  yang membutuhkannya mati dengan rapi dan dicatat di log. `--self-test`
  mencantumkan namanya di `missingOptional`.
- Image `runtime` memakai ffmpeg 6.1.2 dan yt-dlp 2025.03.31 dari apk alpine.
  Versi ini lebih tua dari rilis terbaru. Cukup untuk stiker dan unduhan
  umum. Perbarui dengan `apk add -u yt-dlp` di Dockerfile bila situs target
  menolak versi lama.

## Kesehatan dan pemulihan otomatis

Healthcheck menjalankan `--self-test` tiap 60 detik. Ini memeriksa path, DB,
dan modul tanpa membuka socket WhatsApp.

Penting: Docker **tidak** me-restart container yang statusnya unhealthy.
Kebijakan `restart: unless-stopped` hanya berlaku saat proses keluar. Untuk
menutup celah itu, ada skrip penjaga:

```bash
sudo WA_CONTAINER=wa-bridge bash scripts/docker-watchdog.sh
```

Skrip menjalankan ulang container yang unhealthy dan membiarkan yang sehat.
Akses socket Docker wajib. Tanpa akses, skrip keluar dengan kode 2 dan pesan
jelas, bukan diam.

Timer systemd opsional:

```ini
[Unit]
Description=Penjaga container wa-bridge

[Service]
Type=oneshot
Environment=WA_CONTAINER=wa-bridge
ExecStart=/usr/bin/bash /opt/graveyard-whatsapp-bot/scripts/docker-watchdog.sh

[Install]
WantedBy=multi-user.target
```

Pasang timer `OnUnitActiveSec=5min` bila ingin berjalan berkala.

## macOS dan Windows

Docker Desktop tidak mendukung `network_mode: host`. Pakai berkas kedua:

```bash
docker compose -f docker-compose.desktop.yml up -d --build
```

Berkas itu memakai jaringan bridge dan `host.docker.internal`. Syaratnya,
router model harus mendengarkan di alamat yang terlihat dari container. Router
yang hanya mengikat `127.0.0.1` tidak terjangkau. Ubah bind router ke
`0.0.0.0`, atau isi `ROUTER_ENDPOINT` dengan alamat LAN.

Berkas ini belum diuji di macOS atau Windows. Langkah lengkap: [DOCKER-DESKTOP.md](DOCKER-DESKTOP.md).

## Fitur Hermes dan Google di dalam container

Image sengaja tidak memuat Hermes CLI dan kredensial Google. Dua fitur itu mati
rapi, dan `--self-test` mencantumkannya di `missingOptional`.

Kalau fitur itu perlu hidup di dalam container, pasang alatnya di host lalu
tambahkan mount dan variabel. Contoh untuk compose:

```yaml
    volumes:
      - ./data:/data
      - ./auth-state:/auth
      - /home/agentuser/.hermes:/hermes:ro
      - /home/agentuser/.hermes/hermes-agent/venv:/hermes-venv:ro
    environment:
      HERMES_HOME: /hermes
      WA_HERMES_BIN: /hermes-venv/bin/hermes
      WA_GAPI_SCRIPT: /hermes/skills/productivity/google-workspace/scripts/google_api.py
```

Kredensial Google tetap di host dan dibaca dari `HERMES_HOME`. Berkas bertanda
rahasia harus mode 600 dan terbaca uid container.

Cek hasilnya:

```bash
docker compose exec bot node index.js --self-test
```

`missingOptional` harus kosong.

## Ringkasan skor kelayakan (23 Des 2026)

- Docker Linux x86_64: **9/10**. Build, `--self-test`, uji murni 13/13,
  uji penuh, ffmpeg nyata, kode pairing, SIGTERM rapi, healthcheck, penjaga
  unhealthy, uid host — semua dijalankan nyata.
- Docker arm64: **9/10** untuk build dan pemeriksaan mandiri, teruji di CI
  lewat emulasi. Fitur media belum diuji di arm64.
- Docker macOS/Windows: **5/10**. Compose Desktop tersedia. Belum diuji.
- Linux tanpa Docker: **8/10**. `scripts/install.sh` diuji di alpine bersih
  dalam container; berjalan dan mencetak langkah berikutnya. Salah satu
  peringatan yang muncul: ffmpeg dan yt-dlp tidak ada, dan itu benar diuji
  terhadap lingkungan bersih.
