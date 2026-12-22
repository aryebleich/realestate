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

## Feature checklist (owner's list, December 2026)

✅ working · 🟡 partly there · ⬜ not built yet. "Adapter" means it works without the outside service and switches on when its keys are added.

### Accounting & financial management
| Feature | Status | Notes |
|---|---|---|
| Double-entry general ledger | ✅ | Every charge, payment, bill and distribution posts a balanced entry; tests check the books balance |
| Customizable chart of accounts | ✅ | Chart page with balances; add, rename, renumber, sub-accounts (3 levels), turn off, delete unused; numbering by type; CSV export and all-or-nothing import; change history |
| Accounts payable / receivable | ✅ | Bills with approvals and payment; receivables aging |
| Corporate accounting & budgeting | ✅ | Budget vs actual; separate books per LLC (income statement, balance sheet, trial balance, general ledger export) with consolidation of holding companies (new) |
| Bank feeds & reconciliation | ✅ | CSV import, auto-matching, reconciliation, and a live bank feed (Plaid adapter: hosted bank sign-in, nightly sync, reconnect). Off until Plaid keys are set |
| Online rent: eCheck, ACH, credit, debit | ✅ | Stripe adapter: card and bank (ACH) checkout, and ACH autopay (tenant picks the day and a limit; failures notify and pause after two). Off until Stripe keys are set |
| Automated late fees, recurring transactions | ✅ | Late fees by rule with state caps; recurring charges; one review page for rent and every recurring charge with the next posting date and problems (new) |
| Owner contributions, distributions, cash flow statements | ✅ | Distributions, owner statements, owner contributions (recorded and voided on the owner statement) and a direct-method cash flow statement with CSV |
| PDF invoice scanning to draft bills | ✅ | Needs the AI key |
| Rent forecasting, delinquency tracking, analytics | 🟡 | Delinquency scores, aging, KPI dashboard, vacancy forecast; rent revenue forecast queued |
| Real-time customizable reports | ✅ | Report writer, saved and scheduled reports, CSV |
| QuickBooks Online and Xero | ✅ | Files per entity for both import screens: chart of accounts and journal entries with the property as class or tracking, export history and a warning before exporting the same dates twice (new). Live sync with QuickBooks Online (adapter: QBO_CLIENT_ID and QBO_CLIENT_SECRET) and with Xero (adapter: XERO_CLIENT_ID and XERO_CLIENT_SECRET) (new) |
| Online 1099 e-filing | 🟡 | 1099-NEC preparation ✅: payers per LLC, vendor tax details from the W-9 (numbers encrypted), yearly filing with missing-detail checks, e-file CSV export, filing record and lock, recipient copies (print, posted through the mail adapter or recorded as mailed, portal delivery with the vendor's own e-consent). Filing is by uploading the CSV to the IRS IRIS portal or an e-file service; direct submission from the app is deferred, because no e-file provider API could be checked from here |

### Commercial & association
| Feature | Status | Notes |
|---|---|---|
| CAM tracking and OpEx reconciliation | ✅ | CAM estimates bill automatically; year-end reconciliation per property bills shortfalls and credits overpayments, with undo (new). Caps, base years and gross-ups still to come |
| Triple net (NNN) charges | ✅ | Lease type, CAM / tax / insurance recurring charges to recovery accounts (new) |
| Automated rent escalations | ✅ | % or $ on each anniversary, applied automatically (new) |
| Staggered and percentage rent | ✅ | Stepped and free rent; percentage rent with natural or fixed (two-tier) breakpoints, monthly sales reports, year-to-date billing and late-report reminders (new). Tenant self-reporting in the portal still to come |
| Critical dates and renewals | ✅ | Options, notice deadlines, reviews with reminders (new); renewal tasks |
| Certificates of insurance (COI) | ✅ | Commercial tenants and vendors: required coverage (defaults and per holder), certificate files, review, compliance register, 30/7-day and expired reminders |
| HOA / association violations | ✅ | Rule library (per property or every property), cases with cure dates, three notice levels with printable letters (needs attorney review), hearings and outcomes, fines posted to the account ledger after an upheld hearing (void reverses them), photos, resident responses in the portal, cure-date and hearing-day reminders, dashboard count (new). Mailing letters waits for the mail adapter |

### Marketing & leasing
| Feature | Status | Notes |
|---|---|---|
| Property marketing websites | 🟡 | Public listing pages and map; a page per property is queued |
| Listing syndication | 🟡 | Listing feed (XML) exists; each listing site needs a partner agreement |
| Owner lead generation network | ⬜ | Needs a partner network |
| Leasing dashboard, CRM, signals | ✅ | Leasing hub, guest cards, funnel |
| Rent comparison | ✅ | Rent suggestions from comparables; MLS market analytics |
| Showings and guest cards | 🟡 | Guest cards ✅; showing scheduling queued (Phase 12) |
| Online applications | ✅ | With status page |
| Lease generation, templates, e-signature | ✅ | Built-in e-signature with audit trail |
| Lease renewals | ✅ | Staff offers and sends; the tenant accepts or declines in the portal; the new lease goes out for e-signature |

### Screening & risk
| Feature | Status | Notes |
|---|---|---|
| Income verification | 🟡 | Income multiple rule; automated verification via the screening adapter queued |
| Credit, criminal, eviction reports | 🟡 | Screening policy, screening agencies (named in notices), request screening by email with the agency's link (the applicant gives their SSN only to the agency), result entry with credit score details, adverse action notice naming the agency and disclosing the score and key factors (needs attorney review). Results arriving directly from a provider's API need a partner agreement with the agency: deferred. Criminal-history rules differ by city: needs attorney review |
| Liability-to-landlord insurance | ⬜ | Needs an insurance partner |
| Renters and property insurance | 🟡 | Renters insurance tracking ✅; property policies on each property ✅; offering policies needs a partner |
| Tenant debt collection | ✅ | Collections register and cases (stages, contacts, promises to pay, next action, assignee, timeline), payment plans tracked against payments with missed-payment alerts and portal view, write-offs to Bad debt, reminder/demand/final letters (needs attorney review) sent to the portal and email, collection agency referral with a CSV file for the agency and a register CSV, settlements (rest forgiven to Bad debt), tenant-requested plans from the portal |

### Maintenance & inspections
| Feature | Status | Notes |
|---|---|---|
| Online work orders with photo/video | ✅ | Residents report with photos and videos; vendors and staff add before / during / after files; team-only files; checked by file content; in-app note to the property team |
| Vendor dispatch and payment | ✅ | Assignment, bids, bill payment; vendor ACH payouts via the payments adapter later |
| 24/7 maintenance contact center | ⬜ | After-hours AI intake planned; a staffed call center is an outside service |
| Mobile field access | 🟡 | Installable web app; offline mode queued (Phase 6) |
| Recurring scheduled maintenance | ✅ | Preventive schedules |
| Custom inspection checklists | ✅ | |
| Unit turn tracking | ✅ | Make-ready board |
| Repair time targets (SLAs) | ✅ | Answer and finish targets by priority (portfolio, or a property's own), due times on every repair request, late and due-soon lists, alerts within 5 minutes of a missed target, on-time rates by priority and contractor (new) |

### Portals & communication
| Feature | Status | Notes |
|---|---|---|
| Tenant and owner portals | 🟡 | Tenant portal ✅; owner portal is basic (Phase 7) |
| Mobile apps | 🟡 | Installable web app for everyone; native store apps not planned yet |
| Automated rent and renewal reminders | ✅ | |
| Bulk email and SMS | 🟡 | Email ✅ (needs SMTP or Postmark); text messages ✅ (Twilio adapter, opt-in, quiet hours, STOP); bulk sends queued |
| Document sharing | ✅ | Shared attachments, property documents |
| Physical mail | ✅ | Lob adapter: collection letters (first class or certified) and 1099 copies printed and posted, mailed once, cancel before printing, nightly tracking; printing by hand without a key |

### AI, automation & integrations
| Feature | Status | Notes |
|---|---|---|
| AI assistants (leasing, maintenance, accounting) | 🟡 | Ticket triage, invoice reading, lease abstraction, report questions, leasing chat (needs the AI key); 24/7 agent mode queued |
| Workflow automation | ✅ | Rules, approvals, tasks, webhooks |
| App marketplace integrations | 🟡 | REST API, webhooks, AI connector (MCP); named app connectors queued |
| Custom fields | ✅ | Properties, units, leases, residents and vendors: 10 field types, required, private, help text, order, archive; on forms, record pages and the API; list columns, choice and yes/no filters, search (lists, global search, API) and CSV export |
| Read-only and read-write APIs | ✅ | API tokens with read or write scope |

## Landlord pain points (owner's request, 20 December 2026)

The ten problems landlords name most, and what answers each. They are on the public page `/solutions` (lib/solutions.js), linked from the header ("For landlords"), the footer and the homepage.

| # | Problem | What answers it | Status |
|---|---|---|---|
| 1 | Chasing late rent | Reminders, online payment and autopay, automatic late fees, tenant-requested payment plans, collection letters (attorney review) | ✅ |
| 2 | Empty units bleeding money | Cost of vacancy (rent lost so far and per day) on the dashboard and make-ready board, make-ready checklists, listings feed, rent suggestions, leasing pipeline | ✅ |
| 3 | Placing the wrong tenant | Written screening criteria, income rule, screening agency requests, adverse action notices | ✅ (direct agency results need a partner) |
| 4 | Repair requests at all hours | Portal requests with photos and video, urgency triage, bids, vendor portal, preventive maintenance, repeat repairs | ✅ (24/7 after-hours intake queued) |
| 5 | Security deposit disputes | Tenant-signed move-in and move-out reports, move-in beside move-out, itemized deposit statement in the books | ✅ |
| 6 | Good tenants leaving | Leases ending on the dashboard and calendar, renewal offers, tenant answers in the portal, e-sign | ✅ |
| 7 | Bookkeeping and tax season | Double-entry ledger, bank feeds, reconciliation, owner statements, cash flow, 1099 preparation | ✅ (separate books per LLC added in Phase 4) |
| 8 | Surprise bills | Property tax installments and appeal deadlines, policy renewals, loan maturities, phone calendar | ✅ |
| 9 | Missed deadlines and paperwork | Critical lease dates, insurance certificates with expiry alerts, change history, attorney-review flags | ✅ |
| 10 | Not knowing which property makes money | Portfolio dashboard, budget against actual, income statements, ROI calculator | ✅ |

## Build queue

The scheduled runs take the first unfinished item:

1. ✅ Commercial lease engine: lease types, recurring NNN / CAM / tax / insurance charges, escalations, stepped and free rent, critical dates with reminders
2. ✅ CAM / operating expense year-end reconciliation and percentage rent (sales reports, breakpoints)
3. ✅ Certificates of insurance for tenants and vendors, with files and expiry alerts
4. ✅ Navigation and top bar: 11 sections, favorites, global search, quick create, role switcher
5. ✅ Custom fields on properties, units, leases, tenants and vendors (list columns, filters, search and export done in Phase 1)
6. ✅ Work order photo and video attachments, tenant submission with media (cloud storage adapter and API endpoints later, with the other adapters)
7. ✅ HOA and association violations: notices, fines, hearings, cure tracking
8. ✅ Owner contributions and cash flow statement; customizable chart of accounts
9. ✅ Tenant debt collection: collections status, payment plans, demand letters marked for attorney review, collection agency referral and export, settlements, tenant-requested plans
10. ✅ Audit history page, 100-property demo data, backups. Two-factor sign-in is skipped for now at the owner's request
11. ✅ Adapters: Stripe ACH and autopay (done); text messages through Twilio (done); live bank feeds through Plaid (done); 1099 filing preparation, e-file export and recipient copies (done; direct e-file submission deferred, CSV upload to IRS IRIS covers filing); physical mail through Lob (done); screening agencies, screening requests and complete adverse action notices (done; direct provider results deferred until a partner agreement)
12. 🟡 Then the phases below, in order (Phase 1 ✅, Phase 2 ✅, Phase 3 ✅, Phase 4 ✅; now: Phase 5, automatic contractor assignment)

## Phases

Status: ✅ done · 🟡 partly done · ⬜ not started.

| # | Phase | Status |
|---|---|---|
| 0 | Foundation: roles and permissions, navigation, search, two-factor sign-in, audit history, demo data, backups | 🟡 (done except two-factor sign-in, skipped for now) |
| 1 | Properties and units: types, LLCs, loans, policies, tax records, custom fields, import, property tabs, unit page | ✅ (property overview, rent roll, custom fields, unit page, property tabs, legal entities, loans, property tax, insurance policies, custom fields in lists and export, CSV import) |
| 2 | Dashboard and calendar | ✅ (calendar, subscription link, personal events, next 7 days on the dashboard, dashboard choices) |
| 3 | Leasing: pipeline, commercial lease types, renewals, move-in and move-out | ✅ (existing pipeline, e-sign, commercial lease types, renewals, move-in checklist, signed condition reports, move-out notices, deposit returns) |
| 4 | Rent and accounting: recurring charges, autopay, plans, deposits, CAM, books per LLC, exports | ✅ (existing ledger, CAM, owner contributions, cash flow, custom chart of accounts, collections with letters, agency referral, settlements and payment plans, ACH autopay, live bank feeds, 1099 filing preparation, letters posted through Lob, separate books per LLC with consolidation, QuickBooks Online and Xero files, recurring charges review, live sync with QuickBooks Online and Xero) |
| 5 | Maintenance: SLAs, auto-assignment, kanban, media, approval limits, warranties | 🟡 (existing work orders, PM, photos and videos; repair time targets) |
| 6 | Inspections and compliance certificates, offline | 🟡 (existing checklists) |
| 7 | Tenant, vendor and owner portals | 🟡 (existing portal) |
| 8 | Communication: templates, text messages, shared inbox, quiet hours | 🟡 (existing messages; text messages with opt-in, quiet hours and STOP) |
| 9 | Documents and compliance, legal notices | 🟡 (association violation notices) |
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
- ✅ New navigation (11 sections, favorites), top bar (global search, quick create, notifications, role switcher).
- ⏸ Two-factor sign-in (authenticator app plus recovery codes): skipped for now at the owner's request.
- ✅ Audit history: Settings → Change history for admins (filters, what changed, CSV, tamper check); each record's own history stays on its page.
- ✅ Demo data: `npm run demo -- --yes` builds 100 properties (about 890 units) in an empty database; refuses on a database with properties.
- ✅ Nightly checked database backups with rotation, a monthly restore test, Settings → Backups (back up now, check, download as the data export) and a restore command (recovery plan in the README). Off-site copies come with the object storage adapter.

Behaviour changes in Phase 0:
- Online payments through Stripe Checkout that settle later (bank/ACH) are now recorded with method "ach" instead of "card". Card payments are unchanged.
- With Stripe keys set, tenants see an **Autopay** box in the portal, and Money has a new **Autopay** page for staff with Money access. A nightly "autopay" job runs on the scheduler; without Stripe keys it does nothing.
- Notifications that are emailed are now also texted to people who opt in on their Notifications page (off unless they do). Settings → Connected apps lists text messages under Services, and the 5-minute job also sends the text outbox.
- Each bank account's Banking page now opens with a **Bank feed** box (connect, sync, reconnect, disconnect when Plaid keys are set; otherwise a note that CSV import is the way in). A nightly "bank_feeds" job syncs connected accounts. The site's form-action security rule now also allows Plaid's sign-in pages.
- The 1099s page now has a **File for this year** box for admins and accountants with all-property access (payers, prepare, filings) and a Tax details column. Everyone else still sees the same review list. The review list itself is unchanged: it still counts card-paid bills, while the filing leaves them out.
- Vendors' portals now have a **Tax forms** box: their 1099s sent electronically, and a consent to get them there instead of by mail (with written confirmation when given or withdrawn).
- The app now keeps an encryption key for taxpayer numbers: APP_SECRET_KEY, or a secret.key file created in the data folder.
- Property managers no longer see or edit purchase price, value, mortgage, property tax amount or insurance premium.
- Property managers no longer create owners or change ownership. Admins do.
- Settings has a new admin-only page, **Change history** (`/app/settings/history`). Nothing else changed; record pages keep their own history.
- Settings has a new admin-only page, **Backups**. The app now makes a checked database copy every night (adds a nightly "backup" job and a monthly "backup_restore_test" job); `BACKUPS=off` turns it off. New server setups' nightly folder copy leaves the database copies out.
- Filter boxes on Late rent and Change history now use the site's input style and fill the width on phones.
- Sign in and create account now happen on the homepage card (`/#sign-in`). `/login` and `/signup` redirect there, and signed-out visits to the workspace land on it; after signing in you still go on to the page you asked for.
- The workspace overview (`/app`) is now the portfolio command center for admins, owners and property managers: filters by residential/commercial, state and search; KPIs; a needs-attention list that follows staff roles; a residential vs commercial comparison; occupancy by state; receivables and aging; income and expenses; lease expirations; the largest past-due balances; and a sortable, paged properties table. The setup checklist, recent work orders and recent payments stay on the page, and the KPI dashboard (`/app/dashboard`) is unchanged. Tenants, vendors and other roles keep the simple overview.
- A vendor's "insurance (COI) expires" date now follows their latest accepted certificate of insurance when one is recorded. Vendors without certificates keep the date as entered.
- The workspace sidebar is now 11 sections (Home, Properties, Leasing, Tenants, Maintenance, Accounting, Compliance, Marketing, Reports, Communication, Settings). Every link it had is still there, in one of the sections; a link with no section goes under Home. Hub pages are named Leasing pipeline, Maintenance board, Accounting home and Marketing home inside their sections.
- On phones the bottom bar is Overview, (Portal), Properties, Repairs, Payments and a new Menu page that lists every section, favorites, search and quick create. Messages and Leases moved from the bottom bar into Menu (and the top bar keeps search and notifications). The bottom bar no longer blurs what is behind it.
- People with more than one role (for example a manager who is also a tenant) can pick a view. The view only narrows the menu and, for the tenant or vendor view, opens the portal first; it never changes what they may open.
- Property, unit, lease, resident and vendor records in the API now include a `custom_fields` object (empty when none are set up). Private custom fields only appear for admins, owners and staff whose role covers that section. Deleting a record also deletes its custom values.
- Property detail lists now wrap long values on phones instead of running past the screen edge.
- The new work order form now sends as a file upload form (it can carry photos and videos). Records created through the API or without files are unchanged. Deleting a work order also deletes its photos and videos.
- "Workspace" is now called the **Dashboard** everywhere people read it: the site menu, the sidebar's first link and the phone tab bar (both were "Overview"), sign-in text, search and the homepage. The address stays `/app`, so bookmarks and links keep working; `/dashboard` is still "My listings". The portal's link to `/app/dashboard` now reads "KPI dashboard".
- Accounting has a new equity account, **Owner contributions** (code 3050, or 3060 if 3050 was taken). Owner statements show contributions received per property and in the totals and have an Owner contributions section; the suggested distribution is unchanged. The financial statements page adds a cash flow statement between the trial balance and budget vs actual.
- The chart of accounts can now be changed by accounting staff whose role has accounting edit access to all properties, not only by admins. New account codes must start with their type's number (1 assets, 2 liabilities, 3 equity, 4 income, 5 to 9 expenses); existing codes are unchanged and only checked when renumbered. Built-in accounts and accounts with a balance, a linked bank account or active sub-accounts can no longer be turned off. Unused accounts can now be deleted.
- Accounting → **Chart of accounts** now opens the new chart page (`/app/accounting/chart`); the plain record list is still in the menu as **Account list** (`/app/gl_accounts`). Account pickers (bills, budgets, bank accounts) no longer offer turned-off accounts, except one already chosen on that record. Accounts now carry a parent account and a description, in forms and the API.
- Menu sections and pages now have beginner-friendly names, each with a one-line explanation (Menu page, and a tooltip in the sidebar). Sections: Leasing → **Finding tenants**, Maintenance → **Repairs & upkeep**, Accounting → **Money**, Compliance → **Rules & insurance**, Marketing → **Advertising**, Communication → **Messages**. Pages, for example: Work orders → **Repair requests**, Vendors → **Contractors**, Vendor bids → **Contractor quotes**, Preventive maintenance → **Scheduled upkeep**, Make-ready tasks → **Move-out cleanup**, Prospects (guest cards) → **Interested renters**, Residents → **Tenant contacts**, Bills (payables) → **Bills to pay**, Charges → **Rent & fees billed**, Payments → **Payments received**, Collections → **Late rent**, Chart of accounts → **Money categories** (and the list: **Money categories list**), Statements → **Profit & loss and cash flow**, Owner statements → **Owner reports**, KPI dashboard → **Key numbers**, Reports → **Report builder**, Insights → **Suggestions**, Market analytics → **Local market trends**, MLS sync health → **MLS connection**, Approvals → **Waiting for approval**, Team & roles → **Staff & permissions**, Custom fields → **Extra fields**, API & integrations → **Connected apps**, Workflow rules → **Automations**, Local rules → **City & state rent rules**, Insurance (COIs) → **Insurance certificates**, Violations and Association rules → **HOA violations** and **HOA rules**. Page headings, tab titles, list buttons and counts ("New repair request") and quick create follow. Staff role sections on the permissions page use the same names. Addresses, record types and the API are unchanged, so bookmarks, favorites and integrations keep working.
- Late rent letters can now be printed and posted through Lob when LOB_API_KEY is set (**Mail it** on each letter); 1099 filings add **Mail by post**. A nightly "mail_tracking" job updates where letters are. Without the key the pages only add a one-line note.
- The adverse action notice (denials and conditional approvals) now names the screening agency with its address and phone when one is chosen, and gives the credit score, its range, date and key factors when a score was entered. The FCRA rights paragraph is still in every notice; it says "from the agency named above" when an agency is known. Application pages add a **Screening report** box (request screening with an agency) and a preview of the denial notice; Leasing adds **Screening agencies**. Applications whose screening is requested move from *submitted* to *screening*.
- Late fees are no longer added to rent charges covered by an active payment plan. Other rent keeps its late fees as before.
- Late rent cases can now send letters (friendly reminder, demand for payment, final notice). A demand or final notice moves the case to the *Demand notice* stage and sets the next step to the day after the pay-by date. Tenants get the letter in the portal and by email. The case timeline adds letters, agency referrals and recalls, settlements and tenant plan requests.
- Tenants with a past-due balance and no active plan see "Can't pay it all at once?" in the portal and can ask for a payment plan; this opens a Late rent case if there is none and notifies the property's staff.
- Accounting has a new expense account, **Bad debt** (code 5800, or the next free 58xx code), used by collection write-offs. The dashboard's needs-attention list adds "Collection follow-ups due or plans behind", and the portal shows a tenant's active payment plan.
- The filter rows on the financial statements and owner statement pages now wrap on phones, and their wide tables scroll inside their panels, instead of pushing the page sideways.
- On phones, the dashboard's properties and past-due lists show compact cards (name on top, figures in three columns) instead of one line per field, and a past-due lease with no tenant on file says so instead of showing a dash.
- New staff role section **HOA & violations** (Settings → Team & roles). The built-in property manager role has it at edit; other built-in roles and existing custom roles start at none, so an admin gives it to the roles that should handle violations. Owners read their properties' violations.
- Compliance in the sidebar now also lists Violations and Association rules, and the dashboard's needs-attention list counts violations past their cure date.

### Phase 1 detail

In this order, one piece per run:

- ✅ **Unit page** (`/app/units/:id`): who lives there (contact details for roles with tenant access), rent against market rent, lease end, balance and past due, recent payments, repairs, move-out cleanup, equipment, scheduled upkeep, inspections, lease history, unit facts with extra fields; days vacant and rent lost for empty units; previous and next unit. Each box follows the person's staff role. The edit form is at `?tab=details`.
- ✅ **Property tabs**: Overview, Units (full rent roll table), Leases (current, waiting to start or be signed, past, with balances for accounting roles), Money (12 months of income, expenses and net, and bills), Repairs (open and recently closed, equipment, scheduled upkeep), Documents, and Edit details. Each tab has its own address (`?tab=units`) and appears only for roles that cover it.
- ✅ **Legal entities (LLCs)**: owners carry formation state and date, registered agent, annual report due date, currency, a parent holding company (ownership loops are refused) and notes. Opening an owner shows its page: properties owned with each share, units, leased, rent and net operating income weighted by the share; the legal entity facts; the annual report with a "Mark filed" button (moves the date a year on) and reminders to admins 30 and 7 days before and when late; and the 1099 payer it files under, chosen from the 1099 payers by people who manage 1099s. Formation and filing rules differ by state (needs attorney review).
- ✅ **Loans** (`/app/loans`): any number of loans per property (lender, loan number, type, lien position, original amount, balance and as-of date, rate, monthly payment, escrow, start, maturity, next rate reset, status). The property's old mortgage fields were copied into the first loan when the database was upgraded, and the two stay in step: the fields show the first lien's lender and rate and the total balance and payment, and typing them edits the only loan or creates the first one. The overview has a Loans box (total owed, payments, rate averaged by balance, next maturity), and maturities and rate resets show under Coming up. Daily reminders go 180, 90 and 30 days before maturity and when a loan has matured, and 60 and 14 days before a rate reset. They go to admins, the property's owners and staff whose role includes owner's financials. Loans are part of owner's financials.
- ✅ **Property tax and insurance policies** (`/app/property_taxes`, `/app/property_policies`):
  - Property tax by year: parcel, assessed value, bill, two installments with due and paid dates, who pays (owner, escrow, tenant) and the appeal deadline.
  - The owner's insurance policies: carrier, type (property, liability, umbrella, flood, earthquake, wind, builder's risk), building cover, liability limit, deductible, premium, renewal date, agent.
  - The property's single tax and insurance fields were copied into first records when the database was upgraded, and they stay in step the same way as loans.
  - The overview's **Tax & insurance** box shows this year's bill, the assessed value and its change on last year, unpaid installments with **Mark paid**, and policies with **Renew** (the old policy expires, and a new one starts on its renewal date for another year, with an optional new premium). Installments and renewals show under Coming up.
  - Daily reminders cover installments the owner pays (30 and 7 days before, and when late), appeal deadlines (30 and 7 days before; needs tax adviser review), and renewals (60, 30 and 7 days before, and when lapsed).
  - All of this is part of owner's financials.
- ✅ **Custom fields in lists and export**:
  - Each extra field can be shown as a list column ("Show as a column in the list" in Settings → Extra fields).
  - Choice-list and yes/no fields become filters above the list (up to three). Any field can be filtered by address with `?cf_<key>=`, in the workspace and the API.
  - List search, global search and API `q` also look in the text of extra fields.
  - Every workspace list has **Export CSV** with the same filters and search (up to 5,000 rows): the record's fields, a readable name next to each linked record's ID, and the extra fields. Private and owner's-financial fields that the person cannot see are left out of the columns, filters, search and file.
- ✅ **Import properties and units from a spreadsheet** (`/app/import`):
  - Upload a CSV, or paste the rows.
  - Every row is checked and shown before anything is saved, and the file is imported only if every row is right.
  - Columns match the names Export CSV writes, the field keys and extra-field names. Units find their property by name or ID, and buildings and floor plans by name.
  - Money can be written in dollars, dates as YYYY-MM-DD or M/D/YYYY, and choices as written ("Single family").
  - A row with an ID updates that record, and blank cells keep the current value. Rows without one are added.
  - Duplicates in the file and records that already exist are flagged, so a file is never imported twice. Pressing Import again does nothing.
  - There is a template download for each type. Limits: 2,000 rows and 2 MB per file. Each import is recorded, and the file itself is cleared once imported (unused previews after two days).
  - Only people who can add properties or units get the page, and every row is checked with their own access.

Behaviour changes in Phase 1:
- Property documents (list, upload, delete) moved from the bottom of the property overview to the new **Documents** tab; the overview's Property facts box links to it with the file count, and uploads and deletes return to that tab. The overview keeps everything else it had. The details page (`?tab=details`) now shows the same tab bar.
- Opening a unit (`/app/units/:id`) now shows the unit page to admins, owners and the property's staff; the edit form moved to `/app/units/:id?tab=details` (saving returns there), and it links back to "Unit overview". People who could open the unit before but are not in those groups still get the form page.
- Opening an owner (`/app/owners/:id`) now shows the owner or entity page to admins and people with ownership access; the edit form moved to `?tab=details` (saving returns there). Owners have a new **Legal entity** section in the form, and a new nightly job (`entity_reports`) reminds admins about annual reports.
- Property mortgage fields now follow the property's loans. With two or more active loans they show a summary and can only be changed under **Loans** (a change there is refused with a message). A new nightly job (`loan_maturity`) sends loan reminders. Records can now run a step after deletion (used to keep the summary right when a loan is deleted).
- Property tax and insurance fields now follow the property's tax years and insurance policies. With two or more records, they show a summary and can only be changed there. With records present, Coming up lists each installment and renewal (for people who see owner's financials) instead of the single dates. Property facts links to the policies when there is more than one. A new nightly job (`tax_insurance`) sends the reminders. The property overview now shows done and error messages.
- Searching a list (and the global search and API `q`) now also matches the text of extra fields the person may see, so a search can return more records than before. A bad filter value on a list now shows a message instead of an error page. Lists gained an **Export CSV** button.
- The properties and units lists gained an **Import CSV** button for people who can add them. A new nightly job (`import_cleanup`) removes import previews that were never imported.

