# WhatsApp Bot (Graveyard BOT)

Bot WhatsApp pribadi untuk satu nomor. Dibangun dengan Node.js 22 dan Baileys 7.
Berjalan sebagai layanan pm2 di VPS, menyimpan riwayat pesan di SQLite, dan
memakai Hermes Agent sebagai mesin jawab untuk pertanyaan.

Repo ini menggantikan `graveyard-bot` lama. Riwayat lama disimpan di branch
`legacy-2025`.

## Repo

https://github.com/lukmannurh/graveyard-whatsapp-bot

## Fitur

Perintah publik (siapa saja di grup boleh pakai):

- `.menu` / `.help` — daftar perintah.
- `.dl <link>` — unduh TikTok, Instagram Reels, Facebook, YouTube, X/Twitter.
  Hasil dikirim ke DM pengirim, bukan ke grup.
- `.split` — potong video jadi bagian 90 detik untuk story. Bisa `.split 30`
  atau `.split 90 <link>`.
- `.s` / `.sticker` — ubah foto atau video jadi stiker. Video dipotong 10 detik
  dan dikompres otomatis. Foto dipotong ke kotak 1:1 mengikuti subjek; pakai
  `-pad` untuk bingkai utuh, `-noaudio` untuk stiker diam.
- `.s` dengan voice note — suara voice note ditempel ke stiker.

Fitur khusus master (nomor pemilik):

- Jawaban AI di grup. Anggota lain tidak memicu AI, hanya perintah publik.
- `.status` / `.health` — status proses, ukuran direktori, kesehatan layanan.
- Jawaban AI memakai Hermes Agent, aturan bahasa, dan pengecekan tautan.

Fitur latar:

- Antrean jawaban maksimal 4 permintaan bersamaan, sisanya menunggu.
- Dedupe pertanyaan dalam 60 detik supaya bot tidak menjawab dua kali.
- Validasi tautan sebelum dikirim: yang pasti mati (404, 410, DNS gagal)
  dibuang, maksimal 6 tautan per balasan.
- Baca dokumen PDF dan DOCX sampai 8.000 karakter untuk konteks jawaban.
- Riwayat pesan di `~/wa-data/messages.db` dengan indeks untuk pencarian.
- Cache gambar dan video supaya pertanyaan lanjutan tetap punya konteks.
- Pemotongan balasan panjang di batas baris, tanpa memutus tautan.

## Struktur berkas

```
index.js                 inti bot: koneksi, router pesan, AI, antrean
menu.js                  teks menu
menu-download-handler.js .menu, .help, .dl
split-handler.js         .split
sticker.js               .s untuk gambar dan video
sound-sticker.js         stiker dengan audio voice note
downloader.py            pengunduh berbasis yt-dlp
doc-text.py              ekstrak teks PDF dan DOCX
web_tools.py             pencarian web untuk jawaban AI
link-utils.js            validasi dan pembersihan tautan
media-naming.js          penamaan berkas media
media-verify.js          cek berkas media sebelum dikirim
memory-utils.js          ringkasan konteks percakapan
sports-utils.js          data pertandingan
countdown-ticker.js      hitung mundur acara
group-rename.js          ubah nama grup
pasang-*.py              skrip patch ack, guard, dan observasi
```

## Pasang

```bash
npm install
cp .env.example .env      # isi ROUTER_API_KEY dan LUKE_WORKER3_TOKEN
node index.js             # atau: pm2 start index.js --name wa-bridge
```

Python dipakai untuk pengunduh dan pembaca dokumen. Kedua skrip memanggil
interpreter dari venv terpisah, bukan python sistem:

```bash
/home/agentuser/web-tools-venv/bin/python3 -m pip install yt-dlp ddgs
```

Prasyarat lain:

- Node.js 22 atau lebih baru.
- `pdftotext` dari paket poppler-utils untuk membaca PDF.
- Hermes Agent dan endpoint router lokal untuk fitur jawaban AI. Tanpa itu,
  perintah publik tetap jalan, jawaban AI mati.

## Keamanan

- `auth-state/` berisi kredensial sesi WhatsApp. Tidak pernah masuk repo.
- `.env` berisi token. Tidak pernah masuk repo.
- Jangan bagikan isi `auth-state/`. Siapa pun yang memilikinya bisa memakai
  nomor ini.

## Catatan

- Bot tidak menjawab obrolan biasa di grup. Hanya perintah, dan AI hanya untuk
  master.
- Hasil unduhan dan stiker dikirim lewat DM supaya grup tidak penuh.
