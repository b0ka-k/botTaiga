/**
 * Наблюдатель чатов — «уши» агента.
 *
 * Как это работает на пальцах:
 *   1) Telegram-слой сохраняет КАЖДОЕ сообщение чата в память (raw) и вызывает observer.notify(chatId).
 *   2) Observer ждёт «тишину» (AGENT_DEBOUNCE_MS, по умолчанию 20 с): люди обычно пишут пачкой, и смысл
 *      договорённости понятен только по нескольким сообщениям подряд.
 *   3) Когда в чате затихло — триаж (дешёвый вызов LLM): «тут поручение/бриф или это болтовня?»
 *   4) Если поручение — мозг (brain) готовит ЧЕРНОВИК, confirmation показывает карточку постановщику.
 *   5) Если постановщик ещё не вошёл (/login) — запоминаем «намерение» и один раз в час просим войти.
 * Прямые обращения к агенту («бот, чё по проекту X») идут отдельной дорожкой — handleDirect, без ожидания.
 */
const { chunkText, senderName, clip } = require('./agent.utils');
const { log, error } = require('../../../common/libraries/logger');

const HOUR = 60 * 60 * 1000;
const MIN_TEXT = 12;

class ChatObserver {
    /**
     * @param {{config: object, raw: object, drafts: object, identity: object, triage: object,
     *          brain: object, confirmation: object}} deps
     */
    constructor({ config, raw, drafts, identity, triage, brain, confirmation }) {
        this.config = config || {};
        this.raw = raw;
        this.drafts = drafts;
        this.identity = identity;
        this.triage = triage;
        this.brain = brain;
        this.confirmation = confirmation;
        this.transport = null;

        this.debounceMs = Number(this.config.AGENT_DEBOUNCE_MS);
        if (!Number.isFinite(this.debounceMs) || this.debounceMs < 0) this.debounceMs = 20000;
        this.contextMessages = Number(this.config.AGENT_CONTEXT_MESSAGES) || 30;
        this.minConfidence = Number(this.config.AGENT_TRIAGE_MIN_CONFIDENCE) || 0.6;
        this.maxTriagePerHour = Number(this.config.AGENT_MAX_TRIAGE_PER_HOUR) || 40;

        /** chatId → { timer, running, dirty } */
        this.state = new Map();
        /** chatId → [timestamps] — лимит вызовов триажа */
        this.triageLog = new Map();
        /** tgUserId → { at, items: [{role, content}] } — короткая память диалога в личке */
        this.dm = new Map();
        /** tgUserId → [timestamps] — лимит прямых вопросов */
        this.directLog = new Map();
    }

    setTransport(t) { this.transport = t; }

    // ── Дорожка 1: фоновое чтение ───────────────────────────────────────────

    /** Вызывается на каждое новое сообщение человека в группе. */
    notify(chatId) {
        let st = this.state.get(chatId);
        if (!st) {
            st = { timer: null, running: null, dirty: false };
            this.state.set(chatId, st);
        }
        if (st.timer) clearTimeout(st.timer);
        st.timer = setTimeout(() => {
            st.timer = null;
            this._kick(chatId);
        }, this.debounceMs);
        if (st.timer.unref) st.timer.unref();
    }

    _kick(chatId) {
        const st = this.state.get(chatId);
        if (!st) return Promise.resolve();
        if (st.running) {
            st.dirty = true;
            return st.running;
        }
        st.running = (async () => {
            try {
                do {
                    st.dirty = false;
                    await this._process(chatId);
                } while (st.dirty);
            } catch (e) {
                error('Observer', 'process failed chat', chatId, e && e.message ? e.message : e);
            } finally {
                st.running = null;
            }
        })();
        return st.running;
    }

    /** Для тестов и остановки: обработать чат прямо сейчас. */
    async flush(chatId) {
        const st = this.state.get(chatId);
        if (st && st.timer) { clearTimeout(st.timer); st.timer = null; }
        if (!st) this.state.set(chatId, { timer: null, running: null, dirty: false });
        await this._kick(chatId);
    }

    stop() {
        for (const st of this.state.values()) {
            if (st.timer) { clearTimeout(st.timer); st.timer = null; }
        }
    }

    _rateOk(map, key, limit) {
        const now = Date.now();
        const arr = (map.get(key) || []).filter((t) => now - t < HOUR);
        if (arr.length >= limit) { map.set(key, arr); return false; }
        arr.push(now);
        map.set(key, arr);
        return true;
    }

