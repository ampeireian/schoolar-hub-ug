'use strict';

/**
 * Super-admin data tools:
 *  - bulk CSV import of user accounts
 *  - CSV export of selected user accounts (no password fields)
 *  - whole-school JSON export and import-as-new-school backups
 *
 * Every route requires an ADMIN session. CSV/JSON exports never include
 * password hashes, auth IDs or secrets. Imported users receive one-time
 * temporary passwords in the response; password hashes are never returned.
 */

const express = require('express');
const crypto = require('crypto');
const {
  round2,
  withLock,
  listSchools,
  getSchoolByCode,
  createSchool,
  updateSchool,
  listUsers,
  createUser,
  updateUser,
  createWallet,
  getWalletByUserId,
  listSubjects,
  createSubject,
  listQuizzes,
  createQuiz,
  getQuestionsByQuizId,
  createQuestions,
  listAllAttempts,
  createAttempt,
  updateAttempt,
  listAllTransactions,
  createTransaction,
  getWithdrawalRequests,
  createWithdrawalRequest
} = require('../supabase');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeLimiter } = require('../middleware/security');
const { ROLES, isEmail, normalizeUgandaPhone } = require('../middleware/validation');

const router = express.Router();
router.use(requireAuth, requireRole('ADMIN'));

const MAX_CSV_BYTES = 350 * 1024;
const MAX_CSV_ROWS = 250;
const MAX_EXPORT_IDS = 500;
const MAX_IMPORT_USERS = 500;
const SCHOOL_DATA_FORMAT = 'schoolarhub-ug.school-data';
const SCHOOL_DATA_VERSION = 1;
const SCHOOL_ROLES = ['STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'FINANCE_ADMIN'];
const WITHDRAWAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'PAID', 'PROCESSING'];

function httpError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function cleanStr(value, max) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  return max ? text.slice(0, max) : text;
}

function dict() { return Object.create(null); }

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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

function isoOrNow(value) {
  if (value === undefined || value === null || String(value).trim() === '') return new Date().toISOString();
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString();
}

function isoOrNull(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString();
}

function timestampSlug() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

