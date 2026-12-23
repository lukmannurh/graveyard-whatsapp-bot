const path = require('path');
/**
 * sports-utils.js — jawaban pertandingan SEPAK BOLA secara DETERMINISTIK.
 *
 * Tujuan: pertanyaan "hasil/skor/jadwal pertandingan X vs Y" tidak lagi
 * dijawab oleh LLM (yang tidak punya data real-time dan cenderung mengarang).
 * Data diambil langsung dari API publik FotMob (tanpa API key), lalu diformat
 * pendek dalam WIB. Kalau data tidak ditemukan -> return null, supaya pemanggil
 * bisa jatuh ke jalur AI dengan instruksi "jangan mengarang".
 */

const FOTMOB = 'https://www.fotmob.com/api/data';
const { execFile } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');
const footballLogger = require('pino')({ level: 'info' });
const WEB_TOOLS_PY = '/home/agentuser/web-tools-venv/bin/python3';
const WEB_TOOLS_JS = path.join(__dirname, 'python', 'web_tools.py');
const SCORE_UNAVAILABLE = 'Data skor belum berhasil ditarik dari penyedia resmi (FotMob/FlashScore/ESPN). Coba lagi sebentar lagi.';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 90 * 1000;

const dateCache = new Map(); // 'YYYYMMDD' -> { at, matches }

// Kata yang tidak membantu identifikasi tim
const STOPWORDS = new Set([
  'hasil', 'skor', 'score', 'scores', 'pertandingan', 'pertandingan', 'match', 'matches',
  'laga', 'game', 'bola', 'sepakbola', 'football', 'soccer', 'vs', 'versus', 'lawan',
  'melawan', 'main', 'bermain', 'bertanding', 'tanding', 'malam', 'ini', 'tadi', 'baru',
  'saja', 'terakhir', 'kemarin', 'hari', 'tanggal', 'jam', 'berapa', 'bagaimana', 'gimana',
  'apa', 'apakah', 'dengan', 'dan', 'yang', 'dari', 'di', 'ke', 'untuk', 'epl', 'liga',
  'league', 'premier', 'klasemen', 'jadwal', 'kickoff', 'kick', 'off', 'live', 'skorrr',
  'final', 'selesai', 'menang', 'kalah', 'seri', 'gol', 'siapa', 'tolong', 'coba', 'cek',
  'donk', 'dong', 'ya', 'yah', 'kah', 'sih', 'the', 'and', 'of',
]);

const CLUB_NOISE = new Set(['fc', 'afc', 'cf', 'sc', 'ac', 'club', 'cd', 'ud', 'fk', 'if', 'bk', 'sk']);

// Kata cakupan kompetisi/geografis — BUKAN nama klub. Tanpa ini "top" pada
// "jadwal pertandingan top eropa malam ini" resolve ke klub Belanda "TOP Oss"
// (laporan user 28 Okt 2026). Kata di sini tidak boleh dipakai sebagai
// kandidat nama tim, baik sendiri maupun sebagai frasa utuh.
const SCOPE_WORDS = new Set([
  'top', 'eropa', 'europe', 'european', 'euro', 'dunia', 'world', 'benua',
  'big', 'lima', 'five', 'ucl', 'uel', 'kompetisi', 'competition', 'turnamen',
  'tournament', 'antarklub', 'klub', 'club', 'tim', 'teams', 'negara', 'country',
]);

// Liga top Eropa (big-5): dicocokkan lewat ID FotMob, BUKAN nama liga.
// Nama "Premier League" dipakai juga oleh Belarus/Kuwait/Tanzania/Mesir —
// filter berbasis nama akan menampilkan liga yang salah.
const BIG5_LEAGUES = new Map([
  [47, 'Premier League'],
  [87, 'LaLiga'],
  [55, 'Serie A'],
  [54, 'Bundesliga'],
  [53, 'Ligue 1'],
]);

function norm(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(text) {
  return norm(text).split(' ').filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

/** Token nama tim: buang kata klub (FC/AFC/CF...) supaya "Man City" cocok "Manchester City FC" */
function teamTokens(...names) {
  const out = new Set();
  for (const n of names) {
    for (const w of tokens(n)) {
      if (CLUB_NOISE.has(w)) continue;
      out.add(w);
    }
  }
  return out;
}

function overlap(aTokens, bTokens) {
  let n = 0;
  for (const t of aTokens) if (bTokens.has(t)) n += 1;
  return n;
}

function wibDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + WIB_OFFSET_MS + offsetDays * 86400000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

function fmtWib(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).replace('.', ':') + ' WIB';
}

async function fetchJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`FotMob HTTP ${res.status}`);
  return res.json();
}

/** Ambil semua pertandingan pada satu tanggal WIB (cache 90 detik). */
async function matchesFor(dateStr) {
  const hit = dateCache.get(dateStr);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.matches;
  const data = await fetchJson(`${FOTMOB}/matches?date=${dateStr}`);
  const matches = [];
  for (const league of data.leagues || []) {
    for (const m of league.matches || []) {
      const st = m.status || {};
      matches.push({
        id: m.id || '',
        league: league.name || '',
        leagueId: Number(league.id) || 0,
        ccode: league.ccode || '',
        home: m.home?.name || '',
        homeShort: m.home?.shortName || '',
        away: m.away?.name || '',
        awayShort: m.away?.shortName || '',
        score: st.scoreStr || '',
        finished: !!st.finished,
        started: !!st.started,
        cancelled: !!st.cancelled,
        liveMinute: st.liveTime?.short || (typeof st.liveTime === 'number' ? `${st.liveTime}'` : ''),
        utcTime: st.utcTime || '',
        reason: st.reason?.short || '',
        homeScore: st.scoreStr,
      });
    }
  }
  dateCache.set(dateStr, { at: Date.now(), matches });
  if (dateCache.size > 12) dateCache.delete(dateCache.keys().next().value);
  return matches;
}

/** Cari id tim FotMob dari nama klub via endpoint suggest. */
const teamSearchCache = new Map();
const teamDocCache = new Map();

const INTENT_WORDS = new Set(['selanjutnya', 'berikutnya', 'terbaru', 'terakhirnya', 'terkahir', 'recent', 'last', 'riwayat', 'semalam', 'barusan', 'berikan', 'minta', 'carikan', 'tampilkan', 'tunjukkan', 'sebutkan', 'games', 'results', 'result', 'jadwalnya', 'hasilnya', 'skornya', 'pertandingannya', 'laganya', 'nanti', 'besok', 'adalah', 'dari', 'untuk']);

/** Buang kata perintah/angka, sisakan frasa nama klub: "5 laga terakhir man utd" -> "man utd". */
function teamPhraseFromQuery(text) {
  const words = String(text || '').toLowerCase()
    .replace(/@\S+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/^\d+$/.test(w) && !STOPWORDS.has(w) && !INTENT_WORDS.has(w));
  return words.join(' ').trim();
}

async function resolveTeamId(queryText) {
  const phrase = teamPhraseFromQuery(queryText) || norm(queryText);
  const phraseWords = phrase.split(' ').filter(Boolean);
  // Frasa yang isinya cuma kata cakupan ("top eropa", "liga champions") tidak
  // pernah menunjuk satu klub. Dulu ini berujung ke "TOP Oss".
  if (phraseWords.length && phraseWords.every((w) => SCOPE_WORDS.has(w))) return null;
  const key = phrase;
  const hit = teamSearchCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return hit.team;

  // Endpoint suggest hanya paham nama klub, bukan kalimat. Coba frasa utuh lalu makin pendek.
  const words = phrase.split(' ').filter(Boolean);
  const candidates = new Set();
  if (words.length) candidates.add(words.join(' '));                 // frasa utuh
  for (let i = 0; i < words.length; i += 1) candidates.add(words[i]); // tiap kata tunggal
  for (let n = 2; n <= 3; n += 1) {
    if (words.length >= n) {
      candidates.add(words.slice(0, n).join(' '));
      candidates.add(words.slice(-n).join(' '));
    }
  }
  const uniq = [...candidates]
    .filter(Boolean)
    .filter((c) => !c.split(' ').every((w) => SCOPE_WORDS.has(w)))
    .slice(0, 8);

  const qTokens = new Set(tokens(phrase).filter((t) => !SCOPE_WORDS.has(t)));
  const qNormAll = ` ${phrase} `;

  for (const term of uniq) {
    let data;
    try {
      data = await fetchJson(`${FOTMOB}/search/suggest?term=${encodeURIComponent(term)}&lang=en`);
    } catch (_) { continue; }
    const suggestions = [];
    const push = (arr) => { for (const s of arr || []) if (s && s.type === 'team' && s.id) suggestions.push(s); };
    if (Array.isArray(data)) for (const g of data) push(g.suggestions);
    else push(data.suggestions);
    if (!suggestions.length) continue;

    const scored = [];
    for (const s of suggestions) {
      const name = s.name || '';
      if (isReserveOrWomen(name, String(queryText).toLowerCase())) continue;
      if ([...distinctiveTokens(name)].every((t) => SCOPE_WORDS.has(t)) && [...distinctiveTokens(name)].length) continue;
      const d = overlap(distinctiveTokens(name), qTokens);
      if (d === 0) continue;
      const phraseBonus = qNormAll.includes(norm(name)) ? 3 : 0;
      scored.push({ s, rank: d + phraseBonus });
    }
    if (!scored.length) continue;
    scored.sort((a, b) => b.rank - a.rank);
    const team = { id: String(scored[0].s.id), name: scored[0].s.name, league: scored[0].s.leagueName || '' };
    teamSearchCache.set(key, { at: Date.now(), team });
    if (teamSearchCache.size > 60) teamSearchCache.delete(teamSearchCache.keys().next().value);
    return team;
  }
  return null;
}

