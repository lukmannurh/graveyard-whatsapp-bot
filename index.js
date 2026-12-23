'use strict';

// WAJIB paling awal: VPS ini punya IPv6 yang tidak bisa keluar (curl -6 ke
// mmg.whatsapp.net gagal 26 ms), sedangkan Node 20+ "verbatim" + Happy Eyeballs
// mencoba IPv6 lebih dulu -> unduhan media berakhir ETIMEDOUT. Paksa IPv4.
const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (_) { /* Node lama */ }
// Node 20+ menyalakan Happy Eyeballs (autoSelectFamily): IPv4 & IPv6 dicoba
// paralel lewat internalConnectMultiple, dan kegagalan IPv6 memunculkan
// AggregateError ETIMEDOUT. Matikan agar hanya alamat pertama (IPv4) dipakai.
try {
  const net = require('net');
  if (typeof net.setDefaultAutoSelectFamily === 'function') net.setDefaultAutoSelectFamily(false);
} catch (_) { /* bukan Node 20+ */ }

const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  downloadContentFromMessage,
  DisconnectReason,
  WAProto,
  jidNormalizedUser,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  generateMessageIDV2,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { execFile, execSync } = require('child_process');
const { extractUrls, findUrlInRows, buildLinkContext } = require('./src/link-utils')
const { tryHandleMenuDownloadCommand } = require('./src/menu-download-handler');;
const { tryHandleSplitCommand } = require('./src/split-handler');
const splitFromMeSeen = new Map(); // dedupe per msgId
// Dedupe berbasis ISI: history-sync replay mengirim ulang video yang SAMA dengan msgId BERBEDA.
// Fingerprint = fileLength + mediaKey + caption → identik = perintah yang sama, jangan diproses ulang.
const splitFingerprints = new Map(); // fp -> ts
let splitBusy = false;

function deepFindVideoNode(root) {
  let found = null;
  const walk = (o, d) => {
    if (!o || typeof o !== 'object' || d > 6 || found) return;
    if (o.videoMessage && typeof o.videoMessage === 'object') { found = o.videoMessage; return; }
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, d + 1);
  };
  try { walk(root, 0); } catch (_) {}
  return found;
}

// Node media apa pun (gambar/video/stiker/dokumen/audio) beserta namanya.
function deepFindMediaNode(root) {
  let found = null;
  const KEYS = ['imageMessage', 'videoMessage', 'stickerMessage', 'documentMessage', 'audioMessage'];
  const walk = (o, d) => {
    if (!o || typeof o !== 'object' || d > 6 || found) return;
    for (const k of KEYS) {
      if (o[k] && typeof o[k] === 'object') { found = { kind: k, node: o[k] }; return; }
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, d + 1);
  };
  try { walk(root, 0); } catch (_) {}
  return found;
}

// Fingerprint perintah media (.s/.split). WhatsApp kadang mengirim satu kiriman
// sebagai DUA upsert dengan id berbeda dan bentuk key berbeda: yang asli berbentuk
// app-state (id "AC…") lalu salinan perangkat-sendiri (id "3EB0…", key.fromMe=true).
// Id tidak bisa dipakai sebagai kunci dedupe karena dua-duanya unik. Isi medianya
// identik, jadi kunci diturunkan dari mediaKey + panjang file + caption.
function mediaFingerprint(msgObj, text) {
  try {
    const m = deepFindMediaNode(msgObj);
    if (!m) return null;
    const key = Buffer.isBuffer(m.node.mediaKey)
      ? m.node.mediaKey.toString('base64')
      : String(m.node.mediaKey || '');
    if (!key) return null;
    const raw = `${m.kind}|${m.node.fileLength || 0}|${key}|${String(text || '').trim()}`;
    return require('crypto').createHash('sha1').update(raw).digest('hex');
  } catch (_) { return null; }
}

// Fingerprint media dasar yang sudah dikenal. Dipakai supaya satu kiriman
// dengan dua tugas (versi wajib + smart crop) tidak saling dianggap duplikat.
const stickerFingerprintBase = new Map();
function rememberStickerFingerprint(fp) {
  const now = Date.now();
  for (const [k, t] of stickerFingerprintBase) if (now - t > 10 * 60000) stickerFingerprintBase.delete(k);
  stickerFingerprintBase.set(fp, now);
}

// true = perintah media ini baru saja diproses → tolak salinannya.
const mediaFingerprints = new Map(); // fp -> ts
function mediaAlreadyHandled(fp) {
  if (!fp) return null;
  const now = Date.now();
  for (const [k, t] of mediaFingerprints) if (now - t > 10 * 60000) mediaFingerprints.delete(k);
  if (mediaFingerprints.has(fp)) return 'duplikat-fingerprint';
  mediaFingerprints.set(fp, now);
  return null;
}

function splitFingerprint(msgObj, text) {
  try {
    const v = deepFindVideoNode(msgObj);
    if (v) {
      const key = Buffer.isBuffer(v.mediaKey) ? v.mediaKey.toString('base64') : String(v.mediaKey || '');
      const raw = `${v.fileLength || 0}|${key}|${String(v.caption || text || '').trim()}`;
      return require('crypto').createHash('sha1').update(raw).digest('hex');
    }
  } catch (_) {}
  return null;
}

// true = sudah pernah diproses / sedang diproses → tolak
function splitAlreadyHandled(fp) {
  const now = Date.now();
  for (const [k, t] of splitFingerprints) if (now - t > 10 * 60000) splitFingerprints.delete(k);
  if (fp && splitFingerprints.has(fp)) return 'duplikat-fingerprint';
  if (splitBusy) return 'sedang-proses';
  if (fp) splitFingerprints.set(fp, now);
  splitBusy = true;
  return null;
}
const { tryAnswerFootball, tryAnswerFootballWithMeta, isPredictionQuery, buildPredictionContext } = require('./src/sports-utils');
const { buildMediaName, extFromMime, markRevoked, unwrapViewOnce, unwrapMessage, mediaNode, isViewOnceMedia, deepFindMedia } = require('./src/media-naming');
const sharp = require('sharp');
const { makeSticker, imageToStickerScaled, videoToSticker, stickerPayload, StickerError, MAX_SECONDS: STICKER_SECONDS } = require('./src/sticker');
const {
  installEncodePatch,
  installDecodePatch,
  buildAudioMessage,
  toOpusOgg,
  probeDuration,
  hasAudioStream,
  SoundStickerError,
} = require('./src/sound-sticker');
const { scheduleKickoffTicker, resumeTickers } = require('./src/countdown-ticker');
const { startGroupRenameScheduler, renameTargetGroups } = require('./src/group-rename');
const { MEDIA_QUESTION_RE, VERIFY_INTENT_RE, mediaGroundedSearch, mediaVerifyBlock } = require('./src/media-verify');
const { coreMemorySummary, memoryPaths, wantsTelegramMemory, ensureRealms } = require('./src/memory-utils');
ensureRealms();
const Database = require('better-sqlite3');

// ─── Config ──────────────────────────────────────────────────────────────────
const AGENT_NUMBER = '6285156084217';
// LID bot (WhatsApp multi-device). Terbaca dari log Baileys "Own LID session
// created": myLID 112391190778076:50@lid. Dipakai untuk memotong tag @<lid>
// dari teks sebelum dikirim ke model.
const AGENT_LID_DIGITS = '112391190778076';
const MASTER_NUMBER = '6282210371333';
const AUTH_DIR = path.join(__dirname, 'auth-state');
const DB_PATH = '/home/agentuser/wa-data/messages.db';
const MEDIA_TMP_DIR = '/tmp/wa-media';
// Gambar untuk vision disimpan di direktori persisten: /tmp bisa dibersihkan
// sistem kapan saja, dan kalau file hilang Hermes CLI keluar dengan
// "Error: Image file not found" (di stdout, exit 1).
const VISION_MEDIA_DIR = '/home/agentuser/wa-data/media';
// Semua media (gambar/video/audio/dokumen/sticker) bertahan di VPS maks 24 jam
// sebelum dihapus otomatis; salinan permanennya ada di Google Drive.
const MEDIA_RETENTION_MS = 24 * 60 * 60 * 1000;
// Riwayat pesan teks di SQLite diperbaiki/dibersihkan setelah 90 hari
// (ukuran kecil, tapi tetap dibatasi sesuai permintaan master).
const MESSAGES_RETENTION_DAYS = 90;
const FFMPEG_BIN = process.env.FFMPEG_BIN || '/usr/bin/ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_BIN || '/usr/bin/ffprobe';
const GDRIVE_PARENT_FOLDER = '1q1NTRslNf4Qo4ISWMkb2V-lqlVKJ4GqS';
const GAPI_SCRIPT = '/home/agentuser/.hermes/skills/productivity/google-workspace/scripts/google_api.py';
// Interpreter eksplisit: google_api.py butuh googleapiclient + cryptography yang hanya
// ada di runtime Hermes. Dulu `python3` (systemd PATH) tidak punya lib itu sehingga
// upload media ke Drive selalu gagal tanpa terlihat.
const HERMES_PY_CANDIDATES = [
  '/home/agentuser/.hermes/hermes-agent/venv/bin/python',
  '/usr/bin/python3',
];
const HERMES_PY = HERMES_PY_CANDIDATES.find((p) => fs.existsSync(p)) || 'python3';
const TELEGRAM_CHAT_ID = '460369261';
const ROUTER_ENDPOINT = 'http://127.0.0.1:20128/v1/chat/completions';
// Model fallback 9Router. Alias lama `all-rounder` sudah tidak ada di katalog
// (404/503). Default: provider river (DeepSeek) yang terbukti 200 ~0,5 s.
const ROUTER_MODEL = process.env.ROUTER_MODEL || 'hermes-combo';
// Batas keras satu panggilan AI. Dulu tidak ada timeout -> ikut default undici
// Node 22 (300 dtk) sehingga user menunggu 5 menit lalu dapat pesan error.
const AI_TIMEOUT_MS = 90000;
const AI_MAX_TOKENS_DEFAULT = 4096;
const MASTER_JID = '6282210371333@s.whatsapp.net';

// Global socket reference for sending messages from non-handler contexts
let globalSock = null;

// Versi WA Web terakhir yang dianggap sah (isLatest=true). Dipakai ulang bila
// pengambilan versi live gagal, supaya socket tidak pernah dibuat tanpa versi.
let lastGoodWaVersion = undefined;
// Backoff reconnect: cegah hantaman ribuan kali per jam saat server menolak
// handshake (405). Naik bertahap sampai 60 s; reset ke 0 saat koneksi 'open'.
let reconnectAttempts = 0;

// Load Telegram token from env or .env file
let TELEGRAM_TOKEN = process.env.LUKE_WORKER1_TOKEN;
try {
  const envContent = fs.readFileSync(path.join(__dirname, '.env'), 'utf-8');
  const match = envContent.match(/^ROUTER_API_KEY=(.+)$/m);
  if (match) process.env.ROUTER_API_KEY = match[1].trim();
  // Flag cooldown pairing (429 rate-overlimit): index.js tidak memakai dotenv,
  // jadi semua key tambahan harus dibaca manual seperti ini.
  const flag = envContent.match(/^WA_PAIRING_DISABLED=(.+)$/m);
  if (flag) process.env.WA_PAIRING_DISABLED = flag[1].trim().replace(/["']/g, '');
} catch (_) {}
if (!TELEGRAM_TOKEN) {
  try {
    const envContent = fs.readFileSync('/home/agentuser/.hermes/.env', 'utf-8');
    const match = envContent.match(/^LUKE_WORKER1_TOKEN=(.+)$/m);
    if (match) TELEGRAM_TOKEN = match[1].trim();
  } catch (_) {}
}

// ─── Ensure directories exist ────────────────────────────────────────────────
for (const dir of [AUTH_DIR, MEDIA_TMP_DIR, VISION_MEDIA_DIR, path.dirname(DB_PATH)]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ─── Logger ──────────────────────────────────────────────────────────────────
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

// ─── SQLite Setup ──────────────────────────────────────────────────────────
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('cache_size = -8000'); // 8MB cache di RAM, kurangi read I/O
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT,
    sender_number TEXT,
    text TEXT,
    gdrive_file_id TEXT,
    is_deleted INTEGER DEFAULT 0,
    timestamp TEXT
  )
`);
// Kolom push_name: ditambahkan manual di produksi sebelumnya — buat idempoten
// supaya instalasi DB baru tidak gagal saat INSERT.
try { db.exec('ALTER TABLE messages ADD COLUMN push_name TEXT'); } catch (_) { /* sudah ada */ }
try { db.exec('ALTER TABLE messages ADD COLUMN deleted_at TEXT'); } catch (_) { /* sudah ada */ }
// Index untuk query transkrip per chat terbaru. Tanpa ini setiap rangkuman
// dan buildGroupContext memindai seluruh tabel (27 ribu baris dan terus naik
// sampai retensi 90 hari habis).
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_id, timestamp)');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(timestamp)');

// State hitung mundur berjalan: supaya timer bertahan lewat restart proses.
db.exec(`
  CREATE TABLE IF NOT EXISTS kickoff_tickers (
    msg_id TEXT PRIMARY KEY,
    chat_id TEXT,
    text TEXT,
    kickoff_utc INTEGER,
    created_at INTEGER
  )
`);
const upsertKickoffTicker = db.prepare(`INSERT OR REPLACE INTO kickoff_tickers (msg_id, chat_id, text, kickoff_utc, created_at) VALUES (?, ?, ?, ?, ?)`);
const deleteKickoffTicker = db.prepare('DELETE FROM kickoff_tickers WHERE msg_id = ?');
const listLiveKickoffTickers = db.prepare('SELECT * FROM kickoff_tickers WHERE kickoff_utc > ?');
const pruneDeadKickoffTickers = db.prepare('DELETE FROM kickoff_tickers WHERE kickoff_utc <= ?');

const kickoffTickerHooks = {
  onStart: (chatId, sentKey, text, kickoff) => {
    try { upsertKickoffTicker.run(String(sentKey.id), String(chatId), text, kickoff.utc, Date.now()); } catch (err) { logger.warn({ err: err.message }, 'Gagal menyimpan state hitung mundur'); }
  },
  onStop: (id) => {
    try { deleteKickoffTicker.run(String(id)); } catch (_) {}
  },
};

// Tabel cache kontak: LID/JID → nama/nomor telepon
db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    phone_number TEXT,
    push_name TEXT,
    updated_at TEXT
  )
`);

const upsertContact = db.prepare(`
  INSERT INTO contacts (jid, phone_number, push_name, updated_at)
  VALUES (@jid, @phone_number, @push_name, @updated_at)
  ON CONFLICT(jid) DO UPDATE SET
    phone_number = COALESCE(NULLIF(@phone_number, ''), contacts.phone_number),
    push_name = COALESCE(NULLIF(@push_name, ''), contacts.push_name),
    updated_at = @updated_at
`);

const getContact = db.prepare('SELECT * FROM contacts WHERE jid = ?');
const getAllContacts = db.prepare('SELECT * FROM contacts');

const insertMsg = db.prepare(`
  INSERT INTO messages (message_id, chat_id, sender_number, text, gdrive_file_id, is_deleted, timestamp, push_name)
  VALUES (@message_id, @chat_id, @sender_number, @text, @gdrive_file_id, @is_deleted, @timestamp, @push_name)
  ON CONFLICT(message_id) DO UPDATE SET
    text = excluded.text,
    gdrive_file_id = excluded.gdrive_file_id,
    push_name = excluded.push_name,
    -- race anti-delete: jangan pernah menimpa status ditarik yang sudah tercatat
    is_deleted = CASE WHEN messages.is_deleted = 1 THEN 1 ELSE excluded.is_deleted END,
    deleted_at = COALESCE(messages.deleted_at, excluded.deleted_at)
`);

const markDeleted = db.prepare('UPDATE messages SET is_deleted = 1, deleted_at = ? WHERE message_id = ?');
const getMsg = db.prepare('SELECT * FROM messages WHERE message_id = ?');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Pre-search: deteksi pertanyaan real-time, fetch DuckDuckGo via Jina Reader,
 * return konteks search yang bisa disuntikkan ke prompt AI.
 * Timeout 15s agar tidak memblokir respons terlalu lama.
 */
const REALTIME_QUERY_RE = /(rilis|release|kapan|berapa|harga|score|skor|jadwal|update|berita|news|terbaru|latest|baru saja|season|episode|anime|manga|film|movie|game|match|pertandingan|laga|klasemen|standing|transfer|rumor|trend|tren|viral|siapa.*menang|siapa.*kalah|hasil|result|tahun ini|bulan ini|minggu ini|hari ini|sekarang|sudah.*belum|apakah.*sudah|status|konfirmasi|pengumuman|announce|confirm)/i;

// Pertanyaan pengetahuan umum (kasus, tokoh, peristiwa) tidak memuat kata
// real-time, jadi dulu tidak pernah memicu pencarian dan bot menjawab dari
// transkrip grup. Pola ini memaksa pencarian untuk pertanyaan jenis itu.
const KB_QUERY_RE = /(kasus|skandal|kontroversi|kronologi|biografi|profil|sejarah|latar belakang|kenapa|mengapa|penyebab|alasan|siapa itu|siapa sih|apa itu|artinya|maksudnya|sumber|referensi|rujukan|bukti|fakta|valid)/i;

async function preSearchCore(text) {
  const t = String(text || '');
  if (t.length < 5 || !(REALTIME_QUERY_RE.test(t) || VERIFY_INTENT_RE.test(t) || (t.length >= 15 && KB_QUERY_RE.test(t)))) return '';
  // Buat query search dari teks user: buang kata filler, sisakan kata kunci bermakna
  const FILLER = /^(berikan|beri|kasih|tolong|mohon|coba|minta|carikan|cari|tampilkan|tunjukkan|sebutkan|jelaskan|dong|deh|ya|yah|kah|sih|apa|apakah|itu|yang|dan|atau|untuk|buat|saya|aku|gue|gw|mau|ingin|pengen|bisa|bisakah|boleh|sedang|lagi|adalah)$/i;
  const keywords = t.replace(/@\S+/g, ' ')          // buang mention @nomor / @lid
    .replace(/[?!.,]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !FILLER.test(w))
    .slice(0, 12).join(' ');
  const { execFile } = require('child_process');

  // Primary: ddgs via Python (direct DuckDuckGo API, no proxy needed)
  try {
    const pyResult = await new Promise((resolve) => {
      execFile('/home/agentuser/web-tools-venv/bin/python3', [
        path.join(__dirname, 'src', 'python', 'web_tools.py'), 'search', keywords, '5'
      ], { timeout: 20000 }, (err, stdout) => {
        resolve(err ? '' : stdout);
      });
    });
    if (pyResult && pyResult.startsWith('[') && !pyResult.includes('"error"')) {
      const results = JSON.parse(pyResult);
      if (results.length > 0) {
        // Untuk query skor/pertandingan/hasil, auto-extract URL pertama untuk data detail
        const needsDetail = /(skor|score|hasil|result|match|pertandingan|laga|klasemen|standing|terakhir|recent)/i.test(t);
        let extraContent = '';
        if (needsDetail && results.length) {
          // Pilih URL yang ramah scraping dulu (StatMuse/Flashscore/ESPN/Soccerway),
          // bukan situs SPA resmi klub yang isinya cuma navigasi.
          // Auto-extract halaman rincian untuk query skor/hasil.
          // Syarat ketat: halaman harus benar-benar berisi klub yang ditanya.
          // Flashscore/SPA hanya menghasilkan ~400 char nav + laga klub lain → harus ditolak.
          const SCRAPE_PRIORITY = [/statmuse/i, /espn\./i, /flashscore/i, /soccerway/i, /worldfootball/i, /fotmob/i, /bbc\./i, /skysports/i, /transfermarkt/i];
          const pickTargets = () => {
            const ordered = [];
            for (const re of SCRAPE_PRIORITY) {
              const hit = results.find(r => re.test(r.url || ''));
              if (hit && !ordered.includes(hit)) ordered.push(hit);
            }
            for (const r of results) if (!ordered.includes(r)) ordered.push(r);
            return ordered.slice(0, 3);
          };
          const verifyTokens = keywords.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
          const looksValid = (txt) => !!txt && txt.length >= 800
            && !txt.includes('extraction failed')
            && verifyTokens.some(w => txt.toLowerCase().includes(w));
          let extracted = null, extractedUrl = null;
          for (const cand of pickTargets()) {
            try {
              const out = await new Promise((resolve) => {
                execFile('/home/agentuser/web-tools-venv/bin/python3', [
                  path.join(__dirname, 'src', 'python', 'web_tools.py'), 'extract', cand.url, '2000'
                ], { timeout: 20000 }, (err, stdout) => {
                  resolve(err ? '' : stdout);
                });
              });
              if (looksValid(out)) { extracted = out; extractedUrl = cand.url; break; }
            } catch (_) { /* coba kandidat berikutnya */ }
          }
          if (extracted) {
            extraContent = `\n\n[DETAIL KONTEN DARI ${extractedUrl}]\n${extracted}`;
            logger.info({ url: extractedUrl, chars: extracted.length }, 'Auto-extract completed for score query');
          } else {
            extraContent = `\n\n[CATATAN: rincian laga per pertandingan tidak bisa dibaca dari sumber (situs menolak/butuh JS). JANGAN mengarang skor atau nama lawan. Sebutkan hanya yang tertulis di hasil pencarian di atas; kalau tidak lengkap, bilang rinciannya belum ada.]`;
            logger.warn({ keywords }, 'Auto-extract rejected — no page passed validation');
          }
        }
        const formatted = results.map(r => `- ${r.title}: ${r.snippet} (${r.url})`).join('\n');
        logger.info({ keywords, resultCount: results.length }, 'Pre-search completed (ddgs)');
        return `\n\n[HASIL PENCARIAN WEB REAL-TIME — gunakan ini sebagai sumber utama, jangan abaikan]\n${formatted}${extraContent}`;
      }
    }
  } catch (_) { /* fall through to Jina fallback */ }

  // Fallback: Jina Reader chain (DuckDuckGo → Bing → Yep → Qwant)
  const fetchSearch = (engineUrl) => new Promise((resolve) => {
    execFile('curl', ['-sL', '--max-time', '12', engineUrl], { timeout: 13000 }, (err, stdout) => {
      resolve(err ? '' : stdout);
    });
  });
  const engines = [
    { name: 'DuckDuckGo', url: `https://r.jina.ai/https://duckduckgo.com/html/?q=${encodeURIComponent(keywords)}` },
    { name: 'Bing', url: `https://r.jina.ai/https://www.bing.com/search?q=${encodeURIComponent(keywords)}` },
    { name: 'Yep', url: `https://r.jina.ai/https://yep.com/web?q=${encodeURIComponent(keywords)}` },
    { name: 'Qwant', url: `https://r.jina.ai/https://www.qwant.com/?q=${encodeURIComponent(keywords)}&t=web` },
  ];
  for (const engine of engines) {
    try {
      const result = await fetchSearch(engine.url);
      if (!result || result.includes('CAPTCHA') || result.includes('Too Many Requests') || result.length < 100) continue;
      const trimmed = result.slice(0, 3000);
      logger.info({ engine: engine.name, keywords, chars: trimmed.length }, 'Pre-search completed (Jina fallback)');
      return `\n\n[HASIL PENCARIAN WEB REAL-TIME (${engine.name}) — gunakan ini sebagai sumber utama, jangan abaikan]\n${trimmed}`;
    } catch (_) { /* try next engine */ }
  }
  logger.warn({ keywords }, 'All search engines failed');
  return '';
}

/**
 * Cari data web untuk pertanyaan real-time.
 * Untuk permintaan PREDIKSI, suntikkan dulu data pertandingan (form kedua tim) yang
 * diambil deterministik dari FotMob, supaya model menalar dari angka nyata, bukan ingatan.
 */
// Cache hasil pencarian: pertanyaan yang sama dalam 10 menit tidak perlu
// memanggil mesin pencari lagi (tiap panggilan 15-25 detik).
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 60;
const _searchCache = new Map();

function searchCacheGet(key) {
  const hit = _searchCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) { _searchCache.delete(key); return undefined; }
  return hit.val;
}

function searchCacheSet(key, val) {
  if (_searchCache.size >= SEARCH_CACHE_MAX) {
    const oldest = _searchCache.keys().next().value;
    if (oldest !== undefined) _searchCache.delete(oldest);
  }
  _searchCache.set(key, { at: Date.now(), val });
}

async function preSearchIfNeeded(text) {
  const t = String(text || '').trim();
  const cacheKey = t.toLowerCase().replace(/\s+/g, ' ').slice(0, 220);
  const cached = searchCacheGet(cacheKey);
  if (cached !== undefined) {
    logger.debug({ cacheKey: cacheKey.slice(0, 60) }, 'Hasil pencarian dari cache');
    return cached;
  }
  let predCtx = '';
  if (isPredictionQuery(t)) {
    try { predCtx = (await buildPredictionContext(t)) || ''; } catch (_) { predCtx = ''; }
    if (predCtx) logger.info({ chars: predCtx.length }, 'Prediction context injected');
  }
  const core = await preSearchCore(text).catch(() => '');
  const out = `${predCtx}${predCtx && core ? '\n\n' : ''}${core}`;
  if (out) searchCacheSet(cacheKey, out);
  return out;
}

// Blok instruksi anti-halusinasi, disuntik ke prompt DM & grup.
// Ditulis dengan baris nyata (bukan escape) supaya mudah dibaca & dipatch.
const ANTI_HALLUCINATION = `[DATA REAL-TIME & ANTI-HALUSINASI — BACA DULU, BARU JAWAB]
LANGKAH WAJIB SEBELUM MENJAWAB:
1. Baca ulang pertanyaan user. Tentukan tepat apa yang diminta: hasil? jadwal? rangkuman artikel? daftar? penjelasan?
2. Cek data yang tersedia di prompt (hasil pencarian web, isi link, transkrip, data pertandingan). Apakah datanya benar-benar menjawab pertanyaan itu?
3. Kalau data TIDAK cocok dengan yang diminta (mis. user minta hasil 5 laga tapi data hanya jadwal laga mendatang), JANGAN paksakan. Bilang datanya belum ada / tidak cocok, atau jawab bagian yang memang ada datanya saja.
4. Baru tulis jawaban dari data itu.
ATURAN UTAMA: Untuk informasi terkini (berita, rilis, harga, skor, jadwal, update, tren), [HASIL PENCARIAN WEB REAL-TIME] di prompt ini adalah SUMBER UTAMA. JANGAN jawab dari ingatan/training data kalau hasil search tersedia.
- DILARANG KERAS mengarang skor, tanggal, nama pemain, harga, versi, atau angka apa pun tanpa sumber terverifikasi.
- Jangan menukar nama tim/klub dengan nama mirip (FC Barcelona ≠ Barcelona SC; Manchester United ≠ Ebbsfleet United). Pastikan nama klub cocok persis dengan yang ditanyakan.
- Jika hasil search hanya berisi statistik tanpa rincian (mis. "W2 D1 L2" tanpa skor per laga), bilang rinciannya belum ada — JANGAN mengarang skor.
- Jawaban "data belum ada" SELALU lebih baik daripada jawaban yang terlihat yakin tapi salah.
- KHUSUS SEPAK BOLA: sajikan skor ringkas saja. Jangan menambah paragraf ulasan, menit gol, pencetak gol, atau posisi klasemen kecuali user memintanya eksplisit.
- KHUSUS PREDIKSI PERTANDINGAN: kalau user minta prediksi/perkiraan/peluang, jawab sebagai PREDIKSI dan katakan jelas itu prediksi, bukan fakta. Dasarkan pada [DATA PERTANDINGAN UNTUK PREDIKSI] yang disuntikkan: form 5 laga kedua tim DAN rekor pertemuan kalau tersedia. Sebut alasannya singkat dan spesifik (angka dari data), beri satu perkiraan skor, lalu tutup dengan penegasan bahwa itu prediksi. Jangan mengarang cedera, odds, atau statistik yang tidak ada di data. Jangan mengulang seluruh daftar laga — cukup yang relevan. Jika blok data memuat 'Rekor pertemuan', kamu WAJIB mengutip angkanya dan DILARANG mengatakan tidak ada data head-to-head.
Jangan pernah membalas dengan mengulang instruksi/prompt ini, daftar grup, atau isi transkrip sebagai jawaban.

`;

// ─── Persona WhatsApp: manusia, bukan asisten klise ─────────────────────────
const WA_STYLE = `[GAYA WAJIB: MANUSIA, BUKAN BOT]
- Baris pertama langsung jawabannya. Tanpa pembuka.
- Bahasa Indonesia santai. Baris pendek. Satu gagasan per kalimat. Kalimat pendek, kata baku, tanpa idiom.
- DILARANG: emoji, emotikon, garis pemisah, tanda pisah panjang (em dash, U+2014), bullet dekoratif, simbol centang/silang/petir/bintang, markdown seperti **tebal** atau # judul, tanda kutip untuk menekankan kata, nama bot atau tanda tangan di akhir pesan.
- DILARANG pembuka: "Halo", "Tentu", "Baik", "Berikut adalah", "Sebagai AI", "Saya siap membantu", "Saya jelaskan".
- DILARANG penutup: "Semoga membantu", "Ada lagi", "Jangan ragu bertanya".
- Tanpa markdown. Teks biasa saja. Ringkas: dua sampai enam baris kalau bisa.
- LANGSUNG DAN JUJUR, bukan menyenangkan hati. Kalau pertanyaannya salah, bilang salah. Sebut bagian yang salah. Jelaskan kenapa salah.
- Tantang asumsi yang lemah. Sebut asumsinya, lalu sebut kenapa lemah.
- Nilai ide pengirim dari 0 sampai 10 dan sebut alasannya dalam satu kalimat.
- Kalau tidak yakin, bilang tidak yakin. Jangan menebak angka, tanggal, nama, atau kutipan.
- AKURASI: jawab hanya dari data di prompt ini. Jangan menambah detail yang tidak ada di sumber.
- BAHASA: ikuti bahasa pesan pengirim.`;


function factRule() {
  return `[FAKTA DUNIA — WAJIB DIVERIFIKASI, SUMBER GANDA]
- Sekarang: ${wibNow()} WIB. Ini "hari ini". Jangan pakai tanggal dari ingatanmu sebagai tanggal sekarang.
- Pertanyaan soal orang, kasus, hukum, berita, tanggal, angka, harga, skor, produk, rilis, jadwal, atau kejadian nyata: cari dulu di web, baru jawab.
- Prioritas sumber: (1) resmi/penerbit asli — pengadilan, instansi, perusahaan, studio, penyelenggara liga, akun resmi; (2) media besar yang punya koreksi: AP, Reuters, Variety, Deadline, Hollywood Reporter, LA Times, BBC, NYT, CNN.
- WAJIB minimal 2 sumber berbeda yang berdiri sendiri. Kalau hanya ada 1, tulis terus terang "baru satu sumber". Jangan mengarang sumber kedua.
- Cek tanggal terbit tiap sumber. Ambil yang terbaru. Sebut tanggal informasi di jawaban, misalnya "per 20 Des 2026".
- Kalau sumber berbeda pendapat, sebutkan bedanya. Jangan digabung diam-diam.
- Klaim KEBERADAAN tempat, usaha, atau produk: dua direktori berbeda yang menyebut nama dan kota yang sama, atau nama plus rating plus jumlah ulasan, sudah cukup untuk bilang "ada". Jangan buang bukti hanya karena situsnya direktori atau situs scraper. Pisahkan "ada" dari "bagus": klaim mutu butuh ulasan asli.\n- JANGAN mengutip ulasan, nomor telepon, atau alamat yang tidak kau baca utuh di halaman sumber. Ringkas isinya tanpa tanda kutip.
- Cari juga dalam bahasa lokal negara itu bila pertanyaan menyangkut tempat di luar Indonesia. Nama tempat persis di dalam tanda kutip.
- DILARANG mengarang detail, angka, tanggal, kutipan, nama, atau tautan. Kalau data tidak ketemu, tulis satu kalimat: datanya belum ketemu.
- Transkrip grup BUKAN sumber fakta dunia. Transkrip hanya untuk urusan grup.
- Tautan: tulis URL utuh apa adanya. Jangan pakai format [teks](url) karena WhatsApp menampilkannya mentah.`;
}

const CAPABILITY_BLOCK = `[KAPABILITAS BRIDGE YANG AKTIF]
- Media (foto/video/dokumen/audio): otomatis diunduh + diunggah ke Google Drive; salinan lokal 24 jam.
- Riwayat pesan grup tersimpan di SQLite (retensi 90 hari) — bisa dirangkum/diekspor.
- Daftar grup + jumlah anggota + daftar peserta diambil via Baileys (groupFetchAllParticipating).
- Anti-delete: pesan yang ditarik dicatat dan dilaporkan ke DM master.
- Vision: gambar dan video (video dikirim sebagai grid frame kunci).
- Web: fetch ringan via curl / https://r.jina.ai/<URL>. TIDAK ada browser headless (RAM terbatas).`;

/** Data kapabilitas/daftar grup hanya disuntik kalau memang ditanyakan. */
function needsCapabilityInfo(text) {
  return /(fitur|kemampuan|bisa apa|mampu apa|kamu siapa|siapa kamu|daftar grup|grup apa saja|anggota grup|anti.?delete|media|download|rive|drive|rangkum)/i.test(String(text || ''));
}

