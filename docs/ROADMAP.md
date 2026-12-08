# Roadmap: enterprise property management

The goal is one platform for a mixed portfolio of about 100 properties: residential (apartments, single-family, duplexes, student housing) and commercial (retail, office, medical, warehouse, mixed-use). It serves the owner, staff, accountant, tenants, applicants, vendors and investors.

Existing features are kept. A change to existing behaviour is listed under "Behaviour changes" in the phase that makes it.

## Decisions

The owner asked us to make these calls. Each can be revisited.

| Question | Decision | Why |
|---|---|---|
| States and cities | A multi-jurisdiction rules engine (the existing `jurisdiction_rules`) is seeded for the most common US states. Each property follows its own state and city rules. Notices and limits that depend on local law are marked "needs attorney review" until approved. | No hard-coding to one state; legal text is never guessed. |
| Currency | USD by default; each legal entity (LLC) has its own currency. Reports never add up different currencies. | Supports multi-currency without silent conversion errors. |
| Accounting | Accrual books, with cash-basis reports available. Separate books per LLC plus consolidated reports. Exports to QuickBooks Online and Xero, first as files (no account needed), then as live sync once API keys are added. | Works on day one; live sync is added without changing the books. |
| Payments | Stripe for card and bank (ACH) payments, autopay and payment plans. Card and bank numbers are never stored, only Stripe's tokens. Bank payments are free for tenants. A card fee is optional and off by default, because some states ban card surcharges. Owner distributions are recorded, not paid out by the platform, for now. | An established processor and less compliance risk. |
| Screening | A provider adapter with TransUnion SmartMove as the first target, plus manual entry of results. SSNs are never stored. Adverse-action letters follow the FCRA. | The provider holds sensitive data; we keep only the decision. |
| Email and text | Postmark for email and Twilio for text, each switched on by environment variables. Without keys, messages stay in the outbox and in-app. Texts require opt-in (TCPA) and respect quiet hours. | Nothing breaks before the accounts exist. |
| Owner's financials | Only admins, the property's owners and roles with "Owner's financials" (the accountant) see purchase price, value, loans, tax and insurance cost. Property managers no longer see them. | As the owner asked: staff must not see personal financials. |
| Ownership records | Only admins change owners and ownership shares. Staff roles can at most view them. | As the owner asked. |
| Owner and investor portal | Built in Phase 7, using the existing owner role and statements. | Owners already have read-only access today. |
| Sample data | A demo seed with 100 properties, thousands of units, tenants, leases, payments, tickets, inspections and vendors. It is written to a separate data folder and never mixed into the live database. | Real records stay clean. |
| Hosting | Stay on the current Oracle VM with SQLite in WAL mode (comfortable for several thousand units). Nightly backups with rotation, a monthly restore test, and data export on request. Off-site copies go to object storage once a bucket is configured. | Lowest cost and risk now; the data layer can move to Postgres later. |
| Virus scanning | ClamAV on the server when it is installed. Until then, uploads are limited to safe file types and checked by content type. | ClamAV needs about 1 GB of memory, which the VM may not have. |

## Phases

Status: ✅ done · 🟡 partly done · ⬜ not started.

| # | Phase | Status |
|---|---|---|
| 0 | Foundation: roles and permissions, navigation, search, two-factor sign-in, audit history, demo data, backups | 🟡 |
| 1 | Properties and units: types, LLCs, loans, policies, tax records, custom fields, import, property tabs, unit page | 🟡 (property overview, rent roll) |
| 2 | Dashboard and calendar | ⬜ |
| 3 | Leasing: pipeline, commercial lease types, renewals, move-in and move-out | 🟡 (existing pipeline, e-sign) |
| 4 | Rent and accounting: recurring charges, autopay, plans, deposits, CAM, books per LLC, exports | 🟡 (existing ledger) |
| 5 | Maintenance: SLAs, auto-assignment, kanban, media, approval limits, warranties | 🟡 (existing work orders, PM) |
| 6 | Inspections and compliance certificates, offline | 🟡 (existing checklists) |
| 7 | Tenant, vendor and owner portals | 🟡 (existing portal) |
| 8 | Communication: templates, text messages, shared inbox, quiet hours | 🟡 (existing messages) |
| 9 | Documents and compliance, legal notices | ⬜ |
| 10 | Reporting and exports (PDF, Excel, CSV, scheduled) | 🟡 (existing report writer) |
| 11 | Budget and capital planning | 🟡 (existing budgets) |
| 12 | Marketing funnel and showings | 🟡 (existing funnel, feeds) |
| 13 | Map, insurance claims, risk | 🟡 (existing map) |
| 14 | Integrations, API, mobile polish | 🟡 (existing API, webhooks, mobile app) |

### Phase 0 detail

- ✅ **Custom staff roles** (migration 009):
  - Built-in roles: Property manager, Leasing agent, Maintenance coordinator, Accountant.
  - Custom roles with no access / view / edit for each of 12 sections.
  - An "all properties" option.
  - Settings → Team & roles.
  - Every list, record, API call and operations page follows the role.
- ✅ **Field-level access**: the owner's financials and ownership records are limited by role.
- ⬜ New navigation (11 sections, favorites), top bar (global search, quick create, notifications, role switcher).
- ⬜ Two-factor sign-in (authenticator app plus recovery codes).
- ⬜ Audit history page per record, with filters.
- ⬜ Demo seed: 100 properties.
- ⬜ Nightly backups, data export, recovery plan.

Behaviour changes in Phase 0:
- Property managers no longer see or edit purchase price, value, mortgage, property tax amount or insurance premium.
- Property managers no longer create owners or change ownership. Admins do.
