const path = require('path');
'use strict';

/**
 * Resolver isi link untuk WhatsApp bridge — tanpa browser/headless.
 *
 * Strategi per URL (berhenti di yang pertama menghasilkan isi bermakna):
 *   1. oEmbed resmi (TikTok, YouTube, X/Twitter)      -> judul/penulis/teks
 *   2. Scrape HTML langsung + meta og/twitter/JSON-LD  -> caption & deskripsi
 *      (postingan Instagram/Facebook publik tetap punya og:description
 *      walaupun tanpa login — asal pakai User-Agent mobile)
 *   3. Jina Reader (r.jina.ai)                         -> artikel/situs biasa
 *   4. Microlink API                                   -> metadata cadangan
 *
 * Semua hasil di-cache 30 menit. Batas: 3 URL, 4000 char/URL, 9000 char total.
 */

const { execFile } = require('child_process');

function extractYouTubeId(url) {
  const m = String(url).match(/[?&]v=([\w-]{6,20})|youtu\.be\/([\w-]{6,20})|shorts\/([\w-]{6,20})/);
  return m ? (m[1] || m[2] || m[3]) : '';
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const SKIP_RE = /(^|\.)wa\.me$|whatsapp\.com|chat\.whatsapp\.net|t\.me\//i;
const LINK_CACHE = new Map();
const LINK_TTL_MS = 30 * 60 * 1000;
const MAX_URLS = 3;
const MAX_CHARS_PER_LINK = 4000;
const MAX_TOTAL_CHARS = 9000;

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// ─── util dasar ──────────────────────────────────────────────────────────────

// Batas waktu modul-level (dipakai strategi Meta oEmbed / Jina).
const T_FAST_MS = 8;
const T_MID_MS = 12;

/**
 * Ambil teks caption dari HTML oEmbed Meta (Instagram) — HTML-nya blokquote
 * berisi teks post + boilerplate "View this post on Instagram".
 */
function htmlToCaptionText(htmlStr) {
  if (!htmlStr) return '';
  let t = String(htmlStr)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  t = decodeEntities(t).replace(/\s+/g, ' ').trim();
  t = t.replace(/^View this post on Instagram\s*/i, '')
       .replace(/\s*A post shared by .*$/i, '')
       .trim();
  if (t.length < 40) return '';
  return t.slice(0, 1200);
}

/**
 * oEmbed resmi Meta (tokenless sejak 15 Jun 2026) untuk Instagram, Threads,
 * Facebook post & video. Mengembalikan metadata (akun/platform/tipe), bukan
 * isi penuh — berguna saat caption terkunci login.
 */
async function metaOembed(url, host) {
  let endpoint = '';
  if (/(^|\.)instagram\.com$/.test(host)) endpoint = 'instagram_oembed';
  else if (/(^|\.)threads\.(net|com)$/.test(host)) endpoint = 'oembed_threads';
  else if (/(^|\.)facebook\.com$|(^|\.)fb\.watch$/.test(host)) {
    endpoint = /\/(videos?|watch|reel|reels)\b/i.test(url) ? 'oembed_video' : 'oembed_post';
  }
  if (!endpoint) return '';
  const raw = await curl(`https://graph.facebook.com/v25.0/${endpoint}?url=${encodeURIComponent(url)}`, { timeout: T_FAST_MS });
  if (!raw || raw.trim()[0] !== '{') return '';
  let d;
  try { d = JSON.parse(raw); } catch (_) { return ''; }
  if (!d || d.error) return '';
  const parts = [];
  if (d.provider_name) parts.push(`Platform: ${d.provider_name}`);
  if (d.author_name) parts.push(`Akun: ${d.author_name}`);
  if (d.title) parts.push(`Judul: ${decodeEntities(d.title)}`);
  const caption = htmlToCaptionText(d.html || '');
  if (caption) parts.push(`Isi: ${caption}`);
  if (!parts.length) return '';
  return `${parts.join('\n')}\nSumber: ${url}`;
}

function curl(url, { ua = UA_DESKTOP, timeout = 20 } = {}) {
  return new Promise((resolve) => {
    execFile('curl', [
      '-sL', '--compressed', '--max-time', String(timeout), '-A', ua,
      '-H', 'Accept-Language: id-ID,id;q=0.9,en;q=0.8', url,
    ], { maxBuffer: 12 * 1024 * 1024, timeout: (timeout + 5) * 1000 }, (err, stdout) => {
      if (err || !stdout) return resolve('');
      resolve(String(stdout));
    });
  });
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');
}

function metaMap(html) {
  const out = {};
  const tags = String(html || '').match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const keyM = tag.match(/(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i);
    const valM = tag.match(/content\s*=\s*["']([\s\S]*?)["']\s*\/?>/i);
    if (!keyM || !valM) continue;
    const key = keyM[1].toLowerCase();
    if (!(key in out)) out[key] = decodeEntities(valM[1]).trim();
  }
  const titleM = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleM) out['__title'] = decodeEntities(titleM[1]).replace(/\s+/g, ' ').trim();
  return out;
}

function visibleText(html, limit = 3000) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|section|article|h[1-6]|li|br|tr)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s).replace(/[ \t\r\f\v]+/g, ' ').replace(/\n{3,}/g, '\n\n');
  return s.trim().slice(0, limit);
}