    async _process(chatId) {
        const mark = this.raw.getTriageMark(chatId) || 0;
        const fresh = this.raw.since(chatId, mark, 200);
        if (!fresh.length) return;
        const maxId = fresh[fresh.length - 1].message_id;
        this.raw.setTriageMark(chatId, maxId);   // двигаем отметку сразу: сбой не должен зациклить разбор

        const humans = fresh.filter((m) => !m.from_bot && m.kind !== 'service');
        const textLen = humans.reduce((n, m) => n + String(m.text || '').trim().length, 0);
        if (!humans.length || textLen < MIN_TEXT) return;

        const chat = this.raw.getChat(chatId);
        if (chat && chat.active === 0) return;
        if (!this._rateOk(this.triageLog, chatId, this.maxTriagePerHour)) {
            log('Observer', 'rate limit triage, chat', chatId);
            return;
        }

        const context = this.raw.recent(chatId, this.contextMessages);
        const markFromId = fresh[0].message_id;

        // «Увидел, передал нейронке»: 👀 на последнее новое сообщение пачки
        const reactOn = humans[humans.length - 1].message_id;
        await this._react(chatId, reactOn);
        const decision = await this.triage.decide({
            chatTitle: chat && chat.title,
            messages: context,
            markFromId,
            openDrafts: this.drafts.listOpen(chatId),
            declined: this.drafts.listRecentDeclined(chatId, Date.now() - 24 * HOUR),
        });
        log('Observer', 'triage chat', chatId, decision.action, decision.confidence, decision.reason || '');

        if (decision.action === 'silent' || decision.confidence < this.minConfidence) {
            // болтовня — не оставляем лишний 👀 в переписке
            if (String(this.config.AGENT_REACTION_CLEAR_SILENT).toLowerCase() !== 'false') {
                await this._react(chatId, reactOn, null);
            }
            return;
        }

        // Кто поставил: сообщение из подсказки модели, иначе автор последнего нового сообщения людей.
        let initiatorMsg = decision.initiatorMessageId != null
            ? context.find((m) => m.message_id === decision.initiatorMessageId && !m.from_bot && m.tg_user_id != null)
            : null;
        if (!initiatorMsg) {
            for (let i = humans.length - 1; i >= 0; i--) {
                if (humans[i].tg_user_id != null) { initiatorMsg = humans[i]; break; }
            }
        }
        if (!initiatorMsg) return;

        await this._propose({
            chatId,
            chat,
            initiatorTgId: initiatorMsg.tg_user_id,
            initiatorName: initiatorMsg.sender_name,
            kind: decision.action === 'propose_brief' ? 'brief' : 'task',
            summary: decision.summary,
            sourceMessageId: initiatorMsg.message_id,
            context,
            markFromId,
        });
    }

    async _propose({ chatId, chat, initiatorTgId, initiatorName, kind, summary, sourceMessageId, context, markFromId }) {
        if (!this.identity.isLoggedIn(initiatorTgId)) {
            this.drafts.createIntent({
                chatId, initiatorTgId, kind, summary, sourceMessageId,
            });
            if (this.drafts.shouldNagLogin(initiatorTgId)) {
                const p = this.raw.getPerson(initiatorTgId);
                const who = p && p.username ? '@' + p.username : (initiatorName || 'коллега');
                await this._say(chatId,
                    '👀 Похоже, здесь нужно поставить ' + (kind === 'brief' ? 'бриф' : 'задачу')
                    + (summary ? ': «' + clip(summary, 120) + '»' : '') + '.\n'
                    + who + ', чтобы я мог поставить её от вашего имени, напишите мне в личку /login.');
            }
            return [];
        }

        const asker = { tgUserId: initiatorTgId, name: initiatorName || '', username: (this.raw.getPerson(initiatorTgId) || {}).username };
        const res = await this.brain.run({
            mode: 'proactive',
            chatId,
            chatTitle: chat && chat.title,
            asker,
            contextMessages: context,
            markFromId,
            hint: (kind === 'brief' ? 'бриф: ' : 'задача: ') + (summary || ''),
        });
        if (!res.proposals.length) return [];
        return this.confirmation.createFromProposals({
            chatId,
            initiatorTgId,
            proposals: res.proposals,
            sourceMessageIds: [sourceMessageId],
        });
    }

