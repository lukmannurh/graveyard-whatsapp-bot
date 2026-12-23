/**
 * memory-utils.js — ranah memori terpisah Telegram vs WhatsApp + ringkasan inti
 * untuk fallback 9Router.
 *
 * Kenapa: agen WhatsApp berjalan sebagai sub-proses Hermes dengan sesi sendiri.
 * Kalau ia memakai memori global yang sama dengan Telegram, konteks dua kanal
 * bercampur. Di sini WhatsApp punya folder memori sendiri, dan Telegram punya
 * folder sendiri; akses silang hanya lewat perintah eksplisit dari Lukman.
 */

const fs = require('fs');
const path = require('path');

const HERMES_MEMORIES = '/home/agentuser/.hermes/memories';
const REALMS = {
  telegram: path.join(HERMES_MEMORIES, 'telegram'),
  whatsapp: path.join(HERMES_MEMORIES, 'whatsapp'),
};

const WA_USER_SEED = `# USER — Lukman Nur Hakim (ranah WhatsApp)
- Nama lengkap: Lukman Nur Hakim. Panggil "Lukman". Bahasa: Indonesia, profesional dan ringkas.
- Nomor master: 6282210371333 (LID WhatsApp: 42477243367613). Hanya DM dari master yang dijawab AI.
- Di grup: bot hanya menjawab kalau master men-tag bot atau me-reply pesan bot.
- Zona waktu acuan: WIB (Asia/Jakarta), UTC+7.
`;

const WA_MEMORY_SEED = `# MEMORY — Agen WhatsApp "Luke"
- Peran: sub-agen WhatsApp yang dijalankan wa-bridge (pm2). Bukan otak utama.
- Otak utama: Luke di Telegram, pemegang akses penuh VPS (pm2, deploy, config, service).
- Dilarang menjalankan perintah sistem/pm2 dari WhatsApp; eskalasi ke Telegram.
- Server: VPS lukman-server-136 (2 core, 4 GB RAM, Node 22). LLM lokal via 9Router di http://127.0.0.1:20128 (model "all-rounder").
- Media masuk: diunduh lalu diunggah ke Google Drive (folder 1q1NTRslNf4Qo4ISWMkb2V-lqlVKJ4GqS); salinan lokal disimpan 24 jam.
- Anti-delete: pesan yang ditarik dicatat (is_deleted=1) dan dilaporkan ke DM master.
- Pesan grup tersimpan di SQLite /home/agentuser/wa-data/messages.db, retensi 90 hari.
- Memori ranah Telegram: ~/.hermes/memories/telegram/ — hanya dibaca bila Lukman memintanya secara eksplisit.
`;

function ensureRealms() {
  for (const dir of Object.values(REALMS)) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (_) {}
  }
  const waUser = path.join(REALMS.whatsapp, 'USER.md');
  const waMem = path.join(REALMS.whatsapp, 'MEMORY.md');
  try { if (!fs.existsSync(waUser)) fs.writeFileSync(waUser, WA_USER_SEED, { mode: 0o600 }); } catch (_) {}
  try { if (!fs.existsSync(waMem)) fs.writeFileSync(waMem, WA_MEMORY_SEED, { mode: 0o600 }); } catch (_) {}
  // Cermin ranah Telegram: salinan sekali, supaya folder telegram/ tidak kosong
  // dan bisa dibaca agen WhatsApp saat diminta eksplisit.
  const rootMem = path.join(HERMES_MEMORIES, 'MEMORY.md');
  const rootUser = path.join(HERMES_MEMORIES, 'USER.md');
  const tgMem = path.join(REALMS.telegram, 'MEMORY.md');
  const tgUser = path.join(REALMS.telegram, 'USER.md');
  // Hermes menulis memori Telegram ke root ~/.hermes/memories/ (path hardcoded).
  // Cermin telegram/ disegarkan bila root lebih baru, supaya kedua direktori sinkron.
  try {
    for (const [from, to] of [[rootMem, tgMem], [rootUser, tgUser]]) {
      if (!fs.existsSync(from)) continue;
      const mFrom = fs.statSync(from).mtimeMs;
      const mTo = fs.existsSync(to) ? fs.statSync(to).mtimeMs : 0;
      if (mFrom > mTo) fs.copyFileSync(from, to);
    }
  } catch (_) {}
}

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; }
}

/** Buang heading & bullet kosong supaya padat saat disuntik ke prompt. */
function compact(text) {
  return String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s*$/.test(l))
    .join('\n');
}

let _cache = { at: 0, text: '' };
const CACHE_MS = 5 * 60 * 1000;

/**
 * Ringkasan memori inti untuk disuntik ke system prompt 9Router (fallback).
 * Dibatasi < 500 token (~2000 karakter) agar tidak membebani model kecil.
 */
function coreMemorySummary(maxChars = 2000) {
  if (_cache.text && Date.now() - _cache.at < CACHE_MS) return _cache.text;
  ensureRealms();
  const user = compact(readSafe(path.join(REALMS.whatsapp, 'USER.md')));
  const mem = compact(readSafe(path.join(REALMS.whatsapp, 'MEMORY.md')));
  let out = `[MEMORI INTI — RANAH WHATSAPP]\n${user}\n${mem}`.trim();
  if (out.length > maxChars) out = `${out.slice(0, maxChars).trimEnd()}\n[...]`;
  _cache = { at: Date.now(), text: out };
  return out;
}

/** Path yang boleh dibaca/ditulis agen WhatsApp. */
function memoryPaths() {
  ensureRealms();
  return {
    whatsapp: REALMS.whatsapp,
    telegram: REALMS.telegram,
    whatsappMemory: path.join(REALMS.whatsapp, 'MEMORY.md'),
    whatsappUser: path.join(REALMS.whatsapp, 'USER.md'),
    telegramMemory: path.join(REALMS.telegram, 'MEMORY.md'),
    telegramUser: path.join(REALMS.telegram, 'USER.md'),
  };
}

/** Deteksi permintaan eksplisit untuk membuka ranah Telegram. */
function wantsTelegramMemory(text) {
  const t = String(text || '').toLowerCase();
  return /(catatan|memori|memory|ingatan).{0,20}(telegram)|\btelegram\b.{0,20}(catatan|memori|memory)/i.test(t);
}

module.exports = { ensureRealms, coreMemorySummary, memoryPaths, wantsTelegramMemory, REALMS };
