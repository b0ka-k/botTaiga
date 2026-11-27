/**
 * RAW — «память» агента: все сообщения всех чатов.
 *  - SQLite (messages + FTS5) — быстрый поиск и выборки по чату;
 *  - data/raw/<chatId>/YYYY-MM-DD.jsonl — сырой архив «как пришло» (чёрный ящик, можно переиндексировать).
 * Личные переписки с ботом (private) сюда НЕ пишутся.
 */
const fs = require('fs');
const path = require('path');
const { error } = require('../../../common/libraries/logger');
const { normalize } = require('../project.matcher');
const { isoDate } = require('./agent.utils');

const SEARCH_STOP = new Set([
    'что', 'чё', 'че', 'как', 'там', 'по', 'про', 'для', 'это', 'или', 'при', 'мне', 'нам', 'вот',
    'уже', 'ещё', 'еще', 'был', 'была', 'были', 'есть', 'the', 'and', 'for',
]);

/** Грубое «обрезание окончаний»: оплату/оплата/оплаты → опла*. */
function stem(token) {
    const n = token.length;
    if (n >= 7) return token.slice(0, n - 2);
    if (n >= 5) return token.slice(0, n - 1);
    return token;
}

/** Строка поиска пользователя → безопасный запрос FTS5: "опла"* OR "billin"* … */
function buildFtsQuery(query) {
    const tokens = (String(query || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
        .filter((t) => t.length >= 2 && !SEARCH_STOP.has(t))
        .slice(0, 8);
    const parts = [];
    for (const t of tokens) {
        parts.push('"' + stem(t) + '"*');
        const latin = normalize(t);
        if (latin && latin !== t && latin.length >= 3) parts.push('"' + stem(latin) + '"*');
    }
    return parts.length ? Array.from(new Set(parts)).join(' OR ') : '';
}

class RawStore {
    /**
     * @param {import('./db')} db
     * @param {{dataDir?: string|null}} [opts] dataDir — куда писать .jsonl (null = не писать)
     */
    constructor(db, opts) {
        this.db = db;
        this.dataDir = (opts && opts.dataDir) || null;
    }

    _appendJsonl(chatId, ts, obj) {
        if (!this.dataDir) return;
        try {
            const dir = path.join(this.dataDir, 'raw', String(chatId));
            fs.mkdirSync(dir, { recursive: true });
            fs.appendFileSync(
                path.join(dir, isoDate(new Date(ts)) + '.jsonl'),
                JSON.stringify(obj) + '\n',
                'utf8'
            );
        } catch (e) {
            error('RawStore', 'jsonl append failed:', e && e.message ? e.message : e);
        }
    }

    /**
     * Записать сообщение. Повтор того же (chat_id, message_id) игнорируется.
     * @param {{chatId:number, chatType:string, chatTitle?:string, messageId:number, userId?:number,
     *   username?:string, senderName?:string, firstName?:string, lastName?:string, isBot?:boolean,
     *   replyTo?:number, text:string, kind?:string, ts:number, fromBot?:boolean}} rec
     * @returns {{inserted: boolean}}
     */
    ingest(rec) {
        const ts = rec.ts || Date.now();
        this.db.run(
            `INSERT INTO chats (chat_id, type, title, first_seen_at, last_message_at, active)
             VALUES (?, ?, ?, ?, ?, 1)
             ON CONFLICT(chat_id) DO UPDATE SET
                 type = excluded.type,
                 title = COALESCE(excluded.title, chats.title),
                 last_message_at = excluded.last_message_at,
                 active = 1`,
            [rec.chatId, rec.chatType || null, rec.chatTitle || null, ts, ts]
        );

        if (rec.userId != null) {
            this.db.run(
                `INSERT INTO people (tg_user_id, username, first_name, last_name, is_bot, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(tg_user_id) DO UPDATE SET
                     username = COALESCE(excluded.username, people.username),
                     first_name = COALESCE(excluded.first_name, people.first_name),
                     last_name = COALESCE(excluded.last_name, people.last_name),
                     is_bot = excluded.is_bot,
                     updated_at = excluded.updated_at`,
                [rec.userId, rec.username || null, rec.firstName || null, rec.lastName || null,
                    rec.isBot ? 1 : 0, ts]
            );
        }

        const r = this.db.run(
            `INSERT OR IGNORE INTO messages
                (chat_id, message_id, tg_user_id, username, sender_name, reply_to_message_id,
                 text, kind, ts, from_bot)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [rec.chatId, rec.messageId, rec.userId, rec.username || null, rec.senderName || null,
                rec.replyTo || null, rec.text, rec.kind || 'text', ts, rec.fromBot ? 1 : 0]
        );

        if (r.changes > 0) {
            this._appendJsonl(rec.chatId, ts, {
                chat_id: rec.chatId,
                chat_title: rec.chatTitle || null,
                message_id: rec.messageId,
                from_id: rec.userId != null ? rec.userId : null,
                username: rec.username || null,
                name: rec.senderName || null,
                reply_to: rec.replyTo || null,
                kind: rec.kind || 'text',
                from_bot: !!rec.fromBot,
                ts,
                text: rec.text,
            });
        }
        return { inserted: r.changes > 0 };
    }

    /** Правка сообщения: обновляем текст (FTS обновится триггером), в jsonl дописываем событие. */
    applyEdit({ chatId, messageId, text, editedTs }) {
        const ts = editedTs || Date.now();
        const r = this.db.run(
            'UPDATE messages SET text = ?, edited_ts = ? WHERE chat_id = ? AND message_id = ?',
            [text, ts, chatId, messageId]
        );
        if (r.changes > 0) {
            this._appendJsonl(chatId, ts, {
                chat_id: chatId, message_id: messageId, edit: true, edited_ts: ts, text,
            });
        }
        return r.changes > 0;
    }

    /** Последние N сообщений чата (по возрастанию). */
    recent(chatId, limit) {
        const rows = this.db.all(
            `SELECT * FROM messages WHERE chat_id = ? ORDER BY message_id DESC LIMIT ?`,
            [chatId, limit || 30]
        );
        return rows.reverse();
    }

    /** Сообщения после message_id (по возрастанию). */
    since(chatId, afterMessageId, limit) {
        return this.db.all(
            `SELECT * FROM messages WHERE chat_id = ? AND message_id > ? ORDER BY message_id ASC LIMIT ?`,
            [chatId, afterMessageId, limit || 60]
        );
    }

    /** Сообщения чата за последние minutes минут (по возрастанию). */
    sinceTs(chatId, tsMs, limit) {
        return this.db.all(
            `SELECT * FROM messages WHERE chat_id = ? AND ts >= ? ORDER BY message_id ASC LIMIT ?`,
            [chatId, tsMs, limit || 60]
        );
    }

    getMessage(chatId, messageId) {
        return this.db.get(
            'SELECT * FROM messages WHERE chat_id = ? AND message_id = ?',
            [chatId, messageId]
        );
    }

    /**
     * Полнотекстовый поиск по истории.
     * @param {string} query
     * @param {{chatIds?: number[]|null, limit?: number, sinceTs?: number|null}} [opts]
     */
    search(query, opts) {
        const match = buildFtsQuery(query);
        if (!match) return [];
        const chatIds = opts && Array.isArray(opts.chatIds) ? opts.chatIds : null;
        if (chatIds && chatIds.length === 0) return [];

        const params = [match];
        let sql = `SELECT m.id, m.chat_id, m.message_id, m.sender_name, m.username, m.text, m.ts,
                          c.title AS chat_title
                   FROM messages_fts
                   JOIN messages m ON m.id = messages_fts.rowid
                   LEFT JOIN chats c ON c.chat_id = m.chat_id
                   WHERE messages_fts MATCH ?`;
        if (chatIds) {
            sql += ' AND m.chat_id IN (' + chatIds.map(() => '?').join(',') + ')';
            params.push(...chatIds);
        }
        if (opts && opts.sinceTs) {
            sql += ' AND m.ts >= ?';
            params.push(opts.sinceTs);
        }
        sql += ' ORDER BY bm25(messages_fts), m.ts DESC LIMIT ?';
        params.push((opts && opts.limit) || 8);
        return this.db.all(sql, params);
    }

    getChat(chatId) {
        return this.db.get('SELECT * FROM chats WHERE chat_id = ?', [chatId]);
    }

    /** Групповые чаты, где бот активен. */
    listGroupChats() {
        return this.db.all(
            `SELECT chat_id, title, type, last_message_at FROM chats
             WHERE type IN ('group', 'supergroup') AND active = 1 ORDER BY title`
        );
    }

    setChatActive(chatId, active, meta) {
        this.db.run(
            `INSERT INTO chats (chat_id, type, title, first_seen_at, last_message_at, active)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(chat_id) DO UPDATE SET active = excluded.active,
                 title = COALESCE(excluded.title, chats.title)`,
            [chatId, (meta && meta.type) || null, (meta && meta.title) || null, Date.now(), Date.now(),
                active ? 1 : 0]
        );
    }

    getPerson(tgUserId) {
        return this.db.get('SELECT * FROM people WHERE tg_user_id = ?', [tgUserId]);
    }

    findPersonByUsername(username) {
        const u = String(username || '').replace(/^@/, '').toLowerCase();
        if (!u) return null;
        return this.db.get('SELECT * FROM people WHERE lower(username) = ?', [u]);
    }

    /** Метка «до какого message_id чат уже разобран триажем». */
    getTriageMark(chatId) {
        const v = this.db.kvGet('triage:' + chatId);
        return v == null ? null : Number(v);
    }

    setTriageMark(chatId, messageId) {
        this.db.kvSet('triage:' + chatId, messageId);
    }

    stats() {
        const m = this.db.get('SELECT COUNT(*) AS c FROM messages');
        const c = this.db.get('SELECT COUNT(*) AS c FROM chats');
        return { messages: m ? m.c : 0, chats: c ? c.c : 0 };
    }
}

module.exports = RawStore;
module.exports.buildFtsQuery = buildFtsQuery;
