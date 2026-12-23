#!/usr/bin/env python3
"""pasang-guard-stream.py - pasang ulang guard stream:error ack di Baileys.

KENAPA: Baileys memutus koneksi setiap kali WhatsApp mengirim
<stream:error><ack class="status" type="media" id="..."/></stream:error>.
WhatsApp mengirim stanza itu secara berkala (terukur: tepat tiap 3000 detik)
dan Baileys memperlakukannya sebagai alasan disconnect. Hasilnya siklus
putus-sambung tiap ~50 menit, 30x sehari, tanpa pesan hilang tetapi dengan
jendela reconnect yang berisiko.

Patch ini membuat reader mengabaikan reasonNode.tag == 'ack'.

KENAPA SCRIPT, BUKAN PATCH SEKALI: patch ada di node_modules. `npm install`,
`npm ci`, atau upgrade Baileys menghapusnya tanpa suara. Script ini idempoten
dan aman dijalankan berulang. Pasang sebagai postinstall:

    pip tidak perlu; jalankan: python3 ~/wa-bridge/pasang-guard-stream.py

Exit 0 = guard terpasang (baru atau sudah ada). Exit 1 = gagal.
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

SOCK = _baileys_file('socket.js')

MARKER = "stream:error ack diabaikan"

OLD = """    ws.on('CB:stream:error', (node) => {
        const [reasonNode] = getAllBinaryNodeChildren(node);
        logger.error({ reasonNode, fullErrorNode: node }, 'stream errored out');
        const { reason, statusCode } = getErrorCodeFromStreamError(node);
        void end(new Boom(`Stream Errored (${reason})`, { statusCode, data: reasonNode || node }));
    });"""

NEW = """    ws.on('CB:stream:error', (node) => {
        const [reasonNode] = getAllBinaryNodeChildren(node);
        logger.error({ reasonNode, fullErrorNode: node }, 'stream errored out');
        // WhatsApp mengirim stream:error berisi <ack class="status" type="media">
        // yang merujuk pesan lama. Selain itu tidak ada alasan untuk memutus
        // koneksi: reasonNode.tag 'ack' bukan alasan disconnect yang sah.
        // Memutus di sini membuat siklus putus-sambung tiap 50 menit yang
        // membuang waktu dan berisiko kehilangan pesan saat jendela reconnect.
        if (reasonNode && reasonNode.tag === 'ack') {
            logger.warn({ id: reasonNode.attrs && reasonNode.attrs.id }, '%s, koneksi dipertahankan');
            return;
        }
        const { reason, statusCode } = getErrorCodeFromStreamError(node);
        void end(new Boom(`Stream Errored (${reason})`, { statusCode, data: reasonNode || node }));
    });""" % MARKER


def main():
    if not os.path.exists(SOCK):
        print(f"GAGAL: {SOCK} tidak ada. Baileys belum terpasang?")
        return 1
    with open(SOCK, errors="replace") as fh:
        txt = fh.read()

    if MARKER in txt:
        print("guard sudah terpasang, tidak ada perubahan")
        return 0

    if OLD not in txt:
        print("GAGAL: blok asli tidak ditemukan. Versi Baileys berubah; "
              "periksa lib/Socket/socket.js dan sesuaikan OLD di script ini.")
        return 1

    bak = SOCK + ".bak-" + datetime.now().strftime("%Y%m%d-%H%M%S")
    shutil.copy2(SOCK, bak)
    with open(SOCK, "w") as fh:
        fh.write(txt.replace(OLD, NEW, 1))
    print(f"guard terpasang. Cadangan: {bak}")
    print("Restart wa-bridge agar berlaku: pm2 restart wa-bridge")
    return 0


if __name__ == "__main__":
    sys.exit(main())
