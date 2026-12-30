'use strict';

/**
 * Payments: NardoPay deposits, stored deposit status, direct manual withdrawal
 * recording and withdrawal-request review / manual payout recording.
 *
 * Fee model: an 8% developer fee applies to each transaction (deposits,
 * withdrawals and quiz settlements). Deposits credit the user's play balance
 * with the net amount after the 8% fee once NardoPay's signed webhook
 * confirms payment, which is credited to the platform (developer) wallet with
 * an idempotent DEV_FEE ledger entry.
 *
 * Withdrawals are paid outside the app (mobile money/cash) and recorded here
 * as paid manually with an optional transaction reference.
 *
 * Security: pending payments are stored server-side keyed by internal
 * reference id. Status checks and crediting only use server-stored metadata
 * (never client-supplied userId/amount), require the caller to own the
 * payment, and crediting is idempotent under a lock.
 */

const express = require('express');
const crypto = require('crypto');
const env = require('../config/env');
const {
  FEE_CONFIG,
  sameValue,
  round2,
  publicUser,
  getUserById,
  findUserByPhone,
  listUsers,
  getWalletByUserId,
  ensureWalletForUser,
  updateWallet,
  createTransaction,
  listTransactionsByWalletId,
  listAllTransactions,
  createPayment,
  getPaymentByReference,
  getPaymentByProviderReference,
  getPaymentByProviderReceiptReference,
  getPaymentByProviderLinkId,
  getPaymentByProviderLinkCode,
  updatePaymentByReference,
  listAllPayments,
  createPaymentReceipt,
  getPaymentReceiptByHash,
  getPaymentReceiptByPaymentReference,
  updatePaymentReceipt,
  deletePaymentReceipt,
  createSubscription,
  getSubscriptionByReference,
  getSubscriptionByProviderReference,
  updateSubscriptionByReference,
  withLockDb,
  creditDepositOnce,
  hashResetCode,
  safeEqualHex,
  createActionVerification,
  getLatestActionVerification,
  incrementActionVerificationAttempts,
  markActionVerificationVerified,
  deleteActionVerification,
  createDepositConfirmation,
  getLatestDepositConfirmation,
  listDepositConfirmationsByReferences,
  incrementDepositConfirmationAttempts,
  markDepositConfirmationConfirmed,
  deleteDepositConfirmation,
  createManualDepositGrant,
  getActiveManualDepositGrant,
  applyManualDeposit,
  listManualDeposits,
  revokeWalletFunds,
  listWalletRevocations,
  createAdminAuditLog
} = require('../supabase');
const { computeDeveloperFee, sourceField, sourceLabel } = require('../walletService');
const sms = require('../smsService');
const { requireAuth, requireRole, optionalAuth } = require('../middleware/auth');
const { normalizeUgandaPhone, validateWithdrawal } = require('../middleware/validation');
const receiptScanner = require('../receiptScanner');
const receiptDocument = require('../receiptDocument');
const {
  subscriptionAmount,
  termForDate,
  expiryForDate,
  getSubscriptionGateState
} = require('../subscriptionService');
const usersRouter = require('./users');

const router = express.Router();

function httpError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function nardoPayConfigured() {
  return Boolean(env.NARDOPAY_API_KEY && env.NARDOPAY_CREATE_LINK_URL && env.NARDOPAY_WEBHOOK_SECRET);
}

function nardoSubscriptionConfigured() {
  return Boolean(env.NARDOPAY_SUBSCRIPTION_API_KEY && env.NARDOPAY_SUBSCRIPTION_LINK_URL &&
    env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET);
}

function paymentProviderName(payment) {
  const raw = String((payment && payment.provider) || '').trim();
  if (/nardo/i.test(raw)) return 'NardoPay';
  return raw || 'NardoPay';
}

function canManageWallet(caller, target) {
  if (!caller || !target) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (sameValue(caller.id, target.id)) return true;
  if (role === 'PARENT') return sameValue(target.parent_id, caller.id);
  if (role === 'SCHOOL_ADMIN' || role === 'FINANCE_ADMIN') {
    return Boolean(caller.school_code && target.school_code && sameValue(caller.school_code, target.school_code));
  }
  return false;
}

function canViewPayment(caller, payment) {
  if (!caller || !payment) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (sameValue(payment.target_user_id, caller.id) || sameValue(payment.initiated_by, caller.id)) return true;
  return false;
}

function cleanReferenceInput(value) {
  if (value === undefined || value === null) return { value: '', error: null };
  const raw = String(value).trim();
  if (!raw) return { value: '', error: null };
  if (raw.length > 120) return { value: '', error: 'Transaction reference must be 120 characters or fewer.' };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { value: '', error: 'Transaction reference contains invalid characters.' };
  return { value: raw, error: null };
}

function requestOrigin(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'https';
  const host = forwardedHost || String(req.headers.host || '').trim();
  if (!host) return '';
  return proto + '://' + host;
}

function roleHomePath(role) {
  const normalized = String(role || '').toUpperCase();
  if (normalized === 'ADMIN') return '/admin.html';
  if (normalized === 'FINANCE_ADMIN') return '/finance.html';
  if (normalized === 'PARENT') return '/parent.html';
  if (normalized === 'STUDENT') return '/student.html';
  if (normalized === 'TEACHER') return '/teacher.html';
  if (normalized === 'SCHOOL_ADMIN') return '/school-admin.html';
  return '/index.html';
}

function safeRedirectUrl(value, origin, fallbackPath) {
  try {
    if (value) {
      const parsed = new URL(String(value));
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && origin && parsed.origin === origin) {
        return parsed.toString();
      }
    }
  } catch (err) { /* use fallback */ }
  return origin ? origin + fallbackPath : '';
}

function resolveWebhookUrl(req) {
  if (env.NARDOPAY_WEBHOOK_URL) return env.NARDOPAY_WEBHOOK_URL;
  const origin = requestOrigin(req);
  return origin ? origin + '/api/payments/nardo-webhook' : '';
}

function resolveSubscriptionWebhookUrl(req) {
  if (env.NARDOPAY_SUBSCRIPTION_WEBHOOK_URL) return env.NARDOPAY_SUBSCRIPTION_WEBHOOK_URL;
  const origin = requestOrigin(req);
  return origin ? origin + '/api/payments/nardo-subscription-webhook' : '';
}

function parseNullableLinkUrl(value) {
  if (!value) return '';
  try {
    const parsed = new URL(String(value));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.hostname === 'about' || parsed.href === 'about:blank') return '';
    return parsed.toString();
  } catch (err) {
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* NardoPay response + webhook validation helpers                      */
/* ------------------------------------------------------------------ */

function expectedNardoLivemode(apiKey) {
  if (typeof env.nardoLivemodeForKey === 'function') return env.nardoLivemodeForKey(apiKey);
  const key = String(apiKey || '').trim();
  if (/^np_live_/i.test(key)) return true;
  if (/^np_test_/i.test(key)) return false;
  return null;
}

function validateNardoLinkResponse(link, options) {
  const expectedCurrency = String((options && options.currency) || 'UGX').trim().toUpperCase();
  const returnedCurrency = String((link && link.currency) || '').trim().toUpperCase();
  if (!returnedCurrency) {
    return {
      ok: false,
      code: 'NARDO_CURRENCY_MISSING',
      message: 'NardoPay did not confirm the checkout currency, so checkout was stopped before any charge. Please try again or contact schoolarhubug@gmail.com.'
    };
  }
  if (returnedCurrency !== expectedCurrency) {
    return {
      ok: false,
      code: 'NARDO_CURRENCY_MISMATCH',
      message: 'NardoPay created a ' + returnedCurrency + ' checkout instead of ' + expectedCurrency +
        '. Nothing was charged. Set your NardoPay account currency to ' + expectedCurrency +
        ' or contact schoolarhubug@gmail.com.'
    };
  }
  const expectedLive = expectedNardoLivemode(options && options.apiKey);
  const returnedLive = link && typeof link.livemode === 'boolean' ? link.livemode : null;
  if (expectedLive !== null && returnedLive !== null && returnedLive !== expectedLive) {
    return {
      ok: false,
      code: 'NARDO_MODE_MISMATCH',
      message: 'NardoPay returned a ' + (returnedLive ? 'live' : 'test') + ' checkout while this server is configured for ' +
        (expectedLive ? 'live' : 'test') + ' payments. Nothing was charged. Check the NardoPay API key mode.'
    };
  }
  return { ok: true, code: null, message: '' };
}

function cleanText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function firstNonEmpty() {
  for (let i = 0; i < arguments.length; i += 1) {
    const value = cleanText(arguments[i]);
    if (value) return value;
  }
  return '';
}

function parseWebhookMetadata(eventData) {
  const metadataRaw = eventData && eventData.metadata;
  let metadata = metadataRaw;
  if (typeof metadataRaw === 'string') {
    try { metadata = JSON.parse(metadataRaw); } catch (e) { metadata = {}; }
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};
  return metadata;
}

function sameRefText(a, b) {
  return String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase();
}

function webhookLivemodeError(expectedLive, eventData) {
  if (expectedLive === null) return '';
  const actual = eventData && eventData.livemode;
  if (typeof actual !== 'boolean') return 'Webhook is missing the livemode flag.';
  if (actual !== expectedLive) {
    return 'Webhook livemode does not match this server\'s NardoPay key mode.';
  }
  return '';
}

function truncateForLog(value, max) {
  const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
  const limit = max || 180;
  return text.length > limit ? text.slice(0, limit - 3) + '...' : text;
}

function safeWebhookLog(scope, level, message, details) {
  let suffix = '';
  if (details && typeof details === 'object') {
    try { suffix = ' ' + JSON.stringify(details); } catch (e) { suffix = ''; }
  }
  const line = '[nardo-' + scope + '] ' + message + suffix;
  if (level === 'error') console.error(line);
  else console.warn(line);
}

async function lookupPaymentAnyReference(rawRef, allowUppercase) {
  const ref = cleanText(rawRef);
  if (!ref) return null;
  let payment = await getPaymentByReference(ref);
  if (!payment && allowUppercase) payment = await getPaymentByReference(ref.toUpperCase());
  if (!payment) payment = await getPaymentByProviderReference(ref);
  if (!payment) payment = await getPaymentByProviderReceiptReference(ref);
  if (!payment) payment = await getPaymentByProviderLinkId(ref);
  if (!payment) payment = await getPaymentByProviderLinkCode(ref);
  return payment;
}

async function resolvePaymentForWebhook(info, transactionId) {
  const matches = [];
  function addMatch(payment, via) {
    if (!payment) return;
    const id = String(payment.reference_id);
    if (!matches.some(function (m) { return String(m.payment.reference_id) === id; })) {
      matches.push({ payment: payment, via: via });
    }
  }
  if (info.explicitRef) addMatch(await lookupPaymentAnyReference(info.explicitRef, true), 'reference');
  if (info.eventRef) {
    addMatch(await lookupPaymentAnyReference(info.eventRef, false), 'event_reference');
    const stripped = info.eventRef.replace(/^nardo[_-]/i, '');
    if (stripped && stripped !== info.eventRef) {
      addMatch(await lookupPaymentAnyReference(stripped, true), 'stripped_reference');
    }
  }
  const linkCandidates = Array.isArray(info.linkCandidates) ? info.linkCandidates : [];
  for (let i = 0; i < linkCandidates.length; i += 1) {
    addMatch(await lookupPaymentAnyReference(linkCandidates[i], false), 'link_id');
  }
  if (!matches.length && transactionId) {
    addMatch(await getPaymentByProviderReference(transactionId), 'transaction_id');
  }
  if (matches.length > 1) {
    return {
      conflict: true,
      payment: null,
      matches: matches.map(function (m) { return { referenceId: m.payment.reference_id, via: m.via }; })
    };
  }
  return { conflict: false, payment: matches.length ? matches[0].payment : null, via: matches.length ? matches[0].via : null };
}

async function lookupSubscriptionAnyReference(rawRef, allowUppercase) {
  const ref = cleanText(rawRef);
  if (!ref) return null;
  let record = await getSubscriptionByReference(ref);
  if (!record && allowUppercase) record = await getSubscriptionByReference(ref.toUpperCase());
  if (!record) record = await getSubscriptionByProviderReference(ref);
  return record;
}

async function resolveSubscriptionForWebhook(info, transactionId) {
  const matches = [];
  function addMatch(record, via) {
    if (!record) return;
    const id = String(record.reference_id);
    if (!matches.some(function (m) { return String(m.record.reference_id) === id; })) {
      matches.push({ record: record, via: via });
    }
  }
  if (info.explicitRef) addMatch(await lookupSubscriptionAnyReference(info.explicitRef, true), 'reference');
  if (info.eventRef) {
    addMatch(await lookupSubscriptionAnyReference(info.eventRef, false), 'event_reference');
    const stripped = info.eventRef.replace(/^nardo[_-]/i, '');
    if (stripped && stripped !== info.eventRef) {
      addMatch(await lookupSubscriptionAnyReference(stripped, true), 'stripped_reference');
    }
  }
  if (!matches.length && transactionId) {
    addMatch(await getSubscriptionByProviderReference(transactionId), 'transaction_id');
  }
  if (matches.length > 1) {
    return {
      conflict: true,
      record: null,
      matches: matches.map(function (m) { return { referenceId: m.record.reference_id, via: m.via }; })
    };
  }
  return { conflict: false, record: matches.length ? matches[0].record : null, via: matches.length ? matches[0].via : null };
}

function paymentStatusGuidance(payment) {
  const status = String(payment.status || 'PENDING').toUpperCase();
  const credited = payment.credited === true && status === 'SUCCESSFUL';
  const provider = paymentProviderName(payment);
  const net = round2(Number(payment.net_amount !== undefined && payment.net_amount !== null
    ? payment.net_amount : Number(payment.amount || 0)));
  const ref = String(payment.reference_id || '');
  if (credited) {
    return {
      code: 'PAYMENT_CREDITED',
      message: 'Payment confirmed by ' + provider + '. ' + formatUgxAmount(net) + ' was added to the play balance.',
      nextStep: 'Download your receipt for your records. You can find it in the deposit list below.'
    };
  }
  if (status === 'FAILED') {
    return {
      code: 'PAYMENT_FAILED',
      message: provider + ' did not complete this payment. Your wallet was not credited.',
      nextStep: 'If money left your ' + provider + ' account, upload your ' + provider + ' receipt with reference ' + ref +
        ' or email schoolarhubug@gmail.com with that reference so we can verify it.'
    };
  }
  if (status === 'SUCCESSFUL' && !credited) {
    return {
      code: 'PAYMENT_CREDIT_PENDING',
      message: provider + ' reported this payment, but the wallet credit has not been recorded yet.',
      nextStep: 'Do not pay again. Wait a minute and check again, or email schoolarhubug@gmail.com with reference ' + ref + '.'
    };
  }
  return {
    code: 'PAYMENT_PENDING',
    message: provider + ' has not confirmed this payment yet. Your wallet is unchanged.',
    nextStep: 'If you completed payment, wait a minute and check again. If you were debited, upload your ' + provider + ' receipt with reference ' +
      ref + ' or email schoolarhubug@gmail.com with that reference. Do not pay twice.'
  };
}

async function canViewPaymentForCaller(caller, payment) {
  if (canViewPayment(caller, payment)) return true;
  if (!caller || !payment) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role !== 'FINANCE_ADMIN') return false;
  const owner = await getUserById(payment.target_user_id);
  return Boolean(caller.school_code && owner && owner.school_code && sameValue(caller.school_code, owner.school_code));
}

