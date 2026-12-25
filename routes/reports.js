'use strict';

const express = require('express');
const {
  sameValue,
  round2,
  toNumber,
  getSchoolByCode,
  getUserById,
  listUsers,
  listSubjects,
  listQuizzes,
  getQuizById,
  getSubjectById,
  listAllAttempts,
  listAttemptsByStudent,
  getWalletByUserId,
  listTransactionsByWalletId,
  listAllPayments,
  listManualDeposits,
  listWalletRevocations
} = require('../supabase');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function roleOf(caller) {
  return String((caller && caller.role) || '').toUpperCase();
}

/* School-level reports: super admin, same-school staff, and same-school
 * parents (school / class / stream performance and ranked students). */
function canViewSchoolReport(caller, schoolCode) {
  if (!caller) return false;
  const role = roleOf(caller);
  if (role === 'ADMIN') return true;
  if (role === 'SCHOOL_ADMIN' || role === 'TEACHER' || role === 'FINANCE_ADMIN' || role === 'PARENT') {
    return Boolean(caller.school_code && schoolCode && sameValue(caller.school_code, schoolCode));
  }
  return false;
}

/* Student-level reports / statements / downloads:
 * parents only for their linked children; teachers, school admins and
 * finance admins only within their school; super admin for anyone. */
function canViewStudentReport(caller, student) {
  if (!caller || !student) return false;
  const role = roleOf(caller);
  if (role === 'ADMIN') return true;
  if (role === 'PARENT') {
    return String(student.role || '').toUpperCase() === 'STUDENT' && sameValue(student.parent_id, caller.id);
  }
  if (role === 'TEACHER' || role === 'SCHOOL_ADMIN' || role === 'FINANCE_ADMIN') {
    return Boolean(caller.school_code && student.school_code && sameValue(caller.school_code, student.school_code));
  }
  return false;
}

function deny(res, message) {
  return res.status(403).json({ message: message || 'You do not have permission to view these reports.' });
}

function classKeyOf(student) {
  return String((student && student.class_name) || '').trim() || 'Unassigned';
}

async function buildRankings(schoolCode) {
  const school = await getSchoolByCode(schoolCode);
  if (!school) return null;
  const users = await listUsers({ schoolCode: school.code });
  const students = users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
  const attempts = await listAllAttempts();
  const studentIds = students.map(function (s) { return String(s.id); });
  const schoolAttempts = attempts.filter(function (a) { return studentIds.indexOf(String(a.student_id)) !== -1; });

  const rankings = [];
  for (let i = 0; i < students.length; i += 1) {
    const student = students[i];
    const own = schoolAttempts.filter(function (a) { return sameValue(a.student_id, student.id); });
    const graded = own.filter(function (a) { return String(a.status || '').toUpperCase() === 'GRADED'; });
    const avg = graded.length
      ? round2(graded.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / graded.length)
      : 0;
    const wallet = await getWalletByUserId(student.id);
    rankings.push({
      student_id: student.id,
      id: student.id,
      name: student.username,
      username: student.username,
      class_name: student.class_name || null,
      school_code: school.code,
      school_name: school.name,
      avatar_url: student.avatar_url || null,
      attempts: own.length,
      gradedAttempts: graded.length,
      avgScore: avg,
      avg_score: avg,
      bestScore: graded.length ? Math.max.apply(null, graded.map(function (a) { return toNumber(a.score_percentage); })) : 0,
      totalStaked: round2(own.reduce(function (sum, a) { return sum + toNumber(a.stake_amount); }, 0)),
      totalPayout: round2(graded.reduce(function (sum, a) { return sum + toNumber(a.payout); }, 0)),
      play_balance: round2(wallet && wallet.play_balance),
      savings_balance: round2(wallet && wallet.savings_balance),
      rank: 0
    });
  }

  rankings.sort(compareRanking);
  rankings.forEach(function (r, index) { r.rank = index + 1; });
  return { school: school, users: users, rankings: rankings, attempts: schoolAttempts };
}

function compareRanking(a, b) {
  if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
  if (b.totalPayout !== a.totalPayout) return b.totalPayout - a.totalPayout;
  if (b.attempts !== a.attempts) return b.attempts - a.attempts;
  return String(a.name).localeCompare(String(b.name));
}