async function fotmobTeamDoc(id) {
  const hit = teamDocCache.get(id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.doc;
  const doc = await fetchJson(`${FOTMOB}/teams?id=${encodeURIComponent(id)}`);
  teamDocCache.set(id, { at: Date.now(), doc });
  if (teamDocCache.size > 30) teamDocCache.delete(teamDocCache.keys().next().value);
  return doc;
}

/**
 * Klasemen liga deterministik dari FotMob teams endpoint.
 * Path: teams?id=<teamId> → table[0].data.table.all[]
 * Setiap entri: { name, played, wins, draws, losses, scoresStr, goalConDiff, pts, idx }
 */
const standingsCache = new Map();
const STANDINGS_TTL_MS = 5 * 60 * 1000; // 5 menit — klasemen berubah jarang

// Liga default untuk query tanpa nama tim spesifik ("klasemen liga inggris")
const DEFAULT_LEAGUE_TEAMS = {
  'liga inggris': 'manchester united', 'premier league': 'manchester united',
  'epl': 'manchester united', 'english premier league': 'manchester united',
  'england': 'manchester united', 'inggris': 'manchester united',
  'la liga': 'real madrid', 'liga spanyol': 'real madrid', 'spanyol': 'real madrid',
  'serie a': 'juventus', 'liga italia': 'juventus', 'liga italy': 'juventus',
  'italy': 'juventus', 'italia': 'juventus',
  'bundesliga': 'bayern munich', 'liga jerman': 'bayern munich', 'jerman': 'bayern munich',
  'ligue 1': 'paris saint-germain', 'liga prancis': 'paris saint-germain', 'prancis': 'paris saint-germain',
  'liga 1': 'persija jakarta', 'liga indonesia': 'persija jakarta', 'indonesia': 'persija jakarta',
  'champions league': 'arsenal', 'liga champion': 'arsenal', 'ucl': 'arsenal',
};

/**
 * Peta keluarga liga dari teks user -> nama liga di data FotMob.
 * Dipakai untuk memilih tabel yang BENAR dari doc tim: doc satu tim bisa memuat
 * beberapa tabel (mis. Premier League + Champions League), dan doc tim nasional
 * bisa memuat UEFA Nations League — bukan liga domestik yang ditanya.
 */
const LEAGUE_FAMILIES = [
  { ask: /\b(epl|premier league|liga inggris|english|england|inggris)\b/, name: /premier league/i, team: 'manchester united' },
  { ask: /\b(serie a|liga italia|liga italy|italy|italia)\b/, name: /serie a/i, team: 'juventus' },
  { ask: /\b(la liga|laliga|liga spanyol|spain|spanyol)\b/, name: /la ?liga/i, team: 'real madrid' },
  { ask: /\b(bundesliga|liga jerman|german|jerman)\b/, name: /bundesliga/i, team: 'bayern munich' },
  { ask: /\b(ligue 1|liga prancis|france|prancis)\b/, name: /ligue 1/i, team: 'paris saint-germain' },
  { ask: /\b(liga 1|liga indonesia|indonesia|bri)\b/, name: /liga 1|super league|indonesia/i, team: 'persija jakarta' },
  { ask: /\b(champions league|liga champion|ucl)\b/, name: /champions league/i, team: 'arsenal' },
  { ask: /\b(europa league|liga eropa|uel)\b/, name: /europa league/i, team: 'arsenal' },
];

function leagueFamilyFromText(lower) {
  const l = String(lower || '');
  for (const f of LEAGUE_FAMILIES) if (f.ask.test(l)) return f;
  return null;
}

function leagueRegexFromText(lower) {
  const f = leagueFamilyFromText(lower);
  return f ? f.name : null;
}

/** Buang kata seputar klasemen/nama liga; sisa = nama tim yang benar-benar disebut. */
const LEAGUE_STOPWORDS = /\b(klasemen|standing|standings|peringkat|posisi|papan|ranking|tabel|table|leaderboard|liga|league|premier|serie|ligue|bundesliga|champions|europa|ucl|uel|english|england|inggris|italy|italia|spanyol|spain|german|jerman|france|prancis|indonesia|bri|la|the|di|dari|terbaru|terakhir|sekarang|ya|dong)\b/gi;

function stripLeagueWords(text) {
  return String(text || '')
    .replace(/@\S+/g, ' ')
    .replace(LEAGUE_STOPWORDS, ' ')
    .replace(/\b\d+\b/g, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Jumlah baris pada satu entri tabel FotMob. */
function tableRows(entry) {
  const d = (entry && entry.data) || {};
  return ((d.table || {}).all) || [];
}

/**
 * Jawab jadwal/pertandingan berikutnya dari FotMob team fixtures.
 * Format mobile-friendly: tiap laga 2 baris + baris kosong pemisah.
 */
/** Jam HH:mm WIB dari ISO. */
function fmtHm(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }).replace('.', ':');
}

/**
 * Deteksi cakupan "top eropa" (big-5). Hanya berlaku bila sisa frasa setelah
 * kata perintah memang tidak menyebut klub — "top eropa" ya, "top oss" tidak.
 */
const TOP_EUROPE_RES = [
  /\b(top|big)\s*(?:5|lima|five)?\s*(?:eropa|europe|european|euro)\b/,
  /\b(?:liga|league|leagues)\s*(?:top|eropa|europe)\b/,
  /\btop\s*(?:5|lima|five)\b/,
];
function wantsTopEuropean(lower) {
  const t = norm(lower);
  if (!TOP_EUROPE_RES.some((re) => re.test(t))) return false;
  const words = teamPhraseFromQuery(lower).split(' ').filter(Boolean);
  return !words.length || words.every((w) => SCOPE_WORDS.has(w));
}

/**
 * Jadwal liga top Eropa (EPL, LaLiga, Serie A, Bundesliga, Ligue 1) untuk
 * malam ini; bila kosong, tunjukkan laga big-5 terdekat berikutnya.
 */
async function answerTopEuropeanSchedule() {
  const now = Date.now();
  const rows = [];
  for (const off of [0, 1, 2, 3]) {
    let ms = [];
    try { ms = await matchesFor(wibDateStr(off)); } catch (_) { continue; }
    for (const m of ms) {
      if (!BIG5_LEAGUES.has(m.leagueId) || m.cancelled) continue;
      const ts = Date.parse(m.utcTime);
      if (!ts) continue;
      rows.push({ ...m, ts, label: BIG5_LEAGUES.get(m.leagueId) });
    }
  }
  const horizon = now + 14 * 3600 * 1000;
  const tonight = rows
    .filter((r) => (r.started && !r.finished) || (r.ts > now && r.ts <= horizon))
    .sort((a, b) => a.ts - b.ts);
  const pool = tonight.length
    ? tonight
    : rows.filter((r) => r.ts > now).sort((a, b) => a.ts - b.ts).slice(0, 8);
  if (!pool.length) return null;

  const lines = [tonight.length ? '*Liga top Eropa — malam ini*' : '*Liga top Eropa — jadwal terdekat*', ''];
  let lastLeague = '';
  let lastDay = '';
  for (const r of pool) {
    if (!tonight.length) {
      const day = fmtDayMonth(r.utcTime);
      if (day !== lastDay) {
        if (lastDay) lines.push('');
        lines.push(`*${day}*`);
        lastDay = day;
        lastLeague = '';
      }
    }
    if (r.label !== lastLeague) {
      if (lastLeague) lines.push('');
      lines.push(`*${r.label}*`);
      lastLeague = r.label;
    }
    const pair = `${r.home} vs ${r.away}`;
    if (r.started && !r.finished) {
      lines.push(`• ${pair} — LIVE${r.score ? ` ${r.score}` : ''}`);
    } else {
      lines.push(`• ${fmtHm(r.utcTime)} · ${pair}`);
    }
  }
  // Sebutkan liga yang malam ini tidak ada laganya, supaya user tahu EPL/LaLiga
  // memang kosong dan bukan diabaikan bot.
  const present = new Set(pool.map((r) => r.label));
  const absent = [...BIG5_LEAGUES.values()].filter((l) => !present.has(l));
  if (absent.length && tonight.length) lines.push('', `Tanpa laga malam ini: ${absent.join(', ')}`);
  lines.push('', 'Sumber: FotMob');
  return lines.join('\n');
}

async function answerSchedule(text) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const lower = cleaned.toLowerCase();
  if (!/(jadwal|selanjutnya|berikutnya|upcoming|next|kapan main|belum main|pertandingan.*berikut|kapan.*main)/.test(lower)) return null;

  // "top eropa" adalah cakupan liga, bukan nama klub. Dulu "jadwal pertandingan
  // top eropa malam ini" dijawab "Jadwal TOP Oss" (klub Eerste Divisie).
  if (wantsTopEuropean(lower)) {
    const topReply = await answerTopEuropeanSchedule().catch(() => null);
    if (topReply) return topReply;
  }

  // Bersihkan kata konteks jadwal
  const cleanPhrase = cleaned.replace(/\b(jadwal|selanjutnya|berikutnya|upcoming|next|kapan|main|belum|pertandingan|laga|match|game)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  let searchPhrase = cleanPhrase || cleaned;

  // Fallback ekspansi nama klub
  let team = await resolveTeamId(searchPhrase).catch(() => null);
  if (!team) {
    const expansions = {
      'man united': 'manchester united', 'man utd': 'manchester united',
      'man city': 'manchester city', 'spurs': 'tottenham hotspur',
      'notts forest': 'nottingham forest', 'wolves': 'wolverhampton wanderers',
      'brighton': 'brighton hove albion', 'sheffield utd': 'sheffield united',
      'sheff utd': 'sheffield united', 'west ham': 'west ham united',
      'newcastle': 'newcastle united', 'leeds': 'leeds united',
    };
    const spLower = searchPhrase.toLowerCase().trim();
    for (const [short, full] of Object.entries(expansions)) {
      if (spLower === short || spLower.includes(short)) {
        team = await resolveTeamId(full).catch(() => null);
        if (team) break;
      }
    }
  }
  if (!team) return null;

  let doc;
  try { doc = await fotmobTeamDoc(team.id); } catch (_) { return null; }

  const all = (((doc.fixtures || {}).allFixtures || {}).fixtures) || [];
  const now = Date.now();
  const upcoming = all
    .filter((m) => m.status && !m.status.finished && !m.status.started && Date.parse(m.status.utcTime) > now)
    .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime))
    .slice(0, 5);

  if (!upcoming.length) return `${team.name} tidak memiliki jadwal mendatang yang tercatat.`;

  const lines = [`*Jadwal ${team.name}*`, ''];
  for (const m of upcoming) {
    const st = m.status || {};
    const league = (m.tournament && m.tournament.name) || '';
    const isHome = String((m.home || {}).id) === String(team.id);
    const opponent = isHome ? (m.away || {}).name : (m.home || {}).name;
    const venueTag = isHome ? '(H)' : '(A)';
    const cd = countdownWib(st.utcTime);
    lines.push(`${fmtDayMonth(st.utcTime)} · vs ${opponent} ${venueTag}`);
    lines.push(`${league}${cd ? ` · ${cd}` : ''}`);
    lines.push('');
  }
  lines.push('Sumber: FotMob');
  return lines.join('\n');
}

