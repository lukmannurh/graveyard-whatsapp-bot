'use strict';
/**
 * Parser perintah stiker: ".s", ".sticker", ".stikerudio", dan flag.
 *
 * Dipisah dari index.js supaya bisa diuji langsung. Sebelum ini uji memotong
 * badan tryHandleStickerCommand dari index.js dengan potongan string. Cara itu
 * rapuh: setiap helper baru yang dipanggil di tengah badan membuat uji gagal
 * dengan galat yang tidak jelas.
 *
 * Aturan: perintah harus jadi token pertama. Mention dibuang lebih dulu, jadi
 * caption "@bot .s" tetap sah. Kalimat yang hanya menyebut ".s" di tengah
 * ("halo .s") tidak memicu konversi.
 */

const STICKER_CMD_RE = /^[.!\/](s|sticker|stiker|ss|sound|stikerudio|stickerudio)$/i;
/** Flag matikan audio: -noaudio / --noaudio / -na */
const NO_AUDIO_RE = /^--?(noaudio|na|mute|tanpasuara)$/i;
/** -pad memaksa bingkai penuh (transparan di tepi) alih-alih crop 1:1. */
const STICKER_PAD_RE = /^--?(pad|fit|bingkai|full)$/i;
/** -1versi meminta satu hasil. Default dua versi. */
const SINGLE_VERSION_RE = /^--?(1versi|satu|single|1x)$/i;

/** Batas token. ".s -1versi" butuh ruang untuk token keempat. */
const MAX_TOKENS = 5;

/**
 * @param {string} text caption mentah
 * @returns {null|{token:string, wantAudio:boolean, stickerFit:'pad'|'crop', singleVersion:boolean}}
 *   null bila bukan perintah stiker yang sah.
 */
function parseStickerCommand(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;

    const cleaned = raw
        .replace(/@\d{5,}/g, ' ')
        .replace(/@\S+/g, ' ')
        .replace(/[\u200b-\u200f\u2068-\u206f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const tokens = cleaned.split(' ').filter(Boolean);
    if (!tokens.length) return null;

    const cmdIdx = tokens.findIndex((t) => STICKER_CMD_RE.test(t));
    if (cmdIdx !== 0 || tokens.length > MAX_TOKENS) return null;

    const token = tokens[cmdIdx];
    const flagTokens = tokens.filter((t) => t !== token);

    return {
        token,
        wantAudio: !flagTokens.some((t) => NO_AUDIO_RE.test(t)),
        stickerFit: flagTokens.some((t) => STICKER_PAD_RE.test(t)) ? 'pad' : 'crop',
        singleVersion: flagTokens.some((t) => SINGLE_VERSION_RE.test(t)),
    };
}

module.exports = {
    parseStickerCommand,
    STICKER_CMD_RE,
    NO_AUDIO_RE,
    STICKER_PAD_RE,
    SINGLE_VERSION_RE,
    MAX_TOKENS,
};
