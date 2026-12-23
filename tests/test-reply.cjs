'use strict';
/**
 * Uji src/reply.js. Fungsi murni: masuk teks, keluar teks.
 * Fokus pada perilaku yang pernah salah di produksi: balasan kepanjangan dan
 * tautan yang terbelah.
 */
const { MAX_REPLY_CHARS, capReply, langHint, stripMarkdown } = require('../src/reply');

let gagal = 0;
const eq = (label, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label} — dapat ${JSON.stringify(got)}${ok ? '' : `, harus ${JSON.stringify(want)}`}`);
    if (!ok) gagal += 1;
};
const ok = (label, cond) => {
    console.log(`${cond ? 'PASS' : 'GAGAL'}  ${label}`);
    if (!cond) gagal += 1;
};

// capReply
eq('teks pendek tidak berubah', capReply('halo'), 'halo');
eq('spasi tepi dibuang', capReply('  halo  '), 'halo');
eq('kosong jadi string kosong', capReply(null), '');

const panjang = Array.from({ length: 400 }, (_, i) => `baris ${i} isi pesan yang cukup panjang`).join('\n');
const dipotong = capReply(panjang);
ok('teks panjang dipotong', dipotong.length < panjang.length);
ok('ada penanda dipotong', /\(dipotong, terlalu panjang\)$/.test(dipotong));
ok('di bawah batas plus penanda', dipotong.length <= MAX_REPLY_CHARS + 40);

const tautan = 'https://example.com/jalur/yang/sangat/panjang?dengan=parameter&dan=lainnya';
const denganTautan = 'a'.repeat(MAX_REPLY_CHARS - 10) + ' ' + tautan;
const hasilTautan = capReply(denganTautan);
ok('tautan terbelah tidak dikirim', !hasilTautan.includes('https://example.com/jalur'));
ok('teks sebelum tautan tetap ada', hasilTautan.startsWith('aaaa'));

// langHint
eq('pertanyaan inggris', langHint('what is the price of this phone'), 'en');
eq('pertanyaan indonesia', langHint('berapa harga hp ini dan yang itu'), 'id');
eq('teks kosong dianggap indonesia', langHint(''), 'id');
eq('satu kata inggris tidak cukup', langHint('hello'), 'id');

// stripMarkdown
eq('bold dibuang', stripMarkdown('**tebal**'), 'tebal');
eq('miring dibuang', stripMarkdown('_miring_'), 'miring');
eq('tautan jadi teks biasa', stripMarkdown('[situs](https://example.com)'), 'situs (https://example.com)');
eq('teks biasa tidak berubah', stripMarkdown('halo dunia'), 'halo dunia');
eq('null tetap null', stripMarkdown(null), null);

console.log(gagal === 0 ? '\nSEMUA LULUS' : `\n${gagal} GAGAL`);
process.exit(gagal === 0 ? 0 : 1);