async function buildSubjectPerformance(schoolCode, graded, classFilter) {
  const subjects = await listSubjects(schoolCode);
  const quizzes = await listQuizzes(schoolCode);
  const out = [];
  for (let i = 0; i < subjects.length; i += 1) {
    const subject = subjects[i];
    const subjectQuizzes = quizzes.filter(function (q) { return sameValue(q.subject_id, subject.id); });
    const subjectQuizIds = subjectQuizzes.map(function (q) { return String(q.id); });
    const subjectAttempts = graded.filter(function (a) {
      if (subjectQuizIds.indexOf(String(a.quiz_id)) === -1) return false;
      if (classFilter && !classFilter(a)) return false;
      return true;
    });
    out.push({
      subject_id: subject.id,
      subject_name: subject.name,
      quizzes: subjectQuizzes.length,
      attempts: subjectAttempts.length,
      avgScore: subjectAttempts.length
        ? round2(subjectAttempts.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / subjectAttempts.length)
        : 0
    });
  }
  return out;
}

/* School / class / stream performance: every class (stream) gets its own
 * subject performance table and ranked students list. */
async function buildClassPerformance(schoolCode, users, subjects, quizzes, graded, rankings) {
  const students = users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
  const classes = {};
  students.forEach(function (student) {
    const name = classKeyOf(student);
    const key = name.toLowerCase();
    if (!classes[key]) classes[key] = { class_name: name, students: [], rankingIds: [] };
    classes[key].students.push(student);
  });

  const attemptClassCache = {};
  async function attemptClass(attempt) {
    const key = String(attempt.id);
    if (attemptClassCache[key] !== undefined) return attemptClassCache[key];
    if (attempt.class_name) {
      attemptClassCache[key] = classKeyOf({ class_name: attempt.class_name });
      return attemptClassCache[key];
    }
    const student = students.find(function (s) { return sameValue(s.id, attempt.student_id); });
    const label = classKeyOf(student);
    attemptClassCache[key] = label;
    return label;
  }

  const keys = Object.keys(classes);
  const result = [];
  for (let i = 0; i < keys.length; i += 1) {
    const entry = classes[keys[i]];
    const classLabelKey = entry.class_name.toLowerCase();
    const classAttempts = [];
    for (let j = 0; j < graded.length; j += 1) {
      const label = await attemptClass(graded[j]);
      if (String(label).toLowerCase() === classLabelKey) classAttempts.push(graded[j]);
    }
    const classSubjectPerformance = [];
    for (let s = 0; s < subjects.length; s += 1) {
      const subject = subjects[s];
      const subjectQuizzes = quizzes.filter(function (q) { return sameValue(q.subject_id, subject.id); });
      const subjectQuizIds = subjectQuizzes.map(function (q) { return String(q.id); });
      const subjectAttempts = classAttempts.filter(function (a) {
        return subjectQuizIds.indexOf(String(a.quiz_id)) !== -1;
      });
      classSubjectPerformance.push({
        subject_id: subject.id,
        subject_name: subject.name,
        quizzes: subjectQuizzes.length,
        attempts: subjectAttempts.length,
        avgScore: subjectAttempts.length
          ? round2(subjectAttempts.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / subjectAttempts.length)
          : 0
      });
    }

    const classStudents = entry.students.map(function (s) { return String(s.id); });
    const classRankings = rankings
      .filter(function (r) { return classStudents.indexOf(String(r.student_id)) !== -1; })
      .sort(compareRanking)
      .map(function (r, index) { return Object.assign({}, r, { class_rank: index + 1 }); });
    const classGradedAttempts = classAttempts.length;
    const classAvg = classGradedAttempts
      ? round2(classAttempts.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / classGradedAttempts)
      : 0;
    result.push({
      class_name: entry.class_name,
      stream: entry.class_name,
      students: entry.students.length,
      attempts: classRankings.reduce(function (sum, r) { return sum + Number(r.attempts || 0); }, 0),
      gradedAttempts: classGradedAttempts,
      avgScore: classAvg,
      totalStaked: round2(classRankings.reduce(function (sum, r) { return sum + toNumber(r.totalStaked); }, 0)),
      totalPayout: round2(classRankings.reduce(function (sum, r) { return sum + toNumber(r.totalPayout); }, 0)),
      subjectPerformance: classSubjectPerformance,
      rankings: classRankings
    });
  }
  result.sort(function (a, b) { return String(a.class_name).localeCompare(String(b.class_name)); });
  return result;
}

