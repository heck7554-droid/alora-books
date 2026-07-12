/* Alora Books — payroll tax engine.
   All rates/brackets come from the alora_tax_config table (editable in
   Settings), so a January rate change never requires a code change.
   Every computed stub carries a `detail` trace for audit. */
'use strict';

const PERIODS_PER_YEAR = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12 };

// cfg: { key: value } from alora_tax_config (values already JSON-parsed)
// staff: alora_staff row
// inputs: { hours, otHours, hourlyRate, commission, tips, otherPay,
//           frequency, ytd: { gross, ssWages, futaWages, sutaWages } }
function computeStub(cfg, staff, inputs) {
  const P = PERIODS_PER_YEAR[inputs.frequency] || 26;
  const r2 = (n) => Math.round(n * 100) / 100;

  const regular = r2(inputs.hours * inputs.hourlyRate);
  const overtime = r2(inputs.otHours * inputs.hourlyRate * 1.5);
  const gross = r2(regular + overtime + inputs.commission + inputs.tips + (inputs.otherPay || 0));

  const trace = { periodsPerYear: P, regular, overtime,
    commission: inputs.commission, tips: inputs.tips, otherPay: inputs.otherPay || 0 };

  // ---- FICA (always includes tips — IRS requirement) ----
  const ssBase = Math.max(0, Math.min(gross, cfg.ss_wage_base - inputs.ytd.ssWages));
  const ssEE = r2(ssBase * cfg.fica_ss_rate);
  const ssER = ssEE;
  let medicareEE = gross * cfg.medicare_rate;
  const medOver = Math.max(0, (inputs.ytd.gross + gross) - cfg.addl_medicare_threshold);
  const addlMed = Math.min(gross, medOver) * cfg.addl_medicare_rate;
  medicareEE = r2(medicareEE + addlMed);
  const medicareER = r2(gross * cfg.medicare_rate);
  trace.fica = { ssBase, addlMedicareOnWages: Math.min(gross, medOver) };

  // ---- Federal income tax withholding (Pub 15-T percentage method,
  //      2020+ W-4, annualized) ----
  // Tips toggle: 2025 federal law added an above-the-line deduction for
  // reported tips, so withholding on them is optional here. FICA above
  // is NOT affected by this toggle.
  let fedWH = 0;
  const fedWages = cfg.tips_fed_wh ? gross : r2(gross - inputs.tips);
  if (!staff.exempt_fed_wh && fedWages > 0) {
    const step2 = !!staff.w4_step2;
    const std = cfg.fed_std_deduction[staff.filing_status] || cfg.fed_std_deduction.single;
    const brackets = (cfg.fed_brackets[staff.filing_status] || cfg.fed_brackets.single)
      .map(([lo, rate]) => [step2 ? lo / 2 : lo, rate]);
    const annual = fedWages * P + (+staff.w4_other_income || 0);
    const taxable = Math.max(0, annual - (step2 ? std / 2 : std) - (+staff.w4_deductions || 0));
    let tax = 0;
    for (let i = 0; i < brackets.length; i++) {
      const [lo, rate] = brackets[i];
      const hi = i + 1 < brackets.length ? brackets[i + 1][0] : Infinity;
      if (taxable > lo) tax += (Math.min(taxable, hi) - lo) * rate;
    }
    tax = Math.max(0, tax - (+staff.w4_dependents || 0));
    fedWH = r2(tax / P + (+staff.w4_extra_wh || 0));
    trace.fed = { fedWages, annualized: annual, taxable, annualTax: r2(tax), step2 };
  }

  // ---- Kentucky: flat rate on (annualized wages − standard deduction) ----
  const kyTaxable = Math.max(0, gross * P - cfg.ky_std_deduction);
  const kyWH = r2((kyTaxable * cfg.ky_rate) / P);
  trace.ky = { annualTaxable: kyTaxable, rate: cfg.ky_rate };

  // ---- Local occupational taxes (no caps, no deductions) ----
  // City of Bowling Green: on compensation for work performed in the city.
  // Warren Co. Public Schools: on compensation of county residents.
  const bgWH = staff.works_in_bg ? r2(gross * cfg.bg_city_rate) : 0;
  const wcpsWH = staff.warren_resident ? r2(gross * cfg.wcps_rate) : 0;

  // ---- Employer-side accruals ----
  const futaBase = Math.max(0, Math.min(gross, cfg.futa_base - inputs.ytd.futaWages));
  const futa = r2(futaBase * cfg.futa_rate);
  const sutaBase = Math.max(0, Math.min(gross, cfg.ky_suta_base - inputs.ytd.sutaWages));
  const suta = r2(sutaBase * (cfg.ky_suta_rate + cfg.ky_scuf_rate));
  trace.employer = { futaBase, sutaBase, sutaRateInclScuf: cfg.ky_suta_rate + cfg.ky_scuf_rate };

  const net = r2(gross - fedWH - ssEE - medicareEE - kyWH - bgWH - wcpsWH);

  return {
    hours: inputs.hours, ot_hours: inputs.otHours, hourly_rate: inputs.hourlyRate,
    regular_pay: regular, overtime_pay: overtime,
    commission: r2(inputs.commission), tips: r2(inputs.tips), other_pay: r2(inputs.otherPay || 0),
    gross, fed_wh: fedWH, ss_ee: ssEE, medicare_ee: medicareEE,
    ky_wh: kyWH, bg_wh: bgWH, wcps_wh: wcpsWH, net,
    ss_er: ssER, medicare_er: medicareER, futa, suta,
    ytd_gross_before: r2(inputs.ytd.gross), detail: trace,
  };
}

