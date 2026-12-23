'use strict';
/**
 * Konfigurasi proses. Satu tempat untuk angka, path, dan kunci lingkungan.
 *
 * Semua nilai dibaca sekali saat modul dimuat. Tidak ada pembacaan .env di
 * tempat lain, supaya urutan muat tidak mengubah hasil.
 */
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const REPO_ROOT = paths.REPO_ROOT;

const AGENT_NUMBER = '6285156084217';
// LID bot (WhatsApp multi-device). Terbaca dari log Baileys "Own LID session
// created": myLID 112391190778076:50@lid. Dipakai untuk memotong tag @<lid>
// dari teks sebelum dikirim ke model.
const AGENT_LID_DIGITS = '112391190778076';
const MASTER_NUMBER = '6282210371333';
const MASTER_JID = `${MASTER_NUMBER}@s.whatsapp.net`;

const AUTH_DIR = paths.AUTH_DIR;
const DB_PATH = paths.DB_PATH;
const MEDIA_TMP_DIR = paths.MEDIA_TMP_DIR;
// Gambar untuk vision disimpan di direktori persisten: /tmp bisa dibersihkan
// sistem kapan saja, dan kalau file hilang Hermes CLI keluar dengan
// "Error: Image file not found" (di stdout, exit 1).
const VISION_MEDIA_DIR = paths.VISION_MEDIA_DIR;
// Semua media bertahan di VPS maks 24 jam sebelum dihapus otomatis; salinan
// permanennya ada di Google Drive.
const MEDIA_RETENTION_MS = 24 * 60 * 60 * 1000;
// Riwayat pesan teks di SQLite dibersihkan setelah 90 hari.
const MESSAGES_RETENTION_DAYS = 90;

const FFMPEG_BIN = paths.FFMPEG_BIN;
const FFPROBE_BIN = paths.FFPROBE_BIN;

const GDRIVE_PARENT_FOLDER = '1q1NTRslNf4Qo4ISWMkb2V-lqlVKJ4GqS';
const GAPI_SCRIPT = paths.GAPI_SCRIPT;
const MEDIA_FOLDER_HELPER = paths.MEDIA_FOLDER_HELPER;
const PY_WEB_TOOLS = paths.PY_WEB_TOOLS;
// Interpreter eksplisit: google_api.py butuh googleapiclient + cryptography
// yang hanya ada di runtime Hermes. Dulu `python3` (PATH systemd) tidak punya
// lib itu sehingga upload media ke Drive selalu gagal tanpa terlihat.
const HERMES_PY = paths.PY_GOOGLE;

const TELEGRAM_CHAT_ID = '460369261';
// Alamat router. Bisa diganti bila router ada di mesin lain atau di container.
const ROUTER_ENDPOINT = process.env.ROUTER_ENDPOINT || 'http://127.0.0.1:20128/v1/chat/completions';
// Model fallback 9Router. Alias lama `all-rounder` sudah tidak ada di katalog
// (404/503). Default: provider river (DeepSeek) yang terbukti 200 ~0,5 s.
const ROUTER_MODEL = process.env.ROUTER_MODEL || 'hermes-combo';
// Batas keras satu panggilan AI. Dulu tidak ada timeout -> ikut default undici
// Node 22 (300 dtk) sehingga user menunggu 5 menit lalu dapat pesan error.
const AI_TIMEOUT_MS = 90000;
const AI_MAX_TOKENS_DEFAULT = 4096;

// Kunci tambahan dibaca manual: proses ini tidak memakai dotenv.
try {
    const envContent = fs.readFileSync(path.join(REPO_ROOT, '.env'), 'utf-8');
    const routerKey = envContent.match(/^ROUTER_API_KEY=(.+)$/m);
    if (routerKey) process.env.ROUTER_API_KEY = routerKey[1].trim();
    // Flag cooldown pairing (429 rate-overlimit).
    const pairingFlag = envContent.match(/^WA_PAIRING_DISABLED=(.+)$/m);
    if (pairingFlag) process.env.WA_PAIRING_DISABLED = pairingFlag[1].trim().replace(/["']/g, '');
} catch (_) { /* .env tidak wajib ada */ }

let TELEGRAM_TOKEN = process.env.LUKE_WORKER1_TOKEN;
if (!TELEGRAM_TOKEN) {
    try {
        const envContent = fs.readFileSync(path.join(paths.HERMES_HOME, '.env'), 'utf-8');
        const match = envContent.match(/^LUKE_WORKER1_TOKEN=(.+)$/m);
        if (match) TELEGRAM_TOKEN = match[1].trim();
    } catch (_) { /* tidak ada token */ }
}

// Direktori kerja harus ada sebelum modul lain menulis.
paths.ensureDirectories();

module.exports = {
    REPO_ROOT,
    AGENT_NUMBER,
    AGENT_LID_DIGITS,
    MASTER_NUMBER,
    MASTER_JID,
    AUTH_DIR,
    DB_PATH,
    MEDIA_TMP_DIR,
    VISION_MEDIA_DIR,
    MEDIA_RETENTION_MS,
    MESSAGES_RETENTION_DAYS,
    FFMPEG_BIN,
    FFPROBE_BIN,
    GDRIVE_PARENT_FOLDER,
    GAPI_SCRIPT,
    MEDIA_FOLDER_HELPER,
    PY_WEB_TOOLS,
    HERMES_PY,
    TELEGRAM_CHAT_ID,
    ROUTER_ENDPOINT,
    ROUTER_MODEL,
    AI_TIMEOUT_MS,
    AI_MAX_TOKENS_DEFAULT,
    TELEGRAM_TOKEN,
};
