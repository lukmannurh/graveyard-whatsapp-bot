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
