// Money plan: a forward month-by-month view of what comes in and goes out,
// built from the pieces that are known by rule rather than guessed:
//
// - Maintenance: up to three annual bands (to a last month, then a second
//   rate, then a third from a chosen month), uplifted every September by
//   the CPI rise between June 15 months earlier and June 3 months earlier,
//   never downwards. The terms come from the private details file
//   (privatedata.js), never from this public code.
// - School fees (schoolfees.js, paid by instalment or smoothed).
// - Mortgage (mortgage.js, sub-accounts, SVR, replacement deal, Bank Rate).
// - Balance transfers on credit cards: the minimum % of what is left each
//   month, until the 0% end date, then the rest as one lump sum.
// - Lines typed in here (salary, other income, other regular outgoings).
//
// Rows are periods: years (average per month) open into quarters, quarters
// into months, so the near term reads month by month and the far term as
// averages. A cell that steps up or down by 5% or more on the row above is
// marked, which is how a fee band or maintenance change shows.
import { data, queueSave } from '../state.js';
import { uid, escapeHtml, todayStr } from '../utils.js';
import { expandAccountRow, accountLabel } from './financeaccounts.js';
import { privateImportHtml, bindPrivateImport } from '../privatedata.js';

// Seeded CPI (ONS series D7BT, 2015=100). Refreshed live from the ONS
// (CORS-open) at most once a week; these are only the fallback.
const CPI_SEED = {
  '2024-06': 134.1, '2024-07': 133.8, '2024-08': 134.3, '2024-09': 134.2, '2024-10': 135.0, '2024-11': 135.1, '2024-12': 135.6,
  '2025-01': 135.4, '2025-02': 136.0, '2025-03': 136.5, '2025-04': 138.2, '2025-05': 138.4, '2025-06': 138.9, '2025-07': 139.0,
  '2025-08': 139.3, '2025-09': 139.3, '2025-10': 139.8, '2025-11': 139.5, '2025-12': 140.1, '2026-01': 139.5, '2026-02': 140.1,
  '2026-03': 141.0, '2026-04': 142.1, '2026-05': 142.4, '2026-06': 142.5, '2026-07': 142.9, '2026-08': 143.6, '2026-09': 144.1,
  '2026-10': 144.9,
};
const CPI_URL = 'https://www.ons.gov.uk/economy/inflationandpriceindices/timeseries/d7bt/mm23/data';
const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

// Shape only: every figure comes from the private details file.
const MAINT_DEFAULTS = {
  enabled: true,
  startYm: '',
  band1Annual: '', band1LastYm: '',
  band2Annual: '',
  band3Annual: '', secondaryStartYm: '',
  endYm: '',
  indexAllBands: true,
  cpiForecastPct: 2.5,
};

const CATS = [
  { key: 'income', label: 'Income', colour: 'var(--sage)', sign: 1 },
  { key: 'airbnb', label: 'Airbnb', colour: 'var(--teal)', sign: 1 },
  { key: 'maintenance', label: 'Maintenance', colour: 'var(--plum)', sign: -1 },
  { key: 'fees', label: 'School fees', colour: 'var(--amber)', sign: -1 },
  { key: 'mortgage', label: 'Mortgage', colour: 'var(--blue)', sign: -1 },
  { key: 'cards', label: 'Cards', colour: 'var(--pink)', sign: -1 },
  { key: 'other', label: 'Other out', colour: 'var(--slate)', sign: -1 },
];
const OUT_CATS = CATS.filter((c) => c.sign < 0);
// The Airbnb column can be switched off; every total uses the shown columns.
const activeCats = () => CATS.filter((c) => c.key !== 'airbnb' || plan().view.airbnb !== false);
// Lumpy amounts: 'paid' (in the month they land), 'spread' (yearly lines and
// school fees averaged over 12 months), 'nobonus' (yearly income lines left out).
const lumpy = () => { const v = plan().view; return v.lumpy || (v.feesMode === 'smoothed' ? 'spread' : 'paid'); };
const AIRBNB_STEPS_DEFAULT = [{ from: '2028-01-01', factor: 0.5 }, { from: '2030-01-01', factor: 0.25 }];

const HORIZONS = [
  { value: '24', label: '2 years' },
  { value: '60', label: '5 years' },
  { value: 'end', label: 'To the last payment' },
];

let feesMod = null;
let mortgageMod = null;
let lettingMod = null;
let projMod = null;
let airbnbError = '';
let modsLoading = false;

// ---------- small date helpers (all 'YYYY-MM') ----------
const ymOf = (d) => String(d || '').slice(0, 7);
const ymAdd = (ym, n) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const ymDiff = (a, b) => { const [ay, am] = a.split('-').map(Number); const [by, bm] = b.split('-').map(Number); return (by * 12 + bm) - (ay * 12 + am); };
const ymLabel = (ym) => new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
const quarterOf = (ym) => `${ym.slice(0, 4)}-Q${Math.floor((Number(ym.slice(5, 7)) - 1) / 3) + 1}`;
const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const gbp = (n) => `£${Math.round(n).toLocaleString('en-GB')}`;
const num = (v, d = 0) => { const n = Number(String(v ?? '').replace(/[£,\s]/g, '')); return isFinite(n) && String(v ?? '').trim() !== '' ? n : d; };

