'use strict';

/**
 * quizEngine.js
 * -------------
 * Grades a submitted attempt and settles the stake payout.
 *
 * Payout rules (score = correct / total * 100):
 *   score <= 40%         stake redirected to savings (stake - 8% platform fee)
 *                        8% developer fee goes to the platform wallet
 *   40% < score < 60%    stake returned 1x to play balance (no fee)
 *   60% <= score < 80%   2x payout minus 8% developer fee on profit
 *   score >= 80%         3x payout minus 8% developer fee on profit
 */

const {
  FEE_CONFIG,
  getAttemptById,
  updateAttempt,
  getQuizById,
  getUserById,
  getWalletByUserId,
  updateWallet,
  createTransaction,
  round2
} = require('./supabase');
const { creditDeveloperFee, feeRate } = require('./walletService');

const FEE_ON_PROFIT_RATE = feeRate(); /* 8% of profit for winning tiers (shared FEE_CONFIG) */
const WEAK_PLATFORM_FEE_RATE = feeRate(); /* 8% of stake for weak attempts (shared FEE_CONFIG) */

function engineError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

/**
 * Pure tier lookup so boundaries stay in one place.
 *   0 - 40%   -> savings_redirect (no multiplier)
 *   41 - 59%  -> break_even (1x)
 *   60 - 79%  -> double (2x)
 *   80 - 100% -> triple (3x)
 */
function determinePayoutTier(score) {
  const finalScore = round2(Math.max(0, Math.min(100, Number(score || 0))));
  if (finalScore <= 40) return { tier: 'savings_redirect', multiplier: 0 };
  if (finalScore < 60) return { tier: 'break_even', multiplier: 1 };
  if (finalScore < 80) return { tier: 'double', multiplier: 2 };
  return { tier: 'triple', multiplier: 3 };
}

/**
 * Grade an attempt and settle the payout. Safe against double grading.
 */
async function gradeQuizAndPayout(attemptId, score) {
  const attempt = await getAttemptById(attemptId);
  if (!attempt) throw engineError('Quiz attempt not found.', 404);
  if (attempt.status === 'GRADED') {
    throw engineError('This attempt has already been graded.', 400);
  }

  const stake = round2(Number(attempt.stake_amount || 0));
  if (!(stake > 0)) throw engineError('Invalid stake amount on this attempt.', 400);
  const finalScore = round2(Math.max(0, Math.min(100, Number(score || 0))));

  const wallet = await getWalletByUserId(attempt.student_id);
  if (!wallet) throw engineError('Student wallet not found.', 404);
  const quiz = await getQuizById(attempt.quiz_id);
  const quizTitle = (quiz && quiz.title) || ('Quiz #' + attempt.quiz_id);
  const student = await getUserById(attempt.student_id);
  const studentName = (student && student.username) || ('Student #' + attempt.student_id);

  const playBefore = round2(wallet.play_balance);
  const savingsBefore = round2(wallet.savings_balance);

  let tier = '';
  let multiplier = 0;
  let grossPayout = 0;
  let profit = 0;
  let fee = 0;
  let payout = 0;
  let redirected = 0;
  let newPlayBalance = playBefore;
  let newSavingsBalance = savingsBefore;

  const tierInfo = determinePayoutTier(finalScore);
  tier = tierInfo.tier;
  multiplier = tierInfo.multiplier;

  if (tier === 'savings_redirect') {
    fee = round2(stake * WEAK_PLATFORM_FEE_RATE);
    redirected = round2(stake - fee);
    newSavingsBalance = round2(savingsBefore + redirected);
    payout = 0;
  } else {
    grossPayout = round2(stake * multiplier);
    profit = round2(grossPayout - stake);
    fee = multiplier > 1 ? round2(profit * FEE_ON_PROFIT_RATE) : 0;
    payout = round2(grossPayout - fee);
    newPlayBalance = round2(playBefore + payout);
  }

  const reference = 'ATT-' + attempt.id;

  /* 1. Credit the student's wallet. */
  if (tier === 'savings_redirect') {
    await updateWallet(wallet.id, { savings_balance: newSavingsBalance });
    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'SAVINGS_REDIRECT',
      amount: redirected,
      balance_after: newSavingsBalance,
      description: 'Weak attempt (' + finalScore + '%) on "' + quizTitle + '" redirected to savings after ' + FEE_CONFIG.developerFeePercent + '% fee',
      reference_text: reference
    });
  } else {
    await updateWallet(wallet.id, { play_balance: newPlayBalance });
    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'QUIZ_PAYOUT',
      amount: payout,
      balance_after: newPlayBalance,
      description: 'Payout (' + multiplier + 'x) for "' + quizTitle + '" - score ' + finalScore + '%' +
        (fee > 0 ? ' after UGX ' + fee.toLocaleString('en-US') + ' developer fee' : ''),
      reference_text: reference
    });
  }

  /* 2. Credit the 8% developer fee to the platform wallet (idempotent). */
  if (fee > 0) {
    await creditDeveloperFee(
      fee,
      (tier === 'savings_redirect' ? 'Developer fee (' + FEE_CONFIG.developerFeePercent + '% of stake) from ' : 'Developer fee (' + FEE_CONFIG.developerFeePercent + '% of profit) from ') +
        studentName + ' on "' + quizTitle + '"',
      'ATT-FEE-' + attempt.id
    );
  }

  /* 3. Mark the attempt GRADED with a full audit trail. */
  const gradedAt = new Date().toISOString();
  await updateAttempt(attempt.id, {
    status: 'GRADED',
    score_percentage: finalScore,
    payout: tier === 'savings_redirect' ? 0 : payout,
    dev_fee: fee,
    multiplier: multiplier,
    savings_redirected: redirected,
    new_play_balance: newPlayBalance,
    new_savings_balance: newSavingsBalance,
    graded_at: gradedAt
  });

  return {
    attemptId: attempt.id,
    status: 'GRADED',
    graded: true,
    score: finalScore,
    correctAnswers: Number(attempt.correct_answers || 0),
    totalQuestions: Number(attempt.total_questions || 0),
    stake: stake,
    tier: tier,
    multiplier: multiplier,
    grossPayout: grossPayout,
    profit: profit,
    fee: fee,
    devFee: fee,
    payout: tier === 'savings_redirect' ? 0 : payout,
    newPlayBalance: newPlayBalance,
    newSavingsBalance: newSavingsBalance,
    newBalance: newPlayBalance,
    redirectedToSavings: redirected,
    savingsRedirected: redirected,
    savedToSavings: tier === 'savings_redirect',
    quizTitle: quizTitle,
    gradedAt: gradedAt
  };
}

module.exports = { gradeQuizAndPayout, determinePayoutTier, FEE_ON_PROFIT_RATE, WEAK_PLATFORM_FEE_RATE };
