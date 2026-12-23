'use strict';
/**
 * Waktu WIB. Satu tempat untuk format tanggal dan jam, supaya prompt AI,
 * transkrip, dan cap waktu berkas tidak berbeda format.
 *
 * Zona waktu dikunci ke Asia/Jakarta. VPS berjalan di UTC, jadi jangan pakai
 * new Date().toLocaleString() tanpa timeZone.
 */

/** Format: YYYY-MM-DD HH:mm:ss. Dipakai prompt AI. */
function wibNow() {
  // Format: YYYY-MM-DD HH:mm:ss WIB (presisi tinggi untuk prompt AI)
  const d = new Date();
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

/** Jam saja, format Indonesia. */
function wibTime() {
  return new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false });
}

/** Cap waktu untuk berkas dan log. */
function wibStamp(d = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const g = (t) => parts.find((p) => p.type === t)?.value || '00';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
}

/** Tambahkan label WIB ke string waktu yang sudah tersimpan. */
function wibFull(v) {
  const s = String(v || '').trim();
  return s ? `${s} WIB` : '(tidak tercatat)';
}

module.exports = { wibNow, wibTime, wibStamp, wibFull };
