# Schoolar Hub UG

Academic staking and micro-savings platform for Ugandan secondary schools. Students stake UGX on teacher-timed quizzes, earn tiered payouts for strong scores, and automatically move weak-attempt stakes into protected savings. Parents deposit via NardoPay checkout, approve withdrawal requests and record manual payouts, and chat with their linked children; students can also request withdrawals directly by submitting a teacher's payout phone number and their name for review by super admins and school-scoped finance admins; teachers build class-targeted quizzes and see exactly which questions each student misses; classmates compare results on per-quiz class leaderboards; school admins manage their school; super admins manage every school, finance super admins, the developer-fee ledger and a global maintenance lock.

Built with **Node.js + Express** and a zero-build vanilla-JS SPA. It starts **blank**: there are no demo schools, users, subjects or quizzes. The first super administrator is bootstrapped privately from environment variables, while Supabase and NardoPay credentials are optional (the app falls back to an in-memory store; deposits and the parent term subscription require configured NardoPay, and withdrawals are paid outside the app and recorded manually here).

---

## Quick start

Requirements: Node.js 18+ (developed on Node 24) and npm.

```powershell
cd C:\Users\NANCY10\schoolar-hub-ug
npm install
Copy-Item .env.example .env   # then edit .env with your private values
npm start
```

Open **http://localhost:3000/index.html** for the public landing page or **http://localhost:3000/login.html** to sign in (the port is configurable with `PORT`).

### Private first-run bootstrap administrator

Set these in `.env` (never commit `.env` and never share its values):

| Variable | Purpose |
| --- | --- |
| `BOOTSTRAP_ADMIN_NAME` | Display name for the first super administrator |
| `BOOTSTRAP_ADMIN_EMAIL` | Sign-in email for the first super administrator |
| `BOOTSTRAP_ADMIN_PASSWORD` | Password (at least 8 characters; stored only as a scrypt hash) |
| `TOKEN_SECRET` | Long random secret used to sign session tokens (generate one; never reuse the example) |

On boot, if no `ADMIN` account exists, the server creates that single super administrator with an empty wallet. The credentials are never returned by any API and are never written into the public HTML/JS. If `.env` has no bootstrap values, the store stays empty until an ADMIN exists; set the bootstrap values before first start.

Generate a token secret once:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Then use the super-admin portal to register/approve schools, create school admins, teachers, parents and students. There are no seeded demo logins or demo account buttons.

---

## Portals

| Page | Role | Highlights |
| --- | --- | --- |
| `index.html` | Public | Landing page: hero slideshow rotating the seven local school photos (`images/schools/school-1.jpg`…`school-7.jpg`) with prev/next, dot, pause and auto-advance controls plus an `aria-live` status, platform feature highlights, a **Why get involved** section explaining the benefits for students, parents, teachers and schools, a **Schools we want to work with** gallery using the same seven images, calls to action for sign-in/partnership/careers/support and legal footer links |
| `login.html` | Public | Sign-in/registration only (split out of the old single-page login): six-role selector (student, parent, teacher, school admin, finance admin, super admin), school code only when needed, forgot/reset-password modal, theme switcher, maintenance lock check, links to home, partnership, careers, support and legal pages |
| `careers.html` | Public | Careers & interviews section on its own page with accessible **Marketing Officer** and **Finance Administrator** tabs and application forms (previously on the login page), plus legal footer links |
| `partnership.html` | Public | Partnership introduction and application/enquiry form (organisation details, partnership interests, contact, message, consents) relayed to `schoolarhubug@gmail.com`; submitting is only an enquiry, **not** a partnership until a separate written agreement. Served at the root of `partnership.schoolarhubug.com`; cross-page links point to the apex origin |
| `schools.html` | Public | Registered schools directory served at the root of `schools.schoolarhubug.com` (also at `/schools.html` on the apex): search approved schools by name or code, copy a code, sign in with the code (pre-fills the login school code), and read how to register a school; lists only safe fields (`name`, `code`, `approved`, `created_at`) from `GET /api/public/schools` |
| `terms.html`, `privacy.html`, `data-protection.html` | Public | Terms & Conditions, Privacy Policy and Data & Idea Protection pages; the data-protection page includes the acknowledgement/signature form relayed to `schoolarhubug@gmail.com` |
| `support.html` | Public | Support & error help page: **Common errors lookup** table of real server/UI messages, plus sections on sign-in and approval, passwords and SMS codes, the UGX 5,000 parent term subscription and NardoPay deposits, withdrawals and manual payouts, quizzes and class visibility, roles/permissions, rate limits/browsers, and how to contact `schoolarhubug@gmail.com` |
| `student.html` | STUDENT | Wallet stats, quizzes published to the student's class, per-question countdown, attempt history, class leaderboard per quiz, withdrawal requests from play or savings with the teacher's payout phone number and student name, ledger, linked-parent chat with 2-message daily limit |
| `parent.html` | PARENT | Linked children, wallets, NardoPay checkout deposit modal, approve/reject and record manual payouts for withdrawal requests, transaction history, parent↔child chat |
| `teacher.html` | TEACHER | Class stats, add subject, quiz builder with **publish-to-class** selector (or all classes), per-quiz default time and per-question time override (5–600s), preview with answer key, **Results** analytics modal showing each student's missed questions and question-difficulty stats |
| `school-admin.html` | SCHOOL_ADMIN | School profile/stats, searchable user directory, add user (link parent by registered email), pending approvals, reset password |
| `finance.html` | FINANCE_ADMIN | School-scoped finance portal for one selected school: overview stats, searchable students and wallets, NardoPay checkout deposit form, withdrawal requests table with approve/reject and record-manual-payout actions |
| `admin.html` | ADMIN (super admin) | Platform overview, platform lock card, register/approve/revoke schools, all users with filters/search and checkbox selection, add user (including school-scoped finance admins), **Data tools** (bulk CSV user import, selected-user CSV export, school JSON backup export/import), top students, central withdrawal management for every school, developer-fee ledger |

Shared behaviour in `public/app.js`:

- The session is kept in `localStorage` under `schoolarUser` and `schoolarToken`. A `401` clears the session and returns to `login.html`.
- The theme button cycles `data-theme` through `blue → black → white`; colours live in `style.css` `:root` tokens.
- Modals close on **Esc**, backdrop click, the × button or close buttons, restore focus to the opener and trap Tab focus. `closeModal()` clears the active `modalTimer`.
- `prefers-reduced-motion` disables the quiz timer fill transition and other motion.
- The webapp lock is checked on **every** sign-in/role portal start, including the login page (the informational landing, careers, partnership, support and legal pages stay readable while locked; public form POSTs are not gated).
- Every page has a skip link, semantic landmarks, visible `:focus-visible` outlines, labelled fields, `aria-live` alerts/toasts, 44px minimum touch targets and responsive layouts down to small phones.

---

## Public pages, legal documents, careers, partnership, schools, support and Data & Idea Protection

