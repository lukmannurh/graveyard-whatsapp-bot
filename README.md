# WhatsApp Bot (Graveyard BOT)

Bot WhatsApp pribadi untuk satu nomor. Node.js 22, Baileys 7, SQLite. Berjalan
sebagai layanan pm2 di VPS, atau sebagai container Docker. Hermes Agent menjadi
mesin jawab untuk fitur AI.

Repo: https://github.com/lukmannurh/graveyard-whatsapp-bot
Riwayat bot lama disimpan sebagai tag `arsip-bot-2025`, bukan branch.

## Fitur

Perintah publik, siapa saja di grup boleh pakai:

- `.menu` / `.help` — daftar perintah.
- `.dl <link>` — unduh TikTok, Instagram Reels, Facebook, YouTube, X. Hasil ke DM.
- `.split` — potong video jadi bagian 90 detik. Bisa `.split 30` atau `.split 90 <link>`.
- `.s` / `.sticker` — foto atau video jadi stiker. Video dipotong 10 detik dan
  dikompres. `-pad` untuk bingkai utuh, `-noaudio` untuk stiker diam.
- Voice note ke `.s` — audio ditempel ke stiker.

Khusus master: jawaban AI di grup (anggota lain tidak memicu AI), dan
`.status` / `.health`.

Latar: antrean 4 jawaban bersamaan, dedupe pertanyaan 60 detik, validasi tautan
mati (404, 410, DNS gagal), baca PDF dan DOCX sampai 8.000 karakter, riwayat
pesan di SQLite dengan indeks pencarian, cache gambar dan video, balasan panjang
dipotong di batas baris tanpa memutus tautan.

## Di mana bot bisa jalan

Dua jalur terbukti: Linux dengan Node langsung, dan Docker di Linux x86_64.

**1. VPS Linux, Node langsung — dipakai sekarang.** Terbukti, 24 jam. Ubuntu
24.04, 2 vCPU, RAM 7,6 GB, dijaga pm2; mesin reboot, bot naik lagi.

**2. Docker — jalur pindah mesin.** Terbukti di Linux x86_64. Dua target:
`runtime` 547 MB (dengan ffmpeg dan yt-dlp), `runtime-slim` 318 MB (tanpa itu).
Sudah dijalankan di dalam container: build, `--self-test`, uji murni 13/13,
encode ffmpeg nyata, kode pairing dari volume kosong, SIGTERM rapi, healthcheck,
`docker compose`, watchdog pemulihan, dan sesi WhatsApp asli. Build arm64 lolos
di CI lewat emulasi qemu.

**3. macOS dan Windows lewat Docker Desktop.** Konfigurasi tersedia, belum
dijalankan di macOS atau Windows sungguhan. Container tetap Linux; bedanya hanya
jaringan, jadi pakai `docker-compose.desktop.yml`. Langkah:
[docs/DOCKER-DESKTOP.md](docs/DOCKER-DESKTOP.md).

**4. Laptop Linux atau WSL, tanpa Docker.** Diuji di Ubuntu 24.04 bersih dan
Alpine 3.21 bersih, di dalam container: `install.sh` selesai, `--self-test`
`ok:true`, uji murni 13/13. Belum dicoba di laptop nyata. Cocok untuk uji coba;
untuk produksi, laptop tidur dan koneksi putus mematikan sesi WhatsApp.

**5. Windows asli tanpa WSL.** Tidak didukung. Kode memakai perintah shell gaya
Unix dan biner Linux. Pakai WSL atau Docker Desktop.

**6. Raspberry Pi.** Build arm64 lolos di CI, belum dijalankan di Pi sungguhan.
ffmpeg berat untuk CPU kecil; RAM 1 GB kemungkinan tidak cukup untuk video.

Butuh OpenClaw? Tidak. Mesin jawab AI adalah Hermes Agent lewat CLI `hermes`.

