'use strict';
/**
 * Uji jalur kirim sebenarnya: prepareWAMessageMedia -> generateWAMessageFromContent
 * -> proto.Message.encode. Memakai uploader palsu, tanpa jaringan.
 *
 * Tujuan: buktikan audioMessage selamat sampai byte wire, dengan level 134 benar.
 */
const fs = require('fs');
const ss = require('../src/sound-sticker');
const { proto, prepareWAMessageMedia, generateWAMessageFromContent } = require('@whiskeysockets/baileys');

const noopLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return noopLog; } };

ss.installEncodePatch(null);
ss.installDecodePatch(noopLog);

const fakeUpload = async (filePath, opts) => {
  console.log('  upload:', opts && opts.mediaType, '->', filePath.split('/').pop());
  return { mediaUrl: 'https://mmg.whatsapp.net/d/f/palsu', directPath: '/v/t62.7720/palsu' };
};

function fields(buf) {
  const out = []; let i = 0;
  const rv = () => { let s = 0, n = 0, b; do { b = buf[i++]; n += (b & 0x7f) << s; s += 7; } while (b & 0x80); return n; };
  while (i < buf.length) {
    const key = rv(); const field = key >>> 3, wire = key & 7;
    if (wire === 0) out.push({ field, wire, value: rv() });
    else if (wire === 2) { const len = rv(); out.push({ field, wire, value: buf.slice(i, i + len) }); i += len; }
    else if (wire === 5) i += 4; else if (wire === 1) i += 8; else throw new Error('wire ' + wire);
  }
  return out;
}
const get = (buf, f, w = 2) => { const h = fields(buf).find((x) => x.field === f && x.wire === w); return h ? h.value : null; };

(async () => {
  for (const f of ['/tmp/sndt/out.webp', '/tmp/sndt/out.ogg']) {
    if (!fs.existsSync(f)) { console.log('SKIP: fixture tidak ada — ' + f); return; }
  }
  const webp = fs.readFileSync('/tmp/sndt/out.webp');
  const ogg = fs.readFileSync('/tmp/sndt/out.ogg');
  console.log('webp:', webp.length, 'byte | ogg:', ogg.length, 'byte');

  // 1. Siapkan AudioMessage lewat jalur media Baileys sendiri.
  const audioPrep = await prepareWAMessageMedia(
    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: false },
    { upload: fakeUpload, logger: noopLog },
  );
  const am = audioPrep.audioMessage;
  console.log('AudioMessage siap: seconds', am.seconds, '| len', String(am.fileLength), '| mimetype', am.mimetype);

  // 2. Siapkan stiker, lalu tempelkan AudioMessage.
  const prep = await prepareWAMessageMedia(
    { sticker: webp },
    { upload: fakeUpload, logger: noopLog },
  );
  const sm = prep.stickerMessage;
  console.log('StickerMessage siap: h', sm.height, 'w', sm.width, '| anim', sm.isAnimated, '| len', String(sm.fileLength));

  sm.audioMessage = am;

  // 3. Rakit pesan lengkap seperti sendMessage.
  const full = generateWAMessageFromContent(
    '628123456789@s.whatsapp.net',
    { stickerMessage: sm },
    { userJid: '628999@s.whatsapp.net', messageId: 'TESTSND1', logger: noopLog },
  );
  console.log('audioMessage bertahan setelah generateWAMessageFromContent:', !!full.message.stickerMessage.audioMessage);

  // 4. Encode seperti encodeWAMessage.
  const wire = proto.Message.encode(full.message).finish();
  console.log('wire:', wire.length, 'byte');

  const top = fields(wire);
  console.log('field level atas:', top.map((f) => f.field).join(','));

  const wrapper = get(wire, 134);
  if (!wrapper) { console.log('GAGAL: tidak ada 134'); process.exit(1); }
  const inner = get(wrapper, 1);
  const stickerBytes = get(inner, 26);
  const audioBytes = get(stickerBytes, 26);
  console.log('134 -> 1 -> 26 panjang:', stickerBytes.length, '| audio field 26:', !!audioBytes);
  console.log('field 24 =', get(stickerBytes, 24, 0));

  const audioBack = proto.Message.AudioMessage.decode(audioBytes);
  console.log('audio terdecode: mimetype', audioBack.mimetype, '| seconds', audioBack.seconds, '| fileLength', String(audioBack.fileLength));
  console.log('audio punya url:', !!audioBack.url, '| mediaKey len:', audioBack.mediaKey && audioBack.mediaKey.length);

  // 5. Decode penuh: penerima harus melihat stiker + audio.
  const back = proto.Message.decode(wire);
  console.log('penerima lihat stickerMessage:', !!back.stickerMessage, '| audioMessage:', !!(back.stickerMessage && back.stickerMessage.audioMessage));

  if (!audioBytes || !back.stickerMessage?.audioMessage) { console.log('GAGAL'); process.exit(1); }
  console.log('\nLULUS: jalur kirim utuh sampai wire');
})().catch((e) => { console.error('GAGAL:', e.message); console.error(e.stack.split('\n').slice(0, 5).join('\n')); process.exit(1); });
