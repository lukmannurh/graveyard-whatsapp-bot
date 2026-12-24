'use strict';

/**
 * Konversi media menjadi stiker WhatsApp.
 *
 * Batas resmi WhatsApp (Cloud API docs + FAQ):
 *   - statis : 512x512, maks 100 KB, WebP
 *   - animasi: 512x512, maks 500 KB, WebP animasi
 * Engine:
 *   - gambar -> sharp (libwebp bawaan, sama dengan yang dipakai Baileys)
 *   - video  -> ffmpeg libwebp_anim (ffmpeg 6.1.1, paket Ubuntu noble)
 * Keduanya menurunkan kualitas bertahap sampai masuk batas ukuran.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const sharp = require('sharp');

const run = promisify(execFile);

const SIZE = 512;
const MAX_STATIC = 100 * 1024;
const MAX_ANIM = 500 * 1024;
const MAX_SECONDS = 10;
const MAX_INPUT_BYTES = 48 * 1024 * 1024;
const TMP_ROOT = process.env.STICKER_TMP_DIR || path.join(os.tmpdir(), 'graveyard-whatsapp-bot', 'sticker');
const STATIC_QUALITIES = [88, 80, 72, 64, 56, 48, 40, 32, 24, 16];
const VIDEO_ATTEMPTS = [
  { quality: 70, fps: 15 },
  { quality: 55, fps: 15 },
  { quality: 45, fps: 12 },
  { quality: 35, fps: 12 },
  { quality: 25, fps: 10 },
];

/** Error yang aman ditampilkan ke pengguna (tanpa detail internal). */
class StickerError extends Error {}

function ensureInput(buffer) {
  if (!buffer || !buffer.length) throw new StickerError('media kosong, tidak ada yang bisa dijadikan stiker');
  if (buffer.length > MAX_INPUT_BYTES) {
    throw new StickerError(`media terlalu besar (${Math.round(buffer.length / 1048576)} MB, maks 48 MB)`);
  }
}

function isGif(buffer) {
  return buffer.length > 6 && buffer.slice(0, 4).toString('ascii') === 'GIF8';
}

/** Durasi video sumber dalam detik. */
async function probeVideoDuration(inPath) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'format=duration', '-of', 'csv=p=0', inPath,
    ], { timeout: 20000 });
    const d = parseFloat(String(stdout).trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch (_) {
    return null;
  }
}

/** Ukuran video sumber (width, height). */
async function probeVideoSize(inPath) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', inPath,
    ], { timeout: 20000 });
    const [w, h] = String(stdout).trim().split('x').map(Number);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  } catch (_) {
    return null;
  }
}

/**
 * Titik fokus isi video, dalam koordinat ternormalisasi 0..1.
 *
 * Masalah nyata: potong tengah buta memotong subjek yang berada di tepi bingkai.
 *
 * Cara: turunkan video ke 64x64 grayscale, rata-ratakan beberapa frame, lalu
 * hitung kepadatan DETAIL (selisih dengan tetangga kanan dan bawah). Subjek
 * yang bertekstur menang atas latar yang rata atau blur. Jendela 1:1 dengan
 * total detail terbesar dipilih.
 *
 * Batasan (jujur, jangan dilebih-lebihkan): ini BUKAN deteksi wajah atau
 * deteksi objek. Mesin ini tidak punya OpenCV, numpy, maupun model vision.
 * Metrik detail gagal bila latar sama-sama bertekstur dengan subjek. Karena
 * itu ada syarat menang: bila detail jendela terbaik tidak lebih tinggi 10%
 * dari jendela tengah, pakai potong tengah. Jadi hasil tidak pernah lebih
 * buruk dari potong tengah.
 *
 * @returns {Promise<{x:number,y:number}>} fokus ternormalisasi
 */
