/**
 * Фоновые «часы» агента (раз в минуту):
 *  1) напоминания о брифах: за N минут до начала шлём в личку участнику и постановщику
 *     (если лично не получилось — одно сообщение в групповой чат);
 *  2) закрываем просроченные черновики («устарели»);
 *  3) раз в ~20 минут «трогаем» сессии TaigaTask (keepAlive), чтобы вход в бота не протухал.
 */
const { formatWhen, hhmm } = require('./agent.utils');
const { log, error } = require('../../../common/libraries/logger');

const TICK_MS = 60 * 1000;
const KEEPALIVE_MS = 20 * 60 * 1000;
const STALE_AFTER_MS = 30 * 60 * 1000;   // напоминать про давно начавшийся бриф бессмысленно

class ReminderService {
    /**
     * @param {{db: object, identity: object, confirmation: object, transport?: object}} deps
     */
    constructor({ db, identity, confirmation }) {
        this.db = db;
        this.identity = identity;
        this.confirmation = confirmation;
        this.transport = null;
        this.timer = null;
        this.lastKeepAlive = Date.now();
        this._busy = false;
    }

    setTransport(t) { this.transport = t; }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => { this.tick().catch(() => {}); }, TICK_MS);
        if (this.timer.unref) this.timer.unref();
        log('Reminder', 'started (tick 60s)');
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    async tick(nowMs) {
        if (this._busy) return;
        this._busy = true;
        try {
            const now = nowMs || Date.now();
            await this.sendDue(now);
            await this.confirmation.expireStale();
            if (now - this.lastKeepAlive >= KEEPALIVE_MS) {
                this.lastKeepAlive = now;
                const r = await this.identity.keepAlive();
                if (r.bad) log('Reminder', 'keepAlive: протухших сессий =', r.bad);
            }
        } catch (e) {
            error('Reminder', 'tick failed:', e && e.message ? e.message : e);
        } finally {
            this._busy = false;
        }
    }

    /** @returns {Promise<number>} сколько напоминаний обработано */
    async sendDue(now) {
        const rows = this.db.all(
            `SELECT * FROM reminders
             WHERE reminded_at IS NULL AND starts_ms - remind_before_min * 60000 <= ?`,
            [now]
        );
        let n = 0;
        for (const r of rows) {
            // «захват»: помечаем сразу, чтобы два тика не отправили одно и то же
            const claim = this.db.run(
                'UPDATE reminders SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL', [now, r.id]
            );
            if (!claim.changes) continue;
            if (r.starts_ms < now - STALE_AFTER_MS) continue;

            const mins = Math.max(0, Math.ceil((r.starts_ms - now) / 60000));
            const text = '⏰ ' + (mins > 0 ? 'Через ' + mins + ' мин' : 'Сейчас') + ' — ' + r.title
                + '\nНачало: ' + formatWhen(r.starts_ms) + ' (' + hhmm(r.starts_ms) + ')'
                + (r.participant_name ? '\nУчастник: ' + r.participant_name : '')
                + (r.url ? '\n' + r.url : '');

            const targets = new Set();
            if (r.participant_taiga_id != null) {
                const l = this.identity.getLinkByTaigaId(r.participant_taiga_id);
                if (l) targets.add(this.identity.dmChatId(l.tg_user_id));
            }
            if (r.initiator_tg_id != null) {
                const l = this.identity.getLink(r.initiator_tg_id);
                if (l) targets.add(this.identity.dmChatId(l.tg_user_id));
            }
            targets.delete(null);

            let delivered = 0;
            for (const chatId of targets) {
                try { await this.transport.send(chatId, text, {}); delivered += 1; } catch (e) {
                    error('Reminder', 'DM failed', chatId, e && e.message ? e.message : e);
                }
            }
            if (!delivered && r.chat_id != null) {
                try { await this.transport.send(r.chat_id, text, {}); delivered += 1; } catch (e) {
                    error('Reminder', 'group send failed', r.chat_id, e && e.message ? e.message : e);
                }
            }
            log('Reminder', 'reminder', r.id, 'delivered to', delivered);
            n += 1;
        }
        return n;
    }
}

module.exports = ReminderService;
