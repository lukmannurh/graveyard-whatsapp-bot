'use strict';
/**
 * Uji src/time-wib.js. VPS berjalan di UTC, jadi satu-satunya cara agar
 * hasilnya benar adalah membandingkan dengan jam WIB yang dihitung tetap.
 */
const { wibNow, wibTime, wibStamp, wibFull } = require('../src/time-wib');

let gagal = 0;
const ok = (label, cond, extra = '') => {
    console.log(`${cond ? 'PASS' : 'GAGAL'}  ${label}${extra ? ` — ${extra}` : ''}`);
    if (!cond) gagal += 1;
};
const eq = (label, got, want) => ok(label, got === want, `dapat ${JSON.stringify(got)}`);

// 2026-12-23T03:05:07Z = 10:05:07 WIB
const tetap = new Date('2026-12-23T03:05:07Z');

eq('wibStamp menghormati WIB', wibStamp(tetap), '2026-12-23 10:05:07');

// 2026-12-31T17:30:00Z = 2027-01-01 00:30 WIB (lewat tengah malam, ganti tahun)
eq('wibStamp lewat tengah malam', wibStamp(new Date('2026-12-31T17:30:00Z')), '2027-01-01 00:30:00');

ok('wibNow format YYYY-MM-DD HH:mm:ss', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(wibNow()), wibNow());
ok('wibNow jam masuk akal', (() => {
    const jam = Number(wibNow().slice(11, 13));
    return Number.isInteger(jam) && jam >= 0 && jam <= 23;
})());
ok('wibTime berisi angka', /\d/.test(wibTime()), wibTime());

eq('wibFull menambah label', wibFull('2026-12-23 10:00'), '2026-12-23 10:00 WIB');
eq('wibFull kosong', wibFull(''), '(tidak tercatat)');
eq('wibFull null', wibFull(null), '(tidak tercatat)');

console.log(gagal === 0 ? '\nSEMUA LULUS' : `\n${gagal} GAGAL`);
process.exit(gagal === 0 ? 0 : 1);
