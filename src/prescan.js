'use strict';
/**
 * Pra-pencarian sebelum panggilan AI. Modul ini hanya mengurus: deteksi
 * pertanyaan yang butuh data segar, ambil ringkasan halaman, simpan cache.
 * Tidak menyentuh WhatsApp maupun SQLite.
 */
const path = require('path');
const logger = require('./logger');
const paths = require('./paths');
const { VERIFY_INTENT_RE } = require('./media-verify');

const PY_WEB_TOOLS = paths.PY_WEB_TOOLS;

/**
 * Pre-search: deteksi pertanyaan real-time, fetch DuckDuckGo via Jina Reader,
 * return konteks search yang bisa disuntikkan ke prompt AI.
 * Timeout 15s agar tidak memblokir respons terlalu lama.
 */
const REALTIME_QUERY_RE = /(rilis|release|kapan|berapa|harga|score|skor|jadwal|update|berita|news|terbaru|latest|baru saja|season|episode|anime|manga|film|movie|game|match|pertandingan|laga|klasemen|standing|transfer|rumor|trend|tren|viral|siapa.*menang|siapa.*kalah|hasil|result|tahun ini|bulan ini|minggu ini|hari ini|sekarang|sudah.*belum|apakah.*sudah|status|konfirmasi|pengumuman|announce|confirm)/i;

// Pertanyaan pengetahuan umum (kasus, tokoh, peristiwa) tidak memuat kata
// real-time, jadi dulu tidak pernah memicu pencarian dan bot menjawab dari
// transkrip grup. Pola ini memaksa pencarian untuk pertanyaan jenis itu.
const KB_QUERY_RE = /(kasus|skandal|kontroversi|kronologi|biografi|profil|sejarah|latar belakang|kenapa|mengapa|penyebab|alasan|siapa itu|siapa sih|apa itu|artinya|maksudnya|sumber|referensi|rujukan|bukti|fakta|valid)/i;

