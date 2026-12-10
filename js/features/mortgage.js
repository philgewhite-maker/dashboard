// Mortgage forecast: sub-accounts on a Mortgage finance account, what
// happens when each fix ends (the lender's SVR), an optional replacement
// deal (fixed or a Bank Rate tracker), and the Bank Rate path a tracker
// or SVR follows (history, then a projection on MPC dates).
//
// Data lives on the Mortgage finance account itself, as a.mortgage:
//   { lender, svrPct, svrAsOf, svrFrom, svrFollowsBankRate,
//     subAccounts: [{id, label, type: 'repayment'|'interest-only', balance,
//                    asOf, ratePct, fixedUntil, termEnd, monthlyPayment}],
//     replacement: {enabled, startDate, kind: 'fixed'|'tracker', ratePct,
//                   marginPct, fixedMonths, feeGbp, applyTo: 'all'|[ids]} }
// Bank Rate overrides (a live refresh, the projection moves) live in
// data.moneyPlan.baseRate: {history, projection, moves, projectionSource,
// updatedAt}.
//
// The maths, kept simple enough to check by hand:
// - Each month is costed at the rate in force on the 1st of that month.
// - Balance is as of `asOf`, and payments start the month AFTER it.
// - Repayment parts pay the standard annuity over the months left to
//   termEnd, recomputed every month (so a rate change re-prices the
//   payment the way a lender does). A fixed-phase monthlyPayment, if
//   entered, is used as typed while the fix lasts.
// - Interest-only parts pay balance × rate / 12, and the whole balance
//   falls due in the termEnd month (flagged `lump`).
// - Interest is monthly (rate / 12), not the lender's daily calculation,
//   so expect pennies-to-pounds differences from a statement.
// - SVR: if "follows Bank Rate" is on, SVR = entered SVR + (Bank Rate 45
//   days earlier − Bank Rate on the SVR's as-of date). Halifax passed the
//   Dec 2025 cut on about six weeks later.
// - Tracker: Bank Rate on the 1st + margin. A fixed replacement reverts to
//   SVR after fixedMonths (blank = stays fixed to the end).
import { data, queueSave } from '../state.js';
import { uid, escapeHtml, todayStr, dateStrAdd } from '../utils.js';
import {
  BANK_RATE_HISTORY, BANK_RATE_HISTORY_SOURCE, MPC_DATES, MPC_DATES_SOURCE,
  DEFAULT_PROJECTION, HALIFAX_SVR_DEFAULT, HALIFAX_SVR_OLD_SEEDS, SUGGESTED_REPLACEMENT,
} from '../data/bankrate.js';

const SVR_LAG_DAYS = 45;
const openBankRate = new Set(); // which accounts' Bank Rate fold is open, kept across re-renders
const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => { const n = Number(v); return v === '' || v == null || !isFinite(n) ? null : n; };
const ymOf = (d) => String(d || '').slice(0, 7);
const ymAdd = (ym, k) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) + k; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const ymDiff = (a, b) => { const [ay, am] = a.split('-').map(Number); const [by, bm] = b.split('-').map(Number); return (by * 12 + bm) - (ay * 12 + am); };
const money = (n) => `£${Math.round(n).toLocaleString('en-GB')}`;
const monthShort = (ym) => new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
const dateLong = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

// ---- Bank Rate ------------------------------------------------------------

function baseRateStore() {
  if (!data.moneyPlan || typeof data.moneyPlan !== 'object') data.moneyPlan = {};
  if (!data.moneyPlan.baseRate || typeof data.moneyPlan.baseRate !== 'object') data.moneyPlan.baseRate = {};
  return data.moneyPlan.baseRate;
}

// History: a live refresh replaces the seed only when it reaches at least
// as far forward as the seed does (a partial or stale fetch never wins).
function rateHistory() {
  const st = baseRateStore();
  const live = Array.isArray(st.history) ? st.history.filter((h) => h && h.date && isFinite(Number(h.rate))) : [];
  const seedLast = BANK_RATE_HISTORY[BANK_RATE_HISTORY.length - 1].date;
  if (live.length && live[live.length - 1].date >= seedLast) return live;
  return BANK_RATE_HISTORY;
}

function projectionMoves() {
  const st = baseRateStore();
  if (Array.isArray(st.moves)) return st.moves.filter((m) => m && m.date && isFinite(Number(m.change)));
  return DEFAULT_PROJECTION.moves.map((m) => ({ id: m.date, ...m }));
}

