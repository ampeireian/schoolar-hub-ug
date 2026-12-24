# Subdomains, DNS and hosting (Jubilee Web Host + Jupita)

Schoolar Hub UG serves three public subdomains from the same Node.js app:

| Public address | Served page | Purpose |
| --- | --- | --- |
| `https://schoolarhubug.com` | `public/index.html` (plus login, portals, careers, support, legal pages) | Canonical apex site and all authenticated portals |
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
| `This is a placeholder for the subdomain schools.schoolarhubug.com` (and same for `partnership` / `payments`) | Each subdomain has its own static document root with a placeholder `index.html`; requests never reach the main Node.js app | Make the subdomains domain pointers/aliases of `schoolarhubug.com` (or point each subdomain at the same Node app) so the `Host` header reaches Express |

The `LiteSpeed applies application restarts through restart.txt; activation is deferred and is not verified by the Passenger API` message is informational, not an error.

### Step 1 — Upload the application files

The app root for the apex domain is normally `/home/schoolar/domains/schoolarhubug.com/public_html/`.

> **Important — DirectAdmin Application root is relative to `/home/schoolar`.** When the application files are in `/home/schoolar/domains/schoolarhubug.com/public_html/`, the Node.js Selector **Application root** must be `domains/schoolarhubug.com/public_html` — **not** `public_html`. Entering `public_html` points Passenger at `/home/schoolar/public_html`, so it keeps serving the default starter app (`It works! NodeJS 24.x`) while your files sit unused in the domain's `public_html`.

- **Zip upload:** build a deployment zip of the repository (everything except `.git`, `node_modules` and `.env`), upload it with DirectAdmin **File Manager** into the application root and extract it there. The zip excludes `.env`, so an existing production `.env` is not overwritten.
- **Git (if Terminal/SSH is available):** clone or pull the repository into the application root.

Confirm these exist directly in the app root: `server.js`, `package.json`, `package-lock.json`, `config/`, `routes/`, `middleware/`, `public/`.

### Step 2 — Production `.env`

If the app root does not already have a `.env`, copy `.env.example` to `.env` and fill in production values (Supabase URL/keys, NardoPay keys, SMS keys, `TOKEN_SECRET`, bootstrap admin, `NODE_ENV=production`, `PORT` if DirectAdmin does not supply one). Never commit `.env`.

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
| Environment variables | Optional; defaults in `config/env.js` match production. Set explicitly if preferred: `APP_BASE_URL=https://schoolarhubug.com`, `SCHOOLS_HOST=schools.schoolarhubug.com`, `PARTNERSHIP_HOST=partnership.schoolarhubug.com`, `PAYMENTS_HOST=payments.schoolarhubug.com` |

Save and restart the app. Creating or touching `restart.txt` in the application root is the LiteSpeed restart signal; the app restarts on the next request.

### Step 5 — Route the subdomains to the same Node app

DirectAdmin-created subdomains get their own document root and placeholder page, which is why they do not reach the Express app. The clean fix is to make them aliases of the apex domain:

1. In DirectAdmin, remove the standalone `schools`, `partnership` and `payments` subdomains (they only contain the placeholder page).
2. Add each of `schools.schoolarhubug.com`, `partnership.schoolarhubug.com` and `payments.schoolarhubug.com` as a **domain pointer** / alias of `schoolarhubug.com` (DirectAdmin: domain pointers for the domain). Pointers use the apex vhost, so the same Node app receives the original `Host` header and `server.js` serves the right page at `/`.
3. If the subdomains must remain separate domains, instead give each subdomain the same application root/startup file or reverse-proxy it to the main Node app while preserving the `Host` header. Never leave a `ProxyPreserveHost Off` proxy or a placeholder `index.html` in front.

### Step 6 — SSL

After DNS and pointers are live, issue free Let's Encrypt SSL in DirectAdmin for `schoolarhubug.com` **including** `www`, `schools`, `partnership` and `payments` (or one certificate per hostname). Do not enable a hosting-level redirect from the subdomain root to the apex — the app itself serves the subdomain root and redirects only the other paths.

## 3. Verify after DNS, deployment and SSL are live

From any machine with internet access:

```powershell
# Apex: should return the app API JSON, NOT "It works!"
curl.exe https://schoolarhubug.com/api/health
# Apex landing page
curl.exe https://schoolarhubug.com/ | Select-String 'data-page="landing"'
# Subdomains: should be 200 and contain their page markers
curl.exe https://schools.schoolarhubug.com/ | Select-String 'data-page="schools"'
curl.exe https://partnership.schoolarhubug.com/ | Select-String 'data-page="partnership"'
curl.exe https://payments.schoolarhubug.com/ | Select-String 'data-page="payments"'
# Other pages on a subdomain should redirect (302) to the apex
curl.exe -I https://schools.schoolarhubug.com/login.html
# Public directory API and assets should respond on the subdomains
curl.exe https://schools.schoolarhubug.com/api/public/schools
curl.exe -I https://payments.schoolarhubug.com/style.css
```

Expected redirect location: `https://schoolarhubug.com/login.html`.

Local host-header checks (no DNS needed), with the server running on port 3000:

```powershell
node -e "fetch('http://127.0.0.1:3000/', {headers:{Host:'schools.schoolarhubug.com'}}).then(r=>r.text()).then(t=>console.log(t.includes('data-page=\"schools\"')))"
node -e "fetch('http://127.0.0.1:3000/login.html', {redirect:'manual', headers:{Host:'schools.schoolarhubug.com'}}).then(r=>console.log(r.status, r.headers.get('location')))"
```

## 4. Troubleshooting

- **Apex shows `It works! NodeJS 24.x`:** this is the DirectAdmin starter Node app still answering. Check in the Node.js Selector edit screen that **Application root** points at the exact folder containing `server.js` and `package.json` (usually `domains/schoolarhubug.com/public_html`, not `public_html`), that **Application startup file** is `server.js` (not the starter `app.js`), run **Run NPM Install**, then **Restart**. Confirm `https://schoolarhubug.com/api/health` returns JSON.
- **Apex shows 503 Service Unavailable:** LiteSpeed cannot start the Node process. Check the app logs (missing `node_modules`, syntax error, missing env, port in use), then restart/touch `restart.txt`.
- **Subdomain shows `This is a placeholder for the subdomain ...`:** the subdomain still uses its own placeholder document root. Convert it to a domain pointer/alias of `schoolarhubug.com` (or proxy it to the main Node app with the original `Host` header) as described in Step 5.
- **Subdomain shows the landing page instead of its page:** the app is not receiving the `Host: schools.schoolarhubug.com` (or partnership/payments) header, or the `*_HOST` variable does not match. Check that the proxy preserves the original host.
- **Subdomain redirects to apex at `/`:** a hosting-level redirect is configured for the subdomain; remove it so the Node app serves `/` on the subdomain.
- **Styles or scripts missing on subdomain:** keep asset paths origin-relative (`/style.css`, `/app.js`, `/logo.png`); check `/style.css`, `/app.js`, `/logo.png` and `/images/*` reach the Node app, not a separate document root.
- **Mixed-content or certificate warnings:** issue SSL covering every hostname/alias after DNS resolves.
- **Partnership form fails on subdomain:** the form posts to `/api/public/partnerships/application` on the same origin; ensure `/api/*` is proxied to the Node app on the subdomain too.
