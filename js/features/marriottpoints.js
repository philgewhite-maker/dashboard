// Marriott Vacation Club points: a per-Use-Year ledger, points allocated to
// trips (draft or booked, the same way a trip's annual leave can be draft),
// what is still unallocated by the banking deadline and by the end of the
// Use Year, and the key dates as reminders.
//
// Rules (Abound by Marriott Vacations / Vacation Club Points), from Marriott's
// own owner pages -- only the RULES live here; the owner's own figures (tier,
// Use Year start, allotment, banked/borrowed points) live in data:
// - Banking deadline before the end of the current Use Year, by benefit
//   level: Owner 6 months, Select 6, Executive 4, Presidential 4, Chairman's
//   Club 2. Banked points are used in the following Use Year (Presidential
//   1.5 Use Years, Chairman's Club 2). Banked points cannot be banked again.
//   https://ownerservices.marriottvacationclub.com/webcopy/weblink/recurring/banking-rules.html
// - Electing to take Club Points instead of a Week (Weeks owners): by
//   30 September of the year before for Owner/Select/Executive, 31 October
//   for Presidential/Chairman's Club; irreversible once made.
//   https://insider.marriottvacationclub.com/education/how-to-elect-to-receive-club-points
// Both pages are older than today, so every offset is editable in the
// panel's settings in case Marriott has changed them.
import { data, queueSave } from '../state.js';
import { escapeHtml, todayStr, daysUntil, scrollAndFlash } from '../utils.js';
import { tripChipHtml, bindTripChips, tripById } from './travel.js';

const TIERS = {
  Owner: { bankMonths: 6, bankedUseYears: 1, electionDeadline: '09-30' },
  Select: { bankMonths: 6, bankedUseYears: 1, electionDeadline: '09-30' },
  Executive: { bankMonths: 4, bankedUseYears: 1, electionDeadline: '09-30' },
  Presidential: { bankMonths: 4, bankedUseYears: 1.5, electionDeadline: '10-31' },
  "Chairman's Club": { bankMonths: 2, bankedUseYears: 2, electionDeadline: '10-31' },
};
const STATUS_ORDER = ['', 'draft', 'booked'];
const STATUS_TITLES = {
  '': 'No points on this trip — click to allocate draft points',
  draft: 'Draft points — click to mark booked',
  booked: 'Booked with points — click to clear',
};
const DEFAULT_SETTINGS = { tier: 'Select', useYearStartMonth: 1, bankMonths: '', electionRequired: false, electionDeadline: '' };

const num = (v) => { const n = Number(String(v ?? '').replace(/[,\s]/g, '')); return String(v ?? '').trim() !== '' && isFinite(n) ? n : 0; };
const pts = (n) => Math.round(n).toLocaleString('en-GB');
const fmtDate = (iso) => { const d = String(iso || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : String(iso || ''); };

function store() {
  if (!data.marriottPoints || typeof data.marriottPoints !== 'object') data.marriottPoints = {};
  const s = data.marriottPoints;
  if (!s.settings || typeof s.settings !== 'object') s.settings = {};
  if (!s.years || typeof s.years !== 'object') s.years = {};
  return s;
}
function settings() {
  const s = { ...DEFAULT_SETTINGS, ...store().settings };
  const tier = TIERS[s.tier] || TIERS.Select;
  return { ...s, tierRules: tier, bankMonthsEff: s.bankMonths !== '' && s.bankMonths != null ? num(s.bankMonths) : tier.bankMonths, electionMd: s.electionDeadline || tier.electionDeadline };
}

// Use Year Y runs from month M of Y to the day before month M of Y+1.
function useYearRange(y) {
  const m = Math.min(12, Math.max(1, num(settings().useYearStartMonth) || 1));
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const endD = new Date(Date.UTC(y + 1, m - 1, 0));
  return { start, end: endD.toISOString().slice(0, 10) };
}
function useYearOf(dateStr) {
  const y = Number(String(dateStr).slice(0, 4));
  const { start } = useYearRange(y);
  return dateStr < start ? y - 1 : y;
}
function bankingDeadline(y) {
  const { end } = useYearRange(y);
  const d = new Date(`${end}T00:00:00Z`);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - settings().bankMonthsEff + 1);
  d.setUTCDate(0); // last day of the month N months before the end month
  return d.toISOString().slice(0, 10);
}
function electionDeadline(y) {
  return `${y - 1}-${settings().electionMd}`;
}

