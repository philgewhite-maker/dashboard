// School fees for one child, paid straight to the school: a forward view
// for the money plan, by school year and month.
//
// Personal details are NOT in this file (the repo is public). They come
// from the private details loaded into data.moneyPlan:
//   child:      { name, dob }  -- dob drives the year group and the end date
//   schoolFees: { rows: [{id, schoolYear:'2026-27', band, yearFrom, yearTo,
//                         ageFrom, ageTo, annual, monthly, currency,
//                         reEnrolment, source:'site'|'manual'}],
//                 fallback: { schoolYear:'2024-25', monthlyGbp },
//                 source, url, fetchedAt, paymentNote, siteKey,
//                 fxToGbp, fxAt, fxManual, inflationPct, schedule }
//
// Rows from earlier years are kept, so the step in fees with age shows,
// and so are rows typed in by hand. A year with no row of its own is
// projected from the latest earlier year that covers the year group,
// inflated at inflationPct a year (default 4%); the fallback figure is
// the base when nothing earlier is known.
//
// Year group is the UK one, the same numbering the school uses
// ("Years (Grades) 1 - 6"): Year = age on 1 September - 4. Fees run
// from the fallback's (or earliest row's) school year to the end of
// Year 13 (July).
import { data, queueSave } from '../state.js';
import { uid, escapeHtml, todayStr, stripHtmlForExtraction, safeHref, MISSING_KEY_LINK_HTML } from '../utils.js';

const DEFAULT_INFLATION_PCT = 4;
const DEFAULT_FX_EUR_GBP = 0.8339; // ECB reference rate, 9 Dec 2026 (frankfurter.dev); refreshed on each fees check
const SCHEDULES = [
{ value: 'monthly10', label: '10 monthly instalments, Sep–Jun (the school’s terms)' },
{ value: 'termly3', label: '3 termly instalments, a month before each term' },
{ value: 'annual', label: 'One lump sum in September' },
];
const CURRENCIES = ['EUR', 'GBP'];
const SEP = 9;

function store() {
if (!data.moneyPlan || typeof data.moneyPlan !== 'object') data.moneyPlan = {};
if (!data.moneyPlan.schoolFees || typeof data.moneyPlan.schoolFees !== 'object') data.moneyPlan.schoolFees = {};
const s = data.moneyPlan.schoolFees;
if (!Array.isArray(s.rows)) s.rows = [];
return s;
}