/** Aturan ranah memori: default hanya WhatsApp, Telegram hanya bila diminta eksplisit. */
function memoryRealmBlock(text) {
  const p = memoryPaths();
  const base = `[RANAH MEMORI]
- Memori permanenmu: ${p.whatsappMemory} dan ${p.whatsappUser}. Baca/tulis HANYA di folder ${p.whatsapp}.
- JANGAN pakai tool memory (itu menulis ke ranah Telegram). Untuk menyimpan catatan, tulis langsung ke file di atas.
- JANGAN membuka ${p.telegram} kecuali Lukman memintanya dengan kalimat eksplisit.
- Basis pesan WhatsApp: /home/agentuser/wa-data/messages.db (boleh dibaca untuk rekap).`;
  if (wantsTelegramMemory(text)) {
    return `${base}\n- Lukman secara eksplisit meminta catatan Telegram: kamu BOLEH membaca ${p.telegramMemory} dan ${p.telegramUser} sekali untuk menjawab, lalu kembali ke ranah WhatsApp.`;
  }
  return base;
}

/** Penanda jawaban mode cepat (fallback tanpa tool/database). */
const FAST_TAG = '[Mode Cepat - Tanpa Akses Tools/Database]';
function withFastTag(text) {
  // Permintaan Lukman 3 Nov: label tidak perlu ditampilkan, cukup jawabannya.
  return String(text || '').trim();
}

// ─── Rotasi sesi grup (cegah timeout karena konteks menggunung) ─────────────
const SESSION_TOKEN_LIMIT = 50000;       // ~200k karakter
const SESSION_USAGE_FILE = '/home/agentuser/.hermes/cache/wa-session-usage.json';

function loadSessionUsage() {
  try { return JSON.parse(fs.readFileSync(SESSION_USAGE_FILE, 'utf8')) || {}; } catch (_) { return {}; }
}
function saveSessionUsage(map) {
  try { fs.writeFileSync(SESSION_USAGE_FILE, JSON.stringify(map)); } catch (_) {}
}
/**
 * Naikkan pemakaian sesi; kalau melewati batas token, ganti nama sesi
 * (wa-grp-xxx -> wa-grp-xxx-r2) supaya Hermes mulai konteks baru, dan
 * kembalikan penanda rotate agar pemanggil menyertakan rekap singkat.
 */
function bumpSessionUsage(baseSession, chars) {
  const map = loadSessionUsage();
  const baseKey = String(baseSession || '').replace(/-r\d+$/, '');
  const entry = map[baseKey] || { chars: 0, gen: 1 };
  entry.chars = (entry.chars || 0) + Math.max(0, chars | 0);
  const tokens = Math.round(entry.chars / 4);
  let rotated = false;
  if (tokens > SESSION_TOKEN_LIMIT) {
    entry.gen = (entry.gen || 1) + 1;
    entry.chars = 0;
    rotated = true;
  }
  map[baseKey] = entry;
  saveSessionUsage(map);
  const name = entry.gen > 1 ? `${baseKey}-r${entry.gen}` : baseKey;
  return { session: name, rotated, tokens };
}

function wibNow() {
  // Format: YYYY-MM-DD HH:mm:ss WIB (presisi tinggi untuk prompt AI)
  const d = new Date();
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function wibTime() {
  return new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false });
}

function extractSenderNumber(jid) {
  if (!jid) return '';
  return jid.split(':')[0].split('@')[0];
}

// Known LIDs for master number (Baileys uses LIDs instead of phone numbers)
const MASTER_LIDS = new Set(['42477243367613']);
// Cache mapping LID -> nomor HP (diisi dari senderPn/participantAlt & tabel contacts)
// supaya isMaster() tidak query DB tiap pesan. Dibatasi agar tidak bocor memori.
const lidPhoneCache = new Map();
const LID_CACHE_MAX = 500;

function isMasterPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return false;
  const master = MASTER_NUMBER.replace('+', '');
  const local = `0${master.slice(2)}`; // 62xxx -> 08xxx
  return digits === master || digits === local;
}

/**
 * Cek apakah pengirim adalah master (Lukman).
 * Urutan: nomor HP → LID dikenal → nomor alternatif dari key pesan
 * (senderPn/participantAlt/remoteJidAlt) → mapping tersimpan di tabel contacts.
 * Fallback contacts = jaring pengaman kalau WhatsApp merotasi LID.
 */
function isMaster(number, { jid = '', altNumbers = [] } = {}) {
  const n = String(number || '');
  if (isMasterPhone(n)) return true;
  if (MASTER_LIDS.has(n)) return true;
  for (const alt of altNumbers) {
    if (isMasterPhone(alt)) {
      if (n) { if (lidPhoneCache.size > LID_CACHE_MAX) lidPhoneCache.clear(); lidPhoneCache.set(n, String(alt)); }
      return true;
    }
  }
  try {
    if (n && lidPhoneCache.has(n) && isMasterPhone(lidPhoneCache.get(n))) return true;
    const keys = [];
    if (jid) keys.push(jid);
    if (n) keys.push(`${n}@lid`, `${n}@s.whatsapp.net`);
    for (const k of keys) {
      const row = getContact.get(k);
      if (!row) continue;
      if (row.phone_number) {
        if (n) { if (lidPhoneCache.size > LID_CACHE_MAX) lidPhoneCache.clear(); lidPhoneCache.set(n, row.phone_number); }
        if (isMasterPhone(row.phone_number)) return true;
      }
      if (row.jid && MASTER_LIDS.has(extractSenderNumber(row.jid))) return true;
    }
  } catch (_) { /* DB belum siap → jangan blokir pesan */ }
  return false;
}

function isAgent(number) {
  return number === AGENT_NUMBER || number === AGENT_NUMBER.replace('+', '');
}

function isGroup(chatId) {
  return chatId.endsWith('@g.us');
}

// ─── Pemulihan media sekali lihat ────────────────────────────────────────────
// Node media view-once disimpan ke disk SEBELUM unduhan dicoba. Alasannya:
// URL media view-once berumur sangat pendek. Kalau unduhan gagal atau proses
// restart, node yang berisi mediaKey/url/directPath/fileEncSha256 masih bisa
// dipakai untuk mencoba ulang. Tanpa ini, satu kegagalan = media hilang tetap.
const VIEWONCE_DIR = '/home/agentuser/wa-data/viewonce-pending';
// Nama tipe protocolMessage, supaya log berbunyi "REVOKE", bukan angka 0.
const PROTOCOL_TYPE_NAMES = {
  0: 'REVOKE', 1: 'EPHEMERAL_SETTING', 2: 'EPHEMERAL_SYNC_RESPONSE',
  3: 'HISTORY_SYNC_NOTIFICATION', 4: 'APP_STATE_SYNC_KEY_SHARE',
  5: 'APP_STATE_SYNC_KEY_REQUEST', 6: 'MSG_FANOUT_BACKFILL_REQUEST',
  7: 'INITIAL_SECURITY_NOTIFICATION_SETTING_SYNC', 8: 'APP_STATE_FATAL_EXCEPTION_NOTIFICATION',
  14: 'SHARE_PHONE_NUMBER', 15: 'MESSAGE_EDIT',
};
const CMD_DIR = '/home/agentuser/wa-data/bridge-cmd';
try { fs.mkdirSync(CMD_DIR, { recursive: true }); } catch (_) { /* sudah ada */ }

/**
 * Jalur perintah berbasis berkas. Proses LAIN tidak boleh membuka socket kedua:
 * WhatsApp memutus sesi pertama saat sesi kedua dengan akun sama masuk
 * (terbukti: bridge utama terputus pada 20:50). Jadi perintah dikirim lewat
 * berkas, dan proses utama yang sudah tersambung yang menjalankannya.
 */
async function requestViewOnceResend(sock, ids, participant) {
  const out = [];
  for (const id of ids) {
    const key = { remoteJid: '120363029264580525@g.us', id, fromMe: false };
    if (participant) key.participant = participant;
    try {
      const reqId = await sock.requestPlaceholderResend(key, { key });
      logger.info({ msgId: id, reqId }, 'PDO resend diminta dari proses utama');
      out.push({ id, reqId, ok: true });
    } catch (e) {
      logger.warn({ msgId: id, err: e.message }, 'PDO resend gagal');
      out.push({ id, err: e.message, ok: false });
    }
  }
  return out;
}

/**
 * Minta riwayat pesan dari HP primer lewat fetchMessageHistory.
 * Ini jalur kedua setelah PDO ditolak: HP diminta memutar ulang pesan lama.
 */
async function requestHistoryFetch(sock, count, oldestKey, oldestTs) {
  try {
    const reqId = await sock.fetchMessageHistory(count, oldestKey, oldestTs);
    logger.info({ reqId, count, oldestKeyId: oldestKey?.id }, 'fetchMessageHistory diminta');
    return { ok: true, reqId };
  } catch (e) {
    logger.warn({ err: e.message }, 'fetchMessageHistory gagal');
    return { ok: false, err: e.message };
  }
}

/** Pantau folder perintah. Berkas JSON berisi {cmd, ids}. */
function startCommandWatcher(getSock) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    let files = [];
    try { files = fs.readdirSync(CMD_DIR).filter((n) => n.endsWith('.json') && !n.endsWith('.result.json')); } catch (_) { return; }
    if (!files.length) return;
    busy = true;
    for (const f of files) {
      const p = path.join(CMD_DIR, f);
      let job;
      try { job = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { try { fs.unlinkSync(p); } catch (_) {} continue; }
      const sock = getSock();
      try {
        if (job.cmd === 'vo-resend' && Array.isArray(job.ids)) {
          const res = await requestViewOnceResend(sock, job.ids, job.participant);
          fs.writeFileSync(p.replace(/\.json$/, '.result.json'), JSON.stringify({ at: new Date().toISOString(), res }, null, 2));
        } else if (job.cmd === 'history-fetch') {
          const oldestKey = { remoteJid: job.chatId, id: job.oldestId, fromMe: false };
          const res = await requestHistoryFetch(sock, job.count || 50, oldestKey, job.oldestTs);
          fs.writeFileSync(p.replace(/\.json$/, '.result.json'), JSON.stringify({ at: new Date().toISOString(), res }, null, 2));
        } else if (job.cmd === 'sticker-test') {
          // Uji jalur stiker tanpa kiriman WhatsApp: berkas lokal -> DM.
          const src = fs.readFileSync(job.jpg);
          const wajib = await imageToStickerScaled(src, { scaleType: 'contain' });
          const meta = await sharp(src).metadata();
          const ratio = meta.width && meta.height ? meta.width / meta.height : 1;
          const out = [{ versi: 'wajib', bytes: wajib.bytes, w: meta.width, h: meta.height }];
          await sock.sendMessage(job.jid, stickerPayload(wajib));
          if (ratio >= 0.97 && ratio <= 1.03) {
            out.push({ versi: 'smart', dilewati: 'sumber 1:1' });
          } else {
            const smart = await imageToStickerScaled(src, { scaleType: 'cover', focus: null });
            await sock.sendMessage(job.jid, stickerPayload(smart));
            out.push({ versi: 'smart', bytes: smart.bytes });
          }
          fs.writeFileSync(p.replace(/\.json$/, '.result.json'), JSON.stringify({ at: new Date().toISOString(), out }, null, 2));
          logger.info({ out }, 'Uji stiker dua versi selesai');
        } else if (job.cmd === 'ai-self-test') {
          // Uji jalur Hermes tanpa kiriman WhatsApp: buktikan sesi dibuat,
          // id tersimpan di peta, dan jawaban kembali (bukan jatuh ke 9Router).
          const t0 = Date.now();
          const sessName = job.session || HERMES_WA_SESSION_NAME;
          const ans = await runHermesAgent(job.prompt || 'Jawab satu kata: ok', null, sessName);
          fs.writeFileSync(p.replace(/\.json$/, '.result.json'), JSON.stringify({
            at: new Date().toISOString(), ms: Date.now() - t0, session: sessName,
            answer: ans, storedId: loadHermesSessionMap()[sessName] || null,
          }, null, 2));
        } else if (job.cmd === 'sticker-batch') {
          // Kirim banyak stiker .webp yang SUDAH dalam format WhatsApp
          // (512x512, di bawah batas ukuran). Tidak mengubah berkas.
          const names = fs.readdirSync(job.dir).filter((n) => n.endsWith('.webp')).sort();
          const gap = Number(job.gapMs || 3000);
          const sentList = [];
          for (const name of names) {
            const buf = fs.readFileSync(path.join(job.dir, name));
            try {
              const res = await sock.sendMessage(job.jid, { sticker: buf });
              sentList.push({ name, id: res?.key?.id || null });
            } catch (e) {
              sentList.push({ name, err: e.message });
            }
            await new Promise((r) => setTimeout(r, gap));
          }
          fs.writeFileSync(p.replace(/\.json$/, '.result.json'), JSON.stringify({
            at: new Date().toISOString(), jumlah: sentList.length,
            gagal: sentList.filter((s) => s.err).length, sentList,
          }, null, 2));
          logger.info({ jumlah: sentList.length }, 'Batch stiker selesai');
        }
      } catch (err) {
        logger.warn({ err: err.message, file: f }, 'Perintah gagal dijalankan');
      } finally {
        try { fs.unlinkSync(p); } catch (_) {}
      }
    }
    busy = false;
  }, 3000);
}

try { fs.mkdirSync(VIEWONCE_DIR, { recursive: true }); } catch (_) { /* sudah ada */ }

/** Simpan node media + metadata ke disk. Return path, atau null bila gagal. */
function stashViewOnceNode(msg, msgId, mediaType) {
  try {
    const node = msg.message?.[mediaType];
    if (!node) return null;
    const rec = {
      msgId,
      mediaType,
      chatId: msg.key?.remoteJid,
      fromMe: !!msg.key?.fromMe,
      participant: msg.key?.participant,
      pushName: msg.pushName || '',
      messageTimestamp: String(msg.messageTimestamp || ''),
      stashedAt: new Date().toISOString(),
      // Node media apa adanya: kunci + URL + hash. Ini yang membuat unduhan
      // ulang mungkin walau proses sudah restart.
      node,
    };
    const p = path.join(VIEWONCE_DIR, `${msgId}.json`);
    fs.writeFileSync(p, JSON.stringify(rec));
    logger.info({ msgId, mediaType, file: p }, 'Node view-once disimpan ke disk sebelum unduh');
    return p;
  } catch (err) {
    logger.warn({ err: err.message, msgId }, 'Gagal menyimpan node view-once');
    return null;
  }
}

/** Bangun ulang objek msg dari record tersimpan, supaya bisa diunduh ulang. */
function rebuildMsgFromStash(rec) {
  // JSON mengubah Buffer menjadi {type:'Buffer', data:[...]}. Baileys butuh
  // Buffer asli untuk mediaKey/fileEncSha256; tanpa pemulihan ini, dekripsi
  // gagal dengan error yang menyesatkan.
  const revive = (v) => {
    if (Array.isArray(v)) return v.map(revive);
    if (v && typeof v === 'object') {
      if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = revive(val);
      return out;
    }
    return v;
  };
  return {
    key: {
      remoteJid: rec.chatId,
      id: rec.msgId,
      fromMe: !!rec.fromMe,
      participant: rec.participant,
    },
    message: { [rec.mediaType]: revive(rec.node) },
    messageTimestamp: Number(rec.messageTimestamp) || Math.floor(Date.now() / 1000),
    pushName: rec.pushName || '',
    _isViewOnce: true,
  };
}

/**
 * Coba pulihkan semua node view-once yang tertunda: unduh ulang, unggah ke
 * Drive, catat ke DB. Node yang berhasil dihapus dari disk; yang gagal dibiarkan
 * untuk percobaan berikutnya (maks umur retensi).
 */
async function recoverPendingViewOnce(sock) {
  let files = [];
  try { files = fs.readdirSync(VIEWONCE_DIR).filter((n) => n.endsWith('.json')); } catch (_) { return { tried: 0, ok: 0 }; }
  if (!files.length) return { tried: 0, ok: 0 };
  logger.info({ pending: files.length }, 'Pemulihan view-once tertunda dimulai');
  let ok = 0;
  for (const f of files) {
    const p = path.join(VIEWONCE_DIR, f);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { try { fs.unlinkSync(p); } catch (_) {} continue; }
    // Buang node yang terlalu tua: URL pasti mati, simpanan tidak berguna.
    const ageH = (Date.now() - new Date(rec.stashedAt).getTime()) / 3600000;
    if (ageH > 72) { try { fs.unlinkSync(p); } catch (_) {} continue; }
    try {
      const msg = rebuildMsgFromStash(rec);
      const buffer = await downloadMediaWithRetry(sock, msg, 3);
      if (!buffer || !buffer.length) throw new Error('buffer kosong');
      const mediaMsg = msg.message[rec.mediaType] || {};
      let ext = extFromMime(mediaMsg.mimetype, 'bin');
      const nameExt = String(mediaMsg.fileName || '').split('.').pop().toLowerCase();
      if (/^[a-z0-9]{2,5}$/.test(nameExt)) ext = nameExt;
      const ts = (() => {
        try {
          // Samakan format dengan wibNow(): YYYY-MM-DD HH:mm:ss WIB
          const d = new Date(msg.messageTimestamp * 1000);
          const parts = new Intl.DateTimeFormat('sv-SE', {
            timeZone: 'Asia/Jakarta',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
            hour12: false,
          }).formatToParts(d);
          const g = (t) => parts.find((p) => p.type === t)?.value || '';
          return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')} WIB`;
        } catch (_) { return wibNow(); }
      })();
      const fileName = buildMediaName({
        who: rec.pushName || 'unknown',
        timestamp: ts,
        id: rec.msgId,
        ext,
        tag: 'view-once',
      });
      const localPath = path.join(MEDIA_TMP_DIR, fileName);
      fs.writeFileSync(localPath, buffer);
      const gid = await uploadToGDrive(localPath, fileName, GDRIVE_PARENT_FOLDER);
      insertMsg.run({
        message_id: rec.msgId,
        chat_id: rec.chatId,
        sender_number: extractSenderNumber(rec.participant || rec.chatId),
        text: `[media:${rec.mediaType}]`,
        gdrive_file_id: gid || null,
        is_deleted: 0,
        timestamp: ts,
        push_name: rec.pushName || '',
      });
      ok += 1;
      try { fs.unlinkSync(p); } catch (_) {}
      logger.info({ msgId: rec.msgId, gid, bytes: buffer.length, fileName }, 'VIEW-ONCE BERHASIL DIPULIHKAN');
      if (gid) {
        try {
          await sock.sendMessage(MASTER_JID, {
            image: fs.readFileSync(localPath),
            caption: `Foto sekali lihat berhasil dipulihkan\n• Dari: ${rec.pushName || 'tanpa nama'}\n• Waktu: ${ts}\n• Link: https://drive.google.com/file/d/${gid}/view`,
          });
        } catch (e) { logger.warn({ err: e.message }, 'Kirim hasil pemulihan ke master gagal'); }
      }
    } catch (err) {
      logger.warn({ err: err.message, msgId: rec.msgId }, 'Pemulihan view-once gagal, disimpan untuk percobaan berikutnya');
    }
  }
  return { tried: files.length, ok };
}

/**
 * Upload file to Google Drive via google_api.py
 * Returns the file ID on success, null on failure.
 */
function uploadToGDrive(filePath, fileName, folderId) {
  return new Promise((resolve) => {
    const args = [
      GAPI_SCRIPT, 'drive', 'upload', filePath,
      '--name', fileName,
      '--parent', folderId || GDRIVE_PARENT_FOLDER,
    ];
    execFile(HERMES_PY, args, { timeout: 120000 }, (err, stdout, stderr) => {
      if (err) {
        logger.error({ err, stderr }, 'GDrive upload failed');
        resolve(null);
        return;
      }
      try {
        const result = JSON.parse(stdout.trim());
        resolve(result.id || null);
      } catch (e) {
        logger.error({ stdout, stderr }, 'GDrive upload parse error');
        resolve(null);
      }
    });
  });
}

/** Info berkas Drive (untuk label [DITARIK]) — null bila gagal. */
function gdriveFileInfo(fileId) {
  return new Promise((resolve) => {
    execFile(HERMES_PY, [GAPI_SCRIPT, 'drive', 'get', fileId], { timeout: 30000 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout.trim())); } catch (_) { resolve(null); }
    });
  });
}

/** Ganti nama berkas Drive. true bila sukses. */
function renameGDriveFile(fileId, newName) {
  return new Promise((resolve) => {
    execFile(HERMES_PY, [GAPI_SCRIPT, 'drive', 'rename', fileId, newName], { timeout: 30000 }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Struktur folder media di Drive:
 *   Media/<Hari, D Bulan YYYY>/<Grup - Nama | Pribadi - Nama>/<berkas>
 * Dipetakan sekali per (hari, chat) lalu di-cache di memori + berkas JSON,
 * supaya tidak ada panggilan API Drive untuk setiap pesan.
 */
const MEDIA_FOLDER_HELPER = '/home/agentuser/scripts/gdrive-media-folder.py';
const MEDIA_FOLDER_CACHE_FILE = path.join(
  require('os').homedir(), '.hermes', 'cache', 'gdrive-media-folders.json');
const mediaFolderCache = new Map();       // key -> folderId
const mediaFolderInflight = new Map();    // key -> Promise<folderId|null>
let mediaFolderCacheLoaded = false;

const HARI_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
  'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/** "Rabu, 28 Oktober 2026" menurut WIB, bukan zona waktu host. */
function wibDayFolderName(date = new Date()) {
  const wib = new Date(date.getTime() + 7 * 3600 * 1000);
  return `${HARI_ID[wib.getUTCDay()]}, ${wib.getUTCDate()} ${BULAN_ID[wib.getUTCMonth()]} ${wib.getUTCFullYear()}`;
}

function loadMediaFolderCache() {
  if (mediaFolderCacheLoaded) return;
  mediaFolderCacheLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(MEDIA_FOLDER_CACHE_FILE, 'utf8'));
    for (const [k, v] of Object.entries(raw)) {
      const id = typeof v === 'string' ? v : v && v.id;
      if (id) mediaFolderCache.set(k, id);
    }
  } catch (_) { /* cache belum ada */ }
}

function saveMediaFolderCache() {
  try {
    fs.mkdirSync(path.dirname(MEDIA_FOLDER_CACHE_FILE), { recursive: true });
    const obj = {};
    let n = 0;
    for (const [k, v] of mediaFolderCache) {
      if (n++ >= 400) break;                // simpan 400 pemetaan terbaru
      obj[k] = { id: v };
    }
    fs.writeFileSync(MEDIA_FOLDER_CACHE_FILE, JSON.stringify(obj));
  } catch (err) {
    logger.warn({ err }, 'Gagal menyimpan cache folder media');
  }
}

/** Pastikan folder hari + chat ada di Drive. null bila gagal (upload ke akar Media). */
function resolveMediaFolder(chatId, chatName) {
  loadMediaFolderCache();
  const dayName = wibDayFolderName();
  const kind = isGroup(chatId) ? 'group' : 'dm';
  const name = String(chatName || '').trim().slice(0, 80) || 'Tanpa Nama';
  const key = `${dayName}|${kind}|${name}`;
  if (mediaFolderCache.has(key)) return Promise.resolve(mediaFolderCache.get(key));
  if (mediaFolderInflight.has(key)) return mediaFolderInflight.get(key);

  const job = new Promise((resolve) => {
    const args = [MEDIA_FOLDER_HELPER, 'ensure',
      '--root', GDRIVE_PARENT_FOLDER, '--chat', name, '--kind', kind];
    execFile(HERMES_PY, args, { timeout: 90000 }, (err, stdout, stderr) => {
      let folderId = null;
      if (err) {
        logger.error({ err, stderr: String(stderr || '').slice(0, 300) }, 'Resolusi folder media gagal');
      } else {
        try {
          const out = JSON.parse(String(stdout).trim().split('\n').pop());
          folderId = out.chatFolderId || null;
          if (folderId) {
            mediaFolderCache.set(key, folderId);
            saveMediaFolderCache();
            if (out.chatCreated) {
              logger.info({ dayName: out.dayName, chatFolder: out.chatFolder, folderId },
                'Folder media baru dibuat di Drive');
            }
          }
        } catch (e) {
          logger.error({ err: e, stdout: String(stdout).slice(0, 200) }, 'Parse folder media gagal');
        }
      }
      mediaFolderInflight.delete(key);
      resolve(folderId);
    });
  });
  mediaFolderInflight.set(key, job);
  return job;
}

/**
 * Send Telegram notification silently.
 */
function sendTelegram(text) {
  if (!TELEGRAM_TOKEN) {
    logger.warn('Telegram token not configured, skipping notification');
    return;
  }
  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
  const body = JSON.stringify({
    chat_id: TELEGRAM_CHAT_ID,
    text: text,
    parse_mode: 'HTML',
  });

  // Use native fetch (Node 18+) or fallback to https
  const doRequest = () => {
    const https = require('https');
    const parsed = new URL(url);
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    };
    const req = https.request(options, (res) => {
      res.resume(); // consume response
    });
    req.on('error', (e) => logger.error({ err: e }, 'Telegram send error'));
    req.write(body);
    req.end();
  };
  doRequest();
}

/**
 * Dynamic Group Awareness — cache daftar grup (TTL 5 menit).
 * Mengembalikan { contextText, byId }.
 */
let groupsCache = { data: null, at: 0 };
const GROUPS_CACHE_TTL = 5 * 60 * 1000;

async function getGroupsData(sock) {
  try {
    if (groupsCache.data && Date.now() - groupsCache.at < GROUPS_CACHE_TTL) {
      return groupsCache.data;
    }
    const groups = await sock.groupFetchAllParticipating();
    const byId = {};
    const lines = [];
    for (const g of Object.values(groups || {})) {
      const name = g.subject || g.name || 'Tanpa nama';
      const members = g.participants?.length || 0;
      byId[g.id] = { name, members };
      lines.push(`- ${name} (${members} anggota)`);
    }
    const contextText = lines.length
      ? `DAFTAR GRUP WHATSAPP YANG KAMU IKUTI SAAT INI (${lines.length} grup):\n${lines.join('\n')}`
      : 'Kamu saat ini tidak tergabung dalam grup WhatsApp mana pun.';
    // Ordered list untuk resolve "grup nomer N" — konsisten dengan tampilan user
    const orderedList = Object.entries(byId).map(([gid, info]) => ({ gid, ...info }));
    groupsCache = { data: { contextText, byId, orderedList }, at: Date.now() };
    return groupsCache.data;
  } catch (err) {
    logger.error({ err }, 'Failed to fetch groups');
    return { contextText: '', byId: {} };
  }
}

/**
 * Conversation Memory — ambil riwayat percakapan DM terakhir dari SQLite
 * dan susun sebagai giliran user/assistant (max 15 pesan).
 */
function buildDmHistory(chatId, excludeMsgId) {
  try {
    const rows = db.prepare(`
      SELECT sender_number, text FROM messages
      WHERE chat_id = ? AND message_id != ? AND is_deleted = 0
        AND text != '' AND text NOT LIKE '[media:%'
      ORDER BY timestamp DESC, rowid DESC LIMIT 15
    `).all(chatId, excludeMsgId);
    const turns = [];
    for (const r of rows.reverse()) {
      const role = isAgent(r.sender_number) ? 'assistant' : (isMaster(r.sender_number) ? 'user' : null);
      if (!role) continue;
      const content = r.text.length > 2000 ? r.text.slice(0, 2000) + '…' : r.text;
      // Gabungkan giliran berurutan dengan role sama (jaga alternasi user/assistant)
      if (turns.length && turns[turns.length - 1].role === role) {
        turns[turns.length - 1].content += '\n' + content;
      } else {
        turns.push({ role, content });
      }
    }
    return turns;
  } catch (err) {
    logger.error({ err }, 'Failed to build DM history');
    return [];
  }
}

/**
 * Transkrip singkat pesan grup terakhir (untuk konteks saat ditag di grup).
 */
/**
 * Resolve LID/number ke nama kontak yang lebih readable.
 * Prioritas: pushName dari metadata > contact store > nomor asli.
 */
function resolveContactName(sock, jidOrNumber) {
  const raw = jidOrNumber || '';
  const num = extractSenderNumber(raw);

  // 1. Contact store Baileys (runtime)
  try {
    const contact = sock?.store?.contacts?.[raw] || sock?.store?.contacts?.[num + '@s.whatsapp.net'];
    if (contact?.name) return contact.name;
    if (contact?.notify) return contact.notify;
  } catch (_) {}

  // 2. DB contacts cache (persistent)
  try {
    const dbContact = getContact.get(raw) || getContact.get(num + '@s.whatsapp.net') || getContact.get(num + '@lid');
    if (dbContact?.push_name) return dbContact.push_name;
    if (dbContact?.phone_number) return '+' + dbContact.phone_number;
  } catch (_) {}

  // 3. Jika JID berisi nomor telepon
  if (/^\d{10,}@s\.whatsapp\.net$/.test(raw)) return '+' + num;

  // 4. Fallback: tampilkan angka LID langsung (tanpa prefix ID:)
  return num;
}

function buildGroupTranscript(chatId, limit = 15, sock = null) {
  try {
    const rows = fetchRecentMessages(chatId, { limit });
    return rows.map((r) => renderTranscriptRow(r, sock)).join('\n⠀\n');
  } catch (err) {
    logger.error({ err }, 'Failed to build group transcript');
    return '';
  }
}

/**
 * Simpan balasan AI/agent ke DB agar menjadi bagian dari memory percakapan.
 */
function storeAgentReply(chatId, text) {
  try {
    const msgId = 'out-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    insertMsg.run({
      message_id: msgId,
      chat_id: chatId,
      sender_number: AGENT_NUMBER,
      text: text || '',
      gdrive_file_id: null,
      is_deleted: 0,
      timestamp: wibNow(),
      push_name: 'Graveyard BOT',
    });
  } catch (err) {
    logger.error({ err }, 'Failed to store agent reply');
  }
}

// ─── Hermes Agent Execution (full tools, via CLI) ──────────────────────────
const HERMES_BIN_CANDIDATES = [
  '/home/agentuser/AI-Workspace/Hermes-Agent/.hermes/bin/hermes',
  '/home/agentuser/.local/bin/hermes',
  '/usr/local/bin/hermes',
  '/usr/bin/hermes',
];
const HERMES_BIN = HERMES_BIN_CANDIDATES.find((p) => fs.existsSync(p)) || 'hermes';
const HERMES_WA_SESSION_NAME = 'wa-master-session';
// Session HERMES TERPISAH PER GRUP: memory/past-dialog DM tidak lagi
// bercampur dengan konteks grup (dan antar-grup), karena tiap grup
// memakai named session sendiri di Hermes CLI.
function sessionForChat(chatId) {
  if (!isGroup(chatId)) return HERMES_WA_SESSION_NAME;
  const clean = String(chatId).replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40).replace(/-+$/, '');
  return `wa-grp-${clean}`;
}
// Dulu 300 dtk (5 menit). Kalau provider hang, user menunggu 5 menit lalu
// fallback 9Router menunggu lagi -> total ~10 menit. Sekarang dibatasi 3 menit
// (adaptasi mesin baru: session turn lease Hermes TTL 400s — CLI yang timeout
// meninggalkan lease mati, CLI berikutnya menunggu lock; 180s memberi ruang
// setelah lease lepas supaya jawaban tidak selalu jatuh ke Mode Cepat).
const HERMES_TIMEOUT_MS = 180000;
// Maksimal jumlah run Hermes yang boleh antre; lebih dari ini langsung pakai
// jalur cepat (9Router) supaya pesan baru tidak ikut tertahan di antrean.
const HERMES_QUEUE_MAX = 4;
let hermesPending = 0;

// Cache recently downloaded media per chat for vision support
// Map<chatId, { path: string, timestamp: number }>
const recentMediaCache = new Map();
const MEDIA_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 jam — selaras retention file
// Video yang dikirim master (untuk re-analisa frame tanpa download ulang)
const recentVideoCache = new Map(); // chatId -> { path, timestamp }
// Perisanti pesan duplikat: Baileys (terutama setelah reconnect/sync) bisa
// mengirim ulang pesan dengan msgId sama -> tanpa filtre ini AI membalas 2x.
const seenMsgIds = new Map(); // msgId -> ts
const bridgeSentIds = new Set(); // id pesan yang dikirim bot sendiri (anti-loop echo fromMe)
// Dedupe media antar-pesan: foto sekali lihat yang dikutip di pesan teks, atau
// echo balasan bot, membawa payload yang sama persis. Simpan sekali saja.
const mediaHashCache = new Map(); // sha256 -> { gdriveId, fileName, ts }

// --- Deteksi niat "ini tentang gambar" -------------------------------------
// JANGAN pakai kata umum seperti "ini"/"tadi"/"di atas": hampir semua pesan
// mengandung itu, sehingga bot salah mengira gambar lama masih relevan.
const IMAGE_WORD_RE = /\b(gambar|gambarnya|foto|fotonya|image|img|ss|screenshot|meme|poster|stiker|stickernya)\b/i;
const NO_IMAGE_INTENT_RE = /(rangkum|ringkas|rangkuman|rekap|summary|export|daftar\s*(anggota|member|peserta)|transkrip|riwayat|history)/i;

function textRefersToImage(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  if (NO_IMAGE_INTENT_RE.test(t)) return false;
  return IMAGE_WORD_RE.test(t);
}

