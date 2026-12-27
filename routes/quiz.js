'use strict';

const express = require('express');
const {
  sameValue,
  round2,
  withLock,
  listSubjects,
  getSubjectById,
  createSubject,
  listQuizzes,
  getQuizById,
  createQuiz,
  getQuestionsByQuizId,
  createQuestions,
  getUserById,
  getSchoolByCode,
  getWalletByUserId,
  ensureWalletForUser,
  updateWallet,
  findExistingAttempt,
  createAttempt,
  getAttemptById,
  listAttemptsByStudent,
  listAttemptsByQuiz,
  updateAttempt,
  createTransaction
} = require('../supabase');
const { gradeQuizAndPayout } = require('../quizEngine');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validateSubject, validateQuiz } = require('../middleware/validation');

const router = express.Router();

function httpError(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function effectiveTime(question, quiz) {
  const qTime = Number(question && question.time_limit_seconds);
  if (Number.isFinite(qTime) && qTime > 0) return Math.round(qTime);
  const qzTime = Number(quiz && quiz.default_time_limit_seconds);
  if (Number.isFinite(qzTime) && qzTime > 0) return Math.round(qzTime);
  return 30;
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

function normalizeTargetClasses(value) {
  const names = normalizeClassNames(value);
  const seen = {};
  const out = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    if (name.toUpperCase() === 'ALL') return [];
    const key = name.toLowerCase();
    if (!seen[key]) { seen[key] = true; out.push(name); }
  }
  return out;
}

function quizTargetClasses(quiz) {
  return normalizeTargetClasses(quiz && (quiz.target_classes !== undefined ? quiz.target_classes : quiz.class_names));
}

function quizTargetsClass(quiz, className) {
  const targets = quizTargetClasses(quiz);
  if (!targets.length) return true;
  const clean = String(className || '').trim();
  if (!clean) return false;
  return targets.some(function (name) { return name.toLowerCase() === clean.toLowerCase(); });
}

function quizClassLabel(quiz) {
  const targets = quizTargetClasses(quiz);
  return targets.length ? targets.join(', ') : 'All classes';
}

function classMatches(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

function canSeeAnswers(user, quiz) {
  if (!user || !quiz) return false;
  const role = String(user.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (role === 'TEACHER' || role === 'SCHOOL_ADMIN') {
    return Boolean(user.school_code && sameValue(user.school_code, quiz.school_code));
  }
  return false;
}

function canViewQuizAnalytics(user, quiz) {
  if (!user || !quiz) return false;
  const role = String(user.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (role === 'SCHOOL_ADMIN') {
    return Boolean(user.school_code && sameValue(user.school_code, quiz.school_code));
  }
  if (role === 'TEACHER') {
    return Boolean(user.school_code && sameValue(user.school_code, quiz.school_code) &&
      sameValue(user.id, quiz.teacher_id));
  }
  return false;
}

function sanitizeQuestion(question, quiz, includeAnswer) {
  const out = {
    id: question.id,
    quiz_id: question.quiz_id,
    text: question.text,
    option_a: question.option_a,
    option_b: question.option_b,
    option_c: question.option_c,
    option_d: question.option_d,
    order_index: question.order_index,
    time_limit_seconds: question.time_limit_seconds === null || question.time_limit_seconds === undefined ? null : Number(question.time_limit_seconds),
    effective_time_limit_seconds: effectiveTime(question, quiz)
  };
  if (includeAnswer) out.correct_option = question.correct_option;
  return out;
}

async function enrichQuiz(quiz) {
  if (!quiz) return null;
  const subject = await getSubjectById(quiz.subject_id);
  const teacher = await getUserById(quiz.teacher_id);
  const questions = await getQuestionsByQuizId(quiz.id);
  const defaultTime = Number(quiz.default_time_limit_seconds) > 0 ? Number(quiz.default_time_limit_seconds) : 30;
  const totalTime = questions.reduce(function (sum, q) { return sum + effectiveTime(q, quiz); }, 0);
  const targetClasses = quizTargetClasses(quiz);
  return Object.assign({}, quiz, {
    default_time_limit_seconds: defaultTime,
    target_classes: targetClasses,
    class_names: targetClasses,
    class_label: targetClasses.length ? targetClasses.join(', ') : 'All classes',
    subject_name: (subject && subject.name) || null,
    teacher_name: (teacher && teacher.username) || null,
    question_count: questions.length,
    questions_count: questions.length,
    total_time_seconds: totalTime
  });
}

function canActForStudent(caller, student) {
  if (!caller || !student) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (role === 'STUDENT') return sameValue(caller.id, student.id);
  if (role === 'PARENT') return sameValue(student.parent_id, caller.id);
  if (role === 'TEACHER' || role === 'SCHOOL_ADMIN') {
    return Boolean(caller.school_code && student.school_code && sameValue(caller.school_code, student.school_code));
  }
  return false;
}

function resolveSchoolCode(req, bodySchoolCode) {
  const role = String(req.user.role || '').toUpperCase();
  if (role === 'ADMIN') {
    return String(bodySchoolCode || req.user.school_code || '').trim().toUpperCase();
  }
  return String(req.user.school_code || '').trim().toUpperCase();
}

async function resolveTeacherId(req, requestedTeacherId, schoolCode) {
  const role = String(req.user.role || '').toUpperCase();
  if (role === 'TEACHER') return req.user.id;
  if (requestedTeacherId === undefined || requestedTeacherId === null || requestedTeacherId === '') {
    return req.user.id;
  }
  const teacher = await getUserById(requestedTeacherId);
  if (!teacher) throw httpError('Selected teacher was not found.', 404);
  const teacherRole = String(teacher.role || '').toUpperCase();
  if (teacherRole !== 'TEACHER' && teacherRole !== 'SCHOOL_ADMIN' && teacherRole !== 'ADMIN') {
    throw httpError('Selected account cannot own subjects or quizzes.', 400);
  }
  if (teacherRole !== 'ADMIN' && !sameValue(teacher.school_code, schoolCode)) {
    throw httpError('Selected teacher belongs to a different school.', 400);
  }
  return teacher.id;
}

/* ------------------------------------------------------------------ */
/* GET /api/quiz/subjects                                              */
/* ------------------------------------------------------------------ */
router.get('/subjects', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    const schoolCode = role === 'ADMIN'
      ? (req.query.schoolCode ? String(req.query.schoolCode).trim().toUpperCase() : null)
      : String(req.user.school_code || '').trim().toUpperCase();
    const subjects = await listSubjects(schoolCode);
    const enriched = [];
    for (let i = 0; i < subjects.length; i += 1) {
      const s = subjects[i];
      const teacher = await getUserById(s.teacher_id);
      enriched.push(Object.assign({}, s, {
        teacher_name: (teacher && teacher.username) || null,
        teacher_id: s.teacher_id
      }));
    }
    return res.json(enriched);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/quiz/subjects                                             */
/* ------------------------------------------------------------------ */
router.post('/subjects', requireAuth, requireRole('TEACHER', 'SCHOOL_ADMIN', 'ADMIN'), validateSubject,
  async function (req, res, next) {
    try {
      const body = req.body || {};
      const schoolCode = resolveSchoolCode(req, body.schoolCode);
      if (!schoolCode) return res.status(400).json({ message: 'A school code is required.' });
      const school = await getSchoolByCode(schoolCode);
      if (!school) return res.status(404).json({ message: 'School not found.' });
      const teacherId = await resolveTeacherId(req, body.teacherId, schoolCode);

      let timeLimit = null;
      if (body.timeLimitSeconds !== undefined && body.timeLimitSeconds !== null && body.timeLimitSeconds !== '') {
        timeLimit = Math.round(Number(body.timeLimitSeconds));
      }
      const subject = await createSubject({
        name: String(body.name).trim(),
        teacher_id: teacherId,
        school_code: schoolCode,
        time_limit_seconds: timeLimit,
        created_at: new Date().toISOString()
      });
      return res.status(201).json({
        message: 'Subject created successfully.',
        subject: subject
      });
    } catch (err) {
      return next(err);
    }
  });

/* ------------------------------------------------------------------ */
/* GET /api/quiz/quizzes                                               */
/* ------------------------------------------------------------------ */
router.get('/quizzes', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    const schoolCode = role === 'ADMIN'
      ? (req.query.schoolCode ? String(req.query.schoolCode).trim().toUpperCase() : null)
      : String(req.user.school_code || '').trim().toUpperCase();
    const quizzes = await listQuizzes(schoolCode);
    const enriched = [];
    for (let i = 0; i < quizzes.length; i += 1) {
      if (role === 'STUDENT' && !quizTargetsClass(quizzes[i], req.user.class_name)) continue;
      enriched.push(await enrichQuiz(quizzes[i]));
    }
    return res.json(enriched);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/quiz/quizzes                                              */
/* ------------------------------------------------------------------ */
router.post('/quizzes', requireAuth, requireRole('TEACHER', 'SCHOOL_ADMIN', 'ADMIN'), validateQuiz,
  async function (req, res, next) {
    try {
      const body = req.body || {};
      const schoolCode = resolveSchoolCode(req, body.schoolCode);
      if (!schoolCode) return res.status(400).json({ message: 'A school code is required.' });
      const school = await getSchoolByCode(schoolCode);
      if (!school) return res.status(404).json({ message: 'School not found.' });
      const teacherId = await resolveTeacherId(req, body.teacherId, schoolCode);

      const subject = await getSubjectById(body.subjectId);
      if (!subject) return res.status(404).json({ message: 'Selected subject was not found.' });
      if (!sameValue(subject.school_code, schoolCode)) {
        return res.status(403).json({ message: 'The selected subject belongs to a different school.' });
      }

      /* Expiry is mandatory: never silently default a quiz to 30 days. Both
       * validateQuiz and this route reject a missing or past expiry date. */
      const expiresInput = body.expiresAt !== undefined ? body.expiresAt : body.expires_at;
      if (expiresInput === undefined || expiresInput === null || String(expiresInput).trim() === '') {
        throw httpError('Set the date and time when this quiz expires (available until). Expiry is required.');
      }
      const parsedExpiry = new Date(expiresInput);
      if (Number.isNaN(parsedExpiry.getTime())) throw httpError('Expiry date must be a valid date.');
      if (parsedExpiry.getTime() <= Date.now()) throw httpError('Expiry date must be in the future.');
      const expiresAt = parsedExpiry.toISOString();

      let defaultTime = body.defaultTimeLimitSeconds !== undefined && body.defaultTimeLimitSeconds !== null && body.defaultTimeLimitSeconds !== ''
        ? Math.round(Number(body.defaultTimeLimitSeconds)) : 30;
      if (!Number.isFinite(defaultTime) || defaultTime < 5 || defaultTime > 600) {
        throw httpError('Default time per question must be between 5 and 600 seconds.');
      }

      const rawQuestions = body.questions.map(function (q) {
        const opts = q.options && typeof q.options === 'object' ? q.options : {};
        const rawTime = q.timeLimitSeconds !== undefined ? q.timeLimitSeconds : q.time_limit_seconds;
        const qTime = rawTime === undefined || rawTime === null || rawTime === '' ? null : Math.round(Number(rawTime));
        return {
          text: String(q.text).trim(),
          option_a: String(q.option_a !== undefined ? q.option_a : opts.A).trim(),
          option_b: String(q.option_b !== undefined ? q.option_b : opts.B).trim(),
          option_c: String(q.option_c !== undefined ? q.option_c : opts.C).trim(),
          option_d: String(q.option_d !== undefined ? q.option_d : opts.D).trim(),
          correct_option: String(q.correct_option || q.correctOption || '').toUpperCase(),
          time_limit_seconds: qTime
        };
      });

      const rawTargets = normalizeTargetClasses(
        body.classNames !== undefined ? body.classNames
          : body.targetClasses !== undefined ? body.targetClasses
            : body.className !== undefined ? body.className : body.class_name
      );
      const allClasses = body.allClasses === true ||
        String(body.className || '').trim().toUpperCase() === 'ALL' ||
        normalizeClassNames(body.classNames !== undefined ? body.classNames : body.targetClasses)
          .some(function (name) { return name.toUpperCase() === 'ALL'; });
      const targetClasses = allClasses ? [] : rawTargets;
      if (!allClasses && !targetClasses.length) {
        return res.status(400).json({ message: 'Choose the class (or classes) that should receive this quiz.' });
      }

      const totalSeconds = rawQuestions.reduce(function (sum, q) {
        return sum + (q.time_limit_seconds || defaultTime);
      }, 0);
      let duration = Number(body.durationMinutes);
      if (!Number.isFinite(duration) || duration <= 0) {
        duration = Math.max(1, Math.ceil(totalSeconds / 60));
      }

      const quiz = await createQuiz({
        title: String(body.title).trim(),
        subject_id: subject.id,
        teacher_id: teacherId,
        duration_minutes: duration,
        default_time_limit_seconds: defaultTime,
        target_classes: targetClasses,
        school_code: schoolCode,
        expires_at: expiresAt,
        created_at: new Date().toISOString()
      });

      const questions = await createQuestions(quiz.id, rawQuestions);
      const fullQuiz = await enrichQuiz(quiz);

      return res.status(201).json({
        message: 'Quiz published successfully.',
        quiz: fullQuiz,
        questions: questions
      });
    } catch (err) {
      return next(err);
    }
  });

/* ------------------------------------------------------------------ */
/* GET /api/quiz/quizzes/:id/questions                                 */
/* ------------------------------------------------------------------ */
router.get('/quizzes/:id/questions', requireAuth, async function (req, res, next) {
  try {
    const quiz = await getQuizById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
    const role = String(req.user.role || '').toUpperCase();
    if (role !== 'ADMIN' && !sameValue(req.user.school_code, quiz.school_code)) {
      return res.status(403).json({ message: 'This quiz belongs to a different school.' });
    }
    if (role === 'STUDENT' && !quizTargetsClass(quiz, req.user.class_name)) {
      return res.status(403).json({ message: 'This quiz was published to ' + quizClassLabel(quiz) + ', not your class.' });
    }
    const questions = await getQuestionsByQuizId(quiz.id);
    const answersVisible = canSeeAnswers(req.user, quiz);
    const fullQuiz = await enrichQuiz(quiz);
    return res.json({
      quiz: fullQuiz,
      canSeeAnswers: answersVisible,
      questions: questions.map(function (q) { return sanitizeQuestion(q, fullQuiz, answersVisible); })
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/quiz/attempts/:studentId                                   */
/* ------------------------------------------------------------------ */
router.get('/attempts/:studentId', requireAuth, async function (req, res, next) {
  try {
    const student = await getUserById(req.params.studentId);
    if (!student) return res.status(404).json({ message: 'Student not found.' });
    if (!canActForStudent(req.user, student)) {
      return res.status(403).json({ message: 'You cannot view attempts for this student.' });
    }
    const attempts = await listAttemptsByStudent(student.id);
    const quizCache = {};
    const enriched = [];
    for (let i = 0; i < attempts.length; i += 1) {
      const a = attempts[i];
      const quizKey = String(a.quiz_id);
      if (!quizCache[quizKey]) {
        const quiz = await getQuizById(a.quiz_id);
        const subject = quiz ? await getSubjectById(quiz.subject_id) : null;
        quizCache[quizKey] = {
          quiz_title: (quiz && quiz.title) || ('Quiz #' + a.quiz_id),
          subject_name: (subject && subject.name) || null,
          expires_at: (quiz && quiz.expires_at) || null
        };
      }
      enriched.push(Object.assign({}, a, quizCache[quizKey], {
        student_avatar_url: student.avatar_url || null
      }));
    }
    return res.json(enriched);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/quiz/start                                                */
/* ------------------------------------------------------------------ */
router.post('/start', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const studentId = body.studentId !== undefined && body.studentId !== null && body.studentId !== ''
      ? body.studentId : (String(req.user.role).toUpperCase() === 'STUDENT' ? req.user.id : null);
    if (studentId === null) return res.status(400).json({ message: 'A student is required.' });
    if (body.quizId === undefined || body.quizId === null || body.quizId === '') {
      return res.status(400).json({ message: 'A quiz is required.' });
    }

    const stake = round2(Number(body.stakeAmount !== undefined ? body.stakeAmount : body.stake));
    if (!Number.isFinite(stake) || stake < 100) {
      return res.status(400).json({ message: 'Minimum stake is UGX 100.' });
    }
    if (stake > 10000000) return res.status(400).json({ message: 'Stake cannot exceed UGX 10,000,000.' });

    const result = await withLock('quiz-start', async function () {
      const student = await getUserById(studentId);
      if (!student) throw httpError('Student not found.', 404);
      if (String(student.role).toUpperCase() !== 'STUDENT') {
        throw httpError('Only student accounts can stake on quizzes.', 400);
      }
      if (!canActForStudent(req.user, student)) {
        throw httpError('You cannot start a quiz for this student.', 403);
      }

      const quiz = await getQuizById(body.quizId);
      if (!quiz) throw httpError('Quiz not found.', 404);
      if (quiz.expires_at && new Date(quiz.expires_at).getTime() <= Date.now()) {
        throw httpError('This quiz has expired and can no longer be attempted.', 400);
      }
      if (!sameValue(student.school_code, quiz.school_code)) {
        throw httpError('This quiz belongs to a different school.', 403);
      }
      if (!quizTargetsClass(quiz, student.class_name)) {
        throw httpError('This quiz was published to ' + quizClassLabel(quiz) + '. You are in ' +
          (student.class_name || 'no class') + '.', 403);
      }

      const existing = await findExistingAttempt(student.id, quiz.id);
      if (existing) throw httpError('Each student may attempt a quiz only once.', 400);

      const wallet = (await getWalletByUserId(student.id)) || (await ensureWalletForUser(student.id));
      const balance = round2(wallet.play_balance);
      if (balance < stake) {
        throw httpError('Insufficient play balance. You need UGX ' + stake.toLocaleString('en-US') +
          ' but have UGX ' + balance.toLocaleString('en-US') + '.', 400);
      }

      const questions = await getQuestionsByQuizId(quiz.id);
      if (!questions.length) throw httpError('This quiz has no questions yet.', 400);

      const newBalance = round2(balance - stake);
      await updateWallet(wallet.id, { play_balance: newBalance });

      const reference = 'ATT-' + Date.now() + '-' + student.id;
      const startedAt = new Date().toISOString();
      const attempt = await createAttempt({
        student_id: student.id,
        quiz_id: quiz.id,
        stake_amount: stake,
        score_percentage: 0,
        status: 'PENDING',
        reference_id: reference,
        timestamp: startedAt,
        started_at: startedAt,
        total_questions: questions.length,
        class_name: student.class_name || null
      });

      await createTransaction({
        wallet_id: wallet.id,
        trans_type: 'STAKE',
        amount: stake,
        balance_after: newBalance,
        description: 'Stake on "' + quiz.title + '"',
        reference_text: reference
      });

      const fullQuiz = await enrichQuiz(quiz);
      return {
        message: 'Quiz started. Good luck!',
        attemptId: attempt.id,
        stake: stake,
        referenceId: reference,
        newBalance: newBalance,
        attempt: attempt,
        quiz: fullQuiz,
        questions: questions.map(function (q) { return sanitizeQuestion(q, fullQuiz, false); })
      };
    });

    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/quiz/submit                                               */
/* ------------------------------------------------------------------ */
router.post('/submit', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    if (body.attemptId === undefined || body.attemptId === null || body.attemptId === '') {
      return res.status(400).json({ message: 'An attempt is required.' });
    }

    const result = await withLock('quiz-submit', async function () {
      const attempt = await getAttemptById(body.attemptId);
      if (!attempt) throw httpError('Quiz attempt not found.', 404);
      if (attempt.status !== 'PENDING') {
        throw httpError('This attempt has already been graded.', 400);
      }

      const student = await getUserById(attempt.student_id);
      if (!student) throw httpError('Student not found.', 404);
      if (!canActForStudent(req.user, student)) {
        throw httpError('You cannot submit this attempt.', 403);
      }

      const quiz = await getQuizById(attempt.quiz_id);
      if (!quiz) throw httpError('Quiz not found.', 404);
      const questions = await getQuestionsByQuizId(quiz.id);

      let answers = body.answers;
      if (!Array.isArray(answers)) {
        if (answers && typeof answers === 'object') {
          answers = questions.map(function (q, index) {
            return answers[index] !== undefined ? answers[index] : answers[String(q.id)];
          });
        } else {
          answers = [];
        }
      }

      const normalizedAnswers = questions.map(function (q, index) {
        return String(answers[index] === undefined || answers[index] === null ? '' : answers[index]).trim().toUpperCase().slice(0, 1);
      });

      let correctCount = 0;
      questions.forEach(function (q, index) {
        if (normalizedAnswers[index] && normalizedAnswers[index] === String(q.correct_option || '').trim().toUpperCase()) {
          correctCount += 1;
        }
      });

      const total = questions.length;
      const score = total > 0 ? round2((correctCount / total) * 100) : 0;
      const questionTimes = Array.isArray(body.questionTimes)
        ? body.questionTimes.slice(0, total).map(function (value) {
          const n = Number(value);
          return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 3600000) : 0;
        })
        : [];

      await updateAttempt(attempt.id, {
        answers: normalizedAnswers,
        question_times: questionTimes,
        correct_answers: correctCount,
        total_questions: total,
        score_percentage: score
      });

      return gradeQuizAndPayout(attempt.id, score);
    });

    return res.json({
      message: 'Quiz graded.',
      attemptId: result.attemptId,
      score: result.score,
      correctAnswers: result.correctAnswers !== undefined
        ? result.correctAnswers
        : (Math.round((Number(result.score) / 100) * (result.totalQuestions || 0)) || undefined),
      totalQuestions: result.totalQuestions,
      result: result
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/quiz/quizzes/:id/analytics (teacher / school admin / admin) */
/* ------------------------------------------------------------------ */
router.get('/quizzes/:id/analytics', requireAuth, async function (req, res, next) {
  try {
    const quiz = await getQuizById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
    if (!canViewQuizAnalytics(req.user, quiz)) {
      return res.status(403).json({ message: 'Only the teacher who published this quiz, a school administrator or a super admin can view its analytics.' });
    }

    const questions = await getQuestionsByQuizId(quiz.id);
    const attempts = await listAttemptsByQuiz(quiz.id);
    const graded = attempts.filter(function (a) { return a.status === 'GRADED'; });

    const questionStats = questions.map(function (q, index) {
      return {
        index: index + 1,
        question_id: q.id,
        text: q.text,
        options: { A: q.option_a, B: q.option_b, C: q.option_c, D: q.option_d },
        correct_option: String(q.correct_option || '').toUpperCase(),
        total_attempts: 0,
        correct_count: 0,
        wrong_count: 0,
        unanswered_count: 0,
        wrong_rate: 0,
        wrong_choices: { A: 0, B: 0, C: 0, D: 0 },
        most_common_wrong: null
      };
    });

    const studentResults = [];
    for (let i = 0; i < graded.length; i += 1) {
      const attempt = graded[i];
      const student = await getUserById(attempt.student_id);
      const answers = Array.isArray(attempt.answers) ? attempt.answers : [];
      const failures = [];
      const correctQuestions = [];

      questions.forEach(function (q, index) {
        const given = String(answers[index] === undefined || answers[index] === null ? '' : answers[index])
          .trim().toUpperCase().slice(0, 1);
        const expected = String(q.correct_option || '').trim().toUpperCase();
        const stat = questionStats[index];
        stat.total_attempts += 1;
        const item = {
          index: index + 1,
          question_id: q.id,
          text: q.text,
          correct_option: expected,
          student_answer: given || null,
          answered: Boolean(given)
        };
        if (given && given === expected) {
          stat.correct_count += 1;
          correctQuestions.push(item);
        } else {
          stat.wrong_count += 1;
          if (!given) stat.unanswered_count += 1;
          else if (stat.wrong_choices[given] !== undefined) stat.wrong_choices[given] += 1;
          failures.push(item);
        }
      });

      studentResults.push({
        attempt_id: attempt.id,
        student_id: attempt.student_id,
        student_name: (student && student.username) || ('Student #' + attempt.student_id),
        student_email: (student && student.email) || null,
        student_avatar_url: (student && student.avatar_url) || null,
        class_name: attempt.class_name || (student && student.class_name) || null,
        score: round2(attempt.score_percentage || 0),
        correct_answers: Number(attempt.correct_answers || 0),
        total_questions: Number(attempt.total_questions || questions.length),
        submitted_at: attempt.graded_at || attempt.timestamp || null,
        failures: failures,
        correct_questions: correctQuestions
      });
    }

    questionStats.forEach(function (stat) {
      stat.wrong_rate = stat.total_attempts
        ? round2((stat.wrong_count / stat.total_attempts) * 100)
        : 0;
      let best = null;
      let bestCount = 0;
      ['A', 'B', 'C', 'D'].forEach(function (key) {
        if (stat.wrong_choices[key] > bestCount) {
          best = key;
          bestCount = stat.wrong_choices[key];
        }
      });
      stat.most_common_wrong = best;
    });

    const averageScore = studentResults.length
      ? round2(studentResults.reduce(function (sum, row) { return sum + Number(row.score || 0); }, 0) / studentResults.length)
      : 0;
    const passRate = studentResults.length
      ? round2((studentResults.filter(function (row) { return Number(row.score) > 40; }).length / studentResults.length) * 100)
      : 0;
    const mostFailedQuestions = questionStats.slice()
      .filter(function (stat) { return stat.wrong_count > 0; })
      .sort(function (a, b) {
        if (b.wrong_count !== a.wrong_count) return b.wrong_count - a.wrong_count;
        return b.wrong_rate - a.wrong_rate;
      })
      .slice(0, 5)
      .map(function (stat) {
        return {
          index: stat.index,
          question_id: stat.question_id,
          text: stat.text,
          wrong_count: stat.wrong_count,
          wrong_rate: stat.wrong_rate,
          most_common_wrong: stat.most_common_wrong,
          correct_option: stat.correct_option
        };
      });

    return res.json({
      quiz: await enrichQuiz(quiz),
      class_label: quizClassLabel(quiz),
      questions: questionStats,
      attempts: studentResults,
      questionStats: questionStats,
      summary: {
        totalAttempts: studentResults.length,
        averageScore: averageScore,
        passRate: passRate,
        studentsWithFailures: studentResults.filter(function (row) { return row.failures.length > 0; }).length,
        mostFailedQuestions: mostFailedQuestions
      }
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/quiz/quizzes/:id/leaderboard (class-scoped)                */
/* ------------------------------------------------------------------ */
router.get('/quizzes/:id/leaderboard', requireAuth, async function (req, res, next) {
  try {
    const quiz = await getQuizById(req.params.id);
    if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });

    const role = String(req.user.role || '').toUpperCase();
    let requestedClass = '';

    if (role === 'STUDENT') {
      if (!sameValue(req.user.school_code, quiz.school_code)) {
        return res.status(403).json({ message: 'This quiz belongs to a different school.' });
      }
      if (!quizTargetsClass(quiz, req.user.class_name)) {
        return res.status(403).json({ message: 'This quiz was published to ' + quizClassLabel(quiz) + ', not your class.' });
      }
      requestedClass = String(req.user.class_name || '').trim();
    } else if (role === 'TEACHER' || role === 'SCHOOL_ADMIN') {
      if (!sameValue(req.user.school_code, quiz.school_code)) {
        return res.status(403).json({ message: 'This quiz belongs to a different school.' });
      }
      requestedClass = String(req.query.className || '').trim();
    } else if (role === 'ADMIN') {
      requestedClass = String(req.query.className || '').trim();
    } else {
      return res.status(403).json({ message: 'Only students, teachers, school administrators and super admins can view class leaderboards.' });
    }

    const attempts = await listAttemptsByQuiz(quiz.id);
    const entries = [];
    for (let i = 0; i < attempts.length; i += 1) {
      const attempt = attempts[i];
      if (attempt.status !== 'GRADED') continue;
      const student = await getUserById(attempt.student_id);
      const attemptClass = String(attempt.class_name || (student && student.class_name) || '').trim();
      if (requestedClass && !classMatches(attemptClass, requestedClass)) continue;
      entries.push({
        student_id: attempt.student_id,
        student_name: (student && student.username) || ('Student #' + attempt.student_id),
        student_avatar_url: (student && student.avatar_url) || null,
        class_name: attemptClass || null,
        score: round2(attempt.score_percentage || 0),
        correct_answers: Number(attempt.correct_answers || 0),
        total_questions: Number(attempt.total_questions || 0),
        submitted_at: attempt.graded_at || attempt.timestamp || null,
        isCurrentStudent: role === 'STUDENT' && sameValue(attempt.student_id, req.user.id)
      });
    }

    entries.sort(function (a, b) {
      if (Number(b.score) !== Number(a.score)) return Number(b.score) - Number(a.score);
      if (Number(b.correct_answers) !== Number(a.correct_answers)) return Number(b.correct_answers) - Number(a.correct_answers);
      const at = new Date(a.submitted_at || 0).getTime();
      const bt = new Date(b.submitted_at || 0).getTime();
      if (at !== bt) return at - bt;
      return String(a.student_name).localeCompare(String(b.student_name));
    });
    entries.forEach(function (entry, index) { entry.rank = index + 1; });

    const current = role === 'STUDENT'
      ? entries.find(function (entry) { return sameValue(entry.student_id, req.user.id); })
      : null;

    return res.json({
      quiz: await enrichQuiz(quiz),
      className: requestedClass || null,
      classLabel: requestedClass || quizClassLabel(quiz),
      totalAttempts: entries.length,
      entries: entries,
      currentStudentId: role === 'STUDENT' ? req.user.id : null,
      currentStudentRank: current ? current.rank : null
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