function tripPoints(trip) {
  const p = trip && trip.marriottPoints;
  if (!p || typeof p !== 'object' || !p.status) return null;
  return { amount: num(p.amount), status: p.status, useYear: Number(p.useYear) || (trip.startDate ? useYearOf(trip.startDate) : useYearOf(todayStr())) };
}

function yearRow(y) {
  const r = store().years[y] || {};
  return { allotment: num(r.allotment), bankedIn: num(r.bankedIn), borrowedIn: num(r.borrowedIn), borrowedOut: num(r.borrowedOut), usedOther: num(r.usedOther) };
}

// The ledger for one Use Year.
function ledgerFor(y) {
  const r = yearRow(y);
  const trips = (data.trips || []).map((t) => ({ trip: t, p: tripPoints(t) })).filter((x) => x.p && x.p.useYear === y);
  const draft = trips.filter((x) => x.p.status === 'draft').reduce((n, x) => n + x.p.amount, 0);
  const booked = trips.filter((x) => x.p.status === 'booked').reduce((n, x) => n + x.p.amount, 0);
  const available = r.allotment + r.bankedIn + r.borrowedIn - r.borrowedOut;
  const outstanding = available - r.usedOther - booked - draft;
  // Banked-in points cannot be banked again, so they are used first and
  // only this year's own allotment left over can be banked.
  const usedTotal = r.usedOther + booked + draft;
  const bankedLeft = Math.max(0, r.bankedIn - usedTotal);
  const bankable = Math.max(0, outstanding - bankedLeft);
  const { start, end } = useYearRange(y);
  return { y, ...r, trips, draft, booked, available, outstanding, bankedLeft, bankable, start, end, bankBy: bankingDeadline(y), hasData: !!(r.allotment || r.bankedIn || trips.length) };
}

function relevantYears() {
  const now = useYearOf(todayStr());
  const ys = new Set([now, now + 1]);
  Object.keys(store().years).forEach((k) => { const n = Number(k); if (n >= now - 1 && n <= now + 3) ys.add(n); });
  (data.trips || []).forEach((t) => { const p = tripPoints(t); if (p && p.useYear >= now - 1) ys.add(p.useYear); });
  return [...ys].sort((a, b) => a - b);
}

// Key dates in the next 18 months: [{id, date, kind, title, detail, y}].
function marriottKeyDates(from = todayStr(), months = 18) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const toStr = new Date(Date.UTC(fy, fm - 1 + months, fd)).toISOString().slice(0, 10);
  const s = settings();
  const out = [];
  const y0 = useYearOf(from) - 1;
  for (let y = y0; y <= y0 + 4; y++) {
    const { start, end } = useYearRange(y);
    const l = ledgerFor(y);
    out.push({ id: `start-${y}`, date: start, kind: 'start', y, title: `Use Year ${y} starts`, detail: l.allotment ? `${pts(l.allotment)} points arrive` : 'New allotment arrives' });
    out.push({ id: `bank-${y}`, date: l.bankBy, kind: 'bank', y, title: `Banking deadline, Use Year ${y}`, detail: `${s.tier}: bank unused ${y} points by this date (${s.bankMonthsEff} months before the Use Year ends)${l.hasData ? ` — ${pts(l.bankable)} could be banked` : ''}` });
    out.push({ id: `end-${y}`, date: end, kind: 'end', y, title: `Use Year ${y} ends`, detail: `Unbanked ${y} points${l.bankedIn ? ' and points banked into it' : ''} expire${l.hasData ? ` — ${pts(Math.max(0, l.outstanding))} unallocated` : ''}` });
    if (s.electionRequired) out.push({ id: `elect-${y}`, date: electionDeadline(y), kind: 'elect', y, title: `Election deadline for Use Year ${y}`, detail: 'Elect to take Club Points instead of your Week (cannot be reversed)' });
  }
  return out.filter((d) => d.date >= from && d.date <= toStr).sort((a, b) => a.date.localeCompare(b.date));
}

// Reminders for the nudge pool: deadlines within 60 days, plus unallocated
// points within 90 days of the banking deadline.
function marriottNudges() {
  const out = [];
  marriottKeyDates(todayStr(), 3).forEach((d) => {
    const dn = daysUntil(d.date);
    if (dn > 60 || d.kind === 'start') return;
    const l = ledgerFor(d.y);
    if ((d.kind === 'bank' || d.kind === 'end') && (!l.hasData || l.outstanding <= 0)) return;
    out.push({ text: `Marriott: ${d.title} on ${fmtDate(d.date)} (${dn} days). ${d.detail}.`, target: { type: 'marriott', id: d.id }, signals: { kind: `marriott-${d.kind}`, daysUntil: dn }, category: 'travel' });
  });
  return out;
}

