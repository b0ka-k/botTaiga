/**
 * Мозг агента: LLM + инструменты.
 *  - Читает: проекты/задачи/сотрудники TaigaTask (API с токеном ЧЕЛОВЕКА), память чатов (raw).
 *  - Пишет: ТОЛЬКО черновики (propose_task / propose_brief). В TaigaTask ничего не создаёт —
 *    создание происходит после подтверждения в confirmation.service.
 * Режимы:
 *  - "proactive": наблюдатель увидел договорённость → готовим черновик;
 *  - "direct": к агенту обратились (вопрос или просьба) → отвечаем, при необходимости готовим черновик.
 */
const { createLlmClient, getLlmModel } = require('../llm.client');
const { matchProjects, normalize } = require('../project.matcher');
const ProjectCatalog = require('../project.catalog.service');
const { AgentAuthError, telegramUsernameOf } = require('./identity.service');
const prompts = require('./agent.prompts');
const { aliasNamesForQuery } = require('./name.aliases');
const {
    formatMessages, parseLocalDateTime, normalizeDeadline, normalizePriority, clip, hhmm, isoDate,
} = require('./agent.utils');

const MAX_ROUNDS = 6;
const MAX_PROPOSALS = 3;

const TOOLS = {
    find_project: {
        description: 'Найти проект TaigaTask по названию (опечатки/кириллица допустимы). Вернёт один проект или варианты.',
        parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: 'Название проекта как написано' } },
            required: ['query'],
        },
    },
    find_user: {
        description: 'Найти сотрудника TaigaTask по фамилии/имени/@username. Вернёт список с id.',
        parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: 'Фамилия, имя или @username' } },
            required: ['query'],
        },
    },
    find_task: {
        description: 'Найти задачи TaigaTask по тексту или коду (например TT-12).',
        parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
        },
    },
    get_project_tasks: {
        description: 'Актуальные задачи проекта с доски TaigaTask: колонка, исполнитель, срок, приоритет + счётчики по колонкам.',
        parameters: {
            type: 'object',
            properties: {
                project_query: { type: 'string', description: 'Название проекта' },
                column: { type: 'string', description: 'Фильтр по колонке (необязательно)' },
                limit: { type: 'integer', description: 'Сколько задач вернуть (по умолчанию 30)' },
            },
            required: ['project_query'],
        },
    },
    search_chat_history: {
        description: 'Поиск по памяти чатов (переписка, которую агент читал). Возвращает сообщения с чатом, автором и датой.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Ключевые слова (проект, тема, фамилия)' },
                days: { type: 'integer', description: 'Искать за последние N дней (необязательно)' },
                limit: { type: 'integer', description: 'Сколько сообщений вернуть (по умолчанию 8)' },
            },
            required: ['query'],
        },
    },
    get_recent_messages: {
        description: 'Последние сообщения чата (по умолчанию — текущего группового чата).',
        parameters: {
            type: 'object',
            properties: {
                chat_query: { type: 'string', description: 'Название чата (если нужен другой чат)' },
                limit: { type: 'integer', description: 'Сколько сообщений (по умолчанию 30)' },
            },
        },
    },
    propose_task: {
        description: 'Подготовить ЧЕРНОВИК задачи на подтверждение постановщиком. Сама задача не создаётся.',
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Короткое название задачи' },
                description: { type: 'string' },
                project_query: { type: 'string', description: 'Проект как написано в чате; пусто, если не назван' },
                assignee_query: { type: 'string', description: 'Исполнитель как написано; пусто, если не назван' },
                priority: { type: 'integer', description: '0 обычный, 1 средний, 2 срочно' },
                deadline: { type: 'string', description: 'YYYY-MM-DD или пусто' },
            },
            required: ['title'],
        },
    },
    propose_brief: {
        description: 'Подготовить ЧЕРНОВИК брифа (встреча) = задача «Бриф по …» + напоминание в Telegram. Ждёт подтверждения.',
        parameters: {
            type: 'object',
            properties: {
                topic: { type: 'string', description: 'Тема брифа' },
                starts_at: { type: 'string', description: 'Начало: YYYY-MM-DDTHH:mm (локальное время)' },
                participant_query: { type: 'string', description: 'С кем бриф (фамилия/@username)' },
                project_query: { type: 'string', description: 'Проект, к которому относится бриф' },
                description: { type: 'string' },
            },
            required: ['topic', 'starts_at'],
        },
    },
};

