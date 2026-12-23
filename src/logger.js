'use strict';
/** Logger proses. Satu instance per proses; level dari LOG_LEVEL. */
const pino = require('pino');

module.exports = pino({ level: process.env.LOG_LEVEL || 'info' });