// ---- Pay-period math ------------------------------------------------
// Returns [{start: Date, end: Date, payDate: Date}] from the anchor date
// through `until` (inclusive), per the configured frequency.
function payPeriods(anchorISO, frequency, lagDays, until) {
  const out = [];
  const day = 24 * 3600 * 1000;
  const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  let start = parse(anchorISO);
  const push = (s, e) => out.push({ start: s, end: e, payDate: new Date(e.getTime() + lagDays * day) });

  if (frequency === 'semimonthly') {
    // periods snap to 1–15 / 16–EOM beginning at the anchor's half-month
    let y = start.getFullYear(), m = start.getMonth(), firstHalf = start.getDate() <= 15;
    while (true) {
      const s = new Date(y, m, firstHalf ? 1 : 16);
      const e = firstHalf ? new Date(y, m, 15) : new Date(y, m + 1, 0);
      if (s > until) break;
      if (e >= start) push(s < start ? start : s, e);
      if (firstHalf) firstHalf = false; else { firstHalf = true; m++; }
    }
  } else if (frequency === 'monthly') {
    while (start <= until) {
      const e = new Date(start.getFullYear(), start.getMonth() + 1, start.getDate() - 1);
      push(start, e);
      start = new Date(e.getTime() + day);
    }
  } else {
    const span = frequency === 'weekly' ? 7 : 14;
    while (start <= until) {
      const e = new Date(start.getTime() + (span - 1) * day);
      push(start, e);
      start = new Date(e.getTime() + day);
    }
  }
  return out;
}

// Weekly-overtime split: entries [{clock_in, clock_out}] → {hours, otHours}
// OT = time beyond 40h in a Sun–Sat week, at 1.5x (KY follows FLSA).
function splitOvertime(entries) {
  const weeks = {};
  for (const t of entries) {
    if (!t.clock_out) continue;
    const inD = new Date(t.clock_in);
    const wk = new Date(inD); wk.setDate(inD.getDate() - inD.getDay()); wk.setHours(0, 0, 0, 0);
    const h = (new Date(t.clock_out) - inD) / 3600000;
    weeks[wk.toISOString()] = (weeks[wk.toISOString()] || 0) + h;
  }
  let hours = 0, ot = 0;
  for (const h of Object.values(weeks)) {
    ot += Math.max(0, h - 40);
    hours += Math.min(h, 40);
  }
  return { hours: Math.round(hours * 100) / 100, otHours: Math.round(ot * 100) / 100 };
}

window.AloraTax = { computeStub, payPeriods, splitOvertime, PERIODS_PER_YEAR };
