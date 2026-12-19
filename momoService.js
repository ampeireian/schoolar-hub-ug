'use strict';

/**
 * MTN MoMo wrapper.
 *
 * Live mode:
 *  - Collections use MTN RequestToPay (`POST /collection/v1_0/requesttopay`),
 *    which sends a prompt to the payer's phone asking them to approve a debit
 *    from their MoMo wallet into the developer/platform MoMo account.
 *  - Disbursements use `POST /disbursement/v1_0/transfer` with the separate
 *    disbursement API user / subscription key, paying out from the
 *    developer/platform MoMo account (MTN_TARGET_PHONE) to the payee phone.
 *
 * When the relevant credentials are blank the service runs in simulated mode:
 * no network calls are made and no real money moves. Pending/confirmed state
 * for deposits is tracked by the server-side payment records in the database.
 */

const crypto = require('crypto');
const env = require('./config/env');

const apiBase = env.MTN_TARGET_ENVIRONMENT === 'production'
  ? 'https://proxy.momoapi.mtn.com'
  : 'https://sandbox.momodeveloper.mtn.com';

const collectionConfigured = Boolean(env.MTN_USER_ID && env.MTN_API_KEY && env.MTN_SUBSCRIPTION_KEY);

const disbursementUserId = env.MTN_DISBURSEMENT_USER_ID || env.MTN_USER_ID;
const disbursementApiKey = env.MTN_DISBURSEMENT_API_KEY || env.MTN_API_KEY;
const disbursementSubscriptionKey = env.MTN_DISBURSEMENT_SUBSCRIPTION_KEY || env.MTN_SUBSCRIPTION_KEY;
const disbursementConfigured = Boolean(disbursementUserId && disbursementApiKey && disbursementSubscriptionKey);

const DEFAULT_TARGET_PHONE_RAW = '0778212576';
const simulatedPayments = new Map();
const tokenCache = { collection: { token: null, expiresAt: 0 }, disbursement: { token: null, expiresAt: 0 } };

function isMoMoConfigured() {
  return collectionConfigured;
}

function isDisbursementConfigured() {
  return disbursementConfigured;
}

function getMode() {
  return collectionConfigured ? 'live' : 'simulated';
}

function getTargetPhone() {
  return normalizePhone(env.MTN_TARGET_PHONE || DEFAULT_TARGET_PHONE_RAW) || normalizePhone(DEFAULT_TARGET_PHONE_RAW);
}

/**
 * Normalise Ugandan phone numbers to 256XXXXXXXXX.
 */
function normalizePhone(input) {
  let digits = String(input === null || input === undefined ? '' : input).trim().replace(/[\s\-()]/g, '');
  if (!digits) return null;
  if (digits.charAt(0) === '+') digits = digits.slice(1);
  if (/^0\d{9}$/.test(digits)) digits = '256' + digits.slice(1);
  else if (/^\d{9}$/.test(digits)) digits = '256' + digits;
  return /^256\d{9}$/.test(digits) ? digits : null;
}

function httpError(message, status) {
  const err = new Error(message);
  err.status = status || 500;
  return err;
}

function makeReference(prefix) {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return prefix + '-' + stamp + '-' + rand;
}

function validUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function credentialsFor(kind) {
  if (kind === 'disbursement') {
    return {
      userId: disbursementUserId,
      apiKey: disbursementApiKey,
      subscriptionKey: disbursementSubscriptionKey,
      tokenPath: '/disbursement/token/'
    };
  }
  return {
    userId: env.MTN_USER_ID,
    apiKey: env.MTN_API_KEY,
    subscriptionKey: env.MTN_SUBSCRIPTION_KEY,
    tokenPath: '/collection/token/'
  };
}

async function liveToken(kind) {
  const cache = tokenCache[kind];
  if (cache.token && Date.now() < cache.expiresAt) return cache.token;
  const creds = credentialsFor(kind);
  const basic = Buffer.from(creds.userId + ':' + creds.apiKey).toString('base64');
  const res = await fetch(apiBase + creds.tokenPath, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + basic,
      'Ocp-Apim-Subscription-Key': creds.subscriptionKey
    },
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(function () { return {}; });
  if (!res.ok || !data.access_token) {
    throw httpError('MTN MoMo authentication failed. Please try again.', 502);
  }
  cache.token = data.access_token;
  cache.expiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 120) * 1000;
  return cache.token;
}

async function readError(res) {
  try {
    const text = await res.text();
    return text ? String(text).slice(0, 300) : '';
  } catch (err) {
    return '';
  }
}

/**
 * Collect a deposit from a payer's MoMo wallet using RequestToPay.
 */
async function initiateDeposit(options) {
  const opts = options || {};
  const phone = normalizePhone(opts.phone);
  if (!phone) throw httpError('Invalid Ugandan phone number. Use a format like 0700123456.', 400);

  const amount = Number(opts.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    throw httpError('Deposit amount must be greater than 0 and not more than UGX 10,000,000.', 400);
  }

  if (!collectionConfigured) {
    const referenceId = opts.reference || makeReference('SIM-DEP');
    const record = {
      referenceId: referenceId, userId: opts.userId, phone: phone, amount: amount,
      status: 'SUCCESSFUL', history: ['SUCCESSFUL'], mode: 'simulated',
      createdAt: new Date().toISOString(), completedAt: new Date().toISOString()
    };
    simulatedPayments.set(referenceId, record);
    return {
      referenceId: referenceId, status: record.status, mode: 'simulated', amount: amount, phone: phone,
      provider: 'MTN MoMo (simulated)'
    };
  }

  const referenceId = crypto.randomUUID();
  const token = await liveToken('collection');
  const res = await fetch(apiBase + '/collection/v1_0/requesttopay', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Reference-Id': referenceId,
      'X-Target-Environment': env.MTN_TARGET_ENVIRONMENT,
      'Ocp-Apim-Subscription-Key': env.MTN_SUBSCRIPTION_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      amount: String(amount),
      currency: 'UGX',
      externalId: opts.externalId || referenceId,
      payer: { partyIdType: 'MSISDN', partyId: phone },
      payerMessage: 'Schoolar Hub UG wallet deposit',
      payeeNote: 'Academic staking deposit'
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) {
    const text = await readError(res);
    throw httpError('MTN MoMo deposit could not be initiated.' + (text ? ' (' + res.status + ')' : ''), 502);
  }
  simulatedPayments.set(referenceId, {
    referenceId: referenceId, userId: opts.userId, phone: phone, amount: amount,
    status: 'PENDING', history: ['PENDING'], mode: 'live', createdAt: new Date().toISOString()
  });
  return { referenceId: referenceId, status: 'PENDING', mode: 'live', amount: amount, phone: phone, provider: 'MTN MoMo' };
}

