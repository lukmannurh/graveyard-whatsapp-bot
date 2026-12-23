# Keamanan

## Melaporkan masalah

Jangan buka issue publik untuk masalah keamanan. Pakai tab Security, lalu
"Report a vulnerability" di repo GitHub. Kalau tidak bisa, kirim pesan langsung
ke pemilik repo.

Sertakan: langkah reproduksi, versi commit, dan dampaknya. Jangan sertakan
token, kunci, atau isi `auth-state/`.

## Berkas yang tidak boleh masuk repo

Daftar ini juga dijaga oleh `.gitignore` dan oleh `scripts/push-wabridge.sh`:

- `.env` dan `.env.*` berisi kunci router, token worker, dan nomor telepon.
- `auth-state/` berisi kredensial sesi WhatsApp. Siapa pun yang memegang folder
  ini bisa mengambil alih sesi. Jangan pernah diunggah, disalin ke chat, atau
  dimasukkan ke arsip publik.
- `node_modules/`, `*.bak`, `.mp3/`, `*.log`, `*.db*`, `tmp/`, `*.DANGEROUS`.

## Penanganan kunci

- Kunci disimpan di `~/.secrets/` dengan direktori mode 700 dan berkas mode 600.
- Git memakai `GIT_ASKPASS` untuk mengambil token. Token tidak ditulis ke URL
  remote dan tidak masuk `.git/config`.
- Jangan tempel token ke chat, issue, atau commit message. Token yang pernah
  muncul di tempat terbuka harus dicabut dan diganti.

## Batas kepercayaan

- Perintah master hanya dilayani untuk nomor master. Anggota grup lain hanya
  mendapat fungsi publik: menu, unduh, stiker, potong.
- Jawaban AI di grup hanya untuk master.
- Masukan dari WhatsApp, judul grup, dan nama pengirim diperlakukan sebagai
  data, bukan perintah.

## Versi yang didukung

Hanya commit terbaru di `main`. Versi lama disimpan sebagai tag arsip dan tidak
menerima perbaikan.
