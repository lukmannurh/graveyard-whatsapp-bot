# Arsitektur

## Bentuk umum

Bot ini monolit modular, bukan kumpulan layanan. Satu proses Node memegang satu
sesi WhatsApp, satu berkas SQLite, dan satu subprocess AI per permintaan.

Alasan bukan microservice:

- Satu nomor WhatsApp hanya boleh punya satu socket aktif. Socket kedua dengan
  kredensial sama memutus sesi yang pertama.
- SQLite menulis dari satu proses. Penulis kedua dari proses lain akan mengunci.
- Beban puncaknya satu pesan per beberapa detik. Jaringan antar layanan hanya
  menambah titik gagal.

## Lapisan

```
WhatsApp  ->  Baileys socket  ->  index.js (bootstrap + router)
                                        |
          +-----------------------------+---------------------------+
          |                             |                           |
      src/handlers (perintah)      src/sports-utils.js         jalur AI
      stiker, unduh, potong,       skor, klasemen, jadwal      Hermes CLI
      ringkas, ekspor, hapus                                   lalu 9Router
          |                             |                           |
          +-----------------------------+---------------------------+
                                        |
                               SQLite ~/wa-data/messages.db
```

### `index.js`

Titik masuk. Isinya sekarang: baca konfigurasi, buka socket, pasang listener,
routing pesan, jalur AI, dan kode kirim. Berkas ini masih besar (sekitar 5.100
baris) dan sedang dipecah bertahap. pm2 memanggil path ini, jadi namanya tetap
di akar repo.

### `src/`

Modul fitur. Setiap modul mengekspor fungsi, bukan menjalankan efek samping saat
di-`require`.

- `reply.js` bentuk balasan: potong, buang markdown, tebak bahasa, ekstrak
  keluaran CLI.
- `time-wib.js` satu sumber format waktu WIB.
- `sticker-command.js` parser perintah `.s`.
- `sticker.js`, `sound-sticker.js`, `webp-duration.cjs` pembuatan stiker.
- `split-handler.js`, `menu-download-handler.js` unduh dan potong media.
- `sports-utils.js` tanya-jawab sepak bola. Masih 1.900 baris, kandidat pemecahan
  berikutnya.
- `link-utils.js`, `media-naming.js`, `media-verify.js` konteks tautan dan media.
- `group-rename.js`, `countdown-ticker.js`, `memory-utils.js`,
  `backtest-prediction.js` fitur grup dan ingatan.

### `src/python/`

Skrip bantu yang dipanggil lewat `child_process`: `downloader.py` untuk unduhan,
`doc-text.py` untuk ekstraksi teks dokumen, `web_tools.py` untuk pencarian.

### `scripts/`

Skrip pemasangan yang menambal `node_modules` Baileys (ack status, guard stream,
observasi status) dan pembungkus push.

## Alur satu pesan

1. `messages.upsert` masuk. Pesan duplikat dalam 60 detik dibuang. Antrean
   dibatasi 4.
2. Jenis pesan ditentukan: grup atau DM, master atau bukan, media atau teks,
   perintah atau obrolan.
3. Perintah publik dilayani untuk semua: `.menu`, `.help`, `.dl`, `.s`, `.split`.
   Perintah master hanya untuk nomor master.
4. Pertanyaan sepak bola diarahkan ke `sports-utils.js`, yang memanggil FIFA,
   LiveScore, lalu TheSportsDB.
5. Obrolan diarahkan ke AI. Jalur utama: subprocess `hermes`. Bila kosong atau
   gagal: 9Router. Bila keduanya gagal: balasan tetap, bukan diam.
6. Balasan dikirim dengan `{ quoted: msg }` supaya konteks tag terlihat.

## Keadaan dan penyimpanan

- `~/wa-data/messages.db` riwayat pesan dan ingatan. Indeks `idx_messages_chat_ts`
  dan `idx_messages_ts`.
- `~/wa-data/bridge-cmd/` perintah dari luar proses.
- `auth-state/` kredensial sesi. Tidak pernah masuk repo.
- `.env` kunci dan nomor. Tidak pernah masuk repo.

## Aturan yang tidak boleh dilanggar

- Satu socket per nomor. Pemulihan media tidak boleh membuka socket kedua.
- Patch `node_modules` (ack status, guard stream, observasi status) harus tetap
  terpasang. `postinstall` memasang ulang keempatnya.
- Balasan grup wajib memakai `quoted`.
- Jawaban AI di grup hanya untuk master.
- Perintah berbahaya (restart, hapus sesi) tidak dilayani bot. Itu wewenang
  pemilik lewat kanal utama.

## Uji

`node tests/run.js` menjalankan semua berkas uji berurutan. `--murni` membatasi
ke berkas yang tidak butuh ffmpeg, sharp, atau Python. Uji yang memanggil model
atau butuh berkas contoh akan mencetak `SKIP` bila syaratnya tidak terpenuhi,
bukan gagal.
