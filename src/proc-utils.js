'use strict';
// Umur proses tanpa spawn `ps`.
//
// `ps -o etimes=` memanggil proses baru untuk setiap PID. Di dalam interval
// janitor itu memblokir event loop. /proc/<pid>/stat sudah memuat starttime
// dalam satuan clock tick, jadi umur bisa dihitung dengan satu pembacaan.
//
// Format /proc/<pid>/stat: `pid (comm) state ppid ...`. Kolom comm bisa
// memuat spasi dan tanda kurung, jadi pemisahan dilakukan dari kurung tutup
// TERAKHIR. Setelah itu field 3 = state berada di indeks 0, sehingga field 22
// (starttime) berada di indeks 19.

const fs = require('fs');

// Linux x86_64 dan arm64 memakai 100 tick per detik.
const CLK_TCK = Number(process.env.CLK_TCK || 100);

function ageSecondsFromStat(statText, uptimeSec, hz = CLK_TCK) {
  if (typeof statText !== 'string' || !Number.isFinite(uptimeSec)) return null;
  if (!Number.isFinite(hz) || hz <= 0) return null;
  const close = statText.lastIndexOf(')');
  if (close < 0) return null;
  const rest = statText.slice(close + 2).trim().split(/\s+/);
  const startTicks = Number(rest[19]);
  if (!Number.isFinite(startTicks) || startTicks <= 0) return null;
  const age = uptimeSec - startTicks / hz;
  return age > 0 ? age : 0;
}

function procAgeSeconds(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const up = fs.readFileSync('/proc/uptime', 'utf8');
    const uptimeSec = Number(up.split(' ')[0]);
    return ageSecondsFromStat(stat, uptimeSec);
  } catch (_) {
    return null;
  }
}

module.exports = { ageSecondsFromStat, procAgeSeconds, CLK_TCK };
