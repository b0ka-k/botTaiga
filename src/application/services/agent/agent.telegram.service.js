/**
 * Telegram-слой агента: получает всё, что происходит в чатах, и раздаёт по дорожкам.
 *
 *   Telegram (long polling)
 *        │
 *        ├─ сообщение в группе ──► raw.ingest (запомнили ВСЁ)
 *        │                         ├─ обращение к агенту (@бот / ответ боту / «бот, …») ► observer.handleDirect
 *        │                         ├─ ответ на карточку черновика ► confirmation.handleReply
 *        │                         └─ обычная реплика ► observer.notify (ждём тишину → триаж)
 *        ├─ сообщение в личке ──► команды (/login …) или вопрос агенту (в raw НЕ пишется)
 *        ├─ нажатие кнопки ─────► confirmation.handleCallback
 *        ├─ правка сообщения ───► raw.applyEdit
 *        └─ бота добавили/убрали ► chats.active
 * Чтобы агент видел все сообщения группы, бот должен быть админом чата (или выключен Privacy Mode в BotFather).
 */
const TelegramBot = require('node-telegram-bot-api');
const { senderName, clip } = require('./agent.utils');
const { log, error } = require('../../../common/libraries/logger');

const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'my_chat_member'];

const HELP_TEXT = [
    'Я — ИИ-агент команды: читаю рабочие чаты, помню переписку и умею работать с TaigaTask.',
    '',
    'В чате:',
    '• Если вы договорились о задаче или брифе — я сам предложу черновик, а вы подтвердите кнопкой ✅.',
    '• Спросите меня: «@бот, чё там по проекту X» — отвечу по задачам и по переписке.',
    '• Можно попросить: «@бот, поставь задачу Иванову на пятницу».',
    '',
    'Карточка черновика приходит вам в личку: кнопки «✅ Создать», «❌ Отмена», «✏️ Изменить» (название, срок, исполнитель, проект…).',
    'Когда я передал ваше сообщение нейронке на разбор — ставлю на него реакцию 👀.',
    '',
    'Команды (в личке):',
    '/login — войти в TaigaTask (чтобы я ставил задачи от вашего имени)',
    '/logout — выйти',
    '/whoami — кто я для TaigaTask',
    '/help — эта справка',
].join('\n');

function parseCommand(text) {
    const m = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
    if (!m) return null;
    return { name: m[1].toLowerCase(), target: m[2] ? m[2].toLowerCase() : null, args: (m[3] || '').trim() };
}

class AgentTelegramService {
    /**
     * @param {{config: object, raw: object, identity: object, observer: object, confirmation: object}} deps
     */
    constructor({ config, raw, identity, observer, confirmation }) {
        this.config = config || {};
        this.raw = raw;
        this.identity = identity;
        this.observer = observer;
        this.confirmation = confirmation;
        this.token = String(this.config.TELEGRAM_BOT_TOKEN || '').trim();
        this.bot = null;
        this.me = null;
        this.callWords = String(this.config.AGENT_CALL_WORDS || '')
            .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        /** tgUserId → { step: 'login'|'password', login?, at } */
        this.loginFlow = new Map();
        /** защита от повторной обработки (на случай дублей апдейтов) */
        this._seen = new Set();
    }

    getBot() { return this.bot; }

    // ── Транспорт для confirmation/observer ─────────────────────────────────

    /** Отправка + запоминание собственных ответов бота в raw (чтобы агент видел всю беседу). */
    async send(chatId, text, opts) {
        if (!this.bot) throw new Error('бот не запущен');
        const o = {};
        for (const [k, v] of Object.entries(opts || {})) if (v !== undefined) o[k] = v;
        const sent = await this.bot.sendMessage(chatId, text, o);
        try {
            if (sent && sent.chat && (sent.chat.type === 'group' || sent.chat.type === 'supergroup')) {
                this.raw.ingest({
                    chatId: sent.chat.id,
                    chatType: sent.chat.type,
                    chatTitle: sent.chat.title,
                    messageId: sent.message_id,
                    userId: this.me ? this.me.id : null,
                    username: this.me ? this.me.username : null,
                    senderName: 'Бот',
                    isBot: true,
                    fromBot: true,
                    text: String(text),
                    ts: (sent.date || Math.floor(Date.now() / 1000)) * 1000,
                });
            }
        } catch (e) {
            error('AgentTg', 'ingest own message failed:', e && e.message ? e.message : e);
        }
        return sent;
    }

