'use strict';
/**
 * media-naming.js — penamaan berkas media WA yang deterministik & aman path.
 *
 * Format: <Nama_Grup_atau_Pengirim>_<YYYY-MM-DD_HH-mm-ss>_<ID_Media>.<ext>
 * Tag opsional di depan: [VIEW-ONCE] / [DITARIK].
 *
 * Semua fungsi di sini murni (tanpa I/O) supaya bisa diuji langsung dengan node.
 */

const MAX_WHO = 40;
const MAX_ID = 32;

/** Bersihkan string agar aman untuk path filesystem dan nama file Drive. */
function sanitizeName(input, max = MAX_WHO) {
  let s = String(input == null ? '' : input)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')          // buang diakritik
    .replace(/[\u0000-\u001f\u007f]/g, ' ')   // kontrol
    .replace(/[\\/:*?"<>|]/g, ' ')            // terlarang di path/Drive
    .replace(/[\s\u00a0]+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')         // emoji/aksara lain -> _
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!s) s = 'Tanpa_Nama';
  if (s.length > max) {
    s = s.slice(0, max).replace(/[._-]+$/g, '');
    if (!s) s = 'Tanpa_Nama';
  }
  return s;
}

/** Stempel waktu WIB: 2026-10-28_11-12-33 */
function wibStamp(epochMs = Date.now()) {
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return wibStamp(Date.now());
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}_${p.hour}-${p.minute}-${p.second}`;
}

const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/amr': 'amr',
  'application/pdf': 'pdf', 'application/zip': 'zip',
};

function extFromMime(mime, fallback = 'bin') {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (MIME_EXT[m]) return MIME_EXT[m];
  const sub = m.split('/').pop() || '';
  const cleaned = sub.replace(/[^a-z0-9]/g, '');
  return cleaned || fallback;
}

/**
 * Bangun nama berkas media.
 * @param {{who?:string, timestamp?:number, id:string, ext?:string, tag?:string}} o
 */
function buildMediaName({ who, timestamp, id, ext, tag } = {}) {
  const safeWho = sanitizeName(who || 'Tanpa_Nama');
  const stamp = wibStamp(timestamp);
  const safeId = sanitizeName(String(id || 'noid').replace(/[^A-Za-z0-9]/g, ''), MAX_ID);
  const safeExt = sanitizeName(ext || 'bin', 8).toLowerCase().replace(/^\.+/, '') || 'bin';
  const prefix = tag ? `[${sanitizeName(tag, 12).toUpperCase()}]_` : '';
  return `${prefix}${safeWho}_${stamp}_${safeId}.${safeExt}`;
}

/** Label untuk berkas yang ditarik pengirim: [DITARIK]_<nama asli> */
function markRevoked(fileName) {
  const name = String(fileName || '');
  if (!name) return '[DITARIK]';
  if (/^\[DITARIK\]/i.test(name)) return name;
  return `[DITARIK]_${name}`;
}

/**
 * Buka pembungkus view-once. WhatsApp membungkus media "sekali lihat" di
 * viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension.
 * @returns {{message:object, isViewOnce:boolean}}
 */
function unwrapViewOnce(message) {
  const r = unwrapMessage(message);
  return { message: r.message, isViewOnce: r.isViewOnce };
}

const WRAPPER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
];
const VIEW_ONCE_WRAPPERS = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']);
const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];

/**
 * Buka pembungkus secara REKURSIF sampai ketemu payload media asli.
 * Baileys bisa mengirim: ephemeralMessage -> viewOnceMessageV2 -> imageMessage,
 * atau documentWithCaptionMessage -> documentMessage, dst.
 * @returns {{message:object, isViewOnce:boolean, path:string[]}}
 */
function unwrapMessage(message, maxDepth = 6) {
  let cur = message;
  const path = [];
  let isViewOnce = false;
  let depth = 0;
  while (cur && typeof cur === 'object' && depth < maxDepth) {
    const key = WRAPPER_KEYS.find((k) => cur[k] && typeof cur[k] === 'object' && cur[k].message);
    if (!key) break;
    path.push(key);
    if (VIEW_ONCE_WRAPPERS.has(key)) isViewOnce = true;
    cur = cur[key].message;
    depth += 1;
  }
  return { message: cur, isViewOnce, path };
}

/** Payload media pertama di dalam objek pesan (null bila tidak ada). */
function mediaNode(message) {
  if (!message || typeof message !== 'object') return null;
  for (const k of MEDIA_KEYS) {
    if (message[k] && typeof message[k] === 'object') return { type: k, node: message[k] };
  }
  return null;
}

/** true bila node media sendiri ditandai "sekali lihat" (Baileys 7 menormalkan wrapper). */
function isViewOnceMedia(node) {
  return !!(node && (node.viewOnce === true || node.viewOnce === 1));
}

/**
 * Cari payload media di kedalaman struktur apa pun (jaring pengaman terakhir
 * kalau WhatsApp memakai pembungkus yang belum dikenal).
 * @returns {{type:string, node:object, path:string[]}|null}
 */
function deepFindMedia(message, maxDepth = 8) {
  const seen = new Set();
  const walk = (node, depth, path) => {
    if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return null;
    seen.add(node);
    for (const k of MEDIA_KEYS) {
      if (node[k] && typeof node[k] === 'object' && (node[k].mediaKey || node[k].directPath || node[k].url)) {
        return { type: k, node: node[k], path };
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object') {
        const r = walk(v, depth + 1, path.concat(k));
        if (r) return r;
      }
    }
    return null;
  };
  return walk(message, 0, []);
}

module.exports = {
  sanitizeName, wibStamp, extFromMime, buildMediaName, markRevoked,
  unwrapViewOnce, unwrapMessage, mediaNode, isViewOnceMedia, deepFindMedia, MIME_EXT,
};