    /** После /login: возвращаемся к отложенным «надо поставить». */
    async resumeIntents(tgUserId) {
        const intents = this.drafts.listOpenIntents(tgUserId).slice(0, 3);
        let made = 0;
        for (const it of intents) {
            this.drafts.closeIntent(it.id, 'done');
            try {
                const chat = this.raw.getChat(it.chat_id);
                const context = this.raw.recent(it.chat_id, this.contextMessages);
                const p = this.raw.getPerson(tgUserId);
                const drafts = await this._propose({
                    chatId: it.chat_id,
                    chat,
                    initiatorTgId: tgUserId,
                    initiatorName: p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : '',
                    kind: it.kind,
                    summary: it.summary,
                    sourceMessageId: it.source_message_id,
                    context,
                    markFromId: it.source_message_id,
                });
                made += drafts.length;
            } catch (e) {
                error('Observer', 'resume intent failed', e && e.message ? e.message : e);
            }
        }
        return made;
    }

    // ── Дорожка 2: прямое обращение ─────────────────────────────────────────

    _dmHistory(tgUserId) {
        const h = this.dm.get(tgUserId);
        if (!h || Date.now() - h.at > 30 * 60 * 1000) return [];
        return h.items;
    }

    _dmRemember(tgUserId, userText, answer) {
        const items = this._dmHistory(tgUserId).concat([
            { role: 'user', content: userText },
            { role: 'assistant', content: answer },
        ]).slice(-8);
        this.dm.set(tgUserId, { at: Date.now(), items });
    }

    /**
     * Человек обратился к агенту (упомянул/ответил боту/личка).
     * @param {{chatId: number, chatTitle?: string, isPrivate: boolean, from: object, text: string}} p
     */
    async handleDirect({ chatId, chatTitle, isPrivate, from, text, messageId }) {
        if (!this._rateOk(this.directLog, from.id, 30)) {
            await this._say(chatId, 'Слишком много запросов за час, давайте чуть позже.');
            return;
        }
        await this._react(chatId, messageId);
        if (this.transport && this.transport.typing) this.transport.typing(chatId);

        const asker = { tgUserId: from.id, name: senderName(from), username: from.username };
        let res;
        try {
            res = await this.brain.run({
                mode: 'direct',
                text,
                chatId,
                chatTitle,
                isPrivate,
                asker,
                contextMessages: isPrivate ? [] : this.raw.recent(chatId, 12),
                history: isPrivate ? this._dmHistory(from.id) : [],
            });
        } catch (e) {
            error('Observer', 'direct failed:', e && e.message ? e.message : e);
            await this._say(chatId, (e && e.code === 'llm_error' && e.message) || 'Не получилось ответить, попробуйте ещё раз.');
            return;
        }

        let answer = res.text;
        if (!answer && res.proposals.length) answer = 'Подготовил черновик — проверьте и подтвердите кнопкой.';
        if (!answer) answer = 'Не уверен, что понял. Переформулируйте, пожалуйста.';
        await this._say(chatId, answer);
        if (isPrivate) this._dmRemember(from.id, text, answer);

        if (res.proposals.length) {
            const made = await this.confirmation.createFromProposals({
                chatId,
                initiatorTgId: from.id,
                proposals: res.proposals,
                sourceMessageIds: [],
                noteInGroup: false,   // ответ модели уже в чате; добавим одну строку про личку ниже
            });
            if (!isPrivate && made.some((d) => d.prompt_message_id != null && d.prompt_chat_id !== chatId)) {
                await this._say(chatId, '👉 Карточку для подтверждения отправил вам в личку.');
            }
        }
    }

    /**
     * Реакция на сообщение. emoji не задан → берём AGENT_REACTION; null → снять реакцию.
     * Любая ошибка проглатывается: реакция — украшение, а не часть логики.
     */
    async _react(chatId, messageId, emoji) {
        if (messageId == null || !this.transport || !this.transport.react) return;
        const configured = String(this.config.AGENT_REACTION || '').trim();
        if (!configured) return;   // реакции выключены
        const e = emoji === undefined ? configured : emoji;
        try { await this.transport.react(chatId, messageId, e); } catch (_) { /* не критично */ }
    }

    async _say(chatId, text) {
        if (!this.transport) return;
        for (const part of chunkText(text)) {
            await this.transport.send(chatId, part, {});
        }
    }
}

module.exports = ChatObserver;
