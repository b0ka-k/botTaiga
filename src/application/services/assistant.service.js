/**
 * AI-ассистент для Telegram #задача: DeepSeek + tools через TaigaApiClient.
 * Логика tools как в TaigaTask assistant.service — без прямого доступа к MySQL.
 */
const { createLlmClient, getLlmModel, isLlmConfigured } = require('./llm.client');
const ProjectCatalog = require('./project.catalog.service');
const { matchProjects } = require('./project.matcher');

const MAX_TOOL_ROUNDS = 6;

const SYSTEM_PROMPT = `Ты — бот постановки задач Taiga Task в рабочем Telegram-чате.
Отвечай по-русски, кратко и по делу.

Тебе приходит сообщение с тегом #задача. Нужно:
1) понять проект, название задачи, исполнителя (если указан), приоритет и дедлайн;
2) через tools найти точные id (не выдумывай);
3) создать задачу.

Tools:
- find_project — поиск проекта. Передавай название ТАК, КАК НАПИСАЛ пользователь, не исправляй его сам: опечатки, кириллицу и регистр бот разберёт сам. Если проект не назван (например «сделай в таске») — вызови find_project с query "";
- find_user — поиск сотрудника;
- create_task — создать задачу (можно сразу assignee_id, priority, deadline);
- assign_task — назначить исполнителя уже созданной задаче.

Правила:
1. Не выдумывай containerId и userId — только из результатов tools.
2. Если find_project вернул needs_clarification — задачу НЕ создавай и не вызывай create_task; ответ пользователю не нужен, бот сам спросит проект.
2а. Если в сообщении есть строка «[Проект выбран пользователем: …]» — используй указанный containerId и не вызывай find_project.
3. Если исполнитель не указан — создай задачу без assignee.
4. Приоритет по умолчанию 0 (низкий). 1 — средний, 2 — высокий/срочно.
5. deadline только как YYYY-MM-DD. Сегодня (локально): {{TODAY}}.
6. Не утверждай, что задача создана, если tool не вернул успех.
7. В финальном ответе укажи код/название задачи и board_path/URL, если есть.
8. Встречи и календарь не поддерживаются.`;

const OPENAI_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'find_project',
            description: 'Найти проект по названию или коду. Вернёт список контейнеров с id.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Название или код проекта' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'find_user',
            description: 'Найти сотрудника по имени или логину. Вернёт список с userId.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Имя или логин' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_task',
            description: 'Создать задачу. priority: 0|1|2. deadline: YYYY-MM-DD или null.',
            parameters: {
                type: 'object',
                properties: {
                    container_id: { type: 'integer', description: 'ID проекта (containerId)' },
                    title: { type: 'string', description: 'Название задачи' },
                    priority: { type: 'integer', description: '0|1|2, по умолчанию 0' },
                    assignee_id: { type: 'integer', description: 'Опционально: ID исполнителя' },
                    deadline: { type: 'string', description: 'YYYY-MM-DD или пусто' },
                },
                required: ['container_id', 'title'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'assign_task',
            description: 'Назначить исполнителя уже существующей задаче.',
            parameters: {
                type: 'object',
                properties: {
                    task_id: { type: 'integer', description: 'ID задачи' },
                    assignee_id: { type: 'integer', description: 'ID сотрудника' },
                },
                required: ['task_id', 'assignee_id'],
            },
        },
    },
];

function todayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
}

function parseToolArgs(raw) {
    if (raw == null) return {};
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(String(raw));
    } catch (_) {
        return {};
    }
}

function normalizeDeadline(value) {
    if (value == null || value === '') return null;
    const s = String(value).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    return s;
}

class AssistantService {
    /**
     * @param {import('./taiga.api.client')} api
     * @param {object} config
     */
    constructor(api, config) {
        this.api = api;
        this.config = config || {};
        this._client = null;
        this.catalog = new ProjectCatalog(api);
    }

    isConfigured() {
        return isLlmConfigured(this.config);
    }

    _getClient() {
        if (!this._client) {
            this._client = createLlmClient(this.config);
        }
        if (!this._client) {
            throw new Error('DEEPSEEK_API_KEY не задан');
        }
        return this._client;
    }

