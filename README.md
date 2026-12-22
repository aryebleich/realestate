# Terrastone Realty: real estate platform

A real estate listings site and property-management platform:

- **Public:** home page with search, filterable listings, property pages with photo galleries, contact forms,
  and an interactive satellite map (top view, with street labels and a street-map layer) on listings and search results.
- **Accounts (Google sign-in):** every user gets a private dashboard to list their own properties and handle
  inquiries about them, plus saved properties, saved searches and settings (light/dark theme).
  Nobody can see or change another user's data.
- **Admin:** admins see and manage everything and can promote users (`/admin`, `/admin/users`).
- **Dashboard (`/app`, formerly called the workspace):** properties, buildings, floor plans, units, owners, residents,
  leases, vendors, work orders and payments, scoped by role (see below).
- **REST API (`/api/v1`):** the same records and the same rules as the dashboard. See [docs/API.md](docs/API.md).
- **MLS listings (`/mls`):** listings synced from your MLS through Bridge, Trestle, Spark or any
  RESO Web API, shown with IDX attribution, saved searches with email alerts, a sync-health
  dashboard (`/app/mls`) and market analytics with comps. See [docs/MLS.md](docs/MLS.md).
- **Operations suite:** double-entry accounting (rent posting, late fees, payables with approvals,
  bank reconciliation, owner statements, 1099s, budgets), leasing (online applications, written
  screening criteria, human decisions, e-signature), maintenance (triage, bids, inspections,
  make-ready board, preventive maintenance, equipment risk), marketing (listing copy, fair-housing
  check, rent suggestions, ILS feeds, listing chat), KPI dashboard, report writer with plain-language
  questions, insights, messaging, portals for residents, owners and vendors, API tokens, webhooks
  and an MCP server. AI features are optional; each has a non-AI fallback. See [docs/OPERATIONS.md](docs/OPERATIONS.md).
- **ROI calculator (`/roi`):** cap rate, cash-on-cash, cash flow, DSCR, break-even occupancy and
  total return over a hold period. Works without JavaScript; updates live with it.
- **Mobile and desktop:** responsive layouts (bottom tab bar and card tables on phones) and an
  installable web app (`manifest.webmanifest`).

## Roles

| Role | Granted by | Sees and does |
|---|---|---|
| admin | `ADMIN_EMAILS` or `/admin/users` | everything |
| property manager | `/admin/users` (Platform roles) | full control of the properties an admin assigns them |
| owner | linked by email to an owner record | read-only view of properties they own |
| resident | linked by email to a resident on a lease | their leases, units, payments; files work orders |
| vendor | linked by email to a vendor record | work orders assigned to them; may change only status |

## Accounts

Anyone can **create an account** on the homepage (the Sign in / Create account card; `/login` and `/signup` redirect there) with name, email and password, or use
**Continue with Google**. Passwords are hashed with scrypt (at least 10 characters; common
passwords and ones containing the person's name or email are refused). By default a new
account is signed in straight away with no confirmation email; set
`REQUIRE_EMAIL_VERIFICATION=true` to require a confirmation link (valid 48 hours) instead.
`/forgot-password` sends a single-use reset link (valid 1 hour,
at most 3 an hour) and signs the account out everywhere. Sign-in, sign-up and reset are rate
limited and never reveal whether an email is registered. Signed-in people can change or add a
password under **Settings → Password**.

Until an email is proven (Google sign-in, a confirmation link or a password reset) the account
can use the site, but it is **not** linked to any owner, resident or vendor record and never gets
admin from `ADMIN_EMAILS`, so nobody can claim someone else's records by typing their email. Verification and reset
emails need `SMTP_URL`; without it they wait in the outbox. Google sign-in onto an unverified
password account removes that password, so nobody can pre-register someone else's email.

People are linked to records by verified email (Google or confirmed link), at sign-in and when the record is
created. Anything outside a person's scope answers 404. Creates, updates and deletes of
payments, leases, lease residents, property ownerships, listings and listing images are written
to `audit_log` by database triggers: append-only and hash-chained, so tampering is detectable.
Payments are never deleted; they are voided.

**Stack:** Node.js 22 + Express + EJS, SQLite (built into Node). **Hosting:** Oracle Cloud Always Free,
auto-deployed by GitHub Actions after the tests pass. See [DEPLOY.md](DEPLOY.md) and
[docs/GOOGLE_SIGN_IN.md](docs/GOOGLE_SIGN_IN.md).

## Team & roles

Admins manage staff under **Settings → Staff & permissions** (`/app/settings/team`).

**Built-in roles:**

| Role | Can do |
|---|---|
| Property manager | Edits operations. Cannot see the owner's financials or change ownership. |
| Leasing agent | Leasing, tenants and marketing. No accounting. |
| Maintenance coordinator | Maintenance only. |
| Accountant | Edits accounting and reports. Views the rest. No tenant personal data. |

**Custom roles:** for each of 12 sections, choose no access, view or edit.

**Scope:** staff see only the properties assigned to them, unless "All properties" is ticked.

Each role applies to the dashboard, the REST API and the operations pages. The plan and decisions are in [docs/ROADMAP.md](docs/ROADMAP.md).

## Change history

Admins see every tracked change under **Settings → Change history** (`/app/settings/history`, the audit log): who added, changed or deleted a money, lease, listing, collections or other tracked record, when, from which IP, and what changed (old value crossed out, new value beside it; amounts in dollars). Filter by record type, person (or "System" for automatic changes), action, dates, record number and text in the values. **Download CSV** exports up to 10,000 entries with the same filters. **Check for tampering** recomputes the hash chain: entries cannot be edited or deleted, and each is chained to the one before, so a direct change to the database shows up. Fields whose names suggest a secret (password, token, hash, key) are never shown. Managers still see a record's own history on the record page.

## Commercial lease terms

Each lease has a **Terms** page (`/app/leases/:id/terms`):

- **Lease type:** residential fixed term, month to month, gross, modified gross, NNN or percentage. Also rentable square feet and the tenant's pro-rata share.
- **Rent schedule:**
  - Annual escalations by % or $, generated for each anniversary month.
  - Stepped rent and free-rent months.
  - Changes apply automatically on the 1st of the month. Rent for earlier months keeps the old amount.
- **Recurring charges:** CAM, property tax, insurance, parking, storage, pets, utilities and more, billed monthly, quarterly or yearly. They post to recovery income accounts (4400–4430).
- **Critical dates:** renewal and termination options, notice deadlines, rent reviews and COI due dates. Staff get a reminder once, a chosen number of days ahead. The dates also appear on the property page.

Posting runs in the daily job and never posts twice.

## CAM reconciliation

On a property with NNN, percentage or modified gross leases, **CAM reconciliation** (on the
property page, or `/app/properties/:id/cam?year=2025`) works out each tenant's share of the
year's actual CAM, property tax and insurance costs (from the ledger, adjustable by hand):
cost × pro-rata share × days occupied ÷ days in the year. The estimates they were billed are
subtracted. **Post to tenant ledgers** bills each shortfall to the recovery account and credits
each overpayment (a lease credit, which pays open charges but is not cash); **Undo posting**
voids them. Staff need the accounting section; owners can view. Caps, base years and
gross-ups are not applied yet; check each figure against the lease.

## Percentage rent

On a lease's **Terms** page, set a rate and a breakpoint: *natural* (the year's base rent ÷
the rate, following the rent schedule) or a *fixed* yearly amount, with an optional second
tier. Staff with the accounting section record each month's gross sales and exclusions;
the overage on year-to-date net sales is billed to the Percentage rent account (4500)
straight away, and a correction downward is credited. Staff are reminded once when last
month's report is late (after the due day). Breakpoints are not prorated for partial years.

