/**
 * Клиент LLM: DeepSeek (OpenAI-compatible). Как в TaigaTask.
 */
const OpenAI = require('openai');

function createLlmClient(config) {
    const apiKey = config && config.DEEPSEEK_API_KEY
        ? String(config.DEEPSEEK_API_KEY).trim()
        : '';
    if (!apiKey) return null;

    const baseURL = (config && config.DEEPSEEK_BASE_URL
        ? String(config.DEEPSEEK_BASE_URL).trim()
        : '') || 'https://api.deepseek.com';

    return new OpenAI({
        apiKey,
        baseURL,
        timeout: 60000,
    });
}

function getLlmModel(config) {
    const model = config && config.DEEPSEEK_MODEL
        ? String(config.DEEPSEEK_MODEL).trim()
        : '';
    return model || 'deepseek-chat';
}

function isLlmConfigured(config) {
    return !!(config && config.DEEPSEEK_API_KEY && String(config.DEEPSEEK_API_KEY).trim());
}

module.exports = {
    createLlmClient,
    getLlmModel,
    isLlmConfigured,
};
