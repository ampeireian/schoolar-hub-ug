# Schoolar Hub UG — Urgent Infrastructure Funding Request

**Take Schoolar Hub UG live: domain, Node.js hosting and production database for 12 months**

| | |
| --- | --- |
| **Prepared by** | Abraham Ampaire, Founder & Lead Developer, Schoolar Hub UG |
| **Date** | 22 December 2026 |
| **Funding required** | **UGX 1,660,000** (approx. **US$383** at UGX 4,330/USD) |
| **Coverage** | 12 months |
| **Urgency** | Immediate — activation targeted within 24–48 hours of receipt |
| **Use of funds** | Domain name (Jubilee Web Host), Node.js hosting (Jupita), Supabase Pro database |

---

## 1. Executive summary

**Schoolar Hub UG is built, tested and connected to a live Supabase database. It is not yet publicly reachable because it has no domain name, no public Node.js hosting and no production database plan.**

Schoolar Hub UG is a Ugandan education platform that brings school learning, assessment, wallets and parent payments into one role-based web application. It serves six user groups: students, parents, teachers, school administrators, finance administrators and super administrators.

The requested **UGX 1,660,000** covers the three missing pieces for 12 months:

1. **Domain name** at Jubilee Web Host — **UGX 48,982**
2. **Node.js hosting** on Jupita's Kampala node — **UGX 130,000**
3. **Supabase Pro** database plan — **US$25/month × 12 = US$300 ≈ UGX 1,320,000**

The balance of **UGX 161,018** covers a 5% payment/FX buffer (**UGX 74,949**), a 5% contingency (**UGX 78,697**) and **UGX 7,372** for rounding up to the clean total of **UGX 1,660,000**.

**Immediate effect:** once funds are received, the domain can be registered, hosting activated and the application deployed within 24–48 hours.

---

## 2. Why this funding is needed now

The platform currently runs only on the founder's local machine at `http://127.0.0.1:3000`. That is enough to demonstrate the product, but it cannot serve schools, parents or students. Going live requires public infrastructure that only money can activate:

- **No public address:** schools and mobile phones cannot reach a local server. A registered domain is needed so users can open the platform and so HTTPS/SSL can be issued.
- **No public Node.js host:** the backend is an Express/Node.js application. It needs a live host with process management, SSL, backups and a reliable network connection. Jupita's Kampala node provides this.
- **Payment callbacks need a public HTTPS URL:** NardoPay checkout and webhook notifications cannot be completed reliably without a public domain. Until then, live subscription and deposit payments cannot be switched on.
- **Supabase Free is not production-ready:** the free plan pauses a project after one week of inactivity and provides no automatic backups. Supabase Pro removes inactivity pausing, includes daily backups retained for 7 days, 8 GB database disk, 250 GB egress and production support quotas.
- **The work is otherwise finished:** the application, database schema and live Supabase connection have already been prepared. Funding is the only step between a tested product and a live service.

Every day without this funding is a day the platform cannot onboard a school, collect a subscription or validate live payments with real users.

---

## 3. What has already been completed

| Milestone | Status as of 22 December 2026 |
| --- | --- |
| Application and role-based portals | Built: student, parent, teacher, school admin, finance admin and super admin |
| Core features | Quizzes and attempts, wallets, NardoPay deposits/subscriptions, withdrawals, approvals, chat, platform lock and subscription gate |
| Live database | Fresh Supabase project connected; `/api/health` reports `mode: "live"` and `database.status: "up"` |
| Database schema check | REST API and core tables (`platform_settings`, `schools`, `users`) verified reachable |
| Automated tests | Latest smoke test: **511 passed, 0 failed** |
| Browser lock/payment test | **20/20 checks passed** — lock modal, parent payment, student notice and signed webhook activation verified |
| Source control | Code committed and pushed to GitHub; working tree clean |
| Remaining blockers | Public domain, public Node.js hosting, production Supabase plan |

The product is not a concept or a mock-up. It is a working codebase with a live database connection. The budget below funds only the infrastructure needed to expose it to real users.

---

