'use strict';
/**
 * Uji src/deterministic-chain.js dengan socket palsu.
 * Yang diuji: urutan, kutipan, lanjut setelah galat, dan pemanggilan onReply.
 */
const { runDeterministicChain } = require('../src/deterministic-chain');

let gagal = 0;
const ok = (label, cond, extra = '') => {
    console.log(`${cond ? 'PASS' : 'GAGAL'}  ${label}${extra ? ` — ${extra}` : ''}`);
    if (!cond) gagal += 1;
};

const logger = { info() {}, error() {}, warn() {}, debug() {} };
const msg = { key: { id: 'abc' } };

function buatSock() {
    const kirim = [];
    return {
        kirim,
        sock: { sendMessage: async (chat, payload, opts) => { kirim.push({ chat, payload, opts }); return { key: { id: `s${kirim.length}` } }; } },
    };
}

(async () => {
    // 1. Jalur pertama yang menjawab menang, jalur berikutnya tidak dipanggil.
    {
        const { sock, kirim } = buatSock();
        const dipanggil = [];
        const steps = [
            { name: 'a', run: async () => { dipanggil.push('a'); return null; } },
            { name: 'b', run: async () => { dipanggil.push('b'); return 'jawaban b'; } },
            { name: 'c', run: async () => { dipanggil.push('c'); return 'jawaban c'; } },
        ];
        const hasil = await runDeterministicChain({ sock, msg, chatId: 'x', text: 'halo', logger, steps });
        ok('jalur kedua menjawab', hasil === true);
        ok('jalur ketiga tidak dipanggil', !dipanggil.includes('c'), dipanggil.join(','));
        ok('satu pesan terkirim', kirim.length === 1);
        ok('teks benar', kirim[0].payload.text === 'jawaban b');
        ok('pakai kutipan', kirim[0].opts && kirim[0].opts.quoted === msg);
    }

    // 2. Jalur yang melempar galat dilewati, bukan menghentikan rantai.
    {
        const { sock, kirim } = buatSock();
        const steps = [
            { name: 'rusak', run: async () => { throw new Error('meledak'); } },
            { name: 'sehat', run: async () => 'aman' },
        ];
        const hasil = await runDeterministicChain({ sock, msg, chatId: 'x', text: 'halo', logger, steps });
        ok('galat tidak menghentikan rantai', hasil === true);
        ok('balasan jalur sehat terkirim', kirim[0].payload.text === 'aman');
    }

    // 3. Tidak ada yang menjawab.
    {
        const { sock, kirim } = buatSock();
        const steps = [{ name: 'a', run: async () => null }, { name: 'b', run: async () => '' }];
        const hasil = await runDeterministicChain({ sock, msg, chatId: 'x', text: 'halo', logger, steps });
        ok('tanpa jawaban hasil false', hasil === false);
        ok('tidak ada pesan terkirim', kirim.length === 0);
    }

    // 4. onReply menerima teks, onSent menerima objek.
    {
        const { sock } = buatSock();
        const tersimpan = [];
        let terkirim = null;
        const steps = [{
            name: 'objek',
            run: async () => ({ text: 'skor 2-1', kickoff: 123 }),
            onSent: async ({ sent, out }) => { terkirim = { sent, out }; },
        }];
        await runDeterministicChain({ sock, msg, chatId: 'x', text: 'skor', logger, steps, onReply: (r) => tersimpan.push(r) });
        ok('onReply menerima teks', tersimpan[0] === 'skor 2-1', String(tersimpan[0]));
        ok('onSent menerima kickoff', terkirim && terkirim.out.kickoff === 123);
        ok('onSent menerima hasil kirim', Boolean(terkirim && terkirim.sent && terkirim.sent.key));
    }

    console.log(gagal === 0 ? '\nSEMUA LULUS' : `\n${gagal} GAGAL`);
    process.exit(gagal === 0 ? 0 : 1);
})();