async function markPaymentFailed(referenceId) {
  try {
    await updatePaymentByReference(referenceId, {
      status: 'FAILED',
      completed_at: new Date().toISOString()
    });
  } catch (err) { /* best effort */ }
}

/* ================================================================== */
/* SMS deposit confirmation for NardoPay deposits                     */
/* Sends the friendly NP-... reference and a 6-digit confirmation     */
/* code to the payer's registered phone. Codes are stored only as     */
/* salted hashes with expiry and attempt limits. When the payer       */
/* confirms the code, the app checks the stored deposit status: a     */
/* PENDING deposit is credited once and marked SUCCESSFUL/complete;   */
/* an already credited deposit is left unchanged; a FAILED deposit    */
/* needs no SMS confirmation and is rejected. Crediting is idempotent */
/* with the signed NardoPay webhook and finance/admin reconciliation. */
/* ================================================================== */

const DEPOSIT_CONFIRMATION_MAX_ATTEMPTS = 5;

function canConfirmDeposit(caller, payment) {
  if (!caller || !payment) return false;
  return sameValue(payment.initiated_by, caller.id) || sameValue(payment.target_user_id, caller.id);
}

function depositConfirmationSummary(entry) {
  if (!entry) return null;
  return {
    phone: entry.phone_number ? sms.maskPhone(entry.phone_number) : null,
    sentAt: entry.created_at || null,
    expiresAt: entry.expires_at || null,
    confirmed: Boolean(entry.confirmed_at),
    confirmedAt: entry.confirmed_at || null
  };
}

async function sendDepositConfirmationCode(req, payment, options) {
  const opts = options || {};
  const reference = String(payment.reference_id || payment.referenceId || '').trim();
  const status = String(payment.status || 'PENDING').toUpperCase();
  if (status === 'FAILED') {
    return {
      sent: false,
      code: 'PAYMENT_FAILED',
      message: 'NardoPay did not complete this payment. A confirmation code cannot be sent for a failed deposit.'
    };
  }
  if (status === 'SUCCESSFUL' && payment.credited === true) {
    return {
      sent: false,
      code: 'PAYMENT_ALREADY_CREDITED',
      message: 'This deposit is already confirmed by NardoPay and credited. No confirmation code is needed.'
    };
  }
  const phone = normalizeUgandaPhone(req.user && req.user.phone_number);
  if (!phone) {
    return {
      sent: false,
      code: 'PHONE_REQUIRED',
      message: 'Add your own phone number in your profile before requesting an SMS deposit confirmation code.'
    };
  }
  const configured = sms.isSmsConfigured();
  if (!configured && !env.EXPOSE_RESET_CODE) {
    return {
      sent: false,
      code: 'SMS_NOT_CONFIGURED',
      message: 'SMS deposit confirmation is not configured on this platform yet.'
    };
  }
  const existing = await getLatestDepositConfirmation(reference, req.user.id);
  if (existing && existing.confirmed_at) {
    return Object.assign(depositConfirmationSummary(existing), {
      sent: false,
      alreadyConfirmed: true,
      code: 'DEPOSIT_ALREADY_CONFIRMED',
      message: 'Deposit ' + reference + ' is already confirmed by SMS.'
    });
  }
  if (existing && existing.created_at && !env.EXPOSE_RESET_CODE && !opts.ignoreCooldown) {
    const elapsed = Date.now() - new Date(existing.created_at).getTime();
    const cooldownMs = Number(env.OTP_RESEND_COOLDOWN_SECONDS || 0) * 1000;
    if (cooldownMs > 0 && elapsed < cooldownMs) {
      return Object.assign(depositConfirmationSummary(existing), {
        sent: true,
        cooldown: true,
        message: 'A confirmation code was sent to your registered phone recently. Please wait a moment before requesting another.',
        retryAfterSeconds: Math.ceil((cooldownMs - elapsed) / 1000)
      });
    }
  }
  const code = generateOtp();
  const expiresAt = otpExpiryIso();
  const entry = await createDepositConfirmation({
    paymentId: payment.id || null,
    referenceId: reference,
    userId: req.user.id,
    phoneNumber: phone,
    codeHash: hashResetCode(code),
    expiresAt: expiresAt
  });
  const payload = {
    sent: true,
    referenceId: reference,
    phone: sms.maskPhone(phone),
    delivery: configured ? 'sms' : 'dev',
    expiresAt: expiresAt,
    confirmed: false,
    message: 'Confirmation code sent by SMS to ' + sms.maskPhone(phone) + ' for deposit ' + reference + '.'
  };
  if (configured) {
    const sent = await sms.sendOtp(phone, 'deposit_confirmation', code, { reference: reference });
    if (!sent.ok) {
      await deleteDepositConfirmation(entry.id);
      return {
        sent: false,
        code: 'DEPOSIT_CONFIRMATION_SEND_FAILED',
        message: sent.error || 'Could not send the SMS right now. Please try again shortly.'
      };
    }
    if (sent.status === 'sandbox') payload.delivery = 'sandbox';
  }
  if (env.EXPOSE_RESET_CODE) payload.code = code;
  return payload;
}