## 4. Funding request and budget

### Recommended option — UGX 1,660,000

| # | Item | Provider | Plan / term | Cost (UGX) | What it delivers |
| --- | --- | --- | --- | ---: | --- |
| 1 | Domain registration | Jubilee Web Host | `.com`, 1 year | 48,982 | Public web address (for example `schoolarhubug.com`); renewal listed at UGX 53,542/year |
| 2 | Node.js hosting | Jupita | Node.js Builder, annual | 130,000 | 1 vCPU, 2 GB RAM, 5 GB NVMe, 2 apps, SSH/Git deploys, PM2 process management, free auto-renewed SSL, nightly backups, Kampala node |
| 3 | Database and backend services | Supabase | Pro, 12 months (US$25/month) | 1,320,000 | No inactivity pausing, 8 GB database disk, daily backups kept 7 days, 100,000 monthly active users, 250 GB egress, 100 GB file storage |
| | **Subtotal** | | | **1,498,982** | |
| | Payment, card and FX buffer (5%) | | | 74,949 | Covers card/FX/tax variations on the US$ Supabase subscription |
| | Contingency (5%) | | | 78,697 | Covers provider price or exchange-rate movement before purchase |
| | **Total before rounding** | | | **1,652,628** | |
| | **Total requested (rounded up)** | | | **1,660,000** | |

**Exchange-rate assumption:** US$1 = UGX 4,400 for budgeting, deliberately above the 22 December 2026 mid-market rate of roughly UGX 4,320–4,330. Any unused buffer remains in the project account for renewals or is returned/allocated as agreed with the funder.

### Lower-cost option — UGX 1,570,000

If the funder prefers the smallest possible ask, Jupita's **Node.js Starter** plan is **UGX 55,000/year** (1 vCPU, 1 GB RAM, 2 GB NVMe, 1 app, free SSL, backups). The total request then becomes **UGX 1,570,000**. The recommended option costs UGX 90,000 more and doubles RAM and storage, and adds a second app slot for staging/testing.

### Optional local domain upgrade — UGX 1,740,000

Jubilee Web Host lists `.ug` and `.co.ug` domains at **UGX 123,842/year** (compared with UGX 48,982 for `.com`). If a Ugandan domain extension is preferred, the request becomes **UGX 1,740,000**. The `.com` domain is recommended first because it is cheaper to register and renew and is portable across hosts.

### What if only part of the funding is available?

| Contribution | What it unlocks |
| --- | --- |
| **UGX 1,660,000** | Full 12-month launch: domain + recommended Node.js hosting + Supabase Pro |
| **UGX 1,570,000** | Full 12-month launch on the lean Node.js Starter plan |
| **UGX 1,320,000** | Supabase Pro for 12 months (removes database pausing and adds backups) |
| **UGX 178,982** | Domain + recommended Jupita Node.js hosting (Supabase remains on Free) |

Vendor-direct payment is welcome and speeds up activation: the funder can pay Jubilee Web Host, Jupita and Supabase directly, or send funds to the founder for immediate purchase.

---

## 5. Immediate deployment plan

| Timing | Action | Cost |
| --- | --- | ---: |
| Within 24 hours of funds | Register `.com` domain at Jubilee Web Host and point DNS to Jupita | UGX 48,982 |
| Within 24 hours of funds | Activate Jupita Node.js Builder annual plan and connect the domain | UGX 130,000 |
| Within 24 hours of funds | Upgrade Supabase organization to Pro (monthly or annual) | UGX 1,320,000 (annual budget) |
| Within 24–48 hours of funds | Deploy the repository from GitHub, configure production environment variables in the host panel, confirm SSL and run health/smoke checks | Included |
| Within 48 hours of funds | Update NardoPay callback URLs to the new domain and test the live subscription/deposit flow | Included |
| Within 7 days | Share receipts/invoices, live URL and a launch verification report with the funder | Included |

No new software development is required for this launch. The deployment work is configuration and verification.

---

## 6. What the funding achieves over 12 months

