'use strict';
// ROI math (shared with the browser) and the public pages that use it.
const test = require('node:test');
const assert = require('node:assert/strict');
const Roi = require('../public/js/roi');
const { startServer, client } = require('./helpers');

const near = (actual, expected, tol = 0.01) => assert.ok(Math.abs(actual - expected) <= tol, `${actual} ≈ ${expected}`);

test('mortgage payment and balance match standard amortization', () => {
  near(Roi.mortgagePayment(200000, 6, 30), 1199.10);
  near(Roi.mortgagePayment(120000, 0, 10), 1000);
  assert.equal(Roi.mortgagePayment(0, 6, 30), 0);
  near(Roi.remainingBalance(200000, 6, 30, 0), 200000);
  near(Roi.remainingBalance(200000, 6, 30, 360), 0, 0.5);
  near(Roi.remainingBalance(200000, 6, 30, 60), 186108.71, 0.5);
});

test('an all-cash purchase: cap rate equals cash-on-cash', () => {
  const r = Roi.calculate({
    price: 100000, downPct: 100, closingCosts: 0, rehab: 0, rent: 1000, otherIncome: 0, vacancyPct: 0,
    taxes: 1200, insurance: 600, hoa: 0, utilities: 0, maintenancePct: 0, capexPct: 0, managementPct: 0,
    appreciationPct: 0, holdYears: 1,
  });
  assert.equal(r.loanAmount, 0);
  assert.equal(r.grossRent, 12000);
  assert.equal(r.noi, 10200);
  near(r.capRate, 0.102, 1e-9);
  near(r.cashOnCash, 0.102, 1e-9);
  assert.equal(r.dscr, null, 'no debt, no coverage ratio');
  assert.equal(r.onePercentRule, true);
  near(r.hold.totalRoi, 0.102, 1e-9);
});

test('a financed rental adds up', () => {
  const r = Roi.calculate({
    price: 300000, downPct: 20, ratePct: 6, years: 30, closingCosts: 6000, rehab: 4000,
    rent: 2500, otherIncome: 100, vacancyPct: 5, taxes: 3600, insurance: 1200, hoa: 50, utilities: 0,
    maintenancePct: 5, capexPct: 5, managementPct: 10, appreciationPct: 3, holdYears: 5,
  });
  assert.equal(r.downPayment, 60000);
  assert.equal(r.cashInvested, 70000);
  near(r.monthlyPayment, 1438.92);
  assert.equal(r.grossRent, 31200);
  assert.equal(r.effectiveIncome, 29640);
  // 3600 + 1200 + 600 + 1560 + 1560 + 2964
  near(r.operatingExpenses, 11484);
  near(r.noi, 18156);
  near(r.annualCashFlow, 18156 - r.monthlyPayment * 12);
  near(r.cashOnCash, r.annualCashFlow / 70000, 1e-9);
  near(r.breakEvenOccupancy, (11484 + r.annualDebtService) / 31200, 1e-9);
  near(r.hold.futureValue, 300000 * 1.03 ** 5);
  near(r.hold.totalReturn, r.annualCashFlow * 5 + r.hold.principalPaid + r.hold.appreciation);
  assert.ok(r.hold.principalPaid > 0 && r.hold.principalPaid < 240000);
});

test('bad input falls back to defaults or clamps, never NaN', () => {
  const r = Roi.calculate({ price: 'abc', downPct: '250', rent: '$2,000', vacancyPct: -5, years: 0, holdYears: '' });
  assert.equal(r.inputs.price, Roi.DEFAULTS.price);
  assert.equal(r.inputs.downPct, 100);
  assert.equal(r.inputs.rent, 2000);
  assert.equal(r.inputs.vacancyPct, 0);
  assert.equal(r.inputs.years, 1);
  assert.equal(r.inputs.holdYears, Roi.DEFAULTS.holdYears);
  for (const [k, v] of Object.entries(r)) if (typeof v === 'number') assert.ok(Number.isFinite(v), k);
  const zero = Roi.calculate({ price: 0, rent: 0, otherIncome: 0, closingCosts: 0, rehab: 0 });
  assert.equal(zero.capRate, null);
  assert.equal(zero.cashOnCash, null);
  assert.equal(zero.breakEvenOccupancy, null);
});

test('the homepage, ROI page and app manifest are served', async () => {
  const srv = await startServer();
  try {
    const anon = client(srv.base);
    const home = await anon('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /from one platform/);
    assert.match(home.text, /action="\/signup"/, "sign-up is offered on the homepage");
    assert.match(home.text, /name="q"|class="search/, 'listing search is still on the homepage');
    assert.match(home.text, /href="\/roi"/);
    assert.match(home.text, /<form class="form auth-form" method="post" action="\/login"/, "sign-in is on the homepage");
    assert.match(home.text, /rel="manifest"/);

    const roi = await anon('/roi?price=100000&downPct=100&closingCosts=0&rehab=0&rent=1000&vacancyPct=0&taxes=1200&insurance=600&maintenancePct=0&capexPct=0&managementPct=0');
    assert.equal(roi.status, 200);
    assert.match(roi.text, /data-out="capRate" data-fmt="pct">10\.2%</, 'server renders results without JavaScript');
    assert.doesNotMatch(roi.text, /NaN|undefined/);
    assert.equal((await anon('/roi?price=<script>')).status, 200);

    const manifest = await anon('/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    const m = JSON.parse(manifest.text);
    assert.equal(m.start_url, '/app');
    for (const icon of m.icons) assert.equal((await anon(icon.src)).status, 200, icon.src);
  } finally {
    await srv.close();
  }
});