// History then the projection, as one dated step function. Moves on or
// before the last known decision are ignored (they've already happened
// or been overtaken).
function rateSteps() {
  const hist = rateHistory();
  const last = hist[hist.length - 1];
  const steps = hist.map((h) => ({ date: h.date, rate: Number(h.rate), projected: false }));
  let rate = Number(last.rate);
  projectionMoves().slice().sort((a, b) => a.date.localeCompare(b.date)).forEach((m) => {
    if (m.date <= last.date) return;
    rate = r2(rate + Number(m.change));
    steps.push({ date: m.date, rate, projected: true });
  });
  return steps;
}

function bankRateOn(dateStr) {
  const steps = rateSteps();
  let rate = steps[0].rate;
  for (const s of steps) { if (s.date <= dateStr) rate = s.rate; else break; }
  return rate;
}

function bankRateSeries(fromYm, toYm) {
  const out = [];
  for (let ym = fromYm; ym <= toYm; ym = ymAdd(ym, 1)) out.push({ ym, rate: bankRateOn(`${ym}-01`) });
  return out;
}

// Keeps data.moneyPlan.baseRate.projection ([{date, rate}]) in step with
// the moves, for anything else that reads the stored path directly.
function saveMoves(moves, source) {
  const st = baseRateStore();
  st.moves = moves.map((m) => ({ id: m.id || uid(), date: m.date, change: Number(m.change) }));
  st.projection = rateSteps().filter((s) => s.projected).map((s) => ({ date: s.date, rate: s.rate }));
  if (source != null) st.projectionSource = source;
  st.updatedAt = new Date().toISOString();
  queueSave();
}

// N moves of `change`, spread evenly over the MPC dates between from and
// to (inclusive): each move sits in the middle of its equal share of the
// meetings, so 4 moves over 9 meetings land on the 2nd, 4th, 6th and 8th.
function spreadMoves(n, change, from, to) {
  const dates = MPC_DATES.filter((d) => d >= from && d <= to);
  if (!dates.length || n < 1) return [];
  const k = Math.min(n, dates.length);
  const per = dates.length / k;
  return Array.from({ length: k }, (_, i) => ({ id: uid(), date: dates[Math.floor(i * per + per / 2)], change }));
}

// BoE IADB CSV for series IUDBEDR (daily Bank Rate). Direct first (the
// BoE doesn't send CORS headers, so this usually fails in a browser), then
// through the home agent's page fetch. Collapses daily rows to change
// points. Never throws: returns {ok, message}.
async function refreshBankRateHistory() {
  const url = 'https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=01/Jan/2018&Dateto=now&SeriesCodes=IUDBEDR&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N';
  let text = '';
  try {
    const res = await fetch(url);
    if (res.ok) text = await res.text();
  } catch { /* CORS, expected */ }
  if (!/IUDBEDR/i.test(text)) {
    try {
      const { fetchPageHtml } = await import('../files.js');
      text = await fetchPageHtml(url);
    } catch (err) {
      return { ok: false, message: `Couldn't reach the Bank of England database (${err.message || err}). Using the built-in history to ${dateLong(rateHistory().slice(-1)[0].date)}.` };
    }
  }
  const months = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
  const rows = [];
  text.split(/\r?\n/).forEach((line) => {
    const m = line.match(/^\s*(\d{1,2}) (\w{3}) (\d{4})\s*,\s*([\d.]+)/);
    if (!m || !months[m[2]]) return;
    rows.push({ date: `${m[3]}-${months[m[2]]}-${m[1].padStart(2, '0')}`, rate: Number(m[4]) });
  });
  if (rows.length < 50) return { ok: false, message: 'The Bank of England reply had no Bank Rate rows in it. Using the built-in history.' };
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const changes = [];
  rows.forEach((r) => { if (!changes.length || changes[changes.length - 1].rate !== r.rate) changes.push(r); });
  const st = baseRateStore();
  st.history = changes;
  st.historySource = 'Bank of England database, series IUDBEDR';
  st.updatedAt = new Date().toISOString();
  queueSave();
  const last = changes[changes.length - 1];
  return { ok: true, message: `Updated from the Bank of England: ${last.rate}% since ${dateLong(last.date)}.` };
}

// ---- Mortgage data --------------------------------------------------------

function blankSubAccount(i, svrFrom) {
  return { id: uid(), label: `Sub-account ${i}`, type: 'repayment', balance: '', asOf: todayStr(), ratePct: '', fixedUntil: svrFrom || '2027-01-31', termEnd: '', monthlyPayment: '' };
}

