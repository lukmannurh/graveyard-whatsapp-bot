'use strict';
/**
 * Uji sendSoundSticker dengan sock palsu: memastikan relayMessage menerima
 * pesan yang membawa 134 -> 1 -> 26 (stiker) -> 26 (audio).
 */
const fs = require('fs');
const ss = require('../src/sound-sticker');
const { proto } = require('@whiskeysockets/baileys');

ss.installEncodePatch(null);
ss.installDecodePatch({ debug() {}, warn() {} });

const noopLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return noopLog; } };

// Ambil fungsi dari index.js tanpa menjalankan seluruh bot: salin logikanya
// di sini akan menguji salinan, bukan aslinya. Jadi kita potong sumbernya.
const src = fs.readFileSync('./index.js', 'utf8');
const start = src.indexOf('async function sendSoundSticker');
const end = src.indexOf('async function tryHandleStickerCommand');
if (start < 0 || end < 0) { console.log('GAGAL: fungsi tidak ditemukan'); process.exit(1); }
const body = src.slice(start, end);

const factory = new Function(
  'prepareWAMessageMedia', 'generateWAMessageFromContent', 'generateMessageIDV2', 'logger',
  body + '\nreturn sendSoundSticker;',
);

(async () => {
  const { prepareWAMessageMedia, generateWAMessageFromContent, generateMessageIDV2 } = require('@whiskeysockets/baileys');

  let captured = null;
  const sock = {
    user: { id: '628999:1@s.whatsapp.net' },
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/d/f/u', directPath: '/v/t62/u' }),
    relayMessage: async (jid, message, opts) => {
      captured = { jid, message, opts };
      return 'MSGID123';
    },
  };

  const sendSoundSticker = factory(prepareWAMessageMedia, generateWAMessageFromContent, generateMessageIDV2, noopLog);

  for (const f of ['/tmp/sndt/anim.webp', '/tmp/sndt/out.ogg']) {
    if (!fs.existsSync(f)) { console.log('SKIP: fixture tidak ada — ' + f); return; }
  }

  const sticker = fs.readFileSync('/tmp/sndt/anim.webp');
  const ogg = fs.readFileSync('/tmp/sndt/out.ogg');

  const keyId = await sendSoundSticker({
    sock,
    jid: '628123456789@s.whatsapp.net',
    sticker,
    isAnimated: true,
    audioBuffer: ogg,
    quotedMsg: null,
    logger: noopLog,
  });

  console.log('relayMessage dipanggil, id:', keyId);
  if (!captured) { console.log('GAGAL: relayMessage tidak dipanggil'); process.exit(1); }
  console.log('jid:', captured.jid);
  console.log('message keys:', Object.keys(captured.message).join(','));

  const wire = proto.Message.encode(captured.message).finish();
  console.log('wire:', wire.length, 'byte');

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

  const top = fields(wire).map((f) => f.field);
  console.log('field level atas:', top.join(','));
  if (top.includes(26)) { console.log('GAGAL: stiker bocor ke level atas'); process.exit(1); }

  const wrapper = get(wire, 134);
  const innerMsg = wrapper && get(wrapper, 1);
  const stickerBytes = innerMsg && get(innerMsg, 26);
  const audioBytes = stickerBytes && get(stickerBytes, 26);
  console.log('134 ada:', !!wrapper, '| 1 ada:', !!innerMsg, '| 26 stiker:', !!stickerBytes, '| 26 audio:', !!audioBytes);
  if (!audioBytes) { console.log('GAGAL: audio tidak ada'); process.exit(1); }

  const st = proto.Message.StickerMessage.decode(stickerBytes);
  const au = proto.Message.AudioMessage.decode(audioBytes);
  console.log('stiker: mimetype', st.mimetype, '| h', st.height, '| w', st.width, '| anim', st.isAnimated, '| len', String(st.fileLength));
  console.log('audio : mimetype', au.mimetype, '| seconds', au.seconds, '| len', String(au.fileLength));

  const back = proto.Message.decode(wire);
  console.log('penerima: sticker', !!back.stickerMessage, '| audio', !!(back.stickerMessage && back.stickerMessage.audioMessage));

  console.log('\nLULUS: sendSoundSticker menghasilkan pesan yang benar');
})().catch((e) => { console.error('GAGAL:', e.message); console.error(e.stack.split('\n').slice(0, 4).join('\n')); process.exit(1); });
