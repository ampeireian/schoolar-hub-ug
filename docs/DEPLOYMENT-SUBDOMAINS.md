# Subdomains, DNS and hosting (Jubilee Web Host + Jupita)

Schoolar Hub UG serves three public subdomains from the same Node.js app:

| Public address | Served page | Purpose |
| --- | --- | --- |
| `https://schoolarhubug.com` | `public/index.html` - the sign-in home also served at `/login.html` (plus portals, careers, support, legal pages) | Canonical apex site and all authenticated portals |
| `https://schools.schoolarhubug.com` | `public/schools.html` at `/` | Public directory of approved registered schools |
| `https://partnership.schoolarhubug.com` | `public/partnership.html` at `/` | Partnership information and application form |
| `https://payments.schoolarhubug.com` | `public/payments.html` at `/` | Payment information: deposits, UGX 5,000 term subscription, withdrawals and the 8% developer fee |

## How routing works in the app

- The app reads the `Host` header (lowercased, port stripped). For the configured `SCHOOLS_HOST`, `PARTNERSHIP_HOST` and `PAYMENTS_HOST`:
  - `/`, `/index.html`, `/schools.html` (or `/partnership.html`, `/payments.html`) serve the matching page.
  - `/api/*`, `/images/*`, `/favicon.ico` and other static asset files are served normally on the subdomain, so the page can fetch `/api/public/schools` and submit `/api/public/partnerships/application` from the same origin.
  - Any other page path (for example `/login.html`, `/student.html`, `/terms.html`) redirects (`302`) to the canonical apex `APP_BASE_URL` with the query string preserved. Authentication tokens and theme preferences stay on the apex origin.
- On the subdomain pages, navigation and login links point to the absolute apex origin (`https://schoolarhubug.com/...`). Assets and API calls use origin-relative URLs (`/style.css`, `/app.js`, `/logo.png`, `/api/...`).
- Helmet/CSP headers still apply to every response, including subdomain pages and redirects.

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_BASE_URL` | `https://schoolarhubug.com` | Canonical apex origin used for redirects and links (no trailing slash) |
| `SCHOOLS_HOST` | `schools.schoolarhubug.com` | Host header that serves the schools directory |
| `PARTNERSHIP_HOST` | `partnership.schoolarhubug.com` | Host header that serves the partnership page |
| `PAYMENTS_HOST` | `payments.schoolarhubug.com` | Host header that serves the payments page |

Set these in the app environment on production (they already default to the live values). For local checks you can keep the defaults and send `Host` headers, or set `APP_BASE_URL` to your local origin when testing redirects.

## 1. DNS (Jubilee Web Host + Jupita)

If `schoolarhubug.com` uses Jupita's nameservers (`ns1.jupita.net`, `ns2.jupita.net`), the records below are managed in the Jupita DirectAdmin DNS panel. Jubilee Web Host only needs to keep the domain pointed at Jupita's nameservers once it is live; no records need to be entered in Jubilee's DNS management screen in that case.

| Type | Name / host | Value | TTL | Notes |
| --- | --- | --- | --- | --- |
| `A` | `@` | Jupita server IPv4 (shown in the Jupita DNS panel) | 300 | Apex `schoolarhubug.com` |
| `A` or `CNAME` | `www` | Same IP, or `schoolarhubug.com` | 300 | `www.schoolarhubug.com` |
| `A` or `CNAME` | `schools` | Same IP, or `schoolarhubug.com` | 300 | `schools.schoolarhubug.com` |
| `A` or `CNAME` | `partnership` | Same IP, or `schoolarhubug.com` | 300 | `partnership.schoolarhubug.com` |
| `A` or `CNAME` | `payments` | Same IP, or `schoolarhubug.com` | 300 | `payments.schoolarhubug.com` |
| `CNAME` | `*` (optional) | `schoolarhubug.com` | 300 | Only if future subdomains should resolve automatically |

Notes:

- Keep `_acme-challenge` TXT records managed by Jupita so Let's Encrypt can auto-issue and renew certificates.
- If DNS is not hosted by Jupita, create the same records at whichever provider hosts the nameservers.
- DNS propagation can take from a few minutes up to several hours (occasionally 24–48 hours).

## 2. Deploying the app on Jupita (DirectAdmin + LiteSpeed Node.js)

### Recognising the two placeholder pages