function mortgageOf(a) {
  if (!a.mortgage || typeof a.mortgage !== 'object') a.mortgage = {};
  const m = a.mortgage;
  if (m.lender == null) m.lender = a.bank || 'Halifax';
  if (m.svrFrom == null) m.svrFrom = '2027-01-31';
  if (m.svrPct == null) { m.svrPct = String(HALIFAX_SVR_DEFAULT.pct); m.svrAsOf = HALIFAX_SVR_DEFAULT.asOf; }
  if (m.svrAsOf == null) m.svrAsOf = todayStr();
  if (HALIFAX_SVR_OLD_SEEDS.some((o) => String(m.svrPct) === o.pct && m.svrAsOf === o.asOf)) { m.svrPct = String(HALIFAX_SVR_DEFAULT.pct); m.svrAsOf = HALIFAX_SVR_DEFAULT.asOf; }
  if (m.svrFollowsBankRate == null) m.svrFollowsBankRate = true;
  if (!Array.isArray(m.subAccounts)) m.subAccounts = [];
  if (!m.replacement || typeof m.replacement !== 'object') m.replacement = {};
  const rep = m.replacement;
  if (rep.enabled == null) rep.enabled = false;
  if (rep.kind == null) rep.kind = 'tracker';
  if (rep.startDate == null) rep.startDate = '2027-02-01';
  if (rep.ratePct == null) rep.ratePct = '';
  if (rep.marginPct == null) rep.marginPct = '';
  if (rep.fixedMonths == null) rep.fixedMonths = '';
  if (rep.feeGbp == null) rep.feeGbp = '';
  if (rep.applyTo == null) rep.applyTo = 'all';
  return m;
}

function svrRateOn(m, d) {
  const base = num(m.svrPct);
  if (base == null) return null;
  if (!m.svrFollowsBankRate) return base;
  return r2(base + bankRateOn(dateStrAdd(d, -SVR_LAG_DAYS)) - bankRateOn(m.svrAsOf || todayStr()));
}

function repAppliesTo(rep, part) {
  return rep.applyTo === 'all' || (Array.isArray(rep.applyTo) && rep.applyTo.includes(part.id));
}

// Which deal a part is on in month ym, and at what rate.
function phaseFor(m, part, ym) {
  const d = `${ym}-01`;
  const rep = m.replacement;
  if (rep.enabled && rep.startDate && ym >= ymOf(rep.startDate) && repAppliesTo(rep, part)) {
    if (rep.kind === 'tracker') {
      const margin = num(rep.marginPct);
      const tm = num(rep.fixedMonths);
      if (!tm || ymDiff(ymOf(rep.startDate), ym) < tm) return { phase: 'replacement', ratePct: margin == null ? null : r2(bankRateOn(d) + margin) };
      return { phase: 'svr', ratePct: svrRateOn(m, d) };
    }
    const months = num(rep.fixedMonths);
    if (!months || ymDiff(ymOf(rep.startDate), ym) < months) return { phase: 'replacement', ratePct: num(rep.ratePct) };
    return { phase: 'svr', ratePct: svrRateOn(m, d) };
  }
  const fixedUntil = part.fixedUntil || m.svrFrom;
  if (fixedUntil && d > fixedUntil) return { phase: 'svr', ratePct: svrRateOn(m, d) };
  return { phase: 'fixed', ratePct: num(part.ratePct) };
}

function annuity(bal, ratePct, n) {
  if (n <= 1) return bal * (1 + ratePct / 1200);
  const r = ratePct / 1200;
  if (!r) return bal / n;
  return (bal * r) / (1 - Math.pow(1 + r, -n));
}

// [{ym, payment, interest, capital, balance, ratePct, fee, parts:[...]}].
// ratePct at the top level is the balance-weighted rate across parts.
function mortgageSchedule(account, fromYm, toYm) {
  const m = mortgageOf(account);
  const rep = m.replacement;
  const feeYm = rep.enabled && num(rep.feeGbp) ? ymOf(rep.startDate) : '';
  const perPart = m.subAccounts.map((p) => {
    const bal0 = num(p.balance);
    const out = new Map();
    if (bal0 == null || bal0 <= 0) return out;
    const termYm = ymOf(p.termEnd);
    let bal = bal0;
    let ym = ymAdd(ymOf(p.asOf || todayStr()), 1);
    for (; ym <= toYm && bal > 0.005; ym = ymAdd(ym, 1)) {
      if (termYm && ym > termYm) break;
      const { phase, ratePct } = phaseFor(m, p, ym);
      const rate = ratePct == null ? 0 : ratePct;
      const interest = bal * rate / 1200;
      let payment;
      let capital;
      let lump = false;
      if (p.type === 'interest-only') {
        capital = termYm && ym === termYm ? bal : 0;
        lump = capital > 0;
        payment = interest + capital;
      } else {
        const fixedPay = num(p.monthlyPayment);
        const n = termYm ? Math.max(1, ymDiff(ym, termYm) + 1) : 300;
        payment = phase === 'fixed' && fixedPay ? fixedPay : annuity(bal, rate, n);
        capital = Math.min(bal, payment - interest);
        if (capital < 0) capital = 0;
        payment = interest + capital;
      }
      bal -= capital;
      out.set(ym, { id: p.id, label: p.label, payment: r2(payment), interest: r2(interest), capital: r2(capital), balance: r2(Math.max(0, bal)), ratePct: ratePct, phase, lump, missingRate: ratePct == null });
    }
    return out;
  });
  const rows = [];
  for (let ym = fromYm; ym <= toYm; ym = ymAdd(ym, 1)) {
    const parts = perPart.map((mp) => mp.get(ym)).filter(Boolean);
    const fee = ym === feeYm ? num(rep.feeGbp) : 0;
    const sum = (k) => r2(parts.reduce((n, p) => n + p[k], 0));
    const owed = parts.reduce((n, p) => n + p.balance + p.capital, 0);
    const ratePct = owed ? r2(parts.reduce((n, p) => n + (p.ratePct || 0) * (p.balance + p.capital), 0) / owed) : null;
    rows.push({ ym, payment: r2(sum('payment') + fee), interest: sum('interest'), capital: sum('capital'), balance: sum('balance'), ratePct, fee, parts });
  }
  return rows;
}

