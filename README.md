# WhatsApp Bot (Graveyard BOT)

Bot WhatsApp pribadi untuk satu nomor. Node.js 22 dan Baileys 7. Berjalan
sebagai layanan pm2 di VPS, menyimpan riwayat pesan di SQLite, dan memakai
Hermes Agent sebagai mesin jawab.

Repo: https://github.com/lukmannurh/graveyard-whatsapp-bot

Riwayat bot versi lama disimpan sebagai tag `arsip-bot-2025`, bukan branch.
Branch terpisah tanpa riwayat bersama hanya memunculkan tombol compare yang tidak
berguna di GitHub.

## Fitur

Perintah publik. Siapa saja di grup boleh pakai:

- `.menu` / `.help` — daftar perintah.
- `.dl <link>` — unduh TikTok, Instagram Reels, Facebook, YouTube, X/Twitter.
  Hasil dikirim ke DM pengirim, bukan ke grup.
- `.split` — potong video jadi bagian 90 detik untuk story. Bisa `.split 30`
  atau `.split 90 <link>`.
- `.s` / `.sticker` — ubah foto atau video jadi stiker. Video dipotong 10 detik
  dan dikompres otomatis. Foto dipotong ke kotak 1:1 mengikuti subjek. Pakai
  `-pad` untuk bingkai utuh, `-noaudio` untuk stiker diam.
- `.s` dengan voice note — suara voice note ditempel ke stiker.

Fitur khusus master:

- Jawaban AI di grup. Anggota lain tidak memicu AI.
- `.status` / `.health` — status proses, ukuran direktori, kesehatan layanan.

Fitur latar:

- Antrean jawaban maksimal 4 permintaan bersamaan.
- Dedupe pertanyaan dalam 60 detik.
- Validasi tautan: yang pasti mati (404, 410, DNS gagal) dibuang, maksimal 6
  tautan per balasan.
- Baca dokumen PDF dan DOCX sampai 8.000 karakter untuk konteks jawaban.
- Riwayat pesan di `~/wa-data/messages.db` dengan indeks untuk pencarian.
- Cache gambar dan video supaya pertanyaan lanjutan tetap punya konteks.
- Pemotongan balasan panjang di batas baris, tanpa memutus tautan.

## Di mana bot bisa jalan

Jawaban singkat: bot jalan di mana saja ada Node.js, Python, ffmpeg, dan
WhatsApp bisa terhubung. Yang sudah terbukti hanya satu tempat: VPS Linux
dengan systemd. Sisanya masuk akal secara teknis, tetapi belum saya uji.

### 1. VPS Linux — ini yang dipakai sekarang

Status: terbukti. Bot berjalan 24 jam di sini.

- Ubuntu atau Debian, kernel 6.8, 2 vCPU, RAM 7,6 GB, sisa disk 19 GB.
- WhatsApp tetap online karena mesin hidup terus dan tidak tidur.
- Proses dijaga pm2. Mesin reboot, bot naik lagi.

Ini pilihan yang benar untuk bot yang harus selalu siaga.

### 2. PC atau laptop Linux, termasuk WSL di Windows

Status: belum diuji, tetapi syaratnya sama.

Bot akan jalan. Masalahnya bukan teknis, tetapi kebiasaan: laptop tidur,
koneksi putus, sesi WhatsApp ikut turun. Bot mati saat terminal ditutup,
kecuali dijalankan lewat `systemd`, `tmux`, atau `screen`.

Pakai opsi ini untuk uji coba, bukan untuk produksi.

### 3. macOS

Status: belum diuji. Secara teori jalan: Node, Python, dan ffmpeg tersedia
lewat Homebrew. Tidak ada bagian kode yang khusus Linux.

Jangan anggap ini didukung sebelum dicoba.

### 4. Windows asli, tanpa WSL

Status: belum diuji dan kemungkinan bermasalah. Kode memakai perintah shell
gaya Unix dan biner Linux (ffmpeg, python3). Jalur berkas sudah dihitung dari
lokasi repo, jadi bukan jalur yang mematahkannya. Jalur yang wajar adalah WSL.

### 5. Docker

