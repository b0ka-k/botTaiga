/**
 * Живая проверка ТОЛЬКО ЧТЕНИЯ: getContainers с TAIGA_API_TOKEN + прогон запросов через matcher.
 * Ничего не создаёт и не меняет в TaigaTask.
 *
 *   node scripts/check-projects-live.js "taiia task" "тайга таск" ...
 */
require('dotenv').config();
require('module-alias/register');

const ConfigReader = require('@application/config/reader');
const TaigaApiClient = require('@application/services/taiga.api.client');
const ProjectCatalog = require('@application/services/project.catalog.service');
const { matchProjects } = require('@application/services/project.matcher');

async function main() {
    const CONFIG = new ConfigReader();
    const token = String(CONFIG.TAIGA_API_TOKEN || '').trim();
    if (!token) {
        console.log('TAIGA_API_TOKEN не задан — живую проверку пропускаю.');
        return;
    }
    const api = new TaigaApiClient(CONFIG);
    const catalog = new ProjectCatalog(api);
    const list = await catalog.list(token, null);
    console.log('Видимых проектов: ' + list.length);
    list.slice(0, 30).forEach((c) => console.log('  #' + c.id + '  ' + c.title + (c.code ? '  (' + c.code + ')' : '')));

    const queries = process.argv.slice(2);
    const tests = queries.length ? queries : ['taiia task', 'тайга таск', 'taigattask', 'сделай в таске'];
    console.log('\nЗапросы:');
    for (const q of tests) {
        const m = matchProjects(q, list);
        const detail = m.kind === 'one'
            ? '→ #' + m.matches[0].id + ' ' + m.matches[0].title
            : m.kind === 'many'
                ? '→ несколько: ' + m.options.map((o) => o.title).join(', ')
                : '→ не найдено, варианты: ' + m.options.map((o) => o.title).join(', ');
        console.log('  "' + q + '" ' + m.kind + ' ' + detail);
    }
}

main().catch((e) => {
    console.error('ERR', e && e.message ? e.message : e);
    process.exitCode = 1;
});
