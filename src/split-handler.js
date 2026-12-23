/**
 * split-handler.js — Handler .split untuk wa-bridge.
 *
 * Fungsi: potong video (reply video, atau video yang baru diunduh via .dl)
 * menjadi beberapa bagian sesuai batas durasi (default 90 dtk — batas story WA).
 *
 * Penggunaan:
 *   .split            → reply video, bagian @ 90 dtk
 *   .split 30         → reply video, bagian @ 30 dtk
 *   .split 90 <url>   → unduh dulu (downloader.py) lalu potong
 *
 * Aturan output sama dengan .dl: di grup hanya reaksi ⏳/✅/❌,
 * hasil dikirim ke DM pengirim sebagai "Bagian 1/N", dst.
 */

const { execFile } = require('child_process');
const { jidNormalizedUser, downloadMediaMessage } = require('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');

const PY_BIN = '/home/agentuser/web-tools-venv/bin/python3';
const DOWNLOADER_PY = path.join(__dirname, 'python', 'downloader.py');
const SCRATCH_DIR = '/home/agentuser/wa-data/tmp_media';
const DL_TIMEOUT_MS = 180 * 1000;
const URL_RE = /https?:\/\/\S+/i;

function safeUnlink(p) { try { fs.existsSync(p) && fs.unlinkSync(p); } catch (_) {} }

// ─── Kunci idempoten per pesan ───────────────────────────────────────────────
// Satu perintah .split bisa masuk lewat beberapa jalur (pesan fromMe, caption
// media, reply-quoted, dsb). Tanpa kunci ini handler jalan 2x → video terkirim
// dobel. Kunci di sini, bukan di pemanggil, supaya jalur baru tidak bisa lupa.
const HANDLED_TTL_MS = 10 * 60 * 1000;
const handledIds = new Map(); // msgId -> waktu

function claimMsgId(msgId) {
  const now = Date.now();
  for (const [k, t] of handledIds) if (now - t > HANDLED_TTL_MS) handledIds.delete(k);
  if (!msgId) return true; // tanpa id, tidak bisa dikunci — biarkan lewat
  if (handledIds.has(msgId)) return false;
  handledIds.set(msgId, now);
  return true;
}

// Kunci kedua: sidik video + perintah. Menangkap kasus pesan DIKIRIM ULANG
// (msgId baru, isi sama) yang tetap memicu render & kirim video kedua.
const MEDIA_TTL_MS = 90 * 1000;
const handledMedia = new Map();

function claimMediaKey(key) {
  if (!key) return true;
  const now = Date.now();
  for (const [k, t] of handledMedia) if (now - t > MEDIA_TTL_MS) handledMedia.delete(k);
  if (handledMedia.has(key)) return false;
  handledMedia.set(key, now);
  return true;
}

function cleanCommandText(raw) {
  return String(raw || '')
    .replace(/@\d{5,}/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/[\u200b-\u200f\u2068-\u206f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ffprobe durasi (detik, float)
function probeDuration(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', file],
      { timeout: 30000 }, (err, stdout) => {
        const d = parseFloat(String(stdout || '').trim());
        resolve(err || !isFinite(d) ? null : d);
      });
  });
}

// Potong tanpa re-encode (copy codec) — cepat & tanpa kehilangan kualitas.
// Catatan: -ss sebelum -i (fast seek); keyframe-aligned karena stream copy.
function cutSegment(src, out, startSec, durSec) {
  return new Promise((resolve) => {
    execFile('ffmpeg', [
      '-y', '-ss', String(startSec), '-i', src, '-t', String(durSec),
      '-c', 'copy', '-avoid_negative_ts', 'make_zero', out,
    ], { timeout: 120000 }, (err) => resolve(err ? null : out));
  });
}

