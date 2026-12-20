'use strict';
// Resource definitions for the operations modules (accounting, leasing,
// maintenance, marketing, communication, compliance, workflows). Merged into
// RESOURCES by lib/resources.js, so each one gets the same scoped list, detail,
// create and edit pages in /app and endpoints in /api/v1.

module.exports = function opsResources(h) {
  const { f, db, any, TRUE, FALSE, byProperty, manages, managerOrAdmin, MY_LEASES, MY_VENDORS, MY_UNITS } = h;
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const leaseProperty = (id) => one('SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ?', id)?.property_id;
  const woProperty = (id) => one('SELECT property_id FROM work_orders WHERE id = ?', id)?.property_id;
  const MONTH = { pattern: /^\d{4}-(0[1-9]|1[0-2])$/, patternMessage: 'use YYYY-MM' };
  const DATETIME = { pattern: /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/, patternMessage: 'use YYYY-MM-DD HH:MM' };
  const accounting = () => require('./accounting');
  const chart = () => require('./chart');
  const workflows = () => require('./workflows');
  const staffOnly = (ax) => ax.isAdmin || ax.roles.has('property_manager');
  const leaseScope = (ax, col) => any(byProperty(ax, `(SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ${col})`),
    ax.roles.has('resident') && { sql: `${col} IN (${MY_LEASES})`, params: [ax.userId] });

  const E = {
    charge_kind: ['rent', 'late_fee', 'deposit', 'utility', 'fee', 'other'],
    charge_status: ['open', 'paid', 'void'],
    bill_status: ['draft', 'pending_approval', 'approved', 'paid', 'void'],
    account_type: ['asset', 'liability', 'equity', 'income', 'expense'],
    project_status: ['planned', 'active', 'done', 'cancelled'],
    prospect_source: ['website', 'ils', 'chat', 'phone', 'walk_in', 'referral', 'social', 'other'],
    prospect_stage: ['new', 'contacted', 'tour_scheduled', 'toured', 'applied', 'approved', 'leased', 'lost'],
    app_status: ['submitted', 'screening', 'review', 'approved', 'denied', 'withdrawn', 'converted'],
    renewal_status: ['draft', 'offered', 'accepted', 'declined', 'withdrawn', 'expired'],
    deposit_status: ['draft', 'final', 'refunded', 'void'],
    move_out_status: ['received', 'acknowledged', 'withdrawn'],
    move_out_reason: ['buying', 'relocating', 'more_space', 'less_space', 'cost', 'condition', 'other'],
    my_event_remind: ['none', 'on_the_day', '1_day_before', '2_days_before', '1_week_before'],
    loan_kind: ['fixed', 'adjustable', 'interest_only', 'balloon', 'line_of_credit', 'seller', 'other'],
    loan_status: ['active', 'paid_off', 'refinanced'],
    tax_paid_by: ['owner', 'escrow', 'tenant'],
    policy_kind: ['property', 'liability', 'umbrella', 'flood', 'earthquake', 'wind', 'builders_risk', 'other'],
    policy_paid_by: ['owner', 'escrow'],
    policy_status: ['active', 'expired', 'cancelled'],
    asset_kind: ['hvac', 'water_heater', 'boiler', 'elevator', 'roof', 'appliance', 'plumbing', 'electrical', 'fire_safety', 'other'],
    inspection_kind: ['move_in', 'move_out', 'routine', 'annual', 'safety'],
    inspection_status: ['scheduled', 'in_progress', 'completed', 'cancelled'],
    turn_status: ['todo', 'doing', 'done'],
    bid_status: ['submitted', 'accepted', 'rejected'],
    rule_topic: ['rent_increase', 'notice', 'deposit', 'late_fee', 'screening', 'other'],
    task_status: ['open', 'done', 'cancelled'],
    wf_action: ['require_approval', 'notify', 'create_task'],
    wf_event: ['bill.submitted', 'work_order.created', 'application.submitted', 'payment.received', 'lease.signed', 'prospect.created', 'charge.overdue'],
  };

  return {
    E,
    defs: {
      gl_accounts: {
        label: 'Chart of accounts', singular: 'Account', title: (r) => `${r.code} ${r.name}`,
        fields: [
          f('code', 'string', { required: true, max: 10, pattern: /^\d{3,6}$/, patternMessage: 'use 3 to 6 digits' }),
          f('name', 'string', { required: true, max: 120 }),
          f('type', 'enum', { values: E.account_type, required: true, immutable: true }),
          f('parent_id', 'ref', { ref: 'gl_accounts', label: 'parent account' }),
          f('description', 'string', { max: 300 }),
          f('is_maintenance', 'bool', { default: 0, label: 'maintenance expense' }),
          f('active', 'bool', { default: 1 }),
        ],
        list: ['code', 'name', 'type', 'parent_id', 'active'],
        search: ['code', 'name', 'description'],
        audited: true,
        read: (ax) => (staffOnly(ax) || ax.roles.has('owner') ? TRUE : FALSE),
        // Shared by every property: admins, or accounting editors with all properties (lib/chart.js).
        canCreate: (ax) => chart().canManage(ax),
        canUpdate: (ax) => chart().canManage(ax),
        canDelete: (ax, row) => chart().canManage(ax) && !chart().deleteBlocker(row),
        rules: (d, ax, row) => chart().rules(d, row),
      },

      charges: {
        label: 'Charges', singular: 'Charge', title: (r) => `${accounting().chargeLabel(r.kind)} #${r.id}`, audited: true,
        fields: [
          f('lease_id', 'ref', { ref: 'leases', required: true, immutable: true }),
          f('kind', 'enum', { values: E.charge_kind, required: true, immutable: true }),
          f('amount_cents', 'money', { required: true, min: 1, immutable: true, label: 'amount' }),
          f('due_date', 'date', { required: true, immutable: true, label: 'due date' }),
          f('description', 'string', { max: 300, immutable: true }),
          f('period', 'string', { ...MONTH, readonly: true }),
          f('status', 'enum', { values: E.charge_status, readonly: true }),
        ],
        list: ['lease_id', 'kind', 'amount_cents', 'due_date', 'status'],
        search: ['description'],
        propertyOf: (r) => leaseProperty(r.lease_id),
        read: (ax, a) => leaseScope(ax, `${a}.lease_id`),
        // Posted through the ledger; corrections are voids.
        customCreate: (ax, data) => accounting().createCharge(data, ax.userId),
        canUpdate: () => false,
        canDelete: () => false,
      },

      bills: {
        label: 'Bills (payables)', singular: 'Bill', title: (r) => `Bill #${r.id}${r.invoice_number ? ` · ${r.invoice_number}` : ''}`, audited: true,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('vendor_id', 'ref', { ref: 'vendors', label: 'vendor' }),
          f('work_order_id', 'ref', { ref: 'work_orders', sameProperty: true, label: 'work order' }),
          f('project_id', 'ref', { ref: 'projects', sameProperty: true, label: 'project' }),
          f('account_id', 'ref', { ref: 'gl_accounts', required: true, label: 'expense account' }),
          f('invoice_number', 'string', { max: 60, label: 'invoice #' }),
          f('bill_date', 'date', { required: true, label: 'bill date' }),
          f('due_date', 'date', { label: 'due date' }),
          f('amount_cents', 'money', { required: true, min: 1, label: 'amount' }),
          f('description', 'string', { max: 500 }),
          f('status', 'enum', { values: E.bill_status, readonly: true }),
          f('source', 'enum', { values: ['manual', 'vendor_portal', 'ai_extract', 'recurring'], readonly: true }),
          f('paid_on', 'date', { readonly: true, label: 'paid on' }),
        ],
        list: ['property_id', 'vendor_id', 'amount_cents', 'bill_date', 'due_date', 'status'],
        search: ['invoice_number', 'description'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => any(byProperty(ax, `${a}.property_id`),
          ax.roles.has('vendor') && { sql: `${a}.vendor_id IN (${MY_VENDORS})`, params: [ax.userId] }),
        // Vendors submit invoices for their own jobs through the vendor portal.
        canCreate: (ax, data) => manages(ax, data.property_id) || vendorOwnsJob(ax, data),
        writableFor: (ax, row) => (!row && !staffOnly(ax) ? ['property_id', 'work_order_id', 'invoice_number', 'bill_date', 'amount_cents', 'description'] : null),
        beforeWrite: (data, row, ax) => {
          if (!row && ax && !staffOnly(ax)) {
            data.source = 'vendor_portal';
            const v = one(`SELECT id FROM vendors WHERE id IN (${MY_VENDORS})`, ax.userId);
            data.vendor_id = v?.id ?? null;
            data.account_id = one("SELECT id FROM gl_accounts WHERE system_key = 'repairs'").id;
          }
        },
        canUpdate: (ax, row) => row.status === 'draft' && manages(ax, row.property_id),
        canDelete: (ax, row) => row.status === 'draft' && manages(ax, row.property_id),
        rules: (d) => (d.due_date && d.bill_date && d.due_date < d.bill_date ? ['due date: must be on or after the bill date.'] : []),
      },

      projects: {
        label: 'Projects', singular: 'Project', title: (r) => r.name,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('name', 'string', { required: true, max: 160 }),
          f('description', 'text'),
          f('budget_cents', 'money', { label: 'budget' }),
          f('status', 'enum', { values: E.project_status, default: 'planned' }),
          f('start_on', 'date', { label: 'start' }),
          f('end_on', 'date', { label: 'end' }),
        ],
        list: ['name', 'property_id', 'status', 'budget_cents', 'start_on', 'end_on'],
        search: ['name', 'description'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
        children: [['bills', 'project_id']],
      },

      bank_accounts: {
        label: 'Bank accounts', singular: 'Bank account', title: (r) => `${r.name}${r.last4 ? ` ····${r.last4}` : ''}`,
        fields: [
          f('name', 'string', { required: true, max: 120 }),
          f('institution', 'string', { max: 120 }),
          f('last4', 'string', { max: 4, pattern: /^\d{4}$/, patternMessage: 'only the last 4 digits', label: 'account (last 4)' }),
          f('property_id', 'ref', { ref: 'properties', label: 'property (blank = all)' }),
          f('gl_account_id', 'ref', { ref: 'gl_accounts', required: true, label: 'ledger account' }),
        ],
        list: ['name', 'institution', 'last4', 'property_id'],
        search: ['name', 'institution'],
        read: (ax, a) => (ax.isAdmin ? TRUE : any(ax.roles.has('property_manager') && { sql: `${a}.property_id IN (SELECT property_id FROM property_staff WHERE user_id = ?)`, params: [ax.userId] })),
        canCreate: (ax, d) => (d.property_id ? manages(ax, d.property_id) : ax.isAdmin),
        canUpdate: (ax, r) => (r.property_id ? manages(ax, r.property_id) : ax.isAdmin),
        canDelete: (ax) => ax.isAdmin,
      },

      budgets: {
        label: 'Budgets', singular: 'Budget line', title: (r) => `Budget ${r.period}`, audited: true,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('account_id', 'ref', { ref: 'gl_accounts', required: true, label: 'account' }),
          f('period', 'string', { ...MONTH, required: true, label: 'month (YYYY-MM)' }),
          f('amount_cents', 'money', { required: true, label: 'amount' }),
        ],
        list: ['property_id', 'account_id', 'period', 'amount_cents'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
      },

      insurance_policies: {
        label: 'Renters insurance', singular: 'Insurance policy', title: (r) => `${r.carrier} ${r.policy_number}`.trim(),
        fields: [
          f('lease_id', 'ref', { ref: 'leases', required: true, immutable: true }),
          f('carrier', 'string', { required: true, max: 120 }),
          f('policy_number', 'string', { max: 60, label: 'policy #' }),
          f('liability_cents', 'money', { label: 'liability coverage' }),
          f('starts_on', 'date', { label: 'starts' }),
          f('expires_on', 'date', { required: true, label: 'expires' }),
          f('verified', 'bool', { default: 0, label: 'verified by staff' }),
        ],
        list: ['lease_id', 'carrier', 'expires_on', 'verified'],
        search: ['carrier', 'policy_number'],
        propertyOf: (r) => leaseProperty(r.lease_id),
        read: (ax, a) => leaseScope(ax, `${a}.lease_id`),
        // Residents upload proof of their own policy; staff verify it.
        canCreate: (ax, d) => manages(ax, leaseProperty(d.lease_id)) || residentOnLease(ax, d.lease_id),
        canUpdate: (ax, r) => manages(ax, leaseProperty(r.lease_id)) || (residentOnLease(ax, r.lease_id) && !r.verified),
        writableFor: (ax, row) => (staffOnly(ax) ? null : row ? ['carrier', 'policy_number', 'liability_cents', 'starts_on', 'expires_on'] : ['lease_id', 'carrier', 'policy_number', 'liability_cents', 'starts_on', 'expires_on']),
      },

      prospects: {
        label: 'Prospects (guest cards)', singular: 'Prospect', title: (r) => `${r.first_name} ${r.last_name}`.trim(),
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('unit_id', 'ref', { ref: 'units', sameProperty: true, label: 'unit of interest' }),
          f('first_name', 'string', { required: true, max: 80, label: 'first name' }),
          f('last_name', 'string', { max: 80, label: 'last name' }),
          f('email', 'email', { max: 200 }),
          f('phone', 'string', { max: 40 }),
          f('source', 'enum', { values: E.prospect_source, default: 'website' }),
          f('stage', 'enum', { values: E.prospect_stage, default: 'new' }),
          f('desired_move_in', 'date', { label: 'desired move-in' }),
          f('budget_cents', 'money', { label: 'budget / month' }),
          f('bedrooms', 'int', { max: 20 }),
          f('tour_at', 'string', { ...DATETIME, label: 'tour (YYYY-MM-DD HH:MM)' }),
          f('lost_reason', 'string', { max: 200, label: 'lost reason' }),
          f('notes', 'text'),
        ],
        list: ['first_name', 'last_name', 'property_id', 'source', 'stage', 'created_at'],
        search: ['first_name', 'last_name', 'email', 'phone'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`, { owners: false }),
        beforeWrite: (data, row) => {
          if (data.stage && (!row || row.stage !== data.stage)) data.last_activity_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
          if (data.stage === 'lost' && row && !data.lost_reason && !row.lost_reason) data.lost_reason = 'not given';
        },
        afterCreate: (ax, id) => workflows().fire('prospect.created', { entityType: 'prospect', entity: one('SELECT * FROM prospects WHERE id = ?', id), propertyId: one('SELECT property_id FROM prospects WHERE id = ?', id).property_id, ax }),
        afterUpdate: (ax, row, before) => {
          if (row.stage !== before.stage) db.prepare("INSERT INTO prospect_activities (prospect_id, kind, body, user_id) VALUES (?, 'stage', ?, ?)").run(row.id, `${before.stage} → ${row.stage}`, ax.userId);
        },
      },

      applications: {
        label: 'Applications', singular: 'Application', title: (r) => `Application #${r.id} · ${r.first_name} ${r.last_name}`, audited: true,
        fields: [
          f('property_id', 'ref', { ref: 'properties', readonly: true }),
          f('unit_id', 'ref', { ref: 'units', sameProperty: true, label: 'unit' }),
          f('status', 'enum', { values: E.app_status, readonly: true }),
          f('first_name', 'string', { readonly: true, label: 'first name' }),
          f('last_name', 'string', { readonly: true, label: 'last name' }),
          f('email', 'email', { readonly: true }),
          f('phone', 'string', { readonly: true }),
          f('employer', 'string', { readonly: true }),
          f('monthly_income_cents', 'money', { readonly: true, label: 'monthly income' }),
          f('requested_move_in', 'date', { readonly: true, label: 'requested move-in' }),
          f('occupants', 'int', { readonly: true }),
          f('pets', 'string', { readonly: true }),
          f('screening_status', 'enum', { values: ['not_started', 'requested', 'completed', 'manual'], readonly: true, label: 'screening' }),
          f('decision_reason', 'string', { readonly: true, label: 'decision reason' }),
        ],
        list: ['first_name', 'last_name', 'property_id', 'unit_id', 'status', 'created_at'],
        search: ['first_name', 'last_name', 'email'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`, { owners: false }),
        canCreate: () => false, // applicants apply on the public form (/apply)
        canDelete: () => false,
      },

      announcements: {
        label: 'Announcements', singular: 'Announcement', title: (r) => r.title,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('title', 'string', { required: true, max: 160 }),
          f('body', 'text', { required: true }),
        ],
        list: ['title', 'property_id', 'created_at'],
        search: ['title', 'body'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => any(byProperty(ax, `${a}.property_id`),
          ax.roles.has('resident') && { sql: `${a}.property_id IN (SELECT property_id FROM units WHERE id IN (${MY_UNITS}))`, params: [ax.userId] }),
        afterCreate: (ax, id) => require('./notify').announce(id),
      },

      assets: {
        label: 'Assets & equipment', singular: 'Asset', title: (r) => r.name,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('unit_id', 'ref', { ref: 'units', sameProperty: true }),
          f('kind', 'enum', { values: E.asset_kind, default: 'other', label: 'type' }),
          f('name', 'string', { required: true, max: 120 }),
          f('make', 'string', { max: 80 }),
          f('model', 'string', { max: 80 }),
          f('serial', 'string', { max: 80 }),
          f('installed_on', 'date', { label: 'installed' }),
          f('expected_life_years', 'decimal', { max: 100, label: 'expected life (years)' }),
          f('last_service_on', 'date', { label: 'last serviced' }),
          f('replacement_cost_cents', 'money', { label: 'replacement cost' }),
          f('notes', 'text'),
        ],
        list: ['name', 'kind', 'property_id', 'unit_id', 'installed_on', 'last_service_on'],
        search: ['name', 'make', 'model', 'serial'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
      },

      // Loans on a property (lib/loans). Owner's financials: hidden from staff whose role does not include them.
      loans: {
        label: 'Loans', singular: 'Loan', title: (r) => `${r.lender} loan`,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('lender', 'string', { required: true, max: 120 }),
          f('loan_number', 'string', { max: 40, label: 'loan number' }),
          f('kind', 'enum', { values: E.loan_kind, default: 'fixed', label: 'type' }),
          f('lien_position', 'int', { min: 1, max: 9, default: 1, label: 'lien position (1 = first mortgage)' }),
          f('status', 'enum', { values: E.loan_status, default: 'active' }),
          f('original_amount_cents', 'money', { label: 'original amount', section: 'Amounts' }),
          f('balance_cents', 'money', { label: 'current balance', section: 'Amounts' }),
          f('balance_as_of', 'date', { label: 'balance as of', section: 'Amounts' }),
          f('rate_pct', 'decimal', { max: 100, label: 'interest rate (%)', section: 'Amounts' }),
          f('payment_cents', 'money', { label: 'monthly payment (principal and interest)', section: 'Amounts' }),
          f('escrow_cents', 'money', { label: 'monthly escrow (tax and insurance)', section: 'Amounts' }),
          f('start_on', 'date', { label: 'loan start', section: 'Dates' }),
          f('maturity_on', 'date', { label: 'maturity date', section: 'Dates' }),
          f('rate_resets_on', 'date', { label: 'next rate reset', section: 'Dates' }),
          f('notes', 'text', { max: 2000 }),
        ],
        list: ['lender', 'property_id', 'kind', 'balance_cents', 'rate_pct', 'maturity_on', 'status'],
        search: ['lender', 'loan_number'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
        rules: (d) => (d.start_on && d.maturity_on && d.maturity_on < d.start_on ? ['maturity date: must be after the loan start.'] : []),
        afterCreate: (ax, id) => require('./loans').mirror(db.prepare('SELECT property_id FROM loans WHERE id = ?').get(id).property_id),
        afterUpdate: (ax, row) => require('./loans').mirror(row.property_id),
        afterDelete: (ax, row) => require('./loans').mirror(row.property_id),
      },

      // Property tax by year (lib/property-costs). Owner's financials.
      property_taxes: {
        label: 'Property tax', singular: 'Tax year', title: (r) => `${r.tax_year} property tax${r.parcel_number ? ` · parcel ${r.parcel_number}` : ''}`,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('tax_year', 'int', { required: true, min: 1900, max: 2200, label: 'tax year' }),
          f('parcel_number', 'string', { max: 60, label: 'parcel number' }),
          f('assessed_value_cents', 'money', { label: 'assessed value' }),
          f('bill_cents', 'money', { label: 'tax bill for the year' }),
          f('paid_by', 'enum', { values: E.tax_paid_by, default: 'owner', label: 'paid by' }),
          f('first_amount_cents', 'money', { label: 'amount', section: 'First installment' }),
          f('first_due_on', 'date', { label: 'due', section: 'First installment' }),
          f('first_paid_on', 'date', { label: 'paid on', section: 'First installment' }),
          f('second_amount_cents', 'money', { label: 'amount', section: 'Second installment' }),
          f('second_due_on', 'date', { label: 'due', section: 'Second installment' }),
          f('second_paid_on', 'date', { label: 'paid on', section: 'Second installment' }),
          f('appeal_deadline_on', 'date', { label: 'last day to appeal the assessment', section: 'Appeal' }),
          f('notes', 'text', { max: 2000 }),
        ],
        list: ['tax_year', 'property_id', 'parcel_number', 'assessed_value_cents', 'bill_cents', 'first_due_on', 'second_due_on'],
        search: ['parcel_number'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
        rules: (d) => {
          const e = [];
          if (d.bill_cents !== null && d.bill_cents !== undefined && (d.first_amount_cents || 0) + (d.second_amount_cents || 0) > d.bill_cents) e.push('installments: together they are more than the bill.');
          for (const k of ['first', 'second']) if (d[`${k}_paid_on`] && !d[`${k}_due_on`] && !d[`${k}_amount_cents`]) e.push(`${k} installment: add its amount or due date before marking it paid.`);
          return e;
        },
        afterCreate: (ax, id) => require('./property-costs').mirrorTax(db.prepare('SELECT property_id FROM property_taxes WHERE id = ?').get(id).property_id),
        afterUpdate: (ax, row) => require('./property-costs').mirrorTax(row.property_id),
        afterDelete: (ax, row) => require('./property-costs').mirrorTax(row.property_id),
      },

      // The owner's insurance on the property (renters insurance is insurance_policies). Owner's financials.
      property_policies: {
        label: 'Insurance policies', singular: 'Insurance policy', title: (r) => `${r.carrier}${r.policy_number ? ` · ${r.policy_number}` : ''}`,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('carrier', 'string', { required: true, max: 120, label: 'insurance company' }),
          f('policy_number', 'string', { max: 80, label: 'policy number' }),
          f('kind', 'enum', { values: E.policy_kind, default: 'property', label: 'type' }),
          f('status', 'enum', { values: E.policy_status, default: 'active' }),
          f('coverage_cents', 'money', { label: 'building coverage', section: 'Coverage' }),
          f('liability_cents', 'money', { label: 'liability limit', section: 'Coverage' }),
          f('deductible_cents', 'money', { label: 'deductible', section: 'Coverage' }),
          f('premium_cents', 'money', { label: 'premium (per year)', section: 'Coverage' }),
          f('paid_by', 'enum', { values: E.policy_paid_by, default: 'owner', label: 'paid by', section: 'Coverage' }),
          f('starts_on', 'date', { label: 'policy start', section: 'Dates' }),
          f('renews_on', 'date', { label: 'renews on', section: 'Dates' }),
          f('agent_name', 'string', { max: 120, label: 'agent', section: 'Agent' }),
          f('agent_email', 'email', { max: 200, label: 'agent email', section: 'Agent' }),
          f('agent_phone', 'string', { max: 40, label: 'agent phone', section: 'Agent' }),
          f('notes', 'text', { max: 2000 }),
        ],
        list: ['carrier', 'property_id', 'kind', 'premium_cents', 'renews_on', 'status'],
        search: ['carrier', 'policy_number', 'agent_name'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
        rules: (d) => (d.starts_on && d.renews_on && d.renews_on <= d.starts_on ? ['renews on: must be after the policy start.'] : []),
        afterCreate: (ax, id) => require('./property-costs').mirrorInsurance(db.prepare('SELECT property_id FROM property_policies WHERE id = ?').get(id).property_id),
        afterUpdate: (ax, row) => require('./property-costs').mirrorInsurance(row.property_id),
        afterDelete: (ax, row) => require('./property-costs').mirrorInsurance(row.property_id),
      },

      pm_schedules: {
        label: 'Preventive maintenance', singular: 'PM schedule', title: (r) => r.title,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('unit_id', 'ref', { ref: 'units', sameProperty: true }),
          f('asset_id', 'ref', { ref: 'assets', sameProperty: true, label: 'asset' }),
          f('vendor_id', 'ref', { ref: 'vendors', label: 'vendor' }),
          f('title', 'string', { required: true, max: 160 }),
          f('description', 'text'),
          f('category', 'enum', { values: h.ENUMS.trade, default: 'general' }),
          f('interval_days', 'int', { required: true, min: 1, max: 3650, label: 'every (days)' }),
          f('next_due_on', 'date', { required: true, label: 'next due' }),
          f('lead_days', 'int', { min: 0, max: 90, default: 7, label: 'create work order (days before)' }),
          f('active', 'bool', { default: 1 }),
        ],
        list: ['title', 'property_id', 'interval_days', 'next_due_on', 'active'],
        search: ['title'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
      },

      inspections: {
        label: 'Inspections', singular: 'Inspection', title: (r) => `${String(r.kind).replace('_', '-')} inspection #${r.id}`,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('unit_id', 'ref', { ref: 'units', sameProperty: true }),
          f('kind', 'enum', { values: E.inspection_kind, default: 'routine', label: 'type' }),
          f('scheduled_on', 'date', { required: true, label: 'scheduled' }),
          f('status', 'enum', { values: E.inspection_status, default: 'scheduled' }),
          f('completed_on', 'date', { label: 'completed' }),
          f('inspector', 'string', { max: 120 }),
          f('summary', 'text'),
        ],
        list: ['kind', 'property_id', 'unit_id', 'scheduled_on', 'status'],
        search: ['inspector', 'summary'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => any(byProperty(ax, `${a}.property_id`),
          ax.roles.has('resident') && { sql: `${a}.unit_id IN (${MY_UNITS}) AND ${a}.kind IN ('move_in', 'move_out')`, params: [ax.userId] }),
        afterCreate: (ax, id) => require('./maintenance').seedChecklist(id),
        beforeWrite: (data, row) => { if (data.status === 'completed' && !data.completed_on && !row?.completed_on) data.completed_on = new Date().toISOString().slice(0, 10); },
      },

      turn_tasks: {
        label: 'Make-ready tasks', singular: 'Make-ready task', title: (r) => r.title,
        fields: [
          f('property_id', 'ref', { ref: 'properties', required: true, immutable: true }),
          f('unit_id', 'ref', { ref: 'units', required: true, sameProperty: true }),
          f('title', 'string', { required: true, max: 160 }),
          f('status', 'enum', { values: E.turn_status, default: 'todo' }),
          f('due_on', 'date', { label: 'due' }),
          f('vendor_id', 'ref', { ref: 'vendors', label: 'vendor' }),
        ],
        list: ['title', 'unit_id', 'status', 'due_on', 'vendor_id'],
        search: ['title'],
        propertyOf: (r) => r.property_id,
        read: (ax, a) => byProperty(ax, `${a}.property_id`),
      },

      bids: {
        label: 'Vendor bids', singular: 'Bid', title: (r) => `Bid #${r.id}`,
        fields: [
          f('property_id', 'ref', { ref: 'properties', readonly: true }),
          f('work_order_id', 'ref', { ref: 'work_orders', required: true, immutable: true, label: 'work order' }),
          f('vendor_id', 'ref', { ref: 'vendors', required: true, immutable: true, label: 'vendor' }),
          f('amount_cents', 'money', { required: true, min: 1, label: 'amount' }),
          f('days_to_complete', 'int', { max: 3650, label: 'days to complete' }),
          f('notes', 'text'),
          f('status', 'enum', { values: E.bid_status, readonly: true }),
        ],
        list: ['work_order_id', 'vendor_id', 'amount_cents', 'days_to_complete', 'status'],
        propertyOf: (r) => r.property_id ?? woProperty(r.work_order_id),
        read: (ax, a) => any(byProperty(ax, `${a}.property_id`),
          ax.roles.has('vendor') && { sql: `${a}.vendor_id IN (${MY_VENDORS})`, params: [ax.userId] }),
        canCreate: (ax, d) => manages(ax, woProperty(d.work_order_id)) || isMyVendor(ax, d.vendor_id),
        canUpdate: (ax, r) => r.status === 'submitted' && (manages(ax, r.property_id) || isMyVendor(ax, r.vendor_id)),
        canDelete: (ax, r) => r.status === 'submitted' && (manages(ax, r.property_id) || isMyVendor(ax, r.vendor_id)),
        beforeWrite: (data, row) => { if (!row && data.work_order_id) data.property_id = woProperty(data.work_order_id); },
      },

      jurisdiction_rules: {
        label: 'Local rules', singular: 'Local rule', title: (r) => `${r.jurisdiction}: ${String(r.topic).replace('_', ' ')}`,
        fields: [
          f('jurisdiction', 'string', { required: true, max: 120, label: 'city or state (e.g. "Austin, TX" or "CA")' }),
          f('topic', 'enum', { values: E.rule_topic, required: true }),
          f('summary', 'text', { required: true }),
          f('max_increase_pct', 'decimal', { max: 100, label: 'max rent increase %/yr' }),
          f('notice_days', 'int', { max: 365, label: 'notice days' }),
          f('max_deposit_months', 'decimal', { max: 12, label: 'max deposit (months of rent)' }),
          f('late_fee_cap_pct', 'decimal', { max: 100, label: 'late fee cap (% of rent)' }),
          f('source_url', 'string', { max: 500, label: 'source (official link)', pattern: /^https?:\/\//, patternMessage: 'must start with http:// or https://' }),
          f('effective_on', 'date', { label: 'effective' }),
          f('review_by', 'date', { label: 'review again by' }),
        ],
        list: ['jurisdiction', 'topic', 'effective_on', 'review_by'],
        search: ['jurisdiction', 'summary'],
        read: (ax) => (staffOnly(ax) || ax.roles.has('owner') ? TRUE : FALSE),
        canCreate: staffOnly,
        canUpdate: staffOnly,
        canDelete: (ax) => ax.isAdmin,
      },

      tasks: {
        label: 'Tasks', singular: 'Task', title: (r) => r.title,
        fields: [
          f('title', 'string', { required: true, max: 200 }),
          f('detail', 'text'),
          f('property_id', 'ref', { ref: 'properties' }),
          f('assigned_to', 'ref', { ref: 'users', readonly: true, label: 'assigned to' }),
          f('due_on', 'date', { label: 'due' }),
          f('status', 'enum', { values: E.task_status, default: 'open' }),
          f('entity_type', 'string', { readonly: true, label: 'about' }),
          f('entity_id', 'int', { readonly: true, label: 'record #' }),
        ],
        list: ['title', 'property_id', 'due_on', 'status'],
        search: ['title', 'detail'],
        read: (ax, a) => (ax.isAdmin ? TRUE : any(
          { sql: `(${a}.assigned_to = ? OR ${a}.created_by = ?)`, params: [ax.userId, ax.userId] },
          ax.roles.has('property_manager') && { sql: `${a}.property_id IN (SELECT property_id FROM property_staff WHERE user_id = ?)`, params: [ax.userId] })),
        canCreate: (ax, d) => staffOnly(ax) && (!d.property_id || manages(ax, d.property_id)),
        canUpdate: (ax, r) => ax.isAdmin || r.assigned_to === ax.userId || r.created_by === ax.userId || manages(ax, r.property_id),
        canDelete: (ax, r) => ax.isAdmin || r.created_by === ax.userId,
        beforeWrite: (data, row) => {
          if (data.status === 'done' && row?.status !== 'done') data.completed_at = new Date().toISOString();
        },
      },

      // Lease renewal offers (lib/renewals): drafted and sent by leasing staff; the tenant sees offers once sent.
      lease_renewals: {
        label: 'Lease renewals', singular: 'Renewal offer', title: (r) => `Renewal offer #${r.id}`,
        fields: [
          f('lease_id', 'ref', { ref: 'leases', required: true, immutable: true, label: 'current lease' }),
          f('start_date', 'date', { required: true, label: 'new lease starts' }),
          f('end_date', 'date', { label: 'new lease ends (blank = month-to-month)' }),
          f('rent_cents', 'money', { required: true, label: 'new monthly rent' }),
          f('offer_expires_on', 'date', { label: 'offer good until' }),
          f('message', 'text', { max: 4000, label: 'note to the tenant' }),
          f('status', 'enum', { values: E.renewal_status, readonly: true }),
          f('sent_at', 'string', { readonly: true, label: 'sent' }),
          f('responded_at', 'string', { readonly: true, label: 'answered' }),
          f('response_note', 'text', { readonly: true, label: 'answer note' }),
          f('new_lease_id', 'ref', { ref: 'leases', readonly: true, label: 'new lease' }),
        ],
        list: ['lease_id', 'start_date', 'rent_cents', 'offer_expires_on', 'status'],
        search: ['message'],
        propertyOf: (r) => leaseProperty(r.lease_id),
        read: (ax, a) => any(byProperty(ax, `(SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ${a}.lease_id)`),
          ax.roles.has('resident') && { sql: `(${a}.lease_id IN (${MY_LEASES}) AND ${a}.status != 'draft')`, params: [ax.userId] }),
        canUpdate: (ax, r) => r.status === 'draft' && manages(ax, leaseProperty(r.lease_id)),
        canDelete: (ax, r) => r.status === 'draft' && manages(ax, leaseProperty(r.lease_id)),
        rules: (d, ax, row) => require('./renewals').rules(d, row),
      },

      // Notices to move out (lib/move-out): given by tenants in the portal or recorded by leasing staff.
      move_out_notices: {
        label: 'Move-out notices', singular: 'Move-out notice', title: (r) => `Move-out notice #${r.id}`,
        fields: [
          f('lease_id', 'ref', { ref: 'leases', required: true, immutable: true, label: 'lease' }),
          f('given_on', 'date', { required: true, label: 'notice given on' }),
          f('move_out_on', 'date', { required: true, label: 'moving out on' }),
          f('forwarding_address', 'text', { max: 1000, label: 'forwarding address' }),
          f('reason', 'enum', { values: E.move_out_reason }),
          f('note', 'text', { max: 2000, label: 'tenant note' }),
          f('status', 'enum', { values: E.move_out_status, readonly: true }),
          f('staff_note', 'text', { readonly: true, label: 'note to the tenant' }),
          f('acknowledged_at', 'string', { readonly: true, label: 'acknowledged' }),
        ],
        list: ['lease_id', 'given_on', 'move_out_on', 'status'],
        search: ['forwarding_address', 'note'],
        propertyOf: (r) => leaseProperty(r.lease_id),
        read: (ax, a) => any(byProperty(ax, `(SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ${a}.lease_id)`),
          ax.roles.has('resident') && { sql: `${a}.lease_id IN (${MY_LEASES})`, params: [ax.userId] }),
        canCreate: (ax) => ax.isAdmin || Boolean(ax.staff),
        canUpdate: (ax, r) => r.status === 'received' && manages(ax, leaseProperty(r.lease_id)),
        canDelete: () => false,
        rules: (d, ax, row) => require('./move-out').rules(d, row),
        afterCreate: (ax, id) => {
          const n = db.prepare('SELECT lease_id FROM move_out_notices WHERE id = ?').get(id);
          const l = db.prepare('SELECT status FROM leases WHERE id = ?').get(n.lease_id);
          db.prepare('UPDATE move_out_notices SET lease_status_before = ? WHERE id = ?').run(l.status, id);
          db.prepare("UPDATE leases SET status = 'notice', updated_at = datetime('now') WHERE id = ? AND status = 'active'").run(n.lease_id);
        },
      },

      // Security deposit statements after move-out (lib/deposits): itemized deductions, deposit applied, refund.
      deposit_statements: {
        label: 'Deposit returns', singular: 'Deposit statement', title: (r) => `Deposit statement #${r.id}`,
        fields: [
          f('lease_id', 'ref', { ref: 'leases', required: true, immutable: true, label: 'lease' }),
          f('inspection_id', 'ref', { ref: 'inspections', label: 'move-out inspection' }),
          f('move_out_on', 'date', { label: 'moved out on' }),
          f('forwarding_address', 'text', { max: 1000, label: 'forwarding address' }),
          f('notes', 'text', { max: 4000 }),
          f('status', 'enum', { values: E.deposit_status, readonly: true }),
          f('held_cents', 'money', { readonly: true, label: 'deposit held' }),
          f('deductions_cents', 'money', { readonly: true, label: 'deductions' }),
          f('applied_cents', 'money', { readonly: true, label: 'deposit applied' }),
          f('refund_cents', 'money', { readonly: true, label: 'refund' }),
          f('owed_cents', 'money', { readonly: true, label: 'still owed' }),
          f('refund_paid_on', 'date', { readonly: true, label: 'refund paid on' }),
          f('refund_method', 'string', { readonly: true, label: 'refund method' }),
          f('refund_reference', 'string', { readonly: true, label: 'refund reference' }),
        ],
        list: ['lease_id', 'move_out_on', 'status', 'refund_cents', 'owed_cents'],
        search: ['notes', 'forwarding_address'],
        propertyOf: (r) => leaseProperty(r.lease_id),
        read: (ax, a) => any(byProperty(ax, `(SELECT u.property_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = ${a}.lease_id)`),
          ax.roles.has('resident') && { sql: `(${a}.lease_id IN (${MY_LEASES}) AND ${a}.status IN ('final', 'refunded'))`, params: [ax.userId] }),
        canUpdate: (ax, r) => r.status === 'draft' && manages(ax, leaseProperty(r.lease_id)),
        canDelete: (ax, r) => r.status === 'draft' && manages(ax, leaseProperty(r.lease_id)),
        rules: (d, ax, row) => require('./deposits').rules(d, row),
      },

      // A person's own calendar events: only they see them (admins included), shown on their calendar (lib/calendar).
      my_events: {
        label: 'My events', singular: 'Event', title: (r) => r.title,
        fields: [
          f('title', 'string', { required: true, max: 200 }),
          f('starts_on', 'date', { required: true, label: 'date' }),
          f('start_time', 'string', { label: 'time (optional)', input: 'time', pattern: /^([01]\d|2[0-3]):[0-5]\d$/, patternMessage: 'use HH:MM' }),
          f('ends_on', 'date', { label: 'last day (for events over several days)' }),
          f('property_id', 'ref', { ref: 'properties', label: 'property (optional)' }),
          f('remind', 'enum', { values: E.my_event_remind, default: 'none', label: 'remind me' }),
          f('notes', 'text', { max: 4000 }),
        ],
        list: ['title', 'starts_on', 'start_time', 'property_id', 'remind'],
        search: ['title', 'notes'],
        read: (ax, a) => ({ sql: `${a}.created_by = ?`, params: [ax.userId] }),
        canCreate: (ax) => require('./calendar').canUse(ax),
        canUpdate: (ax, r) => r.created_by === ax.userId,
        canDelete: (ax, r) => r.created_by === ax.userId,
        rules: (d) => (d.ends_on && d.starts_on && d.ends_on < d.starts_on ? ['last day: must be on or after the date.'] : []),
        beforeWrite: (data, row) => {
          // A new date or reminder means the reminder can go again.
          if (row && ((data.starts_on && data.starts_on !== row.starts_on) || (data.remind && data.remind !== row.remind))) data.reminded_at = null;
        },
      },

      workflow_rules: {
        label: 'Workflow rules', singular: 'Workflow rule', title: (r) => r.name,
        fields: [
          f('name', 'string', { required: true, max: 160 }),
          f('event', 'enum', { values: E.wf_event, required: true, label: 'when' }),
          f('property_id', 'ref', { ref: 'properties', label: 'property (blank = all)' }),
          f('condition_json', 'text', { max: 2000, default: '{}', label: 'only if (JSON, e.g. {"field":"amount_cents","op":">=","value":100000})' }),
          f('action', 'enum', { values: E.wf_action, required: true, label: 'then' }),
          f('action_json', 'text', { max: 2000, default: '{}', label: 'action settings (JSON, e.g. {"role":"admin"} or {"title":"…","due_days":2})' }),
          f('active', 'bool', { default: 1 }),
        ],
        list: ['name', 'event', 'action', 'property_id', 'active'],
        search: ['name'],
        read: (ax, a) => (ax.isAdmin ? TRUE : ax.roles.has('property_manager')
          ? { sql: `(${a}.property_id IS NULL OR ${a}.property_id IN (SELECT property_id FROM property_staff WHERE user_id = ?))`, params: [ax.userId] } : FALSE),
        canCreate: (ax, d) => (d.property_id ? manages(ax, d.property_id) : ax.isAdmin),
        canUpdate: (ax, r) => (r.property_id ? manages(ax, r.property_id) : ax.isAdmin),
        canDelete: (ax, r) => (r.property_id ? manages(ax, r.property_id) : ax.isAdmin),
        rules: (d) => workflows().validateRule(d),
      },
    },
  };

  function vendorOwnsJob(ax, data) {
    if (!ax.roles.has('vendor') || !data.work_order_id) return false;
    return Boolean(one(`SELECT 1 FROM work_orders WHERE id = ? AND property_id = ? AND vendor_id IN (${MY_VENDORS})`, data.work_order_id, data.property_id, ax.userId));
  }
  function isMyVendor(ax, vendorId) {
    return ax.roles.has('vendor') && Boolean(one(`SELECT 1 FROM vendors WHERE id = ? AND user_id = ?`, vendorId, ax.userId));
  }
  function residentOnLease(ax, leaseId) {
    return ax.roles.has('resident') && Boolean(one(`SELECT 1 WHERE ? IN (${MY_LEASES})`, leaseId, ax.userId));
  }
};