async function computeFocus(inPath, width, height) {
  const N = 64;
  const centre = { x: 0.5, y: 0.5 };
  try {
    const { stdout } = await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-t', '4', '-i', inPath,
      '-vf', `fps=2,scale=${N}:${N},format=gray`,
      '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ], { timeout: 40000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' });
    const raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    const frameLen = N * N;
    const frames = Math.floor(raw.length / frameLen);
    if (!frames) return centre;

    // Rata-ratakan frame sampel: subjek statis bertahan, gerakan hilang.
    const acc = new Float64Array(frameLen);
    for (let f = 0; f < frames; f += 1) {
      const base = f * frameLen;
      for (let i = 0; i < frameLen; i += 1) acc[i] += raw[base + i];
    }
    for (let i = 0; i < frameLen; i += 1) acc[i] /= frames;

    // Peta detail: selisih dengan tetangga kanan dan bawah.
    const detail = new Float64Array(frameLen);
    for (let y = 0; y < N; y += 1) {
      for (let x = 0; x < N; x += 1) {
        const v = acc[y * N + x];
        const dx = x + 1 < N ? Math.abs(v - acc[y * N + x + 1]) : 0;
        const dy = y + 1 < N ? Math.abs(v - acc[(y + 1) * N + x]) : 0;
        detail[y * N + x] = dx + dy;
      }
    }

    // Blur peta detail supaya objek besar menang atas tekstur titik kecil.
    const blur = (src) => {
      const out = new Float64Array(frameLen);
      for (let y = 0; y < N; y += 1) {
        for (let x = 0; x < N; x += 1) {
          let sum = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
              const yy = y + dy;
              const xx = x + dx;
              if (yy < 0 || yy >= N || xx < 0 || xx >= N) continue;
              sum += src[yy * N + xx];
              cnt += 1;
            }
          }
          out[y * N + x] = sum / cnt;
        }
      }
      return out;
    };
    const smooth = blur(blur(detail));

    // Jendela crop BUKAN kotak di grid: frame di-scale ke N x N (gepeng), lalu
    // yang terlihat hanya sebagian. Untuk portrait 720x1280, sisi lebar tampil
    // PENUH (64 kolom) dan tinggi hanya 0,5625 bagian (36 baris). Dulu kode
    // memakai satu angka kotak (36 x 36) untuk kedua sumbu, sehingga sumbu yang
    // sebenarnya penuh ikut dipersempit dan fokus bergeser ke arah salah.
    const shortSide = Math.min(width, height);
    const longSide = Math.max(width, height);
    const winLong = N;
    const winShort = Math.max(2, Math.round((shortSide / longSide) * N));
    const isPortrait = height >= width;
    const winX = isPortrait ? N : winShort;   // portrait: lebar penuh
    const winY = isPortrait ? winShort : N;   // landscape: tinggi penuh
    const limitX = N - winX;
    const limitY = N - winY;
    const boxSum = (x0, y0) => {
      let sum = 0;
      for (let y = y0; y < y0 + winY; y += 1) {
        for (let x = x0; x < x0 + winX; x += 1) sum += smooth[y * N + x];
      }
      return sum;
    };

    let best = -Infinity;
    let bx = 0;
    let by = 0;
    // Sumbu yang tampil penuh tidak perlu dicari: offsetnya selalu 0.
    for (let y = 0; y <= limitY; y += 1) {
      for (let x = 0; x <= limitX; x += 1) {
        const sum = boxSum(x, y);
        if (sum > best) { best = sum; bx = x; by = y; }
      }
    }

    // Syarat menang: harus jelas lebih padat detail daripada jendela tengah.
    // Tanpa syarat ini, noise bisa menggeser crop ke sudut tanpa manfaat.
    const midSum = boxSum(Math.round(limitX / 2), Math.round(limitY / 2));
    if (midSum > 0 && best < midSum * 1.1) return centre;

    // Normalisasi memakai limit sumbu yang benar, bukan limit kotak.
    if (isPortrait) return { x: 0.5, y: limitY ? by / limitY : 0.5 };
    return { x: limitX ? bx / limitX : 0.5, y: 0.5 };
  } catch (_) {
    return centre;
  }
}

async function isAnimatedWebp(filePath) {
  try {
    const meta = await sharp(filePath).metadata();
    if ((meta.pages || 1) > 1) return true;
  } catch (_) { /* lanjut ke cek byte */ }
  try {
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    // Chunk 'ANIM' menandakan WebP animasi walau sharp melaporkan 1 halaman.
    return head.slice(0, n).includes(Buffer.from('ANIM', 'ascii'));
  } catch (_) {
    return false;
  }
}

/**
 * Gambar (jpg/png/webp/gif statis) -> stiker WebP 512x512 < 100 KB.
 * Default crop: isi penuh kotak 1:1 tanpa bingkai transparan.
 */
