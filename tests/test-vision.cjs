'use strict';

// Uji ini memanggil Hermes CLI dan model. Bukan uji unit.
if (!process.env.RUN_LIVE) {
  console.log('SKIP: butuh model dan jaringan, jalankan dengan RUN_LIVE=1');
  process.exit(0);
}
/**
 * Uji jalur vision nyata: gambar berisi teks -> Hermes CLI dengan --image
 * harus mengembalikan deskripsi, BUKAN gema prompt.
 *
 * Memakai extractHermesAnswer asli dari index.js supaya yang diuji sama
 * dengan yang dipakai bot.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const src = fs.readFileSync(__dirname + '/../index.js', 'utf8');
const grabFn = (name) => {
  const start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`fungsi ${name} tidak ada`);
  let depth = 0;
  let i = src.indexOf('{', start);
  const begin = i;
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

const HERMES = '/home/agentuser/.local/bin/hermes';
const TMP = '/tmp/vision-test';
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
const img = path.join(TMP, 'teks.png');

// Gambar putih dengan tulisan hitam besar: mudah diverifikasi.
execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
  '-i', 'color=c=white:s=900x400:d=1', '-frames:v', '1',
  '-vf', "drawtext=text='KODE AUDIT 4721':fontcolor=black:fontsize=90:x=40:y=150", img]);

const prompt = 'Sebutkan angka yang tertulis di gambar ini. Jawab singkat.';
const session = 'wa-vision-probe-' + Date.now();

const run = () => new Promise((resolve) => {
  execFile(HERMES, ['chat', '-q', prompt, '--oneshot', '--format', 'text',
    '--continue', session, '--create-if-missing', '-m', 'wa-combo', '--image', img],
  { timeout: 150000, cwd: '/home/agentuser', maxBuffer: 20 * 1024 * 1024 },
  (err, stdout) => resolve({ err, stdout: String(stdout || '') }));
});

(async () => {
  let fails = 0;
  const check = (label, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'GAGAL'}  ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) fails += 1;
  };

  check('gambar uji dibuat', fs.existsSync(img), `${fs.statSync(img).size} B`);

  const { stdout } = await run();
  const ans = extract(stdout);
  check('jawaban berhasil diekstrak', !!ans, ans ? `${ans.length} char` : 'null');
  if (ans) {
    check('jawaban bukan gema prompt', !/Deskripsikan isi gambar secara faktual/i.test(ans));
    check('jawaban memuat angka yang benar (4721)', /4721/.test(ans.replace(/\s/g, '')), ans.slice(0, 80).replace(/\n/g, ' '));
  }

  console.log(fails === 0 ? '\nSEMUA LULUS' : `\n${fails} GAGAL`);
  process.exit(fails === 0 ? 0 : 1);
})();