async function tryHandleSplitCommand({ sock, msg, text, chatId, groupChat, senderJid, logger }) {
  const cleaned = cleanCommandText(text);
  const m = cleaned.match(/^\.split\s*(\d{0,3})\s*([\s\S]*)$/i);
  if (!m) return false;

  // Kunci idempoten: pesan yang sama tidak boleh diproses dua kali.
  const _msgId = String(msg?.key?.id || '');
  if (!claimMsgId(_msgId)) {
    logger.info({ msgId: _msgId }, '.split dilewati — pesan ini sudah diproses');
    return true; // sudah ditangani (oleh jalur lain), jangan proses ulang
  }

  const rest = ((m[1] || '') + ' ' + (m[2] || '')).trim();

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

  // Parse argumen: [detik] [url] atau [url] [detik]
  const urlMatch = rest.match(URL_RE);
  let segSec = 90;
  const numMatch = rest.replace(urlMatch || '', '').match(/(\d{1,4})/);
  if (numMatch) {
    segSec = Math.max(5, Math.min(600, parseInt(numMatch[1], 10)));
  }

  await react('⏳');

  let srcFile = null;
  const tmpFiles = [];

  try {
    if (urlMatch) {
      // Mode: unduh dulu lalu potong
      const url = urlMatch[0];
      await notifyDm({ text: `⏳ Mengunduh video dulu, lalu dipotong per ${segSec} dtk...` });
      const job = await new Promise((resolve) => {
        execFile(PY_BIN, [DOWNLOADER_PY, url, SCRATCH_DIR, cleaned], {
          timeout: DL_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, cwd: '/home/agentuser',
        }, (err, stdout, stderr) => {
          const lines = String(stdout || '').trim().split('\n');
          for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].trim().startsWith('{')) continue;
            try { const p = JSON.parse(lines[i]); if (p.ok !== undefined) return resolve(p); } catch (_) {}
          }
          resolve({ ok: false, error: String(stderr || (err && err.message) || 'gagal').slice(0, 160) });
        });
      });
      if (!job.ok || !job.path) {
        await notifyDm({ text: `❌ Gagal mengunduh:\n${job.error || 'tidak diketahui'}` });
        await react('❌');
        return true;
      }
      srcFile = job.path;
      tmpFiles.push(srcFile);
    } else {
      // Mode: reply video (yang dikirim/diteruskan di chat ini)
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo
        || msg.message?.imageMessage?.contextInfo
        || msg.message?.videoMessage?.contextInfo
        || null;
      const q = ctxInfo?.quotedMessage || null;

      // Cari node videoMessage di kedalaman mana pun (history sync / view-once / deviceSent membungkus pesan)
      const deepFindVideo = (root) => {
        let found = null;
        const walk = (o, depth) => {
          if (!o || typeof o !== 'object' || depth > 6 || found) return;
          if (o.videoMessage && typeof o.videoMessage === 'object') { found = o.videoMessage; return; }
          for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, depth + 1);
        };
        try { walk(root, 0); } catch (_) {}
        return found;
      };
      const vmsg = deepFindVideo(q) || deepFindVideo(msg.message);
      if (!vmsg) {
        await notifyDm({ text: 'Reply video-nya lalu kirim *.split* (atau *.split 30* untuk bagian 30 dtk).\nBisa juga: *.split 90 <link>* untuk unduh + potong sekaligus.' });
        await react('❌');
        return true;
      }
      // Kunci awal berbasis video sumber (bukan pesan perintah). Dua perintah
      // .split atas video yang sama akan punya kunci identik → hanya satu yang jalan,
      // termasuk satu-satunya pesan "Mengunduh..." yang dikirim ke DM.
      const srcKey = vmsg?.fileSha256
        ? Buffer.from(vmsg.fileSha256).toString('hex').slice(0, 32)
        : (vmsg?.mediaKey ? Buffer.from(vmsg.mediaKey).toString('hex').slice(0, 32) : null);
      if (srcKey && !claimMediaKey(`src:${srcKey}|${segSec}`)) {
        logger.info({ srcKey: srcKey.slice(0, 12), msgId: _msgId }, '.split dilewati — video ini sudah diproses');
        await react('✅');
        return true;
      }

      await notifyDm({ text: `⏳ Mengunduh video dari chat, lalu dipotong per ${segSec} dtk...` });
      // Target unduhan: kalau ada kutipan, bangun key dari contextInfo (stanzaId/participant) —
      // downloadMediaMessage butuh key pesan ASAL, bukan key pesan perintah.
      let target = msg;
      if (q && ctxInfo) {
        target = {
          message: q,
          key: {
            remoteJid: msg.key.remoteJid,
            id: ctxInfo.stanzaId || msg.key.id,
            fromMe: !!ctxInfo.participant && jidNormalizedUser(ctxInfo.participant) === jidNormalizedUser(sock.user?.id || ''),
            participant: ctxInfo.participant || undefined,
          },
        };
      }
      // Unduh buffer via sock (Baileys): downloadMediaMessage
      // PENTING: reuploadRequest WAJIB di-bind ke sock. Tanpa bind, `this` hilang dan
      // Baileys melempar TypeError di chain internal -> rejection tak tertangani -> proses mati.
      // Retry 3x karena URL media bisa kedaluwarsa (ECONNRESET / "terminated").
      let buffer = null;
      // reuploadRequest hanya dipakai bila metodenya ada. Tanpa guard ini,
      // `undefined.bind` melempar TypeError dan seluruh unduhan ikut gagal.
      const reupload = typeof sock.updateMediaMessage === 'function'
        ? sock.updateMediaMessage.bind(sock)
        : undefined;
      for (let attempt = 1; attempt <= 3 && !buffer; attempt++) {
        buffer = await new Promise((resolve) => {
          try {
            const opts = { logger };
            if (reupload) opts.reuploadRequest = reupload;
            downloadMediaMessage(target, 'buffer', {}, opts)
              .then(resolve).catch(() => resolve(null));
          } catch (_) { resolve(null); }
        });
        if (!buffer && attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
      if (!buffer) {
        // Fallback: pakai file yang SUDAH tersimpan di wa-data/media.
        // Bridge mengarsipkan setiap media masuk, jadi video yang gagal diunduh ulang
        // biasanya masih ada di disk. Ini yang membuat .split tetap jalan saat
        // server media WhatsApp menolak (URL kedaluwarsa / ECONNRESET).
        try {
          const needle = String(msg.key.id || '').replace(/[^A-Za-z0-9]/g, '');
          const dir = '/home/agentuser/wa-data/media';
          const files = fs.readdirSync(dir)
            .filter((f) => /\.(mp4|mkv|mov|webm)$/i.test(f))
            .map((f) => ({ f, p: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
            .sort((a, b) => b.m - a.m)
            .slice(0, 40);
          let hit = null;
          if (needle.length >= 8) hit = files.find((x) => x.f.includes(needle));
          // Kalau id tidak ketemu, pakai video terbaru di chat ini (maks 30 menit)
          if (!hit) {
            const fresh = files.filter((x) => Date.now() - x.m < 30 * 60 * 1000);
            if (fresh.length === 1) hit = fresh[0];
          }
          if (hit && fs.statSync(hit.p).size > 100 * 1024) {
            srcFile = path.join(SCRATCH_DIR, `split-src-${Date.now()}.mp4`);
            fs.copyFileSync(hit.p, srcFile);
            tmpFiles.push(srcFile);
            buffer = true;
            logger.info({ from: hit.f }, '.split pakai file arsip (unduh ulang gagal)');
            await notifyDm({ text: 'ℹ️ Unduh ulang dari WhatsApp gagal, jadi aku pakai file yang sudah tersimpan di server.' });
          }
        } catch (e) {
          logger.warn({ err: e.message }, '.split fallback arsip gagal');
        }
      }
      if (!buffer) {
        await notifyDm({ text: '❌ Gagal mengambil video dari chat (media server tidak merespons) dan tidak ada salinan di server. Coba kirim ulang videonya.' });
        await react('❌');
        return true;
      }
      if (!srcFile) {
        srcFile = path.join(SCRATCH_DIR, `split-src-${Date.now()}.mp4`);
        fs.writeFileSync(srcFile, buffer);
        tmpFiles.push(srcFile);
      }
    }

    // Durasi & jumlah bagian
    const dur = await probeDuration(srcFile);
    if (!dur) {
      await notifyDm({ text: '❌ Tidak bisa membaca durasi video (format tidak didukung?).' });
      await react('❌');
      return true;
    }
    const nParts = Math.max(1, Math.ceil(dur / segSec));
    if (nParts > 15) {
      await notifyDm({ text: `❌ Video terlalu panjang: akan jadi ${nParts} bagian (maks 15). Perbesar durasi per bagian.` });
      await react('❌');
      return true;
    }

    // Potong & kirim berurutan
    // Catatan: sengaja TIDAK ada kunci berbasis durasi di sini. Dua video berbeda
    // bisa punya durasi & jumlah bagian identik, dan kunci semacam itu akan
    // memblokir video kedua yang sah. Dedupe sudah ditangani di awal lewat
    // sidik video sumber (fileSha256/mediaKey) + per msgId.
    const title = `Bagian @${segSec} dtk`;
    for (let i = 0; i < nParts; i++) {
      const start = i * segSec;
      const out = path.join(SCRATCH_DIR, `split-${Date.now()}-${i + 1}of${nParts}.mp4`);
      tmpFiles.push(out);
      const okFile = await cutSegment(srcFile, out, start, segSec);
      if (!okFile || !fs.existsSync(out) || fs.statSync(out).size === 0) {
        await notifyDm({ text: `❌ Gagal memotong bagian ${i + 1}.` });
        continue;
      }
      await notifyDm({
        video: { url: out },
        mimetype: 'video/mp4',
        caption: `🎬 *Bagian ${i + 1}/${nParts}*\n⏱ ${title}${i === nParts - 1 ? '\n✅ Selesai — tinggal post ke story satu-satu 👍' : ''}`,
      });
    }

    await react('✅');
    logger.info({ dur, segSec, nParts }, '.split selesai → DM');
  } catch (e) {
    logger.error({ err: e.message }, '.split gagal total');
    await notifyDm({ text: `❌ Gagal: ${String(e.message).slice(0, 120)}` }).catch(() => {});
    await react('❌');
  } finally {
    // storage safeguard: hapus semua file sementara
    for (const f of tmpFiles) safeUnlink(f);
  }
  return true;
}

module.exports = { tryHandleSplitCommand };
