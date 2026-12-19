'use strict';

const env = require('../config/env');
const { logger } = require('./logger');

function notFoundHandler(req, res) {
  res.status(404).json({
    message: 'Route not found: ' + req.method + ' ' + req.originalUrl
  });
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let status = Number(err && (err.status || err.statusCode)) || 500;
  let message = (err && err.message) || 'Something went wrong on the server.';

  /* body-parser JSON syntax errors */
  if (err && err.type === 'entity.parse.failed') {
    status = 400;
    message = 'Request body must be valid JSON.';
  }
  if (err && err.type === 'entity.too.large') {
    status = 413;
    message = 'Request body is too large.';
  }

  if (status >= 500) {
    logger.error('Unhandled error: ' + (err && err.stack ? err.stack : message));
    message = env.NODE_ENV === 'production' ? 'Something went wrong on the server.' : message;
  }

  res.status(status).json({ message: message });
}

module.exports = { notFoundHandler, errorHandler };
