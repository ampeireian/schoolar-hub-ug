'use strict';

const express = require('express');
const crypto = require('crypto');
const {
  FEE_CONFIG,
  sameValue,
  round2,
  withLock,
  publicUser,
  listUsers,
  getUserById,
  findUserByEmail,
  createUser,
  createWallet,
  updateUser,
  updateWallet,
  getWalletByUserId,
  ensureWalletForUser,
  getSchoolByCode,
  linkParentToStudent,
  unlinkParentFromStudent,
  getWithdrawalRequests,
  getWithdrawalRequestById,
  createWithdrawalRequest,
  updateWithdrawalRequest,
  createTransaction
} = require('../supabase');
const { computeDeveloperFee, creditDeveloperFee, sourceField, sourceLabel } = require('../walletService');
const notify = require('../notifyService');
const { requireAuth, requireRole } = require('../middleware/auth');
const {
  ROLES,
  isEmail,
  normalizeUgandaPhone,
  validateUserRegistration,
  validateWithdrawalRequest
} = require('../middleware/validation');

const router = express.Router();

function httpError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function isAdminRole(role) {
  return String(role || '').toUpperCase() === 'ADMIN';
}

function generateTemporaryPassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const chars = [
    upper[crypto.randomInt(0, upper.length)],
    lower[crypto.randomInt(0, lower.length)],
    digits[crypto.randomInt(0, digits.length)]
  ];
  while (chars.length < 12) chars.push(all[crypto.randomInt(0, all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i]; chars[i] = chars[j]; chars[j] = tmp;
  }
  return chars.join('');
}

