'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const WWW = path.resolve(__dirname, '..', 'www');
const MOCK_RUNTIME = path.resolve(__dirname, 'mock-runtime.js');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function createServer() {
  return http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); }
    catch (e) { res.writeHead(400); res.end('Bad request'); return; }
    if (pathname === '/__mock-runtime.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(MOCK_RUNTIME));
      return;
    }
    if (pathname === '/') pathname = '/index.html';
    const filePath = path.resolve(WWW, '.' + pathname);
    if (!filePath.startsWith(WWW + path.sep) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    let body = fs.readFileSync(filePath);
    if (ext === '.html') {
      const injected = body.toString('utf8').replace('<script src="mobile-init.js"></script>', '<script src="/__mock-runtime.js"></script>\n<script src="mobile-init.js"></script>');
      body = Buffer.from(injected, 'utf8');
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  });
}

module.exports = { createServer };
