'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bodyParser = require('body-parser');

const env = require('./config/env');
const { initSupabase, getSupabaseState } = require('./supabase');
const sms = require('./smsService');
const { logger, httpLogger } = require('./middleware/logger');
const { apiLimiter, authLimiter, paymentLimiter, chatLimiter, quizLimiter, writeLimiter, parentLimiter } = require('./middleware/security');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { requireAuth, requireRole } = require('./middleware/auth');
const subscriptionGate = require('./middleware/subscriptionGate');

const authRoutes = require('./routes/auth');
const quizRoutes = require('./routes/quiz');
const paymentRoutes = require('./routes/payment');
const userRoutes = require('./routes/users');
const chatRoutes = require('./routes/chat');
const adminLockRoutes = require('./routes/adminLock');
const adminDataRoutes = require('./routes/adminData');
const schoolRoutes = require('./routes/schools');
const dashboardRoutes = require('./routes/dashboard');
const reportRoutes = require('./routes/reports');
const walletRoutes = require('./routes/wallets');
const publicFormsRoutes = require('./routes/publicForms');

const app = express();
const publicDir = path.join(__dirname, 'public');
/* DirectAdmin/LiteSpeed serves files from the application root before Express.
 * A copy of any public/ page or asset in the app root bypasses Helmet CSP,
 * no-cache headers and subdomain routing, which makes deploys look stale. */
function publicRootDuplicates() {
  const names = [
    'index.html', 'login.html', 'parent.html', 'student.html', 'teacher.html',
    'admin.html', 'finance.html', 'school-admin.html', 'style.css', 'app.js',
    'logo.png', 'favicon.svg'
  ];
  return names.filter(function (name) {
    try { return fs.existsSync(path.join(__dirname, name)); } catch (e) { return false; }
  });
}

function publicRootDuplicateWarning() {
  const duplicates = publicRootDuplicates();
  if (!duplicates.length) return '';
  return 'Remove duplicate root-level public files so Express serves public/ (LiteSpeed is currently serving them directly): ' + duplicates.join(', ');
}
app.disable('x-powered-by');
/* LiteSpeed's lsnode.js reports the web server connection as loopback. Trust
 * only loopback proxies so req.ip (rate limits, consent records, logs) uses
 * the client address from X-Forwarded-For when the web server supplies it,
 * while X-Forwarded-For from any remote peer is still ignored. */
app.set('trust proxy', 'loopback');

function nardoPayConfigured() {
  return Boolean(env.NARDOPAY_API_KEY && env.NARDOPAY_CREATE_LINK_URL && env.NARDOPAY_WEBHOOK_SECRET);
}

function nardoSubscriptionConfigured() {
  return Boolean(env.NARDOPAY_SUBSCRIPTION_API_KEY && env.NARDOPAY_SUBSCRIPTION_LINK_URL &&
    env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET);
}

function pandoraPayConfigured() {
  return Boolean(env.PANDORAPAY_API_KEY && env.PANDORAPAY_API_URL &&
    env.PANDORAPAY_WEBHOOK_URL && env.PANDORAPAY_WEBHOOK_TOKEN);
}

/* ------------------------------------------------------------------ */
/* Security & platform middleware                                      */
/* ------------------------------------------------------------------ */

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      fontSrc: ["'self'", 'data:'],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      objectSrc: ["'none'"],
      scriptSrc: ["'self'", 'https://nardopay.com'],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'"],
      upgradeInsecureRequests: null
    }
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  referrerPolicy: { policy: 'same-origin' }
}));

/* CORS: allow same-origin requests and explicitly configured origins only. */
app.use(cors(function (req, callback) {
  const origin = req.headers.origin;
  if (!origin) return callback(null, { origin: false });
  let sameOrigin = false;
  try {
    const originHost = new URL(origin).host;
    sameOrigin = originHost === String(req.headers.host || '');
  } catch (err) { sameOrigin = false; }
  const allowed = Array.isArray(env.CORS_ORIGINS) && env.CORS_ORIGINS.indexOf(origin) !== -1;
  if (sameOrigin || allowed) {
    return callback(null, { origin: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] });
  }
  return callback(null, { origin: false });
}));

/* Capture the exact raw bytes for NardoPay webhook HMAC verification before
 * the global JSON parser consumes the request stream. */
app.use('/api/payments/nardo-webhook', bodyParser.raw({ type: '*/*', limit: '512kb' }));
app.use('/api/payments/nardo-subscription-webhook', bodyParser.raw({ type: '*/*', limit: '512kb' }));
/* PandoraPay callback payloads are parsed from the exact raw body too. */
app.use('/api/payments/pandora-webhook', bodyParser.raw({ type: '*/*', limit: '512kb' }));
/* Parent payment receipts are uploaded as raw files (image/PDF/HTML/text) so
 * the receipt scanner can read them without parsing multipart form-data.
 * NardoPay downloaded receipts are standalone text/html documents. */
