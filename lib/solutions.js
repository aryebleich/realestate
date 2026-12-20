'use strict';
// The ten problems landlords most often name, and what the platform does about
// each one. Shown on the public /solutions page and teased on the homepage.
// Every "fix" names a feature that exists in the platform; `where` is the menu
// path inside the workspace and `href` opens it (sign-in required).
// Wording stays plain and makes no promises about results or the law.

const PAINS = [
  {
    key: 'late-rent', icon: 'dollar', title: 'Chasing late rent',
    pain: 'Rent arrives late or not at all, and every month starts with texts, calls and awkward conversations.',
    fixes: [
      'Reminders go out 3 days before rent is due, and once when it is late',
      'Tenants pay online by card or bank transfer, or turn on autopay',
      'Late fees post automatically after the grace period you set',
      'Tenants can ask for a payment plan in their portal; plans track themselves',
      'Collection letters and agency referrals when it goes further (letters need attorney review)',
    ],
    where: 'Money → Collections', href: '/app/collections',
  },
  {
    key: 'vacancy', icon: 'building', title: 'Empty units bleeding money',
    pain: 'Every day a unit sits empty is rent you never get back, and turnovers drag on while nobody owns the to-do list.',
    fixes: [
      'The dashboard shows what empty units cost: rent lost so far and per day',
      'A make-ready board with a checklist per unit, vendors and due dates',
      'Listings go to the public site and a listing feed, with rent suggestions from comparables',
      'Leads become guest cards, then online applications, in one pipeline',
    ],
    where: 'Repairs & upkeep → Repairs overview', href: '/app/maintenance#board',
  },
  {
    key: 'screening', icon: 'shield', title: 'Placing the wrong tenant',
    pain: 'One bad placement can mean months of unpaid rent, damage and a court case, and inconsistent screening is a fair-housing risk.',
    fixes: [
      'Written screening criteria per property, applied the same way to every applicant',
      'Income rule checked on every application',
      'Screening requests through your screening agency; the applicant gives sensitive details only to the agency',
      'Adverse action notices generated with the agency named',
    ],
    where: 'Finding tenants → Applications', href: '/app/applications',
  },
  {
    key: 'repairs', icon: 'wrench', title: 'Repair requests at all hours',
    pain: 'Calls about leaks at 2 a.m., vague descriptions, vendors who never show, and the same toilet fixed three times.',
    fixes: [
      'Tenants report problems in the portal with photos and video',
      'Requests are sorted by urgency, with emergencies at the top',
      'Vendor bids side by side, and vendors update jobs in their own portal',
      'Preventive maintenance schedules and a list of repairs that keep coming back',
    ],
    where: 'Repairs & upkeep', href: '/app/maintenance',
  },
  {
    key: 'deposits', icon: 'file', title: 'Security deposit disputes',
    pain: 'At move-out it is your word against the tenant’s about the stain on the carpet, and a sloppy deduction can cost you more than the repair.',
    fixes: [
      'Move-in and move-out inspections, room by room, signed by the tenant in their portal',
      'The move-out checklist shows the move-in condition beside each item',
      'An itemized deposit statement: deductions, deposit applied, refund recorded',
      'Every step is in the books; deduction rules and deadlines are flagged for attorney review',
    ],
    where: 'Tenants → Deposit returns', href: '/app/deposit_statements',
  },
  {
    key: 'turnover', icon: 'users', title: 'Good tenants leaving',
    pain: 'Turnover costs far more than a modest renewal, but renewals get forgotten until the tenant has already signed somewhere else.',
    fixes: [
      'Leases ending soon are on the dashboard and the calendar',
      'Renewal offers with new dates and rent, sent in one click',
      'Tenants accept or decline in their portal; the new lease goes out for e-signature',
    ],
    where: 'Finding tenants → Lease renewals', href: '/app/lease_renewals',
  },
  {
    key: 'books', icon: 'chart', title: 'Bookkeeping and tax season',
    pain: 'Receipts in a shoebox, bank statements in another place, and a scramble every spring to work out what each property earned.',
    fixes: [
      'Double-entry books: every rent charge, payment and bill posts itself',
      'Bank feeds and reconciliation',
      'Owner statements and cash flow per property and per LLC',
      '1099 preparation for vendors (tax items need a tax adviser’s review)',
    ],
    where: 'Money', href: '/app/accounting',
  },
  {
    key: 'costs', icon: 'alert', title: 'Surprise bills',
    pain: 'The property tax installment, the insurance renewal and the loan rate reset always seem to arrive at the same time.',
    fixes: [
      'Property tax records with installments and appeal deadlines',
      'Insurance policies with renewal dates, and loans with maturity and rate-reset dates',
      'All of it on one calendar you can add to your phone',
    ],
    where: 'Home → Calendar', href: '/app/calendar',
  },
  {
    key: 'deadlines', icon: 'calendar', title: 'Missed deadlines and paperwork',
    pain: 'Lease options, notice dates, tenant insurance and vendor certificates expire quietly until something goes wrong.',
    fixes: [
      'Critical lease dates with reminders',
      'Insurance certificates for tenants and vendors, with expiry alerts',
      'A change history for every record: who changed what, and when',
      'Legal wording that depends on state or city law is marked for attorney review, never guessed',
    ],
    where: 'Rules & insurance', href: '/app/insurance',
  },
  {
    key: 'profit', icon: 'gauge', title: 'Not knowing which property makes money',
    pain: 'Rent comes in and money goes out, but it is hard to say which building is carrying the others.',
    fixes: [
      'A portfolio dashboard with occupancy, collections and past-due by property',
      'Budget against actual, and income statements per property',
      'An ROI calculator for the next purchase',
    ],
    where: 'Reports', href: '/app/dashboard',
  },
];

module.exports = { PAINS };
