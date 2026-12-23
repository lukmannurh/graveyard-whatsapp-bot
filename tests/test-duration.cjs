// Bukti durasi: buat stiker dari video nyata dan dari klip panjang, lalu baca
// durasi sebenarnya dari chunk ANMF. Ini yang membuktikan 10 detik tercapai.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeSticker } = require('../src/sticker');
const { webpDuration } = require('../src/webp-duration.cjs');

const TMP = '/tmp/dur-check';
fs.mkdirSync(TMP, { recursive: true });

function probe(file) {
  return parseFloat(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim());
}

(async () => {
  const files = [];
  for (const dir of ['/home/agentuser/wa-data/media', '/tmp/crop-check']) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (/\.(mp4|mov)$/i.test(f)) files.push(path.join(dir, f));
    }
  }
  // klip 20 dtk sebagai pembanding
  const long = path.join(TMP, 'long.mp4');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'testsrc2=s=1080x1920:r=30:d=20', '-c:v', 'libx264', '-crf', '26',
    '-pix_fmt', 'yuv420p', long]);
  files.push(long);

  for (const f of files.slice(0, 6)) {
    const src = probe(f);
    try {
      const r = await makeSticker({ buffer: fs.readFileSync(f), mediaType: 'videoMessage', mime: 'video/mp4' });
      const d = webpDuration(r.buffer);
      console.log(`sumber ${src.toFixed(2)} dtk -> diminta ${r.seconds} dtk | ANMF nyata ${d.seconds} dtk (${d.frames} frame @${d.firstFrameMs}ms) | ${Math.round(r.bytes / 1024)} KB | ${path.basename(f).slice(0, 34)}`);
    } catch (e) {
      console.log(`GAGAL ${path.basename(f).slice(0, 34)}: ${e.message}`);
    }
  }
})();
