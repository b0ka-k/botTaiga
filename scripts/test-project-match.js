/**
 * Тесты поиска проекта для #задача (без сети, без Telegram, без реального LLM).
 *
 *   npm run test:match
 *
 * Проверяет:
 * - project.matcher (кириллица, опечатки, служебные слова, неоднозначность);
 * - AssistantService с подставным LLM и API (создание, уточнение, защита от create_task);
 * - TelegramBotService с подставным ботом (вопрос, ответ номером, игнор обычного чата).
 */
require('module-alias/register');

const assert = require('assert');
const {
    normalize,
    matchProjects,
    pickOption,
} = require('../src/application/services/project.matcher');
const AssistantService = require('../src/application/services/assistant.service');
const TelegramBotService = require('../src/application/services/telegram.bot.service');

const PROJECTS = [
    { id: 1, title: 'TaigaTask', code: 'TT' },
    { id: 2, title: 'Other project', code: 'OTH' },
];

const CASES_MATCH = [
    // [запрос, ожидаемый kind, ожидаемый id или null]
    ['TaigaTask', 'one', 1],
    ['taigattask', 'one', 1],
    ['taiia task', 'one', 1],
    ['тайга таск', 'one', 1],
    ['Тайга Таск', 'one', 1],
    ['taiga task', 'one', 1],
    ['TT', 'one', 1],
    ['other project', 'one', 2],
    ['сделай в таске', 'none', null],
    ['в таске', 'none', null],
    ['таске', 'none', null],
    ['', 'none', null],
    ['zzzzzz', 'none', null],
];

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

test('normalize: кириллица, регистр, пробелы', () => {
    assert.strictEqual(normalize('тайга таск'), 'taigatask');
    assert.strictEqual(normalize('TaigaTask'), 'taigatask');
    assert.strictEqual(normalize('Taiga Task!'), 'taigatask');
});

CASES_MATCH.forEach(([query, kind, id]) => {
    test('matchProjects("' + query + '") → ' + kind + (id != null ? ' #' + id : ''), () => {
        const m = matchProjects(query, PROJECTS);
        assert.strictEqual(m.kind, kind, 'kind: ' + JSON.stringify(m));
        if (id != null) {
            assert.strictEqual(m.matches[0].id, id);
        }
        if (kind === 'none') {
            assert.ok(m.options.length > 0, 'варианты для выбора должны быть');
        }
    });
});

test('неоднозначно: «taiga» подходит к двум проектам → many', () => {
    const list = [
        { id: 10, title: 'TaigaTask', code: 'TT' },
        { id: 11, title: 'TaigaTest', code: 'TST' },
    ];
    const m = matchProjects('taiga', list);
    assert.strictEqual(m.kind, 'many');
    assert.strictEqual(m.options.length, 2);
});

test('короткое название не путается с опечаткой: «task» не находит «TaigaTask»', () => {
    const m = matchProjects('task', [{ id: 5, title: 'Task', code: 'T' }, { id: 6, title: 'Other', code: 'O' }]);
    assert.strictEqual(m.kind, 'one');
    assert.strictEqual(m.matches[0].id, 5);
});

test('pickOption: номер и название', () => {
    const opts = [{ id: 1, title: 'TaigaTask', code: 'TT' }, { id: 2, title: 'Other project', code: 'OTH' }];
    assert.strictEqual(pickOption('2', opts).id, 2);
    assert.strictEqual(pickOption('9', opts), null);
    assert.strictEqual(pickOption('тайга таск', opts).id, 1);
    assert.strictEqual(pickOption('nope', opts), null);
});

/** Подставной LLM: отдаёт заранее заданные ответы по очереди. */
function scriptedLlm(responses) {
    const state = { calls: 0 };
    return {
        state,
        chat: {
            completions: {
                create: async () => {
                    state.calls += 1;
                    const r = responses.shift();
                    if (!r) throw new Error('LLM: нет сценария для этого шага');
                    return { choices: [{ message: r }] };
                },
            },
        },
    };
}

