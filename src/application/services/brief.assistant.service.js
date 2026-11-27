/**
 * AI для #бриф: find_user + create_brief (локальный BriefStore).
 * Отдельно от AssistantService (#задача) — не меняет его поведение.
 */
const { createLlmClient, getLlmModel, isLlmConfigured } = require('./llm.client');

const MAX_TOOL_ROUNDS = 6;

const SYSTEM_PROMPT = `Ты — бот назначения брифов (коротких встреч) Taiga Task в Telegram.
Отвечай по-русски, кратко.

Сообщение с тегом #бриф. Нужно:
1) понять участника (кому бриф), тему и дату/время начала;
2) через find_user найти точный user id (не выдумывай);
3) создать бриф через create_brief.

Правила:
1. Не выдумывай userId — только из find_user.
2. Если людей несколько и неочевидно кто — уточни, бриф не создавай.
3. starts_at только как ISO локального времени: YYYY-MM-DDTHH:mm:ss (без Z).
4. «сегодня», «завтра» считай от даты {{TODAY}} (локально).
5. Не утверждай, что бриф создан, если create_brief не вернул успех.
6. В финальном ответе укажи участника, тему и время.`;

const OPENAI_TOOLS = [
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
            name: 'create_brief',
            description: 'Создать бриф: участник, тема, время начала.',
            parameters: {
                type: 'object',
                properties: {
                    participant_id: { type: 'integer', description: 'ID сотрудника из find_user' },
                    participant_name: { type: 'string', description: 'Имя для отображения' },
                    title: { type: 'string', description: 'Тема брифа' },
                    starts_at: {
                        type: 'string',
                        description: 'YYYY-MM-DDTHH:mm:ss локально',
                    },
                },
                required: ['participant_id', 'title', 'starts_at'],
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

function normalizeStartsAt(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    // YYYY-MM-DDTHH:mm[:ss] or YYYY-MM-DD HH:mm
    let m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (!m) return null;
    const sec = m[4] != null ? m[4] : '00';
    const isoLocal = m[1] + 'T' + m[2] + ':' + m[3] + ':' + sec;
    const dt = new Date(isoLocal);
    if (Number.isNaN(dt.getTime())) return null;
    if (dt.getTime() < Date.now() - 60 * 1000) {
        // слишком в прошлом — отклоняем
        return { error: 'starts_at в прошлом' };
    }
    return { iso: isoLocal, date: dt };
}

class BriefAssistantService {
    /**
     * @param {import('./taiga.api.client')} api
     * @param {import('./brief.store')} store
     * @param {object} config
     */
    constructor(api, store, config) {
        this.api = api;
        this.store = store;
        this.config = config || {};
        this._client = null;
    }

    isConfigured() {
        return isLlmConfigured(this.config);
    }

    _getClient() {
        if (!this._client) this._client = createLlmClient(this.config);
        if (!this._client) throw new Error('DEEPSEEK_API_KEY не задан');
        return this._client;
    }

    async runTool(name, args, ctx) {
        const a = args && typeof args === 'object' ? args : {};
        const token = ctx.token;
        try {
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

            if (name === 'create_brief') {
                const participantId = Number(a.participant_id);
                const title = String(a.title || '').trim();
                const participantName = a.participant_name != null
                    ? String(a.participant_name).trim()
                    : '';
                const parsed = normalizeStartsAt(a.starts_at);
                if (!Number.isFinite(participantId) || !title) {
                    return { status: false, error: 'participant_id and title required' };
                }
                if (!parsed || parsed.error) {
                    return { status: false, error: (parsed && parsed.error) || 'invalid starts_at' };
                }

                const meeting = this.store.createMeeting({
                    organizerUserId: ctx.organizerUserId,
                    organizerName: ctx.organizerName,
                    participantUserId: participantId,
                    participantName: participantName || null,
                    title,
                    startsAt: parsed.iso,
                    sourceChatId: ctx.sourceChatId,
                    sourceMessageId: ctx.sourceMessageId,
                });

                return {
                    status: true,
                    meeting: {
                        id: meeting.id,
                        title: meeting.title,
                        startsAt: meeting.startsAt,
                        participantUserId: meeting.participantUserId,
                        participantName: meeting.participantName,
                    },
                };
            }

            return { status: false, error: 'unknown tool: ' + name };
        } catch (e) {
            return { status: false, error: e && e.message ? e.message : String(e) };
        }
    }

    collectActions(toolName, result, actions) {
        if (!result || result.status !== true) return;
        if (toolName === 'create_brief' && result.meeting) {
            actions.push({ type: 'brief_created', meeting: result.meeting });
        }
    }

    /**
     * @param {object} opts
     * @returns {Promise<{ reply: string, actions: object[], ok: boolean }>}
     */
    async handleBriefMessage(opts) {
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
            userText = '[Автор в Telegram: ' + opts.authorHint + ']\n' + text;
        }

        const ctx = {
            token,
            organizerUserId: opts.organizerUserId,
            organizerName: opts.organizerName || opts.authorHint || null,
            sourceChatId: opts.sourceChatId,
            sourceMessageId: opts.sourceMessageId,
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
                        : 'Ошибка LLM: ' + msg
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
                const result = await this.runTool(name, args, ctx);
                this.collectActions(name, result, actions);
                messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify(result),
                });
            }
        }

        if (!reply) {
            reply = actions.length
                ? 'Бриф обработан.'
                : 'Не удалось создать бриф. Уточните участника, тему и время.';
        }

        const ok = actions.some((a) => a.type === 'brief_created');
        return { reply, actions, ok };
    }
}

module.exports = BriefAssistantService;
