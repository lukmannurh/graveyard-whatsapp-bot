// Bukti level wire: AudioMessage.seconds yang benar-benar dikirim ke WhatsApp.
// Berkas 10 detik bisa saja dikirim dengan metadata 8 detik, dan WhatsApp
// memakai metadata itu untuk memutar. Uji ini membaca field seconds hasil
// prepareWAMessageMedia, jalur yang sama dengan sendSoundSticker.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { prepareWAMessageMedia } = require('@whiskeysockets/baileys');
const { toOpusOgg } = require('../src/sound-sticker');

const TMP = '/tmp/wire-audio';
fs.mkdirSync(TMP, { recursive: true });

// Uploader palsu: tidak menyentuh jaringan, cukup mengembalikan URL.
const fakeUpload = async () => ({ mediaUrl: 'https://example.invalid/x', directPath: '/x' });
const noopLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return noopLogger; } };

(async () => {
  let fail = 0;

  for (const [label, srcSeconds, want] of [
    ['sumber suara 3 dtk, stiker 10 dtk', 3, 10],
    ['sumber suara 25 dtk, stiker 10 dtk', 25, 10],
  ]) {
    const dir = fs.mkdtempSync(path.join(TMP, 'w-'));
    const src = path.join(dir, 'src.ogg');
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${srcSeconds}`,
      '-c:a', 'libopus', src]);

    const ogg = await toOpusOgg(src, dir, { seconds: want, pad: true });
    const prep = await prepareWAMessageMedia(
      { audio: ogg.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
      { upload: fakeUpload, logger: noopLogger },
    );
    const am = prep.audioMessage;
    const ok = am && Math.abs((am.seconds || 0) - want) <= 1;
    if (!ok) fail++;
    console.log(`${ok ? 'LULUS' : 'GAGAL'} ${label}: AudioMessage.seconds=${am && am.seconds} ` +
      `(mimetype ${am && am.mimetype}, ${Math.round(ogg.bytes / 1024)} KB)`);
  }

  console.log(fail === 0 ? 'SEMUA LULUS' : `${fail} KASUS GAGAL`);
  process.exit(fail === 0 ? 0 : 1);
})();
