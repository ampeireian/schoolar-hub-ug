'use strict';

/**
 * quizEngine.js
 * -------------
 * Grades a submitted attempt and settles the stake payout.
 *
 * Payout rules (score = correct / total * 100):
 *   score < 30%          stake redirected to savings (stake - 10% platform fee)
 *                        10% developer fee goes to the platform wallet
 *   30% <= score < 40%   stake returned 1x to play balance (no fee)
 *   40% <= score < 60%   2x payout minus 10% developer fee on profit
 *   60% <= score < 80%   3x payout minus 10% developer fee on profit
 *   score >= 80%         4x payout minus 10% developer fee on profit
 */

const {
  getAttemptById,
  updateAttempt,
  getQuizById,
  getUserById,
  getWalletByUserId,
  updateWallet,
  createTransaction,
  round2
} = require('./supabase');
const { creditDeveloperFee } = require('./walletService');

const FEE_ON_PROFIT_RATE = 0.10; /* 10% of profit for winning tiers */
const WEAK_PLATFORM_FEE_RATE = 0.10; /* 10% of stake for weak attempts */

function engineError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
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

  if (finalScore < 30) {
    tier = 'savings_redirect';
    multiplier = 0;
    fee = round2(stake * WEAK_PLATFORM_FEE_RATE);
    redirected = round2(stake - fee);
    newSavingsBalance = round2(savingsBefore + redirected);
    payout = 0;
  } else {
    if (finalScore < 40) {
      tier = 'break_even';
      multiplier = 1;
    } else if (finalScore < 60) {
      tier = 'double';
      multiplier = 2;
    } else if (finalScore < 80) {
      tier = 'triple';
      multiplier = 3;
    } else {
      tier = 'quadruple';
      multiplier = 4;
    }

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
      description: 'Weak attempt (' + finalScore + '%) on "' + quizTitle + '" redirected to savings after 10% fee',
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

  /* 2. Credit the 10% developer fee to the platform wallet (idempotent). */
  if (fee > 0) {
    await creditDeveloperFee(
      fee,
      (tier === 'savings_redirect' ? 'Developer fee (10% of stake) from ' : 'Developer fee (10% of profit) from ') +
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

module.exports = { gradeQuizAndPayout, FEE_ON_PROFIT_RATE, WEAK_PLATFORM_FEE_RATE };