    async edit(chatId, messageId, text, opts) {
        if (!this.bot) return null;
        try {
            return await this.bot.editMessageText(text, Object.assign({ chat_id: chatId, message_id: messageId }, opts || {}));
        } catch (e) {
            const m = e && e.message ? e.message : String(e);
            if (/message is not modified/i.test(m)) return null;
            throw e;
        }
    }

    typing(chatId) {
        if (this.bot) this.bot.sendChatAction(chatId, 'typing').catch(() => {});
    }

    /** Username бота (для ссылки «открыть личку»). */
    botUsername() { return this.me && this.me.username ? this.me.username : null; }

    /**
     * Реакция на сообщение («глазки»: «увидел, передал нейронке»). emoji пустой/null — снять реакцию.
     * Telegram разрешает только свой список эмодзи (👀 в нём есть).
     */
    async react(chatId, messageId, emoji) {
        if (!this.bot || messageId == null) return;
        try {
            await this.bot.setMessageReaction(chatId, messageId, {
                reaction: emoji ? [{ type: 'emoji', emoji }] : [],
            });
        } catch (e) {
            const m = e && e.message ? e.message : String(e);
            // «сообщение удалено», «нет прав», «эмодзи не разрешён» — не повод шуметь в логе каждый раз
            if (!this._reactWarned) {
                this._reactWarned = true;
                error('AgentTg', 'setMessageReaction failed (дальнейшие такие ошибки скрываю):', m);
            }
        }
    }

    // ── Запуск / остановка ──────────────────────────────────────────────────

    isConfigured() { return !!this.token; }

    async start() {
        if (!this.isConfigured()) {
            log('AgentTg', 'TELEGRAM_BOT_TOKEN пуст — бот выключен.');
            return;
        }
        if (this.bot) return;

        this.bot = new TelegramBot(this.token, { polling: false });
        try {
            this.me = await this.bot.getMe();
            this.bot.on('polling_error', (err) => {
                const msg = err && err.message ? err.message : String(err);
                error('AgentTg', 'polling_error:', msg);
                if (/409|Conflict/i.test(msg)) {
                    error('AgentTg', 'Конфликт: тот же token уже опрашивает другой процесс. Остановите дубль.');
                }
            });
            this.bot.on('message', (msg) => this._safe(() => this.onMessage(msg)));
            this.bot.on('edited_message', (msg) => this._safe(() => this.onEdited(msg)));
            this.bot.on('callback_query', (q) => this._safe(() => this.onCallback(q)));
            this.bot.on('my_chat_member', (u) => this._safe(() => this.onMyChatMember(u)));

            await this.bot.startPolling({ params: { timeout: 30, allowed_updates: ALLOWED_UPDATES } });
            log('AgentTg', 'Started as @' + this.me.username
                + ' | can_read_all_group_messages=' + this.me.can_read_all_group_messages
                + (this.me.can_read_all_group_messages ? '' : ' (в группах без прав админа бот увидит только команды/упоминания!)'));
        } catch (e) {
            error('AgentTg', 'Failed to start:', e && e.message ? e.message : e);
            await this.stop();
            throw e;
        }
    }

    async stop() {
        if (!this.bot) return;
        try { await this.bot.stopPolling(); } catch (_) { /* ignore */ }
        this.bot = null;
    }

    async _safe(fn) {
        try { await fn(); } catch (e) {
            error('AgentTg', 'handler error:', e && e.stack ? e.stack : e);
        }
    }

    // ── Разбор сообщения в запись для raw ───────────────────────────────────