async function answerStandings(text) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const lower = cleaned.toLowerCase();

  // Hanya jawab klasemen bila user benar-benar menanyakan klasemen/peringkat.
  // Tanpa gate ini, semua pertanyaan yang menyebut tim + nama liga (mis. "kapan man united
  // terakhir menang di EPL") ikut dibalas kartu klasemen.
  if (!/(klasemen|standing|standings|peringkat|posisi|papan|ranking|tabel|table|leaderboard)/.test(lower)) return null;
  const leagueRe = leagueRegexFromText(lower);
  const fam = leagueFamilyFromText(lower);
  // "klasemen liga italy" = minta TABEL LIGA, bukan kartu satu tim: setelah kata
  // klasemen/nama liga dibuang tidak ada nama tim tersisa.
  const genericLeague = !!(fam && !stripLeagueWords(cleaned));

  const phrase = teamPhraseFromQuery(cleaned);

  // Bersihkan kata konteks klasemen dari frasa agar resolveTeamId bisa match nama klub.
  // "peringkat man united" → "man united"; "posisi arsenal premier league" → "arsenal"
  const cleanPhrase = phrase.replace(/\b(peringkat|posisi|ranking|klasemen|standing|papan|di|liga|league|premier|terbaru|terakhir|pertandingan|laga|match|matches|game|games)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  let searchPhrase = cleanPhrase || phrase;

  // Jika tidak ada nama tim tersisa (mis. "klasemen liga inggris" → "inggris"), pakai default liga
  const resolvedProbe = await resolveTeamId(searchPhrase).catch(() => null);
  if (!searchPhrase.trim() || !resolvedProbe) {
    for (const [kw, defaultTeam] of Object.entries(DEFAULT_LEAGUE_TEAMS)) {
      if (lower.includes(kw)) { searchPhrase = defaultTeam; break; }
    }
  }

  let team = await resolveTeamId(searchPhrase).catch(() => null);
  // Fallback: jika frasa bersih gagal (mis. "man united" tidak match karena distinctive
  // token hanya "manchester"), coba ekspansi kata kunci umum ke bentuk lengkap.
  if (!team) {
    const expansions = {
      'man united': 'manchester united', 'man utd': 'manchester united',
      'man city': 'manchester city', 'spurs': 'tottenham hotspur',
      'notts forest': 'nottingham forest', 'wolves': 'wolverhampton wanderers',
      'brighton': 'brighton hove albion', 'sheffield utd': 'sheffield united',
      'sheff utd': 'sheffield united', 'west ham': 'west ham united',
      'newcastle': 'newcastle united', 'leeds': 'leeds united',
    };
    const spLower = searchPhrase.toLowerCase().trim();
    for (const [short, full] of Object.entries(expansions)) {
      if (spLower === short || spLower.includes(short)) {
        team = await resolveTeamId(full).catch(() => null);
        if (team) break;
      }
    }
  }
  // Fallback terakhir: coba default liga jika searchPhrase asli gagal di-resolve
  if (!team) {
    for (const [kw, defaultTeam] of Object.entries(DEFAULT_LEAGUE_TEAMS)) {
      if (lower.includes(kw)) {
        team = await resolveTeamId(defaultTeam).catch(() => null);
        if (team) break;
      }
    }
  }

  if (!team) return null;
  if (genericLeague && fam) {
    const preset = await resolveTeamId(fam.team).catch(() => null);
    if (preset) team = preset;
  }
  const cacheKey = `standings:${team.id}:${leagueRe ? leagueRe.source : 'any'}`;
  const cached = standingsCache.get(cacheKey);
  let allTable;
  let leagueName;

  if (cached && Date.now() - cached.at < STANDINGS_TTL_MS) {
    allTable = cached.allTable;
    leagueName = cached.leagueName;
  } else {
    const doc = await fotmobTeamDoc(team.id).catch(() => null);
    if (!doc) return null;
    const tblArr = doc.table || (doc.overview && doc.overview.table);
    if (!Array.isArray(tblArr) || !tblArr.length) return null;
    // Doc satu tim bisa memuat beberapa tabel (Premier League + Champions League), dan doc
    // tim nasional bisa memuat UEFA Nations League. Pilih tabel yang sesuai liga yang ditanya.
    const wantRe = leagueRe;
    let entry = wantRe
      ? tblArr.find((e) => wantRe.test(((e.data || {}).leagueName) || ''))
      : null;
    if (!entry) {
      entry = tableRows(tblArr[0]).length
        ? tblArr[0]
        : (tblArr.slice().sort((a, b) => tableRows(b).length - tableRows(a).length)[0] || tblArr[0]);
    }
    allTable = (entry.data && entry.data.table && entry.data.table.all) || [];
    leagueName = (entry.data && entry.data.leagueName) || '';
    standingsCache.set(cacheKey, { at: Date.now(), allTable, leagueName });
    if (standingsCache.size > 20) standingsCache.delete(standingsCache.keys().next().value);
  }

  // Cek apakah user minta klasemen LIGA LENGKAP atau hanya satu tim.
  // Jika cleanPhrase tidak match nama tim di tabel (mis. "inggris"), anggap sebagai query liga generik.
  // Perluas frasa pencarian via kamus ekspansi sebelum cek match, agar "man united" tetap dikenali.
  let expandedPhrase = cleanPhrase;
  const expansionsForMatch = {
    'man united': 'manchester united', 'man utd': 'manchester united',
    'man city': 'manchester city', 'spurs': 'tottenham hotspur',
    'notts forest': 'nottingham forest', 'wolves': 'wolverhampton wanderers',
    'brighton': 'brighton hove albion', 'sheffield utd': 'sheffield united',
    'sheff utd': 'sheffield united', 'west ham': 'west ham united',
    'newcastle': 'newcastle united', 'leeds': 'leeds united',
  };
  const cpLower = cleanPhrase.toLowerCase().trim();
  for (const [short, full] of Object.entries(expansionsForMatch)) {
    if (cpLower === short || cpLower.includes(short)) { expandedPhrase = full; break; }
  }
  const qNormCheck = norm(expandedPhrase);
  const phraseMatchesTeam = allTable.some((t) => {
    const n = norm(t.name || '');
    return n.includes(qNormCheck) || qNormCheck.includes(n);
  });
  const wantsFullTable = genericLeague || /(tabel|lengkap|semua|full table|seluruh)/.test(lower)
    || !cleanPhrase.trim()
    || !phraseMatchesTeam; // frasa tidak match tim manapun = query liga generik

  if (wantsFullTable) {
    // Format mobile-friendly: satu baris per tim + baris kosong pemisah, poin saja (ringkas)
    const now = new Date();
    const dateStr = `${now.getDate()} ${['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'][now.getMonth()]} ${now.getFullYear()}`;
    const lines = [`*${leagueName}* (${dateStr})`, ''];
    for (const t of allTable) {
      const pos = String(t.idx || 0).padStart(2, ' ');
      lines.push(`${pos}. ${t.name} · ${t.pts} pts`);
      lines.push('');
    }
    lines.push('');
    lines.push('Sumber: FotMob');
    return lines.join('\n');
  }

  // Cari tim yang diminta di tabel
  // Cari tim yang diminta di tabel — gunakan expandedPhrase (hasil ekspansi kamus) agar
  // singkatan seperti "man united" tetap match dengan "Manchester United" di data FotMob.
  const qNorm = norm(expandedPhrase);
  const target = allTable.find((t) => {
    const n = norm(t.name || '');
    return n.includes(qNorm) || qNorm.includes(n);
  }) || allTable.find((t) => overlap(distinctiveTokens(t.name || ''), new Set(tokens(phrase))) >= 2);


  const pos = target.idx || 0;
  const gd = target.goalConDiff >= 0 ? `+${target.goalConDiff}` : `${target.goalConDiff}`;
  const lines = [
    `*${target.name}*`,
    `Posisi ${pos} di ${leagueName}`,
    '',
    `${target.pts} poin dari ${target.played} laga`,
    `${target.wins} menang · ${target.draws} seri · ${target.losses} kalah`,
    `Selisih gol: ${gd}`,
    '',
    'Sumber: FotMob',
  ];
  return lines.join('\n');
}

/**
 * Jawab "N laga terakhir" / "hasil ... kemarin" dari endpoint tim FotMob.
 * Deterministik: skor diambil apa adanya dari data pertandingan, tidak lewat LLM.
 */
async function answerTeamHistory(text, count) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const lower = cleaned.toLowerCase();
  const onlyYesterday = /(kemarin|semalam|yesterday)/.test(lower);
  const wantNext = /(jadwal|selanjutnya|berikutnya|upcoming|next|kapan main)/.test(lower);

  // Bersihkan kata konteks riwayat dari teks sebelum resolve tim, agar "5 pertandingan terakhir spurs"
  // menjadi "spurs" saja — bukan frasa panjang yang gagal di-resolve.
  const teamText = cleaned.replace(/\b(\d+)\s*(?:laga|pertandingan|match|game|hasil)\b/gi, ' ')
    .replace(/\b(terakhir|terbaru|recent|riwayat|kemarin|semalam|last|history)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  // Terapkan ekspansi singkatan klub sebelum resolve, karena resolveTeamId tidak punya kamus ini.
  const expansionsHist = {
    'man united': 'manchester united', 'man utd': 'manchester united',
    'man city': 'manchester city', 'spurs': 'tottenham hotspur',
    'notts forest': 'nottingham forest', 'wolves': 'wolverhampton wanderers',
    'brighton': 'brighton hove albion', 'sheffield utd': 'sheffield united',
    'sheff utd': 'sheffield united', 'west ham': 'west ham united',
    'newcastle': 'newcastle united', 'leeds': 'leeds united',
  };
  let resolvedText = teamText;
  const ttLower = teamText.toLowerCase().trim();
  for (const [short, full] of Object.entries(expansionsHist)) {
    if (ttLower === short || ttLower.includes(short)) { resolvedText = full; break; }
  }
  const team = await resolveTeamId(resolvedText).catch(() => null);
  if (!team) return null;
  let doc;
  try { doc = await fotmobTeamDoc(team.id); } catch (_) { return null; }

  const all = (((doc.fixtures || {}).allFixtures || {}).fixtures) || [];
  const now = Date.now();
  let finished = all
    .filter((m) => m.status && m.status.finished && m.status.scoreStr && Date.parse(m.status.utcTime) < now)
    .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime));

  if (onlyYesterday) {
    const y = wibDateStr(-1);
    finished = finished.filter((m) => wibDateStrToStr(m.status.utcTime) === y);
  }
  // Kalau user menyebut kompetisi ("5 laga terakhir man united di EPL"), jangan campur UCL/domestik.
  const histLeague = leagueFilterFromText(lower);
  if (histLeague) {
    const only = finished.filter((m) => histLeague.test((m.tournament || {}).name));
    if (only.length) finished = only;
  }
  if (!finished.length) return null;

  const picked = onlyYesterday ? finished.slice(-count) : finished.slice(-count);
  picked.reverse(); // terbaru di atas

  const lines = [];
  let won = 0, drawn = 0, lost = 0, gf = 0, ga = 0;
  picked.forEach((m) => {
    const st = m.status || {};
    const isHome = String((m.home || {}).id) === team.id;
    const score = String(st.scoreStr || '');
    const parts = score.split('-').map((v) => parseInt(v.trim(), 10));
    const us = isHome ? parts[0] : parts[1];
    const them = isHome ? parts[1] : parts[0];
    let mark = 'seri';
    if (Number.isFinite(us) && Number.isFinite(them)) {
      if (us > them) { won += 1; mark = 'menang'; }
      else if (us < them) { lost += 1; mark = 'kalah'; }
      else { drawn += 1; }
      gf += us; ga += them;
    }
    const rival = isHome ? (m.away || {}).name : (m.home || {}).name;
    const league = (m.tournament && m.tournament.name) || '';
    const scoreTxt = Number.isFinite(us) && Number.isFinite(them) ? `${us}-${them}` : score;
    const pen = penaltyInfo(m);
    const penTxt = pen ? ` (pen ${isHome ? pen.ph : pen.pa}-${isHome ? pen.pa : pen.ph})` : '';
    const markCap = mark.charAt(0).toUpperCase() + mark.slice(1);
    lines.push(`${fmtDayMonth(st.utcTime)} · ${markCap} ${scoreTxt}${penTxt} vs ${rival}${league ? ` (${league})` : ''}`);
  });

  // Selalu tampilkan sesuai jumlah yang diminta user (maks 10). Jangan dipotong demi kosmetik.
  const shown = lines.slice(0, Math.min(count, 10));
  const out = [`${team.name} - ${shown.length} laga terakhir`];

  let nextLine = '';
  if (wantNext) {
    const upcoming = all
      .filter((m) => m.status && !m.status.finished && !m.status.started && Date.parse(m.status.utcTime) > now)
      .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime))[0];
    if (upcoming) {
      const st = upcoming.status || {};
      const cd = countdownWib(st.utcTime);
      noteKickoff(st.utcTime);
      nextLine = `Berikutnya: ${(upcoming.home || {}).name} vs ${(upcoming.away || {}).name} · ${fmtWibShort(st.utcTime)}${cd ? ` (${cd})` : ''}`;
    }
  }

  out.push('');
  if (nextLine) { out.push(nextLine); out.push(''); }
  out.push(...shown);
  out.push('');
  out.push(trenLine(won, drawn, lost, gf, ga));
  out.push('Sumber: FotMob');
  return out.join('\n');
}

/** Info adu penalti: FotMob menaruh skor akhir (post-shootout) di home/away.score,
 *  sedangkan status.scoreStr menyimpan skor 90/120 menit. Tanpa ini, laga yang
 *  ditentukan lewat penalti tampil seolah "seri" (mis. Fleetwood 1-1 Arsenal
 *  padahal Arsenal gugur 4-6). */
