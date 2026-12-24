# Docker di macOS dan Windows

Bot berjalan di container Linux. Docker Desktop menyediakan mesin Linux itu.
Tidak ada Node, ffmpeg, atau python yang perlu dipasang di macOS atau Windows.

Satu perbedaan penting: Docker Desktop tidak mendukung `network_mode: host`,
jadi pakai `docker-compose.desktop.yml`, bukan `docker-compose.yml`.

## Yang perlu disiapkan

1. Docker Desktop. Unduh dari https://www.docker.com/products/docker-desktop/
   - macOS: pilih Apple Silicon (M1 ke atas) atau Intel sesuai mesin.
   - Windows: butuh WSL2. Docker Desktop menawarkan pemasangannya.
2. Git, atau unduh zip repo dari GitHub.
3. Alamat model yang bisa dijangkau dari container. Lihat bagian
   "Model bahasa" di bawah.

## macOS

```bash
# 1. Pasang Docker Desktop, buka, tunggu ikon paus berhenti berkedip.
docker --version

# 2. Ambil kode.
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot

# 3. Siapkan env.
cp .env.example .env
```

Buka `.env`, isi minimal:

```
ROUTER_API_KEY=isi-kunci
ROUTER_ENDPOINT=http://host.docker.internal:20128/v1/chat/completions
ROUTER_MODEL=nama-model
```

```bash
# 4. Nyalakan.
docker compose -f docker-compose.desktop.yml up -d --build

# 5. Ambil kode pairing.
docker compose -f docker-compose.desktop.yml logs -f bot | grep -A4 "PAIRING CODE"
```

Masukkan kode delapan huruf itu di WhatsApp: Perangkat tertaut → Tautkan dengan
nomor telepon. Kode berlaku sekitar 60 detik.

## Windows

Pakai PowerShell. Docker Desktop harus memakai backend WSL2.

```powershell
# 1. Pasang Docker Desktop, buka, tunggu sampai "Engine running".
docker --version

# 2. Ambil kode.
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot

# 3. Siapkan env.
Copy-Item .env.example .env
notepad .env      # isi ROUTER_API_KEY, ROUTER_ENDPOINT, ROUTER_MODEL

# 4. Nyalakan.
docker compose -f docker-compose.desktop.yml up -d --build

# 5. Kode pairing.
docker compose -f docker-compose.desktop.yml logs -f bot | Select-String -Pattern "PAIRING CODE" -Context 0,4
```

Kalau `docker compose` tidak dikenal, pakai `docker-compose` (versi lama).
Sebaiknya perbarui Docker Desktop.

## Model bahasa

Bot perlu satu endpoint yang kompatibel dengan OpenAI. Tiga pilihan:

1. **Router di mesin ini (9Router)** — hanya jalan bila router mengikat
   `0.0.0.0`, bukan `127.0.0.1`. Alamat dari container:
   `http://host.docker.internal:20128/v1/chat/completions`
2. **Router di mesin lain** — isi `ROUTER_ENDPOINT` dengan alamat LAN-nya,
   misalnya `http://192.168.1.10:20128/v1/chat/completions`
3. **Layanan awan** — isi URL dan kunci dari penyedia.

Kalau `ROUTER_ENDPOINT` salah, bot tetap tersambung ke WhatsApp tetapi jawaban
AI gagal. Perintah publik seperti `.menu`, `.s`, dan `.dl` tetap jalan.

Uji cepat sebelum menunggu chat:

```bash
docker compose -f docker-compose.desktop.yml exec bot node index.js --self-test
```

`"ok":true` berarti path dan DB sehat. Alamat model tidak diperiksa di situ.

## Perintah harian

```bash
docker compose -f docker-compose.desktop.yml ps         # status dan health
docker compose -f docker-compose.desktop.yml logs -f    # log
docker compose -f docker-compose.desktop.yml restart    # mulai ulang
docker compose -f docker-compose.desktop.yml down       # matikan
```

Agar tidak mengetik nama berkas terus, buat alias:

```bash
alias wabot='docker compose -f docker-compose.desktop.yml'
```

PowerShell:

```powershell
function wabot { docker compose -f docker-compose.desktop.yml @args }
```

## Data dan cadangan

Dua folder di samping repo:

- `data/` — basis data pesan, media, antrian Drive.
- `auth-state/` — sesi WhatsApp, berkas mode 600.

Salin keduanya untuk mencadangkan. Jangan bagikan `auth-state`. Siapa pun yang
memilikinya bisa memakai nomor ini.

Pindah mesin: salin repo, salin `data/` dan `auth-state/`, lalu
`docker compose -f docker-compose.desktop.yml up -d`.

## Masalah yang umum

**`SQLITE_READONLY_DIRECTORY` atau `EACCES` saat mulai.** Container berjalan
sebagai uid 1000, folder data milik pengguna lain. Dua jalan:

- macOS dan Windows: hapus `user:` di `docker-compose.desktop.yml` (Docker
  Desktop mengurus izin lewat virtiofs), lalu mulai ulang.
- Linux: isi `WA_UID` dan `WA_GID` di `.env` dengan hasil `id -u` dan `id -g`.

**Kode pairing kedaluwarsa.** Tunggu kode berikutnya di log. Jangan minta kode
berulang tanpa jeda; WhatsApp membatasi.

**`address already in use` untuk port.** Bot tidak membuka port masuk. Kalau
muncul pesan itu, ada layanan lain yang bentrok; lihat `docker ps`.

**Container sehat tetapi bot diam.** Periksa `ROUTER_ENDPOINT`. Juga cek bahwa
`auth-state/` berasal dari nomor yang sama dan tidak dipakai proses lain.

## Uji yang sudah dijalankan

Jalur bridge diuji di Linux sebagai tiruan Docker Desktop, memakai skrip
`scripts/uji-desktop-linux.sh`. Hasil nyata:

- Panggilan model dari container ke router di jaringan bridge: `http=200`,
  balasan sesuai.
- `node index.js --self-test` di jaringan bridge: `ok:true`.
- Router di loopback mesin induk tidak terjangkau dari container, sesuai dugaan.

Yang masih belum tersentuh: lapisan Docker Desktop sendiri di macOS dan Windows,
yaitu virtiofs untuk izin berkas, DNS WSL2, dan proksi `host.docker.internal`
milik Docker Desktop. Itu hanya bisa diuji di mesin aslinya.

## Catatan firewall Linux

Di Linux, container pada jaringan bridge yang menghubungi layanan di loopback
mesin induk diblokir ufw (kebijakan bawaan: tolak masuk, tolak routed). Gejala:
permintaan model berhenti sampai waktu habis. Dua jalan keluar:

- Izinkan subnet Docker ke port router saja:
  `sudo ufw allow from 172.18.0.0/16 to any port 20128 proto tcp`
- Pakai `network_mode: host` (khusus Linux) seperti `docker-compose.yml`.

Docker Desktop tidak kena masalah ini karena permintaan lewat proksi di dalam VM.
