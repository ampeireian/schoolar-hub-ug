# Subdomains, DNS and hosting (Jupita + Jubilee Web Host)

Schoolar Hub UG serves two public subdomains from the same Node.js app:

| Public address | Served page | Purpose |
| --- | --- | --- |
| `https://schoolarhubug.com` | `public/index.html` (plus login, portals, careers, support, legal pages) | Canonical apex site and all authenticated portals |
| `https://schools.schoolarhubug.com` | `public/schools.html` at `/` | Public directory of approved registered schools |
| `https://partnership.schoolarhubug.com` | `public/partnership.html` at `/` | Partnership information and application form |

## How routing works in the app

- The app reads the `Host` header (lowercased, port stripped). For the configured `SCHOOLS_HOST` and `PARTNERSHIP_HOST`:
  - `/`, `/index.html`, `/schools.html` (or `/partnership.html`) serve the matching page.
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

Set these in the app environment on production (they already default to the live values). For local checks you can keep the defaults and send `Host` headers, or set `APP_BASE_URL` to your local origin when testing redirects.

## 1. Jubilee Web Host (registrar DNS)

Jubilee Web Host holds the `schoolarhubug.com` domain. Once the domain is marked live, either change the nameservers to Jupita's nameservers (recommended if Jupita manages DNS) or create the records below in Jubilee's DNS panel. Use the Jupita IP address or CNAME target shown in the DirectAdmin/Jupita account panel — do not guess the IP.

| Type | Name / host | Value | TTL | Notes |
| --- | --- | --- | --- | --- |
| `A` | `@` | Jupita node server IPv4 (from Jupita panel) | 300 | Apex `schoolarhubug.com` |
| `A` or `CNAME` | `www` | Same IP, or `schoolarhubug.com` | 300 | `www.schoolarhubug.com` (optional redirect handled outside the app) |
| `A` or `CNAME` | `schools` | Same IP, or `schoolarhubug.com` | 300 | `schools.schoolarhubug.com` |
| `A` or `CNAME` | `partnership` | Same IP, or `schoolarhubug.com` | 300 | `partnership.schoolarhubug.com` |
| `CNAME` | `*` (optional) | `schoolarhubug.com` | 300 | Only if you want future subdomains to resolve automatically |

Notes:

- If Jupita requires a specific hostname for the Node app (for example a `jupita.net`-style temporary hostname), use a `CNAME` to that target instead of an `A` record, following Jupita's DNS instructions.
- With `CNAME` records, `schools` and `partnership` need their own record; a `*.schoolarhubug.com` wildcard is convenient but not required.
- DNS propagation can take from a few minutes up to several hours (occasionally 24–48 hours).

## 2. Jupita hosting (DirectAdmin / Node.js)

Jupita uses DirectAdmin with LiteSpeed and runs Node.js through Passenger/PM2 (or Git-push deployment). The same Node app should receive requests for the apex and both subdomains so the `Host` header routing works.

1. Confirm the app is running (for example Passenger/PM2 points at `server.js` with the production `.env` variables) and note the Node app's listener port if Jupita proxies to it.
2. In DirectAdmin, create or confirm the domains/subdomains:
   - `schoolarhubug.com` and `www.schoolarhubug.com`
   - `schools.schoolarhubug.com`
   - `partnership.schoolarhubug.com`
3. Point all of them to the **same** Node.js app. In DirectAdmin this usually means giving each domain/subdomain the same document root/proxy target as the main app (or adding them as domain aliases/pointers to the main app). If each subdomain creates a separate document root, configure that subdomain's Node/Passenger app or reverse proxy to forward to the same Node process on its listening port so the original `Host` header is preserved (`ProxyPreserveHost On` for Apache-style proxies, or the equivalent LiteSpeed/Passenger setting).
4. Do not add a separate static site or redirect for the subdomains — the app itself returns the correct page at `/` and redirects other pages to the apex.
5. Issue SSL for all hostnames. Jupita's free Let's Encrypt SSL is normally auto-issued once DNS resolves to the server. Request/include the certificates for `schoolarhubug.com`, `www.schoolarhubug.com`, `schools.schoolarhubug.com` and `partnership.schoolarhubug.com` (a single certificate with all four names, or separate certificates per subdomain). Do not enable "Force HTTPS" or a subdomain redirect to the apex for the subdomains, because the whole subdomain must be served by the Node app at its root.
6. Restart the Node app/Passenger app after deploying the new code and setting environment variables.

## 3. Verify after DNS and SSL are live

From any machine with internet access:

```powershell
# Apex
curl.exe -I https://schoolarhubug.com/
# Schools subdomain: should be 200 and contain the schools directory
curl.exe -I https://schools.schoolarhubug.com/
curl.exe https://schools.schoolarhubug.com/ | Select-String "data-page=\"schools\""
# Partnership subdomain: should be 200 and contain the partnership form
curl.exe -I https://partnership.schoolarhubug.com/
curl.exe https://partnership.schoolarhubug.com/ | Select-String "data-page=\"partnership\""
# Other pages on a subdomain should redirect (302) to the apex
curl.exe -I https://schools.schoolarhubug.com/login.html
# Public directory API should respond on the subdomain
curl.exe https://schools.schoolarhubug.com/api/public/schools
```

Local host-header checks (no DNS needed), with the server running on port 3000:

```powershell
node -e "fetch('http://127.0.0.1:3000/', {headers:{Host:'schools.schoolarhubug.com'}}).then(r=>r.text()).then(t=>console.log(t.includes('data-page=\"schools\"')))"
node -e "fetch('http://127.0.0.1:3000/login.html', {redirect:'manual', headers:{Host:'schools.schoolarhubug.com'}}).then(r=>console.log(r.status, r.headers.get('location')))"
```

Expected redirect location: `https://schoolarhubug.com/login.html`.

## 4. Troubleshooting

- **Subdomain shows the landing page instead of the directory:** the app is not receiving the `Host: schools.schoolarhubug.com` header (a proxy is rewriting it), or `SCHOOLS_HOST` does not match. Check the proxy/Passenger configuration preserves the original host.
- **Subdomain redirects to apex at `/`:** a hosting-level redirect is configured for the subdomain; remove it so the Node app serves `/` on the subdomain.
- **Styles or scripts missing on subdomain:** keep asset paths origin-relative (`/style.css`, `/app.js`); check the proxy passes `/style.css`, `/app.js`, `/logo.png` and `/images/*` to the Node app rather than a separate document root.
- **Mixed-content or certificate warnings:** issue SSL for every subdomain hostname after DNS resolves.
- **Partnership form fails on subdomain:** the form posts to `/api/public/partnerships/application` on the same origin; ensure `/api/*` is proxied to the Node app on the subdomain too.
