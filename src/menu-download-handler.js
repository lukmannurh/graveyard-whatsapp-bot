/**
 * menu-download-handler.js — Handler .menu/.help & .dl untuk wa-bridge.
 *
 * Aturan (Graveyard BOT):
 * - Di grup: TANPA respons teks/panjang. Hanya reaksi emoji (⏳/✅/❌) pada
 *   pesan pemanggil; hasil media & panduan dikirim ke DM pengirim.
 * - Di DM: balas langsung di DM.
 * - .dl <url>: unduh via downloader.py (yt-dlp), timeout 60 dtk, file dihapus
 *   seketika setelah terkirim (storage safeguard).
 * - Selain command di atas → return false (biarkan pipeline lain).
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { MENU_TEXT } = require('./menu');
const { jidNormalizedUser } = require('@whiskeysockets/baileys');

const DOWNLOADER_PY = path.join(__dirname, 'python', 'downloader.py');
const PY_BIN = '/home/agentuser/web-tools-venv/bin/python3';
const SCRATCH_DIR = '/home/agentuser/wa-data/tmp_media';
const DL_TIMEOUT_MS = 180 * 1000;
const URL_RE = /https?:\/\/\S+/i;
const DL_PLATFORM_RE = /(tiktok\.com|instagram\.com|instagr\.am|facebook\.com|fb\.watch|youtube\.com|youtu\.be|twitter\.com|x\.com)/i;

function safeUnlink(p) { try { fs.existsSync(p) && fs.unlinkSync(p); } catch (_) {} }

// Pembersih mention/caption seperti gate stiker (kompatibel LID)
function cleanCommandText(raw) {
  return String(raw || '')
    .replace(/@\d{5,}/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/[\u200b-\u200f\u2068-\u206f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function tryHandleMenuDownloadCommand({ sock, msg, text, chatId, groupChat, senderJid, logger, fallbackUrl }) {
  const cleaned = cleanCommandText(text);
  const m = cleaned.match(/^(\.menu|\.help|\.dl)\b\s*([\s\S]*)$/i);
  if (!m) return false;
  const cmd = m[1].toLowerCase();
  const args = (m[2] || '').trim();

  // DM tujuan (mode LID aman) — sama seperti pola gate stiker
  const dmRaw = groupChat
    ? (msg.key.senderPn || msg.key.participantAlt || msg.key.remoteJidAlt || senderJid)
    : chatId;
  let dmJid = dmRaw;
  try { dmJid = jidNormalizedUser(dmRaw) || dmRaw; } catch (_) {}

  const react = async (emoji) => {
    if (!groupChat) return;
    try { await sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }); } catch (_) {}
  };
  const notifyDm = async (payload) => {
    try { await sock.sendMessage(dmJid, payload, { quoted: msg }); return true; }
    catch (_) { try { await sock.sendMessage(dmJid, payload); return true; } catch (e2) { return false; } }
  };

  // ─── .menu / .help ───
  if (cmd === '.menu' || cmd === '.help') {
    await notifyDm({ text: MENU_TEXT });
    await react('✅');
    logger.info({ chatId, groupChat }, 'menu terkirim');
    return true;
  }

  // ─── .dl <url> ───
  // `.dl` tanpa argumen sering dipakai sebagai BALASAN ke pesan berisi link.
  // Pakai link dari pesan yang di-reply / link terakhir di chat sebelum menolak.
  let urlMatch = args.match(URL_RE);
  if (!urlMatch && cmd === '.dl' && fallbackUrl) {
    urlMatch = [fallbackUrl];
    logger.info({ chatId, source: 'fallback' }, '.dl tanpa argumen → pakai link dari konteks chat');
  }
  if (!urlMatch) {
    await notifyDm({ text: 'Kirim link-nya juga ya, atau balas (.reply) pesan yang berisi link lalu ketik *.dl*\nContoh: *.dl https://vt.tiktok.com/xxxx*' });
    await react('❌');
    return true;
  }
  const url = urlMatch[0];
  if (!DL_PLATFORM_RE.test(url)) {
    await notifyDm({ text: 'Platform belum didukung. Gunakan link TikTok, Instagram, Facebook, YouTube, atau Twitter/X.' });
    await react('❌');
    return true;
  }

  await react('⏳');
  const job = await new Promise((resolve) => {
    execFile(PY_BIN, [DOWNLOADER_PY, url, SCRATCH_DIR, cleaned], {
      timeout: DL_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, cwd: '/home/agentuser',
    }, (err, stdout, stderr) => {
      const lines = String(stdout || '').trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim().startsWith('{')) continue;
        try { const p = JSON.parse(lines[i]); if (p.ok !== undefined) return resolve(p); } catch (_) {}
      }
      resolve({ ok: false, error: String(stderr || (err && err.message) || 'gagal tidak diketahui').slice(0, 500) });
    });
  });

  if (!job.ok || !job.path) {
    logger.warn({ err: job.error }, '.dl gagal');
    const rawErr = String(job.error || 'tidak diketahui').replace(/^\s*Gagal mengunduh:\s*/i, '').trim();
    const errText = job.error && job.error.includes('Command failed')
      ? 'Waktu unduhan melebihi batas (provider sedang lambat). Coba lagi — percobaan berikutnya biasanya berhasil.'
      : rawErr;
    await notifyDm({ text: `❌ Gagal mengunduh:\n${errText}` });
    await react('❌');
    return true;
  }

  try {
    const payload = job.kind === 'audio'
      ? { audio: { url: job.path }, mimetype: 'audio/mp4', ptt: false }
      : job.kind === 'image'
        ? { image: { url: job.path }, mimetype: 'image/jpeg' }
        : { video: { url: job.path }, mimetype: 'video/mp4' };
    // Caption informatif: judul asli (metadata) + sumber + ukuran
    const sizeMb = job.size ? `${(job.size / (1024 * 1024)).toFixed(1)} MB` : '';
    const parts = [];
    if (job.title) parts.push(`*${job.title}*`);
    parts.push('✅ Unduhan selesai');
    if (sizeMb) parts.push(`📦 ${sizeMb}`);
    payload.caption = parts.join('\n');
    await notifyDm(payload);
    await react('✅');
    logger.info({ kind: job.kind, size: job.size }, '.dl sukses → DM');
  } catch (e) {
    logger.error({ err: e.message }, '.dl kirim DM gagal');
    await notifyDm({ text: '❌ Gagal mengirim media (mungkin terlalu besar).' }).catch(() => {});
    await react('❌');
  } finally {
    safeUnlink(job.path);   // storage safeguard — hapus seketika setelah kirim
  }
  return true;
}

module.exports = { tryHandleMenuDownloadCommand };