function revealMarriott(id) {
  import('../tabs.js').then(({ switchTab }) => {
    switchTab('travel');
    setTimeout(() => scrollAndFlash(id ? `[data-mvcp-date="${id}"], #marriott-points-panel` : '#marriott-points-panel'), 80);
  });
}

// ---------- Per-trip control (mounted into travel.js's trip card) ----------
function marriottTripControlHtml(trip) {
  if (!trip) return '';
  const p = trip.marriottPoints || {};
  const status = p.status || '';
  const uy = Number(p.useYear) || (trip.startDate ? useYearOf(trip.startDate) : useYearOf(todayStr()));
  const years = [uy - 1, uy, uy + 1];
  return `<div class="alloc-card mvcp-trip" style="margin-top:6px;padding:6px 10px;" data-mvcp-block="${escapeHtml(trip.id)}">
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
<button type="button" class="leave-status-dot status-${status === 'booked' ? 'approved' : status || 'none'}" data-mvcp-cycle="${escapeHtml(trip.id)}" title="${escapeHtml(STATUS_TITLES[status])}"></button>
<span class="field-label" style="margin:0;">Marriott points</span>
${status ? `<span class="settings-note" style="margin:0;">${status === 'draft' ? 'Draft' : 'Booked'}</span>
<input type="number" min="0" step="250" data-mvcp-amount="${escapeHtml(trip.id)}" value="${escapeHtml(String(p.amount ?? ''))}" placeholder="points" style="width:90px;" title="Points this trip uses (or is expected to)">
<select data-mvcp-year="${escapeHtml(trip.id)}" title="Which Use Year's points pay for it">${years.map((y) => `<option value="${y}"${y === uy ? ' selected' : ''}>Use Year ${y}</option>`).join('')}</select>
<span class="inline-goto-link" data-goto-tab="travel" data-goto-target="#marriott-points-panel">Points summary</span>` : ''}
</div></div>`;
}

function bindMarriottTripControls(root, rerender) {
  root.querySelectorAll('[data-mvcp-cycle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = tripById(btn.dataset.mvcpCycle);
      if (!t) return;
      const p = t.marriottPoints || {};
      const next = STATUS_ORDER[(STATUS_ORDER.indexOf(p.status || '') + 1) % STATUS_ORDER.length];
      t.marriottPoints = next ? { amount: p.amount ?? '', useYear: p.useYear || (t.startDate ? useYearOf(t.startDate) : useYearOf(todayStr())), status: next } : { ...p, status: '' };
      queueSave();
      if (rerender) rerender();
      renderMarriottPoints();
    });
  });
  root.querySelectorAll('[data-mvcp-amount],[data-mvcp-year]').forEach((input) => {
    input.addEventListener('change', () => {
      const id = input.dataset.mvcpAmount || input.dataset.mvcpYear;
      const t = tripById(id);
      if (!t) return;
      t.marriottPoints = { ...(t.marriottPoints || {}) };
      if (input.dataset.mvcpAmount) t.marriottPoints.amount = input.value === '' ? '' : Number(input.value);
      else t.marriottPoints.useYear = Number(input.value);
      queueSave();
      renderMarriottPoints();
    });
  });
}

// ---------- Panel ----------
function scannedBalanceHtml() {
  const pb = data.marriottAvailability && data.marriottAvailability.pointsBalance;
  if (!pb || !Number.isFinite(pb.balance)) return '';
  return `<div class="settings-note" style="margin:4px 0;">Marriott's own figure: ${pts(pb.balance)} points left this Use Year${pb.potentialBalance != null ? `, ${pts(pb.potentialBalance)} next` : ''} (read ${escapeHtml(fmtDate(pb.asOf))} from the availability scan above). Compare with "Not yet allocated" below; draft trips are not booked with Marriott yet.</div>`;
}