    /**
     * @param {string} name
     * @param {object} args
     * @param {{ token: string, authorUserId?: number|null, forcedProject?: object|null, clarify?: object|null }} ctx
     */
    async runTool(name, args, ctx) {
        const a = args && typeof args === 'object' ? args : {};
        const token = ctx.token;
        try {
            if (name === 'find_project') {
                const query = String(a.query || '').trim();

                // Проект уже выбран пользователем в Telegram (ответ на уточнение)
                if (ctx.forcedProject) {
                    return { status: true, term: query, containers: [ctx.forcedProject] };
                }

                let list;
                try {
                    list = await this.catalog.list(token, ctx.authorUserId);
                } catch (e) {
                    return { status: false, error: e && e.message ? e.message : 'getContainers failed' };
                }

                const m = matchProjects(query, list);
                if (m.kind === 'one') {
                    return { status: true, term: query, containers: m.matches };
                }

                ctx.clarify = { reason: m.kind, options: m.options };
                return {
                    status: false,
                    needs_clarification: true,
                    reason: m.kind,
                    options: m.options,
                    message: 'Проект не определён однозначно. Задачу не создавай.',
                };
            }

            if (name === 'find_user') {
                const query = String(a.query || '').trim();
                const res = await this.api.globalSearch(token, query, 8);
                if (!res || res.status === false) {
                    return { status: false, error: (res && res.error) || 'search failed' };
                }
                const users = (res.users || []).map((u) => ({
                    id: u.id,
                    login: u.login,
                    name: u.name,
                    role: u.role,
                }));
                return { status: true, term: query, users };
            }

            if (name === 'create_task') {
                const containerId = Number(a.container_id);
                const title = String(a.title || '').trim();
                const priority = a.priority != null ? Number(a.priority) : 0;
                const assigneeId = a.assignee_id != null && a.assignee_id !== ''
                    ? Number(a.assignee_id)
                    : null;
                const deadline = normalizeDeadline(a.deadline);

                if (!Number.isFinite(containerId) || !title) {
                    return { status: false, error: 'container_id and title required' };
                }

                const created = await this.api.createTask(token, { containerId, title });
                if (!created || created.status === false) {
                    return {
                        status: false,
                        error: (created && created.error) || 'createTask failed',
                        code: created && created.code,
                    };
                }

                const task = created.task || {};
                const taskId = task.id;
                const warnings = [];

                if ((priority === 1 || priority === 2) && taskId != null) {
                    const pr = await this.api.setTaskPriority(token, { id: taskId, priority });
                    if (!pr || pr.status === false) {
                        warnings.push((pr && pr.error) || 'priority not set');
                    }
                }

                if (assigneeId != null && Number.isFinite(assigneeId) && taskId != null) {
                    const asg = await this.api.setTaskAssignee(token, {
                        id: taskId,
                        assigneeId,
                    });
                    if (!asg || asg.status === false) {
                        warnings.push((asg && asg.error) || 'assignee not set');
                    } else if (asg.task) {
                        Object.assign(task, asg.task);
                    }
                }

                if (deadline && taskId != null) {
                    const upd = await this.api.updateTask(token, { id: taskId, deadline });
                    if (!upd || upd.status === false) {
                        warnings.push((upd && upd.error) || 'deadline not set');
                    } else if (upd.task) {
                        Object.assign(task, upd.task);
                    }
                }

                const board_path = '/board/' + containerId + '?task=' + taskId;
                const board_url = this.api.boardUrl(containerId, taskId);

                return {
                    status: true,
                    task,
                    priority: priority === 1 || priority === 2 ? priority : 0,
                    assigneeId: assigneeId != null && Number.isFinite(assigneeId) ? assigneeId : null,
                    deadline,
                    board_path,
                    board_url,
                    warnings: warnings.length ? warnings : undefined,
                };
            }

            if (name === 'assign_task') {
                const taskId = Number(a.task_id);
                const assigneeId = Number(a.assignee_id);
                const asg = await this.api.setTaskAssignee(token, { id: taskId, assigneeId });
                if (!asg || asg.status === false) {
                    return {
                        status: false,
                        error: (asg && asg.error) || 'assign failed',
                        code: asg && asg.code,
                    };
                }
                const task = asg.task || {};
                const containerId = task.containerId != null ? task.containerId : null;
                const board_path = containerId != null && task.id != null
                    ? '/board/' + containerId + '?task=' + task.id
                    : null;
                return {
                    status: true,
                    task,
                    board_path,
                    board_url: board_path && containerId != null
                        ? this.api.boardUrl(containerId, task.id)
                        : null,
                };
            }

            return { status: false, error: 'unknown tool: ' + name };
        } catch (e) {
            return { status: false, error: e && e.message ? e.message : String(e) };
        }
    }

