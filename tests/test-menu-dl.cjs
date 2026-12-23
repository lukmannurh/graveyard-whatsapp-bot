'use strict';
/**
 * Uji handler .menu/.help/.dl dengan sock palsu: menangkap semua pesan
 * yang dikirim tanpa menyentuh WhatsApp atau jaringan.
 */
const { tryHandleMenuDownloadCommand } = require('../src/menu-download-handler');

const sent = [];
const fakeSock = {
  // Balasan pertama (dengan kutipan) sengaja dilempar gagal, supaya teruji
  // jalur cadangan "tanpa kutipan" yang dipakai handler.
  sendMessage: async (jid, payload, opts) => {
    if (opts && opts.quoted) throw new Error('quoted tidak didukung pada uji');
    sent.push({ jid, payload });
    return { key: { id: 'x' } };
  },
};
const fakeMsg = { key: { id: 'm1', remoteJid: 'g@g.us' } };
const logger = { info() {}, warn() {}, error() {} };

let fails = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fails += 1;
};

const run = async (text, extra = {}) => {
  sent.length = 0;
  const handled = await tryHandleMenuDownloadCommand({
    sock: fakeSock, msg: fakeMsg, text, chatId: 'g@g.us', groupChat: true,
    senderJid: '628111@s.whatsapp.net', logger, ...extra,
  });
  // Pesan terakhir ke grup adalah reaksi; isi sebenarnya ada di kiriman
  // sebelum itu (atau di kiriman yang membawa field `text`).
  const withText = sent.filter((x) => typeof x?.payload?.text === 'string');
  return { handled, last: withText[withText.length - 1] };
};

(async () => {
  // .menu
  let r = await run('.menu');
  check('.menu ditangani', r.handled === true);
  check('.menu kirim teks menu', !!r.last?.payload?.text?.includes('GRAVEYARD BOT'), r.last?.payload?.text?.slice(0, 30));
  check('.menu memuat baris .s', !!r.last?.payload?.text?.includes('*.s*'));
  check('.menu memuat baris -pad', !!r.last?.payload?.text?.includes('-pad'));
  check('.menu memuat .dl', !!r.last?.payload?.text?.includes('*.dl'));

  // .help sama dengan .menu
  r = await run('.help');
  check('.help ditangani', r.handled === true && !!r.last?.payload?.text?.includes('GRAVEYARD BOT'));

  // .dl tanpa URL -> minta link
  r = await run('.dl');
  check('.dl tanpa URL ditangani', r.handled === true);
  check('.dl tanpa URL minta link', /link/i.test(r.last?.payload?.text || ''), (r.last?.payload?.text || '').slice(0, 50));

  // .dl platform tak didukung -> tolak jelas
  r = await run('.dl https://example.com/video');
  check('.dl platform asing ditolak', r.handled === true && /Platform belum didukung/i.test(r.last?.payload?.text || ''));

  // .dl dengan URL valid -> masuk jalur unduh (tidak boleh return false)
  r = await run('.dl https://www.tiktok.com/@user/video/123');
  check('.dl URL valid masuk jalur unduh', r.handled === true);

  // bukan perintah -> tidak ditangani
  for (const t of ['halo', '.s', '.split', 'menu', '.menuX']) {
    r = await run(t);
    check(`"${t}" tidak ditangani`, r.handled === false);
  }

  console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
  process.exit(fails === 0 ? 0 : 1);
})();