Tanpa Hermes, `.menu`, `.help`, `.dl`, `.split`, `.s`, stiker, dan unduhan tetap
jalan. Yang mati: jawaban AI, ringkasan tautan, pencarian web.

## Yang wajib ada

- Node.js 22 (Baileys 7 menuntut Node modern). Skrip pasang menerima Node 20.
- WhatsApp aktif untuk nomor bot. Kode pairing delapan huruf dicetak saat mulai.
- `ffmpeg` dan `ffprobe` untuk stiker video, kompresi, dan `.split`.
- Python 3.12 dengan `yt-dlp` (unduhan) dan `ddgs` (pencarian web).
- `pdftotext` dari `poppler-utils` untuk membaca PDF.
- `sharp` dan `better-sqlite3` lewat `npm ci`; keduanya modul native, jadi
  `build-essential` dan `python3` diperlukan bila prebuild tidak tersedia.

Opsional: Hermes Agent dan router model untuk fitur AI, pm2 atau systemd untuk
penjagaan proses, token worker Luke bila dipakai.

## Pasang

**Linux tanpa Docker.**

```bash
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot
bash scripts/install.sh      # cek alat, npm ci, uji mandiri
cp .env.example .env         # isi ROUTER_API_KEY
node index.js                # atau: pm2 start index.js --name wa-bridge
```

Skrip memeriksa dua hal sebelum memasang dependensi, dan mencetak perintah
perbaikan bila kurang:

- Node di bawah 20. Repo Ubuntu 24.04 masih mengirim Node 18.
- Alat build: `make`, `g++`, `python3`. Modul native (`better-sqlite3`, `sharp`)
  dikompilasi bila prebuild tidak tersedia.

**Docker.**

```bash
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot
cp .env.example .env         # isi ROUTER_API_KEY, WA_UID, WA_GID
docker compose up -d --build
docker compose logs -f bot | grep -A4 "PAIRING CODE"
```

Panduan: [docs/DOCKER.md](docs/DOCKER.md). macOS dan Windows:
[docs/DOCKER-DESKTOP.md](docs/DOCKER-DESKTOP.md).

Venv Python terpisah, jangan pakai python sistem:

```bash
python3 -m venv ~/web-tools-venv
~/web-tools-venv/bin/python3 -m pip install yt-dlp ddgs
```

Jaga proses: `pm2 start index.js --name wa-bridge && pm2 save && pm2 startup`.

## Jalan pertama

Bot mencetak kode pairing delapan huruf, bukan QR. Masukkan lewat WhatsApp →
Perangkat tertaut → Tautkan dengan nomor telepon. Kode berlaku sekitar 60 detik;
bila lewat, kode baru muncul di log. Hasil login disimpan di `auth-state/` dan
tidak diminta lagi kecuali sesi dicabut.

## Path dan variabel lingkungan

Tidak ada path pemilik mesin di dalam kode. Semua dihitung di `src/paths.js`
dan bisa diganti lewat env.

Bawaan: `WA_AUTH_DIR` = `<repo>/auth-state`, `WA_DATA_DIR` = `~/wa-data`,
`WA_DB_PATH` = `<WA_DATA_DIR>/messages.db`, `WA_MEDIA_TMP` = `/tmp/wa-media`,
`WA_VISION_DIR` = `<WA_DATA_DIR>/media`, `WA_SCRATCH_DIR` =
`<WA_DATA_DIR>/tmp_media`, `HERMES_HOME` = `~/.hermes`, `WA_YTDLP`,
`WA_HERMES_BIN`, `WA_GAPI_SCRIPT`, `WA_MEDIA_FOLDER_HELPER`, `FFMPEG_BIN`,
`FFPROBE_BIN`. Lain: `WA_HOME` (menolak `/`), `WA_VIEWONCE_DIR`, `WA_CMD_DIR`,
`WA_GDRIVE_STORE`, `WA_GDRIVE_QUEUE`, `WA_PY_WEB_TOOLS`, `WA_PY_GOOGLE`.

