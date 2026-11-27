const moment = require('moment');
require('moment/locale/ru');

function stamp() {
    return moment().format('LLL');
}

function log(scope, ...args) {
    console.log(stamp() + ': [' + scope + ']', ...args);
}

function error(scope, ...args) {
    console.error(stamp() + ': [' + scope + ']', ...args);
}

module.exports = {
    stamp,
    log,
    error,
};
