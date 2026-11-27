/**
 * Telegram-бот:
 * - #задача → AssistantService (проект ищем через project.matcher; если неясно — спрашиваем в группе)
 * - #бриф → BriefAssistantService + локальный store + TG участнику
 * - /link в личке → привязка TG ↔ Taiga user
 * Этап 2: сессия автора по тегу (custom_title) через BOT_API_SECRET.
 */
const TelegramBot = require('node-telegram-bot-api');
const { log, error } = require('../../common/libraries/logger');
const PendingTaskStore = require('./task.pending.store');
const { pickOption } = require('./project.matcher');

const TASK_TAG_RE = /#задача/i;
const BRIEF_TAG_RE = /#бриф/i;

class TelegramBotService {
    /**
     * @param {object} deps
     * @param {import('./assistant.service')} deps.assistant
     * @param {import('./brief.assistant.service')} [deps.briefAssistant]
     * @param {import('./brief.store')} [deps.briefStore]
     * @param {import('./auth.service')} deps.auth
     * @param {object} deps.config
     */
    constructor({ assistant, briefAssistant, briefStore, auth, config }) {
        this.assistant = assistant;
        this.briefAssistant = briefAssistant || null;
        this.briefStore = briefStore || null;
        this.auth = auth;
        this.config = config || {};
        this.token = config && config.TELEGRAM_BOT_TOKEN
            ? String(config.TELEGRAM_BOT_TOKEN).trim()
            : '';
        this.bot = null;
        this._starting = false;
        // Ожидание выбора проекта: чат + автор
        this.pending = new PendingTaskStore();
    }

    static hasTaskHashtag(text) {
        return TASK_TAG_RE.test(String(text || ''));
    }

    static hasBriefHashtag(text) {
        return BRIEF_TAG_RE.test(String(text || ''));
    }

    isConfigured() {
        return !!this.token;
    }

    getBot() {
        return this.bot;
    }

    async start() {
        if (!this.isConfigured()) {
            log('TelegramBot', 'Token empty — bot disabled.');
            return;
        }
        if (this.bot || this._starting) return;
        this._starting = true;

        try {
            this.bot = new TelegramBot(this.token, { polling: false });
            const me = await this.bot.getMe();

            this.bot.on('polling_error', (err) => {
                const msg = err && err.message ? err.message : String(err);
                error('TelegramBot', 'polling_error:', msg);
                if (/401|Unauthorized/i.test(msg)) {
                    Promise.resolve(this.stop()).catch(() => {});
                }
                if (/409|Conflict/i.test(msg)) {
                    error('TelegramBot', 'Conflict: другой клиент уже polling с этим token.');
                }
            });

            this.bot.on('message', (msg) => {
                this.handleMessage(msg).catch((e) => {
                    error(
                        'TelegramBot',
                        'handleMessage error:',
                        e && e.message ? e.message : e
                    );
                });
            });

            await this.bot.startPolling({ params: { timeout: 30 } });
            log(
                'TelegramBot',
                'Started as @' + (me && me.username ? me.username : '?')
            );
        } catch (e) {
            error('TelegramBot', 'Failed to start:', e && e.message ? e.message : e);
            try { await this.stop(); } catch (_) { /* ignore */ }
            throw e;
        } finally {
            this._starting = false;
        }
    }

    async stop() {
        if (!this.bot) return;
        try {
            await this.bot.stopPolling();
        } catch (_) { /* ignore */ }
        this.bot = null;
    }

    async handleMessage(msg) {
        if (!msg || !this.bot) return;
        const chat = msg.chat || {};
        const chatType = chat.type;
        const text = msg.text || msg.caption || '';

        if (chatType === 'private') {
            await this.handlePrivate(msg);
            return;
        }

        if (chatType !== 'group' && chatType !== 'supergroup') return;

        if (TelegramBotService.hasBriefHashtag(text)) {
            await this.handleGroupBrief(msg);
            return;
        }
        if (TelegramBotService.hasTaskHashtag(text)) {
            // Новая #задача отменяет незавершённое уточнение этого автора
            this.pending.delete(PendingTaskStore.key(chat.id, (msg.from || {}).id));
            await this.handleGroupTask(msg);
            return;
        }

        // Обычное сообщение: если бот ждёт выбор проекта от этого автора — проверим ответ
        const key = PendingTaskStore.key(chat.id, (msg.from || {}).id);
        if (this.pending.get(key)) {
            await this.handlePendingReply(msg);
        }
    }