// ---- Editor ---------------------------------------------------------------

const TYPE_OPTIONS = [{ value: 'repayment', label: 'Repayment' }, { value: 'interest-only', label: 'Interest only' }];
const FIXED_MONTH_OPTIONS = [{ value: '', label: 'Until the term ends' }, { value: '24', label: '2 years' }, { value: '36', label: '3 years' }, { value: '60', label: '5 years' }];
const CHANGE_OPTIONS = ['-0.50', '-0.25', '0.25', '0.50'];
const LENDERS = ['Halifax', 'Lloyds', 'Nationwide', 'Barclays', 'NatWest', 'Santander', 'HSBC', 'Virgin Money', 'Coventry BS', 'Skipton BS', 'TSB', 'Yorkshire BS'];

const opt = (value, label, sel) => `<option value="${escapeHtml(value)}" ${String(value) === String(sel) ? 'selected' : ''}>${escapeHtml(label)}</option>`;
const signed = (c) => `${Number(c) > 0 ? '+' : '−'}${Math.abs(Number(c)).toFixed(2)}%`;

function subAccountRowHtml(a, p) {
  const f = (field, type, attrs = '') => `<input type="${type}" ${attrs} data-mtg-part="${escapeHtml(a.id)}:${escapeHtml(p.id)}" data-mtg-pf="${field}" value="${escapeHtml(p[field] ?? '')}">`;
  return `<tr>
<td>${f('label', 'text', 'autocomplete="off" style="width:110px;"')}</td>
<td><select data-mtg-part="${escapeHtml(a.id)}:${escapeHtml(p.id)}" data-mtg-pf="type">${TYPE_OPTIONS.map((o) => opt(o.value, o.label, p.type)).join('')}</select></td>
<td>${f('balance', 'number', 'step="0.01" min="0" placeholder="£" style="width:96px;"')}</td>
<td>${f('asOf', 'date')}</td>
<td>${f('ratePct', 'number', 'step="0.01" min="0" placeholder="%" style="width:70px;"')}</td>
<td>${f('fixedUntil', 'date')}</td>
<td>${f('termEnd', 'date')}</td>
<td>${p.type === 'interest-only' ? '<span class="settings-note" style="margin:0;">interest</span>' : f('monthlyPayment', 'number', 'step="0.01" min="0" placeholder="worked out" style="width:96px;" title="Optional: the fixed monthly payment from your statement. Left blank, it is worked out from balance, rate and term."')}</td>
<td><span class="tag-x" data-mtg-part-del="${escapeHtml(a.id)}:${escapeHtml(p.id)}" title="Remove this sub-account">&times;</span></td>
</tr>`;
}

