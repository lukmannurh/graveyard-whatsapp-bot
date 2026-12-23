// Uji durasi audio: audio stiker wajib sepanjang durasi stiker, walau sumber
// suaranya lebih pendek. Tanpa ini, stiker 10 dtk dengan suara 8 dtk berhenti
// di detik 8 atau 9 dan terlihat "mentok".
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { toOpusOgg } = require('../src/sound-sticker');

const TMP = '/tmp/audio-dur';
fs.mkdirSync(TMP, { recursive: true });

function probeSec(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', file]).toString().trim();
  return parseFloat(out);
}

(async () => {
  let fail = 0;

  // 1. Sumber audio 3 dtk, diminta 10 dtk -> harus jadi ~10 dtk (diisi hening)
  const shortSrc = path.join(TMP, 'short.ogg');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-c:a', 'libopus', shortSrc]);

  // 2. Sumber audio 25 dtk, diminta 10 dtk -> harus dipotong ~10 dtk
  const longSrc = path.join(TMP, 'long.ogg');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=25',
    '-c:a', 'libopus', longSrc]);

  for (const [label, src, want] of [
    ['audio 3 dtk -> minta 10 dtk', shortSrc, 10],
    ['audio 25 dtk -> minta 10 dtk', longSrc, 10],
  ]) {
    const outDir = fs.mkdtempSync(path.join(TMP, 'o-'));
    const srcLen = probeSec(src);
    try {
      const r = await toOpusOgg(src, outDir, { seconds: want, pad: true });
      const got = probeSec(r.path);
      const diff = Math.abs(got - want);
      const ok = diff < 0.6; // toleransi 0,6 dtk (bingkai Opus)
      if (!ok) fail++;
      console.log(`${ok ? 'LULUS' : 'GAGAL'} ${label}: sumber ${srcLen.toFixed(2)} dtk -> audio ${got.toFixed(2)} dtk ` +
        `(${Math.round(r.bytes / 1024)} KB, ${r.bitrate})`);
    } catch (e) {
      fail++;
      console.log(`GAGAL ${label}: ${e.message}`);
    }
  }

  console.log(fail === 0 ? 'SEMUA LULUS' : `${fail} KASUS GAGAL`);
  process.exit(fail === 0 ? 0 : 1);
})();
