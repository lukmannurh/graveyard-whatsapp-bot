'use strict';
/**
 * Uji crop otomatis stiker: media landscape & portrait harus menghasilkan
 * WebP 512x512 yang terisi penuh (tanpa bingkai transparan di tepi).
 *
 * Cara ukur: hitung persentase piksel alpha=0 pada baris/kolom tepi.
 * Mode crop  -> tepi nyaris tanpa piksel transparan.
 * Mode pad   -> tepi transparan jelas (pembanding, harus terbukti beda).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const { imageToSticker, videoToSticker } = require('../src/sticker');

const TMP = '/tmp/crop-test';
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

function ff(args) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args]);
}

/** Persentase piksel transparan di 8 px terluar tiap sisi. */
async function edgeAlpha(buf) {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const M = 8;
  let transparent = 0;
  let total = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const onEdge = x < M || y < M || x >= width - M || y >= height - M;
      if (!onEdge) continue;
      total += 1;
      if (data[(y * width + x) * channels + 3] < 16) transparent += 1;
    }
  }
  return Math.round((transparent / total) * 1000) / 10;
}

async function sizeOf(buf) {
  const m = await sharp(buf).metadata();
  return `${m.width}x${m.height} format=${m.format} frames=${m.pages || 1}`;
}

(async () => {
  // ── gambar landscape 1200x400 dan portrait 400x1200 ──
  const landPath = path.join(TMP, 'land.jpg');
  const portPath = path.join(TMP, 'port.jpg');
  ff(['-f', 'lavfi', '-i', 'testsrc=size=1200x400:duration=1', '-frames:v', '1', landPath]);
  ff(['-f', 'lavfi', '-i', 'testsrc=size=400x1200:duration=1', '-frames:v', '1', portPath]);

  let fails = 0;
  const check = (label, ok, detail) => {
    console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label} — ${detail}`);
    if (!ok) fails += 1;
  };

  for (const [name, p] of [['landscape 1200x400', landPath], ['portrait 400x1200', portPath]]) {
    const crop = await imageToSticker(fs.readFileSync(p), { fit: 'crop' });
    const pad = await imageToSticker(fs.readFileSync(p), { fit: 'pad' });
    const cropEdge = await edgeAlpha(crop.buffer);
    const padEdge = await edgeAlpha(pad.buffer);
    check(`gambar ${name} 512x512`, (await sizeOf(crop.buffer)).startsWith('512x512'), await sizeOf(crop.buffer));
    check(`gambar ${name} crop terisi penuh`, cropEdge < 2, `tepi transparan ${cropEdge}%`);
    check(`gambar ${name} pad memang berbingkai`, padEdge > 20, `tepi transparan ${padEdge}%`);
    check(`gambar ${name} ukuran < 100 KB`, crop.bytes <= 100 * 1024, `${Math.round(crop.bytes / 1024)} KB`);
  }

  // ── video landscape 640x360 dan portrait 360x640, 2 detik ──
  const vLand = path.join(TMP, 'vland.mp4');
  const vPort = path.join(TMP, 'vport.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc=size=640x360:duration=2', '-pix_fmt', 'yuv420p', vLand]);
  ff(['-f', 'lavfi', '-i', 'testsrc=size=360x640:duration=2', '-pix_fmt', 'yuv420p', vPort]);

  for (const [name, p] of [['video landscape 640x360', vLand], ['video portrait 360x640', vPort]]) {
    const crop = await videoToSticker(fs.readFileSync(p), { fit: 'crop' });
    const pad = await videoToSticker(fs.readFileSync(p), { fit: 'pad' });
    const cropEdge = await edgeAlpha(crop.buffer);
    const padEdge = await edgeAlpha(pad.buffer);
    const meta = await sizeOf(crop.buffer);
    check(`${name} 512x512 animasi`, meta.startsWith('512x512') && crop.isAnimated, meta);
    check(`${name} crop terisi penuh`, cropEdge < 2, `tepi transparan ${cropEdge}%`);
    check(`${name} pad memang berbingkai`, padEdge > 20, `tepi transparan ${padEdge}%`);
    check(`${name} ukuran < 500 KB`, crop.bytes <= 500 * 1024, `${Math.round(crop.bytes / 1024)} KB`);
  }

  console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
  process.exit(fails === 0 ? 0 : 1);
})();