| What you see | Meaning | Fix |
| --- | --- | --- |
| `It works! NodeJS 24.x` on every path of `https://schoolarhubug.com/` (including `/api/health` and `/login.html`) | LiteSpeed is running DirectAdmin's default starter Node.js app, not this repository's `server.js` | Upload the app files into the Node.js app root, set the startup file to `server.js`, run npm install and restart |
| `This is a placeholder for the subdomain schools.schoolarhubug.com` (and same for `partnership` / `payments`) | Each subdomain has its own static document root with a placeholder `index.html`; requests never reach the main Node.js app | Make the subdomains domain pointers/aliases of `schoolarhubug.com`, or run `scripts/setup-directadmin-subdomains.sh` (see Step 5 Option B) to serve the proper page and proxy `/api/*` |

The `LiteSpeed applies application restarts through restart.txt; activation is deferred and is not verified by the Passenger API` message is informational, not an error.

### Step 1 — Upload the application files

The app root for the apex domain is normally `/home/schoolar/domains/schoolarhubug.com/public_html/`.

> **Important — DirectAdmin Application root is relative to `/home/schoolar`.** When the application files are in `/home/schoolar/domains/schoolarhubug.com/public_html/`, the Node.js Selector **Application root** must be `domains/schoolarhubug.com/public_html` — **not** `public_html`. Entering `public_html` points Passenger at `/home/schoolar/public_html`, so it keeps serving the default starter app (`It works! NodeJS 24.x`) while your files sit unused in the domain's `public_html`.

- **Zip upload:** build a deployment zip of the repository (everything except `.git`, `node_modules` and `.env`), upload it with DirectAdmin **File Manager** into the application root and extract it there. The zip excludes `.env`, so an existing production `.env` is not overwritten.
- **Git (if Terminal/SSH is available):** clone or pull the repository into the application root.

Confirm these exist directly in the app root: `server.js`, `package.json`, `package-lock.json`, `config/`, `routes/`, `middleware/`, `public/`.

> **Important — remove stray copies of `public/` files from the app root.** DirectAdmin/LiteSpeed serves any file that exists in the application root directly, before the Node.js app. The live app root currently contains duplicate copies of every file from `public/` (`index.html`, `login.html`, `app.js`, `style.css`, `logo.png`, `images/`, etc.) next to the real `public/` folder. Those duplicates bypass Express: changes under `public/` are ignored, Helmet CSP headers are missing, and subdomain redirects are skipped. Back them up and remove them from the app root (never from inside `public/`):
>
> ```bash
> cd /home/schoolar/domains/schoolarhubug.com/public_html
> mkdir -p ~/schoolar-root-copies-backup
> cp -a -- admin.html app.js careers.html data-protection.html favicon.svg finance.html images index.html login.html logo.png parent.html partnership.html payments.html privacy.html school-admin.html schools.html student.html style.css support.html teacher.html terms.html ~/schoolar-root-copies-backup/
> rm -- admin.html app.js careers.html data-protection.html favicon.svg finance.html index.html login.html logo.png parent.html partnership.html payments.html privacy.html school-admin.html schools.html student.html style.css support.html teacher.html terms.html
> rm -rf -- images
> ```
>
> In DirectAdmin **File Manager**, do the same by selecting only those duplicate files/directories at the app root and deleting them. Keep `server.js`, `package.json`, `package-lock.json`, `config/`, `routes/`, `middleware/`, `scripts/`, `docs/`, `public/`, `.env`, `.htaccess`, `node_modules/` and the DirectAdmin log files.
>
> **Why the site can still look old after uploading a new zip:** LiteSpeed serves the root-level duplicate `login.html`, `app.js`, `style.css`, `logo.png` and old `favicon.svg` before the Node app, so a fresh zip that only updates `public/` changes nothing in the browser. Removing those root duplicates (and purging LiteSpeed cache) is what makes `public/` live. The old brown graduation-cap icon was also served by `/favicon.ico` from the previous `favicon.svg`; the app now serves `/favicon.ico` from `public/logo.png` with `Cache-Control: no-cache`, and `public/favicon.svg` has been redrawn in the current green/teal/navy brand colours. All page icon links use `logo.png`. After deployment, hard-refresh (`Ctrl+F5`) or clear the browser's cached favicons.
>
> **Stale CSS/JS can make new pages look broken or make buttons stop working.** When LiteSpeed serves a root-level `style.css` or `app.js`, it sends `Cache-Control: public, max-age=604800` (7 days), so browsers keep using an old stylesheet/script with new HTML. All pages now load versioned URLs (`style.css?v=...`, `app.js?v=...`, `logo.png?v=...`) to force fresh downloads once, and Express serves the real files with `no-cache`. To confirm the app is serving assets, `curl -I https://schoolarhubug.com/style.css` must include `Cache-Control: no-cache, max-age=0, must-revalidate` and `curl -I https://schoolarhubug.com/login.html` must include `Content-Security-Policy`; if either response is plain LiteSpeed with `max-age=604800` or missing CSP, root-level duplicates are still present.

