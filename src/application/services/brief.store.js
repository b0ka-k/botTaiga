/**
 * Локальное хранилище брифов и привязок Telegram ↔ Taiga user.
 * Без правок БД TaigaTask: файл data/briefs-store.json (gitignore).
 */
const fs = require('fs');
const path = require('path');
const { log, error } = require('../../common/libraries/logger');

const DEFAULT_PATH = path.join(process.cwd(), 'data', 'briefs-store.json');

function emptyData() {
    return {
        links: {},
        meetings: [],
        nextMeetingId: 1,
    };
}

class BriefStore {
    /**
     * @param {string} [filePath]
     */
    constructor(filePath) {
        this.filePath = filePath || DEFAULT_PATH;
        this.data = emptyData();
        this._loaded = false;
    }

    load() {
        try {
            const dir = path.dirname(this.filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            if (fs.existsSync(this.filePath)) {
                const raw = fs.readFileSync(this.filePath, 'utf8');
                const parsed = JSON.parse(raw || '{}');
                this.data = {
                    links: parsed.links && typeof parsed.links === 'object' ? parsed.links : {},
                    meetings: Array.isArray(parsed.meetings) ? parsed.meetings : [],
                    nextMeetingId: Number(parsed.nextMeetingId) > 0
                        ? Number(parsed.nextMeetingId)
                        : 1,
                };
            } else {
                this._persist();
            }
            this._loaded = true;
            log('BriefStore', 'loaded', this.filePath,
                'links=' + Object.keys(this.data.links).length,
                'meetings=' + this.data.meetings.length);
        } catch (e) {
            error('BriefStore', 'load failed:', e && e.message ? e.message : e);
            this.data = emptyData();
            this._loaded = true;
        }
        return this;
    }

    _persist() {
        const dir = path.dirname(this.filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = this.filePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
        fs.renameSync(tmp, this.filePath);
    }

    /**
     * Привязка telegram user id → сотрудник Taiga.
     * @param {number|string} telegramUserId
     * @param {{ taigaUserId: number, login?: string, name?: string, chatId?: number }} info
     */
    linkTelegramUser(telegramUserId, info) {
        const key = String(telegramUserId);
        this.data.links[key] = {
            telegramUserId: Number(telegramUserId),
            taigaUserId: Number(info.taigaUserId),
            login: info.login != null ? String(info.login) : null,
            name: info.name != null ? String(info.name) : null,
            chatId: info.chatId != null ? Number(info.chatId) : Number(telegramUserId),
            linkedAt: new Date().toISOString(),
        };
        this._persist();
        return this.data.links[key];
    }

    getLinkByTelegramId(telegramUserId) {
        return this.data.links[String(telegramUserId)] || null;
    }

    getLinkByTaigaUserId(taigaUserId) {
        const id = Number(taigaUserId);
        for (const key of Object.keys(this.data.links)) {
            const row = this.data.links[key];
            if (row && Number(row.taigaUserId) === id) return row;
        }
        return null;
    }

    /**
     * @param {object} meeting
     */
    createMeeting(meeting) {
        const id = this.data.nextMeetingId++;
        const row = {
            id,
            organizerUserId: meeting.organizerUserId != null ? Number(meeting.organizerUserId) : null,
            organizerName: meeting.organizerName != null ? String(meeting.organizerName) : null,
            participantUserId: Number(meeting.participantUserId),
            participantName: meeting.participantName != null ? String(meeting.participantName) : null,
            title: String(meeting.title || '').trim(),
            startsAt: String(meeting.startsAt),
            status: 'scheduled',
            notifiedAt: null,
            remindedAt: null,
            createdAt: new Date().toISOString(),
            sourceChatId: meeting.sourceChatId != null ? Number(meeting.sourceChatId) : null,
            sourceMessageId: meeting.sourceMessageId != null ? Number(meeting.sourceMessageId) : null,
        };
        this.data.meetings.push(row);
        this._persist();
        return row;
    }

    markNotified(meetingId) {
        const row = this.data.meetings.find((m) => Number(m.id) === Number(meetingId));
        if (!row) return null;
        row.notifiedAt = new Date().toISOString();
        this._persist();
        return row;
    }

    markReminded(meetingId) {
        const row = this.data.meetings.find((m) => Number(m.id) === Number(meetingId));
        if (!row) return null;
        row.remindedAt = new Date().toISOString();
        this._persist();
        return row;
    }

    /**
     * Встречи, которым пора слать «−10 минут» (окно 9–11 мин до старта по умолчанию шире: от −10 до старта).
     * @param {Date} [now]
     */
    listDueReminders(now) {
        const t = now || new Date();
        const out = [];
        for (const m of this.data.meetings) {
            if (!m || m.status !== 'scheduled') continue;
            if (m.remindedAt) continue;
            const start = new Date(m.startsAt);
            if (Number.isNaN(start.getTime())) continue;
            const msLeft = start.getTime() - t.getTime();
            // за 10 минут до и до момента старта
            if (msLeft <= 10 * 60 * 1000 && msLeft > 0) {
                out.push(m);
            }
        }
        return out;
    }
}

module.exports = BriefStore;