    collectActions(toolName, result, actions) {
        if (!result || result.status !== true) return;
        if (toolName === 'create_task' && result.task && result.task.id != null) {
            actions.push({
                type: 'task_created',
                taskId: result.task.id,
                containerId: result.task.containerId != null
                    ? result.task.containerId
                    : null,
                code: result.task.code || null,
                title: result.task.title || null,
                boardPath: result.board_path || null,
                boardUrl: result.board_url || null,
            });
        }
        if (toolName === 'assign_task' && result.task && result.task.id != null) {
            actions.push({
                type: 'task_assigned',
                taskId: result.task.id,
                containerId: result.task.containerId != null ? result.task.containerId : null,
                boardPath: result.board_path || null,
                boardUrl: result.board_url || null,
            });
        }
    }

    /**
     * @param {{ message: string, token: string, authorHint?: string, authorUserId?: number, forcedProject?: object }} opts
     * @returns {Promise<{ reply: string, actions: object[], ok: boolean, clarify?: {reason: string, options: object[]} }>}
     */
    async handleTaskMessage(opts) {
        if (!this.isConfigured()) {
            const err = new Error('DEEPSEEK_API_KEY не задан');
            err.code = 'not_configured';
            throw err;
        }

        const text = String(opts.message || '').trim();
        const token = String(opts.token || '').trim();
        if (!text) {
            const err = new Error('пустой текст сообщения');
            err.code = 'bad_request';
            throw err;
        }
        if (!token) {
            const err = new Error('нет token для TaigaTask API');
            err.code = 'no_token';
            throw err;
        }

        const system = SYSTEM_PROMPT.replace('{{TODAY}}', todayIso());
        let userText = text;
        if (opts.authorHint) {
            userText = '[Автор сообщения в Telegram (тег/имя): ' + opts.authorHint + ']\n' + text;
        }
        if (opts.forcedProject) {
            const fp = opts.forcedProject;
            userText = '[Проект выбран пользователем: «' + (fp.title || '') + '», containerId=' + fp.id + ']\n'
                + userText;
        }

        const ctx = {
            token,
            authorUserId: opts.authorUserId != null ? opts.authorUserId : null,
            forcedProject: opts.forcedProject || null,
            clarify: null,
        };

        const messages = [
            { role: 'system', content: system },
            { role: 'user', content: userText },
        ];

        const client = this._getClient();
        const model = getLlmModel(this.config);
        const actions = [];
        let reply = '';

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            let completion;
            try {
                completion = await client.chat.completions.create({
                    model,
                    messages,
                    tools: OPENAI_TOOLS,
                    tool_choice: 'auto',
                });
            } catch (e) {
                const msg = e && e.message ? e.message : String(e);
                const err = new Error(
                    /timeout|ECONN|503|429/i.test(msg)
                        ? 'Модель сейчас не отвечает, попробуйте ещё раз через минуту'
                        : 'Ошибка DeepSeek: ' + msg
                );
                err.code = 'llm_error';
                throw err;
            }

            const choice = completion && completion.choices && completion.choices[0];
            const msg = choice && choice.message;
            if (!msg) {
                reply = 'Пустой ответ модели.';
                break;
            }

            const toolCalls = msg.tool_calls || [];
            if (!toolCalls.length) {
                reply = (msg.content || '').trim() || 'Готово.';
                break;
            }

            messages.push({
                role: 'assistant',
                content: msg.content || null,
                tool_calls: toolCalls,
            });

            for (const tc of toolCalls) {
                const name = tc.function && tc.function.name;
                const args = parseToolArgs(tc.function && tc.function.arguments);
                // Если проект не определён — задачу не создаём, даже если модель вызвала create_task
                const result = ctx.clarify && name === 'create_task'
                    ? { status: false, error: 'Проект не выбран: задача не создана' }
                    : await this.runTool(name, args, ctx);
                this.collectActions(name, result, actions);
                messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify(result),
                });
            }

            if (ctx.clarify) {
                // Дальше спрашивает бот в Telegram, без лишнего вызова LLM
                return { reply: '', actions, ok: false, clarify: ctx.clarify };
            }
        }

        if (!reply) {
            reply = actions.length
                ? 'Задача обработана.'
                : 'Не удалось завершить запрос. Уточните проект или формулировку.';
        }

        const ok = actions.some((a) => a.type === 'task_created');
        return { reply, actions, ok };
    }
}

module.exports = AssistantService;
