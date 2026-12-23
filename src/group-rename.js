/**
 * group-rename.js — ganti nama SATU grup WhatsApp setiap hari pukul 00:01 WIB.
 *
 * Format nama: "MIND Jumat, 6 November 2026" (prefix + hari, tanggal bulan tahun — WIB).
 *
 * Batasan yang disengaja:
 * - HANYA grup di daftar TARGET_GROUPS. Grup lain tidak pernah disentuh.
 * - Idempoten: kalau nama grup sudah sama dengan target hari ini, tidak ada panggilan API.
 * - Jalan saat 00:01 WIB; kalau bot mati pada jam itu, catch-up dijalankan saat connect
 *   (nama grup belum benar → ganti sekali).
 * - Bot harus admin grup; kalau bukan admin, gagal dicatat sebagai warn (bukan crash).
 * - Timer di-unref supaya tidak menahan proses saat shutdown.
 */

const TARGET_GROUPS = [
  '120363029264580525@g.us', // grup "Rabu, 4 November 2026" (31 anggota)
];

const NAME_PREFIX = 'MIND ';
const RENAME_HOUR_WIB = 0;
const RENAME_MINUTE_WIB = 1;
const RETRY_DELAY_MS = 30 * 1000; // kalau 00:01 gagal (WA belum siap), coba lagi 30 dtk
const MAX_RETRY = 5;

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/** Nama grup untuk tanggal tertentu (default: hari ini WIB). */
function groupNameFor(date = new Date()) {
  const wib = new Date(date.getTime() + WIB_OFFSET_MS);
  const hari = HARI[wib.getUTCDay()];
  const tgl = wib.getUTCDate();
  const bulan = BULAN[wib.getUTCMonth()];
  const tahun = wib.getUTCFullYear();
  return `${NAME_PREFIX}${hari}, ${tgl} ${bulan} ${tahun}`;
}

/** Kunci hari WIB (YYYY-MM-DD) — dipakai untuk cek "sudah diganti hari ini?". */
function wibDayKey(date = new Date()) {
  const wib = new Date(date.getTime() + WIB_OFFSET_MS);
  return wib.toISOString().slice(0, 10);
}

/** Milidetik sampai 00:01 WIB berikutnya. */
function msUntilNextRename(date = new Date()) {
  const wib = new Date(date.getTime() + WIB_OFFSET_MS);
  const target = Date.UTC(
    wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate(),
    RENAME_HOUR_WIB, RENAME_MINUTE_WIB, 0, 0,
  );
  let delta = target - wib.getTime();
  if (delta <= 1000) delta += 24 * 60 * 60 * 1000; // sudah lewat → besok
  return delta;
}

async function renameTargetGroups(sockOrGetter, options = {}) {
  const logger = options.logger || { info() {}, warn() {}, error() {} };
  // Socket WA diganti setiap reconnect. Kalau kita menyimpan referensi lama,
  // panggilan jam 00:01 gagal "Connection Closed". Terima fungsi getter supaya
  // selalu memakai socket yang hidup saat ini.
  const sock = typeof sockOrGetter === 'function' ? sockOrGetter() : sockOrGetter;
  if (!sock) {
    return [{ gid: null, changed: false, error: 'socket belum siap' }];
  }
  const now = options.now ? options.now() : new Date();
  const want = options.name || groupNameFor(now);
  const results = [];

  for (const gid of (options.groups || TARGET_GROUPS)) {
    try {
      const md = await sock.groupMetadata(gid);
      const current = String((md && md.subject) || '');
      // force=true → tetap panggil groupUpdateSubject walau nama sudah sama.
      // Dipakai untuk menguji IZIN tanpa mengubah nama yang terlihat.
      // Diagnostik: apakah bot admin di grup ini (syarat ganti nama grup).
      try {
        const norm = (v) => String(v || '').split('@')[0].split(':')[0];
        const meIds = [sock.user && sock.user.id, sock.user && sock.user.lid,
          sock.user && sock.user.phoneNumber, sock.user && sock.user.jid].filter(Boolean).map(norm);
        const parts = (md && md.participants) || [];
        const mine = parts.find(pt => meIds.includes(norm(pt.id)) || meIds.includes(norm(pt.lid)) || meIds.includes(norm(pt.jid)));
        const admins = parts.filter(pt => pt.admin === 'admin' || pt.admin === 'superadmin').length;
        // restrict=false → SEMUA peserta boleh ubah info grup (termasuk nama).
        // announce=true → hanya admin boleh kirim pesan (tidak menghalangi ganti nama).
        logger.info({
          gid, subject: current, parts: parts.length, admins,
          meIds, botRole: mine ? (mine.admin || 'member') : 'tidak-terdaftar',
          restrictInfoGrup: md.restrict === undefined ? 'tidak-diketahui' : !md.restrict,
          announceOnlyAdmin: !!md.announce,
        }, 'Metadata grup target');
      } catch (_) {}
      if (current === want && !options.force) {
        logger.debug({ gid, name: current }, 'Nama grup sudah sesuai hari ini — tidak diubah');
        results.push({ gid, changed: false, name: current });
        continue;
      }
      await sock.groupUpdateSubject(gid, want);
      logger.info({ gid, from: current, to: want, forced: !!options.force }, 'Nama grup diperbarui');
      results.push({ gid, changed: current !== want, from: current, to: want, authorized: true });
    } catch (err) {
      logger.warn({ gid, err: err && err.message }, 'Gagal mengganti nama grup');
      results.push({ gid, changed: false, error: String(err && err.message) });
    }
  }
  return results;
}

