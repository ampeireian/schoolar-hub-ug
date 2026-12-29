'use strict';

/**
 * Payment-receipt scanner.
 *
 * Reads a parent's uploaded receipt (plain text, HTML, PDF or image) and
 * extracts candidate payment-reference strings so the caller can match them
 * against the server-owned payments table. NardoPay downloads receipts as
 * standalone HTML pages with a UUID reference, so HTML receipts are parsed as
 * text and never rendered or echoed back.
 *
 * Text/HTML/PDF receipts are parsed directly. Images are OCR'd with tesseract.js
 * when installed (optional at runtime so the server still boots without it;
 * an image upload then returns a clear "could not scan" error).
 *
 * This module never decides whether to credit a wallet. Reference matching,
 * ownership checks and reuse rejection stay in routes/payment.js.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const MAX_SCAN_TEXT = 20000;
const OCR_TIMEOUT_MS = parseInt(process.env.RECEIPT_OCR_TIMEOUT_MS || '45000', 10) || 45000;

const ALLOWED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/html',
  'application/xhtml+xml'
];

function normalizeMime(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

/**
 * Verify the uploaded bytes match the declared receipt type. Rejects HTML or
 * executable content disguised as an image/PDF.
 */
function detectFileType(buffer, declaredMime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const declared = normalizeMime(declaredMime);
  if (ALLOWED_MIME_TYPES.indexOf(declared) === -1) return null;

  if (declared === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 ? 'image/png' : null;
  }
  if (declared === 'image/jpeg' || declared === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff ? 'image/jpeg' : null;
  }
  if (declared === 'image/webp') {
    const riff = buffer.slice(0, 4).toString('ascii') === 'RIFF';
    const webp = buffer.slice(8, 12).toString('ascii') === 'WEBP';
    return riff && webp ? 'image/webp' : null;
  }
  if (declared === 'application/pdf') {
    return buffer.slice(0, 5).toString('ascii') === '%PDF-' ? 'application/pdf' : null;
  }
  if (declared === 'text/plain') {
    /* Plain text receipts must not start with markup that could be rendered
     * as HTML if ever echoed; the scanner only reads it as text. */
    const head = buffer.slice(0, 512).toString('utf8').trim().toLowerCase();
    if (head.indexOf('<html') === 0 || head.indexOf('<!doctype') === 0 || head.indexOf('<script') === 0) return null;
    return 'text/plain';
  }
  if (declared === 'text/html' || declared === 'application/xhtml+xml') {
    /* NardoPay downloads its receipts as standalone HTML files. Accept real
     * HTML documents only (not random binary bytes declared as HTML); the
     * content is stripped to plain text and never rendered or saved. */
    const head = buffer.slice(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trim().toLowerCase();
    if (head.indexOf('<!doctype html') === 0 || head.indexOf('<html') === 0 ||
        head.indexOf('<html') !== -1 || head.indexOf('<body') !== -1) {
      return 'text/html';
    }
    return null;
  }
  return null;
}

function decodeHtmlEntities(value) {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ndash: '-', mdash: '-', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"',
    hellip: '...', copy: '(c)', reg: '(R)', trade: 'TM'
  };
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, function (match, entity) {
    const lower = entity.toLowerCase();
    if (lower.charAt(0) === '#') {
      const isHex = lower.charAt(1) === 'x';
      const code = parseInt(lower.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch (e) { return ' '; }
      }
      return ' ';
    }
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : ' ';
  });
}

/**
 * Convert an HTML receipt (such as a NardoPay downloaded receipt) into plain
 * text for reference scanning. Removes scripts/styles/comments and tags,
 * decodes entities, and keeps block/cell boundaries on separate lines.
 * Never returns markup.
 */
function extractHtmlText(input) {
  let raw = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  raw = raw.replace(/^\uFEFF/, '').slice(0, 400000);
  raw = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|tr|li|h[1-6]|section|article|header|footer|table|title|body)\s*>/gi, '\n')
    .replace(/<\s*(td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(raw)
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '')
    .split('\n')
    .map(function (line) { return line.replace(/[ \t\f\v]+/g, ' ').trim(); })
    .filter(Boolean)
    .join('\n');
  return text.slice(0, MAX_SCAN_TEXT);
}