const PROACTIVE_TOOLS = ['find_project', 'find_user', 'search_chat_history', 'propose_task', 'propose_brief'];
const DIRECT_TOOLS = Object.keys(TOOLS);

function openAiTools(names) {
    return names.map((n) => ({
        type: 'function',
        function: { name: n, description: TOOLS[n].description, parameters: TOOLS[n].parameters },
    }));
}

function parseArgs(raw) {
    if (raw == null) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)); } catch (_) { return {}; }
}

function whenLabel(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + ' ' + hhmm(ts);
}

function shapeUser(u) {
    return { id: u.id, name: u.name || u.login || ('id ' + u.id), login: u.login || null, position: u.position || null };
}

/** Варианты строки поиска сотрудника: целиком, по словам, «обрезанные» окончания (Воронину → Воронин). */
function nameQueryVariants(q) {
    const s = String(q || '').trim().replace(/^@/, '');
    if (!s) return [];
    const words = s.split(/\s+/).filter((w) => w.length >= 3).sort((a, b) => b.length - a.length);
    const out = [s];
    for (const w of words) out.push(w);
    for (const w of words) {
        if (w.length >= 6) out.push(w.slice(0, w.length - 2));
        else if (w.length >= 5) out.push(w.slice(0, w.length - 1));
    }
    return Array.from(new Set(out));
}

const ru = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');

/** Слова запроса должны быть началом каких-то слов в «ФИО + логин» сотрудника. */
function tokenPrefixMatch(user, query) {
    const words = ru(query).split(/[^a-zа-я0-9]+/).filter((w) => w.length >= 2);
    if (!words.length) return false;
    const tokens = ru((user.name || '') + ' ' + (user.login || '')).split(/[^a-zа-я0-9]+/).filter(Boolean);
    return words.every((w) => tokens.some((t) => t.startsWith(w)));
}

class AgentBrain {
    /**
     * @param {{config: object, api: object, identity: import('./identity.service'),
     *          raw: import('./raw.store'), access: import('./chat.access'), catalog?: object}} deps
     */
    constructor({ config, api, identity, raw, access, catalog }) {
        this.config = config || {};
        this.api = api;
        this.identity = identity;
        this.raw = raw;
        this.access = access;
        this.catalog = catalog || new ProjectCatalog(api);
        this._client = null;
    }

    _getClient() {
        if (!this._client) this._client = createLlmClient(this.config);
        if (!this._client) throw new Error('LLM не настроен (DEEPSEEK_API_KEY)');
        return this._client;
    }

    // ── Помощники над API (всегда с токеном человека) ───────────────────────

    async _projectList(ctx) {
        const r = await this.identity.withToken(ctx.asker.tgUserId, async (token, link) => {
            try {
                return { status: true, list: await this.catalog.list(token, link.taiga_user_id) };
            } catch (e) {
                if (/unauthorized/i.test(e && e.message)) return { status: false, code: 401, error: 'unauthorized' };
                throw e;
            }
        });
        return r.list;
    }

    /** → { container, options, kind } ; container=null если не определён однозначно. */
    async _resolveProject(ctx, query) {
        const list = await this._projectList(ctx);
        const m = matchProjects(query, list);
        if (m.kind === 'one') return { kind: 'one', container: m.matches[0], options: [] };
        if (m.kind === 'none') {
            // В TaigaTask «проекты» лежат вперемешку с контрактами и партиями. Если проект не назван,
            // в вариантах для выбора показываем проекты, а не контракты (названный контракт при этом
            // по-прежнему находится по имени).
            const hidden = new Set(String(this.config.AGENT_HIDE_CONTAINER_TYPES == null
                ? 'development_contract,production_batch' : this.config.AGENT_HIDE_CONTAINER_TYPES)
                .split(',').map((s) => s.trim()).filter(Boolean));
            const shown = list.filter((p) => !hidden.has(p.type));
            const pool = (shown.length ? shown : list).slice()
                .sort((a, b) => (a.type === 'general' ? 0 : 1) - (b.type === 'general' ? 0 : 1));
            return { kind: 'none', container: null, options: pool.slice(0, 30) };
        }
        return { kind: m.kind, container: null, options: m.options };
    }

