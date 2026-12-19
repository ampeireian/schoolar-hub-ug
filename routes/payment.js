'use strict';

/**
 * Payments: MTN MoMo deposits, deposit status, direct withdrawals and
 * withdrawal-request approval / payout. plus NardoPay aggregator support.
 *
 * Fee model: a 10% developer fee applies to each transaction (deposits,
 * withdrawals and quiz settlements). Deposits credit the user's play balance
 * with the net amount after the 10% fee, which is credited to the platform
 * (developer) wallet with an idempotent DEV_FEE ledger entry.
 *
 * Security: pending payments are stored server-side keyed by reference id.
 * Status checks and crediting only use server-stored metadata (never
 * client-supplied userId/amount), require the caller to own the payment, and
 * crediting is idempotent under a lock.
 */

const express = require('express');
const crypto = require('crypto');
const bodyParser = require('body-parser');
const {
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
  withLock
} = require('../supabase');
const momo = require('../momoService');
const { computeDeveloperFee, creditDeveloperFee } = require('../walletService');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validateDeposit, validateWithdrawal } = require('../middleware/validation');
const usersRouter = require('./users');

const router = express.Router();

// Raw body parser for webhook signature verification
// Must be BEFORE express.json() in the middleware chain, but since we
// mount this router under /api/payments, we add it here.
router.use('/nardo-webhook', bodyParser.raw({ type: ['application/json', 'text/plain'] }));

function httpError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function canManageWallet(caller, target) {
  if (!caller || !target) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (sameValue(caller.id, target.id)) return true;
  if (role === 'PARENT') return sameValue(target.parent_id, caller.id);
  if (role === 'SCHOOL_ADMIN') return Boolean(caller.school_code && target.school_code && sameValue(caller.school_code, target.school_code));
  return false;
}