function plan() {
  if (!data.moneyPlan || typeof data.moneyPlan !== 'object') data.moneyPlan = {};
  const p = data.moneyPlan;
  ['maintenance', 'cpi', 'schoolFees', 'baseRate', 'view', 'cards'].forEach((k) => { if (!p[k] || typeof p[k] !== 'object') p[k] = {}; });
  if (!Array.isArray(p.lines)) p.lines = [];
  // Fixed ids for the defaults: each device seeding its own random ids made
  // the synced copies add up (the same two steps shown three times).
  if (!Array.isArray(p.airbnbSteps)) p.airbnbSteps = AIRBNB_STEPS_DEFAULT.map((x) => ({ id: `abs-${x.from.slice(0, 4)}`, ...x }));
  // One step per date: duplicates from that merge collapse to the first.
  const seenFrom = new Set();
  const steps = p.airbnbSteps.filter((x) => { if (!x.from) return true; if (seenFrom.has(x.from)) return false; seenFrom.add(x.from); return true; });
  if (steps.length !== p.airbnbSteps.length) { p.airbnbSteps = steps; queueSave(); }
  // Same for the seeded Salary/Bonus lines: untouched blank copies collapse.
  const seenBlank = new Set();
  const lines = p.lines.filter((l) => { if (String(l.amount ?? '').trim() !== '') return true; const k = `${l.kind}|${(l.label || '').toLowerCase()}|${l.freq}`; if (seenBlank.has(k)) return false; seenBlank.add(k); return true; });
  if (lines.length !== p.lines.length) { p.lines = lines; queueSave(); }
  // Salary on the 15th and a yearly March bonus, seeded once with blank amounts.
  if (!p.view.seededPay) {
    p.view.seededPay = true;
    if (!p.lines.some((l) => /salary/i.test(l.label || ''))) p.lines.push({ id: 'seed-salary', kind: 'income', label: 'Salary (net)', amount: '', freq: 'monthly', payDay: '15', fromYm: '', toYm: '', growthPct: '' });
    if (!p.lines.some((l) => /bonus/i.test(l.label || ''))) p.lines.push({ id: 'seed-bonus', kind: 'income', label: 'Bonus (net)', amount: '', freq: 'yearly', month: '3', payDay: '15', fromYm: '', toYm: '', growthPct: '' });
  }
  return p;
}
const maint = () => ({ ...MAINT_DEFAULTS, ...plan().maintenance });
const hasMaint = () => { const m = maint(); return !!(m.startYm && num(m.band1Annual) > 0); };
const childName = () => (plan().child && plan().child.name) || 'your child';

// ---------- CPI ----------
function cpiSeries() {
  return { ...CPI_SEED, ...(plan().cpi.series || {}) };
}
function lastCpi() {
  const s = cpiSeries();
  const k = Object.keys(s).sort().pop();
  return { ym: k, value: s[k] };
}
// A month with no published figure is extrapolated from the latest one at
// the forecast rate, and flagged so the UI can say it is an estimate.
function cpiAt(ym) {
  const s = cpiSeries();
  if (s[ym] != null) return { value: s[ym], estimate: false };
  const last = lastCpi();
  const months = ymDiff(last.ym, ym);
  const rate = num(maint().cpiForecastPct, 2.5) / 100;
  return { value: last.value * Math.pow(1 + rate, months / 12), estimate: true };
}

async function refreshCpi({ force = false } = {}) {
  const c = plan().cpi;
  const age = c.fetchedAt ? Date.now() - new Date(c.fetchedAt).getTime() : Infinity;
  if (!force && age < 7 * 864e5) return false;
  try {
    const res = await fetch(CPI_URL, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`ONS ${res.status}`);
    const j = await res.json();
    const series = {};
    (j.months || []).forEach((m) => {
      const [y, mon] = String(m.date || '').split(' ');
      if (Number(y) >= 2023 && MONTHS[mon] && isFinite(Number(m.value))) series[`${y}-${MONTHS[mon]}`] = Number(m.value);
    });
    if (!Object.keys(series).length) throw new Error('no months in the ONS reply');
    c.series = series;
    c.fetchedAt = new Date().toISOString();
    c.error = '';
    queueSave();
    return true;
  } catch (err) {
    c.error = String(err.message || err);
    c.fetchedAt = new Date().toISOString(); // don't retry on every render
    return false;
  }
}

// ---------- Maintenance ----------
// Every September variation from 2025: {ym, pct, from:{ym,value}, to:{ym,value,estimate}}.
function maintenanceVariations(untilYm) {
  const m = maint();
  const out = [];
  if (!hasMaint()) return out;
  const firstYear = Number(m.startYm.slice(0, 4)) + 1;
  const lastYear = Number(untilYm.slice(0, 4));
  for (let y = firstYear; y <= lastYear; y++) {
    const fromYm = `${y - 1}-06`;
    const toYm = `${y}-06`;
    const a = cpiAt(fromYm);
    const b = cpiAt(toYm);
    const pct = Math.max(0, (b.value / a.value - 1) * 100);
    out.push({ ym: `${y}-09`, pct, from: { ym: fromYm, value: a.value, estimate: a.estimate }, to: { ym: toYm, value: b.value, estimate: b.estimate } });
  }
  return out;
}

function maintenanceForMonth(ym, variations) {
  const m = maint();
  if (!hasMaint() || !m.enabled || ym < m.startYm || (m.endYm && ym > m.endYm)) return { amount: 0, detail: '' };
  let band = 'Band 1';
  let annual = num(m.band1Annual);
  if (m.band1LastYm && ym > m.band1LastYm && num(m.band2Annual) > 0) { band = 'Band 2'; annual = num(m.band2Annual); }
  if (m.secondaryStartYm && ym >= m.secondaryStartYm && num(m.band3Annual) > 0) { band = 'Band 3 (secondary)'; annual = num(m.band3Annual); }
  let factor = 1;
  let estimate = false;
  (variations || maintenanceVariations(ym)).forEach((v) => {
    if (v.ym > ym) return;
    if (!m.indexAllBands && band !== 'Band 1') return;
    factor *= 1 + v.pct / 100;
    if (v.to.estimate) estimate = true;
  });
  const amount = (annual * factor) / 12;
  return {
    amount,
    estimate,
    detail: `${band}: ${gbp(annual)}/yr × CPI ${factor.toFixed(4)} = ${gbp(annual * factor)}/yr${estimate ? ' (uses forecast CPI)' : ''}`,
  };
}

// ---------- Balance transfers ----------
function balanceTransfers() {
  const out = [];
  (data.financeAccounts || []).forEach((a) => {
    if (a.accountType !== 'Credit card' || a.closeDate) return;
    (a.balanceTransfers || []).forEach((bt) => {
      if (num(bt.amount) > 0) out.push({ account: a, bt });
    });
  });
  return out;
}

