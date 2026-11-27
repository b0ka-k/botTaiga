/**
 * Мелкие общие функции агента: даты (локальное время процесса, см. AGENT_TZ), текст, имена.
 */

const WEEKDAYS_RU = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
const WEEKDAYS_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function pad2(n) {
    return String(n).padStart(2, '0');
}

/** YYYY-MM-DD по локальному времени. */
function isoDate(d) {
    const x = d instanceof Date ? d : new Date(d);
    return x.getFullYear() + '-' + pad2(x.getMonth() + 1) + '-' + pad2(x.getDate());
}

/** «четверг, 2026-11-26, 17:45» — для промптов. */
function nowHuman(d) {
    const x = d || new Date();
    return WEEKDAYS_RU[x.getDay()] + ', ' + isoDate(x) + ', ' + pad2(x.getHours()) + ':' + pad2(x.getMinutes());
}

function hhmm(tsMs) {
    const x = new Date(tsMs);
    return pad2(x.getHours()) + ':' + pad2(x.getMinutes());
}

/** «чт, 27.11 15:00» */
function formatWhen(ms) {
    const x = new Date(ms);
    if (Number.isNaN(x.getTime())) return String(ms);
    return WEEKDAYS_SHORT[x.getDay()] + ', ' + pad2(x.getDate()) + '.' + pad2(x.getMonth() + 1)
        + ' ' + pad2(x.getHours()) + ':' + pad2(x.getMinutes());
}

/**
 * Локальная дата-время «YYYY-MM-DDTHH:mm[:ss]» → { ms, iso, dateIso, timeHm } или { error }.
 * Прошлое (старше минуты) отклоняется.
 */
function parseLocalDateTime(value, nowMs) {
    const now = nowMs != null ? nowMs : Date.now();
    const s = String(value == null ? '' : value).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (!m) return { error: 'ожидается формат YYYY-MM-DDTHH:mm' };
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
    if (Number.isNaN(d.getTime()) || d.getMonth() !== Number(m[2]) - 1) {
        return { error: 'некорректная дата' };
    }
    if (d.getTime() < now - 60 * 1000) return { error: 'время уже прошло' };
    return {
        ms: d.getTime(),
        iso: m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':00',
        dateIso: m[1] + '-' + m[2] + '-' + m[3],
        timeHm: m[4] + ':' + m[5],
    };
}

/** Дедлайн для TaigaTask: YYYY-MM-DD, не раньше сегодня. → { value } | { error } | { value: null } */
function normalizeDeadline(value, nowMs) {
    if (value == null || value === '' || value === 'none' || value === 'null') return { value: null };
    const s = String(value).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { error: 'дедлайн должен быть YYYY-MM-DD' };
    const d = new Date(s + 'T00:00:00');
    if (Number.isNaN(d.getTime())) return { error: 'некорректная дата' };
    if (s < isoDate(new Date(nowMs != null ? nowMs : Date.now()))) {
        return { error: 'дедлайн не может быть раньше сегодняшнего дня' };
    }
    return { value: s };
}

function normalizePriority(value) {
    const n = Number(value);
    return n === 1 || n === 2 ? n : 0;
}

function priorityLabel(p) {
    return p === 2 ? 'высокий' : p === 1 ? 'средний' : 'низкий';
}

function clip(text, n) {
    const s = String(text == null ? '' : text);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/** Делит длинный текст на куски для Telegram (лимит 4096, берём с запасом). */
function chunkText(text, size) {
    const limit = size || 3900;
    const s = String(text == null ? '' : text);
    if (s.length <= limit) return [s];
    const out = [];
    let rest = s;
    while (rest.length > limit) {
        let cut = rest.lastIndexOf('\n', limit);
        if (cut < limit * 0.5) cut = limit;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, '');
    }
    if (rest) out.push(rest);
    return out;
}

function senderName(from) {
    if (!from) return '';
    const parts = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
    if (parts) return parts;
    if (from.username) return '@' + from.username;
    return '';
}

/** Имя для карточек: «Иван Петров (@ivan)». */
function personLabel(p) {
    if (!p) return '—';
    const name = p.sender_name || p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || '';
    const un = p.username ? '@' + p.username : '';
    if (name && un) return name + ' (' + un + ')';
    return name || un || ('id ' + (p.tg_user_id != null ? p.tg_user_id : '?'));
}

/** Сообщения чата → текст для LLM. Сообщения с id >= markFromId помечаются «>>». */
function formatMessages(messages, opts) {
    const markFromId = opts && opts.markFromId != null ? opts.markFromId : null;
    const maxLen = (opts && opts.maxLen) || 700;
    return (messages || []).map((m) => {
        const who = (m.sender_name || '').trim() || (m.username ? '@' + m.username : 'неизвестный');
        const un = m.username && who !== '@' + m.username ? ' (@' + m.username + ')' : '';
        const reply = m.reply_to_message_id ? ' ↩id=' + m.reply_to_message_id : '';
        const mark = markFromId != null && m.message_id >= markFromId ? '>> ' : '   ';
        const bot = m.from_bot ? ' [бот]' : '';
        return mark + '[id=' + m.message_id + ' ' + hhmm(m.ts) + ' ' + who + un + bot + reply + '] '
            + clip(String(m.text || '').replace(/\s+/g, ' ').trim(), maxLen);
    }).join('\n');
}

module.exports = {
    WEEKDAYS_RU,
    isoDate,
    nowHuman,
    hhmm,
    formatWhen,
    parseLocalDateTime,
    normalizeDeadline,
    normalizePriority,
    priorityLabel,
    clip,
    chunkText,
    senderName,
    personLabel,
    formatMessages,
};
