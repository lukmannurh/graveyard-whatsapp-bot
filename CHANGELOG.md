# Riwayat perubahan

Format mengikuti Keep a Changelog. Versi mengikuti Semantic Versioning.

## [1.2.0] - 2026-12-23

### Ditambahkan
- `Dockerfile` target `runtime` (547 MB) dan `runtime-slim` (318 MB). Basis
  alpine, Node dari paket apk, ffmpeg dan yt-dlp dari apk.
- `docker-compose.yml` untuk Linux dan `docker-compose.desktop.yml` untuk
  Docker Desktop. Berkas kedua belum diuji.
- `scripts/install.sh`: pemasang untuk Linux tanpa Docker. Memeriksa Node,
  memasang dependensi, menjalankan `--self-test`.
- `scripts/docker-watchdog.sh`: menjalankan ulang container yang unhealthy.
  Docker sendiri tidak melakukannya.
- Mode `node index.js --self-test` sebagai healthcheck dan pemeriksaan cepat.
- Dua job CI baru: build image x86_64, dan build image arm64 lewat emulasi.
- `src/paths.js` menolak `HOME="/"` dan memilih direktori yang bisa ditulis.
- Compose memakai `WA_UID` dan `WA_GID` supaya SQLite bisa menulis ke volume.

### Diubah
- `handleMedia` pindah ke `src/handlers/media.js` dengan pola pabrik.
- `handleDelete` dan `handleDeleteByKey` pindah ke `src/handlers/delete.js`.
  `index.js` 5.240 menjadi 4.500 baris.
- `src/paths.js` satu-satunya tempat path mesin boleh tinggal.

### Diperbaiki
- Container gagal menulis DB bila uid berbeda dari pemilik volume
  (`SQLITE_READONLY_DIRECTORY`).
- Container dengan `--user` tanpa entri passwd membuat direktori di `/.hermes`.

## [1.1.0] - 2026-12-23

### Ditambahkan
- Struktur `src/`, `src/python/`, `scripts/`, `tests/`.
- `src/reply.js`: potong balasan, buang markdown, tebak bahasa, ekstrak keluaran
  CLI Hermes.
- `src/time-wib.js`: satu sumber format waktu WIB.
- `src/sticker-command.js`: parser perintah `.s` dan flag-nya.
- `tests/run.js` dengan pilihan `--murni` untuk himpunan uji tanpa ffmpeg.
- ESLint datar `eslint.config.mjs`. Aturan `no-undef` berstatus error.
- CI dua job: sintaks dan lint, lalu uji penuh dengan ffmpeg.
- `SECURITY.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md`.

### Diperbaiki
- `mediaType is not defined`: semua kiriman media di DM gagal dengan
  ReferenceError. Variabel kini memakai alias `earlyMediaType`.
- `searchContext` dipakai di luar blok tempat ia dideklarasikan. Setiap kali
  jalur cadangan 9Router dijalankan, hasilnya ReferenceError.
- Timer pesan sela tidak pernah dimatikan di jalur galat karena deklarasinya
  berada di dalam `try`.
- Dua uji lama memotong badan fungsi dari `index.js`. Sekarang keduanya
  mengimpor modul aslinya.

### Diubah
- Riwayat bot 2025 dipindah dari branch `legacy-2025` ke tag `arsip-bot-2025`.
  Branch dengan riwayat berbeda hanya memunculkan tombol compare kosong.

## [1.0.0] - 2026-12-23

### Ditambahkan
- Impor pertama dari `wa-bridge` produksi: Baileys 7, SQLite, menu, unduh,
  stiker, potong video, jawaban AI lewat Hermes.
- Pagar push otomatis tiap 20 menit.
