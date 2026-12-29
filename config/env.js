'use strict';

const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env') });

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/* LISTEN TARGET
 * PORT may be a numeric TCP port (local runs; LiteSpeed's lsnode.js intercepts
 * app.listen) or a Unix socket path supplied by Passenger. Preserve either. */
function parseListenTarget(value, fallback) {
  const raw = clean(value);
  if (!raw) return fallback;
  if (raw.indexOf('/') !== -1 || raw.indexOf('\\') !== -1) return raw;
  const port = parseInt(raw, 10);
  return Number.isFinite(port) && port > 0 && port < 65536 ? port : fallback;
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function parseOrigins(value) {
  const raw = clean(value);
  if (!raw || raw === '*') return [];
  return raw.split(',').map(function (item) { return item.trim(); }).filter(Boolean);
}

const tokenSecret = clean(process.env.TOKEN_SECRET) || crypto.randomBytes(48).toString('hex');

const NARDO_CREATE_LINK_API_URL = 'https://mczqwqsvumfsneoknlep.supabase.co/functions/v1/create-payment-link-api';
const nardoConfigWarnings = [];

/* NardoPay's create-payment-link API is a Supabase function. Public /p/...
 * storefront URLs cannot create checkout links (they only render a static
 * page), so reject them early instead of silently returning a broken link. */
function resolveNardoLinkUrl(value, name) {
  const raw = clean(value);
  if (!raw) return NARDO_CREATE_LINK_API_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (err) {
    nardoConfigWarnings.push(name + ' is not a valid URL; using the NardoPay create-payment-link API instead.');
    return NARDO_CREATE_LINK_API_URL;
  }
  const isHttp = parsed.protocol === 'https:' || parsed.protocol === 'http:';
  const isStorefront = /(^|\.)nardopay\.com$/i.test(parsed.hostname) && /^\/p(?:\/|$)/i.test(parsed.pathname);
  if (!isHttp || isStorefront) {
    nardoConfigWarnings.push(name + ' points to a NardoPay storefront page instead of the create-payment-link API; using ' + NARDO_CREATE_LINK_API_URL + ' instead.');
    return NARDO_CREATE_LINK_API_URL;
  }
  return raw;
}

/* NardoPay API keys carry their mode: np_live_... creates live checkouts and
 * webhooks must report livemode: true; np_test_... must report livemode: false. */
function nardoLivemodeForKey(apiKey) {
  const key = clean(apiKey);
  if (/^np_live_/i.test(key)) return true;
  if (/^np_test_/i.test(key)) return false;
  return null;
}

/* PandoraPay mobile-money collections (optional second deposit provider).
 * Its API is a single documented endpoint: POST /transactions/mobile-money.
 * Webhooks are unsigned, so Schoolar Hub requires a shared secret in the
 * callback URL query string (PANDORAPAY_WEBHOOK_TOKEN) in addition to
 * matching the stored reference and amount. */
const PANDORAPAY_API_URL_DEFAULT = 'https://api.pandorapayments.com/v1/transactions/mobile-money';
const PANDORAPAY_WEBHOOK_URL_DEFAULT = 'https://schoolarhubug.com/api/payments/pandora-webhook';
const pandoraConfigWarnings = [];

function resolvePandoraUrl(value, name, fallback) {
  const raw = clean(value);
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('protocol');
    return raw;
  } catch (err) {
    pandoraConfigWarnings.push(name + ' is not a valid http(s) URL; using ' + fallback + '.');
    return fallback;
  }
}

if (nardoConfigWarnings.length) {
  nardoConfigWarnings.forEach(function (warning) { console.warn('[config] ' + warning); });
}
if (pandoraConfigWarnings.length) {
  pandoraConfigWarnings.forEach(function (warning) { console.warn('[config] ' + warning); });
}