function penaltyInfo(m) {
  const st = m.status || {};
  const reason = st.reason && st.reason.short ? String(st.reason.short) : '';
  if (!/pen/i.test(reason)) return null;
  // Sumber otoritatif: matchDetails -> status.reason.penalties = [home, away]
  const arr = st.reason && Array.isArray(st.reason.penalties) ? st.reason.penalties : null;
  if (arr && arr.length === 2) return { ph: arr[0], pa: arr[1] };
  // Fallback: di endpoint tim, home/away.score = skor akhir (regulasi + shootout),
  // jadi skor penalti = skor akhir - skor regulasi (scoreStr).
  const hs = (m.home || {}).score;
  const as_ = (m.away || {}).score;
  const parts = String(st.scoreStr || '').split('-').map((v) => parseInt(v.trim(), 10));
  if (!Number.isFinite(hs) || !Number.isFinite(as_)) return null;
  if (!Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null;
  if (hs === parts[0] && as_ === parts[1]) return null;
  const ph = hs - parts[0];
  const pa = as_ - parts[1];
  if (ph < 0 || pa < 0) return null;
  return { ph, pa };
}

/**
 * "Semalam/kemarin" = SATU laga terakhir yang sudah selesai, bukan daftar riwayat.
 * Dulu kata "semalam" ikut memicu wantsHistory sehingga user yang bertanya hasil
 * laga tadi malam menerima "10 laga terakhir".
 */
async function answerLastNightMatch(text) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const teamText = cleaned
    .replace(/\b\d+\s*(?:laga|pertandingan|match|game|hasil)\b/gi, ' ')
    .replace(/\b(terakhir|terbaru|recent|riwayat|kemarin|semalam|tadi malam|last|history|night|yesterday|hasilnya|skornya|pertandingannya)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!teamText) return null;
  const team = await resolveTeamId(teamText).catch(() => null);
  if (!team) return null;

  const doc = await fotmobTeamDoc(team.id).catch(() => null);
  if (!doc) return null;
  const all = (((doc.fixtures || {}).allFixtures || {}).fixtures) || [];
  const now = Date.now();
  const finished = all
    .filter((m) => m.status && m.status.finished && Date.parse(m.status.utcTime) < now)
    .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime));
  if (!finished.length) return null;

  // Prioritas: laga dengan kickoff <= 36 jam lalu (mencakup laga 03:00 WIB).
  const recent = finished.filter((m) => now - Date.parse(m.status.utcTime) <= 36 * 3600 * 1000);
  const m = (recent.length ? recent : finished).slice(-1)[0];
  const st = m.status || {};
  const isHome = String((m.home || {}).id) === String(team.id);
  const opp = isHome ? (m.away || {}).name : (m.home || {}).name;
  const comp = (m.tournament || {}).name || '';
  const parts = String(st.scoreStr || '').split('-').map((v) => parseInt(v.trim(), 10));
  const us = isHome ? parts[0] : parts[1];
  const them = isHome ? parts[1] : parts[0];
  const pen = penaltyInfo(m);

  const out = [`${team.name} - laga terakhir`];
  out.push('');
  out.push(`${fmtWibShort(st.utcTime)}${comp ? ` · ${comp}` : ''}`);
  out.push(`vs ${opp}: ${Number.isFinite(us) ? `${us}-${them}` : st.scoreStr || '-'}${pen ? ` (pen ${isHome ? pen.ph : pen.pa}-${isHome ? pen.pa : pen.ph})` : ''}`);
  out.push('');
  if (Number.isFinite(us) && Number.isFinite(them)) {
    if (pen) {
      const menangPen = isHome ? pen.ph > pen.pa : pen.pa > pen.ph;
      out.push(`Hasil: ${us === them ? 'seri' : us > them ? 'menang' : 'kalah'} di waktu normal, ` +
               `${menangPen ? 'menang' : 'kalah'} adu penalti (${isHome ? pen.ph : pen.pa}-${isHome ? pen.pa : pen.ph}).`);
    } else {
      out.push(`Hasil: ${us > them ? 'menang' : us < them ? 'kalah' : 'seri'} ${us}-${them} vs ${opp}.`);
    }
  }
  out.push('');
  out.push('Sumber: FotMob');
  return out.join('\n');
}

/** Kompetisi cup yang bisa dijawab langsung dari endpoint liga FotMob. */
const CUP_LEAGUES = [
  { re: /(carabao|efl\s*cup|league\s*cup|piala\s*liga)/i, id: 133, label: 'EFL Cup (Carabao Cup)' },
];

/** Skor adu penalti dari matchDetails (otoritatif). */
async function cupPenaltyFromDetails(matchId) {
  const md = await fotmobMatchDetails(matchId).catch(() => null);
  const st = md && md.header && md.header.status;
  const r = st && st.reason;
  if (r && Array.isArray(r.penalties) && r.penalties.length === 2) {
    return { ph: r.penalties[0], pa: r.penalties[1], loser: st.whoLostOnPenalties || null };
  }
  return null;
}

/**
 * "Hasil + jadwal <cup>" -> hasil satu babak terakhir + jadwal berikutnya, satu laga
 * per baris dengan jarak antar bagian agar terbaca di WhatsApp mobile.
 */
async function answerCupResultsAndSchedule(text) {
  const lower = String(text || '').toLowerCase();
  const wantsResult = /(hasil|results?|skor|score|menang|kalah|gugur)/.test(lower);
  const wantsSchedule = /(jadwal|fixtures?|schedule|berikutnya|selanjutnya|akan main)/.test(lower);
  if (!wantsResult && !wantsSchedule) return null;
  const cup = CUP_LEAGUES.find((c) => c.re.test(lower));
  if (!cup) return null;

  const doc = await fetchJson(`https://www.fotmob.com/api/data/leagues?id=${cup.id}`).catch(() => null);
  const all = ((doc || {}).fixtures || {}).allMatches || [];
  if (!all.length) return null;

  const now = Date.now();
  const finished = all
    .filter((m) => m.status && m.status.finished && Date.parse(m.status.utcTime) <= now)
    .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime));
  const upcoming = all
    .filter((m) => m.status && !m.status.finished && !m.status.started && Date.parse(m.status.utcTime) > now)
    .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime))
    .slice(0, 8);

  const out = [`*${cup.label}*`];

  if (wantsResult && finished.length) {
    const lastRound = String(finished[finished.length - 1].roundName || '');
    const rows = finished.filter((m) => String(m.roundName || '') === lastRound);
    out.push('', `*Hasil terbaru*`, '');
    for (const m of rows) {
      const score = String((m.status || {}).scoreStr || '').replace(/\s*-\s*/, '-').trim();
      const reason = ((m.status || {}).reason || {}).short || '';
      let pen = null;
      if (/pen/i.test(reason)) pen = await cupPenaltyFromDetails(m.id);
      out.push(`• ${(m.home || {}).name} ${score} ${(m.away || {}).name}${pen ? ` (pen ${pen.ph}-${pen.pa}${pen.loser ? `, ${pen.loser} gugur` : ''})` : ''}`);
    }
    out.push('');
  }

  if (wantsSchedule && upcoming.length) {
    out.push('*Jadwal berikutnya*', '');
    let lastDay = '';
    for (const m of upcoming) {
      const day = fmtDayMonth(m.status.utcTime);
      if (day !== lastDay) {
        if (lastDay) out.push('');
        out.push(`_${day}_`);
        lastDay = day;
      }
      out.push(`• ${wibTimeOnly(m.status.utcTime)} — ${(m.home || {}).name} vs ${(m.away || {}).name}`);
    }
    out.push('');
  }

  out.push('Sumber: FotMob');
  return out.join('\n');
}

/** Baris tren ringkas tapi enak dibaca: "4 menang, 1 seri, 2 kalah | Gol 17-8". */
function trenLine(won, drawn, lost, gf, ga) {
  const parts = [];
  if (won) parts.push(`${won} menang`);
  if (drawn) parts.push(`${drawn} seri`);
  if (lost) parts.push(`${lost} kalah`);
  return `Tren: ${parts.length ? parts.join(', ') : 'tanpa hasil'} | Gol ${gf}-${ga}`;
}

/** Peta kompetisi yang sering ditanya; null = semua kompetisi. */
const CLUB_EXPANSIONS = {
  'man united': 'manchester united', 'man utd': 'manchester united',
  'man city': 'manchester city', 'spurs': 'tottenham hotspur',
  'notts forest': 'nottingham forest', 'wolves': 'wolverhampton wanderers',
  'brighton': 'brighton hove albion', 'sheffield utd': 'sheffield united',
  'sheff utd': 'sheffield united', 'west ham': 'west ham united',
  'newcastle': 'newcastle united', 'leeds': 'leeds united',
};

function leagueFilterFromText(lower) {
  const l = String(lower || '');
  if (/\b(epl|premier league|liga inggris|english premier)\b/.test(l)) {
    return { label: 'Premier League', test: (t) => /premier league/i.test(t || '') };
  }
  if (/(champions league|liga champion|\bucl\b)/.test(l)) {
    return { label: 'Champions League', test: (t) => /champions league/i.test(t || '') };
  }
  if (/(europa league|liga eropa|\buel\b)/.test(l)) {
    return { label: 'Europa League', test: (t) => /europa league/i.test(t || '') };
  }
  return null;
}

/** Resolve tim dari teks pertanyaan bebas ("kapan man united terakhir menang di EPL"). */
async function resolveTeamFromQuery(text) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const stripped = cleaned
    .replace(/\b(kapan|kapankah|terakhir|terkahir|kali|menang|menangnya|kemenangan|win|wins|won|terakhirnya|di|dalam|pada|epl|premier|league|liga|inggris|ucl|champions|europa|eropa|sekarang|sih|ya|dong)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!stripped) return null;
  let candidate = stripped;
  const sLower = stripped.toLowerCase();
  for (const [short, full] of Object.entries(CLUB_EXPANSIONS)) {
    if (sLower === short || sLower.includes(short)) { candidate = full; break; }
  }
  return resolveTeamId(candidate).catch(() => null);
}

/**
 * Jawab "kapan <tim> terakhir menang [di <kompetisi>]" secara deterministik.
 * Mengembalikan null bila bukan pola pertanyaan ini atau data tidak tersedia.
 */
async function answerLastWin(text) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const lower = cleaned.toLowerCase();
  const team = await resolveTeamFromQuery(cleaned);
  if (!team) return null;
  let doc;
  try { doc = await fotmobTeamDoc(team.id); } catch (_) { return null; }

  const all = (((doc.fixtures || {}).allFixtures || {}).fixtures) || [];
  const now = Date.now();
  const finished = all
    .filter((m) => m.status && m.status.finished && m.status.scoreStr && Date.parse(m.status.utcTime) < now)
    .sort((a, b) => Date.parse(b.status.utcTime) - Date.parse(a.status.utcTime)); // terbaru dulu
  if (!finished.length) return null;

  const lf = leagueFilterFromText(lower);
  const pool = lf ? finished.filter((m) => lf.test((m.tournament || {}).name)) : finished;
  if (!pool.length) return null;
  const readScore = (m) => {
    const isHome = String((m.home || {}).id) === team.id;
    const parts = String(m.status.scoreStr || '').split('-').map((v) => parseInt(v.trim(), 10));
    const us = isHome ? parts[0] : parts[1];
    const them = isHome ? parts[1] : parts[0];
    return { isHome, us, them, rival: isHome ? (m.away || {}).name : (m.home || {}).name };
  };

  let winIdx = -1;
  let winInfo = null;
  for (let i = 0; i < pool.length; i += 1) {
    const s = readScore(pool[i]);
    if (!Number.isFinite(s.us) || !Number.isFinite(s.them)) continue;
    if (s.us > s.them) { winIdx = i; winInfo = { ...s, m: pool[i] }; break; }
  }

  const scopeLabel = lf ? lf.label : 'semua kompetisi';
  if (winIdx < 0) {
    return `*${team.name}*\nBelum ada kemenangan di ${scopeLabel} pada data yang tersedia (${pool.length} laga terakhir semuanya seri/kalah).\n\nSumber: FotMob`;
  }

  const st = winInfo.m.status || {};
  // Label kompetisi HARUS dari laga kemenangan itu sendiri, bukan dari laga terbaru.
  // Bug lama: laga terbaru (EPL) dipakai sebagai label, padahal kemenangan terakhir terjadi di UCL.
  const winComp = ((winInfo.m.tournament || {}).name) || (lf ? lf.label : 'kompetisi ini');
  const scoreTxt = `${winInfo.us}-${winInfo.them}`;
  const venue = winInfo.isHome ? 'kandang' : 'tandang';
  const lines = [`*${team.name}*`, ''];
  lines.push(`Menang terakhir${lf ? ` di ${lf.label}` : ' (semua kompetisi)'}: ${fmtDayMonthYear(st.utcTime)}`);
  lines.push(`${winComp} · vs ${winInfo.rival} (${venue}) ${scoreTxt}`);
  if (winIdx > 0) {
    let w = 0, d = 0, l = 0;
    for (let i = 0; i < winIdx; i += 1) {
      const s = readScore(pool[i]);
      if (!Number.isFinite(s.us) || !Number.isFinite(s.them)) continue;
      if (s.us > s.them) w += 1; else if (s.us < s.them) l += 1; else d += 1;
    }
    const bits = [];
    if (w) bits.push(`${w} menang`);
    if (d) bits.push(`${d} seri`);
    if (l) bits.push(`${l} kalah`);
    lines.push(`Sejak itu: ${winIdx} laga ${scopeLabel}${bits.length ? ` (${bits.join(', ')})` : ''}`);
  } else {
    lines.push(`Itu laga ${winComp} terakhir yang sudah selesai.`);
  }
  lines.push('');
  lines.push(`Sumber: FotMob`);
  return lines.join('\n');
}