// Month-by-month minimum payments on one transfer, then the lump sum in
// the 0% end month. Starts from the recorded outstanding figure if there
// is one, otherwise from the transferred amount in the transfer's month.
function btSchedule(account, bt) {
  const o = plan().cards[bt.id] || {};
  const pct = num(o.minPct, num(account.minRepaymentPct, 1));
  const floor = num(o.floor, 5);
  const lumpAtEnd = o.lumpAtEnd !== false;
  let startYm = ymOf(bt.date) || ymOf(todayStr());
  let bal = num(bt.amount);
  if (num(o.outstanding) > 0 && o.asOf) { bal = num(o.outstanding); startYm = ymOf(o.asOf); }
  const endYm = ymOf(bt.dealEndDate);
  const rows = [];
  if (!endYm) return { rows, pct, floor, endYm: '', note: 'No 0% end date' };
  let ym = ymAdd(startYm, 1);
  let guard = 0;
  while (bal > 0.005 && ym <= endYm && guard++ < 600) {
    let pay = Math.min(bal, Math.max(bal * pct / 100, floor));
    let lump = 0;
    if (ym === endYm && lumpAtEnd) { lump = bal - pay; pay = bal; }
    bal -= pay;
    rows.push({ ym, payment: pay, lump, balance: bal });
    ym = ymAdd(ym, 1);
  }
  return { rows, pct, floor, endYm, left: bal };
}

function cardsForMonth(ym, schedules) {
  let amount = 0;
  const parts = [];
  schedules.forEach((s) => {
    const r = s.rows.find((x) => x.ym === ym);
    if (!r) return;
    amount += r.payment;
    parts.push(`${accountLabel(s.account)}: ${gbp(r.payment)}${r.lump ? ` incl. ${gbp(r.lump)} lump sum` : ''}`);
  });
  return { amount, detail: parts.join('\n') };
}

// ---------- Typed lines ----------
function linesForMonth(ym, kind) {
  let amount = 0;
  const parts = [];
  plan().lines.forEach((l) => {
    if (l.kind !== kind) return;
    if (l.fromYm && ym < l.fromYm) return;
    if (l.toYm && ym > l.toYm) return;
    let a = num(l.amount);
    if (l.freq === 'annual') a /= 12;
    if (l.freq === 'once') a = ym === (l.fromYm || '') ? num(l.amount) : 0;
    // Once a year in a chosen month (a bonus): the whole amount that month,
    // or a twelfth every month when lumpy amounts are spread, or nothing
    // when the bonus is left out.
    if (l.freq === 'yearly') {
      const mode = lumpy();
      if (mode === 'nobonus' && kind === 'income') return;
      a = mode === 'spread' ? num(l.amount) / 12 : (Number(ym.slice(5, 7)) === (Number(l.month) || 3) ? num(l.amount) : 0);
    }
    const g = num(l.growthPct);
    if (g && l.freq !== 'once') a *= Math.pow(1 + g / 100, Math.max(0, ymDiff(l.fromYm || ymOf(todayStr()), ym)) / 12);
    if (!a) return;
    amount += a;
    parts.push(`${l.label || 'Untitled'}: ${gbp(a)}${l.payDay ? ` (paid on the ${ordinal(Number(l.payDay))})` : ''}`);
  });
  return { amount, detail: parts.join('\n') };
}

// ---------- Airbnb (your share) ----------
const monthEnd = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
function stepFactorAt(ym) {
  const steps = (plan().airbnbSteps || []).filter((x) => x.from && num(x.factor, NaN) >= 0).sort((a, b) => a.from.localeCompare(b.from));
  let f = 1; let from = '';
  steps.forEach((x) => { if (x.from.slice(0, 7) <= ym) { f = num(x.factor, 1); from = x.from; } });
  return { factor: f, from };
}
// Your share of what each listing earns in a month: everything on your own
// listings; on an owner's listing the gross minus what the owner keeps (their
// share, capped at their monthly cap where one applies).
function myShareOf(byListing, ym) {
  let mine = 0;
  byListing.forEach((gross, listingId) => {
    const listing = (data.airbnbListings || []).find((l) => l.id === listingId);
    if (!listing || lettingMod.isMyOwnListing(listing)) { mine += gross; return; }
    const rule = lettingMod.shareRuleAt(listing, monthEnd(ym));
    let ownerKeeps = lettingMod.splitAmountFor(listing, gross, monthEnd(ym));
    if (rule.capAmount != null) ownerKeeps = Math.min(ownerKeeps, rule.capAmount);
    mine += Math.max(0, gross - ownerKeeps);
  });
  return mine;
}
// First 12 months: stays already booked (by payout month) plus the booking
// model's projection for the free nights. After that: the same calendar
// month of the first year times the step-down factor in force.
function airbnbSeries(startYm, endYm) {
  const out = new Map();
  airbnbError = '';
  if (!lettingMod) { airbnbError = 'Airbnb figures are not loaded yet.'; return out; }
  try {
    const firstEnd = ymAdd(startYm, 11);
    const booked = new Map(); const projected = new Map();
    const add = (map, ym, listingId, amt) => { if (!map.has(ym)) map.set(ym, new Map()); const m = map.get(ym); m.set(listingId, (m.get(listingId) || 0) + amt); };
    (data.airbnbReservations || []).forEach((r) => {
      if (r.status === 'cancelled' || !(Number(r.income) > 0)) return;
      const ym = ymOf(lettingMod.payoutDateFor(r) || r.checkin);
      if (ym < startYm || ym > firstEnd) return;
      add(booked, ym, r.listingId, Number(r.income));
    });
    if (projMod) {
      const p = projMod.latestProjection();
      if (p) {
        const roomListing = new Map();
        (lettingMod.nightRateRooms() || []).forEach((room) => {
          const ids = room.listingIds || [];
          const owner = ids.find((id) => { const l = (data.airbnbListings || []).find((x) => x.id === id); return l && !lettingMod.isMyOwnListing(l); });
          roomListing.set(room.key, owner || ids[0]);
        });
        for (let ym = startYm; ym <= firstEnd; ym = ymAdd(ym, 1)) {
          const pm = projMod.projectedMonthNow(p, ym);
          Object.entries(pm.rooms || {}).forEach(([key, r]) => { if (r.income > 0) add(projected, ym, roomListing.get(key) || key, r.income); });
        }
      }
    }
    const base = new Map();
    for (let ym = startYm; ym <= firstEnd && ym <= endYm; ym = ymAdd(ym, 1)) {
      const b = booked.has(ym) ? myShareOf(booked.get(ym), ym) : 0;
      const pr = projected.has(ym) ? myShareOf(projected.get(ym), ym) : 0;
      base.set(ym.slice(5, 7), b + pr);
      out.set(ym, { amount: b + pr, detail: `Your share — booked ${gbp(b)}, projected ${gbp(pr)}` });
    }
    // Fill the first year's months up to firstEnd even beyond the horizon, for the extrapolation base.
    for (let ym = startYm; ym <= firstEnd; ym = ymAdd(ym, 1)) {
      if (base.has(ym.slice(5, 7))) continue;
      const b = booked.has(ym) ? myShareOf(booked.get(ym), ym) : 0;
      const pr = projected.has(ym) ? myShareOf(projected.get(ym), ym) : 0;
      base.set(ym.slice(5, 7), b + pr);
    }
    for (let ym = ymAdd(firstEnd, 1); ym <= endYm; ym = ymAdd(ym, 1)) {
      const b = base.get(ym.slice(5, 7)) || 0;
      const st = stepFactorAt(ym);
      out.set(ym, { amount: b * st.factor, detail: `Same month in the first year ${gbp(b)} × ${st.factor}${st.from ? ` (from ${st.from})` : ''}` });
    }
  } catch (err) {
    airbnbError = `Airbnb figures could not be worked out: ${err.message || err}`;
    console.warn('[moneyplan] airbnb', err);
  }
  return out;
}