### Step 2 — Production `.env`

If the app root does not already have a `.env`, copy `.env.example` to `.env` and fill in production values: the Neon PostgreSQL connection strings `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct), NardoPay keys and webhook secrets, SMS keys, `TOKEN_SECRET`, bootstrap admin credentials, and `NODE_ENV=production`. `config/env.js` loads `.env` from the application root, so a `.env` uploaded through DirectAdmin File Manager is read by the Node app; alternatively set the same variables in the DirectAdmin Node.js screen. Leave `PORT` unset unless DirectAdmin does not supply the LiteSpeed/Passenger socket. In production keep `YOOLA_SIMULATE=false`, `YOOLA_SANDBOX=false` and `EXPOSE_RESET_CODE=false`. Never commit `.env` or place Neon credentials in source files.

### Step 2a — Protect source files, logs and raw `public/` (required)

Because the app root is also the document root, LiteSpeed serves `server.js`, `package.json`, `routes/`, `middleware/`, `config/`, `node_modules/`, `stderr.log` and the raw `/public/` folder over HTTP unless blocked. Append the block in [`docs/htaccess-source-protection.txt`](./htaccess-source-protection.txt) to the existing `.htaccess` in the app root **below** the DirectAdmin/Passenger lines. Do **not** replace or delete `.htaccess`; changing the app in the DirectAdmin Node.js screen can regenerate it, so re-check after any Node.js screen save.

Then verify from any machine:

```bash
for p in /server.js /package.json /routes/auth.js /config/env.js /stderr.log /public/login.html; do
  printf '%s -> ' "$p"
  curl -s -o /dev/null -w '%{http_code}\n' "https://schoolarhubug.com$p"
done
# Every line must print 403.
curl -sI https://schoolarhubug.com/login.html | grep -i -E '^HTTP/|^content-security-policy'
# Must be 200 served by Express, with Content-Security-Policy present.
```

If `/login.html` returns `200` without `Content-Security-Policy`, a duplicate root copy still exists (see Step 1) or the `.htaccess` block is not active. After the protection is in place, clear the previously exposed `stderr.log` (for example truncate it from File Manager or `: > stderr.log`) so historic error traces are no longer readable.

### LiteSpeed bot protection and payment webhooks (required for deposits)

NardoPay's webhooks are server-to-server `POST`s to `https://schoolarhubug.com/api/payments/nardo-webhook` (and `/api/payments/nardo-subscription-webhook` for parent subscriptions); PandoraPay's optional mobile-money webhook posts to `/api/payments/pandora-webhook?token=...`. When LiteSpeed's bot/CAPTCHA protection (`LsRecaptcha`) is active, it answers these POSTs with a `Bot Verification` HTML page (or `403`) **before Express runs**, so events never reach the app and deposits remain `PENDING` even after the customer pays.

Fix it in the DirectAdmin vhost configuration (recommended; `LsRecaptcha` cannot be set in `.htaccess`). Add `[E=verifycaptcha:off]` to the proxy/location for the webhook paths, or temporarily disable reCAPTCHA on the domain in the vhost:

```apache
# DirectAdmin -> Domain Setup -> schoolarhubug.com -> Edit vhost (or
# /usr/local/directadmin/data/users/<user>/httpd.conf)
# Disable LiteSpeed bot verification for the API webhook paths only:
RewriteCond %{REQUEST_URI} ^/api/payments/(nardo-webhook|nardo-subscription-webhook|pandora-webhook)$
RewriteRule ^ - [E=verifycaptcha:off]
```