    async _usersSearch(ctx, search) {
        const res = await this.identity.withToken(
            ctx.asker.tgUserId,
            (token) => this.api.getUsers(token, search ? { search } : {})
        );
        if (!res || res.status === false) throw new Error((res && res.error) || 'getUsers failed');
        return (res.users || []).filter((u) => u && !u.deleted);
    }

    /** → { user, options } */
    async _resolveAssignee(ctx, query) {
        const q = String(query || '').trim();
        if (!q) return { user: null, options: [] };

        // @username: сначала те, кто уже вошёл у бота, потом поле на сайте (когда появится)
        if (q.startsWith('@')) {
            const uname = q.replace(/^@/, '').toLowerCase();
            const person = this.raw.findPersonByUsername(uname);
            const link = person ? this.identity.getLink(person.tg_user_id) : null;
            if (link) {
                return { user: { id: link.taiga_user_id, name: link.name || link.login, login: link.login }, options: [] };
            }
            const all = await this._usersSearch(ctx, '');
            const byTg = all.filter((u) => telegramUsernameOf(u) === uname);
            if (byTg.length === 1) return { user: shapeUser(byTg[0]), options: [] };
            if (byTg.length > 1) return { user: null, options: byTg.slice(0, 6).map(shapeUser) };
        }

        // Поиск TaigaTask — по подстроке («леха» найдёт «Плеханов»), поэтому принимаем только тех,
        // у кого слово запроса совпало с НАЧАЛОМ слова в имени/фамилии/логине.
        let found = [];
        for (const variant of nameQueryVariants(q)) {
            found = (await this._usersSearch(ctx, variant)).filter((u) => tokenPrefixMatch(u, variant));
            if (found.length) break;
        }
        if (!found.length) {
            // «Илюха» → Илья, «Лёха» → Алексей, «Саша» → Александр/Александра: ищем по полным именам
            // и просим уточнить, кого именно имели в виду
            const seen = new Set();
            for (const full of aliasNamesForQuery(q)) {
                for (const u of (await this._usersSearch(ctx, full)).filter((x) => tokenPrefixMatch(x, full))) {
                    if (!seen.has(u.id)) { seen.add(u.id); found.push(u); }
                }
            }
        }
        if (!found.length) return { user: null, options: [] };
        if (found.length === 1) return { user: shapeUser(found[0]), options: [] };

        // несколько: ищем того, чьё имя содержит ВСЕ слова запроса
        const words = q.replace(/^@/, '').split(/\s+/).map(normalize).filter((w) => w.length >= 3);
        const full = normalize(q);
        const exact = found.filter((u) => normalize(u.name || '') === full);
        if (exact.length === 1) return { user: shapeUser(exact[0]), options: [] };
        if (words.length >= 2) {
            const all = found.filter((u) => {
                const n = normalize(u.name || '');
                return words.every((w) => n.includes(w.slice(0, Math.max(3, w.length - 2))));
            });
            if (all.length === 1) return { user: shapeUser(all[0]), options: [] };
        }
        return { user: null, options: found.slice(0, 6).map(shapeUser) };
    }

    /** Публично: разбор проекта по названию от имени человека (для правки черновиков). */
    resolveProject(tgUserId, query) {
        return this._resolveProject({ asker: { tgUserId } }, query);
    }

    /** Публично: разбор сотрудника по фамилии/@username от имени человека. */
    resolveAssignee(tgUserId, query) {
        return this._resolveAssignee({ asker: { tgUserId } }, query);
    }

    // ── Инструменты ─────────────────────────────────────────────────────────