// ---------- The month grid ----------
function horizonEnd(startYm) {
  const h = plan().view.horizon || '60';
  if (h === 'end') return maint().endYm || ymAdd(startYm, 119);
  return ymAdd(startYm, Number(h) - 1);
}

function buildMonths() {
  const v = plan().view;
  const startYm = ymOf(todayStr());
  const endYm = horizonEnd(startYm);
  const variations = maintenanceVariations(endYm);
  const schedules = balanceTransfers().map(({ account, bt }) => ({ account, bt, ...btSchedule(account, bt) }));
  const mortgages = (data.financeAccounts || []).filter((a) => a.accountType === 'Mortgage' && !a.closeDate && a.mortgage);
  const mortSched = mortgageMod ? mortgages.map((a) => { try { return { a, rows: mortgageMod.mortgageSchedule(a, startYm, endYm) || [] }; } catch (e) { return { a, rows: [] }; } }) : [];
  const airbnb = v.airbnb !== false ? airbnbSeries(startYm, endYm) : new Map();
  const months = [];
  for (let ym = startYm; ym <= endYm; ym = ymAdd(ym, 1)) {
    const cells = {};
    const det = {};
    const inc = linesForMonth(ym, 'income');
    cells.income = inc.amount; det.income = inc.detail;
    const ab = airbnb.get(ym) || { amount: 0, detail: airbnbError };
    cells.airbnb = ab.amount; det.airbnb = ab.detail;
    const mt = maintenanceForMonth(ym, variations);
    cells.maintenance = mt.amount; det.maintenance = mt.detail;
    let fee = { amount: 0, label: '', detail: '' };
    if (feesMod) { try { fee = feesMod.schoolFeesForMonth(ym, { mode: lumpy() === 'spread' ? 'smoothed' : 'cash' }) || fee; } catch (e) { /* keep zero */ } }
    cells.fees = num(fee.amount); det.fees = [fee.label, fee.detail].filter(Boolean).join(' — ');
    let mort = 0; const mp = [];
    mortSched.forEach(({ a, rows }) => { const r = rows.find((x) => x.ym === ym); if (r) { mort += num(r.payment); mp.push(`${accountLabel(a)}: ${gbp(r.payment)}${r.ratePct != null ? ` at ${Number(r.ratePct).toFixed(2)}%` : ''}`); } });
    cells.mortgage = mort; det.mortgage = mp.join('\n');
    const cd = cardsForMonth(ym, schedules);
    cells.cards = cd.amount; det.cards = cd.detail;
    const ot = linesForMonth(ym, 'outgoing');
    cells.other = ot.amount; det.other = ot.detail;
    months.push({ ym, cells, det, estimate: mt.estimate });
  }
  return { months, variations, schedules, mortgages };
}

function netOf(cells) {
  return activeCats().reduce((n, c) => n + c.sign * (cells[c.key] || 0), 0);
}
function average(rows) {
  const cells = {};
  activeCats().forEach((c) => { cells[c.key] = rows.reduce((n, r) => n + (r.cells[c.key] || 0), 0) / (rows.length || 1); });
  return cells;
}

// ---------- Rendering ----------
function cellsHtml(cells, prev, det) {
  const tds = activeCats().map((c) => {
    const v = cells[c.key] || 0;
    const p = prev ? prev[c.key] || 0 : null;
    let step = '';
    if (p != null && Math.max(v, p) > 20 && Math.abs(v - p) / Math.max(v, p, 1) >= 0.05) {
      step = v > p ? ' <span class="mp-step up" title="Up on the row above">▲</span>' : ' <span class="mp-step down" title="Down on the row above">▼</span>';
    }
    const title = det && det[c.key] ? ` title="${escapeHtml(det[c.key])}"` : '';
    return `<td class="rs-num"${title}>${v ? gbp(v) : '<span class="mp-zero">–</span>'}${step}</td>`;
  }).join('');
  const net = netOf(cells);
  return `${tds}<td class="rs-num mp-net ${net < 0 ? 'neg' : 'pos'}">${net < 0 ? '−' : ''}${gbp(Math.abs(net))}</td>`;
}

