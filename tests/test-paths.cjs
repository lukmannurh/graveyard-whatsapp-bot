// Penjaga: tidak boleh ada path pemilik mesin di kode produksi.
// Semua path harus lewat src/paths.js supaya repo bisa dipasang di mesin lain.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ALLOWED = [
  path.join(ROOT, 'src', 'paths.js'), // satu-satunya tempat path mesin boleh tinggal
];

const files = [path.join(ROOT, 'index.js')];
for (const dir of ['src', 'scripts']) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) continue;
  for (const name of fs.readdirSync(abs)) {
    if (/\.(js|cjs|py)$/.test(name)) files.push(path.join(abs, name));
  }
}

const PATTERN = /\/home\/[a-z0-9_-]+\//i;
let pass = 0;
let fail = 0;

for (const file of files) {
  if (ALLOWED.includes(file)) continue;
  const rel = path.relative(ROOT, file);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const hit = line.match(PATTERN);
    if (!hit) return;
    // Baris komentar yang menyebut contoh path tidak dihitung.
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) return;
    fail += 1;
    console.log(`GAGAL  ${rel}:${i + 1}  ${hit[0]}  -> pakai src/paths.js`);
  });
  pass += 1;
}

// Modul paths harus bisa dimuat dan menghasilkan nilai yang masuk akal.
const paths = require(path.join(ROOT, 'src', 'paths.js'));
const checks = [
  ['DB_PATH absolut', path.isAbsolute(paths.DB_PATH)],
  ['AUTH_DIR absolut', path.isAbsolute(paths.AUTH_DIR)],
  ['DATA_DIR absolut', path.isAbsolute(paths.DATA_DIR)],
  ['semua direktori wajib berupa path', paths.REQUIRED_DIRS.every((d) => path.isAbsolute(d))],
];
for (const [label, ok] of checks) {
  if (ok) { pass += 1; console.log(`LULUS  ${label}`); } else { fail += 1; console.log(`GAGAL  ${label}`); }
}

console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
