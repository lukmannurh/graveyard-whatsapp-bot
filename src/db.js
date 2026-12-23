'use strict';
/**
 * Lapisan penyimpanan SQLite. Skema dan seluruh prepared statement ada di
 * sini. Modul lain tidak menulis SQL sendiri.
 *
 * Semua create/alter bersifat idempoten supaya instalasi baru dan DB lama
 * sama-sama jalan.
 */
const path = require('path');
const Database = require('better-sqlite3');
const logger = require('./logger');
const { DB_PATH } = require('./config');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('cache_size = -8000'); // 8MB cache di RAM, kurangi read I/O

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT,
    sender_number TEXT,
    text TEXT,
    gdrive_file_id TEXT,
    is_deleted INTEGER DEFAULT 0,
    timestamp TEXT
  )
`);
// Kolom tambahan dibuat idempoten: DB lama mungkin belum punya kolom ini.
try { db.exec('ALTER TABLE messages ADD COLUMN push_name TEXT'); } catch (_) { /* sudah ada */ }
try { db.exec('ALTER TABLE messages ADD COLUMN deleted_at TEXT'); } catch (_) { /* sudah ada */ }
// Index untuk query transkrip per chat terbaru. Tanpa ini setiap rangkuman
// memindai seluruh tabel (27 ribu baris dan terus naik sampai retensi habis).
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_id, timestamp)');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(timestamp)');

// State hitung mundur berjalan: timer bertahan lewat restart proses.
db.exec(`
  CREATE TABLE IF NOT EXISTS kickoff_tickers (
    msg_id TEXT PRIMARY KEY,
    chat_id TEXT,
    text TEXT,
    kickoff_utc INTEGER,
    created_at INTEGER
  )
`);

// Tabel cache kontak: LID/JID -> nama/nomor telepon
db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    phone_number TEXT,
    push_name TEXT,
    updated_at TEXT
  )
`);

const stmt = {
    upsertKickoffTicker: db.prepare('INSERT OR REPLACE INTO kickoff_tickers (msg_id, chat_id, text, kickoff_utc, created_at) VALUES (?, ?, ?, ?, ?)'),
    deleteKickoffTicker: db.prepare('DELETE FROM kickoff_tickers WHERE msg_id = ?'),
    listLiveKickoffTickers: db.prepare('SELECT * FROM kickoff_tickers WHERE kickoff_utc > ?'),
    pruneDeadKickoffTickers: db.prepare('DELETE FROM kickoff_tickers WHERE kickoff_utc <= ?'),
    upsertContact: db.prepare(`
      INSERT INTO contacts (jid, phone_number, push_name, updated_at)
      VALUES (@jid, @phone_number, @push_name, @updated_at)
      ON CONFLICT(jid) DO UPDATE SET
        phone_number = COALESCE(NULLIF(@phone_number, ''), contacts.phone_number),
        push_name = COALESCE(NULLIF(@push_name, ''), contacts.push_name),
        updated_at = @updated_at
    `),
    getContact: db.prepare('SELECT * FROM contacts WHERE jid = ?'),
    getAllContacts: db.prepare('SELECT * FROM contacts'),
    insertMsg: db.prepare(`
      INSERT INTO messages (message_id, chat_id, sender_number, text, gdrive_file_id, is_deleted, timestamp, push_name)
      VALUES (@message_id, @chat_id, @sender_number, @text, @gdrive_file_id, @is_deleted, @timestamp, @push_name)
      ON CONFLICT(message_id) DO UPDATE SET
        text = excluded.text,
        gdrive_file_id = excluded.gdrive_file_id,
        push_name = excluded.push_name,
        -- race anti-delete: jangan pernah menimpa status ditarik yang sudah tercatat
        is_deleted = CASE WHEN messages.is_deleted = 1 THEN 1 ELSE excluded.is_deleted END,
        deleted_at = COALESCE(messages.deleted_at, excluded.deleted_at)
    `),
    markDeleted: db.prepare('UPDATE messages SET is_deleted = 1, deleted_at = ? WHERE message_id = ?'),
    getMsg: db.prepare('SELECT * FROM messages WHERE message_id = ?'),
};

const kickoffTickerHooks = {
    onStart: (chatId, sentKey, text, kickoff) => {
        try {
            stmt.upsertKickoffTicker.run(String(sentKey.id), String(chatId), text, kickoff.utc, Date.now());
        } catch (err) {
            logger.warn({ err: err.message }, 'Gagal menyimpan state hitung mundur');
        }
    },
    onStop: (id) => {
        try { stmt.deleteKickoffTicker.run(String(id)); } catch (_) { /* sudah hilang */ }
    },
};

module.exports = {
    db,
    ...stmt,
    kickoffTickerHooks,
    DB_PATH,
    dbDir: path.dirname(DB_PATH),
};