function jsonLd(html) {
  const out = [];
  const blocks = String(html || '').match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const b of blocks) {
    const body = b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '').trim();
    try {
      const parsed = JSON.parse(body);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const obj of arr) {
        if (obj && (obj.articleBody || obj.headline || obj.description)) {
          out.push([obj.headline, obj.description, obj.articleBody].filter(Boolean).join('\n'));
        }
      }
    } catch (_) { /* abaikan JSON rusak */ }
  }
  return out.join('\n').slice(0, 3000);
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; }
}

// ─── strategi per platform ───────────────────────────────────────────────────

function oEmbedEndpoint(url, host) {
  if (/youtube\.com|youtu\.be/.test(host)) {
    return `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
  }
  if (/tiktok\.com/.test(host)) {
    return `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;
  }
  if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) {
    const fixed = url.replace(/^https?:\/\/(www\.)?x\.com/i, 'https://twitter.com');
    return `https://publish.twitter.com/oembed?url=${encodeURIComponent(fixed)}`;
  }
  return null;
}

function oEmbedToText(raw, url) {
  if (!raw || raw.trim()[0] !== '{') return '';
  let d;
  try { d = JSON.parse(raw); } catch (_) { return ''; }
  const lines = [];
  if (d.title && /^(log ?in|masuk|daftar)\b/i.test(String(d.title).trim())) return '';
  if (d.title) lines.push(`Judul: ${decodeEntities(d.title)}`);
  if (d.author_name) lines.push(`Akun/penulis: ${decodeEntities(d.author_name)}`);
  if (d.provider_name) lines.push(`Platform: ${d.provider_name}`);
  if (d.description) lines.push(`Deskripsi: ${decodeEntities(d.description)}`);
  if (typeof d.html === 'string' && /blockquote/.test(d.html)) {
    const p = d.html.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (p) {
      const t = decodeEntities(p[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (t) lines.push(`Isi postingan: ${t}`);
    }
  }
  if (!lines.length) return '';
  return `${lines.join('\n')}\nSumber: ${url}`;
}

function metaToText(meta, url, extraBody = '') {
  const parts = [];
  const title = (meta['og:title'] || meta['twitter:title'] || meta['__title'] || '')
    .replace(/^\s*(log ?in|sign ?in|masuk|daftar)\b.*$/i, '');
  const desc = (meta['og:description'] || meta['twitter:description'] || meta['description'] || '')
    .replace(/^\s*(log ?in|sign ?in|masuk|daftar)\b.*$/i, '');
  const site = meta['og:site_name'] || '';
  const type = meta['og:type'] || '';
  const author = meta['article:author'] || meta['og:article:author'] || '';
  if (site) parts.push(`Situs: ${site}`);
  if (title) parts.push(`Judul: ${title}`);
  if (author) parts.push(`Penulis: ${author}`);
  if (desc && desc !== title) parts.push(`Deskripsi: ${desc}`);
  // Body selalu ikut kalau cukup panjang — og:description sering cuma 1 baris
  if (extraBody && extraBody.length > 200 && !String(desc).includes(extraBody.slice(0, 120))) {
    parts.push(`Isi:\n${extraBody}`);
  }
  if (!parts.length) return '';
  let text = parts.join('\n');
  if (type) text += `\nTipe: ${type}`;
  return `${text}\nSumber: ${url}`;
}

function looksLikeLoginWall(text) {
  const t = String(text || '').toLowerCase();
  if (t.length > 1500) return false;
  return /(log in|login|sign up|masuk|daftar|create new account|forgot account)/i.test(t);
}

/** Kalau isi penuh terkunci login, beri catatan jujur supaya AI tidak mengarang. */
function withLoginNote(host, text) {
  if (!/(instagram\.com|facebook\.com|threads\.net|tiktok\.com)/.test(host)) return text;
  if (/Isi:|Isi postingan:/.test(text) || substance(text) > 1200) return text;
  return `${text}\nCatatan: caption/isi lengkap tidak tersedia tanpa login — ini metadata publik saja.`;
}

function jinaFailed(raw) {
  const t = String(raw || '').trim();
  if (!t) return true;
  if (/Warning: Target URL returned error|Post Not Found|Page Not Found/i.test(t)) return true;
  if (t.startsWith('{')) {
    try {
      const d = JSON.parse(t);
      if (d && (d.code || d.error || d.data === null || d.status)) return true;
    } catch (_) { /* markdown yang kebetulan diawali { */ }
  }
  return false;
}

/** Panjang teks bermakna (tanpa spasi berlebih). */
function substance(t) {
  return String(t || '').replace(/\s+/g, ' ').trim().length;
}

/** Resolver utama: teks isi link, atau '' kalau semua strategi gagal. */
async function resolveLink(url) {
  const host = hostOf(url);
  const isSocial = /(instagram\.com|facebook\.com|fb\.watch|threads\.net|tiktok\.com|x\.com|twitter\.com|youtube\.com|youtu\.be)/.test(host);
  // Timeout pendek: bridge sudah punya batas total 45 dtk untuk semua link.
  const T_FAST = 8, T_MID = 12;

  // ── 1) oEmbed resmi (hanya dipakai kalau benar-benar berisi judul/teks) ──
  const oembedUrl = oEmbedEndpoint(url, host);
  if (oembedUrl) {
    const raw = await curl(oembedUrl, { timeout: T_FAST });
    let text = oEmbedToText(raw, url);
    // YouTube: tambahkan transkrip bicara (gratis, API HTTP saja, tanpa browser)
    if (/youtube\.com|youtu\.be/.test(host) && text) {
      try {
        const { fetchTranscript } = require('youtube-transcript');
        const vid = extractYouTubeId(url);
        let segs = [];
        // Coba trek Indonesia dulu, lalu Inggris, baru trek default — supaya tidak
        // dapat auto-translate acak (mis. video Inggris malah balik Arab).
        for (const lang of ['id', 'en', undefined]) {
          try {
            const r = await fetchTranscript(url, lang ? { videoId: vid, lang } : { videoId: vid });
            if (Array.isArray(r) && r.length) { segs = r; break; }
          } catch (_) { /* lanjut ke bahasa berikutnya */ }
        }
        const lines = (Array.isArray(segs) ? segs : [])
          .map((s) => (typeof s === 'string' ? s : s.text || s.transcript || ''))
          .join(' ')
          .replace(/♪+/g, '[musik]')
          .replace(/\s+/g, ' ')
          .trim();
        if (lines && lines.length > 60) {
          text += `\nTRANSKRIP (pembicaraan di video):\n${lines.slice(0, 2500)}`;
        }
      } catch (err) {
        // transkrip tidak tersedia (regional/maturnContent/tanpa caption) — abaikan
      }
    }
    if (text && /Judul:|Isi postingan:/.test(text) && substance(text) > 40) return text;
  }

  // ── 1b) oEmbed resmi Meta (tokenless) — metadata IG/Threads/FB ──
  // Dipakai sebagai cadangan terakhir kalau caption/isi penuh terkunci login.
  const metaText = await metaOembed(url, host);

  // ── 2) Trafilatura (lokal, cepat) → Jina Reader fallback untuk situs non-sosial ──
  if (!isSocial) {
    // Primary: trafilatura via Python
    try {
      const trafResult = await new Promise((resolve) => {
        execFile('/home/agentuser/web-tools-venv/bin/python3', [
          path.join(__dirname, 'python', 'web_tools.py'), 'extract', url, String(MAX_CHARS_PER_LINK)
        ], { timeout: 20000 }, (err, stdout) => {
          resolve(err ? '' : stdout);
        });
      });
      if (trafResult && substance(trafResult) > 300 && !looksLikeLoginWall(trafResult)) {
        return trafResult.slice(0, MAX_CHARS_PER_LINK);
      }
    } catch (_) { /* fall through to Jina */ }

    // Fallback: Jina Reader
    const jina = await curl(`https://r.jina.ai/${url}`, { timeout: T_MID + 3 });
    if (!jinaFailed(jina)) {
      const clean = jina.replace(/\n{3,}/g, '\n\n').trim();
      if (substance(clean) > 300 && !looksLikeLoginWall(clean)) return clean.slice(0, MAX_CHARS_PER_LINK);
    }
  }

  // ── 2c) Facebook: Jina Reader sanggup mengambil teks post penuh ──
  if (/(facebook\.com|fb\.watch)/.test(host)) {
    const fbJina = await curl(`https://r.jina.ai/${url}`, { timeout: T_MID + 8 });
    if (!jinaFailed(fbJina)) {
      const clean = fbJina.replace(/\n{3,}/g, '\n\n').trim();
      if (substance(clean) > 200 && !looksLikeLoginWall(clean)) return clean.slice(0, MAX_CHARS_PER_LINK);
    }
  }

  // ── 3) Scrape HTML langsung (UA mobile untuk IG/FB: og:meta tetap tersedia) ──
  const ua = /(instagram\.com|facebook\.com|fb\.watch|threads\.net)/.test(host) ? UA_MOBILE : UA_DESKTOP;
  let html = await curl(url, { ua, timeout: T_MID });

  if (/(facebook\.com|fb\.watch)/.test(host) && (!html || looksLikeLoginWall(visibleText(html, 600)))) {
    const embed = `https://www.facebook.com/plugins/post.php?href=${encodeURIComponent(url)}&width=500`;
    const h2 = await curl(embed, { ua: UA_DESKTOP, timeout: T_FAST });
    if (h2 && h2.length > 800) html = h2;
  }

  if (html) {
    const meta = metaMap(html);
    const body = jsonLd(html) || visibleText(html, 2500);
    const text = metaToText(meta, url, body);
    if (text && substance(text) > 120 && !looksLikeLoginWall(text)) return withLoginNote(host, text);
  }

  // ── 4) Microlink (metadata publik; FB/X biasanya berhasil) ──
  const ml = await curl(`https://api.microlink.io/?url=${encodeURIComponent(url)}`, { timeout: T_MID });
  if (ml.trim()[0] === '{') {
    try {
      const d = JSON.parse(ml);
      const data = d && d.data;
      if (data) {
        const parts = [];
        const mlTitle = String(data.title || '').replace(/^\s*(log ?in|sign ?in|masuk|daftar)\b.*$/i, '').trim();
        const mlDesc = String(data.description || '').replace(/^\s*(log ?in|sign ?in|masuk|daftar)\b.*$/i, '').trim();
        if (mlTitle) parts.push(`Judul: ${decodeEntities(mlTitle)}`);
        if (data.publisher) parts.push(`Situs: ${decodeEntities(data.publisher)}`);
        if (data.author) parts.push(`Penulis: ${decodeEntities(data.author)}`);
        if (mlDesc) parts.push(`Deskripsi: ${decodeEntities(mlDesc)}`);
        const hasDesc = !!(mlDesc && substance(decodeEntities(mlDesc)) > 60);
        if (parts.length && (hasDesc || substance(parts.join(' ')) > 150)) {
          return withLoginNote(host, `${parts.join('\n')}\nSumber: ${url}`);
        }
      }
    } catch (_) { /* abaikan */ }
  }

  // ── 5) Jina sebagai pelarian terakhir untuk sosmed ──
  if (isSocial) {
    const jina = await curl(`https://r.jina.ai/${url}`, { timeout: T_MID + 3 });
    if (!jinaFailed(jina)) {
      const clean = jina.replace(/\n{3,}/g, '\n\n').trim();
      if (substance(clean) > 300 && !looksLikeLoginWall(clean)) return clean.slice(0, MAX_CHARS_PER_LINK);
    }
  }

  // ── 6) Metadata resmi Meta (IG/Threads/FB) — isi penuh terkunci login ──
  if (metaText) return withLoginNote(host, metaText);

  return '';
}

// ─── API yang dipakai bridge ─────────────────────────────────────────────────

function normalizeUrl(raw) {
  return String(raw || '').trim().replace(/[.,;!?]+$/, '');
}

/** Ambil URL unik dari beberapa teks (pesan user, pesan yang di-reply, transkrip). */
function extractUrls(...texts) {
  const out = [];
  for (const t of texts) {
    if (!t) continue;
    for (const m of String(t).match(URL_RE) || []) {
      const url = normalizeUrl(m);
      if (!url || url.length < 12) continue;
      let host = '';
      try { host = new URL(url).hostname; } catch (_) { continue; }
      if (SKIP_RE.test(host) || SKIP_RE.test(url)) continue;
      if (!out.includes(url)) out.push(url);
    }
  }
  return out.slice(0, MAX_URLS);
}

/** Ambil link terakhir yang muncul di N pesan terakhir sebuah chat. */
function findUrlInRows(rows) {
  if (!Array.isArray(rows)) return [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const urls = extractUrls(rows[i] && rows[i].text);
    if (urls.length) return urls;
  }
  return [];
}

async function fetchLinkText(url) {
  const hit = LINK_CACHE.get(url);
  if (hit && Date.now() - hit.ts < LINK_TTL_MS) return hit.text;
  let text = await resolveLink(url);
  if (text) {
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > MAX_CHARS_PER_LINK) text = `${text.slice(0, MAX_CHARS_PER_LINK)}\n…(dipotong)`;
    LINK_CACHE.set(url, { text, ts: Date.now() });
  }
  return text;
}

/**
 * Bangun blok konteks berisi isi link. String kosong kalau tidak ada URL.
 */
async function buildLinkContext(urls) {
  const list = (urls || []).filter(Boolean).slice(0, MAX_URLS);
  if (!list.length) return '';
  const parts = [];
  let total = 0;
  for (const url of list) {
    const text = await fetchLinkText(url);
    if (!text) {
      parts.push(`URL: ${url}\n(isi tidak bisa diambil otomatis — situs menolak, butuh login, atau kontennya hanya di dalam aplikasi)`);
      continue;
    }
    if (total + text.length > MAX_TOTAL_CHARS) {
      parts.push(`URL: ${url}\n(isi tidak dimuat: batas konteks tercapai)`);
      continue;
    }
    total += text.length;
    parts.push(`URL: ${url}\nISI:\n${text}`);
  }
  return `\n\n[ISI LINK YANG DIKIRIM / DI-REPLY]\n${parts.join('\n---\n')}\n(Gunakan isi di atas untuk menjawab. Kalau isinya tersedia, jangan bilang tidak bisa membuka link.)`;
}

module.exports = { extractUrls, findUrlInRows, buildLinkContext, fetchLinkText, resolveLink };
