'use strict';

const express = require('express');
const {
  round2,
  toNumber,
  FEE_CONFIG,
  listUsers,
  listSchools,
  listAllAttempts,
  listAllTransactions,
  getWalletByUserId
} = require('../supabase');
const { getPlatformWallet } = require('../walletService');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

async function buildDeveloperLogs() {
  const transactions = await listAllTransactions();
  const users = await listUsers();
  const walletOwners = {};
  for (let i = 0; i < users.length; i += 1) {
    const w = await getWalletByUserId(users[i].id);
    if (w) walletOwners[String(w.id)] = users[i];
  }
  return transactions
    .filter(function (t) { return String(t.trans_type || '').toUpperCase() === 'DEV_FEE'; })
    .map(function (t) {
      const owner = walletOwners[String(t.wallet_id)] || null;
      return Object.assign({}, t, {
        user_name: (owner && owner.username) || null,
        user_email: (owner && owner.email) || null,
        wallet_user_id: owner ? owner.id : null
      });
    });
}

/* ------------------------------------------------------------------ */
/* GET /api/dashboard/summary (ADMIN only)                             */
/* ------------------------------------------------------------------ */
router.get('/summary', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const users = await listUsers();
    const schools = await listSchools();
    const attempts = await listAllAttempts();
    const transactions = await listAllTransactions();

    const wallets = [];
    const walletByUser = {};
    for (let i = 0; i < users.length; i += 1) {
      const w = await getWalletByUserId(users[i].id);
      if (w) {
        wallets.push(w);
        walletByUser[String(users[i].id)] = w;
      }
    }

    const totalStaked = round2(attempts.reduce(function (sum, a) { return sum + toNumber(a.stake_amount); }, 0));
    const totalSavings = round2(wallets.reduce(function (sum, w) { return sum + toNumber(w.savings_balance); }, 0));
    const totalDevFees = round2(transactions.filter(function (t) {
      return String(t.trans_type || '').toUpperCase() === 'DEV_FEE';
    }).reduce(function (sum, t) { return sum + toNumber(t.amount); }, 0));

    const graded = attempts.filter(function (a) { return String(a.status || '').toUpperCase() === 'GRADED'; });
    const avgScores = graded.length
      ? round2(graded.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / graded.length)
      : 0;
    const totalPayouts = round2(graded.reduce(function (sum, a) { return sum + toNumber(a.payout); }, 0));

    const byStudent = {};
    graded.forEach(function (a) {
      const key = String(a.student_id);
      if (!byStudent[key]) {
        byStudent[key] = { student_id: a.student_id, attempts: 0, scoreSum: 0, totalPayout: 0, totalStaked: 0, bestScore: 0 };
      }
      const row = byStudent[key];
      row.attempts += 1;
      row.scoreSum += toNumber(a.score_percentage);
      row.totalPayout = round2(row.totalPayout + toNumber(a.payout));
      row.totalStaked = round2(row.totalStaked + toNumber(a.stake_amount));
      row.bestScore = Math.max(row.bestScore, toNumber(a.score_percentage));
    });

    const topStudents = Object.keys(byStudent).map(function (key) {
      const row = byStudent[key];
      const user = users.find(function (u) { return String(u.id) === key; }) || {};
      const wallet = walletByUser[key] || {};
      return {
        id: user.id !== undefined ? user.id : row.student_id,
        student_id: user.id !== undefined ? user.id : row.student_id,
        name: user.username || ('Student #' + key),
        username: user.username || ('Student #' + key),
        email: user.email || null,
        class_name: user.class_name || null,
        school_code: user.school_code || null,
        school_name: user.school_name || null,
        attempts: row.attempts,
        avgScore: round2(row.scoreSum / row.attempts),
        avg_score: round2(row.scoreSum / row.attempts),
        bestScore: round2(row.bestScore),
        totalPayout: row.totalPayout,
        totalStaked: row.totalStaked,
        play_balance: round2(wallet.play_balance),
        savings_balance: round2(wallet.savings_balance)
      };
    }).sort(function (a, b) {
      if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
      if (b.totalPayout !== a.totalPayout) return b.totalPayout - a.totalPayout;
      return b.attempts - a.attempts;
    }).slice(0, 5);

    const countRole = function (role) {
      return users.filter(function (u) { return String(u.role || '').toUpperCase() === role; }).length;
    };

    return res.json({
      totalStaked: totalStaked,
      totalSavings: totalSavings,
      totalDevFees: totalDevFees,
      totalPayouts: totalPayouts,
      avgScores: avgScores,
      counts: {
        students: countRole('STUDENT'),
        teachers: countRole('TEACHER'),
        parents: countRole('PARENT'),
        schools: schools.length,
        pendingSchools: schools.filter(function (s) { return s.approved !== true; }).length,
        attempts: attempts.length,
        gradedAttempts: graded.length,
        users: users.length,
        admins: countRole('ADMIN'),
        schoolAdmins: countRole('SCHOOL_ADMIN'),
        financeAdmins: countRole('FINANCE_ADMIN'),
        pendingUsers: users.filter(function (u) { return u.approved === false; }).length
      },
      topStudents: topStudents
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/dashboard/developer (ADMIN only)                           */
/* ------------------------------------------------------------------ */
router.get('/developer', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const logs = await buildDeveloperLogs();
    const totalDevFees = round2(logs.reduce(function (sum, t) { return sum + toNumber(t.amount); }, 0));
    const total = logs.length;
    const averageFee = total ? round2(totalDevFees / total) : 0;
    const largestFee = total ? Math.max.apply(null, logs.map(function (t) { return toNumber(t.amount); })) : 0;
    const uniqueWallets = {};
    logs.forEach(function (t) { uniqueWallets[String(t.wallet_id)] = true; });

    let platformBalance = 0;
    try {
      const platformWallet = await getPlatformWallet();
      platformBalance = platformWallet ? round2(platformWallet.play_balance) : 0;
    } catch (err) { platformBalance = 0; }

    return res.json({
      totalDevFees: totalDevFees,
      feeCount: total,
      averageFee: averageFee,
      largestFee: round2(largestFee),
      walletsReceivingFees: Object.keys(uniqueWallets).length,
      platformWalletBalance: platformBalance,
      developerFeePercent: Number(FEE_CONFIG.developerFeePercent || 10),
      payoutFeePercentOnProfit: Number(FEE_CONFIG.developerFeePercent || 10),
      feeConfig: FEE_CONFIG,
      lastFeeAt: logs.length ? logs[0].timestamp : null
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/dashboard/developer/logs (ADMIN only)                      */
/* ------------------------------------------------------------------ */
router.get('/developer/logs', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const logs = await buildDeveloperLogs();
    return res.json(logs);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
