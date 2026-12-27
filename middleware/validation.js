'use strict';

/**
 * Input validation middleware. Every route validates shape, types and bounds
 * before touching the store; responses are consistent 400 JSON errors.
 */

const ROLES = ['STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'FINANCE_ADMIN', 'ADMIN'];
const WITHDRAWAL_SOURCES = ['PLAY', 'SAVINGS'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function isEmail(value) {
  return typeof value === 'string' && value.trim().length <= 254 && EMAIL_RE.test(value.trim());
}

function normalizeUgandaPhone(value) {
  let digits = String(value === null || value === undefined ? '' : value).trim().replace(/[\s\-()]/g, '');
  if (!digits) return null;
  if (digits.charAt(0) === '+') digits = digits.slice(1);
  if (/^0\d{9}$/.test(digits)) digits = '256' + digits.slice(1);
  else if (/^\d{9}$/.test(digits)) digits = '256' + digits;
  return /^256\d{9}$/.test(digits) ? digits : null;
}

function body(req) {
  return req.body && typeof req.body === 'object' ? req.body : {};
}

function bad(res, message) {
  return res.status(400).json({ message: message });
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

function cleanStr(value, max) {
  return String(value === null || value === undefined ? '' : value).trim().slice(0, max);
}

function normalizeClassNames(value) {
  if (Array.isArray(value)) {
    return value.map(function (v) { return String(v === null || v === undefined ? '' : v).trim(); })
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map(function (v) { return String(v).trim(); }).filter(Boolean);
  }
  return [];
}

function validateLogin(req, res, next) {
  const b = body(req);
  if (!isEmail(b.email)) return bad(res, 'Enter a valid email address.');
  if (typeof b.password !== 'string' || !b.password.length || b.password.length > 256) return bad(res, 'Password is required.');
  if (b.role !== undefined && b.role !== null && b.role !== '') {
    if (ROLES.indexOf(String(b.role).toUpperCase()) === -1) return bad(res, 'Invalid role selected.');
  }
  if (!isBlank(b.schoolCode) && cleanStr(b.schoolCode, 40).length > 20) return bad(res, 'School code is too long.');
  return next();
}

function parseAuthIdentifier(b) {
  const raw = String(
    b.identifier !== undefined && b.identifier !== null && String(b.identifier).trim() !== ''
      ? b.identifier
      : (b.email !== undefined && b.email !== null && String(b.email).trim() !== ''
        ? b.email
        : (b.phone === undefined || b.phone === null ? '' : b.phone))
  ).trim();
  if (!raw) return { error: 'Enter the email address or phone number linked to your account.' };
  if (raw.indexOf('@') !== -1) {
    if (!isEmail(raw)) return { error: 'Enter a valid email address.' };
    return { email: raw.toLowerCase(), phone: null };
  }
  const phone = normalizeUgandaPhone(raw);
  if (!phone) return { error: 'Enter a valid Ugandan phone number, e.g. 0700123456.' };
  return { email: null, phone: phone };
}

function validateForgotPassword(req, res, next) {
  const parsed = parseAuthIdentifier(body(req));
  if (parsed.error) return bad(res, parsed.error);
  return next();
}

function validateResetPassword(req, res, next) {
  const parsed = parseAuthIdentifier(body(req));
  if (parsed.error) return bad(res, parsed.error);
  if (!/^\d{6}$/.test(String(body(req).code || ''))) return bad(res, 'Enter the 6-digit reset code.');
  if (typeof body(req).newPassword !== 'string' || body(req).newPassword.length < 8) {
    return bad(res, 'New password must be at least 8 characters long.');
  }
  if (body(req).newPassword.length > 128) return bad(res, 'New password is too long.');
  return next();
}

function validatePhoneCodeRequest(req, res, next) {
  const b = body(req);
  if (typeof b.phoneNumber !== 'string' || !normalizeUgandaPhone(b.phoneNumber)) {
    return bad(res, 'Enter a valid Ugandan phone number, e.g. 0700123456.');
  }
  return next();
}

function validatePhoneVerify(req, res, next) {
  const b = body(req);
  if (!/^\d{6}$/.test(String(b.code || ''))) return bad(res, 'Enter the 6-digit verification code.');
  return next();
}

function validateAdminPasswordReset(req, res, next) {
  const b = body(req);
  if (typeof b.newPassword !== 'string' || b.newPassword.length < 8) {
    return bad(res, 'New password must be at least 8 characters long.');
  }
  if (b.newPassword.length > 128) return bad(res, 'New password is too long.');
  return next();
}

function validateSchoolRegistration(req, res, next) {
  const b = body(req);
  if (typeof b.name !== 'string' || b.name.trim().length < 2 || b.name.trim().length > 120) {
    return bad(res, 'School name must be between 2 and 120 characters.');
  }
  if (typeof b.ownerName !== 'string' || b.ownerName.trim().length < 2 || b.ownerName.trim().length > 100) {
    return bad(res, 'Owner name must be between 2 and 100 characters.');
  }
  if (!isEmail(b.ownerEmail)) return bad(res, 'Enter a valid owner email address.');
  if (typeof b.ownerPassword !== 'string' || b.ownerPassword.length < 8) {
    return bad(res, 'Choose an owner password of at least 8 characters.');
  }
  if (b.ownerPassword.length > 128) return bad(res, 'Owner password is too long.');
  if (!isBlank(b.phoneNumber) && !normalizeUgandaPhone(b.phoneNumber)) {
    return bad(res, 'Enter a valid Ugandan phone number, e.g. 0700123456.');
  }
  return next();
}

function validateUserRegistration(req, res, next) {
  const b = body(req);
  if (typeof b.username !== 'string' || b.username.trim().length < 2 || b.username.trim().length > 100) {
    return bad(res, 'Full name must be between 2 and 100 characters.');
  }
  if (!isEmail(b.email)) return bad(res, 'Enter a valid email address.');
  const role = String(b.role || '').toUpperCase();
  if (ROLES.indexOf(role) === -1) return bad(res, 'Choose a valid role.');
  if (!isBlank(b.password)) {
    if (typeof b.password !== 'string' || b.password.length < 8) {
      return bad(res, 'Password must be at least 8 characters long.');
    }
    if (b.password.length > 128) return bad(res, 'Password is too long.');
  }
  if (!isBlank(b.phoneNumber) && !normalizeUgandaPhone(b.phoneNumber)) {
    return bad(res, 'Enter a valid Ugandan phone number.');
  }
  if (!isBlank(b.parentEmail) && !isEmail(b.parentEmail)) {
    return bad(res, 'Enter the parent email address registered on the platform.');
  }
  if (b.className !== undefined && b.className !== null && String(b.className).length > 60) {
    return bad(res, 'Class name is too long.');
  }
  return next();
}

function validateDeposit(req, res, next) {
  const b = body(req);
  if (isBlank(b.userId)) return bad(res, 'A wallet user is required.');
  const currency = isBlank(b.currency) ? 'UGX' : String(b.currency).trim().toUpperCase();
  if (currency !== 'UGX') return bad(res, 'Only UGX wallet deposits are supported.');
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    return bad(res, 'Deposit amount must be greater than 0 and not more than UGX 10,000,000.');
  }
  return next();
}

function validateWithdrawal(req, res, next) {
  const b = body(req);
  if (isBlank(b.userId)) return bad(res, 'A wallet user is required.');
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    return bad(res, 'Withdrawal amount must be greater than 0 and not more than UGX 10,000,000.');
  }
  if (!isBlank(b.source) && WITHDRAWAL_SOURCES.indexOf(String(b.source).toUpperCase()) === -1) {
    return bad(res, 'Withdrawal source must be PLAY or SAVINGS.');
  }
  if (!isBlank(b.phone) && !normalizeUgandaPhone(b.phone)) {
    return bad(res, 'Enter a valid Ugandan phone number for the payout.');
  }
  return next();
}

function validateWithdrawalRequest(req, res, next) {
  const b = body(req);
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    return bad(res, 'Enter a withdrawal amount between UGX 1 and UGX 10,000,000.');
  }
  const source = isBlank(b.source) ? 'PLAY' : String(b.source).toUpperCase();
  if (WITHDRAWAL_SOURCES.indexOf(source) === -1) {
    return bad(res, 'Choose a valid withdrawal source: PLAY or SAVINGS.');
  }
  const rawTeacherPhone = b.teacherPhone !== undefined ? b.teacherPhone : b.teacher_phone;
  const teacherPhone = normalizeUgandaPhone(rawTeacherPhone);
  if (!teacherPhone) {
    return bad(res, 'Enter a valid Ugandan teacher phone number for the payout, e.g. 0700123456.');
  }
  const rawStudentName = b.studentName !== undefined ? b.studentName : b.student_name;
  if (!isBlank(rawStudentName) && cleanStr(rawStudentName, 101).length > 100) {
    return bad(res, 'Student name must be 100 characters or fewer.');
  }
  if (b.reason !== undefined && b.reason !== null && String(b.reason).length > 200) {
    return bad(res, 'Reason must be 200 characters or fewer.');
  }
  return next();
}

