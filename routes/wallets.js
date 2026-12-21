'use strict';

const express = require('express');
const {
  sameValue,
  publicUser,
  getUserById,
  getWalletByUserId,
  ensureWalletForUser,
  listTransactionsByWalletId
} = require('../supabase');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function canViewWallet(caller, target) {
  if (!caller || !target) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (sameValue(caller.id, target.id)) return true;
  if (role === 'PARENT') return sameValue(target.parent_id, caller.id);
  if (role === 'SCHOOL_ADMIN' || role === 'TEACHER' || role === 'FINANCE_ADMIN') {
    return Boolean(caller.school_code && target.school_code && sameValue(caller.school_code, target.school_code));
  }
  return false;
}

/* GET /api/wallet/:userId */
router.get('/:userId', requireAuth, async function (req, res, next) {
  try {
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (!canViewWallet(req.user, user)) {
      return res.status(403).json({ message: 'You cannot view this wallet.' });
    }
    const wallet = (await getWalletByUserId(user.id)) || (await ensureWalletForUser(user.id));
    const clean = publicUser(user);
    return res.json(Object.assign({}, wallet, {
      user_id: user.id,
      user: clean,
      wallet: wallet
    }));
  } catch (err) {
    return next(err);
  }
});

/* GET /api/wallet/:userId/transactions */
router.get('/:userId/transactions', requireAuth, async function (req, res, next) {
  try {
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (!canViewWallet(req.user, user)) {
      return res.status(403).json({ message: 'You cannot view these transactions.' });
    }
    const wallet = (await getWalletByUserId(user.id)) || (await ensureWalletForUser(user.id));
    const transactions = await listTransactionsByWalletId(wallet.id);
    return res.json(transactions);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
