'use strict';

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bodyParser = require('body-parser');

const env = require('./config/env');
const { initSupabase, getSupabaseState } = require('./supabase');
const sms = require('./smsService');
const { logger, httpLogger } = require('./middleware/logger');
const { apiLimiter, authLimiter, paymentLimiter, chatLimiter, quizLimiter, writeLimiter } = require('./middleware/security');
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
app.disable('x-powered-by');

function nardoPayConfigured() {
  return Boolean(env.NARDOPAY_API_KEY && env.NARDOPAY_CREATE_LINK_URL && env.NARDOPAY_WEBHOOK_SECRET);
}

function nardoSubscriptionConfigured() {
  return Boolean(env.NARDOPAY_SUBSCRIPTION_API_KEY && env.NARDOPAY_SUBSCRIPTION_LINK_URL &&
    env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET);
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
      scriptSrc: ["'self'"],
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
/* Super-admin data tools: authenticate first, then allow bounded higher body
 * limits for CSV (1 MB) and whole-school JSON backups (4 MB). */
app.use('/api/admin/data', requireAuth, requireRole('ADMIN'));
app.use('/api/admin/data/users/import', bodyParser.json({ limit: '1mb' }));
app.use('/api/admin/data/schools/import', bodyParser.json({ limit: '4mb' }));

app.use(bodyParser.json({ limit: '512kb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '512kb' }));
app.use(httpLogger());

/* ------------------------------------------------------------------ */
/* Health check (never probes Supabase per request)                    */
/* ------------------------------------------------------------------ */

app.get('/api/health', function (req, res) {
  const state = getSupabaseState();
  const databaseStatus = state.reachable ? 'up' : (state.configured ? 'fallback' : 'not-configured');
  const nardoConfigured = nardoPayConfigured();
  res.json({
    status: 'healthy',
    name: env.APP_NAME,
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    environment: env.NODE_ENV,
    mode: state.reachable ? 'live' : 'in-memory',
    checks: {
      database: {
        status: databaseStatus,
        type: 'Supabase',
        message: state.reachable
          ? 'Connected to Supabase'
          : (state.configured ? 'Unreachable - serving from in-memory fallback store' : 'Not configured - serving from blank in-memory store')
      },
      nardoPay: {
        status: nardoConfigured ? 'configured' : 'not-configured',
        provider: 'NardoPay',
        mode: nardoConfigured ? 'live' : 'disabled'
      },
      subscription: {
        status: nardoSubscriptionConfigured() ? 'configured' : 'not-configured',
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
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.get('/favicon.ico', function (req, res) {
  res.type('image/svg+xml').sendFile(path.join(publicDir, 'favicon.svg'));
});

/* ------------------------------------------------------------------ */
/* 404 + centralized error handler                                     */
/* ------------------------------------------------------------------ */

app.use(notFoundHandler);
app.use(errorHandler);

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */

async function start() {
  await initSupabase();
  return new Promise(function (resolve, reject) {
    const server = app.listen(env.PORT, function () {
      logger.info(env.APP_NAME + ' backend running on http://localhost:' + env.PORT + ' (mode: ' +
        (getSupabaseState().reachable ? 'live database' : 'in-memory') + ', NardoPay: ' +
        (nardoPayConfigured() ? 'configured' : 'not-configured') +
        ', SMS: ' + sms.getMode() + ')');
      resolve(server);
    });
    server.on('error', function (err) {
      logger.error('Server failed to start: ' + err.message);
      reject(err);
    });
  });
}

if (require.main === module) {
  start().catch(function (err) {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { app, start };