function normalizeReferenceToken(value) {
  return String(value || '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .trim();
}

function looksLikeReference(token) {
  const t = String(token || '');
  if (t.length < 6 || t.length > 80) return false;
  if (!/[A-Za-z]/.test(t) || !/[0-9]/.test(t)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(t)) return false;
  return true;
}

/**
 * Extract candidate payment references from free text (receipt OCR text,
 * HTML/PDF text, etc.). Ordered: NP- deposit references first, then
 * NardoPay UUID references (shown as "Reference" on the dashboard and
 * receipts), then other hyphen/underscore reference-like tokens.
 */
function extractReferenceCandidates(input) {
  const rawText = String(input || '');
  if (!rawText.trim()) return [];
  const text = rawText.slice(0, MAX_SCAN_TEXT);
  const found = [];
  const seen = {};
  function push(token) {
    const cleaned = normalizeReferenceToken(token);
    if (!cleaned) return;
    const key = cleaned.toUpperCase();
    if (seen[key]) return;
    seen[key] = true;
    found.push(cleaned);
  }

  /* Schoolar Hub / NardoPay deposit references: NP-<base36>-<hex>.
   * PandoraPay deposit references: PP-<base36>-<hex>. OCR sometimes
   * reads the hyphens as en/em dashes or spaces. */
  const npRe = /\bNP\s*[-\u2010-\u2015\u2212]\s*[A-Z0-9]{3,}\s*[-\u2010-\u2015\u2212]\s*[A-Z0-9]{4,}\b/gi;
  const ppRe = /\bPP\s*[-\u2010-\u2015\u2212]\s*[A-Z0-9]{3,}\s*[-\u2010-\u2015\u2212]\s*[A-Z0-9]{4,}\b/gi;
  let m;
  while ((m = npRe.exec(text))) push(m[0].replace(/[\u2010-\u2015\u2212]/g, '-'));
  while ((m = ppRe.exec(text))) push(m[0].replace(/[\u2010-\u2015\u2212]/g, '-'));

  /* NardoPay UUID references (dashboard "Reference" and downloaded receipts).
   * Extract the full UUID as one token, allowing OCR to split it across
   * newlines/extra spaces. Hyphens are normalized to ASCII "-". */
  const normalized = text
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s*_\s*/g, '_');
  const uuidRe = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  while ((m = uuidRe.exec(normalized))) push(m[0]);

  /* Generic hyphenated / underscored tokens (NardoPay transaction IDs, etc.). */
  const genericRe = /\b[A-Za-z0-9]{2,}(?:[-_][A-Za-z0-9]{2,}){1,4}\b/g;
  while ((m = genericRe.exec(normalized))) {
    if (looksLikeReference(m[0])) push(m[0]);
  }

  /* Also collect long standalone alphanumeric tokens (provider transaction
   * IDs without separators) that contain letters and digits. */
  const tokenRe = /\b[A-Za-z0-9]{10,64}\b/g;
  while ((m = tokenRe.exec(normalized))) {
    if (looksLikeReference(m[0])) push(m[0]);
  }

  /* Drop fragments that are just part of a longer reference we already found
   * (e.g. "19BC8A4336" from "NP-MY5UJ9WK-19BC8A4336"). */
  const filtered = found.filter(function (candidate, index) {
    const upper = candidate.toUpperCase();
    return !found.some(function (other, otherIndex) {
      if (otherIndex === index) return false;
      const otherUpper = other.toUpperCase();
      return otherUpper.length > upper.length && otherUpper.indexOf(upper) !== -1;
    });
  });

  return filtered.slice(0, 40);
}

function decodePdfLiteral(token) {
  return String(token || '')
    .replace(/^\(|\)$/g, '')
    .replace(/\\([nrtbf()\\])/g, function (_, ch) {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      if (ch === 'b') return '\b';
      if (ch === 'f') return '\f';
      return ch;
    })
    .replace(/\\([0-7]{1,3})/g, function (_, oct) { return String.fromCharCode(parseInt(oct, 8)); });
}

/**
 * Best-effort PDF text extraction for receipt PDFs. Handles uncompressed and
 * FlateDecode content streams and simple (text) Tj/TJ operators.
 */
