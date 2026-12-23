'use strict';
/**
 * Uji stiker DIAM + audio (pola "kirim foto sambil balas voice note").
 */
const fs = require('fs');
const path = require('path');
const ss = require('../src/sound-sticker');
const { makeSticker } = require('../src/sticker');
const { proto, prepareWAMessageMedia, generateWAMessageFromContent, generateMessageIDV2 } = require('@whiskeysockets/baileys');

ss.installEncodePatch(null);
ss.installDecodePatch({ debug() {}, warn() {} });
const noopLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return noopLog; } };

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const factory = new Function('prepareWAMessageMedia', 'generateWAMessageFromContent', 'generateMessageIDV2',
  src.slice(src.indexOf('async function sendSoundSticker'), src.indexOf('async function tryHandleStickerCommand')) + '\nreturn sendSoundSticker;');
const sendSoundSticker = factory(prepareWAMessageMedia, generateWAMessageFromContent, generateMessageIDV2);

function get(buf, f, w = 2) {
  let i = 0;
  const rv = () => { let s = 0, n = 0, b; do { b = buf[i++]; n += (b & 0x7f) << s; s += 7; } while (b & 0x80); return n; };
  while (i < buf.length) {
    const k = rv(); const field = k >>> 3, wire = k & 7;
    if (wire === 0) { const v = rv(); if (field === f && wire === w) return v; }
    else if (wire === 2) { const len = rv(); const v = buf.slice(i, i + len); i += len; if (field === f && wire === w) return v; }
    else if (wire === 5) i += 4; else if (wire === 1) i += 8; else break;
  }
  return null;
}

(async () => {
  for (const f of ['/tmp/sndp/foto.png', '/tmp/sndp/vn.ogg']) {
    if (!fs.existsSync(f)) { console.log('SKIP: fixture tidak ada — ' + f); process.exit(0); }
  }
  const png = fs.readFileSync('/tmp/sndp/foto.png');
  const ogg = fs.readFileSync('/tmp/sndp/vn.ogg');
  console.log('foto:', png.length, 'byte | vn:', ogg.length, 'byte');

  const result = await makeSticker({ buffer: png, mediaType: 'imageMessage', mime: 'image/png' });
  console.log('stiker diam:', result.bytes, 'byte | anim', result.isAnimated);

  let captured = null;
  const sock = {
    user: { id: '628999:1@s.whatsapp.net' },
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/d/f/u', directPath: '/v/t62/u' }),
    relayMessage: async (jid, message) => { captured = message; return 'ID2'; },
  };

  await sendSoundSticker({
    sock, jid: '628123456789@s.whatsapp.net', sticker: result.buffer,
    isAnimated: result.isAnimated, audioBuffer: ogg, quotedMsg: null, logger: noopLog,
  });

  const wire = proto.Message.encode(captured).finish();
  const wrapper = get(wire, 134);
  const innerMsg = get(wrapper, 1);
  const stickerBytes = get(innerMsg, 26);
  const audioBytes = get(stickerBytes, 26);
  console.log('wire:', wire.length, '| 134:', !!wrapper, '| audio:', !!audioBytes);
  if (!audioBytes) { console.log('GAGAL'); process.exit(1); }

  const st = proto.Message.StickerMessage.decode(stickerBytes);
  const au = proto.Message.AudioMessage.decode(audioBytes);
  console.log('stiker: anim', st.isAnimated, '| mimetype', st.mimetype, '| len', String(st.fileLength));
  console.log('audio : seconds', au.seconds, '| mimetype', au.mimetype, '| len', String(au.fileLength));

  const back = proto.Message.decode(wire);
  console.log('penerima: sticker', !!back.stickerMessage, '| audio', !!(back.stickerMessage && back.stickerMessage.audioMessage));
  console.log('\nLULUS: stiker diam + audio');
})().catch((e) => { console.error('GAGAL:', e.message); process.exit(1); });
