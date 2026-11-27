function isObject(val) {
    return val !== null && typeof val === 'object';
}
function isString(val) {
    return typeof val === 'string';
}
function isArray(val) {
    return Array.isArray(val);
}
function isNumber(val) {
    return Number.isFinite(val);
}
function isBoolean(val) {
    return typeof val === 'boolean';
}

module.exports = {
    isObject,
    isString,
    isArray,
    isNumber,
    isBoolean,
};
