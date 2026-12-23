# Menjalankan dengan Docker

Image ini membungkus Node, dependensi, ffmpeg, dan yt-dlp. Tidak ada path
pemilik mesin di dalamnya. Semua path diatur lewat variabel lingkungan.

## Ukuran

- `runtime` sekitar 330 MB. Semua fitur jalan: stiker, potong video, unduh.
- `runtime-slim` sekitar 200 MB. Tanpa ffmpeg dan yt-dlp. Stiker dan unduhan
  mati, sisanya jalan.

Nilai itu perkiraan. Ukuran sebenarnya dicetak oleh `docker images` setelah
build.

## Mulai

```bash
cp .env.example .env      # isi ROUTER_API_KEY
mkdir -p data auth-state
docker compose up -d --build
docker compose logs -f
```

Login WhatsApp: lihat kode QR di log.

```bash
docker compose logs -f bot | grep -A40 "QR"
```

## Volume

- `./data` — basis data pesan, antrian Drive, media.
- `./auth-state` — sesi WhatsApp.

Keduanya milik host. Menghapus container tidak menghapus data. Mencadangkan
cukup dengan menyalin dua folder itu.

Satu nomor WhatsApp hanya boleh punya satu sesi aktif. Jangan jalankan
container dan pm2 dengan `auth-state` yang sama pada waktu bersamaan. Sesi
lama akan terputus.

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
docker compose ps                      # status dan health
docker compose exec bot node index.js --self-test   # periksa path dan DB
docker compose exec bot node tests/run.js --murni   # uji cepat di dalam image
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
  yang membutuhkannya mati dengan rapi dan dicatat di log.
- Pairing tetap butuh terminal untuk membaca QR.
