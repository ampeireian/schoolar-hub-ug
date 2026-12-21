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
const env = require('../config/env');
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
const { computeDeveloperFee, creditDeveloperFee, sourceField, sourceLabel } = require('../walletService');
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

    let status = String(payment.status || 'PENDING').toUpperCase();
    if (status !== 'SUCCESSFUL' && status !== 'FAILED' && status !== 'EXPIRED') {
      try {
        const provider = await momo.checkPaymentStatus(ref);
        const nextStatus = String((provider && provider.status) || status).toUpperCase();
        if (nextStatus === 'SUCCESSFUL' || nextStatus === 'FAILED' || nextStatus === 'EXPIRED') {
          status = nextStatus;
          await updatePaymentByReference(ref, {
            status: status,
            completed_at: status === 'SUCCESSFUL' ? new Date().toISOString() : payment.completed_at || null
          });
        }
      } catch (providerErr) {
        /* Keep the stored status when the provider cannot be reached. */
      }
    }

    if (status === 'SUCCESSFUL' && payment.credited !== true) {
      try { await creditDepositOnce(payment); } catch (creditErr) { /* status endpoint stays read-safe */ }
    }

    const fresh = (await getPaymentByReference(ref)) || payment;
    let wallet = await getWalletByUserId(fresh.target_user_id);
    if (!wallet) wallet = await ensureWalletForUser(fresh.target_user_id);
    const finalStatus = String(fresh.status || status).toUpperCase();
    return res.json({
      referenceId: fresh.reference_id,
      status: finalStatus,
      mode: fresh.mode || momo.getMode(),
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
/* Students must use the withdrawal request flow.                      */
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
      return res.status(400).json({ message: 'Withdrawal amount is too small after the 10% developer fee.' });
    }

    const phone = momo.normalizePhone(body.phone || target.phone_number || req.user.phone_number);
    if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan MoMo number for the payout.' });

    const newBalance = round2(balance - amount);
    const patch = {};
    patch[field] = newBalance;
    await updateWallet(wallet.id, patch);

    const payout = await momo.requestWithdrawal({
      phone: phone,
      amount: net,
      userId: target.id,
      reference: 'WD-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    });
    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'WITHDRAWAL',
      amount: amount,
      balance_after: newBalance,
      description: sourceLabel(source).charAt(0).toUpperCase() + sourceLabel(source).slice(1) + ' withdrawal of ' +
        amount.toLocaleString('en-US') + ' UGX (net ' + net.toLocaleString('en-US') + ' UGX after 10% developer fee) to ' + phone,
      reference_text: payout.referenceId
    });
    await creditDeveloperFee(
      fee,
      'Developer fee (10%) on withdrawal of ' + amount.toLocaleString('en-US') + ' UGX to ' + phone,
      'WD-FEE-' + payout.referenceId
    );

    const paid = payout.status === 'SUCCESSFUL';
    return res.json({
      message: paid
        ? 'Withdrawal paid out to ' + phone + '.'
        : 'Withdrawal payout initiated; it is awaiting confirmation from MoMo.',
      status: paid ? 'PAID' : 'PROCESSING',
      source: source,
      grossAmount: amount,
      fee: fee,
      netAmount: net,
      phone: phone,
      payoutSourcePhone: momo.getTargetPhone(),
      referenceId: payout.referenceId,
      mode: payout.mode || momo.getMode(),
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
/* ------------------------------------------------------------------ */
router.post('/withdraw-requests/:id/payout', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const result = await usersRouter.payoutWithdrawalRequest(req, req.params.id, body.phone);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;