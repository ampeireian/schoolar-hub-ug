'use strict';

/**
 * Public forms: job interview sign-up (Marketing Officer, Finance Administrator)
 * and the Data & Idea Protection Agreement acknowledgement.
 *
 * Submissions are validated server-side and relayed to FormSubmit.co, which
 * emails schoolarhubug@gmail.com. No applicant data is written to the database
 * or printed to logs. FormSubmit requires a one-time activation email to the
 * recipient inbox before submissions are delivered.
 */

const express = require('express');
const crypto = require('crypto');
const env = require('../config/env');
const { logger } = require('../middleware/logger');
const { listSchools } = require('../supabase');
const { publicFormLimiter } = require('../middleware/security');
const formMailer = require('../formMailer');

const router = express.Router();

const LEGAL_VERSION = '1.0';
const DEFAULT_FORM_SUBMIT_URL = 'https://formsubmit.co/ajax/schoolarhubug@gmail.com';
const SUPPORT_EMAIL = env.SUPPORT_EMAIL || 'schoolarhubug@gmail.com';

const CAREER_ROLES = {
  MARKETING_OFFICER: {
    code: 'MKT',
    label: 'Marketing Officer',
    services: [
      'Social media management',
      'Content creation and copywriting',
      'School outreach and partnerships',
      'Brand campaigns and events',
      'Community engagement',
      'Campaign analytics and reporting',
      'Public relations and media',
      'Other marketing support'
    ]
  },
  FINANCE_ADMINISTRATOR: {
    code: 'FIN',
    label: 'Finance Administrator',
    services: [
      'Bookkeeping and financial records',
      'NardoPay and mobile-money reconciliation',
      'Deposits, payouts and withdrawal checks',
      'Budgets and financial reports',
      'Subscription billing and follow-up',
      'Compliance and audit support',
      'Payroll and expense tracking',
      'Other finance support'
    ]
  }
};

const ENGAGEMENT_TYPES = ['Full-time', 'Part-time', 'Commission-based', 'Flexible'];
const WORK_ARRANGEMENTS = ['On-site in Kampala', 'Hybrid', 'Remote', 'Flexible'];
const INTERVIEW_MODES = ['Video call', 'Phone call', 'In-person', 'No preference'];
const DP_RELATIONSHIPS = [
  'Job applicant',
  'Contractor or consultant',
  'Partner or investor',
  'Employee or team member',
  'School official',
  'Other'
];
const DP_INFO_TYPES = [
  'Personal data',
  'Student or parent records',
  'Financial or payment data',
  'Product or technical ideas',
  'Business or funding plans',
  'Source code or designs',
  'Other confidential information'
];
const PARTNERSHIP_TYPES = [
  'School launch partnership',
  'School group or network partnership',
  'Distribution or referral partnership',
  'Funding, CSR or sponsorship',
  'Technology or content partnership',
  'Media or community partnership',
  'Other partnership'
];
const ORGANISATION_TYPES = [
  'Secondary school',
  'Primary school',
  'School group or network',
  'NGO or foundation',
  'Company or startup',
  'Government or agency',
  'Media or community organisation',
  'Other'
];

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function formSubmitUrl() {
  return env.FORM_SUBMIT_URL || DEFAULT_FORM_SUBMIT_URL;
}

function publicFormStatus() {
  const url = formSubmitUrl();
  const local = formMailer.localMailStatus();
  return {
    provider: 'FormSubmit.co',
    relayConfigured: /^https?:\/\//i.test(url),
    localMailAvailable: local.available,
    deliveryPath: local.available ? 'local-mail-fallback-formsubmit' : 'formsubmit',
    /* Only enables non-delivering success-path checks when the app is wired
     * to a local mock relay outside production. */
    testRelay: env.NODE_ENV !== 'production' && !/^https:\/\/formsubmit\.co\//i.test(url)
  };
}

