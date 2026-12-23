'use strict';
/**
 * Uji parser perintah stiker. Mengimpor src/sticker-command.js langsung, jadi
 * yang diuji adalah kode yang sama dengan yang dipakai bot.
 */

const { parseStickerCommand } = require('../src/sticker-command');

let fails = 0;
const eq = (label, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label} — dapat ${JSON.stringify(got)}${ok ? '' : `, harus ${JSON.stringify(want)}`}`);
    if (!ok) fails += 1;
};

// Diterima: perintah dasar, default crop + audio
for (const t of ['.s', '!s', '/s', '.sticker', '.stiker', '.ss', '.sound', '.stikerudio', '.stickerudio']) {
    const r = parseStickerCommand(t);
    eq(`terima ${t}`, r && r.wantAudio === true && r.stickerFit === 'crop', true);
}

// Mention di depan tidak merusak perintah
eq('caption mention', parseStickerCommand('@112391190778076 .s').token, '.s');
eq('caption mention + flag', parseStickerCommand('@112391190778076 .s -pad').stickerFit, 'pad');
// "@Graveyard BOT" bukan mention WhatsApp. WhatsApp mengirim mention sebagai
// "@<angka>", jadi teks nama itu tetap dihitung token biasa dan perintahnya
// tidak sah. Perilaku ini disengaja: jangan longgarkan tanpa bukti lapangan.

// Flag
eq('.s -noaudio', parseStickerCommand('.s -noaudio').wantAudio, false);
eq('.s -pad', parseStickerCommand('.s -pad').stickerFit, 'pad');
eq('.s -na', parseStickerCommand('.s -na').wantAudio, false);
eq('.s -noaudio -pad', parseStickerCommand('.s -noaudio -pad').stickerFit, 'pad');
eq('.s -noaudio -pad audio', parseStickerCommand('.s -noaudio -pad audio').wantAudio, false);
eq('.s -1versi', parseStickerCommand('.s -1versi').singleVersion, true);

// Ditolak: harus null
for (const t of ['.s halo apa kabar semua banget', 'halo .s', '.split', '.dl https://x.com/a', '']) {
    eq(`tolak "${t}"`, parseStickerCommand(t), null);
}

console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
process.exit(fails === 0 ? 0 : 1);
