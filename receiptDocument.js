'use strict';

/**
 * User-friendly deposit receipt documents.
 *
 * Receipts are real PDFs (or plain text) with a readable reference-based
 * filename such as "SchoolarHub-Receipt-NP-ABC123-1A2B3C4D5E.pdf" - never an
 * HTML page and never a raw provider UUID.
 */

function formatMoney(value, currency) {
  var amount = Number(value || 0);
  return (currency || 'UGX') + ' ' + amount.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatDate(value) {
  var date = value ? new Date(value) : new Date();
  if (!date || isNaN(date.getTime())) return 'Unknown';
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function safeAscii(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function friendlyReference(payment) {
  return String((payment && payment.reference_id) || 'receipt').trim();
}

function friendlyReceiptFilename(payment, extension) {
  var ref = friendlyReference(payment).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!ref) ref = 'receipt';
  var ext = String(extension || 'pdf').replace(/^\./, '').toLowerCase() === 'txt' ? 'txt' : 'pdf';
  return 'SchoolarHub-Receipt-' + ref + '.' + ext;
}

function receiptLines(data) {
  var currency = String(data.currency || 'UGX').toUpperCase();
  var lines = [];
  lines.push({ text: 'Schoolar Hub UG', bold: true, size: 20 });
  lines.push({ text: 'Official Wallet Deposit Receipt', bold: true, size: 13 });
  lines.push({ text: ' ', size: 8 });
  lines.push({ text: 'Receipt reference: ' + safeAscii(data.reference), bold: true, size: 11 });
  lines.push({ text: 'Status: ' + (data.credited ? 'PAID - WALLET CREDITED' : safeAscii(data.status || 'PENDING')), size: 10 });
  lines.push({ text: 'Date: ' + formatDate(data.completedAt || data.createdAt), size: 10 });
  lines.push({ text: 'Account: ' + safeAscii(data.accountName || 'Account'), size: 10 });
  if (data.provider) lines.push({ text: 'Payment provider: ' + safeAscii(data.provider), size: 10 });
  if (data.transactionId) lines.push({ text: 'Provider transaction: ' + safeAscii(data.transactionId), size: 10 });
  lines.push({ text: ' ', size: 8 });
  lines.push({ text: 'Amount paid: ' + formatMoney(data.amount, currency), bold: true, size: 12 });
  lines.push({ text: 'Developer fee (' + (data.feePercent !== undefined ? data.feePercent : 8) + '%): ' + formatMoney(data.fee, currency), size: 10 });
  lines.push({ text: 'Net amount credited to wallet: ' + formatMoney(data.netAmount, currency), bold: true, size: 12 });
  lines.push({ text: 'Wallet play balance after credit: ' + formatMoney(data.newBalance, currency), size: 10 });
  lines.push({ text: ' ', size: 8 });
  lines.push({ text: 'This receipt confirms a completed ' + (data.provider ? safeAscii(data.provider) : 'payment provider') + ' deposit on Schoolar Hub UG.', size: 9 });
  lines.push({ text: 'Keep this reference for any support request: ' + safeAscii(data.reference), size: 9 });
  lines.push({ text: 'Support: schoolarhubug@gmail.com | https://schoolarhubug.com', size: 9 });
  return lines;
}

function buildReceiptText(data) {
  return receiptLines(data).map(function (line) { return line.text; }).join('\r\n') + '\r\n';
}

function pdfEscape(text) {
  return safeAscii(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildReceiptPdf(data) {
  var lines = receiptLines(data);
  var ops = [];
  var y = 796;
  lines.forEach(function (line) {
    var size = line.size || 10;
    var font = line.bold ? 'F2' : 'F1';
    y -= (line.text === ' ' ? 8 : Math.ceil(size * 1.45));
    ops.push('BT /' + font + ' ' + size + ' Tf 56 ' + y + ' Td (' + pdfEscape(line.text) + ') Tj ET');
    if (y < 60) y = 796;
  });
  var content = ops.join('\n') + '\n';

  var objects = [];
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  objects.push('<< /Length ' + Buffer.byteLength(content, 'ascii') + ' >>\nstream\n' + content + 'endstream');

  var chunks = ['%PDF-1.4\n'];
  var offsets = [0];
  var position = Buffer.byteLength(chunks[0], 'ascii');
  objects.forEach(function (body, index) {
    offsets.push(position);
    var chunk = (index + 1) + ' 0 obj\n' + body + '\nendobj\n';
    chunks.push(chunk);
    position += Buffer.byteLength(chunk, 'ascii');
  });
  var xrefPosition = position;
  var xref = ['xref\n0 ' + (objects.length + 1) + '\n'];
  xref.push('0000000000 65535 f \n');
  for (var i = 1; i < offsets.length; i += 1) {
    xref.push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
  }
  xref.push('trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\n');
  xref.push('startxref\n' + xrefPosition + '\n%%EOF\n');
  chunks.push(xref.join(''));
  return Buffer.from(chunks.join(''), 'ascii');
}

module.exports = {
  buildReceiptPdf: buildReceiptPdf,
  buildReceiptText: buildReceiptText,
  friendlyReceiptFilename: friendlyReceiptFilename
};