    /** @returns {object|null} null — сообщение запоминать не нужно (служебное/стикер) */
    buildRecord(msg) {
        if (!msg || !msg.chat || msg.message_id == null) return null;
        let text = msg.text || msg.caption || '';
        let kind = 'text';
        if (!text) {
            if (msg.photo) { text = '[фото]'; kind = 'media'; }
            else if (msg.voice) { text = '[голосовое сообщение]'; kind = 'media'; }
            else if (msg.video_note) { text = '[видеосообщение]'; kind = 'media'; }
            else if (msg.video) { text = '[видео]'; kind = 'media'; }
            else if (msg.audio) { text = '[аудио' + (msg.audio.title ? ': ' + msg.audio.title : '') + ']'; kind = 'media'; }
            else if (msg.document) { text = '[файл: ' + (msg.document.file_name || 'без имени') + ']'; kind = 'media'; }
            else if (msg.poll) { text = '[опрос: ' + msg.poll.question + ']'; kind = 'media'; }
            else if (msg.location) { text = '[геолокация]'; kind = 'media'; }
            else if (msg.contact) { text = '[контакт: ' + (msg.contact.first_name || '') + ']'; kind = 'media'; }
            else return null;   // стикеры, join/leave и прочая служебка
        } else if (msg.photo || msg.document || msg.video) {
            text = text + ' [с вложением]';
        }

        const fwd = msg.forward_from
            ? senderName(msg.forward_from)
            : (msg.forward_sender_name || (msg.forward_from_chat && msg.forward_from_chat.title) || null);
        if (fwd) text = '(переслано от ' + fwd + ') ' + text;

        const from = msg.from || {};
        return {
            chatId: msg.chat.id,
            chatType: msg.chat.type,
            chatTitle: msg.chat.title || null,
            messageId: msg.message_id,
            userId: from.id != null ? from.id : null,
            username: from.username || null,
            senderName: senderName(from) || (msg.sender_chat && msg.sender_chat.title) || '',
            firstName: from.first_name || null,
            lastName: from.last_name || null,
            isBot: !!from.is_bot,
            replyTo: msg.reply_to_message ? msg.reply_to_message.message_id : null,
            text,
            kind,
            ts: (msg.date || Math.floor(Date.now() / 1000)) * 1000,
            fromBot: !!from.is_bot,
        };
    }

    // ── Определение «обратились к агенту» ───────────────────────────────────

    /** @returns {{direct: boolean, text: string}} text — без @упоминания и позывного */
    detectAddress(msg) {
        let text = String(msg.text || msg.caption || '').trim();
        const un = this.me && this.me.username ? this.me.username.toLowerCase() : '';
        let direct = false;

        if (un) {
            const re = new RegExp('@' + un + '\\b', 'ig');
            if (re.test(text)) {
                direct = true;
                text = text.replace(new RegExp('@' + un + '\\b[\\s,:]*', 'ig'), ' ').replace(/\s+/g, ' ').trim();
            }
        }
        if (!direct && msg.reply_to_message && msg.reply_to_message.from
            && this.me && msg.reply_to_message.from.id === this.me.id) {
            direct = true;
        }
        if (!direct) {
            const low = text.toLowerCase();
            for (const w of this.callWords) {
                if (low === w || new RegExp('^' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s,:!\\-—]').test(low)) {
                    direct = true;
                    text = text.slice(w.length).replace(/^[\s,:!\-—]+/, '').trim();
                    break;
                }
            }
        }
        return { direct, text };
    }

    // ── Обработчики ─────────────────────────────────────────────────────────

    async onMessage(msg) {
        if (!msg || !msg.chat) return;
        const key = msg.chat.id + ':' + msg.message_id;
        if (this._seen.has(key)) return;
        this._seen.add(key);
        if (this._seen.size > 2000) this._seen = new Set(Array.from(this._seen).slice(-500));

        if (msg.chat.type === 'private') return this.onPrivate(msg);
        if (msg.chat.type === 'group' || msg.chat.type === 'supergroup') return this.onGroup(msg);
    }

    async onGroup(msg) {
        const from = msg.from || {};
        const text = String(msg.text || msg.caption || '');

        // команды: обрабатываем, но в память не пишем
        const cmd = parseCommand(text);
        if (cmd && (!cmd.target || (this.me && cmd.target === this.me.username.toLowerCase()))) {
            return this.onGroupCommand(msg, cmd);
        }

        const rec = this.buildRecord(msg);
        if (rec) this.raw.ingest(rec);
        if (from.is_bot || !rec) return;

        // ответ на карточку черновика: «да», «срок до пятницы», «отмена»
        if (msg.reply_to_message && msg.reply_to_message.from && this.me
            && msg.reply_to_message.from.id === this.me.id && text) {
            const handled = await this.confirmation.handleReply({
                chatId: msg.chat.id,
                replyToMessageId: msg.reply_to_message.message_id,
                from,
                text,
                messageId: msg.message_id,
            });
            if (handled) return;
        }

        const addr = this.detectAddress(msg);
        if (addr.direct && addr.text) {
            return this.observer.handleDirect({
                chatId: msg.chat.id,
                chatTitle: msg.chat.title,
                isPrivate: false,
                from,
                text: addr.text,
                messageId: msg.message_id,
            });
        }
        if (addr.direct && !addr.text) {
            return this.send(msg.chat.id, 'Слушаю. Спросите про проект или попросите поставить задачу.', {
                reply_to_message_id: msg.message_id,
            });
        }

        if (rec.kind === 'text' || rec.text.length >= 12) this.observer.notify(msg.chat.id);
    }