async function imageToSticker(input, { fit = 'crop' } = {}) {
  ensureInput(input);
  let lastBytes = 0;
  // Mode crop: 'cover' menutup seluruh kanvas; position 'attention' memilih
  // area paling ramai (bukan selalu tengah), jadi wajah/objek utama tidak
  // terpotong. Mode contain tetap tersedia untuk yang minta bingkai penuh.
  const cropOptions = {
    fit: 'cover',
    position: sharp.strategy.attention,
    withoutEnlargement: false,
  };
  const containOptions = {
    fit: 'contain',
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  };
  for (const quality of STATIC_QUALITIES) {
    let buffer;
    try {
      buffer = await sharp(input, { animated: false })
        .rotate()
        .resize(SIZE, SIZE, fit === 'crop' ? cropOptions : containOptions)
        .webp({ quality, alphaQuality: 90, effort: 5 })
        .toBuffer();
    } catch (_) {
      // Strategy attention bisa gagal pada gambar sangat kecil: ulangi tengah.
      buffer = await sharp(input, { animated: false })
        .rotate()
        .resize(SIZE, SIZE, fit === 'crop' ? { fit: 'cover', position: 'centre' } : containOptions)
        .webp({ quality, alphaQuality: 90, effort: 5 })
        .toBuffer();
    }
    lastBytes = buffer.length;
    if (buffer.length <= MAX_STATIC) {
      return { buffer, isAnimated: false, bytes: buffer.length, quality, fit };
    }
  }
  throw new StickerError(`gambar tetap ${Math.round(lastBytes / 1024)} KB setelah dikompres (batas 100 KB)`);
}

/**
 * Video/GIF -> stiker WebP animasi 512x512 < 500 KB.
 *
 * Batas resmi WhatsApp: 10 detik total, 500 KB, 512x512.
 * https://faq.whatsapp.com/1056840314992666
 *
 * Aturan durasi: durasi TIDAK PERNAH dipotong untuk menghemat ukuran.
 * - Sumber > 10 detik  -> dipaksa tepat 10 detik (batas maksimal).
 * - Sumber <= 10 detik -> dipakai utuh, tidak dipotong.
 * Kalau ukuran masih lewat, yang diturunkan adalah kualitas dan fps, sampai
 * batas 500 KB tercapai. Durasi tetap. Pengguna minta stiker yang jadi, bukan
 * pesan galat.
 */
const MAX_DURATION = 10;

/** Tangga kompresi: kualitas dan fps turun bertahap, durasi tetap. */
const COMPRESS_LADDER = [
  { quality: 70, fps: 15 },
  { quality: 55, fps: 15 },
  { quality: 45, fps: 12 },
  { quality: 35, fps: 12 },
  { quality: 25, fps: 10 },
  { quality: 18, fps: 8 },
  { quality: 12, fps: 8 },
  { quality: 8, fps: 6 },
  { quality: 5, fps: 5 },
  { quality: 2, fps: 4 },
  { quality: 0, fps: 3 },
  { quality: 0, fps: 2 },
];