function cleanSingleLine(value, maxLength) {
  const max = maxLength || 200;
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanMultiLine(value, maxLength) {
  const max = maxLength || 1000;
  return String(value === null || value === undefined ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function isValidEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

function normalizeUgandaPhone(input) {
  let digits = String(input === null || input === undefined ? '' : input).trim().replace(/[\s\-().]/g, '');
  if (!digits) return '';
  if (digits.charAt(0) === '+') digits = digits.slice(1);
  if (/^0\d{9}$/.test(digits)) digits = '256' + digits.slice(1);
  else if (/^\d{9}$/.test(digits)) digits = '256' + digits;
  return /^256\d{9}$/.test(digits) ? digits : '';
}

function isValidDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  if (isNaN(date.getTime())) return false;
  const year = date.getUTCFullYear();
  return date.toISOString().slice(0, 10) === value && year >= 2020 && year <= 2100;
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 400) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch (err) {
    return false;
  }
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(function (item) { return typeof item === 'string'; });
}

function uniqueAllowed(values, allowed) {
  const result = [];
  let rejected = false;
  values.forEach(function (item) {
    if (allowed.indexOf(item) === -1) {
      rejected = true;
      return;
    }
    if (result.indexOf(item) === -1) result.push(item);
  });
  return { values: result, rejected: rejected };
}

function fail(field, message) {
  return { ok: false, field: field, message: message };
}

function makeReference(prefix) {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return 'SH-' + prefix + '-' + date + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

function requestMeta(req) {
  return {
    ip: cleanSingleLine(req.ip || '', 80) || 'unknown',
    userAgent: cleanSingleLine(req.get('user-agent') || '', 300) || 'unknown'
  };
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function validateCareer(body) {
  const roleKey = cleanSingleLine(body.role, 40).toUpperCase();
  const role = CAREER_ROLES[roleKey];
  if (!role) return fail('role', 'Select a valid role: Marketing Officer or Finance Administrator.');

  const fullName = cleanSingleLine(body.fullName, 120);
  if (fullName.length < 2) return fail('fullName', 'Enter your full name.');

  const email = cleanSingleLine(body.email, 254).toLowerCase();
  if (!isValidEmail(email)) return fail('email', 'Enter a valid email address.');

  const phone = normalizeUgandaPhone(cleanSingleLine(body.phone, 30));
  if (!phone) return fail('phone', 'Enter a valid Ugandan phone number, e.g. 0700 123 456.');

  const location = cleanSingleLine(body.location, 120);
  if (location.length < 2) return fail('location', 'Enter your district or city.');

  const currentRole = cleanSingleLine(body.currentRole, 120);
  const portfolioUrl = cleanSingleLine(body.portfolioUrl, 400);
  if (portfolioUrl && !isHttpUrl(portfolioUrl)) {
    return fail('portfolioUrl', 'Enter a valid link starting with http:// or https://, or leave it blank.');
  }

  const serviceCheck = uniqueAllowed(stringArray(body.services), role.services);
  if (serviceCheck.rejected) return fail('services', 'Choose services from the list for the selected role.');
  if (!serviceCheck.values.length) return fail('services', 'Select at least one service you can provide.');
  const services = serviceCheck.values;

  const otherServices = cleanSingleLine(body.otherServices, 300);

  const startDate = cleanSingleLine(body.startDate, 10);
  if (!isValidDateString(startDate)) return fail('startDate', 'Select a valid available-from date.');

  const engagement = cleanSingleLine(body.engagement, 40);
  if (ENGAGEMENT_TYPES.indexOf(engagement) === -1) return fail('engagement', 'Select an engagement type.');

  const workArrangement = cleanSingleLine(body.workArrangement, 60);
  if (WORK_ARRANGEMENTS.indexOf(workArrangement) === -1) return fail('workArrangement', 'Select a work arrangement.');

  const interviewMode = cleanSingleLine(body.interviewMode, 40);
  if (INTERVIEW_MODES.indexOf(interviewMode) === -1) return fail('interviewMode', 'Select an interview mode.');

  const interviewDate = cleanSingleLine(body.interviewDate, 10);
  if (interviewDate && !isValidDateString(interviewDate)) {
    return fail('interviewDate', 'Select a valid preferred interview date, or leave it blank.');
  }

  let expectedPayUgx = null;
  if (body.expectedPayUgx !== undefined && body.expectedPayUgx !== null && String(body.expectedPayUgx).trim() !== '') {
    const pay = Number(body.expectedPayUgx);
    if (!isFinite(pay) || pay < 0 || pay > 100000000) {
      return fail('expectedPayUgx', 'Enter expected monthly pay in UGX between 0 and 100,000,000, or leave it blank.');
    }
    expectedPayUgx = Math.round(pay);
  }

  const commissionExpectation = cleanSingleLine(body.commissionExpectation, 200);
  const notes = cleanMultiLine(body.notes, 1500);

  if (body.consentAccurate !== true) {
    return fail('consentAccurate', 'Confirm that the information you provided is accurate.');
  }
  if (body.consentLegal !== true) {
    return fail('consentLegal', 'Agree to the Terms and Conditions, Privacy Policy and Data & Idea Protection Agreement.');
  }
  if (cleanSingleLine(body.agreementVersion, 20) !== LEGAL_VERSION) {
    return fail('agreementVersion', 'This form has been updated. Refresh the page and try again.');
  }

  return {
    ok: true,
    data: {
      roleKey: roleKey,
      role: role,
      fullName: fullName,
      email: email,
      phone: phone,
      location: location,
      currentRole: currentRole,
      portfolioUrl: portfolioUrl,
      services: services,
      otherServices: otherServices,
      startDate: startDate,
      engagement: engagement,
      workArrangement: workArrangement,
      interviewMode: interviewMode,
      interviewDate: interviewDate,
      expectedPayUgx: expectedPayUgx,
      commissionExpectation: commissionExpectation,
      notes: notes
    }
  };
}

function validateDataProtection(body) {
  const fullName = cleanSingleLine(body.fullName, 120);
  if (fullName.length < 2) return fail('fullName', 'Enter your full legal name.');

  const email = cleanSingleLine(body.email, 254).toLowerCase();
  if (!isValidEmail(email)) return fail('email', 'Enter a valid email address.');

  let phone = '';
  const rawPhone = cleanSingleLine(body.phone, 30);
  if (rawPhone) {
    phone = normalizeUgandaPhone(rawPhone);
    if (!phone) return fail('phone', 'Enter a valid Ugandan phone number, or leave it blank.');
  }

  const organisation = cleanSingleLine(body.organisation, 160);

  const relationship = cleanSingleLine(body.relationship, 80);
  if (DP_RELATIONSHIPS.indexOf(relationship) === -1) {
    return fail('relationship', 'Select your relationship with Schoolar Hub UG.');
  }

  const infoCheck = uniqueAllowed(stringArray(body.infoTypes), DP_INFO_TYPES);
  if (infoCheck.rejected) return fail('infoTypes', 'Choose information types from the list.');

  const signature = cleanSingleLine(body.signature, 120);
  if (signature.length < 2) return fail('signature', 'Type your full legal name as your electronic signature.');
  if (signature.toLowerCase() !== fullName.toLowerCase()) {
    return fail('signature', 'Your typed signature must match your full legal name exactly.');
  }

  if (body.acceptAgreement !== true) {
    return fail('acceptAgreement', 'Confirm that you have read and agree to the Data & Idea Protection Agreement.');
  }
  if (body.acceptConfidentiality !== true) {
    return fail('acceptConfidentiality', 'Confirm that you will keep the data and ideas confidential and will not leak or misuse them.');
  }
  if (body.acceptBreachNotice !== true) {
    return fail('acceptBreachNotice', 'Confirm that you will report a suspected data leak or unauthorised access within 24 hours.');
  }
  if (body.acceptEvidence !== true) {
    return fail('acceptEvidence', 'Confirm that you understand this electronic record may be relied on as evidence and is not a guarantee of a court outcome.');
  }
  if (cleanSingleLine(body.agreementVersion, 20) !== LEGAL_VERSION) {
    return fail('agreementVersion', 'This agreement has been updated. Refresh the page and try again.');
  }

  return {
    ok: true,
    data: {
      fullName: fullName,
      email: email,
      phone: phone,
      organisation: organisation,
      relationship: relationship,
      infoTypes: infoCheck.values,
      signature: signature
    }
  };
}

function validatePartnership(body) {
  const organisationName = cleanSingleLine(body.organisationName, 160);
  if (organisationName.length < 2) return fail('organisationName', 'Enter the name of your school, organisation or group.');

  const organisationType = cleanSingleLine(body.organisationType, 80);
  if (ORGANISATION_TYPES.indexOf(organisationType) === -1) {
    return fail('organisationType', 'Select the type of organisation you represent.');
  }

  const district = cleanSingleLine(body.district, 120);
  if (district.length < 2) return fail('district', 'Enter your district or city in Uganda.');

  const website = cleanSingleLine(body.website, 400);
  if (website && !isHttpUrl(website)) {
    return fail('website', 'Enter a valid website or social page link starting with http:// or https://, or leave it blank.');
  }

  let learnerCount = null;
  const rawLearnerCount = String(body.learnerCount === undefined || body.learnerCount === null ? '' : body.learnerCount).trim();
  if (rawLearnerCount !== '') {
    const count = Number(rawLearnerCount);
    if (!isFinite(count) || count < 0 || count > 1000000 || Math.floor(count) !== count) {
      return fail('learnerCount', 'Enter the number of learners as a whole number between 0 and 1,000,000, or leave it blank.');
    }
    learnerCount = count;
  }

  const contactName = cleanSingleLine(body.contactName, 120);
  if (contactName.length < 2) return fail('contactName', 'Enter the name of the contact person.');
  const roleTitle = cleanSingleLine(body.roleTitle, 120);

  const email = cleanSingleLine(body.email, 254).toLowerCase();
  if (!isValidEmail(email)) return fail('email', 'Enter a valid email address.');

  const phone = normalizeUgandaPhone(cleanSingleLine(body.phone, 30));
  if (!phone) return fail('phone', 'Enter a valid Ugandan phone number, e.g. 0700 123 456.');

  const typeCheck = uniqueAllowed(stringArray(body.partnershipTypes), PARTNERSHIP_TYPES);
  if (typeCheck.rejected) return fail('partnershipTypes', 'Choose partnership options from the list.');
  if (!typeCheck.values.length) return fail('partnershipTypes', 'Select at least one partnership option.');

  const message = cleanMultiLine(body.message, 1500);
  if (message.length < 10) return fail('message', 'Tell us briefly about the partnership you have in mind (at least 10 characters).');

  if (body.consentContact !== true) {
    return fail('consentContact', 'Confirm that Schoolar Hub UG may contact you about this partnership enquiry.');
  }
  if (body.consentLegal !== true) {
    return fail('consentLegal', 'Agree to the Terms and Conditions, Privacy Policy and Data & Idea Protection Agreement.');
  }
  if (cleanSingleLine(body.agreementVersion, 20) !== LEGAL_VERSION) {
    return fail('agreementVersion', 'This form has been updated. Refresh the page and try again.');
  }

  return {
    ok: true,
    data: {
      organisationName: organisationName,
      organisationType: organisationType,
      district: district,
      website: website,
      learnerCount: learnerCount,
      contactName: contactName,
      roleTitle: roleTitle,
      email: email,
      phone: phone,
      partnershipTypes: typeCheck.values,
      message: message
    }
  };
}

/* ------------------------------------------------------------------ */
/* FormSubmit relay                                                    */
/* ------------------------------------------------------------------ */

async function relayToFormSubmit(payload) {
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 12000);
  try {
    let response;
    try {
      response = await fetch(formSubmitUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('FormSubmit request timed out.');
      throw new Error('FormSubmit request failed.');
    }

    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (err) { data = null; }

    if (!response.ok) throw new Error('FormSubmit returned HTTP ' + response.status + '.');
    const successFlag = data && (data.success === true || String(data.success).toLowerCase() === 'true');
    if (!successFlag) throw new Error('FormSubmit returned an unexpected response.');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/* Deliver a validated public-form payload: direct server mail via sendmail
 * when available, falling back to the FormSubmit.co relay. */
async function deliverPublicForm(payload) {
  if (formMailer.prefersLocalMailForRelay(formSubmitUrl())) {
    try {
      await formMailer.sendLocalFormEmail(payload);
      return { transport: 'sendmail' };
    } catch (err) {
      logger.warn('Local public-form mail delivery failed, using FormSubmit: ' + (err && err.message ? err.message : 'unknown error'));
    }
  }
  await relayToFormSubmit(payload);
  return { transport: 'formsubmit' };
}

function relayError(res, next, err) {
  logger.warn('Public form relay failed: ' + (err && err.message ? err.message : 'unknown error'));
  return res.status(502).json({
    message: 'We could not send your form right now. Please try again shortly or email ' + SUPPORT_EMAIL + ' directly.'
  });
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

/* GET /api/public/forms/status - safe diagnostics (no secrets or URLs). */
router.get('/forms/status', function (req, res) {
  res.json(publicFormStatus());
});

/* GET /api/public/schools - public directory of approved registered schools.
 * Returns only safe fields; owner names, emails, phones, passwords and member
 * records are never exposed, and pending or unapproved schools stay hidden. */
router.get('/schools', async function (req, res, next) {
  try {
    const schools = await listSchools();
    const directory = (Array.isArray(schools) ? schools : [])
      .filter(function (school) {
        return school && school.approved === true && school.name && school.code;
      })
      .map(function (school) {
        return {
          name: String(school.name),
          code: String(school.code).toUpperCase(),
          approved: true,
          created_at: school.created_at || null
        };
      })
      .sort(function (a, b) {
        return a.name.localeCompare(b.name) || a.code.localeCompare(b.code);
      });
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.json(directory);
  } catch (err) {
    return next(err);
  }
});

router.use(publicFormLimiter);

/* POST /api/public/careers/application */
router.post('/careers/application', async function (req, res, next) {
  try {
    const body = req.body || {};

    /* Honeypot: silently accept but never relay a bot submission. */
    if (String(body._honey === undefined || body._honey === null ? '' : body._honey).trim() !== '') {
      return res.status(200).json({
        success: true,
        message: 'Your interview sign-up has been submitted.',
        reference: makeReference('JOB-ACK')
      });
    }

    const check = validateCareer(body);
    if (!check.ok) return res.status(400).json({ message: check.message, field: check.field });

    const data = check.data;
    const submittedAt = new Date().toISOString();
    const meta = requestMeta(req);
    const ref = makeReference('JOB-' + data.role.code);
    const payload = {
      _subject: '[' + ref + '] Job interview sign-up - ' + data.role.label,
      _template: 'table',
      _captcha: 'false',
      _replyto: data.email,
      form_type: 'Job interview sign-up (Schoolar Hub UG)',
      reference: ref,
      role: data.role.label,
      submitted_at: submittedAt,
      full_name: data.fullName,
      email: data.email,
      phone: data.phone,
      location: data.location,
      current_role_or_occupation: data.currentRole || 'Not provided',
      portfolio_or_cv_link: data.portfolioUrl || 'Not provided',
      services_can_provide: data.services.join('; '),
      other_services: data.otherServices || 'Not provided',
      available_from: data.startDate,
      engagement_type: data.engagement,
      work_arrangement: data.workArrangement,
      interview_mode: data.interviewMode,
      preferred_interview_date: data.interviewDate || 'Flexible / not specified',
      expected_monthly_pay_ugx: data.expectedPayUgx === null ? 'Not specified' : String(data.expectedPayUgx),
      commission_expectation: data.commissionExpectation || 'Not specified',
      notes: data.notes || 'None',
      accurate_information_confirmed: 'Yes',
      legal_acceptance: 'Terms and Conditions, Privacy Policy and Data & Idea Protection Agreement (version ' + LEGAL_VERSION + ')',
      submitted_ip: meta.ip,
      submitted_user_agent: meta.userAgent
    };

    try {
      await deliverPublicForm(payload);
    } catch (err) {
      return relayError(res, next, err);
    }

    return res.status(200).json({
      success: true,
      message: 'Thank you, ' + data.fullName.split(/\s+/)[0] + '. Your interview sign-up for ' + data.role.label +
        ' has been submitted. Reference: ' + ref + '. We will contact you by email if you are shortlisted.',
      reference: ref,
      role: data.role.label,
      submittedAt: submittedAt
    });
  } catch (err) {
    return next(err);
  }
});

/* POST /api/public/data-protection/accept */
router.post('/data-protection/accept', async function (req, res, next) {
  try {
    const body = req.body || {};

    /* Honeypot: silently accept but never relay a bot submission. */
    if (String(body._honey === undefined || body._honey === null ? '' : body._honey).trim() !== '') {
      return res.status(200).json({
        success: true,
        message: 'Your Data & Idea Protection Agreement has been submitted.',
        reference: makeReference('DPA-ACK')
      });
    }

    const check = validateDataProtection(body);
    if (!check.ok) return res.status(400).json({ message: check.message, field: check.field });

    const data = check.data;
    const submittedAt = new Date().toISOString();
    const meta = requestMeta(req);
    const ref = makeReference('DPA');
    const payload = {
      _subject: '[' + ref + '] Data & Idea Protection Agreement signed',
      _template: 'table',
      _captcha: 'false',
      _replyto: data.email,
      form_type: 'Data & Idea Protection Agreement acknowledgement',
      reference: ref,
      agreement_title: 'Data & Idea Protection Agreement (Acknowledgement and Undertaking)',
      agreement_version: LEGAL_VERSION,
      accepted_at: submittedAt,
      full_legal_name: data.fullName,
      email: data.email,
      phone: data.phone || 'Not provided',
      organisation: data.organisation || 'Not provided',
      relationship_to_schoolar_hub: data.relationship,
      information_involved: data.infoTypes.length ? data.infoTypes.join('; ') : 'Not specified',
      electronic_signature: data.signature,
      accepted_agreement: 'Yes',
      accepted_confidentiality_undertaking: 'Yes',
      accepted_breach_notification_24h: 'Yes',
      accepted_electronic_evidence_notice: 'Yes',
      submitted_ip: meta.ip,
      submitted_user_agent: meta.userAgent
    };

    try {
      await deliverPublicForm(payload);
    } catch (err) {
      return relayError(res, next, err);
    }

    return res.status(200).json({
      success: true,
      message: 'Your Data & Idea Protection Agreement has been signed and submitted. Reference: ' + ref +
        '. Keep this reference with your records.',
      reference: ref,
      acceptedAt: submittedAt
    });
  } catch (err) {
    return next(err);
  }
});

/* POST /api/public/partnerships/application */
router.post('/partnerships/application', async function (req, res, next) {
  try {
    const body = req.body || {};

    /* Honeypot: silently accept but never relay a bot submission. */
    if (String(body._honey === undefined || body._honey === null ? '' : body._honey).trim() !== '') {
      return res.status(200).json({
        success: true,
        message: 'Your partnership application has been submitted.',
        reference: makeReference('PART-ACK')
      });
    }

    const check = validatePartnership(body);
    if (!check.ok) return res.status(400).json({ message: check.message, field: check.field });

    const data = check.data;
    const submittedAt = new Date().toISOString();
    const meta = requestMeta(req);
    const ref = makeReference('PART');
    const payload = {
      _subject: '[' + ref + '] Partnership application - ' + data.organisationName,
      _template: 'table',
      _captcha: 'false',
      _replyto: data.email,
      form_type: 'Partnership application (Schoolar Hub UG)',
      reference: ref,
      submitted_at: submittedAt,
      organisation_name: data.organisationName,
      organisation_type: data.organisationType,
      district_or_city: data.district,
      website_or_social_link: data.website || 'Not provided',
      learner_count: data.learnerCount === null ? 'Not specified' : String(data.learnerCount),
      contact_person: data.contactName,
      contact_role: data.roleTitle || 'Not specified',
      email: data.email,
      phone: data.phone,
      partnership_interests: data.partnershipTypes.join('; '),
      message: data.message,
      contact_consent: 'Yes',
      legal_acceptance: 'Terms and Conditions, Privacy Policy and Data & Idea Protection Agreement (version ' + LEGAL_VERSION + ')',
      submitted_ip: meta.ip,
      submitted_user_agent: meta.userAgent
    };

    try {
      await deliverPublicForm(payload);
    } catch (err) {
      return relayError(res, next, err);
    }

    return res.status(200).json({
      success: true,
      message: 'Thank you, ' + data.contactName.split(/\s+/)[0] + '. Your partnership application for ' +
        data.organisationName + ' has been submitted. Reference: ' + ref +
        '. We will contact you using the details provided to discuss next steps. Submitting this form does not create a partnership until a separate written agreement is signed.',
      reference: ref,
      organisationName: data.organisationName,
      submittedAt: submittedAt
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports.LEGAL_VERSION = LEGAL_VERSION;
module.exports.CAREER_ROLES = CAREER_ROLES;
module.exports.DP_RELATIONSHIPS = DP_RELATIONSHIPS;
module.exports.DP_INFO_TYPES = DP_INFO_TYPES;
module.exports.PARTNERSHIP_TYPES = PARTNERSHIP_TYPES;
module.exports.ORGANISATION_TYPES = ORGANISATION_TYPES;
