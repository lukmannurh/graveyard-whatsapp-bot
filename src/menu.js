/**
 * menu.js — Template UI WhatsApp untuk wa-bridge.
 * Mobile-first: soft-wrap alami (tanpa hard-wrap manual), tanpa indentasi liar.
 */

const MENU_TEXT = [
  '*GRAVEYARD BOT — MENU*',
  'Daftar perintah yang bisa digunakan:',
  '',
  '• *.dl <link>*',
  'Unduh TikTok, IG Reels, FB Video, YouTube & Twitter/X. Hasil dikirim ke DM kamu.',
  '',
  '• *.split* (reply video)',
  'Potong video jadi beberapa bagian @90 dtk (pas buat story WA). *.split 30* = @30 dtk, atau *.split 90 <link>* = unduh + potong sekaligus. Hasil ke DM.',
  '',
  '• *.s*',
  'Reply foto/video dengan .s untuk dijadikan stiker. Hasil ke DM.',
  'Video dipotong maksimal 10 detik (batas WhatsApp) lalu dikompres otomatis sampai muat, jadi tidak gagal karena ukuran.',
  'Gambar otomatis dipotong ke kotak 1:1, mengikuti subjek. Tambah *-pad* kalau ingin utuh dengan bingkai.',
  'Kalau videonya ada suaranya, stikernya ikut bersuara. Tambah *-noaudio* kalau mau diam.',
  '',
  '• *.s* (foto + voice note)',
  'Kirim foto sambil balas voice note pakai .s — suara VN-nya nempel ke stiker.',
  '',
  '• *.menu* / *.help*',
  'Menampilkan menu bantuan ini.',
  '',
  '───────────────',
  '_Catatan: Selain perintah di atas, bot tidak merespons obrolan di grup._',
].join('\n');

// Versi singkat utk DM (boleh sedikit lebih hangat)
const MENU_TEXT_DM = MENU_TEXT;

module.exports = { MENU_TEXT, MENU_TEXT_DM };