const r2 = (n) => Math.round(n * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
const ymOf = (y, m) => `${y}-${pad2(m)}`;
function ymAdd(ym, k) {
const [y, m] = ym.split('-').map(Number);
const t = y * 12 + (m - 1) + k;
return ymOf(Math.floor(t / 12), (t % 12) + 1);
}
// '2026-27' for any month from Sep 2026 to Aug 2027.
function schoolYearOf(ym) {
const [y, m] = ym.split('-').map(Number);
const start = m >= SEP ? y : y - 1;
return `${start}-${pad2((start + 1) % 100)}`;
}
const startYearOf = (sy) => Number(String(sy).slice(0, 4));
function child() {
const c = (data.moneyPlan && data.moneyPlan.child) || {};
const dob = /^\d{4}-\d{2}-\d{2}$/.test(String(c.dob || '')) ? c.dob : '';
return { name: String(c.name || '').trim() || 'your child', dob };
}
function ageOnFirstSept(startYear) {
const [by, bm, bd] = child().dob.split('-').map(Number);
return startYear - by - ((bm > SEP || (bm === SEP && bd > 1)) ? 1 : 0);
}
const yearGroupFor = (sy) => ageOnFirstSept(startYearOf(sy)) - 4;
// First month: September of the fallback's school year, else of the
// earliest stored row, else this school year.
function firstYm() {
const s = store();
const ys = [s.fallback && s.fallback.schoolYear, ...s.rows.map((r) => r.schoolYear)].filter((y) => /^\d{4}-\d{2}$/.test(String(y || ''))).sort();
const sy = ys[0] || schoolYearOf(todayStr().slice(0, 7));
return ymOf(startYearOf(sy), SEP);
}
// Last month: July at the end of Year 13 (age 17 on 1 September).
function lastYm() {
const [by, bm, bd] = child().dob.split('-').map(Number);
const start = by + 17 + ((bm > SEP || (bm === SEP && bd > 1)) ? 1 : 0);
return ymOf(start + 1, 7);
}
const yearGroupLabel = (y) => (y <= 0 ? 'Reception' : `Year ${y}`);
function allSchoolYears() {
const out = [];
if (!child().dob) return [];
for (let y = startYearOf(schoolYearOf(firstYm())); y <= startYearOf(schoolYearOf(lastYm())); y++) out.push(`${y}-${pad2((y + 1) % 100)}`);
return out;
}

function settings() {
const s = store();
const inf = Number(s.inflationPct);
const fx = Number(s.fxToGbp);
return {
inflationPct: s.inflationPct !== undefined && s.inflationPct !== '' && isFinite(inf) ? inf : DEFAULT_INFLATION_PCT,
fx: isFinite(fx) && fx > 0 ? fx : DEFAULT_FX_EUR_GBP,
schedule: SCHEDULES.some((x) => x.value === s.schedule) ? s.schedule : 'monthly10',
};
}
const toGbp = (amount, currency, fx) => (String(currency || 'GBP').toUpperCase() === 'GBP' ? amount : amount * fx);
const rowAnnual = (r) => { const a = Number(r.annual); if (isFinite(a) && a > 0) return a; const m = Number(r.monthly); return isFinite(m) && m > 0 ? m * 10 : 0; };

// Every row usable for matching: the stored ones, plus the fallback
// figure when nothing real is stored for its school year.
function fallbackRow() {
const f = store().fallback;
const m = Number(f && f.monthlyGbp);
if (!f || !/^\d{4}-\d{2}$/.test(String(f.schoolYear || '')) || !(m > 0)) return null;
return { id: 'fallback', schoolYear: f.schoolYear, band: `Agreed starting figure (£${Math.round(m).toLocaleString('en-GB')} a month)`, yearFrom: 0, yearTo: 13, annual: m * 12, currency: 'GBP', source: 'fallback' };
}
function knownRows() {
const rows = store().rows.filter((r) => r && r.schoolYear && rowAnnual(r) > 0);
const fb = fallbackRow();
return !fb || rows.some((r) => r.schoolYear === fb.schoolYear) ? rows : [...rows, fb];
}
// Within one school year: the row covering the year group, typed-in
// rows ahead of fetched ones. With no exact cover (the school's page
// lists 7-8 and 10-13 but not 9), use the next band UP, then the nearest
// band down.
function rowForYear(rows, sy, yg) {
const inYear = rows.filter((r) => r.schoolYear === sy);
if (!inYear.length) return null;
const rank = (r) => (r.source === 'manual' ? 0 : 1);
const exact = inYear.filter((r) => Number(r.yearFrom) <= yg && yg <= Number(r.yearTo)).sort((a, b) => rank(a) - rank(b));
if (exact.length) return { row: exact[0], gap: false };
const above = inYear.filter((r) => Number(r.yearFrom) > yg).sort((a, b) => a.yearFrom - b.yearFrom || rank(a) - rank(b));
if (above.length) return { row: above[0], gap: true };
const below = inYear.filter((r) => Number(r.yearTo) < yg).sort((a, b) => b.yearTo - a.yearTo || rank(a) - rank(b));
return below.length ? { row: below[0], gap: true } : null;
}

// One school year's fee: native amount, GBP, and how it was arrived at.
function feeForSchoolYear(sy) {
if (!child().dob) return null;
const { inflationPct, fx } = settings();
const yg = yearGroupFor(sy);
const rows = knownRows();
const years = [...new Set(rows.map((r) => r.schoolYear))].sort();
const own = rowForYear(rows, sy, yg);
let base = own;
let baseYear = sy;
if (!base) {
// Latest earlier year that has any rows; failing that, the nearest later one.
const earlier = years.filter((y) => y < sy).reverse();
const later = years.filter((y) => y > sy);
for (const y of [...earlier, ...later]) {
const hit = rowForYear(rows, y, yg);
if (hit) { base = hit; baseYear = y; break; }
}
}
if (!base) return null;
const steps = startYearOf(sy) - startYearOf(baseYear);
const factor = Math.pow(1 + inflationPct / 100, steps);
const annualNative = rowAnnual(base.row) * factor;
const reNative = (Number(base.row.reEnrolment) || 0) * factor;
const annualGbp = toGbp(annualNative, base.row.currency, fx);
const reEnrolmentGbp = toGbp(reNative, base.row.currency, fx);
const fromLabel = base.row.source === 'fallback' ? `the ${baseYear} starting figure` : `${baseYear} ${base.row.source === 'manual' ? 'typed-in' : 'published'} fees`;
const basis = steps === 0
? (base.row.source === 'fallback' ? 'Agreed starting figure' : `${base.row.source === 'manual' ? 'Typed in' : 'Published'} ${sy} fees`)
: `Projected from ${fromLabel} at ${inflationPct}%/yr`;
return {
schoolYear: sy, yearGroup: yg, yearGroupLabel: yearGroupLabel(yg), age: ageOnFirstSept(startYearOf(sy)),
band: base.row.band || `Years ${base.row.yearFrom}–${base.row.yearTo}`, bandGap: base.gap,
currency: String(base.row.currency || 'GBP').toUpperCase(), annualNative: r2(annualNative), reEnrolmentNative: r2(reNative),
annualGbp: r2(annualGbp), reEnrolmentGbp: r2(reEnrolmentGbp), projected: steps !== 0, basis, fx,
};
}

// The months the three termly instalments fall in for a school year: the
// month before each term starts, from the term dates the school calendar
// check read, else August / December / March.
function termlyDueMonths(sy) {
const start = startYearOf(sy);
const to = `${start + 1}-08-31`;
const starts = [...new Set((data.schoolCalendarUpdates || [])
.filter((u) => u.siteKey === store().siteKey)
.flatMap((u) => (u.termRanges || []).map((r) => r.start))
.filter((d) => d && d >= `${start}-08-01` && d <= to))]
.sort();
// A term starting late August belongs to this school year too (some
// schools start before 1 September) -- the window opens 1 August.
if (starts.length >= 3) return starts.slice(0, 3).map((d) => ymAdd(d.slice(0, 7), -1));
return [ymOf(start, 8), ymOf(start, 12), ymOf(start + 1, 3)];
}

// What leaves the account in month ym, in GBP.
//   mode 'cash'     -- when it is actually paid, by the chosen schedule
//                      (and the re-enrolment fee in April, due by 1 May)
//   mode 'smoothed' -- the year's fee (plus re-enrolment) spread over 12
function schoolFeesForMonth(ym, { mode = 'cash' } = {}) {
const none = { amount: 0, label: '', detail: '' };
if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) return none;
if (!child().dob) return { amount: 0, label: 'Load your private details file', detail: 'School fees need the date of birth from your private details.' };
const FIRST_YM = firstYm();
const LAST_YM = lastYm();
const CHILD = child();
const sy = schoolYearOf(ym);
const fee = feeForSchoolYear(sy);
const label = fee ? `School fees — ${CHILD.name}, ${fee.yearGroupLabel} (${sy})` : 'School fees';
const bandNote = fee && fee.bandGap ? ` (${fee.yearGroupLabel} isn’t listed; using the ${fee.band} fee)` : '';
const native = (n) => `${fee.currency === 'GBP' ? '£' : fee.currency === 'EUR' ? '€' : `${fee.currency} `}${Math.round(n).toLocaleString('en-GB')}`;
const fxNote = fee && fee.currency !== 'GBP' ? ` at ${fee.fx} £/${fee.currency}` : '';
if (mode === 'smoothed') {
if (ym < FIRST_YM || ym > ymOf(startYearOf(schoolYearOf(LAST_YM)) + 1, 8) || !fee) return none;
const amount = r2((fee.annualGbp + fee.reEnrolmentGbp) / 12);
return { amount, label, detail: `${native(fee.annualNative)}/yr${fee.reEnrolmentNative ? ` + ${native(fee.reEnrolmentNative)} re-enrolment` : ''}${fxNote}, ÷ 12. ${fee.band}${bandNote}. ${fee.basis}.` };
}
// cash
let amount = 0;
const parts = [];
if (fee && ym >= FIRST_YM && ym <= LAST_YM) {
const { schedule } = settings();
const m = Number(ym.slice(5, 7));
if (schedule === 'monthly10' && (m >= SEP || m <= 6)) { amount += fee.annualGbp / 10; parts.push(`${native(fee.annualNative)}/yr${fxNote} ÷ 10 instalments (Sep–Jun)`); }
if (schedule === 'annual' && m === SEP) { amount += fee.annualGbp; parts.push(`${native(fee.annualNative)} lump sum${fxNote}`); }
}
let paidFor = fee;
if (settings().schedule === 'termly3') {
// An instalment due in August belongs to the school year starting in
// September -- look at this month's school year AND the next one.
[sy, schoolYearOf(ymAdd(ym, 1))].filter((v, i, a) => a.indexOf(v) === i).forEach((y) => {
const f = feeForSchoolYear(y);
if (!f || y < schoolYearOf(FIRST_YM) || y > schoolYearOf(LAST_YM)) return;
if (termlyDueMonths(y).includes(ym)) { amount += f.annualGbp / 3; paidFor = f; parts.push(`${y} termly instalment, a third of ${f.currency === 'GBP' ? '£' : '€'}${Math.round(f.annualNative).toLocaleString('en-GB')}${f.currency !== 'GBP' ? ` at ${f.fx} £/€` : ''}`); }
});
}
// Re-enrolment for NEXT school year is due by 1 May -- paid in April.
if (ym.slice(5, 7) === '04') {
const next = schoolYearOf(ymAdd(ym, 5));
if (next <= schoolYearOf(LAST_YM) && next > schoolYearOf(FIRST_YM)) {
const f = feeForSchoolYear(next);
if (f && f.reEnrolmentGbp) { amount += f.reEnrolmentGbp; parts.push(`re-enrolment for ${next}`); }
}
}
if (!amount) return { amount: 0, label: fee ? label : '', detail: '' };
const pf = paidFor || fee;
const pfLabel = pf ? `School fees — ${CHILD.name}, ${pf.yearGroupLabel} (${pf.schoolYear})` : label;
return { amount: r2(amount), label: pfLabel, detail: `${parts.join(' + ')}. ${pf ? `${pf.band}${pf.bandGap ? ` (${pf.yearGroupLabel} isn’t listed; using the ${pf.band} fee)` : ''}. ${pf.basis}.` : ''}`.trim() };
}