function toolCall(calls) {
    return {
        role: 'assistant',
        content: null,
        tool_calls: calls.map((c, i) => ({
            id: 'call_' + i + '_' + c.name,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
    };
}

function text(t) {
    return { role: 'assistant', content: t };
}

/** Подставной TaigaTask API. */
function fakeApi() {
    const api = {
        created: [],
        getContainers: async () => ({ status: true, containers: PROJECTS }),
        createTask: async (token, { containerId, title }) => {
            api.created.push({ containerId, title });
            return { status: true, task: { id: 99, containerId, title, code: 'TT-99' } };
        },
        setTaskPriority: async () => ({ status: true }),
        setTaskAssignee: async () => ({ status: true }),
        updateTask: async () => ({ status: true }),
        globalSearch: async () => ({ status: true, containers: [], users: [] }),
        boardUrl: (c, t) => 'https://example/board/' + c + '?task=' + t,
    };
    return api;
}

function makeAssistant(responses, api) {
    const a = new AssistantService(api, { DEEPSEEK_API_KEY: 'test', DEEPSEEK_MODEL: 'test' });
    const llm = scriptedLlm(responses);
    a._getClient = () => llm;
    return { a, llm };
}

test('ассистент: «taiia task» → находит проект и создаёт задачу', async () => {
    const api = fakeApi();
    const { a } = makeAssistant([
        toolCall([{ name: 'find_project', args: { query: 'taiia task' } }]),
        toolCall([{ name: 'create_task', args: { container_id: 1, title: 'Тест' } }]),
        text('Создано'),
    ], api);
    const r = await a.handleTaskMessage({ message: '#задача taiia task Тест', token: 't', authorUserId: 5 });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.clarify, undefined);
    assert.deepStrictEqual(api.created, [{ containerId: 1, title: 'Тест' }]);
});

test('ассистент: «сделай в таске» → уточнение, задача НЕ создаётся', async () => {
    const api = fakeApi();
    const { a, llm } = makeAssistant([
        toolCall([{ name: 'find_project', args: { query: '' } }]),
    ], api);
    const r = await a.handleTaskMessage({ message: '#задача сделай в таске Тест', token: 't', authorUserId: 5 });
    assert.ok(r.clarify, 'должно быть clarify');
    assert.ok(r.clarify.options.length >= 2);
    assert.strictEqual(api.created.length, 0);
    assert.strictEqual(llm.state.calls, 1, 'после уточнения LLM больше не вызывается');
});

test('ассистент: модель вызвала create_task вместе с find_project без проекта → задача не создаётся', async () => {
    const api = fakeApi();
    const { a } = makeAssistant([
        toolCall([
            { name: 'find_project', args: { query: 'xyz' } },
            { name: 'create_task', args: { container_id: 1, title: 'Тест' } },
        ]),
    ], api);
    const r = await a.handleTaskMessage({ message: '#задача xyz Тест', token: 't', authorUserId: 5 });
    assert.ok(r.clarify);
    assert.strictEqual(api.created.length, 0);
});

test('ассистент: проект выбран пользователем (forcedProject) → создаётся в нём', async () => {
    const api = fakeApi();
    const { a } = makeAssistant([
        toolCall([{ name: 'find_project', args: { query: 'что-то' } }]),
        toolCall([{ name: 'create_task', args: { container_id: 2, title: 'Тест' } }]),
        text('Создано'),
    ], api);
    const r = await a.handleTaskMessage({
        message: '#задача Тест',
        token: 't',
        authorUserId: 5,
        forcedProject: { id: 2, title: 'Other project', code: 'OTH' },
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(api.created, [{ containerId: 2, title: 'Тест' }]);
});

/** Подставной Telegram-бот: записывает отправленные сообщения. */
function fakeTelegramBot() {
    const bot = {
        sent: [],
        nextId: 500,
        sendMessage: async (chatId, t, opts) => {
            const id = ++bot.nextId;
            bot.sent.push({ chatId, text: t, opts: opts || {}, message_id: id });
            return { message_id: id };
        },
        getChatMember: async () => ({ custom_title: 'Иван Петров' }),
    };
    return bot;
}

test('telegram: вопрос о проекте → ответ номером запускает задачу с выбранным проектом', async () => {
    const bot = fakeTelegramBot();
    const calls = [];
    const assistant = {
        handleTaskMessage: async (opts) => {
            calls.push(opts);
            if (calls.length === 1) {
                return {
                    ok: false,
                    reply: '',
                    actions: [],
                    clarify: { reason: 'none', options: PROJECTS },
                };
            }
            return { ok: true, reply: 'Создано', actions: [] };
        },
    };
    const auth = {
        usesAuthorSession: () => true,
        acquireToken: async () => ({ ok: true, token: 'tok', user: { id: 5 }, ephemeral: false }),
        releaseToken: async () => {},
    };
    const svc = new TelegramBotService({ assistant, auth, config: { TELEGRAM_BOT_TOKEN: 'x' } });
    svc.bot = bot;

    const group = { id: -100, type: 'supergroup' };
    await svc.handleMessage({
        chat: group, message_id: 10, from: { id: 7 }, text: '#задача сделай в таске Тест',
    });

    assert.strictEqual(bot.sent.length, 1, 'вопрос отправлен');
    assert.ok(bot.sent[0].text.includes('1) TaigaTask'), bot.sent[0].text);
    assert.strictEqual(bot.sent[0].opts.reply_to_message_id, 10);

    // обычный разговор не должен сбивать ожидание
    await svc.handleMessage({ chat: group, message_id: 11, from: { id: 7 }, text: 'ок, спасибо' });
    assert.strictEqual(bot.sent.length, 1, 'обычный текст не отвечает');
    assert.strictEqual(calls.length, 1);

    // ответ номером 1
    await svc.handleMessage({
        chat: group, message_id: 12, from: { id: 7 }, text: '1',
        reply_to_message: { message_id: bot.sent[0].message_id },
    });
    assert.strictEqual(calls.length, 2, 'задача запущена повторно');
    assert.strictEqual(calls[1].forcedProject.id, 1);
    assert.strictEqual(calls[1].message, '#задача сделай в таске Тест');
    assert.strictEqual(bot.sent[bot.sent.length - 1].text, '✅ Создано');
});

test('telegram: другой автор не получает чужое уточнение', async () => {
    const bot = fakeTelegramBot();
    const assistant = {
        handleTaskMessage: async () => ({ ok: false, reply: '', actions: [], clarify: { reason: 'none', options: PROJECTS } }),
    };
    const auth = {
        usesAuthorSession: () => true,
        acquireToken: async () => ({ ok: true, token: 'tok', user: { id: 5 }, ephemeral: false }),
        releaseToken: async () => {},
    };
    const svc = new TelegramBotService({ assistant, auth, config: { TELEGRAM_BOT_TOKEN: 'x' } });
    svc.bot = bot;
    const group = { id: -100, type: 'supergroup' };
    await svc.handleMessage({ chat: group, message_id: 10, from: { id: 7 }, text: '#задача Тест' });
    const before = bot.sent.length;
    await svc.handleMessage({ chat: group, message_id: 11, from: { id: 8 }, text: '1' });
    assert.strictEqual(bot.sent.length, before, 'чужой номер ничего не запускает');
});

async function run() {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log('PASS  ' + t.name);
        } catch (e) {
            failed += 1;
            console.log('FAIL  ' + t.name + '\n      ' + (e && e.message ? e.message : e));
        }
    }
    console.log('\nИтого: ' + (tests.length - failed) + '/' + tests.length + ' OK');
    process.exitCode = failed ? 1 : 0;
}

run();
