/* Rental property return-on-investment math.
 * Shared by the browser calculator and the server (no-JavaScript fallback and tests).
 * All inputs are plain numbers: currency in dollars, rates in percent. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RoiCalc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULTS = {
    price: 325000, downPct: 25, ratePct: 6.5, years: 30, closingCosts: 7000, rehab: 0,
    rent: 3000, otherIncome: 0, vacancyPct: 5,
    taxes: 4200, insurance: 1500, hoa: 0, maintenancePct: 8, managementPct: 8, utilities: 0, capexPct: 5,
    appreciationPct: 3, holdYears: 5,
  };

  function num(v, d) {
    var n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/[$,%\s]/g, ''));
    return isFinite(n) ? n : d;
  }

  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

  function normalize(input) {
    var o = {};
    input = input || {};
    for (var k in DEFAULTS) o[k] = num(input[k], DEFAULTS[k]);
    o.price = clamp(o.price, 0, 1e10);
    o.downPct = clamp(o.downPct, 0, 100);
    o.ratePct = clamp(o.ratePct, 0, 50);
    o.years = clamp(Math.round(o.years), 1, 50);
    o.vacancyPct = clamp(o.vacancyPct, 0, 100);
    o.holdYears = clamp(Math.round(o.holdYears), 1, 50);
    ['closingCosts', 'rehab', 'rent', 'otherIncome', 'taxes', 'insurance', 'hoa', 'utilities'].forEach(function (k) { o[k] = clamp(o[k], 0, 1e10); });
    ['maintenancePct', 'managementPct', 'capexPct'].forEach(function (k) { o[k] = clamp(o[k], 0, 100); });
    o.appreciationPct = clamp(o.appreciationPct, -50, 50);
    return o;
  }

  /** Monthly principal + interest payment. */
  function mortgagePayment(loan, ratePct, years) {
    var n = years * 12;
    var r = ratePct / 100 / 12;
    if (loan <= 0) return 0;
    if (r === 0) return loan / n;
    return (loan * r) / (1 - Math.pow(1 + r, -n));
  }

  /** Loan balance remaining after `months` payments. */
  function remainingBalance(loan, ratePct, years, months) {
    var r = ratePct / 100 / 12;
    var n = years * 12;
    months = Math.min(months, n);
    if (loan <= 0) return 0;
    if (r === 0) return loan * (1 - months / n);
    var pmt = mortgagePayment(loan, ratePct, years);
    return loan * Math.pow(1 + r, months) - pmt * ((Math.pow(1 + r, months) - 1) / r);
  }

  function calculate(input) {
    var o = normalize(input);
    var down = o.price * o.downPct / 100;
    var loan = o.price - down;
    var payment = mortgagePayment(loan, o.ratePct, o.years);
    var debtService = payment * 12;

    var grossRent = (o.rent + o.otherIncome) * 12;
    var vacancyLoss = grossRent * o.vacancyPct / 100;
    var effectiveIncome = grossRent - vacancyLoss;
    var expenses = {
      taxes: o.taxes,
      insurance: o.insurance,
      hoa: o.hoa * 12,
      utilities: o.utilities * 12,
      maintenance: grossRent * o.maintenancePct / 100,
      capex: grossRent * o.capexPct / 100,
      management: effectiveIncome * o.managementPct / 100,
    };
    var operatingExpenses = 0;
    for (var k in expenses) operatingExpenses += expenses[k];

    var noi = effectiveIncome - operatingExpenses;
    var cashFlow = noi - debtService;
    var cashInvested = down + o.closingCosts + o.rehab;

    // Hold-period return: cash flow + loan paydown + appreciation.
    var futureValue = o.price * Math.pow(1 + o.appreciationPct / 100, o.holdYears);
    var balanceAtSale = remainingBalance(loan, o.ratePct, o.years, o.holdYears * 12);
    var principalPaid = loan - balanceAtSale;
    var appreciation = futureValue - o.price;
    var totalCashFlow = cashFlow * o.holdYears; // flat-rent assumption
    var totalReturn = totalCashFlow + principalPaid + appreciation;
    var totalRoi = cashInvested > 0 ? totalReturn / cashInvested : null;
    var annualizedRoi = cashInvested > 0 && cashInvested + totalReturn > 0
      ? Math.pow((cashInvested + totalReturn) / cashInvested, 1 / o.holdYears) - 1 : null;

    return {
      inputs: o,
      downPayment: down,
      loanAmount: loan,
      monthlyPayment: payment,
      grossRent: grossRent,
      vacancyLoss: vacancyLoss,
      effectiveIncome: effectiveIncome,
      expenses: expenses,
      operatingExpenses: operatingExpenses,
      noi: noi,
      annualDebtService: debtService,
      annualCashFlow: cashFlow,
      monthlyCashFlow: cashFlow / 12,
      cashInvested: cashInvested,
      capRate: o.price > 0 ? noi / o.price : null,
      cashOnCash: cashInvested > 0 ? cashFlow / cashInvested : null,
      grossYield: o.price > 0 ? grossRent / o.price : null,
      dscr: debtService > 0 ? noi / debtService : null,
      onePercentRule: o.price > 0 ? (o.rent / o.price) >= 0.01 : false,
      breakEvenOccupancy: grossRent > 0 ? (operatingExpenses + debtService) / grossRent : null,
      hold: {
        years: o.holdYears,
        futureValue: futureValue,
        appreciation: appreciation,
        principalPaid: principalPaid,
        totalCashFlow: totalCashFlow,
        totalReturn: totalReturn,
        totalRoi: totalRoi,
        annualizedRoi: annualizedRoi,
      },
    };
  }

  return { DEFAULTS: DEFAULTS, calculate: calculate, mortgagePayment: mortgagePayment, remainingBalance: remainingBalance, normalize: normalize };
});