Saat mulai, `paths.assertReady()` memeriksa direktori basis data dan python web.
Bila gagal, proses berhenti dengan pesan jelas. Fitur opsional yang alatnya
tidak ada dicatat satu kali di log; bot tetap jalan.

Kunci rahasia dibaca dari `.env`: `ROUTER_API_KEY`, `ROUTER_MODEL`,
`WA_HERMES_MODEL`, `LUKE_WORKER1_TOKEN`, `LUKE_WORKER3_TOKEN`,
`STICKER_TMP_DIR`, `STICKER_VERSION`, `ARCHIVE_STICKER`, `WA_PAIRING_DISABLED`,
`LOG_LEVEL`, `WA_UID`, `WA_GID`.

Router: `ROUTER_ENDPOINT` bawaan `http://127.0.0.1:20128/v1/chat/completions`.
Router lain yang berbicara protokol OpenAI juga bisa.

## Uji

```bash
npm test                    # semua uji
npm run test:murni          # tanpa ffmpeg, sharp, python
node tests/run.js crop      # berkas yang namanya memuat "crop"
node index.js --self-test   # path, DB, modul; aman diulang
npm run lint                # ESLint
```

Hasil terakhir di mesin ini: suite penuh 24 lulus, 0 gagal, 24 berkas. Uji murni
13/13 di host dan di kedua image. Sebagian uji memanggil ffmpeg atau jaringan;
gagal di mesin tanpa ffmpeg bukan cacat kode.

CI GitHub punya empat job: sintaks dan lint dan uji murni, uji media, image
Docker x86_64, image Docker arm64 lewat emulasi (diulang sampai tiga kali karena
qemu kadang mati dengan SIGILL). Branch `main` dilindungi dua status check wajib.

## Keamanan

- `auth-state/` adalah kredensial sesi. Siapa pun yang memilikinya bisa memakai
  nomor ini. Jangan masuk repo, jangan dibagikan.
- `.env` berisi token. Jangan masuk repo.
- Satu nomor, satu socket. Dua proses dengan `auth-state/` sama akan saling
  memutus, termasuk pm2 dan container yang berjalan bersamaan.
- Repo publik. Jangan tambahkan nomor pribadi, token, atau tangkapan layar.

Rincian: [SECURITY.md](SECURITY.md).

## Struktur

```
index.js          titik masuk; pm2 dan systemd memanggil berkas ini
src/config.js     nilai lingkungan
src/paths.js      satu tempat penentuan path
src/logger.js     pino
src/db.js         skema SQLite dan prepared statement
src/prescan.js    pra-pencarian sebelum panggilan AI
src/reply.js      potong balasan, bahasa, ekstrak keluaran Hermes
src/handlers/     media.js, delete.js
src/python/       downloader.py, doc-text.py, web_tools.py
scripts/          pasang-*.py, install.sh, docker-watchdog.sh, gdrive
tests/            run.js dan test-*.cjs
docs/             ARCHITECTURE.md, DOCKER.md, DOCKER-DESKTOP.md
```

Aturan singkat: `index.js` tetap di akar karena pm2 dan unit systemd menunjuk ke
sana. Modul fitur di `src/`, skrip Python di `src/python/`, uji tidak di akar
dan tidak ikut produksi.

Alur satu pesan dan aturan lapisan: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Batasan yang belum diuji

- macOS dan Windows belum dijalankan sungguhan. Docker Desktop baru disiapkan.
- Raspberry Pi belum dicoba. Hanya build arm64 yang lolos di CI.
- Kiriman media nyata lewat WhatsApp setelah refactor handler belum diuji.
- Voice note masuk tidak dibaca sebagai perintah.
- Laptop Linux dan WSL belum dicoba di perangkat nyata.

## Catatan

- Bot tidak menjawab obrolan biasa di grup. Hanya perintah; AI khusus master.
- Hasil unduhan dan stiker dikirim lewat DM supaya grup tidak penuh.

## Lisensi

ISC.
