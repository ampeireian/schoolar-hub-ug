'use strict';

/**
 * Optional logging. winston and morgan are optional dependencies: if they are
 * not installed, log a warning once and continue with console logging.
 */

const env = require('../config/env');

let winston = null;
let morgan = null;
let logger = null;

try {
  winston = require('winston');
  logger = winston.createLogger({
    level: env.NODE_ENV === 'production' ? 'info' : 'debug',
    format: winston.format.combine(
      winston.format.timestamp(),
      winston.format.printf(function (info) {
        return info.timestamp + ' [' + info.level + '] ' + info.message;
      })
    ),
    transports: [new winston.transports.Console()]
  });
} catch (err) {
  console.warn('Winston not installed, using console logging');
  logger = {
    info: function (msg) { console.log(msg); },
    warn: function (msg) { console.warn(msg); },
    error: function (msg) { console.error(msg); },
    debug: function (msg) { console.log(msg); }
  };
}

try {
  morgan = require('morgan');
} catch (err) {
  console.warn('Morgan not installed, skipping HTTP logging');
}

function httpLogger() {
  if (morgan) return morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev');
  return function (req, res, next) { next(); };
}

module.exports = { logger, httpLogger };
