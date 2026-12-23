'use strict';
/**
 * Semua path proses ditentukan di sini.
 *
 * Aturan:
 * 1. Tidak ada path pemilik mesin yang ditulis di kode modul lain.
 * 2. Setiap path bisa diganti lewat variabel lingkungan.
 * 3. Path bawaan dihitung dari lokasi repo dan home pengguna.
 *
 * Jadi repo ini bisa dipasang di VPS mana pun tanpa menyunting kode.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');

/** Baca variabel lingkungan. Nilai kosong dianggap tidak diisi. */
function envStr(name, fallback) {
    const raw = process.env[name];
    if (raw && String(raw).trim()) return String(raw).trim();
    return fallback;
}

/** Ambil path pertama yang benar-benar ada. */
function firstExisting(candidates) {
    for (const cand of candidates) {
        if (!cand) continue;
        try { if (fs.existsSync(cand)) return cand; } catch (_) { /* lewati */ }
    }
    return null;
}

/**
 * Direktori rumah. Saat container dijalankan dengan --user tanpa entri passwd,
 * os.homedir() mengembalikan '/', dan semua turunannya jatuh ke akar yang
 * tidak bisa ditulis. Nilai '/' atau kosong dianggap tidak diketahui.
 */
function resolveHome() {
    for (const cand of [process.env.WA_HOME, process.env.HOME, (() => { try { return os.homedir(); } catch (_) { return null; } })()]) {
        if (cand && String(cand).trim() && String(cand).trim() !== '/') return String(cand).trim();
    }
    // Wadah data container biasanya writable; /tmp selalu writable.
    for (const cand of [process.env.WA_DATA_DIR, '/data', '/tmp']) {
        if (cand && fs.existsSync(cand) && canWrite(cand)) return cand;
    }
    return '/tmp';
}

function canWrite(dir) {
    try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch (_) { return false; }
}

const HOME = path.resolve(resolveHome());
// Basis direktori sementara. /tmp dipakai bila ada supaya path sama di
// shell mana pun; TMPDIR yang berbeda antar proses tidak boleh menggeser path.
const TMP_BASE = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const DATA_DIR = path.resolve(envStr('WA_DATA_DIR', path.join(HOME, 'wa-data')));
const HERMES_HOME = path.resolve(envStr('HERMES_HOME', path.join(HOME, '.hermes')));
const CACHE_DIR = path.join(HERMES_HOME, 'cache');