function tableHtml(months) {
  const open = plan().view.open || {};
  const years = [...new Set(months.map((m) => m.ym.slice(0, 4)))];
  let prev = null;
  const rows = [];
  years.forEach((y) => {
    const yRows = months.filter((m) => m.ym.startsWith(y));
    const yCells = average(yRows);
    const yOpen = !!open[y];
    rows.push(`<tr class="mp-row lvl-0" data-mp-toggle="${y}" tabindex="0"><th scope="row"><span class="mp-caret">${yOpen ? '▾' : '▸'}</span>${y}${yRows.length < 12 ? ` <span class="mp-sub">${yRows.length} mo</span>` : ''}</th>${cellsHtml(yCells, yOpen ? null : prev, null)}</tr>`);
    if (!yOpen) { prev = yCells; return; }
    const qs = [...new Set(yRows.map((m) => quarterOf(m.ym)))];
    qs.forEach((q) => {
      const qRows = yRows.filter((m) => quarterOf(m.ym) === q);
      const qCells = average(qRows);
      const qOpen = !!open[q];
      rows.push(`<tr class="mp-row lvl-1" data-mp-toggle="${q}" tabindex="0"><th scope="row"><span class="mp-caret">${qOpen ? '▾' : '▸'}</span>${q.slice(5)} ${y}</th>${cellsHtml(qCells, qOpen ? null : prev, null)}</tr>`);
      if (!qOpen) { prev = qCells; return; }
      qRows.forEach((m) => {
        rows.push(`<tr class="mp-row lvl-2"><th scope="row">${ymLabel(m.ym)}${m.estimate ? ' <span class="mp-sub" title="Uses forecast CPI">est.</span>' : ''}</th>${cellsHtml(m.cells, prev, m.det)}</tr>`);
        prev = m.cells;
      });
    });
  });
  return `<div class="mp-table-wrap"><table class="rs-table mp-table">
<thead><tr><th>Period <span class="mp-sub">(per month)</span></th>${activeCats().map((c) => `<th class="rs-num"><span class="mp-key" style="background:${c.colour}"></span>${c.label}</th>`).join('')}<th class="rs-num">Net</th></tr></thead>
<tbody>${rows.join('')}</tbody></table></div>`;
}

// A round axis step: 1, 2, 2.5 or 5 times a power of ten.
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1))));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * p) return m * p;
  return 10 * p;
}
const gbpShort = (n) => (n >= 1000 ? `£${(n / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1 })}k` : gbp(n));

// Stacked outgoings per year (average per month) with income as a tick;
// each bar's total and each year's income are printed on the chart.
function chartHtml(months) {
  const years = [...new Set(months.map((m) => m.ym.slice(0, 4)))];
  const showAirbnb = plan().view.airbnb !== false;
  const data2 = years.map((y) => {
    const cells = average(months.filter((m) => m.ym.startsWith(y)));
    return { y, cells, out: OUT_CATS.reduce((n, c) => n + (cells[c.key] || 0), 0), inc: (cells.income || 0) + (showAirbnb ? cells.airbnb || 0 : 0) };
  });
  const top = Math.max(1, ...data2.map((d) => Math.max(d.out, d.inc)));
  const stepV = niceStep(top / 4);
  // Headroom so the top label never sits on the frame.
  const maxV = Math.ceil((top * 1.08) / stepV) * stepV;
  const W = 720; const H = 210; const padL = 58; const padB = 22; const padT = 18;
  const plotH = H - padB - padT;
  const bw = Math.min(46, ((W - padL - 8) / data2.length) - 6);
  const step = (W - padL - 8) / data2.length;
  const yScale = (v) => padT + plotH - (v / maxV) * plotH;
  const ticks = [];
  for (let t = 0; t <= maxV + 0.5; t += stepV) ticks.push(t);
  const grid = ticks.map((t) => `<line x1="${padL}" x2="${W - 4}" y1="${yScale(t)}" y2="${yScale(t)}" class="mp-grid"/><text x="${padL - 6}" y="${yScale(t) + 4}" text-anchor="end" class="mp-axis">${gbp(t)}</text>`).join('');
  const bars = data2.map((d, i) => {
    const x = padL + i * step + (step - bw) / 2;
    let acc = 0;
    const segs = OUT_CATS.map((c) => {
      const v = d.cells[c.key] || 0;
      if (!v) return '';
      const y1 = yScale(acc + v); const y0 = yScale(acc); acc += v;
      return `<rect x="${x}" y="${y1}" width="${bw}" height="${Math.max(0, y0 - y1 - 1)}" fill="${c.colour}"><title>${d.y} ${c.label}: ${gbp(v)}/mo</title></rect>`;
    }).join('');
    const yTop = yScale(d.out);
    const total = d.out ? `<text x="${x + bw / 2}" y="${yTop - 4}" text-anchor="middle" class="mp-total">${gbpShort(d.out)}</text>` : '';
    let inc = '';
    if (d.inc) {
      const yi = yScale(d.inc);
      // Above the tick, unless that would sit on the bar's own total.
      const ly = Math.abs(yi - 4 - (yTop - 4)) < 12 ? yi + 12 : yi - 4;
      inc = `<line x1="${x - 4}" x2="${x + bw + 4}" y1="${yi}" y2="${yi}" class="mp-income"><title>${d.y} income: ${gbp(d.inc)}/mo</title></line><text x="${x + bw / 2}" y="${ly}" text-anchor="middle" class="mp-inc-label">${gbpShort(d.inc)}</text>`;
    }
    return `${segs}${total}${inc}<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle" class="mp-axis">${d.y}</text>`;
  }).join('');
  const legend = activeCats().map((c) => `<span class="mp-legend-item"><span class="mp-key${c.sign > 0 ? ' line' : ''}" style="background:${c.colour}"></span>${c.label}</span>`).join('');
  return `<figure class="mp-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Average monthly outgoings by year, stacked by kind, with income${showAirbnb ? ' including Airbnb' : ''} marked">${grid}${bars}</svg><figcaption class="mp-legend">${legend}<span class="mp-sub">Average per month in each year: bar = outgoings, line = income${showAirbnb ? ' incl. Airbnb' : ''}.</span></figcaption></figure>`;
}

