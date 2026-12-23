#!/usr/bin/env node
// tests/run.js — jalankan semua uji di folder ini, satu per satu.
//
// Pemakaian: node tests/run.js [pola] [--murni]
//   --murni  hanya uji yang tidak butuh ffmpeg, sharp, atau Python.
//            Ini himpunan yang dipakai job CI cepat.
//
// Keluar 0 bila semua lulus, 1 bila ada yang gagal, 2 bila tidak ada berkas.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const args = process.argv.slice(2);
const onlyPure = args.includes('--murni');
const pola = args.find(a => !a.startsWith('--')) || 'test-';

// Uji yang hanya memakai modul Node standar dan modul di src/.
const PURE = new Set([
    'test-chain.cjs',
    'test-extract.cjs',
    'test-ismaster.js',
    'test-menu-dl.cjs',
    'test-paths.cjs',
    'test-reply.cjs',
    'test-send-fn.cjs',
    'test-send-path.cjs',
    'test-sound-sticker.cjs',
    'test-split-dedupe.js',
    'test-static-audio.cjs',
    'test-sticker-cmd.cjs',
    'test-time-wib.cjs',
]);

const files = fs.readdirSync(DIR)
    .filter(f => f.startsWith(pola) && /\.(cjs|js)$/.test(f) && f !== 'run.js')
    .filter(f => (onlyPure ? PURE.has(f) : true))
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
        env: { ...process.env, WA_TEST: '1' },
    });
    const ms = Date.now() - mulai;
    const ok = r.status === 0;
    if (ok) lulus++; else { gagal++; gagalList.push(f); }
    console.log(`${(ok ? 'lulus' : 'GAGAL').padEnd(6)} ${f} (${ms} ms)`);
    if (!ok) {
        const out = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join('\n');
        if (out) console.log(out.replace(/^/gm, '       '));
    }
}

if (gagal > 0) console.log(`\ngagal: ${gagalList.join(', ')}`);
console.log(`\n${lulus} lulus, ${gagal} gagal, ${files.length} berkas`);
process.exit(gagal === 0 ? 0 : 1);
