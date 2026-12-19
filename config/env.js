'use strict';

const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env') });

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parsePort(value, fallback) {
  const port = parseInt(value, 10);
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
const targetPhone = clean(process.env.MTN_TARGET_PHONE) || '0778212576';

const env = {
  PORT: parsePort(process.env.PORT, 3000),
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

  SUPABASE_URL: clean(process.env.SUPABASE_URL).replace(/\/+$/, ''),
  SUPABASE_ANON_KEY: clean(process.env.SUPABASE_ANON_KEY),
  SUPABASE_SERVICE_ROLE_KEY: clean(process.env.SUPABASE_SERVICE_ROLE_KEY),

  MTN_USER_ID: clean(process.env.MTN_USER_ID),
  MTN_API_KEY: clean(process.env.MTN_API_KEY),
  MTN_SUBSCRIPTION_KEY: clean(process.env.MTN_SUBSCRIPTION_KEY),

  /* Optional dedicated disbursement API user / key / subscription key. */
  MTN_DISBURSEMENT_USER_ID: clean(process.env.MTN_DISBURSEMENT_USER_ID),
  MTN_DISBURSEMENT_API_KEY: clean(process.env.MTN_DISBURSEMENT_API_KEY),
  MTN_DISBURSEMENT_SUBSCRIPTION_KEY: clean(process.env.MTN_DISBURSEMENT_SUBSCRIPTION_KEY),

  MTN_TARGET_ENVIRONMENT: clean(process.env.MTN_TARGET_ENVIRONMENT) || 'sandbox',
  MTN_TARGET_PHONE: targetPhone,

  APP_NAME: clean(process.env.APP_NAME) || 'Schoolar Hub UG',
  SUPPORT_EMAIL: clean(process.env.SUPPORT_EMAIL) || 'support@schoolarhubug.com',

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
  /* NardoPay payment aggregator */
  NARDOPAY_API_KEY: clean(process.env.NARDOPAY_API_KEY),
  NARDOPAY_WEBHOOK_SECRET: clean(process.env.NARDOPAY_WEBHOOK_SECRET),
  NARDOPAY_WEBHOOK_URL: clean(process.env.NARDOPAY_WEBHOOK_URL),
  NARDOPAY_CREATE_LINK_URL: clean(process.env.NARDOPAY_CREATE_LINK_URL),
  OTP_TTL_MINUTES: Math.max(1, Math.min(60, parseInt(process.env.OTP_TTL_MINUTES, 10) || 10)),
  OTP_RESEND_COOLDOWN_SECONDS: Math.max(0, Math.min(600, parseInt(process.env.OTP_RESEND_COOLDOWN_SECONDS, 10) || 60))
};

module.exports = env;
