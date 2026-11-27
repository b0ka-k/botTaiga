/**
 * HTTP-клиент TaigaTask: один POST на /api с { cmd, ... }.
 * Отдельный бот не ходит в MySQL — только через этот клиент.
 */
const { log, error } = require('../../common/libraries/logger');

class TaigaApiClient {
    /**
     * @param {object} config
     */
    constructor(config) {
        this.config = config || {};
        this.baseUrl = String(this.config.TAIGA_API_URL || '').trim().replace(/\/$/, '');
        this.timeoutMs = 30000;
    }

    isConfigured() {
        return !!this.baseUrl;
    }

    /**
     * @param {object} body — JSON с cmd
     * @returns {Promise<object>}
     */
    async request(body) {
        if (!this.isConfigured()) {
            throw new Error('TAIGA_API_URL не задан');
        }
        if (!body || typeof body !== 'object' || !body.cmd) {
            throw new Error('Taiga API: body.cmd required');
        }

        let timeoutId;
        const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(
                () => reject(new Error('Taiga API: timeout ' + this.timeoutMs + 'ms')),
                this.timeoutMs
            );
        });

        try {
            const res = await Promise.race([
                fetch(this.baseUrl, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json',
                    },
                    body: JSON.stringify(body),
                }),
                timeoutPromise,
            ]);

            const text = await res.text();
            let data;
            try {
                data = text ? JSON.parse(text) : {};
            } catch (_) {
                throw new Error(
                    'Taiga API: не JSON (HTTP ' + res.status + '): ' + String(text).slice(0, 200)
                );
            }

            if (!res.ok && data && data.status === undefined) {
                throw new Error('Taiga API HTTP ' + res.status + ': ' + (data.error || text.slice(0, 200)));
            }

            return data;
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
        }
    }

    async statusAuthorization(token) {
        return this.request({ cmd: 'statusAuthorization', token });
    }

    /**
     * Этап 2: сессия автора по тегу TG (нужен BOT_API_SECRET на стороне TaigaTask).
     */
    async telegramBotSession(botSecret, authorTag) {
        return this.request({
            cmd: 'telegramBotSession',
            botSecret,
            authorTag,
        });
    }

    async exit(token) {
        return this.request({ cmd: 'exit', token });
    }

    /**
     * Вход сотрудника: логин+пароль → персональный session token (cmd authorization).
     * Пароль бот нигде не хранит — только выданный token.
     */
    async authorization(login, password) {
        return this.request({ cmd: 'authorization', login, password });
    }

    /** Сотрудники (поиск по имени/логину). */
    async getUsers(token, { search } = {}) {
        const body = { cmd: 'getUsers', token };
        if (search) body.search = search;
        return this.request(body);
    }

    /** Задачи по фильтрам: containerId, assigneeId, column, limit, search… (только чтение). */
    async getTasks(token, params) {
        return this.request({ cmd: 'getTasks', token, ...(params || {}) });
    }

    async getTask(token, id) {
        return this.request({ cmd: 'getTask', token, id });
    }

    /**
     * Список видимых автору проектов (только чтение).
     * Запрос: { cmd: "getContainers", token }
     */
    async getContainers(token) {
        return this.request({ cmd: 'getContainers', token });
    }

    async globalSearch(token, term, limit) {
        return this.request({
            cmd: 'globalSearch',
            token,
            term,
            limit: limit != null ? limit : 8,
        });
    }

    async createTask(token, { containerId, title }) {
        return this.request({
            cmd: 'createTask',
            token,
            containerId,
            title,
        });
    }

    async setTaskPriority(token, { id, priority }) {
        return this.request({
            cmd: 'setTaskPriority',
            token,
            id,
            priority,
        });
    }

    async setTaskAssignee(token, { id, assigneeId }) {
        return this.request({
            cmd: 'setTaskAssignee',
            token,
            id,
            assigneeId,
        });
    }

    async updateTask(token, fields) {
        return this.request({
            cmd: 'updateTask',
            token,
            ...fields,
        });
    }

    /**
     * Ссылка на доску задачи для ответа в Telegram.
     */
    boardUrl(containerId, taskId) {
        const path = '/board/' + containerId + '?task=' + taskId;
        const base = String(this.config.TAIGA_PUBLIC_URL || '').replace(/\/$/, '');
        return base ? base + path : path;
    }

    /**
     * Быстрая проверка доступности API (без token).
     * Неверный cmd обычно всё равно отвечает JSON от API.
     */
    async ping() {
        try {
            const data = await this.request({ cmd: 'statusAuthorization', token: '__ping__' });
            return { ok: true, data };
        } catch (e) {
            error('TaigaApi', 'ping failed:', e && e.message ? e.message : e);
            return { ok: false, error: e && e.message ? e.message : String(e) };
        }
    }
}

module.exports = TaigaApiClient;
