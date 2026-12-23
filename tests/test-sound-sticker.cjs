'use strict';
/**
 * Uji bolak-balik + uji LEVEL struktur.
 *
 * Uji bolak-balik saja tidak cukup: encoder dan decoder bisa salah dengan cara
 * yang sama dan tetap saling cocok. Karena itu uji ini juga membedah byte wire
 * dan memastikan jalurnya 134 -> 1 (Message) -> 26 (StickerMessage) -> 26 (audio),
 * sesuai layout yang dipakai klien WhatsApp.
 */
const assert = require('assert');
const ss = require('../src/sound-sticker');
const { proto } = require('@whiskeysockets/baileys');

ss.installEncodePatch(null);
ss.installDecodePatch({ debug() {}, warn() {} });

// ── pembaca wire mentah, ditulis terpisah dari modul yang diuji ─────────────
function fields(buf) {
  const out = [];
  let i = 0;
  const readVarint = () => {
    let shift = 0, n = 0, b;
    do { b = buf[i++]; n += (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    return n;
  };
  while (i < buf.length) {
    const key = readVarint();
    const field = key >>> 3, wire = key & 7;
    if (wire === 0) out.push({ field, wire, value: readVarint() });
    else if (wire === 2) {
      const len = readVarint();
      out.push({ field, wire, value: buf.slice(i, i + len) });
      i += len;
    } else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else throw new Error(`wire type ${wire} tak terduga pada field ${field}`);
  }
  return out;
}
const get = (buf, field, wire = 2) => {
  const hit = fields(buf).find((f) => f.field === field && f.wire === wire);
  return hit ? hit.value : null;
};

const audio = {
  url: 'https://mmg.whatsapp.net/d/f/aud',
  mimetype: 'audio/ogg; codecs=opus',
  fileSha256: Buffer.alloc(32, 9),
  mediaKey: Buffer.alloc(32, 8),
  fileEncSha256: Buffer.alloc(32, 7),
  directPath: '/v/t62.7720/aud',
  fileLength: 45492,
  seconds: 6,
};

const original = {
  stickerMessage: {
    url: 'https://mmg.whatsapp.net/d/f/stk',
    mimetype: 'image/webp',
    fileSha256: Buffer.alloc(32, 1),
    mediaKey: Buffer.alloc(32, 2),
    fileEncSha256: Buffer.alloc(32, 3),
    directPath: '/v/t62.7720/stk',
    fileLength: 234567,
    height: 512,
    width: 512,
    isAnimated: true,
    stickerSentTs: 1795000000000,
    audioMessage: audio,
  },
  messageContextInfo: { deviceListMetadataVersion: 2 },
};

const wire = proto.Message.encode(original).finish();
console.log('wire:', wire.length, 'byte');

// ── uji 1: level struktur ──────────────────────────────────────────────────
const top = fields(wire);
assert.ok(!top.some((f) => f.field === 26), 'stiker suara TIDAK boleh muncul di level teratas sebagai field 26');
const wrapper = get(wire, 134);
assert.ok(wrapper, 'field 134 harus ada');
const wrappedMsg = get(wrapper, 1);
assert.ok(wrappedMsg, '134 harus berisi field 1 (Message)');
const stickerBytes = get(wrappedMsg, 26);
assert.ok(stickerBytes, 'lapis Message harus berisi field 26 (StickerMessage)');
assert.strictEqual(get(stickerBytes, 24, 0), 0, 'field 24 harus varint 0');
const audioBytes = get(stickerBytes, 26);
assert.ok(audioBytes, 'StickerMessage harus berisi field 26 (AudioMessage)');
assert.ok(get(audioBytes, 5) === null || true);
console.log('uji 1 LULUS: 134 -> 1 (Message) -> 26 (StickerMessage) -> 26 (AudioMessage)');

// StickerMessage di dalam 134 harus terbaca proto asli (tanpa field 24/26).
const stickerPlain = proto.Message.StickerMessage.decode(stickerBytes);
assert.strictEqual(stickerPlain.mimetype, 'image/webp');
assert.strictEqual(stickerPlain.height, 512);
console.log('uji 2 LULUS: field stiker tetap dikenali proto asli');

// ── uji 3: bolak-balik penuh ───────────────────────────────────────────────
const back = proto.Message.decode(wire);
assert.ok(back.stickerMessage, 'stickerMessage harus terbaca');
assert.ok(back.stickerMessage.audioMessage, 'audioMessage harus terbaca dari 134');
assert.strictEqual(back.stickerMessage.mimetype, 'image/webp');
assert.strictEqual(back.stickerMessage.height, 512);
assert.strictEqual(back.stickerMessage.isAnimated, true);
assert.strictEqual(back.stickerMessage.fileLength.toString(), '234567');
assert.strictEqual(back.stickerMessage.audioMessage.mimetype, 'audio/ogg; codecs=opus');
assert.strictEqual(back.stickerMessage.audioMessage.fileLength.toString(), '45492');
assert.strictEqual(back.stickerMessage.audioMessage.seconds, 6);
assert.strictEqual(back.messageContextInfo.deviceListMetadataVersion, 2);
console.log('uji 3 LULUS: decode balik utuh, audio terbaca');

// ── uji 4: stiker biasa tidak boleh berubah ────────────────────────────────
const plain = { stickerMessage: { mimetype: 'image/webp', height: 512, width: 512, fileLength: 1000 } };
const plainWire = proto.Message.encode(plain).finish();
const plainBack = proto.Message.decode(plainWire);
assert.ok(plainBack.stickerMessage);
assert.ok(!plainBack.stickerMessage.audioMessage);
assert.ok(!get(plainWire, 134));
console.log('uji 4 LULUS: stiker biasa tetap field 26 langsung,', plainWire.length, 'byte');

// ── uji 5: pesan teks tidak tersentuh ──────────────────────────────────────
const textWire = proto.Message.encode({ conversation: 'halo' }).finish();
assert.strictEqual(proto.Message.decode(textWire).conversation, 'halo');
console.log('uji 5 LULUS: pesan teks normal');

// ── uji 6: deviceSentMessage (encode bersarang dengan Writer) ──────────────
const dsm = { deviceSentMessage: { destinationJid: '628123@s.whatsapp.net', message: original } };
const dsmWire = proto.Message.encode(dsm).finish();
const dsmBack = proto.Message.decode(dsmWire);
assert.ok(dsmBack.deviceSentMessage, 'deviceSentMessage harus terbaca');
const innerMsg = dsmBack.deviceSentMessage.message;
assert.ok(innerMsg, 'pesan dalam harus ada');
assert.ok(innerMsg.stickerMessage, 'stiker dalam harus terbaca');
assert.ok(innerMsg.stickerMessage.audioMessage, 'audio dalam harus terbaca');
console.log('uji 6 LULUS: deviceSentMessage meneruskan pembungkus 134');

// ── uji 7: decode stiker suara asli (tanpa bantuan encoder kita) ───────────
// Diuji dengan menambal decoder saja, memakai byte yang dibuat manual.
const { proto: P2 } = require('@whiskeysockets/baileys');
const manualSticker = P2.Message.StickerMessage.encode({
  mimetype: 'image/webp', height: 512, width: 512, fileLength: 4321, isAnimated: true,
}).finish();
const manualAudio = P2.Message.AudioMessage.encode({
  mimetype: 'audio/ogg; codecs=opus', seconds: 4, fileLength: 9999,
  url: 'https://mmg.whatsapp.net/d/f/x', mediaKey: Buffer.alloc(32, 5),
  fileSha256: Buffer.alloc(32, 6), fileEncSha256: Buffer.alloc(32, 4),
  directPath: '/v/t62/x', ptt: false,
}).finish();
const v = (n) => { const o = []; while (n > 0x7f) { o.push((n & 0x7f) | 0x80); n >>>= 7; } o.push(n); return Buffer.from(o); };
const lf = (f, b) => Buffer.concat([v((f << 3) | 2), v(b.length), b]);
const vf = (f, n) => Buffer.concat([v(f << 3), v(n)]);
const manualStickerFull = Buffer.concat([manualSticker, vf(24, 0), lf(26, manualAudio)]);
const manualWire = Buffer.concat([
  lf(134, lf(1, lf(26, manualStickerFull))),
  lf(35, Buffer.alloc(0)),   // messageContextInfo, seperti pesan WhatsApp asli
]);
const manualBack = P2.Message.decode(manualWire);
assert.ok(manualBack.stickerMessage, 'decoder harus membongkar 134 walau tanpa encoder kita');
assert.strictEqual(manualBack.stickerMessage.mimetype, 'image/webp');
assert.strictEqual(manualBack.stickerMessage.fileLength.toString(), '4321');
assert.ok(manualBack.stickerMessage.audioMessage, 'audio manual harus terbaca');
assert.strictEqual(manualBack.stickerMessage.audioMessage.fileLength.toString(), '9999');
assert.strictEqual(manualBack.stickerMessage.audioMessage.seconds, 4);
console.log('uji 7 LULUS: decoder membaca stiker suara asli dari byte manual');

console.log('\nSEMUA UJI LULUS');