function airbnbStepsHtml() {
  const steps = plan().airbnbSteps || [];
  const rows = steps.map((x) => `<tr><td><input type="date" class="settings-input mp-in" data-mp-step="${x.id}:from" value="${escapeHtml(x.from || '')}"></td><td><input type="number" step="0.05" min="0" class="settings-input mp-in sm" data-mp-step="${x.id}:factor" value="${escapeHtml(String(x.factor ?? ''))}"></td><td><button type="button" class="sync-btn sm inline" data-mp-step-remove="${x.id}" title="Remove this step">✕</button></td></tr>`).join('');
  return `<details class="mp-fold" id="money-plan-airbnb"><summary>Airbnb after the first year — ${steps.length ? [...steps].filter((x) => x.from).sort((a, b) => a.from.localeCompare(b.from)).map((x) => `${Math.round(num(x.factor) * 100)}% from ${ymLabel(x.from.slice(0, 7))}`).join(', then ') : '100% of the first year'}</summary>
<div class="settings-note">The next 12 months come from real bookings plus the booking model. Beyond that there's nothing to go on, so each later month is a share of the same month in that first year: e.g. 50% from Jan 2028 means each month is half its first-year figure.</div>
${airbnbError ? `<div class="settings-note">${escapeHtml(airbnbError)}</div>` : ''}
${steps.length ? `<table class="rs-table mp-small"><thead><tr><th>From</th><th>Share of first year (0.5 = 50%)</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : ''}
<div class="sync-row" style="margin-top:8px;"><button type="button" class="sync-btn sm inline" data-mp-step-add="1">Add step</button></div>
</details>`;
}

function maintenanceEditorHtml(variations) {
  const m = maint();
  const varRows = variations.map((v) => `<tr><td>${ymLabel(v.ym)}</td><td class="rs-num">${v.from.value.toFixed(1)}${v.from.estimate ? '*' : ''} (${ymLabel(v.from.ym)})</td><td class="rs-num">${v.to.value.toFixed(1)}${v.to.estimate ? '*' : ''} (${ymLabel(v.to.ym)})</td><td class="rs-num">+${v.pct.toFixed(2)}%</td></tr>`).join('');
  const now = maintenanceForMonth(ymOf(todayStr()), variations);
  const c = plan().cpi;
  const last = lastCpi();
  const field = (key, label, type = 'number', extra = '') => `<label class="settings-note mp-field">${label}<input type="${type}" class="settings-input" data-mp-maint="${key}" value="${escapeHtml(String(m[key] ?? ''))}" ${extra}></label>`;
  if (!hasMaint()) {
    return `<details class="mp-fold" id="money-plan-maintenance" open><summary>Maintenance — not loaded</summary>
<div class="settings-note">The maintenance terms are kept out of this app's public code. Load your private details file once and they sync (encrypted) to your other devices.</div>
<div class="sync-row">${privateImportHtml('moneyplan')}</div></details>`;
  }
  return `<details class="mp-fold" id="money-plan-maintenance"><summary>Maintenance — ${gbp(now.amount)} this month</summary>
<div class="settings-note">Paid monthly in advance, stepping down on the dates below (the last when ${escapeHtml(childName())} starts secondary school), and uplifted by CPI each September. School fees are a separate line.</div>
<div class="sync-row mp-fields">
${field('band1Annual', 'First rate £/yr')}
${field('band1LastYm', 'Last month at that rate', 'month')}
${field('band2Annual', 'Then £/yr')}
${field('band3Annual', 'From secondary £/yr')}
${field('secondaryStartYm', 'Secondary starts', 'month')}
${field('endYm', 'Last payment', 'month')}
${field('cpiForecastPct', 'CPI forecast %/yr', 'number', 'step="0.1"')}
<label class="settings-note mp-field mp-check"><input type="checkbox" data-mp-maint="indexAllBands" ${m.indexAllBands ? 'checked' : ''}> Carry the CPI uplift into the later bands</label>
</div>
<table class="rs-table mp-small"><thead><tr><th>Variation</th><th class="rs-num">CPI from</th><th class="rs-num">CPI to</th><th class="rs-num">Uplift</th></tr></thead><tbody>${varRows}</tbody></table>
<div class="sync-row">${privateImportHtml('moneyplan')}</div>
<div class="settings-note">CPI index (ONS D7BT) known to ${escapeHtml(ymLabel(last.ym))}; * is forecast at ${num(m.cpiForecastPct, 2.5)}% a year. ${c.error ? `Last refresh failed: ${escapeHtml(c.error)}. ` : ''}<button type="button" class="sync-btn sm inline" id="money-plan-cpi-refresh">Refresh CPI</button></div>
</details>`;
}

function cardsEditorHtml(schedules) {
  if (!schedules.length) {
    return `<details class="mp-fold"><summary>Balance transfers — none recorded</summary><div class="settings-note">Add a balance transfer on a credit card in <span class="inline-goto-link" data-goto-tab="finances" data-goto-target="#accounts-panel">Accounts</span>, with its 0% end date, and its repayments appear here.</div></details>`;
  }
  const rows = schedules.map((s) => {
    const o = plan().cards[s.bt.id] || {};
    const first = s.rows[0];
    const last = s.rows[s.rows.length - 1];
    return `<tr>
<td><span class="inline-goto-link" data-mp-account="${escapeHtml(s.account.id)}">${escapeHtml(accountLabel(s.account))}</span><div class="mp-sub">${gbp(num(s.bt.amount))} moved ${escapeHtml(s.bt.date || '')}</div></td>
<td><input type="number" class="settings-input mp-in" data-mp-card="${escapeHtml(s.bt.id)}:outstanding" value="${escapeHtml(String(o.outstanding ?? ''))}" placeholder="${gbp(num(s.bt.amount))}" title="What is left on this transfer now, from the latest statement"></td>
<td><input type="date" class="settings-input mp-in" data-mp-card="${escapeHtml(s.bt.id)}:asOf" value="${escapeHtml(o.asOf || '')}" title="Statement date of that figure"></td>
<td><input type="number" step="0.1" class="settings-input mp-in sm" data-mp-card="${escapeHtml(s.bt.id)}:minPct" value="${escapeHtml(String(o.minPct ?? ''))}" placeholder="${s.pct}" title="Minimum repayment % of the balance (defaults to the card's own)"></td>
<td><input type="number" class="settings-input mp-in sm" data-mp-card="${escapeHtml(s.bt.id)}:floor" value="${escapeHtml(String(o.floor ?? ''))}" placeholder="${s.floor}" title="Minimum payment in pounds, whichever is higher"></td>
<td class="rs-num">${first ? gbp(first.payment) : '–'}</td>
<td class="rs-num">${s.endYm ? escapeHtml(ymLabel(s.endYm)) : 'No end date'}</td>
<td class="rs-num">${last && last.lump ? gbp(last.lump) : '–'}</td>
</tr>`;
  }).join('');
  const total = schedules.reduce((n, s) => n + (s.rows[0] ? s.rows[0].payment : 0), 0);
  return `<details class="mp-fold" id="money-plan-cards"><summary>Balance transfers — ${gbp(total)} next month</summary>
