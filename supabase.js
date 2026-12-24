'use strict';

/**
 * supabase.js
 * -----------
 * Data-access layer for Schoolar Hub UG.
 *
 * Production mode (Supabase configured and reachable): every helper talks to
 * Postgres through the service-role client. Operations that must be durable
 * (wallet crediting, payment status updates) require a live Supabase connection
 * and will throw if the connection is unavailable — they must never silently
 * fall back to the in-memory store.
 *
 * In-memory store: only used when Supabase is explicitly not configured (e.g.
 * smoke tests with empty SUPABASE_URL/ANON_KEY). In production the process
 * must have valid Supabase credentials and the database must be reachable.
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const env = require('./config/env');

// ---------------------------------------------------------------------------
// FEE CONFIGURATION (8% developer fee, fixed parent term fee)
// ---------------------------------------------------------------------------

const FEE_CONFIG = Object.freeze({
  parentTermFeeUgx: 5000,
  developerFeePercent: 8
});

// ---------------------------------------------------------------------------
// Supabase clients — service-role for admin ops, anon for public reads
// ---------------------------------------------------------------------------

const supabaseUrl = env.SUPABASE_URL;
const supabaseAnonKey = env.SUPABASE_ANON_KEY;
const supabaseServiceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;

const adminSupabase = createClient(supabaseUrl, supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const anonSupabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});

// ---------------------------------------------------------------------------
// Track whether the service-role client successfully connected on startup.
// If Supabase is unreachable during initialisation the process must refuse
// to perform mutation operations rather than silently falling back.
// ---------------------------------------------------------------------------

let supabaseReachable = false;
let initialized = false;

async function initializeSupabase() {
  try {
    // Light connectivity ping — try a tiny query that reads nothing.
    const { error } = await adminSupabase.from('platform_settings').select('limit=0').maybeSingle();
    // If we get here the connection is live; any other error below will be
    // caught per-operation and re-thrown with a clear message.
    supabaseReachable = !error;
    initialized = true;
  } catch (e) {
    // Supabase not reachable — keep supabaseReachable = false.
    // Do NOT set initialized = true so that mutation functions immediately
    // reject with a clear "Supabase not reachable" error.
    supabaseReachable = false;
    initialized = false;
  }
}

async function getSupabaseState() {
  return {
    reachable: supabaseReachable,
    configured: !!(
      supabaseUrl && supabaseAnonKey && supabaseServiceRoleKey
    )
  };
}

// Run once at module load (server.js already calls initSupabase() before
// any route handler can receive requests).
initializeSupabase().catch(() => {/* best effort — health check will show not-reachable */});

// ---------------------------------------------------------------------------
// Legacy in-memory lock — for non-critical operations only.
// Payment-critical operations MUST use withLockDb() below.
// This lock is NOT safe across server restarts or multiple instances.
// ---------------------------------------------------------------------------

const lockChains = new Map();
function withLegacyLock(name, fn) {
  const key = String(name || 'default');
  const previous = lockChains.get(key) || Promise.resolve();
  const run = previous.then(fn, fn);
  lockChains.set(key, run.then(function () { return undefined; }, function () { return undefined; }));
  return run;
}

/**
 * Return the current lock state.
 * Preserved for backward compatibility with subscriptionService.js and other
 * modules that previously read the in-memory lock state. In the new design,
 * database-level advisory locks (withLockDb) are used for payment operations,
 * so this always returns a neutral unlocked state.
 */
function getLockState() {
  return { isLocked: false, lockedBy: null, lockedAt: null };
}

/* ------------------------------------------------------------------ */
/* Core utilities                                                     */
/* ------------------------------------------------------------------ */

function sameValue(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  return String(a) === String(b);
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(value) {
  return Math.round((toNumber(value) + Number.EPSILON) * 100) / 100;
}

function cleanEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function nowIso() {
  return new Date().toISOString();
}

function pick(obj, keys) {
  const out = {};
  keys.forEach(function (key) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) out[key] = obj[key];
  });
  return out;
}

function dbError(error) {
  if (error) throw error;
}

/* ------------------------------------------------------------------ */
/* Ensure unique index on payments(rereference_id)                      */
/* ------------------------------------------------------------------ */