function previewHtml(a) {
  const m = mortgageOf(a);
  if (!m.subAccounts.some((p) => num(p.balance))) return '<div class="settings-note" style="margin:6px 0 0;">Enter a balance, rate and term end for each sub-account to see the payments.</div>';
  const from = ymAdd(ymOf(todayStr()), 1);
  const rows = mortgageSchedule(a, from, ymAdd(from, 11));
  const missing = rows.some((r) => r.parts.some((p) => p.missingRate));
  const cells = rows.map((r) => {
    const phases = [...new Set(r.parts.map((p) => p.phase))];
    const lump = r.parts.some((p) => p.lump);
    const title = r.parts.map((p) => `${p.label}: ${money(p.payment)} at ${p.ratePct == null ? '?' : p.ratePct}% (${p.phase})${p.lump ? ' incl. capital due' : ''}`).join(' • ') + (r.fee ? ` • fee ${money(r.fee)}` : '');
    return `<span class="mtg-month ${phases.includes('svr') ? 'mtg-svr' : ''} ${phases.includes('replacement') ? 'mtg-rep' : ''}" title="${escapeHtml(title)}"><b>${escapeHtml(monthShort(r.ym))}</b> ${money(r.payment)}${lump ? ' ⚠' : ''}</span>`;
  }).join('');
  const interest = rows.reduce((n, r) => n + r.interest, 0);
  const end = rows[rows.length - 1];
  return `<div class="mtg-preview" style="display:flex;flex-wrap:wrap;gap:4px 10px;margin-top:6px;font-size:12px;font-variant-numeric:tabular-nums;">${cells}</div>
<div class="settings-note" style="margin:4px 0 0;">Next 12 months: ${money(rows.reduce((n, r) => n + r.payment, 0))} paid, ${money(interest)} of it interest; ${money(end.balance)} left owing. ${missing ? '<b>Some months have no rate yet</b> (fill the SVR or the replacement rate) and are costed at 0%.' : ''} Hover a month for each sub-account.</div>`;
}

function bankRatePanelHtml(a) {
  const st = baseRateStore();
  const hist = rateHistory();
  const last = hist[hist.length - 1];
  const moves = projectionMoves().slice().sort((x, y) => x.date.localeCompare(y.date));
  const future = MPC_DATES.filter((d) => d > last.date);
  const endRate = bankRateOn('2099-01-01');
  const histSrc = hist === BANK_RATE_HISTORY ? `built-in list, checked ${dateLong(BANK_RATE_HISTORY_SOURCE.checked)}` : (st.historySource || 'live refresh');
  const projSrc = st.projectionSource || DEFAULT_PROJECTION.source;
  const moveRows = moves.map((mv) => `<span class="tag-chip">${escapeHtml(dateLong(mv.date))} ${escapeHtml(signed(mv.change))}<span class="tag-x" data-mtg-move-del="${escapeHtml(a.id)}:${escapeHtml(mv.id || mv.date)}">&times;</span></span>`).join('') || '<span class="settings-note" style="margin:0;">No changes projected: Bank Rate stays where it is.</span>';
  const dateOpts = (sel) => future.map((d) => opt(d, dateLong(d), sel)).join('');
  return `<details class="mtg-bankrate" data-mtg-bankrate="${escapeHtml(a.id)}" style="margin-top:8px;" ${openBankRate.has(a.id) ? 'open' : ''}>
<summary>Bank Rate: ${last.rate}% now, projected ${endRate}% by ${escapeHtml(dateLong(moves.length ? moves[moves.length - 1].date : last.date))}</summary>
<div class="settings-note" style="margin:6px 0;">History: ${escapeHtml(histSrc)} (last change ${escapeHtml(dateLong(last.date))}). Projection: ${escapeHtml(projSrc)}. <a href="${escapeHtml(DEFAULT_PROJECTION.url)}" target="_blank" rel="noopener">Monetary Policy Report</a> · <a href="${escapeHtml(MPC_DATES_SOURCE.url)}" target="_blank" rel="noopener">MPC dates</a></div>
<div class="tag-editor">${moveRows}</div>
<div class="sync-row" style="margin-top:6px;align-items:flex-start;flex-wrap:wrap;">
<select data-mtg-move-date="${escapeHtml(a.id)}" title="MPC meeting">${dateOpts('')}</select>
<select data-mtg-move-change="${escapeHtml(a.id)}">${CHANGE_OPTIONS.map((c) => opt(c, signed(c), '0.25')).join('')}</select>
<button class="sync-btn sm inline" type="button" data-mtg-move-add="${escapeHtml(a.id)}">Add change</button>
</div>
<div class="sync-row" style="margin-top:6px;align-items:flex-start;flex-wrap:wrap;">
<select data-mtg-spread-n="${escapeHtml(a.id)}">${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => opt(n, `${n} move${n === 1 ? '' : 's'}`, 4)).join('')}</select>
<span style="align-self:center;">of</span>
<select data-mtg-spread-change="${escapeHtml(a.id)}">${CHANGE_OPTIONS.map((c) => opt(c, signed(c), '0.25')).join('')}</select>
<span style="align-self:center;">spread evenly from</span>
<select data-mtg-spread-from="${escapeHtml(a.id)}">${dateOpts(future[0])}</select>
<span style="align-self:center;">to</span>
<select data-mtg-spread-to="${escapeHtml(a.id)}">${dateOpts(future[future.length - 1])}</select>
<button class="sync-btn sm inline" type="button" data-mtg-spread="${escapeHtml(a.id)}" title="Replaces the projected changes above">Replace projection</button>
</div>
<div class="sync-row" style="margin-top:6px;align-items:flex-start;">
<button class="sync-btn sm inline" type="button" data-mtg-rate-refresh="${escapeHtml(a.id)}">Refresh history from the Bank of England</button>
<button class="sync-btn sm inline" type="button" data-mtg-rate-default="${escapeHtml(a.id)}">Reset projection to the market path</button>
<span class="settings-note" style="margin:0;align-self:center;" data-mtg-rate-status="${escapeHtml(a.id)}"></span>
</div>
</details>`;
}