// One line per school year, first year to the end of Year 13 -- the summary
// table and anything else wanting the step-ups with age.
function schoolFeeYears() {
return allSchoolYears().map((sy) => feeForSchoolYear(sy)).filter(Boolean);
}

// ---- Fetching from the school's own page ------------------------------

async function fetchFxRate() {
try {
const res = await fetch('https://api.frankfurter.dev/v1/latest?base=EUR&symbols=GBP');
if (!res.ok) return null;
const j = await res.json();
const rate = Number(j && j.rates && j.rates.GBP);
return isFinite(rate) && rate > 0 ? { rate, date: j.date || todayStr() } : null;
} catch { return null; }
}

// Called from schoolcalendar.js with a site carrying feesUrl. Returns
// {changed, schoolYear?, bands?}. A page whose text hasn't changed since
// the last read makes no AI call, unless forced.
async function checkSchoolFees(site, { force = false, hashText, fetchPageHtml } = {}) {
const s = store();
const html = await fetchPageHtml(site.feesUrl);
const text = stripHtmlForExtraction(html);
const hash = hashText(text);
const fx = await fetchFxRate();
if (fx && !s.fxManual) { s.fxToGbp = fx.rate; s.fxAt = fx.date; }
if (site.key) s.siteKey = site.key;
if (!force && s.pageHash === hash && s.rows.some((r) => r.source === 'site')) {
s.lastCheckedAt = new Date().toISOString();
queueSave();
return { changed: false };
}
const { extractSchoolFees } = await import('../ai.js');
const got = await extractSchoolFees(text, site.feesGuidance || '');
if (!got.bands.length) throw new Error('No tuition fees found on the fees page.');
const sy = got.schoolYear || schoolYearOf(todayStr().slice(0, 7) >= `${todayStr().slice(0, 4)}-03` ? ymAdd(todayStr().slice(0, 7), 6) : todayStr().slice(0, 7));
const reFor = (b) => {
const hit = got.reEnrolment.find((r) => r.yearFrom <= b.yearFrom && b.yearTo <= r.yearTo)
|| got.reEnrolment.find((r) => r.yearFrom <= b.yearTo && b.yearFrom <= r.yearTo);
return hit ? hit.amount : 0;
};
// The page's figures replace earlier fetched rows for the SAME school
// year only; other years, and anything typed in by hand, stay.
s.rows = s.rows.filter((r) => !(r.schoolYear === sy && r.source === 'site'));
got.bands.forEach((b) => {
s.rows.push({
id: uid(), schoolYear: sy, band: b.label || `Years ${b.yearFrom}–${b.yearTo}`,
yearFrom: b.yearFrom, yearTo: b.yearTo, ageFrom: b.yearFrom + 4, ageTo: b.yearTo + 4,
annual: b.annual || (b.monthly ? b.monthly * (b.instalments || 10) : 0), monthly: b.monthly || null,
currency: got.currency, reEnrolment: reFor(b), source: 'site',
});
});
Object.assign(s, { source: site.label, url: site.feesUrl, fetchedAt: new Date().toISOString(), lastCheckedAt: new Date().toISOString(), pageHash: hash, paymentNote: got.paymentNote });
queueSave();
return { changed: true, schoolYear: sy, bands: got.bands.length };
}

