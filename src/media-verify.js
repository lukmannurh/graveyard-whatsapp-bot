#!/usr/bin/env node
const path = require('path');
/**
 * media-verify.js — verifikasi fakta untuk pertanyaan berbasis media (gambar).
 *
 * Masalah yang ditutup: pertanyaan "itu piala apa?" dengan lampiran gambar
 * dulu dijawab murni dari gambar + ingatan training model (basi). Akibatnya
 * klaim seperti pemenang turnamen/tanggal/identitas bisa SALAH (kasus trophy
 * FIFA Club World Cup x Chelsea, 25 Okt 2026).
 *
 * Alur deterministik dua fase:
 *  1. describeMediaFactually(): satu panggilan vision, hanya minta deskripsi
 *     faktual + SEMUA teks yang terbaca di gambar (tanpa analisis/spekulasi).
 *  2. extractMediaEntities(): ambil kata benda proper dari deskripsi
 *     (token kapital, >=4 huruf, stopword dibuang), maks 8 kata.
 *  3. ddgSearchRaw(): cari entitas itu via DuckDuckGo (web_tools.py).
 *  4. mediaVerifyBlock(): format jadi blok prompt [HASIL PENCARIAN WEB
 *     REAL-TIME] yang WAJIB dipakai model menggantikan ingatan training.
 *
 * Gating: hanya jalan kalau teks mengandung intent identifikasi/fakta
 * (MEDIA_QUESTION_RE) supaya tidak membebani panggilan gambar biasa.
 */

'use strict';

const MEDIA_QUESTION_RE = /\b(piala|trofi|trophy|juara\w*|winner\w*|poster|spanduk|banner|jers(e|i)y|turnamen|tournament|acara|event|rilis|release|lagu|film|serial|anime|merek|brand|logo|siapa|apa(kah)?|kapan|berapa(kah)?|kenapa|dimana)\b/i;

// Kata-kata yang memaksa verifikasi web walau tanpa kata realtime lain
// (contoh: "chelsea was the first winner right? coba cek lagi").
const VERIFY_INTENT_RE = /\b(beneran|benerkah|benarkah|bener (ga|kan|nggak|enggak|tidak|tuh)|coba (cek|check)|cek (lagi|dulu|data|fakta|info|ulang)|double.?check|pastikan|periksa|yakin bener|masa sih|emang bener|fix bener|cocok (ga|nggak|enggak|tidak))/i;

// Stopword biasa agar entitas tidak tercemar kata deskriptif umum
const MEDIA_STOPWORDS = new Set([
  'gambar', 'foto', 'ini', 'itu', 'yang', 'dan', 'atau', 'dengan', 'sebuah',
  'terlihat', 'tampak', 'adalah', 'seperti', 'terdapat', 'tertulis', 'teks',
  'bentuk', 'warna', 'hitam', 'emas', 'putih', 'biru', 'golden', 'black',
  'white', 'gold', 'public', 'saat', 'logo', 'desain', 'stadium', 'stadion',
  'latar', 'belakang', 'depan', 'besar', 'kecil', 'utama', 'bagian', 'atas',
  'bawah', 'pintu', 'gedung', 'bangunan', 'benda', 'objek', 'objeknya',
  'dipegang', 'diadakan', 'berdiri', 'berdiri', 'new', 'format', 'tour',
]);

// Prompt deskripsi: teknis-faktual, semua teks terbaca, tanpa kesimpulan.
const DESCRIBE_PROMPT = 'Deskripsikan isi gambar secara faktual dan teknis. '
  + 'Tulis SEMUA teks yang terbaca di gambar PERSIS seperti tertulis (jaga huruf besar/kecil, pisahkan koma), '
  + 'nama logo/merek/orang/tempat yang dikenali, objek utama, dan konteks visualnya. '
  + 'TANPA analisis, TANPA spekulasi, TANPA opini. Maksimal 120 kata. Bahasa Indonesia.';

function extractMediaEntities(desc) {
  const words = String(desc || '')
    .replace(/["""'']/g, ' ')
    .split(/[\s,;|()\[\]{}.!?:]+/);
  const seen = new Set();
  const out = [];
  for (let w of words) {
    w = w.replace(/[^A-Za-z0-9'\/.&-]/g, '');
    if (w.length < 4) continue;
    const lower = w.toLowerCase();
    if (MEDIA_STOPWORDS.has(lower) || seen.has(lower)) continue;
    if (/nya$/.test(lower)) continue; // "Lokasinya", "Gambarnya" — bukan nama
    // Proper noun: awal kapital / semua kapital / mengandung angka (mis. "25")
    if (!/^([A-Z0-9'&]|[A-Z]*\d)/.test(w)) continue;
    seen.add(lower);
    out.push(w);
    if (out.length >= 8) break;
  }
  return out;
}

async function ddgSearchRaw(keywords, n = 5, timeoutMs = 20000) {
  const { execFile } = require('child_process');
  const pyResult = await new Promise((resolve) => {
    execFile('/home/agentuser/web-tools-venv/bin/python3', [
      path.join(__dirname, 'python', 'web_tools.py'), 'search', keywords, String(n),
    ], { timeout: timeoutMs }, (err, stdout) => resolve(err ? '' : stdout));
  });
  if (pyResult && pyResult.startsWith('[') && !pyResult.includes('"error"')) {
    try { return JSON.parse(pyResult); } catch (_) { return []; }
  }
  return [];
}

async function describeMediaFactually(imagePath, session, runAgent) {
  const ans = await runAgent(DESCRIBE_PROMPT, imagePath, session).catch(() => null);
  return (ans && typeof ans === 'string') ? ans.trim().slice(0, 900) : '';
}

/** Kembali { desc, results } atau null bila gagal total. */
async function mediaGroundedSearch(imagePath, session, runAgent, logger) {
  const desc = await describeMediaFactually(imagePath, session, runAgent);
  if (!desc) return null;
  const ents = extractMediaEntities(desc);
  if (logger) logger.info({ entities: ents }, 'Media-verify entities');
  if (!ents.length) return { desc, results: [] };
  const results = await ddgSearchRaw(ents.join(' '), 6, 20000);
  return { desc, results };
}

/** Format blok injeksi prompt. */
function mediaVerifyBlock(g) {
  if (!g) return '';
  let out = '';
  if (g.desc) out += `\n\n[DESKRIPSI FAKTUAL MEDIA]\n${g.desc}`;
  if (g.results && g.results.length) {
    out += '\n\n[HASIL PENCARIAN WEB REAL-TIME]\n'
      + g.results.slice(0, 5).map((r, i) =>
        `${i + 1}. ${r.title}\n${String(r.snippet || '').slice(0, 220)}\n(${r.url})`
      ).join('\n')
      + '\n\nKlaim spesifik (pemenang, tanggal, skor, nama event/orang) WAJIB diambil dari data pencarian di atas kalau tersedia — JANGAN dari ingatan training. Selipkan sumbernya singkat.';
  }
  return out;
}

module.exports = {
  MEDIA_QUESTION_RE,
  VERIFY_INTENT_RE,
  MEDIA_STOPWORDS,
  DESCRIBE_PROMPT,
  extractMediaEntities,
  ddgSearchRaw,
  describeMediaFactually,
  mediaGroundedSearch,
  mediaVerifyBlock,
};