## Navigation, search and favorites

- **Sidebar:** 11 sections with plain-language names: Home, Properties, Finding tenants, Tenants, Repairs & upkeep, Money, Rules & insurance, Advertising, Reports, Messages, Settings. Every page in them has a beginner-friendly name (for example **Repair requests** for work orders, **Contractors** for vendors, **Late rent** for collections, **Money categories** for the chart of accounts) and a one-line explanation, shown on the Menu page and when you point at a link. The industry term stays in brackets in the explanation. Names live in one place, `PLAIN` in `lib/nav.js`; addresses never change. The sidebar only shows what the person's role can open, and the section of the current page opens by itself.
- **Top bar** on every dashboard page:
  - **Search** (press `/` or Ctrl/Cmd+K): properties, units, leases (also by tenant name), residents, prospects, owners, vendors, work orders, bills, payments and more, only within what the person may see.
  - **+ New:** create any record the person's role allows.
  - **☆ Favorite:** pin the page, including a filtered list such as "active leases" or "insurance problems". Pinned pages sit at the top of the sidebar (up to 20); rename or remove them on the Menu page.
  - **Notifications** with the unread count.
  - **View switcher** for people with more than one role (management, owner, tenant, vendor). It narrows the menu only; permissions stay the same.
- **Phones:** a bottom bar with Overview, Properties, Repairs, Payments and Menu, which lists every section.

## Custom fields

Admins (and staff with Settings: edit) add their own fields under **Settings → Extra fields** (`/app/settings/custom-fields`) for properties, units, leases, residents and vendors.

- **Types:** short text, long text, number, money, date, choice list, yes/no, link, email, phone. Up to 50 per record type.
- **Options:** required on new records, private (only admins, owners and staff whose role covers that section), help text, order (up and down), archive and restore. Archiving hides a field but keeps its values. A field's key and type are fixed once created.
- **Where they show:** a "More details" group on the record's form and page, and `custom_fields` in the API (`{ "parking_spaces": 12 }`). Values are checked together with the record, so a bad value saves nothing. Money is stored in cents.
- **In lists:** tick "Show as a column in the list" to add the field as a column. Choice lists and yes/no fields also become filters above the list, and any field can be filtered with `?cf_<key>=value` (in the workspace and `GET /api/v1/<type>`). Search also looks in the text of extra fields.
- Every change is in the audit log.

## Export to CSV

