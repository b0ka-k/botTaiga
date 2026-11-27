/**
 * Подтверждение: ничего не создаётся в TaigaTask, пока постановщик не нажал «✅» (или не написал «да»).
 *
 * Цепочка:
 *   brain.propose_* → черновик в БД (drafts) → карточка в чат с кнопками
 *     ├─ кнопки выбора проекта/исполнителя (если не определились)
 *     ├─ «✅ Создать» → execute(): createTask → приоритет → исполнитель → срок/описание → напоминание (бриф)
 *     ├─ «❌ Отмена»
 *     └─ ответ реплаем на карточку («срок до пятницы», «исполнитель Воронин») → LLM правит черновик
 * Подтвердить может ТОЛЬКО тот, кто поставил задачу (initiator).
 */
const { createLlmClient, getLlmModel } = require('../llm.client');
const { AgentAuthError } = require('./identity.service');
const prompts = require('./agent.prompts');
const {
    normalizeDeadline, normalizePriority, priorityLabel, parseLocalDateTime, formatWhen, clip,
} = require('./agent.utils');
const { log, error } = require('../../../common/libraries/logger');

const MAX_OPTION_BUTTONS = 8;
/** Сколько ждём новое значение после нажатия «✏️ Изменить → поле». */
const EDIT_TTL_MS = 15 * 60 * 1000;
/** Поля, которые можно менять кнопкой «✏️ Изменить»; only — только для этого вида (task|brief). */
const EDIT_FIELDS = {
    title: { label: 'Название', only: 'task', prompt: 'Напишите новое название задачи.' },
    topic: { label: 'Тема', only: 'brief', prompt: 'Напишите новую тему брифа.' },
    desc: { label: 'Описание', prompt: 'Напишите описание (или «нет», чтобы очистить).' },
    deadline: { label: 'Срок', only: 'task', prompt: 'Напишите срок: «до пятницы», «15 декабря», «завтра» (или «нет», чтобы убрать).' },
    when: { label: 'Время', only: 'brief', prompt: 'Напишите, когда встреча: «завтра в 15:00», «в пятницу в 11».' },
    assignee: { label: 'Исполнитель', prompt: 'Напишите имя или фамилию человека (или «нет», чтобы никого не назначать).' },
    project: { label: 'Проект', prompt: 'Напишите название проекта.' },
};
const CLEAR_WORDS = /^(нет|не надо|none|null|-|—|очистить|убрать|без срока|без исполнителя|без участника)$/i;

const UPDATE_TOOL = {
    type: 'function',
    function: {
        name: 'update_draft',
        description: 'Результат разбора ответа человека по черновику',
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['edit', 'confirm', 'cancel', 'none'] },
                title: { type: 'string' },
                description: { type: 'string' },
                priority: { type: 'integer' },
                deadline: { type: 'string', description: 'YYYY-MM-DD или "none"' },
                project_query: { type: 'string' },
                assignee_query: { type: 'string' },
                starts_at: { type: 'string', description: 'YYYY-MM-DDTHH:mm (бриф)' },
                topic: { type: 'string', description: 'Тема брифа' },
            },
            required: ['action'],
        },
    },
};

function parseArgs(raw) {
    if (raw == null) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)); } catch (_) { return {}; }
}

function slimProject(c) {
    return c ? { id: c.id, title: c.title || c.name || ('Проект ' + c.id), code: c.code || null } : null;
}

function slimUser(u) {
    return u ? { id: u.id, name: u.name || u.login || ('id ' + u.id) } : null;
}

class ConfirmationService {
    /**
     * @param {{config: object, api: object, identity: object, drafts: object, raw: object, brain: object,
     *          remindBeforeMin?: number}} deps
     */
    constructor({ config, api, identity, drafts, raw, brain, remindBeforeMin }) {
        this.config = config || {};
        this.api = api;
        this.identity = identity;
        this.drafts = drafts;
        this.raw = raw;
        this.brain = brain;
        this.remindBeforeMin = Number(remindBeforeMin) || 10;
        this.transport = null;
        this._client = null;
    }

    /** transport = { send(chatId, text, opts) → {message_id}, edit(chatId, messageId, text, opts) } */
    setTransport(t) { this.transport = t; }

    _getClient() {
        if (!this._client) this._client = createLlmClient(this.config);
        if (!this._client) throw new Error('LLM не настроен');
        return this._client;
    }

    // ── Карточка ────────────────────────────────────────────────────────────

