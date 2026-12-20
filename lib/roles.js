'use strict';
// Staff roles and section permissions.
//
// Every staff member is a user with the property_manager grant. Their staff
// role says, per section, whether they see nothing, can view, or can edit.
// Records are still limited to the properties they are assigned to (or all
// properties, when the assignment says so). Admins are never limited.
//
// "financials" covers the owner's own numbers on a property: purchase price,
// value, loans, tax and insurance cost. "ownership" covers owner records and
// who owns what.

const SECTIONS = [
  ['properties', 'Properties & units', 'Properties, buildings, units, unit layouts and equipment'],
  ['financials', "Owner's financials", 'Purchase price, value, mortgage, property tax and insurance cost'],
  ['ownership', 'Ownership records', 'Property owners and how much of each property they own'],
  ['leasing', 'Finding tenants', 'Interested renters, rental applications, leases and renters insurance'],
  ['tenants', "Tenants' personal details", 'Tenant phone numbers, emails, emergency contacts and household'],
  ['maintenance', 'Repairs & upkeep', 'Repair requests, contractors and their quotes, scheduled upkeep, inspections, move-out cleanup'],
  ['accounting', 'Money', 'Rent and fees, payments, late rent, bills, bank accounts, budgets, money categories'],
  ['documents', 'Documents', 'Property documents and attachments'],
  ['associations', 'HOA rules & violations', 'Homeowner association rules, violations, notices, hearings and fines'],
  ['reports', 'Reports & key numbers', 'Key numbers, report builder and suggestions'],
  ['marketing', 'Advertising', 'Listing ads, listing feeds and advertising tools'],
  ['communication', 'Messages', 'Messages, announcements and to-dos'],
  ['settings', 'Settings', 'Automations and city & state rent rules'],
];
const SECTION_KEYS = SECTIONS.map(([k]) => k);
const LEVELS = ['none', 'view', 'edit'];
const rank = (level) => Math.max(0, LEVELS.indexOf(level));

const all = (level) => Object.fromEntries(SECTION_KEYS.map((k) => [k, level]));
const BUILT_IN = [
  { key: 'property_manager', name: 'Property manager', description: 'Runs day-to-day operations: tenants, leasing, maintenance and rent. Cannot see the owner\'s financials or change ownership.',
    permissions: { ...all('edit'), financials: 'none', ownership: 'view', settings: 'view' } },
  { key: 'leasing_agent', name: 'Leasing agent', description: 'Listings, prospects, applications and leases. No accounting or owner financials.',
    permissions: { ...all('none'), properties: 'view', leasing: 'edit', tenants: 'edit', marketing: 'edit', documents: 'view', communication: 'edit' } },
  { key: 'maintenance_coordinator', name: 'Maintenance coordinator', description: 'Work orders, schedules, vendors and inspections only.',
    permissions: { ...all('none'), properties: 'view', maintenance: 'edit', communication: 'edit' } },
  { key: 'accountant', name: 'Accountant / bookkeeper', description: 'Accounting, reconciliation, reports and exports. No tenant personal data beyond what ledgers need.',
    permissions: { ...all('none'), properties: 'view', financials: 'view', ownership: 'view', leasing: 'view', maintenance: 'view', accounting: 'edit', documents: 'view', reports: 'edit' } },
];
const DEFAULT_KEY = 'property_manager';

/** Normalises a permissions object: every section present, unknown values dropped. */
function normalize(input = {}) {
  return Object.fromEntries(SECTION_KEYS.map((k) => [k, LEVELS.includes(input[k]) ? input[k] : 'none']));
}

/** Which section each workspace resource belongs to. */
const RESOURCE_SECTIONS = {
  properties: 'properties', buildings: 'properties', units: 'properties', floor_plans: 'properties', assets: 'properties',
  owners: 'ownership', lease_renewals: 'leasing', loans: 'financials', property_taxes: 'financials', property_policies: 'financials',
  prospects: 'leasing', applications: 'leasing', leases: 'leasing', insurance_policies: 'leasing', deposit_statements: 'accounting', move_out_notices: 'leasing',
  residents: 'tenants',
  work_orders: 'maintenance', vendors: 'maintenance', bids: 'maintenance', pm_schedules: 'maintenance', inspections: 'maintenance', turn_tasks: 'maintenance',
  payments: 'accounting', charges: 'accounting', bills: 'accounting', projects: 'accounting', bank_accounts: 'accounting', budgets: 'accounting', gl_accounts: 'accounting',
  announcements: 'communication', tasks: 'communication',
  workflow_rules: 'settings', jurisdiction_rules: 'settings',
};

/** Section for an /app path handled by the operations pages (null: not limited here). */
function sectionForPath(path) {
  const rules = [
    [/^\/(accounting|bank_accounts|bills|charges|collections|autopay|deposit_statements)(\/|$)|^\/leases\/\d+\/(charges|ledger|sales)|^\/properties\/\d+\/cam(\/|$)/, 'accounting'],
    [/^\/leasing(\/|$)|^\/leases\/\d+\/(sign|abstract|terms|insurance|move-in)|^\/lease-abstracts\//, 'leasing'],
    [/^\/(maintenance|bids|inspections)(\/|$)|^\/work_orders\/\d+\/bids|^\/vendors\/\d+\/insurance/, 'maintenance'],
    [/^\/(marketing|listing-images|listings)(\/|$)/, 'marketing'],
    [/^\/(reports|insights|dashboard)(\/|$)/, 'reports'],
    [/^\/properties\/\d+\/documents/, 'documents'],
  ];
  const hit = rules.find(([re]) => re.test(path));
  return hit ? hit[1] : null;
}

module.exports = { SECTIONS, SECTION_KEYS, LEVELS, rank, BUILT_IN, DEFAULT_KEY, normalize, RESOURCE_SECTIONS, sectionForPath };
