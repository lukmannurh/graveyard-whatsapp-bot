'use strict';
/**
 * Uji extractHermesAnswer: dua bentuk keluaran CLI Hermes.
 *  - kotak : "╭─ ☤ Hermes ──╮ ... ╰──╯"  (format sekarang)
 *  - polos : "☤ Hermes" lalu garis "────────" (format lama)
 * Plus: gema prompt harus ditolak, keluaran kosong harus null.
 */
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/../index.js', 'utf8');

const grabFn = (name) => {
  const start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`fungsi ${name} tidak ada`);
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return src.slice(start, i + 1);
};
const grabConst = (name) => {
  const m = src.match(new RegExp(`const ${name} = [^;]+;`));
  if (!m) throw new Error(`konstanta ${name} tidak ada`);
  return m[0];
};

const prelude = [
  grabConst('MAX_REPLY_CHARS'),
  grabConst('PROMPT_ECHO_MARKERS'),
  grabConst('NOISE_LINE'),
  src.match(/function capReply\([\s\S]*?\n\}/)[0],
  grabFn('extractHermesAnswer'),
].join('\n');
const extract = new Function(`${prelude}\nreturn extractHermesAnswer;`)();

const RULE = '─'.repeat(70);
const boxed = [
  'Query: Balas satu kata: ok',
  'Initializing agent...',
  `╭─ ☤ Hermes ${RULE}╮`,
  'ok',
  `╰${RULE}╯`,
  '',
  'Resume this session with:',
  '  hermes --resume 20260101_000000_abcdef',
].join('\n');

const boxedMulti = [
  `╭─ ☤ Hermes ${RULE}╮`,
  'Baris satu.',
  '',
  'Baris dua.',
  `╰${RULE}╯`,
].join('\n');

const plain = [
  'Query: halo',
  '☤ Hermes',
  'jawaban polos',
  RULE,
  'Session: x',
].join('\n');

const echo = [
  `╭─ ☤ Hermes ${RULE}╮`,
  'Query: Deskripsikan isi gambar secara faktual dan teknis. Tulis SEMUA teks yang terbaca.',
  `╰${RULE}╯`,
].join('\n');

let fails = 0;
const eq = (label, got, want) => {
  const ok = got === want;
  console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label} — dapat ${JSON.stringify(got)}${ok ? '' : `, harus ${JSON.stringify(want)}`}`);
  if (!ok) fails += 1;
};

eq('format kotak satu baris', extract(boxed), 'ok');
eq('format kotak banyak baris', extract(boxedMulti), 'Baris satu.\n\nBaris dua.');
eq('format polos lama', extract(plain), 'jawaban polos');
eq('gema prompt ditolak', extract(echo), null);
eq('keluaran tanpa header', extract('halo dunia'), null);
eq('keluaran kosong', extract(''), null);

// Bukti dari keluaran CLI nyata (kalau ada di disk)
if (fs.existsSync('/tmp/boxed.txt')) {
  const real = extract(fs.readFileSync('/tmp/boxed.txt', 'utf8'));
  eq('keluaran CLI nyata terbaca', typeof real === 'string' && real.length > 0, true);
  if (real) console.log(`      isi: ${JSON.stringify(real.slice(0, 60))}`);
}

console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
process.exit(fails === 0 ? 0 : 1);
