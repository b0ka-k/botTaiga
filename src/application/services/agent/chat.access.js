/**
 * Доступ к памяти чатов: человек получает знания только из тех групп, где он сам состоит.
 * Иначе вопрос «чё по проекту Х» из одного чата мог бы раскрыть переписку другого закрытого чата.
 * Членство проверяем через Telegram getChatMember (кэш 10 минут).
 */
const { error } = require('../../../common/libraries/logger');

const OK_STATUSES = new Set(['creator', 'administrator', 'member']);

class ChatAccess {
    /**
     * @param {{raw: import('./raw.store'), getBot: () => object|null, crossChat?: boolean, ttlMs?: number}} deps
     */
    constructor({ raw, getBot, crossChat, ttlMs }) {
        this.raw = raw;
        this.getBot = getBot;
        this.crossChat = crossChat !== false;
        this.ttlMs = ttlMs || 10 * 60 * 1000;
        this.cache = new Map();
    }

    async _isMember(chatId, tgUserId) {
        const key = chatId + ':' + tgUserId;
        const hit = this.cache.get(key);
        if (hit && Date.now() - hit.at < this.ttlMs) return hit.ok;

        const bot = this.getBot();
        let ok = false;
        if (bot) {
            try {
                const m = await bot.getChatMember(chatId, tgUserId);
                const st = m && m.status;
                ok = OK_STATUSES.has(st) || (st === 'restricted' && m.is_member !== false);
            } catch (e) {
                // чат недоступен/бот выгнан — считаем, что доступа нет
                error('ChatAccess', 'getChatMember', chatId, tgUserId, e && e.message ? e.message : e);
                ok = false;
            }
        }
        this.cache.set(key, { ok, at: Date.now() });
        return ok;
    }

    /**
     * Какие chat_id можно читать этому человеку.
     * @param {number|null} tgUserId
     * @param {{currentChatId?: number|null}} [opts] текущий групповой чат (в нём человек точно присутствует)
     * @returns {Promise<number[]>}
     */
    async accessibleChatIds(tgUserId, opts) {
        const current = opts && opts.currentChatId != null ? opts.currentChatId : null;
        if (!this.crossChat && current != null) return [current];

        const out = new Set();
        if (current != null) out.add(current);
        if (tgUserId == null) return Array.from(out);

        for (const c of this.raw.listGroupChats()) {
            if (out.has(c.chat_id)) continue;
            if (await this._isMember(c.chat_id, tgUserId)) out.add(c.chat_id);
        }
        return Array.from(out);
    }
}

module.exports = ChatAccess;
