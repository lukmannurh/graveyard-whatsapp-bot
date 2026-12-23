#!/usr/bin/env node
// tests/run.js — jalankan semua uji di folder ini, satu per satu.
//
// Pemakaian: node tests/run.js [pola]
// Keluar 0 bila semua lulus. Uji yang butuh layanan luar boleh gagal;
// lihat catatan di README bagian "Uji".

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const pola = process.argv[2] || 'test-';
const files = fs.readdirSync(DIR)
    .filter(f => f.startsWith(pola) && /\.(cjs|js)$/.test(f))
    .sort();

if (files.length === 0) {
    console.error('tidak ada berkas uji');
    process.exit(2);
}

let lulus = 0, gagal = 0;
const gagalList = [];

for (const f of files) {
    const mulai = Date.now();
    const r = spawnSync(process.execPath, [path.join(DIR, f)], {
        timeout: 150000,
        encoding: 'utf8',
        env: { ...process.env, WA_TEST: '1' }
    });
    const ms = Date.now() - mulai;
    const ok = r.status === 0;
    if (ok) lulus++; else { gagal++; gagalList.push({ f, code: r.status, ms }); }
    const tanda = ok ? 'lulus' : 'GAGAL';
    console.log(`${tanda.padEnd(6)} ${f} (${ms} ms)`);
    if (!ok) {
        const out = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join('\n');
        if (out) console.log(out.replace(/^/gm, '       '));
    }
}

console.log(`\n${lulus} lulus, ${gagal} gagal, ${files.length} berkas`);
process.exit(gagal === 0 ? 0 : 1);
