'use strict';

/**
 * sound-sticker.js — stiker WhatsApp dengan audio.
 *
 * Mekanisme (hasil bedah protobuf + laporan lapangan, bukan tebakan):
 *   Audio tidak hidup di dalam WebP. WhatsApp membawa klip terpisah sebagai
 *   AudioMessage yang DIBENAMKAN di dalam StickerMessage, lalu seluruh
 *   StickerMessage dibungkus dua lapis:
 *
 *   Struktur wire yang dipakai klien WhatsApp (terverifikasi lapangan, 24 Nov 2026):
 *
 *       Message {
 *         field 134 (audioStickerMessage, FutureProofMessage) {
 *           field 1 (message, Message) {
 *             field 26 (stickerMessage, StickerMessage) {
 *               ...field biasa 1..23...
 *               field 24 (varint)      = 0
 *               field 25 (bytes)       = emoji, opsional
 *               field 26 (audioMessage)= AudioMessage ogg/opus
 *             }
 *           }
 *         }
 *       }
 *
 *   Catatan: 134 adalah FutureProofMessage yang hanya punya field 1 = Message.
 *   Jadi ada TIGA lapis: 134 -> 1 (Message) -> 26 (StickerMessage).
 *   Melewatkan lapis Message membuat pesan tidak dikenali penerima.
 *
 *   Masalah: WAProto bawaan Baileys 7.0.0-rc14 berhenti di field 114, jadi
 *   field 134 dibuang saat decode DAN tidak bisa ditulis saat encode. Karena
 *   itu modul ini menambal encoder (lihat soundStickerEncodePatch).
 *
 * Batasan nyata yang sudah terverifikasi di lapangan:
 *   - mimetype WAJIB "audio/ogg; codecs=opus". "audio/ogg" polos -> stiker
 *     tampil tapi diam, tanpa error.
 *   - Batas ukuran audio ~1 MB (bukan batas durasi). 25 dtk aman bila kecil.
 *   - ffmpeg tanpa `-vn -map 0:a:0` bisa menyelipkan stream Theora (cover art)
 *     dan hasilnya diam. Selalu pakai keduanya.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { proto } = require('@whiskeysockets/baileys');
const { Writer } = require('protobufjs/minimal.js');

/** Penulis byte mentah ke Writer protobufjs tanpa header panjang. */
function copyBytes(val, buf, pos) {
  buf.set(val, pos);
}

const run = promisify(execFile);

const os = require('os');
const TMP_ROOT = process.env.STICKER_TMP_DIR || path.join(os.tmpdir(), 'graveyard-whatsapp-bot', 'sound-sticker');
const AUDIO_MAX_BYTES = 900 * 1024;   // di bawah ambang 1 MB yang dilaporkan
const AUDIO_MAX_SECONDS = 20;
const AUDIO_BITRATES = ['48k', '32k', '24k', '16k'];

class SoundStickerError extends Error {}

// ── primitif protobuf ───────────────────────────────────────────────────────

function varint(n) {
  const out = [];
  let v = n;
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
  return Buffer.from(out);
}
const tag = (field, wire) => varint((field << 3) | wire);
const lenField = (field, buf) => Buffer.concat([tag(field, 2), varint(buf.length), buf]);
const varField = (field, v) => Buffer.concat([tag(field, 0), varint(v)]);

// ── tambal encoder ──────────────────────────────────────────────────────────

let patched = false;

/**
 * Bungkus proto.Message.encode supaya pesan yang membawa
 * `stickerMessage.audioMessage` ditulis dengan pembungkus 134.
 *
 * Penanda: keberadaan audioMessage di dalam stickerMessage. Tidak pakai flag
 * khusus karena `encode` juga dipanggil dari dalam untuk `deviceSentMessage`
 * (salinan ke perangkat sendiri), dan flag tidak ikut tersalin.
 *
 * Pesan tanpa audio melewati encoder asli tanpa perubahan apa pun.
 */
function installEncodePatch(logger) {
  if (patched) return;
  const original = proto.Message.encode;

  proto.Message.encode = function encode(message, writer) {
    const sticker = message && message.stickerMessage;
    const audio = sticker && sticker.audioMessage;
    if (!audio) return original.call(this, message, writer);

    const stickerCopy = Object.assign({}, sticker);
    delete stickerCopy.audioMessage;
    delete stickerCopy.premium;      // ditulis manual sebagai field 24

    const stickerBytes = proto.Message.StickerMessage.encode(stickerCopy).finish();
    const audioBytes = proto.Message.AudioMessage.encode(audio).finish();

    // StickerMessage: field biasa, lalu 24 = 0, lalu 26 = AudioMessage.
    const stickerInner = Buffer.concat([
      stickerBytes,
      varField(24, 0),
      lenField(26, audioBytes),
    ]);
    // Message: 26 = StickerMessage.
    const messageBytes = lenField(26, stickerInner);
    // Message: 134 = FutureProofMessage { 1 = Message }.
    const wrapped = lenField(134, lenField(1, messageBytes));

    const rest = {};
    for (const key of Object.keys(message)) {
      if (key === 'stickerMessage') continue;
      rest[key] = message[key];
    }
    const restBytes = Object.keys(rest).length
      ? original.call(this, rest).finish()
      : Buffer.alloc(0);
    const final = Buffer.concat([restBytes, wrapped]);

    // protobufjs memanggil encode dengan Writer saat field bersarang
    // (deviceSentMessage): isinya ditulis mentah, lalu pemanggil menambahkan
    // panjang sendiri lewat ldelim(). Tanpa Writer, protobufjs tetap
    // mengembalikan Writer, bukan objek lain.
    const target = writer || Writer.create();
    if (final.length) {
      target._push(copyBytes, final.length, final);
    }
    return target;
  };

  patched = true;
}

