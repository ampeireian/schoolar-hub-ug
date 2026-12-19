'use strict';

/**
 * walletService.js
 * ----------------
 * Shared wallet helpers: platform/developer fee collection and fee math.
 * Every financial flow routes its 10% developer fee through this module so the
 * ledger stays consistent and idempotent.
 */

const {
  FEE_CONFIG,
  round2,
  toNumber,
  listUsers,
  getWalletByUserId,
  ensureWalletForUser,
  updateWallet,
  createTransaction,
  listTransactionsByWalletId,
  withLock
} = require('./supabase');

function feeRate() {
  return Number(FEE_CONFIG.developerFeePercent || 10) / 100;
}

function computeDeveloperFee(amount) {
  const gross = round2(amount);
  if (!(gross > 0)) return 0;
  return round2(gross * feeRate());
}

function sourceField(source) {
  return String(source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'savings_balance' : 'play_balance';
}

function sourceLabel(source) {
  return String(source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'savings' : 'play';
}

async function getPlatformWallet() {
  const admins = await listUsers({ role: 'ADMIN' });
  if (!admins.length) {
    const err = new Error('Platform wallet is not configured.');
    err.status = 500;
    throw err;
  }
  for (let i = 0; i < admins.length; i += 1) {
    const wallet = (await getWalletByUserId(admins[i].id)) || (await ensureWalletForUser(admins[i].id));
    if (wallet) return wallet;
  }
  const err = new Error('Platform wallet is not configured.');
  err.status = 500;
  throw err;
}

/**
 * Credit the 10% developer fee into the platform wallet.
 * Idempotent on `reference` for DEV_FEE ledger entries.
 */
async function creditDeveloperFee(feeAmount, description, reference) {
  const fee = round2(feeAmount);
  if (!(fee > 0)) {
    const wallet = await getPlatformWallet();
    return { wallet: wallet, credited: 0, duplicate: false, newBalance: round2(wallet.play_balance) };
  }
  const ref = String(reference || '');

  return withLock('platform-fee', async function () {
    const wallet = await getPlatformWallet();
    if (ref) {
      const existing = await listTransactionsByWalletId(wallet.id);
      const duplicate = existing.some(function (t) {
        return String(t.trans_type || '').toUpperCase() === 'DEV_FEE' && String(t.reference_text || '') === ref;
      });
      if (duplicate) {
        return { wallet: wallet, credited: 0, duplicate: true, newBalance: round2(wallet.play_balance) };
      }
    }
    const newBalance = round2(toNumber(wallet.play_balance) + fee);
    const updated = await updateWallet(wallet.id, { play_balance: newBalance });
    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'DEV_FEE',
      amount: fee,
      balance_after: newBalance,
      description: description || ('Developer fee (' + FEE_CONFIG.developerFeePercent + '%)'),
      reference_text: ref || null
    });
    return { wallet: updated || wallet, credited: fee, duplicate: false, newBalance: newBalance };
  });
}

module.exports = {
  feeRate,
  computeDeveloperFee,
  sourceField,
  sourceLabel,
  getPlatformWallet,
  creditDeveloperFee
};