If your LiteSpeed build does not honour `verifycaptcha`, set `LsRecaptcha 0` in the vhost (domain-wide) and rebuild/reload LiteSpeed through DirectAdmin. As a fallback, the rewrite block in `docs/htaccess-source-protection.txt` adds the same `[E=verifycaptcha:off]` marker for the webhook paths at `.htaccess` level.

**PandoraPay env (optional second deposit provider):** add `PANDORAPAY_API_KEY` (live key `pk_live_...`), `PANDORAPAY_API_URL` (`https://api.pandorapayments.com/v1/transactions/mobile-money`), `PANDORAPAY_WEBHOOK_URL` (`https://schoolarhubug.com/api/payments/pandora-webhook`) and a long random `PANDORAPAY_WEBHOOK_TOKEN` to `.env`, then restart. The callback URL sent to PandoraPay carries `?token=<token>`; keep `.env` out of git and rotate any key that was ever pasted into chat. Leave the key blank to disable PandoraPay (NardoPay remains the default checkout and the only subscription provider).

Verify after the change (from any machine):

```bash
# Must NOT return HTML "Bot Verification"; expect an Express JSON error such
# as {"message":"Invalid NardoPay webhook signature."} with HTTP 401.
curl -s -i -X POST https://schoolarhubug.com/api/payments/nardo-webhook \
  -H 'Content-Type: application/json' -H 'X-NardoPay-Signature: 0000000000000000000000000000000000000000000000000000000000000000' \
  -d '{}' | head -n 20
```

Then re-send a test webhook from the NardoPay dashboard or wait for the next deposit. Check the app logs for `[nardo-webhook]` rejection lines. Pending payments can be verified by uploading the NardoPay receipt in the parent/finance portal (the downloaded HTML receipt or a PDF/image/TXT copy showing the NardoPay Reference UUID is accepted); once the webhook path is reachable, the signed webhook credits the wallet automatically.

### Step 3 — Install dependencies

In DirectAdmin's Node.js app screen use **Run NPM Install** / **NPM Install**, or from Terminal:

```bash
cd /home/<user>/domains/schoolarhubug.com/public_html
npm ci --omit=dev
```

### Step 4 — Create / update the Node.js application

In DirectAdmin's **Node.js** application screen for `schoolarhubug.com`:

| Field | Value |
| --- | --- |
| Node.js version | 18 or newer (24 is fine) |
| Application mode | `production` |
| Application root | `domains/schoolarhubug.com/public_html` (relative to `/home/schoolar`; the folder in File Manager that holds `server.js` and `package.json`) — **not** `public_html` |
| Application URL | `https://schoolarhubug.com` |
| Application startup file | `server.js` |
| Environment variables | Optional; defaults in `config/env.js` match production. Set explicitly if preferred: `APP_BASE_URL=https://schoolarhubug.com`, `SCHOOLS_HOST=schools.schoolarhubug.com`, `PARTNERSHIP_HOST=partnership.schoolarhubug.com`, `PAYMENTS_HOST=payments.schoolarhubug.com`. Do not set `PORT` to a custom public port: LiteSpeed/Passenger supplies the listening socket (the default 3000 in `config/env.js` applies to local runs). |

Save and restart the app. In DirectAdmin press **Restart** in the Node.js screen, or from SSH run `mkdir -p tmp && touch tmp/restart.txt` inside the application root (the LiteSpeed/Passenger restart signal; the app restarts on the next request).

> **Startup under LiteSpeed / Passenger (503 fix):** `server.js` starts automatically both for a direct `node server.js` and when LiteSpeed's `lsnode.js` loads it with `require(startupFile)`. It must not rely on `require.main === module`. On DirectAdmin LiteSpeed, `app.listen(env.PORT)` is intercepted by `lsnode.js` and bound to the LiteSpeed socket; the port number is only relevant for direct local runs. Under Passenger, `PORT` may be a TCP port or a Unix socket path — `config/env.js` preserves either and `app.listen(env.PORT)` accepts both. Keep `app.listen(...)` and `env.PORT` as they are, and keep the exported `{ app, start }` object (do not export the bare Express app, or `lsnode.js` will call `listen()` before Supabase initialisation finishes). Frontend requests always use same-origin relative `/api/...` URLs and never reference localhost, port 3000 or a manually assigned public port. On success `stderr.log` shows `[startup] Schoolar Hub UG backend running on LiteSpeed socket ...`; on failure it shows `Schoolar Hub failed to start: ...`.

### Step 5 — Route the subdomains to the same Node app