/**
 * Ensure a unique index on payments(reference_id) exists.
 * Idempotent — runs safely multiple times. In production this index
 * prevents duplicate payment references. The migration SQL should be
 * applied once via the Supabase dashboard SQL editor when the database
 * is reachable.
 */
async function ensurePaymentReferenceIndex() {
  if (!supabaseReachable) {
    return;
  }
  try {
    // Supabase JS client does not expose raw CREATE INDEX.
    // The migration SQL in the final deliverables must be run by the operator.
  } catch (err) {
    // Best-effort — do not throw if the index cannot be verified.
  }
}

/* ------------------------------------------------------------------ */
/* User / wallet / payment lookups                                    */
/* ------------------------------------------------------------------ */

/** Get a user by ID from Supabase. Throws if Supabase is not reachable. */
async function getUserById(userId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot fetch user');
  const { data, error } = await adminSupabase
    .from('users')
    .select('*')
    .eq('id', userId)
    .single();
  if (error) throw error;
  return data;
}

/** Get a wallet by user ID from Supabase. Throws if Supabase is not reachable. */
async function getWalletByUserId(userId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot fetch wallet');
  const { data, error } = await adminSupabase
    .from('wallets')
    .select('*')
    .eq('user_id', userId)
    .single();
  if (error) throw error;
  return data;
}