/** Hitung mundur ke kick-off: "dalam 1 hari 3 jam 42 menit". */
function countdownWib(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  let diff = t - Date.now();
  if (diff <= 0) return '';
  const day = Math.floor(diff / 86400000); diff -= day * 86400000;
  const hour = Math.floor(diff / 3600000); diff -= hour * 3600000;
  const min = Math.floor(diff / 60000); diff -= min * 60000;
  const sec = Math.floor(diff / 1000);
  if (day > 0) return `dalam ${day} hari ${hour} jam ${min} menit`;
  if (hour > 0) return `dalam ${hour} jam ${min} menit`;
  if (min > 0) return `dalam ${min} menit ${sec} detik`;
  return `dalam ${sec} detik`;
}

/** Tanggal + tahun WIB: "21 Mar 2026". */
function fmtDayMonthYear(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', year: 'numeric' }).replace('.', '');
}

/** Tanggal pendek WIB: "21 Okt". */
function fmtDayMonth(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short' }).replace('.', '');
}

/** Format tanggal-jam ringkas WIB: "25 Okt 21:00 WIB". */
function fmtWibShort(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).replace('.', ':').replace(',', '') + ' WIB';
}

/** Jam WIB saja ("02:45 WIB") — dipakai saat tanggal sudah jadi header grup. */
function wibTimeOnly(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false,
  }).replace('.', ':') + ' WIB';
}

/** Jalankan web_tools.py (search / extract) tanpa shell. */
function runWebTools(args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    execFile(WEB_TOOLS_PY, [WEB_TOOLS_JS, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? '' : String(stdout || ''));
    });
  });
}

/**
 * Ambil skor dari teks bebas (snippet search / halaman FlashScore-Sofascore).
 * Wajib: nama klub harus cocok pada kata distintif, skor harus pola angka nyata.
 */
function parseMatchesFromText(blob, teamPhrase, count) {
  const dist = distinctiveTokens(teamPhrase);
  if (!dist.length) return [];
  const rows = [];
  const seen = new Set();
  const re = /([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.'’\- ]{2,32}?)\s+(\d{1,2})\s*[-:–]\s*(\d{1,2})\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.'’\- ]{2,32})/g;
  let m;
  while ((m = re.exec(blob)) !== null) {
    const home = m[1].trim();
    const away = m[4].trim();
    const hs = parseInt(m[2], 10);
    const as = parseInt(m[3], 10);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
    const hTok = new Set(tokens(home));
    const aTok = new Set(tokens(away));
    const hitHome = dist.some((t) => hTok.has(t));
    const hitAway = dist.some((t) => aTok.has(t));
    if (!hitHome && !hitAway) continue;
    const key = `${norm(home)}|${hs}-${as}|${norm(away)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const isHome = hitHome;
    rows.push({ us: isHome ? hs : as, them: isHome ? as : hs, rival: isHome ? away : home });
    if (rows.length >= count) break;
  }
  return rows;
}

/** Fallback 1: ESPN public API (terstruktur, tanpa API key). */
const ESPN_LEAGUES = {
  'eng.1': 'Premier League', 'esp.1': 'LaLiga', 'ita.1': 'Serie A', 'ger.1': 'Bundesliga',
  'fra.1': 'Ligue 1', 'uefa.champions': 'Champions League', 'uefa.europa': 'Europa League',
  'ned.1': 'Eredivisie', 'por.1': 'Liga Portugal', 'usa.1': 'MLS',
  'uefa.conference': 'Conference League', 'eng.fa': 'FA Cup', 'eng.league_cup': 'League Cup',
};

async function answerTeamHistoryESPN(teamPhrase, count) {
  const phrase = String(teamPhrase || '').trim();
  if (!phrase) return null;
  let search;
  try {
    search = await fetchJson(`https://site.api.espn.com/apis/common/v3/search?query=${encodeURIComponent(phrase)}&limit=8`);
  } catch (_) { return null; }
  const items = (search.items || []).filter((it) => it.type === 'team' && it.id && it.league);
  if (!items.length) return null;

  const dist = distinctiveTokens(phrase);
  const qNormAll = ` ${norm(phrase)} `;
  const ranked = [];
  for (const it of items) {
    const name = it.displayName || '';
    if (isReserveOrWomen(name, phrase.toLowerCase())) continue;
    const d = overlap(distinctiveTokens(name), new Set(tokens(phrase)));
    if (d === 0) continue;
    ranked.push({ it, rank: d + (qNormAll.includes(norm(name)) ? 3 : 0) });
  }
  if (!ranked.length) return null;
  ranked.sort((a, b) => b.rank - a.rank);
  const { it } = ranked[0];

  // ESPN memisahkan kompetisi per slug: liga domestik + Eropa. Ambil semuanya lalu gabung.
  const slugs = [...new Set([it.league, 'uefa.champions', 'uefa.europa', 'uefa.conference', 'eng.fa', 'eng.league_cup'])];
  const merged = [];
  const seenIds = new Set();
  // Paralel: sebelumnya berurutan, satu liga yang menggantung menahan 8 detik.
  const settled = await Promise.allSettled(slugs.map((slug) => fetchJson(
    `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams/${it.id}/schedule`,
    4000,
  ).then((doc) => ({ slug, doc }))));
  const missedSlugs = settled.map((res, i) => (res.status === 'fulfilled' && res.value ? null : slugs[i])).filter(Boolean);
  if (missedSlugs.length) footballLogger.warn({ team: phrase, missedSlugs }, 'ESPN: sebagian liga gagal ditarik, daftar laga bisa kurang lengkap');
  for (const res of settled) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const { slug, doc: sched } = res.value;
    for (const e of (sched.events || [])) {
      const comp = (e.competitions || [])[0] || {};
      if (!comp.status || !comp.status.type || !comp.status.type.completed) continue;
      const key = String(e.id || `${e.date}-${slug}`);
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      merged.push({ ...e, _slug: slug });
    }
  }
  const events = merged.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  if (!events.length) return null;
  if (!events.length) return null;

  const leagueName = ESPN_LEAGUES[it.league] || it.league;
  let won = 0, drawn = 0, lost = 0, gf = 0, ga = 0;
  const lines = [];
  for (const e of events.slice(0, Math.min(count, 10))) {
    const comp = (e.competitions || [])[0] || {};
    const comps = comp.competitors || [];
    const mine = comps.find((c) => String((c.team || {}).id) === String(it.id));
    const other = comps.find((c) => String((c.team || {}).id) !== String(it.id));
    if (!mine || !other) continue;
    const us = parseInt(String((mine.score || {}).value ?? ''), 10);
    const them = parseInt(String((other.score || {}).value ?? ''), 10);
    if (!Number.isFinite(us) || !Number.isFinite(them)) continue;
    let mark = 'seri';
    if (us > them) { won += 1; mark = 'menang'; }
    else if (us < them) { lost += 1; mark = 'kalah'; }
    else { drawn += 1; }
    gf += us; ga += them;
    const markCap = mark.charAt(0).toUpperCase() + mark.slice(1);
    const compName = ESPN_LEAGUES[e._slug] || leagueName;
    lines.push(`${fmtDayMonth(e.date)} · ${markCap} ${us}-${them} vs ${(other.team || {}).displayName} (${compName})`);
  }
  if (!lines.length) return null;
  return [
    `${it.displayName} - ${lines.length} laga terakhir`,
    '',
    ...lines,
    '',
    trenLine(won, drawn, lost, gf, ga),
    'Sumber: ESPN',
  ].join('\n');
}

/** Fallback 2: ddgs + ekstraksi halaman, tanpa LLM. */
async function answerTeamHistoryWeb(teamPhrase, count) {
  const team = String(teamPhrase || '').trim();
  if (!team) return null;
  const query = `hasil ${count} pertandingan terakhir ${team} flashscore sofascore`;
  const raw = await runWebTools(['search', query, '5']);
  if (!raw) return null;
  let results = [];
  try { results = JSON.parse(raw); } catch (_) { return null; }
  if (!Array.isArray(results) || !results.length) return null;

  const parts = [results.map((r) => `${r.title || ''} ${r.snippet || ''}`).join('\n')];
  const PRIORITY = [/flashscore/i, /sofascore/i, /statmuse/i, /espn\./i, /soccerway/i, /worldfootball/i];
  for (const re of PRIORITY) {
    const hit = results.find((r) => re.test(r.url || ''));
    if (!hit) continue;
    const txt = await runWebTools(['extract', hit.url, '4000'], 30000);
    if (txt && txt.length > 600 && !txt.includes('extraction failed')) { parts.push(txt); break; }
  }

  const rows = parseMatchesFromText(parts.join('\n'), team, count);
  if (rows.length < 2) return null; // bukti terlalu tipis → jangan tampilkan

  let won = 0, drawn = 0, lost = 0, gf = 0, ga = 0;
  const lines = rows.map((r) => {
    let mark = 'seri';
    if (r.us > r.them) { won += 1; mark = 'menang'; }
    else if (r.us < r.them) { lost += 1; mark = 'kalah'; }
    else { drawn += 1; }
    gf += r.us; ga += r.them;
    const markCap = mark.charAt(0).toUpperCase() + mark.slice(1);
    return `${markCap} ${r.us}-${r.them} vs ${r.rival}`;
  });
  return [
    `${team} - ${rows.length} laga terakhir`,
    '',
    ...lines,
    '',
    trenLine(won, drawn, lost, gf, ga),
    'Sumber: FlashScore/DDG',
  ].join('\n');
}

/** Format tanggal lengkap WIB: "21 Okt 2026, 23:45 WIB". */
function fmtWibFull(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const s = d.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).replace('.', ':');
  return `${s} WIB`;
}

/** Tanggal WIB (YYYYMMDD) dari sebuah ISO timestamp. */
function wibDateStrToStr(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const w = new Date(d.getTime() + WIB_OFFSET_MS);
  return `${w.getUTCFullYear()}${String(w.getUTCMonth() + 1).padStart(2, '0')}${String(w.getUTCDate()).padStart(2, '0')}`;
}

function isFootballQuery(text) {
  const t = String(text || '').toLowerCase();
  // Klasemen/standing punya handler sendiri (answerStandings), jangan ditolak di sini.
  if (/klasemen|standing|papan peringkat/.test(t)) return true;
  if (!/(hasil|skor|score|pertandingan|match|laga|bertanding|jadwal|kick.?off|vs|lawan|melawan)/.test(t)) return false;
  return true;
}

/** Tim muda / tim putri hanya dipakai kalau user menyebutnya eksplisit. */
function isReserveOrWomen(name, queryLower) {
  const n = String(name || '').toLowerCase();
  const wantsWomen = /(wanita|putri|women|wsl|\bw\b)/.test(queryLower);
  const wantsYouth = /(u1[5-9]|u2[0-3]|youth|junior|muda|akademi)/.test(queryLower);
  if (!wantsWomen && (/\((w|women)\)|\bwomen\b|\bwsl\b/.test(n))) return true;
  if (!wantsYouth && (/\bu1[5-9]\b|\bu2[0-3]\b|\byouth\b|\bjuniors?\b/.test(n))) return true;
  return false;
}

/**
 * Kata yang ada di banyak nama klub ("united", "city", "real"...). Cocok hanya
 * di kata seperti ini TIDAK cukup untuk menyimpulkan tim — "Manchester United"
 * tidak boleh ketemu "Ebbsfleet United".
 */
const GENERIC_TEAM_WORDS = new Set([
  'united', 'city', 'town', 'rovers', 'athletic', 'atletico', 'athletico', 'real',
  'sporting', 'sport', 'club', 'county', 'wanderers', 'albion', 'rangers', 'celtic',
  'inter', 'racing', 'olympique', 'dynamo', 'dinamo', 'stade', 'deportivo', 'nacional',
]);
function distinctiveTokens(...names) {
  const out = new Set();
  for (const n of names) {
    for (const w of tokens(n)) {
      if (CLUB_NOISE.has(w) || GENERIC_TEAM_WORDS.has(w)) continue;
      out.add(w);
    }
  }
  return out;
}