function mortgageEditorHtml(a) {
  if (a.accountType !== 'Mortgage') return '';
  const m = mortgageOf(a);
  const rep = m.replacement;
  const id = escapeHtml(a.id);
  const f = (field, type, attrs = '') => `<input type="${type}" ${attrs} data-mtg-f="${field}" data-mtg-id="${id}" value="${escapeHtml(m[field] ?? '')}">`;
  const rf = (field, type, attrs = '') => `<input type="${type}" ${attrs} data-mtg-rf="${field}" data-mtg-id="${id}" value="${escapeHtml(rep[field] ?? '')}">`;
  const parts = m.subAccounts;
  const table = parts.length
    ? `<div style="overflow-x:auto;"><table class="mtg-table" style="font-size:12px;border-collapse:collapse;">
<thead><tr><th>Name</th><th>Type</th><th>Balance £</th><th>Balance on</th><th>Fixed rate %</th><th>Fixed until</th><th>Term ends</th><th>Payment £/mo</th><th></th></tr></thead>
<tbody>${parts.map((p) => subAccountRowHtml(a, p)).join('')}</tbody></table></div>
<div class="sync-row" style="margin-top:4px;"><button class="sync-btn sm inline" type="button" data-mtg-part-add="${id}">Add sub-account</button></div>`
    : `<div class="sync-row"><button class="sync-btn sm inline" type="button" data-mtg-setup="${id}">Set up 3 sub-accounts</button><span class="settings-note" style="margin:0;align-self:center;">Halifax splits a mortgage into parts, each with its own balance, rate and repayment type.</span></div>`;
  const applyChecks = parts.map((p) => `<label style="font-size:12px;"><input type="checkbox" data-mtg-apply="${id}:${escapeHtml(p.id)}" ${repAppliesTo(rep, p) ? 'checked' : ''}> ${escapeHtml(p.label || 'Sub-account')}</label>`).join(' ');
  const svrNow = svrRateOn(m, todayStr());
  return `<div class="account-field-full mortgage-editor" data-mtg-editor="${id}">
<label style="display:block;margin-bottom:4px;">Mortgage sub-accounts <span class="settings-note" style="display:inline;margin:0;">(balances as on a recent statement; each moves to the lender's SVR when its fix ends unless a replacement deal starts first)</span></label>
${table}
<div class="account-field-row" style="margin-top:6px;">
<label>Lender${f('lender', 'text', `autocomplete="off" list="mtg-lenders-${id}"`)}<datalist id="mtg-lenders-${id}">${LENDERS.map((l) => `<option value="${escapeHtml(l)}"></option>`).join('')}</datalist></label>
<label>SVR %${f('svrPct', 'number', 'step="0.01" min="0"')}</label>
<label>SVR quoted on${f('svrAsOf', 'date')}</label>
<label>Fixes end${f('svrFrom', 'date', 'title="Default fixed-until date for sub-accounts that don\'t set their own"')}</label>
<label><input type="checkbox" data-mtg-f="svrFollowsBankRate" data-mtg-id="${id}" ${m.svrFollowsBankRate ? 'checked' : ''}> SVR follows Bank Rate <span class="settings-note" style="display:inline;margin:0;">(about 6 weeks behind${svrNow != null ? `; ${svrNow}% today` : ''})</span></label>
</div>
<div class="account-field-row">
<label><input type="checkbox" data-mtg-rf="enabled" data-mtg-id="${id}" ${rep.enabled ? 'checked' : ''}> Replacement deal</label>
<button type="button" class="sync-btn sm inline" data-mtg-suggest="${id}" title="Fills only the empty fields: a Bank Rate tracker at +0.90% (a guess until you get the real quote), £999 fee, from 1 Feb 2027 for 2 years, no early-repayment charges">Suggested replacement</button>
${rep.enabled ? `<label>Starts${rf('startDate', 'date')}</label>
<label>Kind<select data-mtg-rf="kind" data-mtg-id="${id}">${opt('tracker', 'Bank Rate tracker', rep.kind)}${opt('fixed', 'Fixed rate', rep.kind)}</select></label>
${rep.kind === 'tracker' ? `<label>Margin over Bank Rate %${rf('marginPct', 'number', 'step="0.01" placeholder="e.g. 0.79"')}${rep.marginGuess ? ' <span class="settings-note" style="display:inline;margin:0;">(a guess until you get the real quote)</span>' : ''}</label>
<label>Deal length<select data-mtg-rf="fixedMonths" data-mtg-id="${id}">${FIXED_MONTH_OPTIONS.map((o) => opt(o.value, o.label, rep.fixedMonths)).join('')}</select></label>` : `<label>Fixed rate %${rf('ratePct', 'number', 'step="0.01" min="0" placeholder="e.g. 4.29"')}</label>
<label>Fixed for<select data-mtg-rf="fixedMonths" data-mtg-id="${id}">${FIXED_MONTH_OPTIONS.map((o) => opt(o.value, o.label, rep.fixedMonths)).join('')}</select></label>`}
<label>Fee £${rf('feeGbp', 'number', 'step="1" min="0" placeholder="0"')}</label>` : ''}
</div>
${rep.enabled && parts.length ? `<div class="sync-row" style="margin-top:2px;flex-wrap:wrap;align-items:flex-start;"><span class="settings-note" style="margin:0;align-self:center;">Applies to:</span> ${applyChecks}</div>` : ''}
${previewHtml(a)}
${bankRatePanelHtml(a)}
</div>`;
}

