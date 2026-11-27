/**
 * Локальная база агента (SQLite, встроенный node:sqlite).
 * Это НЕ база TaigaTask: файл data/agent.sqlite рядом с ботом. Здесь:
 *  - messages (+FTS5-поиск) — «raw»: все сообщения всех чатов;
 *  - links — кто из Telegram = какой сотрудник TaigaTask (и его session token);
 *  - drafts — черновики задач/брифов на подтверждение;
 *  - intents — «надо поставить задачу, но автор ещё не вошёл»;
 *  - reminders — напоминалки за N минут до брифа.
 * Нужен Node >= 22.13 (в 24 работает без флагов).
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function clean(params) {
    return (params || []).map((v) => {
        if (v === undefined) return null;
        if (typeof v === 'boolean') return v ? 1 : 0;
        return v;
    });
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
    chat_id         INTEGER PRIMARY KEY,
    type            TEXT,
    title           TEXT,
    first_seen_at   INTEGER,
    last_message_at INTEGER,
    active          INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS people (
    tg_user_id INTEGER PRIMARY KEY,
    username   TEXT,
    first_name TEXT,
    last_name  TEXT,
    is_bot     INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id             INTEGER NOT NULL,
    message_id          INTEGER NOT NULL,
    tg_user_id          INTEGER,
    username            TEXT,
    sender_name         TEXT,
    reply_to_message_id INTEGER,
    text                TEXT NOT NULL,
    kind                TEXT NOT NULL DEFAULT 'text',
    ts                  INTEGER NOT NULL,
    edited_ts           INTEGER,
    from_bot            INTEGER NOT NULL DEFAULT 0,
    UNIQUE (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_msg ON messages (chat_id, message_id);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages (ts);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text, sender_name,
    content = 'messages', content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text, sender_name) VALUES (new.id, new.text, new.sender_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text, sender_name) VALUES ('delete', old.id, old.text, old.sender_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text, sender_name) VALUES ('delete', old.id, old.text, old.sender_name);
    INSERT INTO messages_fts (rowid, text, sender_name) VALUES (new.id, new.text, new.sender_name);
END;

CREATE TABLE IF NOT EXISTS links (
    tg_user_id      INTEGER PRIMARY KEY,
    taiga_user_id   INTEGER NOT NULL,
    login           TEXT,
    name            TEXT,
    token           TEXT,
    token_ok        INTEGER NOT NULL DEFAULT 1,
    private_chat_id INTEGER,
    linked_at       INTEGER,
    last_ok_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_links_taiga ON links (taiga_user_id);

CREATE TABLE IF NOT EXISTS drafts (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id            INTEGER NOT NULL,
    initiator_tg_id    INTEGER NOT NULL,
    kind               TEXT NOT NULL,
    payload            TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'pending',
    prompt_message_id  INTEGER,
    prompt_chat_id     INTEGER,
    source_message_ids TEXT,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    expires_at         INTEGER NOT NULL,
    result             TEXT
);
CREATE INDEX IF NOT EXISTS idx_drafts_status ON drafts (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_drafts_prompt ON drafts (chat_id, prompt_message_id);

CREATE TABLE IF NOT EXISTS intents (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id           INTEGER NOT NULL,
    initiator_tg_id   INTEGER NOT NULL,
    kind              TEXT NOT NULL,
    summary           TEXT,
    source_message_id INTEGER,
    status            TEXT NOT NULL DEFAULT 'open',
    created_at        INTEGER NOT NULL,
    expires_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intents_user ON intents (initiator_tg_id, status);

CREATE TABLE IF NOT EXISTS reminders (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id            INTEGER,
    task_id             INTEGER,
    task_code           TEXT,
    title               TEXT,
    url                 TEXT,
    starts_ms           INTEGER NOT NULL,
    remind_before_min   INTEGER NOT NULL DEFAULT 10,
    participant_taiga_id INTEGER,
    participant_name    TEXT,
    initiator_tg_id     INTEGER,
    chat_id             INTEGER,
    reminded_at         INTEGER,
    created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders (reminded_at, starts_ms);

CREATE TABLE IF NOT EXISTS kv (
    k TEXT PRIMARY KEY,
    v TEXT
);
`;

class AgentDb {
    /** @param {string} [file] путь к файлу или ':memory:' */
    constructor(file) {
        this.file = file || ':memory:';
        this.db = null;
    }

    open() {
        if (this.file !== ':memory:') {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
        }
        this.db = new DatabaseSync(this.file);
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this.db.exec(SCHEMA);
        this._migrate();
        return this;
    }

    /** Дополнения схемы для уже существующих файлов БД. */
    _migrate() {
        const cols = this.db.prepare('PRAGMA table_info(drafts)').all().map((c) => c.name);
        if (!cols.includes('prompt_chat_id')) {
            // карточка черновика может лежать в личке постановщика, а не в чате-источнике
            this.db.exec('ALTER TABLE drafts ADD COLUMN prompt_chat_id INTEGER');
            this.db.exec('UPDATE drafts SET prompt_chat_id = chat_id WHERE prompt_message_id IS NOT NULL');
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_drafts_prompt2 ON drafts (prompt_chat_id, prompt_message_id)');
    }

    exec(sql) {
        this.db.exec(sql);
    }

    run(sql, params) {
        const r = this.db.prepare(sql).run(...clean(params));
        return {
            changes: Number(r.changes),
            lastId: r.lastInsertRowid != null ? Number(r.lastInsertRowid) : null,
        };
    }

    get(sql, params) {
        return this.db.prepare(sql).get(...clean(params)) || null;
    }

    all(sql, params) {
        return this.db.prepare(sql).all(...clean(params));
    }

    kvGet(key) {
        const row = this.get('SELECT v FROM kv WHERE k = ?', [key]);
        return row ? row.v : null;
    }

    kvSet(key, value) {
        this.run(
            'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
            [key, value == null ? null : String(value)]
        );
    }

    close() {
        try { this.db.close(); } catch (_) { /* ignore */ }
    }
}

module.exports = AgentDb;