/**
 * Check collection payment status with MTN (live) or the local simulated record.
 */
async function checkPaymentStatus(referenceId) {
  const ref = String(referenceId || '').trim();
  if (!ref) throw httpError('A payment reference is required.', 400);

  const local = simulatedPayments.get(ref);
  if (local && local.mode === 'simulated') {
    return {
      referenceId: local.referenceId, status: local.status, mode: 'simulated',
      amount: local.amount, phone: local.phone, history: local.history
    };
  }

  if (!collectionConfigured) throw httpError('Payment reference not found.', 404);
  if (!validUuid(ref)) throw httpError('Payment reference not found.', 404);

  const token = await liveToken('collection');
  const res = await fetch(apiBase + '/collection/v1_0/requesttopay/' + encodeURIComponent(ref), {
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Target-Environment': env.MTN_TARGET_ENVIRONMENT,
      'Ocp-Apim-Subscription-Key': env.MTN_SUBSCRIPTION_KEY
    },
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(function () { return {}; });
  if (!res.ok) throw httpError('Could not check the MoMo payment status.', 502);
  const rawStatus = String(data.status || 'PENDING').toUpperCase();
  const status = rawStatus === 'SUCCESSFUL' ? 'SUCCESSFUL' : (rawStatus === 'FAILED' || rawStatus === 'REJECTED' ? 'FAILED' : 'PENDING');

  if (local) {
    local.status = status;
    if (status === 'SUCCESSFUL') local.completedAt = new Date().toISOString();
  }
  return {
    referenceId: ref,
    status: status,
    mode: 'live',
    amount: data.amount !== undefined ? Number(data.amount) : (local ? local.amount : undefined),
    phone: local ? local.phone : undefined,
    raw: data
  };
}

/**
 * Send a withdrawal payout to a payee MoMo wallet from the developer account.
 */
async function requestWithdrawal(options) {
  const opts = options || {};
  const phone = normalizePhone(opts.phone);
  if (!phone) throw httpError('Invalid Ugandan phone number for withdrawal.', 400);
  const amount = Number(opts.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw httpError('Withdrawal amount must be greater than 0.', 400);

  const payoutSourcePhone = getTargetPhone();

  if (!disbursementConfigured) {
    const referenceId = opts.reference || makeReference('SIM-WDR');
    const record = {
      referenceId: referenceId, userId: opts.userId, phone: phone, amount: amount,
      status: 'SUCCESSFUL', history: ['SUCCESSFUL'], mode: 'simulated',
      payoutSourcePhone: payoutSourcePhone,
      createdAt: new Date().toISOString(), completedAt: new Date().toISOString()
    };
    simulatedPayments.set(referenceId, record);
    return {
      referenceId: referenceId, status: 'SUCCESSFUL', mode: 'simulated', amount: amount, phone: phone,
      payoutSourcePhone: payoutSourcePhone, provider: 'MTN MoMo (simulated)'
    };
  }

  const referenceId = crypto.randomUUID();
  const token = await liveToken('disbursement');
  const res = await fetch(apiBase + '/disbursement/v1_0/transfer', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Reference-Id': referenceId,
      'X-Target-Environment': env.MTN_TARGET_ENVIRONMENT,
      'Ocp-Apim-Subscription-Key': disbursementSubscriptionKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      amount: String(amount),
      currency: 'UGX',
      externalId: opts.reference || referenceId,
      payee: { partyIdType: 'MSISDN', partyId: phone },
      payerMessage: 'Schoolar Hub UG withdrawal',
      payeeNote: 'Schoolar Hub UG payout from ' + payoutSourcePhone
    }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) {
    const text = await readError(res);
    throw httpError('MTN MoMo withdrawal could not be initiated.' + (text ? ' (' + res.status + ')' : ''), 502);
  }
  simulatedPayments.set(referenceId, {
    referenceId: referenceId, userId: opts.userId, phone: phone, amount: amount,
    status: 'PENDING', history: ['PENDING'], mode: 'live',
    payoutSourcePhone: payoutSourcePhone, createdAt: new Date().toISOString()
  });
  return {
    referenceId: referenceId, status: 'PENDING', mode: 'live', amount: amount, phone: phone,
    payoutSourcePhone: payoutSourcePhone, provider: 'MTN MoMo'
  };
}

module.exports = {
  isMoMoConfigured,
  isCollectionConfigured: function () { return collectionConfigured; },
  isDisbursementConfigured,
  isConfigured: isMoMoConfigured,
  getMode,
  getTargetPhone,
  normalizePhone,
  initiateDeposit,
  checkPaymentStatus,
  requestWithdrawal,
  _simulatedPayments: simulatedPayments
};