    async handlePrivate(msg) {
        const chatId = msg.chat.id;
        const from = msg.from || {};
        const raw = String(msg.text || '').trim();
        const text = raw.toLowerCase();
        const mode = this.auth.usesAuthorSession()
            ? 'Этап 2: от имени автора (тег в группе = ФИО в TaigaTask).'
            : 'Этап 1: от пользователя TAIGA_API_TOKEN.';

        if (text === '/start' || text === 'старт') {
            await this.bot.sendMessage(
                chatId,
                'Я бот Taiga Task.\n'
                + 'В группе: #задача — постановка задач; #бриф — назначение брифа.\n'
                + 'Чтобы получать брифы в личку, привяжите учётку:\n'
                + '/link ВашТегИлиФамилия\n'
                + '(тег как в группе / ФИО в TaigaTask)\n'
                + mode
            );
            return;
        }

        if (text.startsWith('/link') || text.startsWith('link ')) {
            await this.handleLinkCommand(msg, raw);
            return;
        }

        await this.bot.sendMessage(
            chatId,
            'Команды: /start , /link <тег или фамилия>\n'
            + 'В группе: #задача или #бриф.'
        );
    }

    /**
     * /link Воронин — проверить пользователя через telegramBotSession / search и сохранить связку.
     */
    async handleLinkCommand(msg, raw) {
        const chatId = msg.chat.id;
        const from = msg.from || {};
        if (!this.briefStore) {
            await this.bot.sendMessage(chatId, '❌ Привязка брифов не настроена.');
            return;
        }

        const arg = String(raw || '')
            .replace(/^\/link(@\w+)?/i, '')
            .replace(/^link\s+/i, '')
            .trim();
        if (!arg) {
            await this.bot.sendMessage(
                chatId,
                'Укажите тег/ФИО как в TaigaTask.\nПример: /link Воронин'
            );
            return;
        }

        let user = null;
        let releaseToken = null;
        let ephemeral = false;

        if (this.auth.usesAuthorSession()) {
            // authorTag = то, что человек написал → session этого user
            let acquired;
            try {
                acquired = await this.auth.acquireToken(arg);
            } catch (e) {
                acquired = { ok: false, error: e && e.message ? e.message : String(e) };
            }
            if (!acquired.ok || !acquired.user) {
                await this.bot.sendMessage(
                    chatId,
                    '❌ Не удалось привязать: ' + (acquired.error || 'пользователь не найден')
                );
                return;
            }
            user = acquired.user;
            releaseToken = acquired.token;
            ephemeral = !!acquired.ephemeral;
        } else {
            const token = this.auth.getFallbackToken();
            if (!token) {
                await this.bot.sendMessage(chatId, '❌ Нет TAIGA_API_TOKEN для поиска пользователя.');
                return;
            }
            // briefAssistant.api или через assistant — используем тот же клиент из briefAssistant
            const api = this.briefAssistant && this.briefAssistant.api;
            if (!api) {
                await this.bot.sendMessage(chatId, '❌ API-клиент недоступен.');
                return;
            }
            let search;
            try {
                search = await api.globalSearch(token, arg, 8);
            } catch (e) {
                await this.bot.sendMessage(
                    chatId,
                    '❌ Поиск не удался: ' + (e && e.message ? e.message : String(e))
                );
                return;
            }
            const users = (search && search.users) || [];
            if (!users.length) {
                await this.bot.sendMessage(chatId, '❌ Пользователь «' + arg + '» не найден.');
                return;
            }
            if (users.length > 1) {
                const list = users.slice(0, 5).map((u) =>
                    '- ' + (u.name || u.login) + ' (id ' + u.id + ')'
                ).join('\n');
                await this.bot.sendMessage(
                    chatId,
                    'Несколько совпадений, уточните запрос:\n' + list
                );
                return;
            }
            user = users[0];
        }

        this.briefStore.linkTelegramUser(from.id, {
            taigaUserId: user.id,
            login: user.login,
            name: user.name,
            chatId,
        });

        if (releaseToken) {
            await this.auth.releaseToken(releaseToken, ephemeral);
        }

        await this.bot.sendMessage(
            chatId,
            '✅ Привязка сохранена: '
            + (user.name || user.login || ('id=' + user.id))
            + '\nТеперь сюда будут приходить уведомления о брифах.'
        );
    }

    async resolveAuthorTag(chatId, from) {
        if (!from || from.id == null) return '';
        try {
            const member = await this.bot.getChatMember(chatId, from.id);
            if (member && member.custom_title) {
                return String(member.custom_title).trim();
            }
        } catch (_) { /* ignore */ }
        return '';
    }

    async resolveAuthorHint(chatId, from) {
        const tag = await this.resolveAuthorTag(chatId, from);
        if (tag) return tag;
        if (!from) return '';
        const parts = [from.first_name, from.last_name].filter(Boolean);
        if (parts.length) return parts.join(' ');
        if (from.username) return '@' + from.username;
        return '';
    }

