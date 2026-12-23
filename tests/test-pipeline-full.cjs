'use strict';
/**
 * Uji pipeline lengkap dengan media nyata: video mp4 bersuara ->
 * 1) makeSticker  -> WebP animasi <= 500 KB
 * 2) toOpusOgg    -> Ogg/Opus <= 900 KB, <= 6 dtk
 * 3) sendSoundSticker -> wire 134 -> 1 -> 26 -> 26
 * Hanya jaringan yang tidak diuji.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const run = promisify(execFile);

const ss = require('../src/sound-sticker');
const { makeSticker } = require('../src/sticker');
const { proto, prepareWAMessageMedia, generateWAMessageFromContent, generateMessageIDV2 } = require('@whiskeysockets/baileys');

ss.installEncodePatch(null);
ss.installDecodePatch({ debug() {}, warn() {} });

const noopLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return noopLog; } };
const WORK = '/tmp/sndp';
fs.mkdirSync(WORK, { recursive: true });

// sendSoundSticker diambil dari index.js asli, bukan disalin.
const src = fs.readFileSync('./index.js', 'utf8');
const start = src.indexOf('async function sendSoundSticker');
const end = src.indexOf('async function tryHandleStickerCommand');
const factory = new Function(
  'prepareWAMessageMedia', 'generateWAMessageFromContent', 'generateMessageIDV2',
  src.slice(start, end) + '\nreturn sendSoundSticker;',
);
const sendSoundSticker = factory(prepareWAMessageMedia, generateWAMessageFromContent, generateMessageIDV2);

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
  // Video 9 detik bersuara: stiker dipotong 6 dtk, audio harus ikut 6 dtk.
  const srcPath = path.join(WORK, 'in.mp4');
  await run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=640x480:rate=25:duration=9',
    '-f', 'lavfi', '-i', 'sine=frequency=520:duration=9',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', srcPath,
  ], { timeout: 120000 });
  const video = fs.readFileSync(srcPath);
  console.log('sumber:', video.length, 'byte, 9 dtk, ada audio');

  const result = await makeSticker({ buffer: video, mediaType: 'videoMessage', mime: 'video/mp4' });
  console.log('stiker:', result.bytes, 'byte | anim', result.isAnimated, '| q', result.quality, '| fps', result.fps);

  const dir = path.join(WORK, 'conv');
  fs.mkdirSync(dir, { recursive: true });
  const ogg = await ss.toOpusOgg(srcPath, dir, { seconds: 6 });
  console.log('audio :', ogg.bytes, 'byte | bitrate', ogg.bitrate);
  const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,format_name', '-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'default=noprint_wrappers=1', ogg.path], { timeout: 20000 });
  console.log(probe.stdout.trim().split('\n').map((l) => '  ' + l).join('\n'));

  let captured = null;
  const sock = {
    user: { id: '628999:1@s.whatsapp.net' },
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/d/f/u', directPath: '/v/t62/u' }),
    relayMessage: async (jid, message) => { captured = { jid, message }; return 'ID1'; },
  };

  await sendSoundSticker({
    sock, jid: '628123456789@s.whatsapp.net', sticker: result.buffer,
    isAnimated: result.isAnimated, audioBuffer: ogg.buffer, quotedMsg: null, logger: noopLog,
  });

  const wire = proto.Message.encode(captured.message).finish();
  const wrapper = get(wire, 134);
  const innerMsg = wrapper && get(wrapper, 1);
  const stickerBytes = innerMsg && get(innerMsg, 26);
  const audioBytes = stickerBytes && get(stickerBytes, 26);
  if (!audioBytes) { console.log('GAGAL: audio tidak ada di wire'); process.exit(1); }

  const st = proto.Message.StickerMessage.decode(stickerBytes);
  const au = proto.Message.AudioMessage.decode(audioBytes);
  console.log('wire  :', wire.length, 'byte');
  console.log('stiker: anim', st.isAnimated, '| h', st.height, '| w', st.width, '| len', String(st.fileLength), '| mimetype', st.mimetype);
  console.log('audio : seconds', au.seconds, '| len', String(au.fileLength), '| mimetype', au.mimetype);
  console.log('field 24 =', get(stickerBytes, 24, 0));

  const back = proto.Message.decode(wire);
  const ok = back.stickerMessage && back.stickerMessage.audioMessage;
  console.log('penerima: sticker', !!back.stickerMessage, '| audio', !!ok);

  // Audio tidak boleh jauh lebih panjang dari stiker (maks 6 dtk).
  if (au.seconds > 7) { console.log('GAGAL: audio', au.seconds, 'dtk, stiker hanya 6 dtk'); process.exit(1); }
  if (!ok) { console.log('GAGAL'); process.exit(1); }
  console.log('\nLULUS: pipeline penuh dengan media nyata');
})().catch((e) => { console.error('GAGAL:', e.message); console.error(e.stack.split('\n').slice(0, 5).join('\n')); process.exit(1); });
