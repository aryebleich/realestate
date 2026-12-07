# Operations suite

Property-management features in the workspace (`/app`). Every page respects the same roles as
the rest of the workspace: admins see everything, property managers see the properties they
manage, owners see their properties' figures, residents see their own lease, and vendors see
their own jobs. The **Workspaces** links at the top of the side menu open each area.

AI features are optional. Without `ANTHROPIC_API_KEY` every feature still works through a rule
or a template, except reading invoices, abstracting leases and tagging photos, which are AI-only
and stay hidden. AI never makes a decision: it drafts, suggests or flags, and a person accepts.
Prompts and replies are never written to the logs; only the feature name, status, token counts
and timing are recorded (shown on **API & integrations**). Requests opt in to the API's
server-side fallback, so a request the model declines can be retried on a fallback model;
a refusal that still comes back is shown as "the AI declined" and the non-AI path is used.

## Accounting (`/app/accounting`)

- **Double-entry ledger.** Every charge, payment, bill and distribution posts a balanced journal
  entry. Entries are append-only (the database refuses edits); corrections are reversals.
- **Rent and late fees.** A daily job posts each month's rent 5 days before the 1st (prorated for
  partial months) and late fees after each property's grace period. Late fees are capped by the
  jurisdiction rules you enter under **Settings → Local rules**.
- **Receivables.** Payments are applied to the oldest open charges. The aging report shows
  current, 1–30, 31–60, 61–90 and 90+ days.
- **Payables.** Bills move draft → pending approval → approved → paid. The starting workflow rule
  sends bills of $1,000 or more to an admin; the person who submits cannot approve. Vendors can
  submit invoices from their portal; AI can read a PDF or photo of an invoice into a *draft* bill.
- **Banking.** Import a bank CSV; deposits and withdrawals are matched to payments and paid bills
  (same amount within 5 days, one candidate only). Reconcile against a statement balance.
- **Statements.** Income statement, trial balance, budget vs actual, owner statements (cash basis,
  management fee, reserve, owner share) with CSV export, owner distributions, and 1099-NEC
  candidates. The 1099 threshold is $600 for payments through 2025 and $2,000 from 2026;
  confirm with your tax adviser.

## Leasing (`/app/leasing`)

- **Applications.** Each property has a public form at `/apply/<property id>`. Applicants must
  consent to screening; they get a private status link. Applications link to guest cards.
- **Screening criteria.** Write the criteria per property (income multiple, credit score,
  eviction lookback). The review page shows a checklist against them; it never decides.
  No screening provider is connected: order reports from a consumer reporting agency and enter
  the results. Criminal history is not screened (see the HUD guidance noted on the criteria page).
- **Decisions.** A person approves or denies. Denials need a reason and send an adverse action
  notice with the applicant's FCRA rights.
- **Lease and e-signature.** Approval creates the resident, a draft lease from the template,
  the deposit charge and personal signing links. Signers consent to sign electronically and type
  their name; the time, IP address, browser and a SHA-256 fingerprint of the exact text are kept.
  The lease turns active when everyone has signed. **Have a lawyer review the lease template and
  the adverse action wording for your state before using them.**

## Maintenance (`/app/maintenance`)

Triage suggestions (category, priority, vendor) for new requests, with the reasons; vendor bid
comparison (price 60%, speed 25%, track record 15%, with insurance and W-9 flags); inspections
with checklists that open work orders for poor or damaged items; a make-ready board for turns;
preventive maintenance schedules that create work orders when due; equipment risk scores from
age, service history and repairs; and repeat-repair and billing-anomaly flags.

## Marketing (`/app/marketing`)

Listing descriptions (AI or template), a fair-housing phrase check (screening only; a person
reviews), rent suggestions from your own recent leases and MLS rentals (a starting point; check
local rent rules), syndication feeds for listing partners (`/feeds/ils/<token>.xml`, one per
partner, revocable), and a chat box on listing pages that answers from the listing's facts and
turns contact details into a guest card.

## Reports and insights

- **KPI dashboard** (`/app/dashboard`): occupancy, collections, delinquency, work orders, leads,
  payables and 12-month charts with table views.
- **Report writer** (`/app/reports`): choose a dataset, columns, filters, grouping and totals, or
  ask in plain words. Results never include properties you cannot see. Save reports and have
  them emailed daily, weekly or monthly; CSV export is safe to open in spreadsheets.
- **Insights** (`/app/insights`): a daily scan for data problems, billing anomalies, compliance
  (deposit and rent-increase caps, expired insurance, rules due for review), delinquency risk and
  renewal risk, each with its reasons. Scores prompt a person to reach out; they never change
  charges or decisions.

## Communication and portals

Messages between staff, residents, owners and vendors (residents can only write to the people
who manage their home); notifications; announcements to a property's residents; message drafts
from templates or AI. The **portal** (`/app/portal`) shows residents their balance, ledger,
online payment (when Stripe is set up), insurance and requests; owners their properties and
statements; vendors their jobs, bids and invoices.

## Integrations (`/app/integrations`)

- **API tokens** for the REST API (`/api/v1`) and the MCP server. A token acts as its user with
  that user's access; read tokens cannot change anything. Tokens are shown once and stored as hashes.
- **MCP server:** `POST /mcp` with `Authorization: Bearer rt_…` (JSON-RPC over HTTP, stateless).
  Tools: `list_resource_types`, `list_records`, `get_record`, `kpis`, `ask_report`,
  `lease_ledger`, and `create_work_order` for write tokens.
- **Webhooks** (admins): JSON events to public HTTPS URLs, signed with
  `x-webhook-signature: sha256=HMAC_SHA256(secret, "<x-webhook-timestamp>.<body>")`, retried with backoff.
- **Stripe Checkout** for rent: set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, and send
  `checkout.session.*` events to `/webhooks/stripe`. Payments post only after the signed webhook.
- **Email:** set `SMTP_URL`; until then mail waits in the outbox.
- **Scheduled jobs** run every 5 minutes (`JOBS=off` disables them); daily jobs run once a day.

## Not built

Call center, utility metering and billing, outside market-data sources, a live tenant-screening
integration, and SMS. Listing partners (ILS) usually need an agreement before they accept a feed.