    async onGroupCommand(msg, cmd) {
        const chatId = msg.chat.id;
        switch (cmd.name) {
            case 'start':
            case 'help':
                return this.send(chatId, HELP_TEXT);
            case 'login':
                // пароль в группе писать нельзя — подсказываем личку и стираем сообщение с паролем, если он там есть
                if (cmd.args) {
                    try { await this.bot.deleteMessage(chatId, msg.message_id); } catch (_) { /* нет прав */ }
                    return this.send(chatId, '⚠️ Не пишите пароль в общем чате! Если вы его отправили — смените пароль. Для входа напишите мне в личку: /login');
                }
                return this.send(chatId, 'Для входа напишите мне в личку: @' + this.me.username + ' → /login');
            case 'whoami':
                return this.send(chatId, this._whoami(msg.from));
            default:
                return null;
        }
    }

    _whoami(from) {
        const link = this.identity.getLink(from.id);
        if (!link) return 'Я вас не знаю в TaigaTask. Напишите мне в личку /login.';
        return 'Вы вошли как ' + (link.name || link.login) + ' (логин ' + link.login + ')'
            + (link.token_ok ? '.' : ', но сессия истекла — нужен /login.');
    }

    async onPrivate(msg) {
        const from = msg.from || {};
        const chatId = msg.chat.id;
        const text = String(msg.text || '').trim();
        if (!text) return;

        const cmd = parseCommand(text);
        if (cmd) return this.onPrivateCommand(msg, cmd);

        // пошаговый вход
        const flow = this.loginFlow.get(from.id);
        if (flow) return this.onLoginStep(msg, flow);

        // человек нажал «✏️ Изменить → поле» и теперь пишет новое значение
        if (typeof this.confirmation.handleEditInput === 'function') {
            const edited = await this.confirmation.handleEditInput({ chatId, from, text, messageId: msg.message_id });
            if (edited) return;
        }

        // ответ реплаем на карточку черновика
        if (msg.reply_to_message && msg.reply_to_message.from && this.me
            && msg.reply_to_message.from.id === this.me.id) {
            const handled = await this.confirmation.handleReply({
                chatId,
                replyToMessageId: msg.reply_to_message.message_id,
                from,
                text,
                messageId: msg.message_id,
            });
            if (handled) return;
        } else if (typeof this.confirmation.soleOpenFor === 'function') {
            // в личке у человека одна ожидающая карточка: «да», «срок до среды», «Ковальчук» — это про неё
            const d = this.confirmation.soleOpenFor(from.id, chatId);
            if (d) {
                const handled = await this.confirmation.handleReply({
                    chatId, from, text, draft: d, messageId: msg.message_id,
                });
                if (handled) return;
            }
        }

        return this.observer.handleDirect({ chatId, isPrivate: true, from, text, messageId: msg.message_id });
    }

    async onPrivateCommand(msg, cmd) {
        const from = msg.from || {};
        const chatId = msg.chat.id;
        switch (cmd.name) {
            case 'start':
            case 'help': {
                await this.send(chatId, HELP_TEXT);
                // человек только что открыл диалог — досылаем карточки, которые не смогли доставить раньше
                if (cmd.name === 'start' && typeof this.confirmation.deliverUndelivered === 'function') {
                    await this.confirmation.deliverUndelivered(from.id);
                }
                return null;
            }
            case 'cancel':
                this.loginFlow.delete(from.id);
                if (typeof this.confirmation.clearEdit === 'function') this.confirmation.clearEdit(from.id);
                return this.send(chatId, 'Ок, отменил.');
            case 'whoami':
                return this.send(chatId, this._whoami(from));
            case 'logout': {
                const ok = await this.identity.logout(from.id);
                return this.send(chatId, ok ? 'Вышли. Задачи от вашего имени я больше ставить не буду.' : 'Вы и не были вошли.');
            }
            case 'login': {
                const parts = cmd.args.split(/\s+/).filter(Boolean);
                if (parts.length >= 2) {
                    // одной строкой: /login логин пароль — сообщение с паролем сразу удаляем
                    await this._deleteQuiet(chatId, msg.message_id);
                    return this.finishLogin(msg, parts[0], parts.slice(1).join(' '));
                }
                this.loginFlow.set(from.id, { step: 'login', at: Date.now() });
                return this.send(chatId,
                    'Вход в TaigaTask. Введите ваш логин (так же, как на сайте).\nПароль после ввода я сразу удалю из чата и нигде не сохраню — останется только ключ сессии.\nОтмена: /cancel');
            }
            default:
                return null;
        }
    }

