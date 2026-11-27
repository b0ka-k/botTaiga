require('dotenv').config();
require('module-alias/register');

const path = require('path');

const ConfigReader = require('@application/config/reader');
const { log, error } = require('@common/libraries/logger');

const CONFIG = new ConfigReader();

if (!CONFIG.valid()) {
    error('App', 'Invalid config. Заполните .env (см. .env.example). Exiting.');
    process.exit(1);
}

// «завтра в 15:00» считаем в часовом поясе команды, а не сервера
if (CONFIG.AGENT_TZ) process.env.TZ = CONFIG.AGENT_TZ;

const TaigaApiClient = require('@application/services/taiga.api.client');
const AgentDb = require('@application/services/agent/db');
const RawStore = require('@application/services/agent/raw.store');
const DraftStore = require('@application/services/agent/draft.store');
const IdentityService = require('@application/services/agent/identity.service');
const ChatAccess = require('@application/services/agent/chat.access');
const TriageService = require('@application/services/agent/triage.service');
const AgentBrain = require('@application/services/agent/agent.brain.service');
const ConfirmationService = require('@application/services/agent/confirmation.service');
const ChatObserver = require('@application/services/agent/chat.observer');
const AgentTelegramService = require('@application/services/agent/agent.telegram.service');
const ReminderService = require('@application/services/agent/reminder.service');

const dataDir = CONFIG.AGENT_DATA_DIR
    ? path.resolve(CONFIG.AGENT_DATA_DIR)
    : path.join(__dirname, 'data');

log('App', 'AI-agent TaigaTask starting...');
log('App', 'TAIGA_API_URL=' + CONFIG.TAIGA_API_URL + ' | TZ=' + CONFIG.AGENT_TZ + ' | data=' + dataDir);

const api = new TaigaApiClient(CONFIG);
const db = new AgentDb(path.join(dataDir, 'agent.sqlite')).open();
const raw = new RawStore(db, { dataDir });
const drafts = new DraftStore(db, { ttlMs: Number(CONFIG.AGENT_DRAFT_TTL_HOURS) * 3600 * 1000 });
const identity = new IdentityService({ db, api });

// telegram создаётся позже, но доступ к ботy нужен ChatAccess — берём лениво
let telegram = null;
const access = new ChatAccess({
    raw,
    getBot: () => (telegram ? telegram.getBot() : null),
    crossChat: String(CONFIG.AGENT_CROSS_CHAT_MEMORY).toLowerCase() !== 'false',
});

const triage = new TriageService({ config: CONFIG });
const brain = new AgentBrain({ config: CONFIG, api, identity, raw, access });
const confirmation = new ConfirmationService({
    config: CONFIG, api, identity, drafts, raw, brain, remindBeforeMin: CONFIG.AGENT_REMIND_BEFORE_MIN,
});
const observer = new ChatObserver({ config: CONFIG, raw, drafts, identity, triage, brain, confirmation });
telegram = new AgentTelegramService({ config: CONFIG, raw, identity, observer, confirmation });
const reminders = new ReminderService({ db, identity, confirmation });

const transport = {
    send: (chatId, text, opts) => telegram.send(chatId, text, opts),
    edit: (chatId, messageId, text, opts) => telegram.edit(chatId, messageId, text, opts),
    typing: (chatId) => telegram.typing(chatId),
    react: (chatId, messageId, emoji) => telegram.react(chatId, messageId, emoji),
    botUsername: () => telegram.botUsername(),
};
confirmation.setTransport(transport);
observer.setTransport(transport);
reminders.setTransport(transport);

async function main() {
    const ping = await api.ping();
    if (!ping.ok) {
        error('App', 'TaigaTask API недоступен (' + CONFIG.TAIGA_API_URL + '). Бот всё равно запустится, но задачи ставить не сможет.');
    }
    const st = raw.stats();
    log('App', 'Память: сообщений=' + st.messages + ', чатов=' + st.chats
        + ' | вошедших сотрудников=' + identity.listLinks().length);

    await telegram.start();
    reminders.start();
    log('App', 'Ready. Агент читает чаты, задачи/брифы — только после подтверждения.');
}

main().catch((e) => {
    error('App', 'Startup failed:', e && e.message ? e.message : e);
    process.exit(1);
});

function shutdown(signal) {
    log('App', signal + ' — shutting down...');
    observer.stop();
    reminders.stop();
    Promise.resolve(telegram.stop())
        .catch(() => {})
        .finally(() => {
            db.close();
            setTimeout(() => process.exit(0), 300);
        });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
    error('App', 'Uncaught exception:', err);
    setTimeout(() => process.exit(1), 1500);
});

process.on('unhandledRejection', (reason) => {
    error('App', 'Unhandled rejection:', reason);
});