function canViewUser(caller, target) {
  if (!caller || !target) return false;
  const callerRole = String(caller.role || '').toUpperCase();
  if (callerRole === 'ADMIN') return true;
  if (sameValue(caller.id, target.id)) return true;
  if (callerRole === 'PARENT') {
    return String(target.role || '').toUpperCase() === 'STUDENT' && sameValue(target.parent_id, caller.id);
  }
  if (callerRole === 'SCHOOL_ADMIN' || callerRole === 'TEACHER' || callerRole === 'FINANCE_ADMIN') {
    return Boolean(caller.school_code && target.school_code && sameValue(caller.school_code, target.school_code));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* POST /api/users/register (ADMIN / SCHOOL_ADMIN)                     */
/* ------------------------------------------------------------------ */
router.post('/register', requireAuth, requireRole('ADMIN', 'SCHOOL_ADMIN'), validateUserRegistration,
  async function (req, res, next) {
    try {
      const body = req.body || {};
      const callerRole = String(req.user.role || '').toUpperCase();
      const role = String(body.role || '').toUpperCase();
      if (ROLES.indexOf(role) === -1) return res.status(400).json({ message: 'Choose a valid role.' });
      if (callerRole === 'SCHOOL_ADMIN' && ['STUDENT', 'PARENT', 'TEACHER'].indexOf(role) === -1) {
        return res.status(403).json({ message: 'School administrators can only add students, parents and teachers.' });
      }
      if (role === 'ADMIN' && callerRole !== 'ADMIN') {
        return res.status(403).json({ message: 'Only a super administrator can create super admin accounts.' });
      }
      if (role === 'FINANCE_ADMIN' && callerRole !== 'ADMIN') {
        return res.status(403).json({ message: 'Only a super administrator can create finance super-admin accounts.' });
      }
      if (Object.prototype.hasOwnProperty.call(body, 'parentId')) {
        return res.status(400).json({ message: 'Link a parent using their registered email address (parentEmail), not a parent ID.' });
      }

      let school = null;
      let schoolCode = null;
      if (role !== 'ADMIN') {
        schoolCode = callerRole === 'ADMIN'
          ? String(body.schoolCode || '').trim().toUpperCase()
          : String(req.user.school_code || '').trim().toUpperCase();
        if (!schoolCode) return res.status(400).json({ message: 'Choose a school for this user.' });
        school = await getSchoolByCode(schoolCode);
        if (!school) return res.status(400).json({ message: 'Unknown school code.' });
        if (callerRole === 'SCHOOL_ADMIN' && !sameValue(req.user.school_code, schoolCode)) {
          return res.status(403).json({ message: 'You can only add users to your own school.' });
        }
      }

      const email = String(body.email || '').trim().toLowerCase();
      const existing = await findUserByEmail(email);
      if (existing) {
        return res.status(400).json({ message: 'An account with that email already exists.' });
      }

      let parentId = null;
      if (body.parentEmail !== undefined && body.parentEmail !== null && String(body.parentEmail).trim() !== '') {
        if (role !== 'STUDENT') return res.status(400).json({ message: 'Only student accounts can be linked to a parent.' });
        if (!schoolCode) return res.status(400).json({ message: 'A student must belong to a school before linking a parent.' });
        const parent = await findUserByEmail(String(body.parentEmail).trim());
        if (!parent) return res.status(404).json({ message: 'No registered parent account uses that email.' });
        if (String(parent.role || '').toUpperCase() !== 'PARENT') {
          return res.status(400).json({ message: 'That email belongs to an account with a different role.' });
        }
        if (!sameValue(parent.school_code, schoolCode)) {
          return res.status(400).json({ message: 'The parent must belong to the same school as the student.' });
        }
        if (parent.approved === false) {
          return res.status(400).json({ message: 'That parent account is still pending approval.' });
        }
        parentId = parent.id;
      }

      let phone = null;
      if (body.phoneNumber !== undefined && body.phoneNumber !== null && String(body.phoneNumber).trim() !== '') {
        phone = normalizeUgandaPhone(body.phoneNumber);
        if (!phone) throw httpError('Enter a valid Ugandan phone number.');
      }

      const explicitPassword = body.password !== undefined && body.password !== null && String(body.password) !== '';
      const password = explicitPassword ? String(body.password) : generateTemporaryPassword();
      const created = await createUser({
        username: String(body.username || '').trim(),
        email: email,
        role: role,
        password: password,
        phone_number: phone,
        school_name: role === 'ADMIN' ? 'Schoolar Hub UG' : school.name,
        school_code: role === 'ADMIN' ? null : schoolCode,
        class_name: role === 'STUDENT' && body.className ? String(body.className).trim() : null,
        parent_id: parentId,
        approved: body.approved === undefined ? true : Boolean(body.approved),
        created_at: new Date().toISOString()
      });
      await createWallet(created.id, 0, 0);
      if (parentId !== null) await linkParentToStudent(created.id, parentId, schoolCode);

      const response = {
        message: 'User created successfully.',
        user: publicUser(created)
      };
      if (!explicitPassword) response.temporaryPassword = password;
      return res.status(201).json(response);
    } catch (err) {
      return next(err);
    }
  });

/* ------------------------------------------------------------------ */
/* POST /api/users/:id/withdrawal-request (STUDENT only)               */
/* ------------------------------------------------------------------ */
router.post('/:id/withdrawal-request', requireAuth, requireRole('STUDENT'), validateWithdrawalRequest,
  async function (req, res, next) {
    try {
      if (!sameValue(req.user.id, req.params.id)) {
        return res.status(403).json({ message: 'Students can only request withdrawals from their own wallet.' });
      }
      const amount = round2(Number(req.body.amount));
      if (!Number.isFinite(amount) || amount <= 0) throw httpError('Enter a withdrawal amount greater than 0.');
      if (amount > 10000000) throw httpError('Withdrawal request cannot exceed UGX 10,000,000.');
      const source = String(req.body.source || 'PLAY').trim().toUpperCase();
      if (source !== 'PLAY' && source !== 'SAVINGS') throw httpError('Choose a valid withdrawal source.');

      const student = await getUserById(req.user.id);
      if (!student) return res.status(404).json({ message: 'Student not found.' });
      const wallet = (await getWalletByUserId(student.id)) || (await ensureWalletForUser(student.id));
      const field = sourceField(source);
      const balance = round2(Number(wallet[field] || 0));

      const pending = await getWithdrawalRequests({ studentId: student.id, status: 'PENDING' });
      const committed = round2(pending.filter(function (r) {
        return String(r.source || 'PLAY').toUpperCase() === source;
      }).reduce(function (sum, r) { return sum + Number(r.amount || 0); }, 0));

      if (round2(balance - committed) < amount) {
        return res.status(400).json({
          message: committed > 0
            ? 'Insufficient ' + sourceLabel(source) + ' balance after pending requests.'
            : 'Insufficient ' + sourceLabel(source) + ' balance for this withdrawal request.'
        });
      }

      const reason = String(req.body.reason || '').trim().slice(0, 200);
      const teacherPhone = normalizeUgandaPhone(req.body.teacherPhone);
      if (!teacherPhone) throw httpError('Enter a valid Ugandan teacher phone number for the payout, e.g. 0700123456.');
      const submittedName = String(req.body.studentName || '').trim().slice(0, 100);
      const request = await createWithdrawalRequest({
        student_id: student.id,
        amount: amount,
        fee: 0,
        net_amount: amount,
        source: source,
        reason: reason,
        student_name: submittedName || student.username,
        teacher_phone: teacherPhone,
        status: 'PENDING',
        school_code: student.school_code || null,
        created_at: new Date().toISOString()
      });

      await notify.notifyWithdrawalSubmitted(student.id, request);

      return res.status(201).json({
        message: 'Withdrawal request submitted for review. Funds will be sent to ' + teacherPhone + ' manually once approved.',
        requestId: request.id,
        amount: request.amount,
        source: request.source,
        status: 'PENDING',
        studentName: request.student_name,
        teacherPhone: request.teacher_phone,
        request: request
      });
    } catch (err) {
      return next(err);
    }
  });

/* ------------------------------------------------------------------ */
/* Withdrawal request scoping + review helpers                         */
/* ------------------------------------------------------------------ */

async function scopedWithdrawalRequests(req) {
  const caller = req.user;
  const role = String(caller.role || '').toUpperCase();
  let requests = [];

  if (role === 'ADMIN') {
    requests = await getWithdrawalRequests();
  } else if (role === 'FINANCE_ADMIN') {
    if (!caller.school_code) return [];
    requests = await getWithdrawalRequests({ schoolCode: caller.school_code });
  } else if (role === 'SCHOOL_ADMIN') {
    requests = await getWithdrawalRequests({ schoolCode: caller.school_code });
  } else if (role === 'PARENT') {
    const children = (await listUsers()).filter(function (u) {
      return String(u.role || '').toUpperCase() === 'STUDENT' && sameValue(u.parent_id, caller.id);
    });
    const ids = children.map(function (c) { return c.id; });
    requests = ids.length ? await getWithdrawalRequests({ studentIds: ids }) : [];
  } else if (role === 'STUDENT') {
    requests = await getWithdrawalRequests({ studentId: caller.id });
  } else {
    throw httpError('You do not have permission to view withdrawal requests.', 403);
  }

  const enriched = [];
  for (let i = 0; i < requests.length; i += 1) {
    const r = requests[i];
    const student = await getUserById(r.student_id);
    const reviewer = r.reviewer_id !== null && r.reviewer_id !== undefined ? await getUserById(r.reviewer_id) : null;
    const reviewerName = (reviewer && reviewer.username) || null;
    const submittedName = String(r.student_name || '').trim();
    const timeline = [{
      step: 'submitted',
      label: 'Requested',
      at: r.created_at || null,
      by: submittedName || (student && student.username) || null
    }];
    if (r.reviewed_at) {
      timeline.push({
        step: String(r.status || '').toUpperCase() === 'REJECTED' ? 'rejected' : 'approved',
        label: String(r.status || '').toUpperCase() === 'REJECTED' ? 'Rejected' : 'Approved',
        at: r.reviewed_at,
        by: reviewerName,
        note: r.reviewer_note || null
      });
    }
    if (r.paid_at) {
      timeline.push({ step: 'paid', label: 'Paid out', at: r.paid_at, by: reviewerName });
    }
    enriched.push(Object.assign({}, r, {
      source: String(r.source || 'PLAY').toUpperCase(),
      student_name: submittedName || (student && student.username) || ('Student #' + r.student_id),
      student_account_name: (student && student.username) || null,
      student_email: (student && student.email) || null,
      student_class: (student && student.class_name) || null,
      teacher_phone: r.teacher_phone || null,
      school_code: r.school_code || (student && student.school_code) || null,
      school_name: (student && student.school_name) || null,
      submitted_at: r.created_at || null,
      reviewer_name: reviewerName,
      timeline: timeline
    }));
  }
  return enriched;
}

/**
 * Approve or reject a pending withdrawal request.
 * options.parentOnly = true restricts review to the linked PARENT.
 */
async function reviewWithdrawal(req, requestId, action, reason, options) {
  const opts = options || {};
  const caller = req.user;
  const callerRole = String(caller.role || '').toUpperCase();
  const normalizedAction = String(action || '').toLowerCase();
  if (normalizedAction !== 'approve' && normalizedAction !== 'reject') {
    throw httpError('Action must be either "approve" or "reject".', 400);
  }

  return withLock('withdrawal-review', async function () {
    const request = await getWithdrawalRequestById(requestId);
    if (!request) throw httpError('Withdrawal request not found.', 404);
    if (request.status !== 'PENDING') throw httpError('This withdrawal request has already been reviewed.', 400);

    const student = await getUserById(request.student_id);
    if (!student) throw httpError('The student for this request was not found.', 404);

    let allowed = false;
    if (callerRole === 'PARENT') {
      allowed = sameValue(student.parent_id, caller.id);
    } else if (!opts.parentOnly) {
      if (callerRole === 'SCHOOL_ADMIN' || callerRole === 'FINANCE_ADMIN') {
        allowed = Boolean(caller.school_code && student.school_code && sameValue(caller.school_code, student.school_code));
      } else if (callerRole === 'ADMIN') {
        allowed = true;
      }
    }
    if (!allowed) {
      throw httpError('You can only review withdrawal requests for your linked child or your school.', 403);
    }

    const note = String(reason || '').trim().slice(0, 300);
    const wallet = (await getWalletByUserId(student.id)) || (await ensureWalletForUser(student.id));
    const source = String(request.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'SAVINGS' : 'PLAY';
    const field = sourceField(source);
    const now = new Date().toISOString();

    if (normalizedAction === 'reject') {
      const updated = await updateWithdrawalRequest(request.id, {
        status: 'REJECTED',
        reviewed_at: now,
        reviewer_id: caller.id,
        reviewer_note: note || 'Rejected by reviewer'
      });
      await notify.notifyWithdrawalReviewed(student.id, updated, 'reject');
      return {
        message: 'Withdrawal request rejected.',
        status: 'REJECTED',
        source: source,
        reason: updated.reviewer_note,
        newBalance: round2(wallet[field]),
        requestId: updated.id,
        request: updated
      };
    }

    const amount = round2(Number(request.amount));
    const currentBalance = round2(Number(wallet[field] || 0));
    if (currentBalance < amount) {
      throw httpError('The student no longer has enough ' + sourceLabel(source) + ' balance to approve this request.', 400);
    }
    const newBalance = round2(currentBalance - amount);
    const patch = {};
    patch[field] = newBalance;
    await updateWallet(wallet.id, patch);
    await createTransaction({
      wallet_id: wallet.id,
      trans_type: 'WITHDRAWAL',
      amount: amount,
      balance_after: newBalance,
      description: sourceLabel(source).charAt(0).toUpperCase() + sourceLabel(source).slice(1) + ' withdrawal approved by ' +
        caller.username + ' (gross ' + amount.toLocaleString('en-US') + ' UGX, net ' +
        (amount - computeDeveloperFee(amount)).toLocaleString('en-US') + ' UGX after ' + FEE_CONFIG.developerFeePercent + '% developer fee)' +
        (note ? ' (' + note + ')' : ''),
      reference_text: 'WR-' + request.id
    });
    const updated = await updateWithdrawalRequest(request.id, {
      status: 'APPROVED',
      fee: computeDeveloperFee(amount),
      net_amount: round2(amount - computeDeveloperFee(amount)),
      reviewed_at: now,
      reviewer_id: caller.id,
      reviewer_note: note || null
    });
    await notify.notifyWithdrawalReviewed(student.id, updated, 'approve');

    return {
      message: 'Withdrawal request approved. Funds are held for manual payout.',
      status: 'APPROVED',
      source: source,
      reason: note || '',
      newBalance: newBalance,
      newSourceBalance: newBalance,
      requestId: updated.id,
      fee: updated.fee,
      netAmount: updated.net_amount,
      request: updated
    };
  });
}

function cleanPayoutReference(value) {
  if (value === undefined || value === null) return { value: '', error: null };
  const raw = String(value).trim();
  if (!raw) return { value: '', error: null };
  if (raw.length > 120) return { value: '', error: 'Transaction reference must be 120 characters or fewer.' };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { value: '', error: 'Transaction reference contains invalid characters.' };
  return { value: raw, error: null };
}

/**
 * Record an APPROVED withdrawal request as paid manually to a payout phone.
 * Gross was already deducted at approval; the 8% developer fee is retained
 * and the net amount is paid outside the app (mobile money/cash). An optional
 * transaction reference from the external payment can be stored for audit.
 */
async function payoutWithdrawalRequest(req, requestId, payoutInput) {
  const caller = req.user;
  const callerRole = String(caller.role || '').toUpperCase();
  const options = payoutInput && typeof payoutInput === 'object' ? payoutInput : { phone: payoutInput };

  return withLock('withdrawal-payout', async function () {
    const request = await getWithdrawalRequestById(requestId);
    if (!request) throw httpError('Withdrawal request not found.', 404);

    const student = await getUserById(request.student_id);
    if (!student) throw httpError('The student for this request was not found.', 404);

    let allowed = false;
    if (callerRole === 'PARENT') allowed = sameValue(student.parent_id, caller.id);
    else if (callerRole === 'ADMIN') allowed = true;
    else if (callerRole === 'FINANCE_ADMIN') {
      allowed = Boolean(caller.school_code && student.school_code && sameValue(caller.school_code, student.school_code));
    }
    if (!allowed) throw httpError('Only the linked parent, a same-school finance admin or a super administrator can record this payout.', 403);
    if (request.status !== 'APPROVED') {
      throw httpError(request.status === 'PAID' || request.status === 'PROCESSING'
        ? 'This withdrawal request has already been paid.'
        : 'Only approved withdrawal requests can be paid out.', 400);
    }

    const gross = round2(Number(request.amount));
    if (!(gross > 0)) throw httpError('Invalid withdrawal amount.', 400);
    const fee = computeDeveloperFee(gross);
    const net = round2(gross - fee);
    if (!(net > 0)) throw httpError('Withdrawal amount is too small after the ' + FEE_CONFIG.developerFeePercent + '% developer fee.', 400);

    const rawPhone = options.phone !== undefined && options.phone !== null && String(options.phone).trim() !== ''
      ? options.phone
      : (request.teacher_phone || request.payout_phone || caller.phone_number);
    const phone = normalizeUgandaPhone(rawPhone);
    if (!phone) {
      throw httpError('Enter a valid Ugandan phone number for the payout.', 400);
    }

    const rawReference = options.reference !== undefined
      ? options.reference
      : (options.transactionReference !== undefined
        ? options.transactionReference
        : (options.payoutReference !== undefined ? options.payoutReference : options.referenceId));
    const referenceInput = cleanPayoutReference(rawReference);
    if (referenceInput.error) throw httpError(referenceInput.error, 400);
    const payoutReference = referenceInput.value || ('WR-PAY-' + request.id);

    const now = new Date().toISOString();
    const updated = await updateWithdrawalRequest(request.id, {
      status: 'PAID',
      fee: fee,
      net_amount: net,
      payout_phone: phone,
      payout_reference: payoutReference,
      payout_mode: 'manual',
      paid_at: now
    });

    await creditDeveloperFee(
      fee,
      'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on withdrawal request #' + request.id + ' paid manually to ' + phone,
      'WR-FEE-' + request.id
    );
    await notify.notifyWithdrawalPaid(phone, updated);

    return {
      message: 'Withdrawal payout recorded as paid manually to ' + phone + '.',
      status: updated.status,
      requestId: updated.id,
      grossAmount: gross,
      fee: fee,
      netAmount: net,
      phone: phone,
      referenceId: payoutReference,
      payoutReference: payoutReference,
      mode: 'manual',
      payoutMode: 'manual',
      request: updated
    };
  });
}

/* ------------------------------------------------------------------ */
/* GET /api/users/:id/withdrawal-requests (role-scoped)                */
/* ------------------------------------------------------------------ */
router.get('/:id/withdrawal-requests', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    if ((role === 'STUDENT' || role === 'PARENT') && !sameValue(req.user.id, req.params.id)) {
      return res.status(403).json({ message: 'You can only view your own withdrawal requests.' });
    }
    if (role === 'TEACHER') return res.status(403).json({ message: 'You do not have permission to view withdrawal requests.' });
    const requests = await scopedWithdrawalRequests(req);
    return res.json(requests);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* PUT /api/users/withdrawal-requests/:id/approve                      */
/* ------------------------------------------------------------------ */
router.put('/withdrawal-requests/:id/approve', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const action = String(body.action || '').toLowerCase();
    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ message: 'Action must be either "approve" or "reject".' });
    }
    const result = await reviewWithdrawal(req, req.params.id, action, body.reason || body.note || '', { parentOnly: false });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/users/:id/children                                         */
/* ------------------------------------------------------------------ */
router.get('/:id/children', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    const targetParent = await getUserById(req.params.id);
    if (!targetParent) return res.status(404).json({ message: 'Parent account not found.' });
    if (String(targetParent.role || '').toUpperCase() !== 'PARENT') {
      return res.status(400).json({ message: 'Children can only be listed for a parent account.' });
    }
    let allowed = role === 'ADMIN' || sameValue(req.user.id, targetParent.id);
    if (!allowed && (role === 'SCHOOL_ADMIN' || role === 'TEACHER' || role === 'FINANCE_ADMIN')) {
      allowed = Boolean(req.user.school_code && sameValue(req.user.school_code, targetParent.school_code));
    }
    if (!allowed) return res.status(403).json({ message: 'You cannot view this parent\'s children.' });
    const children = (await listUsers()).filter(function (u) {
      return String(u.role || '').toUpperCase() === 'STUDENT' && sameValue(u.parent_id, targetParent.id);
    });
    children.sort(function (a, b) { return String(a.username).localeCompare(String(b.username)); });
    return res.json(children.map(publicUser));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* PUT /api/users/:id/link-parent (ADMIN / SCHOOL_ADMIN)               */
/* body { parentEmail } - empty/null unlinks                            */
/* ------------------------------------------------------------------ */
router.put('/:id/link-parent', requireAuth, requireRole('ADMIN', 'SCHOOL_ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const callerRole = String(req.user.role || '').toUpperCase();
    const student = await getUserById(req.params.id);
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (String(student.role || '').toUpperCase() !== 'STUDENT') {
      return res.status(400).json({ message: 'Only student accounts can be linked to a parent.' });
    }
    if (callerRole === 'SCHOOL_ADMIN' && (!req.user.school_code || !sameValue(student.school_code, req.user.school_code))) {
      return res.status(403).json({ message: 'You can only link parents to students in your own school.' });
    }
    if (Object.prototype.hasOwnProperty.call(body, 'parentId')) {
      return res.status(400).json({ message: 'Enter the parent\'s registered email address, not a parent ID.' });
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'parentEmail')) {
      return res.status(400).json({ message: 'Enter the parent\'s registered email address.' });
    }

    const rawEmail = body.parentEmail;
    let updated;
    let message;

    if (rawEmail === null || rawEmail === undefined || String(rawEmail).trim() === '') {
      updated = await unlinkParentFromStudent(student.id);
      message = 'Parent unlinked from student.';
    } else {
      if (!isEmail(String(rawEmail))) {
        return res.status(400).json({ message: 'Enter a valid registered parent email address.' });
      }
      const parent = await findUserByEmail(String(rawEmail).trim());
      if (!parent) return res.status(404).json({ message: 'No registered parent account uses that email.' });
      if (String(parent.role || '').toUpperCase() !== 'PARENT') {
        return res.status(400).json({ message: 'That email belongs to an account with a different role.' });
      }
      if (!sameValue(parent.school_code, student.school_code)) {
        return res.status(400).json({ message: 'The parent must belong to the same school as the student.' });
      }
      if (parent.approved === false) {
        return res.status(400).json({ message: 'That parent account is still pending approval.' });
      }
      updated = await linkParentToStudent(student.id, parent.id, student.school_code);
      message = 'Parent linked to student.';
    }

    const finalStudent = (await getUserById(student.id)) || updated || student;
    return res.json({ message: message, student: publicUser(finalStudent) });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/users (authenticated, role-scoped)                         */
/* ------------------------------------------------------------------ */
router.get('/', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    const filters = {};
    if (role === 'ADMIN') {
      if (req.query.schoolCode) filters.schoolCode = String(req.query.schoolCode).trim().toUpperCase();
      if (req.query.role) filters.role = String(req.query.role).trim().toUpperCase();
    } else if (role === 'SCHOOL_ADMIN' || role === 'TEACHER' || role === 'FINANCE_ADMIN') {
      filters.schoolCode = String(req.user.school_code || '').toUpperCase();
      if (req.query.role) filters.role = String(req.query.role).trim().toUpperCase();
    } else if (role === 'PARENT') {
      const children = (await listUsers()).filter(function (u) {
        return String(u.role || '').toUpperCase() === 'STUDENT' && sameValue(u.parent_id, req.user.id);
      });
      return res.json(children.map(publicUser));
    } else {
      return res.json([publicUser(req.user)]);
    }
    const users = await listUsers(filters);
    return res.json(users.map(publicUser));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/users/:id/wallet (authenticated, role-scoped)              */
/* ------------------------------------------------------------------ */
router.get('/:id/wallet', requireAuth, async function (req, res, next) {
  try {
    const user = await getUserById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (!canViewUser(req.user, user)) {
      return res.status(403).json({ message: 'You cannot view this wallet.' });
    }
    const wallet = (await getWalletByUserId(user.id)) || (await ensureWalletForUser(user.id));
    return res.json(Object.assign({}, wallet, {
      user_id: user.id,
      user: publicUser(user),
      wallet: wallet
    }));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* PUT /api/users/:id (ADMIN / SCHOOL_ADMIN)                           */
/* ------------------------------------------------------------------ */
router.put('/:id', requireAuth, requireRole('ADMIN', 'SCHOOL_ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const callerRole = String(req.user.role || '').toUpperCase();
    const target = await getUserById(req.params.id);
    if (!target) return res.status(404).json({ message: 'User not found.' });

    if (callerRole === 'SCHOOL_ADMIN') {
      if (!req.user.school_code || !sameValue(req.user.school_code, target.school_code)) {
        return res.status(403).json({ message: 'You can only update users in your own school.' });
      }
      if (['ADMIN', 'SCHOOL_ADMIN'].indexOf(String(target.role || '').toUpperCase()) !== -1) {
        return res.status(403).json({ message: 'School administrators cannot modify admin accounts.' });
      }
    }

    const patch = {};
    if (body.username !== undefined) {
      const username = String(body.username || '').trim();
      if (username.length < 2 || username.length > 100) return res.status(400).json({ message: 'Full name must be between 2 and 100 characters.' });
      patch.username = username;
    }
    if (body.email !== undefined) {
      const email = String(body.email || '').trim().toLowerCase();
      if (!isEmail(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
      const duplicate = await findUserByEmail(email);
      if (duplicate && !sameValue(duplicate.id, target.id)) {
        return res.status(400).json({ message: 'An account with that email already exists.' });
      }
      patch.email = email;
    }
    if (body.role !== undefined) {
      const role = String(body.role || '').toUpperCase();
      if (ROLES.indexOf(role) === -1) return res.status(400).json({ message: 'Invalid role.' });
      if (callerRole === 'SCHOOL_ADMIN' && ['STUDENT', 'PARENT', 'TEACHER'].indexOf(role) === -1) {
        return res.status(403).json({ message: 'School administrators cannot assign admin roles.' });
      }
      if (callerRole !== 'ADMIN' && role === 'ADMIN') {
        return res.status(403).json({ message: 'Only super administrators can assign the super admin role.' });
      }
      patch.role = role;
    }
    if (body.approved !== undefined) patch.approved = Boolean(body.approved);
    if (body.class_name !== undefined) {
      if (body.class_name === null || String(body.class_name).trim() === '') patch.class_name = null;
      else if (String(body.class_name).length > 60) return res.status(400).json({ message: 'Class name is too long.' });
      else patch.class_name = String(body.class_name).trim();
    }
    if (body.phone_number !== undefined) {
      if (body.phone_number === null || String(body.phone_number).trim() === '') patch.phone_number = null;
      else {
        const phone = normalizeUgandaPhone(body.phone_number);
        if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan phone number.' });
        patch.phone_number = phone;
      }
    }
    if (body.school_code !== undefined && String(body.school_code).trim() !== '') {
      const newCode = String(body.school_code).trim().toUpperCase();
      if (!sameValue(newCode, target.school_code)) {
        if (callerRole !== 'ADMIN') return res.status(403).json({ message: 'Only super admins can move users between schools.' });
        const school = await getSchoolByCode(newCode);
        if (!school) return res.status(400).json({ message: 'Unknown school code.' });
        patch.school_code = school.code;
        patch.school_name = school.name;
      }
    }

    const effectiveRole = String(patch.role || target.role || '').toUpperCase();
    const effectiveSchool = patch.school_code || target.school_code;

    let parentAction = null;
    if (Object.prototype.hasOwnProperty.call(body, 'parentEmail')) {
      if (body.parentEmail === null || body.parentEmail === undefined || String(body.parentEmail).trim() === '') {
        parentAction = { parentId: null };
      } else {
        if (effectiveRole !== 'STUDENT') {
          return res.status(400).json({ message: 'Only student accounts can be linked to a parent.' });
        }
        if (!isEmail(String(body.parentEmail))) return res.status(400).json({ message: 'Enter a valid parent email address.' });
        const parent = await findUserByEmail(String(body.parentEmail).trim());
        if (!parent) return res.status(404).json({ message: 'No registered parent account uses that email.' });
        if (String(parent.role || '').toUpperCase() !== 'PARENT') {
          return res.status(400).json({ message: 'That email belongs to an account with a different role.' });
        }
        if (!sameValue(parent.school_code, effectiveSchool)) {
          return res.status(400).json({ message: 'The parent must belong to the same school as the student.' });
        }
        parentAction = { parentId: parent.id };
      }
    }

    if (Object.keys(patch).length) await updateUser(target.id, patch);
    if (parentAction) {
      if (parentAction.parentId === null) await unlinkParentFromStudent(target.id);
      else await linkParentToStudent(target.id, parentAction.parentId, effectiveSchool);
    } else if (patch.role && String(patch.role).toUpperCase() !== 'STUDENT' && target.parent_id !== null && target.parent_id !== undefined) {
      await unlinkParentFromStudent(target.id);
    }

    const finalUser = (await getUserById(target.id)) || target;
    return res.json({ message: 'User updated successfully.', user: publicUser(finalUser) });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/users/:id (authenticated, role-scoped)                     */
/* ------------------------------------------------------------------ */
router.get('/:id', requireAuth, async function (req, res, next) {
  try {
    const user = await getUserById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (!canViewUser(req.user, user)) {
      return res.status(403).json({ message: 'You cannot view this user.' });
    }
    const clean = publicUser(user);
    return res.json({ user: clean });
  } catch (err) {
    return next(err);
  }
});

/* Helpers shared with the /api/payments surface */
router.listScopedWithdrawals = scopedWithdrawalRequests;
router.reviewWithdrawal = reviewWithdrawal;
router.payoutWithdrawalRequest = payoutWithdrawalRequest;
router.canViewUser = canViewUser;

module.exports = router;