const paths = {
    REPO_ROOT,
    HOME,
    DATA_DIR,
    HERMES_HOME,
    CACHE_DIR,

    // Sesi WhatsApp. Rahasia: direktori 700, berkas 600.
    AUTH_DIR: path.resolve(envStr('WA_AUTH_DIR', path.join(REPO_ROOT, 'auth-state'))),

    // Basis data pesan.
    DB_PATH: path.resolve(envStr('WA_DB_PATH', path.join(DATA_DIR, 'messages.db'))),

    // Media sementara. /tmp boleh dibersihkan sistem.
    MEDIA_TMP_DIR: path.resolve(envStr('WA_MEDIA_TMP', path.join(TMP_BASE, 'wa-media'))),
    // Media persisten untuk vision dan salinan lokal.
    VISION_MEDIA_DIR: path.resolve(envStr('WA_VISION_DIR', path.join(DATA_DIR, 'media'))),
    // Berkas kerja pemecah video dan pengunduh.
    SCRATCH_MEDIA_DIR: path.resolve(envStr('WA_SCRATCH_DIR', path.join(DATA_DIR, 'tmp_media'))),
    // Node view-once yang menunggu pemulihan.
    VIEWONCE_DIR: path.resolve(envStr('WA_VIEWONCE_DIR', path.join(DATA_DIR, 'viewonce-pending'))),
    // Perintah dari master lewat berkas.
    CMD_DIR: path.resolve(envStr('WA_CMD_DIR', path.join(DATA_DIR, 'bridge-cmd'))),
    // Antrian upload Drive yang gagal.
    GDRIVE_STORE_DIR: path.resolve(envStr('WA_GDRIVE_STORE', path.join(DATA_DIR, 'gdrive-pending'))),
    GDRIVE_QUEUE_FILE: path.resolve(envStr('WA_GDRIVE_QUEUE', path.join(DATA_DIR, 'gdrive-retry-queue.json'))),

    // Berkas kecil milik proses.
    SESSION_USAGE_FILE: path.resolve(envStr('WA_SESSION_USAGE', path.join(CACHE_DIR, 'wa-session-usage.json'))),
    SESSION_MAP_FILE: path.resolve(envStr('WA_SESSION_MAP', path.join(CACHE_DIR, 'wa-hermes-sessions.json'))),
    HERMES_SESSIONS_DIR: path.resolve(envStr('HERMES_SESSIONS_DIR', path.join(HERMES_HOME, 'sessions'))),
    MEDIA_FOLDER_CACHE_FILE: path.resolve(envStr('WA_MEDIA_FOLDER_CACHE', path.join(CACHE_DIR, 'gdrive-media-folders.json'))),
    MEMORIES_DIR: path.resolve(envStr('WA_MEMORIES_DIR', path.join(HERMES_HOME, 'memories'))),

    // Interpreter Python untuk alat web (curl/jina/unduhan).
    PY_WEB_TOOLS: envStr('WA_PY_WEB_TOOLS', '') || firstExisting([
        path.join(REPO_ROOT, '.venv-web-tools', 'bin', 'python3'),
        path.join(HOME, 'web-tools-venv', 'bin', 'python3'),
        '/usr/bin/python3',
    ]),
    // Interpreter Python yang punya googleapiclient.
    PY_GOOGLE: envStr('WA_PY_GOOGLE', '') || firstExisting([
        path.join(HERMES_HOME, 'hermes-agent', 'venv', 'bin', 'python'),
        '/usr/bin/python3',
    ]) || 'python3',
    YTDLP_BIN: envStr('WA_YTDLP', '') || firstExisting([
        '/usr/local/bin/yt-dlp',
        path.join(HOME, '.local', 'bin', 'yt-dlp'),
    ]) || 'yt-dlp',

    // Biner program lain.
    FFMPEG_BIN: envStr('FFMPEG_BIN', '') || '/usr/bin/ffmpeg',
    FFPROBE_BIN: envStr('FFPROBE_BIN', '') || '/usr/bin/ffprobe',

    // Hermes Agent. Opsional: tanpa ini bot tetap jalan dengan 9Router.
    HERMES_BIN: envStr('WA_HERMES_BIN', '') || firstExisting([
        path.join(HOME, '.local', 'bin', 'hermes'),
        '/usr/local/bin/hermes',
        '/usr/bin/hermes',
    ]),
    // Skrip Google API milik Hermes. Opsional: tanpa ini upload Drive dimatikan.
    GAPI_SCRIPT: envStr('WA_GAPI_SCRIPT', '') || firstExisting([
        path.join(HERMES_HOME, 'skills', 'productivity', 'google-workspace', 'scripts', 'google_api.py'),
        path.join(REPO_ROOT, 'scripts', 'google_api.py'),
    ]),
    // Skrip pembentuk folder media di Drive.
    MEDIA_FOLDER_HELPER: envStr('WA_MEDIA_FOLDER_HELPER', '') || firstExisting([
        path.join(REPO_ROOT, 'scripts', 'gdrive-media-folder.py'),
        path.join(HOME, 'scripts', 'gdrive-media-folder.py'),
    ]),
};

/** Direktori yang harus ada sebelum proses menerima pesan. */
const REQUIRED_DIRS = [
    paths.AUTH_DIR,
    paths.DATA_DIR,
    path.dirname(paths.DB_PATH),
    paths.MEDIA_TMP_DIR,
    paths.VISION_MEDIA_DIR,
    paths.SCRATCH_MEDIA_DIR,
    paths.VIEWONCE_DIR,
    paths.CMD_DIR,
    paths.GDRIVE_STORE_DIR,
    paths.CACHE_DIR,
];

function ensureDirectories() {
    for (const dir of REQUIRED_DIRS) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

/**
 * Periksa hal yang wajib. Keluar dengan pesan jelas bila gagal, supaya
 * pemasangan baru tidak berjalan setengah hidup.
 */
function assertReady() {
    ensureDirectories();
    try {
        fs.accessSync(path.dirname(paths.DB_PATH), fs.constants.W_OK);
    } catch (_) {
        throw new Error(`Direktori basis data tidak bisa ditulis: ${path.dirname(paths.DB_PATH)}. Set WA_DATA_DIR ke folder lain.`);
    }
    if (!paths.PY_WEB_TOOLS) {
        throw new Error('Python untuk alat web tidak ditemukan. Set WA_PY_WEB_TOOLS ke path python3.');
    }
}

/** Daftar fitur opsional yang mati karena alatnya tidak ada. */
function missingOptional() {
    const missing = [];
    if (!paths.HERMES_BIN) missing.push('Hermes CLI (WA_HERMES_BIN)');
    if (!paths.GAPI_SCRIPT) missing.push('skrip Google API (WA_GAPI_SCRIPT)');
    if (!paths.MEDIA_FOLDER_HELPER) missing.push('skrip folder Drive (WA_MEDIA_FOLDER_HELPER)');
    if (!paths.YTDLP_BIN) missing.push('yt-dlp (WA_YTDLP)');
    return missing;
}

module.exports = Object.assign(paths, {
    envStr,
    firstExisting,
    ensureDirectories,
    assertReady,
    missingOptional,
    REQUIRED_DIRS,
});