/* ------------------------------------------------------------------ */
/* CSV helpers                                                         */
/* ------------------------------------------------------------------ */

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function csvLine(cells) {
  return cells.map(csvCell).join(',');
}

function sendCsv(res, filename, rows) {
  const safeName = String(filename || 'report.csv').replace(/[^A-Za-z0-9._-]/g, '_');
  const body = '\uFEFF' + rows.map(csvLine).join('\r\n') + '\r\n';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + safeName + '"');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(body);
}

function isoDate(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(value);
}

async function studentQuizRows(student) {
  const attempts = await listAttemptsByStudent(student.id);
  const quizCache = {};
  const rows = [];
  for (let i = 0; i < attempts.length; i += 1) {
    const a = attempts[i];
    const key = String(a.quiz_id);
    if (!quizCache[key]) {
      const quiz = await getQuizById(a.quiz_id);
      const subject = quiz ? await getSubjectById(quiz.subject_id) : null;
      quizCache[key] = {
        quiz_title: (quiz && quiz.title) || ('Quiz #' + a.quiz_id),
        subject_name: (subject && subject.name) || ''
      };
    }
    rows.push({
      attempt_id: a.id,
      date: isoDate(a.graded_at || a.timestamp || a.started_at),
      quiz_title: quizCache[key].quiz_title,
      subject_name: quizCache[key].subject_name,
      class_name: a.class_name || student.class_name || '',
      score: round2(toNumber(a.score_percentage)),
      correct_answers: a.correct_answers === null || a.correct_answers === undefined ? '' : Number(a.correct_answers),
      total_questions: Number(a.total_questions || 0),
      status: String(a.status || '').toUpperCase(),
      stake_amount: round2(toNumber(a.stake_amount)),
      payout: round2(toNumber(a.payout)),
      dev_fee: round2(toNumber(a.dev_fee)),
      savings_redirected: round2(toNumber(a.savings_redirected))
    });
  }
  return rows;
}

function transactionDirection(type) {
  const t = String(type || '').toUpperCase();
  if (['STAKE', 'WITHDRAWAL', 'REVOCATION'].indexOf(t) !== -1) return 'DEBIT';
  return 'CREDIT';
}

/* Full financial statement for one student: wallet ledger transactions plus
 * pending/failed NardoPay attempts (successful payments already appear as
 * DEPOSIT ledger entries), manual deposits and revocations. */
async function buildFinancialStatement(student) {
  const wallet = (await getWalletByUserId(student.id)) || null;
  const transactions = wallet ? await listTransactionsByWalletId(wallet.id) : [];
  const allPayments = await listAllPayments();
  const payments = allPayments.filter(function (p) { return sameValue(p.target_user_id, student.id); });
  const manualDeposits = await listManualDeposits({ targetUserId: student.id });
  const revocations = await listWalletRevocations({ studentId: student.id });

  const rows = [];
  const txRefs = {};
  transactions.forEach(function (t) {
    if (t.reference_text) txRefs[String(t.reference_text)] = true;
    rows.push({
      date: isoDate(t.timestamp),
      record_type: String(t.trans_type || '').toUpperCase(),
      reference: t.reference_text || ('TX-' + t.id),
      description: t.description || '',
      direction: transactionDirection(t.trans_type),
      amount: round2(toNumber(t.amount)),
      balance_after: round2(toNumber(t.balance_after)),
      status: 'POSTED',
      phone: student.phone_number || '',
      recorded_by: ''
    });
  });
  payments.forEach(function (p) {
    const status = String(p.status || 'PENDING').toUpperCase();
    if (status === 'SUCCESSFUL' && p.credited === true) return; // already in ledger as DEPOSIT
    if (txRefs[String(p.reference_id)]) return;
    rows.push({
      date: isoDate(p.created_at),
      record_type: 'NARDOPAY_' + status,
      reference: p.reference_id || '',
      description: 'NardoPay deposit (' + status.toLowerCase() + ')',
      direction: 'CREDIT',
      amount: round2(toNumber(p.amount)),
      balance_after: '',
      status: status,
      phone: p.phone || student.phone_number || '',
      recorded_by: ''
    });
  });
  manualDeposits.forEach(function (m) {
    if (txRefs[String(m.reference_id)]) return; // already in ledger as DEPOSIT
    rows.push({
      date: isoDate(m.created_at),
      record_type: 'MANUAL_DEPOSIT',
      reference: m.reference_id || '',
      description: 'Manual deposit by finance admin' + (m.note ? ': ' + m.note : ''),
      direction: 'CREDIT',
      amount: round2(toNumber(m.amount)),
      balance_after: '',
      status: 'COMPLETED',
      phone: m.phone_number || student.phone_number || '',
      recorded_by: m.added_by ? ('User #' + m.added_by) : ''
    });
  });
  rows.sort(function (a, b) { return new Date(a.date || 0).getTime() - new Date(b.date || 0).getTime(); });

  let totalCredits = 0;
  let totalDebits = 0;
  rows.forEach(function (r) {
    if (r.status !== 'POSTED') return;
    if (r.direction === 'DEBIT') totalDebits = round2(totalDebits + Number(r.amount || 0));
    else totalCredits = round2(totalCredits + Number(r.amount || 0));
  });

  return {
    student: student,
    wallet: wallet || { play_balance: 0, savings_balance: 0 },
    transactions: transactions,
    payments: payments,
    manualDeposits: manualDeposits,
    revocations: revocations,
    rows: rows,
    totals: {
      totalCredits: totalCredits,
      totalDebits: totalDebits,
      closingPlayBalance: round2(toNumber(wallet && wallet.play_balance)),
      closingSavingsBalance: round2(toNumber(wallet && wallet.savings_balance))
    }
  };
}