/**
 * Nyalakan penjadwal harian 00:01 WIB + catch-up sekali saat connect.
 * Panggil sekali setelah socket WA tersambung.
 */
function startGroupRenameScheduler(sockOrGetter, options = {}) {
  const logger = options.logger || { info() {}, warn() {} };
  const groups = options.groups || TARGET_GROUPS;
  const getSock = typeof sockOrGetter === 'function' ? sockOrGetter : () => sockOrGetter;
  let timer = null;
  let sweep = null;
  let stopped = false;

  const runOnce = async (reason) => {
    if (stopped) return;
    const res = await renameTargetGroups(getSock, { logger, groups });
    const changed = res.filter(r => r.changed).length;
    const failed = res.some(r => r.error);
    logger.info({ reason, changed, total: res.length, failed },
      'Penjadwal nama grup: putaran selesai');
    return res;
  };

  // Penjaga: setiap 10 menit cek apakah nama grup sudah sesuai tanggal hari ini.
  // Kalau bot mati / koneksi putus tepat jam 00:01, ini yang memperbaikinya
  // tanpa menunggu 24 jam. Idempoten — tidak memanggil API kalau sudah benar.
  const sweepEvery = options.sweepMs || 10 * 60 * 1000;
  const startSweep = () => {
    if (stopped) return;
    sweep = setInterval(() => {
      runOnce('penjaga-berkala').catch(err =>
        logger.warn({ err: err && err.message }, 'Penjaga nama grup gagal'));
    }, sweepEvery);
    if (sweep.unref) sweep.unref();
  };

  // Retry bertingkat sampai 30 menit: 30 dtk, 1 mnt, 2, 4, 8, 15 mnt.
  const RETRY_STEPS_MS = [30e3, 60e3, 120e3, 240e3, 480e3, 900e3];

  const scheduleNext = () => {
    if (stopped) return;
    const delay = msUntilNextRename();
    timer = setTimeout(async () => {
      let attempt = 0;
      let res = await runOnce('jadwal-00:01');
      while ((res || []).some(r => r.error) && attempt < RETRY_STEPS_MS.length && !stopped) {
        const wait = RETRY_STEPS_MS[attempt];
        attempt += 1;
        logger.warn({ attempt, waitSec: Math.round(wait / 1000) },
          'Nama grup gagal diganti, dicoba ulang');
        await new Promise(r => setTimeout(r, wait));
        res = await runOnce('retry');
      }
      if ((res || []).some(r => r.error)) {
        logger.error('Nama grup masih gagal setelah semua percobaan — penjaga berkala akan mencoba lagi');
      }
      scheduleNext();
    }, delay);
    if (timer.unref) timer.unref();
    logger.info({ inMinutes: Math.round(delay / 60000), next: groupNameFor(new Date(Date.now() + delay)) },
      'Penjadwal nama grup aktif (00:01 WIB)');
  };

  runOnce('connect-catchup').catch(err => logger.warn({ err: err && err.message }, 'Catch-up nama grup gagal'));
  scheduleNext();
  startSweep();

  return {
    runOnce,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (sweep) clearInterval(sweep);
    },
  };
}

module.exports = {
  groupNameFor, wibDayKey, msUntilNextRename,
  renameTargetGroups, startGroupRenameScheduler, TARGET_GROUPS,
};
