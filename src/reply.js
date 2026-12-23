'use strict';
/**
 * Bentuk balasan: potong panjang, buang markdown, tebak bahasa, dan ekstrak
 * jawaban dari keluaran CLI Hermes.
 *
 * Semua fungsi di sini murni: masuk teks, keluar teks. Tidak menyentuh socket,
 * berkas, atau jaringan. Karena itu aman diuji langsung.
 */

const MAX_REPLY_CHARS = 3500;

// Penanda bahwa keluaran CLI masih memuat prompt kita, bukan jawaban model.
const PROMPT_ECHO_MARKERS = [
    '[KAPABILITAS YANG SUDAH AKTIF',
    '[Konteks grup]',
    '[Pesan WhatsApp dari Lukman',
    'DAFTAR GRUP WHATSAPP YANG KAMU IKUTI',
    'TRANSKRIP 40 PESAN TERAKHIR',
];

// Baris sampah dari CLI: banner sesi, judul, durasi.
const NOISE_LINE = /^(↻\s*Resumed session|Model restored from session\b|Resume this session with:|Session:\s|Title:\s|Duration:\s|Messages:\s|Query:)/i;

/** Potong balasan di batas baris. Tautan tidak boleh terbelah. */
function capReply(text) {
  const s = String(text || '').trim();
  if (s.length <= MAX_REPLY_CHARS) return s;
  // Potong di batas baris supaya tautan tidak terbelah di tengah.
  let cut = s.slice(0, MAX_REPLY_CHARS);
  const nl = cut.lastIndexOf('\n');
  cut = nl > MAX_REPLY_CHARS * 0.6 ? cut.slice(0, nl) : cut.replace(/\s+\S*$/, '');
  // Buang token terakhir bila itu tautan yang terbelah.
  cut = cut.replace(/\s*https?:\/\/\S*$/, '');
  return `${cut.trimEnd()}\n\n(dipotong, terlalu panjang)`;
}

/** Petunjuk bahasa dari teks pengirim. Inggris vs Indonesia, heuristik kata fungsi. */
function langHint(t) {
  const s = String(t || '').toLowerCase();
  const en = (s.match(/\b(the|is|are|was|were|what|who|whom|when|where|why|how|you|your|i|my|me|do|does|did|can|could|should|would|not|and|of|to|in|on|for|with|this|that|there|have|has|it|its)\b/g) || []).length;
  const id = (s.match(/\b(yang|di|ke|dari|apa|siapa|kapan|dimana|mana|gimana|bagaimana|kok|kan|sih|dong|aja|aku|kamu|gue|gw|itu|ini|boleh|nggak|gak|tidak|sudah|belum|juga|banget|sama|buat|dengan|untuk)\b/g) || []).length;
  if (en >= 2 && en > id) return 'en';
  return 'id';
}

/**
 * Ekstrak jawaban dari stdout CLI Hermes. KETAT.
 *
 * Percobaan pertama (longgar) pernah mengirim echo prompt + banner sesi ke user
 * sebagai "jawaban" (14.630 karakter). Sekarang hanya teks di antara header
 * "☤ Hermes" dan garis pemisah yang diterima. Tanpa header: null, biar jalur
 * cadangan yang menjawab.
 */
function extractHermesAnswer(out) {
  const text = String(out || '').replace(/\r/g, '');
  // Dua bentuk header yang pernah muncul:
  //   1) kotak  : "╭─ ☤ Hermes ─────╮"
  //   2) polos  : "☤ Hermes" lalu garis "─────"
  // Bentuk kotak ditutup "╰─────╯", bentuk polos ditutup "─────".
  let body = null;
  const boxed = text.match(/^[^\n]*☤\s*Hermes[^\n]*\n([\s\S]*?)\n[^\n]*╰─{5,}[^\n]*$/m);
  if (boxed) {
    body = boxed[1];
  } else {
    const plain = text.match(/☤\s*Hermes[^\n]*\n([\s\S]*?)\n─{10,}/);
    if (plain) body = plain[1];
  }
  if (body === null) return null;
  // Buang sisa garis kotak di tepi jawaban.
  const lines = body.split('\n');
  // Baris pembuka kotak (kalau ada) dan baris yang isinya hanya garis.
  if (lines.length && /[╭│]/.test(lines[0]) && !/[a-zA-Z0-9]/.test(lines[0])) lines.shift();
  const ans = lines
    .filter((line) => {
      const t = line.trim();
      // Buang baris garis kotak ("───", "│", "╰──╯"), tapi SIMPAN baris kosong
      // sebagai pemisah paragraf.
      return t === '' || !/^[│╭╰─]+$/.test(t);
    })
    .map((line) => line.replace(/^│\s?/, '').replace(/\s?│$/, ''))
    .filter((line) => !NOISE_LINE.test(line.trim()))
    .join('\n')
    .trim();
  if (!ans) return null;
  if (PROMPT_ECHO_MARKERS.some((k) => ans.includes(k))) return null;
  return capReply(ans);
}

function stripMarkdown(text) {
  if (!text) return text;
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)') // [teks](url) → teks (url)
    .replace(/\*\*(.+?)\*\*/g, '$1')   // **bold** → bold
    .replace(/\*(.+?)\*/g, '$1')        // *bold* → bold
    .replace(/__(.+?)__/g, '$1')        // __italic__ → italic
    .replace(/_(.+?)_/g, '$1');         // _italic_ → italic
}

module.exports = {
    MAX_REPLY_CHARS,
    PROMPT_ECHO_MARKERS,
    NOISE_LINE,
    capReply,
    langHint,
    extractHermesAnswer,
    stripMarkdown,
};
