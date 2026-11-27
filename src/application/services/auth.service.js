/**
 * Auth:
 * - этап 2: BOT_API_SECRET → cmd telegramBotSession → token автора по тегу TG;
 * - этап 1 (fallback): TAIGA_API_TOKEN из .env.
 */
const { log, error } = require('../../common/libraries/logger');

class AuthService {
    /**
     * @param {import('./taiga.api.client')} api
     * @param {object} config
     */
    constructor(api, config) {
        this.api = api;
        this.config = config || {};
        this._cachedUser = null;
    }

    getBotSecret() {
        return String(this.config.BOT_API_SECRET || '').trim();
    }

    getFallbackToken() {
        return String(this.config.TAIGA_API_TOKEN || '').trim();
    }

    /** Режим этапа 2: секрет бота задан. */
    usesAuthorSession() {
        return !!this.getBotSecret();
    }

    isConfigured() {
        return this.usesAuthorSession() || !!this.getFallbackToken();
    }

    /**
     * Проверка при старте: либо секрет (этап 2), либо живой fallback-token (этап 1).
     * @returns {Promise<{ ok: boolean, mode: string, user?: object, error?: string }>}
     */
    async resolveStartup() {
        if (this.usesAuthorSession()) {
            log('Auth', 'mode=authorSession (BOT_API_SECRET) — token автора на каждое #задача');
            // Лёгкая проверка, что API жив (фейковый secret не используем — только ping).
            const ping = await this.api.ping();
            if (!ping.ok) {
                return { ok: false, mode: 'authorSession', error: ping.error || 'API unreachable' };
            }
            return { ok: true, mode: 'authorSession' };
        }

        const token = this.getFallbackToken();
        if (!token) {
            return {
                ok: false,
                mode: 'none',
                error: 'Нужен BOT_API_SECRET (этап 2) или TAIGA_API_TOKEN (этап 1)',
            };
        }

        let res;
        try {
            res = await this.api.statusAuthorization(token);
        } catch (e) {
            return { ok: false, mode: 'fallbackToken', error: e && e.message ? e.message : String(e) };
        }

        if (!res || res.status !== true || !res.user) {
            return {
                ok: false,
                mode: 'fallbackToken',
                error: (res && res.error) || 'unauthorized — обновите TAIGA_API_TOKEN',
            };
        }

        this._cachedUser = res.user;
        log(
            'Auth',
            'mode=fallbackToken as',
            res.user.login || res.user.name || ('id=' + res.user.id)
        );
        return { ok: true, mode: 'fallbackToken', user: res.user };
    }

    /**
     * Получить token для обработки одного сообщения.
     * @param {string} authorTag — custom_title автора в TG
     * @returns {Promise<{ ok: boolean, token?: string, user?: object, ephemeral?: boolean, error?: string }>}
     */
    async acquireToken(authorTag) {
        if (this.usesAuthorSession()) {
            const tag = String(authorTag || '').trim();
            if (!tag) {
                return {
                    ok: false,
                    error: 'У автора сообщения нет тега в группе (нужен тег = ФИО как в TaigaTask)',
                };
            }

            let res;
            try {
                res = await this.api.telegramBotSession(this.getBotSecret(), tag);
            } catch (e) {
                return { ok: false, error: e && e.message ? e.message : String(e) };
            }

            if (!res || res.status !== true || !res.token) {
                return {
                    ok: false,
                    error: (res && res.error) || 'telegramBotSession failed',
                };
            }

            this._cachedUser = res.user || null;
            log(
                'Auth',
                'author session OK as',
                (res.user && (res.user.login || res.user.name)) || tag
            );
            return {
                ok: true,
                token: res.token,
                user: res.user,
                ephemeral: true,
            };
        }

        const token = this.getFallbackToken();
        if (!token) {
            return { ok: false, error: 'TAIGA_API_TOKEN не задан' };
        }
        return { ok: true, token, user: this._cachedUser, ephemeral: false };
    }

    /**
     * Снять эфемерную сессию автора (этап 2).
     * @param {string} token
     * @param {boolean} ephemeral
     */
    async releaseToken(token, ephemeral) {
        if (!ephemeral || !token) return;
        try {
            await this.api.exit(token);
        } catch (e) {
            error('Auth', 'exit session failed:', e && e.message ? e.message : e);
        }
    }

    getCachedUser() {
        return this._cachedUser;
    }
}

module.exports = AuthService;
