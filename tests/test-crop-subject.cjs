'use strict';
/**
 * Uji crop stiker video: subjek harus tetap masuk bingkai.
 *
 * Latar: HITAM RATA + noise halus. Alasannya:
 *   - hitam rata tidak mengandung piksel magenta, jadi metrik tidak tercemar
 *   - noise halus memberi delta antar frame, sehingga WebP tetap animasi
 *     (tanpa delta, encoder membuang semua frame setelah yang pertama)
 *
 * Subjek: cincin MAGENTA murni (255,0,255). Latar hitam tidak mungkin lolos
 * ambang magenta, jadi hitungan piksel magenta = bagian subjek yang selamat.
 *
 * Pembanding: crop tengah buta (cara lama).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const { makeSticker } = require('../src/sticker');

const TMP = '/tmp/crop-check';
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

// Cincin magenta: tepi magenta, tengah hitam, inti magenta.
const SUBJECT = (x, y, w, h) =>
  `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=0xFF00FF@1:t=fill,`
  + `drawbox=x=${x + 40}:y=${y + 40}:w=${w - 80}:h=${h - 80}:color=black@1:t=fill,`
  + `drawbox=x=${x + 80}:y=${y + 80}:w=${w - 160}:h=${h - 160}:color=0xFF00FF@1:t=fill`;

const build = (name, w, h, vf) => {
  const out = path.join(TMP, name);
  // Latar hitam + noise halus: bersih dari magenta, tetapi tetap bergerak.
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:d=4:r=15`,
    '-vf', `noise=alls=18:allf=t,${vf}`, '-pix_fmt', 'yuv420p', out]);
  return out;
};

async function magentaFraction(buffer) {
  const { data, info } = await sharp(buffer, { animated: false })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  let hit = 0;
  for (let i = 0; i < data.length; i += ch) {
    if (data[i] > 150 && data[i + 1] < 100 && data[i + 2] > 150) hit += 1;
  }
  return hit / (info.width * info.height);
}

async function centreCropFraction(file) {
  const out = path.join(TMP, 'centre.webp');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-t', '3', '-i', file, '-an', '-vf',
    'fps=15,scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,format=rgba',
    '-c:v', 'libwebp_anim', '-quality', '70', '-loop', '0', out]);
  return magentaFraction(fs.readFileSync(out));
}

const CASES = [
  ['portrait, subjek di ATAS', build('p-atas.mp4', 720, 1280, SUBJECT(200, 40, 320, 340)), 'atas'],
  ['portrait, subjek di BAWAH', build('p-bawah.mp4', 720, 1280, SUBJECT(200, 860, 320, 340)), 'bawah'],
  ['landscape, subjek di KANAN', build('l-kanan.mp4', 1280, 720, SUBJECT(900, 190, 320, 340)), 'kanan'],
  ['landscape, subjek di KIRI', build('l-kiri.mp4', 1280, 720, SUBJECT(20, 190, 320, 340)), 'kiri'],
];

(async () => {
  let fails = 0;
  const check = (label, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) fails += 1;
  };

  for (const [label, file, where] of CASES) {
    const buf = fs.readFileSync(file);
    const res = await makeSticker({ buffer: buf, mediaType: 'videoMessage', mime: 'video/mp4' });
    const meta = await sharp(res.buffer).metadata();
    const smart = await magentaFraction(res.buffer);
    const centre = await centreCropFraction(file);
    const animated = res.buffer.includes(Buffer.from('ANIM', 'ascii'))
      || res.buffer.includes(Buffer.from('ANMF', 'ascii'));

    console.log(`\n${label} (target ${where})`);
    console.log(`  ${meta.width}x${meta.height}, ${res.bytes} B, animasi=${res.isAnimated}`);
    console.log(`  subjek tersisa — pintar: ${(smart * 100).toFixed(1)}%, tengah: ${(centre * 100).toFixed(1)}%`);

    check('kanvas 512x512', meta.width === 512 && meta.height === 512);
    check('subjek terlihat (>8% area)', smart > 0.08, `${(smart * 100).toFixed(1)}%`);
    check('lebih baik dari crop tengah', smart > centre,
      `pintar ${(smart * 100).toFixed(1)}% vs tengah ${(centre * 100).toFixed(1)}%`);
    check('hasil tetap animasi', animated && res.isAnimated === true, `chunk=${animated}`);
  }

  console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
  process.exit(fails === 0 ? 0 : 1);
})();
