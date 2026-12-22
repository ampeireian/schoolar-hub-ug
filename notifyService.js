'use strict';

/**
 * Optional SMS notifications for withdrawal request events.
 *
 * Messages are fixed server-side templates containing only numeric amounts,
 * request ids and masked phone numbers — never user-entered free text. Sending
 * only happens when the Yoola SMS provider is live-configured; failures are
 * swallowed so they can never block a money operation.
 */

const { getUserById } = require('./supabase');
const sms = require('./smsService');

function digitsTail(phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  return clean ? clean.slice(-3) : '';
}

async function safeSend(phone, message) {
  try {
    const normalized = sms.normalizePhone(phone);
    if (!normalized || !sms.isSmsConfigured()) return false;
    const result = await sms.sendSms(normalized, message);
    return Boolean(result && result.ok);
  } catch (err) {
    return false;
  }
}

async function notifySms(phone, message) {
  return safeSend(phone, message);
}

async function notifyUserSms(userId, message) {
  try {
    if (!sms.isSmsConfigured()) return false;
    const user = await getUserById(userId);
    if (!user || !user.phone_number) return false;
    return safeSend(user.phone_number, message);
  } catch (err) {
    return false;
  }
}

async function notifyWithdrawalSubmitted(studentId, request) {
  const teacherTail = digitsTail(request && request.teacher_phone);
  return notifyUserSms(
    studentId,
    'Schoolar Hub UG: Withdrawal request #' + request.id + ' for UGX ' +
      Number(request.amount || 0).toLocaleString('en-US') + ' received. Payout phone ending ' + teacherTail + '.'
  );
}

async function notifyWithdrawalReviewed(studentId, request, action) {
  const amount = Number(request && request.amount || 0).toLocaleString('en-US');
  const text = action === 'reject'
    ? 'Schoolar Hub UG: Withdrawal request #' + request.id + ' for UGX ' + amount + ' was rejected. Contact your parent or school office for details.'
    : 'Schoolar Hub UG: Withdrawal request #' + request.id + ' for UGX ' + amount + ' was approved. Net UGX ' +
      Number(request.net_amount || 0).toLocaleString('en-US') + ' is queued for payout.';
  return notifyUserSms(studentId, text);
}

async function notifyWithdrawalPaid(phone, request) {
  const net = Number(request && request.net_amount || 0).toLocaleString('en-US');
  return notifySms(
    phone,
    'Schoolar Hub UG: Withdrawal payout #' + request.id + ' of UGX ' + net + ' has been recorded as paid manually. Contact the school office if you have not received it.'
  );
}

module.exports = {
  notifySms,
  notifyUserSms,
  notifyWithdrawalSubmitted,
  notifyWithdrawalReviewed,
  notifyWithdrawalPaid
};