let decodePatched = false;

/** true bila hasil decode sudah punya jenis konten yang dikenali WAProto. */
function hasContentType(message) {
  for (const key of Object.keys(message)) {
    if (key === 'senderKeyDistributionMessage') continue;
    if (key === 'conversation' || key.endsWith('Message')) return true;
  }
  return false;
}

/**
 * Bungkus proto.Message.decode supaya stiker suara yang MASUK tidak terbaca
 * sebagai pesan kosong (WAProto membuang field 134 yang tak dikenal).
 *
 * Hanya bekerja saat hasil decode kosong: pesan normal tidak pernah menyentuh
 * jalur ini, jadi tidak ada biaya untuk lalu lintas biasa.
 */
function installDecodePatch(logger) {
  if (decodePatched) return;
  const original = proto.Message.decode;

  proto.Message.decode = function decode(reader, length) {
    // Reader protobuf memajukan posisinya; simpan titik awal supaya byte
    // mentah bisa diambil setelah decode selesai.
    const startPos = reader && typeof reader.pos === 'number' ? reader.pos : null;
    const sourceBuf = reader && reader.buf ? reader.buf : null;

    const result = original.call(this, reader, length);
    if (!result) return result;
    // Pesan yang punya jenis konten apa pun tidak mungkin stiker suara:
    // WAProto membuang field 134, jadi pesan stiker suara datang TANPA jenis
    // konten. Pemeriksaan ini menjaga biaya decode tetap nol untuk lalu lintas
    // biasa (pesan teks/gambar/video tidak pernah masuk jalur pemindaian).
    if (hasContentType(result)) return result;

    // Tidak ada field yang dikenal. Cari field 134 di byte mentah.
    let raw;
    try {
      if (sourceBuf && startPos !== null) {
        const end = typeof length === 'number' ? startPos + length : reader.pos;
        raw = Buffer.from(sourceBuf.subarray(startPos, end));
      } else if (reader instanceof Uint8Array) {
        raw = Buffer.from(reader);
      } else {
        raw = null;
      }
    } catch (_) { raw = null; }
    if (!raw || raw.length === 0) return result;

    const inner = extractField(raw, 134, 2);
    if (!inner) return result;
    // Struktur lapangan: 134 { 1: Message { 26: StickerMessage { ..., 24, 25, 26 } } }
    const wrappedMsg = extractField(inner, 1, 2);
    if (!wrappedMsg) return result;
    const stickerBytes = extractField(wrappedMsg, 26, 2);
    if (!stickerBytes) return result;

    const audioBytes = extractField(stickerBytes, 26, 2);
    const stickerOnly = stripFields(stickerBytes, [[26, 2], [24, 0], [25, 2]]);
    if (stickerOnly.length === 0) return result;

    try {
      const sticker = proto.Message.StickerMessage.decode(stickerOnly);
      if (audioBytes) {
        sticker.audioMessage = proto.Message.AudioMessage.decode(audioBytes);
      }
      result.stickerMessage = sticker;
      if (logger) logger.debug({ bytes: raw.length }, 'Stiker suara masuk berhasil dibaca');
    } catch (err) {
      if (logger) logger.debug({ err: err.message }, 'Gagal membaca stiker suara masuk');
    }
    return result;
  };

  decodePatched = true;
}

/** Ambil isi satu field bertipe length-delimited (wire 2). */
function extractField(buf, field, wire) {
  const found = walkFields(buf, (f, w, value) => (f === field && w === wire ? value : undefined));
  return found || null;
}

/** Buang satu field dari buffer (semua kemunculannya). */
function stripField(buf, field, wire) {
  return stripFields(buf, [[field, wire]]);
}

/** Buang beberapa field sekaligus dari buffer. */
function stripFields(buf, specs) {
  const keep = [];
  walkFields(buf, (f, w, value, raw) => {
    const drop = specs.some(([sf, sw]) => f === sf && w === sw);
    if (!drop) keep.push(raw);
  });
  return Buffer.concat(keep);
}