async function preSearchCore(text) {
  const t = String(text || '');
  if (t.length < 5 || !(REALTIME_QUERY_RE.test(t) || VERIFY_INTENT_RE.test(t) || (t.length >= 15 && KB_QUERY_RE.test(t)))) return '';
  // Buat query search dari teks user: buang kata filler, sisakan kata kunci bermakna
  const FILLER = /^(berikan|beri|kasih|tolong|mohon|coba|minta|carikan|cari|tampilkan|tunjukkan|sebutkan|jelaskan|dong|deh|ya|yah|kah|sih|apa|apakah|itu|yang|dan|atau|untuk|buat|saya|aku|gue|gw|mau|ingin|pengen|bisa|bisakah|boleh|sedang|lagi|adalah)$/i;
  const keywords = t.replace(/@\S+/g, ' ')          // buang mention @nomor / @lid
    .replace(/[?!.,]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !FILLER.test(w))
    .slice(0, 12).join(' ');
  const { execFile } = require('child_process');

  // Primary: ddgs via Python (direct DuckDuckGo API, no proxy needed)
  try {
    const pyResult = await new Promise((resolve) => {
      execFile(PY_WEB_TOOLS, [
        path.join(paths.REPO_ROOT, 'src', 'python', 'web_tools.py'), 'search', keywords, '5'
      ], { timeout: 20000 }, (err, stdout) => {
        resolve(err ? '' : stdout);
      });
    });
    if (pyResult && pyResult.startsWith('[') && !pyResult.includes('"error"')) {
      const results = JSON.parse(pyResult);
      if (results.length > 0) {
        // Untuk query skor/pertandingan/hasil, auto-extract URL pertama untuk data detail
        const needsDetail = /(skor|score|hasil|result|match|pertandingan|laga|klasemen|standing|terakhir|recent)/i.test(t);
        let extraContent = '';
        if (needsDetail && results.length) {
          // Pilih URL yang ramah scraping dulu (StatMuse/Flashscore/ESPN/Soccerway),
          // bukan situs SPA resmi klub yang isinya cuma navigasi.
          // Auto-extract halaman rincian untuk query skor/hasil.
          // Syarat ketat: halaman harus benar-benar berisi klub yang ditanya.
          // Flashscore/SPA hanya menghasilkan ~400 char nav + laga klub lain → harus ditolak.
          const SCRAPE_PRIORITY = [/statmuse/i, /espn\./i, /flashscore/i, /soccerway/i, /worldfootball/i, /fotmob/i, /bbc\./i, /skysports/i, /transfermarkt/i];
          const pickTargets = () => {
            const ordered = [];
            for (const re of SCRAPE_PRIORITY) {
              const hit = results.find(r => re.test(r.url || ''));
              if (hit && !ordered.includes(hit)) ordered.push(hit);
            }
            for (const r of results) if (!ordered.includes(r)) ordered.push(r);
            return ordered.slice(0, 3);
          };
          const verifyTokens = keywords.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
          const looksValid = (txt) => !!txt && txt.length >= 800
            && !txt.includes('extraction failed')
            && verifyTokens.some(w => txt.toLowerCase().includes(w));
          let extracted = null, extractedUrl = null;
          for (const cand of pickTargets()) {
            try {
              const out = await new Promise((resolve) => {
                execFile(PY_WEB_TOOLS, [
                  path.join(paths.REPO_ROOT, 'src', 'python', 'web_tools.py'), 'extract', cand.url, '2000'
                ], { timeout: 20000 }, (err, stdout) => {
                  resolve(err ? '' : stdout);
                });
              });
              if (looksValid(out)) { extracted = out; extractedUrl = cand.url; break; }
            } catch (_) { /* coba kandidat berikutnya */ }
          }
          if (extracted) {
            extraContent = `\n\n[DETAIL KONTEN DARI ${extractedUrl}]\n${extracted}`;
            logger.info({ url: extractedUrl, chars: extracted.length }, 'Auto-extract completed for score query');
          } else {
            extraContent = `\n\n[CATATAN: rincian laga per pertandingan tidak bisa dibaca dari sumber (situs menolak/butuh JS). JANGAN mengarang skor atau nama lawan. Sebutkan hanya yang tertulis di hasil pencarian di atas; kalau tidak lengkap, bilang rinciannya belum ada.]`;
            logger.warn({ keywords }, 'Auto-extract rejected — no page passed validation');
          }
        }
        const formatted = results.map(r => `- ${r.title}: ${r.snippet} (${r.url})`).join('\n');
        logger.info({ keywords, resultCount: results.length }, 'Pre-search completed (ddgs)');
        return `\n\n[HASIL PENCARIAN WEB REAL-TIME — gunakan ini sebagai sumber utama, jangan abaikan]\n${formatted}${extraContent}`;
      }
    }
  } catch (_) { /* fall through to Jina fallback */ }

  // Fallback: Jina Reader chain (DuckDuckGo → Bing → Yep → Qwant)
  const fetchSearch = (engineUrl) => new Promise((resolve) => {
    execFile('curl', ['-sL', '--max-time', '12', engineUrl], { timeout: 13000 }, (err, stdout) => {
      resolve(err ? '' : stdout);
    });
  });
  const engines = [
    { name: 'DuckDuckGo', url: `https://r.jina.ai/https://duckduckgo.com/html/?q=${encodeURIComponent(keywords)}` },
    { name: 'Bing', url: `https://r.jina.ai/https://www.bing.com/search?q=${encodeURIComponent(keywords)}` },
    { name: 'Yep', url: `https://r.jina.ai/https://yep.com/web?q=${encodeURIComponent(keywords)}` },
    { name: 'Qwant', url: `https://r.jina.ai/https://www.qwant.com/?q=${encodeURIComponent(keywords)}&t=web` },
  ];
  for (const engine of engines) {
    try {
      const result = await fetchSearch(engine.url);
      if (!result || result.includes('CAPTCHA') || result.includes('Too Many Requests') || result.length < 100) continue;
      const trimmed = result.slice(0, 3000);
      logger.info({ engine: engine.name, keywords, chars: trimmed.length }, 'Pre-search completed (Jina fallback)');
      return `\n\n[HASIL PENCARIAN WEB REAL-TIME (${engine.name}) — gunakan ini sebagai sumber utama, jangan abaikan]\n${trimmed}`;
    } catch (_) { /* try next engine */ }
  }
  logger.warn({ keywords }, 'All search engines failed');
  return '';
}

/**
 * Cari data web untuk pertanyaan real-time.
 * Untuk permintaan PREDIKSI, suntikkan dulu data pertandingan (form kedua tim) yang
 * diambil deterministik dari FotMob, supaya model menalar dari angka nyata, bukan ingatan.
 */
// Cache hasil pencarian: pertanyaan yang sama dalam 10 menit tidak perlu
// memanggil mesin pencari lagi (tiap panggilan 15-25 detik).
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 60;
const _searchCache = new Map();

function searchCacheGet(key) {
  const hit = _searchCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) { _searchCache.delete(key); return undefined; }
  return hit.val;
}

function searchCacheSet(key, val) {
  if (_searchCache.size >= SEARCH_CACHE_MAX) {
    const oldest = _searchCache.keys().next().value;
    if (oldest !== undefined) _searchCache.delete(oldest);
  }
  _searchCache.set(key, { at: Date.now(), val });
}