Every workspace list has an **Export CSV** button. The file uses the same filters and search as the page (up to 5,000 rows). It holds the record's fields, a readable name next to each linked record's ID (for example the property's name), and the extra fields. Money is in dollars. It contains only what the person may see: private and owner's-financial fields hidden from them are left out, and so are their private extra fields.

## Import properties and units

Use **Import CSV** on the properties or units list (`/app/import`):
1. Upload a CSV file, or paste the rows. Excel, Numbers and Google Sheets can all save as CSV.
2. Check the preview: every row shows whether it will be added or updated, with any problems. Nothing is saved yet.
3. Press **Import**. The file goes in only if every row is right; otherwise nothing is saved.

How the columns work:
- Column names follow the template (download it from the import page) or the list's **Export CSV**, so you can export, edit in a spreadsheet, and import back.
- Units name their property in a **Property** column (its exact name) or a **Property ID** column, so import the properties first.
- A row with an **ID** updates that record. Blank cells keep what is there.
- Records that already exist are flagged, so the same file is never imported twice.
- Up to 2,000 rows and 2 MB per file.

## Repair time targets

**Repairs & upkeep → Repair time targets** (`/app/maintenance/sla`) sets how fast repair requests should be answered (a contractor assigned or work started) and finished, by priority: portfolio targets set by admins, and a property's own where its managers want different ones. Every request gets its due times when opened; the page lists late and due-soon jobs and the last 90 days by priority and contractor, and a request's page shows its two targets. A check every 5 minutes notifies admins and the property's staff once when a job misses a target. Legal repair deadlines differ by state and city (needs attorney review). Code: `lib/sla.js`.

## Work order photos and videos

Each work order has a **Photos & videos** panel, grouped by stage: Reported, Before, During, After.

- **Residents** add photos or a short video when they report a problem (the new request form takes them), and more while the request is open.
- **Assigned vendors** add before, during and after shots (the stage is picked for them from the job status), until the job is cancelled.
- **The property team** (admins, managers, and staff whose role covers Maintenance) add files at any stage and can mark a file **team only**; other files are shared with the resident and the assigned vendor.
- Types: JPG, PNG, WebP, GIF and HEIC photos (up to 15 MB) and MP4, MOV and WebM videos (up to 100 MB; set `WO_VIDEO_MAX_MB` to change it). Up to 10 files at a time and 60 per work order. Each file is checked by its first bytes, not only its name.
- Files are kept in `DATA_DIR/attachments/work-orders`, served only to people who can see the work order (videos stream with range requests so phones can seek). Staff remove any file; others remove their own within a day.
- The property's managers get an in-app note when a resident or vendor adds files, and the portal shows how many photos and videos each request has.

## HOA and association violations

**Rules & insurance → HOA violations** (`/app/violations`) tracks rule violations at associations and other properties.

- **Rules** (`/app/violations/rules`): the covenants violations are recorded against, with days to cure and a default fine. Admins add rules for every property; managers add rules for their properties.
- **A case** names the property, the unit, and the account (the unit's current lease, which notices go to and fines post to), with where and when it was seen and a cure date (from the rule, or 14 days).
- **Notices:** courtesy notice, notice of violation, and final notice and notice of hearing. Each goes to the residents on the account in the app and by email, and has a printable letter. The letter wording is a template that **needs attorney review** for your state and governing documents.
- **Hearings:** schedule a date, time and place (the residents are told), then record the outcome: upheld, dismissed or continued.
- **Fines** need a notice and an upheld hearing first. A fine posts a charge to the account's ledger (a balanced journal entry); voiding it reverses the charge.
- **Re-inspection:** close as cured, or record "not corrected" with a new cure date. Cases can be dismissed, closed and reopened. Notes can be team-only.
- **Photos and documents** from the team (optionally team-only) and from residents.
- **Residents** see their association notices in the portal, read the shared timeline and letters, respond, and add photos.
- **Reminders:** the property's managers hear once when a cure date passes and on the day of a hearing. The dashboard counts cases past their cure date.
- **Access:** the staff role section **HOA & violations** (view or edit); owners read their properties' cases.

## Owner contributions and cash flow

- **Owner contributions** (Money → Owner reports, `#contributions`): record money an owner put into a property (amount, date received, ACH, wire, check, card or other, reference and purpose). Each one posts a balanced entry, cash in and **Owner contributions** equity, for that property; voiding it reverses the entry. The owner statement shows contributions per property and in the totals; owners can read them. Only staff whose role has accounting for that property record or void them.
- **Cash flow statement** (Money → Profit & loss and cash flow, `#cash-flow`): opening cash, operating, investing (capital improvements and other assets) and financing (owner contributions and distributions) activities, net change and closing cash for the chosen properties and dates, with a check that opening plus net change equals closing. Cash means the operating and undeposited cash accounts plus every bank account. **Download CSV** exports it.

## Autopay (bank payments)

With Stripe set up (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, bank/ACH payments enabled in Stripe, and the webhook at `/webhooks/stripe` sending `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.succeeded` and `payment_intent.payment_failed`), tenants can turn on **Autopay** in their portal:

- They pick a day (1 to 28) and the most to take at once, then save a bank account on Stripe's page. Only Stripe's ids, the bank name and the last 4 digits are kept here.
- On that day the nightly job takes what is owed on the lease, up to the limit (the tenant is told when the balance is over it). Bank debits take 3 to 5 business days; the payment is recorded (method ACH, memo "Autopay") when Stripe confirms it, once, even if Stripe sends the event twice.
- A failed debit notifies the tenant and the property's staff; two failures in a row pause autopay until the tenant restarts it. Tenants can change the day and limit, pause or cancel any time.
- **Money → Autopay** (`/app/autopay`) shows staff with Money access who is on autopay and how each payment went.

Without Stripe keys there is no Autopay box, and the job does nothing.

## Text messages

Anyone signed in can turn on texts on their **Notifications** page (`/app/notifications`): a mobile number and a consent box (the consent wording needs attorney review). People who opt in get a text for each notification that is also emailed, such as rent reminders, autopay problems and repair updates. They can stop any time on that page or by replying STOP.

- Texts wait in an outbox and the 5-minute job sends them through Twilio. Nothing goes out from 9pm to 8am in `SMS_TIMEZONE` (`SMS_QUIET` changes the hours); texts older than two days are dropped.
- Set the Twilio messaging webhook to `PUBLIC_BASE_URL/webhooks/twilio`. Replies are checked against Twilio's signature. STOP (and its usual synonyms) opts the number out and cancels queued texts, START opts it back in, HELP gets a short answer. Only the keyword is kept, never the text.
- If Twilio reports the number has blocked texts, it is opted out here too.
- **Settings → Connected apps** shows how many people opted in and how many texts are queued, sent and failed.

Without Twilio keys people can still opt in; texts wait and nothing is sent.

## Tenant screening

Screening runs through a consumer reporting agency (for example TransUnion SmartMove). This app never asks for or stores Social Security numbers.

- **Finding tenants → Applicants overview → Screening agencies** (`/app/leasing/agencies`) lists the agencies you use, with the address and phone that denial notices must give, and optionally the applicant link your account with them provides. Admins and leasing staff with access to every property can change it; agencies are retired, never deleted.
- On an application, **Ask the applicant to complete screening** emails them the agency's link and moves the application to *screening*.
- Enter the results from the report: credit score (with its range, date and up to four key factors), evictions, income and identity checks, the agency and the report reference. The criteria check updates.
- Denials and conditional approvals send an adverse action notice that names the agency and, when a credit score was used, discloses it with its key factors. The page shows a preview. The notice wording **needs attorney review**; some states and cities add their own rules.

## Physical mail

With a Lob key (`LOB_API_KEY`), staff can have letters printed and posted from the app instead of printing them themselves:

- **Collection letters**: each saved letter on a late-rent case has **Mail it**, first class or certified (certified costs more). It goes to the tenants at the unit, with the property as the return address, and the case timeline records it.
- **1099 recipient copies**: **Mail by post** on the filing page sends Copy B to the vendor's mailing address from the payer, and records the copy as mailed.
- A letter is mailed once: pressing again is refused unless the earlier try failed or was cancelled. A letter still with the printer can be cancelled.
- The nightly job asks Lob where each letter is (mailed, in transit, delivered, returned) for up to 45 days.
- A Lob test key (`test_...`) goes through every step without mailing anything; **Settings → Connected apps** shows "test" then.

Without a key nothing changes: print the letter from the browser and mail it.

## 1099 filing

**Money → 1099s** (`/app/accounting/1099`) lists vendors paid at or over the threshold in a year ($600 through 2025, $2,000 from 2026). Admins and accounting staff with edit access to all properties can also prepare the filing:

1. **Payers:** the business that files (the default), plus one per owner LLC if they file separately; choose which payer each property files under.
2. **Tax details** per vendor, from their W-9: legal name, EIN or SSN/ITIN, mailing address, W-9 received, and exempt (for example a corporation).
3. **Prepare filing** for a payer and year totals that payer's properties' paid bills per vendor (card-paid bills are left out: the card company reports them), leaves exempt vendors off, and flags missing details. Running it again updates the draft.
4. **Download CSV** (once nothing is missing) for an e-file service or the IRS IRIS portal; it holds full taxpayer numbers, and who downloaded it and when is recorded.
5. **Mark filed** with the date, service and confirmation number. The filing then locks.
6. **Recipient copies** (Copy B, due to vendors by January 31): print one or all (each on its own page; the vendor's number is shortened to the last 4), and record each as mailed. Vendors who agreed in their own portal to electronic delivery can be sent theirs instead: they get a notice (no tax details in it), open the copy in their portal, and the first opening is recorded. Consent and withdrawal are confirmed to the vendor in writing; copies already sent stay available.

Taxpayer numbers are encrypted (AES-256-GCM) in a table of their own, outside the audit trail; pages show only the last 4 digits. The key is `APP_SECRET_KEY` (64 hex characters) or, if that is not set, `secret.key` in the data folder, created on first use. **Keep a copy of that file with your off-site backups**: without it the numbers cannot be read back. Who needs a 1099, exemptions and recipient copies need tax adviser review.

## Bank feeds

Each bank account's **Banking and reconciliation** page (`/app/bank_accounts/:id/reconcile`) can import a CSV, and, with Plaid set up (`PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV=production` for real banks), connect a live feed:

- **Connect to the bank** sends staff with edit access to that bank account to Plaid's hosted sign-in page (no outside script runs on our pages; we never see the bank password). Back on the page, the account whose last 4 digits match is linked, or staff choose one.
- New posted lines arrive every night and with **Sync now**. Pending lines wait until they post. If lines are already on file (from a CSV), the feed starts the day after the newest one, so nothing is doubled. The usual auto-matching to payments and paid bills runs after each sync.
- Changes and removals from the bank update lines that are not matched or reconciled; matched and reconciled lines are never changed.
- When the bank asks for the sign-in again, the page shows **Reconnect** and whoever connected the feed is notified. **Disconnect** ends the link at Plaid; lines already imported stay.
- Plaid's access token is stored encrypted (AES-256-GCM, key from `BANK_FEED_KEY`, or derived from `PLAID_SECRET` when that is not set: changing the secret then means reconnecting). It is kept outside the audit trail and never shown or logged.

Without Plaid keys the page says so and CSV import works as before.

## Collections and payment plans

**Money → Late rent** (`/app/collections`) lists every lease with a past-due balance and every open collection case, with filters by stage, property, days late and search.

- **Cases:** open a case on a past-due lease. Record calls, emails, texts, visits and notes, and promises to pay (amount and date). Set the stage (new, contacted, promise to pay, payment plan, demand notice, collection agency, legal), the next action and date, and who works it. Close a case with an outcome (paid in full, plan completed, settled, written off, other) and reopen it later.
- **Payment plans:** cover what is past due (or every open charge) with an optional down payment and 1 to 36 weekly, every-two-weeks or monthly payments. Payments go to the oldest charges first, so ordinary payments count toward the plan. Each installment shows paid, partly paid, due or missed (after the grace days). Late fees are not added to rent on an active plan. A plan can be cancelled or marked defaulted, and it completes (and closes its case) when paid off.
- **Reminders (daily):** residents hear three days before a plan payment and when one is missed; the property's staff hear about missed payments. The dashboard counts follow-ups that are due and plans that are behind.
- **Write-offs:** move an amount to the **Bad debt** expense account (a balanced credit to the lease); voiding it puts the amount back on the balance. Whether you may keep collecting after a write-off depends on state law and **needs attorney review**.
- **Letters:** a friendly reminder, a demand for payment or a final notice, each listing every past-due charge and a pay-by date. Preview before sending. Sent letters go to the tenant's portal and email (print and mail for tenants without an account). A demand or final notice moves the case to *Demand notice*. The templates **need attorney review** before use; staff see that note on every letter.
- **Collection agency:** record the agency, its reference and fee, and download a CSV file for them (tenant contact details, lease, balance and ledger). Take the account back at any time. **Download CSV** on the register exports the whole list.
- **Settlements:** when you agree to accept less, record the payment, then settle: the rest of the balance is forgiven to Bad debt and the case closes as settled.
- **Residents** see their payment plan, its schedule and what is next in the portal, read letters about their account, and can ask for a payment plan (number of payments, how often, a message). The request opens a case if needed and notifies the property's staff.
- **Access:** staff whose role includes **Accounting** for the property (view to read, edit to change); admins see every property.

## Chart of accounts

**Money → Money categories** (`/app/accounting/chart`, the chart of accounts) lists every account by type with its balance as of a date (for all properties for admins, otherwise for the properties you manage). A parent account's total includes its sub-accounts.

- **Add, rename, renumber:** codes are 3 to 6 digits and start with the type's number: 1 assets, 2 liabilities, 3 equity, 4 income, 5 to 9 expenses. An account's type never changes.
- **Sub-accounts:** an account can sit under a parent of the same type, up to 3 levels deep.
- **Turn off:** hides the account from pickers. Built-in accounts (the ones the ledger posts to) and accounts with a balance, a linked bank account or active sub-accounts cannot be turned off. Move a balance with a journal entry first.
- **Delete:** only accounts that were never used (no ledger lines, bills, budget lines, bank accounts or sub-accounts).
- **CSV:** download the chart, edit it, and import it back (`code, name, type, parent_code, description, maintenance, active`). New codes are added and existing codes updated; if any row has a problem, nothing is imported.
- **Access:** admins and accounting staff with edit access to all properties change the chart; other staff with accounting access read it. Every change is in the account's change history.

## Certificates of insurance

Commercial tenants and vendors must carry insurance; `/app/insurance` tracks it.

- **Required coverage:** general liability (each occurrence and aggregate), auto, umbrella, property, workers' compensation, owner as additional insured, waiver of subrogation. Admins set the default for tenants and for vendors; a lease or vendor can have its own. Amounts typed as `1M`, `500k` or `1,000,000` all work.
- **Certificates:** staff add them with the file (PDF or photo) and accept them at once; tenants and vendors send their own from the portal, and staff accept or reject them with a reason the sender is told. Files are private to the holder and staff of that section.
- **Status:** compliant, expiring (30 days), expired, coverage too low (with what is short), waiting for review, no certificate file, or missing. The register filters by tenants or vendors, status and search.
- **Reminders:** the daily job tells staff and asks the tenant or vendor (by notification and email) for a new certificate 30 and 7 days before expiry and when it expires, once each.
- A vendor's COI expiry date follows their latest accepted certificate, so vendor matching and the insights check keep working. Residential renters insurance is unchanged.
- Leasing staff handle tenant certificates, maintenance staff vendor certificates. The command center lists insurance problems under Needs attention.

Insurance amounts in leases often depend on state law: needs attorney review.

## Portfolio dashboard

The dashboard (`/app`) is built for large portfolios (thousands of tenants across many states, residential and commercial). Admins, owners and property managers see:

- **Filters:** all, residential or commercial; one state; a search by property name, city or state. Every number on the page follows them, and links keep them.
- **KPIs:** occupancy, monthly rent roll, collected this month, past due, net operating income for 12 months, open work orders.
- **Needs attention:** emergencies, tenants past due, balances over 90 days, leases ending in 30 days, critical dates, notices, vacant units (with lost market rent), applications, old or unassigned work orders, overdue inspections, approvals, bills, missing CAM reconciliations, late sales reports and leads. Each item only shows to people whose role covers that section.
- **Residential and commercial:** units, occupancy, rent roll, average rent, leased square feet and rent per square foot, past due, notices and vacancies side by side.
- **Occupancy by state:** a tile map of the US; select a state to focus the whole page. A table version sits under it.
- **Receivables:** billed, collected and still open this month, and past-due balances by age (a balance counts at the age of its oldest unpaid charge).
- **Income and expenses** for 12 months, and **lease expirations** for the next 12 months split by segment.
- **Largest past-due balances** and a **properties table** sortable by past due, lowest occupancy, rent roll, units, open work or name, 25 per page.

Property managers only see the properties assigned to them. Charts are plain SVG with tooltips and a table view, in light and dark mode.

## Property overview (for landlords)

Owners and property managers who open a property see one page with everything about it:

- **Numbers:** occupancy, the monthly rent roll compared with market rents, rent collected this month, and past-due balances.
- **Money:** income, expenses and net operating income for the year so far, plus bills still waiting to be paid.
- **Monthly owner picture:** the rent roll minus the mortgage payment, property tax and insurance (each divided by 12) and the HOA fee. It also shows equity and the cap rate.
- **Units grid:** each unit is colour-coded by status and shows the tenant, rent, lease end, past-due balance and open repairs.
  - Managers get one-click next steps on each unit: record a payment, open the lease, start a lease on a vacant unit at its market rent, or report a repair.
  - **Download rent roll** gives a CSV with one line per unit plus a totals line, ready for a lender or accountant.
- **Coming up (next 90 days):** lease ends, the insurance renewal, the property tax due date, scheduled inspections and preventive maintenance.
- **Open repairs and recent bills.**
- **Documents:** the deed, insurance policy, tax bills, HOA rules and so on.
  - Managers upload and delete them.
  - Owners can read them.
  - Nobody else can open them.
- **Property facts:** who pays each utility, parking and late-fee terms.

The full record and the edit form are under **Edit details** (`?tab=details`).

The edit form now groups the new fields into sections: Ownership & value, Mortgage, Tax & insurance, HOA & utilities. These fields are private to managers and owners. Residents and vendors still see only the building's public facts. Residents have new fields for an emergency contact, pets and vehicles.

The properties list shows each property as a card with units leased, monthly rent and open repairs.

## Legal entities (LLCs)

Properties are often held through an LLC or a holding company. Each owner record has a **Legal entity** section: state of formation, date formed, registered agent, annual report due date, currency, the parent company that owns it, and notes.

Opening an owner shows its page:
- **Properties owned**, with the share held, units, leased units, monthly rent and net operating income this year, weighted by that share.
- **Legal entity** facts, including the parent company and the last four digits of the tax ID.
- **Annual report:** the due date with a **Mark filed** button that moves it one year on. Admins get reminders 30 and 7 days before, and when it is late (the last two also by email).
- **1099 payer:** people who manage 1099s pick which payer the entity files under.

A company cannot end up owning itself through its parents. Filing rules differ by state, so check them with an attorney (needs attorney review).

## Loans

A property can have any number of loans, such as a first mortgage, a second mortgage, a line of credit or a seller note. Each loan records its lender, loan number, type, lien position, original amount, current balance, rate, monthly payment, escrow, start date, maturity date and next rate reset. Find them under **Properties → Loans**, or in the **Loans** box on the property overview, which shows the total owed, the monthly payments, the rate averaged by balance and the next maturity.

- The property's older mortgage fields stay in step with its loans. When the database was upgraded, any mortgage typed in before became the first loan.
- Reminders go out 180, 90 and 30 days before a loan matures and once it has matured, and 60 and 14 days before a rate reset. They go to admins, the property's owners and staff whose role includes owner's financials.
- Loans are part of owner's financials, so staff whose role leaves those out do not see them.

## Property tax and insurance policies

**Property tax** (Properties → Property tax) keeps one record per tax year and parcel:
- the assessed value and the year's bill;
- two installments, each with its amount, due date and paid date;
- who pays (owner, escrow or tenant);
- the last day to appeal the assessment.

**Insurance policies** (Properties → Insurance policies) hold the owner's cover on each property: carrier, policy number, type (property, liability, umbrella, flood and so on), building cover, liability limit, deductible, premium, renewal date and agent. Renters insurance stays under Tenants.

On the property overview, the **Tax & insurance** box shows:
- this year's bill and the assessed value, with its change on last year;
- unpaid installments, with a **Mark paid** button;
- each policy, with a **Renew** button shortly before renewal, which copies it forward a year.

Reminders go to admins, the property's owners and staff whose role includes owner's financials:
- tax installments the owner pays: 30 and 7 days before, and when late;
- appeal deadlines: 30 and 7 days before (rules differ by county; check with a tax adviser);
- policy renewals: 60, 30 and 7 days before, and when a policy lapses.

The property's older single tax and insurance fields stay in step with these records. Any values typed in before were moved into first records.

## Calendar

`/app/calendar` (Home → Calendar) shows every date in one month grid with a
list underneath: lease starts and ends, lease deadlines, tours, inspections,
scheduled upkeep, repair visits and due dates, move-out cleanup, bills due,
late-rent follow-ups, property tax installments and appeal deadlines,
insurance renewals, loan maturities and rate resets, annual reports, HOA cure
dates and to-dos.

- Each kind follows a staff role section, and only properties the person works
  on are shown. Owners see their own properties. Residents and vendors have no
  calendar.
- Filter by group and by property; `?month=YYYY-MM` picks the month.
- Events link to their records; the calendar itself changes nothing.
- Code: `lib/calendar.js` (`events(ax, from, to, { types, propertyId })`, up to
  100 days at a time).
- **Subscribe:** "Add to your phone or computer" makes a private iCalendar link
  (`/feeds/calendar/<token>.ics`) for Apple Calendar, Google Calendar or
  Outlook: 30 days back to 70 days ahead, built with the person's current
  access on every check. Only a hash of the link is stored, so it is shown
  once; making a new link stops the old one. Code: `lib/calendar-feed.js`.
- **My events** (`/app/my_events`): a person's own dates, seen only by them, on
  their calendar and in their link, with an optional reminder (on the day, 1 or
  2 days, or a week before) sent by the nightly `my_event_reminders` job.
  Code: the `my_events` resource and `lib/my-events.js`.
- **Next 7 days** on the dashboard: the coming week from the same calendar, by
  day, following the device's date.
- **Dashboard choices** (`/app/my-dashboard`): each person shows, hides and
  orders their dashboard boxes (`lib/dashboard-prefs.js`).

## Lease renewals

On a lease, **Offer a renewal** opens a filled-in offer (next dates, same rent, 30 days to answer). Send it to notify the tenants, then record their answer: accepting makes the new lease as a draft with the same people and deposit and ends the current lease the day before; declining marks the current lease as under notice. Tenants can also answer in **My portal**: accepting (with a ticked confirmation) makes the new lease and emails everyone on it a link to e-sign; declining marks the current lease as moving out, and the staff member who made the offer is told. Unanswered offers expire overnight. Notice periods and rent caps depend on state and city law (needs attorney review).

## Move-in checklist

Each lease has a move-in checklist. The system ticks what it can see for itself (lease signed, portal accounts, deposit and first payment paid, renters insurance, a move-in inspection signed by the tenant), and staff record keys handed over, meter readings, utilities and welcome information. "Mark moved in" records the date and marks the unit occupied. Tenants see what is left for them in the portal, and the applicants overview lists move-ins in the next 30 days.

## Move-out and security deposits

Completed move-in and move-out inspections show up in the tenant's portal to review and sign, with a note for anything they disagree with. A move-out checklist shows each item's move-in condition beside it. After move-out, **Deposit return** on the lease starts an itemized statement: damaged items from the move-out inspection are offered as deductions, finalizing applies the deposit to what is owed and tells the tenant, and recording the refund takes it out of cash. Every step posts a balanced ledger entry and can be voided. Deduction rules and return deadlines depend on state and city law (needs attorney review).

## Move-out notices

Tenants give notice in **My portal → Moving out?**: the date, a forwarding address and, if they like, why. The lease is marked under notice and leasing staff are told. Staff acknowledge it under **Tenants → Move-out notices** (optionally moving the lease end date, with a note to the tenant), which schedules the move-out inspection; either side can record a withdrawal, which puts the lease back. The deposit return is filled in from the notice. Notice periods depend on the lease and local law (needs attorney review). Code: `lib/move-out.js`.

## Books by entity

Each property's books belong to one owner, usually its LLC (**books kept by** on the property form). **Money → Books by entity** shows each entity's income statement, balance sheet and trial balance in its own currency, with CSV downloads including the general ledger; a holding company can be consolidated with the entities below it in the same currency. Properties without books and entries with no property show as "Not assigned". **Export to QuickBooks or Xero** downloads files for their import screens (chart of accounts, then journal entries with the property as class or tracking); every export is recorded and exporting the same dates twice needs a tick. With `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET` set, the same page can connect the entity's books to a QuickBooks Online company (Intuit's sign-in page; tokens stored encrypted) and send every ledger entry from a start date as a journal entry, once each, by "Sync now" or nightly; accounts are matched by number or name, the rest chosen by hand. With `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET` the same works with a Xero organisation (manual journals, up to 50 per sync because of Xero's per-minute limit). Code: `lib/books.js`, `lib/acct-export.js`, `lib/acct-sync.js`, `lib/qbo.js`, `lib/xero.js`.

## Recurring charges review

**Money → Recurring charges** lists rent and every recurring charge on current leases with the last period billed, the next due date and the day it posts, the monthly equivalent per kind of charge, and problems to look at (late to post, charges left on ended leases, past their end date, ending soon). Charges can be stopped or resumed from the list; CSV download. Code: `lib/recurring-review.js`.

## For landlords page and cost of vacancy

`/solutions` lists the ten problems landlords name most (late rent, empty units, screening, repairs, deposits, turnover, bookkeeping, surprise bills, deadlines, profitability) and where each is handled in the workspace; the list lives in `lib/solutions.js`. Empty units show what they cost: the rent lost since the last lease ended and the cost per day, from the market rent (or the last rent), on the dashboard and the make-ready board.

## Backups

**Settings → Backups** (`/app/settings/backups`, admins only). Every night the app copies the whole database (a consistent snapshot, safe while it runs), opens the copy and runs SQLite's integrity check, and compresses it. It keeps the newest 7 daily copies, one a week for 4 weeks and one a month for 6 months, copies made by hand for 30 days (up to 10), and the newest 5 copies taken automatically before a database update. On the 1st of each month the newest copy is unpacked and checked again (a restore test); a failure shows on the page and in the job list. Admins can **Back up now**, **Check** any copy, and **Download** one (it holds everyone's data: keep it safe).

Copies live in `BACKUP_DIR` (default: `backups/` in the data folder). `BACKUPS=off` stops the nightly copy. Photos and documents are not in the database copy; the server's nightly folder copy (deploy/oracle-setup.sh) keeps those, now without the database copies inside it. Off-site copies come with the object storage adapter.

**Restore** on the server, with the app stopped:

```bash
sudo systemctl stop realestate
npm run restore -- --list
npm run restore -- db-2026-12-11T00-00-15Z-daily.db.gz --yes   # keeps the current database as before-restore-….db first
sudo systemctl start realestate                                  # newer database updates are applied as it starts
```

## Demo data

`npm run demo -- --yes` fills an **empty** database with a made-up portfolio for trying the platform, training staff or checking speed: 100 properties (apartments, single-family homes, commercial and mixed-use in 16 US cities), about 890 units and 830 tenants with leases, three months of rent and payments (most on time, some short, behind or late), late rent cases, about 30 owners, 25 contractors, repair requests, interested renters, monthly bills and to-dos. The books balance. Options: `--properties N` (1 to 1000) and `--seed S` (the same seed always builds the same data). All names are invented, emails use example.com and phone numbers 555.

Use a separate data folder so it never touches real records; the command refuses to run when the database already has properties:

```bash
DATA_DIR=./demo-data npm run demo -- --yes
DATA_DIR=./demo-data node --env-file=.env server.js
```

The records belong to the site's default owner account, which the command makes an admin. With 100 properties every workspace page answers in well under a second.

## Run on your computer

```bash
npm install
cp .env.example .env        # then fill in the values
npm run seed                # optional: sample listings
node --env-file=.env server.js   # http://localhost:3000
```

## Tests

```bash
npm test
```

They cover role and ownership scoping for every role (API, dashboard pages and data layer),
validation, the audit trail, the ROI math, MLS sync against recorded feed responses, user isolation (pages, API and data layer), Google ID-token verification and the
sign-in flow, and the multi-user migration. GitHub runs them before every deploy, and a
failing test blocks the deploy.

## Database migrations

Migrations live in `migrations/` and run automatically when the app starts. A copy of the
database is saved to `DATA_DIR/backups/` before any pending migration runs. To run them
and show their status by hand:

```bash
npm run migrate
```

`002_multi_user` creates the users table and gives every existing listing and inquiry to
a default owner account (an admin). Set `DEFAULT_OWNER_EMAIL` to your Google email and you
take over that account, with all the existing data, the first time you sign in.

`004_mls` adds the MLS tables (feeds, listings, status history, photos, open houses, sync runs,
access log, saved searches) and an email outbox. Additive only.

`003_foundation` adds the property-management tables and the audit log. It only adds; no
existing table or column changes.

## Settings (environment variables)

See [.env.example](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_BASE_URL` | `http://localhost:PORT` | Public address; the Google redirect URI is `PUBLIC_BASE_URL/auth/google/callback` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | *(none: Google sign-in off)* | OAuth client from Google Cloud Console |
| `ADMIN_EMAILS` | *(none)* | Comma-separated emails that become admins on sign-in |
| `DEFAULT_OWNER_EMAIL` | `owner@localhost` | Owner of pre-existing records |
| `ADMIN_PASSWORD` / `ADMIN_USER` | *(none)* / `admin` | Break-glass owner login (`/login/password`) and Basic auth for `/admin` |
| `COOKIE_SECURE` | `true` | `false` only for plain-HTTP setups |
| `SITE_NAME` | `Terrastone Realty` | Name shown across the site |
| `GEOCODER_URL` | OpenStreetMap Nominatim | Address search for map pins; `off` disables it |
| `PORT` / `HOST` / `DATA_DIR` | `3000` / `127.0.0.1` / `./data` | Where it listens and stores data |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` / `AI_PROVIDER` | *(none: AI off)* | AI features; `AI_PROVIDER=off` turns them off with a key set |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | *(none: online payments off)* | Stripe Checkout for rent (card and bank) and ACH autopay; both are required |
| `REQUIRE_EMAIL_VERIFICATION` | `false` | `true` makes new password accounts confirm their email before they are signed in |
| `SMTP_URL` / `MAIL_FROM` | *(none: mail waits in the outbox)* | Outgoing email |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM` | *(none: texts wait in the outbox)* | Text messages; `TWILIO_FROM` is a number (+1…) or a Messaging Service id (MG…) |
| `PLAID_CLIENT_ID` / `PLAID_SECRET` / `PLAID_ENV` | *(none: CSV import only)* / `sandbox` | Live bank feeds through Plaid; `PLAID_ENV=production` for real banks |
| `APP_SECRET_KEY` | `secret.key` in the data folder | 64 hex characters; encrypts taxpayer numbers for 1099s. Keep it (or the file) with your backups |
| `BANK_FEED_KEY` | derived from `PLAID_SECRET` | 32-byte key (64 hex characters or base64) that encrypts stored bank feed tokens |
| `QBO_CLIENT_ID` / `QBO_CLIENT_SECRET` / `QBO_ENV` | *(none: file exports only)* / `sandbox` | Live sync of each entity's books to QuickBooks Online; `QBO_ENV=production` for real companies. The Intuit app's redirect address is `<site>/app/accounting/sync/qbo/callback` |
| `XERO_CLIENT_ID` / `XERO_CLIENT_SECRET` / `XERO_SCOPES` | *(none: file exports only)* / `offline_access accounting.transactions accounting.settings.read` | Live sync of each entity's books to Xero. The Xero app's redirect address is `<site>/app/accounting/sync/xero/callback`; set `XERO_SCOPES` to what the app's Xero settings list if they differ |
| `ACCOUNTING_SYNC_KEY` | derived from each program's client secret | 32-byte key (64 hex characters or base64) that encrypts stored QuickBooks and Xero tokens |
| `SMS_TIMEZONE` / `SMS_QUIET` | `America/New_York` / `21-8` | Quiet hours for texts (from hour-to hour, local time); `SMS_QUIET=off` turns them off |
| `TWILIO_WEBHOOK_URL` | `PUBLIC_BASE_URL/webhooks/twilio` | Only if Twilio calls a different address than the public one |
| `LOB_API_KEY` | *(none: print and mail by hand)* | Physical mail through Lob; a `test_` key mails nothing |
| `JOBS` | `on` | Scheduled jobs every 5 minutes; `off` disables them |
| `BACKUPS` | `on` | Nightly checked database backup; `off` turns it off |
| `BACKUP_DIR` | data folder `/backups` | Where database backups are kept |
| `WO_VIDEO_MAX_MB` | `100` | Largest work order video, 5 to 500 MB (the server proxy takes up to 200 MB per upload) |

## Layout

```
server.js              app + routes (public, sign-in, account, API, admin)
routes/workspace.js    /app management dashboard (pages generated from lib/resources.js)
routes/api-v1.js       /api/v1 REST API
lib/resources.js       platform data model: fields, validation and the role/ownership policy
lib/audit.js           audit-log triggers and hash-chain verification
lib/mls/               MLS providers, field mapping, sync engine, alerts, analytics
config/mls-boards/     per-board field mapping and display/photo/retention rules
routes/mls*.js         public MLS pages, workspace MLS pages, MLS API
scripts/mls-sync.js    npm run mls:sync
public/js/roi.js       ROI math, shared by the browser, the server and the tests
routes/manage.js       listing/inquiry management, shared by /dashboard (own data) and /admin (all data)
db.js                  every query; private data always takes an owner argument
lib/auth.js            sessions, cookies, login guards, cross-site request protection
lib/google.js          Google OAuth 2.0 / OpenID Connect + ID-token verification
lib/migrate.js         migration runner (with automatic backup)
migrations/            database migrations
views/                 page templates
public/                CSS (themes, animated gradient border), JS, images
tests/                 node:test suites
deploy/                Oracle server setup + deploy scripts
```

## Theme

`public/css/theme.css` loads after `style.css` and retunes the design tokens: glass header and
panels, gradient buttons with a soft glow (`btn-glow` adds a moving sheen), glowing focus rings and
card hovers, an aurora hero (`aurora`, `aurora-grid`, `grad-text`) and the sign-in layout
(`auth-shell`, `auth-card`, `auth-aside`). Light and dark modes keep AA text contrast. For comfort and speed nothing animates
endlessly, there is no backdrop blur or fixed background (they repaint on every scroll frame on
phones), glows stay soft, hover effects apply only to mouse users, decorative layers never
receive taps, and pages, CSS and JS are sent compressed; animation also
stops under `prefers-reduced-motion`, and `forced-colors` falls back to plain text. Bump the
`?v=` query in `views/partials/head.ejs` when the CSS changes (static files cache for a day).

## Animated gradient border

Add `class="gradient-border"` to any element with a background. It is CSS only (a masked
`::before` ring whose gradient moves one full tile every 3.5 s), adds no size so the layout
never shifts, has light and dark colors (`--gb-1..3`), and stops under
`prefers-reduced-motion`. It is used on the **Sign in** buttons and the **dashboard header panel**.
