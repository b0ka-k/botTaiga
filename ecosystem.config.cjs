/**
 * PM2: держит процесс живым после падений и ребута VPS.
 * Запуск: pm2 start ecosystem.config.cjs
 */
module.exports = {
    apps: [
        {
            name: 'ai-bot-taigatask',
            script: 'index.js',
            cwd: __dirname,
            instances: 1,
            autorestart: true,
            watch: false,
            max_restarts: 50,
            min_uptime: '5s',
            restart_delay: 3000,
            exp_backoff_restart_delay: 1000,
            env: {
                NODE_ENV: 'production',
            },
            error_file: 'logs/pm2-error.log',
            out_file: 'logs/pm2-out.log',
            merge_logs: true,
            time: true,
        },
    ],
};
