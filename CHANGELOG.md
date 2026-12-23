# Riwayat perubahan

Format mengikuti Keep a Changelog. Versi mengikuti Semantic Versioning.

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