    async runTool(name, args, ctx) {
        const a = args && typeof args === 'object' ? args : {};
        try {
            switch (name) {
                case 'find_project': {
                    const r = await this._resolveProject(ctx, a.query);
                    if (r.kind === 'one') return { status: true, project: r.container };
                    return { status: true, project: null, ambiguous: r.kind === 'many', candidates: r.options.slice(0, 10) };
                }
                case 'find_user': {
                    const r = await this._resolveAssignee(ctx, a.query);
                    if (r.user) return { status: true, users: [r.user] };
                    return { status: true, users: r.options };
                }
                case 'find_task': {
                    const q = String(a.query || '').trim();
                    const res = await this.identity.withToken(
                        ctx.asker.tgUserId, (token) => this.api.globalSearch(token, q, 8)
                    );
                    if (!res || res.status === false) return { status: false, error: (res && res.error) || 'search failed' };
                    return {
                        status: true,
                        tasks: (res.tasks || []).map((t) => ({
                            id: t.id, code: t.code, title: t.title, column: t.column,
                            project: t.containerTitle || null,
                        })),
                    };
                }
                case 'get_project_tasks': return await this._toolProjectTasks(a, ctx);
                case 'search_chat_history': return await this._toolSearch(a, ctx);
                case 'get_recent_messages': return await this._toolRecent(a, ctx);
                case 'propose_task': return await this._toolProposeTask(a, ctx);
                case 'propose_brief': return await this._toolProposeBrief(a, ctx);
                default:
                    return { status: false, error: 'unknown tool: ' + name };
            }
        } catch (e) {
            if (e instanceof AgentAuthError) {
                return { status: false, error: e.message, auth_problem: e.code };
            }
            return { status: false, error: e && e.message ? e.message : String(e) };
        }
    }

    async _toolProjectTasks(a, ctx) {
        const r = await this._resolveProject(ctx, a.project_query);
        if (!r.container) {
            return { status: false, needs_clarification: true, ambiguous: r.kind === 'many', candidates: r.options.slice(0, 10) };
        }
        const res = await this.identity.withToken(
            ctx.asker.tgUserId,
            (token) => this.api.getTasks(token, { containerId: r.container.id, limit: 200 })
        );
        if (!res || res.status === false) return { status: false, error: (res && res.error) || 'getTasks failed' };

        let tasks = res.tasks || [];
        const counts = {};
        for (const t of tasks) counts[t.column] = (counts[t.column] || 0) + 1;
        if (a.column) {
            const c = String(a.column).toLowerCase();
            tasks = tasks.filter((t) => String(t.column || '').toLowerCase().includes(c));
        }
        const limit = Math.max(1, Math.min(60, Number(a.limit) || 30));
        return {
            status: true,
            project: r.container,
            total: (res.tasks || []).length,
            counts_by_column: counts,
            tasks: tasks.slice(0, limit).map((t) => ({
                code: t.code, title: t.title, column: t.column, priority: t.priority,
                assignee: t.assigneeName || null, deadline: t.deadline || null,
            })),
        };
    }

    async _chatIdsFor(ctx) {
        if (!ctx._chatIds) {
            ctx._chatIds = await this.access.accessibleChatIds(ctx.asker.tgUserId, {
                currentChatId: ctx.isPrivate ? null : ctx.chatId,
            });
        }
        return ctx._chatIds;
    }

    async _toolSearch(a, ctx) {
        const q = String(a.query || '').trim();
        if (!q) return { status: false, error: 'query required' };
        const chatIds = await this._chatIdsFor(ctx);
        const days = Number(a.days);
        const rows = this.raw.search(q, {
            chatIds,
            limit: Math.max(1, Math.min(20, Number(a.limit) || 8)),
            sinceTs: Number.isFinite(days) && days > 0 ? Date.now() - days * 86400000 : null,
        });
        return {
            status: true,
            searched_chats: chatIds.length,
            messages: rows.map((m) => ({
                chat: m.chat_title || String(m.chat_id),
                when: whenLabel(m.ts),
                who: m.sender_name || (m.username ? '@' + m.username : '?'),
                text: clip(m.text, 400),
            })),
        };
    }