<div class="settings-note">Each month pays the minimum % of what is left (or the pound minimum if higher), so the payment shrinks as the balance does; whatever is left is paid off in one go in the month the 0% ends.</div>
<div class="mp-table-wrap"><table class="rs-table mp-small"><thead><tr><th>Card</th><th>Left now £</th><th>As of</th><th>Min %</th><th>Min £</th><th class="rs-num">Next payment</th><th class="rs-num">0% ends</th><th class="rs-num">Lump sum</th></tr></thead><tbody>${rows}</tbody></table></div>
</details>`;
}

function linesEditorHtml() {
  const lines = plan().lines;
  const rows = lines.map((l) => `<tr>
<td><select class="mini" data-mp-line="${l.id}:kind"><option value="income" ${l.kind === 'income' ? 'selected' : ''}>Income</option><option value="outgoing" ${l.kind === 'outgoing' ? 'selected' : ''}>Outgoing</option></select></td>
<td><input class="settings-input mp-in" list="money-plan-line-names" data-mp-line="${l.id}:label" value="${escapeHtml(l.label || '')}"></td>
<td><input type="number" class="settings-input mp-in sm" data-mp-line="${l.id}:amount" value="${escapeHtml(String(l.amount ?? ''))}"></td>
<td><select class="mini" data-mp-line="${l.id}:freq">${[['monthly', 'a month'], ['yearly', 'once a year in'], ['annual', 'a year, spread'], ['once', 'once']].map(([v, t]) => `<option value="${v}" ${l.freq === v ? 'selected' : ''}>${t}</option>`).join('')}</select>${l.freq === 'yearly' ? `<select class="mini" data-mp-line="${l.id}:month">${MONTH_NAMES.map((mn, i) => `<option value="${i + 1}" ${(Number(l.month) || 3) === i + 1 ? 'selected' : ''}>${mn}</option>`).join('')}</select>` : ''}</td>
<td><select class="mini" data-mp-line="${l.id}:payDay" title="Day of the month it is paid"><option value="">–</option>${Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}" ${Number(l.payDay) === i + 1 ? 'selected' : ''}>${ordinal(i + 1)}</option>`).join('')}</select></td>
<td><input type="month" class="settings-input mp-in" data-mp-line="${l.id}:fromYm" value="${escapeHtml(l.fromYm || '')}"></td>
<td><input type="month" class="settings-input mp-in" data-mp-line="${l.id}:toYm" value="${escapeHtml(l.toYm || '')}"></td>
<td><input type="number" step="0.1" class="settings-input mp-in sm" data-mp-line="${l.id}:growthPct" value="${escapeHtml(String(l.growthPct ?? ''))}" title="Yearly growth %, e.g. a pay rise"></td>
<td><button type="button" class="sync-btn sm inline" data-mp-line-remove="${l.id}" title="Remove this line">✕</button></td>
</tr>`).join('');
  return `<details class="mp-fold" id="money-plan-lines" ${lines.length ? '' : 'open'}><summary>Income and other outgoings — ${lines.length} line${lines.length === 1 ? '' : 's'}</summary>
<div class="settings-note">Salary, bonus, other income and any regular outgoing not covered above. Leave the dates blank for "from now, no end".</div>
<datalist id="money-plan-line-names"><option value="Salary (net)"><option value="Bonus (net)"><option value="Airbnb income"><option value="Council tax"><option value="Service charge"><option value="Utilities"><option value="Insurance"><option value="Childcare"><option value="Car"><option value="Food and household"></datalist>
${lines.length ? `<div class="mp-table-wrap"><table class="rs-table mp-small"><thead><tr><th>Kind</th><th>Name</th><th>£</th><th>How often</th><th>Paid on</th><th>From</th><th>To</th><th>Growth %</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
<div class="sync-row" style="margin-top:8px;"><button type="button" class="sync-btn sm inline" data-mp-line-add="income">Add income</button><button type="button" class="sync-btn sm inline" data-mp-line-add="outgoing">Add outgoing</button></div>
</details>`;
}

function sourcesHtml(mortgages) {
  const feeNote = feesMod
    ? `School fees come from the fee table in <span class="inline-goto-link" data-goto-tab="family" data-goto-target="#school-calendar-panel">School calendar</span>.`
    : 'School fees will show once the fee table has loaded.';
  const mortNote = mortgages.length
    ? `Mortgage from ${mortgages.map((a) => `<span class="inline-goto-link" data-mp-account="${escapeHtml(a.id)}">${escapeHtml(accountLabel(a))}</span>`).join(', ')}.`
    : 'No mortgage set up yet: open your Mortgage account in <span class="inline-goto-link" data-goto-tab="finances" data-goto-target="#accounts-panel">Accounts</span> and fill in its sub-accounts.';
  return `<div class="settings-note">${feeNote} ${mortNote}</div>`;
}

function renderMoneyPlan() {
  const root = document.getElementById('money-plan-body');
  if (!root) return;
  const p = plan();
  const v = p.view;
  if (!v.open) {
    const y = todayStr().slice(0, 4);
    v.open = { [y]: true, [quarterOf(ymOf(todayStr()))]: true };
  }
  const { months, variations, schedules, mortgages } = buildMonths();
  const chip = (attr, value, label, cur) => `<button type="button" class="pick-chip${cur === value ? ' active' : ''}" data-${attr}="${value}">${label}</button>`;
  const first12 = months.slice(0, 12);
  const avgNet = first12.reduce((n, m) => n + netOf(m.cells), 0) / (first12.length || 1);
  const badge = document.getElementById('money-plan-net');
  if (badge) badge.textContent = `${avgNet < 0 ? '−' : '+'}${gbp(Math.abs(avgNet))}/mo next 12 months`;
  root.innerHTML = `
<div class="sync-row mp-controls" style="align-items:center;flex-wrap:wrap;gap:6px;">
<span class="settings-note" style="margin:0;">Show</span>${HORIZONS.map((h) => chip('mp-horizon', h.value, h.label, v.horizon || '60')).join('')}
<span class="settings-note" style="margin:0 0 0 10px;" title="Bonus and school fees">Lumpy amounts</span>${chip('mp-lumpy', 'paid', 'When paid', lumpy())}${chip('mp-lumpy', 'spread', 'Spread monthly', lumpy())}${chip('mp-lumpy', 'nobonus', 'Leave out bonus', lumpy())}
<label class="settings-note mp-check" style="margin:0 0 0 10px;display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" id="money-plan-airbnb-toggle" ${v.airbnb !== false ? 'checked' : ''}> Include Airbnb</label>
<span class="mp-spacer"></span>
<button type="button" class="sync-btn sm inline" id="money-plan-expand">All months</button>
<button type="button" class="sync-btn sm inline" id="money-plan-collapse">Years only</button>
</div>
${chartHtml(months)}
${tableHtml(months)}
<div class="mp-sub" style="margin:4px 0 10px;">Click a year or quarter to open it. ▲▼ mark a step of 5% or more on the row above. Hover a monthly figure for how it was worked out.</div>
${sourcesHtml(mortgages)}
${v.airbnb !== false ? airbnbStepsHtml() : ''}
${maintenanceEditorHtml(variations)}
${cardsEditorHtml(schedules)}
${linesEditorHtml()}`;
  bindPrivateImport(root, () => renderMoneyPlan());
}

