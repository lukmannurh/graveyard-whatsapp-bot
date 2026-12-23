'use strict';
/**
 * Uji parser perintah .s: token & flag yang harus diterima / ditolak.
 * Logika diambil dari index.js produksi supaya yang diuji kode asli.
 *
 * Pendekatan: potong badan tryHandleStickerCommand, ganti bagian setelah
 * parsing dengan penanda, jadi yang diuji benar-benar regex + aturan token.
 */
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/../index.js', 'utf8');

// Ambil SEMUA konstanta regex satu baris dari index.js. Dulu daftarnya ditulis
// tangan, dan uji ini diam-diam rusak saat SINGLE_VERSION_RE ditambahkan:
// ReferenceError ditelan try/catch, hasilnya undefined, bukan gagal jelas.
const block = (src.match(/^const [A-Z][A-Z0-9_]*_RE = .*;$/gm) || []).join('\n');
if (!block.includes('STICKER_CMD_RE')) throw new Error('konstanta regex tidak ditemukan di index.js');

const head = 'async function tryHandleStickerCommand({ sock, msg, text, chatId, groupChat, senderJid, logger }) {';
const start = src.indexOf(head);
if (start === -1) throw new Error('tryHandleStickerCommand tidak ditemukan');
// Ambil sampai baris "const react = async" (sesudah parsing selesai).
const cutMarker = 'const react = async (emoji) =>';
const end = src.indexOf(cutMarker, start);
if (end === -1) throw new Error('titik potong parsing tidak ditemukan');
const body = src.slice(start + head.length, end);

const factory = new Function(`
${block}
let out = null;
async function probe(text) {
  out = null;
  const fn = async ({ msg, text, chatId, groupChat, senderJid, logger }) => {${body}
    return { wantAudio, stickerFit, token: tokens[cmdIdx] };
  };
  try { return await fn({ msg: { key: {} }, text, chatId: 'x@s.whatsapp.net', groupChat: false, senderJid: 'x@s.whatsapp.net', logger: { info(){}, warn(){} } }); }
  catch (e) { return { error: e.message }; }
}
return { probe, STICKER_CMD_RE, NO_AUDIO_RE, STICKER_PAD_RE };
`);

const api = factory();

let fails = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label} — dapat ${JSON.stringify(got)}${ok ? '' : `, harus ${JSON.stringify(want)}`}`);
  if (!ok) fails += 1;
};

(async () => {
  // Diterima: perintah dasar, default crop + audio
  for (const t of ['.s', '!s', '/s', '.sticker', '.stiker', '.ss', '.sound', '.stikerudio']) {
    const r = await api.probe(t);
    eq(`terima ${t}`, r && r.wantAudio === true && r.stickerFit === 'crop', true);
  }
  // Flag
  eq('.s -noaudio', (await api.probe('.s -noaudio')).wantAudio, false);
  eq('.s -pad', (await api.probe('.s -pad')).stickerFit, 'pad');
  eq('.s -na', (await api.probe('.s -na')).wantAudio, false);
  eq('.s -noaudio -pad', (await api.probe('.s -noaudio -pad')).stickerFit, 'pad');
  eq('.s -noaudio -pad audio', (await api.probe('.s -noaudio -pad')).wantAudio, false);
  // Ditolak: harus mengembalikan false (bukan objek)
  for (const t of ['.s halo apa kabar semua banget', 'halo .s', '.split', '.dl https://x.com/a', '']) {
    eq(`tolak "${t}"`, await api.probe(t), false);
  }

  console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
  process.exit(fails === 0 ? 0 : 1);
})();
