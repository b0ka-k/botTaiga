/**
 * Черновики (ждут «✅» постановщика) и «намерения» (надо поставить, но автор ещё не вошёл).
 * Живут в SQLite — переживают перезапуск бота.
 */

function parseJson(text, fallback) {
    try { return JSON.parse(text); } catch (_) { return fallback; }
}

class DraftStore {
    /**
     * @param {import('./db')} db
     * @param {{ttlMs?: number}} [opts]
     */
    constructor(db, opts) {
        this.db = db;
        this.ttlMs = (opts && opts.ttlMs) || 6 * 60 * 60 * 1000;
    }

    static hydrate(row) {
        if (!row) return null;
        return Object.assign({}, row, {
            payload: parseJson(row.payload, {}),
            source_message_ids: parseJson(row.source_message_ids, []),
            result: row.result ? parseJson(row.result, null) : null,
        });
    }

    create({ chatId, initiatorTgId, kind, payload, sourceMessageIds }) {
        const now = Date.now();
        const r = this.db.run(
            `INSERT INTO drafts (chat_id, initiator_tg_id, kind, payload, status, source_message_ids,
                                 created_at, updated_at, expires_at)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
            [chatId, initiatorTgId, kind, JSON.stringify(payload || {}),
                JSON.stringify(sourceMessageIds || []), now, now, now + this.ttlMs]
        );
        return this.get(r.lastId);
    }

    get(id) {
        return DraftStore.hydrate(this.db.get('SELECT * FROM drafts WHERE id = ?', [id]));
    }

    /** Черновик по сообщению-карточке (promptChatId — чат, где лежит карточка: личка или группа). */
    findByPrompt(promptChatId, promptMessageId) {
        if (promptMessageId == null) return null;
        return DraftStore.hydrate(this.db.get(
            'SELECT * FROM drafts WHERE prompt_chat_id = ? AND prompt_message_id = ?',
            [promptChatId, promptMessageId]
        ));
    }

    setPrompt(id, promptChatId, promptMessageId) {
        this.db.run(
            'UPDATE drafts SET prompt_chat_id = ?, prompt_message_id = ?, updated_at = ? WHERE id = ?',
            [promptChatId, promptMessageId, Date.now(), id]
        );
    }

    /** Единственный ожидающий черновик человека в его личке (чтобы «да» работало без reply). */
    soleOpenInChat(initiatorTgId, promptChatId) {
        const rows = this.db.all(
            `SELECT * FROM drafts WHERE initiator_tg_id = ? AND prompt_chat_id = ? AND status = 'pending'
             ORDER BY id DESC LIMIT 2`,
            [initiatorTgId, promptChatId]
        );
        return rows.length === 1 ? DraftStore.hydrate(rows[0]) : null;
    }

    /** Черновики, чья карточка так и не дошла до человека (он не открывал личку с ботом). */
    listUndelivered(initiatorTgId) {
        return this.db.all(
            `SELECT * FROM drafts WHERE initiator_tg_id = ? AND status = 'pending' AND prompt_message_id IS NULL
             ORDER BY id ASC LIMIT 10`,
            [initiatorTgId]
        ).map(DraftStore.hydrate);
    }

    updatePayload(id, payload) {
        this.db.run('UPDATE drafts SET payload = ?, updated_at = ? WHERE id = ?',
            [JSON.stringify(payload || {}), Date.now(), id]);
    }

    /**
     * Атомарная смена статуса: срабатывает, только если сейчас статус = from.
     * @returns {boolean} true — переход выполнен именно этим вызовом
     */
    transition(id, from, to, result) {
        const r = this.db.run(
            `UPDATE drafts SET status = ?, updated_at = ?, result = COALESCE(?, result)
             WHERE id = ? AND status = ?`,
            [to, Date.now(), result != null ? JSON.stringify(result) : null, id, from]
        );
        return r.changes > 0;
    }

    /** Открытые (pending/executing) черновики чата — чтобы не предлагать то же самое дважды. */
    listOpen(chatId) {
        return this.db.all(
            `SELECT * FROM drafts WHERE chat_id = ? AND status IN ('pending', 'executing')
             ORDER BY id DESC LIMIT 20`,
            [chatId]
        ).map(DraftStore.hydrate);
    }

    /** Недавно отклонённые/истёкшие — чтобы не предлагать повторно. */
    listRecentDeclined(chatId, sinceMs) {
        return this.db.all(
            `SELECT * FROM drafts WHERE chat_id = ? AND status IN ('cancelled', 'expired') AND updated_at >= ?
             ORDER BY id DESC LIMIT 10`,
            [chatId, sinceMs]
        ).map(DraftStore.hydrate);
    }

    /** Просроченные pending-черновики → expired; возвращает их (для правки карточек). */
    expireDue(nowMs) {
        const now = nowMs || Date.now();
        const rows = this.db.all(
            `SELECT * FROM drafts WHERE status = 'pending' AND expires_at < ?`, [now]
        ).map(DraftStore.hydrate);
        const out = [];
        for (const d of rows) {
            if (this.transition(d.id, 'pending', 'expired')) out.push(d);
        }
        return out;
    }

    // ── intents: «надо поставить, но автор не вошёл» ────────────────────────

    createIntent({ chatId, initiatorTgId, kind, summary, sourceMessageId }) {
        const now = Date.now();
        const dup = this.db.get(
            `SELECT id FROM intents WHERE chat_id = ? AND initiator_tg_id = ? AND source_message_id = ?
             AND status = 'open'`,
            [chatId, initiatorTgId, sourceMessageId]
        );
        if (dup) return dup.id;
        const r = this.db.run(
            `INSERT INTO intents (chat_id, initiator_tg_id, kind, summary, source_message_id, status,
                                  created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
            [chatId, initiatorTgId, kind, summary || null, sourceMessageId, now, now + this.ttlMs]
        );
        return r.lastId;
    }

    listOpenIntents(initiatorTgId, nowMs) {
        return this.db.all(
            `SELECT * FROM intents WHERE initiator_tg_id = ? AND status = 'open' AND expires_at >= ?
             ORDER BY id ASC`,
            [initiatorTgId, nowMs || Date.now()]
        );
    }

    closeIntent(id, status) {
        this.db.run('UPDATE intents SET status = ? WHERE id = ?', [status || 'done', id]);
    }

    /** Антиспам: можно ли снова напомнить человеку про /login (не чаще раза в час). */
    shouldNagLogin(tgUserId, nowMs) {
        const now = nowMs || Date.now();
        const key = 'loginnag:' + tgUserId;
        const last = Number(this.db.kvGet(key) || 0);
        if (now - last < 60 * 60 * 1000) return false;
        this.db.kvSet(key, now);
        return true;
    }
}

module.exports = DraftStore;