    async onLoginStep(msg, flow) {
        const from = msg.from;
        const chatId = msg.chat.id;
        const text = String(msg.text || '').trim();
        if (Date.now() - flow.at > 10 * 60 * 1000) {
            this.loginFlow.delete(from.id);
            return this.send(chatId, 'Вход устарел. Начните заново: /login');
        }
        if (flow.step === 'login') {
            flow.login = text;
            flow.step = 'password';
            flow.at = Date.now();
            return this.send(chatId, 'Теперь пароль. Я удалю сообщение с ним сразу после входа.');
        }
        this.loginFlow.delete(from.id);
        await this._deleteQuiet(chatId, msg.message_id);
        return this.finishLogin(msg, flow.login, text);
    }

    async _deleteQuiet(chatId, messageId) {
        try { await this.bot.deleteMessage(chatId, messageId); return true; } catch (_) { return false; }
    }

    async finishLogin(msg, login, password) {
        const from = msg.from;
        const chatId = msg.chat.id;
        const r = await this.identity.login({ tgUserId: from.id, privateChatId: chatId, login, password });
        if (!r.ok) {
            return this.send(chatId, '❌ ' + clip(r.error, 200) + '\nПопробуйте ещё раз: /login');
        }
        // запомним имя/username человека для карточек, даже если он ни разу не писал в группе
        try {
            this.raw.db.run(
                `INSERT INTO people (tg_user_id, username, first_name, last_name, is_bot, updated_at)
                 VALUES (?, ?, ?, ?, 0, ?)
                 ON CONFLICT(tg_user_id) DO UPDATE SET username = COALESCE(excluded.username, people.username),
                     first_name = COALESCE(excluded.first_name, people.first_name),
                     last_name = COALESCE(excluded.last_name, people.last_name), updated_at = excluded.updated_at`,
                [from.id, from.username || null, from.first_name || null, from.last_name || null, Date.now()]
            );
        } catch (_) { /* не критично */ }

        await this.send(chatId, '✅ Готово, вы вошли как ' + (r.link.name || r.link.login)
            + '. Теперь я смогу ставить задачи от вашего имени (после подтверждения).');
        const resumed = await this.observer.resumeIntents(from.id);
        if (resumed) await this.send(chatId, 'Подготовил ' + resumed + ' черновик(ов) по прошлым договорённостям — карточки с кнопками в этом диалоге.');
        return null;
    }

    async onEdited(msg) {
        if (!msg || !msg.chat || msg.chat.type === 'private') return;
        const text = msg.text || msg.caption;
        if (!text) return;
        this.raw.applyEdit({
            chatId: msg.chat.id,
            messageId: msg.message_id,
            text,
            editedTs: (msg.edit_date || Math.floor(Date.now() / 1000)) * 1000,
        });
    }

    async onCallback(q) {
        if (!q || !q.data) return;
        let toast = '';
        try {
            if (/^d:/.test(q.data)) {
                const r = await this.confirmation.handleCallback({ data: q.data, from: q.from });
                toast = r.toast || '';
            }
        } finally {
            try { await this.bot.answerCallbackQuery(q.id, toast ? { text: clip(toast, 190) } : {}); } catch (_) { /* уже отвечено */ }
        }
    }

    async onMyChatMember(u) {
        if (!u || !u.chat || u.chat.type === 'private') return;
        const status = u.new_chat_member && u.new_chat_member.status;
        const meta = { type: u.chat.type, title: u.chat.title };
        if (status === 'left' || status === 'kicked') {
            this.raw.setChatActive(u.chat.id, false, meta);
            log('AgentTg', 'removed from chat', u.chat.id, u.chat.title);
            return;
        }
        if (status === 'member' || status === 'administrator') {
            this.raw.setChatActive(u.chat.id, true, meta);
            log('AgentTg', 'added to chat', u.chat.id, u.chat.title, status);
            const old = u.old_chat_member && u.old_chat_member.status;
            if (old === 'left' || old === 'kicked' || !old) {
                const warn = status === 'administrator' ? ''
                    : '\n⚠️ Сейчас я не админ, поэтому вижу не все сообщения. Сделайте меня админом чата.';
                await this.send(u.chat.id,
                    'Привет! Я ИИ-агент команды. Читаю этот чат, помню переписку и по договорённостям предлагаю поставить задачи в TaigaTask — только после вашего подтверждения. Справка: /help' + warn);
            }
        }
    }
}

module.exports = AgentTelegramService;
module.exports.parseCommand = parseCommand;
module.exports.HELP_TEXT = HELP_TEXT;
