// Uji unit logika isMaster() baru tanpa menyalakan bridge.
// Fungsi diambil langsung dari index.js supaya yang diuji = kode produksi.
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/../index.js', 'utf8');
const grab = (re) => {
  const m = src.match(re);
  if (!m) throw new Error('pola tidak ketemu: ' + re);
  return m[0];
};

// Nomor master dibaca dari modul konfigurasi asli, bukan dipotong dari
// index.js: konfigurasi sudah pindah ke src/config.js.
const { MASTER_NUMBER } = require('../src/config');

const parts = [
  `const MASTER_NUMBER = ${JSON.stringify(MASTER_NUMBER)};`,
  grab(/const MASTER_LIDS = new Set\(\[[^\]]*\]\);/),
  grab(/const lidPhoneCache = new Map\(\);/),
  grab(/const LID_CACHE_MAX = \d+;/),
  grab(/function isMasterPhone\([\s\S]*?\n}\n/),
  grab(/function extractSenderNumber\([\s\S]*?\n}\n/),
  'let CONTACTS = {};',
  'const getContact = { get: (k) => CONTACTS[k] || undefined };',
  grab(/function isMaster\(number[\s\S]*?\n}\n/),
  'module.exports = { isMaster, setContacts: (c) => { CONTACTS = c; } };',
].join('\n');

const tmp = '/tmp/ismaster_extracted.js';
fs.writeFileSync(tmp, parts);
const { isMaster, setContacts } = require(tmp);

let pass = 0, fail = 0;
const t = (label, got, want) => {
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (dapat ${got}, harus ${want})`);
};

setContacts({});
t('nomor master format internasional', isMaster('6282210371333'), true);
t('nomor master format lokal 08', isMaster('082210371333'), true);
t('LID statis terdaftar', isMaster('42477243367613'), true);
t('LID baru + PN master di key pesan', isMaster('555000111', { altNumbers: ['6282210371333'] }), true);
t('nomor asing', isMaster('123456789'), false);
t('LID asing + PN asing', isMaster('555000222', { altNumbers: ['628999999999'] }), false);

// Simulasi WhatsApp merotasi LID: tidak ada di MASTER_LIDS, tapi contacts punya mapping
setContacts({ '777888999@lid': { jid: '777888999@lid', phone_number: '6282210371333' } });
t('LID dirotasi, mapping di contacts', isMaster('777888999', { jid: '777888999@lid' }), true);
t('cache LID→nomor aktif setelah lookup pertama', isMaster('777888999'), true);

// Mapping contacts milik orang lain tidak boleh jadi master
setContacts({ '111222333@lid': { jid: '111222333@lid', phone_number: '628111222333' } });
t('LID orang lain di contacts bukan master', isMaster('111222333', { jid: '111222333@lid' }), false);

console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