Status: ada dan sudah diuji. `Dockerfile` dua target dan `docker-compose.yml`.
Target `runtime` 547 MB dengan ffmpeg dan yt-dlp. Target `runtime-slim` 318 MB
tanpa keduanya. Build, `--self-test`, uji murni 13/13, dan pencetakan kode
pairing sudah dijalankan di dalam container. Panduan:
[docs/DOCKER.md](docs/DOCKER.md).

### 6. Raspberry Pi atau mesin kecil

Status: belum diuji. Baileys dan sharp berjalan di ARM, tetapi kompresi video
lewat ffmpeg berat untuk CPU kecil. RAM 1 GB kemungkinan tidak cukup saat
memproses video.

### Apakah butuh OpenClaw?

Tidak. Bot ini tidak memakai OpenClaw. Mesin jawabnya Hermes Agent, dipanggil
lewat CLI `hermes`. Tidak ada ketergantungan pada alat lain.

### Apakah butuh Hermes?

Untuk jawaban AI: ya. Untuk perintah publik: tidak.

Yang tetap jalan tanpa Hermes:

- `.menu`, `.help`, `.dl`, `.split`, `.s`.
- Stiker, unduhan, potong video, baca dokumen.

Yang mati tanpa Hermes:

- Jawaban AI di grup dan di DM.
- Ringkasan tautan dan pencarian web untuk jawaban.

Syarat sisi Hermes:

- CLI `hermes` di `~/.local/bin/hermes`.
- Endpoint router model di `127.0.0.1:20128/v1` dengan `ROUTER_API_KEY` terisi.
  Repo ini memakai 9Router. Router lain yang berbicara protokol OpenAI juga
  bisa, selama `ROUTER_MODEL` dan `ROUTER_API_KEY` diisi.

## Yang wajib ada

Wajib. Tanpa ini bot tidak lengkap:

- Node.js 22 atau lebih baru. Baileys 7 menuntut Node modern.
- WhatsApp aktif untuk nomor bot. Login lewat QR di terminal, atau pairing code.
  Hasil login disimpan di `auth-state/`.
- `ffmpeg` dan `ffprobe` untuk stiker video, kompresi, dan `.split`.
- Python 3.12 dengan `yt-dlp` untuk `.dl`, dan `ddgs` untuk pencarian web.
- `pdftotext` dari paket `poppler-utils` untuk membaca PDF.
- `sharp` dan `better-sqlite3` terpasang lewat `npm install`. Keduanya modul
  native, jadi butuh build tools saat instalasi.

Opsional:

- Hermes Agent dan router model, untuk fitur AI.
- `pm2` atau `systemd` untuk menjaga proses tetap hidup.
- Token worker Luke, kalau fitur itu dipakai.

## Path dan variabel lingkungan

Tidak ada path pemilik mesin di dalam kode. Semua path dihitung di
`src/paths.js` dari lokasi repo dan home pengguna, lalu bisa diganti lewat
variabel lingkungan.

Bawaan yang dipakai:

- `WA_AUTH_DIR` — sesi WhatsApp. Bawaan `<repo>/auth-state`.
- `WA_DATA_DIR` — akar data. Bawaan `~/wa-data`.
- `WA_DB_PATH` — basis data. Bawaan `<WA_DATA_DIR>/messages.db`.
- `WA_MEDIA_TMP` — media sementara. Bawaan `/tmp/wa-media`.
- `WA_VISION_DIR` — media persisten. Bawaan `<WA_DATA_DIR>/media`.
- `WA_SCRATCH_DIR` — berkas kerja unduhan. Bawaan `<WA_DATA_DIR>/tmp_media`.
- `WA_VIEWONCE_DIR`, `WA_CMD_DIR`, `WA_GDRIVE_STORE`, `WA_GDRIVE_QUEUE` —
  berkas kerja lain, semuanya di bawah `<WA_DATA_DIR>`.
- `HERMES_HOME` — akar Hermes. Bawaan `~/.hermes`.
- `WA_PY_WEB_TOOLS` — python3 untuk alat web. Bawaan dicari berurutan:
  `<repo>/.venv-web-tools/bin/python3`, `~/web-tools-venv/bin/python3`,
  `/usr/bin/python3`.
