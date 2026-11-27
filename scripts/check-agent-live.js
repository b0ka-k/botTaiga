/**
 * Живая проверка мозга агента против РЕАЛЬНЫХ TaigaTask API и модели. Только чтение — задачи НЕ создаются.
 *
 *   node scripts/check-agent-live.js <логин> <пароль> "<вопрос>"
 *
 * Делает: вход (authorization) → список проектов → вопрос агенту (режим direct, как в чате)
 * → показывает ответ, какие tools вызвал и какие черновики подготовил (без отправки).
 * Данные бота — во временной БД в памяти.
 */
require('dotenv').config();
require('module-alias/register');
process.env.TZ = process.env.AGENT_TZ || 'Asia/Krasnoyarsk';

const ConfigReader = require('../src/application/config/reader');
const TaigaApiClient = require('../src/application/services/taiga.api.client');
const AgentDb = require('../src/application/services/agent/db');
const RawStore = require('../src/application/services/agent/raw.store');
const IdentityService = require('../src/application/services/agent/identity.service');
const ChatAccess = require('../src/application/services/agent/chat.access');
const AgentBrain = require('../src/application/services/agent/agent.brain.service');

const [login, password, ...q] = process.argv.slice(2);
const question = q.join(' ') || 'чё там по проекту тайга таск';

(async () => {
    const CONFIG = new ConfigReader();
    const api = new TaigaApiClient(CONFIG);
    const db = new AgentDb(':memory:').open();
    const raw = new RawStore(db, { dataDir: null });
    const identity = new IdentityService({ db, api });
    const access = new ChatAccess({ raw, getBot: () => null, crossChat: false });
    const brain = new AgentBrain({ config: CONFIG, api, identity, raw, access });

    const r = await identity.login({ tgUserId: 1, privateChatId: 1, login, password });
    console.log('\nВХОД:', r.ok ? 'ok → ' + r.link.name + ' (taiga id ' + r.link.taiga_user_id + ')' : 'ошибка: ' + r.error);
    if (!r.ok) process.exit(1);

    const projects = await brain.resolveProject(1, '');
    console.log('ПРОЕКТОВ ВИДНО:', projects.options.length, projects.options.slice(0, 8).map((p) => p.title).join(', '));

    const users = await brain.resolveAssignee(1, r.link.name.split(' ')[0]);
    console.log('ПОИСК СОТРУДНИКА по «' + r.link.name.split(' ')[0] + '»:', users.user ? users.user.name : users.options.map((u) => u.name).join(', ') || 'не найден');

    const res = await brain.run({
        mode: 'direct', text: question, chatId: 1, isPrivate: true,
        asker: { tgUserId: 1, name: r.link.name },
    });
    console.log('\nВОПРОС:', question);
    console.log('TOOLS:', res.usedTools.join(' → ') || '—');
    console.log('ОТВЕТ:\n' + res.text);
    if (res.proposals.length) console.log('ЧЕРНОВИКИ (не отправлены):', JSON.stringify(res.proposals, null, 1));
    await identity.logout(1);
    process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
