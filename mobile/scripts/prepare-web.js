#!/usr/bin/env node
'use strict';

/*
 * Build the offline-capable web bundle bundled inside the Android and iOS app.
 *
 * The app uses the same pages, JavaScript and CSS as https://schoolarhubug.com
 * (so the mobile app and website stay visually identical). The only change is
 * an injected mobile-init.js script that:
 *   1. routes API calls to the live Schoolar Hub UG backend, and
 *   2. caches successful GET responses so the app still opens with saved data
 *      when the phone has no internet connection.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const WWW_DIR = path.join(ROOT, 'www');
const MOBILE_INIT_SRC = path.join(ROOT, 'src', 'mobile-init.js');

function fail(message) {
  console.error('[prepare-web] ' + message);
  process.exit(1);
}

if (!fs.existsSync(PUBLIC_DIR)) fail('Could not find website folder: ' + PUBLIC_DIR);
if (!fs.existsSync(MOBILE_INIT_SRC)) fail('Could not find mobile script: ' + MOBILE_INIT_SRC);

fs.rmSync(WWW_DIR, { recursive: true, force: true });
fs.mkdirSync(WWW_DIR, { recursive: true });
fs.cpSync(PUBLIC_DIR, WWW_DIR, { recursive: true });
fs.copyFileSync(MOBILE_INIT_SRC, path.join(WWW_DIR, 'mobile-init.js'));

const injectedTag = '<script src="mobile-init.js"></script>';
const appScriptPattern = /<script\s+src="\/?app\.js(?:\?[^"]*)?"><\/script>/g;
let injected = 0;

for (const name of fs.readdirSync(WWW_DIR)) {
  if (!name.toLowerCase().endsWith('.html')) continue;
  const filePath = path.join(WWW_DIR, name);
  const original = fs.readFileSync(filePath, 'utf8');
  if (!appScriptPattern.test(original)) continue;
  appScriptPattern.lastIndex = 0;
  const updated = original.replace(appScriptPattern, injectedTag + '\n$&');
  fs.writeFileSync(filePath, updated, 'utf8');
  injected += 1;
}

if (injected === 0) fail('No HTML page with app.js was found to inject mobile-init.js into.');
console.log('[prepare-web] Copied website to ' + WWW_DIR + ' and injected mobile-init.js into ' + injected + ' page(s).');