// ---- Panel (rendered inside the Family tab's school calendar list) ----

const money = (n) => `£${Math.round(n).toLocaleString('en-GB')}`;
function rowEditorHtml(r) {
const years = allSchoolYears();
const yearOpts = [...new Set([...years, r.schoolYear])].sort().map((y) => `<option value="${y}"${y === r.schoolYear ? ' selected' : ''}>${y}</option>`).join('');
const ygOpts = (sel) => Array.from({ length: 14 }, (_, i) => `<option value="${i}"${Number(sel) === i ? ' selected' : ''}>${i === 0 ? 'R' : i}</option>`).join('');
const curOpts = [...new Set([...CURRENCIES, String(r.currency || 'EUR').toUpperCase()])].map((c) => `<option${c === String(r.currency || 'EUR').toUpperCase() ? ' selected' : ''}>${c}</option>`).join('');
return `<tr data-fee-row="${escapeHtml(r.id)}">
<td><select data-fee-field="schoolYear">${yearOpts}</select></td>
<td><input list="school-fee-bands" data-fee-field="band" value="${escapeHtml(r.band || '')}" style="min-width:9em;"></td>
<td style="white-space:nowrap;"><select data-fee-field="yearFrom">${ygOpts(r.yearFrom)}</select>–<select data-fee-field="yearTo">${ygOpts(r.yearTo)}</select></td>
<td><input type="number" min="0" step="1" data-fee-field="annual" value="${escapeHtml(String(r.annual ?? ''))}" style="width:7em;"></td>
<td><select data-fee-field="currency">${curOpts}</select></td>
<td><input type="number" min="0" step="1" data-fee-field="reEnrolment" value="${escapeHtml(String(r.reEnrolment ?? ''))}" style="width:6em;"></td>
<td class="settings-note" style="margin:0;">${r.source === 'site' ? 'From the page' : 'Typed in'}</td>
<td><span class="tag-x" data-fee-remove="${escapeHtml(r.id)}" title="Remove this row" style="cursor:pointer;">&times;</span></td>
</tr>`;
}