DirectAdmin-created subdomains get their own document root and placeholder page, which is why they do not reach the Express app. There are two ways to fix this:

**Option A — domain pointers (preferred when the package allows it):**

1. In DirectAdmin, remove the standalone `schools`, `partnership` and `payments` subdomains (they only contain the placeholder page).
2. Add each of `schools.schoolarhubug.com`, `partnership.schoolarhubug.com` and `payments.schoolarhubug.com` as a **domain pointer** / alias of `schoolarhubug.com` (DirectAdmin: domain pointers for the domain). Pointers use the apex vhost, so the same Node app receives the original `Host` header and `server.js` serves the right page at `/`.
3. If the subdomains must remain separate domains, instead give each subdomain the same application root/startup file or reverse-proxy it to the main Node app while preserving the `Host` header. Never leave a `ProxyPreserveHost Off` proxy or a placeholder `index.html` in front.

**Option B — per-subdomain pages + API proxy (used on the current package):**

The current `schoolar` package has `domainptr: "0"`, so adding a domain pointer fails with `Cannot Create Another Domain Pointer: Your reseller has reached their assigned limit`. On this setup, keep the three subdomains as separate DirectAdmin subdomains and populate each subdomain document root instead:

```bash
# Run from the application root or upload the script and run it in DirectAdmin Terminal.
bash scripts/setup-directadmin-subdomains.sh
```

The script copies the proper page (`public/schools.html`, `public/partnership.html`, `public/payments.html`) into each subdomain document root as `index.html` and under its own filename, copies the shared static assets (`style.css`, `app.js`, `logo.png`, `favicon.svg`, `images/`), installs an `api-proxy.php` that forwards `/api/*` to `https://schoolarhubug.com` with cURL, and writes a subdomain `.htaccess` that:

- rewrites `/api/*` to the local PHP proxy (same-origin API calls work on the subdomain);
- serves the copied page and assets locally;
- returns a `302` redirect to the canonical apex for every other path (`/login.html`, portals, legal pages, etc.);
- sets the same Content-Security-Policy and related security headers.

Re-run the script after deploying updates to `public/` so the copied subdomain pages and assets stay current. If the hosting provider later raises the domain-pointer limit, Option A becomes simpler because subdomain requests then reach the Node app directly.

### Step 6 — SSL

After DNS and pointers are live, issue free Let's Encrypt SSL in DirectAdmin for `schoolarhubug.com` **including** `www`, `schools`, `partnership` and `payments` (or one certificate per hostname). Do not enable a hosting-level redirect from the subdomain root to the apex — the app itself serves the subdomain root and redirects only the other paths.

## 3. Verify after DNS, deployment and SSL are live

From any machine with internet access:

```powershell
# Apex: should return the app API JSON, NOT "It works!"
curl.exe https://schoolarhubug.com/api/health
# Apex sign-in home page
curl.exe https://schoolarhubug.com/ | Select-String 'data-page="login"'
# Subdomains: should be 200 and contain their page markers
curl.exe https://schools.schoolarhubug.com/ | Select-String 'data-page="schools"'
curl.exe https://partnership.schoolarhubug.com/ | Select-String 'data-page="partnership"'
curl.exe https://payments.schoolarhubug.com/ | Select-String 'data-page="payments"'
# Other pages on a subdomain should redirect (302) to the apex
curl.exe -I https://schools.schoolarhubug.com/login.html
# Public directory API and assets should respond on the subdomains
curl.exe https://schools.schoolarhubug.com/api/public/schools
curl.exe -I https://payments.schoolarhubug.com/style.css
# Security: strict CSP on every page, source files and raw public/ blocked
curl.exe -sI https://schoolarhubug.com/ | Select-String 'content-security-policy'
curl.exe -s -o NUL -w '%{http_code}' https://schoolarhubug.com/server.js
curl.exe -s -o NUL -w '%{http_code}' https://schoolarhubug.com/routes/auth.js
curl.exe -s -o NUL -w '%{http_code}' https://schoolarhubug.com/stderr.log
curl.exe -s -o NUL -w '%{http_code}' https://schoolarhubug.com/public/login.html
```

Expected redirect location: `https://schoolarhubug.com/login.html`.

Local host-header checks (no DNS needed), with the server running on port 3000:

