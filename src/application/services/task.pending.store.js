/**
 * Временное состояние «бот ждёт уточнения проекта».
 * Ключ: чат + автор. Живёт в памяти процесса, истекает через ttl (по умолчанию 10 минут).
 * После перезапуска бота состояние теряется — автору нужно отправить #задача снова.
 */

const DEFAULT_TTL_MS = 10 * 60 * 1000;

class PendingTaskStore {
    constructor(ttlMs) {
        this.ttlMs = ttlMs || DEFAULT_TTL_MS;
        this.map = new Map();
    }

    static key(chatId, userId) {
        return String(chatId) + ':' + String(userId);
    }

    set(key, value) {
        this.map.set(key, Object.assign({}, value, { expiresAt: Date.now() + this.ttlMs }));
    }

    get(key) {
        const v = this.map.get(key);
        if (!v) return null;
        if (Date.now() > v.expiresAt) {
            this.map.delete(key);
            return null;
        }
        return v;
    }

    delete(key) {
        this.map.delete(key);
    }
}

module.exports = PendingTaskStore;