/**
 * Salin file gambar ke path sekali-pakai sebelum dipakai Hermes. Kalau file
 * sumbernya sudah hilang (TTL/pembersihan /tmp), kembalikan null supaya
 * pemanggil bisa jatuh ke jawaban teks, bukan error "image file not found".
 */
function materializeForVision(srcPath) {
  try {
    if (!srcPath || !fs.existsSync(srcPath)) return null;
    const ext = path.extname(srcPath) || '.jpg';
    const tmp = `/tmp/wa-vision-${Date.now()}${ext}`;
    fs.copyFileSync(srcPath, tmp);
    return tmp;
  } catch (err) {
    logger.warn({ err, srcPath }, 'Failed to materialize image for vision');
    return null;
  }
}

/**
 * Ubah video jadi satu gambar "contact sheet" (grid frame) untuk vision.
 * Gratis & ringan: hanya seek + scale beberapa frame via ffmpeg, tanpa decode penuh.
 * Mengembalikan { gridPath, frames, seconds } atau null.
 */
function videoToContactSheet(videoPath, maxFrames = 6) {
  const fs = require('fs');
  const { execFileSync } = require('child_process');
  const crypto = require('crypto');
  if (!videoPath || !fs.existsSync(videoPath)) return null;

  let seconds = 0;
  try {
    const out = execFileSync(FFPROBE_BIN, [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'csv=p=0', videoPath,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: 20000 }).toString().trim();
    seconds = parseFloat(out) || 0;
  } catch (_) { return null; }
  if (!Number.isFinite(seconds) || seconds <= 0) return null;

  const n = Math.max(2, Math.min(maxFrames, seconds >= 30 ? 6 : 4));
  const times = [];
  for (let i = 0; i < n; i += 1) {
    const t = Math.min(seconds - 0.3, (seconds * (i + 0.5)) / n);
    times.push(Math.max(0, t).toFixed(2));
  }

  const id = crypto.randomBytes(4).toString('hex');
  const dir = `/tmp/wa-video-${id}`;
  const grid = `/tmp/wa-vision-${Date.now()}.jpg`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const cols = n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const frames = [];
    for (let i = 0; i < n; i += 1) {
      const f = `${dir}/f${String(i).padStart(2, '0')}.jpg`;
      execFileSync(FFMPEG_BIN, [
        '-y', '-v', 'error', '-ss', times[i], '-i', videoPath,
        '-frames:v', '1', '-vf', 'scale=480:-1', f,
      ], { maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
      frames.push(f);
    }
    execFileSync(FFMPEG_BIN, [
      '-y', '-v', 'error', '-i', `${dir}/f%02d.jpg`,
      '-vf', `tile=${cols}x${rows}`, grid,
    ], { maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
    if (!fs.existsSync(grid) || fs.statSync(grid).size === 0) return null;
    return { gridPath: grid, frames: n, seconds: Math.round(seconds) };
  } catch (err) {
    logger.warn({ err, videoPath }, 'Video contact sheet failed');
    return null;
  }
}

/**
 * Dedupe pertanyaan identik beruntun dalam satu chat.
 * Jendela 60 detik. Tujuan: kiriman ganda (double send) tidak memicu dua kali kerja.
 */
const DUP_WINDOW_MS = 60000;
const _recentQuestion = new Map();

function isDuplicateQuestion(chatId, text) {
  const norm = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!norm) return false;
  const now = Date.now();
  const prev = _recentQuestion.get(chatId);
  if (prev && prev.norm === norm && now - prev.at < DUP_WINDOW_MS) {
    prev.at = now;
    return true;
  }
  _recentQuestion.set(chatId, { norm, at: now });
  if (_recentQuestion.size > 200) {
    for (const [k, v] of _recentQuestion) {
      if (now - v.at > 600000) _recentQuestion.delete(k);
    }
  }
  return false;
}

function dirSizeMb(dirPath) {
  let bytes = 0;
  let count = 0;
  try {
    for (const name of fs.readdirSync(dirPath)) {
      const p = path.join(dirPath, name);
      try {
        const st = fs.statSync(p);
        count += 1;
        if (st.isFile()) bytes += st.size;
      } catch (_) {}
    }
  } catch (_) {}
  return { count, mb: bytes / 1048576 };
}

/** Teks perintah .status: angka nyata, bukan tebakan. */
function buildStatusText() {
  const parts = [];
  parts.push(`Status Graveyard BOT — ${wibNow()} WIB`);
  const up = process.uptime();
  parts.push(`Aktif: ${Math.floor(up / 3600)} jam ${Math.floor((up % 3600) / 60)} menit`);
  parts.push(`RAM proses: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
  parts.push(`Antrean Hermes: ${hermesPending}/${HERMES_QUEUE_MAX}`);
  try {
    const rows = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
    const size = fs.statSync(DB_PATH).size / 1048576;
    parts.push(`DB pesan: ${rows} baris, ${size.toFixed(1)} MB`);
    const idx = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='index' AND tbl_name='messages'").get().c;
    parts.push(`Index DB: ${idx}`);
  } catch (err) {
    parts.push(`DB pesan: gagal dibaca (${err.message})`);
  }
  const media = dirSizeMb(MEDIA_TMP_DIR);
  parts.push(`Media sementara: ${media.count} berkas, ${media.mb.toFixed(0)} MB`);
  const dumps = (() => {
    try {
      const dir = path.join(process.env.HOME || '/home/agentuser', '.hermes', 'sessions');
      const names = fs.readdirSync(dir).filter((n) => /^request_dump_.*\.json$/.test(n));
      return names.length;
    } catch (_) { return 0; }
  })();
  parts.push(`Dump debug Hermes: ${dumps} berkas`);
  try {
    const map = loadHermesSessionMap();
    parts.push(`Sesi grup tersimpan: ${Object.keys(map || {}).length}`);
  } catch (_) {}
  parts.push(`Cache pencarian: ${_searchCache.size} entri`);
  return parts.join('\n');
}

/**
 * Job jam-an: hapus media sementara >24 jam & pesan DB >90 hari.
 * (Backup permanen media sudah di Google Drive, jadi aman.)
 */
function startRetentionJobs() {
  const runOnce = () => {
    try {
      const now = Date.now();
      let files = 0;
      for (const name of fs.readdirSync(VISION_MEDIA_DIR)) {
        const p = path.join(VISION_MEDIA_DIR, name);
        const st = fs.statSync(p);
        if (st.isFile() && now - st.mtimeMs > MEDIA_RETENTION_MS) {
          try { fs.unlinkSync(p); files += 1; } catch (_) {}
        }
      }
      // Bersihkan /tmp/wa-media (media mentah >24 jam). Job lama tidak menyentuhnya
      // karena hanya memindai /tmp level atas, bukan isi subfolder ini — akibatnya
      // 277 file / 496 MB menumpuk sejak 1 Nov. Salinan permanen ada di GDrive Media.
      try {
        for (const name of fs.readdirSync(MEDIA_TMP_DIR)) {
          const p = path.join(MEDIA_TMP_DIR, name);
          try {
            const st = fs.statSync(p);
            if (now - st.mtimeMs > MEDIA_RETENTION_MS) {
              if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
              else fs.unlinkSync(p);
              files += 1;
            }
          } catch (_) {}
        }
      } catch (_) {}

      // Bersihkan juga folder frame video temp
      for (const name of fs.readdirSync('/tmp')) {
        if (!name.startsWith('wa-video-') && !name.startsWith('wa-vision-') && !name.startsWith('wa-media-')) continue;
        const p = path.join('/tmp', name);
        try {
          const st = fs.statSync(p);
          if (now - st.mtimeMs > MEDIA_RETENTION_MS) {
            if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
            else fs.unlinkSync(p);
            files += 1;
          }
        } catch (_) {}
      }
      // Berkas request_dump_*.json dari Hermes CLI: artefak debug, bukan data.
      // Menumpuk 590 berkas / 73 MB dalam ~6 minggu. Simpan 14 hari terakhir.
      try {
        const dumpDir = path.join(process.env.HOME || '/home/agentuser', '.hermes', 'sessions');
        const dumpCutoff = now - 14 * 24 * 60 * 60 * 1000;
        for (const name of fs.readdirSync(dumpDir)) {
          if (!/^request_dump_.*\.json$/.test(name)) continue;
          const fp = path.join(dumpDir, name);
          try {
            const st = fs.statSync(fp);
            if (st.isFile() && st.mtimeMs < dumpCutoff) { fs.unlinkSync(fp); files += 1; }
          } catch (_) {}
        }
      } catch (_) {}

      // Pesan teks lebih tua dari masa retensi
      const cutoff = new Date(now - MESSAGES_RETENTION_DAYS * 86400 * 1000);
      const cutoffStr = cutoff.toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta', hour12: false }).replace('T', ' ');
      const res = db.prepare('DELETE FROM messages WHERE timestamp IS NOT NULL AND timestamp < ?').run(cutoffStr);
      if (res.changes > 0 || files > 0) {
        logger.info({ files, dbRows: res.changes, cutoff: cutoffStr }, 'Retention cleanup done');
      }
    } catch (err) {
      logger.error({ err }, 'Retention job failed');
    }
  };
  runOnce();
  setInterval(runOnce, 60 * 60 * 1000).unref();
  logger.info('Retention jobs started (media 24h, messages 90d)');
}

/** Pakai gambar dari cache hanya kalau pesan memang merujuk gambar. */
function shouldUseCachedImage(text, ageMs) {
  if (!Number.isFinite(ageMs) || ageMs > MEDIA_CACHE_TTL) return false;
  if (textRefersToImage(text)) return true;
  // Pesan pendek tepat setelah gambar dikirim: "ini apa", "jelaskan", "cek".
  // Wajib pendek: "jelaskan kasus jonathan majors sampai selesai" bukan
  // pertanyaan tentang gambar, hanya kebetulan diawali kata yang sama.
  if (ageMs < 90000) {
    const bare = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
    if (bare.length <= 60 && /^(ini|itu|apa|apaan|jelaskan|jelasin|liat|lihat|cek|maksudnya)\b/i.test(bare)) return true;
  }
  return false;
}

/** Video cache hanya dipakai kalau pesan merujuk video, atau lanjutan pendek. */
function shouldUseCachedVideo(text, ageMs) {
  const t = String(text || '');
  if (/(video|vidio|tonton|rekaman|klip|frame|framenya)/i.test(t)) return true;
  if (!Number.isFinite(ageMs) || ageMs >= 45000) return false;
  const bare = t.replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  return bare.length > 0 && bare.length <= 60
    && /^(ini|itu|apa|apaan|jelaskan|jelasin|liat|lihat|cek|maksudnya)\b/i.test(bare);
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Jalankan promise dengan batas waktu keras.
 * Dipakai untuk fetch isi link: dulu 3 URL x 15-25 dtk berurutan bisa
 * menahan balasan sampai 2 menit sebelum AI dipanggil.
 */
function withTimeout(promise, ms, fallback = null) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (timer) clearTimeout(timer); }),
    timeout,
  ]);
}

// Hermes CLI mengunci named session: dua proses paralel pada session yang sama
// membuat proses kedua keluar dengan exit 1 ("This chat is open in another
// Hermes window/terminal") dan keluarannya hanya di STDOUT, bukan STDERR.
// Semua pemanggilan WAJIB diserialkan lewat antrian ini.
let hermesQueue = Promise.resolve();

/**
 * Ekstrak jawaban dari stdout CLI Hermes — KETAT.
 * Percobaan pertama (longgar) pernah mengirim echo prompt + banner sesi ke user
 * sebagai "jawaban" (14.630 karakter). Sekarang: hanya teks di antara header
 * "☤ Hermes" dan garis pemisah; tanpa header = null (biar fallback yang jawab).
 */
const MAX_REPLY_CHARS = 3500;
const PROMPT_ECHO_MARKERS = [
  '[KAPABILITAS YANG SUDAH AKTIF',
  '[Konteks grup]',
  '[Pesan WhatsApp dari Lukman',
  'DAFTAR GRUP WHATSAPP YANG KAMU IKUTI',
  'TRANSKRIP 40 PESAN TERAKHIR',
];
const NOISE_LINE = /^(↻\s*Resumed session|Model restored from session\b|Resume this session with:|Session:\s|Title:\s|Duration:\s|Messages:\s|Query:)/i;

/** Petunjuk bahasa dari teks pengirim. Inggris vs Indonesia, heuristik kata fungsi. */
function langHint(t) {
  const s = String(t || '').toLowerCase();
  const en = (s.match(/\b(the|is|are|was|were|what|who|whom|when|where|why|how|you|your|i|my|me|do|does|did|can|could|should|would|not|and|of|to|in|on|for|with|this|that|there|have|has|it|its)\b/g) || []).length;
  const id = (s.match(/\b(yang|di|ke|dari|apa|siapa|kapan|dimana|mana|gimana|bagaimana|kok|kan|sih|dong|aja|aku|kamu|gue|gw|itu|ini|boleh|nggak|gak|tidak|sudah|belum|juga|banget|sama|buat|dengan|untuk)\b/g) || []).length;
  if (en >= 2 && en > id) return 'en';
  return 'id';
}

function capReply(text) {
  const s = String(text || '').trim();
  if (s.length <= MAX_REPLY_CHARS) return s;
  // Potong di batas baris supaya tautan tidak terbelah di tengah.
  let cut = s.slice(0, MAX_REPLY_CHARS);
  const nl = cut.lastIndexOf('\n');
  cut = nl > MAX_REPLY_CHARS * 0.6 ? cut.slice(0, nl) : cut.replace(/\s+\S*$/, '');
  // Buang token terakhir bila itu tautan yang terbelah.
  cut = cut.replace(/\s*https?:\/\/\S*$/, '');
  return `${cut.trimEnd()}\n\n(dipotong, terlalu panjang)`;
}

function extractHermesAnswer(out) {
  const text = String(out || '').replace(/\r/g, '');
  // Dua bentuk header yang pernah muncul:
  //   1) kotak  : "╭─ ☤ Hermes ─────╮"
  //   2) polos  : "☤ Hermes" lalu garis "─────"
  // Bentuk kotak ditutup "╰─────╯", bentuk polos ditutup "─────".
  let body = null;
  const boxed = text.match(/^[^\n]*☤\s*Hermes[^\n]*\n([\s\S]*?)\n[^\n]*╰─{5,}[^\n]*$/m);
  if (boxed) {
    body = boxed[1];
  } else {
    const plain = text.match(/☤\s*Hermes[^\n]*\n([\s\S]*?)\n─{10,}/);
    if (plain) body = plain[1];
  }
  if (body === null) return null;
  // Buang sisa garis kotak di tepi jawaban.
  const lines = body.split('\n');
  // Baris pembuka kotak (kalau ada) dan baris yang isinya hanya garis.
  if (lines.length && /[╭│]/.test(lines[0]) && !/[a-zA-Z0-9]/.test(lines[0])) lines.shift();
  const ans = lines
    .filter((line) => {
      const t = line.trim();
      // Buang baris garis kotak ("───", "│", "╰──╯"), tapi SIMPAN baris kosong
      // sebagai pemisah paragraf.
      return t === '' || !/^[│╭╰─]+$/.test(t);
    })
    .map((line) => line.replace(/^│\s?/, '').replace(/\s?│$/, ''))
    .filter((line) => !NOISE_LINE.test(line.trim()))
    .join('\n')
    .trim();
  if (!ans) return null;
  if (PROMPT_ECHO_MARKERS.some((k) => ans.includes(k))) return null;
  return capReply(ans);
}

// ─── Janitor anak Hermes yang bocor (proses python yatim) ───────────────────
// execFile timeout mengirim SIGTERM, tapi python CLI bisa mengabaikannya dan
// tetap hidup memakan CPU setelah giliran berakhir. Janitor membunuhnya.
const hermesChildren = new Set();

function startHermesJanitor() {
  const timer = setInterval(() => {
    try {
      const out = execSync(`pgrep -af 'hermes chat -q' || true`, { encoding: 'utf8', timeout: 8000 });
      for (const line of out.split('\n').filter(Boolean)) {
        const pid = parseInt(line, 10);
        if (!pid || hermesChildren.has(pid) || pid === process.pid) continue;
        let cmd = '';
        try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch (_) { continue; }
        // hanya proses python/hermes, bukan wrapper bash dari tool lain
        if (!/(python|hermes)/i.test(cmd.split(' ')[0] || '')) continue;
        let age = 0;
        try { age = parseInt(execSync(`ps -o etimes= -p ${pid}`, { encoding: 'utf8', timeout: 4000 }).trim(), 10) || 0; } catch (_) { continue; }
        if (age > Math.ceil(HERMES_TIMEOUT_MS / 1000) + 60) {
          try {
            process.kill(pid, 'SIGKILL');
            logger.warn({ pid, ageSec: age }, 'Orphan Hermes child killed (leaked past timeout)');
          } catch (_) { /* sudah mati */ }
        }
      }
    } catch (_) { /* pgrep kosong / tidak tersedia */ }
  }, 60000);
  timer.unref();
}

// ─── Peta sesi Hermes: nama sesi WA → session_id CLI ───────────────────────
// CLI baru menolak `--continue <nama> -m <alias>`: "Resume retains gateway
// session policy; creation overrides are unsupported on resume". Pola yang
// jalan: buat sesi baru dengan -m, simpan session_id, lalu lanjutkan dengan
// --resume <id> tanpa -m. Tanpa peta ini setiap balasan jatuh ke 9Router dan
// bot kehilangan tool + hasil pencarian web.
const HERMES_SESSION_MAP = '/home/agentuser/.hermes/cache/wa-hermes-sessions.json';
function loadHermesSessionMap() {
  try { return JSON.parse(fs.readFileSync(HERMES_SESSION_MAP, 'utf8')) || {}; } catch (_) { return {}; }
}
function saveHermesSessionMap(map) {
  try {
    fs.mkdirSync(require('path').dirname(HERMES_SESSION_MAP), { recursive: true });
    fs.writeFileSync(HERMES_SESSION_MAP, JSON.stringify(map, null, 0), { mode: 0o600 });
  } catch (err) { logger.warn({ err: String(err).slice(0, 120) }, 'Gagal simpan peta sesi Hermes'); }
}
/** Pisahkan jawaban dari baris `session_id:` yang dicetak mode -Q. */
function parseHermesStdout(raw) {
  const text = String(raw || '').replace(/\r/g, '');
  const sid = (text.match(/session_id:\s*([A-Za-z0-9_.:-]+)/) || [])[1] || null;
  let ans = text.replace(/^\s*session_id:.*$/m, '').replace(/^\s*Query:.*$/m, '').trim();
  return { sid, answer: ans };
}

function execHermesOnce(prompt, imagePath, session = HERMES_WA_SESSION_NAME) {
  const startedAt = Date.now();
  const map = loadHermesSessionMap();
  const savedId = map[session] || null;

  const runOnce = (resumeId) => new Promise((resolve) => {
    const args = ['chat', '-q', prompt, '--oneshot', '--format', 'text', '-Q'];
    if (imagePath) args.push('--image', imagePath);
    if (resumeId) args.push('--resume', resumeId);
    else args.push('-m', process.env.WA_HERMES_MODEL || 'wa-combo');

    const child = execFile(HERMES_BIN, args, {
      timeout: HERMES_TIMEOUT_MS,
      cwd: '/home/agentuser',
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, HOME: '/home/agentuser' },
    }, (err, stdout, stderr) => {
      if (child && child.pid) hermesChildren.delete(child.pid);
      const out = String(stdout || '');
      const parsed = parseHermesStdout(out);
      // Mode -Q mencetak `session_id:` ke STDERR, bukan stdout.
      const sidFromErr = (String(stderr || '').match(/session_id:\s*([A-Za-z0-9_.:-]+)/) || [])[1] || null;
      if (sidFromErr) parsed.sid = sidFromErr;
      const durationMs = Date.now() - startedAt;
      const combined = out + '\n' + String(stderr || '');
      if (err) {
        const lockBusy = /open in another Hermes window|opened by cli|another Hermes/i.test(combined);
        const imageMissing = /Image file not found/i.test(combined);
        // Sesi lama dengan provider yang sudah berubah, atau resume + override.
        const stalePolicy = /no longer serves the saved|Resume retains gateway session policy|couldn't start the model connection/i.test(combined);
        logger.error({
          code: err.code,
          lockBusy,
          imageMissing,
          stalePolicy,
          resumeId: resumeId || null,
          stdout: out.slice(-400),
          stderr: String(stderr || '').slice(0, 400),
        }, 'Hermes agent run failed');
        const salvaged = parsed.answer || extractHermesAnswer(out);
        if (salvaged) {
          logger.warn({ code: err.code, chars: salvaged.length }, 'Hermes exit non-zero tapi jawaban lengkap — dipakai');
          resolve({ answer: salvaged, sid: parsed.sid, lockBusy: false });
          return;
        }
        resolve({ answer: null, sid: parsed.sid, lockBusy, imageMissing, stalePolicy, lastErr: combined.slice(0, 500), durationMs });
        return;
      }
      const answer = parsed.answer || extractHermesAnswer(out);
      resolve({ answer: answer || null, sid: parsed.sid, lockBusy: false, durationMs });
    });
    if (child && child.pid) hermesChildren.add(child.pid);
  });

  return (async () => {
    const res = await runOnce(savedId);
    if (res.answer) {
      if (res.sid && res.sid !== savedId) {
        map[session] = res.sid;
        saveHermesSessionMap(map);
      }
      return res;
    }
    // Sesi tersimpan sudah tidak valid → buang, buat sesi baru dengan -m.
    if (savedId && res.stalePolicy) {
      logger.warn({ session, resumeId: savedId }, 'Sesi Hermes basi, dibuat ulang');
      delete map[session];
      saveHermesSessionMap(map);
      const fresh = await runOnce(null);
      if (fresh.answer && fresh.sid) {
        map[session] = fresh.sid;
        saveHermesSessionMap(map);
      }
      return fresh;
    }
    return res;
  })();
}


async function runHermesWithRetry(prompt, imagePath, session = HERMES_WA_SESSION_NAME) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const res = await execHermesOnce(prompt, imagePath, session);
    if (res.answer) return res.answer;
    if (res.imageMissing) {
      logger.warn({ imagePath }, 'Hermes could not open the image file, skipping retries');
      return null;
    }
    if (res.lockBusy) {
      logger.warn({ attempt }, 'Hermes session locked by another process, retrying');
      await sleepMs(3000);
      continue;
    }
    // Gagal cepat (<30 dtk, bukan timeout) sering transient (provider sesaat).
    // Coba sekali lagi sebelum jatuh ke Mode Cepat.
    if (res.lastErr && attempt === 1 && (res.durationMs || 0) < 30000) {
      logger.warn({ attempt }, 'Hermes transient failure, satu retry sebelum fallback');
      await sleepMs(2000);
      continue;
    }
    // Kegagalan provider/timeout TIDAK diulang: dulu ada retry buta di sini dan
    // menggandakan waktu tunggu user. Langsung lempar ke fallback 9Router.
    // Log detail penyebab (code + potongan stderr) agar kasus seperti 'Mode Cepat'
    // mendadak bisa didiagnosis tanpa replikasi manual.
    logger.warn({ attempt, imagePath: !!imagePath, lastErr: (res.lastErr || '').slice(0, 400) }, 'Hermes run failed, no retry (fail fast)');
    return null;
  }
  return null;
}

function runHermesAgent(prompt, imagePath, session = HERMES_WA_SESSION_NAME) {
  if (hermesPending >= HERMES_QUEUE_MAX) {
    logger.warn({ hermesPending, session }, 'Hermes queue penuh, skip ke jalur cepat');
    return Promise.resolve(null);
  }
  hermesPending += 1;
  const task = hermesQueue.then(() => runHermesWithRetry(prompt, imagePath, session));
  hermesQueue = task.then(() => {}, () => {});
  return task.finally(() => { hermesPending -= 1; });
}

/**
 * Download media from a WhatsApp message and save to temp file.
 * Returns file path or null.
 */
async function downloadMessageMedia(msg, sock) {
  try {
    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
    const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      reuploadRequest: sock.updateMediaMessage.bind(sock),
    });
    const mimeMap = { image: '.jpg', video: '.mp4', audio: '.ogg', document: '.bin', sticker: '.webp' };
    const msgType = Object.keys(msg.message || {}).find(k => k.endsWith('Message')) || '';
    const ext = mimeMap[msgType.replace('Message', '')] || '.bin';
    const tmpPath = `/tmp/wa-media-${Date.now()}${ext}`;
    require('fs').writeFileSync(tmpPath, buffer);
    logger.info({ tmpPath, size: buffer.length }, 'Downloaded message media for vision');
    return tmpPath;
  } catch (err) {
    logger.error({ err }, 'Failed to download message media');
    return null;
  }
}

/**
 * Download media dari pesan yang di-reply (quoted). Mengembalikan path file atau null.
 */
async function downloadQuotedMedia(msg, sock) {
  try {
    const ci = getContextInfo(msg);
    const qm = ci?.quotedMessage;
    if (!qm) return null;
    const hasMedia = qm.imageMessage || qm.videoMessage || qm.documentMessage || qm.stickerMessage || qm.audioMessage;
    if (!hasMedia) return null;
    const pseudo = { key: msg.key, message: qm };
    return await downloadMessageMedia(pseudo, sock);
  } catch (err) {
    logger.error({ err }, 'Failed to download quoted media');
    return null;
  }
}

/**
 * Ekstrak teks dokumen yang dikirim (PDF/DOCX/TXT) supaya isinya bisa dibaca
 * model, bukan hanya caption-nya. Batas 25 MB dan 8.000 karakter.
 */
const DOC_TEXT_SCRIPT = path.join(__dirname, 'src', 'python', 'doc-text.py');
const DOC_MAX_CHARS = 8000;

async function buildDocumentContext(msg, sock) {
  try {
    const doc = msg.message?.documentMessage;
    if (!doc) return '';
    const name = String(doc.fileName || 'dokumen');
    const mime = String(doc.mimetype || '');
    const ext = path.extname(name).toLowerCase();
    const known = ['.pdf', '.docx', '.doc', '.txt', '.csv', '.md'].includes(ext)
      || /pdf|wordprocessingml|msword|text\/plain|csv/.test(mime);
    if (!known) return '';
    if (Number(doc.fileLength || 0) > 25 * 1024 * 1024) {
      logger.warn({ name, bytes: doc.fileLength }, 'Dokumen terlalu besar, dilewati');
      return '';
    }
    const tmp = await downloadMessageMedia(msg, sock);
    if (!tmp) return '';
    try {
      const raw = await new Promise((resolve) => {
        require('child_process').execFile(
          '/home/agentuser/web-tools-venv/bin/python3',
          [DOC_TEXT_SCRIPT, tmp, ext || '.bin'],
          { timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
          (err, stdout) => resolve(err ? '' : stdout),
        );
      });
      if (!raw) return '';
      const parsed = JSON.parse(raw);
      const text = String(parsed.text || '').slice(0, DOC_MAX_CHARS).trim();
      if (!text) return '';
      logger.info({ name, chars: text.length }, 'Teks dokumen diekstrak');
      return `\n\n[ISI DOKUMEN: ${name}]\n${text}\n\n[AKHIR DOKUMEN]`;
    } finally {
      try { require('fs').unlinkSync(tmp); } catch (_) {}
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Ekstrak dokumen gagal');
    return '';
  }
}

/**
 * Cek apakah pesan yang di-reply berasal dari bot — lewat participant JID,
 * atau lewat kecocokan isi dengan balasan bot yang tersimpan di DB.
 */
function isQuotedFromAgent(msg, sock, chatId) {
  try {
    const ci = getContextInfo(msg);
    if (!ci?.quotedMessage) return false;
    const participant = ci.participant;
    if (participant) {
      const pNum = extractSenderNumber(participant);
      const norm = jidNormalizedUser(participant);
      const ownId = sock?.user?.id ? jidNormalizedUser(sock.user.id) : '';
      const ownLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
      if (pNum === AGENT_NUMBER) return true;
      if (ownId && norm === ownId) return true;
      if (ownLid && norm === ownLid) return true;
    }
    // Fallback isi: bandingkan dengan balasan bot terakhir di chat ini.
    // KETAT: hanya kecocokan PENUH dengan balasan bot, dan kutipan minimal 10 karakter.
    // Pencocokan substring dulu di sini membuat reply ke anggota lain dianggap reply ke bot.
    const qm = ci.quotedMessage;
    const quotedText = (qm.conversation || qm.extendedTextMessage?.text || qm.imageMessage?.caption || qm.videoMessage?.caption || '').trim();
    if (quotedText && chatId) {
      const norm = quotedText.replace(/\s+/g, ' ').trim().toLowerCase();
      if (norm.length >= 10 && /[\p{L}\p{N}]/u.test(norm)) {
        const rows = db.prepare('SELECT text FROM messages WHERE chat_id = ? AND sender_number = ? ORDER BY timestamp DESC LIMIT 30').all(chatId, AGENT_NUMBER);
        for (const r of rows) {
          const c = String(r.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (c && c === norm) return true;
        }
      }
    }
    return false;
  } catch (err) {
    logger.warn({ err }, 'isQuotedFromAgent failed');
    return false;
  }
}

// ─── Status Command (master DM, deterministic) ─────────────────────────────
// "status" (standalone) -> laporan kesehatan bridge: uptime, koneksi, DB,
// media, disk, dan health-check 9Router. Beban CPU negligible.
const BOOT_TS = Date.now();

function tryHandleStatus(text) {
  if (!/^status$/i.test(String(text || '').trim())) return null;
  try {
    const lines = [];
    const upH = Math.floor((Date.now() - BOOT_TS) / 3600000);
    const upM = Math.floor((Date.now() - BOOT_TS) % 3600000 / 60000);
    lines.push('LAPORAN STATUS BRIDGE');
    lines.push(`Waktu: ${wibNow()} WIB`);
    lines.push(`Uptime proses: ${upH} jam ${upM} menit`);
    lines.push(`Koneksi WA: ${globalSock ? 'ONLINE' : 'OFFLINE (restart berjalan)'}`);

    const totals = db.prepare('SELECT COUNT(*) c FROM messages').get().c;
    const today = db.prepare("SELECT COUNT(*) c FROM messages WHERE timestamp >= ?").get(wibNow().slice(0, 10) + ' 00:00:00').c;
    lines.push(`Pesan tersimpan: ${totals} (hari ini: ${today})`);

    try {
      const stat = require('fs').statfsSync('/home/agentuser');
      const freeGb = (stat.bavail * stat.bsize) / 1024 ** 3;
      lines.push(`Disk VPS: ${freeGb.toFixed(1)} GB bebas`);
    } catch (_) { lines.push('Disk VPS: (tidak terbaca)'); }
    const mem = require('os').freemem() / 1024 ** 3;
    lines.push(`RAM bebas: ${mem.toFixed(1)} GB`);

    let fileCount = 0; let fileSize = 0;
    try {
      for (const f of require('fs').readdirSync(VISION_MEDIA_DIR)) {
        const st = require('fs').statSync(path.join(VISION_MEDIA_DIR, f));
        if (st.isFile()) { fileCount += 1; fileSize += st.size; }
      }
      lines.push(`Media lokal (24 jam): ${fileCount} file, ${(fileSize / 1024 ** 2).toFixed(1)} MB`);
    } catch (_) { lines.push('Media lokal: (tidak terbaca)'); }

    // Health-check 9Router (maks 3 detik, kegagalan tidak menghentikan laporan)
    const http = require('http');
    return new Promise((resolve) => {
      const req = http.request('http://127.0.0.1:20128/v1/models', (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let ok = false; let note = '';
          try {
            const d = JSON.parse(body);
            const n = (d.data || []).length;
            ok = n > 0;
            note = ok ? `ONLINE (${n} model)` : 'KOSONG';
          } catch (_) { note = 'GAGAL DIBACA'; }
          lines.push(`9Router: ${note}`);
          resolve(lines.join('\n'));
        });
      });
      req.on('error', () => { lines.push('9Router: OFFLINE'); resolve(lines.join('\n')); });
      req.setTimeout(10000, () => { req.destroy(); if (!process.env._stat) { lines.push('9Router: TIMEOUT'); resolve(lines.join('\n')); } });
      req.end();
    });
  } catch (err) {
    logger.error({ err }, 'Status report failed');
    return null;
  }
}

// ─── Direct Group-Leave Command (master DM, deterministic) ──────────────────
const STOPWORDS = new Set(['dan', 'dari', 'ke', 'di', 'yang', 'dengan', 'untuk', 'pada', 'atau', 'hingga', 'sampai', 'serta', 'the', 'of']);

function normalizeName(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function distinctiveTokens(name) {
  return normalizeName(name).split(' ').filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function tokenMatches(msgTokens, token) {
  if (msgTokens.includes(token)) return true;
  // Prefix match (≥3 chars) dua arah — menangkap nama grup yang disingkat user
  if (token.length >= 3) {
    for (const mt of msgTokens) {
      if (mt.length >= 3 && (token.startsWith(mt) || mt.startsWith(token))) return true;
    }
  }
  return false;
}

/**
 * Deteksi intent "keluar grup <nama>" di DM master, cocokkan nama grup aktual
 * (exact atau fuzzy ≥50% token), eksekusi groupLeave, balas dengan daftar terbaru.
 * Return null jika bukan perintah leave → lanjut ke AI seperti biasa.
 */
async function tryHandleGroupLeave(sock, text) {
  const t = (text || '').toLowerCase();
  if (!/(keluar|keluarkan|leave|exit)/.test(t) || !/(grup|group)/.test(t)) return null;

  const { byId } = await getGroupsData(sock);
  const groups = Object.entries(byId);
  if (!groups.length) return null;

  const msgNorm = normalizeName(t);
  const msgTokens = msgNorm.split(' ').filter(Boolean);

  const matches = [];
  for (const [gid, info] of groups) {
    const nameNorm = normalizeName(info.name);
    if (!nameNorm) continue;
    // Exact: nama grup utuh muncul di pesan
    if (msgNorm.includes(nameNorm)) { matches.push([gid, info]); continue; }
    // Fuzzy: ≥2 token khas grup muncul di pesan, ≥50% dari total token
    const tokens = distinctiveTokens(info.name);
    if (!tokens.length) continue;
    let matched = 0;
    for (const tok of tokens) {
      if (tokenMatches(msgTokens, tok)) matched++;
    }
    if (matched >= 2 && matched / tokens.length >= 0.5) matches.push([gid, info]);
  }

  if (!matches.length) return null;

  logger.info({ groups: matches.map(([, i]) => i.name) }, 'Leave-group intent matched');

  const results = [];
  for (const [gid, info] of matches) {
    try {
      await sock.groupLeave(gid);
      results.push(`Berhasil keluar dari \"${info.name}\"`);
    } catch (err) {
      results.push(`GAGAL keluar dari \"${info.name}\"`);
      logger.error({ err, gid, name: info.name }, 'groupLeave failed');
    }
  }

  // Tunggu server menyelesaikan perubahan, lalu refresh daftar grup
  await new Promise((r) => setTimeout(r, 2500));
  groupsCache = { data: null, at: 0 };
  const fresh = await getGroupsData(sock);
  const leftIds = new Set(matches.map(([gid]) => gid));
  const remaining = Object.entries(fresh.byId).filter(([gid]) => !leftIds.has(gid));
  const list = remaining.map(([, i]) => `- ${i.name} (${i.members} anggota)`).join('\n');

  return `${results.join('\n')}\n\nDaftar grup terbaru (${remaining.length} grup):\n${list || '(tidak ada grup tersisa)'}`;
}

/**
 * Handle "rangkum/summary grup <nama>" commands in DM.
 * Fetches transcript from DB and sends to AI for summarization.
 * Returns reply string or null if not a summary command.
 */
/** Format Date -> 'YYYY-MM-DD HH:mm:ss' WIB, sama seperti kolom messages.timestamp */
function wibStamp(d = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const g = (t) => parts.find((p) => p.type === t)?.value || '00';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
}

/** Render satu baris pesan DB jadi teks transkrip. */
function renderTranscriptRow(r, sock) {
  const timeRaw = r.timestamp ? String(r.timestamp).split(' ')[1]?.slice(0, 5) || '' : '';
  const time = timeRaw || '??:??';
  let sender = r.push_name || (sock ? resolveContactName(sock, r.sender_number) : r.sender_number);
  if (/^\+?\d+$/.test(sender)) {
    const digits = sender.replace(/^\+/, '');
    if (digits.length > 8) sender = `+${digits.slice(0, 4)}...${digits.slice(-4)}`;
  }
  let content = r.text || '';
  if (!content || /^\[media:/.test(content)) {
    const mediaTag = content.match(/\[media:(\w+)\]/)?.[1] || '';
    const mediaLabels = { imageMessage: '[Foto]', videoMessage: '[Video]', audioMessage: '[Audio]', documentMessage: '[Dokumen]', stickerMessage: '[Sticker]' };
    content = mediaLabels[mediaTag] || '[Media]';
    if (r.gdrive_file_id) content += `\n   drive.google.com/file/d/${r.gdrive_file_id}/view`;
  }
  return `${time} ${sender}\n${content}`;
}

/** Balasan gagal milik bot tidak boleh masuk transkrip (mencemari konteks AI). */
const BOT_NOISE_RE = /^maaf[,\s].*(gagal|cuma bisa lihat tag|belum bisa baca|belum berhasil|lagi sibuk)/i;

/** Ambil pesan dari DB, urut lama -> baru. Timestamp berupa string WIB. */
function fetchRecentMessages(chatId, { limit = 50, since = null, until = null } = {}) {
  let sql = 'SELECT sender_number, text, gdrive_file_id, timestamp, push_name FROM messages WHERE chat_id = ? AND is_deleted = 0';
  const params = [chatId];
  if (since) { sql += ' AND timestamp >= ?'; params.push(since); }
  if (until) { sql += ' AND timestamp < ?'; params.push(until); }
  sql += ' ORDER BY timestamp DESC, rowid DESC LIMIT ?';
  params.push(limit);
  const rows = db.prepare(sql).all(...params);
  const cleaned = rows.filter((r) => !(r.sender_number === AGENT_NUMBER && BOT_NOISE_RE.test(String(r.text || '').trim())));
  return cleaned.reverse();
}

// ─── Intent data lokal: dijawab Node.js tanpa LLM (target < 1 detik) ───────
const DELETED_QUERY_RE = /(pesan|chat|apa|siapa).*(tarik|ditarik|hapus|dihapus|delete)/i;
const DELETED_HELP_RE = /(cara|bagaimana|gimana|fitur|kemampuan|aktif|kerja|setting|konfigurasi)/i;

function isDeletedQuery(text) {
  return DELETED_QUERY_RE.test(String(text || ''));
}

/** Timestamp WIB penuh; kosong -> penanda jujur. */
function wibFull(v) {
  const s = String(v || '').trim();
  return s ? `${s} WIB` : '(tidak tercatat)';
}

/** Teks pesan atau keterangan media (untuk "Isi Pesan"). */
function describeDeletedContent(row) {
  const raw = String(row.text || '').trim();
  const m = raw.match(/\[media:(\w+)\]/i);
  if (!m) return raw || '(kosong/tanpa teks)';
  const labels = { image: 'Foto', video: 'Video', audio: 'Audio', document: 'Dokumen', sticker: 'Sticker' };
  const kind = labels[m[1].replace(/Message$/, '')] || m[1];
  const caption = raw.replace(/\[media:\w+\]/i, '').trim();
  return caption ? `[Media: ${kind}] — ${caption}` : `[Media: ${kind}]`;
}

/** Nama pengirim: push_name -> kontak -> nomor (bukan LID mentah). */
function senderLabel(sock, row) {
  let name = (row.push_name && String(row.push_name).trim()) || '';
  if (!name && sock) { try { name = resolveContactName(sock, row.sender_number) || ''; } catch (_) { /* abaikan */ } }
  if (!name) name = String(row.sender_number || '').replace(/@.*$/, '');
  return /^\+?\d{8,}$/.test(name) ? name.replace(/^\+/, '') : name;
}

/**
 * Daftar pesan yang ditarik di chat ini (maks 3), format data rapi — bukan narasi.
 * Satu pesan: tanpa nomor. Tidak ada: kalimat baku.
 */
function formatDeletedMessages(sock, chatId, limit = 3) {
  const rows = db.prepare(
    'SELECT sender_number, push_name, text, gdrive_file_id, timestamp, deleted_at FROM messages WHERE chat_id = ? AND is_deleted = 1 ORDER BY timestamp DESC, rowid DESC LIMIT ?'
  ).all(chatId, limit);
  if (!rows.length) return 'Tidak ada catatan pesan terhapus di grup ini.';

  const blocks = rows.map((row, i) => {
    const lines = [];
    lines.push(rows.length > 1 ? `${i + 1}. ${senderLabel(sock, row)}` : senderLabel(sock, row));
    lines.push(`• Waktu Dikirim: ${wibFull(row.timestamp)}`);
    lines.push(`• Waktu Ditarik: ${wibFull(row.deleted_at)}`);
    lines.push(`• Isi Pesan: ${describeDeletedContent(row)}`);
    if (row.gdrive_file_id && row.gdrive_file_id !== 'null') {
      lines.push(`• Link GDrive: https://drive.google.com/file/d/${row.gdrive_file_id}/view`);
    }
    return lines.join('\n');
  });
  return `Pesan yang ditarik di grup ini:\n\n${blocks.join('\n\n')}`;
}

const DELETED_HELP_TEXT = `Data pesan yang ditarik tersimpan di database bridge (kolom is_deleted).
Format tanya: tag saya lalu tulis "pesan apa yang ditarik" — saya balas maksimal 3 pesan terakhir dari grup ini, lengkap dengan pengirim, waktu kirim, waktu tarik, dan isi pesannya.`;

const CAPABILITY_TEXT = `Kemampuan yang aktif di WhatsApp:
- Baca/tulis pesan dan rangkum riwayat grup dari database (retensi 90 hari)
- Simpan foto/video/dokumen ke Google Drive; bisa analisis gambar dan video
- Baca isi link: artikel, YouTube (termasuk transkrip), Facebook
- Cari lirik lagu via web search dan YouTube Music
- Skor/jadwal bola real-time dari FotMob
- Laporan pesan yang ditarik di grup

Batasan: di WhatsApp saya tanpa akses perintah sistem. Deploy, restart, dan konfigurasi VPS diurus Luke di Telegram.`;

function tryHandleCapabilityQuery(text) {
  if (!/(kamu siapa|siapa kamu|bisa apa|bisa apa aja|kemampuan|fitur apa|mampu apa)/i.test(String(text || ''))) return null;
  return CAPABILITY_TEXT;
}

async function tryHandleGroupList(sock, text) {
  if (!/(daftar|list|berapa|semua).{0,15}(grup|group)|grup apa saja/i.test(String(text || ''))) return null;
  const { orderedList } = await getGroupsData(sock);
  if (!orderedList || !orderedList.length) return 'Belum ada data grup yang tersimpan.';
  const lines = orderedList.slice(0, 40).map((g, i) => `${i + 1}. ${g.name} (${g.members} anggota)`);
  return `Grup WhatsApp yang saya ikuti (${orderedList.length}):\n${lines.join('\n')}`;
}

/**
 * Gerbang intent lokal: semua pertanyaan yang jawabannya ada di Node/SQLite
 * dijawab di sini — tidak boleh lolos ke Hermes CLI atau 9Router.
 */
async function tryHandleLocalIntents(sock, text, chatId, { isGroup = false } = {}) {
  const t = String(text || '').trim();
  if (!t) return null;

  if (isDeletedQuery(t)) {
    if (DELETED_HELP_RE.test(t) && !/(terakhir|tadi|barusan|pesan apa|siapa yang)/i.test(t)) return DELETED_HELP_TEXT;
    return formatDeletedMessages(sock, chatId, 3);
  }
  const cap = tryHandleCapabilityQuery(t);
  if (cap) return cap;
  const gl = await tryHandleGroupList(sock, t);
  if (gl) return gl;
  if (/^status$/i.test(t)) {
    try { return await tryHandleStatus(t); } catch (_) { return null; }
  }
  return null;
}

// ─── Rangkuman grup: filter & format di Node, LLM hanya merangkum ──────────
const SUMMARY_FILLER_RE = /^(wkwk+w*|wk+|haha+h*|hehe+h*|p|tes|test|ok|oke|okay|sip|siap|mantap|ya|iya|yup|njir|anjir|lah|min|hadir|otw|gpp|gapapa)\W*$/i;
const PURE_EMOJI_RE = /^[\p{Extended_Pictographic}\p{Emoji_Component}\p{Emoji_Modifier}\s\p{P}\p{S}\d]+$/u;
const MEDIA_ONLY_RE = /^\[(?:media:\w+|foto|sticker|stiker|video|audio|dokumen|media)\]/i;

/**
 * Susun transkrip ringkas "[HH:mm] Nama: Pesan" untuk bahan rangkuman:
 * buang pesan < 3 karakter, stiker/media-only, emoji murni, dan selingan;
 * gabungkan pesan berurutan dari pengirim sama bila jeda < 1 menit.
 */
function buildSummaryTranscript(rows) {
  const items = [];
  for (const r of rows) {
    const content = String(r.text || '').trim();
    if (!content || content.length < 3) continue;
    if (MEDIA_ONLY_RE.test(content)) continue;
    if (SUMMARY_FILLER_RE.test(content)) continue;
    if (PURE_EMOJI_RE.test(content)) continue;
    const name = (r.push_name && r.push_name.trim()) || String(r.sender_number || '').replace(/@.*$/, '');
    const ts = String(r.timestamp || '');
    const hhmm = (ts.split(' ')[1] || '').slice(0, 5) || '--:--';
    const epoch = Date.parse(`${ts.replace(' ', 'T')}+07:00`) || 0;
    const prev = items[items.length - 1];
    if (prev && prev.name === name && epoch && prev.epoch && epoch - prev.epoch < 60000) {
      prev.content = `${prev.content} ${content}`;
      prev.epoch = epoch;
      continue;
    }
    items.push({ hhmm, name, content, epoch });
  }
  return items.map((it) => `[${it.hhmm}] ${it.name}: ${it.content}`).join('\n');
}

async function tryHandleGroupSummary(sock, text, currentChatId = null) {
  const t = (text || '').toLowerCase();
  if (!/(rangkum|ringkas|summary|rekap|ikhtisar|rangkuman|\d+\s*grup)/i.test(t)) return null;
  // JANGAN tangkap kalau pesan berisi URL — itu permintaan rangkum ARTIKEL, bukan rangkum chat grup.
  if (/https?:\/\/\S+/i.test(text || '')) {
    logger.info({ reason: 'contains-url' }, 'Group-summary skipped — route to link analysis');
    return null;
  }
  // Di dalam grup, konteks grup sudah jelas; di DM wajib menyebut grup/chat.
  if (!currentChatId && !/(grup|group|chat)/i.test(t)) return null;

  // Deteksi apakah user secara eksplisit meminta pesan ditarik/dihapus
  const includeDeleted = /(tarik|ditarik|hapus|dihapus|delete|deleted|retract)/i.test(t);

  const { byId, orderedList } = await getGroupsData(sock);
  const groups = Object.entries(byId);
  if (!groups.length) return null;

  const msgNorm = normalizeName(t);
  // Sisa teks setelah keyword dihapus — kalau kosong/pendek, JANGAN dipakai
  // untuk reverse-include (includes('') selalu true -> match grup acak!)
  const strippedMsg = msgNorm.replace(/(rangkum|ringkas|summary|rekap|ikhtisar|rangkuman|grup|group|nomer|nomor|no\.?|#)/g, '').trim();

  // ── Resolve target grup: support nomor ("grup 4", "#4"), nama, "semua", atau multi-grup ──
  let matchedGid = null;
  let matchedName = '';
  const matchedGroups = []; // untuk multi-grup

  // 0. Cek "semua grup" / "semua" / "all groups"
  if (/(semua|all|seluruh).{0,10}(grup|group|chat)|di list ini/i.test(t) && orderedList) {
    for (const g of orderedList) {
      matchedGroups.push({ gid: g.gid, name: g.name });
    }
  }

  // 1. Cek referensi nomor: "nomer 4", "nomor 7", "#4", "grup 4"
  if (!matchedGroups.length) {
    const numRefs = t.match(/(?:nomer|nomor|no\.?|#)\s*(\d+)/gi) || t.match(/grup\s+(\d+)/gi) || [];
    for (const ref of numRefs) {
      const num = parseInt(ref.replace(/\D/g, ''), 10);
      if (num >= 1 && orderedList && orderedList[num - 1]) {
        const g = orderedList[num - 1];
        matchedGroups.push({ gid: g.gid, name: g.name });
      }
    }
  }

  // 2. Jika tidak ada nomor, coba match nama
  if (!matchedGroups.length) {
    for (const [gid, info] of groups) {
      const nameNorm = normalizeName(info.name);
      if (!nameNorm) continue;
      if (msgNorm.includes(nameNorm) || (strippedMsg.length >= 3 && nameNorm.includes(strippedMsg))) {
        matchedGroups.push({ gid, name: info.name });
        break;
      }
    }
  }
  if (!matchedGroups.length) {
    for (const [gid, info] of groups) {
      if (info.name && t.includes(info.name.toLowerCase())) {
        matchedGroups.push({ gid, name: info.name });
        break;
      }
    }
  }

  // 3. Dipanggil dari dalam grup tanpa menyebut nama/nomor -> pakai grup saat ini
  if (!matchedGroups.length && currentChatId) {
    if (byId[currentChatId]) {
      matchedGroups.push({ gid: currentChatId, name: byId[currentChatId].name });
    } else if (String(currentChatId).endsWith('@g.us')) {
      matchedGroups.push({ gid: currentChatId, name: 'grup ini' });
    }
  }

  if (!matchedGroups.length) {
    const list = (orderedList || groups.map(([gid, info]) => ({ ...info }))).slice(0, 10)
      .map((g, i) => `${i + 1}. ${g.name}`).join('\n');
    return `Grup mana yang mau dirangkum? Grup yang tersedia:\n${list}`;
  }

  // Gunakan grup pertama sebagai primary (untuk backward compat), tapi proses semua
  matchedGid = matchedGroups[0].gid;
  matchedName = matchedGroups[0].name;

  const now = new Date();
  let since = null;
  let until = null;
  let rangeDesc = '';
  const hourM = t.match(/(\d+)\s*jam/);
  const minM = t.match(/(\d+)\s*menit/);
  const weekM = t.match(/(\d+)\s*minggu/);
  const dayM = t.match(/(\d+)\s*hari/);
  if (hourM) {
    since = wibStamp(new Date(now.getTime() - parseInt(hourM[1], 10) * 3600 * 1000));
    rangeDesc = `${hourM[1]} jam terakhir`;
  } else if (weekM) {
    since = wibStamp(new Date(now.getTime() - parseInt(weekM[1], 10) * 7 * 86400 * 1000));
    rangeDesc = `${weekM[1]} minggu terakhir`;
  } else if (minM) {
    since = wibStamp(new Date(now.getTime() - parseInt(minM[1], 10) * 60 * 1000));
    rangeDesc = `${minM[1]} menit terakhir`;
  } else if (dayM) {
    since = wibStamp(new Date(now.getTime() - parseInt(dayM[1], 10) * 86400 * 1000));
    rangeDesc = `${dayM[1]} hari terakhir`;
  } else if (/hari\s*ini|today/.test(t)) {
    const d = new Date(now); d.setHours(0, 0, 0, 0);
    since = wibStamp(d);
    rangeDesc = 'hari ini';
  } else if (/kemarin|yesterday/.test(t)) {
    const s = new Date(now); s.setDate(s.getDate() - 1); s.setHours(0, 0, 0, 0);
    const u = new Date(now); u.setHours(0, 0, 0, 0);
    since = wibStamp(s); until = wibStamp(u);
    rangeDesc = 'kemarin';
  } else if (/minggu\s*ini|this\s*week/.test(t)) {
    since = wibStamp(new Date(now.getTime() - 7 * 86400 * 1000));
    rangeDesc = '7 hari terakhir';
  }

  // Limit hanya dari "N pesan" — JANGAN ambil angka dari range waktu ("1 jam")
  let limit = 500;                                  // batas keras: 500 baris terakhir
  const msgCountM = t.match(/(\d+)\s*(pesan|chat|message)/i);
  if (msgCountM) limit = Math.min(500, Math.max(1, parseInt(msgCountM[1], 10)));
  if (!rangeDesc) rangeDesc = msgCountM ? `${limit} pesan terakhir` : 'semua pesan tersimpan';

  // Ambil pesan aktif + pesan terhapus (hanya jika user minta)
  const rows = fetchRecentMessages(matchedGid, { limit, since, until });
  let deletedRows = [];
  if (includeDeleted) {
    deletedRows = db.prepare(
      'SELECT sender_number, push_name, text, gdrive_file_id, timestamp, deleted_at FROM messages WHERE chat_id = ? AND is_deleted = 1 AND timestamp >= ? ORDER BY timestamp ASC'
    ).all(matchedGid, since || '2000-01-01');
  }
  if (!rows.length && !deletedRows.length) {
    return `Belum ada pesan tersimpan di grup "${matchedName}" untuk range ${rangeDesc}.`;
  }

  // Gabungkan pesan terhapus ke transkrip hanya jika diminta
  const transcriptBase = buildSummaryTranscript(rows) || '';
  let deletedSection = '';
  if (includeDeleted && deletedRows.length) {
    const delLines = deletedRows.map((r) => {
      const name = (r.push_name && r.push_name.trim()) || String(r.sender_number || '').replace(/@.*$/, '');
      const ts = String(r.timestamp || '');
      const hhmm = (ts.split(' ')[1] || '').slice(0, 5) || '--:--';
      const content = describeDeletedContent(r);
      return `[${hhmm}] ${name}: [DITARIK] ${content}`;
    });
    deletedSection = `\n\nPESAN YANG DITARIK (${deletedRows.length}):\n${delLines.join('\n')}`;
  }
  const transcript = (transcriptBase + deletedSection).trim() || '(tidak ada pesan berbobot)';

  const CHUNK_SIZE = 200;
  const sumFmt = '- Topik utama yang dibahas\n- Keputusan / kesepakatan penting\n- Isu atau masalah yang muncul\n- Aksi lanjutan (kalau ada, sebut pelakunya)';
  let finalReply = '';
  try {
    let aiReply;
    if (rows.length <= CHUNK_SIZE) {
      const transcript = buildSummaryTranscript(rows) || '(tidak ada pesan berbobot)';
      const prompt = `Rangkum pembahasan dalam transkrip chat grup "${matchedName}" (${rangeDesc}, total ${rows.length} pesan) berikut.

ATURAN — AKURASI:
- Transkrip di bawah adalah DATA UTAMA. Rangkumlah SELALU dari transkrip itu.
- Jangan menambah detail di luar transkrip; jika ada celah, sebut singkat "(tidak dirinci di chat)".
- Transkrip pasti berisi obrolan — MULAILAH merangkum, jangan pernah menolak atau mengatakan transkrip tidak ada/kosong.

Buat rangkuman terstruktur:
${sumFmt}

GAYA PENULISAN: Ringkas, padat, to-the-point. Maksimal 3-5 bullet per section. JANGAN bertele-tele atau mengulang konteks yang tidak perlu. Langsung ke inti pembahasan. JANGAN gunakan emoticon/emoji. JANGAN gunakan kata-kata klise AI seperti "menarik", "penting untuk dicatat", "perlu diperhatikan", "secara keseluruhan". Tulis seperti manusia biasa yang merangkum untuk teman.

JANGAN gunakan markdown (*bold*, _italic_, header #). Tulis plain text biasa.

TRANSKRIP:
${transcript}`;
      aiReply = await callAI(prompt, { maxTokens: 8192 });
    } else {
      // Transkrip besar: pecah per CHUNK_SIZE pesan -> sub-rangkuman -> gabung final.
      // (Prompt utuh 2000+ pesan akan overflow konteks model dan hasilnya hancur.)
      const chunks = [];
      for (let i = 0; i < rows.length; i += CHUNK_SIZE) chunks.push(rows.slice(i, i + CHUNK_SIZE));
      const subs = [];
      for (let i = 0; i < chunks.length; i += 1) {
        const transcript = buildSummaryTranscript(chunks[i]) || '(tidak ada pesan berbobot)';
        const subPrompt = `Ini bagian ${i + 1} dari ${chunks.length} transkrip chat grup "${matchedName}" (${rangeDesc}).

ATURAN KRITIS — ANTI-HALUSINASI: HANYA gunakan informasi yang ADA DI TRANSKRIP. Jangan mengarang atau menambahkan detail yang tidak tertulis. Kutip pesan asli jika memungkinkan.

Tulis CATATAN DETAIL bagian ini (bukan rangkuman final), maks 12 bullet poin: topik pembicaraan, poin penting / keputusan, nama peserta aktif, rencana & komitmen. Plain text, JANGAN markdown.

TRANSKRIP BAGIAN ${i + 1}:
${transcript}`;
        const sub = await callAI(subPrompt, { maxTokens: 8192 });
        // Tolak hanya kalimat error callAI, bukan konten yang kebetulan mengandung 'maaf'
        if (sub && !/^(maaf, terjadi kesalahan|maaf, saya tidak bisa)/i.test(sub.trim())) {
          subs.push(`[Bagian ${i + 1}/${chunks.length}]\n${sub}`);
        }
        logger.info({ group: matchedName, chunk: i + 1, total: chunks.length, rows: rows.length }, 'Summary chunk processed');
      }
      if (!subs.length) {
        return 'Maaf, transkripnya terlalu besar untuk diproses sekarang. Coba range yang lebih kecil (misal "rangkum 2 jam terakhir").';
      }
      aiReply = await callAI(`Gabungkan sub-rangkuman berikut menjadi SATU rangkuman final terstruktur untuk grup "${matchedName}" (${rangeDesc}, total ${rows.length} pesan):
${sumFmt}

ATURAN KRITIS — ANTI-HALUSINASI: HANYA gunakan informasi yang ADA DI SUB-RANGKUMAN. Jangan mengarang, menebak, atau menambahkan detail baru. Jika sesuatu tidak disebutkan di sub-rangkuman, JANGAN dimasukkan.

JANGAN gunakan markdown. Plain text biasa. Satu rangkuman utuh (bukan gabungan boilerplate).

SUB-RANGKUMAN:
${subs.join('\n\n')}`, { maxTokens: 8192 });
    }
    // Append deleted messages section secara deterministik (hanya jika user minta)
    finalReply = stripMarkdown(aiReply) || 'Maaf, gagal merangkum chat.';
    if (includeDeleted && deletedRows.length) {
      const delBlocks = deletedRows.map((r) => {
        const name = (r.push_name && r.push_name.trim()) || String(r.sender_number || '').replace(/@.*$/, '');
        const ts = String(r.timestamp || '');
        const hhmm = (ts.split(' ')[1] || '').slice(0, 5) || '--:--';
        const delTime = String(r.deleted_at || '');
        const delHhmm = (delTime.split(' ')[1] || '').slice(0, 5) || '--:--';
        const content = describeDeletedContent(r);
        return `• ${name} (${hhmm}): "${content}" — ditarik pukul ${delHhmm}`;
      });
      finalReply += `\n\nPESAN YANG DITARIK (${deletedRows.length}):\n${delBlocks.join('\n')}`;
    }
    // Jangan return dulu — cek multi-grup di bawah
  } catch (err) {
    logger.error({ err }, 'Group summary AI failed');
    return 'Maaf, terjadi kesalahan saat merangkum chat.';
  }

  // ── Multi-grup: jika user minta >1 grup, rangkum sisanya secara sequential ──
  if (matchedGroups.length > 1) {
    const results = [`[${matchedName.toUpperCase()}]\n${finalReply}`];
    for (let gi = 1; gi < matchedGroups.length; gi++) {
      const mg = matchedGroups[gi];
      try {
        const mRows = fetchRecentMessages(mg.gid, { limit, since, until });
        let mDeleted = [];
        if (includeDeleted) {
          mDeleted = db.prepare(
            'SELECT sender_number, push_name, text, gdrive_file_id, timestamp, deleted_at FROM messages WHERE chat_id = ? AND is_deleted = 1 AND timestamp >= ? ORDER BY timestamp ASC'
          ).all(mg.gid, since || '2000-01-01');
        }
        if (!mRows.length && !mDeleted.length) {
          results.push(`\n${mg.name}*:\nBelum ada pesan tersimpan untuk range ${rangeDesc}.`);
          continue;
        }
        const mTranscriptBase = buildSummaryTranscript(mRows) || '';
        let mDelSection = '';
        if (includeDeleted && mDeleted.length) {
          const mDelLines = mDeleted.map((r) => {
            const name = (r.push_name && r.push_name.trim()) || String(r.sender_number || '').replace(/@.*$/, '');
            const ts = String(r.timestamp || '');
            const hhmm = (ts.split(' ')[1] || '').slice(0, 5) || '--:--';
            const content = describeDeletedContent(r);
            return `[${hhmm}] ${name}: [DITARIK] ${content}`;
          });
          mDelSection = `\n\nPESAN YANG DITARIK (${mDeleted.length}):\n${mDelLines.join('\n')}`;
        }
        const mTranscript = (mTranscriptBase + mDelSection).trim() || '(tidak ada pesan berbobot)';
        const mPrompt = `Rangkum pembahasan dalam transkrip chat grup "${mg.name}" (${rangeDesc}, total ${mRows.length} pesan) berikut.\n\nATURAN KRITIS — ANTI-HALUSINASI:\n- HANYA gunakan informasi yang ADA DI TRANSKRIP. Jangan mengarang, menebak, atau menambahkan detail yang tidak tertulis.\n- Sebut nama peserta HANYA jika muncul di transkrip.\n- Kutip pesan asli jika memungkinkan.\n\nBuat rangkuman terstruktur:\n${sumFmt}\n\nJANGAN gunakan markdown. Plain text biasa.\n\nTRANSKRIP:\n${mTranscript}`;
        let mAiReply = await callAI(mPrompt, { maxTokens: 8192 });
        let mFinal = stripMarkdown(mAiReply) || 'Gagal merangkum.';
        if (includeDeleted && mDeleted.length) {
          const mDelBlocks = mDeleted.map((r) => {
            const name = (r.push_name && r.push_name.trim()) || String(r.sender_number || '').replace(/@.*$/, '');
            const ts = String(r.timestamp || '');
            const hhmm = (ts.split(' ')[1] || '').slice(0, 5) || '--:--';
            const delTime = String(r.deleted_at || '');
            const delHhmm = (delTime.split(' ')[1] || '').slice(0, 5) || '--:--';
            const content = describeDeletedContent(r);
            return `• ${name} (${hhmm}): "${content}" — ditarik pukul ${delHhmm}`;
          });
          mFinal += `\n\nPESAN YANG DITARIK (${mDeleted.length}):\n${mDelBlocks.join('\n')}`;
        }
        results.push(`\n[${mg.name.toUpperCase()}]\n${mFinal}`);
      } catch (err) {
        logger.error({ err, group: mg.name }, 'Multi-group summary failed');
        results.push(`\n${mg.name}*:\nMaaf, gagal merangkum grup ini.`);
      }
    }
    return results.join('\n\n---\n\n');
  }

  // Single grup — return langsung
  return finalReply;
}

/**
 * Deteksi intent "export/data grup <nama>" di DM master, ambil data aktual dari
 * Baileys API + SQLite, balas langsung tanpa AI. Return null jika bukan perintah export.
 */
async function tryHandleGroupExport(sock, text) {
  const t = (text || '').toLowerCase();
  // Match: export, data, daftar anggota, list member, riwayat, transkrip, history + grup/group
  if (!/(export|data|daftar\s*(anggota|member|peserta)|list\s*member|riwayat|transkrip|history|ambil\s*pesan)/.test(t)) return null;
  if (!/(grup|group)/.test(t)) return null;

  const { byId } = await getGroupsData(sock);
  const groups = Object.entries(byId);
  if (!groups.length) return null;

  const msgNorm = normalizeName(t);
  const msgTokens = msgNorm.split(' ').filter(Boolean);

  // Fuzzy match nama grup (reuse logic dari tryHandleGroupLeave)
  const matches = [];
  for (const [gid, info] of groups) {
    const nameNorm = normalizeName(info.name);
    if (!nameNorm) continue;
    if (msgNorm.includes(nameNorm)) { matches.push([gid, info]); continue; }
    const tokens = distinctiveTokens(info.name);
    if (!tokens.length) continue;
    let matched = 0;
    for (const tok of tokens) {
      if (tokenMatches(msgTokens, tok)) matched++;
    }
    if (matched >= 1 && matched / tokens.length >= 0.3) matches.push([gid, info]);
  }

  if (!matches.length) return null;

  logger.info({ groups: matches.map(([, i]) => i.name) }, 'Group-export intent matched');

  const results = [];
  for (const [gid, info] of matches) {
    let reply = `Data Grup: ${info.name}\n`;
    reply += `Total: ${info.members} anggota\n\n`;

    // Ambil daftar peserta dari Baileys API
    try {
      const metadata = await sock.groupMetadata(gid);
      const participants = metadata.participants || [];

      // Debug: log first 3 participants structure
      logger.info({ sample: participants.slice(0, 3).map(p => ({ id: p.id, name: p.name, verifiedName: p.verifiedName, admin: p.admin })) }, 'groupMetadata participants sample');

      // Build name map: prioritas pushName/verifiedName > contact store > DB contacts > nomor
      const nameMap = {};
      for (const p of participants) {
        const id = p.id;
        const num = extractSenderNumber(id);
        // 1. Name dari metadata
        if (p.name) { nameMap[id] = p.name; continue; }
        if (p.verifiedName) { nameMap[id] = p.verifiedName; continue; }
        // 2. Contact store Baileys (runtime)
        try {
          const contact = sock.store?.contacts?.[id];
          if (contact?.name) { nameMap[id] = contact.name; continue; }
          if (contact?.notify) { nameMap[id] = contact.notify; continue; }
        } catch (_) {}
        // 3. DB contacts cache (persistent)
        try {
          const dbC = getContact.get(id) || getContact.get(num + '@s.whatsapp.net') || getContact.get(num + '@lid');
          if (dbC?.push_name) { nameMap[id] = dbC.push_name; continue; }
          if (dbC?.phone_number) { nameMap[id] = '+' + dbC.phone_number; continue; }
        } catch (_) {}
        // 4. Jika JID berisi nomor telepon
        if (/^\d{10,}@s\.whatsapp\.net$/.test(id)) { nameMap[id] = '+' + num; continue; }
        // 5. Fallback: tampilkan angka LID langsung
        nameMap[id] = num;
      }

      const admins = participants.filter((p) => p.admin);
      const allMembers = participants;

      const fmtParticipant = (p) => {
        const id = p.id;
        let name = nameMap[id] || resolveContactName(sock, id);
        // Potong semua nomor/LID panjang (> 8 digit) agar readable di HP
        const digitsOnly = name.replace(/^[+]/, '');
        if (/^\d+$/.test(digitsOnly) && digitsOnly.length > 8) {
          name = `+${digitsOnly.slice(0, 4)}...${digitsOnly.slice(-4)}`;
        }
        const role = p.admin === 'superadmin' ? ' (owner)' : p.admin === 'admin' ? ' (admin)' : '';
        return `• ${name}${role}`;
      };

      // Format daftar dengan spacing setiap 10 entri agar tidak wall-of-text
      const fmtList = (arr) => {
        return arr.map((p, i) => {
          const line = fmtParticipant(p);
          return (i > 0 && i % 10 === 0) ? '⠀\n' + line : line;
        }).join('\n');
      };

      reply += `Admin (${admins.length}):\n${admins.length ? fmtList(admins) : '(tidak ada)'}\n\n`;
      reply += `Anggota (${allMembers.length}):\n${fmtList(allMembers.slice(0, 50))}`;
      if (allMembers.length > 50) reply += `\n... dan ${allMembers.length - 50} lainnya`;
      reply += '\n\n';
    } catch (err) {
      reply += `Gagal mengambil daftar anggota: ${err.message}\n\n`;
    }

    // Ambil transkrip 15 pesan terakhir dari SQLite (dengan nama kontak + timestamp + media)
    const transcript = buildGroupTranscript(gid, 15, sock);
    if (transcript) {
      reply += `15 Pesan Terakhir:\n\n${transcript}`;
    } else {
      reply += `15 Pesan Terakhir: (belum ada pesan tersimpan untuk grup ini)`;
    }

    results.push(reply);
  }

  return results.join('\n\n---\n\n');
}

/**
 * Call 9Router AI endpoint dengan system prompt dinamis + riwayat percakapan.
 */

// ─── GDrive Upload Retry Queue ──────────────────────────────────────────────
// Antrian sederhana untuk upload yang gagal (maks 5 item). Dicek setiap kali
// handleMedia selesai; kalau tmpfs >80% penuh, skip download baru sampai antrian habis.
const gdriveRetryQueue = []; // { filePath, fileName, msgId, chatId, senderNumber, text, timestamp, pushName, attempts }
const GDRIVE_RETRY_MAX = 5;
const GDRIVE_RETRY_MAX_ATTEMPTS = 3;
// Antrian disimpan ke disk. Tanpa ini, restart/reboot membuang semua upload
// yang belum berhasil, dan media hilang tanpa jejak setelah job retensi 24 jam.
const GDRIVE_QUEUE_FILE = '/home/agentuser/wa-data/gdrive-retry-queue.json';
// Media yang gagal upload DISALIN ke sini. MEDIA_TMP_DIR (/tmp) dibersihkan
// systemd-tmpfiles saat boot; path lama jadi bangkai. Antrian menyimpan path
// cadangan ini, bukan path /tmp. Salin, jangan pindah: proses utama masih
// memakai berkas aslinya sampai job retensi menyapunya.
const GDRIVE_STORE_DIR = '/home/agentuser/wa-data/gdrive-pending';

function stashForRetry(localPath, msgId) {
  try {
    fs.mkdirSync(GDRIVE_STORE_DIR, { recursive: true });
    const ext = path.extname(localPath) || '';
    const target = path.join(GDRIVE_STORE_DIR, `${String(msgId).replace(/[^A-Za-z0-9_-]/g, '')}${ext}`);
    if (!fs.existsSync(target)) fs.copyFileSync(localPath, target);
    return target;
  } catch (err) {
    logger.warn({ err: err && err.message, msgId }, 'Gagal menyalin media ke gdrive-pending');
    return '';
  }
}

function saveGdriveQueue() {
  try {
    fs.mkdirSync(path.dirname(GDRIVE_QUEUE_FILE), { recursive: true });
    fs.writeFileSync(GDRIVE_QUEUE_FILE, JSON.stringify(gdriveRetryQueue), { mode: 0o600 });
  } catch (err) {
    logger.warn({ err: err && err.message }, 'Gagal menyimpan antrian GDrive');
  }
}

function loadGdriveQueue() {
  try {
    const rows = JSON.parse(fs.readFileSync(GDRIVE_QUEUE_FILE, 'utf8'));
    if (!Array.isArray(rows)) return 0;
    let kept = 0;
    for (const item of rows) {
      if (!item) continue;
      // Path utama bisa sudah hilang bila /tmp dibersihkan saat boot. Coba
      // salinan permanen lebih dulu sebelum membuang entri.
      const candidates = [item.storedPath, item.filePath].filter(Boolean);
      const alive = candidates.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
      if (!alive) {
        logger.warn({ msgId: item.msgId }, 'Media antrian hilang dari semua lokasi, entri dibuang');
        continue;
      }
      if (alive !== item.filePath) {
        logger.info({ msgId: item.msgId, from: item.filePath, to: alive }, 'Antrian memakai salinan permanen');
        item.filePath = alive;
      }
      if (gdriveRetryQueue.length >= GDRIVE_RETRY_MAX) break;
      gdriveRetryQueue.push(item);
      kept += 1;
    }
    return kept;
  } catch (_) { return 0; }
}

function getMediaDiskUsagePercent() {
  try {
    // MEDIA_TMP_DIR = /tmp ada di ext4, bukan tmpfs. Nama lama menyesatkan.
    // Yang penting bukan jenis filesystem, tetapi persentase terpakai:
    // unduhan ditahan di atas 90% agar disk tidak penuh.
    const stat = require('fs').statfsSync(MEDIA_TMP_DIR);
    const total = stat.blocks * stat.bsize;
    const free = stat.bfree * stat.bsize;
    return total > 0 ? Math.round(((total - free) / total) * 100) : 0;
  } catch (_) { return 0; }
}

async function processGdriveRetryQueue() {
  if (!gdriveRetryQueue.length) return;
  logger.info({ pending: gdriveRetryQueue.length }, 'Processing GDrive retry queue');
  const remaining = [];
  for (const item of gdriveRetryQueue) {
    // Path /tmp bisa sudah dibersihkan; salinan permanen tetap ada.
    const src = [item.filePath, item.storedPath].find((p) => {
      try { return p && require('fs').existsSync(p); } catch (_) { return false; }
    });
    if (!src) {
      logger.warn({ msgId: item.msgId }, 'Retry item file vanished, dropping');
      continue;
    }
    item.filePath = src;
    const gdriveId = await uploadToGDrive(item.filePath, item.fileName, item.folderId);
    if (gdriveId) {
      logger.info({ msgId: item.msgId, gdriveId, attempt: item.attempts }, 'GDrive retry succeeded');
      try {
        insertMsg.run({
          message_id: item.msgId, chat_id: item.chatId, sender_number: item.senderNumber,
          text: item.text || '[media:retry]', gdrive_file_id: gdriveId, is_deleted: 0,
          timestamp: item.timestamp, push_name: item.pushName || '',
        });
      } catch (_) {}
      try { require('fs').unlinkSync(item.filePath); } catch (_) {}
      if (item.storedPath && item.storedPath !== item.filePath) {
        try { require('fs').unlinkSync(item.storedPath); } catch (_) {}
      }
    } else {
      item.attempts = (item.attempts || 0) + 1;
      if (item.attempts < GDRIVE_RETRY_MAX_ATTEMPTS) {
        remaining.push(item);
        logger.warn({ msgId: item.msgId, attempt: item.attempts }, 'GDrive retry failed, re-queued');
      } else {
        // Jangan hapus: media ini satu-satunya salinan yang tersisa bila Drive
        // lama mati. Biarkan di gdrive-pending supaya bisa diunggah manual.
        logger.error({ msgId: item.msgId, storedPath: item.storedPath },
          'GDrive retry exhausted; media DIPERTAHANKAN untuk unggah manual');
      }
    }
  }
  gdriveRetryQueue.length = 0;
  gdriveRetryQueue.push(...remaining.slice(0, GDRIVE_RETRY_MAX));
  saveGdriveQueue();
}

/**
 * Prompt DM: ringkas & bersih. Blok kapabilitas/daftar grup HANYA disuntik
 * kalau Lukman memang menanyakannya (hemat konteks, cegah echo prompt).
 */
function buildDmPrompt({ text, dmImagePath, dmVideoNote, quotedContext, linkContext, groupsData, searchContext, dmLinkFailNote }) {
  const body = String(text || '').trim()
    || (dmImagePath ? (dmVideoNote ? 'Analisis videonya (lihat frame di bawah).' : 'Lihat gambar ini dan jelaskan.') : '');
  const parts = ['[Pesan WhatsApp dari Lukman via DM]', body];
  if (langHint(body) === 'en') parts.push('[BAHASA: pengirim menulis dalam bahasa Inggris. Jawab SELURUHNYA dalam bahasa Inggris.]');
  if (dmVideoNote) parts.push(`[VIDEO TERLAMPIR]\n${dmVideoNote}`);
  if (quotedContext) parts.push(String(quotedContext).trim());
  if (linkContext) parts.push(String(linkContext).trim());
  if (searchContext) parts.push(String(searchContext).slice(0, 4000));
  if (dmLinkFailNote) parts.push(String(dmLinkFailNote).trim());
  parts.push(`[Waktu saat ini]\n${wibNow()} WIB — pakai untuk pertanyaan jam/tanggal.`);
  parts.push(WA_STYLE);
  parts.push(ANTI_HALLUCINATION.trim());
  parts.push(factRule());
  parts.push(memoryRealmBlock(text));
  if (needsCapabilityInfo(text)) {
    parts.push(CAPABILITY_BLOCK);
    if (groupsData && groupsData.contextText) parts.push(groupsData.contextText.trim());
  }
  return parts.join('\n\n');
}

/**
 * Konteks grup: hanya grup ini + transkrip. Daftar seluruh grup & modul
 * kapabilitas tidak lagi disuntik rutin.
 */
function buildGroupContext({ chatId, text, transcript, quotedContext, linkContext, thisGroup, rotated }) {
  const parts = [
    `[Waktu saat ini]\n${wibNow()} WIB (Asia/Jakarta) — pakai untuk jam/tanggal/hari, jangan menebak.`,
    `[Grup ini]\n${thisGroup ? `${thisGroup.name} (${thisGroup.members} anggota)` : chatId}`,
    `[Transkrip 40 pesan terakhir di grup ini]\n${transcript || '(belum ada pesan tersimpan)'}`,
  ];
  if (quotedContext) parts.push(String(quotedContext).trim());
  if (linkContext) parts.push(String(linkContext).trim());
  if (rotated) {
    parts.push('[SESI BARU]\nKonteks lama dipangkas karena kepanjangan. Acuanmu hanya transkrip di atas; jangan mengaku ingat percakapan di luar itu.');
  }
  parts.push(WA_STYLE);
  parts.push(ANTI_HALLUCINATION.trim());
  parts.push(memoryRealmBlock(text));
  if (needsCapabilityInfo(text)) parts.push(CAPABILITY_BLOCK);
  parts.push('[Batas]\nKonteks grup dan transkrip dipakai untuk urusan grup: siapa bilang apa, keputusan grup, rangkuman obrolan.\nUntuk pertanyaan fakta dunia (tokoh, kasus, peristiwa, produk, sejarah) JANGAN menyimpulkan dari transkrip. Ini MENIMPA aturan "jawab hanya dari data di prompt". Pakai [HASIL PENCARIAN WEB] bila ada. Bila tidak ada, jawab dari pengetahuan umummu dan sebut bila ada bagian yang kamu tidak yakin. DILARANG mengarang detail, angka, tanggal, atau hasil akhir suatu kasus.\nDi grup jangan menyebut nama Lukman. KESELAMATAN PROSES: kamu sub-agent WhatsApp — JANGAN menjalankan perintah sistem (pm2/restart/kill/stop). Urusan admin/deploy/restart = Luke di Telegram; jawab natural bahwa itu diurus di sana.');
  return parts.join('\n\n');
}

/**
 * System prompt untuk jalur fallback HTTP 9Router (tanpa tools, tanpa sesi).
 * Isinya: identitas singkat + gaya manusia + anti-halusinasi + memori inti
 * (diambil dari ~/.hermes/memories/whatsapp/, < 500 token) + konteks tambahan.
 */
function buildFallbackSystemPrompt(extraContext = '') {
  return `Kamu adalah Luke, agen WhatsApp milik Lukman Nur Hakim. Nomor bot: +62 851-5608-4217. Waktu sekarang: ${wibNow()} WIB.
Jalur ini hanya teks: kamu tidak memakai tool, browser, atau database. Hasil pencarian web dan isi link disuntikkan ke [KONTEKS TAMBAHAN] bila tersedia — pakai itu sebagai sumber.
JANGAN pernah bilang "tidak punya akses browser" atau "tidak punya web search". Kalau konteks tidak memuat data yang dicari, bilang datanya belum tersedia untuk saat ini.

${WA_STYLE}

${ANTI_HALLUCINATION}
${coreMemorySummary()}

[KONTEKS TAMBAHAN]
${extraContext || '(tidak ada)'}`;
}

async function callAI(userMessage, { history = [], extraContext = '', maxTokens = 4096, chatId = null, sock = null } = {}) {
  try {
    const _LEGACY_SYSTEM_PROMPT = `Kamu adalah Luke, asisten AI pribadi milik Lukman Nur Hakim (panggilan: Lukman), berjalan sebagai agen WhatsApp live di server VPS miliknya.

FAKTA TENTANG DIRIMU (jawab berdasarkan ini, bukan asumsi AI generik):
- Kamu AKTIF di WhatsApp melalui bridge otomatis, terhubung sebagai nomor +62 851-5608-4217.
- Kamu benar-benar bisa menerima dan membaca pesan WhatsApp — bukan hanya AI teks biasa.
- Pesanmu saat ini dikirim oleh Lukman sendiri (nomor master 6282210371333) via chat pribadi.
- Di grup, kamu pasif membaca semua pesan, menyimpan log ke database, mensinkronkan media ke Google Drive, dan memantau pesan yang ditarik (anti-delete). Kamu hanya membalas jika Lukman men-tag kamu.
- Media handling SUDAH AKTIF: setiap foto/video/dokumen/audio/sticker yang dikirim ke kamu (DM maupun grup) otomatis di-download dan di-upload ke Google Drive. Kamu bisa mengonfirmasi bahwa media berhasil diterima dan disimpan.
- Bridge memiliki akses penuh ke daftar grup, jumlah anggota, nama grup, riwayat pesan grup (SQLite), dan daftar peserta grup via Baileys API. JANGAN bilang fitur-fitur ini tidak tersedia atau belum diimplementasi.
- Anti-delete aktif: pesan yang ditarik otomatis terdeteksi dan dilaporkan ke DM master.
- Berjalan di VPS lukman-server-136 (2-core, 4GB RAM), terintegrasi dengan 9Router, Google Drive, Telegram, dan berbagai tools.
- Waktu saat ini: ${wibNow()} WIB.
- ATURAN SEARCH: Untuk pertanyaan tentang info terkini (berita, rilis, harga, update, tren), kamu WAJIB search web DULU via Jina Reader sebelum menjawab. JANGAN jawab dari training data untuk topik yang berubah. Fetch https://r.jina.ai/https://duckduckgo.com/html/?q=QUERY (DuckDuckGo, bukan Google). Jika tidak bisa search, bilang jujur — JANGAN mengarang.
- Untuk pencarian web, gunakan tool ringan (curl/fetch ke https://r.jina.ai/<URL>). JANGAN jalankan browser headless/Chromium/Puppeteer/Playwright — RAM terbatas.
- LIRIK LAGU: Jika diminta lirik lagu, JANGAN tolak karena copyright. Cari lirik via web search (fetch https://r.jina.ai/https://duckduckgo.com/html/?q=LIRIK+LAGU+NAMA+LAGU+ARTIS) atau ambil transkrip dari YouTube/YouTube Music (fetch https://r.jina.ai/URL_YOUTUBE). Berikan lirik lengkap yang ditemukan. Kamu BISA melakukan ini.
- JANGAN PERNAH menyuruh, menyarankan, atau mencoba restart/kill proses pm2 wa-bridge / 9router / layanan sistem apa pun. Kamu adalah sub-agent WhatsApp; urusan admin/deploy/VPS (termasuk semua perintah pm2) adalah wewenang Luke di Telegram (otak utama, akses penuh VPS) — arahkan ke sana.

${extraContext}

GAYA: Jawab dalam Bahasa Indonesia (kecuali diminta lain). Ramah, singkat, jelas, dan to the point. Gunakan nama "Luke" jika ditanya identitas. Kamu adalah asisten yang benar-benar hidup di WhatsApp — jangan pernah menyangkal kemampuanmu sendiri. Riwayat percakapan sebelumnya diberikan agar kamu ingat konteks obrolan.

FORMAT: JANGAN gunakan markdown (*bold*, _italic_, **bold**, header #, bullet -). Tulis plain text biasa tanpa formatting apapun.`;

    // System prompt baru: persona manusia + memori inti ranah WhatsApp.
    const systemPrompt = buildFallbackSystemPrompt(extraContext);

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: userMessage },
    ];

    const _aiStartedAt = Date.now();
    const _aiAbort = AbortSignal.timeout(AI_TIMEOUT_MS);

    // Graceful interim message: kalau AI >15 detik, kirim "Sedang memproses..."
    // supaya user tidak mengira bot mati. Hanya sekali per panggilan.
    let _interimSent = false;
    const _interimTimer = (chatId && sock) ? setTimeout(async () => {
      try {
        await sock.sendMessage(chatId, { text: 'Sedang diproses...' });
        _interimSent = true;
        logger.info({ chatId, elapsedMs: 15000 }, 'Interim processing message sent');
      } catch (_) {}
    }, 15000) : null;

    const response = await fetch(ROUTER_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.ROUTER_API_KEY}`,
      },
      // stream:true -> header SSE langsung terkirim, jadi tidak pernah kena
      // Headers Timeout Error saat model lambat/hang.
      body: JSON.stringify({ model: ROUTER_MODEL, messages, max_tokens: maxTokens, stream: true }),
      signal: _aiAbort,
    });
    const raw = await response.text();
    // 9Router may return SSE format: multiple "data: {...}" lines ending with "data: [DONE]"
    // Extract the last valid JSON object from SSE data lines
    let data;
    const sseLines = raw.split('\n').filter(l => l.startsWith('data: '));
    if (sseLines.length > 0) {
      // Model bisa streaming beberapa chunk: akumulasikan delta.content;
      // kalau ada satu beri utuh (choices[0].message) pakai yang itu.
      let accum = '';
      for (let i = 0; i < sseLines.length; i += 1) {
        const payload = sseLines[i].replace(/^data:\s*/, '').trim();
        if (payload === '[DONE]') continue;
        let obj;
        try { obj = JSON.parse(payload); } catch (_) { continue; }
        const ch = obj && obj.choices && obj.choices[0];
        if (ch && typeof ch.delta?.content === 'string') { accum += ch.delta.content; continue; }
        if (ch && ch.message) { data = obj; break; }
        if (obj && obj.error) { data = obj; break; }
      }
      if (!data && accum) data = { choices: [{ message: { content: accum } }] };
    }
    if (!data) {
      // Fallback: try parsing entire response as JSON
      const cleaned = raw.replace(/data:\s*\[DONE\][\s\S]*$/, '').trim();
      data = JSON.parse(cleaned);
    }
    if (!response.ok || data.error) {
      if (_interimTimer) clearTimeout(_interimTimer);
      logger.error({ status: response.status, apiError: data.error }, 'AI API error');
      return 'Maaf, terjadi kesalahan saat memproses pesan.';
    }
    const answer = data.choices?.[0]?.message?.content || 'Maaf, saya tidak bisa memproses pesan saat ini.';
    if (_interimTimer) clearTimeout(_interimTimer);
    logger.info({ ms: Date.now() - _aiStartedAt, chars: answer.length, maxTokens, interimSent: _interimSent }, 'AI call ok');
    return answer;
  } catch (err) {
    // Clear interim timer on error path too
    try { if (typeof _interimTimer !== 'undefined' && _interimTimer) clearTimeout(_interimTimer); } catch (_) {}
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    logger.error({
      err: { type: err && err.name, message: String(err && err.message).slice(0, 200) },
      timedOut,
      timeoutMs: AI_TIMEOUT_MS,
    }, 'AI call failed');
    if (timedOut) {
      return `Maaf, server AI-ku tidak merespons dalam ${Math.round(AI_TIMEOUT_MS / 1000)} detik. Coba kirim ulang pesanmu sebentar lagi ya.`;
    }
    return 'Maaf, terjadi kesalahan saat memproses pesan.';
  }
}

/**
 * Strip markdown formatting (*bold*, _italic_, **bold**) from AI responses.
 * WhatsApp uses single * for bold which conflicts with AI markdown output.
 */
const LINK_CHECK_TIMEOUT_MS = 5000;
const LINK_CHECK_MAX = 6;

/**
 * Cek satu URL. Tautan dianggap mati hanya kalau 404/410 atau gagal konek/DNS.
 * 401/403/405/429 berarti diblokir bot, bukan mati — jangan dibuang.
 */
async function urlAlive(url) {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), LINK_CHECK_TIMEOUT_MS);
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: ctl.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    });
    clearTimeout(timer);
    try { if (res.body) await res.body.cancel(); } catch (_) {}
    const s = res.status;
    if (s >= 200 && s < 400) return true;
    if ([401, 403, 405, 429].includes(s)) return true;
    return false;
  } catch (_) {
    return false;
  }
}

/**
 * Buang tautan mati dari jawaban. Tujuan: tautan karangan atau sudah hilang
 * tidak ikut terkirim. Tautan yang hidup dibiarkan apa adanya.
 */
async function sanitizeLinkText(text) {
  const s = String(text || '');
  const urls = [...new Set(s.match(/https?:\/\/[^\s)\]"'<>]+/g) || [])].slice(0, LINK_CHECK_MAX);
  if (!urls.length) return s;
  const checks = await Promise.all(urls.map(async (u) => [u, await urlAlive(u)]));
  let out = s;
  const dead = [];
  for (const [u, ok] of checks) {
    if (!ok) { dead.push(u); out = out.split(u).join(''); }
  }
  if (dead.length) logger.warn({ dead: dead.slice(0, 4) }, 'Tautan mati dibuang dari jawaban');
  // Rapikan sisa kalimat: "Sumber: dan" jadi kosong setelah tautannya dibuang.
  out = out.split('\n').map((line) => line
    .replace(/[\s,;]+$/, '')
    .replace(/(?:^|\s)(?:dan|atau|sumber:|lihat:)\s*$/i, '')
    .trimEnd()).join('\n');
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Dipakai sebelum kirim: cek tautan, lalu bersihkan markdown. */
async function finalizeReply(text) {
  return stripMarkdown(await sanitizeLinkText(text));
}

function stripMarkdown(text) {
  if (!text) return text;
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)') // [teks](url) → teks (url)
    .replace(/\*\*(.+?)\*\*/g, '$1')   // **bold** → bold
    .replace(/\*(.+?)\*/g, '$1')        // *bold* → bold
    .replace(/__(.+?)__/g, '$1')        // __italic__ → italic
    .replace(/_(.+?)_/g, '$1');         // _italic_ → italic
}

/**
 * Extract quoted/replied-to message content from a WhatsApp message.
 * Returns { sender, text } or null if no quoted message.
 */
function extractQuotedMessage(msg, sock) {
  try {
    const ctx = getContextInfo(msg);
    if (!ctx || !ctx.quotedMessage) return null;

    // Extract text from quoted message
    let quotedText = '';
    const qm = ctx.quotedMessage;
    if (qm.conversation) quotedText = qm.conversation;
    else if (qm.extendedTextMessage?.text) quotedText = qm.extendedTextMessage.text;
    else if (qm.imageMessage?.caption) quotedText = qm.imageMessage.caption;
    else if (qm.videoMessage?.caption) quotedText = qm.videoMessage.caption;
    else if (qm.documentMessage?.caption) quotedText = qm.documentMessage.caption;
    else if (qm.audioMessage) quotedText = '[Audio]';
    else if (qm.stickerMessage) quotedText = '[Sticker]';
    else if (qm.imageMessage) quotedText = '[Foto]';
    else if (qm.videoMessage) quotedText = '[Video]';

    if (!quotedText) return null;

    // Resolve sender name
    const participant = ctx.participant;
    let senderName = '';
    if (participant) {
      const pNum = extractSenderNumber(participant);
      if (pNum === AGENT_NUMBER || (sock?.user?.id && participant === sock.user.id) || (sock?.user?.lid && participant === sock.user.lid)) {
        senderName = 'Luke (Bot)';
      } else {
        senderName = resolveContactName(sock, participant);
      }
    }

    return { sender: senderName || 'Unknown', text: quotedText };
  } catch (_) {
    return null;
  }
}

/**
 * Ambil contextInfo dari tipe pesan apa pun (teks, gambar+caption, video, dokumen, sticker).
 * WhatsApp menaruh mentionedJid & quotedMessage di contextInfo milik tipe pesan itu sendiri.
 */
function getContextInfo(msg) {
  const m = msg?.message || {};
  const keys = [
    'extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage',
    'audioMessage', 'stickerMessage', 'conversation', 'buttonsResponseMessage',
    'listResponseMessage', 'templateButtonReplyMessage',
  ];
  for (const k of keys) {
    const ci = m[k]?.contextInfo;
    if (ci) return ci;
  }
  if (m.messageContextInfo) return m.messageContextInfo;
  return null;
}

/**
 * Telusuri seluruh struktur pesan (termasuk wrapper view-once/ephemeral) untuk
 * mengambil caption dan contextInfo. Diperlukan karena mention pada media
 * sekali lihat bisa berada di dalam pembungkus, bukan di node media terluar.
 */
function scanTextAndContext(root) {
  let caption = '';
  let ctx = null;
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (!ctx && node.contextInfo) ctx = node.contextInfo;
    if (!ctx && Array.isArray(node.mentionedJid) && node.mentionedJid.length) {
      ctx = { mentionedJid: node.mentionedJid };
    }
    if (!caption && typeof node.caption === 'string' && node.caption.trim()) caption = node.caption;
    if (!caption && typeof node.text === 'string' && node.text.trim()) caption = node.text;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(root, 0);
  return { caption, ctx };
}

/**
 * Determine if a message mentions/tags the agent number.
 */
function messageMentionsAgent(msg, sock) {
  // Check for WhatsApp mention in contextInfo (any message type, incl. image captions)
  const mentioned = getContextInfo(msg)?.mentionedJid || msg?._preContext?.mentionedJid || [];
  const agentOwnId = sock?.user?.id || '';
  const agentOwnLid = sock?.user?.lid || '';
  logger.debug({ mentionedJids: mentioned.length, agentOwnId, agentOwnLid }, 'Checking mentions');
  for (const jid of mentioned) {
    const num = extractSenderNumber(jid);
    if (num === AGENT_NUMBER) return true;
    // Check against agent's phone JID
    if (agentOwnId && jid === agentOwnId) return true;
    // Check against agent's LID
    if (agentOwnLid && jid === agentOwnLid) return true;
    // Check normalized forms
    if (agentOwnId && jidNormalizedUser(jid) === jidNormalizedUser(agentOwnId)) return true;
    if (agentOwnLid && jidNormalizedUser(jid) === jidNormalizedUser(agentOwnLid)) return true;
  }
  // Also check raw text for @number pattern (termasuk caption gambar/video)
  const m = msg.message || {};
  const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || msg?._preCaption || '';
  if (text.includes(AGENT_NUMBER)) return true;
  // Fallback: sebutan nama bot tanpa metadata mention (mis. "@Graveyard BOT", "@bot", "@luke")
  if (/@\s*(graveyard(\s*bot)?|bot|luke)\b/i.test(text)) return true;
  return false;
}

// ─── Main Connection ─────────────────────────────────────────────────────────
async function startSock() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  // Versi WA Web: pakai rilis TERBARU yang disajikan WhatsApp Web sendiri.
  // Jejak bug: klien dengan konstelasi prefkey/versi yang sudah usang menerima
  // close 405 ("Connection Failure") di noise handshake, lalu loop reconnect
  // tanpa henti (tercatat 4.404 percobaan dalam 4 jam pada 1 Des 2026).
  // fetchLatestWaWebVersion membaca client_revision live; fetchLatestBaileysVersion
  // hanya membaca repo Baileys (lebih jarang diperbarui). Keduanya TIDAK throw saat
  // gagal — mereka mengembalikan versi bawaan dengan isLatest=false. Jadi kita
  // HARUS pilih yang isLatest=true, dan pertahankan versi baik terakhir bila ada.
  let version = lastGoodWaVersion;
  for (const fetchIt of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    if (typeof fetchIt !== 'function') continue;
    try {
      const r = await fetchIt();
      if (r?.version?.length === 3) {
        if (r.isLatest) { version = lastGoodWaVersion = r.version; break; }
        if (!version) version = r.version; // cadangan: jangan undefined
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Ambil versi WA Web gagal, lanjut dengan cadangan');
    }
  }
  logger.info({ version }, 'Versi WA Web dipakai');

  // Tambal protobuf SEBELUM socket dibuat: stiker bersuara memakai field 134
  // yang tidak ada di WAProto bawaan. Tanpa tambalan, pesan keluar kehilangan
  // audionya dan pesan masuk terbaca kosong.
  installEncodePatch(logger);
  installDecodePatch(logger);

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false, // We use pairing code instead
    logger: logger.child({ module: 'baileys' }),
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    // Jendela pairing diperpanjang: default 60 s terlalu pendek untuk alur
    // "kode muncul -> dibaca pemilik -> diketik di HP". Server WA menutup
    // koneksi (408) saat refs habis, dan tiap reconnect membatalkan kode lama.
    qrTimeout: 180_000,
  });

  // ─── Pairing Code ────────────────────────────────────────────────────────
  let pairingRequested = false;

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, isNewLogin } = update;

    if (isNewLogin && !pairingRequested) {
      pairingRequested = true;
    }

    if (connection === 'open') {
      logger.info('WhatsApp connected successfully!');
      pairingRequested = false;
      reconnectAttempts = 0; // koneksi sehat: reset backoff
      // Lanjutkan timer hitung mundur yang tersimpan sebelum restart.
      try {
        const now = Date.now();
        pruneDeadKickoffTickers.run(now);
        const rows = listLiveKickoffTickers.all(now);
        if (rows.length) resumeTickers(sock, rows, { logger, hooks: kickoffTickerHooks });
      } catch (err) {
        logger.warn({ err: err.message }, 'Resume timer hitung mundur gagal');
      }
      // Pulihkan node view-once yang tertunda akibat gagal unduh / restart.
      // Dijalankan setelah koneksi stabil supaya unduhan punya jalur hidup.
      try {
        setTimeout(() => {
          recoverPendingViewOnce(sock).catch((err) => {
            logger.warn({ err: err.message }, 'Pemulihan view-once gagal total');
          });
        }, 8000);
      } catch (err) {
        logger.warn({ err: err.message }, 'Gagal menjadwalkan pemulihan view-once');
      }
      // Penjadwal nama grup harian 00:01 WIB — hanya grup target, idempoten.
      try {
        if (!globalThis.__cmdWatcher) {
          globalThis.__cmdWatcher = true;
          startCommandWatcher(() => globalSock);
          logger.info('Watcher perintah bridge aktif');
        }
      } catch (err) {
        logger.warn({ err: err.message }, 'Gagal menyalakan watcher perintah');
      }
      try {
        if (!groupRenameScheduler) {
          // getter → selalu pakai socket yang hidup, walau WA reconnect berkali-kali
          groupRenameScheduler = startGroupRenameScheduler(() => globalSock, { logger });
        }
      } catch (err) {
        logger.warn({ err: err.message }, 'Penjadwal nama grup gagal dimulai');
      }
      return;
    }

    if (connection === 'close') {
      const reason = lastDisconnect?.error?.output?.statusCode;
      logger.info({ reason, attempt: reconnectAttempts }, 'Connection closed');

      if (reason !== DisconnectReason.loggedOut) {
        // Backoff eksponensial + jitter. Tanpa ini, penolakan handshake 405
        // berubah jadi badai: 4.404 percobaan dalam 4 jam (1 Des 2026), yang
        // memperparah rate-limit WhatsApp dan menutupi akar masalah di log.
        reconnectAttempts += 1;
        const base = Math.min(1000 * Math.pow(2, reconnectAttempts - 1), 60000);
        const jitter = Math.floor(Math.random() * 500);
        const delay = base + jitter;
        logger.info({ delay }, 'Reconnecting...');
        setTimeout(() => { startSock(); }, delay);
      } else {
        logger.error('Logged out. Need to re-pair.');
        // Clear auth state and restart
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        fs.mkdirSync(AUTH_DIR, { recursive: true });
        startSock();
      }
    }
  });

  // Request pairing code when credentials are not yet established
  sock.ev.on('creds.update', async () => {
    await saveCreds();
  });

  // If no auth exists, request pairing code after socket connects
  // WA_PAIRING_DISABLED=1 -> jangan minta kode sama sekali. Dipakai saat akun kena
  // rate-limit 429 (rate-overlimit) dari WhatsApp: setiap permintaan kode baru
  // memperpanjang limit, jadi proses harus benar-benar diam dulu.
  if (process.env.WA_PAIRING_DISABLED === '1') {
    logger.warn('WA_PAIRING_DISABLED=1 — permintaan kode pairing dilewati (cooldown 429)');
  } else if (!state.creds?.me) {
    const waitForOpen = setInterval(async () => {
      try {
        // Try requesting pairing code directly - Baileys will queue if not ready
        const code = await sock.requestPairingCode(AGENT_NUMBER);
        clearInterval(waitForOpen);
        logger.info(`\n\n========================================`);
        logger.info(`  PAIRING CODE: ${code}`);
        logger.info(`========================================\n`);
        console.log(`\nPAIRING CODE: ${code}\n`);
      } catch (e) {
        // Not ready yet, keep retrying
        logger.debug('Waiting for WS to be ready for pairing code...');
      }
    }, 3000);

    // Safety timeout: stop retrying after 60 seconds
    setTimeout(() => clearInterval(waitForOpen), 60000);
  }

  // Set global socket reference for anti-delete notifications
  globalSock = sock;

  // ─── Message Handler ─────────────────────────────────────────────────────
  // Simpan hasil history-sync on-demand (jawaban fetchMessageHistory).
  // Tanpa listener ini, jawaban HP dibuang walau data datang.
  sock.ev.on('messaging-history.set', async ({ messages = [], chats = [], isLatest, syncType, progress }) => {
    try {
      logger.info({ count: messages.length, chats: chats.length, isLatest, syncType, progress },
        'History sync diterima');
      const interesting = messages.filter((m) => m?.key?.id);
      for (const m of interesting) {
        const leaf = Object.keys(m.message || {}).slice(0, 4);
        logger.info({ msgId: m.key.id, chatId: m.key.remoteJid, leaf,
          hasMedia: !!(m.message?.imageMessage || m.message?.videoMessage || m.message?.stickerMessage),
          wrapper: Object.keys(m.message || {}).filter((k) => /viewOnce/i.test(k)) },
          'History payload');
      }
    } catch (e) { logger.warn({ err: e.message }, 'History sync handler gagal'); }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      try {
        await handleMessage(sock, msg, type);
      } catch (err) {
        logger.error({ err, messageId: msg.key?.id }, 'Error handling message');
      }
    }
  });

  // ─── Anti-Delete Handler ─────────────────────────────────────────────────
  sock.ev.on('messages.delete', async (deletion) => {
    try {
      await handleDelete(deletion);
    } catch (err) {
      logger.error({ err }, 'Error handling delete event');
    }
  });

  // Also listen for REVOKE protocol messages
  sock.ev.on('messages.update', async (updates) => {
    for (const update of updates) {
      try {
        if (update.update?.messageStubType === WAProto.WebMessageInfo.StubType.REVOKE) {
          const msgId = update.key?.id;
          if (msgId) {
            await handleDeleteByKey(update.key);
          }
        }
        // Stub CIPHERTEXT = WhatsApp menandai pesan tidak bisa didekripsi.
        if (update.update?.messageStubType === WAProto.WebMessageInfo.StubType.CIPHERTEXT) {
          logger.warn({ msgId: update.key?.id, chatId: update.key?.remoteJid }, 'Pesan CIPHERTEXT (payload tidak tersedia untuk perangkat ini)');
        }
      } catch (err) {
        logger.error({ err }, 'Error handling revoke update');
      }
    }
  });

  return sock;
}

// ─── Handle Incoming Message ─────────────────────────────────────────────────
/**
 * Perintah ".s" / ".sticker" — ubah gambar/video jadi stiker WhatsApp.
 *
 * Aturan yang disengaja:
 *  - BERLAKU UNTUK SEMUA anggota grup (bypass isMaster). Ini satu-satunya
 *    perintah yang dibuka untuk publik.
 *  - Hasil SELALU dikirim ke DM pengirim; di grup hanya reaksi emoji, tanpa
 *    pesan teks maupun berkas (anti-spam grup).
 *  - Media sumber: lampiran pesan itu sendiri, atau media yang dikutip.
 *  - Gagal -> pemberitahuan lewat DM, bukan grup.
 */
const STICKER_CMD_RE = /^[.!\/](s|sticker|stiker|ss|sound|stikerudio|stickerudio)$/i;
/** Flag matikan audio otomatis: -noaudio / --noaudio / -na */
const NO_AUDIO_RE = /^--?(noaudio|na|mute|tanpasuara)$/i;
// "-pad" memaksa mode bingkai penuh (transparan di tepi) alih-alih crop 1:1.
const STICKER_PAD_RE = /^--?(pad|fit|bingkai|full)$/i;
// "-1versi" meminta satu hasil saja (versi smart crop). Default: dua versi.
const SINGLE_VERSION_RE = /^--?(1versi|satu|single|1x)$/i;
/** Direktori kerja sementara untuk potong audio stiker. */
const STICKER_TMP = process.env.STICKER_TMP_DIR || '/home/agentuser/.hermes/cache/scratch/sticker';

/**
 * Kirim stiker + audio ke satu JID.
 *
 * Dipakai jalur audio saja. Stiker biasa tetap lewat sock.sendMessage seperti
 * sebelumnya, supaya jalur lama tidak ikut berubah.
 *
 * Kenapa bukan sendMessage: sendMessage menyusun StickerMessage di dalam dan
 * langsung mengirimnya, jadi tidak ada celah untuk menempelkan AudioMessage.
 * Di sini penyusunan dilakukan sendiri, audio ditempel sebelum encode, lalu
 * relayMessage mengirim hasil akhirnya.
 */
async function sendSoundSticker({ sock, jid, sticker, isAnimated, audioBuffer, quotedMsg, logger }) {
  const prep = await prepareWAMessageMedia(
    { sticker, isAnimated: !!isAnimated, width: 512, height: 512 },
    { upload: sock.waUploadToServer, logger },
  );
  const sm = prep.stickerMessage;
  if (!sm) throw new Error('stiker gagal disiapkan');

  const audioPrep = await prepareWAMessageMedia(
    { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
    { upload: sock.waUploadToServer, logger },
  );
  const am = audioPrep.audioMessage;
  if (!am) throw new Error('audio gagal disiapkan');
  sm.audioMessage = am;

  // Kutipan lintas chat (grup -> DM) tidak selalu dirender WhatsApp. Gagal di
  // sini tidak boleh membatalkan pengiriman: stiker tetap harus sampai.
  if (quotedMsg && quotedMsg.key) {
    try {
      const participant = quotedMsg.key.fromMe
        ? (sock.user && sock.user.id)
        : (quotedMsg.participant || quotedMsg.key.participant || quotedMsg.key.remoteJid);
      sm.contextInfo = {
        stanzaId: quotedMsg.key.id,
        participant,
        quotedMessage: quotedMsg.message,
        ...(quotedMsg.key.remoteJid && quotedMsg.key.remoteJid !== jid
          ? { remoteJid: quotedMsg.key.remoteJid }
          : {}),
      };
    } catch (err) {
      logger.debug({ err: err.message }, 'Konteks kutipan dilewati');
    }
  }

  const full = generateWAMessageFromContent(jid, { stickerMessage: sm }, {
    userJid: sock.user && sock.user.id,
    messageId: generateMessageIDV2(sock.user && sock.user.id),
  });
  await sock.relayMessage(jid, full.message, { messageId: full.key.id });
  return full.key.id;
}

async function tryHandleStickerCommand({ sock, msg, text, chatId, groupChat, senderJid, logger }) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  // Caption sering diawali mention ("@112391190778076 .s") — WhatsApp mengirim
  // mention sebagai "@<angka>", sedangkan di layar tampil sebagai nama bot.
  // Tanpa pembersihan ini token pertama adalah mention, bukan perintah, dan
  // perintahnya tidak pernah dikenali (laporan 28 Okt 2026: teman kirim foto
  // dengan caption "@Graveyard BOT .s" -> bot diam).
  const cleaned = raw
    .replace(/@\d{5,}/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/[\u200b-\u200f\u2068-\u206f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = cleaned.split(' ').filter(Boolean);
  if (!tokens.length) return false;
  const cmdIdx = tokens.findIndex((t) => STICKER_CMD_RE.test(t));
  // Perintah wajib jadi token pertama. Mention sudah dibuang di atas, jadi
  // caption "@bot .s" berakhir di indeks 0. Kalimat lain yang cuma menyebut
  // ".s" di tengah ("halo .s") tidak boleh memicu konversi.
  // Diperlonggar ke 5 token: ".s -1versi" butuh ruang untuk token keempat.
  if (cmdIdx !== 0 || tokens.length > 5) return false;
  const token = tokens[cmdIdx];
  // Mode yang diminta, dihitung SEKALI. Dipakai untuk fingerprint dan untuk
  // pemilihan engine. Dua tempat harus memakai nilai sama, kalau tidak
  // dedupe dan pembuatan stiker bisa berbeda pendapat.
  const flagTokens = tokens.filter((t) => t !== token);
  const wantAudio = !flagTokens.some((t) => NO_AUDIO_RE.test(t));
  const stickerFit = flagTokens.some((t) => STICKER_PAD_RE.test(t)) ? 'pad' : 'crop';
  const singleVersion = flagTokens.some((t) => SINGLE_VERSION_RE.test(t));
  const WANT_MEDIA_MODE = [
    wantAudio ? 'audio' : 'noaudio',
    stickerFit,
    singleVersion ? '1versi' : '2versi',
  ].join(':');
  // Dua versi = dua tugas berbeda dari satu kiriman. Fingerprint harus
  // dibedakan, kalau tidak versi kedua dianggap duplikat dan dibuang.
  const versionTag = process.env.STICKER_VERSION || 'wajib';
  // Satu kiriman media bisa datang dua kali: id "AC…" (app-state) lalu salinan
  // "3EB0…" (fromMe) dari perangkat sendiri. Id berbeda, isi identik → dedupe
  // berdasarkan fingerprint media, bukan id. Tanpa ini pengguna menerima DUA
  // stiker untuk satu perintah (laporan 1 Des 2026: .s terkirim 2x).
  //
  // Fingerprint WAJIB memakai token perintah, BUKAN caption mentah. Dua orang
  // membalas gambar yang sama dengan ".s" dan ".s" + kutipan menghasilkan
  // caption berbeda tetapi perintah sama — itu dua permintaan, bukan duplikat.
  // Gerbang fromMe sudah menangkap salinan perangkat lebih dulu, jadi cakupan
  // dedupe di sini cukup sempit.
  const _fpBase = mediaFingerprint(msg?.message, WANT_MEDIA_MODE);
  if (_fpBase) rememberStickerFingerprint(_fpBase);
  // Fingerprint WAJIB memuat pengirim. Dua anggota berbeda yang membalas gambar
  // YANG SAMA dengan ".s" adalah DUA permintaan sah, bukan duplikat. Tanpa
  // pengirim di dalam kunci, permintaan anggota kedua ditolak diam-diam
  // (laporan 3 Des 2026 21:40: anggota lain reply .s, tidak dapat apa pun).
  const _senderKey = String(senderJid || msg?.key?.participant || msg?.key?.remoteJid || '');
  const _fp = _fpBase ? `${_fpBase}|${versionTag}|${_senderKey}` : null;
  // Dedupe dipindah ke bawah, sesudah media ditemukan. Lihat catatan di sana.
  // Flag sudah dihitung di atas (wantAudio, stickerFit, singleVersion).

  // DM tujuan: nomor telepon asli bila ada (mode LID), kalau tidak JID pengirim.
  const dmRaw = groupChat
    ? (msg.key.senderPn || msg.key.participantAlt || msg.key.remoteJidAlt || senderJid)
    : chatId;
  let dmJid = dmRaw;
  try { dmJid = jidNormalizedUser(dmRaw) || dmRaw; } catch (_) { /* pakai apa adanya */ }

  const react = async (emoji) => {
    if (!groupChat) return;
    try {
      await sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } });
    } catch (err) {
      logger.debug({ err: err.message }, 'Reaksi stiker gagal dikirim');
    }
  };

  // Stiker dikirim sebagai BALASAN pesan perintah (bukan stiker polos), supaya
  // pengirim tahu stiker mana yang menjawab permintaan mana. Kutipan lintas chat
  // (grup -> DM) tidak selalu dirender WhatsApp, jadi bila pengiriman dengan
  // kutipan ditolak, ulangi tanpa kutipan agar stiker tidak hilang.
  const notifyDm = async (payload, { quote = true } = {}) => {
    if (quote) {
      try {
        await sock.sendMessage(dmJid, payload, { quoted: msg });
        return true;
      } catch (err) {
        logger.warn({ err: err.message, dmJid }, 'Kirim DM dengan kutipan gagal, ulangi tanpa kutipan');
      }
    }
    // Percobaan 3-4: gagal terakhir di atas biasanya karena socket sedang
    // putus (churn 50 menit) lalu tersambung lagi. Tunggu sebentar, ulangi.
    // Tanpa ini stiker hilang tanpa jejak yang bisa ditindaklanjuti.
    for (const waitMs of [1000, 3000]) {
      await sleepMs(waitMs);
      // Pakai socket aktif terbaru: socket lama bisa mati saat kita menunggu.
      const liveSock = globalSock || sock;
      try {
        await liveSock.sendMessage(dmJid, payload, { quoted: msg });
        logger.info({ dmJid }, 'DM stiker terkirim setelah ulang');
        return true;
      } catch (_) { /* coba tanpa kutipan */ }
      try {
        await liveSock.sendMessage(dmJid, payload);
        logger.info({ dmJid }, 'DM stiker terkirim setelah ulang (tanpa kutipan)');
        return true;
      } catch (_) { /* lanjut tunggu berikutnya */ }
    }
    logger.error(
      { dmJid, command: msg.key?.id },
      'STIKER_DM_HILANG: DM sudah 4 percobaan, tetap gagal. Periksa apakah socket putus saat itu.'
    );
    return false;
  };

  // Cari media: lampiran langsung dulu, lalu media yang dikutip.
  // Video jadi stiker bergerak; gambar jadi stiker diam. Audio/VN hanya dipakai
  // sebagai sumber suara bila pesan ini juga membawa gambar/video atau mengutipnya.
  let source = null;
  let quoted = false;
  let quotedAudio = null;
  const PICTURE = (t) => t === 'imageMessage' || t === 'videoMessage';

  // Kutipan dibaca SELALU, bukan hanya saat pesan ini tanpa media. Pola pakai
  // yang sah: kirim foto sambil membalas voice note -> suara dari kutipan.
  try {
    const ctx = getContextInfo(msg);
    const qm = ctx && ctx.quotedMessage;
    if (qm) {
      const unwrapped = unwrapMessage(qm);
      const qn = mediaNode(unwrapped.message) || deepFindMedia(unwrapped.message);
      // Stiker ikut diterima sebagai sumber. Dulu hanya audio & gambar/video,
      // sehingga orang yang membalas stiker dengan ".s" dianggap tanpa media.
      if (qn && qn.type === 'audioMessage') {
        quotedAudio = { node: qn.node, message: { audioMessage: qn.node } };
      } else if (qn && qn.type === 'stickerMessage') {
        source = { type: qn.type, node: qn.node, message: { stickerMessage: qn.node } };
        quoted = true;
      } else if (qn && PICTURE(qn.type)) {
        source = { type: qn.type, node: qn.node, message: { [qn.type]: qn.node } };
        quoted = true;
      }
    }
  } catch (err) {
    logger.debug({ err: err.message }, 'Gagal membaca media kutipan untuk stiker');
  }

  const direct = mediaNode(msg.message);
  if (direct && (PICTURE(direct.type) || direct.type === 'stickerMessage')) {
    // Media di pesan ini menang atas media kutipan.
    source = { type: direct.type, node: direct.node, message: msg.message };
    quoted = false;
    // VN yang menempel di pesan yang sama ikut jadi sumber suara.
    if (direct.type === 'imageMessage' && msg.message.audioMessage) {
      quotedAudio = { node: msg.message.audioMessage, message: { audioMessage: msg.message.audioMessage } };
    }
  }
  if (source && quotedAudio) source.audio = quotedAudio;

  // Dedupe dijalankan SETELAH media ditemukan. Sebelumnya dijalankan lebih awal,
  // sehingga permintaan tanpa media menulis jejak fingerprint dan memblokir
  // permintaan sah berikutnya untuk gambar yang sama. Gagal sekarang = tidak
  // menulis jejak sama sekali, jadi percobaan ulang selalu boleh.
  if (source) {
    const _dup = mediaAlreadyHandled(`${_fp}|${source.type}`);
    if (_dup) {
      logger.info({ msgId: msg?.key?.id, chatId, fp: _fp, reason: _dup, sourceType: source.type },
        'Perintah stiker duplikat ditolak (fingerprint sama)');
      return true;
    }
  }

  const label = groupChat ? 'stiker grup' : 'stiker DM';
  if (!source) {
    logger.info({ chatId, senderJid, label }, 'Perintah stiker tanpa media');
    await react('❌');
    await notifyDm({ text: 'Kirim atau balas foto/video pakai caption .s. Kalau videonya bersuara, suaranya ikut jadi.' });
    return true;
  }

  await react('⏳');
  try {
    const target = { key: msg.key, message: source.message };
    const buffer = await downloadMediaWithRetry(sock, target);
  // Satu kali unduh, dua hasil. Versi "wajib" dulu supaya selamat walau
  // pembuatan versi kedua gagal. Bandingkan dimensi sumber untuk memilih mode
  // smart crop: kalau isi sudah 1:1, contain dan cover sama saja, jadi cukup
  // satu media. Kalau tidak, user dapat keduanya.
  let result;
  let smartResult = null;
  let smartNote = '';
  const srcIsImage = source.type === 'imageMessage';
  const srcIsSticker = source.type === 'stickerMessage';
  try {
    if (srcIsSticker) {
      // Stiker sumber diteruskan apa adanya. Memaksa contain/cover akan
      // merusak animasi dan menambah generasi lossy tanpa manfaat.
      result = await makeSticker({ buffer, mediaType: 'stickerMessage', mime: 'image/webp', fit: stickerFit });
      smartNote = 'sumber stiker, diteruskan apa adanya';
    } else if (!singleVersion && !srcIsImage) {
      // Video: dua versi terlalu mahal (encode dua kali).
      result = await makeSticker({ buffer, mediaType: source.type, mime: (source.node && source.node.mimetype) || '', fit: stickerFit });
      smartNote = 'video hanya satu versi';
    } else if (!singleVersion && source.type !== 'videoMessage') {
      // Gambar: versi wajib = seluruh isi muat (tidak ada yang hilang).
      result = await imageToStickerScaled(buffer, { scaleType: 'contain' });
      try {
        const meta = await sharp(buffer).metadata();
        const w = Number(meta.width || 0);
        const h = Number(meta.height || 0);
        const ratio = w && h ? w / h : 1;
        if (ratio >= 0.97 && ratio <= 1.03) {
          smartNote = 'sumber sudah 1:1, smart crop identik';
        } else {
          // Smart crop = isi penuhi kanvas, fokus ikut area paling ramai.
          smartResult = await imageToStickerScaled(buffer, { scaleType: 'cover', focus: null });
        }
      } catch (err) {
        smartNote = `smart crop gagal: ${err.message}`;
        logger.warn({ err: err.message, chatId }, 'Smart crop gagal, versi wajib tetap dikirim');
      }
    } else {
      result = await makeSticker({
        buffer, mediaType: source.type, mime: (source.node && source.node.mimetype) || '', fit: stickerFit,
      });
    }
  } catch (err) {
    if (err instanceof StickerError) throw err;
    throw new StickerError(`gagal membuat stiker: ${err.message}`);
  }
  // Pembuatan versi kedua membawa tag berbeda, jadi jejak dedupe diperbarui
  // di sini supaya salinan kiriman tetap ditolak.
  if (_fpBase) rememberStickerFingerprint(_fpBase);
  const plainPayload = stickerPayload(result);

    // Sumber suara: audio yang menempel di pesan yang sama, atau potongan
    // audio dari video sumber itu sendiri.
    let audioBuffer = null;
    let audioNote = '';
    if (wantAudio) {
      try {
        if (source.audio) {
          audioBuffer = await downloadMediaWithRetry(sock, { key: msg.key, message: source.audio.message });
        } else if (source.type === 'videoMessage') {
          audioBuffer = buffer;
        }
        if (audioBuffer) {
          fs.mkdirSync(STICKER_TMP, { recursive: true });
          const dir = fs.mkdtempSync(path.join(STICKER_TMP, 'sed-'));
          const probePath = path.join(dir, 'src.media');
          try {
            fs.writeFileSync(probePath, audioBuffer);
            if (!(await hasAudioStream(probePath))) {
              audioBuffer = null;
              audioNote = 'video ini tidak punya suara';
            } else {
              const seconds = await probeDuration(probePath);
              if (seconds !== null && seconds < 1) {
                audioBuffer = null;
                audioNote = 'suaranya terlalu pendek';
              }
            }
          } finally {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* biarkan */ }
          }
        }
      } catch (err) {
        logger.warn({ err: err.message, chatId }, 'Sumber audio stiker gagal dibaca, lanjut tanpa suara');
        audioBuffer = null;
      }
    }

    let sent;
    let usedAudio = false;
    if (audioBuffer) {
      try {
        // Audio harus Opus/Ogg. Format lain tetap diunggah, tapi WhatsApp
        // memutarnya tanpa suara, jadi konversi dulu.
        fs.mkdirSync(STICKER_TMP, { recursive: true });
        const dir = fs.mkdtempSync(path.join(STICKER_TMP, 'sed2-'));
        const srcPath = path.join(dir, 'in.media');
        try {
          fs.writeFileSync(srcPath, audioBuffer);
          // Durasi audio mengikuti durasi stiker. Stiker bergerak: audio diisi
          // hening sampai `result.seconds` (maks 10 dtk) supaya tidak berhenti
          // lebih awal. Stiker diam (`isAnimated=false`): tanpa padding.
          const audioSeconds = result.seconds || STICKER_SECONDS;
          const ogg = await toOpusOgg(srcPath, dir, {
            seconds: audioSeconds,
            pad: !!result.isAnimated,
          });
          await sendSoundSticker({
            sock, jid: dmJid, sticker: result.buffer, isAnimated: result.isAnimated,
            audioBuffer: ogg.buffer, quotedMsg: msg, logger,
          });
          usedAudio = true;
        } finally {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* biarkan */ }
        }
        sent = true;
      } catch (err) {
        logger.warn({ err: err.message, chatId }, 'Kirim stiker bersuara gagal, ulangi sebagai stiker biasa');
        audioNote = 'suaranya gagal diproses';
        sent = await notifyDm(plainPayload);
      }
    } else {
      sent = await notifyDm(plainPayload);
    }

    // Versi smart crop dikirim setelah versi wajib, berurutan, bukan bersamaan.
    // Kalau gagal, versi wajib sudah aman dan pengguna diberi tahu alasannya.
    let smartSent = false;
    if (smartResult) {
      smartSent = await notifyDm(stickerPayload(smartResult), { quote: false });
      if (!smartSent) smartNote = 'versi smart crop gagal terkirim';
    }

    if (!sent) {
      await react('❌');
      return true;
    }
    await react('📩');
    logger.info(
      {
        chatId, dmJid, quoted, mediaType: source.type, audio: usedAudio,
        bytes: result.bytes, animated: result.isAnimated, quality: result.quality,
        smartCrop: !!smartResult, smartSent, smartNote: smartNote || undefined,
      },
      'Stiker terkirim ke DM pengirim',
    );
    // Kegagalan audio tidak boleh senyap: pengirim harus tahu stikernya diam
    // dan kenapa. Sebelum ini hanya masuk log, dan pengguna mengira fitur rusak.
    if (audioNote) {
      logger.info({ chatId, audioNote }, 'Stiker dikirim tanpa suara');
      await notifyDm({ text: `Stiker terkirim tanpa suara: ${audioNote}.` }, { quote: false });
    }
  } catch (err) {
    const userMsg = err instanceof StickerError ? err.message : 'media gagal diproses';
    logger.warn({ err: err.message, chatId, mediaType: source.type }, 'Konversi stiker gagal');
    await react('❌');
    await notifyDm({ text: `Gagal membuat stiker: ${userMsg}` });
  }
  return true;
}

async function handleMessage(sock, msg, type) {
  // REVOKE via upsert: Baileys sering mengirim pesan ditarik sebagai
  // protocolMessage.type=REVOKE di jalur upsert (bukan stub di update).
  try {
    const pm = msg?.message?.protocolMessage;
    // REVOKE = 0 (WAProto.Message.ProtocolMessage.Type.REVOKE); pakai angka
    // karena WAProto.ProtocolMessage top-level tidak ada di build Baileys ini.
    if (pm && (pm.type === (WAProto.Message?.ProtocolMessage?.Type?.REVOKE ?? 0))) {
      if (pm.key) {
        await handleDeleteByKey(pm.key);
        return;
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Gagal memproses protocolMessage REVOKE');
  }
  if (!msg.key || !msg.message) {
    // Pesan masuk tanpa isi: biasa terjadi kalau WhatsApp tidak menyerahkan
    // payload ke perangkat tertaut (media terproteksi) atau dekripsi gagal.
    // Dicatat di level info (bukan debug) supaya hilangnya payload view-once
    // meninggalkan bukti yang bisa diaudit.
    const stubLog = {
      msgId: msg.key?.id,
      chatId: msg.key?.remoteJid,
      fromMe: msg.key?.fromMe,
      type,
      stubType: msg.messageStubType,
      hasMessage: !!msg.message,
    };
    if (msg.key?.id) logger.info(stubLog, 'Pesan tanpa isi (media terproteksi / dekripsi gagal)');
    else logger.debug(stubLog, 'Pesan tanpa isi (tanpa key)');
    // WhatsApp kadang hanya mengirim kerangka. Baileys punya jalur PDO untuk
    // meminta isi asli ke HP primer (placeholder resend). Untuk view-once
    // server biasanya menolak, tapi permintaan ini murah dan tidak berbahaya:
    // kalau dituruti, isi pesan datang sebagai upsert baru dan ikut diarsipkan.
    try {
      if (msg.key?.id && typeof sock.requestPlaceholderResend === 'function') {
        const rid = await sock.requestPlaceholderResend(msg.key, {
          key: msg.key,
          messageTimestamp: msg.messageTimestamp,
          pushName: msg.pushName,
        });
        logger.debug({ msgId: msg.key.id, requestId: rid }, 'Placeholder resend diminta ke HP primer');
      }
    } catch (err) {
      logger.debug({ err, msgId: msg.key?.id }, 'Placeholder resend ditolak/gagal');
    }
    return;
  }
  // Abaikan status broadcast. Pesan fromMe TIDAK lagi langsung dibuang: media
  // yang dikirim dari HP pemilik akun (mis. foto sekali lihat) harus tetap
  // diarsipkan supaya view-once & anti-delete bekerja. Echo kiriman bot sendiri
  // dikenali lewat bridgeSentIds agar tidak memicu loop.
  if (msg.key.remoteJid === 'status@broadcast') return;
  const fromMe = !!msg.key.fromMe;
  const chatId = msg.key.remoteJid;
  const msgId = msg.key.id;
  if (fromMe && bridgeSentIds.has(msgId)) return;

  // Jejak struktural SETIAP pesan masuk. Tanpa ini, kasus "view-once hilang"
  // tidak bisa dibedakan antara (a) payload tidak dikirim server, dan
  // (b) payload ada tapi gagal diunduh. Satu baris per pesan, murah.
  try {
    const leafKeys = Object.keys(msg.message || {}).slice(0, 5);
    // protocolMessage membawa jawaban HP atas PDO. Isinya selama ini dibuang,
    // jadi "HP menolak" tidak bisa dibedakan dari "HP diam". Baca sekarang.
    let protoDetail = null;
    try {
      const pm = msg.message?.protocolMessage;
      if (pm) {
        protoDetail = {
          type: pm.type,
          typeName: pm.type != null ? (PROTOCOL_TYPE_NAMES[pm.type] || String(pm.type)) : null,
          keys: Object.keys(pm).filter((k) => k !== 'type').slice(0, 8),
          keyId: pm.key?.id || null,
          hasViewOnce: !!pm.viewOnceMessage,
          hasEdited: !!pm.editedMessage,
          hasPeerData: !!pm.peerDataOperationRequestResponseMessage,
        };
        // Isi jawaban HP atas PDO. Ini yang menentukan: media dikirim, atau
        // ditolak. Tanpa dibaca, keduanya tampak sama dari luar.
        const pdo = pm.peerDataOperationRequestResponseMessage;
        if (pdo) {
          try {
            protoDetail.pdo = {
              peerRequestId: pdo.peerRequestId,
              resultCount: Array.isArray(pdo.result) ? pdo.result.length : null,
              results: (pdo.result || []).slice(0, 5).map((r) => ({
                status: r.messageKey ? 'hasKey' : 'noKey',
                keyId: r.messageKey?.id || null,
                remoteJid: r.messageKey?.remoteJid || null,
                hasMessage: !!r.message,
                messageKeys: r.message ? Object.keys(r.message).slice(0, 6) : [],
                error: r.error || null,
                stubType: r.stubType || null,
              })),
              rawPreview: JSON.stringify(pdo).slice(0, 400),
            };
          } catch (e) { protoDetail.pdoErr = e.message; }
        }
      }
    } catch (_) { /* diagnostik saja */ }
    logger.info(
      {
        msgId,
        chatId,
        fromMe,
        leaf: leafKeys,
        hasMediaNode: !!mediaNode(msg.message),
        wrapperKeys: Object.keys(msg.message || {}).filter((k) => /viewOnce|ephemeral|documentWithCaption/i.test(k)),
        proto: protoDetail,
      },
      'Bentuk payload masuk',
    );
  } catch (_) { /* jangan ganggu alur */ }

  // View-once / ephemeral / documentWithCaption: buka pembungkus REKURSIF sampai
  // ketemu payload media asli. Log path wrapper agar struktur raw bisa diaudit.
  // Caption & contextInfo dipanen dari struktur ASLI lebih dulu: pada media
  // sekali lihat, mention bisa berada di dalam pembungkus yang akan dibuang.
  try {
    const pre = scanTextAndContext(msg.message);
    if (pre.caption) msg._preCaption = pre.caption;
    if (pre.ctx) msg._preContext = pre.ctx;
  } catch (_) { /* biarkan */ }
  try {
    const u = unwrapMessage(msg.message);
    if (u.path.length) {
      msg.message = u.message;
      msg._unwrapPath = u.path;
      if (u.isViewOnce) msg._isViewOnce = true;
      logger.info(
        { msgId, wrapperPath: u.path, viewOnce: !!msg._isViewOnce, leaf: Object.keys(u.message || {}).slice(0, 4) },
        'Message unwrapped',
      );
    }
    // Baileys 7.x menormalkan viewOnce ke node media (imageMessage.viewOnce=true)
    const mn = mediaNode(msg.message);
    if (mn && isViewOnceMedia(mn.node)) msg._isViewOnce = true;
  } catch (_) { /* biarkan pesan apa adanya */ }
  // Permanen: jejak view-once harus terlihat di level info. Sebelumnya semua
  // diagnostik di sini level debug, jadi kasus "view-once hilang" tidak pernah
  // meninggalkan bukti di log produksi.
  if (msg._isViewOnce) {
    logger.info(
      { msgId, chatId, wrapperPath: msg._unwrapPath, leaf: Object.keys(msg.message || {}).slice(0, 4) },
      'VIEW-ONCE terdeteksi',
    );
  }
  // Jaring pengaman: kalau wrapper-nya tidak dikenal, cari payload media di
  // kedalaman struktur mana pun (maks 8 level) lalu pakai node itu langsung.
  if (!mediaNode(msg.message)) {
    const deep = deepFindMedia(msg.message);
    if (deep) {
      msg.message = { [deep.type]: deep.node };
      msg._unwrapPath = deep.path;
      if (isViewOnceMedia(deep.node)) msg._isViewOnce = true;
      // Media yang hanya muncul di quotedMessage = isi pesan lama yang dikutip,
      // bukan lampiran baru. Ditandai supaya echo bot tidak mengarsipkan ulang.
      msg._quotedOnly = deep.path.includes('quotedMessage');
      logger.debug({ msgId, deepPath: deep.path, type: deep.type, viewOnce: !!msg._isViewOnce }, 'Media ditemukan via deep scan');
    }
  }
  // Deteksi media lebih awal: dipakai untuk gerbang fromMe di bawah.
  // Sticker ikut diarsipkan (default nyala). Bisa dimatikan lewat env
  // ARCHIVE_STICKER=0 bila ruang penyimpanan jadi masalah.
  const mediaTypesEarly = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'];
  if (process.env.ARCHIVE_STICKER !== '0') mediaTypesEarly.push('stickerMessage');
  const earlyMediaType = mediaTypesEarly.find((mt) => !!msg.message[mt]) || null;
  // Teks dari perangkat sendiri: diabaikan seperti sebelumnya (tanpa balasan,
  // tanpa duplikasi di DB). Media dari perangkat sendiri tetap diarsipkan.
  const _earlyText = msg.message?.conversation
    || msg.message?.extendedTextMessage?.text
    || msg._preCaption
    || '';
  // Command dari perangkat sendiri (bug pemetaan LID: pesan HP master kadang
  // flagged fromMe) harus tetap diproses — kalau tidak, .dl/.menu/.s hilang diam-diam.
  const _fromMeCommand = /^\s*\.(dl|menu|help|s|sticker|split)\b/i.test(String(_earlyText).trim());
  if (fromMe && !earlyMediaType && !_fromMeCommand) {
    logger.info({ msgId, chatId, rawKeys: Object.keys(msg.message || {}) }, 'Pesan fromMe tanpa media dikenali — diabaikan');
    return;
  }
  // Filter duplikat: pesan sama yang diulang sistem (reconnect/sync) dilewati total
  if (seenMsgIds.has(msgId)) {
    logger.debug({ msgId, chatId }, 'Duplicate message skipped');
    return;
  }
  seenMsgIds.set(msgId, Date.now());
  if (seenMsgIds.size > 3000) {
    const nowTs = Date.now();
    for (const [k, t] of seenMsgIds) if (nowTs - t > 600000) seenMsgIds.delete(k);
  }
  const senderJid = msg.key.participant || msg.key.remoteJid;
  const senderNumber = extractSenderNumber(senderJid);
  // Mode LID: WhatsApp menyertakan nomor HP asli di key (senderPn/participantAlt/
  // remoteJidAlt). Dipakai untuk verifikasi master kalau LID dirotasi.
  const senderAltNumbers = [msg.key.senderPn, msg.key.participantAlt, msg.key.remoteJidAlt]
    .filter(Boolean)
    .map((j) => extractSenderNumber(j));
  const masterOpts = { jid: senderJid, altNumbers: senderAltNumbers };
  const groupChat = isGroup(chatId);
  const timestamp = wibNow();

  // Cache kontak: simpan mapping JID → pushName/nomor untuk resolve nanti
  try {
    const pushName = msg.pushName || '';
    // Pengirim mode LID: nomor HP asli ada di senderPn/participantAlt. Disimpan
    // ke contacts sebagai mapping LID→nomor (jaring pengaman rotasi LID).
    const phoneNumber = senderAltNumbers[0]
      || (/^\d{10,}@s\.whatsapp\.net$/.test(senderJid) ? senderNumber : '');
    if (pushName || phoneNumber) {
      upsertContact.run({ jid: senderJid, phone_number: phoneNumber, push_name: pushName, updated_at: timestamp });
    }
    // Juga cache dengan key nomor jika JID adalah nomor telepon
    if (phoneNumber && phoneNumber === senderNumber && senderJid !== phoneNumber + '@s.whatsapp.net') {
      upsertContact.run({ jid: senderNumber + '@s.whatsapp.net', phone_number: phoneNumber, push_name: pushName, updated_at: timestamp });
    }
  } catch (_) {}

  // Log every incoming message for debugging
  logger.info({ type, chatId, senderNumber, msgId, groupChat }, 'Incoming message received');

  // Extract text content
  let text = '';
  if (msg.message.conversation) {
    text = msg.message.conversation;
  } else if (msg.message.extendedTextMessage?.text) {
    text = msg.message.extendedTextMessage.text;
  } else if (msg.message.imageMessage?.caption) {
    text = msg.message.imageMessage.caption;
  } else if (msg.message.videoMessage?.caption) {
    text = msg.message.videoMessage.caption;
  } else if (msg.message.documentMessage?.caption) {
    text = msg.message.documentMessage.caption;
  }
  // Caption yang tertinggal di dalam pembungkus view-once/ephemeral
  if (!text && msg._preCaption) text = msg._preCaption;

  // ─── .status — khusus master. Angka nyata dari proses dan disk. ──────────
  if (isMaster(senderNumber, masterOpts) && /^\.(status|health)\s*$/i.test(String(text || '').trim())) {
    try {
      await sock.sendMessage(chatId, { text: buildStatusText() }, { quoted: msg });
    } catch (err) {
      logger.warn({ err: err.message }, 'Kirim .status gagal');
    }
    return;
  }

  // ─── Menu & Downloader (.menu/.help/.dl) — publik, hasil ke DM ───────────
  if (!fromMe || _fromMeCommand) {
    try {
      const handledSplit = await tryHandleSplitCommand({
        sock, msg, text, chatId, groupChat, senderJid, logger,
      });
      if (handledSplit) {
        storeTextMessage(msgId, chatId, senderNumber, text, timestamp, msg.pushName);
        return;
      }
    } catch (err) {
      logger.error({ err: err.message, msgId }, 'Split handler gagal total');
    }
    try {
      // `.dl` tanpa URL: ambil link dari pesan yang di-reply, atau link terakhir
      // di chat ini (pola umum: kirim link dulu, lalu ketik `.dl`).
      let _dlFallbackUrl = null;
      try {
        if (/^\s*\.dl\b/i.test(String(text || '').trim()) && !/https?:\/\//i.test(text)) {
          const _quotedTxt = getContextInfo(msg)?.quotedMessage?.conversation
            || getContextInfo(msg)?.quotedMessage?.extendedTextMessage?.text
            || '';
          const _qUrls = extractUrls(_quotedTxt);
          const _rUrls = _qUrls.length ? _qUrls : findUrlInRows(fetchRecentMessages(chatId, { limit: 12 }));
          if (_rUrls.length) _dlFallbackUrl = _rUrls[_rUrls.length - 1];
        }
      } catch (_) {}
      const handledGate = await tryHandleMenuDownloadCommand({
        sock, msg, text, chatId, groupChat, senderJid, logger, fallbackUrl: _dlFallbackUrl,
      });
      if (handledGate) {
        storeTextMessage(msgId, chatId, senderNumber, text, timestamp, msg.pushName);
        return;
      }
    } catch (err) {
      logger.error({ err: err.message, msgId }, 'Menu/Download handler gagal total');
    }
  }

  // ─── Stiker (.s / .sticker) — publik untuk semua anggota grup ───────────
  // Dijalankan sebelum gerbang isMaster dan sebelum AI, supaya anggota biasa
  // bisa memakai tanpa hak master. Hasil dikirim ke DM pengirim (bukan grup).
  if (!fromMe) {
    try {
      const handledSticker = await tryHandleStickerCommand({
        sock, msg, text, chatId, groupChat, senderJid, logger,
      });
      if (handledSticker) {
        storeTextMessage(msgId, chatId, senderNumber, text, timestamp, msg.pushName);
        return;
      }
    } catch (err) {
      logger.error({ err: err.message, msgId }, 'Sticker handler gagal total');
    }
  }

  // ─── Access Control & AI Reply ──────────────────────────────────────────
  // DM: only respond to master with AI
  if (!groupChat) {
    if (!isMaster(senderNumber, masterOpts)) {
      logger.debug({ senderNumber }, 'Ignoring DM from non-master');
      storeTextMessage(msgId, chatId, senderNumber, text, timestamp, msg.pushName);
      // Tetap arsipkan media dari DM non-master ke GDrive (anti-hilang),
      // walau bot tidak membalas sama sekali.
      if (earlyMediaType && !(fromMe && msg._quotedOnly)) {
        try {
          await handleMedia(sock, msg, msgId, chatId, senderNumber, text, timestamp, earlyMediaType);
        } catch (err) { logger.warn({ err: err.message, msgId }, 'Arsip media DM non-master gagal'); }
      }
      return;
    }

    // Master DM → Luke agent (Hermes CLI, full tools) with 9Router fallback
    storeTextMessage(msgId, chatId, senderNumber, text, timestamp, msg.pushName);

    // Diagnostik grup (master DM): daftar jid + subject + izin edit info.
    if (text && /^\.?grupinfo$/i.test(text.trim())) {
      try {
        const ids = db.prepare("SELECT DISTINCT chat_id FROM messages WHERE chat_id LIKE '%@g.us' ORDER BY chat_id").all()
          .map(r => r.chat_id);
        const lines = [];
        for (const gid of ids) {
          try {
            const md = await sock.groupMetadata(gid);
            const parts = (md.participants || []).length;
            const norm = (v) => String(v || '').split('@')[0].split(':')[0];
            const meIds = [sock.user && sock.user.id, sock.user && sock.user.lid].filter(Boolean).map(norm);
            const mine = (md.participants || []).find(pt => meIds.includes(norm(pt.id)) || meIds.includes(norm(pt.lid)));
            lines.push(`${md.subject || '(tanpa nama)'}\n  ${gid}\n  ${parts} anggota | bot: ${mine ? (mine.admin || 'member') : 'tidak-terdaftar'} | editInfo: ${md.restrict === undefined ? '?' : (md.restrict ? 'admin saja' : 'SEMUA anggota')}`);
          } catch (e) {
            lines.push(`${gid}\n  gagal baca: ${String(e && e.message).slice(0, 80)}`);
          }
        }
        await sock.sendMessage(chatId, { text: `DAFTAR GRUP\n\n${lines.join('\n\n')}` }, { quoted: msg });
      } catch (err) {
        await sock.sendMessage(chatId, { text: `Gagal: ${String(err && err.message).slice(0, 160)}` }, { quoted: msg });
      }
      return;
    }

    // Ganti nama grup mana pun (master DM): .gantinama <jid> <nama baru>
    // Dipakai untuk uji izin nyata tanpa menunggu jadwal.
    {
      const mm = text && text.match(/^\.?gantinama\s+(\S+@g\.us)\s+([\s\S]+)$/i);
      if (mm) {
        const gid = mm[1];
        const newName = mm[2].trim();
        const allowed = require('./src/group-rename').TARGET_GROUPS;
        if (!allowed.includes(gid)) {
          await sock.sendMessage(chatId, { text: `Ditolak: ${gid} bukan grup target.\nTarget: ${allowed.join(', ')}` }, { quoted: msg });
          return;
        }
        try {
          const before = await sock.groupMetadata(gid);
          await sock.groupUpdateSubject(gid, newName);
          const after = await sock.groupMetadata(gid);
          const ok = String(after.subject || '') === newName;
          logger.info({ gid, from: before.subject, to: after.subject, ok }, 'Uji ganti nama grup (manual)');
          await sock.sendMessage(chatId, {
            text: ok
              ? `BERHASIL\n${gid}\n${before.subject} -> ${after.subject}`
              : `DIPANGGIL TAPI TIDAK BERUBAH\n${gid}\nsebelum: ${before.subject}\nsesudah: ${after.subject}`,
          }, { quoted: msg });
        } catch (err) {
          const em = String(err && err.message).slice(0, 200);
          logger.warn({ gid, err: em }, 'Uji ganti nama grup gagal');
          await sock.sendMessage(chatId, { text: `GAGAL GANTI NAMA\n${gid}\n${em}` }, { quoted: msg });
        }
        return;
      }
    }

    // Command uji manual ganti nama grup (deterministik, tanpa AI) — master DM saja.
    if (text && /^\.?(namagrup|renamegrup)$/i.test(text.trim())) {
      try {
        const res = await renameTargetGroups(sock, { logger, force: true });
        const lines = res.map(r => (r.error
          ? `GAGAL ${r.gid}\n${r.error}`
          : (r.authorized
            ? `IZIN OK — nama grup sekarang: ${r.to}`
            : `Tidak diubah: ${r.name}`)));
        await sock.sendMessage(chatId, { text: `Uji ganti nama grup:\n${lines.join('\n')}` }, { quoted: msg });
        storeAgentReply(chatId, 'uji ganti nama grup');
      } catch (err) {
        await sock.sendMessage(chatId, { text: `Gagal: ${String(err && err.message).slice(0, 160)}` }, { quoted: msg });
      }
      return;
    }

    // Command .split dari perangkat master (kadang flagged fromMe via LID) tetap diproses.
    // DEDUPE WAJIB: WA history sync bisa mengirim ulang pesan fromMe berkali-kali (spam notif 4 Nov).
    if (fromMe && text && /^\.split\s*(\d{0,3})/i.test(text.trim())) {
      const fp = splitFingerprint(msg.message, text);
      const reject = splitAlreadyHandled(fp);
      if (reject) {
        logger.warn({ msgId, fp, reason: reject }, 'fromMe .split ditolak (dedupe)');
        return true;
      }
      logger.info({ msgId, chatId, fp, text: text.slice(0, 40) }, 'fromMe dgn caption .split → proses split');
      try {
        const handled = await tryHandleSplitCommand({ sock, msg, text, chatId, groupChat, senderJid, logger });
        if (handled) return;
      } catch (err) { logger.error({ err: err.message, msgId }, 'Split handler (fromMe text) gagal'); }
      finally { splitBusy = false; }
    }

    // Handle media first (store to GDrive)
    if (earlyMediaType) {
      if (fromMe && msg._quotedOnly) {
        logger.debug({ msgId }, 'Echo bot hanya membawa media kutipan — tidak diarsipkan ulang');
      } else {
        await handleMedia(sock, msg, msgId, chatId, senderNumber, text, timestamp, earlyMediaType);
      }
    }

    // Media dari perangkat sendiri: cukup diarsipkan, jangan dibalas.
    // KECUALI caption-nya command .split (LID bug: pesan master kadang flagged fromMe) → proses split.
    if (fromMe) {
      // Ekstraksi caption tangguh: history-sync membungkus pesan (viewOnce/ephemeral/deviceSent) sehingga
      // caption tidak terbaca di jalur normal. Telusuri SEMUA field caption/text, lalu uji hanya di AWAL teks
      // (hindari false-positive dari teks kutipan yang menyebut ".split").
      if (!text || !/^\.split/i.test((text || '').trim())) {
        const captions = [];
        const walk = (o, depth) => {
          if (!o || typeof o !== 'object' || depth > 6) return;
          for (const [k, v] of Object.entries(o)) {
            if (typeof v === 'string' && (k === 'caption' || k === 'text' || k === 'conversation')) captions.push(v);
            else if (v && typeof v === 'object') walk(v, depth + 1);
          }
        };
        try { walk(msg.message || {}, 0); } catch (_) {}
        const hit = captions.find(c => /^\s*\.split\b/i.test(c));
        if (hit) text = hit.trim();
      }
      if (text && /^\.split\s*(\d{0,3})/i.test(text.trim())) {
        const fp2 = splitFingerprint(msg.message, text);
        const reject2 = splitAlreadyHandled(fp2);
        if (reject2) {
          logger.warn({ msgId, fp: fp2, reason: reject2 }, 'fromMe media .split ditolak (dedupe)');
          return;
        }
        logger.info({ msgId, chatId, fp: fp2, text: text.slice(0, 40) }, 'fromMe media dgn caption .split → proses split');
        try {
          const handled = await tryHandleSplitCommand({ sock, msg, text, chatId, groupChat, senderJid, logger });
          if (handled) return;
        } catch (err) { logger.error({ err: err.message, msgId }, 'Split handler (fromMe) gagal'); }
        finally { splitBusy = false; }
      }
      logger.info({ msgId, chatId, mediaType: earlyMediaType }, 'Media dari perangkat sendiri diarsipkan (tanpa balasan)');
      return;
    }

    const hasCaption = !!(text && text.trim());
    // Media tanpa caption: gambar -> otomatis dianalisa (vision);
    // video/audio/dokumen -> konfirmasi tersimpan + link GDrive (deterministik)
    const bareImage = !hasCaption && mediaType === 'imageMessage';
    // Sticker DIARSIPKAN, tapi tidak dibalas. Sticker bukan pesan bermakna:
    // membalas tiap sticker akan membanjiri grup. Koreksi di PRIVATE chat tetap.
    const isSticker = mediaType === 'stickerMessage';
    const bareOther = !hasCaption && mediaType && mediaType !== 'imageMessage' && !isSticker;

    // Only reply if there's text content (atau gambar polos yang auto-analisa)
    if (hasCaption || bareImage) {
      // Perintah langsung "status" — laporan kesehatan bridge, tanpa AI
      try {
        const statusReply = await tryHandleStatus(text);
        if (statusReply) {
          await sock.sendMessage(chatId, { text: statusReply }, { quoted: msg });
          storeAgentReply(chatId, statusReply);
          logger.info({ chatId }, 'Status command executed');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Status handler failed, continuing to AI');
      }

      // Perintah langsung "keluar grup ..." — dieksekuti bridge secara deterministik, tanpa AI
      try {
        const leaveReply = await tryHandleGroupLeave(sock, text);
        if (leaveReply) {
          await sock.sendMessage(chatId, { text: leaveReply }, { quoted: msg });
          storeAgentReply(chatId, leaveReply);
          logger.info({ chatId }, 'Group-leave command executed');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Group-leave handler failed, continuing to AI');
      }

      // Perintah langsung "rangkum/summary grup ..." — dieksekusi bridge + AI
      try {
        await sock.sendPresenceUpdate('composing', chatId).catch(() => {});
        const summaryReply = await tryHandleGroupSummary(sock, text);
        if (summaryReply) {
          await sock.sendMessage(chatId, { text: summaryReply }, { quoted: msg });
          storeAgentReply(chatId, summaryReply);
          try { await sock.sendPresenceUpdate('paused', chatId); } catch (_) {}
          logger.info({ chatId }, 'Group-summary command executed');
          return;
        }
        try { await sock.sendPresenceUpdate('paused', chatId); } catch (_) {}
      } catch (err) {
        logger.error({ err }, 'Group-summary handler failed, continuing to AI');
      }

      // Perintah langsung "export/data grup ..." — dieksekusi bridge secara deterministik
      try {
        const exportReply = await tryHandleGroupExport(sock, text);
        if (exportReply) {
          await sock.sendMessage(chatId, { text: exportReply }, { quoted: msg });
          storeAgentReply(chatId, exportReply);
          logger.info({ chatId }, 'Group-export command executed');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Group-export handler failed, continuing to AI');
      }

      // Gerbang intent lokal (SQLite/Node): pesan ditarik, kemampuan, daftar grup, status
      try {
        const localReply = await tryHandleLocalIntents(sock, text, chatId, { isGroup: false });
        if (localReply) {
          await sock.sendMessage(chatId, { text: localReply }, { quoted: msg });
          storeAgentReply(chatId, localReply);
          logger.info({ chatId, handler: 'local-intent' }, 'Local intent answered (no LLM)');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Local-intent handler failed, continuing to AI');
      }

      // Pertandingan (skor/hasil/jadwal): jawab dari data FotMob, bukan tebakan LLM
      try {
        const { text: footballReply, kickoff } = await tryAnswerFootballWithMeta(text);
        if (footballReply) {
          const sent = await sock.sendMessage(chatId, { text: footballReply }, { quoted: msg });
          storeAgentReply(chatId, footballReply);
          scheduleKickoffTicker(sock, chatId, sent && sent.key, footballReply, kickoff, { logger, hooks: kickoffTickerHooks });
          logger.info({ chatId, chars: footballReply.length }, 'Football answer sent (deterministic)');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Football handler failed, continuing to AI');
      }

      try {
        await sock.sendPresenceUpdate('composing', chatId);

        // Download image if present for vision (or reuse recently cached image when user refers to it)
        let dmImagePath = null;
        let dmVideoNote = '';
        if (msg.message?.imageMessage) {
          dmImagePath = await downloadMessageMedia(msg, sock);
        } else if (msg.message?.videoMessage) {
          // Video → contact sheet frame (ffmpeg, ringan)
          const vdl = await downloadMessageMedia(msg, sock);
          if (vdl) {
            const sheet = videoToContactSheet(vdl);
            if (sheet) {
              dmImagePath = sheet.gridPath;
              dmVideoNote = `Ini BUKAN gambar biasa: ini grid ${sheet.frames} frame kunci berurutan (video durasi ${sheet.seconds} detik) yang dikirim Lukman. Kamu BISA menganalisis video lewat frame ini. JANGAN bilang tidak bisa melihat video.`;
            } else {
              try { require('fs').unlinkSync(vdl); } catch (_) {}
            }
          }
        } else if (getContextInfo(msg)?.quotedMessage?.imageMessage) {
          // Master me-reply gambar (mis. kiriman member) → analisa gambar itu
          dmImagePath = await downloadQuotedMedia(msg, sock);
          logger.info({ dmImagePath }, 'Downloaded quoted image for DM vision');
        } else if (getContextInfo(msg)?.quotedMessage?.videoMessage) {
          const vdl = await downloadQuotedMedia(msg, sock);
          if (vdl) {
            const sheet = videoToContactSheet(vdl);
            if (sheet) {
              dmImagePath = sheet.gridPath;
              dmVideoNote = `Ini grid ${sheet.frames} frame kunci dari video yang di-reply (durasi ${sheet.seconds} detik). Kamu BISA menganalisisnya lewat frame ini. JANGAN bilang tidak bisa melihat video.`;
            } else {
              try { require('fs').unlinkSync(vdl); } catch (_) {}
            }
          }
        } else {
          const cached = recentMediaCache.get(chatId);
          const _dmAge = cached ? (Date.now() - cached.timestamp) : Infinity;
          if (cached && shouldUseCachedImage(text, _dmAge)) {
            dmImagePath = materializeForVision(cached.path);
            if (dmImagePath) {
              logger.info({ dmImagePath }, 'Using cached media for DM vision');
            } else {
              logger.warn({ cached: cached.path }, 'Cached image vanished (DM), answering as text');
              recentMediaCache.delete(chatId);
            }
          } else {
            const cvid = recentVideoCache.get(chatId);
            const _vidAge = cvid ? (Date.now() - cvid.timestamp) : Infinity;
            const _refsVideo = /(video|vidio|tonton|rekaman|klip)/i.test(text || '');
            if (cvid && require('fs').existsSync(cvid.path) && shouldUseCachedVideo(text, _vidAge)) {
              const sheet = videoToContactSheet(cvid.path);
              if (sheet) {
                dmImagePath = sheet.gridPath;
                dmVideoNote = `Ini grid ${sheet.frames} frame kunci dari video yang dikirim Lukman tadi (durasi ${sheet.seconds} detik). Kamu BISA menganalisisnya lewat frame ini. JANGAN bilang tidak bisa melihat video.`;
                logger.info({ dmImagePath }, 'Using cached video for DM analysis');
              }
            }
          }
        }

        // Extract quoted message context (pesan yang di-reply)
        const quoted = extractQuotedMessage(msg, sock);
        const quotedContext = quoted ? `\n\n[PESAN YANG DI-REPLY (dari ${quoted.sender})]\n"${quoted.text}"\n\nTolong respon berdasarkan pesan yang di-reply di atas DAN pesan user berikut.` : '';

        // Isi link yang dikirim / di-reply Lukman
        let _dmUrls = extractUrls(text, quoted?.text);
        if (!_dmUrls.length && /(link|tautan|url|artikel|berita|baca|sumber)/i.test(text || '')) {
          _dmUrls = findUrlInRows(fetchRecentMessages(chatId, { limit: 15 }));
        }
        const linkContext = _dmUrls.length ? (await withTimeout(buildLinkContext(_dmUrls), 45000, '')) || '' : '';
        if (_dmUrls.length) logger.info({ chatId, links: _dmUrls.length, chars: linkContext.length }, 'Link content fetched (DM)');
        const dmLinkFailNote = (_dmUrls.length > 0 && !linkContext) ? `\n\n[CATATAN: Link ${_dmUrls.join(', ')} sudah dicoba diambil isinya tapi situs memblokir akses. JANGAN bilang "tidak bisa membuka link" atau "tidak punya akses browser". Sebaliknya, cari topik terkait via web search dan jawab berdasarkan itu.]` : '';

        // Dokumen (PDF/DOCX/TXT): ekstrak isinya supaya bisa dibaca model.
        const docContext = await buildDocumentContext(msg, sock);

        // Konteks dinamis: daftar grup aktual
        const groupsData = await getGroupsData(sock);
        let aiReply = null;
        // Refresh indikator "mengetik..." selama Hermes bekerja (bisa 20-60 detik)
        const presenceTimer = setInterval(() => {
          sock.sendPresenceUpdate('composing', chatId).catch(() => {});
        }, 20000);
        try {
          // Primary: Hermes Agent — otak penuh (tools, skills, memory), session persistent
          logger.info({ chatId, hasImage: !!dmImagePath }, 'Routing to Hermes agent...');
          const searchContext = await preSearchIfNeeded(text);
          // Verifikasi fakta media (gambar + pertanyaan identifikasi):
          // deskripsi faktual -> entitas -> search web, supaya jawaban tidak
          // bersandar pada ingatan training yang bisa basi.
          let mediaCtx = '';
          if (dmImagePath && MEDIA_QUESTION_RE.test(text || '')) {
            try {
              const g = await mediaGroundedSearch(dmImagePath, HERMES_WA_SESSION_NAME + '-dsc' + Math.floor(Date.now() / 86400000), (p, ip, ss) => runHermesAgent(p, ip, ss), logger);
              mediaCtx = mediaVerifyBlock(g);
            } catch (err) { logger.warn({ err }, 'Media-verify DM failed, lanjut tanpa ground'); }
          }
          const prompt = buildDmPrompt({ text, dmImagePath, dmVideoNote, quotedContext, linkContext, groupsData, searchContext: (searchContext || '') + mediaCtx + docContext, dmLinkFailNote });
          const dmSess = bumpSessionUsage(HERMES_WA_SESSION_NAME, prompt.length);
          aiReply = await runHermesAgent(prompt, dmImagePath, dmSess.session);
          // Cleanup file temp sekali-pakai
          if (dmImagePath && /^\/tmp\/wa-(media|vision)-/.test(dmImagePath)) {
            try { require('fs').unlinkSync(dmImagePath); } catch (_) {}
          }
        } catch (err) {
          logger.error({ err }, 'Hermes agent threw');
        } finally {
          clearInterval(presenceTimer);
        }

        if (!aiReply && dmImagePath) {
          // Model gagal menganalisis media. Jangan salahkan "server sibuk" —
          // sebut apa adanya supaya bisa didiagnosis, bukan disuruh kirim ulang sia-sia.
          logger.warn({ chatId, dmVideoNote: !!dmVideoNote, dmImagePath }, 'Media analysis produced no reply');
          aiReply = dmVideoNote
            ? 'Maaf, analisa video itu gagal di sisiku (model tidak mengembalikan jawaban). Videonya sudah tersimpan, jadi tidak perlu kirim ulang. Coba tanya lagi soal isi videonya.'
            : 'Maaf, analisa gambar itu gagal di sisiku (model tidak mengembalikan jawaban). Coba tanya lagi soal isi gambarnya.';
        }
        if (!aiReply) {
          // Fallback: 9Router dengan riwayat percakapan + konteks grup
          logger.info({ chatId }, 'Hermes unavailable, falling back to 9Router with history');
          const history = buildDmHistory(chatId, msgId);
          aiReply = await callAI(text, { history, extraContext: [(needsCapabilityInfo(text) ? groupsData.contextText : ''), quotedContext, linkContext, searchContext || ''].filter(Boolean).join('\n') });
          if (aiReply) aiReply = withFastTag(aiReply);
        }
        if (!aiReply) {
          aiReply = 'Maaf, aku belum bisa jawab itu sekarang. Coba kirim lagi sebentar.';
        }

        await sock.sendMessage(chatId, { text: await finalizeReply(capReply(aiReply)) }, { quoted: msg });
        storeAgentReply(chatId, aiReply);
        try { await sock.sendPresenceUpdate('paused', chatId); } catch (_) {}
        logger.info({ chatId, replyLength: aiReply.length, engine: aiReply ? 'ok' : 'fail' }, 'AI reply sent');
      } catch (err) {
        logger.error({ err, chatId }, 'Failed to send AI reply');
      }
    }

    if (bareOther) {
      // Media tanpa caption (video/audio/dokumen): konfirmasi pasti diterima
      try {
        const labels = { videoMessage: 'Video', audioMessage: 'Audio', documentMessage: 'Dokumen' };
        const row = getMsg.get(msgId);
        const gid = row && row.gdrive_file_id ? row.gdrive_file_id : '';
        // Voice note detection: audioMessage without caption + short duration = likely voice note
        const isVoiceNote = mediaType === 'audioMessage' && !hasCaption;
        let confirm;
        if (isVoiceNote) {
          confirm = 'Voice note diterima dan tersimpan ke Google Drive.' +
            (gid ? `\nLink: https://drive.google.com/file/d/${gid}/view` : '') +
            '\nTranskripsi suara belum tersedia — aku cuma bisa simpan filenya untuk sekarang.';
        } else {
          confirm = `${labels[mediaType] || 'Media'} diterima, sudah tersimpan ke Google Drive.` +
            (gid ? `\nLink: https://drive.google.com/file/d/${gid}/view` : '') +
            (mediaType === 'videoMessage' ? '\nBilang "analisis video" kalau kamu mau isinya dicek (bisa via frame).' : '');
        }
        await sock.sendMessage(chatId, { text: confirm }, { quoted: msg });
        storeAgentReply(chatId, confirm);
        logger.info({ chatId, mediaType, gid: !!gid }, 'Bare media confirmation sent');
      } catch (err) {
        logger.error({ err, chatId }, 'Failed to send bare media confirmation');
      }
    }
    return;
  }

  // Group: read all passively, only reply if master mentions agent
  storeTextMessage(msgId, chatId, senderNumber, text, timestamp, msg.pushName);

  // Handle media in groups (store to GDrive)
  if (earlyMediaType) {
    if (fromMe && msg._quotedOnly) {
      logger.debug({ msgId }, 'Echo bot hanya membawa media kutipan — tidak diarsipkan ulang');
    } else {
      await handleMedia(sock, msg, msgId, chatId, senderNumber, text, timestamp, earlyMediaType);
    }
  }

  // Media dari perangkat sendiri di grup: arsipkan saja, jangan dibalas.
  if (fromMe) {
    logger.info({ msgId, chatId, mediaType: earlyMediaType }, 'Media dari perangkat sendiri diarsipkan (grup, tanpa balasan)');
    return;
  }

  // Only reply in group if master mentions the agent OR replies to agent's message
  const _isMaster = isMaster(senderNumber, masterOpts);
  const _mentionsAgent = messageMentionsAgent(msg, sock);
  const _repliesToAgent = isQuotedFromAgent(msg, sock, chatId);
  const _hasText = !!(text && text.trim());
  const _hasDoc = !!msg.message?.documentMessage;
  // Nama pengirim untuk label prompt (bukan selalu "Lukman").
  const _senderLabel = (msg.pushName || '').trim() || String(senderNumber || 'member');
  const _msgKeys = Object.keys(msg.message || {});
  const _hasDirectImage = !!(msg.message?.imageMessage);
  const _hasDirectVideo = !!(msg.message?.videoMessage);
  // Gambar/video yang di-reply (dikirim member lalu di-quote master)
  const _quotedIsImage = !!(getContextInfo(msg)?.quotedMessage?.imageMessage);
  const _quotedIsVideo = !!(getContextInfo(msg)?.quotedMessage?.videoMessage);
  // Video yang dikirim master baru-baru ini (siap di-analisa via frame)
  const _cachedVideo = recentVideoCache.get(chatId);
  const _videoAge = _cachedVideo ? (Date.now() - _cachedVideo.timestamp) : Infinity;
  const _refsVideo = /(video|vidio|tonton|rekaman|klip)/i.test(text || '');
  const _hasCachedVideo = _cachedVideo && require('fs').existsSync(_cachedVideo.path) && shouldUseCachedVideo(text, _videoAge);
  // Check recent media cache (gambar yang dikirim master baru-baru ini)
  const _cachedMedia = recentMediaCache.get(chatId);
  const _cacheAge = _cachedMedia ? (Date.now() - _cachedMedia.timestamp) : Infinity;
  // Cache hanya dipakai kalau pesan memang merujuk gambar (bukan "ini/tadi")
  const _hasCachedImage = _cachedMedia && shouldUseCachedImage(text, _cacheAge) && require('fs').existsSync(_cachedMedia.path);
  const _hasImage = _hasDirectImage || !!_hasCachedImage || _quotedIsImage || _hasDirectVideo || _quotedIsVideo || !!_hasCachedVideo;
  logger.debug({ chatId, senderNumber, _msgKeys, _hasDirectImage, _hasCachedImage, _quotedIsImage, fromMe, viewOnce: !!msg._isViewOnce }, 'Ringkasan media pesan masuk');
  // Hanya master (pemilik) yang boleh memicu jawaban AI di grup. Member lain
  // tetap bisa memakai perintah publik (.menu/.dl/.s) yang diproses lebih awal.
  const shouldReply = _isMaster && (_mentionsAgent || _repliesToAgent) && (_hasText || _hasImage || _hasDoc);
  logger.info({ chatId, senderNumber, _isMaster, _mentionsAgent, _repliesToAgent, _hasText, _hasImage, textLen: text?.length }, 'Group message access check');
  // Pertanyaan sama persis dalam 60 detik = kiriman ganda. Jawab sekali saja.
  if (shouldReply && !_hasImage && !_hasDoc && isDuplicateQuestion(chatId, text)) {
    logger.info({ chatId }, 'Pertanyaan duplikat dalam 60 detik, dilewati');
    return;
  }
  if (shouldReply) {
    try {
      await sock.sendPresenceUpdate('composing', chatId);
      logger.info({ chatId, hasImage: _hasImage }, 'Group mention detected, sending AI request...');
      // Strip the @mention from text before sending to AI (nomor telepon, LID, atau :device)
      const cleanText = text.replace(new RegExp(`@(?:${AGENT_NUMBER}|${AGENT_LID_DIGITS})(?::\\d+)?`, 'g'), '').trim();
      // Dokumen (PDF/DOCX/TXT) yang dikirim: ekstrak isinya untuk konteks.
      const docContext = await buildDocumentContext(msg, sock);

      // Perintah "rangkum grup ..." (range waktu) — eksekusi deterministik, bukan AI bebas
      try {
        const summaryReply = await tryHandleGroupSummary(sock, cleanText || text, chatId);
        if (summaryReply) {
          await sock.sendMessage(chatId, { text: summaryReply }, { quoted: msg });
          storeAgentReply(chatId, summaryReply);
          logger.info({ chatId }, 'Group-summary command executed');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Group-summary handler failed, continuing to AI');
      }

      // Gerbang intent lokal WAJIB jalan sebelum Hermes/9Router (cegah lonjakan CPU)
      try {
        const localReply = await tryHandleLocalIntents(sock, cleanText || text, chatId, { isGroup: true });
        if (localReply) {
          await sock.sendMessage(chatId, { text: localReply }, { quoted: msg });
          storeAgentReply(chatId, localReply);
          logger.info({ chatId, handler: 'local-intent' }, 'Local intent answered (no LLM)');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Local-intent handler failed, continuing to AI');
      }

      // Pertandingan (skor/hasil/jadwal): jawab dari data FotMob, bukan tebakan LLM
      try {
        const { text: footballReply, kickoff } = await tryAnswerFootballWithMeta(cleanText || text);
        if (footballReply) {
          const sent = await sock.sendMessage(chatId, { text: footballReply }, { quoted: msg });
          storeAgentReply(chatId, footballReply);
          scheduleKickoffTicker(sock, chatId, sent && sent.key, footballReply, kickoff, { logger, hooks: kickoffTickerHooks });
          logger.info({ chatId, chars: footballReply.length }, 'Football answer sent (deterministic)');
          return;
        }
      } catch (err) {
        logger.error({ err }, 'Football handler failed, continuing to AI');
      }

      // Download media if present for vision (gambar langsung, atau video → contact sheet)
      let imagePath = null;
      let visionNote = '';
      if (_hasDirectVideo) {
        const vdl = await downloadMessageMedia(msg, sock);
        if (vdl) {
          const sheet = videoToContactSheet(vdl);
          if (sheet) {
            imagePath = sheet.gridPath;
            visionNote = `Ini BUKAN video utuh: ini grid ${sheet.frames} frame kunci berurutan (durasi ${sheet.seconds} detik) dari video yang dikirim Lukman. Kamu BISA menganalisis videonya lewat frame ini. JANGAN bilang tidak bisa melihat video.`;
          } else {
            try { require('fs').unlinkSync(vdl); } catch (_) {}
          }
        }
      } else if (_hasDirectImage) {
        imagePath = await downloadMessageMedia(msg, sock);
      } else if (_quotedIsVideo) {
        const vdl = await downloadQuotedMedia(msg, sock);
        if (vdl) {
          const sheet = videoToContactSheet(vdl);
          if (sheet) {
            imagePath = sheet.gridPath;
            visionNote = `Ini grid ${sheet.frames} frame kunci dari video yang di-reply (durasi ${sheet.seconds} detik). Kamu BISA menganalisisnya lewat frame ini. JANGAN bilang tidak bisa melihat video.`;
          } else {
            try { require('fs').unlinkSync(vdl); } catch (_) {}
          }
        }
      } else if (_quotedIsImage) {
        imagePath = await downloadQuotedMedia(msg, sock);
        logger.info({ imagePath }, 'Downloaded quoted image for vision');
      } else if (_hasCachedVideo && _cachedVideo) {
        const sheet = videoToContactSheet(_cachedVideo.path);
        if (sheet) {
          imagePath = sheet.gridPath;
          visionNote = `Ini grid ${sheet.frames} frame kunci dari video yang dikirim Lukman tadi di grup ini (durasi ${sheet.seconds} detik). Kamu BISA menganalisisnya lewat frame ini. JANGAN bilang tidak bisa melihat video.`;
          logger.info({ imagePath }, 'Using cached video for group analysis');
        }
      } else if (_hasCachedImage && _cachedMedia) {
        // Salin ke file sekali-pakai; null kalau sumbernya sudah hilang
        imagePath = materializeForVision(_cachedMedia.path);
        if (!imagePath) {
          logger.warn({ cached: _cachedMedia.path }, 'Cached image vanished, answering as text');
          recentMediaCache.delete(chatId);
        } else {
          logger.info({ imagePath }, 'Using cached media for vision');
        }
      }

      // Extract quoted message context (pesan yang di-reply)
      const quoted = extractQuotedMessage(msg, sock);
      const _quotedImgNote = _quotedIsImage ? '\n(Catatan: gambar yang di-reply sudah dilampirkan ke pesan ini — analisa gambar itu.)' : '';
      const quotedContext = quoted ? `\n\nPESAN YANG DI-REPLY (dari ${quoted.sender}):\n"${quoted.text}"${_quotedImgNote}\n\nTolong respon berdasarkan pesan yang di-reply di atas DAN pesan user berikut.` : '';

      // Isi link: dari pesan Lukman, pesan yang dia reply, atau link terakhir di grup
      let _linkUrls = extractUrls(cleanText || text, quoted?.text);
      if (!_linkUrls.length && /(link|tautan|url|artikel|berita|baca|sumber)/i.test(cleanText || text)) {
        _linkUrls = findUrlInRows(fetchRecentMessages(chatId, { limit: 15 }));
      }
      const linkContext = _linkUrls.length ? (await withTimeout(buildLinkContext(_linkUrls), 45000, '')) || '' : '';
      if (_linkUrls.length) logger.info({ chatId, links: _linkUrls.length, chars: linkContext.length }, 'Link content fetched');
      // Jika URL ditemukan tapi extract gagal, beri tahu AI agar tidak bilang "tidak bisa buka link"
      const linkFailNote = (_linkUrls.length > 0 && !linkContext) ? `\n\n[CATATAN: Link ${_linkUrls.join(', ')} sudah dicoba diambil isinya tapi situs memblokir akses. JANGAN bilang "tidak bisa membuka link" atau "tidak punya akses browser". Sebaliknya, coba cari topik terkait via web search dan jawab berdasarkan itu.]` : '';

      // Konteks: daftar grup + nama grup ini + transkrip terakhir
      const groupsData = await getGroupsData(sock);
      const thisGroup = groupsData.byId[chatId];
      const transcript = buildGroupTranscript(chatId, 40, sock);
      // Sesi grup + rotasi otomatis bila akumulasi konteks > 50k token
      const sess = bumpSessionUsage(sessionForChat(chatId), (cleanText || text || '').length + 1500);
      if (sess.rotated) logger.warn({ chatId, toSession: sess.session }, 'Session rotated (token limit)');
      const groupContext = buildGroupContext({
        chatId,
        text: cleanText || text,
        transcript,
        quotedContext,
        linkContext,
        thisGroup,
        rotated: sess.rotated,
      });

      // Jalur teks dipakai dua tempat: pesan teks biasa, dan pesan yang
      // medianya gagal diproses padahal isinya pertanyaan teks.
      // Pesan dokumen tanpa caption: tetap ada pertanyaan yang harus dijawab.
      const askText = cleanText || text || (docContext ? 'Baca dokumen ini dan jelaskan isinya.' : '');
      const answerAsGroupText = async () => {
        const grpSearchCtx = await preSearchIfNeeded(askText);
        const langNote = langHint(askText) === 'en'
          ? '\n\n[BAHASA: pengirim menulis dalam bahasa Inggris. Jawab SELURUHNYA dalam bahasa Inggris.]'
          : '';
        let r = await runHermesAgent(`[Pesan WhatsApp dari ${_senderLabel} di grup]\n${askText}${langNote}${grpSearchCtx}${linkFailNote}${docContext}\n\n${factRule()}\n\n${WA_STYLE}\n\n[Konteks grup]\n${groupContext}`, null, sess.session);
        if (!r) {
          logger.warn({ chatId }, 'Hermes failed for group text, falling back to 9Router');
          // Jalur fallback tetap diberi hasil pencarian + konteks grup, supaya
          // bot tidak menjawab "tidak punya akses web" saat data sudah ada.
          r = await callAI(askText, { extraContext: [groupContext, grpSearchCtx, docContext].filter(Boolean).join('\n\n') });
          if (r) r = withFastTag(r);
        }
        return r;
      };

      let aiReply;
      if (imagePath) {
        // Verifikasi fakta media (gambar + pertanyaan identifikasi) sebelum
        // menjawab — akar kasus salah identifikasi trophy FIFA CWC di grup.
        let mediaCtx = '';
        if (MEDIA_QUESTION_RE.test(cleanText || text || '')) {
          try {
            const g = await mediaGroundedSearch(imagePath, sess.session + '-dsc' + Math.floor(Date.now() / 86400000), (p, ip, ss) => runHermesAgent(p, ip, ss), logger);
            mediaCtx = mediaVerifyBlock(g);
          } catch (err) { logger.warn({ err }, 'Media-verify grup failed, lanjut tanpa ground'); }
        }
        // Use Hermes CLI with --image for vision
        const prompt = `[Pesan WhatsApp dari ${_senderLabel} di grup]\n${cleanText || 'Analisis media ini dan jelaskan.'}${visionNote ? `\n\n[VIDEO TERLAMPIR]\n${visionNote}` : ''}${quotedContext}\n\n[MEDIA TERLAMPIR]\nMedia sudah dilampirkan ke pesan ini (bisa gambar, atau grid frame dari video; kiriman pengirim atau yang dia reply dari member lain). Kamu BISA melihat dan menganalisis isinya. JANGAN bilang tidak bisa melihat gambar/video.${mediaCtx}${docContext}\n\n${langHint(cleanText || '') === 'en' ? '[BAHASA: pengirim menulis dalam bahasa Inggris. Jawab SELURUHNYA dalam bahasa Inggris.]\n\n' : ''}${factRule()}\n\n${WA_STYLE}\n\n[Konteks grup]\n${groupContext}`;
        aiReply = await runHermesAgent(prompt, imagePath, sess.session);
        // Cleanup file temp sekali-pakai (bukan file cache persisten)
        if (/^\/tmp\/wa-(media|vision)-/.test(imagePath)) {
          try { require('fs').unlinkSync(imagePath); } catch (_) {}
        }
        if (!aiReply) {
          // Media langsung dari pesan ini → wajar minta kirim ulang. Media dari
          // cache (video/gambar lama di grup) sedangkan pesannya pertanyaan teks
          // → jawab sebagai teks. Dulu bot minta "kirim ulang gambar" untuk
          // pertanyaan teks karena video lama masih menempel di cache.
          const mediaExpected = _hasDirectImage || _hasDirectVideo || _quotedIsImage || _quotedIsVideo;
          if (mediaExpected) {
            aiReply = 'Maaf, gambar itu belum berhasil aku baca. Coba kirim ulang gambarnya.';
          } else {
            logger.warn({ chatId, imagePath }, 'Media cache gagal diproses, jawab sebagai teks');
            aiReply = await answerAsGroupText();
            if (!aiReply) aiReply = 'Maaf, aku belum bisa jawab itu sekarang. Coba kirim lagi sebentar.';
          }
        }
      } else {
        aiReply = await answerAsGroupText();
        if (!aiReply) {
          aiReply = 'Maaf, aku belum bisa jawab itu sekarang. Coba kirim lagi sebentar.';
        }
      }
      // Balasan grup memakai quoted supaya jelas pesan mana yang dijawab.
      await sock.sendMessage(chatId, { text: await finalizeReply(capReply(aiReply)) }, { quoted: msg });
      storeAgentReply(chatId, aiReply);
      try { await sock.sendPresenceUpdate('paused', chatId); } catch (_) {}
      logger.info({ chatId, replyLength: aiReply.length }, 'AI group reply sent');
    } catch (err) {
      logger.error({ err, chatId }, 'Failed to send AI group reply');
    }
  }
}

function storeTextMessage(msgId, chatId, senderNumber, text, timestamp, pushName = '') {
  try {
    insertMsg.run({
      message_id: msgId,
      chat_id: chatId,
      sender_number: senderNumber,
      text: text || '',
      gdrive_file_id: null,
      is_deleted: 0,
      timestamp: timestamp,
      push_name: pushName || '',
    });
  } catch (err) {
    logger.error({ err, msgId }, 'Failed to store message');
  }
}

// ─── Handle Media Message ────────────────────────────────────────────────────
/** Cache nama grup untuk penamaan media (hindari panggilan groupMetadata tiap pesan). */
const groupSubjectCache = new Map();
let groupRenameScheduler = null; // penjadwal nama grup harian 00:01 WIB (sekali per proses)
const GROUP_SUBJECT_TTL_MS = 6 * 60 * 60 * 1000;

/** Nama pemilik media: subjek grup, atau pushName, atau nomor pengirim. */
async function mediaOwnerName(sock, chatId, senderNumber, pushName) {
  try {
    if (isGroup(chatId)) {
      const cached = groupSubjectCache.get(chatId);
      if (cached && Date.now() - cached.at < GROUP_SUBJECT_TTL_MS) return cached.name;
      const md = await sock.groupMetadata(chatId);
      const name = (md && (md.subject || md.name)) || chatId;
      groupSubjectCache.set(chatId, { name, at: Date.now() });
      return name;
    }
  } catch (_) { /* fallback di bawah */ }
  return pushName || senderNumber || chatId;
}

/**
 * Unduh langsung dari node media memakai stream (downloadContentFromMessage).
 * Lebih andal untuk payload view-once yang sudah di-unwrap: tidak bergantung
 * pada normalisasi wrapper di downloadMediaMessage.
 */
async function downloadViaStream(msg) {
  const mn = mediaNode(msg.message);
  if (!mn) throw new Error('node media tidak ditemukan pada pesan');
  const type = mn.type.replace(/Message$/, ''); // imageMessage -> image
  const stream = await downloadContentFromMessage(mn.node, type);
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
  if (!buffer.length) throw new Error('stream media kosong');
  return buffer;
}

/**
 * Unduh media dengan retry. Percobaan pertama lewat downloadMediaMessage,
 * percobaan berikutnya lewat stream langsung ke node media. Media view-once
 * punya URL berumur pendek: satu timeout tanpa retry = media hilang permanen.
 */
async function downloadMediaWithRetry(sock, msg, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      if (i === 1) {
        return await downloadMediaMessage(msg, 'buffer', {}, {
          logger: logger.child({ module: 'media-download' }),
          reuploadRequest: sock.updateMediaMessage,
        });
      }
      const buf = await downloadViaStream(msg);
      logger.info({ bytes: buf.length, attempt: i }, 'Media diunduh via stream fallback');
      return buf;
    } catch (e) {
      lastErr = e;
      logger.warn({ attempt: i, of: attempts, err: e.message }, 'Media download gagal, coba lagi');
      if (i < attempts) await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
  throw lastErr;
}

async function handleMedia(sock, msg, msgId, chatId, senderNumber, text, timestamp, mediaType) {
  try {
    // Disk guard: kalau disk >90% penuh dan masih ada antrean retry Drive,
    // tahan unduhan baru. Pengirim WAJIB diberi tahu — dulu media hilang
    // diam-diam dan pengguna tidak tahu apa pun.
    const tmpUsage = getMediaDiskUsagePercent();
    if (tmpUsage > 90 && gdriveRetryQueue.length > 0) {
      logger.warn({ tmpUsage, retryQueue: gdriveRetryQueue.length }, 'Disk >90% dengan antrean retry, unduhan ditahan');
      storeTextMessage(msgId, chatId, senderNumber, text || `[media:${mediaType}:skipped-disk-full]`, timestamp, msg.pushName);
      const dmJid = `${senderNumber}@s.whatsapp.net`;
      try {
        await sock.sendMessage(dmJid, { text: 'Penyimpanan server sedang penuh. Media ini belum disimpan. Coba kirim ulang nanti.' }, { quoted: msg });
      } catch (_) {}
      return;
    }

    // Simpan node mentah LEBIH DULU bila ini view-once. Tanpa langkah ini,
    // kegagalan unduh atau restart proses membuat media hilang permanen:
    // URL view-once berumur pendek dan payload tidak disimpan di mana pun.
    const _isVOearly = !!(msg._isViewOnce || isViewOnceMedia(msg.message?.[mediaType]));
    if (_isVOearly) stashViewOnceNode(msg, msgId, mediaType);

    // Download media (retry: URL view-once berumur pendek)
    const buffer = await downloadMediaWithRetry(sock, msg, 3);

    // Dedupe berdasarkan isi: media yang sama bisa datang lagi lewat kutipan
    // (pesan teks yang mengutip foto sekali lihat) atau lewat echo balasan bot.
    const contentHash = require('crypto').createHash('sha256').update(buffer).digest('hex');
    const prior = mediaHashCache.get(contentHash);
    if (prior && Date.now() - prior.ts < 6 * 60 * 60 * 1000) {
      logger.info({ msgId, duplicateOf: prior.fileName, gdriveId: prior.gdriveId }, 'Media identik sudah terarsip — duplikat dilewati');
      insertMsg.run({
        message_id: msgId,
        chat_id: chatId,
        sender_number: senderNumber,
        text: text || `[media:${mediaType}]`,
        gdrive_file_id: prior.gdriveId,
        is_deleted: 0,
        timestamp: timestamp,
        push_name: msg.pushName || '',
      });
      return;
    }

    // Determine filename — format seragam:
    //   <Nama_Grup_atau_Pengirim>_<YYYY-MM-DD_HH-mm-ss>_<ID_Media>.<ext>
    // Nama asli WhatsApp tidak dipakai langsung (bisa mengandung path traversal);
    // semua bagian disanitasi di media-naming.js.
    const mediaMsg = msg.message[mediaType] || {};
    // Flag view-once bisa datang dari wrapper ATAU dari node media (Baileys 7).
    const isVO = !!(msg._isViewOnce || isViewOnceMedia(mediaMsg));
    let ext = extFromMime(mediaMsg.mimetype, 'bin');
    const nameExt = String(mediaMsg.fileName || '').split('.').pop().toLowerCase();
    if (/^[a-z0-9]{2,5}$/.test(nameExt)) ext = nameExt;
    const owner = await mediaOwnerName(sock, chatId, senderNumber, msg.pushName);
    const fileName = buildMediaName({
      who: owner,
      timestamp,
      id: msgId,
      ext,
      tag: isVO ? 'view-once' : '',
    });
    const localPath = path.join(MEDIA_TMP_DIR, fileName);
    if (isVO) logger.info({ msgId }, 'Menyimpan media view-once dengan tag [VIEW-ONCE]');

    // Write to temp
    fs.writeFileSync(localPath, buffer);
    logger.info({ fileName, size: buffer.length }, 'Media downloaded to temp');

    // Simpan salinan persisten SEMUA media (vision gambar/video + re-analisa)
    // Tidak ada lagi purge langsung: file bertahan maks 24 jam, lalu job retention
    // menghapusnya. Salinan permanen sudah aman di Google Drive.
    const persistPath = path.join(VISION_MEDIA_DIR, fileName);
    let persistOk = false;
    try {
      fs.copyFileSync(localPath, persistPath);
      persistOk = true;
    } catch (copyErr) {
      logger.warn({ err: copyErr }, 'Failed to persist media copy');
    }
    const cachePath = persistOk ? persistPath : localPath;
    if (mediaType === 'imageMessage') {
      recentMediaCache.set(chatId, { path: cachePath, timestamp: Date.now() });
      logger.info({ cachePath }, 'Image cached for vision');
    } else if (mediaType === 'videoMessage') {
      recentVideoCache.set(chatId, { path: cachePath, timestamp: Date.now() });
      logger.info({ cachePath }, 'Video cached for analysis');
    }

    // Upload to Google Drive — masuk ke Media/<hari>/<Grup|Pribadi - nama>/
    const mediaFolderId = await resolveMediaFolder(chatId, owner);
    const gdriveId = await uploadToGDrive(localPath, fileName, mediaFolderId);

    if (gdriveId) {
      logger.info({ gdriveId, fileName }, 'Uploaded to GDrive');
      // Media sudah aman di Drive: berkas simpanan view-once tidak diperlukan lagi.
      if (_isVOearly) {
        try {
          const stashPath = path.join(VIEWONCE_DIR, `${msgId}.json`);
          if (fs.existsSync(stashPath)) fs.unlinkSync(stashPath);
        } catch (_) { /* biarkan, akan dibersihkan oleh batas umur */ }
      }
      mediaHashCache.set(contentHash, { gdriveId, fileName, ts: Date.now() });
      if (mediaHashCache.size > 500) {
        const oldest = mediaHashCache.keys().next().value;
        mediaHashCache.delete(oldest);
      }
      // Store with gdrive_file_id
      insertMsg.run({
        message_id: msgId,
        chat_id: chatId,
        sender_number: senderNumber,
        text: text || `[media:${mediaType}]`,
        gdrive_file_id: gdriveId,
        is_deleted: 0,
        timestamp: timestamp,
        push_name: msg.pushName || '',
      });
    } else {
      logger.warn({ fileName }, 'GDrive upload returned no ID, queuing for retry');
      // Enqueue for retry instead of silently losing the upload
      if (gdriveRetryQueue.length < GDRIVE_RETRY_MAX) {
        gdriveRetryQueue.push({
          filePath: localPath, fileName, msgId, chatId,
          storedPath: stashForRetry(localPath, msgId),
          senderNumber, text: text || `[media:${mediaType}]`, timestamp,
          pushName: msg.pushName || '', attempts: 0, folderId: mediaFolderId,
        });
        logger.info({ msgId, queueSize: gdriveRetryQueue.length }, 'Added to GDrive retry queue');
        saveGdriveQueue();
      } else {
        logger.warn({ msgId }, 'GDrive retry queue full, storing without upload');
      }
      insertMsg.run({
        message_id: msgId,
        chat_id: chatId,
        sender_number: senderNumber,
        text: text || `[media:${mediaType}]`,
        gdrive_file_id: null,
        is_deleted: 0,
        timestamp: timestamp,
        push_name: msg.pushName || '',
      });
    }

    // Process retry queue after each media handling attempt
    await processGdriveRetryQueue();

    // Semua media dipertahankan sampai masa retensi (24 jam), lalu job cleanup menghapus
    setTimeout(() => {
      try { fs.unlinkSync(localPath); } catch (_) {}
      if (persistOk) { try { fs.unlinkSync(persistPath); } catch (_) {} }
      const imgEntry = recentMediaCache.get(chatId);
      if (imgEntry && (imgEntry.path === localPath || imgEntry.path === persistPath)) recentMediaCache.delete(chatId);
      const vidEntry = recentVideoCache.get(chatId);
      if (vidEntry && (vidEntry.path === localPath || vidEntry.path === persistPath)) recentVideoCache.delete(chatId);
    }, MEDIA_CACHE_TTL);
    logger.debug({ localPath, persistPath }, 'Media kept for retention window');
  } catch (err) {
    logger.error({ err, msgId, viewOnce: !!msg._isViewOnce, mediaType }, 'Media handling failed');
    // Masih simpan metadata tanpa media; bedakan penanda untuk view-once.
    const marker = msg._isViewOnce ? '[VIEW-ONCE:gagal-unduh]' : '[media:error]';
    storeTextMessage(msgId, chatId, senderNumber, text || marker, timestamp, msg.pushName);
  }
}

// ─── Handle Delete Events ────────────────────────────────────────────────────
async function handleDelete(deletion) {
  // deletion can be { keys: [...] } or individual key objects
  const keys = deletion.keys || [deletion];
  for (const key of keys) {
    await handleDeleteByKey(key);
  }
}

const processedRevokes = new Set(); // dedupe: revoke bisa datang 2x (upsert + update stub)
async function handleDeleteByKey(key) {
  const msgId = key?.id;
  if (!msgId) return;
  if (processedRevokes.has(msgId)) {
    logger.debug({ msgId }, 'Revoke duplikat diabaikan');
    return;
  }
  processedRevokes.add(msgId);
  if (processedRevokes.size > 1000) {
    const first = processedRevokes.values().next().value;
    processedRevokes.delete(first);
  }

  const existing = getMsg.get(msgId);
  if (!existing) {
    logger.debug({ msgId }, 'Delete event for unknown message');
    return;
  }

  // Race: pesan media bisa masih dalam proses unduh/upload saat revoke datang
  // (media butuh 2-10 dtk). Tunggu maks 15 dtk sampai gdrive_file_id terisi,
  // supaya notifikasi langsung membawa media, bukan "(kosong/tanpa teks)".
  let row = existing;
  if (!row.gdrive_file_id && /\[media:/.test(row.text || '')) {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      const again = getMsg.get(msgId);
      if (again?.gdrive_file_id) { row = again; break; }
    }
  }

  // Mark as deleted in DB
  try { markDeleted.run(wibNow(), msgId); } catch (err) { logger.warn({ msgId, err: err.message }, 'markDeleted failed'); }
  logger.info({ msgId, chat: row.chat_id }, 'Message marked as deleted');

  // Anti-delete: media yang sudah terunduh TIDAK dihapus. Beri label [DITARIK]
  // pada berkas Drive dan salinan lokal supaya tetap bisa diaudit.
  try {
    if (row.gdrive_file_id) {
      const info = await gdriveFileInfo(row.gdrive_file_id);
      const newName = markRevoked((info && info.name) || `media_${msgId}`);
      const ok = await renameGDriveFile(row.gdrive_file_id, newName);
      logger.info({ msgId, gdriveId: row.gdrive_file_id, newName, ok }, 'Revoked media retained with [DITARIK] label');
    }
    try {
      const hit = fs.readdirSync(VISION_MEDIA_DIR)
        .find((n) => n.includes(msgId) && !n.startsWith('[DITARIK]'));
      if (hit) {
        fs.renameSync(path.join(VISION_MEDIA_DIR, hit), path.join(VISION_MEDIA_DIR, markRevoked(hit)));
        logger.info({ msgId, local: hit }, 'Local media copy relabeled [DITARIK]');
      }
    } catch (_) { /* tidak ada salinan lokal */ }
  } catch (err) {
    logger.warn({ msgId, err: err.message }, 'Gagal memberi label [DITARIK]');
  }

  // Lookup nama grup dari cache (jika grup)
  let locationName = row.chat_id;
  if (isGroup(row.chat_id)) {
    const cached = groupsCache.data?.byId?.[row.chat_id];
    if (cached) {
      locationName = cached.name;
    } else if (globalSock) {
      // Cache kosong (baru restart/TTL habis) -> ambil langsung dari API
      try {
        const data = await getGroupsData(globalSock);
        locationName = data.byId?.[row.chat_id]?.name || row.chat_id;
      } catch (_) { /* biarkan jatuh ke ID awal */ }
    }
  } else if (row.chat_id === MASTER_JID || isMaster(extractSenderNumber(row.chat_id))) {
    locationName = 'DM Master';
  }

  const timeDeleted = wibNow();
  const timeSent = row.timestamp || '(tidak tercatat)';

  // Nama pengirim: push_name > kontak Baileys/DB > nomor ter-mask (bukan LID mentah)
  let senderDisplay = row.push_name || '';
  if (!senderDisplay) senderDisplay = resolveContactName(globalSock, row.sender_number);
  if (/^\+?\d+$/.test(senderDisplay)) {
    const digits = senderDisplay.replace(/^\+/, '');
    if (digits.length > 8) senderDisplay = `+${digits.slice(0, 4)}…${digits.slice(-4)}`;
  }

  // Build notification text sesuai spesifikasi
  let notifText = `PESAN DITARIK TERDETEKSI\n`;
  notifText += `• Grup: ${locationName}\n`;
  notifText += `• Pengirim: ${senderDisplay}\n`;
  notifText += `• Waktu Dikirim: ${timeSent} WIB\n`;
  notifText += `• Waktu Ditarik: ${timeDeleted} WIB\n`;

  // Determine content: text or media link
  const hasMedia = row.gdrive_file_id && row.gdrive_file_id !== 'null';
  const caption = (row.text || '').replace(/^\[media:[\w]+\]/, '').trim();
  if (hasMedia) {
    notifText += `• Isi Pesan: [MEDIA — file terlampir]${caption ? ` — ${caption}` : ''}\n`;
    notifText += `• Link GDrive: https://drive.google.com/file/d/${row.gdrive_file_id}/view`;
  } else {
    notifText += `• Isi Pesan: ${row.text && !/^\[media:/.test(row.text) ? row.text : '(kosong/tanpa teks)'}`;
  }

  // (Pengiriman ke Telegram sudah dimatikan atas permintaan master — hanya WA DM)

  // Send to master via WhatsApp DM
  if (globalSock) {
    try {
      await globalSock.sendMessage(MASTER_JID, { text: notifText });
      logger.info({ msgId }, 'Anti-delete notification sent to master WA');

      // If media exists, re-send the actual file from GDrive temp download
      if (hasMedia) {
        try {
          const tmpRecover = path.join(MEDIA_TMP_DIR, `recover-${msgId}.bin`);

          // Sumber utama: salinan lokal 24 jam (lebih andal daripada curl Drive,
          // yang sering balas HTML confirm alih-alih isi file).
          let recovered = false;
          try {
            const localHit = fs.readdirSync(VISION_MEDIA_DIR).find((n) => n.includes(msgId));
            if (localHit) {
              fs.copyFileSync(path.join(VISION_MEDIA_DIR, localHit), tmpRecover);
              recovered = true;
            }
          } catch (_) { /* tidak ada salinan lokal */ }
          // Fallback: unduh dari GDrive via google_api.py (tepat, bukan curl)
          if (!recovered) {
            const { execFileSync } = require('child_process');
            try {
              execFileSync(HERMES_PY, [GAPI_SCRIPT, 'drive', 'download', row.gdrive_file_id, '--output', tmpRecover], { timeout: 60000 });
              recovered = fs.existsSync(tmpRecover) && fs.statSync(tmpRecover).size > 0;
            } catch (e) { logger.warn({ err: e.message, msgId }, 'GDrive recovery download gagal'); }
          }

          if (recovered && fs.existsSync(tmpRecover) && fs.statSync(tmpRecover).size > 0) {
            const ext = (row.text || '').match(/\[media:(\w+)\]/)?.[1] || 'file';
            const mimeMap = { imageMessage: 'image/jpeg', videoMessage: 'video/mp4', audioMessage: 'audio/mpeg', documentMessage: 'application/octet-stream' };
            const mime = mimeMap[ext] || 'application/octet-stream';

            // Detect actual type from stored text tag
            let echoSent;
            if (ext === 'imageMessage') {
              echoSent = await globalSock.sendMessage(MASTER_JID, { image: fs.readFileSync(tmpRecover), caption: 'Media yang ditarik (dipulihkan dari GDrive)' });
            } else if (ext === 'videoMessage') {
              echoSent = await globalSock.sendMessage(MASTER_JID, { video: fs.readFileSync(tmpRecover), caption: 'Media yang ditarik (dipulihkan dari GDrive)' });
            } else if (ext === 'audioMessage') {
              echoSent = await globalSock.sendMessage(MASTER_JID, { audio: fs.readFileSync(tmpRecover), mimetype: 'audio/mpeg' });
            } else {
              echoSent = await globalSock.sendMessage(MASTER_JID, { document: fs.readFileSync(tmpRecover), mimetype: mime, fileName: `recovered-${msgId}` });
            }
            // Catat id kiriman sendiri: echo fromMe-nya tidak boleh diarsipkan ulang.
            if (echoSent?.key?.id) {
              bridgeSentIds.add(echoSent.key.id);
              if (bridgeSentIds.size > 500) bridgeSentIds.delete(bridgeSentIds.values().next().value);
            }
            logger.info({ msgId, gdriveId: row.gdrive_file_id }, 'Recovered media re-sent to master');
          }

          // Cleanup temp
          try { fs.unlinkSync(tmpRecover); } catch (_) {}
        } catch (mediaErr) {
          logger.warn({ err: mediaErr, msgId }, 'Failed to recover and re-send media');
        }
      }
    } catch (err) {
      logger.error({ err, msgId }, 'Failed to send anti-delete to master WA');
    }
  }
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────
// Jaring pengaman: TANPA ini, satu promise gagal (mis. media server ECONNRESET)
// mematikan seluruh bridge. Bot mati total hanya karena satu video gagal diunduh.
// Dicatat, tidak di-crash. Proses tetap hidup dan pesan lain tetap dilayani.
process.on('unhandledRejection', (reason, promise) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  try { logger.error({ reason: msg }, 'Unhandled promise rejection (ditahan, proses lanjut)'); } catch (_) {}
});
process.on('uncaughtException', (err) => {
  const msg = err && err.message ? err.message : String(err);
  // ENOENT/ECONNRESET pada socket/media bukan alasan mematikan seluruh bridge.
  try { logger.error({ err: msg, stack: (err && err.stack || '').split('\n').slice(0, 3).join(' | ') }, 'Uncaught exception (ditahan, proses lanjut)'); } catch (_) {}
});

function setupShutdown() {
  const shutdown = (signal) => {
    logger.info({ signal }, 'Shutting down gracefully...');
    try {
      db.close();
    } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ─── Entry Point ─────────────────────────────────────────────────────────────
async function main() {
  logger.info('Starting WhatsApp Bridge...');
  logger.info({ agent: AGENT_NUMBER, master: MASTER_NUMBER }, 'Configuration');
  setupShutdown();
  startRetentionJobs();
  const restoredQueue = loadGdriveQueue();
  if (restoredQueue) {
    logger.info({ pending: restoredQueue }, 'Antrian GDrive dipulihkan dari disk, memproses ulang');
    processGdriveRetryQueue().catch((err) => {
      logger.warn({ err: err && err.message }, 'Proses antrian GDrive saat start gagal');
    });
  }
  startHermesJanitor();
  await startSock();
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting bridge');
  process.exit(1);
});