    async _toolRecent(a, ctx) {
        const limit = Math.max(1, Math.min(60, Number(a.limit) || 30));
        let chatId = ctx.isPrivate ? null : ctx.chatId;
        const cq = String(a.chat_query || '').trim().toLowerCase();
        if (cq) {
            const ids = await this._chatIdsFor(ctx);
            const hit = ids
                .map((id) => this.raw.getChat(id))
                .find((c) => c && String(c.title || '').toLowerCase().includes(cq));
            if (!hit) return { status: false, error: 'чат не найден или нет доступа: ' + a.chat_query };
            chatId = hit.chat_id;
        }
        if (chatId == null) return { status: false, error: 'укажите chat_query (в личке нет «текущего» чата)' };
        const chat = this.raw.getChat(chatId);
        return {
            status: true,
            chat: chat ? chat.title : String(chatId),
            messages: formatMessages(this.raw.recent(chatId, limit), { maxLen: 400 }),
        };
    }

    _needLogin(ctx) {
        if (!ctx.loggedIn) {
            return { status: false, error: 'Человек не вошёл в TaigaTask: личка с ботом → /login', auth_problem: 'not_logged_in' };
        }
        return null;
    }

    _pushProposal(ctx, spec) {
        if (ctx.proposals.length >= MAX_PROPOSALS) {
            return { status: false, error: 'слишком много черновиков за один раз' };
        }
        const key = spec.kind + ':' + String(spec.title).toLowerCase();
        if (ctx.proposals.some((p) => p.kind + ':' + String(p.title).toLowerCase() === key)) {
            return { status: true, queued: true, duplicate: true };
        }
        ctx.proposals.push(spec);
        return {
            status: true,
            queued: true,
            project: spec.container ? spec.container.title : null,
            needs_project_choice: !spec.container,
            assignee: spec.assignee ? spec.assignee.name : null,
            needs_assignee_choice: !!spec.assigneePending,
            note: 'Черновик отправится в чат с кнопками подтверждения. Задача ещё НЕ создана.',
        };
    }

    async _toolProposeTask(a, ctx) {
        const deny = this._needLogin(ctx);
        if (deny) return deny;
        const title = clip(String(a.title || '').trim(), 200);
        if (!title) return { status: false, error: 'title required' };

        const dl = normalizeDeadline(a.deadline);
        if (dl.error) return { status: false, error: dl.error };

        const project = await this._resolveProject(ctx, a.project_query || '');
        const assignee = await this._resolveAssignee(ctx, a.assignee_query || '');

        return this._pushProposal(ctx, {
            kind: 'task',
            title,
            description: a.description ? clip(String(a.description), 4000) : '',
            priority: normalizePriority(a.priority),
            deadline: dl.value,
            container: project.container,
            containerOptions: project.options,
            assignee: assignee.user,
            assigneeOptions: assignee.options,
            assigneeQuery: String(a.assignee_query || '').trim(),
            assigneePending: !!String(a.assignee_query || '').trim() && !assignee.user,
            brief: null,
            summary: title,
        });
    }

    async _toolProposeBrief(a, ctx) {
        const deny = this._needLogin(ctx);
        if (deny) return deny;
        const topic = clip(String(a.topic || '').trim(), 160);
        if (!topic) return { status: false, error: 'topic required' };
        const when = parseLocalDateTime(a.starts_at);
        if (when.error) return { status: false, error: 'starts_at: ' + when.error };

        const project = await this._resolveProject(ctx, a.project_query || '');
        const participant = await this._resolveAssignee(ctx, a.participant_query || '');
        const title = /^бриф/i.test(topic) ? topic : 'Бриф по ' + topic;

        return this._pushProposal(ctx, {
            kind: 'brief',
            title,
            description: a.description ? clip(String(a.description), 4000) : '',
            priority: 0,
            deadline: when.dateIso,
            container: project.container,
            containerOptions: project.options,
            assignee: participant.user,
            assigneeOptions: participant.options,
            assigneeQuery: String(a.participant_query || '').trim(),
            assigneePending: !!String(a.participant_query || '').trim() && !participant.user,
            brief: { topic, startsAt: when.iso, startsMs: when.ms },
            summary: title,
        });
    }

