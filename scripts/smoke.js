/**
 * Smoke: Node/SQLite(FTS5), конфиг, TaigaTask API, LLM, Telegram token (getMe).
 * Не запускает polling и ничего не создаёт.
 *
 *   npm run smoke
 */
require('dotenv').config();
require('module-alias/register');

const ConfigReader = require('@application/config/reader');
const TaigaApiClient = require('@application/services/taiga.api.client');
const AgentDb = require('@application/services/agent/db');
const { createLlmClient, getLlmModel, isLlmConfigured } = require('@application/services/llm.client');
const { log, error } = require('@common/libraries/logger');

let failed = 0;
const pass = (name, detail) => log('Smoke', 'PASS — ' + name + (detail ? ': ' + detail : ''));
const fail = (name, detail) => { failed += 1; error('Smoke', 'FAIL — ' + name + (detail ? ': ' + detail : '')); };

async function main() {
    const [maj, min] = process.versions.node.split('.').map(Number);
    if (maj > 22 || (maj === 22 && min >= 13)) pass('node', process.versions.node);
    else fail('node', process.versions.node + ' — нужен Node >= 22.13 (встроенный node:sqlite)');

    try {
        const db = new AgentDb(':memory:').open();
        db.run("INSERT INTO chats (chat_id, type, title, first_seen_at, last_message_at) VALUES (1, 'group', 't', 1, 1)");
        db.run("INSERT INTO messages (chat_id, message_id, text, ts) VALUES (1, 1, 'проверка поиска', 1)");
        const hit = db.get("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'поиск*'");
        if (hit) pass('sqlite_fts5', 'полнотекстовый поиск работает');
        else fail('sqlite_fts5', 'поиск ничего не нашёл');
        db.close();
    } catch (e) {
        fail('sqlite_fts5', e && e.message ? e.message : e);
    }

    const CONFIG = new ConfigReader();
    if (CONFIG.valid()) pass('config', 'TZ=' + CONFIG.AGENT_TZ);
    else fail('config', 'см. ошибки ConfigReader выше');

    const api = new TaigaApiClient(CONFIG);
    const ping = await api.ping();
    if (ping.ok && ping.data && typeof ping.data === 'object') pass('taiga_api', CONFIG.TAIGA_API_URL);
    else fail('taiga_api', ping.error || 'странный ответ');

    const bad = await api.authorization('__smoke__', '__wrong__').catch((e) => ({ status: false, error: e.message }));
    if (bad && bad.status === false) pass('taiga_authorization_cmd', 'cmd жив, неверный пароль отклонён');
    else fail('taiga_authorization_cmd', JSON.stringify(bad));

    if (isLlmConfigured(CONFIG)) {
        try {
            const c = await createLlmClient(CONFIG).chat.completions.create({
                model: getLlmModel(CONFIG),
                messages: [{ role: 'system', content: 'Ответь одним словом: ок' }, { role: 'user', content: 'ping' }],
                max_tokens: 8,
                temperature: 0,
            });
            const text = (c && c.choices && c.choices[0] && c.choices[0].message && c.choices[0].message.content) || '';
            if (String(text).trim()) pass('llm', getLlmModel(CONFIG) + ' → ' + JSON.stringify(String(text).trim().slice(0, 40)));
            else fail('llm', 'пустой ответ');
        } catch (e) {
            fail('llm', e && e.message ? e.message : e);
        }
    } else {
        fail('llm', 'DEEPSEEK_API_KEY не задан');
    }

    const tg = String(CONFIG.TELEGRAM_BOT_TOKEN || '');
    if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(tg)) {
        fail('telegram_token', 'пустой или странный формат');
    } else {
        try {
            const res = await fetch('https://api.telegram.org/bot' + tg + '/getMe');
            const j = await res.json();
            if (j && j.ok) {
                pass('telegram_getMe', '@' + j.result.username + ' | can_read_all_group_messages=' + j.result.can_read_all_group_messages
                    + (j.result.can_read_all_group_messages ? '' : ' (в группах бот должен быть админом)'));
            } else {
                fail('telegram_getMe', JSON.stringify(j));
            }
        } catch (e) {
            fail('telegram_getMe', e && e.message ? e.message : e);
        }
    }

    if (failed) {
        error('Smoke', 'Итого FAIL: ' + failed);
        process.exitCode = 1;
    } else {
        log('Smoke', 'Итого OK.');
    }
}

main().catch((e) => {
    error('Smoke', 'crash:', e && e.message ? e.message : e);
    process.exitCode = 1;
});
