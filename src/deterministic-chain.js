'use strict';
/**
 * Rantai perintah deterministik.
 *
 * Pesan masuk dicoba ke beberapa jalur lebih dulu sebelum menyentuh model:
 * status, keluar grup, ringkasan, ekspor, intent lokal, pertandingan. Setiap
 * jalur mengembalikan teks balasan atau null. Jalur yang melempar galat tidak
 * menghentikan jalur berikutnya.
 *
 * Modul ini tidak tahu isi tiap jalur. Ia hanya mengatur urutan, pengiriman,
 * dan penanganan galat. Itu membuat urutannya bisa diuji tanpa WhatsApp.
 */

/**
 * @param {object} opts
 * @param {object} opts.sock        socket Baileys
 * @param {object} opts.msg         pesan asal, untuk kutipan
 * @param {string} opts.chatId      tujuan kirim
 * @param {string} opts.text        teks pesan
 * @param {object} opts.logger      logger pino
 * @param {Array}  opts.steps       daftar { name, run, onSent? }
 * @param {Function} [opts.onReply] dipanggil dengan teks balasan yang terkirim
 * @returns {Promise<boolean>} true bila salah satu jalur menjawab
 */
async function runDeterministicChain({ sock, msg, chatId, text, logger, steps, onReply }) {
    for (const step of steps) {
        let out;
        try {
            out = await step.run({ sock, msg, chatId, text });
        } catch (err) {
            logger.error({ err: err && err.message, step: step.name }, `${step.name} gagal, lanjut ke langkah berikut`);
            continue;
        }
        if (!out) continue;

        const isObject = typeof out === 'object';
        const reply = isObject ? out.text : out;
        if (!reply) continue;

        const sent = await sock.sendMessage(chatId, { text: reply }, { quoted: msg });
        if (typeof onReply === 'function') onReply(reply);
        if (typeof step.onSent === 'function') {
            await step.onSent({ sent, out, reply });
        }
        logger.info({ chatId, step: step.name, chars: reply.length }, 'Jalur deterministik menjawab');
        return true;
    }
    return false;
}

module.exports = { runDeterministicChain };