- **Page split:** non-login public content lives on its own pages instead of the login screen. `public/index.html` is the public landing page (hero slideshow, feature overview, a **Why get involved** section for students, parents, teachers and schools, **Schools we want to work with** gallery with seven local JPEGs under `public/images/schools/`, sign-in/partnership/careers/support calls to action); `public/login.html` holds only the sign-in/registration UI; `public/careers.html` holds the careers/interview section; `public/partnership.html` holds the partnership enquiry; `public/schools.html` holds the registered-schools directory; `public/support.html` holds the support and error-help page. Every auth/portal redirect and 401 handler now returns to `login.html`. All content is static HTML with CSP-safe script from `public/app.js` (no inline scripts or handlers) and shared theme support.
- **Public subdomains (`server.js` host middleware):** `schools.schoolarhubug.com` serves `public/schools.html` at `/`, `/index.html` and `/schools.html`; `partnership.schoolarhubug.com` serves `public/partnership.html` at `/`, `/index.html` and `/partnership.html`. The configured hosts come from `SCHOOLS_HOST` / `PARTNERSHIP_HOST`, and the canonical apex origin is `APP_BASE_URL` (default `https://schoolarhubug.com`). `/api/*`, `/images/*`, `/favicon.ico` and static asset files work on the subdomains, while other page paths (login, portals, legal pages) return `302` redirects to the absolute apex URL with the query string preserved, keeping auth tokens and theme storage on one origin. Subdomain pages use origin-relative assets (`/style.css`, `/app.js`, `/logo.png`) and absolute apex links; `partnership.html` and `schools.html` carry canonical links to their subdomains. Deployment and DNS steps are in [`docs/DEPLOYMENT-SUBDOMAINS.md`](./docs/DEPLOYMENT-SUBDOMAINS.md).
- **Registered schools directory (`public/schools.html`, `data-page="schools"`):** `initSchoolsPage()` fetches `GET /api/public/schools`, renders approved schools as cards with a status badge, school code, registration date, **Copy code** button and a sign-in link (`https://schoolarhubug.com/login.html?school=CODE`; `initLogin()` pre-fills a valid `SCH-nnn` query code), with live client-side search by name or code, clear-search button, loading/empty/error states and accessible `aria-live` status. Pending/unapproved schools are hidden until approved; only `{ name, code, approved, created_at }` is returned (no owner names, emails, phones, passwords or member data). The page explains sign-in codes, how to register a school, the 8% developer fee, the UGX 5,000 parent term subscription and support/legal links.
- **Landing hero slideshow** (`initHeroSlideshow` in `public/app.js`): auto-advances every 5.5 seconds, pauses on hover/focus, when the tab is hidden or when `prefers-reduced-motion` is set, and provides previous/next buttons, seven dots, a pause/play toggle and an `aria-live` status (`1 / 7`…). The same seven local images are reused in the `#schools` gallery; the images are served same-origin, so the strict CSP needs no extra image origin.
- **Legal pages:** `public/terms.html` (Terms & Conditions), `public/privacy.html` (Privacy Policy) and `public/data-protection.html` (Data & Idea Protection). Each legal page, the landing page, login, careers, partnership and support share a topbar/footer nav linking to Home (`index.html`), Partnership, Careers, Support (`support.html`), Sign in (`login.html`) and the three legal pages. Privacy Policy section 12 and the terms cover the public careers, partnership and data-protection forms.
- **Why get involved section (`#involved` on `index.html`):** four audience cards explain the value for **students** (teacher-timed quizzes, tiered payouts after the 8% developer fee on profit, 92% of a weak-attempt stake protected in savings, withdrawals through a teacher's phone), **parents** (NardoPay top-ups, withdrawal approvals and manual payouts, quiz/wallet oversight, family chat, the UGX 5,000 parent term subscription), **teachers** (class-targeted quizzes, per-question timing, results analytics and leaderboards) and **schools** (school-scoped admin, approvals, parent linking, finance oversight, reports and transparent fees).
- **Support & error help page (`public/support.html`, `data-page="support"`):** a Common errors lookup table maps real server/UI messages (sign-in, pending approval, school code, reset/SMS codes, NardoPay failures, subscription-only-for-parents, insufficient play balance, one-attempt quizzes, expired quizzes, already-reviewed withdrawals, rate limits, form relay failures, 5xx errors) to causes and fixes, followed by detailed troubleshooting sections for sign-in/approval, passwords and SMS codes, subscriptions/deposits, withdrawals/payouts, quizzes/class visibility, roles/permissions, rate limits/forms/browsers and a contact-support checklist. It shows `schoolarhubug@gmail.com`, uses the shared legal shell/theme toggle/TOC components and is CSP-safe (no inline scripts or handlers).
- **Careers sign-up on `careers.html`:** accessible tabs for **Marketing Officer** and **Finance Administrator**. Each tab has its own form (applicant details, role-specific service checkboxes, availability/engagement/work mode, expected UGX pay, commission expectation, notes, accuracy/consent checkbox and honeypot). Submitting only requests an interview — it is **not an employment offer**, and there are **no applicant fees**.
- **Partnership application on `partnership.html`:** fields `organisationName`, `organisationType` (8 accepted organisation types), `district`, optional `website` (http/https only), optional `learnerCount` (whole number 0–1,000,000), `contactName`, optional `roleTitle`, `email`, Ugandan `phone`, `partnershipTypes` (7 accepted options, at least one), `message` (10–1500 characters), `consentContact` and `consentLegal`, `agreementVersion: "1.0"` and a `_honey` honeypot. The server validates everything, relays the enquiry to `schoolarhubug@gmail.com`, and returns a `SH-PART-…` reference. A submission is an enquiry only and **does not create a partnership, fee or legal obligation** until a separate written agreement is signed; there is no application fee.
- **Data & Idea Protection form** (on `data-protection.html`): full legal name, email, optional Ugandan phone/organisation, relationship to Schoolar Hub UG, information-type checkboxes, four required acknowledgements, typed electronic signature matching the full legal name, version and honeypot. The server stores a record (with timestamp, IP, user agent and reference such as `SH-DPA-…`) and relays it to `schoolarhubug@gmail.com`.
- **Delivery:** all public forms (careers, partnership, data-protection) post to server-side endpoints that relay to FormSubmit.co (`POST https://formsubmit.co/ajax/schoolarhubug@gmail.com` by default; override with `FORM_SUBMIT_URL` for local/mock tests). The first real submission requires the owner of `schoolarhubug@gmail.com` to click FormSubmit's one-time activation email. If relay fails, the API returns `502` with a support-email fallback; no PII is logged by the server, and no email is sent to the user. Honeypot submissions return a silent success without relaying.
- **Rate limit:** public form endpoints share `publicFormLimiter` — 45 submissions per 15 minutes per IP.
- **Legal notice:** the legal pages and signatures are provided for transparency and record-keeping; they are **not legal advice**, do not guarantee any court outcome, and should be reviewed by a Ugandan advocate before relying on them for enforcement. The Data & Idea Protection document references the Data Protection and Privacy Act, 2019 (Cap. 97), the Data Protection and Privacy Regulations, 2021 (S.I. No. 21 of 2021), the Electronic Transactions Act, 2011 (Cap. 99), the Electronic Signatures Act, 2011 (Cap. 98) and the Computer Misuse Act, 2011, and notes the Personal Data Protection Office (PDPO).
- **Public form endpoints:** `GET /api/public/forms/status`, `GET /api/public/schools` (approved registered-schools directory; sorted by name, safe fields only, cached 60s), `POST /api/public/careers/application`, `POST /api/public/partnerships/application` and `POST /api/public/data-protection/accept`. Validation failures return `400` with a readable `message`; generated references are `SH-JOB-MKT-…`, `SH-JOB-FIN-…`, `SH-PART-…` and `SH-DPA-…`.

---

## Quiz flow, class targeting and timing

1. A teacher (or school admin/super admin) creates a subject, then publishes a quiz with:
   - a **target class** (required unless **Publish to all classes** is ticked) — for example `S.2 West`;
   - a **default time per question** in seconds (5–600, default 30);
   - optional per-question `timeLimitSeconds` overrides (5–600);
   - up to 10 questions, each with options A–D and a correct option.
2. **Class visibility:** students only see quizzes whose target classes include their own `class_name` (or quizzes published to all classes). `GET /api/quiz/quizzes` filters server-side for `STUDENT`. Starting or loading questions for a quiz targeting another class is rejected with `403`, and the message names the target class.
3. **Starting:** the student picks a stake (minimum **UGX 100**, up to their play balance). The stake is deducted immediately and a `PENDING` attempt is created with a snapshot of the student's `class_name`. One attempt per quiz per student.
4. **Taking:** questions appear one at a time, each with its own countdown (effective seconds = question override, else the quiz default, else 30). A timeout auto-advances. `Question X of N` is always visible and a short guard prevents double-advancing.
5. **Submitting:** after the last question the quiz auto-submits `{ attemptId, answers, questionTimes }` to `/api/quiz/submit`, is graded and settled immediately, and the result modal is titled **Attempt graded**. The result modal links to the class leaderboard.
6. **Teacher analytics:** for a quiz they own (or school admins for their school, super admins for any school), `GET /api/quiz/quizzes/:id/analytics` returns every graded attempt with the student name, class, score, and the exact questions they missed — including what they chose and the correct option — plus per-question correct/wrong counts, wrong rate, most-common wrong choice, and the top most-failed questions.
7. **Class leaderboard:** `GET /api/quiz/quizzes/:id/leaderboard` returns classmates who attempted the quiz, ranked by **score descending**, then **correct answers descending**, then earliest submission. Students see only their own class's leaderboard and their rank is highlighted; teachers/school admins can pass `?className=` to filter a class; parents cannot access it.

### Payout engine

Score is `correct / total × 100`, rounded to two decimals. The developer fee is **8%** (`FEE_CONFIG = { parentTermFeeUgx: 5000, developerFeePercent: 8 }` in `supabase.js`).

| Score | Tier | Settlement |
| --- | --- | --- |
| 40% and below | Weak attempt | **8% of the stake** is credited to the platform/developer wallet (fee); the remaining **92%** is moved into the student's protected savings. No play payout. |
| 41 – 59% | 1× | Stake returned to play balance in full. No fee. |
| 60 – 79% | 2× | `gross = stake × 2`; `fee = 8% × profit` where `profit = gross − stake`; `payout = gross − fee` credited to play balance. |
| 80% and above | 3× | `gross = stake × 3`; `fee = 8% × profit`; `payout = gross − fee`. |

Examples: a UGX 500 stake at 100% returns **UGX 1,420** (`gross 1,500 − 80` fee of 8% on the 1,000 profit); a UGX 500 stake at 60% returns **UGX 960** (`gross 1,000 − 40` fee on the 500 profit); a UGX 500 stake at 20% moves **UGX 460** to savings with a **UGX 40** developer fee.

Every movement writes a ledger row: `STAKE`, `QUIZ_PAYOUT`, `SAVINGS_REDIRECT`, `DEV_FEE`, `DEPOSIT`, `WITHDRAWAL`. Developer fees are credited to the first `ADMIN` wallet via `walletService.creditDeveloperFee`, idempotent on the `DEV_FEE` reference (for example `ATT-FEE-<attemptId>`, `DEP-FEE-<paymentRef>`, `WR-FEE-<requestId>`).

---

## Fees, deposits and withdrawals

- **Deposits (NardoPay):** `POST /api/payments/nardo-deposit` validates the wallet target and UGX amount, stores a server-side `PENDING` payment with an internal reference (`NP-...`), then calls NardoPay's create-payment-link function with `metadata: { user_id, deposit_reference }`, `webhook_url` and `redirect_url`. The response returns `checkoutUrl` (the returned NardoPay `url`), `referenceId` and the fee/net amounts. The frontend redirects to NardoPay checkout and polls `POST /api/payments/status` after the return. The **8% developer fee** is deducted from the gross deposit; the wallet is credited with the net amount only when NardoPay sends a signed `payment.completed` webhook to `POST /api/payments/nardo-webhook` (`X-NardoPay-Signature` is the hex HMAC-SHA256 of the exact raw body keyed with `NARDOPAY_WEBHOOK_SECRET`, verified before parsing). The fee is credited to the platform wallet as `DEV_FEE` (`DEP-FEE-<reference>`); crediting is idempotent, ignores duplicate/mismatched events and records failed/cancelled/expired payments as `FAILED`. Redirect/browser return alone never credits a wallet.
- **Student withdrawal requests:** a student submits a request from `PLAY` or `SAVINGS` (`POST /api/users/:id/withdrawal-request`) with the teacher's payout `teacherPhone` and optional `studentName` (defaults to the student account name; max 100 characters). Pending requests reduce the spendable balance; no funds move yet. Request rows store `teacher_phone`, `student_name`, `school_code` and timeline metadata, and every reviewer can see them.
- **Review:** a linked `PARENT`, a school-scoped `FINANCE_ADMIN`/`SCHOOL_ADMIN` for their own school, or an `ADMIN` approves or rejects. **Approval deducts the gross amount** from the source balance and records a `WITHDRAWAL` ledger row describing gross and net after the 8% developer fee. Statuses: `PENDING → APPROVED | REJECTED`; `APPROVED → PAID`.
- **Manual payout recording:** the linked parent, a same-school finance admin, or a super admin pays the approved net amount (`gross − 8% fee`) outside the app (mobile money or cash) to the teacher's phone, then calls `POST /api/payments/withdraw-requests/:id/payout` with `{ phone?, reference? }` (or `POST /api/payments/withdraw-requests/:id/approve|reject` for review). No external payout provider is called. The request stores `payout_phone`, `payout_mode: "manual"`, an optional `payout_reference` (defaults to `WR-PAY-<id>`), `paid_at`, and becomes `PAID`; the 8% fee is credited to the platform wallet (`WR-FEE-<requestId>`).
- **Central super-admin management:** `GET /api/payments/withdraw-requests` returns every request for `ADMIN` and only the caller's selected school for `FINANCE_ADMIN` (linked children for `PARENT`, own requests for `STUDENT`; teachers get `403`). `admin.html` exposes a **Withdrawals** section with totals, status filter, search and review/record-payout actions across all schools.
- **Finance super admin role:** only an `ADMIN` can create a `FINANCE_ADMIN` for a chosen `schoolCode` (`POST /api/users/register` with `role: "FINANCE_ADMIN"`). A finance admin signs in on `login.html` with the finance role and lands on `finance.html`, where they can view same-school students and wallets, start NardoPay checkouts for same-school student wallets (`POST /api/payments/nardo-deposit`), check same-school deposit statuses, and approve/reject/record manual payouts for same-school withdrawal requests. Any user, wallet, school, report, withdrawal request or payment belonging to another school is rejected with `403`, and finance admins cannot create users, change passwords or access the super-admin dashboard.
- **Withdrawal SMS notifications:** when Yoola SMS is configured, `notifyService.js` sends non-blocking fixed-template SMS messages to the student's phone on submission/review and to the payout phone when a payout is recorded. Failures are swallowed so money operations never depend on SMS delivery.
- **Direct withdrawals:** `POST /api/payments/withdraw` lets a non-student withdraw their own wallet, or an ADMIN withdraw for a user, recording the payout manually (`payout_mode: "manual"`). Students must use the request flow. The 8% developer fee applies here too.
- **Term fee info:** `GET /api/admin/lock/fee-info` reports `parentTermFeeUgx: 5000` and `developerFeePercent: 8`; the lock modal shows the line `5,000 Ugx per parent per term; 8% developer fee on transactions.`
- **Parent term subscription gate:** while the platform is locked, a parent pays the fixed **UGX 5,000** term subscription (`POST /api/payments/subscription`) through NardoPay's separate subscription link (`https://nardopay.com/p/schoolarhubugfixedsubscription`). Only `PARENT` accounts can pay — students, teachers, finance admins and super admins never pay. Paying creates a `PENDING` `subscriptions` row (`SUB-...` reference, 120-day term by default) and returns a NardoPay `checkoutUrl`. The subscription becomes `PAID` only when NardoPay sends a signed `payment.completed` webhook to `POST /api/payments/nardo-subscription-webhook` (`X-NardoPay-Signature` verified with `NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET`); duplicate events are idempotent. A paid parent unlocks their own account **and every student linked to them** (`users.parent_id`), so a linked student whose parent has not paid receives `402 SUBSCRIPTION_REQUIRED` from protected APIs and sees a "waiting for parent" notice. The paywall lifts automatically when the super admin unlocks the platform.

---

## Parent linking and family chat

- Parents are linked to students by the parent's **registered email** (`parentEmail`). Sending `parentId` to the create-user or link-parent endpoints is rejected with `400` (`Link a parent using their registered email address (parentEmail), not a parent ID.`). `GET /api/users/:id/children` and wallet/user views enforce role scoping (a parent only sees their own linked children).
- Parent↔student chat (`GET /api/chat/messages/:otherUserId`, `POST /api/chat/messages`) is allowed only between a linked parent and child; anyone else gets `403`.
- **Students may send at most 2 chat messages per UTC calendar day**, enforced server-side on `POST /api/chat/messages`; the third attempt returns `429`. `GET /api/chat/quota` reports `{ limit: 2, sent, remaining }` for students (parents get `{ limit: null, ... }`).

---

## Platform maintenance lock

- `GET /api/admin/lock/status` and `GET /api/admin/lock/fee-info` are public (every portal checks lock state on start).
- `POST /api/admin/lock/lock` and `POST /api/admin/lock/unlock` are **super-admin only**; anonymous callers and non-admin roles always receive **403**.
- Lock state is persisted in memory in offline mode and in `platform_settings` (`key = 'webapp_lock'`) in live mode.
- When locked, every sign-in/role portal — the login page and the student, parent, teacher, school-admin, finance and super-admin portals — opens a modal titled **Webapp maintenance** with the maintenance message, who locked it and when, plus the fee line:
  `5,000 Ugx per parent per term; 8% developer fee on transactions.`
- With the platform locked, unpaid parents see a **Pay 5,000 UGX with NardoPay** action in that modal and linked students see a waiting-for-parent notice with **Check again**. An active subscriber (and their linked students) is not blocked by the modal and can keep using the app while it stays locked; teachers, school admins, finance admins and super admins are never gated.
- The **Unlock platform** button only appears when the stored session user has role `ADMIN`. On `admin.html`, the *Platform lock* card locks or unlocks the platform.

---

## Super-admin data tools (bulk CSV users and school backup/restore)

The **Data tools** card in `admin.html` (sidebar link `#data-tools`) and all `/api/admin/data/*` endpoints are restricted to the `ADMIN` super admin. The server applies auth/RBAC both in the router (`requireAuth, requireRole('ADMIN')`) and before body parsing, and uses bounded JSON parsers (1 MB for `users/import`, 4 MB for `schools/import` before the global 512 KB parser is bypassed for that path). Exports never include password hashes, `auth_id` or secrets.

- **Selected-user CSV export:** `GET /api/admin/data/users/export?ids=1,2,...` exports up to **500** selected user IDs as a CSV attachment (`username,email,role,school_code,phone_number,class_name,parent_email,approved,created_at`). No password/hash columns are ever included. Cells beginning with `=`, `+`, `-`, `@`, tab or carriage return are prefixed with `'` to prevent spreadsheet formula injection. Empty/invalid/too-many IDs return `400`; unknown IDs return `404`.
- **Bulk CSV user import:** `POST /api/admin/data/users/import` with `{ csv }` validates and imports up to **350 KB / 250 data rows** inside `withLock('admin-user-csv-import')`. Required headers are `username,email,role`; optional headers are `school_code`, `phone_number`, `class_name`, `parent_email`, `password`, `approved` (common header aliases are accepted; duplicate mapped headers are rejected). Existing emails and duplicate emails inside the file are skipped. `parent_email` must resolve to an existing `PARENT` or a `PARENT` in the same CSV, in the same school; blank `password` generates a 12-character temporary password returned **once** in the response, while an explicit password accepts boolean `approved` (`true/false`, etc.). The response is `{ message, totalRows, created, skipped, warnings, summary }`; `created[].temporaryPassword` is shown once and the UI offers a one-time credentials CSV download. Wallets are created for imported users.
- **School backup export:** `GET /api/admin/data/schools/:schoolCode/export` returns a JSON attachment (`schoolarhub-<code>-backup-<stamp>.json`, `Cache-Control: no-store`) with `format: "schoolarhub-ug.school-data"`, `version: 1`, `school`, ref-keyed `users` (no password/auth fields; `parent_ref` and `owner_ref` instead of raw IDs), `wallets`, `subjects`, `quizzes`, `questions`, `attempts`, `transactions`, `withdrawal_requests` and `counts`. Unknown schools return `404`.
- **School backup import:** `POST /api/admin/data/schools/import` with `{ data: <bundle> }` (JSON string or object) validates the whole bundle before writing and always creates a **new** school inside `withLock('admin-school-data-import')`. The backup is never merged into an existing school: the code is kept if free, otherwise the next `SCH-nnn` is assigned, and duplicate names receive an `(Imported)`, `(Imported 2)`… suffix. Users, wallets and parent links are created (with temporary passwords returned once in `credentials`), and owner/subject/quiz/question/attempt/transaction/withdrawal references are remapped to the new IDs. Invalid format/version, `ADMIN` users in a school backup, missing/invalid references and oversized payloads return `400` with no partial writes. The response (`201`) is `{ message, school, summary, credentials }`; the UI shows the new school code and offers one-time credentials CSV download.

---

## API reference

Base URL: `http://localhost:3000`. All responses are JSON. Protected routes expect `Authorization: Bearer <token>`; tokens are HMAC-SHA256 signed and expire after `TOKEN_TTL_SECONDS` (default 12 hours). Invalid/expired tokens return `401`.

| Prefix | Endpoints (summary) |
| --- | --- |
| `GET /api/health` | `{ status: "healthy", mode: "in-memory" \| "live", checks: { database, nardoPay, subscription, sms } }` — never probes Supabase per request |
| `/api/auth` | `POST /login`, `GET /me`, `POST /logout`, `POST /forgot-password` (email or Ugandan phone; SMS OTP via Yoola), `POST /reset-password`, `POST /phone/send-code`, `POST /phone/verify`, `GET /phone/status`, `GET /sms/status` + `POST /sms/test` (ADMIN), `POST /users/:id/reset-password` (ADMIN/SCHOOL_ADMIN), `GET /schools`, `POST /register` |
| `/api/schools` | `GET /` (ADMIN, enriched), `POST /register` (public; owner chooses password, generates `SCH-nnn`, unapproved), `POST /:schoolCode/approve` (ADMIN), `GET /:schoolCode` |
| `/api/users` | `GET /` (role-scoped; `FINANCE_ADMIN` sees only their selected school; filters `role`, `schoolCode`), `GET /:id`, `PUT /:id` (ADMIN/SCHOOL_ADMIN), `POST /register` (ADMIN/SCHOOL_ADMIN; `FINANCE_ADMIN` requires ADMIN + `schoolCode`; `parentEmail` only, `parentId` rejected), `PUT /:id/link-parent` (ADMIN/SCHOOL_ADMIN; `parentEmail`), `GET /:id/children`, `GET /:id/wallet`, `POST /:id/withdrawal-request` (STUDENT; requires `teacherPhone`, optional `studentName`), `GET /:id/withdrawal-requests`, `PUT /withdrawal-requests/:id/approve` |
| `/api/quiz` | `GET /subjects`, `POST /subjects`, `GET /quizzes` (students see only their class's quizzes), `POST /quizzes` (TEACHER/SCHOOL_ADMIN/ADMIN; requires class target or `allClasses: true`), `GET /quizzes/:id/questions` (class-checked), `GET /quizzes/:id/analytics` (owning teacher/school admin/super admin), `GET /quizzes/:id/leaderboard` (class-scoped), `GET /attempts/:studentId`, `POST /start`, `POST /submit` |
| `/api/payments` | `POST /nardo-deposit` (auth; parent for a linked child, ADMIN, finance admin or school admin for a same-school target), `POST /nardo-webhook` (public; signed NardoPay events), `POST /subscription` (auth; PARENT only, fixed UGX 5,000 while locked), `POST /nardo-subscription-webhook` (public; signed NardoPay subscription events), `GET\|POST /subscription/status` (optional auth; lock + subscription state), `POST /status` (auth; owner, initiator, ADMIN or same-school `FINANCE_ADMIN`), `POST /withdraw` (auth; manual payout recording), `GET /withdraw-requests` (auth, role-scoped), `POST /withdraw-requests/:id/approve`, `POST /withdraw-requests/:id/reject` (parent/finance admin same school/super admin), `POST /withdraw-requests/:id/payout` (parent, same-school finance admin, super admin; manual payout recording) |
| `/api/wallet` | `GET /:userId`, `GET /:userId/transactions` |
| `/api/chat` | `GET /quota`, `GET /messages/:otherUserId`, `POST /messages` — linked parent↔child only |
| `/api/admin/lock` | Public `GET /status`, `GET /fee-info`; super-admin `POST /lock`, `POST /unlock` (403 otherwise) |
| `/api/dashboard` | `GET /summary`, `GET /developer`, `GET /developer/logs` (ADMIN) |
| `/api/reports` | `GET /:schoolCode`, `GET /student/rankings/:schoolCode` |
| `/api/public` | `GET /forms/status`, `POST /careers/application` (Marketing Officer / Finance Administrator interview sign-up, relayed to FormSubmit.co), `POST /partnerships/application` (partnership enquiry, relayed to FormSubmit.co), `POST /data-protection/accept` (Data & Idea Protection acknowledgement + typed signature, relayed to FormSubmit.co) |
| `/api/admin/data` | `GET /users/export?ids=1,2,...` (ADMIN; selected-user CSV, max 500 IDs), `POST /users/import` (ADMIN; `{ csv }`, max 350 KB / 250 rows), `GET /schools/:schoolCode/export` (ADMIN; JSON backup), `POST /schools/import` (ADMIN; `{ data }`, creates a new school); 401/403 for every other caller |

Users and user details always expose `parent_id` (nullable) and never expose `password_hash`. Validation failures return `400` with a readable `message`; missing resources return `404`; unauthorized roles return `403`; invalid credentials return `401`.

### Payload notes

- **Login:** `{ email, password, role?, schoolCode? }` — roles include `STUDENT`, `PARENT`, `TEACHER`, `SCHOOL_ADMIN`, `FINANCE_ADMIN` and `ADMIN`; `schoolCode` is optional and when blank the account is looked up by email across schools. Pending school owners get `403` until a super admin approves the school.
- **Create user (ADMIN/SCHOOL_ADMIN):** `{ username, email, password?, role, schoolCode?, phoneNumber?, className?, parentEmail? }`. `ADMIN` can create any role including `ADMIN` and `FINANCE_ADMIN`; creating a `FINANCE_ADMIN` requires `schoolCode` and scopes that finance admin to the selected school. `SCHOOL_ADMIN` can only create `STUDENT`, `PARENT` and `TEACHER` in their own school. When `password` is omitted, a random temporary password is generated and returned once in `temporaryPassword`.
- **Create quiz:** `{ title, subjectId, defaultTimeLimitSeconds?, classNames?: ["S.2 West"], allClasses?: true, expiresAt?, questions: [{ text, options: { A, B, C, D } | option_a..d, correctOption: "A" | correct_option, timeLimitSeconds? }] }`. Either `classNames` (1–10 names) or `allClasses: true` is required. `default_time_limit_seconds` and per-question `time_limit_seconds` must be 5–600; omitted default is 30.
- **Start quiz:** `{ studentId, quizId, stakeAmount }` → `{ attemptId, newBalance, questions: [{ text, effective_time_limit_seconds, ... }] }` (answer keys omitted for students). Rejects stakes below UGX 100, another class's quiz (`403`), and repeat attempts (`400`).
- **Submit quiz:** `{ attemptId, answers: ["A","C","B","D","A"], questionTimes: [5000, 900, ...] }` → `{ score, correctAnswers, totalQuestions, result: { multiplier, stake, payout, fee, savingsRedirected, newPlayBalance, newSavingsBalance, ... } }`. A graded attempt cannot be submitted twice (`400`).
- **Analytics response:** `{ quiz, class_label, questions: [...], questionStats: [{ index, question_id, text, options, correct_option, total_attempts, correct_count, wrong_count, unanswered_count, wrong_rate, wrong_choices, most_common_wrong }], attempts: [{ attempt_id, student_id, student_name, student_email, class_name, score, correct_answers, total_questions, submitted_at, failures: [{ index, question_id, text, correct_option, student_answer, answered }], correct_questions }], summary: { totalAttempts, averageScore, passRate, studentsWithFailures, mostFailedQuestions } }`.
- **Leaderboard response:** `{ quiz, className, classLabel, totalAttempts, entries: [{ rank, student_id, student_name, class_name, score, correct_answers, total_questions, submitted_at, isCurrentStudent }], currentStudentId, currentStudentRank }`.
- **NardoPay deposit:** `POST /api/payments/nardo-deposit` with `{ userId, amount, currency? }` (UGX only) stores a `PENDING` payment and returns `{ checkoutUrl, referenceId, reference, amount, fee, netAmount, currency, status: "PENDING", mode: "live", provider: "NardoPay" }`. Redirect the user to `checkoutUrl` (NardoPay's returned `url`) to complete payment. NardoPay sends signed webhook events to `POST /api/payments/nardo-webhook`: `X-NardoPay-Signature` is the hex HMAC-SHA256 of the exact raw JSON bytes using `NARDOPAY_WEBHOOK_SECRET` (verified before parsing), `X-NardoPay-Event` names the event, and `metadata.deposit_reference` matches the stored reference. Only verified `payment.completed` events credit the wallet; amounts/currency/user must match the stored payment, duplicate events are idempotent, and failed/cancelled/expired events mark the payment `FAILED` if uncredited. A browser return or status poll never credits a wallet on its own.
- **Parent term subscription:** `POST /api/payments/subscription` with `{}` (PARENT only; returns `403` for other roles, `409` when already active, `400` when the platform is unlocked) creates a `PENDING` `SUB-...` subscription and returns `{ checkoutUrl, referenceId, reference, amount: 5000, currency: "UGX", term, status: "PENDING", provider: "NardoPay" }`. Redirect the parent to `checkoutUrl`. NardoPay sends signed webhook events to `POST /api/payments/nardo-subscription-webhook`: `X-NardoPay-Signature` is the hex HMAC-SHA256 of the exact raw JSON bytes using `NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET`, `metadata.subscription_reference` matches the stored reference, and `metadata.parent_user_id` must match the stored parent. Only verified `payment.completed` events with matching amount/currency mark the row `PAID`, set `paid_at`, `term` and `expires_at` (default 120 days) and unlock the parent + linked students. Failed/cancelled/expired events mark an unpaid subscription `FAILED`. `GET`/`POST /api/payments/subscription/status` returns `{ isLocked, gateApplies, required, active, role, parentId, parentName, amount, term, expiresAt, reason, subscription }` and is reachable even while gated; other protected APIs return `402` with `code: "SUBSCRIPTION_REQUIRED"` for unpaid parents/students while locked.
- **Withdrawal request:** `{ amount, source: "PLAY"|"SAVINGS", teacherPhone, studentName?, reason? }` (student's own id in path). `teacherPhone` is required and normalised to `256XXXXXXXXX`; `studentName` is optional (max 100 characters) and defaults to the student account name. The response includes `requestId`, `status`, `source`, `studentName`, `teacherPhone` and `request`; approval returns `fee`, `netAmount`, `newBalance`; manual payout recording accepts `{ phone?, reference? }` and returns `{ status: "PAID", grossAmount, fee, netAmount, phone, referenceId, payoutReference, mode: "manual", payoutMode: "manual", request }`.
- **School registration:** `{ name, ownerName, ownerEmail, ownerPassword, phoneNumber? }` → `{ code, ownerEmail, school, owner }`. The owner signs in only after a super admin approves the school; there is no automatic temporary password.
- **Forgot/reset password:** `POST /api/auth/forgot-password` with `{ identifier, schoolCode? }` (also accepts `{ email }` or `{ phone }`; identifier may be the account email or a Ugandan phone number) returns a generic message. When the account has a phone number on file and Yoola SMS is configured, a 6-digit code is sent by SMS via Yoola (`POST /api/auth/forgot-password` state says `delivery: "sms"`). Only when `EXPOSE_RESET_CODE=true` (local development) is a six-digit `resetCode` included. `POST /api/auth/reset-password` with `{ identifier, code, newPassword, schoolCode? }` (or `email`/`phone`) sets the new password; codes expire after `OTP_TTL_MINUTES` (default 10), are invalidated after 5 failed attempts and can be requested again only after a per-account cooldown (`OTP_RESEND_COOLDOWN_SECONDS`, default 60s, skipped in local `EXPOSE_RESET_CODE` mode).
- **Phone verification (signed-in portals):** `POST /api/auth/phone/send-code` with `{ phoneNumber }` normalises the number to `256XXXXXXXXX`, stores a hashed 6-digit code and texts it via Yoola. `POST /api/auth/phone/verify` with `{ code }` marks `phone_verified: true` and saves the number, returning `{ message, user }`. `GET /api/auth/phone/status` returns `{ phone_number, phone_verified }`. Codes expire after `OTP_TTL_MINUTES`, allow 5 attempts and share the per-account resend cooldown. In local development (`EXPOSE_RESET_CODE=true`) the code is returned as `code`.
- **SMS provider (super admin):** `GET /api/auth/sms/status` returns `{ configured, mode: "live" | "sandbox" | "simulated", senderId, baseUrl, balance? }` without exposing the API key; `POST /api/auth/sms/test` with `{ phoneNumber }` sends a test SMS (admin only, uses the shared OTP rate limit).
- **Public careers application:** `POST /api/public/careers/application` with `{ role: "MARKETING_OFFICER" | "FINANCE_ADMINISTRATOR", fullName, email, phone, services: [...], startDate: "YYYY-MM-DD", engagement, workArrangement, interviewMode, expectedPayUgx?, commissionExpectation?, notes?, consentAccurate: true, consentLegal: true, agreementVersion: "1.0" }` plus optional applicant/interview details (see form fields). Requests only an interview — not an employment offer — and takes no applicant fees. Returns a reference (`SH-JOB-MKT-…` / `SH-JOB-FIN-…`); relay failure returns `502` with the support email.
- **Public registered-schools directory:** `GET /api/public/schools` (no auth) returns a JSON array of approved schools sorted by name, each with only `{ name, code, approved: true, created_at }`. Pending or unapproved schools are hidden, and owner names, emails, phone numbers, passwords and member records are never returned. Used by the `schools.schoolarhubug.com` directory page; the response is cacheable for 60 seconds and still sits behind the general `/api` limiter.
- **Public partnership application:** `POST /api/public/partnerships/application` with `{ organisationName, organisationType, district, website?, learnerCount?, contactName, roleTitle?, email, phone, partnershipTypes: [...], message, consentContact: true, consentLegal: true, agreementVersion: "1.0", _honey? }`. `organisationType` must be one of the eight listed types, `website` must be `http(s)` when given, `learnerCount` must be a whole number 0–1,000,000, `partnershipTypes` must contain at least one of the seven listed options, `message` must be 10–1500 characters, and the phone is normalised to `256XXXXXXXXX`. Returns `{ success, reference: "SH-PART-YYYYMMDD-XXXXXX", organisationName, message }` (no applicant email/PII echoed); the relayed FormSubmit payload includes the `SH-PART` reference, `_replyto`, organisation/contact/district/website/learner count/interests/message, consent flags, legal version (`1.0`), submitted IP and user agent. The enquiry creates no partnership or fee until a separate written agreement; relay failure returns `502` with the support email.
- **Public data-protection acknowledgement:** `POST /api/public/data-protection/accept` with `{ fullName, email, phone?, organisation?, relationship, infoTypes: [...], acceptAgreement: true, acceptConfidentiality: true, acceptBreachNotice: true, acceptEvidence: true, signature, agreementVersion: "1.0" }` (typed `signature` must match `fullName`). Records a timestamped acknowledgement (`SH-DPA-…`) and relays it to `schoolarhubug@gmail.com`. It is not legal advice and does not guarantee any court outcome; have a Ugandan advocate review before relying on it. Version/required checkboxes/typed signature/honeypot are enforced server-side, and logs never include PII.
- **Admin data import/export:** see *Super-admin data tools* above. CSV export allows only IDs, imports skip existing/invalid rows and report them, blank passwords are generated and returned once in `temporaryPassword`, school backups are validated in full before creating a new school, and responses never contain `password_hash` or `auth_id`.

---

## Testing

```powershell
# Start the server in one terminal with a fresh blank in-memory store and the
# local NardoPay (43111) and FormSubmit (43112) mock endpoints used by the suite:
$env:SUPABASE_URL = "http://127.0.0.1:9"; $env:EXPOSE_RESET_CODE = "true"; $env:YOOLA_SIMULATE = "true"
$env:NARDOPAY_CREATE_LINK_URL = "http://127.0.0.1:43111/create"
$env:NARDOPAY_SUBSCRIPTION_LINK_URL = "http://127.0.0.1:43111/create"
$env:FORM_SUBMIT_URL = "http://127.0.0.1:43112/formsubmit"
npm start

# In another terminal, run the end-to-end suite (it starts the mocks on 43111/43112):
$env:SMOKE_BASE = "http://127.0.0.1:3000"; $env:EXPOSE_RESET_CODE = "true"; npm run smoke

# Point at another host/port if needed
$env:SMOKE_BASE = "http://127.0.0.1:3100"; npm run smoke
```

`smoke-test.js` uses only Node's built-in `fetch` and `http`, prints **PASS/FAIL** for every check and exits non-zero if anything fails. It expects a **freshly started server** (it mutates state and exercises rate limits) and boots the private ADMIN from `.env` without printing the credentials. The suite starts local mock servers: NardoPay create-link on `SMOKE_NARDO_MOCK_PORT` (default `43111`, signing webhooks with the local `NARDOPAY_WEBHOOK_SECRET` / `NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET`) and FormSubmit on `SMOKE_FORM_MOCK_PORT` (default `43112`, path `/formsubmit`; `relay-fail@example.com` simulates an HTTP 500 relay failure). Start the app server with the `*_LINK_URL` and `FORM_SUBMIT_URL` variables above so checkouts and emails never touch live providers or real inboxes. It covers **708 checks**:

1. Health endpoint shape (`database`, `nardoPay`, `subscription`, `sms`) and the static portals/pages: landing page (hero slideshow of seven local JPEGs, **Why get involved** audience section, **Schools we want to work with** gallery, nav/CTA/footer links), split login page (no careers section), careers page (role tabs/forms/fee text/support link), partnership page (form fields/enums/legal disclaimer/support link, absolute apex links + partnership-subdomain canonical), registered-schools page (search controls, TOC anchors, approved-only/8%/UGX 5,000 copy, schools-subdomain canonical, apex links), support page (lookup table messages, 8% fee and UGX 5,000/100 amounts, TOC anchors, contact email, CSP), legal pages (cross-links, partnership/privacy/terms mentions, print button), local image serving, CSP-safe ES5 script markers, `login.html` redirects, plus the design-system, finance portal and class-targeting markers. Host-based subdomain checks use the `Host` header against the running server: `schools.schoolarhubug.com` and `partnership.schoolarhubug.com` serve their page at `/`, `/index.html` and the named `.html` alias (port stripped, strict CSP, no inline handlers), serve `/style.css`, `/app.js` and `/api/*`, redirect other pages (`login.html`, portal, legal) to `https://schoolarhubug.com/...` with `302` (query preserved), while the apex and unconfigured hosts keep serving the landing page.
2. School registration (unapproved owner cannot sign in), super-admin approval, owner sign-in, duplicate rejection, invalid phone, and the public registered-schools directory `GET /api/public/schools` (empty on a blank platform, pending school hidden, approved school listed with only `name`/`code`/`approved`/`created_at` and no owner email/name/password fields, both approved schools sorted by name).
3. Admin/teacher/school-admin/parent/student creation, parent linking by `parentEmail` (and `parentId` rejection), role/school scoping and login checks.
4. Platform lock permissions and the parent term subscription gate: lock/unlock role checks, fee info and maintenance line; while locked an unpaid parent and their linked student get `402 SUBSCRIPTION_REQUIRED`, teachers/admins are not gated, students cannot start a subscription, a parent's mock NardoPay checkout stays inactive until a signed subscription webhook arrives, wrong signatures/amounts are rejected, duplicate webhooks are idempotent, and the paid parent plus linked students regain access while another unpaid parent stays blocked.
5. Subjects and quizzes: teacher timing validation (default 4s rejected, 5–600s accepted), per-question overrides and effective timings, class targeting required, student quiz lists filtered to their class, cross-class questions/start rejected (`403`).
6. Quiz attempts: stake minimum, payout tier boundaries, perfect 3× payout with 8% fee on profit, weak-attempt savings redirect with 8% fee, 60% 2× payout, repeat submit rejected, attempt history.
7. Teacher failure analytics (per-student failures, correct answers, question stats, summary, access control) and class leaderboards (rank, class scoping, current-student marker, access control).
8. Parent dashboard and NardoPay deposits: mocked create-link payload assertions, browser return cannot credit a wallet, invalid signatures and mismatched amount/currency/user rejected, signed `payment.completed` credits net of the 8% developer fee, duplicate webhook idempotency, `payment.failed` handling, status permissions, linked-children visibility, wallet/ledger scoping.
9. Savings and play withdrawal requests: teacher phone and student name validation, pending balance reservation, parent review, approval deducts gross and records net after 8% fee, rejection, manual payout recording (net) with `DEV_FEE` and `payout_mode: "manual"`, status transitions and admin/other-parent access control.
10. Family chat: linked parent/student messaging, 2-message daily UTC cap for students (`429` on third), teacher/stranger denied, quota endpoint.
11. Password reset flow (development `EXPOSE_RESET_CODE`), reset by email or registered phone, admin/school-admin reset permissions, SMS provider status permissions, phone verification (send hashed SMS code, wrong/used code rejection, verified status and `/me` flag).
12. Final dashboards, developer-fee ledger (6 fee rows for the fee events exercised), school reports/rankings and logout.
13. Finance super admin: super-admin-only creation with a selected school, scoped login, same-school-only users/wallets/schools/NardoPay deposits/payment status/withdrawals, cross-school `403` checks, deposit fee credit, finance approval/rejection/manual payout recording, and updated developer ledger totals.
14. Public careers, partnership and Data & Idea Protection forms: required-field/role/honeypot/typed-signature/version validation for careers, partnership (organisation name/type, district, http(s) website, whole learner count, email, Ugandan phone, partnership interests required/known, message length, contact/legal consent, stale agreement version) and data-protection forms; FormSubmit relay payloads through the local mock (including `SH-JOB-MKT-…`, `SH-JOB-FIN-…`, `SH-PART-…` and `SH-DPA-…` references, `_replyto`, template options, consent/legal fields and audit metadata); accepted partnership responses echo no applicant email/password; honeypot silent success without relaying; simulated relay failure (`502` with support email) for all form types; and `GET /api/public/forms/status`.
15. Super-admin data tools: anonymous/school-admin/finance/student/teacher denial (`401`/`403`) on all data endpoints, selected-user CSV export (attachment headers, only selected rows, formula neutralisation, no password/hash/auth fields, ID/empty/too-many/unknown validation), CSV import (quoted fields/header aliases, same-file parent linking, temporary passwords returned once, explicit-password pending account, duplicate/existing/invalid/school/parent skips, 350 KB and 250-row limits, no secrets in responses, imported users signing in), school backup export (format/version/school/owner/parent refs/counts and no password/auth fields), school backup import (new code/renamed duplicate copies, full remapping of users/wallets/subjects/quizzes/questions/attempts/transactions/withdrawals, owner and parent refs, one-time credentials, login to imported school, original school unchanged, invalid format/version/role/parent/owner rejection with no partial writes).

**Restart the server after the smoke test** to restore a blank in-memory store (`Ctrl+C`, then `npm start`).

**Browser verification (optional):** the public pages and admin data-tools UI were also exercised in headless Edge with no console, CSP or uncaught exceptions — 70 checks across the landing page (desktop and 390×844 mobile): seven slides with loaded images, auto-advance, prev/next/dot controls, pause/resume, theme toggle, the four-card **Why get involved** audience section, seven-image gallery with no horizontal overflow; split `login.html` (sign-in only, legal/partnership/careers/support links); `careers.html` (Marketing/Finance tabs, keyboard switching, validation and mock-relay submissions); `partnership.html` (validation, mock-relay success with `SH-PART` reference, reset, mobile layout); `support.html` (lookup table, TOC anchors, theme toggle, contact email, active nav, mobile table wrapper scrolling without page overflow); legal pages (`terms.html` with 8% fee text and no stale 10% text, `privacy.html`, `data-protection.html` with mock-relay signature submission, print button) — plus the 30-check admin data-tools run (checkbox selection, selected-user CSV export, CSV import with one-time credentials, school backup export/import, credentials CSV and mobile stacking). Browser tests do not send real email; always use the local FormSubmit mock (`SMOKE_FORM_MOCK_PORT` / `FORM_SUBMIT_URL`).

Manual checks worth repeating after changes: sign in as the super admin, lock the platform from *Platform lock* and confirm the maintenance modal appears on the login, parent and student portals; confirm an unpaid parent sees **Pay 5,000 UGX with NardoPay** while the admin modal has **Unlock platform** and the student modal has **Check again**; after a confirmed subscription the parent and linked student can keep working while the platform stays locked; as a teacher publish a quiz to `S.2 West`, sign in as an S.2 West student (sees it) and an S.1 East student (does not see it); take the quiz and confirm the countdown ticks, auto-advances, auto-submits, shows *Attempt graded* and opens the class leaderboard; as the teacher open *Results* and confirm each missed question and wrong choice appears. Sign in as a student, request a withdrawal with a teacher's payout phone number and your name, then sign in as the super admin and confirm it appears in the *Withdrawals* section for approval and manual payout recording. Create a finance admin for one school from *All users* → *Add user*, sign in as that finance admin to open `finance.html`, confirm only that school's students/wallets appear, start a NardoPay checkout and approve/record a payout for a same-school request. Open *Forgot password?* and request a reset code with an email or phone number (in local development the code is shown and autofilled; in production it arrives by SMS), and sign in to any portal and use the *Verify phone* button in the topbar to send and enter a 6-digit SMS code.

---

## Going live (Supabase + NardoPay)

Copy `.env.example` to `.env` and fill in what you need. Blank Supabase credentials keep the store in-memory; deposits require NardoPay credentials, and withdrawals are always paid outside the app and recorded manually.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `3000`) |
| `NODE_ENV` | `development` \| `production` |
| `CORS_ORIGIN` | Comma-separated allowed browser origins; blank = same-origin only |
| `TOKEN_SECRET` | HMAC secret for signed session tokens (required for stable sessions across restarts in production) |
| `TOKEN_TTL_SECONDS` | Session lifetime in seconds (default `43200` = 12 hours) |
| `BOOTSTRAP_ADMIN_NAME`, `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | Private first-run super administrator (never expose) |
| `EXPOSE_RESET_CODE` | Local development only; `false` (default) never returns reset codes / OTP codes |
| `YOOLA_API_KEY`, `YOOLA_BASE_URL`, `YOOLA_SENDER_ID`, `YOOLA_TIMEOUT_MS`, `YOOLA_SANDBOX` | Yoola SMS OTP delivery (`https://yoolasms.com/api/v1`); `YOOLA_SANDBOX=true` adds Yoola's sandbox flag (it may still check credits) |
| `YOOLA_SIMULATE` | Local/test only: skip Yoola entirely (no network, no SMS, `checks.sms.status = "simulated"`); pair with `EXPOSE_RESET_CODE=true` for automated tests |
| `OTP_TTL_MINUTES`, `OTP_RESEND_COOLDOWN_SECONDS` | OTP lifetime (default 10) and per-account resend cooldown (default 60) for password reset and phone verification |
| `APP_NAME`, `SUPPORT_EMAIL` | Branding / support contact (`schoolarhubug@gmail.com`) |
| `APP_BASE_URL`, `SCHOOLS_HOST`, `PARTNERSHIP_HOST` | Canonical apex origin (default `https://schoolarhubug.com`) and host-based subdomain routing (`schools.schoolarhubug.com`, `partnership.schoolarhubug.com`). Subdomain root serves the directory/partnership page; other pages redirect to `APP_BASE_URL`. See [`docs/DEPLOYMENT-SUBDOMAINS.md`](./docs/DEPLOYMENT-SUBDOMAINS.md) |
| `FORM_SUBMIT_URL` | FormSubmit.co AJAX relay URL for the public careers, partnership and Data & Idea Protection forms (default `https://formsubmit.co/ajax/schoolarhubug@gmail.com`; override only for local/mock testing). The first real submission requires the inbox owner to click FormSubmit's one-time activation email |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Enable Supabase live queries; service-role key is used by the server helpers |
| `NARDOPAY_API_KEY`, `NARDOPAY_WEBHOOK_SECRET`, `NARDOPAY_WEBHOOK_URL`, `NARDOPAY_CREATE_LINK_URL` | Enable live NardoPay deposits (create-payment-link + signed webhooks; default create link URL `https://nardopay.com/p/schoolarhubugplaywalletdeposit`) |
| `NARDOPAY_SUBSCRIPTION_API_KEY`, `NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET`, `NARDOPAY_SUBSCRIPTION_WEBHOOK_URL`, `NARDOPAY_SUBSCRIPTION_LINK_URL`, `SUBSCRIPTION_FEE_UGX`, `SUBSCRIPTION_TERM_DAYS` | Enable the fixed parent term subscription paid through NardoPay while the platform is locked (defaults: amount `5000` UGX, term `120` days, link `https://nardopay.com/p/schoolarhubugfixedsubscription`, webhook `https://schoolar-hub-ug.onrender.com/api/payments/nardo-subscription-webhook`) |

**Supabase:** create a project, open the SQL editor and run [`supabase-schema.sql`](./supabase-schema.sql). It creates `schools`, `users` (with `password_hash`, no plaintext password column, and role constraint including `FINANCE_ADMIN`), `wallets`, `subjects`, `quizzes` (with `default_time_limit_seconds` and `target_classes` JSONB), `questions` (with `time_limit_seconds` and `order_index`), `quiz_attempts` (with `started_at`, `class_name`, `question_times`), `transactions`, `chat_messages`, `withdrawal_requests` (with `fee`, `net_amount`, `source`, `teacher_phone`, `student_name`, payout fields and `PAID`/`PROCESSING` statuses; idempotent `ALTER TABLE` migrations add the newer columns and indexes for existing projects), `payments`, `subscriptions` (parent term subscription rows with `reference_id`, `parent_user_id`, amount, status, term, `paid_at`, `expires_at`), `password_resets`, `phone_verifications` (hashed OTPs for phone verification) and `platform_settings` — with indexes, the one-attempt-per-quiz constraint, RLS policies and the default unlocked `webapp_lock` row. Then set the three Supabase variables. For a fresh project: create the project, run `supabase-schema.sql` in the SQL editor, copy the project URL plus the publishable/anon key and service-role/secret key into `.env`, then run `npm run supabase:check` before starting the server. The check never prints secret values; it verifies DNS, REST access, key validity and the core tables. A fresh database starts blank; the server bootstraps the first super administrator from `.env` on startup. Startup probes Supabase once and refuses to mark the database live if the key is rejected or the schema is not ready, falling back to the blank in-memory store; `/api/health` reports `checks.database.status = "fallback"` or `"up"`. With credentials valid, schema present and reachable, `/api/health` reports `mode: "live"`. No Supabase call is made per health request.

**NardoPay deposits:** the NardoPay account and support contact is `schoolarhubug@gmail.com`. Set `NARDOPAY_API_KEY`, `NARDOPAY_WEBHOOK_SECRET`, a publicly reachable `NARDOPAY_WEBHOOK_URL` (for example `https://schoolar-hub-ug.onrender.com/api/payments/nardo-webhook`) and `NARDOPAY_CREATE_LINK_URL`. `POST /api/payments/nardo-deposit` stores a pending payment and calls NardoPay's create-payment-link endpoint with the user id and internal reference in `metadata`, then returns NardoPay's checkout `url`. NardoPay echoes `metadata` in webhooks; the webhook route reads the exact raw JSON bytes before body parsing, verifies `X-NardoPay-Signature` (hex HMAC-SHA256 with `NARDOPAY_WEBHOOK_SECRET`), matches the stored payment and amount/currency, then credits the wallet net of the 8% fee exactly once. `/api/health` reports `checks.nardoPay.status` as `"configured"` or `"not-configured"`. Withdrawal payouts are not sent through any provider: after paying the teacher outside the app, an approved request is recorded as `PAID` with `payout_mode: "manual"`.

**NardoPay parent term subscription:** set `NARDOPAY_SUBSCRIPTION_API_KEY`, `NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET`, `NARDOPAY_SUBSCRIPTION_WEBHOOK_URL` (for example `https://schoolar-hub-ug.onrender.com/api/payments/nardo-subscription-webhook`) and `NARDOPAY_SUBSCRIPTION_LINK_URL` (default `https://nardopay.com/p/schoolarhubugfixedsubscription`). The deposit and subscription are two separate NardoPay links/API keys and normally share one webhook signing secret; each route verifies `X-NardoPay-Signature` against its own secret. `POST /api/payments/subscription` (parents only) creates a `PENDING` `SUB-...` row and calls the subscription create-link endpoint with `metadata: { parent_user_id, subscription_reference, purpose: "parent_term_subscription", term }`. Only the signed `payment.completed` webhook to `/api/payments/nardo-subscription-webhook` marks it `PAID` and sets `expires_at` (`SUBSCRIPTION_TERM_DAYS`, default 120); while locked, unpaid parents and linked students receive `402 SUBSCRIPTION_REQUIRED` on protected APIs. `/api/health` reports `checks.subscription.status` as `"configured"` or `"not-configured"` and the configured `amountUgx`.

**Yoola SMS (OTP):** when `YOOLA_API_KEY` is set (and `YOOLA_SIMULATE=false`), `smsService.js` sends password-reset and phone-verification codes through Yoola (`POST /send` with `{ api_key, sender, message, phone }`, `POST /balance` for credit checks). When configured, `notifyService.js` also sends fixed-template withdrawal status notifications (submission, review decision and payout sent); these are best-effort and never block wallet operations. `/api/health` reports `checks.sms.status` as `"configured"` (with `mode: "live"` or `"sandbox"`) or `"simulated"`. With no key or `YOOLA_SIMULATE=true`, no network call is made; pair that with `EXPOSE_RESET_CODE=true` so local tests can read the code from the response. SMS templates are fixed backend strings; the API key is never logged or returned, phone numbers are masked in logs/UI, and codes are stored only as salted hashes with expiry and a 5-attempt limit. `/api/auth/sms/status` lets a super admin confirm configuration and remaining credits. Top up Yoola credits before launch (each SMS costs one credit); a failed send during phone verification returns `502`, and password-reset requests always keep the generic response to avoid leaking which emails/phones have accounts.

**Before production:** set `TOKEN_SECRET` and a strong bootstrap password, set `EXPOSE_RESET_CODE=false` (never expose OTP codes in production), top up the Yoola account and confirm the sender ID is approved, terminate TLS at a reverse proxy, restrict `CORS_ORIGIN`, and review that `users.auth_id` is populated if you later use Supabase Auth RLS policies for direct client access.

---

## Project structure

```
schoolar-hub-ug/
├── server.js                 Express app, CSP/helmet, CORS, rate limiters, health, static SPA, errors
├── config/env.js             Environment loading and defaults
├── supabase.js               Blank store + private ADMIN bootstrap + all Supabase helpers
├── subscriptionService.js    Parent term subscription state (parent pays, linked students inherit)
├── walletService.js          8% developer-fee math and idempotent DEV_FEE crediting
├── smsService.js             Yoola SMS OTP wrapper (password reset, phone verification, masked logs)
├── notifyService.js          Best-effort SMS notifications for withdrawal request status changes
├── quizEngine.js             Grading, payout tiers and settlement (8% fee on profit/weak stakes)
├── middleware/
│   ├── auth.js               Signed-token verification, requireAuth/requireRole/optionalAuth
│   ├── subscriptionGate.js   402 SUBSCRIPTION_REQUIRED gate for parents/students while locked
│   ├── validation.js         Request validation rules (including quiz class targets/timing)
│   ├── security.js           Rate limiters (api/auth/login/payment/chat/quiz/write/publicForm)
│   ├── logger.js             Optional winston/morgan with console fallback
│   └── errorHandler.js       404 + centralized error responses
├── routes/
│   ├── auth.js  quiz.js  users.js  payment.js  wallets.js  chat.js
│   ├── adminLock.js  schools.js  dashboard.js  reports.js
│   ├── adminData.js          Super-admin CSV user import/export + school backup export/import
│   ├── publicForms.js        Public schools directory + careers/partnership/Data & Idea Protection validation and FormSubmit relay
├── public/
│   ├── index.html            Public landing page (hero slideshow, Why get involved section, Schools gallery, CTAs)
│   ├── login.html            Sign-in/registration only (split from the old single login page)
│   ├── careers.html          Careers & interviews page (Marketing Officer / Finance Administrator forms)
│   ├── partnership.html      Partnership enquiry page/form (served at partnership.schoolarhubug.com root)
│   ├── schools.html          Registered schools directory (served at schools.schoolarhubug.com root)
│   ├── support.html          Support & error help page (common errors lookup + troubleshooting + contact)
│   ├── student.html  parent.html  teacher.html
│   ├── school-admin.html  finance.html  admin.html
│   ├── terms.html  privacy.html  data-protection.html
│   ├── images/schools/       school-1.jpg … school-7.jpg (local hero/gallery images)
│   ├── style.css             Design tokens, themes, components, analytics/leaderboard, landing/careers/partnership/schools/support, responsive rules
│   ├── app.js                Single IIFE SPA (helpers, portals, quiz UI, analytics, leaderboards, landing slideshow, legal/careers/partnership/schools/support pages, admin data tools, modals)
├── docs/DEPLOYMENT-SUBDOMAINS.md  Jubilee DNS + Jupita DirectAdmin steps for schools/partnership subdomains
│   └── favicon.svg
├── supabase-schema.sql       PostgreSQL/Supabase schema, indexes, RLS
├── smoke-test.js             End-to-end acceptance checks (npm run smoke)
├── .env.example
└── README.md
```

### Security notes

- `helmet` CSP allows only same-origin scripts (`script-src 'self'`, `script-src-attr 'none'`); inline `onclick` handlers are not used. `img-src` permits same-origin/data/https images, `style-src` permits the inline style attributes the dashboard uses.
- Passwords are hashed with salted **scrypt** (`scrypt$<salt>$<hash>`) and compared with `timingSafeEqual`. Reset codes and phone-verification OTPs are stored as salted hashes with expiry and a 5-attempt limit; they are only returned in API responses when `EXPOSE_RESET_CODE=true` (local development). The dummy password hash keeps login timing consistent for unknown emails. Forgot-password responses are identical for known and unknown accounts, and the Yoola API key lives only in `.env` (never logged or sent to clients).
- Session tokens are base64url payload + HMAC-SHA256 signature with `iat`/`exp` and are verified with constant-time comparison; a `401` clears the client session.
- CORS allows same-origin requests plus only the explicit `CORS_ORIGIN` allow-list; request bodies are capped at 512 KB (`/api/admin/data/users/import` 1 MB, `/api/admin/data/schools/import` 4 MB, with pre-body auth/RBAC); `x-powered-by` is disabled.
- Rate limits: `/api` 1500/15 min, `/api/auth` 120/15 min, login 60/15 min, OTP endpoints (forgot/reset password, phone send-code/verify, SMS test) 30/15 min per IP with per-account resend cooldowns, `/api/payments` 300/15 min, `/api/chat` 120/10 min, `/api/quiz` 300/10 min, write endpoints 300/15 min, public forms 45 submissions/15 min per IP.
- Super-admin data tools (`/api/admin/data/*`) are ADMIN-only (`403` for every other role, `401` anonymous), validate CSV/JSON inputs strictly, cap imports/exports, neutralise spreadsheet formula injection on CSV export, never expose password hashes/`auth_id`, and return generated temporary passwords only once.
- Public form submissions (careers, partnership, data-protection) are validated server-side, rate-limited, honeypot-protected, never stored in the database or logged with PII, and relayed to FormSubmit.co. Partnership submissions are enquiries only and create no partnership or fee until a separate written agreement. The public legal pages are informational, are not legal advice, do not guarantee any court outcome and should be reviewed by a Ugandan advocate before reliance. The landing page's seven school photos are stored as local same-origin files (`public/images/schools/`), so no third-party image hotlinking is needed.
- Bootstrap ADMIN credentials exist only in `.env`; `smoke-test.js` checks that public HTML/JS never contain them. Never commit `.env` or paste its secrets into docs/UI.

## Render.com Free Deployment

1. Push code to GitHub (create repo if needed)
2. Connect repo to Render.com (new Web Service)
3. Select render.yaml as root service
4. Set secret env vars in Dashboard (NOT in code):
   - YOOLA_API_KEY (required for SMS)
   - NARDOPAY_API_KEY, NARDOPAY_WEBHOOK_SECRET, NARDOPAY_WEBHOOK_URL, NARDOPAY_CREATE_LINK_URL (deposits)
   - NARDOPAY_SUBSCRIPTION_API_KEY, NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET, NARDOPAY_SUBSCRIPTION_WEBHOOK_URL, NARDOPAY_SUBSCRIPTION_LINK_URL, SUBSCRIPTION_FEE_UGX, SUBSCRIPTION_TERM_DAYS (parent term subscription)
   - SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY (live database)
   - TOKEN_SECRET (strong random)
   - BOOTSTRAP_ADMIN_NAME, BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_PASSWORD
5. Click "Enable Websockets" if using real-time features
6. Deploy - free tier will sleep after 15 min inactivity

Note: Render free tier sleeps after 15 min of inactivity. First request takes ~50s to wake.

## Subdomains, DNS and hosting (Jubilee Web Host + Jupita)

The app serves three public hostnames from one Node.js process:

- `https://schoolarhubug.com` — apex landing page, login, portals, careers, support and legal pages.
- `https://schools.schoolarhubug.com` — registered-schools directory at `/` (also `/schools.html`).
- `https://partnership.schoolarhubug.com` — partnership page and application form at `/` (also `/partnership.html`).

Routing uses the request `Host` header; changing DNS or adding the subdomains in DirectAdmin does not require code changes. On the subdomains, `/api/*` and static assets are served normally, while other pages (login, portals, legal) return `302` redirects to `APP_BASE_URL` so tokens and theme storage stay on the apex origin. Full setup, verification and troubleshooting steps are in [`docs/DEPLOYMENT-SUBDOMAINS.md`](./docs/DEPLOYMENT-SUBDOMAINS.md).

- **Jubilee Web Host (registrar):** once `schoolarhubug.com` is marked live, either switch nameservers to Jupita or create DNS records for `@`, `www`, `schools` and `partnership` (A to the Jupita node IP, or CNAME to `schoolarhubug.com` / Jupita's target), plus an optional `*` wildcard CNAME.
- **Jupita hosting (DirectAdmin / LiteSpeed / Node.js):** create or confirm `schools.schoolarhubug.com` and `partnership.schoolarhubug.com`, point all hostnames at the **same** Node app (so the `Host` header reaches Express), issue free SSL for the apex, `www` and both subdomains once DNS resolves, and set `APP_BASE_URL`, `SCHOOLS_HOST`, `PARTNERSHIP_HOST` if they differ from the defaults. Do not add a hosting-level redirect from the subdomain root to the apex.
- **Local preview without DNS:** send the Host header, e.g. `curl.exe -H "Host: schools.schoolarhubug.com" http://127.0.0.1:3000/` or `curl.exe -i -H "Host: partnership.schoolarhubug.com" http://127.0.0.1:3000/login.html` (expect `302` to `https://schoolarhubug.com/login.html`).
