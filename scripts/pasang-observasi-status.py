#!/usr/bin/env python3
"""pasang-observasi-status.py - counter observasi ringan untuk jalur status.

TUJUAN: buktikan secara nyata bahwa patch 50-menit tersentuh trafik.
Tanpa ini, verifikasi hanya bisa melihat "CB:status = 0" dan tidak bisa
membedakan dua kemungkinan yang sangat berbeda:
  a. stanza <status> tidak pernah datang  -> patch belum teruji
  b. patch tidak termuat di RAM           -> patch rusak

Counter memakai globalThis supaya tidak ada risiko TDZ atau salah lingkup:
tidak perlu deklarasi di awal fungsi socket, bertahan lintas reconnect,
dan tidak bergantung urutan definisi.

Kebisingan: log hanya pada kemunculan PERTAMA dan tiap kelipatan 10.
Satu stanza status per 10 tidak mengubah karakter log.

Idempoten. Dipanggil postinstall di package.json.
Exit 0 = terpasang atau sudah ada. Exit 1 = anchor tidak ditemukan.
"""
import os
import shutil
import sys
from datetime import datetime

def _baileys_file(name):
    """Cari berkas Baileys relatif ke repo ini, lalu jatuh ke path lama.

    Dulu path ditulis mati ~/wa-bridge. Akibatnya patch gagal senyap saat repo
    dipasang di folder lain, termasuk di CI. postinstall menelan galat itu
    dengan exit 0, jadi tidak ada yang sadar patch tidak terpasang.
    """
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidate = os.path.join(repo, 'node_modules', '@whiskeysockets', 'baileys',
                             'lib', 'Socket', name)
    if os.path.exists(candidate):
        return candidate
    return os.path.expanduser(f"~/wa-bridge/node_modules/@whiskeysockets/baileys/lib/Socket/{name}")

RECV = _baileys_file('messages-recv.js')

MARK_ACK = "OBS:status-ack"
MARK_DROP = "OBS:status-drop"

# --- Situs 1: handleStatus (jalur ack stanza <status> puncak) ---
ACK_OLD = """    const handleStatus = async (node) => {
        try {
            await sendMessageAck(node);
        }
        catch (error) {
            onUnexpectedError(error, 'acking status stanza');
        }
    };"""

ACK_NEW = """    const handleStatus = async (node) => {
        // %s: bukti patch tersentuh trafik. Log kemunculan pertama + tiap 10.
        try {
            const n = (globalThis.__cbStatusAck = (globalThis.__cbStatusAck || 0) + 1);
            if (n === 1 || n %% 10 === 0) {
                logger.info({ count: n, id: node && node.attrs && node.attrs.id },
                    'status stanza di-ack');
            }
        }
        catch (e) { }
        try {
            await sendMessageAck(node);
        }
        catch (error) {
            onUnexpectedError(error, 'acking status stanza');
        }
    };""" % MARK_ACK

# --- Situs 2: cabang drop status gagal-dekripsi ---
DROP_OLD = """                        if (isJidStatusBroadcast(msg.key.remoteJid)) {
                            logger.warn({ msgId: msg.key.id, remoteJid: msg.key.remoteJid },
                                'status gagal didekripsi, ack positif (drop) untuk memutus loop');"""

DROP_NEW = """                        if (isJidStatusBroadcast(msg.key.remoteJid)) {
                            // %s: bukti jalur drop tersentuh. Tidak pernah tercapai
                            // berarti tidak ada status yang gagal didekripsi.
                            try {
                                const dn = (globalThis.__cbStatusDrop = (globalThis.__cbStatusDrop || 0) + 1);
                                if (dn === 1 || dn %% 10 === 0) {
                                    logger.info({ count: dn }, 'status drop terpicu');
                                }
                            }
                            catch (e) { }
                            logger.warn({ msgId: msg.key.id, remoteJid: msg.key.remoteJid },
                                'status gagal didekripsi, ack positif (drop) untuk memutus loop');""" % MARK_DROP

PATCHES = [("counter ack status", ACK_OLD, ACK_NEW, MARK_ACK),
           ("counter drop status", DROP_OLD, DROP_NEW, MARK_DROP)]


def main():
    if not os.path.exists(RECV):
        print(f"GAGAL: {RECV} tidak ada.")
        return 1
    with open(RECV, errors="replace") as fh:
        txt = fh.read()

    todo = [p for p in PATCHES if p[3] not in txt]
    if not todo:
        print("counter observasi sudah terpasang, tidak ada perubahan")
        return 0

    # Prasyarat: patch dasarnya harus ada. Jangan menambal di atas kode tanpa patch.
    if "CB:status ack" not in txt or "CB:status drop" not in txt:
        print("GAGAL: patch dasar (CB:status ack / CB:status drop) belum terpasang.")
        print("Jalankan dulu: python3 pasang-ack-status.py && python3 pasang-ack-status-decrypt.py")
        return 1

    missing = [name for name, old, _, _ in todo if old not in txt]
    if missing:
        print("GAGAL: anchor tidak ditemukan: " + ", ".join(missing))
        print("Versi Baileys berubah. Sesuaikan anchor di script ini.")
        return 1

    out = txt
    for name, old, new, mark in todo:
        if out.count(old) != 1:
            print(f"GAGAL: anchor '{name}' muncul {out.count(old)}x, harus 1.")
            return 1
        out = out.replace(old, new, 1)

    bak = RECV + ".bak-obs-" + datetime.now().strftime("%Y%m%d-%H%M%S")
    shutil.copy2(RECV, bak)
    with open(RECV, "w") as fh:
        fh.write(out)

    print(f"counter observasi terpasang ({len(todo)} bagian). Cadangan: {bak}")
    print("Restart wa-bridge agar berlaku: pm2 restart wa-bridge")
    return 0


if __name__ == "__main__":
    sys.exit(main())
