'use strict';

/**
 * Server-side subscription gate.
 *
 * When the platform is locked, parent and student API access requires an active
 * parent term subscription. This runs before the protected routers so a student
 * cannot bypass the paywall by calling the API directly.
 *
 * Payment and subscription endpoints stay reachable so a parent can pay.
 */

const { extractBearerToken, resolveUserFromToken } = require('./auth');
const { getSubscriptionGateState } = require('../subscriptionService');

const PAYMENT_EXEMPT_PREFIXES = [
  '/subscription',
  '/nardo-subscription-webhook',
  '/nardo-webhook',
  '/pandora-webhook',
  '/receipt',
  '/status'
];

function isExempt(req) {
  const path = String(req.path || '/');
  return PAYMENT_EXEMPT_PREFIXES.some(function (prefix) {
    return path === prefix || path.indexOf(prefix + '/') === 0;
  });
}

function subscriptionMessage(state) {
  const amount = Number(state.amount || 5000).toLocaleString('en-US');
  if (String(state.role || '').toUpperCase() === 'STUDENT') {
    if (state.reason === 'no-parent') {
      return 'This student account is not linked to a parent yet. Ask your school to link a parent, then the parent must pay the UGX ' + amount + ' term subscription.';
    }
    return 'Your parent has not paid the UGX ' + amount + ' term subscription. Ask them to sign in to the parent portal and pay so you can use the app.';
  }
  return 'The platform is locked. Pay the fixed UGX ' + amount + ' parent term subscription to unlock your account and every student linked to you.';
}

async function subscriptionGate(req, res, next) {
  try {
    if (isExempt(req)) return next();

    if (!req.user) {
      const token = extractBearerToken(req);
      if (token) req.user = await resolveUserFromToken(token);
    }
    if (!req.user) return next();

    const state = await getSubscriptionGateState(req.user);
    if (!state.isLocked || !state.gateApplies || state.active) return next();

    return res.status(402).json({
      code: 'SUBSCRIPTION_REQUIRED',
      message: subscriptionMessage(state),
      role: state.role,
      parentId: state.parentId,
      parentName: state.parentName,
      amount: state.amount,
      term: state.term,
      reason: state.reason,
      isLocked: state.isLocked
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = subscriptionGate;