function schoolFeesHtml() {
const s = store();
const st = settings();
const rows = [...s.rows].sort((a, b) => String(b.schoolYear).localeCompare(String(a.schoolYear)) || (a.yearFrom - b.yearFrom));
const bands = [...new Set(s.rows.map((r) => r.band).filter(Boolean))];
const years = schoolFeeYears();
const nowSy = schoolYearOf(todayStr().slice(0, 7));
const c = child();
const endLabel = c.dob ? new Date(`${lastYm()}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) : '';
const fetched = s.fetchedAt ? `read ${escapeHtml(new Date(s.fetchedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }))} from <a href="${escapeHtml(safeHref(s.url || ''))}" target="_blank" rel="noopener">the school’s fees page</a>` : 'not read from the school’s page yet';
const scheduleOpts = SCHEDULES.map((x) => `<option value="${x.value}"${x.value === st.schedule ? ' selected' : ''}>${escapeHtml(x.label)}</option>`).join('');
let prev = null;
const summary = years.map((y) => {
const step = prev && Math.round(y.annualGbp) > Math.round(prev.annualGbp * 1.15) ? ' style="font-weight:600;"' : '';
prev = y;
return `<tr${y.schoolYear === nowSy ? ' class="is-current"' : ''}${step}>
<td>${escapeHtml(y.schoolYear)}${y.schoolYear === nowSy ? ' (now)' : ''}</td><td>${escapeHtml(y.yearGroupLabel)}</td><td>${escapeHtml(y.band)}${y.bandGap ? ' *' : ''}</td>
<td style="text-align:right;font-variant-numeric:tabular-nums;">${money(y.annualGbp)}</td>
<td style="text-align:right;font-variant-numeric:tabular-nums;">${money(y.annualGbp / 12)}</td>
<td class="settings-note" style="margin:0;">${escapeHtml(y.basis)}</td></tr>`;
}).join('');
return `<div class="cal-row" id="school-fees-block">
<div class="cal-head"><span class="cal-name">School fees${c.dob ? ` — ${escapeHtml(c.name)}` : ''}</span>
<button class="sync-btn sm inline" type="button" id="school-fees-fetch-btn" title="Read the fees page again now">Read fees page</button></div>
<div class="settings-note" style="margin:2px 0 6px;">${c.dob ? `Paid to the school until ${escapeHtml(endLabel)}` : 'Load your private details file to project these (it holds the date of birth)'}: ${fetched}.${s.paymentNote ? ` ${escapeHtml(s.paymentNote)}` : ''} <span id="school-fees-status"></span></div>
<div class="sync-row" style="flex-wrap:wrap;align-items:flex-start;gap:8px;margin:4px 0;">
<label class="settings-note" style="margin:0;">Paid as <select id="school-fees-schedule">${scheduleOpts}</select></label>
<label class="settings-note" style="margin:0;">Fee rises <input type="number" step="0.5" min="0" max="20" id="school-fees-inflation" value="${st.inflationPct}" style="width:4.5em;">%/yr</label>
<label class="settings-note" style="margin:0;" title="${s.fxManual ? 'Typed in by hand; clear the box to go back to the daily rate' : `ECB reference rate${s.fxAt ? ` on ${escapeHtml(s.fxAt)}` : ''}, refreshed each time the page is read`}">£ per € <input type="number" step="0.0001" min="0" id="school-fees-fx" value="${st.fx}" style="width:6em;"></label>
</div>
<details style="margin:6px 0;"><summary>Fees by year group (${rows.length} row${rows.length === 1 ? '' : 's'})</summary>
<datalist id="school-fee-bands">${bands.map((b) => `<option value="${escapeHtml(b)}">`).join('')}</datalist>
<div style="overflow-x:auto;"><table class="rs-table"><thead><tr><th>School year</th><th>Band</th><th>Years</th><th>Per year</th><th>Currency</th><th>Re-enrolment</th><th>Source</th><th></th></tr></thead>
<tbody>${rows.map(rowEditorHtml).join('') || '<tr><td colspan="8" class="settings-note">None yet. The starting figure from your private details is used until the page is read or a row is added.</td></tr>'}</tbody></table></div>
<button class="sync-btn sm inline" type="button" id="school-fees-add-btn" style="margin-top:6px;">Add a row</button>
</details>
<details open style="margin:6px 0;"><summary>What it comes to each year</summary>
<div style="overflow-x:auto;"><table class="rs-table"><thead><tr><th>School year</th><th>Year group</th><th>Band</th><th style="text-align:right;">Per year</th><th style="text-align:right;">Per month</th><th>Basis</th></tr></thead><tbody>${summary}</tbody></table></div>
${years.some((y) => y.bandGap) ? '<div class="settings-note" style="margin:2px 0 0;">* Not listed on the page; the next band up is used.</div>' : ''}
</details>
</div>`;
}

function bindSchoolFees(root, rerender, runFetch) {
const s = store();
const block = root.querySelector('#school-fees-block');
if (!block) return;
const sched = block.querySelector('#school-fees-schedule');
if (sched) sched.addEventListener('change', () => { s.schedule = sched.value; queueSave(); rerender(); });
const inf = block.querySelector('#school-fees-inflation');
if (inf) inf.addEventListener('change', () => { const v = Number(inf.value); s.inflationPct = isFinite(v) && inf.value !== '' ? v : DEFAULT_INFLATION_PCT; queueSave(); rerender(); });
const fx = block.querySelector('#school-fees-fx');
if (fx) fx.addEventListener('change', () => {
const v = Number(fx.value);
if (fx.value === '' || !isFinite(v) || v <= 0) { s.fxManual = false; delete s.fxToGbp; } else { s.fxToGbp = v; s.fxManual = true; }
queueSave(); rerender();
});
block.querySelectorAll('[data-fee-row]').forEach((tr) => {
const row = s.rows.find((r) => r.id === tr.dataset.feeRow);
if (!row) return;
tr.querySelectorAll('[data-fee-field]').forEach((input) => {
input.addEventListener('change', () => {
const f = input.dataset.feeField;
const numeric = ['yearFrom', 'yearTo', 'annual', 'reEnrolment'].includes(f);
row[f] = numeric ? (input.value === '' ? '' : Number(input.value)) : input.value;
if (f === 'yearFrom' || f === 'yearTo') { row.ageFrom = Number(row.yearFrom) + 4; row.ageTo = Number(row.yearTo) + 4; }
if (f === 'annual') row.monthly = null;
row.source = 'manual'; // edited by hand: a later page read won't overwrite it
queueSave(); rerender();
});
});
});
block.querySelectorAll('[data-fee-remove]').forEach((x) => x.addEventListener('click', () => {
s.rows = s.rows.filter((r) => r.id !== x.dataset.feeRemove);
queueSave(); rerender();
}));
const add = block.querySelector('#school-fees-add-btn');
if (add) add.addEventListener('click', () => {
const sy = schoolYearOf(todayStr().slice(0, 7));
const yg = child().dob ? Math.max(0, Math.min(13, yearGroupFor(sy))) : 1;
s.rows.push({ id: uid(), schoolYear: sy, band: '', yearFrom: yg, yearTo: yg, ageFrom: yg + 4, ageTo: yg + 4, annual: '', currency: 'EUR', reEnrolment: '', source: 'manual' });
queueSave(); rerender();
// Reopen the rows fold after the re-render.
const det = root.querySelector('#school-fees-block details');
if (det) det.open = true;
});
const btn = block.querySelector('#school-fees-fetch-btn');
if (btn && runFetch) btn.addEventListener('click', async () => {
const status = block.querySelector('#school-fees-status');
if (status) status.textContent = 'Reading…';
try {
const r = await runFetch();
rerender();
const st2 = root.querySelector('#school-fees-status');
if (st2) st2.textContent = r && r.changed ? `Read ${r.bands} band${r.bands === 1 ? '' : 's'} for ${r.schoolYear}.` : 'No change on the page.';
} catch (err) {
const st2 = root.querySelector('#school-fees-status');
if (st2) st2.innerHTML = err.name === 'MissingKeyError' ? `Needs your Anthropic key in ${MISSING_KEY_LINK_HTML}.` : `Couldn’t read it: ${escapeHtml(err.message || String(err))}`;
}
});
}

function setSchoolFeesSite(key) { if (key && store().siteKey !== key) store().siteKey = key; }

export { setSchoolFeesSite, schoolFeesForMonth, schoolFeeYears, feeForSchoolYear, checkSchoolFees, schoolFeesHtml, bindSchoolFees, schoolYearOf, yearGroupFor, SCHEDULES as SCHOOL_FEE_SCHEDULES };