/** Telusuri field protobuf satu level; callback menerima (field, wire, isi, byte mentah). */
function walkFields(buf, cb) {
  let i = 0;
  let hit;
  while (i < buf.length) {
    const start = i;
    let shift = 0, n = 0, b;
    do { b = buf[i++]; n += (b & 0x7f) << shift; shift += 7; if (i > buf.length) return hit; } while (b & 0x80);
    const field = n >>> 3, wire = n & 7;
    if (wire === 0) {
      let v = 0; shift = 0;
      do { b = buf[i++]; v += (b & 0x7f) << shift; shift += 7; if (i > buf.length) return hit; } while (b & 0x80);
      const r = cb(field, wire, v, buf.slice(start, i));
      if (r !== undefined) hit = r;
    } else if (wire === 2) {
      let len = 0, s = 0;
      do { b = buf[i++]; len += (b & 0x7f) << s; s += 7; if (i > buf.length) return hit; } while (b & 0x80);
      if (i + len > buf.length) return hit;
      const value = buf.slice(i, i + len);
      i += len;
      const r = cb(field, wire, value, buf.slice(start, i));
      if (r !== undefined) hit = r;
    } else if (wire === 5) { i += 4; }
    else if (wire === 1) { i += 8; }
    else { return hit; }
  }
  return hit;
}

// ── audio ───────────────────────────────────────────────────────────────────

/**
 * Ubah media apa pun menjadi Opus dalam Ogg, mono, di bawah batas ukuran.
 * `-vn -map 0:a:0` wajib: tanpa itu ffmpeg bisa menyelipkan cover art Theora
 * dan WhatsApp memutar hasilnya tanpa suara.
 */
async function toOpusOgg(inputPath, outDir, { start = 0, seconds = AUDIO_MAX_SECONDS, pad = false } = {}) {
  const wanted = Math.max(1, Math.min(seconds, AUDIO_MAX_SECONDS));
  const base = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-ss', String(Math.max(0, start)),
    '-t', String(wanted),
    '-i', inputPath,
    '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '48000',
  ];
  // `pad` hanya untuk stiker BERGERAK: animasi 10 dtk dengan suara 8 dtk harus
  // diisi hening sampai 10 dtk. Stiker diam tidak butuh itu — audio lebih
  // panjang dari sumbernya hanya menambah kesunyian tanpa gambar.
  if (pad) base.push('-af', 'apad', '-t', String(wanted));
  base.push('-c:a', 'libopus', '-application', 'audio', '-vbr', 'on');

  let lastBytes = 0;
  for (const bitrate of AUDIO_BITRATES) {
    const outPath = path.join(outDir, `audio-${bitrate}.ogg`);
    await run('ffmpeg', [...base, '-b:a', bitrate, outPath], {
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (!fs.existsSync(outPath)) continue;
    const buf = fs.readFileSync(outPath);
    lastBytes = buf.length;
    if (buf.length <= AUDIO_MAX_BYTES) {
      return { buffer: buf, bytes: buf.length, bitrate, path: outPath };
    }
  }
  throw new SoundStickerError(
    `audio tetap ${Math.round(lastBytes / 1024)} KB setelah dikompres (batas 900 KB)`,
  );
}

/** Durasi media dalam detik, atau null bila ffprobe gagal. */
async function probeDuration(inputPath) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', inputPath,
    ], { timeout: 20000 });
    const value = parseFloat(String(stdout).trim());
    return Number.isFinite(value) ? value : null;
  } catch (_) {
    return null;
  }
}

/** true bila media punya sedikitnya satu stream audio. */
async function hasAudioStream(inputPath) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=codec_type',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ], { timeout: 20000 });
    return String(stdout).trim().length > 0;
  } catch (_) {
    return false;
  }
}

// ── API utama ───────────────────────────────────────────────────────────────

/**
 * Siapkan AudioMessage untuk dibenamkan ke stiker.
 * @param {Buffer} audioBuffer  media sumber (video, audio, VN)
 * @param {{start?: number, seconds?: number, logger?: object}} opts
 * @returns {Promise<{audio: object, bytes: number}>} potongan AudioMessage mentah
 */
async function buildAudioMessage(audioBuffer, { start = 0, seconds = AUDIO_MAX_SECONDS, logger } = {}) {
  if (!audioBuffer || !audioBuffer.length) {
    throw new SoundStickerError('sumber audio kosong');
  }
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'snd-'));
  const inPath = path.join(dir, 'in.media');
  try {
    fs.writeFileSync(inPath, audioBuffer);
    const { buffer } = await toOpusOgg(inPath, dir, { start, seconds });
    // AudioMessage lengkap butuh upload; di sini hanya payload yang nanti
    // dilengkapi uploader. Yang dikembalikan: buffer Opus siap unggah.
    if (logger) logger.debug({ bytes: buffer.length }, 'Audio stiker siap (opus/ogg)');
    return { buffer, mimetype: 'audio/ogg; codecs=opus', bytes: buffer.length };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* biarkan */ }
  }
}

module.exports = {
  installEncodePatch,
  installDecodePatch,
  buildAudioMessage,
  probeDuration,
  hasAudioStream,
  toOpusOgg,
  SoundStickerError,
  AUDIO_MAX_BYTES,
  AUDIO_MAX_SECONDS,
};
