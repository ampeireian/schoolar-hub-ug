/* Schoolar Hub UG mobile runtime.
 *
 * Runs only inside the Capacitor Android/iOS app. It keeps the bundled pages
 * working without internet by:
 *   - sending /api/* calls to the live Schoolar Hub UG backend;
 *   - caching successful GET JSON responses on the device;
 *   - serving the last saved response when the phone is offline;
 *   - showing an unobtrusive offline / back-online status bar.
 *
 * Mutations (login, profile edits, payments, messages, etc.) always require a
 * connection and fail with a clear message rather than pretending to succeed.
 */
(function () {
  'use strict';

  if (window.__schoolarMobileInit) return;

  var cap = window.Capacitor;
  var isNative = !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  if (!isNative) return;

  window.__schoolarMobileInit = true;

  var API_ORIGIN = 'https://schoolarhubug.com';
  var CACHE_PREFIX = 'schoolarMobileCache:v1:';
  var MAX_CACHE_ENTRIES = 180;
  var MAX_CACHE_CHARS = 3500000;
  var MAX_ENTRY_CHARS = 500000;

  var nativeFetch = window.fetch.bind(window);
  var bannerEl = null;
  var bannerTextEl = null;
  var bannerHideTimer = null;
  var offlineVisible = false;

  /* ------------------------------------------------------------------ */
  /* Cache helpers                                                       */
  /* ------------------------------------------------------------------ */

  function sessionFingerprint() {
    try {
      var token = localStorage.getItem('schoolarToken') || '';
      var rawUser = localStorage.getItem('schoolarUser');
      var user = rawUser ? JSON.parse(rawUser) : null;
      var who = user && user.id ? [user.id, user.role || '', user.school_code || ''].join(':') : 'anon';
      return who + ':' + (token ? token.slice(-12) : 'none');
    } catch (e) {
      return 'anon:none';
    }
  }

  function cacheKeyFor(apiUrl) {
    return CACHE_PREFIX + encodeURIComponent(sessionFingerprint()) + ':' + apiUrl;
  }

  function cacheEntries() {
    var list = [];
    try {
      for (var i = 0; i < localStorage.length; i += 1) {
        var key = localStorage.key(i);
        if (!key || key.indexOf(CACHE_PREFIX) !== 0) continue;
        var entry = null;
        try { entry = JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { entry = null; }
        if (entry && typeof entry.body === 'string') {
          list.push({ key: key, ts: Number(entry.ts) || 0, size: entry.body.length + 200 });
        } else {
          try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
        }
      }
    } catch (e) { /* ignore */ }
    list.sort(function (a, b) { return a.ts - b.ts; });
    return list;
  }

  function pruneCache(extraOver, incomingCount) {
    var entries = cacheEntries();
    var total = entries.reduce(function (sum, item) { return sum + item.size; }, 0);
    var remaining = entries.length;
    var incoming = incomingCount || 0;
    for (var i = 0; i < entries.length; i += 1) {
      if (remaining + incoming <= MAX_CACHE_ENTRIES && total + (extraOver || 0) <= MAX_CACHE_CHARS) break;
      try { localStorage.removeItem(entries[i].key); } catch (e) { /* ignore */ }
      total -= entries[i].size;
      remaining -= 1;
    }
  }

  function cacheGet(apiUrl) {
    try {
      var raw = localStorage.getItem(cacheKeyFor(apiUrl));
      if (!raw) return null;
      var entry = JSON.parse(raw);
      if (!entry || typeof entry.body !== 'string') return null;
      return entry;
    } catch (e) {
      return null;
    }
  }

  function cacheSet(apiUrl, res, body) {
    if (typeof body !== 'string' || !body || body.length > MAX_ENTRY_CHARS) return;
    var contentType = '';
    try { contentType = res.headers.get('Content-Type') || ''; } catch (e) { contentType = ''; }
    if (!/json/i.test(contentType) && !/^[\s]*[\[{]/.test(body)) return;
    var entry = {
      ts: Date.now(),
      status: res.status || 200,
      contentType: contentType || 'application/json; charset=utf-8',
      body: body
    };
    var serialized = JSON.stringify(entry);
    var key = cacheKeyFor(apiUrl);
    try {
      var existing = localStorage.getItem(key);
      if (existing && existing.length > entry.body.length + 200) {
        /* overwrite anyway; existing is about to be replaced */
      }
      if (!existing) pruneCache(serialized.length, 1);
      localStorage.setItem(key, serialized);
    } catch (e) {
      pruneCache(serialized.length + 4000, 1);
      try { localStorage.setItem(key, serialized); } catch (e2) { /* storage full: keep app working */ }
    }
  }

  function clearCache() {
    var entries = cacheEntries();
    entries.forEach(function (item) {
      try { localStorage.removeItem(item.key); } catch (e) { /* ignore */ }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Offline status banner                                               */
  /* ------------------------------------------------------------------ */

  function injectBannerStyles() {
    if (document.getElementById('schoolar-mobile-banner-style')) return;
    var style = document.createElement('style');
    style.id = 'schoolar-mobile-banner-style';
    style.textContent =
      '#schoolar-mobile-banner{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:2147483647;display:none;align-items:center;justify-content:center;gap:8px;padding:11px 16px;border-radius:12px;background:#7c2d12;color:#fff;font:600 13px/1.35 "Segoe UI",system-ui,-apple-system,sans-serif;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.28);pointer-events:none;}' +
      '#schoolar-mobile-banner.is-visible{display:flex;}' +
      '#schoolar-mobile-banner.is-online{background:#0f6b4f;}' +
      '#schoolar-mobile-banner .schoolar-mobile-banner-dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:#fbbf24;}' +
      '#schoolar-mobile-banner.is-online .schoolar-mobile-banner-dot{background:#86efac;}' +
      'body.schoolar-mobile-banner-on{padding-bottom:64px;}';
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureBanner() {
    if (bannerEl) return bannerEl;
    if (!document.body) return null;
    var existing = document.getElementById('schoolar-mobile-banner');
    if (existing) {
      bannerEl = existing;
      bannerTextEl = existing.querySelector('.schoolar-mobile-banner-text');
      return bannerEl;
    }
    bannerEl = document.createElement('div');
    bannerEl.id = 'schoolar-mobile-banner';
    bannerEl.setAttribute('role', 'status');
    bannerEl.setAttribute('aria-live', 'polite');
    var dot = document.createElement('span');
    dot.className = 'schoolar-mobile-banner-dot';
    dot.setAttribute('aria-hidden', 'true');
    bannerTextEl = document.createElement('span');
    bannerTextEl.className = 'schoolar-mobile-banner-text';
    bannerEl.appendChild(dot);
    bannerEl.appendChild(bannerTextEl);
    document.body.appendChild(bannerEl);
    return bannerEl;
  }

  function setBanner(message, online) {
    if (!document.body) return;
    injectBannerStyles();
    var el = ensureBanner();
    if (!el) return;
    bannerTextEl.textContent = message;
    el.classList.add('is-visible');
    el.classList.toggle('is-online', !!online);
    if (online) document.body.classList.remove('schoolar-mobile-banner-on');
    else document.body.classList.add('schoolar-mobile-banner-on');
    offlineVisible = !online;
  }

  function clearBannerTimer() {
    if (bannerHideTimer) { window.clearTimeout(bannerHideTimer); bannerHideTimer = null; }
  }

  function formatSyncTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '';
    }
  }

  function showOfflineBanner(cachedTs) {
    if (bannerHideTimer) { clearBannerTimer(); }
    if (cachedTs) setBanner('Offline - showing saved data synced at ' + formatSyncTime(cachedTs) + '.', false);
    else setBanner('Offline - saved data will appear after you reconnect and open this screen once.', false);
  }

  function showBackOnline() {
    if (!offlineVisible && !bannerEl) return;
    clearBannerTimer();
    setBanner('Back online - syncing latest data.', true);
    bannerHideTimer = window.setTimeout(function () {
      if (bannerEl) bannerEl.classList.remove('is-visible');
      if (document.body) document.body.classList.remove('schoolar-mobile-banner-on');
      offlineVisible = false;
      bannerHideTimer = null;
    }, 1800);
  }

  /* ------------------------------------------------------------------ */
  /* Fetch wrapper                                                       */
  /* ------------------------------------------------------------------ */

  function resolveApiUrl(raw) {
    if (!raw) return null;
    var url;
    try { url = new URL(String(raw), window.location.href); } catch (e) { return null; }
    var isLocalApi = url.origin === window.location.origin && /^\/api(?:\/|$)/.test(url.pathname);
    var isProdApi = /^https?:$/.test(url.protocol) && /^([a-z0-9-]+\.)?schoolarhubug\.com$/i.test(url.hostname) && /^\/api(?:\/|$)/.test(url.pathname);
    if (!isLocalApi && !isProdApi) return null;
    return API_ORIGIN + url.pathname + url.search;
  }

  function offlineErrorResponse(status, message) {
    return new Response(JSON.stringify({ error: message }), {
      status: status || 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Schoolar-Offline': '1' }
    });
  }

  function cachedResponse(entry) {
    return new Response(entry.body, {
      status: entry.status || 200,
      headers: {
        'Content-Type': entry.contentType || 'application/json; charset=utf-8',
        'X-Schoolar-Offline-Cache': '1',
        'X-Schoolar-Cache-Time': String(entry.ts || '')
      }
    });
  }

  function isGet(init, input) {
    var method = (init && init.method) || (input && input.method) || 'GET';
    return String(method).toUpperCase() === 'GET';
  }

  /* ------------------------------------------------------------------ */
  /* Raw binary uploads (payment receipts)                               */
  /*                                                                     */
  /* CapacitorHttp's fetch shim in Capacitor 6 does not preserve raw     */
  /* ArrayBuffer/Blob bodies (it JSON-serialises them), which would      */
  /* corrupt receipt images before they reach the server. Both the       */
  /* Android and iOS CapacitorHttp plugins support raw bytes when passed */
  /* as base64 with dataType "file", so binary uploads go through that   */
  /* bridge directly and are wrapped back into a normal Response.        */
  /* ------------------------------------------------------------------ */

  function isBinaryBody(body) {
    if (!body) return false;
    if (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) return true;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
    return false;
  }

  function readBlobBuffer(blob) {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(reader.error || new Error('Could not read file.')); };
      reader.readAsArrayBuffer(blob);
    });
  }

  async function bodyToBytes(body) {
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return new Uint8Array(await readBlobBuffer(body));
    }
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    throw new TypeError('Unsupported binary request body.');
  }

  function bytesToBase64(bytes) {
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function headersToObject(init) {
    var out = {};
    if (!init || !init.headers) return out;
    try {
      new Headers(init.headers).forEach(function (value, key) { out[key] = value; });
    } catch (e) {
      if (typeof init.headers === 'object') {
        Object.keys(init.headers).forEach(function (key) { out[key] = String(init.headers[key]); });
      }
    }
    return out;
  }

  function callNativeHttp(payload) {
    if (cap && typeof cap.nativePromise === 'function') {
      return cap.nativePromise('CapacitorHttp', 'request', payload);
    }
    if (cap && cap.Plugins && cap.Plugins.CapacitorHttp && typeof cap.Plugins.CapacitorHttp.request === 'function') {
      return cap.Plugins.CapacitorHttp.request(payload);
    }
    return Promise.reject(new Error('Native HTTP bridge is unavailable.'));
  }

  function nativeHttpResponse(result) {
    if (!result) throw new Error('Empty native HTTP response.');
    var status = Number(result.status);
    if (!isFinite(status) || status < 100 || status > 599) throw new Error('Native HTTP request failed.');
    var raw = result.data;
    var text;
    if (typeof raw === 'string') text = raw;
    else if (raw === null || raw === undefined) text = '';
    else if (typeof raw === 'object') {
      try { text = JSON.stringify(raw); } catch (e) { text = String(raw); }
    } else text = String(raw);
    var headers = new Headers();
    var incoming = result.headers || {};
    Object.keys(incoming).forEach(function (key) {
      try { headers.set(key, String(incoming[key])); } catch (e) { /* skip invalid header */ }
    });
    if (!headers.has('Content-Type') && /^\s*[\[{]/.test(text)) {
      headers.set('Content-Type', 'application/json; charset=utf-8');
    }
    var noBody = status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
    var res = new Response(noBody ? null : text, { status: status, headers: headers });
    if (result.url) {
      try { Object.defineProperty(res, 'url', { value: String(result.url) }); } catch (e) { /* ignore */ }
    }
    return res;
  }

  async function binaryNativeFetch(apiUrl, init) {
    var method = String((init && init.method) || 'POST').toUpperCase();
    var bytes = await bodyToBytes(init && init.body);
    var payload = {
      url: apiUrl,
      method: method,
      data: bytesToBase64(bytes),
      dataType: 'file',
      headers: headersToObject(init),
      responseType: 'text'
    };
    var result = await callNativeHttp(payload);
    return nativeHttpResponse(result);
  }

  async function mobileFetch(input, init) {
    var rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : String(input || ''));
    var apiUrl = resolveApiUrl(rawUrl);

    if (!apiUrl) return nativeFetch(input, init);

    var get = isGet(init, input);
    var useBinaryNative = !get && isBinaryBody(init && init.body);

    try {
      var res = useBinaryNative ? await binaryNativeFetch(apiUrl, init) : await nativeFetch(apiUrl, init);
      if (get && res && res.ok) {
        try {
          var bodyPromise = typeof res.clone === 'function'
            ? res.clone().text()
            : null;
          if (bodyPromise) {
            bodyPromise.then(function (body) { cacheSet(apiUrl, res, body); }).catch(function () { /* ignore */ });
          }
        } catch (e) { /* cache is best-effort */ }
      }
      if (offlineVisible && res) showBackOnline();
      return res;
    } catch (err) {
      if (get) {
        var cached = cacheGet(apiUrl);
        if (cached) {
          showOfflineBanner(cached.ts);
          return cachedResponse(cached);
        }
        showOfflineBanner(0);
        return offlineErrorResponse(503, 'You are offline and this screen has not been saved on this device yet. Reconnect to the internet and open it once to save it.');
      }
      showOfflineBanner(0);
      return offlineErrorResponse(503, 'You are offline. This change was not saved. Reconnect to the internet and try again.');
    }
  }

  window.fetch = mobileFetch;

  window.addEventListener('offline', function () {
    showOfflineBanner(0);
  });
  window.addEventListener('online', function () {
    if (offlineVisible) showBackOnline();
  });

  window.SchoolarMobile = {
    apiOrigin: API_ORIGIN,
    isNative: true,
    clearCache: clearCache
  };

  if (navigator.onLine === false) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { showOfflineBanner(0); });
    } else {
      showOfflineBanner(0);
    }
  }
})();
