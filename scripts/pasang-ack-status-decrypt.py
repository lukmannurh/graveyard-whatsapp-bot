#!/usr/bin/env python3
"""pasang-ack-status-decrypt.py - ack positif untuk status@broadcast yang gagal didekripsi.

AKAR KEDUA (poison-message loop), bukan akar pertama:
Akar pertama: stanza puncak `<status>` tidak punya handler -> tidak pernah di-ack.
Ditangani pasang-ack-status.py (listener CB:status).

Akar kedua (script ini):
`status@broadcast` yang GAGAL DIDEKRIPSI masuk ke cabang retry, lalu di-NACK
dengan NACK_REASONS.UnhandledError. Server menandai stanza itu masih tertunda.
Pada reconnect status yang sama dikirim ulang, gagal lagi, di-NACK lagi.
Siklus tidak berhenti karena penghitung retry (msgRetryCache) dibuat baru tiap
reconnect. Hasil akhir: stream diputus ~50 menit dengan
<stream:error><ack class="status" type="media" id="..."/></stream:error>,
dan id yang sama terus diminta.

Bukti di host ini: 4 Des 2026 15:17:35 tercatat "failed to decrypt message"
untuk status@broadcast, lalu "sent retry receipt", lalu NACK.
Rujukan upstream: commit WhiskeySockets/Baileys 9ebf4f3
  "fix(messages-recv): ack undecryptable status@broadcast instead of NACK".

PERBAIKAN: untuk status@broadcast yang gagal didekripsi, kirim ACK POSITIF
(drop) alih-alih NACK. Isi status sementara dan tidak bisa dipulihkan, jadi
drop adalah perilaku yang benar.

DESAIN ANCHOR: anchor sengaja PENDEK. Anchor panjang yang mencakup blok
kedaluwarsa rapuh: satu perubahan kecil di blok itu membuat script menolak
memasang. Anchor di sini hanya cabang `else` + baris retry, dan sisipan
diletakkan TEPAT sebelum baris retry. Jadi blok kedaluwarsa tidak disentuh.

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

MARKER = "CB:status drop"

# Anchor pendek: hanya tiga hal yang dibutuhkan.
#   1. baris pembuka cabang CIPHERTEXT-else (pembeda dari cabang lain)
#   2. baris retry yang jadi sasaran sisipan
ANCHOR_COND = "if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT) {"
RETRY_LINE = "                        logger.debug('[handleMessage] Attempting retry request for failed decryption');"

GUARD = """                        // %s: status@broadcast yang gagal didekripsi di-NACK
                        // lewat cabang retry. Server mengulang status yang sama
                        // tiap reconnect dan memutus stream ~50 menit: loop racun.
                        // Isi status sementara dan tidak bisa dipulihkan, jadi
                        // ack positif (drop) adalah perilaku yang benar.
                        if (isJidStatusBroadcast(msg.key.remoteJid)) {
                            logger.warn({ msgId: msg.key.id, remoteJid: msg.key.remoteJid },
                                'status gagal didekripsi, ack positif (drop) untuk memutus loop');
                            acked = true;
                            return sendMessageAck(node);
                        }
""" % MARKER


def main():
    if not os.path.exists(RECV):
        print(f"GAGAL: {RECV} tidak ada. Baileys belum terpasang?")
        return 1
    with open(RECV, errors="replace") as fh:
        txt = fh.read()

    if MARKER in txt:
        print("ack status-decrypt sudah terpasang, tidak ada perubahan")
        return 0

    if ANCHOR_COND not in txt:
        print("GAGAL: penanda cabang CIPHERTEXT tidak ditemukan.")
        print("Versi Baileys berubah. Periksa cabang NO_MESSAGE_FOUND di messages-recv.js.")
        return 1

    # Cari baris retry SETELAH penanda cabang. Baris itu harus muncul tepat sekali
    # di wilayah ini; kalau lebih, anchor ambigu dan kita berhenti.
    pos_cond = txt.find(ANCHOR_COND)
    pos_retry = txt.find(RETRY_LINE, pos_cond)
    if pos_retry < 0:
        print("GAGAL: baris retry tidak ditemukan setelah cabang CIPHERTEXT.")
        print("Versi Baileys berubah. Sesuaikan RETRY_LINE di script ini.")
        return 1
    if txt.find(RETRY_LINE, pos_retry + 1) >= 0:
        print("GAGAL: baris retry muncul lebih dari sekali. Anchor ambigu.")
        return 1

    out = txt[:pos_retry] + GUARD + txt[pos_retry:]
    if out.count(MARKER) != 1:
        print("GAGAL: sisipan tidak menghasilkan tepat satu penanda.")
        return 1

    bak = RECV + ".bak-decrypt-" + datetime.now().strftime("%Y%m%d-%H%M%S")
    shutil.copy2(RECV, bak)
    with open(RECV, "w") as fh:
        fh.write(out)

    print(f"ack status-decrypt terpasang. Cadangan: {bak}")
    print("Restart wa-bridge agar berlaku: pm2 restart wa-bridge")
    return 0


if __name__ == "__main__":
    sys.exit(main())
