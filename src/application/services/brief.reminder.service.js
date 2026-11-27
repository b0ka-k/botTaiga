/**
 * Раз в минуту: брифы за ≤10 минут до старта → сообщение в TG участнику.
 */
const { log, error } = require('../../common/libraries/logger');

class BriefReminderService {
    /**
     * @param {object} deps
     * @param {import('./brief.store')} deps.store
     * @param {() => (import('node-telegram-bot-api')|null)} deps.getBot
     * @param {number} [deps.intervalMs]
     */
    constructor({ store, getBot, intervalMs }) {
        this.store = store;
        this.getBot = getBot;
        this.intervalMs = intervalMs != null ? intervalMs : 60 * 1000;
        this._timer = null;
        this._running = false;
    }

    start() {
        if (this._timer) return;
        log('BriefReminder', 'started, every', this.intervalMs, 'ms');
        this._timer = setInterval(() => {
            this.tick().catch((e) => {
                error('BriefReminder', 'tick error:', e && e.message ? e.message : e);
            });
        }, this.intervalMs);
        if (this._timer.unref) this._timer.unref();
        // первый прогон чуть позже старта
        setTimeout(() => {
            this.tick().catch(() => {});
        }, 5000);
    }

    stop() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    formatWhen(startsAt) {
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

    async tick() {
        if (this._running) return;
        this._running = true;
        try {
            const bot = typeof this.getBot === 'function' ? this.getBot() : null;
            if (!bot) return;

            const due = this.store.listDueReminders(new Date());
            for (const meeting of due) {
                const link = this.store.getLinkByTaigaUserId(meeting.participantUserId);
                if (!link || !link.chatId) {
                    log(
                        'BriefReminder',
                        'skip meeting',
                        meeting.id,
                        '— нет TG-привязки participant',
                        meeting.participantUserId
                    );
                    this.store.markReminded(meeting.id);
                    continue;
                }

                const when = this.formatWhen(meeting.startsAt);
                const text = [
                    '⏰ Напоминание: бриф через ~10 минут',
                    'Тема: ' + (meeting.title || '—'),
                    'Время: ' + when,
                    meeting.organizerName ? ('Организатор: ' + meeting.organizerName) : null,
                ].filter(Boolean).join('\n');

                try {
                    await bot.sendMessage(link.chatId, text);
                    this.store.markReminded(meeting.id);
                    log('BriefReminder', 'sent meeting', meeting.id, '→', link.chatId);
                } catch (e) {
                    error(
                        'BriefReminder',
                        'send failed meeting',
                        meeting.id,
                        e && e.message ? e.message : e
                    );
                }
            }
        } finally {
            this._running = false;
        }
    }
}

module.exports = BriefReminderService;