    initiatorLabel(tgUserId) {
        const link = this.identity.getLink(tgUserId);
        const p = this.raw.getPerson(tgUserId);
        const tg = p && p.username ? '@' + p.username : '';
        const name = (link && link.name) || (p && [p.first_name, p.last_name].filter(Boolean).join(' ')) || '';
        return name && tg ? name + ' (' + tg + ')' : (name || tg || 'постановщик');
    }

    /**
     * @param {object} draft
     * @param {'main'|'edit'|'prio'} [mode] main — обычная карточка, edit — меню «что изменить», prio — выбор приоритета
     */
    renderCard(draft, mode) {
        const p = draft.payload;
        const isBrief = draft.kind === 'brief';
        const lines = [];
        lines.push(isBrief ? '📅 Черновик брифа (встречи)' : '📝 Черновик задачи');
        lines.push('');
        lines.push('Проект: ' + (p.container ? p.container.title : '— не выбран: нажмите кнопку или ответьте названием проекта'));
        lines.push('Название: ' + p.title);
        const who = isBrief ? 'Участник' : 'Исполнитель';
        let whoLine;
        if (p.assignee) whoLine = p.assignee.name;
        else if (p.assigneePending) {
            const n = (p.assigneeOptions || []).length;
            whoLine = n > 1
                ? '❓ «' + p.assigneeQuery + '» — не ясно кто именно, выберите кнопкой ниже'
                : '❓ «' + p.assigneeQuery + '» — не нашёл такого сотрудника, ответьте фамилией или нажмите «Без ' + (isBrief ? 'участника' : 'исполнителя') + '»';
        } else whoLine = isBrief ? '—' : 'не назначен';

        if (isBrief && p.brief) {
            lines.push('Когда: ' + formatWhen(p.brief.startsMs));
            lines.push(who + ': ' + whoLine);
            lines.push('Напомню в Telegram за ' + this.remindBeforeMin + ' мин.');
        } else {
            lines.push(who + ': ' + whoLine);
            lines.push('Приоритет: ' + priorityLabel(p.priority));
            lines.push('Срок: ' + (p.deadline || 'не указан'));
        }
        if (p.description) lines.push('Описание: ' + clip(p.description, 500));
        lines.push('');
        const src = this.raw.getChat(draft.chat_id);
        if (src && src.type !== 'private' && src.title) lines.push('Из чата: ' + src.title);
        lines.push('Подтверждает: ' + this.initiatorLabel(draft.initiator_tg_id));
        lines.push('Поправить: кнопка «✏️ Изменить» или просто напишите мне: «срок до пятницы», «исполнитель Воронин».');

        if (mode === 'edit') return { text: lines.join('\n'), reply_markup: { inline_keyboard: this._editKeyboard(draft) } };
        if (mode === 'prio') {
            const id = draft.id;
            return {
                text: lines.join('\n'),
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '⚪ Обычный', callback_data: 'd:' + id + ':r:0' },
                            { text: '🟠 Высокий', callback_data: 'd:' + id + ':r:1' },
                            { text: '🔴 Срочный', callback_data: 'd:' + id + ':r:2' },
                        ],
                        [{ text: '⬅️ Назад', callback_data: 'd:' + id + ':bk' }],
                    ],
                },
            };
        }

        const kb = [];
        if (!p.container && p.containerOptions && p.containerOptions.length) {
            for (const c of p.containerOptions.slice(0, MAX_OPTION_BUTTONS)) {
                kb.push([{ text: '📁 ' + clip(c.title, 40), callback_data: 'd:' + draft.id + ':p:' + c.id }]);
            }
        }
        if (!p.assignee && p.assigneePending) {
            for (const u of (p.assigneeOptions || []).slice(0, MAX_OPTION_BUTTONS)) {
                kb.push([{ text: '👤 ' + clip(u.name, 40), callback_data: 'd:' + draft.id + ':a:' + u.id }]);
            }
            kb.push([{ text: '🚫 Без ' + (isBrief ? 'участника' : 'исполнителя'), callback_data: 'd:' + draft.id + ':a:0' }]);
        }
        kb.push([
            { text: '✅ Создать', callback_data: 'd:' + draft.id + ':ok' },
            { text: '❌ Отмена', callback_data: 'd:' + draft.id + ':no' },
        ]);
        kb.push([{ text: '✏️ Изменить', callback_data: 'd:' + draft.id + ':e' }]);
        return { text: lines.join('\n'), reply_markup: { inline_keyboard: kb } };
    }

    /** Меню «что изменить» — свой набор кнопок для задачи и для брифа. */
    _editKeyboard(draft) {
        const id = draft.id;
        const b = (text, field) => ({ text, callback_data: 'd:' + id + ':f:' + field });
        const rows = draft.kind === 'brief'
            ? [
                [b('🧩 Тема', 'topic'), b('🕒 Время', 'when')],
                [b('👤 Участник', 'assignee'), b('📁 Проект', 'project')],
                [b('📝 Описание', 'desc')],
            ]
            : [
                [b('✏️ Название', 'title'), b('📝 Описание', 'desc')],
                [b('📅 Срок', 'deadline'), b('⚡ Приоритет', 'prio')],
                [b('👤 Исполнитель', 'assignee'), b('📁 Проект', 'project')],
            ];
        rows.push([{ text: '⬅️ Назад', callback_data: 'd:' + id + ':bk' }]);
        return rows;
    }

    /**
     * Карточка уходит ПОСТАНОВЩИКУ ТОЛЬКО В ЛИЧКУ (там нет лишних глаз и шума в общем чате).
     *
     * Адрес лички — сам номер человека в Telegram (у приватного чата номер совпадает с номером человека).
     * В общий чат карточка НЕ попадает никогда: если человек ещё не открывал диалог с ботом, отправка
     * не пройдёт — тогда черновик остаётся без карточки (prompt_message_id пуст), а в беседе появляется
     * короткая подсказка с кнопкой «открыть личку» (см. createFromProposals). Как только человек
     * нажмёт /start, карточка придёт сама (deliverUndelivered).
     *
     * @returns {Promise<object>} свежий черновик; prompt_message_id == null — карточка не доставлена
     */
    async _publishCard(draft) {
        const card = this.renderCard(draft);
        const dm = this.identity.dmChatId(draft.initiator_tg_id);
        if (dm != null) {
            try {
                const sent = await this.transport.send(dm, card.text, { reply_markup: card.reply_markup });
                if (sent && sent.message_id != null) this.drafts.setPrompt(draft.id, dm, sent.message_id);
            } catch (e) {
                error('Confirm', 'send card to DM', dm, 'failed:', e && e.message ? e.message : e);
            }
        }
        return this.drafts.get(draft.id);
    }

    /** Карточки, которые не смогли доставить (человек не открывал личку), — отправить сейчас. */
    async deliverUndelivered(tgUserId) {
        let n = 0;
        for (const d of this.drafts.listUndelivered(tgUserId)) {
            const fresh = await this._publishCard(d);
            if (fresh.prompt_message_id != null) n += 1;
        }
        return n;
    }

    /** Обновить карточку на месте (тот же message_id). */
    async _refreshCard(draft, mode) {
        if (draft.prompt_message_id == null) return;
        const card = this.renderCard(draft, mode);
        try {
            await this.transport.edit(draft.prompt_chat_id, draft.prompt_message_id, card.text, { reply_markup: card.reply_markup });
        } catch (e) {
            error('Confirm', 'edit card failed:', e && e.message ? e.message : e);
        }
    }

    async _closeCard(draft, text) {
        if (draft.prompt_message_id == null) return;
        try {
            await this.transport.edit(draft.prompt_chat_id, draft.prompt_message_id, text, { reply_markup: { inline_keyboard: [] } });
        } catch (e) {
            error('Confirm', 'close card failed:', e && e.message ? e.message : e);
        }
    }

    // ── Создание черновиков ─────────────────────────────────────────────────

    /**
     * @param {{chatId: number, initiatorTgId: number, proposals: object[], sourceMessageIds?: number[]}} p
     * @returns {Promise<object[]>} созданные черновики
     */
    async createFromProposals({ chatId, initiatorTgId, proposals, sourceMessageIds, noteInGroup }) {
        const open = this.drafts.listOpen(chatId);
        const taken = new Set(open.map((d) => String(d.payload && d.payload.title || '').toLowerCase()));
        const made = [];
        for (const pr of proposals || []) {
            const key = String(pr.title).toLowerCase();
            if (taken.has(key)) continue;
            taken.add(key);
            const payload = {
                title: pr.title,
                description: pr.description || '',
                priority: pr.priority || 0,
                deadline: pr.deadline || null,
                container: slimProject(pr.container),
                containerOptions: (pr.containerOptions || []).map(slimProject),
                assignee: slimUser(pr.assignee),
                assigneeOptions: (pr.assigneeOptions || []).map(slimUser),
                assigneeQuery: pr.assigneeQuery || '',
                assigneePending: !!pr.assigneePending,
                brief: pr.brief || null,
                summary: pr.summary || pr.title,
            };
            const draft = this.drafts.create({
                chatId, initiatorTgId, kind: pr.kind, payload, sourceMessageIds,
            });
            const published = await this._publishCard(draft);
            made.push(published);

            const what = pr.kind === 'brief' ? 'брифа' : 'задачи';
            const inDm = published.prompt_message_id != null && published.prompt_chat_id !== chatId;
            const dm = this.identity.dmChatId(initiatorTgId);
            if (published.prompt_message_id == null && dm !== chatId) {
                // Личка недоступна: человек не открывал диалог с ботом. Карточку в беседу не выкладываем —
                // даём ссылку «открыть личку», по /start карточка придёт сама.
                try {
                    const uname = this.transport.botUsername ? this.transport.botUsername() : null;
                    const opts = {};
                    if (uname) {
                        opts.reply_markup = { inline_keyboard: [[
                            { text: '💬 Открыть личку с ботом', url: 'https://t.me/' + uname + '?start=d' + draft.id },
                        ]] };
                    }
                    await this.transport.send(chatId,
                        '📝 ' + this.initiatorLabel(initiatorTgId) + ', подготовил черновик ' + what + ' «'
                        + clip(pr.title, 80) + '», но не могу написать вам в личку — вы ещё не открывали диалог со мной. '
                        + (uname ? 'Нажмите кнопку и «Запустить»' : 'Откройте диалог с ботом и нажмите /start')
                        + ' — карточка придёт туда.', opts);
                } catch (e) { /* не критично */ }
            } else if (noteInGroup !== false && inDm) {
                // в общем чате — только короткая пометка, сама карточка у постановщика в личке
                try {
                    await this.transport.send(chatId,
                        '📝 ' + this.initiatorLabel(initiatorTgId) + ', подготовил черновик '
                        + what + ' «' + clip(pr.title, 80)
                        + '» — отправил вам в личку, подтвердите там.', {});
                } catch (e) { /* не критично */ }
            }
        }
        return made;
    }

    // ── Кнопки ──────────────────────────────────────────────────────────────

    /**
     * @param {{data: string, from: {id: number}}} q
     * @returns {Promise<{toast: string}>}
     */
    async handleCallback(q) {
        const m = /^d:(\d+):(ok|no|p|a|e|bk|f|r)(?::([A-Za-z0-9]+))?$/.exec(String(q.data || ''));
        if (!m) return { toast: '' };
        const draft = this.drafts.get(Number(m[1]));
        if (!draft) return { toast: 'Черновик не найден' };
        if (draft.status === 'done') return { toast: 'Уже создано' };
        if (draft.status === 'cancelled' || draft.status === 'expired') return { toast: 'Черновик закрыт' };
        if (draft.status === 'executing') return { toast: 'Создаю… секунду' };

        if (Number(q.from.id) !== Number(draft.initiator_tg_id)) {
            return { toast: 'Это может подтвердить только ' + this.initiatorLabel(draft.initiator_tg_id) };
        }

        const action = m[2];

        // ── Правка через кнопки ──
        if (action === 'e') {
            await this._refreshCard(draft, 'edit');
            return { toast: 'Что изменить?' };
        }
        if (action === 'bk') {
            this.clearEdit(q.from.id);
            await this._refreshCard(draft, 'main');
            return { toast: '' };
        }
        if (action === 'r') {
            const prio = normalizePriority(Number(m[3]));
            draft.payload.priority = prio;
            this.drafts.updatePayload(draft.id, draft.payload);
            await this._refreshCard(this.drafts.get(draft.id), 'main');
            return { toast: 'Приоритет: ' + priorityLabel(prio) };
        }
        if (action === 'f') {
            const field = m[3];
            if (field === 'prio') {
                await this._refreshCard(draft, 'prio');
                return { toast: 'Выберите приоритет' };
            }
            const f = EDIT_FIELDS[field];
            if (!f || (f.only && f.only !== draft.kind)) return { toast: 'Это поле тут не меняется' };
            this.startEdit(q.from.id, draft.id, field);
            await this._refreshCard(draft, 'main');
            const target = draft.prompt_chat_id != null ? draft.prompt_chat_id : this.identity.dmChatId(q.from.id);
            try {
                await this.transport.send(target, '✏️ ' + f.prompt + '\n(Отмена — /cancel)', {});
            } catch (e) { /* не критично */ }
            return { toast: 'Жду новое значение — напишите его сообщением' };
        }
        this.clearEdit(q.from.id);

        if (action === 'no') {
            if (this.drafts.transition(draft.id, 'pending', 'cancelled')) {
                await this._closeCard(draft, '❌ Отменено: ' + draft.payload.title);
            }
            return { toast: 'Отменено' };
        }
        if (action === 'p') {
            const opt = (draft.payload.containerOptions || []).find((c) => String(c.id) === m[3]);
            if (!opt) return { toast: 'Вариант устарел' };
            draft.payload.container = opt;
            draft.payload.containerOptions = [];
            this.drafts.updatePayload(draft.id, draft.payload);
            await this._refreshCard(this.drafts.get(draft.id));
            return { toast: 'Проект: ' + opt.title };
        }
        if (action === 'a') {
            const none = m[3] === '0';
            const opt = none ? null : (draft.payload.assigneeOptions || []).find((u) => String(u.id) === m[3]);
            if (!none && !opt) return { toast: 'Вариант устарел' };
            draft.payload.assignee = opt;
            draft.payload.assigneeOptions = [];
            draft.payload.assigneePending = false;
            this.drafts.updatePayload(draft.id, draft.payload);
            await this._refreshCard(this.drafts.get(draft.id));
            return { toast: none ? 'Без исполнителя' : 'Выбран: ' + opt.name };
        }
        const r = await this.execute(draft.id, Number(q.from.id));
        return { toast: r.ok ? 'Готово' : clip(r.message || 'Не получилось', 190) };
    }

    /** Единственный ожидающий черновик человека в его личке — чтобы «да» работало и без reply. */
    soleOpenFor(tgUserId, promptChatId) {
        return this.drafts.soleOpenInChat(tgUserId, promptChatId);
    }

    // ── Ответ реплаем (правка / «да» / «нет») ───────────────────────────────

    /**
     * @param {{chatId: number, replyToMessageId: number, from: {id: number}, text: string}} p
     * @returns {Promise<boolean>} true — сообщение относилось к черновику и обработано
     */
    async handleReply({ chatId, replyToMessageId, from, text, draft: preset, messageId }) {
        const draft = preset || this.drafts.findByPrompt(chatId, replyToMessageId);
        if (!draft) return false;
        if (draft.status !== 'pending') return false;
        if (Number(from.id) !== Number(draft.initiator_tg_id)) return false;

        this.clearEdit(from.id);
        await this._react(chatId, messageId);
        let rev;
        try {
            rev = await this._revise(draft, text);
        } catch (e) {
            await this.transport.send(chatId, 'Не смог разобрать ответ: ' + (e && e.message ? e.message : e), {
                reply_to_message_id: undefined,
            });
            return true;
        }

        if (rev.action === 'none') return false;
        if (rev.action === 'cancel') {
            if (this.drafts.transition(draft.id, 'pending', 'cancelled')) {
                await this._closeCard(draft, '❌ Отменено: ' + draft.payload.title);
            }
            return true;
        }

        const notes = await this._applyEdits(draft, rev);
        const fresh = this.drafts.get(draft.id);
        if (rev.action === 'confirm') {
            const block = this._blocker(fresh.payload);
            if (block) {
                await this._refreshCard(fresh);
                await this.transport.send(chatId, block + (notes.length ? '\n' + notes.join('\n') : ''));
                return true;
            }
            const r = await this.execute(draft.id, Number(from.id));
            if (!r.ok) await this.transport.send(chatId, r.message || 'Не получилось создать.');
            return true;
        }
        await this._refreshCard(fresh);
        if (notes.length) await this.transport.send(chatId, notes.join('\n'));
        return true;
    }

    // ── Правка по кнопке «✏️ Изменить» ──────────────────────────────────────

    /** Реакция «глазки» на сообщение, ушедшее нейронке. Никогда не ломает основную работу. */
    async _react(chatId, messageId) {
        const emoji = String(this.config.AGENT_REACTION || '').trim();
        if (!emoji || messageId == null || !this.transport || !this.transport.react) return;
        try { await this.transport.react(chatId, messageId, emoji); } catch (_) { /* не критично */ }
    }

    startEdit(tgUserId, draftId, field) {
        this.drafts.db.kvSet('edit:' + tgUserId, JSON.stringify({ draftId, field, at: Date.now() }));
    }

    /** @returns {{draftId: number, field: string}|null} что человек сейчас правит (ждём от него текст) */
    getEdit(tgUserId) {
        let st = null;
        try { st = JSON.parse(this.drafts.db.kvGet('edit:' + tgUserId) || 'null'); } catch (_) { st = null; }
        if (!st || Date.now() - Number(st.at) > EDIT_TTL_MS) return null;
        return st;
    }

    clearEdit(tgUserId) {
        if (this.drafts.db.kvGet('edit:' + tgUserId)) this.drafts.db.kvSet('edit:' + tgUserId, '');
    }

    /**
     * Человек нажал «✏️ Изменить → Срок» и теперь пишет значение обычным сообщением.
     * Название/описание кладём как есть, проект/исполнителя ищем в TaigaTask, срок/время разбирает модель.
     * @returns {Promise<boolean>} true — сообщение было ответом на запрос значения
     */
    async handleEditInput({ chatId, from, text, messageId }) {
        const st = this.getEdit(from.id);
        if (!st) return false;
        const draft = this.drafts.get(st.draftId);
        if (!draft || draft.status !== 'pending' || Number(draft.initiator_tg_id) !== Number(from.id)) {
            this.clearEdit(from.id);
            return false;
        }
        const f = EDIT_FIELDS[st.field];
        if (!f) { this.clearEdit(from.id); return false; }

        const value = String(text || '').trim();
        if (!value) return false;
        this.clearEdit(from.id);

        const p = draft.payload;
        const clear = CLEAR_WORDS.test(value);
        let rev = {};
        const notes = [];

        if (st.field === 'title') rev = { title: value };
        else if (st.field === 'topic') rev = { topic: value };
        else if (st.field === 'desc') {
            if (clear) p.description = ''; else rev = { description: value };
        } else if (st.field === 'project') rev = { project_query: value };
        else if (st.field === 'assignee') rev = { assignee_query: clear ? 'none' : value };
        else if (st.field === 'deadline' || st.field === 'when') {
            if (st.field === 'deadline' && clear) p.deadline = null;
            else {
                await this._react(chatId, messageId);
                try {
                    const r = await this._revise(draft, f.label + ': ' + value);
                    if (st.field === 'deadline' && r.deadline) rev = { deadline: r.deadline };
                    else if (st.field === 'when' && r.starts_at) rev = { starts_at: r.starts_at };
                    else notes.push('Не понял, какой это ' + (st.field === 'deadline' ? 'срок' : 'момент времени')
                        + '. Нажмите «✏️ Изменить» и напишите точнее, например «15.12» или «завтра в 15:00».');
                } catch (e) {
                    notes.push('Не смог разобрать: ' + (e && e.message ? e.message : e));
                }
            }
        }

        const more = await this._applyEdits(Object.assign({}, draft, { payload: p }), rev);
        notes.push(...more);
        const fresh = this.drafts.get(draft.id);
        await this._repostCard(fresh);
        if (notes.length) await this.transport.send(chatId, notes.join('\n'), {});
        return true;
    }

    /**
     * Карточка после правки показывается ЗАНОВО внизу чата (чтобы не искать её выше по переписке),
     * а старая помечается «обновлено».
     */
    async _repostCard(draft) {
        const oldChat = draft.prompt_chat_id;
        const oldMsg = draft.prompt_message_id;
        const fresh = await this._publishCard(draft);
        if (fresh.prompt_message_id == null) return fresh;
        if (oldMsg != null && (fresh.prompt_message_id !== oldMsg || fresh.prompt_chat_id !== oldChat)) {
            try {
                await this.transport.edit(oldChat, oldMsg, '✏️ Обновил черновик — актуальная карточка ниже.',
                    { reply_markup: { inline_keyboard: [] } });
            } catch (e) { /* старое сообщение могли удалить */ }
        }
        return fresh;
    }

    async _revise(draft, text) {
        const completion = await this._getClient().chat.completions.create({
            model: getLlmModel(this.config),
            temperature: 0,
            messages: [
                { role: 'system', content: prompts.reviseSystem() },
                {
                    role: 'user',
                    content: 'Текущий черновик:\n' + JSON.stringify({ kind: draft.kind, ...draft.payload })
                        + '\n\nОтвет человека:\n' + text,
                },
            ],
            tools: [UPDATE_TOOL],
            tool_choice: { type: 'function', function: { name: 'update_draft' } },
        });
        const msg = completion && completion.choices && completion.choices[0] && completion.choices[0].message;
        const call = msg && msg.tool_calls && msg.tool_calls[0];
        const args = call ? parseArgs(call.function && call.function.arguments) : {};
        return Object.assign({ action: 'none' }, args);
    }

    /** Применяет правки из ответа; возвращает пояснения (что не получилось). */
    async _applyEdits(draft, rev) {
        const p = draft.payload;
        const notes = [];
        const initiator = draft.initiator_tg_id;

        if (rev.title) p.title = clip(String(rev.title).trim(), 200);
        if (rev.description != null && rev.description !== '') p.description = clip(String(rev.description), 4000);
        if (rev.priority != null) p.priority = normalizePriority(rev.priority);
        if (rev.deadline != null && rev.deadline !== '') {
            const d = normalizeDeadline(rev.deadline);
            if (d.error) notes.push('Срок не изменён: ' + d.error);
            else p.deadline = d.value;
        }
        if (draft.kind === 'brief' && p.brief) {
            if (rev.topic) {
                p.brief.topic = clip(String(rev.topic).trim(), 160);
                p.title = /^бриф/i.test(p.brief.topic) ? p.brief.topic : 'Бриф по ' + p.brief.topic;
            }
            if (rev.starts_at) {
                const w = parseLocalDateTime(rev.starts_at);
                if (w.error) notes.push('Время не изменено: ' + w.error);
                else {
                    p.brief.startsAt = w.iso;
                    p.brief.startsMs = w.ms;
                    p.deadline = w.dateIso;
                }
            }
        }
        try {
            if (rev.project_query) {
                const r = await this.brain.resolveProject(initiator, rev.project_query);
                if (r.container) {
                    p.container = slimProject(r.container);
                    p.containerOptions = [];
                } else {
                    p.container = null;
                    p.containerOptions = (r.options || []).map(slimProject);
                    notes.push('Проект «' + rev.project_query + '» однозначно не определился — выберите кнопкой.');
                }
            }
            if (rev.assignee_query) {
                const aq = String(rev.assignee_query).trim();
                if (/^(none|null|нет|без исполнителя|без участника)$/i.test(aq)) {
                    p.assignee = null;
                    p.assigneeOptions = [];
                    p.assigneePending = false;
                    p.assigneeQuery = '';
                } else {
                    const r = await this.brain.resolveAssignee(initiator, aq);
                    p.assigneeQuery = aq;
                    if (r.user) {
                        p.assignee = slimUser(r.user);
                        p.assigneeOptions = [];
                        p.assigneePending = false;
                    } else {
                        p.assignee = null;
                        p.assigneeOptions = (r.options || []).map(slimUser);
                        p.assigneePending = true;
                        notes.push(r.options && r.options.length
                            ? 'Сотрудников «' + aq + '» несколько — выберите кнопкой.'
                            : 'Сотрудника «' + aq + '» не нашёл — уточните фамилию или выберите «Без исполнителя».');
                    }
                }
            }
        } catch (e) {
            notes.push(e instanceof AgentAuthError ? e.message : 'Не смог обратиться к TaigaTask: ' + e.message);
        }
        this.drafts.updatePayload(draft.id, p);
        return notes;
    }

    // ── Выполнение ──────────────────────────────────────────────────────────

    /** Что мешает создать: не выбран проект / не уточнён исполнитель. null — можно создавать. */
    _blocker(p) {
        if (!p.container) return 'Сначала выберите проект (кнопкой или ответьте названием).';
        if (p.assigneePending && !p.assignee) {
            return 'Сначала уточните исполнителя «' + (p.assigneeQuery || '') + '»: выберите кнопкой, ответьте фамилией или нажмите «Без исполнителя».';
        }
        return null;
    }

    /**
     * Создаёт задачу в TaigaTask от имени постановщика.
     * @returns {Promise<{ok: boolean, message?: string, taskId?: number}>}
     */
    async execute(draftId, byTgId) {
        const draft = this.drafts.get(draftId);
        if (!draft) return { ok: false, message: 'Черновик не найден' };
        if (Number(byTgId) !== Number(draft.initiator_tg_id)) {
            return { ok: false, message: 'Подтвердить может только постановщик' };
        }
        const p = draft.payload;
        const block = this._blocker(p);
        if (block) return { ok: false, message: block };

        // атомарный захват: второй клик в ту же секунду не создаст дубль
        if (!this.drafts.transition(draftId, 'pending', 'executing')) {
            return { ok: false, message: 'Уже обрабатывается или закрыто' };
        }

        const warnings = [];
        let task;
        try {
            const created = await this.identity.withToken(draft.initiator_tg_id, (token) =>
                this.api.createTask(token, { containerId: p.container.id, title: p.title })
            );
            if (!created || created.status === false || !created.task) {
                throw new Error((created && created.error) || 'createTask failed');
            }
            task = created.task;
        } catch (e) {
            this.drafts.transition(draftId, 'executing', 'pending');
            if (e instanceof AgentAuthError) {
                return { ok: false, message: e.message };
            }
            error('Confirm', 'createTask failed:', e && e.message ? e.message : e);
            return { ok: false, message: 'TaigaTask не принял задачу: ' + (e && e.message ? e.message : e) };
        }

        // Дальше задача уже существует — любые сбои только предупреждения.
        const step = async (label, fn) => {
            try {
                const res = await this.identity.withToken(draft.initiator_tg_id, fn);
                if (!res || res.status === false) warnings.push(label + ': ' + ((res && res.error) || 'ошибка'));
                else if (res.task) Object.assign(task, res.task);
            } catch (e) {
                warnings.push(label + ': ' + (e && e.message ? e.message : e));
            }
        };

        if (p.priority === 1 || p.priority === 2) {
            await step('приоритет', (t) => this.api.setTaskPriority(t, { id: task.id, priority: p.priority }));
        }
        if (p.assignee && p.assignee.id != null) {
            await step('исполнитель', (t) => this.api.setTaskAssignee(t, { id: task.id, assigneeId: p.assignee.id }));
        }
        const fields = { id: task.id };
        let description = p.description || '';
        if (draft.kind === 'brief' && p.brief) {
            const head = 'Бриф: ' + formatWhen(p.brief.startsMs)
                + (p.assignee ? '. Участник: ' + p.assignee.name : '') + '.';
            description = description ? head + '\n\n' + description : head;
        }
        if (description) fields.description = description;
        if (p.deadline) fields.deadline = p.deadline;
        if (fields.description || fields.deadline) {
            await step('срок/описание', (t) => this.api.updateTask(t, fields));
        }

        const url = this.api.boardUrl(p.container.id, task.id);
        const code = task.code || '';

        if (draft.kind === 'brief' && p.brief) {
            try {
                this.drafts.db.run(
                    `INSERT INTO reminders (draft_id, task_id, task_code, title, url, starts_ms, remind_before_min,
                                            participant_taiga_id, participant_name, initiator_tg_id, chat_id, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [draft.id, task.id, code, p.title, url, p.brief.startsMs, this.remindBeforeMin,
                        p.assignee ? p.assignee.id : null, p.assignee ? p.assignee.name : null,
                        draft.initiator_tg_id, draft.chat_id, Date.now()]
                );
            } catch (e) {
                warnings.push('напоминание: ' + e.message);
            }
        }

        this.drafts.transition(draftId, 'executing', 'done', {
            taskId: task.id, code, url, warnings,
        });

        const lines = [
            (draft.kind === 'brief' ? '✅ Бриф назначен: ' : '✅ Задача создана: ') + (code ? code + ' — ' : '') + p.title,
            'Проект: ' + p.container.title,
        ];
        if (draft.kind === 'brief' && p.brief) {
            lines.push('Когда: ' + formatWhen(p.brief.startsMs) + ' (напомню за ' + this.remindBeforeMin + ' мин)');
        }
        if (p.assignee) lines.push((draft.kind === 'brief' ? 'Участник: ' : 'Исполнитель: ') + p.assignee.name);
        if (url) lines.push(url);
        if (warnings.length) lines.push('⚠️ Не всё применилось: ' + warnings.join('; '));
        const finalDraft = this.drafts.get(draftId);
        await this._closeCard(finalDraft, lines.join('\n'));

        // Если карточка была в личке — команда в общем чате видит итог (кто поставил, что и кому)
        const srcChat = this.raw.getChat(draft.chat_id);
        if (finalDraft.prompt_chat_id !== draft.chat_id && srcChat && srcChat.type !== 'private') {
            try {
                await this.transport.send(draft.chat_id,
                    lines.join('\n') + '\nПоставил: ' + this.initiatorLabel(draft.initiator_tg_id), {});
            } catch (e) { /* не критично */ }
        }

        // Исполнителю — личное сообщение, если он уже входил в бота
        if (p.assignee && draft.kind === 'task') {
            const link = this.identity.getLinkByTaigaId(p.assignee.id);
            if (link && Number(link.tg_user_id) !== Number(draft.initiator_tg_id)) {
                try {
                    await this.transport.send(this.identity.dmChatId(link.tg_user_id),
                        '📌 Вам назначена задача: ' + (code ? code + ' — ' : '') + p.title
                        + '\nПоставил: ' + this.initiatorLabel(draft.initiator_tg_id) + (url ? '\n' + url : ''));
                } catch (e) { /* человек мог закрыть личку — не критично */ }
            }
        }
        log('Confirm', 'draft', draftId, 'done →', code || task.id);
        return { ok: true, taskId: task.id };
    }

    // ── Уборка ──────────────────────────────────────────────────────────────

    /** Просроченные черновики → «устарело», карточка без кнопок. */
    async expireStale() {
        const expired = this.drafts.expireDue(Date.now());
        for (const d of expired) {
            await this._closeCard(d, '⌛ Черновик устарел и закрыт: ' + (d.payload && d.payload.title || ''));
        }
        return expired.length;
    }
}

module.exports = ConfirmationService;