- `WA_PY_GOOGLE` — python3 dengan `googleapiclient`. Bawaan
  `<HERMES_HOME>/hermes-agent/venv/bin/python`, lalu `/usr/bin/python3`.
- `WA_YTDLP` — biner yt-dlp. Bawaan `/usr/local/bin/yt-dlp`, lalu
  `~/.local/bin/yt-dlp`, lalu `PATH`.
- `WA_HERMES_BIN` — CLI Hermes. Opsional.
- `WA_GAPI_SCRIPT` — skrip Google API. Opsional.
- `WA_MEDIA_FOLDER_HELPER` — skrip folder Drive. Bawaan
  `<repo>/scripts/gdrive-media-folder.py`.
- `FFMPEG_BIN`, `FFPROBE_BIN` — biner media.

Saat mulai, proses memanggil `paths.assertReady()`. Bila direktori basis data
tidak bisa ditulis atau python web tidak ada, proses berhenti dengan pesan
jelas. Fitur opsional yang alatnya tidak ada dicatat satu kali di log, dan bot
tetap jalan.

Pemasangan di mesin baru, tanpa Hermes:

```bash
git clone <repo> && cd graveyard-whatsapp-bot
npm ci
cp .env.example .env        # isi ROUTER_API_KEY
WA_DATA_DIR=/srv/wa-data node index.js
```

Fitur media, stiker, dan unduhan tetap jalan. Fitur AI jalan lewat router
OpenAI-compatible. Fitur yang butuh Hermes (tool, memori, pencarian web) mati
dengan rapi.

Rahasia tetap di `.env`, bukan di path. Kunci yang dibaca: `ROUTER_API_KEY`,
`ROUTER_MODEL`, `WA_HERMES_MODEL`, `LUKE_WORKER1_TOKEN`, `LUKE_WORKER3_TOKEN`,
`FFMPEG_BIN`, `FFPROBE_BIN`, `STICKER_TMP_DIR`, `STICKER_VERSION`,
`ARCHIVE_STICKER`, `WA_PAIRING_DISABLED`, `LOG_LEVEL`.

## Struktur berkas

```
index.js                 titik masuk. pm2 dan systemd memanggil berkas ini
package.json             dependensi, skrip mulai, skrip uji
src/
  config.js              nilai lingkungan: nomor, path, batas waktu, token
  paths.js               satu tempat penentuan semua path, bisa lewat env
  logger.js              instance pino
  db.js                  skema SQLite dan prepared statement
  prescan.js             pra-pencarian sebelum panggilan AI
  menu.js                teks menu
  menu-download-handler.js  .menu, .help, .dl
  split-handler.js       .split
  sticker.js             .s untuk gambar dan video
  sound-sticker.js       stiker dengan audio voice note
  group-rename.js        ubah nama grup
  link-utils.js          validasi dan pembersihan tautan
  media-naming.js        penamaan berkas media
  media-verify.js        cek berkas media sebelum dikirim
  memory-utils.js        ringkasan konteks percakapan
  sports-utils.js        data pertandingan
  countdown-ticker.js    hitung mundur acara
  backtest-prediction.js uji model prediksi
  reply.js               potong balasan, buang markdown, tebak bahasa, ekstrak keluaran Hermes
  sticker-command.js     parser perintah .s dan flag-nya
  time-wib.js            format waktu WIB untuk prompt, transkrip, dan nama berkas
  webp-duration.cjs      baca durasi animasi WebP
  python/
    downloader.py        pengunduh berbasis yt-dlp
    doc-text.py          ekstrak teks PDF dan DOCX
    web_tools.py         pencarian web untuk jawaban AI
scripts/
  pasang-*.py            patch Baileys: ack, guard stream, observasi status
  gdrive-media-folder.py struktur folder media di Google Drive
tests/
  run.js                 pemanggil uji, pilihan --murni
  test-*.cjs, test-*.js  uji per fitur
docs/
  ARCHITECTURE.md        lapisan, alur satu pesan, aturan yang tidak boleh dilanggar
.github/workflows/
  check.yml              CI: sintaks, lint, uji murni, uji media
SECURITY.md              cara lapor, berkas terlarang, penanganan kunci
CHANGELOG.md             riwayat versi
eslint.config.mjs        aturan lint. no-undef berstatus error
```

