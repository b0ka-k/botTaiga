/**
 * Сопоставление названия проекта из сообщения с проектами TaigaTask.
 * Чистые функции, без сети: удобно тестировать.
 *
 * Что умеет:
 * - регистр, пробелы и знаки не важны («taiga task» = «TaigaTask»);
 * - кириллица → латиница («тайга таск» = «taiga task»);
 * - опечатка на 1–2 буквы (порог зависит от длины названия);
 * - служебные слова («в», «сделай», «таске») отбрасываются;
 * - если подходящих несколько — возвращаем варианты, решает пользователь.
 */

const TRANSLIT = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i',
    й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's',
    т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sh',
    ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

// Служебные слова (в нормализованном виде). Убираются, если запрос без них
// не совпадает целиком. Пример: «сделай в таске» → останется пусто.
const STOP_WORDS_RAW = [
    'в', 'во', 'на', 'для', 'по', 'к', 'с', 'и', 'а', 'the',
    'сделай', 'сделайте', 'создай', 'создайте', 'создать', 'добавь', 'добавьте',
    'поставь', 'поставьте', 'заведи', 'заведите',
    'задача', 'задачу', 'задачи', 'задаче', 'задач',
    'таск', 'таске', 'таска', 'таску', 'таском', 'таски', 'тасках',
    'task', 'tasks', 'taske', 'taska', 'taskom',
    'проект', 'проекте', 'проекта', 'проекту', 'проектом', 'проекты',
];

/** Нормализация: нижний регистр, ё→е, кириллица→латиница, только [a-z0-9]. */
function normalize(value) {
    const lower = String(value == null ? '' : value).toLowerCase().replace(/ё/g, 'е');
    let out = '';
    for (const ch of lower) {
        out += Object.prototype.hasOwnProperty.call(TRANSLIT, ch) ? TRANSLIT[ch] : ch;
    }
    return out.replace(/[^a-z0-9]/g, '');
}

const STOP_WORDS = new Set(STOP_WORDS_RAW.map(normalize));

function tokenize(value) {
    return String(value == null ? '' : value)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
}

/** Запрос без служебных слов, уже нормализованный. */
function filterStopWords(query) {
    return tokenize(query)
        .map(normalize)
        .filter((t) => t && !STOP_WORDS.has(t))
        .join('');
}

/** Классическое расстояние Левенштейна (сколько правок буквами). */
function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        }
        prev = cur;
    }
    return prev[b.length];
}

/** Сколько опечаток допустимо. Короткие названия — только точное совпадение. */
function allowedDistance(name) {
    const n = name.length;
    if (n < 5) return 0;
    return Math.min(2, Math.floor(n / 5));
}

function shapeOption(c) {
    return {
        id: c.id,
        title: c.title != null ? String(c.title) : '',
        code: c.code != null ? String(c.code) : null,
        type: c.type != null ? c.type : null,
    };
}

/**
 * Оценка одного проекта: 0 — точное совпадение, 1–2 — опечатки,
 * 3 — запрос является частью названия. Infinity — не подходит.
 */
function scoreContainer(c, qFull, qFilt) {
    const names = [c.title, c.code].map(normalize).filter((n) => n.length > 0);
    let best = Infinity;
    for (const n of names) {
        if (n === qFull || (qFilt && n === qFilt)) return 0;

        if (qFilt.length >= 4 && n.includes(qFilt)) {
            best = Math.min(best, 3);
        }

        const allowed = allowedDistance(n);
        if (allowed > 0) {
            let d = levenshtein(qFull, n);
            if (qFilt) d = Math.min(d, levenshtein(qFilt, n));
            if (d <= allowed) best = Math.min(best, d);
        }
    }
    return best;
}

/**
 * @param {string} query — название, как написал пользователь (может быть пустым)
 * @param {Array<{id:number,title:string,code?:string,type?:string}>} containers
 * @param {{limit?: number}} [opts]
 * @returns {{kind: 'one'|'many'|'none', matches: object[], options: object[]}}
 *   one  — однозначно один проект (matches[0]);
 *   many — несколько одинаково подходящих (options — варианты для выбора);
 *   none — ничего не подошло (options — список видимых проектов для выбора).
 */
function matchProjects(query, containers, opts) {
    const limit = (opts && opts.limit) || 5;
    const list = (containers || []).filter((c) => c && c.id != null);

    const qFull = normalize(query);
    const qFilt = filterStopWords(query);

    const fallbackOptions = () => list
        .slice()
        .sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'ru'))
        .slice(0, 30)
        .map(shapeOption);

    if (!qFull) {
        return { kind: 'none', matches: [], options: fallbackOptions() };
    }

    const scored = list
        .map((c) => ({ c, score: scoreContainer(c, qFull, qFilt) }))
        .filter((x) => Number.isFinite(x.score));

    if (!scored.length) {
        return { kind: 'none', matches: [], options: fallbackOptions() };
    }

    const best = Math.min(...scored.map((x) => x.score));
    const group = scored.filter((x) => x.score === best).map((x) => shapeOption(x.c));

    if (group.length === 1) {
        return { kind: 'one', matches: group, options: group };
    }
    return { kind: 'many', matches: group, options: group.slice(0, limit) };
}

/**
 * Выбор варианта из ответа пользователя: номер («2») или точное название/код.
 * @returns {object|null}
 */
function pickOption(text, options) {
    const t = String(text == null ? '' : text).trim();
    const list = options || [];
    if (/^\d{1,2}$/.test(t)) {
        return list[Number(t) - 1] || null;
    }
    const n = normalize(t);
    if (!n) return null;
    return list.find((o) => normalize(o.title) === n || (o.code && normalize(o.code) === n)) || null;
}

module.exports = {
    normalize,
    filterStopWords,
    levenshtein,
    allowedDistance,
    matchProjects,
    pickOption,
};
