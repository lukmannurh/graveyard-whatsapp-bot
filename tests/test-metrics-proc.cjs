'use strict';
/**
 * Uji src/metrics.js dan src/proc-utils.js.
 *
 * Yang diuji hanya aritmetika dan kontrak modul: persentil, ring buffer,
 * pembersihan jendela, dan pembacaan umur proses. Tidak ada pesan WhatsApp
 * sungguhan di sini.
 */
const metrics = require('../src/metrics');
const { ageSecondsFromStat, procAgeSeconds } = require('../src/proc-utils');

let gagal = 0;
const ok = (label, cond, extra = '') => {
    console.log(`${cond ? 'PASS' : 'GAGAL'}  ${label}${extra ? ` — ${extra}` : ''}`);
    if (!cond) gagal += 1;
};
const eq = (label, got, want) => ok(label, got === want, `dapat ${JSON.stringify(got)}`);

// ─── persentil ────────────────────────────────────────────────────────────
eq('persentil data kosong', metrics.percentile([], 50), 0);
eq('persentil p50 dari 10 angka', metrics.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
eq('persentil p95 dari 100 angka', metrics.percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
eq('persentil batas atas', metrics.percentile([4, 8], 95), 8);

// ─── ring buffer dan snapshot ─────────────────────────────────────────────
metrics.reset();
for (const v of [10, 20, 30, 40]) metrics.record('uji_tahap', v);
let snap = metrics.snapshot();
eq('snapshot menghitung n', snap.uji_tahap.n, 4);
eq('snapshot p50', snap.uji_tahap.p50, 20);
eq('snapshot max', snap.uji_tahap.max, 40);

metrics.record('uji_tahap', NaN);
metrics.record('uji_tahap', -1);
eq('nilai bukan angka diabaikan', metrics.snapshot().uji_tahap.n, 4);

// take() mengosongkan jendela
const taken = metrics.take();
eq('take mengembalikan data', taken.uji_tahap.n, 4);
eq('take mengosongkan jendela', Object.keys(metrics.snapshot()).length, 0);

// ring buffer memotong data lama
metrics.reset();
const banyak = metrics.WINDOW + 50;
for (let i = 0; i < banyak; i += 1) metrics.record('uji_buffer', i);
eq('ring buffer dibatasi WINDOW', metrics.snapshot().uji_buffer.n, metrics.WINDOW);

// ─── timed() ──────────────────────────────────────────────────────────────
(async () => {
    metrics.reset();
    const hasil = await metrics.timed('uji_timed', async () => {
        await new Promise((r) => setTimeout(r, 20));
        return 'selesai';
    });
    eq('timed mengembalikan nilai', hasil, 'selesai');
    const s = metrics.snapshot().uji_timed;
    ok('timed mencatat durasi >= 15 ms', s && s.p50 >= 15, s && `p50=${s.p50}`);

    // Galat tidak boleh menelan pencatatan
    metrics.reset();
    let melempar = false;
    try {
        await metrics.timed('uji_galat', async () => { throw new Error('x'); });
    } catch (_) { melempar = true; }
    ok('timed meneruskan galat', melempar);
    ok('timed tetap mencatat saat galat', !!metrics.snapshot().uji_galat);

    // ─── reporter ────────────────────────────────────────────────────────
    metrics.reset();
    const baris = [];
    const rep = metrics.startReporter({ info: (obj, msg) => baris.push([obj, msg]) }, 30);
    metrics.record('uji_report', 5);
    await new Promise((r) => setTimeout(r, 90));
    clearInterval(rep);
    ok('reporter menulis baris', baris.length >= 1, `n=${baris.length}`);
    const b = (baris[0] || [])[0] || {};
    ok('baris memuat rss_mb', typeof b.rss_mb === 'number', `rss=${b.rss_mb}`);
    ok('baris memuat lag_ms', !!b.lag_ms && typeof b.lag_ms.p95 === 'number');
    ok('baris memuat tahap', !!(b.tahap && b.tahap.uji_report));

    // ─── proc-utils ──────────────────────────────────────────────────────
    // Stat tiruan: pid 4242, comm berisi spasi dan kurung (kasus paling sulit).
    // starttime = 10000 tick = 100 detik. Uptime 500 detik -> umur 400 detik.
    const stat = '4242 (hermes chat -q (python)) S 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 10000 0 0';
    eq('umur dari stat', Math.round(ageSecondsFromStat(stat, 500)), 400);
    eq('stat rusak -> null', ageSecondsFromStat('bukan stat', 500), null);
    eq('uptime bukan angka -> null', ageSecondsFromStat(stat, NaN), null);
    eq('pid tidak valid -> null', procAgeSeconds(-5), null);

    // Proses sendiri harus punya umur > 0 dan masuk akal (< 1 tahun).
    const umur = procAgeSeconds(process.pid);
    ok('umur proses sendiri > 0 detik', typeof umur === 'number' && umur > 0, `umur=${umur && umur.toFixed(0)} dtk`);
    ok('umur proses sendiri masuk akal', typeof umur === 'number' && umur < 31536000);

    console.log(gagal === 0 ? '\nSEMUA LULUS' : `\n${gagal} GAGAL`);
    process.exit(gagal === 0 ? 0 : 1);
})();