function safeFileSegment(value) {
  return String(value || 'school').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'school';
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  /* Neutralise spreadsheet formula injection in exported cells. */
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  if (/[",\r\n]/.test(text)) text = '"' + text.replace(/"/g, '""') + '"';
  return text;
}

function toCsv(rows) {
  return rows.map(function (row) { return row.map(csvCell).join(','); }).join('\r\n') + '\r\n';
}

/* ------------------------------------------------------------------ */
/* CSV parsing for bulk user import                                     */
/* ------------------------------------------------------------------ */

function parseCsvText(input) {
  let text = String(input || '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text.charAt(i + 1) === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some(function (cell) { return String(cell).trim() !== ''; })) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw httpError('CSV contains a quoted field that is not closed.');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some(function (cell) { return String(cell).trim() !== ''; })) rows.push(row);
  }
  return rows;
}

const CSV_HEADER_ALIASES = {
  username: 'username',
  name: 'username',
  full_name: 'username',
  fullname: 'username',
  student_name: 'username',
  email: 'email',
  email_address: 'email',
  role: 'role',
  school_code: 'school_code',
  schoolcode: 'school_code',
  school: 'school_code',
  phone_number: 'phone_number',
  phone: 'phone_number',
  phonenumber: 'phone_number',
  class_name: 'class_name',
  classname: 'class_name',
  class: 'class_name',
  parent_email: 'parent_email',
  parentemail: 'parent_email',
  password: 'password',
  approved: 'approved',
  active: 'approved'
};

const CSV_COLUMNS = ['username', 'email', 'role', 'school_code', 'phone_number', 'class_name', 'parent_email', 'password', 'approved'];

function normalizeHeader(value) {
  return String(value || '').trim().toLowerCase().replace(/^\ufeff/, '').replace(/[\s-]+/g, '_');
}

function parseImportBoolean(value, fallback) {
  const raw = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
  if (!raw) return fallback;
  if (['true', '1', 'yes', 'y', 'active', 'approved'].indexOf(raw) !== -1) return true;
  if (['false', '0', 'no', 'n', 'pending', 'inactive', 'unapproved'].indexOf(raw) !== -1) return false;
  return null;
}

/* ------------------------------------------------------------------ */
/* GET /api/admin/data/users/export?ids=1,2,3                          */
/* ------------------------------------------------------------------ */

router.get('/users/export', async function (req, res, next) {
  try {
    const rawIds = String(req.query.ids || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!rawIds.length) throw httpError('Select at least one user to export.', 400);
    if (rawIds.length > MAX_EXPORT_IDS) throw httpError('Select at most ' + MAX_EXPORT_IDS + ' users per export.', 400);
    const ids = [];
    const seen = dict();
    rawIds.forEach(function (id) {
      if (!/^\d+$/.test(id)) throw httpError('Selected user IDs are invalid.', 400);
      if (seen[id]) return;
      seen[id] = true;
      ids.push(id);
    });

    const users = await listUsers();
    const byId = dict();
    const byIdEmail = dict();
    users.forEach(function (u) {
      byId[String(u.id)] = u;
      byIdEmail[String(u.id)] = u.email || '';
    });
    const selected = [];
    ids.forEach(function (id) {
      if (byId[id]) selected.push(byId[id]);
    });
    if (!selected.length) throw httpError('None of the selected users were found.', 404);

    const rows = [['username', 'email', 'role', 'school_code', 'phone_number', 'class_name', 'parent_email', 'approved', 'created_at']];
    selected.forEach(function (u) {
      let parentEmail = '';
      if (u.parent_id !== null && u.parent_id !== undefined) {
        parentEmail = byIdEmail[String(u.parent_id)] || '';
      }
      rows.push([
        u.username || '',
        u.email || '',
        String(u.role || '').toUpperCase(),
        u.school_code || '',
        u.phone_number || '',
        u.class_name || '',
        parentEmail,
        u.approved === false ? 'false' : 'true',
        u.created_at || ''
      ]);
    });

    const filename = 'schoolarhub-selected-users-' + timestampSlug() + '.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(toCsv(rows));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/admin/data/users/import  { csv: "username,email,..." }    */
/* ------------------------------------------------------------------ */

router.post('/users/import', writeLimiter, async function (req, res, next) {
  try {
    const body = req.body || {};
    if (typeof body.csv !== 'string' || !body.csv.trim()) throw httpError('Choose a CSV file with user rows to import.', 400);
    if (Buffer.byteLength(body.csv, 'utf8') > MAX_CSV_BYTES) throw httpError('CSV file is too large. Keep it under 350 KB.', 400);

    const table = parseCsvText(body.csv);
    if (table.length < 2) throw httpError('CSV must contain a header row and at least one user row.', 400);
    if (table.length - 1 > MAX_CSV_ROWS) throw httpError('CSV can contain at most ' + MAX_CSV_ROWS + ' user rows per import.', 400);

    const headerRow = table[0];
    if (headerRow.length > 60) throw httpError('CSV header row is too wide.', 400);
    const columnIndex = dict();
    headerRow.forEach(function (rawHeader, index) {
      const normalizedHeader = normalizeHeader(rawHeader);
      const canonical = Object.prototype.hasOwnProperty.call(CSV_HEADER_ALIASES, normalizedHeader)
        ? CSV_HEADER_ALIASES[normalizedHeader] : null;
      if (!canonical) return;
      if (columnIndex[canonical] !== undefined) {
        throw httpError('CSV header column "' + canonical + '" appears more than once.', 400);
      }
      columnIndex[canonical] = index;
    });
    if (columnIndex.username === undefined || columnIndex.email === undefined || columnIndex.role === undefined) {
      throw httpError('CSV header must include username, email and role columns.', 400);
    }

    const outcome = await withLock('admin-user-csv-import', async function () {
      const schools = await listSchools();
      const schoolByCode = dict();
      schools.forEach(function (s) { schoolByCode[String(s.code || '').toUpperCase()] = s; });
      const existingUsers = await listUsers();
      const existingByEmail = dict();
      existingUsers.forEach(function (u) {
        const email = String(u.email || '').toLowerCase();
        if (email && !existingByEmail[email]) existingByEmail[email] = u;
      });

      const plans = [];
      const skipped = [];
      const seenEmails = dict();

      for (let i = 1; i < table.length; i += 1) {
        const rawRow = table[i];
        if (rawRow.length > headerRow.length && rawRow.slice(headerRow.length).some(function (cell) { return String(cell).trim() !== ''; })) {
          skipped.push({ row: i + 1, email: '', username: '', message: 'Row has more columns than the header.' });
          continue;
        }
        const cell = function (name) {
          const index = columnIndex[name];
          if (index === undefined) return '';
          return rawRow[index] === undefined || rawRow[index] === null ? '' : String(rawRow[index]);
        };
        const rowNumber = i + 1;
        if (rawRow.some(function (value) { return String(value).length > 500; })) {
          skipped.push({ row: rowNumber, email: '', username: '', message: 'Row contains a field longer than 500 characters.' });
          continue;
        }

        const rawUsername = cell('username').trim();
        const username = rawUsername.slice(0, 100);
        const email = cleanStr(cell('email'), 254).toLowerCase();
        const role = cleanStr(cell('role'), 20).toUpperCase();
        const rawSchoolCode = cleanStr(cell('school_code'), 40).toUpperCase();
        const rawPhone = cleanStr(cell('phone_number'), 40);
        const rawClass = cleanStr(cell('class_name'), 60);
        const rawParentEmail = cleanStr(cell('parent_email'), 254).toLowerCase();
        const passwordRaw = cell('password');
        const approved = parseImportBoolean(cell('approved'), true);

        const problems = [];
        if (rawUsername.length < 2 || rawUsername.length > 100) problems.push('Username must be between 2 and 100 characters.');
        if (!isEmail(email)) problems.push('Enter a valid email address.');
        if (ROLES.indexOf(role) === -1) problems.push('Role must be one of: ' + ROLES.join(', ') + '.');
        if (approved === null) problems.push('Approved must be true/false, yes/no or 1/0.');
        if (cell('class_name').trim().length > 60) problems.push('Class name must be 60 characters or fewer.');

        let school = null;
        if (role && role !== 'ADMIN') {
          if (!rawSchoolCode) problems.push('school_code is required for ' + role + ' accounts.');
          else if (!schoolByCode[rawSchoolCode]) problems.push('Unknown school_code "' + rawSchoolCode + '".');
          else school = schoolByCode[rawSchoolCode];
        }

        let phone = null;
        if (rawPhone) {
          phone = normalizeUgandaPhone(rawPhone);
          if (!phone) problems.push('Enter a valid Ugandan phone number, e.g. 0700123456.');
        }

        let password = null;
        if (passwordRaw !== '') {
          if (passwordRaw.length < 8 || passwordRaw.length > 128) problems.push('Password must be between 8 and 128 characters.');
          else password = passwordRaw;
        }

        if (rawParentEmail) {
          if (role !== 'STUDENT') problems.push('parent_email can only be used on STUDENT rows.');
          else if (!isEmail(rawParentEmail)) problems.push('parent_email must be a valid email address.');
        }

        if (isEmail(email)) {
          if (seenEmails[email] !== undefined) problems.push('Duplicate email in CSV (first seen on row ' + seenEmails[email] + ').');
          else seenEmails[email] = rowNumber;
          if (existingByEmail[email]) problems.push('An account with that email already exists.');
        }

        if (problems.length) {
          skipped.push({ row: rowNumber, email: email, username: username, message: problems[0] });
          continue;
        }

        plans.push({
          row: rowNumber,
          username: username,
          email: email,
          role: role,
          schoolCode: role === 'ADMIN' ? null : school.code,
          schoolName: role === 'ADMIN' ? 'Schoolar Hub UG' : school.name,
          phone: phone,
          className: role === 'STUDENT' ? (rawClass || null) : null,
          parentEmail: rawParentEmail || null,
          password: password,
          approved: approved
        });
      }

      /* Resolve parent links against existing accounts or PARENT rows in this file. */
      const planByEmail = dict();
      plans.forEach(function (plan) { planByEmail[plan.email] = plan; });
      const validPlans = [];
      plans.forEach(function (plan) {
        if (!plan.parentEmail) { validPlans.push(plan); return; }
        const existingParent = existingByEmail[plan.parentEmail] || null;
        const plannedParent = planByEmail[plan.parentEmail] || null;
        const parentRole = existingParent
          ? String(existingParent.role || '').toUpperCase()
          : (plannedParent ? plannedParent.role : null);
        const parentSchool = existingParent
          ? String(existingParent.school_code || '').toUpperCase()
          : (plannedParent ? (plannedParent.schoolCode || '') : null);
        const parentApproved = existingParent
          ? existingParent.approved !== false
          : (plannedParent ? plannedParent.approved !== false : false);
        let parentProblem = null;
        if (!existingParent && !plannedParent) parentProblem = 'Parent email is not registered or included as a valid PARENT row.';
        else if (parentRole !== 'PARENT') parentProblem = 'Parent email belongs to a ' + parentRole + ' account, not a PARENT.';
        else if (!parentSchool || parentSchool !== String(plan.schoolCode || '').toUpperCase()) parentProblem = 'Parent must belong to the same school as the student.';
        else if (!parentApproved) parentProblem = 'Parent account is pending approval.';
        if (parentProblem) {
          skipped.push({ row: plan.row, email: plan.email, username: plan.username, message: parentProblem });
        } else {
          validPlans.push(plan);
        }
      });

      const created = [];
      const newIdByEmail = dict();
      const createdEmailByPlan = dict();
      for (let i = 0; i < validPlans.length; i += 1) {
        const plan = validPlans[i];
        const temporaryPassword = plan.password ? null : generateTemporaryPassword();
        try {
          const user = await createUser({
            username: plan.username,
            email: plan.email,
            role: plan.role,
            password: plan.password || temporaryPassword,
            phone_number: plan.phone,
            school_name: plan.schoolName,
            school_code: plan.role === 'ADMIN' ? null : plan.schoolCode,
            class_name: plan.className,
            parent_id: null,
            approved: plan.approved,
            created_at: new Date().toISOString()
          });
          await createWallet(user.id, 0, 0);
          newIdByEmail[plan.email] = user.id;
          createdEmailByPlan[plan.email] = plan;
          const entry = {
            row: plan.row,
            id: user.id,
            username: user.username,
            email: user.email,
            role: String(user.role || '').toUpperCase(),
            school_code: user.school_code || null,
            approved: user.approved !== false
          };
          if (temporaryPassword) entry.temporaryPassword = temporaryPassword;
          created.push(entry);
        } catch (err) {
          skipped.push({
            row: plan.row,
            email: plan.email,
            username: plan.username,
            message: err && err.status ? err.message : 'Could not create this account.'
          });
        }
      }

      let linkedParents = 0;
      const warnings = [];
      for (let i = 0; i < created.length; i += 1) {
        const entry = created[i];
        const plan = createdEmailByPlan[String(entry.email || '').toLowerCase()];
        if (!plan || !plan.parentEmail) continue;
        const parentId = newIdByEmail[plan.parentEmail] || (existingByEmail[plan.parentEmail] && existingByEmail[plan.parentEmail].id);
        if (!parentId) {
          warnings.push({ row: plan.row, email: plan.email, message: 'Parent link could not be resolved after creation.' });
          continue;
        }
        try {
          await updateUser(entry.id, { parent_id: parentId, school_code: plan.schoolCode });
          linkedParents += 1;
        } catch (err) {
          warnings.push({ row: plan.row, email: plan.email, message: 'Account created but parent link failed.' });
        }
      }

      skipped.sort(function (a, b) { return a.row - b.row; });
      return {
        totalRows: table.length - 1,
        created: created,
        skipped: skipped,
        warnings: warnings,
        summary: {
          totalRows: table.length - 1,
          created: created.length,
          skipped: skipped.length,
          temporaryPasswords: created.filter(function (c) { return Boolean(c.temporaryPassword); }).length,
          linkedParents: linkedParents
        }
      };
    });

    const message = 'CSV import processed: ' + outcome.summary.created + ' account(s) created, ' +
      outcome.summary.skipped + ' skipped.';
    return res.status(200).json(Object.assign({ message: message }, outcome));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/admin/data/schools/:schoolCode/export                      */
/* ------------------------------------------------------------------ */

router.get('/schools/:schoolCode/export', async function (req, res, next) {
  try {
    const code = cleanStr(req.params.schoolCode, 40).toUpperCase();
    const school = await getSchoolByCode(code);
    if (!school) throw httpError('School not found.', 404);

    const allUsers = await listUsers();
    const schoolUsers = allUsers.filter(function (u) {
      return String(u.school_code || '').toUpperCase() === String(school.code || '').toUpperCase();
    });
    const userRefSet = dict();
    const userById = dict();
    schoolUsers.forEach(function (u) {
      userRefSet[String(u.id)] = true;
      userById[String(u.id)] = u;
    });
    const refForUser = function (id) {
      if (id === null || id === undefined) return null;
      return userRefSet[String(id)] ? String(id) : null;
    };

    const wallets = [];
    const walletIdSet = dict();
    const walletOwnerRef = dict();
    for (let i = 0; i < schoolUsers.length; i += 1) {
      const u = schoolUsers[i];
      const w = await getWalletByUserId(u.id);
      if (!w) continue;
      walletIdSet[String(w.id)] = true;
      walletOwnerRef[String(w.id)] = String(u.id);
      wallets.push({
        user_ref: String(u.id),
        play_balance: round2(w.play_balance),
        savings_balance: round2(w.savings_balance),
        created_at: w.created_at || null
      });
    }

    const users = schoolUsers.map(function (u) {
      return {
        ref: String(u.id),
        username: u.username,
        email: u.email,
        role: String(u.role || '').toUpperCase(),
        phone_number: u.phone_number || null,
        phone_verified: u.phone_verified === true,
        class_name: u.class_name || null,
        parent_ref: refForUser(u.parent_id),
        approved: u.approved !== false,
        created_at: u.created_at || null
      };
    });

    const subjects = await listSubjects(school.code);
    const subjectRefSet = dict();
    const subjectRows = subjects.map(function (s) {
      subjectRefSet[String(s.id)] = true;
      return {
        ref: String(s.id),
        name: s.name,
        teacher_ref: refForUser(s.teacher_id),
        time_limit_seconds: s.time_limit_seconds === undefined ? null : s.time_limit_seconds,
        created_at: s.created_at || null
      };
    });

    const quizzes = await listQuizzes(school.code);
    const quizRefSet = dict();
    const quizRows = [];
    const questionRows = [];
    for (let i = 0; i < quizzes.length; i += 1) {
      const q = quizzes[i];
      quizRefSet[String(q.id)] = true;
      quizRows.push({
        ref: String(q.id),
        title: q.title,
        subject_ref: q.subject_id !== null && q.subject_id !== undefined && subjectRefSet[String(q.subject_id)]
          ? String(q.subject_id) : null,
        teacher_ref: refForUser(q.teacher_id),
        duration_minutes: q.duration_minutes === undefined ? 5 : q.duration_minutes,
        default_time_limit_seconds: q.default_time_limit_seconds === undefined ? 30 : q.default_time_limit_seconds,
        target_classes: Array.isArray(q.target_classes) ? q.target_classes : [],
        expires_at: q.expires_at || null,
        created_at: q.created_at || null
      });
      const questions = await getQuestionsByQuizId(q.id);
      questions.forEach(function (item) {
        questionRows.push({
          ref: String(item.id),
          quiz_ref: String(q.id),
          text: item.text,
          option_a: item.option_a,
          option_b: item.option_b,
          option_c: item.option_c,
          option_d: item.option_d,
          correct_option: item.correct_option,
          time_limit_seconds: item.time_limit_seconds === undefined ? null : item.time_limit_seconds,
          order_index: item.order_index === undefined ? 0 : item.order_index,
          created_at: item.created_at || null
        });
      });
    }

    const allAttempts = await listAllAttempts();
    const attempts = [];
    allAttempts.forEach(function (a) {
      if (!userRefSet[String(a.student_id)] || !quizRefSet[String(a.quiz_id)]) return;
      attempts.push({
        ref: String(a.id),
        student_ref: String(a.student_id),
        quiz_ref: String(a.quiz_id),
        stake_amount: round2(a.stake_amount),
        score_percentage: round2(a.score_percentage),
        status: String(a.status || 'PENDING').toUpperCase(),
        reference_id: a.reference_id || null,
        timestamp: a.timestamp || null,
        started_at: a.started_at || null,
        class_name: a.class_name || null,
        total_questions: Number(a.total_questions || 0),
        correct_answers: a.correct_answers === undefined ? null : a.correct_answers,
        payout: a.payout === undefined || a.payout === null ? null : round2(a.payout),
        dev_fee: a.dev_fee === undefined || a.dev_fee === null ? null : round2(a.dev_fee),
        multiplier: a.multiplier === undefined || a.multiplier === null ? null : a.multiplier,
        savings_redirected: a.savings_redirected === undefined || a.savings_redirected === null ? null : round2(a.savings_redirected),
        new_play_balance: a.new_play_balance === undefined || a.new_play_balance === null ? null : round2(a.new_play_balance),
        new_savings_balance: a.new_savings_balance === undefined || a.new_savings_balance === null ? null : round2(a.new_savings_balance),
        answers: a.answers === undefined ? null : a.answers,
        question_times: a.question_times === undefined ? null : a.question_times,
        graded_at: a.graded_at || null
      });
    });

    const allTransactions = await listAllTransactions();
    const transactions = [];
    allTransactions.forEach(function (t) {
      const owner = walletOwnerRef[String(t.wallet_id)];
      if (!owner) return;
      transactions.push({
        user_ref: owner,
        trans_type: String(t.trans_type || '').toUpperCase(),
        amount: round2(t.amount),
        balance_after: round2(t.balance_after),
        description: t.description || '',
        reference_text: t.reference_text || null,
        timestamp: t.timestamp || null
      });
    });

    const allWithdrawals = await getWithdrawalRequests();
    const withdrawals = [];
    allWithdrawals.forEach(function (r) {
      const sameSchool = String(r.school_code || '').toUpperCase() === String(school.code || '').toUpperCase();
      if (!sameSchool && !userRefSet[String(r.student_id)]) return;
      withdrawals.push({
        ref: String(r.id),
        student_ref: String(r.student_id),
        amount: round2(r.amount),
        fee: round2(r.fee),
        net_amount: round2(r.net_amount),
        source: String(r.source || 'PLAY').toUpperCase(),
        reason: r.reason || '',
        student_name: r.student_name || null,
        teacher_phone: r.teacher_phone || null,
        status: String(r.status || 'PENDING').toUpperCase(),
        payout_phone: r.payout_phone || null,
        payout_reference: r.payout_reference || null,
        payout_mode: r.payout_mode || null,
        reviewed_at: r.reviewed_at || null,
        reviewer_ref: refForUser(r.reviewer_id),
        reviewer_note: r.reviewer_note || null,
        paid_at: r.paid_at || null,
        created_at: r.created_at || null
      });
    });

    const ownerRef = school.owner_user_id !== null && school.owner_user_id !== undefined &&
      userById[String(school.owner_user_id)] && String(userById[String(school.owner_user_id)].role || '').toUpperCase() === 'SCHOOL_ADMIN'
      ? String(school.owner_user_id) : null;
    const bundle = {
      format: SCHOOL_DATA_FORMAT,
      version: SCHOOL_DATA_VERSION,
      exported_at: new Date().toISOString(),
      school: {
        name: school.name,
        code: school.code,
        owner_ref: ownerRef,
        approved: school.approved === true,
        created_at: school.created_at || null
      },
      counts: {
        users: users.length,
        wallets: wallets.length,
        subjects: subjectRows.length,
        quizzes: quizRows.length,
        questions: questionRows.length,
        attempts: attempts.length,
        transactions: transactions.length,
        withdrawal_requests: withdrawals.length
      },
      users: users,
      wallets: wallets,
      subjects: subjectRows,
      quizzes: quizRows,
      questions: questionRows,
      attempts: attempts,
      transactions: transactions,
      withdrawal_requests: withdrawals
    };

    const filename = 'schoolarhub-' + safeFileSegment(school.code) + '-backup-' + timestampSlug() + '.json';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(JSON.stringify(bundle));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* School backup validation helpers                                     */
/* ------------------------------------------------------------------ */

function importFail(message) {
  throw httpError(message, 400);
}

function normalizeRef(value, label) {
  if (value === null || value === undefined) importFail(label + ' is required.');
  const ref = String(value).trim();
  if (!ref || ref.length > 64 || /[\u0000-\u001f\u007f]/.test(ref)) importFail(label + ' is invalid.');
  return ref;
}

function requireArray(value, label, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) importFail(label + ' must be an array.');
  if (value.length > max) importFail(label + ' contains too many items for one import (max ' + max + ').');
  return value;
}

function boundedNumber(value, label, min, max, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    importFail(label + ' is required.');
  }
  const n = Number(value);
  if (!Number.isFinite(n)) importFail(label + ' must be a number.');
  if (min !== undefined && n < min) importFail(label + ' must be at least ' + min + '.');
  if (max !== undefined && n > max) importFail(label + ' is too large.');
  return n;
}

function optionalBoundedNumber(value, label, min, max) {
  if (value === undefined || value === null || value === '') return null;
  return boundedNumber(value, label, min, max);
}

function validateBackupBundle(rawBundle) {
  if (!isPlainObject(rawBundle)) importFail('Backup file must contain a JSON object.');
  if (rawBundle.format !== SCHOOL_DATA_FORMAT) importFail('This is not a Schoolar Hub UG school backup file.');
  if (Number(rawBundle.version) !== SCHOOL_DATA_VERSION) importFail('Unsupported school backup version.');

  const rawSchool = isPlainObject(rawBundle.school) ? rawBundle.school : importFail('Backup is missing the school details.');
  if (typeof rawSchool.name !== 'string' || rawSchool.name.trim().length < 2 || rawSchool.name.trim().length > 120) {
    importFail('Backup school name must be between 2 and 120 characters.');
  }
  const sourceCode = rawSchool.code === undefined || rawSchool.code === null ? '' : String(rawSchool.code).trim().toUpperCase();
  if (sourceCode.length > 40) importFail('Backup school code is too long.');
  const sourceOwnerRef = rawSchool.owner_ref === undefined || rawSchool.owner_ref === null || String(rawSchool.owner_ref).trim() === ''
    ? null : normalizeRef(rawSchool.owner_ref, 'school.owner_ref');
  const sourceApproved = rawSchool.approved === undefined ? false : rawSchool.approved;
  if (typeof sourceApproved !== 'boolean') importFail('school.approved must be true or false.');
  const schoolCreatedAt = isoOrNow(rawSchool.created_at);
  if (!schoolCreatedAt) importFail('school.created_at is not a valid date.');

  const usersRaw = requireArray(rawBundle.users, 'users', MAX_IMPORT_USERS);
  const users = [];
  const userByRef = dict();
  const emailSeen = dict();
  usersRaw.forEach(function (row, index) {
    const label = 'users[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const ref = normalizeRef(row.ref, label + '.ref');
    if (userByRef[ref]) importFail(label + '.ref "' + ref + '" is duplicated.');
    const role = String(row.role || '').trim().toUpperCase();
    if (SCHOOL_ROLES.indexOf(role) === -1) importFail(label + '.role must be one of: ' + SCHOOL_ROLES.join(', ') + '.');
    const username = cleanStr(row.username, 100).trim();
    if (username.length < 2 || username.length > 100) importFail(label + '.username must be between 2 and 100 characters.');
    const email = cleanStr(row.email, 254).toLowerCase();
    if (!isEmail(email)) importFail(label + '.email is invalid.');
    if (emailSeen[email]) importFail(label + '.email duplicates another imported user.');
    emailSeen[email] = true;
    let phone = null;
    if (row.phone_number !== undefined && row.phone_number !== null && String(row.phone_number).trim() !== '') {
      phone = normalizeUgandaPhone(row.phone_number);
      if (!phone) importFail(label + '.phone_number is not a valid Ugandan phone number.');
    }
    const className = row.class_name === undefined || row.class_name === null ? null : String(row.class_name).trim();
    if (className !== null && className.length > 60) importFail(label + '.class_name must be 60 characters or fewer.');
    if (row.approved !== undefined && typeof row.approved !== 'boolean') importFail(label + '.approved must be true or false.');
    const approved = row.approved === undefined ? true : row.approved;
    const verified = row.phone_verified === undefined ? false : row.phone_verified;
    if (typeof verified !== 'boolean') importFail(label + '.phone_verified must be true or false.');
    const createdAt = isoOrNow(row.created_at);
    if (!createdAt) importFail(label + '.created_at is not a valid date.');
    const parentRef = row.parent_ref === undefined || row.parent_ref === null || String(row.parent_ref).trim() === ''
      ? null : normalizeRef(row.parent_ref, label + '.parent_ref');
    if (parentRef !== null && parentRef === ref) importFail(label + '.parent_ref cannot reference itself.');
    const user = {
      ref: ref, role: role, username: username, email: email, phone_number: phone,
      phone_verified: verified, class_name: className || null, approved: approved,
      parent_ref: parentRef, created_at: createdAt
    };
    userByRef[ref] = user;
    users.push(user);
  });
  users.forEach(function (u, index) {
    if (!u.parent_ref) return;
    const parent = userByRef[u.parent_ref];
    if (!parent) importFail('users[' + index + '].parent_ref does not match an imported user.');
    if (u.role !== 'STUDENT') importFail('users[' + index + '].parent_ref can only be set on STUDENT rows.');
    if (parent.role !== 'PARENT') importFail('users[' + index + '].parent_ref must reference a PARENT user.');
    if (parent.approved === false) importFail('users[' + index + '].parent_ref must reference an approved PARENT user.');
  });
  if (sourceOwnerRef !== null) {
    const owner = userByRef[sourceOwnerRef];
    if (!owner || owner.role !== 'SCHOOL_ADMIN') importFail('school.owner_ref must reference an imported SCHOOL_ADMIN user.');
  }

  const walletsRaw = requireArray(rawBundle.wallets, 'wallets', MAX_IMPORT_USERS);
  const wallets = [];
  const walletByRef = dict();
  walletsRaw.forEach(function (row, index) {
    const label = 'wallets[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const userRef = normalizeRef(row.user_ref, label + '.user_ref');
    if (!userByRef[userRef]) importFail(label + '.user_ref does not match an imported user.');
    if (walletByRef[userRef]) importFail(label + '.user_ref is duplicated.');
    const play = round2(boundedNumber(row.play_balance, label + '.play_balance', 0, 100000000000));
    const savings = round2(boundedNumber(row.savings_balance, label + '.savings_balance', 0, 100000000000));
    const wallet = { user_ref: userRef, play_balance: play, savings_balance: savings };
    walletByRef[userRef] = wallet;
    wallets.push(wallet);
  });

  const subjectsRaw = requireArray(rawBundle.subjects, 'subjects', 500);
  const subjects = [];
  const subjectByRef = dict();
  subjectsRaw.forEach(function (row, index) {
    const label = 'subjects[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const ref = normalizeRef(row.ref, label + '.ref');
    if (subjectByRef[ref]) importFail(label + '.ref "' + ref + '" is duplicated.');
    const name = cleanStr(row.name, 120).trim();
    if (name.length < 2 || name.length > 120) importFail(label + '.name must be between 2 and 120 characters.');
    const teacherRef = row.teacher_ref === undefined || row.teacher_ref === null || String(row.teacher_ref).trim() === ''
      ? null : normalizeRef(row.teacher_ref, label + '.teacher_ref');
    if (teacherRef !== null && !userByRef[teacherRef]) importFail(label + '.teacher_ref does not match an imported user.');
    let timeLimit = null;
    if (row.time_limit_seconds !== undefined && row.time_limit_seconds !== null && String(row.time_limit_seconds).trim() !== '') {
      timeLimit = Math.round(boundedNumber(row.time_limit_seconds, label + '.time_limit_seconds', 1, 86400));
    }
    const createdAt = isoOrNow(row.created_at);
    if (!createdAt) importFail(label + '.created_at is not a valid date.');
    const subject = { ref: ref, name: name, teacher_ref: teacherRef, time_limit_seconds: timeLimit, created_at: createdAt };
    subjectByRef[ref] = subject;
    subjects.push(subject);
  });

  const quizzesRaw = requireArray(rawBundle.quizzes, 'quizzes', 1000);
  const quizzes = [];
  const quizByRef = dict();
  quizzesRaw.forEach(function (row, index) {
    const label = 'quizzes[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const ref = normalizeRef(row.ref, label + '.ref');
    if (quizByRef[ref]) importFail(label + '.ref "' + ref + '" is duplicated.');
    const title = cleanStr(row.title, 200).trim();
    if (title.length < 1 || title.length > 200) importFail(label + '.title must be between 1 and 200 characters.');
    const subjectRef = row.subject_ref === undefined || row.subject_ref === null || String(row.subject_ref).trim() === ''
      ? null : normalizeRef(row.subject_ref, label + '.subject_ref');
    if (subjectRef !== null && !subjectByRef[subjectRef]) importFail(label + '.subject_ref does not match an imported subject.');
    const teacherRef = row.teacher_ref === undefined || row.teacher_ref === null || String(row.teacher_ref).trim() === ''
      ? null : normalizeRef(row.teacher_ref, label + '.teacher_ref');
    if (teacherRef !== null && !userByRef[teacherRef]) importFail(label + '.teacher_ref does not match an imported user.');
    const duration = Math.round(boundedNumber(row.duration_minutes, label + '.duration_minutes', 1, 240, 5));
    const defaultTime = Math.round(boundedNumber(row.default_time_limit_seconds, label + '.default_time_limit_seconds', 5, 600, 30));
    let targetClasses = [];
    if (row.target_classes !== undefined && row.target_classes !== null) {
      if (!Array.isArray(row.target_classes)) importFail(label + '.target_classes must be an array.');
      if (row.target_classes.length > 10) importFail(label + '.target_classes can contain at most 10 classes.');
      targetClasses = row.target_classes.map(function (value) {
        const name = cleanStr(value, 80).trim();
        if (!name) importFail(label + '.target_classes contains an empty class name.');
        return name;
      });
    }
    let expiresAt = null;
    if (row.expires_at !== undefined && row.expires_at !== null && String(row.expires_at).trim() !== '') {
      expiresAt = isoOrNull(row.expires_at);
      if (!expiresAt) importFail(label + '.expires_at is not a valid date.');
    }
    const createdAt = isoOrNow(row.created_at);
    if (!createdAt) importFail(label + '.created_at is not a valid date.');
    const quiz = {
      ref: ref, title: title, subject_ref: subjectRef, teacher_ref: teacherRef,
      duration_minutes: duration, default_time_limit_seconds: defaultTime,
      target_classes: targetClasses, expires_at: expiresAt, created_at: createdAt
    };
    quizByRef[ref] = quiz;
    quizzes.push(quiz);
  });

  const questionsRaw = requireArray(rawBundle.questions, 'questions', 5000);
  const questions = [];
  questionsRaw.forEach(function (row, index) {
    const label = 'questions[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const quizRef = normalizeRef(row.quiz_ref, label + '.quiz_ref');
    if (!quizByRef[quizRef]) importFail(label + '.quiz_ref does not match an imported quiz.');
    const text = cleanStr(row.text, 2000).trim();
    if (!text) importFail(label + '.text is required.');
    const optionValues = [row.option_a, row.option_b, row.option_c, row.option_d].map(function (value) {
      return cleanStr(value, 500).trim();
    });
    if (optionValues.some(function (value) { return !value; })) importFail(label + ' needs all four options A-D.');
    const correct = String(row.correct_option || '').trim().toUpperCase();
    if (['A', 'B', 'C', 'D'].indexOf(correct) === -1) importFail(label + '.correct_option must be A, B, C or D.');
    let timeLimit = null;
    if (row.time_limit_seconds !== undefined && row.time_limit_seconds !== null && String(row.time_limit_seconds).trim() !== '') {
      timeLimit = Math.round(boundedNumber(row.time_limit_seconds, label + '.time_limit_seconds', 5, 600));
    }
    const orderIndex = Math.round(boundedNumber(row.order_index, label + '.order_index', 0, 100000, 0));
    questions.push({
      quiz_ref: quizRef, text: text, option_a: optionValues[0], option_b: optionValues[1],
      option_c: optionValues[2], option_d: optionValues[3], correct_option: correct,
      time_limit_seconds: timeLimit, order_index: orderIndex
    });
  });

  const attemptsRaw = requireArray(rawBundle.attempts, 'attempts', 5000);
  const attempts = [];
  attemptsRaw.forEach(function (row, index) {
    const label = 'attempts[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const studentRef = normalizeRef(row.student_ref, label + '.student_ref');
    const student = userByRef[studentRef];
    if (!student || student.role !== 'STUDENT') importFail(label + '.student_ref must reference an imported STUDENT.');
    const quizRef = normalizeRef(row.quiz_ref, label + '.quiz_ref');
    if (!quizByRef[quizRef]) importFail(label + '.quiz_ref does not match an imported quiz.');
    const status = String(row.status || 'PENDING').trim().toUpperCase();
    if (['PENDING', 'GRADED'].indexOf(status) === -1) importFail(label + '.status must be PENDING or GRADED.');
    const stake = round2(boundedNumber(row.stake_amount, label + '.stake_amount', 0, 100000000000, 0));
    const score = round2(boundedNumber(row.score_percentage, label + '.score_percentage', 0, 100, 0));
    const timestamp = isoOrNow(row.timestamp);
    if (!timestamp) importFail(label + '.timestamp is not a valid date.');
    let startedAt = timestamp;
    if (row.started_at !== undefined && row.started_at !== null && String(row.started_at).trim() !== '') {
      startedAt = isoOrNull(row.started_at);
      if (!startedAt) importFail(label + '.started_at is not a valid date.');
    }
    const className = row.class_name === undefined || row.class_name === null ? null : cleanStr(row.class_name, 60);
    const totalQuestions = Math.round(boundedNumber(row.total_questions, label + '.total_questions', 0, 1000, 0));
    let correctAnswers = null;
    if (row.correct_answers !== undefined && row.correct_answers !== null && row.correct_answers !== '') {
      correctAnswers = Math.round(boundedNumber(row.correct_answers, label + '.correct_answers', 0, 1000));
    }
    const payout = optionalBoundedNumber(row.payout, label + '.payout', 0, 100000000000);
    const devFee = optionalBoundedNumber(row.dev_fee, label + '.dev_fee', 0, 100000000000);
    const multiplier = optionalBoundedNumber(row.multiplier, label + '.multiplier', 0, 100);
    const savingsRedirected = optionalBoundedNumber(row.savings_redirected, label + '.savings_redirected', 0, 100000000000);
    const newPlay = optionalBoundedNumber(row.new_play_balance, label + '.new_play_balance', 0, 100000000000);
    const newSavings = optionalBoundedNumber(row.new_savings_balance, label + '.new_savings_balance', 0, 100000000000);
    let answers = null;
    if (row.answers !== undefined && row.answers !== null) {
      if (!Array.isArray(row.answers) || row.answers.length > 1000) importFail(label + '.answers must be an array of at most 1000 answers.');
      answers = row.answers.map(function (value) { return value === null || value === undefined ? null : String(value).slice(0, 20); });
    }
    let questionTimes = null;
    if (row.question_times !== undefined && row.question_times !== null) {
      if (!Array.isArray(row.question_times) || row.question_times.length > 1000) importFail(label + '.question_times must be an array of at most 1000 timings.');
      questionTimes = row.question_times.map(function (value) {
        const n = Number(value);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      });
    }
    let gradedAt = null;
    if (row.graded_at !== undefined && row.graded_at !== null && String(row.graded_at).trim() !== '') {
      gradedAt = isoOrNull(row.graded_at);
      if (!gradedAt) importFail(label + '.graded_at is not a valid date.');
    }
    attempts.push({
      student_ref: studentRef, quiz_ref: quizRef, stake_amount: stake, score_percentage: score,
      status: status, reference_id: row.reference_id ? cleanStr(row.reference_id, 200) : null,
      timestamp: timestamp, started_at: startedAt, class_name: className, total_questions: totalQuestions,
      correct_answers: correctAnswers, payout: payout === null ? null : round2(payout),
      dev_fee: devFee === null ? null : round2(devFee), multiplier: multiplier,
      savings_redirected: savingsRedirected === null ? null : round2(savingsRedirected),
      new_play_balance: newPlay === null ? null : round2(newPlay),
      new_savings_balance: newSavings === null ? null : round2(newSavings),
      answers: answers, question_times: questionTimes, graded_at: gradedAt
    });
  });

  const transactionsRaw = requireArray(rawBundle.transactions, 'transactions', 5000);
  const transactions = [];
  transactionsRaw.forEach(function (row, index) {
    const label = 'transactions[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const userRef = normalizeRef(row.user_ref, label + '.user_ref');
    if (!userByRef[userRef]) importFail(label + '.user_ref does not match an imported user.');
    const transType = cleanStr(row.trans_type, 40).toUpperCase();
    if (!transType) importFail(label + '.trans_type is required.');
    const amount = round2(boundedNumber(row.amount, label + '.amount', 0, 100000000000));
    const balanceAfter = round2(boundedNumber(row.balance_after, label + '.balance_after', 0, 100000000000, 0));
    const description = cleanStr(row.description, 500);
    const referenceText = row.reference_text === undefined || row.reference_text === null ? null : cleanStr(row.reference_text, 200);
    const timestamp = isoOrNow(row.timestamp);
    if (!timestamp) importFail(label + '.timestamp is not a valid date.');
    transactions.push({
      user_ref: userRef, trans_type: transType, amount: amount, balance_after: balanceAfter,
      description: description, reference_text: referenceText || null, timestamp: timestamp
    });
  });

  const withdrawalsRaw = requireArray(rawBundle.withdrawal_requests, 'withdrawal_requests', 2000);
  const withdrawals = [];
  withdrawalsRaw.forEach(function (row, index) {
    const label = 'withdrawal_requests[' + index + ']';
    if (!isPlainObject(row)) importFail(label + ' must be an object.');
    const studentRef = normalizeRef(row.student_ref, label + '.student_ref');
    const student = userByRef[studentRef];
    if (!student || student.role !== 'STUDENT') importFail(label + '.student_ref must reference an imported STUDENT.');
    const amount = round2(boundedNumber(row.amount, label + '.amount', 0.01, 100000000000));
    const fee = round2(boundedNumber(row.fee, label + '.fee', 0, 100000000000, 0));
    const netAmount = round2(boundedNumber(row.net_amount, label + '.net_amount', 0, 100000000000, amount));
    const source = String(row.source || 'PLAY').trim().toUpperCase();
    if (['PLAY', 'SAVINGS'].indexOf(source) === -1) importFail(label + '.source must be PLAY or SAVINGS.');
    const status = String(row.status || 'PENDING').trim().toUpperCase();
    if (WITHDRAWAL_STATUSES.indexOf(status) === -1) importFail(label + '.status is not a valid withdrawal status.');
    const reviewerRef = row.reviewer_ref === undefined || row.reviewer_ref === null || String(row.reviewer_ref).trim() === ''
      ? null : normalizeRef(row.reviewer_ref, label + '.reviewer_ref');
    if (reviewerRef !== null && !userByRef[reviewerRef]) importFail(label + '.reviewer_ref does not match an imported user.');
    let reviewedAt = null;
    if (row.reviewed_at !== undefined && row.reviewed_at !== null && String(row.reviewed_at).trim() !== '') {
      reviewedAt = isoOrNull(row.reviewed_at);
      if (!reviewedAt) importFail(label + '.reviewed_at is not a valid date.');
    }
    let paidAt = null;
    if (row.paid_at !== undefined && row.paid_at !== null && String(row.paid_at).trim() !== '') {
      paidAt = isoOrNull(row.paid_at);
      if (!paidAt) importFail(label + '.paid_at is not a valid date.');
    }
    const createdAt = isoOrNow(row.created_at);
    if (!createdAt) importFail(label + '.created_at is not a valid date.');
    withdrawals.push({
      student_ref: studentRef, amount: amount, fee: fee, net_amount: netAmount, source: source,
      reason: cleanStr(row.reason, 300), student_name: row.student_name ? cleanStr(row.student_name, 100) : null,
      teacher_phone: row.teacher_phone ? cleanStr(row.teacher_phone, 30) : null,
      status: status, payout_phone: row.payout_phone ? cleanStr(row.payout_phone, 30) : null,
      payout_reference: row.payout_reference ? cleanStr(row.payout_reference, 120) : null,
      payout_mode: row.payout_mode ? cleanStr(row.payout_mode, 20) : null,
      reviewed_at: reviewedAt, reviewer_ref: reviewerRef,
      reviewer_note: row.reviewer_note ? cleanStr(row.reviewer_note, 300) : null,
      paid_at: paidAt, created_at: createdAt
    });
  });

  return {
    school: { name: rawSchool.name.trim(), code: sourceCode, owner_ref: sourceOwnerRef, approved: sourceApproved, created_at: schoolCreatedAt },
    users: users, wallets: wallets, subjects: subjects, quizzes: quizzes, questions: questions,
    attempts: attempts, transactions: transactions, withdrawals: withdrawals
  };
}

async function nextAvailableSchoolCode(schools) {
  let max = 0;
  const taken = dict();
  schools.forEach(function (s) {
    const code = String(s.code || '').toUpperCase();
    taken[code] = true;
    const m = code.match(/^SCH-(\d+)$/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  let next = max + 1;
  let candidate = 'SCH-' + String(next).padStart(3, '0');
  while (taken[candidate]) {
    next += 1;
    candidate = 'SCH-' + String(next).padStart(3, '0');
  }
  return candidate;
}

/* ------------------------------------------------------------------ */
/* POST /api/admin/data/schools/import  { data: <backup object> }      */
/* ------------------------------------------------------------------ */

router.post('/schools/import', writeLimiter, async function (req, res, next) {
  try {
    const body = req.body || {};
    let rawBundle = body.data !== undefined ? body.data : body;
    if (typeof rawBundle === 'string') {
      try { rawBundle = JSON.parse(rawBundle); }
      catch (err) { throw httpError('Backup file must be valid JSON.', 400); }
    }
    const bundle = validateBackupBundle(rawBundle);

    const outcome = await withLock('admin-school-data-import', async function () {
      const schools = await listSchools();
      const existingCodes = dict();
      const existingNames = dict();
      schools.forEach(function (s) {
        existingCodes[String(s.code || '').toUpperCase()] = true;
        existingNames[String(s.name || '').trim().toLowerCase()] = true;
      });

      let code = bundle.school.code;
      if (!code || existingCodes[String(code).toUpperCase()]) code = await nextAvailableSchoolCode(schools);
      code = code.toUpperCase();

      let finalName = bundle.school.name;
      if (existingNames[finalName.toLowerCase()]) {
        let n = 1;
        let candidate = finalName + ' (Imported)';
        while (existingNames[candidate.toLowerCase()]) {
          n += 1;
          candidate = finalName + ' (Imported ' + n + ')';
        }
        finalName = candidate;
      }

      const school = await createSchool({
        name: finalName,
        code: code,
        owner_user_id: null,
        approved: bundle.school.approved === true,
        created_at: bundle.school.created_at
      });
      code = school.code;

      const newIdByRef = dict();
      const credentials = [];
      for (let i = 0; i < bundle.users.length; i += 1) {
        const u = bundle.users[i];
        const temporaryPassword = generateTemporaryPassword();
        let created;
        try {
          created = await createUser({
            username: u.username,
            email: u.email,
            role: u.role,
            password: temporaryPassword,
            phone_number: u.phone_number,
            phone_verified: u.phone_verified === true,
            school_name: finalName,
            school_code: code,
            class_name: u.class_name,
            parent_id: null,
            approved: u.approved,
            created_at: u.created_at
          });
        } catch (err) {
          throw httpError('Could not import user "' + u.username + '": ' + (err && err.status ? err.message : 'database rejected the row.'), 400);
        }
        newIdByRef[u.ref] = created.id;
        credentials.push({
          ref: u.ref,
          id: created.id,
          username: created.username,
          email: created.email,
          role: String(created.role || '').toUpperCase(),
          school_code: code,
          temporaryPassword: temporaryPassword
        });
      }

      const walletIdByRef = dict();
      for (let i = 0; i < bundle.users.length; i += 1) {
        const u = bundle.users[i];
        const sourceWallet = bundle.wallets.find(function (w) { return w.user_ref === u.ref; });
        const wallet = await createWallet(
          newIdByRef[u.ref],
          sourceWallet ? sourceWallet.play_balance : 0,
          sourceWallet ? sourceWallet.savings_balance : 0
        );
        walletIdByRef[u.ref] = wallet.id;
      }

      let linkedParents = 0;
      for (let i = 0; i < bundle.users.length; i += 1) {
        const u = bundle.users[i];
        if (!u.parent_ref) continue;
        const updated = await updateUser(newIdByRef[u.ref], {
          parent_id: newIdByRef[u.parent_ref],
          school_code: code
        });
        if (!updated) throw httpError('Could not link an imported student to their parent.', 400);
        linkedParents += 1;
      }

      if (bundle.school.owner_ref) {
        await updateSchool(code, { owner_user_id: newIdByRef[bundle.school.owner_ref] });
      }

      const subjectIdByRef = dict();
      for (let i = 0; i < bundle.subjects.length; i += 1) {
        const s = bundle.subjects[i];
        const created = await createSubject({
          name: s.name,
          teacher_id: s.teacher_ref ? newIdByRef[s.teacher_ref] : null,
          school_code: code,
          time_limit_seconds: s.time_limit_seconds,
          created_at: s.created_at
        });
        subjectIdByRef[s.ref] = created.id;
      }

      const quizIdByRef = dict();
      for (let i = 0; i < bundle.quizzes.length; i += 1) {
        const q = bundle.quizzes[i];
        const created = await createQuiz({
          title: q.title,
          subject_id: q.subject_ref ? subjectIdByRef[q.subject_ref] : null,
          teacher_id: q.teacher_ref ? newIdByRef[q.teacher_ref] : null,
          duration_minutes: q.duration_minutes,
          default_time_limit_seconds: q.default_time_limit_seconds,
          target_classes: q.target_classes,
          school_code: code,
          expires_at: q.expires_at,
          created_at: q.created_at
        });
        quizIdByRef[q.ref] = created.id;
      }

      let questionsCreated = 0;
      for (let i = 0; i < bundle.quizzes.length; i += 1) {
        const quizRef = bundle.quizzes[i].ref;
        const rows = bundle.questions
          .map(function (q, idx) { return { q: q, idx: idx }; })
          .filter(function (item) { return item.q.quiz_ref === quizRef; })
          .sort(function (a, b) {
            if (a.q.order_index !== b.q.order_index) return a.q.order_index - b.q.order_index;
            return a.idx - b.idx;
          })
          .map(function (item) { return item.q; });
        if (!rows.length) continue;
        const created = await createQuestions(quizIdByRef[quizRef], rows);
        const count = Array.isArray(created) ? created.length : rows.length;
        questionsCreated += count;
      }

      let attemptsCreated = 0;
      for (let i = 0; i < bundle.attempts.length; i += 1) {
        const a = bundle.attempts[i];
        const created = await createAttempt({
          student_id: newIdByRef[a.student_ref],
          quiz_id: quizIdByRef[a.quiz_ref],
          stake_amount: a.stake_amount,
          score_percentage: a.score_percentage,
          status: a.status,
          reference_id: a.reference_id,
          timestamp: a.timestamp,
          started_at: a.started_at,
          class_name: a.class_name,
          total_questions: a.total_questions
        });
        const patch = {};
        if (a.status === 'GRADED' || a.correct_answers !== null) {
          if (a.correct_answers !== null) patch.correct_answers = a.correct_answers;
          if (a.payout !== null) patch.payout = a.payout;
          if (a.dev_fee !== null) patch.dev_fee = a.dev_fee;
          if (a.multiplier !== null) patch.multiplier = a.multiplier;
          if (a.savings_redirected !== null) patch.savings_redirected = a.savings_redirected;
          if (a.new_play_balance !== null) patch.new_play_balance = a.new_play_balance;
          if (a.new_savings_balance !== null) patch.new_savings_balance = a.new_savings_balance;
          if (a.answers !== null) patch.answers = a.answers;
          if (a.question_times !== null) patch.question_times = a.question_times;
          if (a.graded_at !== null) patch.graded_at = a.graded_at;
        }
        if (Object.keys(patch).length) await updateAttempt(created.id, patch);
        attemptsCreated += 1;
      }

      let transactionsCreated = 0;
      for (let i = 0; i < bundle.transactions.length; i += 1) {
        const t = bundle.transactions[i];
        const walletId = walletIdByRef[t.user_ref];
        if (walletId === undefined) throw httpError('Could not resolve an imported wallet for transaction history.', 400);
        await createTransaction({
          wallet_id: walletId,
          trans_type: t.trans_type,
          amount: t.amount,
          balance_after: t.balance_after,
          description: t.description,
          reference_text: t.reference_text,
          timestamp: t.timestamp
        });
        transactionsCreated += 1;
      }

      let withdrawalsCreated = 0;
      for (let i = 0; i < bundle.withdrawals.length; i += 1) {
        const r = bundle.withdrawals[i];
        await createWithdrawalRequest({
          student_id: newIdByRef[r.student_ref],
          amount: r.amount,
          fee: r.fee,
          net_amount: r.net_amount,
          source: r.source,
          reason: r.reason,
          student_name: r.student_name,
          teacher_phone: r.teacher_phone,
          status: r.status,
          school_code: code,
          payout_phone: r.payout_phone,
          payout_reference: r.payout_reference,
          payout_mode: r.payout_mode,
          reviewed_at: r.reviewed_at,
          reviewer_id: r.reviewer_ref ? newIdByRef[r.reviewer_ref] : null,
          reviewer_note: r.reviewer_note,
          paid_at: r.paid_at,
          created_at: r.created_at
        });
        withdrawalsCreated += 1;
      }

      const finalSchool = (await getSchoolByCode(code)) || school;
      return {
        school: {
          id: finalSchool.id,
          name: finalSchool.name,
          code: finalSchool.code,
          approved: finalSchool.approved === true,
          owner_user_id: finalSchool.owner_user_id === undefined ? null : finalSchool.owner_user_id,
          created_at: finalSchool.created_at || null
        },
        summary: {
          users: credentials.length,
          linkedParents: linkedParents,
          wallets: Object.keys(walletIdByRef).length,
          subjects: Object.keys(subjectIdByRef).length,
          quizzes: Object.keys(quizIdByRef).length,
          questions: questionsCreated,
          attempts: attemptsCreated,
          transactions: transactionsCreated,
          withdrawal_requests: withdrawalsCreated
        },
        credentials: credentials
      };
    });

    const summary = outcome.summary;
    return res.status(201).json({
      message: 'School backup imported as new school ' + outcome.school.code + ' (' + outcome.school.name + '): ' +
        summary.users + ' user(s), ' + summary.quizzes + ' quiz(zes), ' + summary.attempts + ' attempt(s).',
      school: outcome.school,
      summary: summary,
      credentials: outcome.credentials
    });
  } catch (err) {
    return next(err);
  }
});

/* Keep helpers testable without network calls. */
router._parseCsvText = parseCsvText;
router._toCsv = toCsv;

module.exports = router;