```powershell
node -e "fetch('http://127.0.0.1:3000/', {headers:{Host:'schools.schoolarhubug.com'}}).then(r=>r.text()).then(t=>console.log(t.includes('data-page=\"schools\"')))"
node -e "fetch('http://127.0.0.1:3000/login.html', {redirect:'manual', headers:{Host:'schools.schoolarhubug.com'}}).then(r=>console.log(r.status, r.headers.get('location')))"
```

## 4. Troubleshooting

- **Apex shows `It works! NodeJS 24.x`:** this is the DirectAdmin starter Node app still answering. Check in the Node.js Selector edit screen that **Application root** points at the exact folder containing `server.js` and `package.json` (usually `domains/schoolarhubug.com/public_html`, not `public_html`), that **Application startup file** is `server.js` (not the starter `app.js`), run **Run NPM Install**, then **Restart**. Confirm `https://schoolarhubug.com/api/health` returns JSON.
- **Apex or API shows 503 Service Unavailable:** LiteSpeed cannot start the Node process. Open `stderr.log` in the app root (or DirectAdmin's Node.js log viewer) and look for `SyntaxError`, `Cannot find module` or `Schoolar Hub failed to start`. Run `node --check server.js` to catch syntax errors, run `npm ci --omit=dev` (or DirectAdmin **Run NPM Install**) if modules are missing, confirm `server.js` is the startup file and `node_modules/express` exists, then touch `tmp/restart.txt` (`mkdir -p tmp && touch tmp/restart.txt`) or press **Restart** in DirectAdmin. After deploying the current `server.js`, a healthy start writes `[startup] Schoolar Hub UG backend running on LiteSpeed socket ...` to `stderr.log`.
- **`/login.html` or other pages load but API calls fail with 404/503, or CSP headers are missing:** old copies of `public/` files are sitting in the app root and being served statically by LiteSpeed. Remove the root duplicates (Step 1) and apply the `.htaccess` protection (Step 2a) so Express serves every page and asset from `public/`.
- **Old brown graduation-cap logo or favicon still shows after uploading new files:** two causes — either stale root-level `login.html` / `logo.png` / `favicon.svg` copies are bypassing Express (remove them per Step 1), or the browser cached the old `/favicon.ico`. The app now serves `/favicon.ico` from `public/logo.png` with `Cache-Control: no-cache`, and `public/favicon.svg` matches the current green/teal/navy brand. Purge LiteSpeed cache, restart the app in DirectAdmin, then hard-refresh (`Ctrl+F5`) or reopen the site in a private window.
- **Subdomain shows `This is a placeholder for the subdomain ...`:** the subdomain still uses its own placeholder document root. Convert it to a domain pointer/alias of `schoolarhubug.com` (Step 5 Option A), or run `scripts/setup-directadmin-subdomains.sh` to populate each subdomain document root with its proper page, shared assets and `/api/*` PHP proxy (Step 5 Option B, required when the package has `domainptr=0`).
- **Subdomain shows the apex sign-in home page instead of its page:** the app is not receiving the `Host: schools.schoolarhubug.com` (or partnership/payments) header, or the `*_HOST` variable does not match. Check that the proxy preserves the original host.
- **Subdomain redirects to apex at `/`:** a hosting-level redirect is configured for the subdomain; remove it so the Node app serves `/` on the subdomain.
- **Styles or scripts missing on subdomain:** keep asset paths origin-relative (`/style.css`, `/app.js`, `/logo.png`); check `/style.css`, `/app.js`, `/logo.png` and `/images/*` reach the Node app, not a separate document root.
- **Mixed-content or certificate warnings:** issue SSL covering every hostname/alias after DNS resolves.
- **Partnership form fails on subdomain:** the form posts to `/api/public/partnerships/application` on the same origin; ensure `/api/*` is proxied to the Node app on the subdomain too.
- **`403 Forbidden` (or TLS connection reset) for every path from one network while `/api/health` returns 200 from the server loopback:** the server's LiteSpeed CAPTCHA protection (`lsrecaptcha`) has temporarily blocked that public IP after too many failed/automated requests. Other networks can still reach the site. Switch network (for example mobile hotspot) or ask the hosting provider to unblock the IP / lower CAPTCHA sensitivity; `LsRecaptcha 0` cannot be set in `.htaccess` and must be changed in the vhost configuration or LSWS WebAdmin. Avoid repeated automated polling of the live site from the same IP.
