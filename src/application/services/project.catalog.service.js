/**
 * Список проектов, видимых автору, из TaigaTask (cmd getContainers).
 * Только чтение. Кэш по автору на несколько минут, чтобы не дёргать API на каждое #задача.
 */

const DEFAULT_TTL_MS = 5 * 60 * 1000;

class ProjectCatalog {
    /**
     * @param {import('./taiga.api.client')} api
     * @param {{ttlMs?: number}} [opts]
     */
    constructor(api, opts) {
        this.api = api;
        this.ttlMs = (opts && opts.ttlMs) || DEFAULT_TTL_MS;
        this.cache = new Map();
    }

    /**
     * @param {string} token — session автора
     * @param {number|string|null} cacheKey — id автора в TaigaTask (кэш по нему), null = без кэша
     * @returns {Promise<Array<{id:number,title:string,code:string|null,type:string|null}>>}
     */
    async list(token, cacheKey) {
        const key = cacheKey != null ? String(cacheKey) : null;
        if (key) {
            const hit = this.cache.get(key);
            if (hit && Date.now() - hit.at < this.ttlMs) return hit.list;
        }

        const res = await this.api.getContainers(token);
        if (!res || res.status === false) {
            throw new Error((res && res.error) || 'getContainers failed');
        }

        const list = (res.containers || [])
            .filter((c) => c && c.id != null)
            .map((c) => ({
                id: c.id,
                title: c.title != null ? String(c.title) : '',
                code: c.code != null ? String(c.code) : null,
                type: c.type != null ? c.type : null,
            }));

        if (key) this.cache.set(key, { at: Date.now(), list });
        return list;
    }

    invalidate(cacheKey) {
        if (cacheKey == null) this.cache.clear();
        else this.cache.delete(String(cacheKey));
    }
}

module.exports = ProjectCatalog;