function ledgerTableHtml(years) {
  const field = (y, key, v, title) => `<input type="number" min="0" step="250" class="settings-input mvcp-in" data-mvcp-ledger="${y}:${key}" value="${v || ''}" placeholder="0" title="${escapeHtml(title)}">`;
  const rows = years.map((y) => {
    const l = ledgerFor(y);
    const r = store().years[y] || {};
    const warn = l.outstanding < 0 ? ' mvcp-neg' : '';
    return `<tr>
<th scope="row">${y}<div class="mvcp-sub">${escapeHtml(fmtDate(l.start))} – ${escapeHtml(fmtDate(l.end))}</div></th>
<td>${field(y, 'allotment', r.allotment, 'Points your ownership gives this Use Year')}</td>
<td>${field(y, 'bankedIn', r.bankedIn, 'Points banked into this Use Year from the year before')}</td>
<td>${field(y, 'borrowedIn', r.borrowedIn, 'Points borrowed into this Use Year from the next one')}</td>
<td>${field(y, 'borrowedOut', r.borrowedOut, 'Points this year lent to the year before (borrowed from here)')}</td>
<td>${field(y, 'usedOther', r.usedOther, 'Points already used or reserved that are not on a trip here')}</td>
<td class="mvcp-num">${pts(l.booked)}</td>
<td class="mvcp-num">${pts(l.draft)}</td>
<td class="mvcp-num${warn}"><b>${pts(l.outstanding)}</b></td>
<td class="mvcp-num">${pts(l.bankable)}<div class="mvcp-sub">by ${escapeHtml(fmtDate(l.bankBy))}</div></td>
</tr>`;
  }).join('');
  return `<div class="mvcp-table-wrap"><table class="rs-table mvcp-table"><thead><tr><th>Use Year</th><th>Allotment</th><th>Banked in</th><th>Borrowed in</th><th>Lent back</th><th>Used elsewhere</th><th class="mvcp-num">Booked trips</th><th class="mvcp-num">Draft trips</th><th class="mvcp-num">Not yet allocated</th><th class="mvcp-num">Could bank</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function allocationsHtml(years) {
  const items = years.flatMap((y) => ledgerFor(y).trips.map((x) => ({ y, ...x })));
  if (!items.length) return '<div class="settings-note">No trips have points on them yet. On a trip card above, click the dot next to <b>Marriott points</b> to add draft points.</div>';
  items.sort((a, b) => (a.trip.startDate || '').localeCompare(b.trip.startDate || ''));
  return `<div class="mvcp-allocs">${items.map((x) => `<div class="mvcp-alloc">${tripChipHtml(x.trip)}<span class="tag-chip mvcp-${x.p.status}">${x.p.status === 'draft' ? 'Draft' : 'Booked'}</span><span class="settings-note" style="margin:0;">${pts(x.p.amount)} pts · Use Year ${x.y}${x.trip.startDate ? ` · ${escapeHtml(fmtDate(x.trip.startDate))}` : ''}</span></div>`).join('')}</div>`;
}

function keyDatesHtml() {
  const dates = marriottKeyDates();
  if (!dates.length) return '';
  return `<div class="mvcp-dates">${dates.map((d) => {
    const dn = daysUntil(d.date);
    const cls = dn <= 30 ? 'soon' : '';
    return `<div class="mvcp-date" data-mvcp-date="${escapeHtml(d.id)}"><span class="expiry-badge ${cls}">${escapeHtml(fmtDate(d.date))}</span> <b>${escapeHtml(d.title)}</b> <span class="settings-note" style="margin:0;">${escapeHtml(d.detail)} · ${dn} days</span></div>`;
  }).join('')}</div>`;
}

function settingsHtml() {
  const s = settings();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `<details class="mvcp-fold"><summary>Membership settings — ${escapeHtml(s.tier)}, Use Year from ${months[(num(s.useYearStartMonth) || 1) - 1]}, bank ${s.bankMonthsEff} months before the end</summary>
<div class="sync-row" style="flex-wrap:wrap;gap:8px;align-items:flex-end;">
<label class="settings-note mvcp-field">Benefit level<select data-mvcp-setting="tier">${Object.keys(TIERS).map((t) => `<option${t === s.tier ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select></label>
<label class="settings-note mvcp-field">Use Year starts<select data-mvcp-setting="useYearStartMonth">${months.map((m, i) => `<option value="${i + 1}"${i + 1 === num(s.useYearStartMonth) ? ' selected' : ''}>${m}</option>`).join('')}</select></label>
<label class="settings-note mvcp-field">Bank by (months before end)<input type="number" min="0" max="12" class="settings-input" data-mvcp-setting="bankMonths" value="${escapeHtml(String(s.bankMonths ?? ''))}" placeholder="${s.tierRules.bankMonths}" style="width:70px;" title="Blank uses the benefit level's rule"></label>
<label class="settings-note mvcp-field mvcp-check"><input type="checkbox" data-mvcp-setting="electionRequired"${s.electionRequired ? ' checked' : ''}> I own Weeks and elect Points each year</label>
${s.electionRequired ? electionPickerHtml(s) : ''}
</div>
<div class="settings-note">Rules from Marriott's owner pages (banking deadline by benefit level; election by 30 Sep, or 31 Oct for Presidential and Chairman's Club). Check your owner account if Marriott has changed them.</div>
</details>`;
}

function renderMarriottPoints() {
  const el = document.getElementById('marriott-points-body');
  if (!el) return;
  const years = relevantYears();
  const now = ledgerFor(useYearOf(todayStr()));
  const badge = document.getElementById('marriott-points-count');
  if (badge) badge.textContent = now.hasData ? `${pts(now.outstanding)} unallocated in ${now.y}` : '';
  el.innerHTML = `${scannedBalanceHtml()}
${ledgerTableHtml(years)}
<div class="mvcp-sub" style="margin:4px 0 10px;">"Not yet allocated" = available − used elsewhere − booked − draft. "Could bank" leaves out points banked into the year, which cannot be banked again.</div>
<h3 class="mvcp-h">Trips using points</h3>
${allocationsHtml(years)}
<h3 class="mvcp-h">Key dates, next 18 months</h3>
${keyDatesHtml()}
${settingsHtml()}`;
  bindTripChips();
  if (!el.dataset.bound) {
    el.dataset.bound = '1';
    el.addEventListener('change', (e) => {
      const t = e.target;
      const s = store();
      if (t.dataset.mvcpLedger) {
        const [y, key] = t.dataset.mvcpLedger.split(':');
        s.years[y] = { ...(s.years[y] || {}), [key]: t.value === '' ? '' : Number(t.value) };
      } else if (t.dataset.mvcpElect) {
        const box = t.closest('label');
        const m = box.querySelector('[data-mvcp-elect="m"]').value;
        const d = box.querySelector('[data-mvcp-elect="d"]').value;
        if (!m) s.settings.electionDeadline = '';
        else {
          // Clamp the day to the month's length (no 31 Sep).
          const max = new Date(Date.UTC(2001, Number(m), 0)).getUTCDate();
          s.settings.electionDeadline = `${m}-${String(Math.min(Number(d) || 1, max)).padStart(2, '0')}`;
        }
      } else if (t.dataset.mvcpSetting) {
        const k = t.dataset.mvcpSetting;
        s.settings[k] = t.type === 'checkbox' ? t.checked : t.value;
      } else return;
      queueSave();
      renderMarriottPoints();
    });
  }
}

// Election deadline as month + day selects (no free text). Blank month =
// the benefit level's own default.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function electionPickerHtml(s) {
  const [cm, cd] = (s.electionDeadline || '').split('-');
  const def = s.tierRules.electionDeadline.split('-');
  const defText = `${Number(def[1])} ${MONTHS[Number(def[0]) - 1]}`;
  const mOpts = [`<option value=""${cm ? '' : ' selected'}>Default (${defText})</option>`]
    .concat(MONTHS.map((m, i) => { const v = String(i + 1).padStart(2, '0'); return `<option value="${v}"${v === cm ? ' selected' : ''}>${m}</option>`; })).join('');
  const dOpts = Array.from({ length: 31 }, (_, i) => { const v = String(i + 1).padStart(2, '0'); return `<option value="${v}"${v === (cd || def[1]) ? ' selected' : ''}>${i + 1}</option>`; }).join('');
  return `<label class="settings-note mvcp-field">Election deadline (year before)<span style="display:inline-flex;gap:4px;"><select class="settings-input" data-mvcp-elect="d"${cm ? '' : ' disabled'}>${dOpts}</select><select class="settings-input" data-mvcp-elect="m">${mOpts}</select></span></label>`;
}

function initMarriottPoints() {
  renderMarriottPoints();
}

export {
  renderMarriottPoints, initMarriottPoints, marriottTripControlHtml, bindMarriottTripControls,
  marriottNudges, revealMarriott, marriottKeyDates, ledgerFor, useYearOf, useYearRange, bankingDeadline, TIERS,
};
