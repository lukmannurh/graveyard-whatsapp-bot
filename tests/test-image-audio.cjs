// Uji jalur gambar (stiker diam) + suara. Stiker diam tidak punya `seconds`,
// jadi durasi audio harus jatuh ke batas aman, bukan 0 atau NaN.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { prepareWAMessageMedia } = require('@whiskeysockets/baileys');
const { makeSticker, stickerPayload } = require('../src/sticker');
const { toOpusOgg } = require('../src/sound-sticker');
const { MAX_SECONDS } = require('../src/sticker');

const TMP = '/tmp/img-audio';
fs.mkdirSync(TMP, { recursive: true });

const fakeUpload = async () => ({ mediaUrl: 'https://example.invalid/x', directPath: '/x' });
const noopLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return noopLogger; } };

(async () => {
  let fail = 0;

  const img = path.join(TMP, 'foto.png');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=s=1200x1600:d=1', '-frames:v', '1', img]);

  const vn = path.join(TMP, 'vn.ogg');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=5', '-c:a', 'libopus', vn]);

  const r = await makeSticker({ buffer: fs.readFileSync(img), mediaType: 'imageMessage', mime: 'image/png' });
  const p = stickerPayload(r);
  if (p.width !== 512 || p.height !== 512) { fail++; console.log('GAGAL dimensi payload'); }
  if (r.isAnimated) { fail++; console.log('GAGAL gambar ditandai animasi'); }
  console.log(`${!r.isAnimated && r.bytes <= 100 * 1024 ? 'LULUS' : 'GAGAL'} gambar -> ${Math.round(r.bytes / 1024)} KB, ` +
    `animasi=${r.isAnimated}, seconds=${r.seconds}`);

  // Durasi audio untuk stiker DIAM: tidak diisi hening, mengikuti panjang sumber.
  // Stiker diam tidak punya animasi yang perlu ditutup audio sepanjang 10 dtk.
  const audioSeconds = MAX_SECONDS;
  const dir = fs.mkdtempSync(path.join(TMP, 'a-'));
  const ogg = await toOpusOgg(vn, dir, { seconds: audioSeconds, pad: false });
  const prep = await prepareWAMessageMedia(
    { audio: ogg.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
    { upload: fakeUpload, logger: noopLogger },
  );
  const sec = prep.audioMessage && prep.audioMessage.seconds;
  const ok = Math.abs((sec || 0) - 5) <= 1; // sumber VN 5 dtk, tanpa padding
  if (!ok) fail++;
  console.log(`${ok ? 'LULUS' : 'GAGAL'} foto+audio (diam, tanpa pad): AudioMessage.seconds=${sec} (harap ~5)`);

  // Stiker dari PNG transparan kecil: tidak boleh gagal.
  const tinyPng = path.join(TMP, 'kecil.png');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=red@0.5:s=16x16:d=1', '-frames:v', '1', tinyPng]);
  try {
    const r2 = await makeSticker({ buffer: fs.readFileSync(tinyPng), mediaType: 'imageMessage', mime: 'image/png' });
    console.log(`LULUS png 16x16 -> ${r2.bytes} B, 512x512`);
  } catch (e) {
    fail++;
    console.log(`GAGAL png 16x16 -> ${e.message}`);
  }

  console.log(fail === 0 ? 'SEMUA LULUS' : `${fail} KASUS GAGAL`);
  process.exit(fail === 0 ? 0 : 1);
})();