function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const chunks = [];
  const streamRe = /stream\r?\n?([\s\S]*?)\r?\n?endstream/g;
  let match;
  while ((match = streamRe.exec(raw))) {
    const headerSlice = raw.slice(Math.max(0, match.index - 600), match.index);
    let data = Buffer.from(match[1], 'latin1');
    if (/FlateDecode/i.test(headerSlice)) {
      try {
        data = zlib.inflateSync(data);
      } catch (err) {
        try { data = zlib.inflateRawSync(data); } catch (err2) { continue; }
      }
    }
    const content = data.toString('latin1');
    const parts = [];
    const literalRe = /\((?:\\.|[^\\()])*\)/g;
    let lm;
    while ((lm = literalRe.exec(content))) parts.push(decodePdfLiteral(lm[0]));
    /* Hex strings <...> used by some receipt generators. */
    const hexRe = /<([0-9A-Fa-f]{6,})>/g;
    let hm;
    while ((hm = hexRe.exec(content))) {
      try {
        const hex = hm[1];
        const bytes = Buffer.from(hex, 'hex');
        const txt = bytes.toString(bytes.length % 2 === 1 ? 'utf16le' : 'latin1').replace(/\u0000/g, '');
        if (/[A-Za-z]/.test(txt)) parts.push(txt);
      } catch (e) { /* ignore undecodable hex strings */ }
    }
    if (parts.length) chunks.push(parts.join(' '));
  }
  if (!chunks.length) {
    /* Fallback: pull literal strings straight out of the file. */
    const parts = [];
    const literalRe = /\((?:\\.|[^\\()]){4,}\)/g;
    let lm;
    while ((lm = literalRe.exec(raw))) parts.push(decodePdfLiteral(lm[0]));
    if (parts.length) chunks.push(parts.join(' '));
  }
  return chunks.join('\n').slice(0, MAX_SCAN_TEXT);
}

async function ocrImage(buffer, mime) {
  let tesseract;
  try {
    tesseract = require('tesseract.js');
  } catch (err) {
    return { text: '', available: false, error: 'OCR engine is not installed on this server.' };
  }
  let worker = null;
  let timer = null;
  let finished = false;
  function terminateWorker() {
    const w = worker;
    worker = null;
    if (!w) return Promise.resolve();
    return Promise.race([
      w.terminate().catch(function () { return null; }),
      new Promise(function (resolve) { setTimeout(resolve, 2000); })
    ]);
  }
  try {
    const cachePath = path.join(os.tmpdir(), 'schoolar-ocr-cache');
    try { fs.mkdirSync(cachePath, { recursive: true }); } catch (e) { /* ignore */ }
    const work = (async function () {
      const w = await tesseract.createWorker('eng', 1, { cachePath: cachePath });
      /* If the request already timed out while the worker was starting, do
       * not leave the worker or its thread alive. */
      if (finished) {
        try { await w.terminate(); } catch (e) { /* ignore */ }
        return '';
      }
      worker = w;
      const result = await w.recognize(buffer, { mime: mime || undefined });
      return (result && result.data && result.data.text) || '';
    })();
    const timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error('Receipt scan timed out.')); }, OCR_TIMEOUT_MS);
    });
    const text = await Promise.race([work, timeout]);
    return { text: String(text || ''), available: true, error: null };
  } catch (err) {
    return { text: '', available: true, error: (err && err.message) || 'Receipt scan failed.' };
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    await terminateWorker();
  }
}

/**
 * Scan a receipt buffer and return extracted text plus reference candidates.
 * @param {{ buffer: Buffer, mime: string }} input
 * @returns {Promise<{ candidates: string[], text: string, source: string, ocrAvailable: boolean, error: string|null }>}
 */
async function scanReceipt(input) {
  const buffer = input && input.buffer;
  const mime = normalizeMime(input && input.mime);
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return { candidates: [], text: '', source: 'none', ocrAvailable: true, error: 'Empty receipt file.' };
  }

  let text = '';
  let source = 'none';
  let ocrAvailable = true;
  let error = null;

  if (mime === 'text/plain') {
    text = buffer.toString('utf8').slice(0, MAX_SCAN_TEXT);
    source = 'text';
  } else if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    /* NardoPay downloads standalone HTML receipts. Strip markup so only the
     * visible text (Reference, amounts, etc.) is scanned; the HTML is never
     * echoed back or stored. */
    text = extractHtmlText(buffer).slice(0, MAX_SCAN_TEXT);
    source = 'html';
  } else if (mime === 'application/pdf') {
    text = extractPdfText(buffer).slice(0, MAX_SCAN_TEXT);
    source = 'pdf';
  } else if (mime.indexOf('image/') === 0) {
    const ocr = await ocrImage(buffer, mime);
    text = String(ocr.text || '').slice(0, MAX_SCAN_TEXT);
    source = ocr.text ? 'ocr' : 'none';
    ocrAvailable = ocr.available;
    error = ocr.error || null;
  } else {
    error = 'Unsupported receipt file type.';
  }

  /* Candidates come from the receipt's actual content only. The filename is
   * never trusted as proof of a reference: renaming a file must not bypass
   * scanning. */
  const candidates = extractReferenceCandidates(text);
  return { candidates: candidates, text: text, source: source, ocrAvailable: ocrAvailable, error: error };
}

module.exports = {
  ALLOWED_MIME_TYPES,
  MAX_RECEIPT_BYTES: 6 * 1024 * 1024,
  normalizeMime,
  detectFileType,
  extractHtmlText,
  extractReferenceCandidates,
  extractPdfText,
  scanReceipt
};