app.use('/api/payments/receipt', bodyParser.raw({
  type: [
    'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/pdf',
    'text/plain', 'text/html', 'application/xhtml+xml'
  ],
  limit: '6mb'
}));

/* The only configured NardoPay webhook endpoint is /api/payments/nardo-webhook
 * (routes/payment.js). The legacy /api/webhooks/nardopay path is intentionally
 * not served: it must never silently acknowledge a webhook without crediting.
 * Point NardoPay at https://schoolarhubug.com/api/payments/nardo-webhook. */

/* Super-admin data tools: authenticate first, then allow bounded higher body
 * limits for CSV (1 MB) and whole-school JSON backups (4 MB). */
app.use('/api/admin/data', requireAuth, requireRole('ADMIN'));
app.use('/api/admin/data/users/import', bodyParser.json({ limit: '1mb' }));
app.use('/api/admin/data/schools/import', bodyParser.json({ limit: '4mb' }));

app.use(bodyParser.json({ limit: '512kb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '512kb' }));
app.use(httpLogger());

/* ------------------------------------------------------------------ */
/* Health check (never probes Neon per request; reflects startup state) */
/* ------------------------------------------------------------------ */

app.get('/api/health', function (req, res) {
  const state = getSupabaseState();
  const databaseStatus = state.reachable ? 'up' : (state.configured ? 'unreachable' : 'not-configured');
  const nardoConfigured = nardoPayConfigured();
  const subscriptionConfigured = nardoSubscriptionConfigured();
  const pandoraConfigured = pandoraPayConfigured();
  const production = env.NODE_ENV === 'production';
  const rootDupWarning = publicRootDuplicateWarning();
  let healthStatus = 'healthy';
  if (production && !state.reachable) {
    healthStatus = 'degraded';
  }
  res.json({
    status: healthStatus,
    name: env.APP_NAME,
    version: '1.1.0',
    timestamp: new Date().toISOString(),
    environment: env.NODE_ENV,
    mode: state.reachable ? 'live' : (production ? 'unavailable' : 'in-memory'),
    warnings: rootDupWarning ? [rootDupWarning] : [],
    checks: {
      database: {
        status: databaseStatus,
        type: 'Neon PostgreSQL',
        message: state.reachable
          ? 'Connected to Neon PostgreSQL'
          : (state.configured
            ? 'Unreachable - database operations are rejected until Neon PostgreSQL is reachable'
            : (state.testMode
              ? 'Test mode - live PostgreSQL is not touched; serving from blank in-memory store'
              : 'Not configured - serving from blank in-memory store'))
      },
      nardoPay: {
        status: nardoConfigured ? 'configured' : 'not-configured',
        provider: 'NardoPay',
        mode: nardoConfigured ? 'live' : 'disabled'
      },
      pandoraPay: {
        status: pandoraConfigured ? 'configured' : 'not-configured',
        provider: 'PandoraPay',
        mode: pandoraConfigured ? 'live' : 'disabled'
      },
      subscription: {
        status: subscriptionConfigured ? 'configured' : 'not-configured',
        provider: 'NardoPay',
        amountUgx: env.SUBSCRIPTION_FEE_UGX,
        mode: 'parents-only-when-locked'
      },
      sms: {
        status: sms.isSmsConfigured() ? 'configured' : 'simulated',
        mode: sms.getMode()
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* Rate limiters                                                       */
/* ------------------------------------------------------------------ */

app.use('/api', apiLimiter);
app.use('/api/auth', authLimiter);
app.use('/api/payments', paymentLimiter);
app.use('/api/chat', chatLimiter);
app.use('/api/quiz', quizLimiter);
app.use('/api/users', writeLimiter);
/* Per-session flood guard for portal dashboards (parents, students, staff). */
app.use(['/api/users', '/api/reports', '/api/chat', '/api/quiz', '/api/payments', '/api/dashboard'], parentLimiter);

/* ------------------------------------------------------------------ */
/* API routes                                                          */
/* ------------------------------------------------------------------ */

app.use('/api/auth', authRoutes);
app.use('/api/quiz', subscriptionGate, quizRoutes);
app.use('/api/payments', subscriptionGate, paymentRoutes);
app.use('/api/users', subscriptionGate, userRoutes);
app.use('/api/chat', subscriptionGate, chatRoutes);
app.use('/api/admin/lock', adminLockRoutes);
app.use('/api/admin/data', adminDataRoutes);
app.use('/api/schools', schoolRoutes);
app.use('/api/dashboard', subscriptionGate, dashboardRoutes);
app.use('/api/reports', subscriptionGate, reportRoutes);
app.use('/api/wallet', subscriptionGate, walletRoutes);
/* Public careers, partnership and Data & Idea Protection forms (not behind the subscription gate). */
app.use('/api/public', publicFormsRoutes);

/* ------------------------------------------------------------------ */
/* Host-based public subdomains                                        */
/* ------------------------------------------------------------------ */

function normalizeHostHeader(req) {
  return String(req.headers.host || '').trim().toLowerCase().replace(/:\d+$/, '');
}

function isSubdomainPassThroughPath(pathname) {
  if (pathname === '/api' || pathname.indexOf('/api/') === 0) return true;
  if (pathname === '/favicon.ico' || pathname.indexOf('/images/') === 0) return true;
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  return lastSegment.indexOf('.') !== -1 && !/\.html?$/i.test(lastSegment);
}

const SUBDOMAIN_ROUTES = {};
SUBDOMAIN_ROUTES[env.SCHOOLS_HOST] = {
  file: 'schools.html',
  paths: ['/', '/index.html', '/schools.html', '/schools']
};
SUBDOMAIN_ROUTES[env.PARTNERSHIP_HOST] = {
  file: 'partnership.html',
  paths: ['/', '/index.html', '/partnership.html', '/partnership']
};

SUBDOMAIN_ROUTES[env.PAYMENTS_HOST] = {
  file: 'payments.html',
  paths: ['/', '/index.html', '/payments.html', '/payments']
};

function subdomainPageMiddleware(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const route = SUBDOMAIN_ROUTES[normalizeHostHeader(req)];
  if (!route) return next();

  const pathname = req.path || '/';
  if (isSubdomainPassThroughPath(pathname)) return next();

  const normalizedPath = (pathname.replace(/\/+$/, '') || '/').toLowerCase();
  if (route.paths.indexOf(normalizedPath) !== -1) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(publicDir, route.file));
  }

  /* Keep login, portals, legal pages and other pages on the canonical apex
   * origin so auth tokens and theme preferences stay on one origin. */
  const queryIndex = req.originalUrl.indexOf('?');
  const search = queryIndex !== -1 ? req.originalUrl.slice(queryIndex) : '';
  return res.redirect(302, env.APP_BASE_URL + pathname + search);
}

app.use(subdomainPageMiddleware);

/* ------------------------------------------------------------------ */
/* Static SPA                                                          */
/* ------------------------------------------------------------------ */

app.use(express.static(publicDir, {
  extensions: ['html'],
  maxAge: env.NODE_ENV === 'production' ? '1h' : 0,
  setHeaders: function (res, filePath) {
    if (/\.(html|js|css)$/i.test(filePath) || /(?:^|[\\/])(?:logo\.png|favicon\.(?:svg|ico))$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
    } else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000');
    }
  }
}));
/* Serve the current brand logo as /favicon.ico so browsers and shortcuts
 * never fall back to the retired brown graduation-cap icon. */
app.get('/favicon.ico', function (req, res) {
  res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
  res.type('image/png').sendFile(path.join(publicDir, 'logo.png'));
});

/* ------------------------------------------------------------------ */
/* 404 + centralized error handler                                     */
/* ------------------------------------------------------------------ */

app.use(notFoundHandler);
app.use(errorHandler);

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */

let startPromise = null;
let httpServer = null;
let shuttingDown = false;

/* DirectAdmin's LiteSpeed Node.js selector loads server.js with require()
 * from lsnode.js, redirects stdout to /dev/null and sends stderr to
 * stderr.log. Passenger loaders also manage the listening socket. */
function mainModuleFile() {
  if (require.main && require.main.filename) return require.main.filename;
  const main = process.mainModule && process.mainModule.filename;
  return main || '';
}

function isLiteSpeedRuntime() {
  return typeof global.LsNode !== 'undefined' ||
    Boolean(process.env.LSNODE_STARTUP_FILE) ||
    Boolean(process.env.LSNODE_SOCKET) ||
    /(^|[\\/])lsnode\.js$/i.test(mainModuleFile());
}

function isPassengerRuntime() {
  /* A non-numeric PORT (socket path) is only produced by Passenger-style
   * socket activation. */
  return typeof env.PORT === 'string' ||
    Boolean(process.env.PASSENGER_BASE_URI ||
      process.env.PASSENGER_APP_ENV ||
      process.env.PASSENGER_INSTANCE_REGISTRY_DIR ||
      process.env.PASSENGER_SPAWN_METHOD) ||
    /(^|[\\/])passenger/i.test(mainModuleFile());
}

function isHostingRuntime() {
  return isLiteSpeedRuntime() || isPassengerRuntime();
}

function logStartup(message) {
  logger.info(message);
  if (isHostingRuntime()) console.error('[startup] ' + message);
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  const message = 'Received ' + signal + ' - shutting down gracefully (mode: ' +
    (getSupabaseState().reachable ? 'live Neon database' : 'in-memory') + ')';
  logger.info(message);
  if (isHostingRuntime()) console.error('[shutdown] ' + message);

  if (!httpServer || !httpServer.listening) {
    process.exit(0);
    return;
  }

  const force = setTimeout(function () {
    logger.error('Graceful shutdown timed out after 10s; forcing exit');
    process.exit(1);
  }, 10000);
  force.unref();

  httpServer.close(function (err) {
    clearTimeout(force);
    if (err) {
      logger.error('Error while closing HTTP server: ' + ((err && err.message) || err));
      process.exit(1);
      return;
    }
    process.exit(0);
  });
  if (typeof httpServer.closeIdleConnections === 'function') httpServer.closeIdleConnections();
}

process.once('SIGTERM', function () { shutdown('SIGTERM'); });
process.once('SIGINT', function () { shutdown('SIGINT'); });

/* Keep the process alive on stray async errors instead of crashing the
 * portal for every user; the request that triggered it already received (or
 * will receive) its own error response from the route error handler. */
process.on('unhandledRejection', function (reason) {
  const detail = (reason && reason.stack) || (reason && reason.message) || String(reason);
  logger.error('Unhandled promise rejection: ' + detail);
});
process.on('uncaughtException', function (err) {
  const detail = (err && err.stack) || (err && err.message) || String(err);
  logger.error('Uncaught exception: ' + detail);
});

/**
 * Initialize Supabase and bind the HTTP listener.
 *
 * Startup must not depend on `require.main === module`: LiteSpeed's lsnode.js
 * loads this file with require(startupFile), so require.main is lsnode.js.
 * lsnode.js replaces http.Server.prototype.listen, binds the LiteSpeed socket
 * and ignores the port argument; `env.PORT` is used only for direct runs such
 * as `node server.js` and local development. Under Passenger, `env.PORT` may
 * be a TCP port or a Unix socket path; `app.listen(env.PORT)` accepts both.
 */
function start() {
  if (startPromise) return startPromise;

  startPromise = (async function () {
    await initSupabase();
    return new Promise(function (resolve, reject) {
      const port = env.PORT;
      const listenLabel = typeof port === 'string'
        ? 'Unix socket ' + port
        : (isLiteSpeedRuntime() ? 'LiteSpeed socket' : 'http://localhost:' + port);
      let server;
      try {
        server = app.listen(port, function () {
          httpServer = server;
          logStartup(
            env.APP_NAME + ' backend running on ' +
            listenLabel +
            ' (mode: ' + (getSupabaseState().reachable ? 'live Neon database' : 'in-memory') +
            ', NardoPay: ' + (nardoPayConfigured() ? 'configured' : 'not-configured') +
            ', PandoraPay: ' + (pandoraPayConfigured() ? 'configured' : 'not-configured') +
            ', SMS: ' + sms.getMode() + ')'
          );
          const rootDupWarning = publicRootDuplicateWarning();
          if (rootDupWarning) {
            logger.warn(rootDupWarning);
            if (isHostingRuntime()) console.error('[startup] WARNING: ' + rootDupWarning);
          }
          resolve(server);
        });
      } catch (err) {
        logger.error('Server failed to start: ' + ((err && err.message) || err));
        if (isHostingRuntime()) console.error('[startup] Server failed to start: ' + ((err && err.message) || err));
        reject(err);
        return;
      }
      server.once('error', function (err) {
        const detail = (err && err.message) || String(err);
        logger.error('Server failed to start: ' + detail);
        if (isHostingRuntime()) console.error('[startup] Server failed to start: ' + detail);
        reject(err);
      });
    });
  })();

  /* Clear the cached promise if the listener was never bound so a later
   * start() call can retry (useful in local development and tests). */
  startPromise.catch(function () {
    if (!httpServer) startPromise = null;
  });
  return startPromise;
}

/* Auto-start both when run directly (`node server.js`) and when loaded by
 * LiteSpeed's lsnode.js via require(). Set SCHOOLAR_NO_AUTOSTART=1 only for
 * tests that need to require the Express app without binding a listener. */
const autoStartDisabled = /^(1|true|yes)$/i.test(String(process.env.SCHOOLAR_NO_AUTOSTART || ''));
if (require.main === module || !autoStartDisabled) {
  start().catch(function (err) {
    const message = 'Schoolar Hub failed to start: ' + ((err && err.stack) || err);
    logger.error(message);
    console.error(message);
    process.exit(1);
  });
}

module.exports = { app, start };
