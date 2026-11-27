/**
 * Триаж: по свежим сообщениям чата решает — молчать, предложить задачу или предложить бриф.
 * Один недорогой вызов LLM с принудительной функцией decide.
 */
const { createLlmClient, getLlmModel } = require('../llm.client');
const { triageSystem } = require('./agent.prompts');
const { formatMessages } = require('./agent.utils');

const DECIDE_TOOL = {
    type: 'function',
    function: {
        name: 'decide',
        description: 'Решение по новым сообщениям чата.',
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['silent', 'propose_task', 'propose_brief'] },
                initiator_message_id: {
                    type: 'integer',
                    description: 'id сообщения того, кто поставил поручение / назначил встречу',
                },
                summary: { type: 'string', description: 'Одна фраза: что нужно сделать' },
                confidence: { type: 'number', description: '0..1' },
                reason: { type: 'string', description: 'Коротко почему' },
            },
            required: ['action', 'confidence'],
        },
    },
};

function parseArgs(raw) {
    if (raw == null) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)); } catch (_) { return {}; }
}

class TriageService {
    /** @param {{config: object}} deps */
    constructor({ config }) {
        this.config = config || {};
        this._client = null;
    }

    _getClient() {
        if (!this._client) this._client = createLlmClient(this.config);
        if (!this._client) throw new Error('LLM не настроен (DEEPSEEK_API_KEY)');
        return this._client;
    }

    _model() {
        const m = this.config.AGENT_TRIAGE_MODEL && String(this.config.AGENT_TRIAGE_MODEL).trim();
        return m || getLlmModel(this.config);
    }

    /**
     * @param {{chatTitle?: string, messages: object[], markFromId: number, openDrafts?: object[], declined?: object[]}} p
     * @returns {Promise<{action: string, initiatorMessageId: number|null, summary: string, confidence: number, reason: string}>}
     */
    async decide({ chatTitle, messages, markFromId, openDrafts, declined }) {
        const list = (items) => (items && items.length)
            ? items.map((d) => '- ' + (d.payload && (d.payload.title || d.payload.summary) || 'без названия')).join('\n')
            : '(нет)';

        const user = 'Чат: ' + (chatTitle || '—') + '\n\n'
            + 'Сообщения (">>" = новые):\n' + formatMessages(messages, { markFromId }) + '\n\n'
            + 'Открытые черновики (ждут подтверждения):\n' + list(openDrafts) + '\n\n'
            + 'Недавно отклонённые/истёкшие черновики:\n' + list(declined);

        const completion = await this._getClient().chat.completions.create({
            model: this._model(),
            temperature: 0,
            messages: [
                { role: 'system', content: triageSystem() },
                { role: 'user', content: user },
            ],
            tools: [DECIDE_TOOL],
            tool_choice: { type: 'function', function: { name: 'decide' } },
        });

        const msg = completion && completion.choices && completion.choices[0] && completion.choices[0].message;
        const call = msg && msg.tool_calls && msg.tool_calls[0];
        let args = call ? parseArgs(call.function && call.function.arguments) : null;
        if (!args && msg && msg.content) {
            // запасной путь: модель ответила JSON-текстом
            const m = /\{[\s\S]*\}/.exec(String(msg.content));
            if (m) args = parseArgs(m[0]);
        }
        args = args || {};

        const action = ['propose_task', 'propose_brief'].includes(args.action) ? args.action : 'silent';
        const id = Number(args.initiator_message_id);
        return {
            action,
            initiatorMessageId: Number.isFinite(id) ? id : null,
            summary: String(args.summary || '').trim(),
            confidence: Math.max(0, Math.min(1, Number(args.confidence) || 0)),
            reason: String(args.reason || '').trim(),
        };
    }
}

module.exports = TriageService;
module.exports.DECIDE_TOOL = DECIDE_TOOL;
