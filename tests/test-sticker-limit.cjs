// Uji batas stiker: tidak boleh gagal hanya karena ukuran.
// Kasus:
//   1. klip sangat pendek (0,25 dtk)  -> kasus yang dilaporkan pengguna
//   2. noise acak 12 dtk             -> entropi maksimum, paling sulit dikompres
//   3. video nyata di wa-data/media  -> harus dipaksa maksimal 10 dtk
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeSticker, MAX_ANIM_BYTES, MAX_INPUT_BYTES } = require('../src/sticker');

const TMP = '/tmp/sticker-limit';
fs.mkdirSync(TMP, { recursive: true });

const ff = (args) => execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args]);

function buildCases() {
  const out = [];

  const tiny = path.join(TMP, 'tiny.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=0.25',
    '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', tiny]);
  out.push(['klip 0,25 dtk 1080x1920', tiny]);

  // Noise acak = entropi maksimum, paling sulit dikompres. Ukuran dijaga di
  // bawah batas masukan (48 MB) supaya yang diuji jalur kompresi, bukan
  // penolakan masukan.
  const noise = path.join(TMP, 'noise.mp4');
  ff(['-f', 'lavfi', '-i', 'nullsrc=s=720x1280:r=10:d=12,geq=random(1)*255:128:128',
    '-c:v', 'libx264', '-crf', '34', '-pix_fmt', 'yuv420p', noise]);
  out.push(['noise 12 dtk 720x1280', noise]);

  const mediaDir = '/home/agentuser/wa-data/media';
  if (fs.existsSync(mediaDir)) {
    // Hanya berkas di bawah batas masukan. Berkas lebih besar menguji jalur
    // penolakan, bukan jalur kompresi, dan membuat uji gagal karena isi folder
    // berubah — bukan karena kode rusak.
    const real = fs.readdirSync(mediaDir)
      .filter((f) => /\.(mp4|mov)$/i.test(f))
      .map((f) => path.join(mediaDir, f))
      .filter((f) => {
        try { return fs.statSync(f).size <= MAX_INPUT_BYTES; } catch (_) { return false; }
      })
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (real) out.push([`nyata ${path.basename(real).slice(0, 42)}`, real]);
    else console.log('LEWAT video nyata: tidak ada berkas <= ' +
      `${Math.round(MAX_INPUT_BYTES / 1048576)} MB di ${mediaDir}`);
  }
  return out;
}

(async () => {
  let fail = 0;
  for (const [label, file] of buildCases()) {
    const srcMb = (fs.statSync(file).size / 1048576).toFixed(1);
    const t0 = Date.now();
    try {
      const r = await makeSticker({
        buffer: fs.readFileSync(file),
        mediaType: 'videoMessage',
        mime: 'video/mp4',
      });
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const kb = Math.round(r.bytes / 1024);
      const ok = r.bytes <= MAX_ANIM_BYTES && r.seconds <= 10 && r.isAnimated;
      if (!ok) fail++;
      console.log(`${ok ? 'LULUS' : 'GAGAL'} ${label} (${srcMb} MB) -> ${kb} KB | ${r.seconds} dtk | ` +
        `q${r.quality} fps${r.fps} | animasi=${r.isAnimated} | ${secs}s`);
    } catch (err) {
      fail++;
      console.log(`GAGAL ${label} (${srcMb} MB) -> ${err.message}`);
    }
  }
  console.log(fail === 0 ? 'SEMUA LULUS' : `${fail} KASUS GAGAL`);
  process.exit(fail === 0 ? 0 : 1);
})();