Aturan singkat:

- `index.js` tetap di akar. Ini disengaja. Perubahan path titik masuk berarti
  pm2 dan unit systemd harus ikut diubah, dan itu menambah risiko saat deploy.
- Semua modul fitur ada di `src/`. Tidak ada berkas fitur di akar.
- Semua skrip Python ada di `src/python/`. Kode memanggil lewat
  `path.join(__dirname, 'python', ...)`, jadi foldernya boleh dipindah bersama
  `index.js` tanpa mengubah isi kode lagi.
- Uji tidak pernah ditaruh di akar dan tidak pernah ikut proses produksi.

## Pasang

Dua jalur. Pilih satu.

**Linux biasa, tanpa Docker.** Butuh Node 20 atau 22 lebih dulu.

```bash
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot
bash scripts/install.sh    # periksa alat, pasang dependensi, uji mandiri
cp .env.example .env       # isi ROUTER_API_KEY, sesuaikan sisanya
node index.js              # atau: pm2 start index.js --name wa-bridge
```

**Docker.** Tidak perlu memasang Node, ffmpeg, atau python di host.

```bash
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot
cp .env.example .env       # isi ROUTER_API_KEY, WA_UID, WA_GID
docker compose up -d --build
docker compose logs -f bot | grep -A4 "PAIRING CODE"
```

Panduan Docker: [docs/DOCKER.md](docs/DOCKER.md). Untuk macOS dan Windows:
[docs/DOCKER-DESKTOP.md](docs/DOCKER-DESKTOP.md).

Venv Python terpisah. Jangan pakai python sistem:

```bash
python3 -m venv ~/web-tools-venv
~/web-tools-venv/bin/python3 -m pip install yt-dlp ddgs
```

Jalan pertama meminta login. Bot mencetak kode pairing delapan huruf.
Masukkan lewat WhatsApp → Perangkat tertaut → Tautkan dengan nomor telepon.
Setelah itu `auth-state/` terisi dan bot tidak minta kode lagi, kecuali sesi
dicabut.

Menjaga proses tetap hidup:

```bash
pm2 start index.js --name wa-bridge
pm2 save
pm2 startup            # ikuti perintah yang dicetak
```

## Uji

```bash
npm test                 # semua uji
npm run test:murni       # hanya uji tanpa ffmpeg, sharp, atau Python
node tests/run.js crop   # hanya berkas yang namanya memuat "crop"
npm run lint             # ESLint. Butuh eslint terpasang global atau lewat npx
```

Sebagian uji memanggil ffmpeg atau jaringan. Uji seperti itu bisa gagal di mesin
tanpa ffmpeg, dan itu bukan cacat kode.

## Keamanan

- `auth-state/` berisi kredensial sesi WhatsApp. Siapa pun yang memilikinya bisa
  memakai nomor ini. Jangan masuk repo, jangan dibagikan.
- `.env` berisi token. Jangan masuk repo.
- Hanya satu proses yang boleh memakai satu `auth-state/`. Dua proses dengan
  sesi sama akan saling memutus.
- Repo ini publik. Jangan tambahkan nomor pribadi, token, atau tangkapan layar
  percakapan.

## Batasan yang belum diuji

Supaya tidak ada klaim berlebih:

- macOS, Windows asli, dan Raspberry Pi belum dicoba. Docker sudah dicoba di Linux x86_64.
- Voice note masuk tidak dibaca sebagai perintah.
- Dokumen, gambar, dan video sudah diuji lewat skrip, belum lewat kiriman nyata
  dalam jumlah banyak.
- Biaya dan kuota bergantung penyedia model, bukan bot.

## Catatan

- Bot tidak menjawab obrolan biasa di grup. Hanya perintah, dan AI hanya untuk
  master.
- Hasil unduhan dan stiker dikirim lewat DM supaya grup tidak penuh.

## Lisensi

ISC.
