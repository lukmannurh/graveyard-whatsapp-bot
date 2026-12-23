// Uji end-to-end .split: dua perintah atas VIDEO YANG SAMA harus menghasilkan
// satu set pengiriman saja, dan satu pesan "Mengunduh" saja.
// Baileys di-stub supaya tidak menyentuh jaringan.
const Module = require('module');
const path = require('path');
const fs = require('fs');

const SRC = '/home/agentuser/wa-data/media/42477243367613_2026-11-07_14-57-29_3EB0239338D99860B9E6B6.mp4';
if (!fs.existsSync(SRC)) { console.log('SKIP: video uji tidak ada'); process.exit(0); }

const fileBuf = fs.readFileSync(SRC);
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === '@whiskeysockets/baileys') {
    return {
      jidNormalizedUser: (j) => String(j || '').split(':')[0],
      downloadMediaMessage: async () => fileBuf,
    };
  }
  return origLoad.apply(this, arguments);
};

const { tryHandleSplitCommand } = require('/home/agentuser/wa-bridge/split-handler.js');

const sent = [];
const sock = {
  user: { id: '6285156084217:50@s.whatsapp.net' },
  sendMessage: async (jid, payload) => { sent.push({ jid, payload }); return { key: { id: 'x' } }; },
};
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

// Video sumber: sidik sama di kedua perintah, msgId berbeda (kasus kirim ulang)
const videoSha = Buffer.from('a'.repeat(32));
function makeMsg(id) {
  return {
    key: { id, remoteJid: '42477243367613@lid', fromMe: true },
    message: {
      videoMessage: { fileSha256: videoSha, mediaKey: Buffer.from('b'.repeat(32)), caption: '.split 88' },
    },
  };
}

(async () => {
  const t0 = Date.now();
  await tryHandleSplitCommand({ sock, msg: makeMsg('MSG-A'), text: '.split 88', chatId: '42477243367613@lid', groupChat: false, senderJid: '42477243367613@lid', logger });
  await tryHandleSplitCommand({ sock, msg: makeMsg('MSG-B'), text: '.split 88', chatId: '42477243367613@lid', groupChat: false, senderJid: '42477243367613@lid', logger });

  const waiting = sent.filter((s) => String(s.payload.text || '').includes('Mengunduh video dari chat'));
  const videos = sent.filter((s) => s.payload.video);
  console.log('pesan "Mengunduh" :', waiting.length, waiting.length === 1 ? 'OK' : 'GAGAL (harus 1)');
  console.log('video terkirim    :', videos.length, videos.length === 2 ? 'OK (2 bagian)' : 'GAGAL (harus 2)');
  console.log('total pesan       :', sent.length);
  videos.forEach((v, i) => console.log('  bagian', i + 1, '->', v.payload.caption.split('\n')[0]));
  console.log('durasi uji        :', ((Date.now() - t0) / 1000).toFixed(1), 's');
  process.exit(waiting.length === 1 && videos.length === 2 ? 0 : 1);
})();
