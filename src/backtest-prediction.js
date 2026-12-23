#!/usr/bin/env node
/**
 * Backtest mesin prediksi (deterministik) terhadap pertandingan yang SUDAH selesai.
 *
 * Sumber data: FotMob /api/data/leagues?id=<liga> → fixtures.allMatches (satu musim penuh).
 * Untuk tiap laga uji, model hanya boleh melihat laga SEBELUM kick-off (anti-bocor masa depan).
 *
 * Pemakaian: node backtest-prediction.js [jumlahLiga]
 * Hasil: akurasi tebakan hasil, Brier score, kalibrasi per kelompok peluang, dan pembanding baseline.
 */

const { _internals: I } = require('./sports-utils');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const LEAGUES = [
  { id: 47, name: 'Premier League' },
  { id: 87, name: 'LaLiga' },
  { id: 55, name: 'Serie A' },
  { id: 54, name: 'Bundesliga' },
  { id: 53, name: 'Ligue 1' },
];

async function fetchLeague(id, season) {
  const qs = season ? `&season=${encodeURIComponent(season)}` : '';
  const res = await fetch(`https://www.fotmob.com/api/data/leagues?id=${id}${qs}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const doc = await res.json();
  const all = (((doc.fixtures || {}).allMatches) || []).map((m) => ({
    id: String(m.id),
    utc: Date.parse(m.status.utcTime),
    finished: !!(m.status.finished && m.status.scoreStr && !m.status.cancelled),
    started: !!m.status.started,
    scoreStr: m.status.scoreStr,
    home: { id: String((m.home || {}).id), name: (m.home || {}).name },
    away: { id: String((m.away || {}).id), name: (m.away || {}).name },
    tournament: { name: m.tournament ? m.tournament.name : undefined },
    // Bentuk yang dibaca teamRates/formFromMatches: status.finished + status.scoreStr + status.utcTime.
    status: {
      finished: !!(m.status.finished && m.status.scoreStr && !m.status.cancelled),
      started: !!m.status.started,
      scoreStr: m.status.scoreStr,
      utcTime: m.status.utcTime,
    },
  }));
  return all.filter((m) => m.utc && m.home.id && m.away.id);
}

function actualOutcome(m) {
  const [a, b] = String(m.scoreStr).split('-').map((v) => parseInt(v.trim(), 10));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a > b) return { key: 'home', idx: 0, a, b };
  if (a === b) return { key: 'draw', idx: 1, a, b };
  return { key: 'away', idx: 2, a, b };
}

function historyFor(matches, teamId, beforeUtc) {
  return matches
    .filter((m) => m.finished && m.utc < beforeUtc && (m.home.id === teamId || m.away.id === teamId))
    .sort((x, y) => y.utc - x.utc) // terbaru dulu, sama seperti produksi
    .slice(0, 10);
}

function h2hFor(matches, homeId, awayId, beforeUtc) {
  const rows = matches
    .filter((m) => m.finished && m.utc < beforeUtc
      && ((m.home.id === homeId && m.away.id === awayId) || (m.home.id === awayId && m.away.id === homeId)))
    .sort((x, y) => y.utc - x.utc)
    .slice(0, 5);
  let won = 0, drawn = 0, lost = 0;
  for (const m of rows) {
    const o = actualOutcome(m);
    if (!o) continue;
    const homeIsUs = m.home.id === homeId;
    const us = homeIsUs ? o.a : o.b;
    const them = homeIsUs ? o.b : o.a;
    if (us > them) won += 1; else if (us < them) lost += 1; else drawn += 1;
  }
  return { total: rows.length, won, drawn, lost, lines: rows };
}

function predictMatch(matches, m) {
  const poolH = historyFor(matches, m.home.id, m.utc);
  const poolA = historyFor(matches, m.away.id, m.utc);
  if (poolH.length < 5 || poolA.length < 5) return null;

  const overH = I.teamRates(poolH, m.home.id, 'any');
  const overA = I.teamRates(poolA, m.away.id, 'any');
  if (!overH || !overA) return null;

  const sideH = I.blendRates(I.teamRates(poolH, m.home.id, 'home'), overH);
  const sideA = I.blendRates(I.teamRates(poolA, m.away.id, 'away'), overA);
  if (!sideH || !sideA) return null;

  const fH = I.formFromMatches(poolH.slice(0, 5), m.home.id);
  const fA = I.formFromMatches(poolA.slice(0, 5), m.away.id);
  const h2h = h2hFor(matches, m.home.id, m.away.id, m.utc);

  const M = I.predictFromRates({ sideA: sideH, sideB: sideA, fA: fH, fB: fA, h2h });
  return { pHome: M.pHome, pDraw: M.pDraw, pAway: M.pAway, lamA: M.lamA, lamB: M.lamB, score: M.top[0] };
}

(async () => {
  const limit = parseInt(process.argv[2] || '5', 10) || 5;
  const seasonLimit = parseInt(process.argv[3] || '3', 10) || 3;
  const leagues = LEAGUES.slice(0, limit);
  const seasons = ['2026/2027', '2025/2026', '2024/2025'].slice(0, seasonLimit);
  const rows = [];
  let rawTotal = 0;

  for (const lg of leagues) {
   for (const season of seasons) {
    let matches = [];
    try {
      matches = await fetchLeague(lg.id, season);
    } catch (err) {
      console.log(`[${lg.name} ${season}] gagal ambil data: ${err.message}`);
      continue;
    }
    rawTotal += matches.length;
    const finished = matches.filter((m) => m.finished && actualOutcome(m));
    let used = 0;
    for (const m of finished) {
      const p = predictMatch(matches, m);
      const actual = actualOutcome(m);
      if (!p || !actual) continue;
      const probs = [p.pHome, p.pDraw, p.pAway];
      const predictedIdx = probs.indexOf(Math.max(...probs));
      rows.push({
        league: lg.name,
        season,
        probs,
        predictedIdx,
        actualIdx: actual.idx,
        hit: predictedIdx === actual.idx,
        scoreHit: p.score.i === actual.a && p.score.j === actual.b,
        lamA: p.lamA,
        lamB: p.lamB,
        maxProb: Math.max(...probs),
        actual: `${actual.a}-${actual.b}`,
        fixture: `${m.home.name} vs ${m.away.name}`,
      });
      used += 1;
    }
    console.log(`[${lg.name} ${season}] ${finished.length} laga selesai, ${used} dipakai untuk uji`);
   }
  }

  if (!rows.length) {
    console.log('Tidak ada laga yang bisa diuji.');
    process.exit(1);
  }

  const n = rows.length;
  const hitRate = rows.filter((r) => r.hit).length / n;
  const scoreRate = rows.filter((r) => r.scoreHit).length / n;
  const brier = rows.reduce((acc, r) => {
    let s = 0;
    for (let k = 0; k < 3; k += 1) {
      const y = k === r.actualIdx ? 1 : 0;
      s += (r.probs[k] - y) ** 2;
    }
    return acc + s;
  }, 0) / n;
  const logLoss = rows.reduce((acc, r) => acc - Math.log(Math.max(r.probs[r.actualIdx], 1e-9)), 0) / n;

  const homeCount = rows.filter((r) => r.actualIdx === 0).length;
  const baselineHome = homeCount / n;
  const baselineHomeBrier = rows.reduce((acc, r) => {
    const p = [baselineHome, 1 - baselineHome, 1 - baselineHome];
    let s = 0;
    for (let k = 0; k < 3; k += 1) s += (p[k] - (k === r.actualIdx ? 1 : 0)) ** 2;
    return acc + s;
  }, 0) / n;

  console.log('\n=== HASIL BACKTEST ===');
  console.log(`Laga mentah ditarik: ${rawTotal}`);
  console.log(`Laga diuji (minimal 5 laga riwayat per tim): ${n}`);
  console.log(`Tebakan hasil benar: ${(hitRate * 100).toFixed(1)}%`);
  console.log(`Tebakan skor persis benar: ${(scoreRate * 100).toFixed(1)}%`);
  console.log(`Brier score: ${brier.toFixed(4)} (makin kecil makin baik; baseline kandang ${baselineHomeBrier.toFixed(4)})`);
  console.log(`Log loss: ${logLoss.toFixed(4)}`);
  console.log(`Baseline "selalu kandang menang": ${(baselineHome * 100).toFixed(1)}% benar`);

  const buckets = [[0, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 1.01]];
  console.log('\nKalibrasi (peluang favorit vs kenyataan):');
  for (const [lo, hi] of buckets) {
    const inB = rows.filter((r) => r.maxProb >= lo && r.maxProb < hi);
    if (!inB.length) continue;
    const avg = inB.reduce((a, r) => a + r.maxProb, 0) / inB.length;
    const acc = inB.filter((r) => r.hit).length / inB.length;
    console.log(`  ${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}% : ${inB.length} laga, rata-rata tebakan ${(avg * 100).toFixed(1)}%, benar ${(acc * 100).toFixed(1)}%`);
  }

  // Sebaran hasil nyata vs rata-rata peluang yang ditebak
  const avg = [0, 1, 2].map((k) => rows.reduce((a, r) => a + r.probs[k], 0) / n);
  const real = [0, 1, 2].map((k) => rows.filter((r) => r.actualIdx === k).length / n);
  console.log('\nSebaran hasil (tebakan vs nyata): kandang ' + (avg[0] * 100).toFixed(1) + '% vs ' + (real[0] * 100).toFixed(1) +
    '%, seri ' + (avg[1] * 100).toFixed(1) + '% vs ' + (real[1] * 100).toFixed(1) +
    '%, tandang ' + (avg[2] * 100).toFixed(1) + '% vs ' + (real[2] * 100).toFixed(1) + '%');

  // Dixon-Coles: Poisson biasa meremehkan skor rendah/seri. tau mengoreksi 0-0, 0-1, 1-0, 1-1.
  function probsDC(lamA, lamB, rho) {
    const pmf = (k, lam) => { let p = Math.exp(-lam); for (let i = 1; i <= k; i += 1) p *= lam / i; return p; };
    let h = 0, d = 0, a = 0;
    for (let i = 0; i <= 6; i += 1) {
      for (let j = 0; j <= 6; j += 1) {
        let tau = 1;
        if (i === 0 && j === 0) tau = 1 - lamA * lamB * rho;
        else if (i === 1 && j === 0) tau = 1 + lamB * rho;
        else if (i === 0 && j === 1) tau = 1 + lamA * rho;
        else if (i === 1 && j === 1) tau = 1 - rho;
        const p = Math.max(0, pmf(i, lamA) * pmf(j, lamB) * tau);
        if (i > j) h += p; else if (i === j) d += p; else a += p;
      }
    }
    const t = h + d + a || 1;
    return [h / t, d / t, a / t];
  }

  const train = rows.filter((r) => r.season !== '2026/2027');
  const test = rows.filter((r) => r.season === '2026/2027');
  const evalRho = (set, rho) => {
    let hit = 0, brier = 0, ll = 0;
    for (const r of set) {
      const pr = rho === 0 ? r.probs : probsDC(r.lamA, r.lamB, rho);
      let best = 0;
      for (let k = 1; k < 3; k += 1) if (pr[k] > pr[best]) best = k;
      if (best === r.actualIdx) hit += 1;
      for (let k = 0; k < 3; k += 1) brier += (pr[k] - (k === r.actualIdx ? 1 : 0)) ** 2;
      ll -= Math.log(Math.max(pr[r.actualIdx], 1e-9));
    }
    return { hit: hit / set.length, brier: brier / set.length, ll: ll / set.length };
  };
  if (train.length > 200 && test.length > 50) {
    console.log('\nUji koreksi skor rendah (Dixon-Coles), dilatih di 2 musim lalu, diuji di musim berjalan:');
    let bestRho = 0, bestBrier = Infinity;
    for (const rho of [0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.12, 0.15]) {
      const tr = evalRho(train, rho);
      console.log(`  rho=${rho.toFixed(2)} latih: benar ${(tr.hit * 100).toFixed(1)}% Brier ${tr.brier.toFixed(4)}`);
      if (tr.brier < bestBrier) { bestBrier = tr.brier; bestRho = rho; }
    }
    const base = evalRho(test, 0);
    const tuned = evalRho(test, bestRho);
    console.log(`  rho terpilih ${bestRho.toFixed(2)} -> uji musim berjalan: benar ${(tuned.hit * 100).toFixed(1)}% (tanpa koreksi ${(base.hit * 100).toFixed(1)}%), Brier ${tuned.brier.toFixed(4)} (tanpa koreksi ${base.brier.toFixed(4)})`);
  }

  const perLeague = {};
  for (const r of rows) {
    perLeague[r.league] = perLeague[r.league] || { n: 0, hit: 0 };
    perLeague[r.league].n += 1;
    if (r.hit) perLeague[r.league].hit += 1;
  }
  console.log('\nPer liga:');
  for (const [k, v] of Object.entries(perLeague)) {
    console.log(`  ${k}: ${v.n} laga, ${((v.hit / v.n) * 100).toFixed(1)}% benar`);
  }
})().catch((err) => {
  console.error('GAGAL:', err.message);
  process.exit(1);
});
