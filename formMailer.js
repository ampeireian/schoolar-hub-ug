'use strict';

/**
 * Local mail delivery for public forms (careers, partnership, DPA).
 *
 * Sends the validated submission to the configured Schoolar Hub UG inbox
 * through the hosting server's sendmail binary. This keeps public forms
 * working even when the third-party FormSubmit relay is slow or unavailable.
 *
 * Only fixed, server-built headers and validated payload fields are used.
 * Applicant data is never written to logs or the database.
 */

const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const env = require('./config/env');

const FORM_SUBMIT_ORIGIN = /^https:\/\/formsubmit\.co\//i;
const SENDMAIL_TIMEOUT_MS = 10000;

function localMailConfigured() {
  const transport = String(env.PUBLIC_FORM_MAIL_TRANSPORT || 'auto').toLowerCase();
  if (transport === 'formsubmit' || transport === 'off' || transport === 'disabled') return false;
  return Boolean(env.SENDMAIL_PATH) && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(String(env.PUBLIC_FORM_MAIL_TO || ''));
}

function localFormMailAvailable() {
  if (!localMailConfigured()) return false;
  try {
    fs.accessSync(env.SENDMAIL_PATH, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

function oneLine(value, maxLength) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, maxLength || 300);
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function labelFor(key) {
  return String(key || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, function (letter) { return letter.toUpperCase(); });
}

function encodeHeaderValue(value) {
  const text = oneLine(value, 240);
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return '=?UTF-8?B?' + Buffer.from(text, 'utf8').toString('base64') + '?=';
}

function base64Lines(text) {
  const encoded = Buffer.from(String(text), 'utf8').toString('base64');
  return (encoded.match(/.{1,76}/g) || []).join('\r\n');
}

function validReplyTo(value) {
  const email = oneLine(value, 254).toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) return '';
  return email;
}

function buildFormEmail(payload, options) {
  const opts = options || {};
  const to = oneLine(opts.to || env.PUBLIC_FORM_MAIL_TO, 254);
  const from = oneLine(opts.from || env.PUBLIC_FORM_MAIL_FROM || 'no-reply@schoolarhubug.com', 254);
  const fromAddress = (from.match(/<([^>]+)>/) || [null, from])[1] || from;
  const fromDomain = fromAddress.split('@')[1] || 'schoolarhubug.com';
  const replyTo = validReplyTo(payload && payload._replyto);
  const subject = oneLine((payload && payload._subject) || 'New public form submission', 240);
  const rows = Object.keys(payload || {})
    .filter(function (key) { return key.charAt(0) !== '_' && key !== '_honey' && key !== '_next'; })
    .map(function (key) {
      return { key: key, label: labelFor(key), value: String(payload[key] === null || payload[key] === undefined ? '' : payload[key]) };
    });

  const plain = rows.map(function (row) { return row.label + ': ' + row.value; }).join('\n');
  const htmlRows = rows.map(function (row) {
    return '<tr>' +
      '<th align="left" valign="top" style="padding:8px 12px;border:1px solid #d6cec0;background:#f5f1e8;font:600 13px Arial,sans-serif;color:#1c1917;width:32%;">' +
      escapeHtml(row.label) + '</th>' +
      '<td valign="top" style="padding:8px 12px;border:1px solid #d6cec0;font:400 13px Arial,sans-serif;color:#1c1917;">' +
      escapeHtml(row.value).replace(/\r?\n/g, '<br>') + '</td>' +
      '</tr>';
  }).join('');
  const html = '<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f5f1e8;">' +
    '<div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #d6cec0;border-radius:10px;overflow:hidden;">' +
    '<div style="padding:20px 24px;background:#1c3a2e;color:#fffdf8;font:700 18px Georgia,serif;">Schoolar Hub UG</div>' +
    '<div style="padding:20px 24px;">' +
    '<p style="margin:0 0 14px;font:600 15px Arial,sans-serif;color:#1c1917;">' + escapeHtml(subject.replace(/^\[[^\]]+\]\s*/, '')) + '</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;">' + htmlRows + '</table>' +
    '<p style="margin:16px 0 0;font:400 12px Arial,sans-serif;color:#7c7469;">Sent by the Schoolar Hub UG public website form service.</p>' +
    '</div></div></body></html>';

  const boundary = '=_SchoolarHub_' + crypto.randomBytes(12).toString('hex');
  const messageId = '<' + Date.now().toString(36) + '.' + crypto.randomBytes(8).toString('hex') + '@' + fromDomain + '>';
  const headers = [
    'From: Schoolar Hub UG <' + fromAddress + '>',
    'To: <' + to + '>',
    replyTo ? 'Reply-To: <' + replyTo + '>' : null,
    'Subject: ' + encodeHeaderValue(subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: ' + messageId,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    '',
    '--' + boundary,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(plain),
    '--' + boundary,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(html),
    '--' + boundary + '--',
    ''
  ].filter(function (line) { return line !== null; });
  return { message: headers.join('\r\n'), to: to, from: fromAddress, subject: subject, messageId: messageId };
}

function sendLocalFormEmail(payload) {
  return new Promise(function (resolve, reject) {
    let mail;
    try {
      mail = buildFormEmail(payload);
    } catch (err) {
      reject(new Error('Could not build form email.'));
      return;
    }

    let child;
    let settled = false;
    let stderr = '';
    const finish = function (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ messageId: mail.messageId });
    };
    const timer = setTimeout(function () {
      try { child.kill('SIGKILL'); } catch (err) { /* ignore */ }
      finish(new Error('Local mail delivery timed out.'));
    }, SENDMAIL_TIMEOUT_MS);

    try {
      child = spawn(env.SENDMAIL_PATH, ['-f', mail.from, mail.to], {
        stdio: ['pipe', 'ignore', 'pipe'],
        env: { PATH: process.env.PATH || '/usr/sbin:/usr/bin:/bin' }
      });
    } catch (err) {
      finish(new Error('Local mail delivery could not start.'));
      return;
    }

    child.on('error', function () {
      finish(new Error('Local mail delivery could not start.'));
    });
    if (child.stderr) {
      child.stderr.on('data', function (chunk) {
        if (stderr.length < 500) stderr += String(chunk);
      });
    }
    child.on('close', function (code, signal) {
      if (code === 0) finish(null);
      else finish(new Error('Local mail delivery failed (exit ' + (code === null ? String(signal || 'unknown') : code) + ').'));
    });
    if (child.stdin) {
      child.stdin.on('error', function () { /* exit handler reports the failure */ });
      child.stdin.end(mail.message, 'utf8');
    }
  });
}

function localMailStatus() {
  return {
    available: localFormMailAvailable(),
    transport: localFormMailAvailable() ? 'sendmail' : 'formsubmit',
    configured: localMailConfigured()
  };
}

function prefersLocalMailForRelay(formSubmitUrl) {
  const transport = String(env.PUBLIC_FORM_MAIL_TRANSPORT || 'auto').toLowerCase();
  if (transport === 'sendmail') return localFormMailAvailable();
  if (transport === 'formsubmit' || transport === 'off' || transport === 'disabled') return false;
  /* In non-production, an explicit non-FormSubmit mock URL means tests want
   * the mock relay used, even if the developer machine has sendmail. */
  if (env.NODE_ENV !== 'production' && !FORM_SUBMIT_ORIGIN.test(String(formSubmitUrl || ''))) return false;
  return localFormMailAvailable();
}

module.exports = {
  buildFormEmail,
  sendLocalFormEmail,
  localFormMailAvailable,
  localMailStatus,
  prefersLocalMailForRelay
};
