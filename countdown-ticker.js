/**
 * Hitung mundur yang berjalan: pesan jadwal yang memuat "(dalam ...)" diperbarui
 * lewat edit pesan selama kick-off masih dekat.
 *
 * Batasan yang disengaja:
 * - hanya untuk kick-off dalam 6 jam ke depan (tidak menyimpan timer berhari-hari)
 * - jeda edit menyesuaikan: 5 menit saat masih >45 menit, 1 menit saat sudah dekat
 * - satu timer per pesan, diganti kalau pesan baru untuk laga yang sama dikirim
 * - berhenti saat kick-off tiba, setelah 80 kali edit, atau saat edit gagal
 * - timer di-unref supaya tidak menahan proses saat shutdown
 */

const { countdownWib } = require('./sports-utils');

const timers = new Map(); // id -> { timer, hooks }
const COUNTDOWN_RE = /\(dalam [^)]+\)/g;

function stopTicker(id) {
  const entry = timers.get(String(id));
  if (entry) {
    clearInterval(entry.timer || entry);
    timers.delete(String(id));
    if (entry && entry.hooks && entry.hooks.onStop) {
      try { entry.hooks.onStop(String(id)); } catch (_) {}
    }
  }
}

function activeCount() {
  return timers.size;
}

function scheduleKickoffTicker(sock, chatId, sentKey, baseText, kickoff, options = {}) {
  const logger = options.logger || { info() {}, warn() {} };
  const maxTicks = options.maxTicks || 200;
  const maxAheadMs = options.maxAheadMs || 6 * 60 * 60 * 1000;
  const hooks = options.hooks || null;
  const now = options.now || (() => Date.now());

  if (!sock || !chatId || !sentKey || !sentKey.id || !baseText || !kickoff || !kickoff.utc) return false;
  if (!COUNTDOWN_RE.test(baseText)) return false;
  COUNTDOWN_RE.lastIndex = 0;

  const remaining = kickoff.utc - now();
  if (!(remaining > 0) || remaining > maxAheadMs) return false;

  // Makin dekat kick-off, makin sering diperbarui. Jauh-jauh cukup tiap 5 menit.
  const intervalMs = options.intervalMs || (remaining > 45 * 60 * 1000 ? 5 * 60 * 1000 : 60 * 1000);
  const id = String(sentKey.id);
  stopTicker(id);

  let lastText = baseText;
  let ticks = 0;

  const timer = setInterval(async () => {
    try {
    ticks += 1;
    if (kickoff.utc - now() <= 0 || ticks > maxTicks) {
      stopTicker(id);
      return;
    }
    const cd = countdownWib(new Date(kickoff.utc).toISOString());
    if (!cd) {
      stopTicker(id);
      return;
    }
    const updated = lastText.replace(COUNTDOWN_RE, `(${cd})`);
    COUNTDOWN_RE.lastIndex = 0;
    if (updated === lastText) return;
    try {
      await sock.sendMessage(chatId, { text: updated, edit: sentKey });
      lastText = updated;
    } catch (err) {
      logger.warn({ chatId, err: err && err.message }, 'Edit hitung mundur gagal, timer dihentikan');
      stopTicker(id);
    }
    } catch (err) {
      // Jangan biarkan error tak terduga jadi unhandled rejection.
      stopTicker(id);
      logger.warn({ chatId, err: err && err.message }, 'Timer hitung mundur berhenti karena error');
    }
  }, intervalMs);

  if (timer.unref) timer.unref();
  timers.set(id, { timer, hooks });
  if (hooks && hooks.onStart) {
    try { hooks.onStart(chatId, sentKey, baseText, kickoff); } catch (_) {}
  }
  logger.info({ chatId, id, minutesLeft: Math.round(remaining / 60000) }, 'Timer hitung mundur aktif');
  return true;
}

/** Aktifkan kembali timer yang tersimpan setelah proses restart. */
function resumeTickers(sock, rows, options = {}) {
  const logger = options.logger || { info() {}, warn() {} };
  const now = (options.now || Date.now)();
  let resumed = 0;
  for (const row of rows || []) {
    const kickoff = { utc: Number(row.kickoff_utc) };
    if (!row.chat_id || !row.msg_id || !row.text || !(kickoff.utc > now)) continue;
    const sentKey = { id: row.msg_id, remoteJid: row.chat_id, fromMe: true };
    const ok = scheduleKickoffTicker(sock, row.chat_id, sentKey, row.text, kickoff, options);
    if (ok) resumed += 1;
  }
  if (rows && rows.length) logger.info({ resumed, found: rows.length }, 'Timer hitung mundur dilanjutkan setelah restart');
  return resumed;
}

module.exports = { scheduleKickoffTicker, stopTicker, activeCount, resumeTickers };