    // ── Запуск ──────────────────────────────────────────────────────────────

    /**
     * @param {{mode: 'proactive'|'direct', text?: string, chatId?: number, chatTitle?: string, isPrivate?: boolean,
     *   asker: {tgUserId: number, name?: string, username?: string},
     *   contextMessages?: object[], markFromId?: number, hint?: string, history?: Array<{role: string, content: string}>}} p
     * @returns {Promise<{text: string, proposals: object[], usedTools: string[]}>}
     */
    async run(p) {
        const link = this.identity.getLink(p.asker.tgUserId);
        const loggedIn = !!(link && link.token && link.token_ok);
        const ctx = {
            mode: p.mode,
            chatId: p.chatId,
            isPrivate: !!p.isPrivate,
            asker: p.asker,
            loggedIn,
            proposals: [],
        };

        const names = p.mode === 'proactive' ? PROACTIVE_TOOLS : DIRECT_TOOLS;
        const system = p.mode === 'proactive'
            ? prompts.brainProactiveSystem()
            : prompts.brainDirectSystem({
                askerName: p.asker.name || (p.asker.username ? '@' + p.asker.username : ''),
                loggedIn,
                isPrivate: !!p.isPrivate,
            });

        const parts = [];
        if (p.chatTitle) parts.push('Чат: ' + p.chatTitle);
        if (p.contextMessages && p.contextMessages.length) {
            parts.push('Последние сообщения чата (">>" = новые):\n'
                + formatMessages(p.contextMessages, { markFromId: p.markFromId }));
        }
        if (p.hint) parts.push('Подсказка наблюдателя: ' + p.hint);
        if (p.text) {
            parts.push((p.mode === 'direct' ? 'Сообщение к агенту от ' : 'Постановщик: ')
                + (p.asker.name || (p.asker.username ? '@' + p.asker.username : 'сотрудник')) + ':\n' + p.text);
        } else if (p.mode === 'proactive') {
            parts.push('Постановщик: ' + (p.asker.name || (p.asker.username ? '@' + p.asker.username : 'сотрудник')));
        }

        const messages = [{ role: 'system', content: system }];
        for (const h of (p.history || [])) messages.push({ role: h.role, content: h.content });
        messages.push({ role: 'user', content: parts.join('\n\n') });

        const client = this._getClient();
        const model = getLlmModel(this.config);
        const tools = openAiTools(names);
        const used = [];
        let text = '';

        for (let round = 0; round < MAX_ROUNDS; round++) {
            let completion;
            try {
                completion = await client.chat.completions.create({
                    model, messages, tools, tool_choice: 'auto', temperature: 0.2,
                });
            } catch (e) {
                const m = e && e.message ? e.message : String(e);
                const err = new Error(/timeout|ECONN|503|429/i.test(m)
                    ? 'Модель сейчас не отвечает, попробуйте через минуту'
                    : 'Ошибка LLM: ' + m);
                err.code = 'llm_error';
                throw err;
            }

            const msg = completion && completion.choices && completion.choices[0] && completion.choices[0].message;
            if (!msg) break;
            const calls = msg.tool_calls || [];
            if (!calls.length) {
                text = (msg.content || '').trim();
                break;
            }

            messages.push({ role: 'assistant', content: msg.content || null, tool_calls: calls });
            for (const tc of calls) {
                const name = tc.function && tc.function.name;
                const result = TOOLS[name] && names.includes(name)
                    ? await this.runTool(name, parseArgs(tc.function && tc.function.arguments), ctx)
                    : { status: false, error: 'tool недоступен: ' + name };
                used.push(name);
                messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
            }
        }

        return { text, proposals: ctx.proposals, usedTools: used };
    }
}

module.exports = AgentBrain;
module.exports.TOOLS = TOOLS;
module.exports.isoDate = isoDate;
