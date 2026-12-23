'use strict';
/**
 * Uji crop gambar: subjek di tepi harus dipertahankan.
 * Pembanding: crop tengah buta.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const { makeSticker } = require('../src/sticker');

const TMP = '/tmp/crop-img';
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const make = (name, w, h, vf) => {
  const out = path.join(TMP, name);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=0x101010:s=${w}x${h}:d=1`,
    '-frames:v', '1', '-vf', vf, out]);
  return out;
};

async function brightFraction(buffer) {
  const { data, info } = await sharp(buffer).removeAlpha().greyscale().raw()
    .toBuffer({ resolveWithObject: true });
  let bright = 0;
  for (let i = 0; i < data.length; i += 1) if (data[i] > 160) bright += 1;
  return bright / (info.width * info.height);
}

async function centreCropFraction(file) {
  const buf = await sharp(file).resize(512, 512, { fit: 'cover', position: 'centre' })
    .webp({ quality: 88 }).toBuffer();
  return brightFraction(buf);
}

const CASES = [
  ['portrait 720x1280, subjek di ATAS', make('p.png', 720, 1280,
    'drawbox=x=200:y=60:w=320:h=300:color=white:t=fill'), 'atas'],
  ['portrait 720x1280, subjek di BAWAH', make('pb.png', 720, 1280,
    'drawbox=x=200:y=900:w=320:h=300:color=white:t=fill'), 'bawah'],
  ['landscape 1280x720, subjek di KANAN', make('l.png', 1280, 720,
    'drawbox=x=940:y=200:w=300:h=320:color=white:t=fill'), 'kanan'],
  ['landscape 1280x720, subjek di KIRI', make('lk.png', 1280, 720,
    'drawbox=x=40:y=200:w=300:h=320:color=white:t=fill'), 'kiri'],
];

(async () => {
  let fails = 0;
  const check = (label, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) fails += 1;
  };

  for (const [label, file, subject] of CASES) {
    const buf = fs.readFileSync(file);
    const res = await makeSticker({ buffer: buf, mediaType: 'imageMessage', mime: 'image/png' });
    const meta = await sharp(res.buffer).metadata();
    const frac = await brightFraction(res.buffer);
    const centre = await centreCropFraction(file);
    console.log(`\n${label} (target ${subject})`);
    console.log(`  ${meta.width}x${meta.height}, ${res.bytes} B`);
    console.log(`  piksel terang — pintar: ${(frac * 100).toFixed(1)}%, tengah: ${(centre * 100).toFixed(1)}%`);
    check('kanvas 512x512', meta.width === 512 && meta.height === 512);
    check('subjek terlihat (>4%)', frac > 0.04, `${(frac * 100).toFixed(1)}%`);
    check('tidak lebih buruk dari crop tengah', frac >= centre - 0.005,
      `pintar ${(frac * 100).toFixed(1)}% vs tengah ${(centre * 100).toFixed(1)}%`);
  }

  console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
  process.exit(fails === 0 ? 0 : 1);
})();