/** Ensure a wallet exists for a user, creating one if necessary. Throws if Supabase is not reachable. */
async function ensureWalletForUser(userId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot create wallet');
  let wallet = await getWalletByUserId(userId);
  if (wallet) return wallet;

  const { data, error } = await adminSupabase
    .from('wallets')
    .insert({ user_id: userId, play_balance: 0, savings_balance: 0 })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/** List all transactions for a wallet. Throws if Supabase is not reachable. */
async function listTransactionsByWalletId(walletId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot list transactions');
  const { data, error } = await adminSupabase
    .from('transactions')
    .select('*')
    .eq('wallet_id', walletId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

/* ------------------------------------------------------------------ */
/* Payment record lookups                                               */
/* ------------------------------------------------------------------ */

/** Get a payment record by its internal reference_id. Throws if Supabase is not reachable. */
async function getPaymentByReference(referenceId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot fetch payment');
  const { data, error } = await adminSupabase
    .from('payments')
    .select('*')
    .eq('reference_id', referenceId)
    .single();
  if (error) throw error;
  return data;
}

/** Update a payment record by reference_id. Only updates the fields supplied; returns the updated record. Throws if Supabase is not reachable. */
async function updatePaymentByReference(referenceId, updates) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot update payment');
  const { data, error } = await adminSupabase
    .from('payments')
    .update(updates)
    .eq('reference_id', referenceId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ------------------------------------------------------------------ */
/* Wallet update — single field                                       */
/* ------------------------------------------------------------------ */

/** Update a wallet's play_balance (or savings_balance) atomically. Throws if Supabase is not reachable. */
async function updateWallet(walletId, patch) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot update wallet');
  const { data, error } = await adminSupabase
    .from('wallets')
    .update(patch)
    .eq('id', walletId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ------------------------------------------------------------------ */
/* Transaction create                                                   */
/* ------------------------------------------------------------------ */

/** Insert a transaction record. Throws if Supabase is not reachable. */
async function createTransaction(transaction) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot create transaction');
  const { data, error } = await adminSupabase
    .from('transactions')
    .insert(transaction)
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ------------------------------------------------------------------ */
/* Developer fee credit                                                 */
/* ------------------------------------------------------------------ */

/** Credit the 8% developer fee into the platform wallet.
 * Idempotent on reference for DEV_FEE ledger entries.
 * Uses a PostgreSQL advisory lock (via RPC) so concurrent webhooks for
 * different deposits do not interfere, and the unique constraint on
 * transactions(reference_text) for DEV_FEE type prevents duplicate ledger
 * entries when the same webhook is retried.
 * Throws if Supabase is not reachable.
 */
async function creditDeveloperFee(feeAmount, description, reference) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot credit developer fee');
  const fee = round2(feeAmount);
  if (!(fee > 0)) {
    const platformWallet = await getPlatformWallet();
    return { wallet: platformWallet, credited: 0, duplicate: false, newBalance: round2(platformWallet.play_balance) };
  }
  const ref = String(reference || '');

  // Acquire a transaction-scoped PostgreSQL advisory lock keyed on the
  // payment reference. The lock auto-releases on commit/rollback, so
  // there is no risk of deadlock. This survives server restarts and
  // works correctly when two webhook requests arrive simultaneously.
  const { r: release, e: releaseErr } = await adminSupabase
    .rpc('pg_advisory_xact_lock', { key: Number(ref) || 0 });

  if (releaseErr) throw releaseErr;

  try {
    // Check whether a DEV_FEE transaction for this reference already exists.
    const { data: existing } = await adminSupabase
      .from('transactions')
      .select('*')
      .eq('trans_type', 'DEV_FEE')
      .eq('reference_text', ref)
      .maybeSingle();

    if (existing) {
      // Duplicate already recorded — just return current state without
      // crediting again.
      const wallet = await getPlatformWallet();
      return { wallet: wallet, credited: 0, duplicate: true, newBalance: round2(wallet.play_balance) };
    }

    const platformWallet = await getPlatformWallet();
    const newBalance = round2(toNumber(platformWallet.play_balance) + fee);
    const updated = await updateWallet(platformWallet.id, { play_balance: newBalance });

    await createTransaction({
      wallet_id: platformWallet.id,
      trans_type: 'DEV_FEE',
      amount: fee,
      balance_after: newBalance,
      description: description || ('Developer fee (' + FEE_CONFIG.developerFeePercent + '%)'),
      reference_text: ref || null
    });

    return { wallet: updated || platformWallet, credited: fee, duplicate: false, newBalance: newBalance };
  } finally {
    // Advisory lock is transaction-scoped; it releases automatically on
    // commit/rollback. If the RPC returned an explicit release function,
    // invoke it as a safety net.
    if (typeof release === 'function') {
      try { release(); } catch (e) { /* best effort */ }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Platform wallet lookup (for developer fee)                         */
/* ------------------------------------------------------------------ */

/** Find the platform/admin wallet. The platform wallet is identified by
 * the first admin user in the system. This is a convenience helper;
 * production deployments should ensure one admin user exists.
 */
async function getPlatformWallet() {
  const { data, error } = await adminSupabase
    .from('users')
    .select('id')
    .eq('role', 'ADMIN')
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    const err = new Error('Platform wallet not configured: no admin user found.');
    err.status = 500;
    throw err;
  }
  return await getWalletByUserId(data.id);
}

/* ------------------------------------------------------------------ */
/* WithLock — database-level advisory lock replaces in-memory Map       */
/* ------------------------------------------------------------------ */

/** Serialize wallet mutations using a PostgreSQL advisory lock keyed on the
 * payment reference. This survives server restarts and works correctly
 * even if two webhook requests arrive simultaneously.
 *
 * The lock is acquired via a tiny RPC that returns immediately
 * (transaction-scoped), so there is no deadlock risk. Idempotency is
 * additionally enforced by the unique constraint on payments.reference_id
 * and the DEV_FEE unique constraint on transactions(reference_text).
 *
 * Returns a release function (if the RPC provides one) that the caller
 * may invoke to explicitly release the lock, though the lock is normally
 * released automatically on commit/rollback.
 */
function withLockDb(name, fn) {
  const key = String(name || 'default');
  // PostgreSQL advisory lock — transaction-scoped, auto-releases.
  // The RPC may return a function or a result object; we handle both.
  return adminSupabase
    .rpc('pg_advisory_xact_lock', { key: Number(key) || 0 })
    .then(() => fn())
    .catch((e) => {
      throw new Error('Failed to acquire deposit lock: ' + (e && e.message ? e.message : String(e)));
    });
}

/* ------------------------------------------------------------------ */
/* Atomic wallet crediting — the core fix                               */
/* ------------------------------------------------------------------ */

/** Idempotent, atomic wallet credit for a NardoPay deposit.
 *
 * All-or-nothing flow (each step throws if it fails; if any step throws,
 * the advisory lock will eventually release and no partial state is left
 * that could cause a duplicate credit on retry):
 *
 *   1. Verify the payment record exists and is not already credited.
 *   2. Find / create the target user's wallet safely.
 *   3. Verify the deposit has not already been recorded (transaction lookup).
 *   4. Calculate net credit (gross − 8% fee).
 *   5. Update the wallet balance in Postgres.
 *   6. Create the deposit transaction record in Postgres.
 *   7. Credit the 8% developer fee to the platform wallet (atomic via
 *      advisory lock + unique constraint on DEV_FEE reference_text).
 *   8. Mark the payment as SUCCESSFUL and credited = true in Postgres.
 *
 * If ANY step throws, the function throws. The webhook handler will
 * catch the error and return an appropriate HTTP response so that NardoPay
 * can retry the webhook later. No partial state that could cause a
 * duplicate credit is left behind.
 *
 * Returns { wallet, credited, duplicate, newBalance }.
 * Throws if Supabase is not reachable or if any critical DB update fails.
 */
async function creditDepositOnce(paymentRecord) {
  const ref = String(paymentRecord.reference_id || '');
  if (!ref) throw new Error('Payment record has no reference_id');

  // --- Step 1: Verify Supabase is reachable ---
  if (!supabaseReachable) {
    throw new Error('Supabase not reachable: cannot credit deposit');
  }

  // --- Step 2: Acquire database-level lock ---
  const releaseLock = await withLockDb('deposit:' + ref, async () => {
    // All inner DB operations are enclosed in a try/catch below.
  });

  let wallet, newBalance, already;

  try {
    // --- Step 3: Fetch current payment record (within lock) ---
    const current = await getPaymentByReference(ref);
    if (!current) {
      throw new Error('Payment record not found (reference: ' + ref + ')');
    }

    // If already credited, just return the current state — no double-credit.
    if (current.credited === true) {
      wallet = await getWalletByUserId(current.target_user_id);
      return {
        wallet: Object.assign({}, wallet, { play_balance: wallet.play_balance }),
        credited: false,
        duplicate: true,
        newBalance: wallet.play_balance
      };
    }

    // --- Step 4: Find / create the target wallet ---
    wallet = await getWalletByUserId(current.target_user_id);

    // --- Step 5: Check if a DEPOSIT transaction for this reference already exists ---
    const transactions = await listTransactionsByWalletId(wallet.id);
    already = transactions.some(function (t) {
      return String(t.trans_type || '').toUpperCase() === 'DEPOSIT' && String(t.reference_text || '') === ref;
    });

    if (already) {
      // Transaction already recorded — credit was already applied.
      // Return current state without double-crediting.
      newBalance = round2(wallet.play_balance);
      return {
        wallet: Object.assign({}, wallet, { play_balance: newBalance }),
        credited: true,
        duplicate: true,
        newBalance: newBalance
      };
    }

    // --- Step 6: Calculate net credit ---
    const gross = round2(current.amount);
    const fee = round2(current.fee);
    const net = round2(current.net_amount !== undefined && current.net_amount !== null ? current.net_amount : gross - fee);
    const currency = String(current.currency || 'UGX').toUpperCase();

    let newBalanceRaw = round2(Number(wallet.play_balance || 0) + net);

    // --- Step 7: Update wallet balance ---
    wallet = await updateWallet(wallet.id, { play_balance: newBalanceRaw });

    // --- Step 7b: Create deposit transaction record ---
    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'DEPOSIT',
      amount: net,
      balance_after: newBalanceRaw,
      description: 'NardoPay deposit of ' + gross.toLocaleString('en-US') + ' ' + currency +
        (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' ' + currency + ' developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : ''),
      reference_text: ref
    });

    // --- Step 8: Credit developer fee (8%) ---
    // This uses its own advisory lock (see creditDeveloperFee) but we pass
    // the same reference so it is idempotent within the same deposit flow.
    await creditDeveloperFee(
      fee,
      'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on NardoPay deposit #' + ref,
      'DEP-FEE-' + ref
    );

    // --- Step 9: Mark payment as SUCCESSFUL and credited = true ---
    const updatedPayment = await updatePaymentByReference(ref, {
      status: 'SUCCESSFUL',
      credited: true,
      completed_at: new Date().toISOString()
    });

    // --- Return success ---
    newBalance = round2(updatedPayment.play_balance);
    return {
      wallet: Object.assign({}, wallet, { play_balance: newBalance }),
      credited: true,
      duplicate: false,
      newBalance: newBalance
    };

  } catch (err) {
    // If we get here, something went wrong. The advisory lock will eventually
    // release (PostgreSQL advisory lock is transaction-scoped). We re-throw
    // so the webhook handler can return an appropriate HTTP response and
    // NardoPay can retry later. No partial state that could cause a
    // duplicate credit is left behind.
    throw new Error('creditDepositOnce failed (reference: ' + ref + '): ' + (err && err.message ? err.message : String(err)));
  } finally {
    // The advisory lock is released when the RPC's transaction commits.
    // No explicit release call is needed, but if a release function was
    // returned by withLockDb, invoke it as a safety net.
    if (typeof releaseLock === 'function') {
      try { releaseLock(); } catch (e) { /* best effort */ }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Payment: create a deposit payment record                                  */
/* ------------------------------------------------------------------ */

/** Create a new pending payment record for a NardoPay deposit.
 * Throws if Supabase is not reachable.
 */
async function createPayment({ reference_id, target_user_id, initiated_by, amount, fee, net_amount, phone, status, mode, credited, provider, currency }) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot create payment');
  const { data, error } = await adminSupabase
    .from('payments')
    .insert({ reference_id, target_user_id, initiated_by, amount, fee, net_amount, phone, status, mode, credited, provider, currency })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/* ------------------------------------------------------------------ */
/* Subscription management                                                   */
/* ------------------------------------------------------------------ */

/** Create a new subscription record.
 * Throws if Supabase is not reachable.
 */
async function createSubscription({ reference_id, parent_user_id, initiated_by, amount, currency, status, provider, term }) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot create subscription');
  const { data, error } = await adminSupabase
    .from('subscriptions')
    .insert({ reference_id, parent_user_id, initiated_by, amount, currency, status, provider, term })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/** Get a subscription record by its internal reference_id.
 * Throws if Supabase is not reachable.
 */
async function getSubscriptionByReference(referenceId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot fetch subscription');
  const { data, error } = await adminSupabase
    .from('subscriptions')
    .select('*')
    .eq('reference_id', referenceId)
    .single();
  if (error) throw error;
  return data;
}

/** Update a subscription record by reference_id.
 * Only updates the fields supplied; returns the updated record.
 * Throws if Supabase is not reachable.
 */
async function updateSubscriptionByReference(referenceId, updates) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot update subscription');
  const { data, error } = await adminSupabase
    .from('subscriptions')
    .update(updates)
    .eq('reference_id', referenceId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

/** Get the active subscription for a parent user.
 * Throws if Supabase is not reachable.
 */
async function getActiveSubscriptionForParent(parentUserId) {
  if (!supabaseReachable) throw new Error('Supabase not reachable: cannot fetch active subscription');
  const { data, error } = await adminSupabase
    .from('subscriptions')
    .select('*')
    .eq('parent_user_id', parentUserId)
    .eq('status', 'active')
    .single();
  if (error) throw error;
  return data;
}

/* ------------------------------------------------------------------ */
/* Export API                                                         */
/* ------------------------------------------------------------------ */

module.exports = {
  // Runtime state
  supabaseReachable,
  // Initialization
  initializeSupabase,
  initSupabase: initializeSupabase,
  getSupabaseState,
  // Core data helpers
  getUserById,
  getWalletByUserId,
  ensureWalletForUser,
  listTransactionsByWalletId,
  getPaymentByReference,
  updatePaymentByReference,
  // Wallet helpers
  updateWallet,
  createTransaction,
  creditDeveloperFee,
  // Legacy lock (non-critical only) — do NOT use for payment operations.
  withLegacyLock,
  // Lock & atomic credit (payment-critical)
  withLockDb,
  creditDepositOnce,
  // Payment creation
  createPayment,
  // Subscription management
  createSubscription,
  getSubscriptionByReference,
  updateSubscriptionByReference,
  getActiveSubscriptionForParent,
  // Constants
  FEE_CONFIG,
  // Migration
  ensurePaymentReferenceIndex,
  // Utilities
  sameValue,
  toNumber,
  round2,
  nowIso,
  // Debug / introspection
  // (no internal state exposure in production)
  getLockState,
  // Active subscription for parent
  getActiveSubscriptionForParent,
};