const env = {
  PORT: parseListenTarget(process.env.PORT, 3000),
  NODE_ENV: clean(process.env.NODE_ENV) || 'development',
  CORS_ORIGINS: parseOrigins(process.env.CORS_ORIGIN),

  /* Signed session token settings */
  TOKEN_SECRET: tokenSecret,
  TOKEN_TTL_SECONDS: Math.max(300, parseInt(process.env.TOKEN_TTL_SECONDS, 10) || 43200),

  /* Private first-run super administrator bootstrap (never exposed by the API) */
  BOOTSTRAP_ADMIN_NAME: clean(process.env.BOOTSTRAP_ADMIN_NAME) || 'Platform Administrator',
  BOOTSTRAP_ADMIN_EMAIL: clean(process.env.BOOTSTRAP_ADMIN_EMAIL).toLowerCase(),
  BOOTSTRAP_ADMIN_PASSWORD: clean(process.env.BOOTSTRAP_ADMIN_PASSWORD),

  /* Local development only: return password reset codes in the API response. */
  EXPOSE_RESET_CODE: parseBool(process.env.EXPOSE_RESET_CODE, false),

  /* Neon PostgreSQL connection (pooled URL for the app, direct URL for migrations) */
  DATABASE_URL: clean(process.env.DATABASE_URL),
  DATABASE_URL_UNPOOLED: clean(process.env.DATABASE_URL_UNPOOLED),

  APP_NAME: clean(process.env.APP_NAME) || 'Schoolar Hub UG',
  SUPPORT_EMAIL: clean(process.env.SUPPORT_EMAIL) || 'schoolarhubug@gmail.com',

  /* Public site origin and host-based subdomain routing.
   * Subdomain pages are served at the subdomain root; links back to login,
   * dashboards, assets and legal pages use the canonical apex origin. */
  APP_BASE_URL: (clean(process.env.APP_BASE_URL) || 'https://schoolarhubug.com').replace(/\/+$/, ''),
  SCHOOLS_HOST: (clean(process.env.SCHOOLS_HOST) || 'schools.schoolarhubug.com').toLowerCase(),
  PARTNERSHIP_HOST: (clean(process.env.PARTNERSHIP_HOST) || 'partnership.schoolarhubug.com').toLowerCase(),
  PAYMENTS_HOST: (clean(process.env.PAYMENTS_HOST) || 'payments.schoolarhubug.com').toLowerCase(),

  /* Public forms relay to FormSubmit.co, with direct server mail delivery
   * (sendmail) as the primary transport when available. */
  FORM_SUBMIT_URL: clean(process.env.FORM_SUBMIT_URL) || 'https://formsubmit.co/ajax/schoolarhubug@gmail.com',
  PUBLIC_FORM_MAIL_TO: clean(process.env.PUBLIC_FORM_MAIL_TO) || clean(process.env.SUPPORT_EMAIL) || 'schoolarhubug@gmail.com',
  PUBLIC_FORM_MAIL_FROM: clean(process.env.PUBLIC_FORM_MAIL_FROM) || 'no-reply@schoolarhubug.com',
  SENDMAIL_PATH: clean(process.env.SENDMAIL_PATH) || '/usr/sbin/sendmail',
  PUBLIC_FORM_MAIL_TRANSPORT: clean(process.env.PUBLIC_FORM_MAIL_TRANSPORT).toLowerCase() || 'auto',

  /* Yoola SMS (OTP delivery for password reset and phone verification). */
  YOOLA_API_KEY: clean(process.env.YOOLA_API_KEY),
  YOOLA_BASE_URL: (clean(process.env.YOOLA_BASE_URL) || 'https://yoolasms.com/api/v1').replace(/\/+$/, ''),
  YOOLA_SENDER_ID: clean(process.env.YOOLA_SENDER_ID) || 'YoolaSMS',
  YOOLA_TIMEOUT_MS: Math.max(2000, Math.min(30000, parseInt(process.env.YOOLA_TIMEOUT_MS, 10) || 12000)),
  YOOLA_SANDBOX: parseBool(process.env.YOOLA_SANDBOX, false),
  /* Local/test only: do not call Yoola at all; pair with EXPOSE_RESET_CODE=true. */
  YOOLA_SIMULATE: parseBool(process.env.YOOLA_SIMULATE, false),
  OTP_TTL_MINUTES: Math.max(1, Math.min(60, parseInt(process.env.OTP_TTL_MINUTES, 10) || 10)),
  OTP_RESEND_COOLDOWN_SECONDS: Math.max(0, Math.min(600, parseInt(process.env.OTP_RESEND_COOLDOWN_SECONDS, 10) || 60)),

  /* NardoPay payment aggregator (deposits only; withdrawals are recorded manually). */
  NARDOPAY_API_KEY: clean(process.env.NARDOPAY_API_KEY),
  NARDOPAY_CREATE_LINK_URL: resolveNardoLinkUrl(process.env.NARDOPAY_CREATE_LINK_URL, 'NARDOPAY_CREATE_LINK_URL'),
  NARDOPAY_WEBHOOK_SECRET: clean(process.env.NARDOPAY_WEBHOOK_SECRET),
  NARDOPAY_WEBHOOK_URL: clean(process.env.NARDOPAY_WEBHOOK_URL) || 'https://schoolarhubug.com/api/payments/nardo-webhook',
  NARDOPAY_CONFIG_WARNINGS: nardoConfigWarnings,

  /* NardoPay fixed parent term subscription (unlocks parent + linked students
   * while the platform is locked). Only parents pay. */
  NARDOPAY_SUBSCRIPTION_API_KEY: clean(process.env.NARDOPAY_SUBSCRIPTION_API_KEY),
  NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET: clean(process.env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET),
  NARDOPAY_SUBSCRIPTION_WEBHOOK_URL: clean(process.env.NARDOPAY_SUBSCRIPTION_WEBHOOK_URL) ||
    'https://schoolarhubug.com/api/payments/nardo-subscription-webhook',
  NARDOPAY_SUBSCRIPTION_LINK_URL: resolveNardoLinkUrl(process.env.NARDOPAY_SUBSCRIPTION_LINK_URL, 'NARDOPAY_SUBSCRIPTION_LINK_URL'),
  SUBSCRIPTION_FEE_UGX: Math.max(1, Math.round(Number(process.env.SUBSCRIPTION_FEE_UGX) || 5000)),
  SUBSCRIPTION_TERM_DAYS: Math.max(1, Math.min(366, parseInt(process.env.SUBSCRIPTION_TERM_DAYS, 10) || 120)),

  /* PandoraPay mobile-money collections (UGX deposits only; subscriptions
   * stay on NardoPay because PandoraPay has no hosted checkout). */
  PANDORAPAY_API_KEY: clean(process.env.PANDORAPAY_API_KEY),
  PANDORAPAY_API_URL: resolvePandoraUrl(process.env.PANDORAPAY_API_URL, 'PANDORAPAY_API_URL', PANDORAPAY_API_URL_DEFAULT),
  PANDORAPAY_WEBHOOK_TOKEN: clean(process.env.PANDORAPAY_WEBHOOK_TOKEN),
  PANDORAPAY_WEBHOOK_URL: resolvePandoraUrl(process.env.PANDORAPAY_WEBHOOK_URL, 'PANDORAPAY_WEBHOOK_URL', PANDORAPAY_WEBHOOK_URL_DEFAULT),
  PANDORAPAY_CONFIG_WARNINGS: pandoraConfigWarnings
};

/* Helper used by payment routes to validate create-link responses and webhook
 * livemode flags against the API key mode. */
env.nardoLivemodeForKey = nardoLivemodeForKey;

module.exports = env;