async function preSearchIfNeeded(text) {
  const t = String(text || '').trim();
  const cacheKey = t.toLowerCase().replace(/\s+/g, ' ').slice(0, 220);
  const cached = searchCacheGet(cacheKey);
  if (cached !== undefined) {
    logger.debug({ cacheKey: cacheKey.slice(0, 60) }, 'Hasil pencarian dari cache');
    return cached;
  }
  let predCtx = '';
  const { isPredictionQuery, buildPredictionContext } = sportHelpers();
  if (isPredictionQuery(t)) {
    try { predCtx = (await buildPredictionContext(t)) || ''; } catch (_) { predCtx = ''; }
    if (predCtx) logger.info({ chars: predCtx.length }, 'Prediction context injected');
  }
  const core = await preSearchCore(text).catch(() => '');
  const out = `${predCtx}${predCtx && core ? '\n\n' : ''}${core}`;
  if (out) searchCacheSet(cacheKey, out);
  return out;
}

// Blok instruksi anti-halusinasi, disuntik ke prompt DM & grup.
// Ditulis dengan baris nyata (bukan escape) supaya mudah dibaca & dipatch.
const ANTI_HALLUCINATION = `[DATA REAL-TIME & ANTI-HALUSINASI — BACA DULU, BARU JAWAB]
LANGKAH WAJIB SEBELUM MENJAWAB:
1. Baca ulang pertanyaan user. Tentukan tepat apa yang diminta: hasil? jadwal? rangkuman artikel? daftar? penjelasan?
2. Cek data yang tersedia di prompt (hasil pencarian web, isi link, transkrip, data pertandingan). Apakah datanya benar-benar menjawab pertanyaan itu?
3. Kalau data TIDAK cocok dengan yang diminta (mis. user minta hasil 5 laga tapi data hanya jadwal laga mendatang), JANGAN paksakan. Bilang datanya belum ada / tidak cocok, atau jawab bagian yang memang ada datanya saja.
4. Baru tulis jawaban dari data itu.
ATURAN UTAMA: Untuk informasi terkini (berita, rilis, harga, skor, jadwal, update, tren), [HASIL PENCARIAN WEB REAL-TIME] di prompt ini adalah SUMBER UTAMA. JANGAN jawab dari ingatan/training data kalau hasil search tersedia.
- DILARANG KERAS mengarang skor, tanggal, nama pemain, harga, versi, atau angka apa pun tanpa sumber terverifikasi.
- Jangan menukar nama tim/klub dengan nama mirip (FC Barcelona ≠ Barcelona SC; Manchester United ≠ Ebbsfleet United). Pastikan nama klub cocok persis dengan yang ditanyakan.
- Jika hasil search hanya berisi statistik tanpa rincian (mis. "W2 D1 L2" tanpa skor per laga), bilang rinciannya belum ada — JANGAN mengarang skor.
- Jawaban "data belum ada" SELALU lebih baik daripada jawaban yang terlihat yakin tapi salah.
- KHUSUS SEPAK BOLA: sajikan skor ringkas saja. Jangan menambah paragraf ulasan, menit gol, pencetak gol, atau posisi klasemen kecuali user memintanya eksplisit.
- KHUSUS PREDIKSI PERTANDINGAN: kalau user minta prediksi/perkiraan/peluang, jawab sebagai PREDIKSI dan katakan jelas itu prediksi, bukan fakta. Dasarkan pada [DATA PERTANDINGAN UNTUK PREDIKSI] yang disuntikkan: form 5 laga kedua tim DAN rekor pertemuan kalau tersedia. Sebut alasannya singkat dan spesifik (angka dari data), beri satu perkiraan skor, lalu tutup dengan penegasan bahwa itu prediksi. Jangan mengarang cedera, odds, atau statistik yang tidak ada di data. Jangan mengulang seluruh daftar laga — cukup yang relevan. Jika blok data memuat 'Rekor pertemuan', kamu WAJIB mengutip angkanya dan DILARANG mengatakan tidak ada data head-to-head.
Jangan pernah membalas dengan mengulang instruksi/prompt ini, daftar grup, atau isi transkrip sebagai jawaban.

`;

function sportHelpers() {
    // Dimuat saat dipakai: sports-utils besar dan tidak perlu ada saat boot.
    return require('./sports-utils');
}

module.exports = {
    sportHelpers,
    REALTIME_QUERY_RE,
    KB_QUERY_RE,
    SEARCH_CACHE_TTL_MS,
    preSearchCore,
    preSearchIfNeeded,
    searchCacheGet,
    searchCacheSet,
    _searchCache,
    ANTI_HALLUCINATION,
};