- A live, branded public website with HTTPS and a custom domain.
- A production Node.js backend running on a Ugandan host with process monitoring, auto-restart, nightly backups and free SSL.
- A production Supabase database that does not pause from inactivity and keeps daily backups for 7 days.
- Working NardoPay checkout, webhook callbacks and parent subscription activation.
- Secure access for all six roles through one platform.
- Verified smoke-test and health-check reports shared with the funder.
- A clear path to covering future renewals from subscription revenue.

---

## 7. Sustainability: how the platform pays for itself

Schoolar Hub UG is designed to generate recurring revenue:

- **Parent term subscription:** **UGX 5,000 per parent per term** for platform access while the platform is locked.
- **Transaction fee:** a **10% developer fee** applies on platform transactions, contributing to ongoing operations.

At the recommended annual infrastructure cost of UGX 1,660,000, the platform needs approximately **332 parent-term subscription payments per year** to cover hosting, domain and database costs. That is equivalent to about:

- **111 parents** each paying for three terms, or
- **37 schools** with an average of three paying parents each.

This is a modest target for a school-focused platform. The funding requested here is launch infrastructure, not a permanent subsidy: once schools are onboarded, recurring subscription revenue is intended to cover renewals and infrastructure growth.

---

## 8. Accountability and reporting

- **Receipts:** vendor receipts/invoices shared within 48 hours of purchase.
- **Verification:** live `/api/health` output and smoke-test result shared after deployment.
- **Reporting:** updates at launch, 30 days, 6 months and 12 months.
- **Use of funds:** restricted to the three infrastructure items in this budget and their renewal; any unused contingency is reported and returned or applied only with the funder's approval.
- **No hidden costs:** provider prices are published; this request contains no salaries, marketing or personal expenses.

---

## 9. Contact

**Abraham Ampaire**  
Founder & Lead Developer, Schoolar Hub UG  
Email: **ampeireabraham0@gmail.com**  
GitHub: **https://github.com/ampeireian/schoolar-hub-ug**

Mobile money or bank transfer details will be provided directly by the founder. Vendor-direct payment to Jubilee Web Host, Jupita and Supabase is also possible.

---

## Appendix: pricing sources and verification

### Provider prices checked on 22 December 2026

| Provider | Relevant published price | Source |
| --- | --- | --- |
| Jubilee Web Host | `.com` register UGX 48,982/year; renew UGX 53,542/year. `.ug` / `.co.ug` UGX 123,842/year. | https://www.jubileewebhost.com/domain-name-registration/domain-pricing/ |
| Jupita | Node.js Starter UGX 55,000/year; Node.js Builder UGX 130,000/year. Annual billing; free SSL; nightly backups; Kampala node. | https://www.jupita.net/nodejs-hosting-in-uganda |
| Supabase | Free US$0; Pro from US$25/month per organization, including US$10/month compute credits covering one Micro instance; daily backups; projects not paused. | https://supabase.com/pricing |

### Platform verification completed on 22 December 2026

- Fresh Supabase project URL and keys installed in the git-ignored `.env`; secrets were not printed or committed.
- `npm run supabase:check` returned `READY`: REST API and `platform_settings`, `schools`, `users` tables reachable.
- Server `/api/health` returned `mode: "live"` and `checks.database.status: "up"`.
- Bootstrap super administrator created and authenticated against the live database.
- Smoke test on a fresh isolated server: **511 passed, 0 failed**.
- Browser lock/subscription UI test: **20/20 checks passed**.
- Code pushed to GitHub; working tree clean.

### Notes

- All prices are as published by the providers on 22 December 2026 and may change. Final invoices may include VAT or card/FX charges; the 5% buffers cover ordinary variation.
- The domain name is subject to availability at checkout; the budget uses Jubilee's `.com` registration price. No specific domain name is guaranteed.
- Supabase is budgeted monthly at US$25 for 12 months; the founder may choose monthly or annual billing to manage cash flow. The US$300 annual equivalent is included in the budget.
- The smoke test and lock UI tests were run against isolated local/test instances using mocked NardoPay endpoints; the live service will be re-tested with the real public domain after deployment.