/**
 * Bonus kualifier klub: "FC Barcelona" vs "Barcelona SC" punya token identik
 * karena `fc`/`sc` masuk CLUB_NOISE. Kalau user menyebut kualifier yang sama
 * dengan nama tim, beri bonus supaya klub yang benar menang.
 */
const CLUB_QUALIFIERS = ['fc', 'sc', 'cf', 'ac', 'cd', 'afc', 'ssc', 'ca', 'as', 'sv', 'fk'];
function qualifierBonus(teamName, queryLower) {
  const tn = String(teamName || '').toLowerCase();
  let bonus = 0;
  const qHasAny = CLUB_QUALIFIERS.some((q) => new RegExp(`\\b${q}\\b`).test(queryLower));
  for (const q of CLUB_QUALIFIERS) {
    const qHas = new RegExp(`\\b${q}\\b`).test(queryLower);
    const tHas = new RegExp(`\\b${q}\\b`).test(tn);
    if (qHas && tHas) bonus += 6;
    // User tak menyebut kualifier apa pun, tapi tim punya kualifier → kecilkan skor
    else if (!qHasAny && tHas) bonus -= 2;
  }
  return bonus;
}

function cleanMinute(value) {
  const digits = String(value || '').replace(/[^\d]/g, '');
  return digits ? `${digits}'` : '';
}

function describe(match) {
  const score = match.score || '0 - 0';
  if (match.finished) return `${match.home} ${score} ${match.away}\nStatus: selesai (full time)`;
  if (match.started) return `${match.home} ${score} ${match.away}\nStatus: sedang berjalan${cleanMinute(match.liveMinute) ? ` (${cleanMinute(match.liveMinute)})` : ''}`;
  if (match.cancelled) return `${match.home} vs ${match.away}\nStatus: dibatalkan`;
  return `${match.home} vs ${match.away}\nStatus: belum kick-off`;
}

function render(match, { header } = {}) {
  const lines = [];
  lines.push(header || `${match.league}${match.finished ? ' · FT' : ''}`);
  lines.push(describe(match));
  if (match.finished && match.utcTime) lines.push(`Kick-off: ${fmtWib(match.utcTime)}`);
  if (!match.finished && !match.started && match.utcTime) {
    const cd = countdownWib(match.utcTime);
    noteKickoff(match.utcTime);
    lines.push(`Kick-off: ${fmtWib(match.utcTime)}${cd ? ` (${cd})` : ''}`);
  }
  lines.push('Sumber: FotMob (data langsung, bukan tebakan)');
  return lines.join('\n');
}

/** Daftar pemain cedera dari dokumen tim FotMob (squad[].members[].injured). */
function injuriesFor(doc, limit = 3) {
  const groups = (((doc || {}).squad || {}).squad) || [];
  let total = 0;
  let hasData = false;
  const names = [];
  for (const g of groups) {
    for (const m of (g.members || [])) {
      hasData = true;
      if (!m || !m.injured) continue;
      total += 1;
      const role = (m.role && m.role.key) || '';
      if (m.name && !role.includes('coach')) names.push(m.name);
    }
  }
  return { total, names: names.slice(0, limit), hasData };
}

/** Baris ringkas cedera untuk output. */
function injuryLine(label, doc) {
  const { total, names, hasData } = injuriesFor(doc);
  if (!hasData) return `${label}: data cedera tidak tersedia`;
  if (!total) return `${label}: tidak ada pemain cedera tercatat`;
  return `${label}: ${total} pemain absen${names.length ? ` (${names.join(', ')}${total > names.length ? ', dll' : ''})` : ''}`;
}

/** Deteksi permintaan PREDIKSI (bukan data, jadi jangan dijawab sebagai fixture). */
function isPredictionQuery(text) {
  const t = String(text || '').toLowerCase();
  return /(prediksi|prediction|predict|tebak(an)?\s*skor|perkiraan skor|forecast|peluang|odds|siapa (yang )?(menang|bakal menang|akan menang)|bakal menang|akan menang|prospek|analisa laga|analisis laga|preview laga)/.test(t);
}

/** Cache detail pertandingan (untuk head-to-head). */
const matchDetailCache = new Map();
async function fotmobMatchDetails(matchId) {
  const key = String(matchId || '');
  if (!key) return null;
  const hit = matchDetailCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.doc;
  const doc = await fetchJson(`${FOTMOB}/matchDetails?matchId=${encodeURIComponent(key)}`);
  matchDetailCache.set(key, { at: Date.now(), doc });
  if (matchDetailCache.size > 30) matchDetailCache.delete(matchDetailCache.keys().next().value);
  return doc;
}

/** Laga selesai terakhir sebuah tim (dokumen FotMob), urut terbaru dulu. */
function lastFinished(doc, count) {
  const all = (((doc.fixtures || {}).allFixtures || {}).fixtures) || [];
  return all
    .filter((m) => m.status && m.status.finished && m.status.scoreStr && Date.parse(m.status.utcTime) < Date.now())
    .sort((a, b) => Date.parse(b.status.utcTime) - Date.parse(a.status.utcTime))
    .slice(0, count);
}

/**
 * Rata-rata gol berbobot recency dari sekumpulan laga.
 * Laga terbaru bobot paling besar supaya form terkini dominan.
 */
function teamRates(matches, teamId, side) {
  const rows = [];
  for (const m of matches) {
    const st = m.status || {};
    if (!st.finished || !st.scoreStr) continue;
    const isHome = String((m.home || {}).id) === String(teamId);
    if (side === 'home' && !isHome) continue;
    if (side === 'away' && isHome) continue;
    const parts = String(st.scoreStr).split('-').map((v) => parseInt(v.trim(), 10));
    if (!Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) continue;
    rows.push({ gf: isHome ? parts[0] : parts[1], ga: isHome ? parts[1] : parts[0], t: Date.parse(st.utcTime) });
  }
  if (!rows.length) return null;
  rows.sort((a, b) => a.t - b.t); // lama → baru
  let sw = 0, sgf = 0, sga = 0;
  rows.forEach((r, i) => { const w = i + 1; sw += w; sgf += r.gf * w; sga += r.ga * w; });
  return { gf: sgf / sw, ga: sga / sw, n: rows.length };
}

/** Gabung statistik kandang/tandang dengan keseluruhan (60/40) supaya tidak terlalu ekstrem. */
function blendRates(split, overall) {
  if (!split) return overall;
  if (!overall) return split;
  return { gf: 0.6 * split.gf + 0.4 * overall.gf, ga: 0.6 * split.ga + 0.4 * overall.ga, n: split.n };
}

function poissonPmf(k, lam) {
  let p = Math.exp(-lam);
  for (let i = 1; i <= k; i += 1) p *= lam / i;
  return p;
}

/** Kumpulkan semua data mentah untuk satu laga: tim, dokumen, fixture, head-to-head. */
async function matchDataFor(text) {
  const cleaned = String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const sep = cleaned.split(/\s+(?:vs\.?|lawan|melawan|versus)\s+/i);
  if (sep.length !== 2) return null;
  const left = teamPhraseFromQuery(sep[0]);
  const right = teamPhraseFromQuery(sep[1]);
  if (!left || !right) return null;

  const [A, B] = await Promise.all([resolveTeamId(left), resolveTeamId(right)]);
  if (!A || !B || A.id === B.id) return null;
  let docA, docB;
  try {
    [docA, docB] = await Promise.all([fotmobTeamDoc(A.id), fotmobTeamDoc(B.id)]);
  } catch (_) { return null; }

  let fixture = null;
  for (const offset of [0, 1, -1]) {
    let list = [];
    try { list = await matchesFor(wibDateStr(offset)); } catch (_) { list = []; }
    const aTok = norm(A.name).split(' ')[0];
    const bTok = norm(B.name).split(' ')[0];
    const hit = list.find((m) => {
      const names = norm(`${m.home} ${m.homeShort} ${m.away} ${m.awayShort}`);
      return names.includes(aTok) && names.includes(bTok);
    });
    if (hit) { fixture = hit; break; }
  }

  let h2h = { lines: [], won: 0, drawn: 0, lost: 0, total: 0 };
  if (fixture && fixture.id) {
    try {
      const md = await fotmobMatchDetails(fixture.id);
      const list = (((md.content || {}).h2h || {}).matches) || [];
      const done = list
        .filter((m) => m.status && m.status.finished && m.status.scoreStr)
        .sort((a, b) => Date.parse(b.status.utcTime) - Date.parse(a.status.utcTime))
        .slice(0, 5);
      const aKey = norm(A.name).split(' ')[0];
      for (const m of done) {
        const home = ((m.home || {}).name) || '';
        const away = ((m.away || {}).name) || '';
        const parts = String(m.status.scoreStr).split('-').map((v) => parseInt(v.trim(), 10));
        const aHome = norm(home).includes(aKey);
        const aScore = aHome ? parts[0] : parts[1];
        const bScore = aHome ? parts[1] : parts[0];
        h2h.lines.push(`- ${fmtDayMonthYear(m.status.utcTime)} ${home} ${m.status.scoreStr} ${away}`);
        if (Number.isFinite(aScore) && Number.isFinite(bScore)) {
          if (aScore > bScore) h2h.won += 1;
          else if (aScore < bScore) h2h.lost += 1;
          else h2h.drawn += 1;
          h2h.total += 1;
        }
      }
    } catch (_) { /* head-to-head opsional */ }
  }

  return { A, B, docA, docB, fixture, h2h };
}

/** Bangun konteks teks untuk model (dipakai kalau prediksi deterministik tidak bisa dihitung). */
async function buildPredictionContext(text) {
  const data = await matchDataFor(text);
  if (!data) return '';
  const { A, B, docA, docB, fixture, h2h } = data;

  const formOf = (teamId, doc) => {
    const matches = lastFinished(doc, 5);
    let won = 0, drawn = 0, lost = 0, gf = 0, ga = 0;
    const rows = [];
    for (const m of matches) {
      const st = m.status || {};
      const isHome = String((m.home || {}).id) === String(teamId);
      const parts = String(st.scoreStr || '').split('-').map((v) => parseInt(v.trim(), 10));
      const us = isHome ? parts[0] : parts[1];
      const them = isHome ? parts[1] : parts[0];
      if (!Number.isFinite(us) || !Number.isFinite(them)) continue;
      let mark = 'seri';
      if (us > them) { won += 1; mark = 'menang'; }
      else if (us < them) { lost += 1; mark = 'kalah'; }
      else { drawn += 1; }
      gf += us; ga += them;
      const rival = isHome ? (m.away || {}).name : (m.home || {}).name;
      const league = (m.tournament && m.tournament.name) || '';
      rows.push(`- ${fmtDayMonth(st.utcTime)} ${mark} ${us}-${them} vs ${rival}${league ? ` (${league})` : ''}`);
    }
    return { won, drawn, lost, gf, ga, rows };
  };
  const formA = formOf(A.id, docA);
  const formB = formOf(B.id, docB);

  const lines = ['[DATA PERTANDINGAN UNTUK PREDIKSI — dasar analisis, bukan hasil]'];
  if (fixture) {
    const cd = fixture.utcTime ? countdownWib(fixture.utcTime) : '';
    lines.push(`Laga: ${fixture.home} vs ${fixture.away}${fixture.league ? ` (${fixture.league})` : ''}`);
    lines.push(`Status: ${fixture.finished ? 'selesai' : fixture.started ? 'sedang berjalan' : 'belum kick-off'}${fixture.utcTime ? ` · ${fmtWibFull(fixture.utcTime)}${cd ? ` (${cd})` : ''}` : ''}`);
  } else {
    lines.push(`Laga: ${A.name} vs ${B.name} (jadwal belum ada di data ±1 hari)`);
  }
  lines.push('');
  lines.push(`Form ${A.name} (5 laga terakhir): ${formA.won}M ${formA.drawn}S ${formA.lost}K, gol ${formA.gf}-${formA.ga}`);
  lines.push(...formA.rows);
  lines.push('');
  lines.push(`Form ${B.name} (5 laga terakhir): ${formB.won}M ${formB.drawn}S ${formB.lost}K, gol ${formB.gf}-${formB.ga}`);
  lines.push(...formB.rows);
  lines.push('');
  lines.push(`Cedera ${A.name} — ${injuryLine('', docA).replace(/^: /, '')}`);
  lines.push(`Cedera ${B.name} — ${injuryLine('', docB).replace(/^: /, '')}`);
  if (h2h.lines.length) {
    lines.push('');
    lines.push(`Rekor pertemuan (${h2h.total} terakhir): ${A.name} ${h2h.won}M ${h2h.drawn}S ${h2h.lost}K`);
    lines.push(...h2h.lines);
  }
  lines.push('');
  lines.push('Instruksi: susun prediksi dari data di atas. Sebut dasarnya (form, gol, pertemuan), sebut bahwa ini prediksi bukan kepastian, dan JANGAN mengarang statistik, cedera, atau odds yang tidak ada di data.');
  if (h2h.lines.length) lines.push(`PENTING: rekor pertemuan TERSEDIA di atas (${h2h.total} laga) — jangan menyatakan tidak punya data head-to-head.`);
  return lines.join('\n');
}