/* ------------------------------------------------------------------ */
/* POST /api/payments/nardo-deposit (auth)                           */
/* Persists a pending payment, then creates a NardoPay checkout link. */
/* The wallet is credited only by a verified NardoPay webhook event.  */
/* ------------------------------------------------------------------ */
router.post('/nardo-deposit', requireAuth, async function (req, res, next) {
  try {
    if (!nardoPayConfigured()) {
      return res.status(503).json({ message: 'NardoPay is not configured. Set NARDOPAY_API_KEY, NARDOPAY_CREATE_LINK_URL and NARDOPAY_WEBHOOK_SECRET.' });
    }

    const body = req.body || {};
    if (body.userId === undefined || body.userId === null || String(body.userId).trim() === '') {
      return res.status(400).json({ message: 'A wallet user is required.' });
    }
    const target = await getUserById(body.userId);
    if (!target) return res.status(404).json({ message: 'Wallet user not found.' });
    if (!canManageWallet(req.user, target)) {
      return res.status(403).json({ message: 'You cannot deposit into this wallet.' });
    }

    const amount = round2(Number(body.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
      return res.status(400).json({ message: 'Deposit amount must be greater than 0 and not more than UGX 10,000,000.' });
    }
    const currency = String(body.currency || 'UGX').trim().toUpperCase();
    if (currency !== 'UGX') {
      return res.status(400).json({ message: 'Only UGX wallet deposits are supported.' });
    }
    if (target.approved === false) {
      return res.status(400).json({ message: 'This account is still pending approval.' });
    }

    const fee = computeDeveloperFee(amount);
    const net = round2(amount - fee);
    if (!(net > 0)) {
      return res.status(400).json({ message: 'Deposit amount is too small after the ' + FEE_CONFIG.developerFeePercent + '% developer fee.' });
    }

    const reference = 'NP-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const origin = requestOrigin(req);
    const redirectUrl = safeRedirectUrl(
      body.redirectUrl !== undefined ? body.redirectUrl : body.redirect_url,
      origin,
      roleHomePath(req.user.role) + '?payment=return&reference=' + encodeURIComponent(reference)
    );
    const webhookUrl = resolveWebhookUrl(req);
    if (!webhookUrl) {
      return res.status(503).json({ message: 'NardoPay webhook URL is not configured.' });
    }

    const paymentRecord = await createPayment({
      reference_id: reference,
      target_user_id: target.id,
      initiated_by: req.user.id,
      amount: amount,
      fee: fee,
      net_amount: net,
      phone: null,
      status: 'PENDING',
      mode: 'live',
      credited: false,
      provider: 'NardoPay',
      currency: currency
    });

    /* Create-link accepts only documented fields; reference and customer IDs
     * travel in metadata (top-level client_reference_id/customer_id/success_url
     * belong to the other checkout-session API and are ignored/rejected here). */
    const payload = {
      link_type: 'payment',
      product_name: 'Schoolar Hub UG Wallet Deposit',
      amount_mode: 'fixed',
      amount: amount,
      currency: currency,
      description: 'Schoolar Hub UG wallet deposit (' + reference + ')',
      webhook_url: webhookUrl,
      redirect_url: redirectUrl,
      metadata: {
        user_id: target.id,
        customer_id: String(target.id),
        deposit_reference: reference,
        client_reference_id: reference
      }
    };

    let linkResponse;
    try {
      linkResponse = await fetch(env.NARDOPAY_CREATE_LINK_URL, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + env.NARDOPAY_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify(payload)
      });
    } catch (fetchErr) {
      await markPaymentFailed(reference);
      return res.status(502).json({ message: 'Unable to reach NardoPay. Please try again.' });
    }

    const responseText = await linkResponse.text();
    let responseData = null;
    try { responseData = responseText ? JSON.parse(responseText) : null; } catch (parseErr) { responseData = null; }

    const link = responseData && responseData.data && typeof responseData.data === 'object'
      ? responseData.data
      : responseData;

    if (!linkResponse.ok || !responseData || responseData.success !== true) {
      await markPaymentFailed(reference);
      safeWebhookLog('deposit', 'error', 'Create-link failed', {
        reference: reference,
        status: linkResponse.status,
        providerMessage: truncateForLog((responseData && (responseData.message || responseData.error)) || responseText)
      });
      return res.status(502).json({
        code: 'NARDO_LINK_FAILED',
        message: (responseData && (responseData.message || responseData.error))
          ? 'NardoPay could not create the checkout: ' + truncateForLog(responseData.message || responseData.error)
          : 'NardoPay link creation failed. Please try again or contact schoolarhubug@gmail.com.'
      });
    }

    const linkValidation = validateNardoLinkResponse(link, { currency: currency, apiKey: env.NARDOPAY_API_KEY });
    if (!linkValidation.ok) {
      await markPaymentFailed(reference);
      safeWebhookLog('deposit', 'error', 'Create-link response rejected', {
        reference: reference,
        code: linkValidation.code,
        currency: link && link.currency,
        livemode: link && link.livemode
      });
      return res.status(502).json({ code: linkValidation.code, message: linkValidation.message });
    }

    const checkoutUrl = parseNullableLinkUrl(link && link.url);
    if (!checkoutUrl) {
      await markPaymentFailed(reference);
      return res.status(502).json({ code: 'NARDO_INVALID_URL', message: 'NardoPay did not return a valid checkout URL. Nothing was charged; please try again.' });
    }

    try {
      await updatePaymentByReference(reference, {
        provider_link_id: link && (link.link_id || link.id) ? String(link.link_id || link.id) : null,
        provider_link_code: link && link.link_code ? String(link.link_code) : null
      });
    } catch (saveErr) { /* pending payment is already saved */ }

    let smsConfirmation = null;
    try {
      smsConfirmation = await sendDepositConfirmationCode(req, paymentRecord || { reference_id: reference, status: 'PENDING', credited: false });
    } catch (smsErr) {
      safeWebhookLog('deposit', 'warn', 'SMS confirmation could not be sent', {
        reference: reference,
        error: truncateForLog(smsErr && smsErr.message)
      });
      smsConfirmation = {
        sent: false,
        code: 'DEPOSIT_CONFIRMATION_SEND_FAILED',
        message: 'Could not send the SMS confirmation code right now. Open the deposit list to resend.'
      };
    }

    return res.json({
      message: 'NardoPay checkout link ready. Complete payment on NardoPay; your wallet is credited once NardoPay confirms.',
      checkoutUrl: checkoutUrl,
      reference: reference,
      referenceId: reference,
      amount: amount,
      fee: fee,
      netAmount: net,
      currency: currency,
      status: 'PENDING',
      mode: 'live',
      provider: 'NardoPay',
      smsConfirmation: smsConfirmation
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/deposit-confirmation/send (auth; payer only)     */
/* Sends the NP-... reference and a 6-digit confirmation code by SMS  */
/* to the caller's registered phone. Never credits.                    */
/* ------------------------------------------------------------------ */
router.post('/deposit-confirmation/send', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const rawRef = String(body.referenceId || body.reference || body.reference_id || '').trim();
    if (!rawRef) {
      return res.status(400).json({ code: 'DEPOSIT_REFERENCE_REQUIRED', message: 'Enter the NP-... deposit reference shown in your SMS.' });
    }
    const payment = await lookupPaymentAnyReference(rawRef, true);
    if (!payment) {
      return res.status(404).json({ code: 'PAYMENT_NOT_FOUND', message: 'No deposit matches reference ' + rawRef + '.' });
    }
    if (!canConfirmDeposit(req.user, payment)) {
      return res.status(403).json({ code: 'DEPOSIT_CONFIRMATION_FORBIDDEN', message: 'You can only request an SMS confirmation code for your own deposit.' });
    }
    const result = await sendDepositConfirmationCode(req, payment);
    if (!result.sent) {
      let status = 400;
      if (result.code === 'PAYMENT_FAILED' || result.code === 'PAYMENT_ALREADY_CREDITED' || result.code === 'DEPOSIT_ALREADY_CONFIRMED') status = 409;
      else if (result.code === 'SMS_NOT_CONFIGURED') status = 503;
      else if (result.code === 'DEPOSIT_CONFIRMATION_SEND_FAILED') status = 502;
      return res.status(status).json(Object.assign({}, result, { referenceId: payment.reference_id }));
    }
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/deposit-confirmation/verify (auth; payer only)   */
/* Verifies the SMS code for a stored NardoPay deposit reference, then */
/* checks the stored deposit status: PENDING deposits are credited     */
/* once and marked SUCCESSFUL/complete; already credited deposits are  */
/* left unchanged; FAILED deposits are rejected without SMS confirm.  */
/* ------------------------------------------------------------------ */
router.post('/deposit-confirmation/verify', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const rawRef = String(body.referenceId || body.reference || body.reference_id || '').trim();
    if (!rawRef) {
      return res.status(400).json({ code: 'DEPOSIT_REFERENCE_REQUIRED', message: 'Enter the NP-... deposit reference shown in your SMS.' });
    }
    const code = String(body.code || '').trim();
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ code: 'DEPOSIT_CONFIRMATION_CODE_INVALID', message: 'Enter the 6-digit confirmation code sent by SMS.' });
    }
    const payment = await lookupPaymentAnyReference(rawRef, true);
    if (!payment) {
      return res.status(404).json({ code: 'PAYMENT_NOT_FOUND', message: 'No deposit matches reference ' + rawRef + '.' });
    }
    if (!canConfirmDeposit(req.user, payment)) {
      return res.status(403).json({ code: 'DEPOSIT_CONFIRMATION_FORBIDDEN', message: 'You can only confirm your own deposit.' });
    }
    const ref = String(payment.reference_id);

    function failedSmsDepositResponse(paymentRecord, confirmed) {
      const failedGuidance = paymentStatusGuidance(paymentRecord);
      const failedMessage = 'NardoPay did not complete this payment, so no SMS confirmation is needed. Your wallet was not credited.';
      return res.status(409).json({
        confirmed: false,
        alreadyConfirmed: Boolean(confirmed),
        smsConfirmed: Boolean(confirmed),
        referenceId: ref,
        status: 'FAILED',
        credited: false,
        code: failedGuidance.code,
        message: failedMessage,
        nextStep: failedGuidance.nextStep,
        guidance: { code: failedGuidance.code, message: failedMessage, nextStep: failedGuidance.nextStep },
        receiptPath: '/api/payments/receipt/' + encodeURIComponent(ref)
      });
    }

    if (String(payment.status || 'PENDING').toUpperCase() === 'FAILED') {
      return failedSmsDepositResponse(payment, false);
    }

    const entry = await getLatestDepositConfirmation(ref, req.user.id);
    if (!entry) {
      return res.status(400).json({ code: 'DEPOSIT_CONFIRMATION_INVALID', message: 'Invalid or expired verification code. Request a new code and try again.' });
    }
    let confirmedAt = entry.confirmed_at || null;
    let alreadyConfirmed = Boolean(entry.confirmed_at);
    if (!alreadyConfirmed) {
      if (!entry.expires_at || new Date(entry.expires_at).getTime() <= Date.now()) {
        await deleteDepositConfirmation(entry.id);
        return res.status(400).json({ code: 'DEPOSIT_CONFIRMATION_EXPIRED', message: 'Invalid or expired verification code. Request a new code and try again.' });
      }
      const matches = safeEqualHex(hashResetCode(code), entry.code_hash);
      if (!matches) {
        const updated = await incrementDepositConfirmationAttempts(entry.id);
        if (updated && Number(updated.attempts || 0) >= DEPOSIT_CONFIRMATION_MAX_ATTEMPTS) {
          await deleteDepositConfirmation(entry.id);
        }
        return res.status(400).json({ code: 'DEPOSIT_CONFIRMATION_INVALID', message: 'Invalid or expired verification code. Request a new code and try again.' });
      }
      const beforeMark = (await getPaymentByReference(ref)) || payment;
      if (String(beforeMark.status || 'PENDING').toUpperCase() === 'FAILED') {
        return failedSmsDepositResponse(beforeMark, false);
      }
      const marked = await markDepositConfirmationConfirmed(entry.id);
      confirmedAt = (marked && marked.confirmed_at) || new Date().toISOString();
      try {
        await createAdminAuditLog({
          actorId: req.user.id,
          action: 'DEPOSIT_CONFIRMED_BY_SMS',
          targetUserId: payment.target_user_id,
          details: { referenceId: ref, paymentId: payment.id || null, phone: sms.maskPhone(entry.phone_number) }
        });
      } catch (auditErr) { /* best-effort audit */ }
    }

    let fresh = (await getPaymentByReference(ref)) || payment;
    let status = String(fresh.status || 'PENDING').toUpperCase();
    if (status === 'FAILED') {
      return failedSmsDepositResponse(fresh, alreadyConfirmed || Boolean(confirmedAt));
    }

    let credited = fresh.credited === true && status === 'SUCCESSFUL';
    let newlyCredited = false;
    if (!credited) {
      const creditResult = await creditDepositOnce(fresh, {
        transactionId: fresh.provider_reference || payment.provider_reference || null
      });
      if (creditResult && creditResult.failed) {
        return failedSmsDepositResponse(fresh, true);
      }
      newlyCredited = Boolean(creditResult && creditResult.credited);
      fresh = (await getPaymentByReference(ref)) || fresh;
      status = String(fresh.status || 'PENDING').toUpperCase();
      credited = fresh.credited === true && status === 'SUCCESSFUL';
      try {
        await createAdminAuditLog({
          actorId: req.user.id,
          action: 'NARDO_DEPOSIT_CREDITED_BY_SMS',
          targetUserId: fresh.target_user_id,
          details: {
            referenceId: ref,
            amount: round2(Number(fresh.amount || 0)),
            fee: round2(Number(fresh.fee || 0)),
            netAmount: round2(Number(fresh.net_amount !== undefined && fresh.net_amount !== null ? fresh.net_amount : fresh.amount || 0)),
            newlyCredited: newlyCredited,
            smsConfirmedBy: req.user.id,
            smsConfirmedAt: confirmedAt
          }
        });
      } catch (auditErr) { /* best-effort audit */ }
    }

    const guidance = paymentStatusGuidance(fresh);
    const netAmount = round2(Number(fresh.net_amount !== undefined && fresh.net_amount !== null ? fresh.net_amount : fresh.amount || 0));
    const finalCode = credited ? 'PAYMENT_CREDITED' : guidance.code;
    let message;
    let nextStep;
    if (credited && newlyCredited) {
      message = 'Deposit ' + ref + ' confirmed by SMS and credited. ' + formatUgxAmount(netAmount) + ' was added to the play balance.';
      nextStep = 'Download your receipt for your records. You can find it in the deposit list below.';
    } else if (credited) {
      message = 'Deposit ' + ref + ' is already confirmed and credited.';
      nextStep = guidance.nextStep;
    } else if (status === 'SUCCESSFUL') {
      message = 'Deposit ' + ref + ' is confirmed by SMS. NardoPay reported the payment; finance or support can complete the wallet credit.';
      nextStep = 'Do not pay again. Keep reference ' + ref + ' and contact schoolarhubug@gmail.com or your school finance admin.';
    } else {
      message = 'Deposit reference ' + ref + ' is confirmed by SMS.';
      nextStep = guidance.nextStep;
    }
    let wallet = await getWalletByUserId(fresh.target_user_id);
    if (!wallet) wallet = await ensureWalletForUser(fresh.target_user_id);
    return res.json({
      confirmed: true,
      alreadyConfirmed: alreadyConfirmed,
      smsConfirmed: true,
      smsConfirmedAt: confirmedAt,
      referenceId: ref,
      status: status,
      credited: credited,
      newlyCredited: newlyCredited,
      reconciledBySms: newlyCredited,
      provider: paymentProviderName(fresh),
      currency: String(fresh.currency || 'UGX').toUpperCase(),
      amount: round2(Number(fresh.amount || 0)),
      fee: round2(Number(fresh.fee || 0)),
      netAmount: netAmount,
      newBalance: round2(Number(wallet.play_balance || 0)),
      code: finalCode,
      message: message,
      nextStep: nextStep,
      guidance: { code: finalCode, message: message, nextStep: nextStep },
      receiptPath: '/api/payments/receipt/' + encodeURIComponent(ref)
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/deposit-confirmation/reconcile                   */
/* Finance admin / super admin reconciliation of a pending NardoPay    */
/* deposit after the payer has verified the SMS confirmation code.     */
/* Uses the same idempotent credit path as the verified webhook and    */
/* writes an audit log entry. Only NardoPay deposits are supported.    */
/* ------------------------------------------------------------------ */
router.post('/deposit-confirmation/reconcile', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const rawRef = String(body.referenceId || body.reference || body.reference_id || '').trim();
    if (!rawRef) {
      return res.status(400).json({ code: 'DEPOSIT_REFERENCE_REQUIRED', message: 'Enter the NP-... deposit reference to reconcile.' });
    }
    const payment = await lookupPaymentAnyReference(rawRef, true);
    if (!payment) {
      return res.status(404).json({ code: 'PAYMENT_NOT_FOUND', message: 'No deposit matches reference ' + rawRef + '.' });
    }
    if (!/nardo/i.test(String(payment.provider || ''))) {
      return res.status(400).json({ code: 'UNSUPPORTED_PROVIDER', message: 'Only NardoPay deposits can be reconciled here.' });
    }
    const callerRole = String(req.user.role || '').toUpperCase();
    if (callerRole === 'FINANCE_ADMIN') {
      const owner = await getUserById(payment.target_user_id);
      if (!req.user.school_code || !owner || !owner.school_code || !sameValue(req.user.school_code, owner.school_code)) {
        return res.status(403).json({ code: 'RECONCILE_FORBIDDEN', message: 'You can only reconcile deposits for students in your own school.' });
      }
    }
    const ref = String(payment.reference_id);
    const status = String(payment.status || 'PENDING').toUpperCase();
    if (status === 'FAILED') {
      const guidance = paymentStatusGuidance(payment);
      return res.status(409).json({
        code: guidance.code, message: guidance.message, nextStep: guidance.nextStep,
        status: status, credited: false, referenceId: ref
      });
    }
    if (status === 'SUCCESSFUL' && payment.credited === true) {
      let wallet = await getWalletByUserId(payment.target_user_id);
      if (!wallet) wallet = await ensureWalletForUser(payment.target_user_id);
      return res.json({
        message: 'Deposit ' + ref + ' is already credited.',
        status: 'SUCCESSFUL', referenceId: ref, credited: false, duplicate: true,
        newBalance: round2(Number(wallet.play_balance || 0))
      });
    }
    const confirmations = await listDepositConfirmationsByReferences([ref]);
    const confirmedEntry = confirmations.find(function (c) { return Boolean(c.confirmed_at); });
    if (!confirmedEntry) {
      return res.status(403).json({
        code: 'SMS_CONFIRMATION_REQUIRED',
        message: 'The payer must confirm this deposit with the SMS confirmation code before it can be reconciled.'
      });
    }
    const current = (await getPaymentByReference(ref)) || payment;
    const result = await creditDepositOnce(current, {
      transactionId: current.provider_reference || payment.provider_reference || null
    });
    if (result && result.failed) {
      const guidance = paymentStatusGuidance(current);
      return res.status(409).json({
        code: guidance.code, message: guidance.message, nextStep: guidance.nextStep,
        status: 'FAILED', credited: false, referenceId: ref
      });
    }
    const newBalance = result && result.newBalance !== undefined && result.newBalance !== null
      ? round2(result.newBalance)
      : round2(Number((result && result.wallet && result.wallet.play_balance) || 0));
    const note = body.note ? String(body.note).trim().slice(0, 300) : null;
    try {
      await createAdminAuditLog({
        actorId: req.user.id,
        action: 'NARDO_DEPOSIT_RECONCILED',
        targetUserId: current.target_user_id,
        details: {
          referenceId: ref,
          amount: round2(Number(current.amount || 0)),
          fee: round2(Number(current.fee || 0)),
          netAmount: round2(Number(current.net_amount || 0)),
          note: note,
          smsConfirmedBy: confirmedEntry.user_id,
          smsConfirmedAt: confirmedEntry.confirmed_at
        }
      });
    } catch (auditErr) { /* best-effort audit */ }
    const credited = Boolean(result && result.credited);
    return res.json({
      message: credited
        ? 'NardoPay deposit ' + ref + ' confirmed by SMS and credited to the wallet.'
        : 'Deposit ' + ref + ' was already credited.',
      status: 'SUCCESSFUL',
      referenceId: ref,
      credited: credited,
      duplicate: !credited,
      amount: round2(Number(current.amount || 0)),
      fee: round2(Number(current.fee || 0)),
      netAmount: round2(Number(current.net_amount || 0)),
      newBalance: newBalance,
      reconciledBySms: true
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/receipt (auth; parent/owner of target wallet)    */
/* Uploads a payment receipt, scans it for a payment reference,        */
/* matches the server-owned payment record, rejects reused receipts    */
/* and already-credited payments, then credits once atomically through */
/* the same idempotent deposit path as the verified webhook.           */
/* Raw body is captured by server.js before the JSON parser.           */
/* ------------------------------------------------------------------ */
function decodeReceiptFilename(headerValue) {
  const raw = String(headerValue || '').trim();
  if (!raw) return '';
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch (e) { decoded = raw; }
  decoded = decoded.replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return decoded.slice(0, 200);
}

function compactReference(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatUgxAmount(amount) {
  return 'UGX ' + Number(amount || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

router.post('/receipt', requireAuth, async function (req, res, next) {
  try {
    const contentType = receiptScanner.normalizeMime(req.get('content-type') || '');
    if (receiptScanner.ALLOWED_MIME_TYPES.indexOf(contentType) === -1) {
      return res.status(415).json({
        code: 'RECEIPT_UNSUPPORTED_TYPE',
        message: 'Upload a PNG, JPG, WEBP, PDF, HTML or plain-text receipt (max 6 MB).'
      });
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buffer || !buffer.length) {
      return res.status(400).json({ code: 'RECEIPT_EMPTY', message: 'Choose a receipt file to upload.' });
    }
    if (buffer.length > receiptScanner.MAX_RECEIPT_BYTES) {
      return res.status(413).json({ code: 'RECEIPT_TOO_LARGE', message: 'Receipt files must be 6 MB or smaller.' });
    }
    const detectedMime = receiptScanner.detectFileType(buffer, contentType);
    if (!detectedMime) {
      return res.status(415).json({
        code: 'RECEIPT_INVALID_FILE',
        message: 'That file is not a valid image, PDF, HTML or text receipt.'
      });
    }

    const filename = decodeReceiptFilename(req.get('x-file-name') || '');
    const manualRaw = cleanReferenceInput(req.get('x-receipt-reference') || '');
    if (manualRaw.error) {
      return res.status(400).json({ code: 'RECEIPT_BAD_REFERENCE', message: manualRaw.error });
    }
    const manualReference = manualRaw.value;

    const receiptHash = crypto.createHash('sha256').update(buffer).digest('hex');
    const alreadyUploaded = await getPaymentReceiptByHash(receiptHash);
    if (alreadyUploaded) {
      return res.status(409).json({
        code: 'RECEIPT_ALREADY_USED',
        message: 'This receipt has already been used and the funds were already added. Upload a different receipt.'
      });
    }

    const scan = await receiptScanner.scanReceipt({ buffer: buffer, mime: detectedMime });
    let candidates = Array.isArray(scan.candidates) ? scan.candidates.slice() : [];

    /* A manually entered reference is only used to prioritise a reference the
     * scanner actually read on the receipt; it cannot bypass scanning. */
    if (manualReference) {
      const manualCompacted = compactReference(manualReference);
      const scannedCompacted = compactReference(scan.text || '');
      if (manualCompacted && scannedCompacted.indexOf(manualCompacted) !== -1) {
        candidates = [manualReference].concat(candidates.filter(function (c) {
          return compactReference(c) !== manualCompacted;
        }));
      }
    }

    if (!candidates.length) {
      if (scan.error && !scan.ocrAvailable) {
        return res.status(503).json({
          code: 'RECEIPT_SCAN_UNAVAILABLE',
          message: 'Receipt scanning for images is not available right now. Upload the HTML, PDF or TXT receipt instead, or try again later.'
        });
      }
      if (detectedMime === 'application/pdf') {
        return res.status(422).json({
          code: 'RECEIPT_UNREADABLE',
          message: 'We could not read a payment reference from this PDF. Upload a clearer copy or the original HTML/TXT receipt.'
        });
      }
      if (detectedMime === 'text/html') {
        return res.status(422).json({
          code: 'RECEIPT_UNREADABLE',
          message: 'We could not read a payment reference from this HTML receipt. Upload the full receipt emailed or downloaded from NardoPay.'
        });
      }
      return res.status(422).json({
        code: 'RECEIPT_UNREADABLE',
        message: 'We could not read a payment reference from this receipt. Upload the full receipt as an image, PDF, HTML or TXT file.'
      });
    }

    let payment = null;
    let matchedReference = null;
    for (let i = 0; i < candidates.length && i < 15; i += 1) {
      const candidate = String(candidates[i] || '').trim();
      if (!candidate) continue;
      let found = await lookupPaymentAnyReference(candidate, false);
      if (!found && candidate.toUpperCase() !== candidate) {
        found = await getPaymentByReference(candidate.toUpperCase());
      }
      if (found) {
        payment = found;
        matchedReference = candidate;
        break;
      }
    }
    if (!payment) {
      return res.status(422).json({
        code: 'RECEIPT_NOT_MATCHED',
        message: 'No Schoolar Hub deposit matches the reference on this receipt. Use the NardoPay receipt for a deposit started from this portal; the reference may be the NP-... reference shown in your deposit list or the NardoPay UUID printed as Reference on the receipt or dashboard.'
      });
    }

    const target = await getUserById(payment.target_user_id);
    if (!target) {
      return res.status(404).json({ code: 'RECEIPT_TARGET_MISSING', message: 'The wallet for this receipt no longer exists.' });
    }
    if (!canManageWallet(req.user, target)) {
      return res.status(403).json({
        code: 'RECEIPT_NOT_YOURS',
        message: 'This receipt belongs to a payment for a wallet you do not manage.'
      });
    }

    const paymentStatus = String(payment.status || 'PENDING').toUpperCase();
    if (payment.credited === true || paymentStatus === 'SUCCESSFUL') {
      return res.status(409).json({
        code: 'RECEIPT_ALREADY_CREDITED',
        message: 'Funds for this payment reference have already been added to the wallet. This receipt cannot be used again.'
      });
    }
    if (paymentStatus === 'FAILED') {
      return res.status(400).json({
        code: 'RECEIPT_PAYMENT_FAILED',
        message: 'That deposit payment failed and cannot be credited from a receipt.'
      });
    }

    const existingForPayment = await getPaymentReceiptByPaymentReference(payment.reference_id);
    if (existingForPayment) {
      return res.status(409).json({
        code: 'RECEIPT_ALREADY_USED',
        message: 'A receipt has already been used for this payment reference. Upload a different receipt.'
      });
    }

    const transactionId = payment.provider_reference ||
      (String(matchedReference).toUpperCase() !== String(payment.reference_id).toUpperCase() ? matchedReference : null);

    let claim = null;
    try {
      claim = await createPaymentReceipt({
        payment_reference: payment.reference_id,
        payment_id: payment.id || null,
        uploaded_by: req.user.id,
        target_user_id: payment.target_user_id,
        receipt_reference: matchedReference,
        receipt_sha256: receiptHash,
        file_name: filename || null,
        mime_type: detectedMime,
        file_size: buffer.length,
        scan_source: scan.source || 'unknown',
        transaction_id: transactionId,
        status: 'PENDING'
      });
    } catch (claimErr) {
      if (claimErr && (claimErr.code === '23505' || claimErr.status === 409)) {
        return res.status(409).json({
          code: 'RECEIPT_ALREADY_USED',
          message: 'This receipt or payment reference has already been used. Funds are only added once per payment.'
        });
      }
      throw claimErr;
    }

    let creditResult;
    try {
      creditResult = await creditDepositOnce(payment, { transactionId: transactionId });
    } catch (creditErr) {
      await deletePaymentReceipt(claim.id).catch(function () { return null; });
      throw creditErr;
    }
    if (!creditResult || creditResult.failed) {
      await deletePaymentReceipt(claim.id).catch(function () { return null; });
      return res.status(400).json({ code: 'RECEIPT_PAYMENT_FAILED', message: 'That deposit payment could not be credited.' });
    }
    if (creditResult.duplicate || !creditResult.credited) {
      await deletePaymentReceipt(claim.id).catch(function () { return null; });
      return res.status(409).json({
        code: 'RECEIPT_ALREADY_CREDITED',
        message: 'Funds for this payment reference have already been added to the wallet. This receipt cannot be used again.'
      });
    }

    await updatePaymentReceipt(claim.id, {
      status: 'CREDITED',
      credited_at: new Date().toISOString(),
      transaction_id: transactionId || null
    }).catch(function () { return null; });

    const gross = round2(Number(payment.amount || 0));
    const fee = round2(Number(payment.fee !== undefined && payment.fee !== null ? payment.fee : computeDeveloperFee(gross)));
    const net = round2(payment.net_amount !== undefined && payment.net_amount !== null ? payment.net_amount : (gross - fee));
    const newBalance = round2(Number(creditResult.newBalance !== undefined ? creditResult.newBalance : (creditResult.wallet && creditResult.wallet.play_balance) || 0));

    await createAdminAuditLog({
      action: 'RECEIPT_CREDIT',
      actorId: req.user.id,
      targetUserId: payment.target_user_id,
      details: {
        payment_reference: payment.reference_id,
        receipt_reference: matchedReference,
        receipt_sha256: receiptHash,
        amount: gross,
        fee: fee,
        net_amount: net,
        scan_source: scan.source || 'unknown'
      }
    }).catch(function () { return null; });

    return res.status(201).json({
      message: 'Receipt matched payment ' + payment.reference_id + '. ' + formatUgxAmount(net) + ' was added to the play balance.',
      credited: true,
      referenceId: payment.reference_id,
      paymentReference: payment.reference_id,
      receiptReference: matchedReference,
      targetUserId: payment.target_user_id,
      amount: gross,
      fee: fee,
      netAmount: net,
      newBalance: newBalance,
      status: 'SUCCESSFUL',
      scan: {
        source: scan.source || 'unknown',
        ocrUsed: scan.source === 'ocr',
        reference: matchedReference
      }
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/payments/deposits (auth; own/parent/finance/admin)         */
/* Lists stored NardoPay deposits with friendly references and clear   */
/* next-step guidance so users can see pending/failed/credited status  */
/* and download receipts for credited deposits.                        */
/* ------------------------------------------------------------------ */
router.get('/deposits', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    let financeTargetIds = null;
    if (role === 'FINANCE_ADMIN') {
      const schoolCode = String(req.user.school_code || '').trim();
      const schoolUsers = schoolCode ? await listUsers({ schoolCode: schoolCode }) : [];
      financeTargetIds = new Set(schoolUsers.map(function (u) { return String(u.id); }));
    }
    const all = await listAllPayments();
    const confirmationRows = await listDepositConfirmationsByReferences(all.map(function (p) { return String(p.reference_id); }));
    const confirmationByRef = {};
    confirmationRows.forEach(function (c) {
      const key = String(c.reference_id || '');
      if (!key) return;
      const prev = confirmationByRef[key];
      if (!prev) { confirmationByRef[key] = c; return; }
      if (Boolean(c.confirmed_at) && !prev.confirmed_at) { confirmationByRef[key] = c; return; }
      if (Boolean(c.confirmed_at) === Boolean(prev.confirmed_at) && Number(c.id) > Number(prev.id)) confirmationByRef[key] = c;
    });
    const ownerCache = {};
    const rows = [];
    for (let i = 0; i < all.length && rows.length < 100; i += 1) {
      const payment = all[i];
      let allowed = role === 'ADMIN' || canViewPayment(req.user, payment);
      if (!allowed && financeTargetIds) allowed = financeTargetIds.has(String(payment.target_user_id));
      if (!allowed) continue;
      const confirmation = confirmationByRef[String(payment.reference_id)] || null;
      const ownerKey = String(payment.target_user_id);
      if (!(ownerKey in ownerCache)) {
        try { ownerCache[ownerKey] = await getUserById(payment.target_user_id); }
        catch (e) { ownerCache[ownerKey] = null; }
      }
      const owner = ownerCache[ownerKey];
      const guidance = paymentStatusGuidance(payment);
      const status = String(payment.status || 'PENDING').toUpperCase();
      const credited = payment.credited === true && status === 'SUCCESSFUL';
      const gross = round2(Number(payment.amount || 0));
      const fee = round2(Number(payment.fee !== undefined && payment.fee !== null ? payment.fee : computeDeveloperFee(gross)));
      const net = round2(Number(payment.net_amount !== undefined && payment.net_amount !== null ? payment.net_amount : gross - fee));
      rows.push({
        referenceId: payment.reference_id,
        status: status,
        credited: credited,
        currency: String(payment.currency || 'UGX').toUpperCase(),
        amount: gross,
        fee: fee,
        netAmount: net,
        phone: payment.phone || null,
        provider: payment.provider || 'NardoPay',
        createdAt: payment.created_at || null,
        completedAt: payment.completed_at || null,
        targetUserId: payment.target_user_id,
        targetName: (owner && owner.username) || 'Account',
        schoolCode: (owner && owner.school_code) || null,
        initiatedBy: payment.initiated_by || null,
        canConfirm: canConfirmDeposit(req.user, payment) && !credited && status !== 'FAILED',
        canReconcile: (role === 'FINANCE_ADMIN' || role === 'ADMIN') &&
          /nardo/i.test(String(payment.provider || '')) &&
          !(credited) && status !== 'FAILED',
        smsConfirmed: Boolean(confirmation && confirmation.confirmed_at),
        smsConfirmedAt: confirmation ? (confirmation.confirmed_at || null) : null,
        smsConfirmation: confirmation ? depositConfirmationSummary(confirmation) : null,
        code: guidance.code,
        message: guidance.message,
        nextStep: guidance.nextStep,
        guidance: guidance,
        receiptPath: '/api/payments/receipt/' + encodeURIComponent(payment.reference_id)
      });
    }
    return res.json({ deposits: rows, payments: rows, count: rows.length });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/payments/receipt/:reference (auth; owner/finance/admin)    */
/* Returns a real PDF (or ?format=txt) receipt for a credited deposit. */
/* The friendly reference (NP-...) is primary; provider UUIDs work as  */
/* secondary lookup keys. Pending or failed payments return clear     */
/* next-step guidance instead of a misleading receipt.                 */
/* ------------------------------------------------------------------ */
router.get('/receipt/:reference', requireAuth, async function (req, res, next) {
  try {
    const rawRef = cleanText(req.params.reference);
    if (!rawRef) {
      return res.status(400).json({ code: 'RECEIPT_REFERENCE_REQUIRED', message: 'A payment reference is required.' });
    }
    const payment = await lookupPaymentAnyReference(rawRef, true);
    if (!payment) {
      return res.status(404).json({
        code: 'RECEIPT_NOT_FOUND',
        message: 'No payment matches receipt reference ' + rawRef + '. Check the NP-... reference in your deposit list or the NardoPay Reference UUID on the receipt.'
      });
    }
    const allowed = await canViewPaymentForCaller(req.user, payment);
    if (!allowed) {
      return res.status(403).json({ code: 'RECEIPT_FORBIDDEN', message: 'You cannot download the receipt for this payment.' });
    }

    const status = String(payment.status || 'PENDING').toUpperCase();
    if (!(status === 'SUCCESSFUL' && payment.credited === true)) {
      const guidance = paymentStatusGuidance(payment);
      return res.status(409).json({
        code: guidance.code,
        message: guidance.message,
        nextStep: guidance.nextStep,
        status: status,
        credited: false,
        referenceId: payment.reference_id,
        guidance: guidance
      });
    }

    const owner = await getUserById(payment.target_user_id);
    let wallet = await getWalletByUserId(payment.target_user_id);
    if (!wallet) wallet = await ensureWalletForUser(payment.target_user_id);

    const gross = round2(Number(payment.amount || 0));
    const fee = round2(Number(payment.fee !== undefined && payment.fee !== null ? payment.fee : computeDeveloperFee(gross)));
    const net = round2(Number(payment.net_amount !== undefined && payment.net_amount !== null ? payment.net_amount : gross - fee));
    const data = {
      reference: payment.reference_id,
      status: status,
      credited: true,
      createdAt: payment.created_at,
      completedAt: payment.completed_at,
      accountName: (owner && owner.username) || 'Account',
      provider: payment.provider || 'NardoPay',
      transactionId: payment.provider_reference || null,
      currency: String(payment.currency || 'UGX').toUpperCase(),
      amount: gross,
      fee: fee,
      feePercent: FEE_CONFIG.developerFeePercent,
      netAmount: net,
      newBalance: round2(Number((wallet && wallet.play_balance) || 0))
    };

    const format = String(req.query.format || 'pdf').trim().toLowerCase() === 'txt' ? 'txt' : 'pdf';
    const filename = receiptDocument.friendlyReceiptFilename(payment, format);
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (format === 'txt') {
      res.type('text/plain; charset=utf-8');
      return res.send(receiptDocument.buildReceiptText(data));
    }
    res.type('application/pdf');
    return res.send(receiptDocument.buildReceiptPdf(data));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/nardo-webhook (public)                          */
/* Raw body is captured by server.js before the global JSON parser.   */
/* Verifies X-NardoPay-Signature (hex HMAC-SHA256 of exact raw body). */
/* ------------------------------------------------------------------ */
router.post('/nardo-webhook', async function (req, res, next) {
  try {
    if (!env.NARDOPAY_WEBHOOK_SECRET) {
      return res.status(503).json({ message: 'NardoPay webhook is not configured.' });
    }
    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      return res.status(400).json({ message: 'No raw body received.' });
    }

    const signature = String(req.get('X-NardoPay-Signature') || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(signature)) {
      return res.status(401).json({ message: 'Invalid NardoPay webhook signature.' });
    }
    const expectedBuffer = crypto.createHmac('sha256', env.NARDOPAY_WEBHOOK_SECRET).update(rawBody).digest();
    const providedBuffer = Buffer.from(signature, 'hex');
    const signatureValid = expectedBuffer.length === providedBuffer.length &&
      crypto.timingSafeEqual(expectedBuffer, providedBuffer);
    if (!signatureValid) {
      return res.status(401).json({ message: 'Invalid NardoPay webhook signature.' });
    }

    let eventData;
    try {
      eventData = JSON.parse(rawBody.toString('utf8'));
    } catch (e) {
      return res.status(400).json({ message: 'Invalid JSON in webhook body.' });
    }
    if (!eventData || typeof eventData !== 'object' || Array.isArray(eventData)) {
      return res.status(400).json({ message: 'Invalid webhook payload.' });
    }

    const eventName = String(eventData.event || req.get('X-NardoPay-Event') || '').trim().toLowerCase();
    const statusRaw = String(eventData.status || '').trim().toLowerCase();
    const metadata = parseWebhookMetadata(eventData);
    const transactionId = cleanText(eventData.transaction_id) || null;

    const expectedLive = expectedNardoLivemode(env.NARDOPAY_API_KEY);
    const liveError = webhookLivemodeError(expectedLive, eventData);
    if (liveError) {
      safeWebhookLog('webhook', 'error', 'Rejected livemode', {
        event: eventName, status: statusRaw, transactionId: transactionId,
        livemode: eventData.livemode, expectedLivemode: expectedLive
      });
      return res.status(400).json({ code: 'NARDO_LIVEMODE_MISMATCH', message: liveError });
    }

    const clientReferenceId = cleanText(eventData.client_reference_id);
    const metadataReference = firstNonEmpty(
      metadata.deposit_reference, metadata.depositReference,
      metadata.client_reference_id, metadata.reference
    );
    if (clientReferenceId && metadataReference && !sameRefText(clientReferenceId, metadataReference)) {
      safeWebhookLog('webhook', 'error', 'Rejected conflicting internal references', {
        event: eventName, clientReferenceId: clientReferenceId, metadataReference: metadataReference
      });
      return res.status(400).json({ message: 'Webhook reference fields do not match.' });
    }
    const explicitRef = clientReferenceId || metadataReference || '';
    const eventRef = cleanText(eventData.reference);
    const linkCandidates = [
      metadata.link_id, metadata.link_code, metadata.provider_link_id,
      metadata.provider_link_code, metadata.nardo_link_id
    ].map(cleanText).filter(Boolean);

    if (!explicitRef && !eventRef && !linkCandidates.length && !transactionId) {
      return res.status(200).json({ message: 'Webhook acknowledged; no internal payment reference supplied.' });
    }

    const resolved = await resolvePaymentForWebhook({
      explicitRef: explicitRef,
      eventRef: eventRef,
      linkCandidates: linkCandidates
    }, transactionId);
    if (resolved.conflict) {
      safeWebhookLog('webhook', 'error', 'Rejected ambiguous payment match', {
        event: eventName, references: resolved.matches, explicitRef: explicitRef, transactionId: transactionId
      });
      return res.status(400).json({ message: 'Webhook matched more than one stored payment.' });
    }
    const paymentRecord = resolved.payment;
    if (!paymentRecord) {
      safeWebhookLog('webhook', 'warn', 'No matching payment', {
        event: eventName, status: statusRaw, explicitRef: explicitRef,
        eventRef: eventRef, transactionId: transactionId
      });
      return res.status(200).json({ message: 'Webhook acknowledged; payment reference not found.' });
    }
    const ref = String(paymentRecord.reference_id);

    if (metadata.user_id !== undefined && metadata.user_id !== null &&
        String(metadata.user_id) !== String(paymentRecord.target_user_id)) {
      safeWebhookLog('webhook', 'error', 'Rejected user mismatch', { reference: ref, field: 'metadata.user_id' });
      return res.status(400).json({ message: 'Webhook user does not match the stored payment.' });
    }
    const customerId = cleanText(eventData.customer_id);
    if (customerId && customerId !== String(paymentRecord.target_user_id)) {
      safeWebhookLog('webhook', 'error', 'Rejected customer mismatch', { reference: ref, field: 'customer_id' });
      return res.status(400).json({ message: 'Webhook customer does not match the stored payment.' });
    }
    if (metadata.customer_id !== undefined && metadata.customer_id !== null &&
        String(metadata.customer_id) !== String(paymentRecord.target_user_id)) {
      safeWebhookLog('webhook', 'error', 'Rejected customer mismatch', { reference: ref, field: 'metadata.customer_id' });
      return res.status(400).json({ message: 'Webhook customer does not match the stored payment.' });
    }

    const isCompleted = eventName === 'payment.completed' && statusRaw === 'completed';
    const isFailed = ['payment.failed', 'payment.cancelled', 'payment.canceled', 'payment.expired'].indexOf(eventName) !== -1 ||
      ['failed', 'cancelled', 'canceled', 'expired'].indexOf(statusRaw) !== -1;

    /* Store the NardoPay dashboard/receipt "Reference" UUID as soon as a
     * verified webhook for this payment arrives (including pending events),
     * so a later receipt upload showing that UUID can be matched even if the
     * completion webhook is missed. */
    if (eventRef && String(paymentRecord.provider_receipt_reference || '') !== eventRef) {
      await updatePaymentByReference(ref, { provider_receipt_reference: eventRef }).catch(function () { return null; });
      paymentRecord.provider_receipt_reference = eventRef;
    }

    if (!isCompleted && !isFailed) {
      return res.status(200).json({ message: 'Webhook acknowledged; no action taken.' });
    }

    const expectedCurrency = String(paymentRecord.currency || 'UGX').toUpperCase();
    const eventCurrency = String(eventData.currency || '').trim().toUpperCase();
    const eventAmount = round2(Number(eventData.amount));
    const expectedAmount = round2(Number(paymentRecord.amount));
    if (!Number.isFinite(eventAmount) || eventAmount !== expectedAmount) {
      safeWebhookLog('webhook', 'error', 'Rejected amount mismatch', {
        reference: ref, eventAmount: eventData.amount, expectedAmount: expectedAmount
      });
      return res.status(400).json({ message: 'Webhook amount does not match the stored payment.' });
    }
    if (!eventCurrency || eventCurrency !== expectedCurrency) {
      safeWebhookLog('webhook', 'error', 'Rejected currency mismatch', {
        reference: ref, eventCurrency: eventCurrency, expectedCurrency: expectedCurrency
      });
      return res.status(400).json({ message: 'Webhook currency does not match the stored payment.' });
    }

    const providerReference = transactionId || eventRef || null;

    if (isFailed) {
      if (paymentRecord.credited === true) {
        return res.status(200).json({
          message: 'Payment was already credited; failure event ignored.',
          status: 'SUCCESSFUL',
          reference: ref,
          credited: false,
          duplicate: true
        });
      }
      if (String(paymentRecord.status || '').toUpperCase() !== 'FAILED') {
        await updatePaymentByReference(ref, {
          status: 'FAILED',
          completed_at: new Date().toISOString(),
          provider_reference: providerReference || paymentRecord.provider_reference || null,
          provider_receipt_reference: eventRef || paymentRecord.provider_receipt_reference || null
        });
      }
      return res.status(200).json({
        message: 'Payment marked as failed.',
        status: 'FAILED',
        reference: ref,
        credited: false
      });
    }

    if (!transactionId) {
      safeWebhookLog('webhook', 'error', 'Rejected missing transaction_id', { reference: ref });
      return res.status(400).json({ message: 'Webhook is missing transaction_id.' });
    }

    if (String(paymentRecord.status || '').toUpperCase() === 'FAILED' && paymentRecord.credited !== true) {
      return res.status(200).json({
        message: 'Payment is already marked failed; completion event ignored.',
        status: 'FAILED',
        reference: ref,
        credited: false
      });
    }

    const existingByTransaction = await getPaymentByProviderReference(transactionId);
    if (existingByTransaction && String(existingByTransaction.reference_id) !== ref) {
      safeWebhookLog('webhook', 'warn', 'Reused NardoPay transaction ignored', {
        reference: ref, existingReference: existingByTransaction.reference_id, transactionId: transactionId
      });
      return res.status(200).json({
        message: 'Webhook acknowledged; transaction_id was already processed for another payment.',
        status: 'SUCCESSFUL',
        reference: ref,
        transactionId: transactionId,
        credited: false,
        duplicate: true
      });
    }

    const creditedResult = await creditDepositOnce(paymentRecord, { transactionId: transactionId });
    if (creditedResult && creditedResult.failed) {
      return res.status(200).json({
        message: 'Payment is already marked failed; completion event ignored.',
        status: 'FAILED',
        reference: ref,
        credited: false
      });
    }
    const newBalance = creditedResult && creditedResult.newBalance !== undefined && creditedResult.newBalance !== null
      ? round2(creditedResult.newBalance)
      : round2(Number((creditedResult && creditedResult.wallet && creditedResult.wallet.play_balance) || 0));

    /* Persist the NardoPay dashboard/receipt "Reference" UUID so an uploaded
     * HTML/PDF receipt showing that UUID can be matched to this payment. */
    if (eventRef) {
      await updatePaymentByReference(ref, {
        provider_receipt_reference: eventRef
      }).catch(function () { return null; });
    }

    return res.status(200).json({
      message: creditedResult && creditedResult.credited ? 'Payment completed and wallet credited.' : 'Payment already credited.',
      status: 'SUCCESSFUL',
      reference: ref,
      transactionId: transactionId,
      userId: paymentRecord.target_user_id,
      amount: expectedAmount,
      currency: expectedCurrency,
      newBalance: newBalance,
      credited: Boolean(creditedResult && creditedResult.credited),
      duplicate: !(creditedResult && creditedResult.credited)
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/subscription (auth; parents only)                */
/* Fixed UGX 5,000 parent term subscription paid via NardoPay while    */
/* the platform is locked. Paying unlocks the parent and every student */
/* linked to that parent.                                             */
/* ------------------------------------------------------------------ */
router.post('/subscription', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    if (role !== 'PARENT') {
      return res.status(403).json({ message: 'Only parents can pay the term subscription. Students do not pay.' });
    }
    if (!nardoSubscriptionConfigured()) {
      return res.status(503).json({ message: 'NardoPay subscription payments are not configured on this server yet.' });
    }

    const gate = await getSubscriptionGateState(req.user);
    if (!gate.isLocked) {
      return res.status(400).json({ message: 'The platform is open right now, so the term subscription is not needed.' });
    }
    if (gate.active) {
      return res.status(409).json({ message: 'Your term subscription is already active.' });
    }

    const amount = subscriptionAmount();
    const currency = 'UGX';
    const term = termForDate();
    const reference = 'SUB-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const origin = requestOrigin(req);
    const redirectUrl = safeRedirectUrl(
      req.body && (req.body.redirectUrl !== undefined ? req.body.redirectUrl : req.body.redirect_url),
      origin,
      roleHomePath(req.user.role) + '?payment=return&subscription=1&reference=' + encodeURIComponent(reference)
    );
    const webhookUrl = resolveSubscriptionWebhookUrl(req);
    if (!webhookUrl) {
      return res.status(503).json({ message: 'NardoPay subscription webhook URL is not configured.' });
    }

    await createSubscription({
      reference_id: reference,
      parent_user_id: req.user.id,
      initiated_by: req.user.id,
      amount: amount,
      currency: currency,
      status: 'PENDING',
      provider: 'NardoPay',
      term: term
    });

    /* Create-link takes only documented fields; subscription reference and
     * parent id travel in metadata. */
    const payload = {
      link_type: 'payment',
      product_name: 'Schoolar Hub UG Parent Term Subscription',
      amount_mode: 'fixed',
      amount: amount,
      currency: currency,
      description: 'Schoolar Hub UG parent term subscription (' + reference + ')',
      webhook_url: webhookUrl,
      redirect_url: redirectUrl,
      metadata: {
        parent_user_id: req.user.id,
        customer_id: String(req.user.id),
        subscription_reference: reference,
        client_reference_id: reference,
        purpose: 'parent_term_subscription',
        term: term
      }
    };

    let linkResponse;
    try {
      linkResponse = await fetch(env.NARDOPAY_SUBSCRIPTION_LINK_URL, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + env.NARDOPAY_SUBSCRIPTION_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify(payload)
      });
    } catch (fetchErr) {
      try { await updateSubscriptionByReference(reference, { status: 'FAILED' }); } catch (e) { /* best effort */ }
      return res.status(502).json({ message: 'Unable to reach NardoPay. Please try again.' });
    }

    const responseText = await linkResponse.text();
    let responseData = null;
    try { responseData = responseText ? JSON.parse(responseText) : null; } catch (parseErr) { responseData = null; }
    const link = responseData && responseData.data && typeof responseData.data === 'object'
      ? responseData.data
      : responseData;

    if (!linkResponse.ok || !responseData || responseData.success !== true) {
      try { await updateSubscriptionByReference(reference, { status: 'FAILED' }); } catch (e) { /* best effort */ }
      safeWebhookLog('subscription', 'error', 'Create-link failed', {
        reference: reference,
        status: linkResponse.status,
        providerMessage: truncateForLog((responseData && (responseData.message || responseData.error)) || responseText)
      });
      return res.status(502).json({
        code: 'NARDO_LINK_FAILED',
        message: (responseData && (responseData.message || responseData.error))
          ? 'NardoPay could not create the subscription checkout: ' + truncateForLog(responseData.message || responseData.error)
          : 'NardoPay subscription link creation failed. Please try again or contact schoolarhubug@gmail.com.'
      });
    }

    const linkValidation = validateNardoLinkResponse(link, { currency: currency, apiKey: env.NARDOPAY_SUBSCRIPTION_API_KEY });
    if (!linkValidation.ok) {
      try { await updateSubscriptionByReference(reference, { status: 'FAILED' }); } catch (e) { /* best effort */ }
      safeWebhookLog('subscription', 'error', 'Create-link response rejected', {
        reference: reference,
        code: linkValidation.code,
        currency: link && link.currency,
        livemode: link && link.livemode
      });
      return res.status(502).json({ code: linkValidation.code, message: linkValidation.message });
    }

    const checkoutUrl = parseNullableLinkUrl(link && link.url);
    if (!checkoutUrl) {
      try { await updateSubscriptionByReference(reference, { status: 'FAILED' }); } catch (e) { /* best effort */ }
      return res.status(502).json({ code: 'NARDO_INVALID_URL', message: 'NardoPay did not return a valid checkout URL. Nothing was charged; please try again.' });
    }

    if (link && (link.reference || link.transaction_id)) {
      try {
        await updateSubscriptionByReference(reference, {
          provider_reference: String(link.reference || link.transaction_id)
        });
      } catch (saveErr) { /* pending subscription is already saved */ }
    }

    return res.json({
      message: 'NardoPay subscription checkout ready. Your account (and linked students) unlock once NardoPay confirms.',
      checkoutUrl: checkoutUrl,
      reference: reference,
      referenceId: reference,
      amount: amount,
      currency: currency,
      term: term,
      status: 'PENDING',
      provider: 'NardoPay'
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/nardo-subscription-webhook (public)              */
/* Verifies X-NardoPay-Signature with the subscription webhook secret. */
/* ------------------------------------------------------------------ */
router.post('/nardo-subscription-webhook', async function (req, res, next) {
  try {
    if (!env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET) {
      return res.status(503).json({ message: 'NardoPay subscription webhook is not configured.' });
    }
    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      return res.status(400).json({ message: 'No raw body received.' });
    }

    const signature = String(req.get('X-NardoPay-Signature') || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(signature)) {
      return res.status(401).json({ message: 'Invalid NardoPay webhook signature.' });
    }
    const expectedBuffer = crypto.createHmac('sha256', env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET).update(rawBody).digest();
    const providedBuffer = Buffer.from(signature, 'hex');
    const signatureValid = expectedBuffer.length === providedBuffer.length &&
      crypto.timingSafeEqual(expectedBuffer, providedBuffer);
    if (!signatureValid) {
      return res.status(401).json({ message: 'Invalid NardoPay webhook signature.' });
    }

    let eventData;
    try {
      eventData = JSON.parse(rawBody.toString('utf8'));
    } catch (e) {
      return res.status(400).json({ message: 'Invalid JSON in webhook body.' });
    }
    if (!eventData || typeof eventData !== 'object' || Array.isArray(eventData)) {
      return res.status(400).json({ message: 'Invalid webhook payload.' });
    }

    const eventName = String(eventData.event || req.get('X-NardoPay-Event') || '').trim().toLowerCase();
    const statusRaw = String(eventData.status || '').trim().toLowerCase();
    const metadata = parseWebhookMetadata(eventData);
    const transactionId = cleanText(eventData.transaction_id) || null;

    const expectedLive = expectedNardoLivemode(env.NARDOPAY_SUBSCRIPTION_API_KEY);
    const liveError = webhookLivemodeError(expectedLive, eventData);
    if (liveError) {
      safeWebhookLog('subscription', 'error', 'Rejected livemode', {
        event: eventName, status: statusRaw, transactionId: transactionId,
        livemode: eventData.livemode, expectedLivemode: expectedLive
      });
      return res.status(400).json({ code: 'NARDO_LIVEMODE_MISMATCH', message: liveError });
    }

    const clientReferenceId = cleanText(eventData.client_reference_id);
    const metadataReference = firstNonEmpty(
      metadata.subscription_reference, metadata.subscriptionReference,
      metadata.client_reference_id, metadata.reference
    );
    if (clientReferenceId && metadataReference && !sameRefText(clientReferenceId, metadataReference)) {
      safeWebhookLog('subscription', 'error', 'Rejected conflicting internal references', {
        event: eventName, clientReferenceId: clientReferenceId, metadataReference: metadataReference
      });
      return res.status(400).json({ message: 'Webhook reference fields do not match.' });
    }
    const explicitRef = clientReferenceId || metadataReference || '';
    const eventRef = cleanText(eventData.reference);
    if (!explicitRef && !eventRef && !transactionId) {
      return res.status(200).json({ message: 'Webhook acknowledged; no subscription reference supplied.' });
    }

    const resolved = await resolveSubscriptionForWebhook({
      explicitRef: explicitRef,
      eventRef: eventRef
    }, transactionId);
    if (resolved.conflict) {
      safeWebhookLog('subscription', 'error', 'Rejected ambiguous subscription match', {
        event: eventName, references: resolved.matches, explicitRef: explicitRef, transactionId: transactionId
      });
      return res.status(400).json({ message: 'Webhook matched more than one stored subscription.' });
    }
    const record = resolved.record;
    if (!record) {
      safeWebhookLog('subscription', 'warn', 'No matching subscription', {
        event: eventName, status: statusRaw, explicitRef: explicitRef,
        eventRef: eventRef, transactionId: transactionId
      });
      return res.status(200).json({ message: 'Webhook acknowledged; subscription reference not found.' });
    }
    const ref = String(record.reference_id);

    if (metadata.parent_user_id !== undefined && metadata.parent_user_id !== null &&
        String(metadata.parent_user_id) !== String(record.parent_user_id)) {
      safeWebhookLog('subscription', 'error', 'Rejected parent mismatch', { reference: ref, field: 'metadata.parent_user_id' });
      return res.status(400).json({ message: 'Webhook parent does not match the stored subscription.' });
    }
    const customerId = cleanText(eventData.customer_id);
    if (customerId && customerId !== String(record.parent_user_id)) {
      safeWebhookLog('subscription', 'error', 'Rejected customer mismatch', { reference: ref, field: 'customer_id' });
      return res.status(400).json({ message: 'Webhook customer does not match the stored subscription.' });
    }
    if (metadata.customer_id !== undefined && metadata.customer_id !== null &&
        String(metadata.customer_id) !== String(record.parent_user_id)) {
      safeWebhookLog('subscription', 'error', 'Rejected customer mismatch', { reference: ref, field: 'metadata.customer_id' });
      return res.status(400).json({ message: 'Webhook customer does not match the stored subscription.' });
    }

    const isCompleted = eventName === 'payment.completed' && statusRaw === 'completed';
    const isFailed = ['payment.failed', 'payment.cancelled', 'payment.canceled', 'payment.expired'].indexOf(eventName) !== -1 ||
      ['failed', 'cancelled', 'canceled', 'expired'].indexOf(statusRaw) !== -1;

    if (!isCompleted && !isFailed) {
      return res.status(200).json({ message: 'Webhook acknowledged; no action taken.' });
    }

    const eventCurrency = String(eventData.currency || '').trim().toUpperCase();
    const eventAmount = round2(Number(eventData.amount));
    const expectedAmount = round2(Number(record.amount));
    if (!Number.isFinite(eventAmount) || eventAmount !== expectedAmount) {
      safeWebhookLog('subscription', 'error', 'Rejected amount mismatch', {
        reference: ref, eventAmount: eventData.amount, expectedAmount: expectedAmount
      });
      return res.status(400).json({ message: 'Webhook amount does not match the stored subscription.' });
    }
    if (!eventCurrency || eventCurrency !== String(record.currency || 'UGX').toUpperCase()) {
      safeWebhookLog('subscription', 'error', 'Rejected currency mismatch', {
        reference: ref, eventCurrency: eventCurrency, expectedCurrency: String(record.currency || 'UGX').toUpperCase()
      });
      return res.status(400).json({ message: 'Webhook currency does not match the stored subscription.' });
    }

    const providerReference = transactionId || eventRef || null;

    if (isFailed) {
      if (String(record.status || '').toUpperCase() === 'PAID') {
        return res.status(200).json({
          message: 'Subscription was already paid; failure event ignored.',
          status: 'PAID',
          reference: ref,
          duplicate: true
        });
      }
      if (String(record.status || '').toUpperCase() !== 'FAILED') {
        await updateSubscriptionByReference(ref, {
          status: 'FAILED',
          provider_reference: providerReference || record.provider_reference || null
        });
      }
      return res.status(200).json({ message: 'Subscription marked as failed.', status: 'FAILED', reference: ref });
    }

    if (String(record.status || '').toUpperCase() === 'PAID') {
      return res.status(200).json({
        message: 'Subscription already active.',
        status: 'PAID',
        reference: ref,
        duplicate: true
      });
    }

    if (!transactionId) {
      safeWebhookLog('subscription', 'error', 'Rejected missing transaction_id', { reference: ref });
      return res.status(400).json({ message: 'Webhook is missing transaction_id.' });
    }

    if (String(record.status || '').toUpperCase() === 'FAILED') {
      return res.status(200).json({
        message: 'Subscription is already marked failed; completion event ignored.',
        status: 'FAILED',
        reference: ref
      });
    }

    const existingByTransaction = await getSubscriptionByProviderReference(transactionId);
    if (existingByTransaction && String(existingByTransaction.reference_id) !== ref) {
      safeWebhookLog('subscription', 'warn', 'Reused NardoPay transaction ignored', {
        reference: ref, existingReference: existingByTransaction.reference_id, transactionId: transactionId
      });
      return res.status(200).json({
        message: 'Webhook acknowledged; transaction_id was already processed for another subscription.',
        status: 'PAID',
        reference: ref,
        duplicate: true
      });
    }

    const paidAt = new Date().toISOString();
    const updated = await updateSubscriptionByReference(ref, {
      status: 'PAID',
      paid_at: paidAt,
      expires_at: expiryForDate(paidAt),
      term: termForDate(paidAt),
      provider_reference: transactionId || record.provider_reference || null
    });

    return res.status(200).json({
      message: 'Subscription paid. Parent and linked students are unlocked.',
      status: 'PAID',
      reference: ref,
      parentId: record.parent_user_id,
      amount: expectedAmount,
      currency: eventCurrency,
      term: (updated && updated.term) || termForDate(paidAt),
      expiresAt: (updated && updated.expires_at) || expiryForDate(paidAt)
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET/POST /api/payments/subscription/status                          */
/* Returns the lock + subscription state for the signed-in caller, or  */
/* the public lock/price for anonymous visitors.                       */
/* ------------------------------------------------------------------ */
async function subscriptionStatusHandler(req, res, next) {
  try {
    const gate = await getSubscriptionGateState(req.user || null);
    return res.json(gate);
  } catch (err) {
    return next(err);
  }
}
router.get('/subscription/status', optionalAuth, subscriptionStatusHandler);
router.post('/subscription/status', optionalAuth, subscriptionStatusHandler);

/* ------------------------------------------------------------------ */
/* POST /api/payments/status (auth; owner/admin/finance same school)  */
/* Read-only check of the stored payment; never trusts client amounts.*/
/* ------------------------------------------------------------------ */
router.post('/status', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const ref = String(body.referenceId || body.reference || '').trim();
    if (!ref) return res.status(400).json({ message: 'A payment reference is required.' });

    const payment = await getPaymentByReference(ref);
    if (!payment) return res.status(404).json({ message: 'Payment not found.' });
    let canView = canViewPayment(req.user, payment);
    if (!canView && String(req.user.role || '').toUpperCase() === 'FINANCE_ADMIN') {
      const owner = await getUserById(payment.target_user_id);
      canView = Boolean(req.user.school_code && owner && owner.school_code && sameValue(req.user.school_code, owner.school_code));
    }
    if (!canView) {
      return res.status(403).json({ message: 'You cannot check this payment status.' });
    }

    /* Strictly read-only: status checks never credit a wallet. */
    const fresh = payment;

    let wallet = await getWalletByUserId(fresh.target_user_id);
    if (!wallet) wallet = await ensureWalletForUser(fresh.target_user_id);
    const finalStatus = String(fresh.status || 'PENDING').toUpperCase();
    const credited = fresh.credited === true && finalStatus === 'SUCCESSFUL';
    const guidance = paymentStatusGuidance(fresh);
    const confirmationRows = await listDepositConfirmationsByReferences([String(fresh.reference_id)]);
    const confirmation = confirmationRows.find(function (c) { return Boolean(c.confirmed_at); }) || confirmationRows[0] || null;
    return res.json({
      referenceId: fresh.reference_id,
      status: finalStatus,
      mode: fresh.mode || 'live',
      provider: fresh.provider || 'NardoPay',
      currency: String(fresh.currency || 'UGX').toUpperCase(),
      amount: round2(Number(fresh.amount || 0)),
      fee: round2(Number(fresh.fee || 0)),
      netAmount: round2(Number(fresh.net_amount !== undefined && fresh.net_amount !== null ? fresh.net_amount : fresh.amount || 0)),
      phone: fresh.phone || null,
      credited: credited,
      newBalance: round2(Number(wallet.play_balance || 0)),
      canConfirm: canConfirmDeposit(req.user, fresh) && !credited && finalStatus !== 'FAILED',
      smsConfirmed: Boolean(confirmation && confirmation.confirmed_at),
      smsConfirmedAt: confirmation ? (confirmation.confirmed_at || null) : null,
      smsConfirmation: confirmation ? depositConfirmationSummary(confirmation) : null,
      code: guidance.code,
      message: guidance.message,
      nextStep: guidance.nextStep,
      guidance: guidance,
      receiptPath: '/api/payments/receipt/' + encodeURIComponent(fresh.reference_id)
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/withdraw (auth; non-student own wallet/admin)    */
/* Manual payout recording: funds are paid outside the app and marked  */
/* PAID immediately with the 8% developer fee retained.                */
/* ------------------------------------------------------------------ */
router.post('/withdraw', requireAuth, validateWithdrawal, async function (req, res, next) {
  try {
    const body = req.body || {};
    const callerRole = String(req.user.role || '').toUpperCase();
    if (callerRole === 'STUDENT') {
      return res.status(403).json({ message: 'Students must request withdrawals from the student portal.' });
    }
    const target = await getUserById(body.userId);
    if (!target) return res.status(404).json({ message: 'Wallet user not found.' });
    if (!canManageWallet(req.user, target)) {
      return res.status(403).json({ message: 'You cannot withdraw from this wallet.' });
    }
    if (String(target.role || '').toUpperCase() === 'STUDENT' && callerRole !== 'ADMIN') {
      return res.status(403).json({ message: 'Student wallets can only be paid out through approved withdrawal requests.' });
    }

    const rawReference = body.payoutReference !== undefined
      ? body.payoutReference
      : (body.transactionReference !== undefined ? body.transactionReference : body.reference);
    const referenceInput = cleanReferenceInput(rawReference);
    if (referenceInput.error) return res.status(400).json({ message: referenceInput.error });

    const source = String(body.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'SAVINGS' : 'PLAY';
    const amount = round2(Number(body.amount));
    const wallet = (await getWalletByUserId(target.id)) || (await ensureWalletForUser(target.id));
    const field = sourceField(source);
    const balance = round2(Number(wallet[field] || 0));
    if (balance < amount) {
      return res.status(400).json({ message: 'Insufficient ' + sourceLabel(source) + ' balance for this withdrawal.' });
    }

    const fee = computeDeveloperFee(amount);
    const net = round2(amount - fee);
    if (!(net > 0)) {
      return res.status(400).json({ message: 'Withdrawal amount is too small after the ' + FEE_CONFIG.developerFeePercent + '% developer fee.' });
    }

    const phone = normalizeUgandaPhone(body.phone || target.phone_number || req.user.phone_number);
    if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan phone number for the payout.' });

    const manualReference = referenceInput.value ||
      ('MANUAL-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase());

    const newBalance = round2(balance - amount);
    const patch = {};
    patch[field] = newBalance;
    await updateWallet(wallet.id, patch);

    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'WITHDRAWAL',
      amount: amount,
      balance_after: newBalance,
      description: sourceLabel(source).charAt(0).toUpperCase() + sourceLabel(source).slice(1) +
        ' manual payout of ' + amount.toLocaleString('en-US') + ' UGX (net ' + net.toLocaleString('en-US') +
        ' UGX after ' + FEE_CONFIG.developerFeePercent + '% developer fee) recorded as paid to ' + phone,
      reference_text: manualReference
    });
    await creditDeveloperFee(
      fee,
      'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on manual withdrawal of ' + amount.toLocaleString('en-US') + ' UGX to ' + phone,
      'WD-FEE-' + manualReference
    );

    return res.json({
      message: 'Withdrawal recorded as paid manually to ' + phone + '.',
      status: 'PAID',
      source: source,
      grossAmount: amount,
      fee: fee,
      netAmount: net,
      phone: phone,
      referenceId: manualReference,
      payoutReference: manualReference,
      mode: 'manual',
      payoutMode: 'manual',
      newBalance: newBalance
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/payments/withdraw-requests (role-scoped)                   */
/* ------------------------------------------------------------------ */
router.get('/withdraw-requests', requireAuth, async function (req, res, next) {
  try {
    const requests = await usersRouter.listScopedWithdrawals(req);
    return res.json(requests);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/withdraw-requests/:id/approve|reject             */
/* ------------------------------------------------------------------ */
router.post('/withdraw-requests/:id/approve', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const result = await usersRouter.reviewWithdrawal(req, req.params.id, 'approve', body.reason || body.note || '', { parentOnly: false });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

router.post('/withdraw-requests/:id/reject', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const result = await usersRouter.reviewWithdrawal(req, req.params.id, 'reject', body.reason || body.note || '', { parentOnly: false });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/withdraw-requests/:id/payout                     */
/* Records a manual payout (phone + optional reference) as PAID.       */
/* ------------------------------------------------------------------ */
router.post('/withdraw-requests/:id/payout', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const result = await usersRouter.payoutWithdrawalRequest(req, req.params.id, body);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

/* ================================================================== */
/* Finance admin manual wallet deposits (SMS verified, 24h window)    */
/* ================================================================== */

const MANUAL_DEPOSIT_WINDOW_HOURS = 24;
const MANUAL_DEPOSIT_MAX_ATTEMPTS = 5;

function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function otpExpiryIso() {
  return new Date(Date.now() + env.OTP_TTL_MINUTES * 60 * 1000).toISOString();
}

function manualDepositReference() {
  return 'MAN-' + Date.now().toString(36).toUpperCase() + '-' +
    crypto.randomBytes(3).toString('hex').toUpperCase();
}

function isFinanceOrAdmin(role) {
  const r = String(role || '').toUpperCase();
  return r === 'FINANCE_ADMIN' || r === 'ADMIN';
}

/* Resolve the student target by ID or registered phone, scoped to the
 * finance admin's school (super admins can manage any school). */
async function resolveStudentForFinance(req, body) {
  const callerRole = String(req.user.role || '').toUpperCase();
  const rawId = body.studentId !== undefined ? body.studentId : body.userId;
  const rawPhone = body.studentPhone !== undefined ? body.studentPhone : body.studentPhoneNumber;
  let student = null;

  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
    student = await getUserById(String(rawId).trim());
    if (!student) throw httpError('Student not found.', 404);
  } else if (rawPhone !== undefined && rawPhone !== null && String(rawPhone).trim() !== '') {
    const phone = normalizeUgandaPhone(rawPhone);
    if (!phone) throw httpError('Enter a valid Ugandan phone number for the student.', 400);
    if (callerRole === 'FINANCE_ADMIN') {
      student = await findUserByPhone(phone, String(req.user.school_code || '').toUpperCase());
    } else {
      const matches = (await listUsers({ role: 'STUDENT' })).filter(function (u) {
        return String(u.phone_number || '') === phone;
      });
      if (matches.length > 1) throw httpError('More than one student uses that phone number. Search by student ID instead.', 400);
      student = matches[0] || null;
    }
    if (!student) throw httpError('No student with that registered phone number was found.', 404);
  } else {
    throw httpError('Enter the student ID or the student\'s registered phone number.', 400);
  }

  if (String(student.role || '').toUpperCase() !== 'STUDENT') {
    throw httpError('Only student wallets can be managed with manual deposits.', 400);
  }
  if (callerRole === 'FINANCE_ADMIN') {
    if (!req.user.school_code || !sameValue(student.school_code, req.user.school_code)) {
      throw httpError('You can only manage students in your own school.', 403);
    }
  }
  return student;
}

/* ------------------------------------------------------------------ */
/* POST /api/payments/manual-deposit/send-code                         */
/* Sends a 6-digit code to the FINANCE ADMIN'S registered phone.       */
/* ------------------------------------------------------------------ */
router.post('/manual-deposit/send-code', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const student = await resolveStudentForFinance(req, body);
    const adminPhone = normalizeUgandaPhone(req.user.phone_number);
    if (!adminPhone) {
      return res.status(400).json({
        code: 'ADMIN_PHONE_REQUIRED',
        message: 'Your finance admin account has no registered phone number. Add and verify your phone number in your profile before adding funds manually.'
      });
    }
    const configured = sms.isSmsConfigured();
    if (!configured && !env.EXPOSE_RESET_CODE) {
      return res.status(503).json({ message: 'SMS verification is not configured on this platform yet.' });
    }

    const existing = await getLatestActionVerification(req.user.id, 'MANUAL_DEPOSIT', student.id);
    if (existing && !env.EXPOSE_RESET_CODE && existing.created_at) {
      const elapsed = Date.now() - new Date(existing.created_at).getTime();
      const cooldownMs = Number(env.OTP_RESEND_COOLDOWN_SECONDS || 0) * 1000;
      if (cooldownMs > 0 && elapsed < cooldownMs) {
        return res.json({
          message: 'A verification code was sent to your registered phone recently. Please wait a moment before requesting another.',
          phone: sms.maskPhone(adminPhone),
          delivery: configured ? 'sms' : 'dev',
          retryAfterSeconds: Math.ceil((cooldownMs - elapsed) / 1000),
          expiresAt: existing.expires_at,
          student: publicUser(student)
        });
      }
    }

    const code = generateOtp();
    const expiresAt = otpExpiryIso();
    const verification = await createActionVerification({
      adminId: req.user.id,
      purpose: 'MANUAL_DEPOSIT',
      targetUserId: student.id,
      phoneNumber: adminPhone,
      codeHash: hashResetCode(code),
      payload: { studentId: student.id },
      expiresAt: expiresAt
    });

    const payload = {
      message: 'Verification code sent by SMS to your registered phone ' + sms.maskPhone(adminPhone) + '. ' +
        'After verification you can add funds to ' + student.username + '\'s wallet for 24 hours.',
      phone: sms.maskPhone(adminPhone),
      delivery: configured ? 'sms' : 'dev',
      expiresAt: expiresAt,
      student: publicUser(student)
    };
    if (configured) {
      const sent = await sms.sendOtp(adminPhone, 'manual_deposit', code);
      if (!sent.ok) {
        await deleteActionVerification(verification.id);
        return res.status(502).json({ message: sent.error || 'Could not send the SMS right now. Please try again shortly.' });
      }
      if (sent.status === 'sandbox') payload.delivery = 'sandbox';
    }
    if (env.EXPOSE_RESET_CODE) payload.code = code;
    return res.json(payload);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/manual-deposit/verify                            */
/* Verifies the finance admin's SMS code and opens a 24-hour grant for */
/* that admin to add funds to the selected student.                    */
/* ------------------------------------------------------------------ */
router.post('/manual-deposit/verify', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const student = await resolveStudentForFinance(req, body);
    const code = String(body.code || '').trim();
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ message: 'Enter the 6-digit verification code.' });

    const entry = await getLatestActionVerification(req.user.id, 'MANUAL_DEPOSIT', student.id);
    if (!entry || new Date(entry.expires_at).getTime() <= Date.now()) {
      if (entry) await deleteActionVerification(entry.id);
      return res.status(400).json({ message: 'Invalid or expired verification code. Request a new code and try again.' });
    }
    const matches = safeEqualHex(hashResetCode(code), entry.code_hash);
    if (!matches) {
      const updated = await incrementActionVerificationAttempts(entry.id);
      if (updated && Number(updated.attempts || 0) >= MANUAL_DEPOSIT_MAX_ATTEMPTS) {
        await deleteActionVerification(entry.id);
      }
      return res.status(400).json({ message: 'Invalid or expired verification code. Request a new code and try again.' });
    }

    await markActionVerificationVerified(entry.id);
    const expiresAt = new Date(Date.now() + MANUAL_DEPOSIT_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
    const grant = await createManualDepositGrant({
      adminId: req.user.id,
      studentId: student.id,
      phoneNumber: entry.phone_number,
      expiresAt: expiresAt
    });
    try {
      await createAdminAuditLog({
        actorId: req.user.id,
        action: 'MANUAL_DEPOSIT_VERIFIED',
        targetUserId: student.id,
        details: { grantId: grant.id, expiresAt: expiresAt, phone: sms.maskPhone(entry.phone_number) }
      });
    } catch (auditErr) { /* best-effort audit */ }

    return res.json({
      message: 'SMS verified. You can add funds to ' + student.username + '\'s wallet for the next 24 hours.',
      grant: {
        id: grant.id,
        studentId: student.id,
        grantedAt: grant.granted_at || new Date().toISOString(),
        expiresAt: expiresAt
      },
      expiresAt: expiresAt,
      student: publicUser(student)
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/payments/manual-deposit/status?studentId=...               */
/* ------------------------------------------------------------------ */
router.get('/manual-deposit/status', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const body = {
      studentId: req.query.studentId !== undefined ? req.query.studentId : req.query.userId,
      studentPhone: req.query.studentPhone
    };
    const student = await resolveStudentForFinance(req, body);
    const grant = await getActiveManualDepositGrant(req.user.id, student.id);
    return res.json({
      student: publicUser(student),
      active: Boolean(grant),
      expiresAt: grant ? grant.expires_at : null,
      grant: grant || null
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/manual-deposit                                   */
/* Adds funds manually (bypassing NardoPay) after SMS verification.    */
/* Keeps every manual deposit record + the 8% developer fee ledger.    */
/* ------------------------------------------------------------------ */
router.post('/manual-deposit', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const student = await resolveStudentForFinance(req, body);
    const amount = round2(Number(body.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
      return res.status(400).json({ message: 'Deposit amount must be greater than 0 and not more than UGX 10,000,000.' });
    }
    const note = body.note === undefined || body.note === null ? null : String(body.note).trim().slice(0, 300);

    const grant = await getActiveManualDepositGrant(req.user.id, student.id);
    if (!grant) {
      return res.status(403).json({
        code: 'SMS_GRANT_REQUIRED',
        message: 'SMS verification is required before adding funds. Send and verify the code sent to your registered phone. A verification is valid for 24 hours.'
      });
    }

    const fee = computeDeveloperFee(amount);
    const netAmount = round2(amount - fee);
    if (!(netAmount > 0)) {
      return res.status(400).json({ message: 'Deposit amount is too small after the ' + FEE_CONFIG.developerFeePercent + '% developer fee.' });
    }
    const referenceId = manualDepositReference();
    const addedByRole = String(req.user.role || '').toUpperCase() === 'ADMIN' ? 'super admin' : 'finance admin';

    const result = await applyManualDeposit({
      targetUserId: student.id,
      addedBy: req.user.id,
      amount: amount,
      fee: fee,
      netAmount: netAmount,
      description: 'Manual deposit of ' + amount.toLocaleString('en-US') + ' UGX by ' + addedByRole +
        ' (' + req.user.username + ') after SMS verification' +
        (fee > 0 ? ' - net ' + netAmount.toLocaleString('en-US') + ' UGX after ' +
          fee.toLocaleString('en-US') + ' UGX developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : '') +
        (note ? '. Note: ' + note : ''),
      referenceId: referenceId,
      feeReference: 'MD-FEE-' + referenceId,
      feeDescription: 'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on manual deposit #' + referenceId,
      phoneNumber: grant.phone_number || req.user.phone_number || null,
      note: note,
      verificationId: null
    });

    return res.status(201).json({
      message: 'Manual deposit of ' + amount.toLocaleString('en-US') + ' UGX added to ' + student.username +
        '\'s wallet. Net credited: ' + netAmount.toLocaleString('en-US') + ' UGX.',
      referenceId: referenceId,
      amount: amount,
      fee: fee,
      netAmount: netAmount,
      newBalance: round2(result.newBalance),
      wallet: result.wallet,
      transaction: result.transaction,
      manualDeposit: result.manualDeposit,
      student: publicUser(student),
      grantExpiresAt: grant.expires_at
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/payments/manual-deposits (ADMIN / FINANCE_ADMIN, scoped)   */
/* ------------------------------------------------------------------ */
router.get('/manual-deposits', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const callerRole = String(req.user.role || '').toUpperCase();
    const filters = {};
    if (req.query.studentId) filters.targetUserId = req.query.studentId;
    const records = await listManualDeposits(filters);
    const out = [];
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i];
      const student = await getUserById(r.target_user_id);
      if (callerRole === 'FINANCE_ADMIN' &&
          (!req.user.school_code || !student || !sameValue(student.school_code, req.user.school_code))) continue;
      const addedBy = r.added_by ? await getUserById(r.added_by) : null;
      out.push(Object.assign({}, r, {
        student_name: student ? student.username : null,
        student_phone: student ? student.phone_number : null,
        added_by_name: addedBy ? addedBy.username : null
      }));
    }
    return res.json(out);
  } catch (err) {
    return next(err);
  }
});

/* ================================================================== */
/* Super admin wallet fund revocation (reason required)                */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* POST /api/payments/revoke (ADMIN only)                              */
/* ------------------------------------------------------------------ */
router.post('/revoke', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const rawId = body.studentId !== undefined ? body.studentId : body.userId;
    if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
      return res.status(400).json({ message: 'Choose the student whose wallet funds should be revoked.' });
    }
    const student = await getUserById(String(rawId).trim());
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (String(student.role || '').toUpperCase() !== 'STUDENT') {
      return res.status(400).json({ message: 'Funds can only be revoked from a student wallet.' });
    }
    const amount = round2(Number(body.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
      return res.status(400).json({ message: 'Revocation amount must be greater than 0 and not more than UGX 10,000,000.' });
    }
    const reason = String(body.reason === undefined || body.reason === null ? '' : body.reason).trim();
    if (reason.length < 3) {
      return res.status(400).json({ code: 'REASON_REQUIRED', message: 'A reason of at least 3 characters is required to revoke funds.' });
    }
    if (reason.length > 500) return res.status(400).json({ message: 'Reason must be 500 characters or fewer.' });
    const source = String(body.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'SAVINGS' : 'PLAY';

    const result = await revokeWalletFunds({
      targetUserId: student.id,
      amount: amount,
      source: source,
      reason: reason,
      revokedBy: req.user.id
    });
    return res.json({
      message: 'Revoked ' + amount.toLocaleString('en-US') + ' UGX from ' + student.username + '\'s ' +
        source.toLowerCase() + ' wallet.',
      student: publicUser(student),
      revocation: result.revocation,
      transaction: result.transaction,
      wallet: result.wallet,
      newBalance: round2(result.newBalance)
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/payments/revocations (ADMIN / FINANCE_ADMIN)               */
/* ------------------------------------------------------------------ */
router.get('/revocations', requireAuth, requireRole('ADMIN', 'FINANCE_ADMIN'), async function (req, res, next) {
  try {
    const callerRole = String(req.user.role || '').toUpperCase();
    const filters = {};
    if (req.query.studentId) filters.studentId = req.query.studentId;
    const rows = await listWalletRevocations(filters);
    const out = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const student = await getUserById(r.student_id);
      if (callerRole === 'FINANCE_ADMIN' &&
          (!req.user.school_code || !student || !sameValue(student.school_code, req.user.school_code))) continue;
      const by = r.revoked_by ? await getUserById(r.revoked_by) : null;
      out.push(Object.assign({}, r, {
        student_name: student ? student.username : null,
        student_phone: student ? student.phone_number : null,
        revoked_by_name: by ? by.username : null
      }));
    }
    return res.json(out);
  } catch (err) {
    return next(err);
  }
});

/* ================================================================== */
/* Finance transaction search by transaction ID / reference / phone     */
/* ================================================================== */

function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function phoneQueryVariants(query) {
  const raw = String(query || '').trim();
  if (/^\+?[\d\s\-()]{7,16}$/.test(raw)) {
    const normalized = normalizeUgandaPhone(raw);
    if (normalized) return [normalized, '0' + normalized.slice(3), normalized.slice(3)];
    const digits = phoneDigits(raw);
    if (digits.length >= 6) return [digits];
  }
  return [];
}

function phoneMatchesQuery(query, phone) {
  const target = phoneDigits(phone);
  if (!target) return false;
  const variants = phoneQueryVariants(query);
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i];
    if (v.length >= 4 && target.indexOf(v) !== -1) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* GET /api/payments/search?q=... (ADMIN / FINANCE_ADMIN)              */
/* Search payments, manual deposits and wallet ledger transactions by  */
/* transaction ID/reference or by the phone number used to pay.        */
/* ------------------------------------------------------------------ */
router.get('/search', requireAuth, requireRole('FINANCE_ADMIN', 'ADMIN'), async function (req, res, next) {
  try {
    const query = String(req.query.q === undefined || req.query.q === null ? '' : req.query.q).trim();
    if (!query) return res.status(400).json({ message: 'Enter a transaction ID, reference or phone number to search.' });
    if (query.length > 120) return res.status(400).json({ message: 'Search text must be 120 characters or fewer.' });

    const callerRole = String(req.user.role || '').toUpperCase();
    const schoolCode = String(req.user.school_code || '').trim().toUpperCase();
    const allUsers = callerRole === 'FINANCE_ADMIN'
      ? (schoolCode ? await listUsers({ schoolCode: schoolCode }) : [])
      : await listUsers({});
    const userMap = {};
    allUsers.forEach(function (u) { userMap[String(u.id)] = u; });

    const walletOwner = {};
    for (let i = 0; i < allUsers.length; i += 1) {
      const w = await getWalletByUserId(allUsers[i].id);
      if (w) walletOwner[String(w.id)] = allUsers[i];
    }

    const ql = query.toLowerCase();
    const results = [];

    const payments = await listAllPayments();
    for (let i = 0; i < payments.length; i += 1) {
      const p = payments[i];
      const owner = userMap[String(p.target_user_id)] || null;
      if (callerRole === 'FINANCE_ADMIN' && !owner) continue;
      const idMatch = [p.reference_id, p.provider_reference, p.provider_receipt_reference, p.provider_link_id, p.provider_link_code, p.id]
        .some(function (v) { return v !== null && v !== undefined && String(v).toLowerCase().indexOf(ql) !== -1; });
      const phoneMatch = phoneMatchesQuery(query, p.phone) || (owner && phoneMatchesQuery(query, owner.phone_number));
      if (!idMatch && !phoneMatch) continue;
      const providerName = paymentProviderName(p);
      const depositDescription = providerName + ' deposit';
      results.push({
        kind: 'NARDO_DEPOSIT',
        record_type: depositDescription,
        id: p.id,
        reference: p.reference_id,
        amount: round2(Number(p.amount || 0)),
        fee: round2(Number(p.fee || 0)),
        net_amount: round2(Number(p.net_amount !== undefined && p.net_amount !== null ? p.net_amount : p.amount || 0)),
        status: String(p.status || '').toUpperCase(),
        currency: String(p.currency || 'UGX').toUpperCase(),
        phone: p.phone || (owner && owner.phone_number) || null,
        description: depositDescription,
        credited: p.credited === true && String(p.status || '').toUpperCase() === 'SUCCESSFUL',
        receipt_path: '/api/payments/receipt/' + encodeURIComponent(p.reference_id),
        guidance: paymentStatusGuidance(p),
        user: owner ? {
          id: owner.id, username: owner.username, phone_number: owner.phone_number || null,
          school_code: owner.school_code || null, avatar_url: owner.avatar_url || null
        } : null,
        created_at: p.created_at || null,
        completed_at: p.completed_at || null
      });
    }

    const manualDeposits = await listManualDeposits({});
    for (let i = 0; i < manualDeposits.length; i += 1) {
      const m = manualDeposits[i];
      const owner = userMap[String(m.target_user_id)] || null;
      if (callerRole === 'FINANCE_ADMIN' && !owner) continue;
      const idMatch = [m.reference_id, m.id].some(function (v) {
        return v !== null && v !== undefined && String(v).toLowerCase().indexOf(ql) !== -1;
      });
      const phoneMatch = phoneMatchesQuery(query, m.phone_number) || (owner && phoneMatchesQuery(query, owner.phone_number));
      if (!idMatch && !phoneMatch) continue;
      results.push({
        kind: 'MANUAL_DEPOSIT',
        record_type: 'Manual deposit',
        id: m.id,
        reference: m.reference_id,
        amount: round2(Number(m.amount || 0)),
        fee: round2(Number(m.fee || 0)),
        net_amount: round2(Number(m.net_amount || 0)),
        status: 'COMPLETED',
        currency: 'UGX',
        phone: m.phone_number || (owner && owner.phone_number) || null,
        description: 'Manual deposit by finance admin' + (m.note ? ': ' + m.note : ''),
        user: owner ? {
          id: owner.id, username: owner.username, phone_number: owner.phone_number || null,
          school_code: owner.school_code || null, avatar_url: owner.avatar_url || null
        } : null,
        created_at: m.created_at || null,
        completed_at: m.created_at || null
      });
    }

    const transactions = await listAllTransactions();
    for (let i = 0; i < transactions.length; i += 1) {
      const t = transactions[i];
      const owner = walletOwner[String(t.wallet_id)] || null;
      if (callerRole === 'FINANCE_ADMIN' && !owner) continue;
      const text = [t.id, t.reference_text, t.description, t.trans_type]
        .map(function (v) { return v === null || v === undefined ? '' : String(v); }).join(' ').toLowerCase();
      const idMatch = text.indexOf(ql) !== -1;
      const phoneMatch = owner && phoneDigits(query).length >= 6 && phoneMatchesQuery(query, owner.phone_number);
      if (!idMatch && !phoneMatch) continue;
      results.push({
        kind: 'TRANSACTION',
        record_type: String(t.trans_type || 'TRANSACTION').replace(/_/g, ' '),
        id: t.id,
        reference: t.reference_text || null,
        amount: round2(Number(t.amount || 0)),
        fee: 0,
        net_amount: round2(Number(t.amount || 0)),
        status: 'POSTED',
        currency: 'UGX',
        phone: (owner && owner.phone_number) || null,
        description: t.description || '',
        balance_after: round2(Number(t.balance_after || 0)),
        user: owner ? {
          id: owner.id, username: owner.username, phone_number: owner.phone_number || null,
          school_code: owner.school_code || null, avatar_url: owner.avatar_url || null
        } : null,
        created_at: t.timestamp || null,
        completed_at: t.timestamp || null
      });
    }

    results.sort(function (a, b) {
      const ta = new Date(a.created_at || 0).getTime();
      const tb = new Date(b.created_at || 0).getTime();
      if (tb !== ta) return tb - ta;
      return Number(b.id) - Number(a.id);
    });
    const capped = results.slice(0, 200);
    return res.json({
      query: query,
      count: results.length,
      returned: capped.length,
      results: capped
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
