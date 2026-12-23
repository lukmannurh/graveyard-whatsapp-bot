#!/usr/bin/env python3
"""pasang-ack-status.py - ack stanza <status> di Baileys (akar churn 50 menit).

AKAR MASALAH (bukan gejala):
Sejak akhir Sep 2026 WhatsApp mengirim status kontak sebagai stanza
puncak `<status>` (bukan lagi `message from="status@broadcast"`).
Baileys 7.0.0-rc14 hanya mendaftarkan handler untuk message, call, receipt,
notification, dan 'ack,class:message'. Tidak ada handler `status`, jadi stanza
itu TIDAK PERNAH di-ack.

Dampak berantai:
1. Semua pesan masuk DITAHAN server selama ack belum dikirim. Sesi tampak
   "open", kirim jalan, tapi tidak menerima apa pun.
2. Tepat ~50 menit (3000 detik) setelah connect, server menutup stream:
   <stream:error><ack class="status" type="media" id="..."/></stream:error>
3. Saat reconnect, status yang sama dikirim ulang dan kembali tidak di-ack.
   Siklus berulang tanpa akhir.

Ini cocok PERSIS dengan data terukur di host ini: putus tiap 3002-3004 detik,
stanza ack class:status type:media, id berulang, ~30x/hari.

PERBAIKAN: ack stanza itu. Sama seperti PR upstream #2883:
  a. handler handleStatus memanggil sendMessageAck di dalam try/catch
  b. entri ['status', handleStatus] di peta offline node, supaya status
     offline di-ack berurutan dengan node offline lain. Tanpa ini antrean
     offline macet dan pesan tetap tertahan.
  c. listener CB:status yang mengarah ke processNode
Urutan penting: handler HARUS didefinisikan sebelum peta memakainya,
kalau tidak `const` kena TDZ dan bridge gagal start.

KENAPA SCRIPT: patch ada di node_modules. `npm install`/`npm ci`/upgrade
Baileys menghapusnya. Script ini idempoten, dipanggil otomatis oleh
postinstall di package.json.

    python3 ~/wa-bridge/pasang-ack-status.py

Exit 0 = terpasang (baru atau sudah ada). Exit 1 = gagal, versi berubah.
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

MARKER = "CB:status ack"

# Handler + peta offline. Handler didefinisikan DULU, baru dipakai peta.
OLD_MAP = """    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['message', handleMessage],
        ['call', handleCall],
        ['receipt', handleReceipt],
        ['notification', handleNotification]
    ]), {"""

NEW_MAP = """    // %s: WhatsApp mengirim status kontak sebagai stanza puncak <status>.
    // Baileys tidak punya handler untuk tag itu, jadi tidak pernah di-ack.
    // Selama ack tertunda server MENAHAN pesan masuk, lalu memutus stream
    // ~50 menit kemudian dengan <ack class="status">. Ack polos tanpa kode
    // error: NACK membuat stanza tetap tertunda di server.
    const handleStatus = async (node) => {
        try {
            await sendMessageAck(node);
        }
        catch (error) {
            onUnexpectedError(error, 'acking status stanza');
        }
    };
    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['message', handleMessage],
        ['call', handleCall],
        ['receipt', handleReceipt],
        ['notification', handleNotification],
        // Tanpa entri ini status offline tidak pernah di-ack, antrean offline
        // tidak pernah selesai, dan server terus menahan pesan masuk.
        ['status', handleStatus]
    ]), {""" % MARKER

# Listener CB:status. processNode sudah ada di atasnya, jadi aman di sini.
OLD_LISTENER = """    ws.on('CB:ack,class:message', (node) => {
        handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'));
    });"""

NEW_LISTENER = """    ws.on('CB:ack,class:message', (node) => {
        handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'));
    });
    ws.on('CB:status', (node) => {
        processNode('status', node, 'acking status stanza', handleStatus)
            .catch(error => onUnexpectedError(error, 'acking status stanza'));
    });"""

PATCHES = [("handler + peta offline node", OLD_MAP, NEW_MAP),
           ("listener CB:status", OLD_LISTENER, NEW_LISTENER)]


def main():
    if not os.path.exists(RECV):
        print(f"GAGAL: {RECV} tidak ada. Baileys belum terpasang?")
        return 1
    with open(RECV, errors="replace") as fh:
        txt = fh.read()

    if MARKER in txt:
        print("ack <status> sudah terpasang, tidak ada perubahan")
        return 0

    missing = [name for name, old, _ in PATCHES if old not in txt]
    if missing:
        print("GAGAL: blok asli tidak ditemukan: " + ", ".join(missing))
        print("Versi Baileys berubah. Periksa lib/Socket/messages-recv.js "
              "dan sesuaikan OLD_* di script ini.")
        return 1

    bak = RECV + ".bak-" + datetime.now().strftime("%Y%m%d-%H%M%S")
    shutil.copy2(RECV, bak)
    out = txt
    for name, old, new in PATCHES:
        out = out.replace(old, new, 1)
    with open(RECV, "w") as fh:
        fh.write(out)

    print(f"ack <status> terpasang ({len(PATCHES)} bagian). Cadangan: {bak}")
    print("Restart wa-bridge agar berlaku: pm2 restart wa-bridge")
    return 0


if __name__ == "__main__":
    sys.exit(main())