function bindMortgageEditor(root, rerender) {
  if (!root) return;
  const acct = (id) => data.financeAccounts.find((x) => x.id === id);
  const done = () => { queueSave(); rerender(); };
  // A date box saves on every change but redraws only once you leave it (or
  // press Enter): redrawing mid-typing wiped the half-typed year (0004).
  const dateDone = (el) => {
    queueSave();
    if (el.dataset.mtgBlurPending) return;
    el.dataset.mtgBlurPending = '1';
    el.addEventListener('blur', () => { delete el.dataset.mtgBlurPending; rerender(); }, { once: true });
  };
  root.querySelectorAll('input[type="date"]').forEach((el) => el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); }));
  root.querySelectorAll('[data-mtg-bankrate]').forEach((el) => el.addEventListener('toggle', () => {
    if (el.open) openBankRate.add(el.dataset.mtgBankrate); else openBankRate.delete(el.dataset.mtgBankrate);
  }));
  root.querySelectorAll('[data-mtg-f]').forEach((el) => el.addEventListener('change', () => {
    const a = acct(el.dataset.mtgId); if (!a) return;
    mortgageOf(a)[el.dataset.mtgF] = el.type === 'checkbox' ? el.checked : el.value.trim();
    if (el.type === 'date') dateDone(el); else done();
  }));
  root.querySelectorAll('[data-mtg-rf]').forEach((el) => el.addEventListener('change', () => {
    const a = acct(el.dataset.mtgId); if (!a) return;
    mortgageOf(a).replacement[el.dataset.mtgRf] = el.type === 'checkbox' ? el.checked : el.value.trim();
    if (el.dataset.mtgRf === 'marginPct') mortgageOf(a).replacement.marginGuess = false;
    if (el.type === 'date') dateDone(el); else done();
  }));
  root.querySelectorAll('[data-mtg-part]').forEach((el) => el.addEventListener('change', () => {
    const [aid, pid] = el.dataset.mtgPart.split(':');
    const a = acct(aid); if (!a) return;
    const p = mortgageOf(a).subAccounts.find((x) => x.id === pid); if (!p) return;
    p[el.dataset.mtgPf] = el.value.trim();
    if (el.type === 'date') dateDone(el); else done();
  }));
  root.querySelectorAll('[data-mtg-suggest]').forEach((el) => el.addEventListener('click', () => {
    const a = acct(el.dataset.mtgSuggest); if (!a) return;
    const r = mortgageOf(a).replacement;
    r.enabled = true;
    // Fills empty fields only; kind/startDate carry defaults, so those count
    // as empty while they still hold them.
    if (!r.marginPct) { r.marginPct = SUGGESTED_REPLACEMENT.marginPct; r.marginGuess = true; }
    if (!r.feeGbp) r.feeGbp = SUGGESTED_REPLACEMENT.feeGbp;
    if (!r.fixedMonths) r.fixedMonths = SUGGESTED_REPLACEMENT.fixedMonths;
    if (!r.ratePct) r.kind = SUGGESTED_REPLACEMENT.kind;
    if (!r.startDate) r.startDate = SUGGESTED_REPLACEMENT.startDate;
    done();
  }));
  root.querySelectorAll('[data-mtg-setup]').forEach((el) => el.addEventListener('click', () => {
    const a = acct(el.dataset.mtgSetup); if (!a) return;
    const m = mortgageOf(a);
    if (!m.subAccounts.length) m.subAccounts = [1, 2, 3].map((i) => blankSubAccount(i, m.svrFrom));
    done();
  }));
  root.querySelectorAll('[data-mtg-part-add]').forEach((el) => el.addEventListener('click', () => {
    const a = acct(el.dataset.mtgPartAdd); if (!a) return;
    const m = mortgageOf(a);
    m.subAccounts.push(blankSubAccount(m.subAccounts.length + 1, m.svrFrom));
    done();
  }));
  root.querySelectorAll('[data-mtg-part-del]').forEach((el) => el.addEventListener('click', () => {
    const [aid, pid] = el.dataset.mtgPartDel.split(':');
    const a = acct(aid); if (!a) return;
    const m = mortgageOf(a);
    const p = m.subAccounts.find((x) => x.id === pid);
    if (p && (num(p.balance) || num(p.ratePct)) && !confirm(`Remove ${p.label || 'this sub-account'}?`)) return;
    m.subAccounts = m.subAccounts.filter((x) => x.id !== pid);
    if (Array.isArray(m.replacement.applyTo)) m.replacement.applyTo = m.replacement.applyTo.filter((x) => x !== pid);
    done();
  }));
  root.querySelectorAll('[data-mtg-apply]').forEach((el) => el.addEventListener('change', () => {
    const [aid, pid] = el.dataset.mtgApply.split(':');
    const a = acct(aid); if (!a) return;
    const m = mortgageOf(a);
    const ids = new Set(m.replacement.applyTo === 'all' ? m.subAccounts.map((p) => p.id) : (m.replacement.applyTo || []));
    if (el.checked) ids.add(pid); else ids.delete(pid);
    m.replacement.applyTo = m.subAccounts.every((p) => ids.has(p.id)) ? 'all' : [...ids];
    done();
  }));
  // Bank Rate projection
  root.querySelectorAll('[data-mtg-move-add]').forEach((el) => el.addEventListener('click', () => {
    const id = el.dataset.mtgMoveAdd;
    const date = root.querySelector(`[data-mtg-move-date="${id}"]`)?.value;
    const change = Number(root.querySelector(`[data-mtg-move-change="${id}"]`)?.value);
    if (!date || !change) return;
    const moves = projectionMoves().filter((m) => m.date !== date);
    moves.push({ id: uid(), date, change });
    saveMoves(moves, 'Edited by hand');
    rerender();
  }));
  root.querySelectorAll('[data-mtg-move-del]').forEach((el) => el.addEventListener('click', () => {
    const key = el.dataset.mtgMoveDel.split(':').slice(1).join(':');
    saveMoves(projectionMoves().filter((m) => (m.id || m.date) !== key), 'Edited by hand');
    rerender();
  }));
  root.querySelectorAll('[data-mtg-spread]').forEach((el) => el.addEventListener('click', () => {
    const id = el.dataset.mtgSpread;
    const n = Number(root.querySelector(`[data-mtg-spread-n="${id}"]`)?.value);
    const change = Number(root.querySelector(`[data-mtg-spread-change="${id}"]`)?.value);
    const from = root.querySelector(`[data-mtg-spread-from="${id}"]`)?.value;
    const to = root.querySelector(`[data-mtg-spread-to="${id}"]`)?.value;
    if (!from || !to || from > to) return;
    saveMoves(spreadMoves(n, change, from, to), `${n} × ${signed(change)} spread evenly over MPC dates ${dateLong(from)} – ${dateLong(to)}`);
    rerender();
  }));
  root.querySelectorAll('[data-mtg-rate-default]').forEach((el) => el.addEventListener('click', () => {
    saveMoves(DEFAULT_PROJECTION.moves.map((m) => ({ ...m })), DEFAULT_PROJECTION.source);
    rerender();
  }));
  root.querySelectorAll('[data-mtg-rate-refresh]').forEach((el) => el.addEventListener('click', async () => {
    const status = root.querySelector(`[data-mtg-rate-status="${el.dataset.mtgRateRefresh}"]`);
    el.disabled = true;
    if (status) status.textContent = 'Checking…';
    const res = await refreshBankRateHistory();
    el.disabled = false;
    if (res.ok) { rerender(); return; }
    if (status) status.textContent = res.message;
  }));
}

export {
  mortgageSchedule, mortgageEditorHtml, bindMortgageEditor,
  bankRateOn, bankRateSeries, refreshBankRateHistory, spreadMoves,
};