function rerender() { queueSave(); renderMoneyPlan(); }

function bindMoneyPlan() {
  const root = document.getElementById('money-plan-body');
  if (!root || root.dataset.bound) return;
  root.dataset.bound = '1';
  const toggle = (key) => {
    const v = plan().view;
    v.open = v.open || {};
    v.open[key] = !v.open[key];
    rerender();
  };
  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-mp-toggle],[data-mp-horizon],[data-mp-fees],[data-mp-lumpy],[data-mp-step-add],[data-mp-step-remove],[data-mp-account],[data-mp-line-add],[data-mp-line-remove],#money-plan-expand,#money-plan-collapse,#money-plan-cpi-refresh');
    if (!t) return;
    const v = plan().view;
    if (t.dataset.mpToggle) return toggle(t.dataset.mpToggle);
    if (t.dataset.mpHorizon) { v.horizon = t.dataset.mpHorizon; return rerender(); }
    if (t.dataset.mpFees) { v.feesMode = t.dataset.mpFees; return rerender(); }
    if (t.dataset.mpLumpy) { v.lumpy = t.dataset.mpLumpy; return rerender(); }
    if (t.dataset.mpStepAdd) { plan().airbnbSteps.push({ id: uid(), from: '', factor: 0.5 }); return rerender(); }
    if (t.dataset.mpStepRemove) { plan().airbnbSteps = plan().airbnbSteps.filter((x) => x.id !== t.dataset.mpStepRemove); return rerender(); }
    if (t.dataset.mpAccount) return expandAccountRow(t.dataset.mpAccount);
    if (t.dataset.mpLineAdd) {
      plan().lines.push({ id: uid(), kind: t.dataset.mpLineAdd, label: '', amount: '', freq: 'monthly', fromYm: '', toYm: '', growthPct: '' });
      return rerender();
    }
    if (t.dataset.mpLineRemove) { plan().lines = plan().lines.filter((l) => l.id !== t.dataset.mpLineRemove); return rerender(); }
    if (t.id === 'money-plan-expand' || t.id === 'money-plan-collapse') {
      const open = {};
      if (t.id === 'money-plan-expand') buildMonths().months.forEach((m) => { open[m.ym.slice(0, 4)] = true; open[quarterOf(m.ym)] = true; });
      v.open = open;
      return rerender();
    }
    if (t.id === 'money-plan-cpi-refresh') {
      t.disabled = true; t.textContent = 'Refreshing…';
      refreshCpi({ force: true }).then(() => renderMoneyPlan());
    }
  });
  root.addEventListener('keydown', (e) => {
    const t = e.target.closest('[data-mp-toggle]');
    if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(t.dataset.mpToggle); }
  });
  // A date or month box fires 'change' as soon as a partly typed year makes
  // a valid date (0002...), and re-drawing then throws the cursor out. So
  // those boxes save quietly while focused and re-draw when you leave them.
  let pendingRender = false;
  root.addEventListener('focusout', (e) => {
    if (pendingRender && /^(date|month)$/.test(e.target.type || '')) { pendingRender = false; rerender(); }
  });
  const later = (t) => {
    if (/^(date|month)$/.test(t.type || '') && document.activeElement === t) { pendingRender = true; queueSave(); return true; }
    return false;
  };
  root.addEventListener('change', (e) => {
    const t = e.target;
    const p = plan();
    if (t.id === 'money-plan-airbnb-toggle') { p.view.airbnb = t.checked; return rerender(); }
    if (t.dataset.mpStep) {
      const [id, field] = t.dataset.mpStep.split(':');
      const x = p.airbnbSteps.find((y) => y.id === id);
      if (x) { x[field] = field === 'factor' ? t.value : t.value; if (!later(t)) rerender(); }
      return;
    }
    if (t.dataset.mpMaint) {
      p.maintenance[t.dataset.mpMaint] = t.type === 'checkbox' ? t.checked : t.value;
      if (!later(t)) rerender();
      return;
    }
    if (t.dataset.mpCard) {
      const [id, field] = t.dataset.mpCard.split(':');
      p.cards[id] = { ...(p.cards[id] || {}), [field]: t.value };
      if (!later(t)) rerender();
      return;
    }
    if (t.dataset.mpLine) {
      const [id, field] = t.dataset.mpLine.split(':');
      const l = p.lines.find((x) => x.id === id);
      if (l) { l[field] = t.value; if (!later(t)) rerender(); }
    }
  });
}

async function loadModules() {
  if (modsLoading) return;
  modsLoading = true;
  const [f, m, lm, pm] = await Promise.all([
    import('./schoolfees.js').catch((e) => { console.warn('[moneyplan] school fees module unavailable', e); return null; }),
    import('./mortgage.js').catch((e) => { console.warn('[moneyplan] mortgage module unavailable', e); return null; }),
    import('./letting.js').catch((e) => { console.warn('[moneyplan] letting module unavailable', e); return null; }),
    import('./bookingprojection.js').catch((e) => { console.warn('[moneyplan] booking projection unavailable', e); return null; }),
  ]);
  feesMod = f; mortgageMod = m; lettingMod = lm; projMod = pm;
  renderMoneyPlan();
}

function initMoneyPlan() {
  bindMoneyPlan();
  loadModules();
  refreshCpi().then((changed) => { if (changed) renderMoneyPlan(); });
}

export { renderMoneyPlan, initMoneyPlan, maintenanceForMonth, maintenanceVariations, btSchedule, cpiAt, buildMonths };
