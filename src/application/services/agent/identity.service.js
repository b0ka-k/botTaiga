/**
 * Кто есть кто: Telegram-пользователь ↔ сотрудник TaigaTask + его session token.
 *
 * Как человек «входит»: пишет боту В ЛИЧКУ /login → бот шлёт в TaigaTask cmd "authorization"
 * (логин+пароль) → получает персональный token. Пароль нигде не хранится и не логируется,
 * в базе остаётся только token. Дальше все действия в TaigaTask идут с token этого человека
 * (права = права человека на сайте).
 */
const { log, error } = require('../../../common/libraries/logger');

class AgentAuthError extends Error {
    /** @param {'not_logged_in'|'auth_expired'} code */
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

function isBadAuth(res) {
    return !!(res && res.status === false
        && (res.code === 401 || /unauthorized/i.test(String(res.error || ''))));
}

/** Поле с Telegram-username в карточке сотрудника (когда добавят на сайт; имя поля пока неизвестно). */
function telegramUsernameOf(user) {
    if (!user) return null;
    const v = user.telegramUsername || user.telegram_username || user.telegram || user.tgUsername || null;
    return v ? String(v).replace(/^@/, '').toLowerCase() : null;
}

class IdentityService {
    /**
     * @param {{db: import('./db'), api: import('../taiga.api.client')}} deps
     */
    constructor({ db, api }) {
        this.db = db;
        this.api = api;
    }

    getLink(tgUserId) {
        if (tgUserId == null) return null;
        return this.db.get('SELECT * FROM links WHERE tg_user_id = ?', [tgUserId]);
    }

    /**
     * Куда писать человеку в личку. В Telegram номер приватного чата ВСЕГДА равен номеру самого человека,
     * поэтому берём tg_user_id, а не сохранённый private_chat_id (тот мог оказаться устаревшим/чужим —
     * из-за этого карточка однажды уехала в общую беседу).
     */
    dmChatId(tgUserId) {
        const n = Number(tgUserId);
        return Number.isFinite(n) && n > 0 ? n : null;
    }

    getLinkByTaigaId(taigaUserId) {
        return this.db.get('SELECT * FROM links WHERE taiga_user_id = ? ORDER BY linked_at DESC', [taigaUserId]);
    }

    /** Есть ли у человека рабочий token. */
    isLoggedIn(tgUserId) {
        const l = this.getLink(tgUserId);
        return !!(l && l.token && l.token_ok);
    }

    /**
     * Вход по логину и паролю (cmd authorization). Пароль не сохраняется.
     * @returns {Promise<{ok: boolean, link?: object, error?: string}>}
     */
    async login({ tgUserId, privateChatId, login, password }) {
        const lg = String(login || '').trim();
        const pw = String(password || '');
        if (!lg || !pw) return { ok: false, error: 'Нужны логин и пароль.' };

        let res;
        try {
            res = await this.api.authorization(lg, pw);
        } catch (e) {
            return { ok: false, error: 'TaigaTask недоступен: ' + (e && e.message ? e.message : e) };
        }
        if (!res || res.status !== true || !res.token) {
            return { ok: false, error: (res && res.error) || 'Не удалось войти.' };
        }
        const user = res.user || {};
        const now = Date.now();
        this.db.run(
            `INSERT INTO links (tg_user_id, taiga_user_id, login, name, token, token_ok, private_chat_id,
                                linked_at, last_ok_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
             ON CONFLICT(tg_user_id) DO UPDATE SET
                 taiga_user_id = excluded.taiga_user_id, login = excluded.login, name = excluded.name,
                 token = excluded.token, token_ok = 1, private_chat_id = excluded.private_chat_id,
                 linked_at = excluded.linked_at, last_ok_at = excluded.last_ok_at`,
            [tgUserId, user.id, user.login || lg, user.name || null, res.token,
                privateChatId != null ? privateChatId : null, now, now]
        );
        log('Identity', 'linked tg', tgUserId, '→ taiga', user.id, user.login || lg);
        return { ok: true, link: this.getLink(tgUserId) };
    }

    /** Выход: гасим session в TaigaTask (best-effort) и забываем связку. */
    async logout(tgUserId) {
        const link = this.getLink(tgUserId);
        if (!link) return false;
        if (link.token) {
            try { await this.api.exit(link.token); } catch (_) { /* ignore */ }
        }
        this.db.run('DELETE FROM links WHERE tg_user_id = ?', [tgUserId]);
        return true;
    }

    markTokenBad(tgUserId) {
        this.db.run('UPDATE links SET token_ok = 0 WHERE tg_user_id = ?', [tgUserId]);
    }

    /**
     * Выполнить вызов API с token человека. Если токена нет или он протух — AgentAuthError.
     * @template T
     * @param {number} tgUserId
     * @param {(token: string, link: object) => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async withToken(tgUserId, fn) {
        const link = this.getLink(tgUserId);
        if (!link || !link.token) throw new AgentAuthError('not_logged_in', 'Сначала войдите: личка с ботом → /login');
        if (!link.token_ok) throw new AgentAuthError('auth_expired', 'Сессия истекла: личка с ботом → /login');
        const res = await fn(link.token, link);
        if (isBadAuth(res)) {
            this.markTokenBad(tgUserId);
            throw new AgentAuthError('auth_expired', 'Сессия истекла: личка с ботом → /login');
        }
        this.db.run('UPDATE links SET last_ok_at = ? WHERE tg_user_id = ?', [Date.now(), tgUserId]);
        return res;
    }

    /**
     * Раз в N минут «трогаем» сессии, чтобы TaigaTask не считал их протухшими (сессия скользящая),
     * и помечаем уже мёртвые.
     */
    async keepAlive() {
        const rows = this.db.all('SELECT tg_user_id, token FROM links WHERE token_ok = 1 AND token IS NOT NULL');
        let ok = 0;
        let bad = 0;
        for (const r of rows) {
            try {
                const res = await this.api.statusAuthorization(r.token);
                if (isBadAuth(res) || (res && res.status === false)) {
                    this.markTokenBad(r.tg_user_id);
                    bad += 1;
                } else {
                    ok += 1;
                }
            } catch (e) {
                error('Identity', 'keepAlive failed for', r.tg_user_id, e && e.message ? e.message : e);
            }
        }
        return { ok, bad };
    }

    /** Все связки (для отладки/статистики, без token). */
    listLinks() {
        return this.db.all(
            'SELECT tg_user_id, taiga_user_id, login, name, token_ok, linked_at FROM links ORDER BY linked_at DESC'
        );
    }
}

module.exports = IdentityService;
module.exports.AgentAuthError = AgentAuthError;
module.exports.isBadAuth = isBadAuth;
module.exports.telegramUsernameOf = telegramUsernameOf;
