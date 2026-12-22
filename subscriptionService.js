'use strict';

/**
 * Parent term subscription gate.
 *
 * The platform is unlocked by a super administrator. While it is locked, only
 * parents can pay the fixed term subscription (UGX 5,000 by default) through
 * NardoPay. Paying unlocks the parent account and every student linked to that
 * parent. Students linked to a parent who has not paid cannot use the app.
 *
 * Teachers, school administrators, finance administrators and super admins
 * never pay this subscription and are not gated by it.
 */

const env = require('./config/env');
const {
  round2,
  getUserById,
  getActiveSubscriptionForParent,
  getLockState
} = require('./supabase');

function subscriptionAmount() {
  return round2(env.SUBSCRIPTION_FEE_UGX || 5000);
}

function termForDate(value) {
  const date = value ? new Date(value) : new Date();
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const term = month <= 3 ? 1 : (month <= 7 ? 2 : 3);
  return year + '-T' + term;
}

function expiryForDate(value) {
  const date = value ? new Date(value) : new Date();
  const days = Math.max(1, Number(env.SUBSCRIPTION_TERM_DAYS) || 120);
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

function subscriptionApplies(role) {
  const normalized = String(role || '').toUpperCase();
  return normalized === 'PARENT' || normalized === 'STUDENT';
}

/**
 * Resolve the paying parent for a user.
 * - A parent pays for their own account.
 * - A student is covered by their linked parent.
 */
function parentIdForUser(user) {
  if (!user) return null;
  const role = String(user.role || '').toUpperCase();
  if (role === 'PARENT') return user.id;
  if (role === 'STUDENT') {
    return user.parent_id === undefined || user.parent_id === null || user.parent_id === ''
      ? null
      : user.parent_id;
  }
  return null;
}

async function getSubscriptionState(user) {
  const amount = subscriptionAmount();
  if (!user) {
    return {
      applies: false,
      required: false,
      active: false,
      role: null,
      parentId: null,
      parentName: null,
      amount: amount,
      term: termForDate(),
      expiresAt: null,
      subscription: null
    };
  }

  const role = String(user.role || '').toUpperCase();
  if (!subscriptionApplies(role)) {
    return {
      applies: false,
      required: false,
      active: true,
      role: role,
      parentId: null,
      parentName: null,
      amount: amount,
      term: termForDate(),
      expiresAt: null,
      subscription: null
    };
  }

  const parentId = parentIdForUser(user);
  if (parentId === null) {
    return {
      applies: true,
      required: true,
      active: false,
      reason: 'no-parent',
      role: role,
      parentId: null,
      parentName: null,
      amount: amount,
      term: termForDate(),
      expiresAt: null,
      subscription: null
    };
  }

  const subscription = await getActiveSubscriptionForParent(parentId);
  let parentName = null;
  if (role === 'STUDENT') {
    const parent = await getUserById(parentId);
    parentName = parent ? parent.username : null;
  } else {
    parentName = user.username || null;
  }

  return {
    applies: true,
    required: !subscription,
    active: Boolean(subscription),
    reason: subscription ? null : (role === 'STUDENT' ? 'parent-unpaid' : 'unpaid'),
    role: role,
    parentId: parentId,
    parentName: parentName,
    amount: amount,
    term: (subscription && subscription.term) || termForDate(),
    expiresAt: (subscription && subscription.expires_at) || null,
    subscription: subscription || null
  };
}

/**
 * Combine the maintenance lock with the subscription state.
 * The gate applies only while the platform is locked.
 */
async function getSubscriptionGateState(user) {
  const lock = await getLockState();
  const state = await getSubscriptionState(user);
  const isLocked = lock.isLocked === true;
  const gateApplies = isLocked && state.applies;
  const required = gateApplies && !state.active;
  return {
    isLocked: isLocked,
    lockedBy: lock.lockedBy || null,
    lockedAt: lock.lockedAt || null,
    lockMessage: lock.message || '',
    gateApplies: gateApplies,
    required: required,
    active: !required,
    role: state.role,
    parentId: state.parentId,
    parentName: state.parentName,
    amount: state.amount,
    term: state.term,
    expiresAt: state.expiresAt,
    reason: state.reason || null,
    subscription: state.subscription
  };
}

module.exports = {
  subscriptionAmount,
  termForDate,
  expiryForDate,
  subscriptionApplies,
  parentIdForUser,
  getSubscriptionState,
  getSubscriptionGateState
};