function validateChatMessage(req, res, next) {
  const b = body(req);
  if (isBlank(b.receiverId)) return bad(res, 'A recipient is required.');
  if (typeof b.message !== 'string' || !b.message.trim()) return bad(res, 'Type a message before sending.');
  if (b.message.trim().length > 1000) return bad(res, 'Messages cannot exceed 1000 characters.');
  return next();
}

function validateSubject(req, res, next) {
  const b = body(req);
  if (typeof b.name !== 'string' || b.name.trim().length < 2 || b.name.trim().length > 80) {
    return bad(res, 'Subject name must be between 2 and 80 characters.');
  }
  if (!isBlank(b.timeLimitSeconds)) {
    const n = Number(b.timeLimitSeconds);
    if (!Number.isFinite(n) || n < 1 || n > 3600) return bad(res, 'Time limit must be between 1 and 3600 seconds.');
  }
  return next();
}

function validateQuiz(req, res, next) {
  const b = body(req);
  if (typeof b.title !== 'string' || b.title.trim().length < 3 || b.title.trim().length > 120) {
    return bad(res, 'Quiz title must be between 3 and 120 characters.');
  }
  if (isBlank(b.subjectId)) return bad(res, 'Choose a subject for the quiz.');
  if (!isBlank(b.defaultTimeLimitSeconds)) {
    const n = Number(b.defaultTimeLimitSeconds);
    if (!Number.isFinite(n) || n < 5 || n > 600) {
      return bad(res, 'Default time per question must be between 5 and 600 seconds.');
    }
  }
  if (!isBlank(b.durationMinutes)) {
    const d = Number(b.durationMinutes);
    if (!Number.isFinite(d) || d < 1 || d > 240) return bad(res, 'Quiz duration must be between 1 and 240 minutes.');
  }
  const rawExpiry = b.expiresAt !== undefined ? b.expiresAt : b.expires_at;
  if (isBlank(rawExpiry)) {
    return bad(res, 'Set the date and time when this quiz expires (available until). Expiry is required.');
  }
  const expiryDate = new Date(rawExpiry);
  if (Number.isNaN(expiryDate.getTime())) {
    return bad(res, 'Quiz expiry must be a valid date and time.');
  }
  if (expiryDate.getTime() <= Date.now()) {
    return bad(res, 'Quiz expiry must be in the future.');
  }
  const targetClasses = normalizeClassNames(
    b.classNames !== undefined ? b.classNames
      : b.targetClasses !== undefined ? b.targetClasses
        : b.className !== undefined ? b.className : b.class_name
  );
  const allClasses = b.allClasses === true || String(b.className || '').trim().toUpperCase() === 'ALL' ||
    targetClasses.some(function (name) { return name.toUpperCase() === 'ALL'; });
  if (!allClasses) {
    if (!targetClasses.length) {
      return bad(res, 'Choose the class (or classes) that should receive this quiz.');
    }
    if (targetClasses.length > 10) return bad(res, 'A quiz can target at most 10 classes.');
    for (let c = 0; c < targetClasses.length; c += 1) {
      if (targetClasses[c].length < 1 || targetClasses[c].length > 80) {
        return bad(res, 'Class names must be between 1 and 80 characters.');
      }
    }
  }
  if (!Array.isArray(b.questions) || b.questions.length === 0) return bad(res, 'Add at least one question.');
  if (b.questions.length > 10) return bad(res, 'A quiz can contain at most 10 questions.');
  for (let i = 0; i < b.questions.length; i += 1) {
    const q = b.questions[i] || {};
    const text = q.text;
    const opts = q.options && typeof q.options === 'object' ? q.options : {};
    const a = q.option_a !== undefined ? q.option_a : opts.A;
    const bb = q.option_b !== undefined ? q.option_b : opts.B;
    const c = q.option_c !== undefined ? q.option_c : opts.C;
    const d = q.option_d !== undefined ? q.option_d : opts.D;
    const correct = String(q.correct_option || q.correctOption || '').toUpperCase();
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 500) {
      return bad(res, 'Question ' + (i + 1) + ' needs text of at most 500 characters.');
    }
    if (![a, bb, c, d].every(function (v) { return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 240; })) {
      return bad(res, 'Question ' + (i + 1) + ' needs all four options (A-D), each up to 240 characters.');
    }
    if (['A', 'B', 'C', 'D'].indexOf(correct) === -1) {
      return bad(res, 'Question ' + (i + 1) + ' needs a correct option from A to D.');
    }
    const rawTime = q.timeLimitSeconds !== undefined ? q.timeLimitSeconds : q.time_limit_seconds;
    if (!isBlank(rawTime)) {
      const n = Number(rawTime);
      if (!Number.isFinite(n) || n < 5 || n > 600) {
        return bad(res, 'Question ' + (i + 1) + ' time limit must be between 5 and 600 seconds.');
      }
    }
  }
  return next();
}

module.exports = {
  ROLES,
  WITHDRAWAL_SOURCES,
  isEmail,
  normalizeUgandaPhone,
  validateLogin,
  validateForgotPassword,
  validateResetPassword,
  validatePhoneCodeRequest,
  validatePhoneVerify,
  parseAuthIdentifier,
  validateAdminPasswordReset,
  validateSchoolRegistration,
  validateUserRegistration,
  validateDeposit,
  validateWithdrawal,
  validateWithdrawalRequest,
  validateChatMessage,
  validateSubject,
  validateQuiz
};