/**
 * PREDIKSI DETERMINISTIK — tidak memakai model bahasa sama sekali.
 *
 * Model hitungannya (semua dari data pertandingan FotMob):
 * 1. Serangan/pertahanan = rata-rata gol berbobot recency dari 10 laga terakhir (laga terbaru bobot terbesar).
 * 2. Statistik kandang (tim A) & tandang (tim B) digabung 60/40 dengan keseluruhan, supaya tidak ekstrem.
 * 3. Perkiraan gol memakai rata-rata liga 1.35 gol/tim, dikali keunggulan kandang +12% / tandang -6%.
 * 4. Head-to-head hanya jadi koreksi kecil: +6%/-6% bila 5 pertemuan terakhir jelas condong (selisih >=2).
 * 5. Peluang menang/seri/kalah dihitung dari distribusi Poisson sampai 6 gol.
 */
/**
 * Inti hitungan prediksi — fungsi murni tanpa jaringan, dipakai produksi dan backtest.
 * Masukan: rate kandang/tandang dan keseluruhan tiap tim (gol masuk/keluar, jumlah laga),
 * rekap form 5 laga, dan rekap head-to-head.
 * Keluaran: perkiraan gol (lambda) dan peluang menang/seri/kalah dari Poisson sampai 6 gol.
 */
const PRED_LG_AVG = 1.35;
const PRED_HOME_ADV = 1.12;
const PRED_AWAY_ADJ = 0.94;
const PRED_MAXG = 6;

function predShrink(rate, n) {
  if (!rate || !n) return PRED_LG_AVG;
  const k = n / (n + 5);
  return k * rate + (1 - k) * PRED_LG_AVG;
}
function predDamp(v) {
  return Math.sqrt(v / PRED_LG_AVG);
}
function formAdj(f) {
  const won = (f && f.won) || 0;
  const drawn = (f && f.drawn) || 0;
  return 0.88 + 0.28 * ((3 * won + drawn) / 15);
}

function predictFromRates({ sideA, sideB, fA, fB, h2h }) {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const atkA = predShrink(sideA.gf, sideA.n);
  const atkB = predShrink(sideB.gf, sideB.n);
  const defA = predShrink(sideA.ga, sideA.n);
  const defB = predShrink(sideB.ga, sideB.n);

  let lamA = PRED_LG_AVG * (atkA / PRED_LG_AVG) * predDamp(defB) * PRED_HOME_ADV * formAdj(fA);
  let lamB = PRED_LG_AVG * (atkB / PRED_LG_AVG) * predDamp(defA) * PRED_AWAY_ADJ * formAdj(fB);
  lamA = Math.min(lamA, sideA.gf * 1.8 + 0.3);
  lamB = Math.min(lamB, sideB.gf * 1.8 + 0.3);

  let h2hNote = '';
  const h = h2h || { total: 0, won: 0, drawn: 0, lost: 0 };
  if (h.total >= 3 && Math.abs(h.won - h.lost) >= 2) {
    if (h.won > h.lost) { lamA *= 1.06; lamB *= 0.94; } else { lamA *= 0.94; lamB *= 1.06; }
    h2hNote = ' (dikoreksi head-to-head)';
  }
  lamA = clamp(lamA, 0.3, 3.6);
  lamB = clamp(lamB, 0.3, 3.6);

  const grid = [];
  let pHome = 0, pDraw = 0, pAway = 0;
  for (let i = 0; i <= PRED_MAXG; i += 1) {
    for (let j = 0; j <= PRED_MAXG; j += 1) {
      const p = poissonPmf(i, lamA) * poissonPmf(j, lamB);
      grid.push({ i, j, p });
      if (i > j) pHome += p; else if (i === j) pDraw += p; else pAway += p;
    }
  }
  const totalP = pHome + pDraw + pAway || 1;
  pHome /= totalP; pDraw /= totalP; pAway /= totalP;
  grid.sort((a, b) => b.p - a.p);

  return { lamA, lamB, pHome, pDraw, pAway, top: grid.slice(0, 3), atkA, atkB, defA, defB, h2hNote };
}

/** Rekap form (menang/seri/kalah, gol) dari daftar laga, dilihat dari sudut satu tim. */
function formFromMatches(matches, teamId) {
  let won = 0, drawn = 0, lost = 0, gf = 0, ga = 0;
  for (const m of (matches || [])) {
    const st = m.status || {};
    const isHome = String((m.home || {}).id) === String(teamId);
    const parts = String(st.scoreStr || '').split('-').map((v) => parseInt(v.trim(), 10));
    const us = isHome ? parts[0] : parts[1];
    const them = isHome ? parts[1] : parts[0];
    if (!Number.isFinite(us) || !Number.isFinite(them)) continue;
    if (us > them) won += 1; else if (us < them) lost += 1; else drawn += 1;
    gf += us; ga += them;
  }
  return { won, drawn, lost, gf, ga };
}

async function buildPrediction(text) {
  const data = await matchDataFor(text);
  if (!data) return null;
  const { A, B, docA, docB, fixture, h2h } = data;

  const poolA = lastFinished(docA, 10);
  const poolB = lastFinished(docB, 10);
  const overA = teamRates(poolA, A.id, 'any');
  const overB = teamRates(poolB, B.id, 'any');
  if (!overA || !overB) return null;
  const sideA = blendRates(teamRates(poolA, A.id, 'home'), overA);  // A di kandang
  const sideB = blendRates(teamRates(poolB, B.id, 'away'), overB);  // B saat tandang

  const formStats = (teamId, doc) => formFromMatches(lastFinished(doc, 5), teamId);
  const fA = formStats(A.id, docA);
  const fB = formStats(B.id, docB);

  const M = predictFromRates({ sideA, overA, sideB, overB, fA, fB, h2h });
  const { lamA, lamB, pHome, pDraw, pAway, top, atkA, atkB, h2hNote } = M;

  const pct = (v) => `${Math.round(v * 100)}%`;
  const formLine = (team, f) => `${team}: ${f.won}M ${f.drawn}S ${f.lost}K, gol ${f.gf}-${f.ga}`;

  const out = [];
  out.push(`Prediksi: ${A.name} ${top[0].i} - ${top[0].j} ${B.name}`);
  out.push(`Peluang: ${A.name} ${pct(pHome)} · Seri ${pct(pDraw)} · ${B.name} ${pct(pAway)}`);
  out.push('');
  out.push('Dasar hitungan:');
  out.push(`· Form 5 laga — ${formLine(A.name, fA)}`);
  out.push(`· Form 5 laga — ${formLine(B.name, fB)}`);
  out.push(`· Kandang/tandang — ${A.name} ${sideA.gf.toFixed(1)} gol/laga di kandang · ${B.name} ${sideB.ga.toFixed(1)} kebobolan/laga saat tandang`);
  out.push(`· Kekuatan serangan (setelah penyusutan sampel) — ${A.name} ${atkA.toFixed(2)} · ${B.name} ${atkB.toFixed(2)} gol/laga`);
  if (h2h.lines.length) out.push(`· Pertemuan ${h2h.total} terakhir — ${A.name} ${h2h.won}M ${h2h.drawn}S ${h2h.lost}K`);
  out.push(`· Perkiraan gol${h2hNote} — ${A.name} ${lamA.toFixed(2)} · ${B.name} ${lamB.toFixed(2)}`);
  out.push(`· Cedera — ${injuryLine(A.name, docA)} · ${injuryLine(B.name, docB)}`);
  out.push('');
  if (fixture && fixture.utcTime && !fixture.started) {
    const cd = countdownWib(fixture.utcTime);
  if (!fixture.started) noteKickoff(fixture.utcTime);
    out.push(`Kick-off: ${fmtWibShort(fixture.utcTime)}${cd ? ` (${cd})` : ''}`);
  }
  out.push('Ini prediksi statistik, bukan kepastian. Cedera ditampilkan sebagai konteks, belum masuk bobot hitungan; susunan pemain resmi biasanya keluar sekitar sejam sebelum kick-off.');
  out.push('Sumber: FotMob');
  return out.join('\n');
}

/**
 * Coba jawab pertanyaan pertandingan dari data nyata.
 * @returns {Promise<string|null>} teks siap kirim, atau null kalau bukan/tidak ada data
 */
// Kick-off yang terakhir dipakai untuk hitung mundur. Dibaca index.js supaya pesan
// bisa diperbarui berkala (edit) saat kick-off sudah dekat.
// Disimpan per pemanggilan (AsyncLocalStorage), bukan variabel global: dua pertanyaan
// sepak bola yang diproses bersamaan tidak saling menimpa kick-off satu sama lain.
const kickoffStore = new AsyncLocalStorage();
let lastKickoff = null; // cadangan kalau dipanggil di luar konteks
function noteKickoff(iso) {
  if (!iso) return;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return;
  const value = { utc: t, iso };
  const store = kickoffStore.getStore();
  if (store) { if (!store.kickoff) store.kickoff = value; return; }
  lastKickoff = value;
}
function takeLastKickoff() {
  const v = lastKickoff;
  lastKickoff = null;
  return v;
}