function statementCsvRows(statement) {
  const student = statement.student;
  const rows = [[
    'Financial Statement - ' + student.username + ' (' + (student.school_code || '') + ')',
    'Phone: ' + (student.phone_number || 'n/a'),
    'Generated: ' + new Date().toISOString()
  ], []];
  rows.push(['Date', 'Record Type', 'Reference', 'Description', 'Direction', 'Amount (UGX)',
    'Balance After (UGX)', 'Status', 'Phone', 'Recorded By']);
  statement.rows.forEach(function (r) {
    rows.push([r.date, r.record_type, r.reference, r.description, r.direction, r.amount,
      r.balance_after, r.status, r.phone, r.recorded_by]);
  });
  rows.push([]);
  rows.push(['Total Credits (posted)', statement.totals.totalCredits]);
  rows.push(['Total Debits (posted)', statement.totals.totalDebits]);
  rows.push(['Closing Play Balance', statement.totals.closingPlayBalance]);
  rows.push(['Closing Savings Balance', statement.totals.closingSavingsBalance]);
  return rows;
}

/* ------------------------------------------------------------------ */
/* GET /api/reports/student/rankings/:schoolCode                       */
/* (ADMIN / same-school staff / same-school parents)                   */
/* ------------------------------------------------------------------ */
router.get('/student/rankings/:schoolCode', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    if (!canViewSchoolReport(req.user, code)) return deny(res);
    const report = await buildRankings(code);
    if (!report) return res.status(404).json({ message: 'School not found.' });
    if (req.query.className) {
      const wanted = String(req.query.className).trim().toLowerCase();
      return res.json(report.rankings.filter(function (r) {
        return String(r.class_name || 'Unassigned').trim().toLowerCase() === wanted;
      }));
    }
    return res.json(report.rankings);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/reports/student/:studentId/quiz-report.csv (download)      */
/* Roles: PARENT (linked child), TEACHER, SCHOOL_ADMIN, FINANCE_ADMIN, */
/* ADMIN.                                                              */
/* ------------------------------------------------------------------ */
router.get('/student/:studentId/quiz-report.csv', requireAuth, async function (req, res, next) {
  try {
    const student = await getUserById(req.params.studentId);
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (String(student.role || '').toUpperCase() !== 'STUDENT') {
      return res.status(400).json({ message: 'Quiz reports are only available for student accounts.' });
    }
    if (!canViewStudentReport(req.user, student)) return deny(res, 'You can only download quiz reports for students you are allowed to view.');
    const quizRows = await studentQuizRows(student);
    const rows = [[
      'Quiz Report - ' + student.username + ' (' + (student.school_code || '') + ')',
      'Class: ' + (student.class_name || 'n/a'),
      'Generated: ' + new Date().toISOString()
    ], []];
    rows.push(['Attempt ID', 'Date', 'Quiz', 'Subject', 'Class', 'Score (%)', 'Correct Answers',
      'Total Questions', 'Status', 'Stake (UGX)', 'Payout (UGX)', 'Dev Fee (UGX)', 'Savings Redirected (UGX)']);
    quizRows.forEach(function (r) {
      rows.push([r.attempt_id, r.date, r.quiz_title, r.subject_name, r.class_name, r.score,
        r.correct_answers, r.total_questions, r.status, r.stake_amount, r.payout, r.dev_fee, r.savings_redirected]);
    });
    const graded = quizRows.filter(function (r) { return r.status === 'GRADED'; });
    const avg = graded.length
      ? round2(graded.reduce(function (sum, r) { return sum + Number(r.score || 0); }, 0) / graded.length)
      : 0;
    rows.push([]);
    rows.push(['Attempts', quizRows.length]);
    rows.push(['Graded Attempts', graded.length]);
    rows.push(['Average Score (%)', avg]);
    rows.push(['Total Staked (UGX)', round2(quizRows.reduce(function (sum, r) { return sum + Number(r.stake_amount || 0); }, 0))]);
    rows.push(['Total Payout (UGX)', round2(graded.reduce(function (sum, r) { return sum + Number(r.payout || 0); }, 0))]);
    return sendCsv(res, 'quiz-report-' + student.id + '.csv', rows);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/reports/student/:studentId/financial-statement.csv         */
/* Roles: PARENT (linked child), TEACHER, SCHOOL_ADMIN, FINANCE_ADMIN, */
/* ADMIN.                                                              */
/* ------------------------------------------------------------------ */
router.get('/student/:studentId/financial-statement.csv', requireAuth, async function (req, res, next) {
  try {
    const student = await getUserById(req.params.studentId);
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (String(student.role || '').toUpperCase() !== 'STUDENT') {
      return res.status(400).json({ message: 'Financial statements are only available for student accounts.' });
    }
    if (!canViewStudentReport(req.user, student)) return deny(res, 'You can only download financial statements for students you are allowed to view.');
    const statement = await buildFinancialStatement(student);
    return sendCsv(res, 'financial-statement-' + student.id + '.csv', statementCsvRows(statement));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/reports/school/:schoolCode/quiz-report.csv                 */
/* Roles: SCHOOL_ADMIN, TEACHER, FINANCE_ADMIN (same school), ADMIN.   */
/* ------------------------------------------------------------------ */
router.get('/school/:schoolCode/quiz-report.csv', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    const callerRole = roleOf(req.user);
    if (callerRole === 'PARENT' || callerRole === 'STUDENT' || !canViewSchoolReport(req.user, code)) {
      return deny(res, 'You do not have permission to download school quiz reports.');
    }
    const report = await buildRankings(code);
    if (!report) return res.status(404).json({ message: 'School not found.' });
    const students = report.users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
    const rows = [['School Quiz Report - ' + report.school.name + ' (' + report.school.code + ')', 'Generated: ' + new Date().toISOString()], []];
    rows.push(['Student', 'Student Phone', 'Class', 'Attempt ID', 'Date', 'Quiz', 'Subject',
      'Score (%)', 'Correct Answers', 'Total Questions', 'Status', 'Stake (UGX)', 'Payout (UGX)', 'Dev Fee (UGX)']);
    for (let i = 0; i < students.length; i += 1) {
      const quizRows = await studentQuizRows(students[i]);
      quizRows.forEach(function (r) {
        rows.push([students[i].username, students[i].phone_number || '', r.class_name, r.attempt_id,
          r.date, r.quiz_title, r.subject_name, r.score, r.correct_answers, r.total_questions,
          r.status, r.stake_amount, r.payout, r.dev_fee]);
      });
    }
    return sendCsv(res, 'school-quiz-report-' + report.school.code + '.csv', rows);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/reports/school/:schoolCode/financial-statement.csv         */
/* Roles: SCHOOL_ADMIN, FINANCE_ADMIN (same school), ADMIN.            */
/* ------------------------------------------------------------------ */
router.get('/school/:schoolCode/financial-statement.csv', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    const callerRole = roleOf(req.user);
    const allowed = callerRole === 'ADMIN' ||
      ((callerRole === 'SCHOOL_ADMIN' || callerRole === 'FINANCE_ADMIN') && canViewSchoolReport(req.user, code));
    if (!allowed) return deny(res, 'You do not have permission to download this school financial statement.');
    const school = await getSchoolByCode(code);
    if (!school) return res.status(404).json({ message: 'School not found.' });
    const users = await listUsers({ schoolCode: school.code });
    const students = users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
    const rows = [['School Financial Statement - ' + school.name + ' (' + school.code + ')', 'Generated: ' + new Date().toISOString()], []];
    rows.push(['Student', 'Student Phone', 'Class', 'Date', 'Record Type', 'Reference', 'Description',
      'Direction', 'Amount (UGX)', 'Balance After (UGX)', 'Status', 'Recorded By']);
    for (let i = 0; i < students.length; i += 1) {
      const statement = await buildFinancialStatement(students[i]);
      statement.rows.forEach(function (r) {
        rows.push([students[i].username, students[i].phone_number || '', students[i].class_name || '',
          r.date, r.record_type, r.reference, r.description, r.direction, r.amount,
          r.balance_after, r.status, r.recorded_by]);
      });
    }
    return sendCsv(res, 'school-financial-statement-' + school.code + '.csv', rows);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/reports/:schoolCode (ADMIN / same-school staff & parents)  */
/* Includes school totals, subject performance, rankings and class /   */
/* stream performance (per class: subjects + ranked students).         */
/* ------------------------------------------------------------------ */
router.get('/:schoolCode', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    if (!canViewSchoolReport(req.user, code)) return deny(res);
    const report = await buildRankings(code);
    if (!report) return res.status(404).json({ message: 'School not found.' });
    const school = report.school;
    const users = report.users;
    const subjects = await listSubjects(school.code);
    const quizzes = await listQuizzes(school.code);
    const students = users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });

    const graded = report.attempts.filter(function (a) { return String(a.status || '').toUpperCase() === 'GRADED'; });
    const totalStaked = round2(report.attempts.reduce(function (sum, a) { return sum + toNumber(a.stake_amount); }, 0));
    const totalPayouts = round2(graded.reduce(function (sum, a) { return sum + toNumber(a.payout); }, 0));
    const totalDevFees = round2(graded.reduce(function (sum, a) { return sum + toNumber(a.dev_fee); }, 0));
    const avgScore = graded.length
      ? round2(graded.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / graded.length)
      : 0;

    let totalSavings = 0;
    for (let i = 0; i < users.length; i += 1) {
      const w = await getWalletByUserId(users[i].id);
      if (w) totalSavings = round2(totalSavings + toNumber(w.savings_balance));
    }

    const subjectPerformance = await buildSubjectPerformance(school.code, graded, null);
    const classPerformance = await buildClassPerformance(school.code, users, subjects, quizzes, graded, report.rankings);
    const classNames = classPerformance.map(function (c) { return c.class_name; });

    const recentAttempts = [];
    for (let i = 0; i < Math.min(10, report.attempts.length); i += 1) {
      const a = report.attempts[i];
      const quiz = await getQuizById(a.quiz_id);
      const student = users.find(function (u) { return sameValue(u.id, a.student_id); });
      recentAttempts.push(Object.assign({}, a, {
        quiz_title: (quiz && quiz.title) || ('Quiz #' + a.quiz_id),
        student_name: (student && student.username) || ('Student #' + a.student_id),
        student_avatar_url: (student && student.avatar_url) || null
      }));
    }

    const countRole = function (role) {
      return users.filter(function (u) { return String(u.role || '').toUpperCase() === role; }).length;
    };

    return res.json({
      school: {
        id: school.id, name: school.name, code: school.code,
        approved: school.approved === true, owner_user_id: school.owner_user_id
      },
      totals: {
        students: students.length,
        teachers: countRole('TEACHER'),
        parents: countRole('PARENT'),
        schoolAdmins: countRole('SCHOOL_ADMIN'),
        financeAdmins: countRole('FINANCE_ADMIN'),
        quizzes: quizzes.length,
        subjects: subjects.length,
        attempts: report.attempts.length,
        gradedAttempts: graded.length,
        totalStaked: totalStaked,
        totalPayouts: totalPayouts,
        totalDevFees: totalDevFees,
        totalSavings: totalSavings,
        avgScore: avgScore,
        classes: classNames.length
      },
      topStudents: report.rankings.slice(0, 5),
      rankings: report.rankings,
      subjectPerformance: subjectPerformance,
      classPerformance: classPerformance,
      classes: classPerformance,
      classNames: classNames,
      recentAttempts: recentAttempts
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
