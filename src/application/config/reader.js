const path = require('path');
const { isObject } = require('../../common/libraries/validator');
const { log, error } = require('../../common/libraries/logger');

/**
 * Конфиг как в TaigaTask: config.js → env → argv KEY=value.
 * dotenv подхватывается в index.js до создания ConfigReader.
 */
class ConfigReader {
    TELEGRAM_BOT_TOKEN = '';

    DEEPSEEK_API_KEY = '';
    DEEPSEEK_MODEL = 'deepseek-chat';
    DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

    TAIGA_API_URL = 'http://localhost:3000/api';
    TAIGA_API_TOKEN = '';
    TAIGA_PUBLIC_URL = '';

    /** Устарело (старый режим тегов #задача). Агент входит по /login сотрудника. */
    BOT_API_SECRET = '';

    // ── Агент (читает все сообщения чатов, предлагает задачи/брифы, ждёт подтверждения) ──
    /** Часовой пояс для «завтра в 15:00». IANA-имя. */
    AGENT_TZ = 'Asia/Krasnoyarsk';
    /** Папка с данными (SQLite, raw .jsonl). Пусто = ./data */
    AGENT_DATA_DIR = '';
    /** Пауза тишины в чате перед разбором, мс. */
    AGENT_DEBOUNCE_MS = 20000;
    /** Сколько последних сообщений чата отдавать модели как контекст. */
    AGENT_CONTEXT_MESSAGES = 30;
    /** Сколько часов черновик ждёт подтверждения. */
    AGENT_DRAFT_TTL_HOURS = 6;
    /** Порог уверенности триажа (0..1). */
    AGENT_TRIAGE_MIN_CONFIDENCE = 0.6;
    /** Максимум разборов чата моделью в час (защита от расхода токенов). */
    AGENT_MAX_TRIAGE_PER_HOUR = 40;
    /** Слова, которыми зовут агента в начале сообщения (через запятую). */
    AGENT_CALL_WORDS = 'бот,нейронка,ассистент';
    /** Искать в памяти всех чатов, где состоит спрашивающий (true) или только в текущем (false). */
    AGENT_CROSS_CHAT_MEMORY = 'true';
    /** Модель для триажа (пусто = как DEEPSEEK_MODEL). */
    AGENT_TRIAGE_MODEL = '';
    /** За сколько минут напоминать про бриф. */
    AGENT_REMIND_BEFORE_MIN = 10;
    /** Типы контейнеров TaigaTask, которые НЕ предлагаем кнопками как «проект» (пусто = предлагать всё). */
    AGENT_HIDE_CONTAINER_TYPES = 'development_contract,production_batch';
    /** Реакция на сообщение, как только оно ушло на разбор нейронке («глазки»). Пусто = не ставить. */
    AGENT_REACTION = '👀';
    /** Если разбор показал «ничего делать не нужно» — убрать реакцию с фонового сообщения (true/false). */
    AGENT_REACTION_CLEAR_SILENT = 'true';

    constructor() {
        log('ConfigReader', 'reading...');
        this.readConfigFile();
        this.readConfigEnv();
        this.readConfigArg();
        log('ConfigReader', 'done.');
    }

    valid() {
        const required = [
            'TELEGRAM_BOT_TOKEN',
            'DEEPSEEK_API_KEY',
            'TAIGA_API_URL',
        ];
        let ok = true;
        for (const key of required) {
            if (this[key] === undefined || this[key] === null || String(this[key]).trim() === '') {
                error('ConfigReader', key + ' is not set.');
                ok = false;
            }
        }
        return ok;
    }

    parseObject(obj) {
        for (const key in obj) {
            if (!Object.prototype.hasOwnProperty.call(this, key)) continue;
            const value = obj[key];
            if (value === undefined || value === null) continue;
            const trimmed = typeof value === 'string' ? value.trim() : value;
            // числовые настройки приходят из .env строками
            if (typeof this[key] === 'number' && trimmed !== '' && Number.isFinite(Number(trimmed))) {
                this[key] = Number(trimmed);
            } else if (typeof this[key] === 'number' && typeof trimmed === 'string') {
                continue;
            } else {
                this[key] = trimmed;
            }
        }
    }

    readConfigFile() {
        try {
            const configFile = require(path.join(process.cwd(), 'config'));
            if (configFile && isObject(configFile)) {
                this.parseObject(configFile);
                log('ConfigReader', 'config.js loaded.');
            } else {
                log('ConfigReader', 'WARNING: config.js is not a plain object.');
            }
        } catch (_) {
            log('ConfigReader', 'config.js not found, using .env / defaults.');
        }
    }

    readConfigEnv() {
        this.parseObject(process.env);
    }

    readConfigArg() {
        if (!process.argv) return;
        const obj = {};
        for (const item of process.argv) {
            if (!item) continue;
            const eqIdx = item.indexOf('=');
            if (eqIdx < 1) continue;
            const key = item.slice(0, eqIdx);
            const val = item.slice(eqIdx + 1);
            if (key && val !== undefined) obj[key] = val;
        }
        this.parseObject(obj);
    }
}

module.exports = ConfigReader;
