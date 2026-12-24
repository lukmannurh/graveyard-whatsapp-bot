'use strict';
// Pengukur waktu per tahap untuk jalur pesan.
//
// Satu angka per kejadian, disimpan di ring buffer terbatas. Tidak ada timer
// yang menyala bila tidak ada sampel, jadi biaya saat idle nol. Matikan
// sepenuhnya dengan WA_METRICS=off.
//
// Hasil dipakai untuk menjawab satu pertanyaan: tahap mana yang menghabiskan
// waktu balasan. Tanpa angka ini, optimasi hanya tebakan.

const ENABLED = String(process.env.WA_METRICS || 'on').toLowerCase() !== 'off';
const WINDOW = Number(process.env.WA_METRICS_WINDOW || 500);

const stages = new Map(); // nama tahap -> angka milidetik

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function record(name, ms) {
  if (!ENABLED || typeof name !== 'string' || !Number.isFinite(ms) || ms < 0) return;
  let arr = stages.get(name);
  if (!arr) {
    arr = [];
    stages.set(name, arr);
  }
  arr.push(ms);
  if (arr.length > WINDOW) arr.shift();
}

// Bungkus fungsi async. Durasi dicatat walau fungsi melempar galat.
async function timed(name, fn) {
  const t0 = nowMs();
  try {
    return await fn();
  } finally {
    record(name, nowMs() - t0);
  }
}

// Persentil dengan indeks nearest-rank pada data yang sudah diurutkan.
function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function snapshot() {
  const out = {};
  for (const [name, arr] of stages) {
    if (!arr.length) continue;
    const sorted = [...arr].sort((a, b) => a - b);
    out[name] = {
      n: sorted.length,
      p50: round1(percentile(sorted, 50)),
      p95: round1(percentile(sorted, 95)),
      max: round1(sorted[sorted.length - 1]),
    };
  }
  return out;
}

// Ambil snapshot sekaligus kosongkan jendela. Dipakai pelapor berkala supaya
// satu baris log mewakili 60 detik terakhir, bukan seluruh umur proses.
function take() {
  const snap = snapshot();
  stages.clear();
  return snap;
}

function reset() {
  stages.clear();
}

// Laporkan ke logger bila ada sampel. Timer unref: tidak menahan proses hidup.
function startReporter(logger, intervalMs = 60000) {
  if (!ENABLED || !logger || typeof logger.info !== 'function') return null;
  const timer = setInterval(() => {
    try {
      const snap = take();
      if (Object.keys(snap).length) logger.info({ metrics: snap }, 'metrik jalur pesan');
    } catch (_) {
      // Pengukuran tidak boleh menjatuhkan bot.
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

module.exports = {
  ENABLED,
  WINDOW,
  nowMs,
  record,
  timed,
  percentile,
  snapshot,
  take,
  reset,
  startReporter,
};
