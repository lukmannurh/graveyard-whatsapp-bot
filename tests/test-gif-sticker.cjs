// Uji GIF animasi: harus jadi stiker BERGERAK, bukan gambar diam.
// Dulu `makeSticker` mengirim GIF ke videoToSticker, tetapi ffmpeg membaca GIF
// dengan timing aneh; perlu dibuktikan hasilnya benar-benar animasi.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const { makeSticker } = require('../src/sticker');

const TMP = '/tmp/gif-check';
fs.mkdirSync(TMP, { recursive: true });

function buildGif(file) {
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=s=480x480:r=10:d=3',
    '-vf', 'split[a][b];[a]palettegen[p];[b][p]paletteuse',
    '-loop', '0', file,
  ]);
  return file;
}

(async () => {
  let fail = 0;
  const gif = buildGif(path.join(TMP, 'anim.gif'));

  // 1. Deteksi mime kosong, hanya header GIF.
  const cases = [
    ['gif mime kosong', { buffer: fs.readFileSync(gif), mediaType: '', mime: '' }],
    ['gif mime image/gif', { buffer: fs.readFileSync(gif), mediaType: 'imageMessage', mime: 'image/gif' }],
  ];

  for (const [label, args] of cases) {
    try {
      const r = await makeSticker(args);
      const meta = await sharp(r.buffer).metadata();
      const frames = meta.pages || 1;
      const ok = r.isAnimated === true && frames > 1;
      if (!ok) fail++;
      console.log(`${ok ? 'LULUS' : 'GAGAL'} ${label}: animasi=${r.isAnimated}, halaman=${frames}, ` +
        `${Math.round(r.bytes / 1024)} KB, ${r.seconds} dtk, ${meta.width}x${meta.height}`);
    } catch (e) {
      fail++;
      console.log(`GAGAL ${label}: ${e.message}`);
    }
  }

  // 2. GIF statis (1 frame) harus jadi stiker diam yang sah.
  const still = path.join(TMP, 'still.gif');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=s=300x300:d=1', '-frames:v', '1', still]);
  try {
    const r = await makeSticker({ buffer: fs.readFileSync(still), mediaType: 'imageMessage', mime: 'image/gif' });
    const ok = r.bytes > 0 && r.bytes <= 500 * 1024;
    if (!ok) fail++;
    console.log(`${ok ? 'LULUS' : 'GAGAL'} gif 1 frame: animasi=${r.isAnimated}, ${r.bytes} B`);
  } catch (e) {
    fail++;
    console.log(`GAGAL gif 1 frame: ${e.message}`);
  }

  console.log(fail === 0 ? 'SEMUA LULUS' : `${fail} KASUS GAGAL`);
  process.exit(fail === 0 ? 0 : 1);
})();