    formatBriefWhen(startsAt) {
        try {
            const d = new Date(startsAt);
            if (Number.isNaN(d.getTime())) return String(startsAt);
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const hh = String(d.getHours()).padStart(2, '0');
            const mi = String(d.getMinutes()).padStart(2, '0');
            return dd + '.' + mm + ' ' + hh + ':' + mi;
        } catch (_) {
            return String(startsAt);
        }
    }

    async notifyParticipantBriefCreated(meeting) {
        if (!this.briefStore || !this.bot || !meeting) return { sent: false, reason: 'no_store' };
        const link = this.briefStore.getLinkByTaigaUserId(meeting.participantUserId);
        if (!link || !link.chatId) {
            return { sent: false, reason: 'no_link' };
        }
        const when = this.formatBriefWhen(meeting.startsAt);
        const text = [
            '📅 Вам назначен бриф',
            'Тема: ' + (meeting.title || '—'),
            'Время: ' + when,
            meeting.organizerName ? ('Организатор: ' + meeting.organizerName) : null,
            '',
            'За 10 минут до начала придёт напоминание.',
        ].filter((x) => x !== null).join('\n');

        try {
            await this.bot.sendMessage(link.chatId, text);
            this.briefStore.markNotified(meeting.id);
            return { sent: true };
        } catch (e) {
            error('TelegramBot', 'brief notify failed:', e && e.message ? e.message : e);
            return { sent: false, reason: e && e.message ? e.message : 'send_failed' };
        }
    }

    async handleGroupBrief(msg) {
        const chatId = msg.chat.id;
        const messageId = msg.message_id;
        const from = msg.from || {};
        const text = msg.text || msg.caption || '';

        if (!this.briefAssistant || !this.briefStore) {
            await this.bot.sendMessage(
                chatId,
                '❌ Брифы не настроены на этом боте.',
                { reply_to_message_id: messageId }
            );
            return;
        }

        const authorTag = await this.resolveAuthorTag(chatId, from);
        const authorHint = authorTag || (await this.resolveAuthorHint(chatId, from));

        let acquired;
        try {
            acquired = await this.auth.acquireToken(authorTag);
        } catch (e) {
            acquired = { ok: false, error: e && e.message ? e.message : String(e) };
        }

        if (!acquired.ok) {
            await this.bot.sendMessage(
                chatId,
                '❌ ' + (acquired.error || 'нет token'),
                { reply_to_message_id: messageId }
            );
            return;
        }

        let result;
        try {
            result = await this.briefAssistant.handleBriefMessage({
                message: text,
                token: acquired.token,
                authorHint,
                organizerUserId: acquired.user && acquired.user.id,
                organizerName: (acquired.user && (acquired.user.name || acquired.user.login))
                    || authorHint,
                sourceChatId: chatId,
                sourceMessageId: messageId,
            });
        } catch (e) {
            result = {
                ok: false,
                reply: '❌ Ошибка: ' + (e && e.message ? e.message : String(e)),
                actions: [],
            };
        } finally {
            await this.auth.releaseToken(acquired.token, acquired.ephemeral);
        }

        let tgNote = '';
        if (result.ok && result.actions) {
            const created = result.actions.find((a) => a.type === 'brief_created');
            if (created && created.meeting) {
                // полный объект из store (с id)
                const full = this.briefStore.data.meetings.find(
                    (m) => Number(m.id) === Number(created.meeting.id)
                ) || created.meeting;
                const n = await this.notifyParticipantBriefCreated(full);
                if (n.sent) {
                    tgNote = '\n\n✉️ Участнику отправлено в Telegram.';
                } else if (n.reason === 'no_link') {
                    tgNote = '\n\n⚠️ Участник ещё не привязал TG (/link в личке с ботом) — в личку не отправил.';
                } else {
                    tgNote = '\n\n⚠️ Не удалось написать участнику в TG.';
                }
                tgNote += '\n(Колокольчик на сайте — после доработки API TaigaTask.)';
            }
        }

        const prefix = result.ok ? '✅ ' : '';
        const body = (prefix + (result.reply || '') + tgNote).trim();

        await this.bot.sendMessage(chatId, body.slice(0, 3900), {
            reply_to_message_id: messageId,
            disable_web_page_preview: true,
        });
    }

    async handleGroupTask(msg) {
        const chatId = msg.chat.id;
        const messageId = msg.message_id;
        const from = msg.from || {};
        const text = msg.text || msg.caption || '';

        await this.executeTask({ chatId, messageId, from, text, forcedProject: null });
    }