### Phase 2 detail

In this order, one piece per run:

- ✅ **Calendar** (`/app/calendar`, under Home):
  - Every dated thing in one place, by month: lease starts and ends, lease deadlines (options, notices), tours, inspections, scheduled upkeep, repair visits and due dates, move-out cleanup, bills due, late-rent follow-ups and promised payments, property tax installments and appeal deadlines, insurance renewals, loan maturities and rate resets, annual reports for legal entities, HOA cure dates and to-dos.
  - Each kind belongs to a staff role section (leasing, maintenance, accounting, owner's financials, ownership, associations, communication), and only properties the person works on are shown. Owners see their own properties (not staff to-dos). Residents and vendors have no calendar.
  - Filter by group (Leasing, Repairs & upkeep, Money, Owner's finances, HOA, To-dos) and by property. Each event opens its record, where the record's own access applies.
  - A list of the month's events with amounts sits under the grid. On phones the grid shows colored dots and the list carries the detail.
  - Today is marked using the device's date, and a page opened without a month moves to the device's month if the server's differs.
- ✅ **Calendar subscription link** (Calendar → "Add to your phone or computer"):
  - A private iCalendar link for Apple Calendar, Google Calendar and Outlook, from 30 days back to 70 days ahead, as all-day events that link back to each record.
  - One link per person. Only a hash is stored, so the link is shown once when it is made. "Make a new link" stops the old one; "Turn off" removes it. The page shows when a calendar app last checked it.
  - Every check uses the person's current access, so a role change applies at once, and the link stops working for someone who no longer has a calendar (for example, removed from the team).
  - Limited to 30 checks a minute per address.
- ✅ **Personal events and reminders** (`/app/my_events`, Home → My events, and "+ Add event" on the calendar):
  - A person's own dates: title, date, optional time, optional last day for events over several days, optional property, notes.
  - Seen only by the person who made them (admins included), on their calendar (a "My events" color and filter) and in their subscription link (an event over several days is one entry there).
  - Reminder choices: on the day, 1 or 2 days before, or a week before. The nightly job sends one notification (and an email when email is set up) that names the date. Changing the date or the reminder lets it go again. Past events are never reminded.
  - Available to everyone with a calendar (admins, staff and owners). Residents and vendors have none.
- ✅ **Dashboard "Next 7 days"**: a box near the top of the dashboard with the coming week from the calendar, by day (up to five a day, with "+N more" to the calendar), for everyone with a calendar: the dates their role covers at their properties, and their own events. Days follow the device's date ("Today", "Tomorrow"): the server sends a day either side and the page picks the seven.
- ✅ **Dashboard choices** (`/app/my-dashboard`, "Choose what the dashboard shows" at the foot of the dashboard): each person ticks which boxes show (set up, next 7 days, portfolio figures, needs attention, leases ending soon, recent work orders, recent payments) and moves them up or down. Only boxes that fit the person's role are listed or drawn; "Back to the standard dashboard" clears the choices. Choices are per person, and boxes added later appear in their standard place.

Behaviour changes in Phase 2:
- Home has a new **Calendar** menu item, and the workspace hub list links to it for admins, staff and owners.
- public/js/main.js marks today's date on the calendar from the device clock, and may reload the calendar once to show the device's month (only when no month is in the address).
- The calendar page has a new "Add to your phone or computer" box, and there is a new public address, `/feeds/calendar/<private link>.ics`, that answers only for links people have made. public/js/main.js gained Copy buttons (`data-copy`).
- Home has a new **My events** menu item, the calendar has an **+ Add event** button and a "My events" filter, and a new nightly job (`my_event_reminders`) sends event reminders. Forms can show a time picker for time fields.
- The dashboard shows a new **Next 7 days** box (above the portfolio figures) for admins, staff and owners; everything it had before stays.
- The dashboard's boxes are now separate pieces drawn in each person's chosen order (standard order unchanged: set up, next 7 days, portfolio figures, then the two-column boxes). A link at the foot opens the new choices page. Switching back to "all views" now clears only the view choice instead of the whole preferences row, so dashboard choices are kept.

### Phase 3 detail

In this order, one piece per run:

- ✅ **Lease renewal offers, staff side** (Finding tenants → Lease renewals, and "Offer a renewal" on a lease):
  - An offer has new start and end dates (blank end = month-to-month), new monthly rent, an "offer good until" date and a note to the tenant. The button fills in the day after the current lease ends, 12 months, the same rent and 30 days to answer.
  - One open offer per lease, only for active leases or leases under notice. Drafts can be edited or deleted; once sent an offer is fixed.
  - Send: the tenants on the lease get a notification (and email when set up). Staff then record the answer: **Tenant accepted** makes the new lease as a draft (same unit, deposit carried over, same people) and sets the current lease to end the day before; **Tenant declined** marks the current lease as under notice. **Withdraw** cancels it. A nightly job marks unanswered offers expired.
  - Residents see sent offers for their own leases; drafts stay with staff. Only staff with the leasing section (and admins) can make or answer offers.
  - Notice periods for a rent increase and any rent caps depend on state and city law: marked "needs attorney review" on the offer page.
- ✅ **Tenant answers in the portal** (My portal → "Lease renewal"):
  - A primary tenant or co-tenant sees each sent offer that has not expired: new dates, new rent next to the current rent and the change, the answer-by date and the note. Drafts, other people's offers and expired offers are not shown and cannot be answered.
  - **Accept** needs a ticked "I want to renew on these terms" box. It makes the new lease (recorded as the tenant's action), ends the current lease the day before, and sends the new lease for e-signature to everyone on it plus the staff member who made the offer, by email. If it cannot be sent (no email on file) the new lease stays a draft and staff are told to send it.
  - **Decline** marks the current lease as moving out. Either way the staff member who made the offer gets a notification (and email).
  - The current lease stays as it is until the new one is signed by everyone.
- ✅ **Condition reports signed by the tenant** (My portal → "Condition reports and deposit"):
  - A completed move-in or move-out inspection of the tenant's unit appears in their portal. They check every item, write what they disagree with, and sign by typing their name. The note and signature stay with the report and the staff member who made the inspection is notified.
  - The staff checklist shows whether the tenant signed, and a move-out checklist shows each item's move-in condition beside it, marking items that got worse.
- ✅ **Security deposit return** (Tenants → Deposit returns, and "Deposit return" on a lease):
  - One statement per tenancy, tied to the move-out inspection. The deposit held is read from the ledger, including deposits carried over from renewed leases.
  - Items marked poor or damaged at move-out are offered as deductions with their move-in condition shown (normal wear and tear is not deducted); other deductions can be added.
  - Finalize posts each deduction as a charge, applies the deposit to everything owed (unpaid rent and the deductions), and notifies the tenant, who sees the itemized statement in the portal. Anything the deposit did not cover stays on their balance.
  - "Record the refund as paid" (date, check or bank transfer, reference) takes the refund out of deposits held and out of cash. Void reverses every posting. Every step is a balanced ledger entry.
  - Money section only (accountants, property managers, admins). The page says that allowed deductions, the return deadline, interest and delivery depend on state and city law (needs attorney review).
- ✅ **Move-in checklist** (`/app/leases/<id>/move-in`, "Move-in checklist" on the lease, "Upcoming move-ins" on the applicants overview):
  - Nine items. Five are read from the records so they cannot drift: lease signed by everyone, tenants have portal accounts, the deposit is billed and everything due by move-in is paid, renters insurance on file, move-in inspection done and signed by the tenant (one click schedules it for the start date with the standard checklist).
  - Four are recorded by staff: keys, fobs, mailbox keys and remotes handed over (with the date), meter readings (electric, gas, water), utilities in the tenant's name, welcome information shared.
  - "Mark moved in" records the date, marks the unit occupied once that date has come and sends the tenants a welcome note. If items are missing staff must tick "anyway"; it can be undone.
  - Tenants see "Getting ready to move in" in the portal with their items (pay, add insurance, sign the move-in report); staff items show as "the office is taking care of this".
  - Leasing section only. The page says that requiring renters insurance and the notices due at move-in depend on state and city law (needs attorney review).
- ✅ **Move-out notice** (My portal → "Moving out?", Tenants → Move-out notices, and the notice on the lease):
  - A primary tenant or co-tenant on a current lease gives notice: the move-out date (today or later), a forwarding address (required, for the deposit statement), an optional reason and note, and a ticked confirmation. One open notice per lease.
  - The lease is marked under notice and the leasing staff at the property (admins when there are none) get a notification and email with the days of notice and whether it is before the lease ends.
  - Staff **acknowledge** it: optionally set the lease end date to the move-out date, add a note to the tenant, and a move-out inspection is scheduled for that date unless one is already on the schedule. The tenant is told. Staff can also record that the tenant withdrew it; the tenant can withdraw it in the portal until it is acknowledged. Withdrawing puts the lease back to active if it was active before.
  - The lease's **Deposit return** button fills in the move-out date and forwarding address from the notice.
  - Leasing section only for staff; tenants see only their own leases. How much notice is required and whether leaving early means rent is still owed depend on the lease and state and city law (needs attorney review), shown on both pages.

Behaviour changes in Phase 3:
- Finding tenants has a new **Lease renewals** menu item, and the lease page has an **Offer a renewal** button (or the open offer's status) and a Lease renewals list.
- New nightly job `renewal_expiry` marks unanswered offers past their date as expired.
- Recording "Tenant declined" changes the current lease's status to notice; "Tenant accepted" may set the current lease's end date.
- The resident portal shows a new "Lease renewal" box at the top when an offer is waiting, and tenants can answer it there (a new address, `/app/portal/renewals/<id>/accept|decline`). The staff offer page says the tenant can also answer in the portal.
- Tenants see a new "Condition reports and deposit" box in the portal when a move-in or move-out report or a deposit statement exists, with new portal addresses for them. Residents could already open move-in and move-out inspections; now they can sign them.
- Tenants has a new **Deposit returns** menu item, and the lease page has a **Deposit return** button for current and ended leases (Money section only).
- Inspection checklists show the tenant's signature, a move-out checklist shows the move-in condition beside each item, and the checklist table now stacks on phones.
- Leases have a new **Move-in checklist** page (link on the lease for draft, signing, active and notice leases), the applicants overview has an **Upcoming move-ins** list, and the portal shows a **Getting ready to move in** box before the tenant is marked moved in. Marking moved in sets the unit to occupied.
- The public site has a new **For landlords** page (`/solutions`) with the ten problems above, a header link to it, a footer link and a short list on the homepage. Nothing was removed from those pages.
- The dashboard shows a line with the rent lost on empty units and their cost per day (admins, staff and owners, only when a unit is empty after a lease ended), and the make-ready board shows the same per unit and in total.
- Fact lists on phones now cap the label column at 45% so amounts are never pushed off the screen.
- Tenants has a new **Move-out notices** menu item. The resident portal has a new **Moving out?** box for current leases (new addresses `/app/portal/move-out/...`), and the lease page shows a **Move-out notice** button when one is open. A tenant's notice changes the lease status to notice (withdrawing it changes it back); acknowledging can change the lease end date and schedules a move-out inspection.
- The lease's **Deposit return** button now fills in the move-out date and forwarding address from an open move-out notice (before, it used the lease end date and no address).

### Phase 4 detail

In this order, one piece per run:

- ✅ **Separate books per legal entity** (Money → Books by entity, and "Books" on an owner's page):
  - Every property's books are kept by one owner, usually its LLC ("books kept by" on the property form, Ownership & value). It must be one of the property's owners. Existing properties were filled in where the answer was clear (the only owner, or one holding more than half); adding the only owner to a property fills it in too.
  - Each entity's books: income statement for any dates, balance sheet (with retained earnings from earlier years and this year's earnings, so it always balances) and trial balance as of the end date, with CSV downloads of each and of the general ledger. Amounts are shown in the entity's currency.
  - A holding company can be shown with the entities below it (consolidated); entities in another currency are listed but never added.
  - The overview lists every set of books with income, expenses, net income, assets, liabilities, equity and a balance check, then one consolidated total per currency. Properties without a books entity and entries with no property show as "Not assigned" (admins), so every ledger line is in exactly one set of books.
  - Who sees what follows the statements page: admins, property managers for the properties they manage (an entity is marked when only some of its properties are theirs), owners for their own properties. Changing a property's books entity moves its history with it; the ledger itself is never rewritten. Entity tax treatment and filings are marked "needs tax adviser review".
- ✅ **Exports to QuickBooks Online and Xero as files** ("Export to QuickBooks or Xero" on an entity's books, `/app/accounting/books/<id>/export`):
  - Two downloads per program: the chart of accounts the books use (QuickBooks: account number, name, type and detail type, sub-accounts as Parent:Child; Xero: code, name, type and tax code, with bank accounts left out to be added in Xero's bank screen), and the journal entries for any dates (one journal per ledger entry, numbered TR-<entry>, with the property as the QuickBooks class or the Xero "Property" tracking option; Xero amounts are signed, debits positive).
  - A preview of the first lines, and a history of every export of these books. Exporting journal entries for dates already exported to the same program needs a ticked "Export them again", because importing twice counts twice.
  - Same access as the books (consolidated books export too). The page says to compare with the current import template before the first import, and that Xero reads dates and tax codes by the organisation's region.
- ✅ **Recurring charges review** (Money → Recurring charges, `/app/accounting/recurring`):
  - Rent and every recurring charge (CAM, tax, insurance, parking, pets...) on current leases in one list: amount and frequency, the last period billed, the next due date and the day the nightly job posts it (5 days before), using the same billing rules as the posting jobs (rent steps and free rent included).
  - Problems to look at: late to post (the posting day passed and it is not billed), a charge still on after its lease ended, a charge past its own end date, and charges ending within 60 days. Counts link to a filtered list.
  - Monthly equivalent per kind of charge (quarterly and yearly charges spread over the months). Filters by property, charge and problem; CSV download.
  - Stop and Resume a charge from the list (people who manage leasing or money at that property); everyone else who can see the property's money only reads. Lease links open the lease's terms page.
- ✅ **Live sync with QuickBooks Online and Xero** (on an entity's export page, "Live sync"):
  - ✅ QuickBooks Online, an adapter that switches on with `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET` (`QBO_ENV=production` for real companies). One connection per entity's books, made on Intuit's own sign-in page (accounting scope only, a one-time state checked on return) by someone who manages the money of every property in those books. Tokens are stored encrypted in their own table (key from `ACCOUNTING_SYNC_KEY`, or derived from the client secret), renewed as they expire, revoked and forgotten on Disconnect.
  - Our accounts are matched to the company's by number, then by name; the rest are chosen from a list. QuickBooks' own Accounts Receivable and Accounts Payable accounts are not offered, because QuickBooks needs a customer or vendor on each of their lines: receivables and payables go to an Other Current Assets / Other Current Liabilities account.
  - "Sync now" and a nightly job (`accounting_sync`) send every ledger entry of the books from a start date (fixed once anything is sent) as one QuickBooks journal entry (TR-<entry>, the property in each line's description). Each is recorded when sent and carries a request id, so it is never sent twice; entries that use an unmatched account wait; entries QuickBooks refuses are listed with its reason and tried again on the next sync. If QuickBooks asks for the sign-in again, the page shows Reconnect and whoever connected it is notified. Logs show counts only.
  - ✅ Xero, the same way, an adapter that switches on with `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET` (`XERO_SCOPES` to change the scopes asked for). Xero does not name the organisation on return, so the one just chosen is read from Xero's list of connections; reconnecting to a different organisation is refused until the books are disconnected. Each ledger entry becomes one posted manual journal (signed amounts, no tax) sent with an idempotency key. Xero's own Accounts Receivable and Accounts Payable and accounts without a code are not offered. Xero allows about 60 calls a minute, so a sync sends up to 50 entries and stops at the limit without marking anything failed; the rest go next time.
  - Both programs share one flow (`lib/acct-sync.js`); an entity's books can be connected to either or both.

What is done in Phase 4: everything listed in its row. Partly done: none. Missing: nothing planned; the live syncs have only been tried against fakes of QuickBooks and Xero, so the first real connection of each should be checked by hand.

Behaviour changes in Phase 4:
- Properties have a new **books kept by** field (Ownership & value), filled in for existing properties where there is a sole or majority owner. Adding the only owner to a property now also sets it. Money has a new **Books by entity** page, the Money overview has a button to it, and an owner's page has a **Books** button.
- An entity's books page has a new **Export to QuickBooks or Xero** button and page; exports are recorded in a new export history.
- Money has a new **Recurring charges** page and a button on the Money overview. Stopping a charge there does the same as on the lease terms page.
- The QuickBooks chart of accounts file now gives our Accounts receivable and Accounts payable the types Other Current Assets and Other Current Liabilities (before: QuickBooks' own A/R and A/P types), because QuickBooks refuses journal lines on its A/R and A/P accounts without a customer or vendor. A new nightly job `accounting_sync` runs only when QuickBooks or Xero keys are set.
- The export page's note that Xero live sync was coming is replaced by the Xero live sync section (shown when Xero is chosen). The integrations page lists QuickBooks and Xero sync.

### Phase 5 detail

In this order, one piece per run:

- ✅ **Repair time targets (SLAs)** (Repairs & upkeep → Repair time targets, `/app/maintenance/sla`):
  - Targets by priority: hours to answer a repair request (assign a contractor or move it past "new") and hours to finish it. Portfolio targets to start with (emergency 1 h / 24 h, high 4 h / 3 days, normal 1 day / 7 days, low 3 days / 14 days), changed by admins; a property can have its own for any priority, changed by people with edit access to repairs there.
  - Every repair request gets its due times when it is opened (from the form, the portal, scheduled upkeep or an inspection), worked out again if its priority changes. Accepting a bid or assigning a contractor counts as the answer. The clock runs in plain hours, nights and weekends included, and does not stop while a job is on hold.
  - The page: counts of jobs not answered or not finished in time and due soon (less than a quarter of the time left), open jobs sorted by the next due time with "due in 3 h" / "2 h overdue", and the last 90 days by priority (answered and finished on time, typical times) and by contractor. A repair request's page shows its two targets.
  - Every 5 minutes, a job that just missed a target notifies admins and the property's assigned staff, once per job and target (emergencies by email and text too, for people who opted in).
  - Legal repair deadlines (heat, hot water, habitability) differ by state and city: needs attorney review before treating these targets as legal deadlines.
- ⬜ Automatic contractor assignment by trade, property and workload, with a preferred contractor per property.
- ⬜ Board view of repair requests by status (kanban), with drag and a button for each move.
- ⬜ Spending limits: work above a set amount waits for approval before a contractor is told to go ahead.
- ⬜ Warranties on equipment and finished work, flagged when a new repair is for something still covered.

Behaviour changes in Phase 5:
- Repair requests have three new times: answered, answer due and finish due. Existing ones got due times from when they were opened; ones already past "new" count as answered when opened, because the real time is not known. Opening a repair request now records its opening time from the same clock as its due times.
- Repairs & upkeep has a new **Repair time targets** page, a repair request's page shows its targets, and a new 5-minute check sends "repair not answered / finished in time" notifications.