async function tryAnswerFootballCore(text) {
  // Pertanyaan "kapan <tim> terakhir menang [di <kompetisi>]" dijawab langsung & deterministik.
  // Dulu pertanyaan ini memicu kartu klasemen + daftar 5 laga terakhir sekaligus, sehingga
  // jawaban yang diminta (tanggal kemenangan terakhir) tidak pernah muncul.
  const lowerTop = String(text || '').toLowerCase();
  const wantsLastWin = /(kapan|kapankah).{0,40}(menang|\bwin\b)|(terakhir|terkahir|\blast\b).{0,20}(menang|\bwin\b)|menang\s+terakhir|kemenangan\s+terakhir|last\s+win/.test(lowerTop);
  if (wantsLastWin) {
    const winReply = await answerLastWin(text).catch(() => null);
    if (winReply) return winReply;
  }

  // Klasemen/standing: jawab deterministik dari FotMob SEBELUM cek riwayat/prediksi.
  // Query seperti "peringkat man united di liga terbaru" mengandung "terbaru" yang
  // memicu wantsHistory, padahal user minta klasemen bukan riwayat laga.
  // Hasil + jadwal kompetisi cup (Carabao/EFL): dijawab deterministik dari endpoint liga
  // FotMob, satu laga per baris supaya terbaca di layar HP.
  const cupReply = await answerCupResultsAndSchedule(text).catch(() => null);
  if (cupReply) return cupReply;

  const standingsReply = await answerStandings(text).catch((e) => { console.error("[DEBUG-standings]", e.message); return null; });

  // Jadwal/pertandingan berikutnya: jawab deterministik dari FotMob team fixtures.
  // Format mobile-friendly dengan spasi antar laga.
  const scheduleReply = await answerSchedule(text).catch(() => null);

  // Riwayat laga: jawab deterministik dari FotMob team fixtures (finished matches).
  const lowerEarly = String(text || '').toLowerCase();
  const historyHit = lowerEarly.match(/(\d+)\s*(?:laga|pertandingan|match|game|hasil)|last\s*(\d+)/);
  const wantsYesterday = /(semalam|kemarin|tadi malam|last night|yesterday)/.test(lowerEarly);
  // "semalam/kemarin" tanpa jumlah = satu laga terakhir, BUKAN daftar riwayat.
  if (wantsYesterday && !historyHit) {
    const nightReply = await answerLastNightMatch(text).catch(() => null);
    if (nightReply) return nightReply;
  }
  const wantsHistory = !!historyHit || /(terakhir|terbaru|recent|riwayat)/.test(lowerEarly);
  let historyReply = null;
  if (wantsHistory) {
    const n = Math.min(parseInt(historyHit?.[1] || historyHit?.[2] || '5', 10) || 5, 10);
    historyReply = await answerTeamHistory(text, n).catch(() => null);
    if (!historyReply) {
      const phrase = teamPhraseFromQuery(text);
      if (phrase) {
        if (!historyReply) historyReply = await answerTeamHistoryESPN(phrase, n).catch(() => null);
        if (!historyReply) historyReply = await answerTeamHistoryWeb(phrase, n).catch(() => null);
      }
    }
  }

  // Gabungkan jawaban multi-intent jika ada lebih dari satu.
  // Hapus "Sumber: FotMob" dari tiap bagian, lalu tambahkan sekali di akhir.
  const parts = [];
  if (standingsReply) parts.push(standingsReply);
  if (scheduleReply) parts.push(scheduleReply);
  if (historyReply) parts.push(historyReply);
  if (parts.length > 0) {
    const cleaned = parts.map((p) => p.replace(/\n*Sumber: FotMob(?:\s*\([^)]*\))?\s*$/g, '').trim());
    return cleaned.join('\n\n') + '\n\nSumber: FotMob';
  }

  // Pesan berisi URL = permintaan baca/rangkum link, bukan tanya skor. Jangan sambar.
  if (/https?:\/\/\S+/i.test(String(text || ''))) return null;
  // Riwayat sudah ditangani di atas (multi-intent block). Sisa blok ini hanya untuk
  // live/recent yang belum ter-cover dan fallback prediksi/skor biasa.
  const liveOrRecent = /(\blive\b|\blangsung\b|sedang (main|berjalan|bertanding)|skor sekarang|real.?time|update skor|skor sementara|baru (selesai|kelar|usai)|barusan|just finished|selesai (tadi|baru)|hasil (tadi|baru))/.test(lowerEarly);
  // Prediksi dihitung deterministik dari data; kalau datanya tidak cukup, baru serahkan ke AI + konteks.
  if (isPredictionQuery(text)) return (await buildPrediction(text)) || null;

  // Klasemen sudah dicek di awal fungsi (sebelum wantsHistory), tidak perlu cek ulang.

  if (!isFootballQuery(text)) return null;

  const cleaned = String(text || '').replace(/@\d+/g, ' ').replace(/@\S+/g, ' ');
  const qTokens = new Set(tokens(cleaned));
  const qLower = String(text || '').toLowerCase();
  if (!qTokens.size) return null;

  // Baca maksud dulu: user minta HASIL (laga selesai) atau JADWAL (laga belum main)?
  // Tanpa ini bot menjawab fixture mendatang untuk pertanyaan "hasil ..." — tidak nyambung.
  const wantsUpcoming = /(jadwal|selanjutnya|berikutnya|upcoming|next|akan datang|kapan main|belum main)/.test(qLower);
  const wantsResult = /(hasil|skor|score|result|full.?time|klasemen akhir)/.test(qLower);
  // Skor langsung / laga yang baru selesai (menit–jam terakhir) punya prioritas sendiri.
  const wantsLive = /(\blive\b|\blangsung\b|sedang (main|berjalan|bertanding)|skor sekarang|real.?time|update skor|skor sementara)/.test(qLower);
  const wantsRecent = /(baru (selesai|kelar|usai)|barusan|just finished|selesai (tadi|baru)|hasil (tadi|baru))/.test(qLower);
  // Kata generik yang disebut user ("united", "city") harus ikut cocok di nama klub,
  // supaya "Manchester United" tidak dibalas "Manchester City".
  const qGenerics = new Set([...qTokens].filter((w) => GENERIC_TEAM_WORDS.has(w)));
  const qNormAll = ` ${norm(cleaned)} `;

  // Sisi kiri/kanan kalau ada pemisah "vs", "lawan", "x", "-"
  let leftTokens = null;
  let rightTokens = null;
  const sep = cleaned.match(/\s(?:vs\.?|versus|lawan|melawan|x)\s/i);
  if (sep && sep.index > 0) {
    const l = cleaned.slice(0, sep.index);
    const r = cleaned.slice(sep.index + sep[0].length);
    leftTokens = new Set(tokens(l));
    rightTokens = new Set(tokens(r));
  }

  let best = null;
  let bestScore = 0;
  const others = [];
  for (const offset of [-1, 0, 1]) {
    let matches;
    try {
      matches = await matchesFor(wibDateStr(offset));
    } catch (_) {
      continue;
    }
    for (const m of matches) {
      if (isReserveOrWomen(m.home, qLower) || isReserveOrWomen(m.away, qLower)) continue;
      const hTok = teamTokens(m.home, m.homeShort);
      const aTok = teamTokens(m.away, m.awayShort);
      const hs = overlap(hTok, qTokens);
      const as = overlap(aTok, qTokens);
      if (hs === 0 && as === 0) continue;
      // Harus ada kecocokan pada kata DISTINTIF, bukan cuma "united"/"city"/"real".
      const hd = overlap(distinctiveTokens(m.home, m.homeShort), qTokens);
      const ad = overlap(distinctiveTokens(m.away, m.awayShort), qTokens);
      if (hd === 0 && ad === 0) continue;
      // Kata generik dari user harus ada di nama klub (cegah United↔City tertukar).
      if (qGenerics.size) {
        const hAll = new Set([...tokens(m.home), ...tokens(m.homeShort || '')]);
        const aAll = new Set([...tokens(m.away), ...tokens(m.awayShort || '')]);
        const okHome = [...qGenerics].every((g) => hAll.has(g));
        const okAway = [...qGenerics].every((g) => aAll.has(g));
        if (!okHome && !okAway) continue;
      }

      // Kalau ada sisi kiri/kanan eksplisit, hormati urutannya
      let ordered = true;
      if (leftTokens && rightTokens && leftTokens.size && rightTokens.size) {
        const leftHome = overlap(hTok, leftTokens) >= 1 && overlap(aTok, rightTokens) >= 1;
        const leftAway = overlap(aTok, leftTokens) >= 1 && overlap(hTok, rightTokens) >= 1;
        ordered = leftHome || leftAway;
      }

      const both = hs > 0 && as > 0;
      if (both && ordered) {
        // Prioritaskan yang sudah selesai / sedang jalan, lalu kick-off terdekat.
        // Untuk pertanyaan "skor live", laga yang sedang berjalan didahulukan.
        const bonus = wantsLive
          ? (m.started ? 5 : (m.finished ? 3 : 1))
          : (m.finished ? 3 : (m.started ? 2 : 1));
        const score = (hs + as) * 10 + bonus;
        if (score > bestScore) { bestScore = score; best = m; }
      } else if (!best) {
        // Kandidat satu tim (untuk "hasil man city tadi")
        // Hormati maksud hanya untuk pencarian satu tim: "hasil" = laga selesai/berjalan,
        // "jadwal" = laga belum main. Fixture dua tim yang persis cocok tidak difilter.
        if (!both) {
          if (wantsResult && !wantsUpcoming && !m.finished && !m.started) continue;
          if (wantsUpcoming && !wantsResult && (m.finished || m.started)) continue;
          if (wantsLive && !wantsUpcoming && !m.started && !m.finished) continue;
          if (wantsRecent && !wantsLive && !m.finished) continue;
        }
        const matchedName = hs >= as ? m.home : m.away;
        // Nama klub harus muncul utuh sebagai frasa di pertanyaan user.
        // "FC United of Manchester" tidak lolos untuk pertanyaan "manchester united".
        if (!qNormAll.includes(norm(matchedName))) continue;
        others.push({ m, team: matchedName, score: hs + as + qualifierBonus(matchedName, qLower) });
      }
    }
  }

  if (best) return render(best);

  // Satu tim saja: pilih SATU klub paling relevan dulu, baru tampilkan laga klub itu.
  // Ini mencegah nama kembar (FC Barcelona vs Barcelona SC) tercampur dalam satu jawaban.
  if (others.length) {
    const groups = new Map();
    for (const o of others) {
      const key = norm(o.team);
      if (!groups.has(key)) groups.set(key, { team: o.team, items: [], best: -Infinity });
      const g = groups.get(key);
      g.items.push(o);
      if (o.score > g.best) g.best = o.score;
    }
    const ranked = [...groups.values()].sort((a, b) => b.best - a.best || b.items.length - a.items.length);
    const chosen = ranked[0];
    chosen.items.sort((a, b) => (b.m.finished ? 1 : 0) - (a.m.finished ? 1 : 0) || b.score - a.score);
    const picked = chosen.items.slice(0, 3);
    const lines = [`Pertandingan ${chosen.team} (${picked.length}):`];
    for (const { m } of picked) {
      lines.push('');
      lines.push(render(m, { header: m.league }));
    }
    return lines.join('\n');
  }

  // Pertanyaan skor live tapi tidak ada laga yang cocok: jawab jujur dari data tim,
  // jangan biarkan jalur AI menebak-nebak keadaan pertandingan.
  if (wantsLive) {
    const phrase = teamPhraseFromQuery(text);
    if (phrase) {
      const team = await resolveTeamId(phrase).catch(() => null);
      if (team) {
        let doc = null;
        try { doc = await fotmobTeamDoc(team.id); } catch (_) { doc = null; }
        const all = ((((doc || {}).fixtures || {}).allFixtures || {}).fixtures) || [];
        const live = all.find((m) => m.status && m.status.started && !m.status.finished);
        if (live) {
          const st = live.status || {};
          const minute = cleanMinute(st.liveTime && st.liveTime.short);
          return `${(live.home || {}).name} ${st.scoreStr || '0 - 0'} ${(live.away || {}).name}\nStatus: sedang berjalan${minute ? ` (${minute})` : ''}\nSumber: FotMob (data langsung)`;
        }
        const next = all
          .filter((m) => m.status && !m.status.started && !m.status.finished && Date.parse(m.status.utcTime) > Date.now())
          .sort((a, b) => Date.parse(a.status.utcTime) - Date.parse(b.status.utcTime))[0];
        let tail = '';
        if (next) {
          const cd = countdownWib(next.status.utcTime);
          noteKickoff(next.status.utcTime);
          tail = `\nLaga berikutnya: ${(next.home || {}).name} vs ${(next.away || {}).name}, ${fmtWibShort(next.status.utcTime)}${cd ? ` (${cd})` : ''}`;
        }
        return `${team.name} tidak sedang bermain saat ini.${tail}\nSumber: FotMob`;
      }
    }
  }

  return null;
}

/** Jawaban sepak bola + kick-off yang dipakai di dalamnya (untuk hitung mundur berjalan). */
async function tryAnswerFootballWithMeta(text) {
  const store = {};
  const reply = await kickoffStore.run(store, () => tryAnswerFootballCore(text));
  return { text: reply, kickoff: store.kickoff || null };
}

async function tryAnswerFootball(text) {
  const { text: reply } = await tryAnswerFootballWithMeta(text);
  return reply;
}

module.exports = { tryAnswerFootball, tryAnswerFootballWithMeta, countdownWib, takeLastKickoff, isFootballQuery, isPredictionQuery, buildPrediction, buildPredictionContext, SCORE_UNAVAILABLE, answerLastWin, _internals: { tokens, teamTokens, overlap, wibDateStr, norm, resolveTeamId, resolveTeamFromQuery, leagueFilterFromText, answerTeamHistoryWeb, answerTeamHistoryESPN, parseMatchesFromText, teamPhraseFromQuery, teamRates, blendRates, formFromMatches, predictFromRates, lastFinished, injuriesFor, injuryLine } };
