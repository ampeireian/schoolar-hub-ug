'use strict';

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bodyParser = require('body-parser');

const env = require('./config/env');
const { initSupabase, getSupabaseState } = require('./supabase');
const momo = require('./momoService');
const sms = require('./smsService');
const { logger, httpLogger } = require('./middleware/logger');
const { apiLimiter, authLimiter, paymentLimiter, chatLimiter, quizLimiter, writeLimiter } = require('./middleware/security');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

const authRoutes = require('./routes/auth');
const quizRoutes = require('./routes/quiz');
const paymentRoutes = require('./routes/payment');
const userRoutes = require('./routes/users');
const chatRoutes = require('./routes/chat');
const adminLockRoutes = require('./routes/adminLock');
const schoolRoutes = require('./routes/schools');
const dashboardRoutes = require('./routes/dashboard');
const reportRoutes = require('./routes/reports');
const walletRoutes = require('./routes/wallets');

const app = express();
app.disable('x-powered-by');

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

app.use(bodyParser.json({ limit: '512kb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '512kb' }));
app.use(httpLogger());

/* ------------------------------------------------------------------ */
/* Health check (never probes Supabase per request)                    */
/* ------------------------------------------------------------------ */

app.get('/api/health', function (req, res) {
  const state = getSupabaseState();
  const databaseStatus = state.reachable ? 'up' : (state.configured ? 'fallback' : 'not-configured');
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
      momo: {
        status: momo.isMoMoConfigured() ? 'configured' : 'simulated',
        environment: env.MTN_TARGET_ENVIRONMENT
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
app.use('/api/quiz', quizRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/users', userRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/admin/lock', adminLockRoutes);
app.use('/api/schools', schoolRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/wallet', walletRoutes);

/* ------------------------------------------------------------------ */
/* Static SPA                                                          */
/* ------------------------------------------------------------------ */

const publicDir = path.join(__dirname, 'public');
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
        (getSupabaseState().reachable ? 'live database' : 'in-memory') + ', MoMo: ' + momo.getMode() +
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