async function videoToSticker(input, { fit = 'crop' } = {}) {
  ensureInput(input);
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'stk-'));
  const inPath = path.join(dir, 'in.media');
  const outPath = path.join(dir, 'out.webp');
  try {
    fs.writeFileSync(inPath, input);
    // Titik fokus isi video: crop mengikuti subjek, bukan tengah buta.
    const size = await probeVideoSize(inPath);
    const focus = size ? await computeFocus(inPath, size.width, size.height) : { x: 0.5, y: 0.5 };
    // Setelah scale=increase: sisi PENDEK menjadi 512, sisi PANJANG meluber.
    // - portrait (h>w): iw=512, ih>512 -> geser sumbu Y
    // - landscape (w>h): iw>512, ih=512 -> geser sumbu X
    const isPortrait = size ? size.height >= size.width : true;
    const cropX = isPortrait ? '0' : `(iw-${SIZE})*${focus.x.toFixed(4)}`;
    const cropY = isPortrait ? `(ih-${SIZE})*${focus.y.toFixed(4)}` : '0';

    // Durasi: potong ke 10 detik kalau lebih panjang, jangan potong kalau lebih pendek.
    const sourceDuration = await probeVideoDuration(inPath);
    let seconds = sourceDuration && sourceDuration < MAX_DURATION
      ? Number(sourceDuration.toFixed(2))
      : MAX_DURATION;

    // Sumber sangat pendek (GIF 1 frame = 0,04 dtk): `fps=15` menumpuk banyak
    // frame di timestamp yang sama dan libwebp_anim menolak
    // ("WebPAnimEncoderAssemble() failed"). Beri durasi minimum supaya ada
    // minimal 2 frame di waktu berbeda. Stiker tetap terlihat benar.
    const MIN_SOURCE_SECONDS = 0.2;
    if (seconds < MIN_SOURCE_SECONDS) seconds = MIN_SOURCE_SECONDS;

    const cropChain = [
      `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase:flags=lanczos`,
      `crop=${SIZE}:${SIZE}:${cropX}:${cropY}`,
    ];
    const padChain = [
      `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease:flags=lanczos`,
      `pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    ];
    const base = [...(fit === 'crop' ? cropChain : padChain), 'format=rgba'].join(',');

    let bestBuffer = null;
    let bestMeta = null;
    for (const attempt of COMPRESS_LADDER) {
      const filter = `fps=${attempt.fps},${base}`;
      try {
        await run('ffmpeg', [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-t', String(seconds),
          '-i', inPath,
          '-an',
          '-vf', filter,
          '-c:v', 'libwebp_anim',
          '-quality', String(attempt.quality),
          '-loop', '0',
          outPath,
        ], { timeout: 150000, maxBuffer: 4 * 1024 * 1024 });
      } catch (err) {
        if (process.env.STICKER_DEBUG) console.error('FFMPEG_FAIL:', String(err.stderr || err.message).slice(0, 500));
        // GIF 1 frame tidak bisa jadi WebP animasi ("WebPAnimEncoderAssemble()
        // failed"). Jalur gambar menangani ini dengan baik: hasilnya stiker diam.
        if (isGif(input)) {
          return imageToSticker(input, { fit });
        }
        throw new StickerError('video tidak bisa diproses (format mungkin tidak didukung)');
      }
      if (!fs.existsSync(outPath)) continue;
      const buf = fs.readFileSync(outPath);
      // Status animasi diperiksa PER percobaan. Dulu diperiksa sekali di akhir
      // dari berkas terakhir di disk, yang bisa berbeda dari `bestBuffer`.
      const animated = await isAnimatedWebp(outPath);
      if (buf.length > MAX_ANIM) {
        // Simpan kandidat terkecil sebagai jaring pengaman terakhir.
        if (!bestBuffer || buf.length < bestBuffer.length) {
          bestBuffer = buf;
          bestMeta = { ...attempt, seconds, animated };
        }
        continue;
      }
      if (animated) {
        return { buffer: buf, isAnimated: true, bytes: buf.length, quality: attempt.quality, fps: attempt.fps, seconds };
      }
      // Di bawah batas tetapi bukan animasi (sumber hanya 1 frame yang berubah):
      // pakai sebagai stiker statis, jangan gagal.
      if (!bestBuffer) {
        bestBuffer = buf;
        bestMeta = { ...attempt, seconds, animated: false };
      }
    }

    if (bestBuffer && bestBuffer.length <= MAX_ANIM) {
      return {
        buffer: bestBuffer,
        isAnimated: !!bestMeta.animated,
        bytes: bestBuffer.length,
        quality: bestMeta.quality,
        fps: bestMeta.fps,
        seconds: bestMeta.seconds,
      };
    }
    if (bestBuffer) {
      throw new StickerError(`video terlalu padat: ${Math.round(bestBuffer.length / 1024)} KB setelah kompresi maksimal (batas 500 KB)`);
    }
    throw new StickerError('video tidak menghasilkan frame yang bisa dijadikan stiker');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* biarkan */ }
  }
}

/**
 /**
  * Gambar -> stiker WebP 512x512 < 100 KB, DENGAN mode yang diminta.
  *
  * `scaleType` menentukan cara isi masuk kanvas 1:1:
  *  - 'contain' : seluruh isi muat, sisa kanvas transparan. Tidak ada yang hilang.
  *  - 'cover'   : isi memenuhi kanvas, tepi terpotong. Titik potong ikut `focus`.
  *
  * `focus` = {x,y} dalam 0..1. `null` berarti pakai sharp.strategy.attention
  * (pilih sendiri area paling ramai). Diberi angka = crop tepat di situ.
  */
 async function imageToStickerScaled(input, { scaleType = 'contain', focus = null } = {}) {
   ensureInput(input);
   if (scaleType !== 'contain' && scaleType !== 'cover') {
     throw new StickerError(`scaleType tidak dikenal: ${scaleType}`);
   }
   const containOptions = {
     fit: 'contain',
     background: { r: 0, g: 0, b: 0, alpha: 0 },
   };
   const coverOptions = focus
     ? {
       fit: 'cover',
       position: {
         left: Math.max(0, Math.min(1, focus.x)) * 100,
         top: Math.max(0, Math.min(1, focus.y)) * 100,
       },
     }
     : { fit: 'cover', position: sharp.strategy.attention };

   let lastBytes = 0;
   for (const quality of STATIC_QUALITIES) {
     let buffer;
     try {
       buffer = await sharp(input, { animated: false })
         .rotate()
         .resize(SIZE, SIZE, scaleType === 'cover' ? coverOptions : containOptions)
         .webp({ quality, alphaQuality: 90, effort: 5 })
         .toBuffer();
     } catch (_) {
       // Titik fokus bisa gagal pada gambar sangat kecil: ulangi mode tengah.
       buffer = await sharp(input, { animated: false })
         .rotate()
         .resize(SIZE, SIZE, scaleType === 'cover'
           ? { fit: 'cover', position: 'centre' }
           : containOptions)
         .webp({ quality, alphaQuality: 90, effort: 5 })
         .toBuffer();
     }
     lastBytes = buffer.length;
     if (buffer.length <= MAX_STATIC) {
       return { buffer, isAnimated: false, bytes: buffer.length, quality, fit: scaleType };
     }
   }
   throw new StickerError(`gambar tetap ${Math.round(lastBytes / 1024)} KB setelah dikompres (batas 100 KB)`);
 }

/**
 * Stiker -> stiker. Feeds stiker ke bot lalu minta ".s" harus dapat hasil,
 * bukan galat. Buffer WebP sudah 512x512 dan sudah sah, jadi diteruskan apa
 * adanya supaya animasi tidak hilang. Hanya batas ukuran yang diperiksa.
 */
async function stickerToSticker(input) {
  ensureInput(input);
  const meta = await sharp(input).metadata();
  const animated = (meta.pages || 1) > 1;
  const limit = animated ? MAX_ANIM : MAX_STATIC;
  if (input.length > limit) {
    throw new StickerError(`stiker sumber ${Math.round(input.length / 1024)} KB melebihi batas ${Math.round(limit / 1024)} KB`);
  }
  return {
    buffer: input,
    isAnimated: animated,
    bytes: input.length,
    quality: null,
    fit: 'as-is',
    seconds: animated ? MAX_DURATION : 0,
  };
}

/**
 * Titik masuk tunggal: pilih engine berdasarkan tipe pesan/mime.
 * @param {{buffer: Buffer, mediaType: string, mime?: string, fit?: 'crop'|'pad'}} params
 */
async function makeSticker({ buffer, mediaType = '', mime = '', fit = 'crop' }) {
  ensureInput(buffer);
  if (mediaType === 'stickerMessage' || /webp/i.test(mime)) return stickerToSticker(buffer);
  const gif = mediaType === 'videoMessage' || /gif/i.test(mime) || isGif(buffer);
  if (gif) return videoToSticker(buffer, { fit });
  if (mediaType === 'imageMessage' || /^image\//.test(mime)) return imageToSticker(buffer, { fit });
  throw new StickerError('hanya gambar dan video yang bisa dijadikan stiker');
}

/** Metadata yang dikirim ke Baileys bersama buffer stiker. */
function stickerPayload(result) {
  return {
    sticker: result.buffer,
    isAnimated: !!result.isAnimated,
    width: SIZE,
    height: SIZE,
  };
}

module.exports = {
  MAX_INPUT_BYTES,
  makeSticker,
  imageToSticker,
  imageToStickerScaled,
  stickerToSticker,
  videoToSticker,
  stickerPayload,
  StickerError,
  SIZE,
  MAX_STATIC_BYTES: MAX_STATIC,
  MAX_ANIM_BYTES: MAX_ANIM,
  MAX_STATIC,
  MAX_ANIM,
  MAX_SECONDS,
};