    /**
     * Полный цикл #задача: token автора → AssistantService → ответ или вопрос о проекте.
     * @param {{chatId: number, messageId: number, from: object, text: string, forcedProject?: object|null}} p
     */
    async executeTask({ chatId, messageId, from, text, forcedProject }) {
        const authorTag = await this.resolveAuthorTag(chatId, from);
        const authorHint = authorTag || (await this.resolveAuthorHint(chatId, from));

        let acquired;
        try {
            acquired = await this.auth.acquireToken(authorTag);
        } catch (e) {
            acquired = { ok: false, error: e && e.message ? e.message : String(e) };
        }

        if (!acquired.ok) {
            await this.bot.sendMessage(
                chatId,
                '❌ ' + (acquired.error || 'нет token'),
                { reply_to_message_id: messageId }
            );
            return;
        }

        const authorUserId = acquired.user && acquired.user.id != null ? acquired.user.id : null;

        let result;
        try {
            result = await this.assistant.handleTaskMessage({
                message: text,
                token: acquired.token,
                authorHint,
                authorUserId,
                forcedProject: forcedProject || null,
            });
        } catch (e) {
            result = {
                ok: false,
                reply: '❌ Ошибка: ' + (e && e.message ? e.message : String(e)),
                actions: [],
            };
        } finally {
            await this.auth.releaseToken(acquired.token, acquired.ephemeral);
        }

        if (result.clarify) {
            await this.askProjectChoice({
                chatId,
                messageId,
                from,
                text,
                authorHint,
                authorUserId,
                clarify: result.clarify,
            });
            return;
        }

        const prefix = result.ok ? '✅ ' : '';
        const body = (prefix + (result.reply || '')).trim();

        let extra = '';
        if (result.ok && result.actions && result.actions.length) {
            const created = result.actions.find((a) => a.type === 'task_created');
            if (created && created.boardUrl && body.indexOf(created.boardUrl) === -1) {
                extra = '\n' + created.boardUrl;
            } else if (created && created.boardPath && body.indexOf(created.boardPath) === -1) {
                extra = '\n' + created.boardPath;
            }
        }

        await this.bot.sendMessage(chatId, (body + extra).slice(0, 3900), {
            reply_to_message_id: messageId,
            disable_web_page_preview: true,
        });
    }

    /**
     * Бот не смог однозначно выбрать проект: показываем варианты и запоминаем задачу.
     */
    async askProjectChoice({ chatId, messageId, from, text, authorHint, authorUserId, clarify }) {
        const options = clarify.options || [];
        const key = PendingTaskStore.key(chatId, (from || {}).id);

        if (!options.length) {
            await this.bot.sendMessage(
                chatId,
                '❌ В TaigaTask не нашёл проектов, которые вы видите. Задача не создана.',
                { reply_to_message_id: messageId }
            );
            return;
        }

        const lines = options.map((o, i) =>
            (i + 1) + ') ' + (o.title || '—') + (o.code ? ' (' + o.code + ')' : '')
        );
        const head = clarify.reason === 'many'
            ? 'Подходит несколько проектов. В каком создать задачу?'
            : 'Не понял, в каком проекте создать задачу. Ваши проекты:';

        const prompt = await this.bot.sendMessage(
            chatId,
            head + '\n' + lines.join('\n') + '\n\nОтветьте номером (например, 1) или названием проекта. '
            + 'Задача ждёт ответа 10 минут.',
            { reply_to_message_id: messageId, disable_web_page_preview: true }
        );

        this.pending.set(key, {
            chatId,
            userId: (from || {}).id,
            originalText: text,
            authorHint,
            authorUserId,
            options,
            promptMessageId: prompt && prompt.message_id != null ? prompt.message_id : null,
        });
    }

    /**
     * Ответ автора на вопрос о проекте: номер или название → повторный запуск #задача с выбранным проектом.
     */
    async handlePendingReply(msg) {
        const chatId = msg.chat.id;
        const from = msg.from || {};
        const text = String(msg.text || '').trim();
        const key = PendingTaskStore.key(chatId, from.id);
        const pending = this.pending.get(key);
        if (!pending) return;

        const repliesToPrompt = !!(msg.reply_to_message
            && msg.reply_to_message.message_id === pending.promptMessageId);
        const looksLikeChoice = /^\d{1,2}$/.test(text);
        // Обычный разговор в чате не трогаем
        if (!repliesToPrompt && !looksLikeChoice) return;

        const option = pickOption(text, pending.options);
        if (!option) {
            await this.bot.sendMessage(
                chatId,
                'Не понял выбор. Ответьте номером из списка или точным названием проекта.',
                { reply_to_message_id: msg.message_id }
            );
            return;
        }

        this.pending.delete(key);
        await this.executeTask({
            chatId,
            messageId: msg.message_id,
            from,
            text: pending.originalText,
            forcedProject: option,
        });
    }
}

module.exports = TelegramBotService;
