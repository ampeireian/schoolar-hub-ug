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
  getUserById,
  getWalletByUserId,
  ensureWalletForUser,
  updateWallet,
  createTransaction,
  listTransactionsByWalletId,
  createPayment,
  getPaymentByReference,
  updatePaymentByReference,
  createSubscription,
  getSubscriptionByReference,
  updateSubscriptionByReference,
  withLock
} = require('../supabase');
const { computeDeveloperFee, creditDeveloperFee, sourceField, sourceLabel } = require('../walletService');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { normalizeUgandaPhone, validateWithdrawal } = require('../middleware/validation');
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
    return parsed.toString();
  } catch (err) {
    return '';
  }
}

async function markPaymentFailed(referenceId) {
  try {
    await updatePaymentByReference(referenceId, {
      status: 'FAILED',
      completed_at: new Date().toISOString()
    });
  } catch (err) { /* best effort */ }
}

async function creditDepositOnce(paymentRecord) {
  const ref = String(paymentRecord.reference_id || '');
  return withLock('deposit:' + ref, async function () {
    const current = await getPaymentByReference(ref);
    if (!current) throw httpError('Payment record not found.', 404);

    const wallet = (await getWalletByUserId(current.target_user_id)) || (await ensureWalletForUser(current.target_user_id));
    if (current.credited === true) {
      await updatePaymentByReference(ref, { status: 'SUCCESSFUL', credited: true });
      return { wallet: wallet, credited: false, duplicate: true };
    }

    const transactions = await listTransactionsByWalletId(wallet.id);
    const already = transactions.some(function (t) {
      return String(t.trans_type || '').toUpperCase() === 'DEPOSIT' && String(t.reference_text || '') === ref;
    });

    const gross = round2(current.amount);
    const fee = round2(current.fee);
    const net = round2(current.net_amount === undefined || current.net_amount === null ? gross - fee : current.net_amount);
    const currency = String(current.currency || 'UGX').toUpperCase();
    let newBalance = round2(wallet.play_balance);

    if (!already) {
      newBalance = round2(Number(wallet.play_balance || 0) + net);
      await updateWallet(wallet.id, { play_balance: newBalance });
      await createTransaction({
        wallet_id: wallet.id,
        trans_type: 'DEPOSIT',
        amount: net,
        balance_after: newBalance,
        description: 'NardoPay deposit of ' + gross.toLocaleString('en-US') + ' ' + currency +
          (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' ' + currency + ' developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : ''),
        reference_text: ref
      });
    }

    if (fee > 0) {
      await creditDeveloperFee(
        fee,
        'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on NardoPay deposit #' + ref,
        'DEP-FEE-' + ref
      );
    }

    await updatePaymentByReference(ref, {
      status: 'SUCCESSFUL',
      credited: true,
      completed_at: new Date().toISOString()
    });

    return {
      wallet: Object.assign({}, wallet, { play_balance: newBalance }),
      credited: !already,
      duplicate: already
    };
  });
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
      roleHomePath(req.user.role) + '?payment=return'
    );
    const webhookUrl = resolveWebhookUrl(req);
    if (!webhookUrl) {
      return res.status(503).json({ message: 'NardoPay webhook URL is not configured.' });
    }

    await createPayment({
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

    const payload = {
      link_type: 'payment',
      product_name: 'Schoolar Hub UG Wallet Deposit',
      amount_mode: 'fixed',
      amount: amount,
      currency: currency,
      description: 'Schoolar Hub UG wallet deposit',
      webhook_url: webhookUrl,
      redirect_url: redirectUrl,
      metadata: {
        user_id: target.id,
        deposit_reference: reference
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
      return res.status(502).json({ message: 'NardoPay link creation failed.' });
    }

    const checkoutUrl = parseNullableLinkUrl(link && link.url);
    if (!checkoutUrl) {
      await markPaymentFailed(reference);
      return res.status(502).json({ message: 'NardoPay did not return a valid checkout URL.' });
    }

    try {
      await updatePaymentByReference(reference, {
        provider_link_id: link && (link.link_id || link.id) ? String(link.link_id || link.id) : null,
        provider_link_code: link && link.link_code ? String(link.link_code) : null,
        provider_reference: link && link.reference ? String(link.reference) : null
      });
    } catch (saveErr) { /* pending payment is already saved */ }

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
      provider: 'NardoPay'
    });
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
    const metadataRaw = eventData.metadata;
    let metadata = metadataRaw;
    if (typeof metadataRaw === 'string') {
      try { metadata = JSON.parse(metadataRaw); } catch (e) { metadata = {}; }
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};

    const ref = String(
      metadata.deposit_reference || metadata.depositReference || metadata.reference ||
      eventData.reference || ''
    ).trim();
    if (!ref) {
      return res.status(200).json({ message: 'Webhook acknowledged; no internal payment reference supplied.' });
    }

    const paymentRecord = await getPaymentByReference(ref);
    if (!paymentRecord) {
      return res.status(200).json({ message: 'Webhook acknowledged; payment reference not found.' });
    }

    if (metadata.user_id !== undefined && metadata.user_id !== null &&
        String(metadata.user_id) !== String(paymentRecord.target_user_id)) {
      return res.status(400).json({ message: 'Webhook user does not match the stored payment.' });
    }

    const isCompleted = eventName === 'payment.completed' &&
      ['', 'completed', 'successful', 'success'].indexOf(statusRaw) !== -1;
    const isFailed = ['payment.failed', 'payment.cancelled', 'payment.canceled', 'payment.expired'].indexOf(eventName) !== -1 ||
      ['failed', 'cancelled', 'canceled', 'expired'].indexOf(statusRaw) !== -1;

    if (!isCompleted && !isFailed) {
      return res.status(200).json({ message: 'Webhook acknowledged; no action taken.' });
    }

    const expectedCurrency = String(paymentRecord.currency || 'UGX').toUpperCase();
    const eventCurrency = String(eventData.currency || '').trim().toUpperCase();
    const eventAmount = round2(Number(eventData.amount));
    const expectedAmount = round2(Number(paymentRecord.amount));
    if (!Number.isFinite(eventAmount) || eventAmount !== expectedAmount) {
      return res.status(400).json({ message: 'Webhook amount does not match the stored payment.' });
    }
    if (!eventCurrency || eventCurrency !== expectedCurrency) {
      return res.status(400).json({ message: 'Webhook currency does not match the stored payment.' });
    }

    const providerReference = String(eventData.transaction_id || eventData.reference || '').trim() || null;
    if (paymentRecord.provider_reference && providerReference &&
        String(paymentRecord.provider_reference) !== providerReference) {
      return res.status(400).json({ message: 'Webhook transaction reference does not match the stored payment.' });
    }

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
          provider_reference: providerReference || paymentRecord.provider_reference || null
        });
      }
      return res.status(200).json({
        message: 'Payment marked as failed.',
        status: 'FAILED',
        reference: ref,
        credited: false
      });
    }

    if (String(paymentRecord.status || '').toUpperCase() === 'FAILED' && paymentRecord.credited !== true) {
      return res.status(200).json({
        message: 'Payment is already marked failed; completion event ignored.',
        status: 'FAILED',
        reference: ref,
        credited: false
      });
    }

    const creditedResult = await creditDepositOnce(paymentRecord);
    if (providerReference && !paymentRecord.provider_reference) {
      try { await updatePaymentByReference(ref, { provider_reference: providerReference }); } catch (e) { /* best effort */ }
    }

    return res.status(200).json({
      message: creditedResult.credited ? 'Payment completed and wallet credited.' : 'Payment already credited.',
      status: 'SUCCESSFUL',
      reference: ref,
      userId: paymentRecord.target_user_id,
      amount: expectedAmount,
      currency: expectedCurrency,
      newBalance: round2(creditedResult.wallet.play_balance),
      credited: creditedResult.credited,
      duplicate: !creditedResult.credited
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
      '/parent.html?payment=return&subscription=1'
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

    const payload = {
      link_type: 'payment',
      product_name: 'Schoolar Hub UG Parent Term Subscription',
      amount_mode: 'fixed',
      amount: amount,
      currency: currency,
      description: 'Schoolar Hub UG parent term subscription (UGX ' + amount.toLocaleString('en-US') + ')',
      webhook_url: webhookUrl,
      redirect_url: redirectUrl,
      metadata: {
        parent_user_id: req.user.id,
        subscription_reference: reference,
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
      return res.status(502).json({ message: 'NardoPay subscription link creation failed.' });
    }

    const checkoutUrl = parseNullableLinkUrl(link && link.url);
    if (!checkoutUrl) {
      try { await updateSubscriptionByReference(reference, { status: 'FAILED' }); } catch (e) { /* best effort */ }
      return res.status(502).json({ message: 'NardoPay did not return a valid checkout URL.' });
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
    const metadataRaw = eventData.metadata;
    let metadata = metadataRaw;
    if (typeof metadataRaw === 'string') {
      try { metadata = JSON.parse(metadataRaw); } catch (e) { metadata = {}; }
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};

    const ref = String(
      metadata.subscription_reference || metadata.subscriptionReference ||
      metadata.reference || eventData.reference || ''
    ).trim();
    if (!ref) {
      return res.status(200).json({ message: 'Webhook acknowledged; no subscription reference supplied.' });
    }

    const record = await getSubscriptionByReference(ref);
    if (!record) {
      return res.status(200).json({ message: 'Webhook acknowledged; subscription reference not found.' });
    }

    if (metadata.parent_user_id !== undefined && metadata.parent_user_id !== null &&
        String(metadata.parent_user_id) !== String(record.parent_user_id)) {
      return res.status(400).json({ message: 'Webhook parent does not match the stored subscription.' });
    }

    const isCompleted = eventName === 'payment.completed' &&
      ['', 'completed', 'successful', 'success'].indexOf(statusRaw) !== -1;
    const isFailed = ['payment.failed', 'payment.cancelled', 'payment.canceled', 'payment.expired'].indexOf(eventName) !== -1 ||
      ['failed', 'cancelled', 'canceled', 'expired'].indexOf(statusRaw) !== -1;

    if (!isCompleted && !isFailed) {
      return res.status(200).json({ message: 'Webhook acknowledged; no action taken.' });
    }

    const eventCurrency = String(eventData.currency || '').trim().toUpperCase();
    const eventAmount = round2(Number(eventData.amount));
    const expectedAmount = round2(Number(record.amount));
    if (!Number.isFinite(eventAmount) || eventAmount !== expectedAmount) {
      return res.status(400).json({ message: 'Webhook amount does not match the stored subscription.' });
    }
    if (!eventCurrency || eventCurrency !== String(record.currency || 'UGX').toUpperCase()) {
      return res.status(400).json({ message: 'Webhook currency does not match the stored subscription.' });
    }

    const providerReference = String(eventData.transaction_id || eventData.reference || '').trim() || null;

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

    const paidAt = new Date().toISOString();
    const updated = await updateSubscriptionByReference(ref, {
      status: 'PAID',
      paid_at: paidAt,
      expires_at: expiryForDate(paidAt),
      term: termForDate(paidAt),
      provider_reference: providerReference || record.provider_reference || null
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

    let fresh = payment;
    if (String(fresh.status || '').toUpperCase() === 'SUCCESSFUL' && fresh.credited !== true) {
      try {
        await creditDepositOnce(fresh);
        fresh = (await getPaymentByReference(ref)) || fresh;
      } catch (creditErr) { /* status endpoint stays read-safe */ }
    }

    let wallet = await getWalletByUserId(fresh.target_user_id);
    if (!wallet) wallet = await ensureWalletForUser(fresh.target_user_id);
    const finalStatus = String(fresh.status || 'PENDING').toUpperCase();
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
      credited: fresh.credited === true,
      newBalance: round2(Number(wallet.play_balance || 0))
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

module.exports = router;
