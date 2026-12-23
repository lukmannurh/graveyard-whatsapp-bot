// Baca durasi nyata stiker WebP dari chunk ANMF (setiap frame menyimpan
// durasi dalam milidetik). Dipakai untuk membuktikan stiker benar-benar
// 10 detik, bukan hanya "diminta 10 detik".
const fs = require('fs');

function webpDuration(buf) {
  if (buf.slice(0, 4).toString('ascii') !== 'RIFF') return null;
  let off = 12;
  let totalMs = 0;
  let frames = 0;
  const durs = [];
  while (off + 8 <= buf.length) {
    const fourcc = buf.slice(off, off + 4).toString('ascii');
    const size = buf.readUInt32LE(off + 4);
    const data = off + 8;
    if (fourcc === 'ANMF') {
      // ANMF payload: 16 byte frame header, lalu durasi 24-bit di byte 12..14
      const ms = buf[data + 12] | (buf[data + 13] << 8) | (buf[data + 14] << 16);
      totalMs += ms;
      durs.push(ms);
      frames++;
    }
    off = data + size + (size % 2);
  }
  return { frames, totalMs, seconds: +(totalMs / 1000).toFixed(2), firstFrameMs: durs[0], lastFrameMs: durs[durs.length - 1] };
}

module.exports = { webpDuration };

if (require.main === module) {
  const f = process.argv[2];
  const buf = fs.readFileSync(f);
  const d = webpDuration(buf);
  const stats = fs.statSync(f);
  console.log(`${f}: ${Math.round(stats.size / 1024)} KB, ${d.frames} frame, total ${d.seconds} dtk, per frame ${d.firstFrameMs} ms`);
}