function canViewPayment(caller, payment) {
  if (!caller || !payment) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (sameValue(payment.target_user_id, caller.id) || sameValue(payment.initiated_by, caller.id)) return true;
  return false;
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
    let newBalance = round2(wallet.play_balance);

    if (!already) {
      newBalance = round2(Number(wallet.play_balance || 0) + net);
      await updateWallet(wallet.id, { play_balance: newBalance });
      await createTransaction({
        wallet_id: wallet.id,
        trans_type: 'DEPOSIT',
        amount: net,
        balance_after: newBalance,
        description: 'MTN MoMo deposit of ' + gross.toLocaleString('en-US') + ' UGX' +
          (current.phone ? ' from ' + current.phone : '') +
          (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' UGX developer fee (10%)' : ''),
        reference_text: ref
      });
    }

    if (fee > 0) {
      await creditDeveloperFee(
        fee,
        'Developer fee (10%) on deposit #' + ref + (current.phone ? ' from ' + current.phone : ''),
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
/* POST /api/payments/deposit (auth)                                   */
/* Live MTN RequestToPay prompts the payer's phone to approve a debit   */
/* into the developer/platform MoMo account; the wallet is credited     */
/* only after MoMo confirms SUCCESSFUL.                               */
/* ------------------------------------------------------------------ */
router.post('/deposit', requireAuth, validateDeposit, async function (req, res, next) {
  try {
    const body = req.body || {};
    const target = await getUserById(body.userId);
    if (!target) return res.status(404).json({ message: 'Wallet user not found.' });
    if (!canManageWallet(req.user, target)) {
      return res.status(403).json({ message: 'You cannot deposit into this wallet.' });
    }

    const phone = momo.normalizePhone(body.phone);
    if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan MoMo number, e.g. 0700123456.' });
    const amount = round2(Number(body.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
      return res.status(400).json({ message: 'Deposit amount must be greater than 0 and not more than UGX 10,000,000.' });
    }
    if (target.approved === false) {
      return res.status(400).json({ message: 'This account is still pending approval.' });
    }

    const fee = computeDeveloperFee(amount);
    const net = round2(amount - fee);

    const payment = await momo.initiateDeposit({ phone: phone, amount: amount, userId: target.id });
    const record = await createPayment({
      reference_id: payment.referenceId,
      target_user_id: target.id,
      initiated_by: req.user.id,
      amount: amount,
      fee: fee,
      net_amount: net,
      phone: phone,
      status: payment.status,
      mode: payment.mode || momo.getMode(),
      credited: false
    });

    let wallet = (await getWalletByUserId(target.id)) || (await ensureWalletForUser(target.id));
    let credited = false;

    if (payment.status === 'SUCCESSFUL') {
      const result = await creditDepositOnce(record);
      wallet = result.wallet || wallet;
      credited = result.credited;
    }

    return res.json({
      message: payment.status === 'SUCCESSFUL'
        ? 'Deposit successful. ' + net.toLocaleString('en-US') + ' UGX credited to your play balance after the 10% developer fee.'
        : 'Deposit prompt sent. Approve the MTN MoMo request on ' + phone + '; your wallet will be credited once MoMo confirms.',
      referenceId: payment.referenceId,
      status: payment.status,
      mode: payment.mode || momo.getMode(),
      amount: amount,
      fee: fee,
      netAmount: net,
      phone: phone,
      credited: credited,
      newBalance: round2(wallet.play_balance),
      wallet: wallet
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/nardo-deposit (auth)                           */
/* Creates a NardoPay checkout link for a user deposit.                */
/* The user is redirected to the NardoPay hosted URL.                 */
/* ------------------------------------------------------------------ */
router.post('/nardo-deposit', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const target = await getUserById(body.userId);
    if (!target) return res.status(404).json({ message: 'Wallet user not found.' });
    if (!canManageWallet(req.user, target)) {
      return res.status(403).json({ message: 'You cannot deposit into this wallet.' });
    }

    const amount = round2(Number(body.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
      return res.status(400).json({ message: 'Deposit amount must be greater than 0 and not more than UGX 10,000,000.' });
    }
    if (target.approved === false) {
      return res.status(400).json({ message: 'This account is still pending approval.' });
    }

    const currency = String(body.currency || 'UGX').toUpperCase();
    const description = 'Deposit for user ' + (target.id || 'unknown');

    const payload = {
      link_type: 'payment',
      product_name: 'Wallet Deposit',
      amount_mode: 'fixed',
      amount: amount,
      currency: currency,
      description: description,
      webhook_url: env.NARDOPAY_WEBHOOK_URL,
      redirect_url: body.redirect_url || '',
      metadata: {
        user_id: target.id
      }
    };

    const headers = {
      'Authorization': 'Bearer ' + env.NARDOPAY_API_KEY,
      'Content-Type': 'application/json'
    };

    const linkResponse = await fetch(env.NARDOPAY_CREATE_LINK_URL, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload)
    });

    if (!linkResponse.ok) {
      const errText = await linkResponse.text();
      return res.status(502).json({ message: 'NardoPay link creation failed: ' + errText });
    }

    const data = await linkResponse.json();
    const checkoutUrl = data.url || data.checkout_url || data.payment_url || '';

    if (!checkoutUrl) {
      return res.status(502).json({ message: 'NardoPay did not return a checkout URL.' });
    }

    return res.json({
      message: 'NardoPay checkout link generated.',
      checkoutUrl: checkoutUrl,
      amount: amount,
      currency: currency,
      reference: data.reference || null
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/nardo-webhook (public)                         */
/* NardoPay sends payment.completed events here.                     */
/* Verifies the X-NardoPay-Signature header using HMAC-SHA256.       */
/* ------------------------------------------------------------------ */
router.post('/nardo-webhook', async function (req, res, next) {
  try {
    // The raw body was captured by bodyParser.raw() middleware
    const rawBody = req.body; // Buffer from body-parser.raw
    if (!rawBody || !(rawBody instanceof Buffer)) {
      return res.status(400).json({ message: 'No raw body received.' });
    }
    const bodyString = rawBody.toString('utf8');

    // Get signature header
    const signature = req.get('X-NardoPay-Signature') || '';

    // Compute expected HMAC-SHA256 signature over raw body
    const expectedSig = crypto
      .createHmac('sha256', env.NARDOPAY_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('hex');

    // Timing-safe comparison
    const sigValid = crypto.timingSafeEqual
      ? crypto.timingSafeEqual(Buffer.from(expectedSig, 'hex'), Buffer.from(signature || '', 'hex'))
      : expectedSig === signature;

    if (!sigValid) {
      return res.status(401).json({ message: 'Invalid NardoPay webhook signature.' });
    }

    // Parse event data
    let eventData;
    try {
      eventData = JSON.parse(bodyString);
    } catch (e) {
      return res.status(400).json({ message: 'Invalid JSON in webhook body.' });
    }

    // Handle payment.completed event
    if (eventData.event === 'payment.completed' && eventData.status === 'completed') {
      const userId = eventData.metadata && eventData.metadata.user_id;
      const amount = eventData.amount;
      const currency = eventData.currency;
      const reference = eventData.reference;

      if (!userId || !amount || !currency) {
        return res.status(200).json({ message: 'Webhook received but missing required fields.' });
      }

      // Find the payment record by reference
      const paymentRecord = await getPaymentByReference(reference);
      if (!paymentRecord) {
        return res.status(200).json({ message: 'Payment reference not found.' });
      }

      // Credit the wallet (idempotent under lock)
      const creditedResult = await creditDepositOnce(paymentRecord);

      // Optionally update payment status
      await updatePaymentByReference(reference, {
        status: 'SUCCESSFUL',
        credited: true,
        completed_at: new Date().toISOString()
      });

      return res.status(200).json({
        message: 'Payment completed and wallet credited.',
        userId: userId,
        amount: amount,
        currency: currency,
        reference: reference,
        newBalance: round2(creditedResult.wallet.play_balance),
        credited: creditedResult.credited
      });
    }

    // Handle other events - just acknowledge
    return res.status(200).json({ message: 'Event received, no action taken.' });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/payments/status (auth; owner/admin of the payment only)   */
/* Never trusts client-supplied userId/amount.                         */
/* ------------------------------------------------------------------ */
module.exports = router;