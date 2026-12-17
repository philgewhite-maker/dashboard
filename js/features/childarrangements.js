// Recurring contact windows: a generic engine that turns a set of
// parenting-arrangement rules into dated visit windows, agree-by deadlines,
// draft trips and draft leave, 18 months ahead.
//
// Nothing specific to any family lives in this file. Every name, city,
// clause, entitlement wording, rule parameter and planning-prompt line is
// read from private synced data:
//   data.childArrangements.order = { meta, clauses:[{ref,title,text}],
//     stayClauses:[refs], ongoing:[{ref,text}],
//     rules:[{type, id, icon, label, refs, entitlement, params}],
//     prompt:{familyContext, constraints[], ruleNotes{}, travelNotes} }
//   data.childArrangements.settings = { childName, childDob, homeCity,
//     childCity, schoolSiteKey, summerDays, homeAirport }
//   data.childArrangements.plans = { [windowId]: { status, start, end,
//     tripId, aiPlan } }
// loaded from the user's private details file (js/privatedata.js).
//
// Rule types this engine understands:
//   christmas-alternating        even/odd-year day counts, with or without 25 Dec
//   easter-alternating           even/odd-year day counts, with or without Good Friday-Easter Sunday
//   summer-block                 min-max days in the summer holiday
//   per-school-year-in-half-term N stays a school year, each in a half-term
//   per-school-year-weekend      N Friday-Sunday weekends a school year
//   per-calendar-year-visit      one visit a calendar year, dates agreed by notice
//   birthday-reminder            a reminder before the child's birthday
//
// Windows are worked out, never stored; only the plan for each is saved.
// While school holiday dates are unknown a window is "provisional"
// (typical dates); once the school calendar check (schoolcalendar.js) has
// found the matching holiday it becomes "school dates known".
import { data, queueSave } from '../state.js';
import { schoolSites } from '../privatedata.js';
import { uid, escapeHtml, todayStr, dateStrAdd, daysUntil, scrollAndFlash, MISSING_KEY_LINK_HTML } from '../utils.js';
// --- visit ideas hook (js/data/visitideas.js) ---
import { tripRangeFor } from './planner.js';
import { isHomeWindow } from './homestays.js';
import { effectiveLeaveDays } from './leave.js';
import { ideasFor, hubFor, fmtMins, CHECKED as IDEAS_CHECKED } from '../data/visitideas.js';
// --- end visit ideas hook ---

const HORIZON_MONTHS = 18;
const SOON_DAYS = 45;

const PLAN_STATUSES = [
  { value: '', label: 'Not started' },
  { value: 'requested', label: 'Requested' },
  { value: 'agreed', label: 'Agreed in writing' },
  { value: 'done', label: 'Done' },
  { value: 'skipped', label: 'Not taking' },
];
const SETTLED = new Set(['agreed', 'done', 'skipped']);

// ---------- data ----------
function store() {
  if (!data.childArrangements || typeof data.childArrangements !== 'object') data.childArrangements = {};
  const ca = data.childArrangements;
  if (!ca.plans || typeof ca.plans !== 'object') ca.plans = {};
  if (!ca.settings || typeof ca.settings !== 'object') ca.settings = {};
  return ca;
}
function order() {
  const o = store().order;
  return o && typeof o === 'object' && Array.isArray(o.rules) && o.rules.length ? o : null;
}
function settings() {
  return { childName: 'your child', childDob: '', homeCity: '', childCity: '', schoolSiteKey: '', summerDays: 0, homeAirport: '', ...store().settings };
}
function planFor(id) {
  const ca = store();
  if (!ca.plans[id]) ca.plans[id] = {};
  return ca.plans[id];
}
const clause = (ref) => ((order() || {}).clauses || []).find((c) => c.ref === ref);

// ---------- date helpers (all 'YYYY-MM-DD', UTC) ----------
const dow = (d) => new Date(`${d}T00:00:00Z`).getUTCDay(); // 0 Sun .. 6 Sat
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 864e5);
const nextDow = (d, target) => dateStrAdd(d, (target - dow(d) + 7) % 7);
const prevDow = (d, target) => dateStrAdd(d, -((dow(d) - target + 7) % 7));
const addMonths = (d, n) => { const [y, m, dd] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 + n, dd)); return t.toISOString().slice(0, 10); };
const maxD = (a, b) => (a > b ? a : b);
const fmtDate = (d, opts = { day: 'numeric', month: 'short', year: 'numeric' }) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { ...opts, timeZone: 'UTC' }) : '');
const fmtRange = (s, e) => {
  if (!s) return 'Dates to agree';
  if (!e || e === s) return fmtDate(s, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const sameYear = s.slice(0, 4) === e.slice(0, 4);
  return `${fmtDate(s, { weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })} – ${fmtDate(e, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}`;
};
const monthKey = (d) => d.slice(0, 7);
const monthLabel = (ym) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const md = (y, monthDay, fallback) => `${y}-${monthDay || fallback}`;
const syLabel = (sy) => `${sy}/${String(sy + 1).slice(2)}`;

// Anonymous Gregorian algorithm.
function easterSunday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// ---------- school holidays ----------
function schoolUpdate() {
  const key = settings().schoolSiteKey;
  if (!key) return null;
  const ups = (data.schoolCalendarUpdates || []).filter((u) => u.siteKey === key);
  return ups.sort((a, b) => String(b.foundAt || '').localeCompare(String(a.foundAt || '')))[0] || null;
}
function schoolPeriods() {
  const key = settings().schoolSiteKey;
  if (!key) return [];
  const seen = new Set();
  const out = [];
  (data.schoolCalendarUpdates || []).filter((u) => u.siteKey === key).forEach((u) => {
    (u.periods || []).forEach((p) => {
      if (!p.start || !p.end) return;
      const k = `${p.start}|${p.end}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ start: p.start, end: p.end, label: p.label || '' });
    });
  });
  return out.sort((a, b) => a.start.localeCompare(b.start));
}
const covering = (periods, date) => periods.find((p) => p.start <= date && p.end >= date) || null;
const periodLen = (p) => daysBetween(p.start, p.end) + 1;

// Half-terms of school year sy (Sept sy - Aug sy+1): short breaks that are
// not Christmas, Easter or summer. Without school data, the usual
// British-calendar weeks: late October, mid February, late May.
function halfTerms(sy, periods) {
  const from = `${sy}-09-01`;
  const to = `${sy + 1}-07-15`;
  const xmas = covering(periods, `${sy}-12-25`);
  const easter = easterSunday(sy + 1);
  const eas = covering(periods, easter) || covering(periods, dateStrAdd(easter, 1));
  const found = periods.filter((p) => p.start >= from && p.start <= to && periodLen(p) >= 3 && periodLen(p) <= 12 && p !== xmas && p !== eas && !(eas && p.start <= eas.end && p.end >= eas.start));
  if (found.length) return found.map((p) => ({ start: p.start, end: p.end, label: p.label || 'Half-term', firm: true }));
  const week = (monday, label) => ({ start: dateStrAdd(monday, -2), end: dateStrAdd(monday, 6), label, firm: false });
  return [
    week(prevDow(`${sy}-10-31`, 1), 'October half-term (typical)'),
    week(prevDow(`${sy + 1}-02-21`, 1), 'February half-term (typical)'),
    week(prevDow(`${sy + 1}-05-31`, 1), 'May half-term (typical)'),
  ];
}

// ---------- rule types ----------
function baseWindow(rule, id, fields) {
  return {
    id, rule, kind: rule.type, ruleId: rule.id, icon: rule.icon || '•', kindLabel: rule.label || rule.type,
    refs: rule.refs || [], entitlement: rule.entitlement || '', deadline: null, range: null, proposed: null,
    firm: false, note: '', destination: (rule.params || {}).destination || settings().childCity || '', ...fields,
  };
}
const deadlineOn = (date, p, fallbackText) => ({ date, ref: p.deadlineRef || p.noticeRef || '', text: p.deadlineText || fallbackText });
function noticeDeadline(start, p) {
  const months = Number(p.noticeMonths) || 0;
  return start && months ? { date: addMonths(start, -months), ref: p.noticeRef || '', text: `Agreed in writing (${months} month${months === 1 ? '' : 's'} before travel)` } : null;
}

const RULE_TYPES = {
  'christmas-alternating'(rule, y, periods) {
    const p = rule.params || {};
    const even = y % 2 === 0;
    const days = Number(even ? p.evenDays : p.oddDays) || 0;
    if (!days) return [];
    const includes = even ? p.evenIncludesDay !== false : !!p.oddIncludesDay;
    const hol = covering(periods, `${y}-12-25`) || covering(periods, `${y}-12-24`);
    const range = hol ? { start: hol.start, end: hol.end } : { start: md(y, p.typicalStart, '12-19'), end: md(y + 1, p.typicalEnd, '01-06') };
    // With the 25th: a run ending two days after it. Without: starting the 27th.
    const s = includes ? maxD(range.start, dateStrAdd(`${y}-12-27`, -(days - 1))) : maxD(range.start, `${y}-12-27`);
    return [baseWindow(rule, `${rule.id}-${y}`, {
      title: `${rule.label} ${y}`,
      entitlement: (even ? p.evenEntitlement : p.oddEntitlement) || rule.entitlement || '',
      days,
      refs: [...((even ? p.evenRefs : p.oddRefs) || []), ...(rule.refs || [])],
      deadline: p.deadlineMonthDay ? deadlineOn(md(y, p.deadlineMonthDay), p, 'Dates confirmed in writing') : null,
      range, proposed: { start: s, end: dateStrAdd(s, days - 1) }, firm: !!hol,
    })];
  },
  'easter-alternating'(rule, y, periods) {
    const p = rule.params || {};
    const even = y % 2 === 0;
    const days = Number(even ? p.evenDays : p.oddDays) || 0;
    if (!days) return [];
    const includes = even ? p.evenIncludesFestive !== false : !!p.oddIncludesFestive;
    const e = easterSunday(y);
    const hol = covering(periods, e) || covering(periods, dateStrAdd(e, 1)) || covering(periods, dateStrAdd(e, -2));
    const range = hol ? { start: hol.start, end: hol.end } : { start: dateStrAdd(e, -9), end: dateStrAdd(e, 8) };
    // With the festive days: centred on Good Friday-Easter Sunday. Without: from Easter Monday.
    const s = includes ? dateStrAdd(e, -2 - Math.max(0, Math.floor((days - 3) / 2))) : dateStrAdd(e, 1);
    return [baseWindow(rule, `${rule.id}-${y}`, {
      title: `${rule.label} ${y}`,
      entitlement: (even ? p.evenEntitlement : p.oddEntitlement) || rule.entitlement || '',
      days,
      refs: [...((even ? p.evenRefs : p.oddRefs) || []), ...(rule.refs || [])],
      deadline: p.deadlineMonthDay ? deadlineOn(md(y, p.deadlineMonthDay), p, 'Dates confirmed in writing') : null,
      range, proposed: { start: s, end: dateStrAdd(s, days - 1) }, firm: !!hol,
      note: `Easter Sunday is ${fmtDate(e)}.`,
    })];
  },
  'summer-block'(rule, y, periods) {
    const p = rule.params || {};
    const hol = periods.find((x) => x.start <= `${y}-07-20` && x.end >= `${y}-07-20` && periodLen(x) >= 28);
    const range = hol ? { start: hol.start, end: hol.end } : { start: md(y, p.typicalStart, '06-20'), end: md(y, p.typicalEnd, '08-31') };
    const min = Number(p.minDays) || 7;
    const max = Number(p.maxDays) || min;
    const len = Math.min(max, Math.max(min, Number(settings().summerDays) || min));
    let start = nextDow(maxD(range.start, md(y, p.suggestFrom, '07-10')), 6);
    if (dateStrAdd(start, len - 1) > range.end) start = dateStrAdd(range.end, -(len - 1));
    return [baseWindow(rule, `${rule.id}-${y}`, {
      title: `${rule.label} ${y}`,
      days: len,
      deadline: p.deadlineMonthDay ? deadlineOn(md(y, p.deadlineMonthDay), p, 'Dates confirmed in writing') : null,
      range, proposed: { start, end: dateStrAdd(start, len - 1) }, firm: !!hol,
    })];
  },
  'per-school-year-in-half-term'(rule, sy, periods, today) {
    const p = rule.params || {};
    const count = Number(p.count) || 1;
    const days = Number(p.days) || 3;
    // Ids are fixed per school year and slot (rule-sy-1, rule-sy-2...). A slot
    // that already has dates (typed into its plan, or a linked trip) keeps
    // them and uses up the half-term they fall in; the slots without dates
    // take the remaining future half-terms in order. Before this, slot i
    // was simply the i-th future half-term, so once slot 1 was used in
    // October slot 2 skipped February and was offered in May.
    const all = halfTerms(sy, periods);
    const fixed = Array.from({ length: count }, (_, i) => slotDates(`${rule.id}-${sy}-${i + 1}`));
    const usedHt = new Set();
    fixed.forEach((d) => {
      if (!d) return;
      const k = all.findIndex((t, j) => !usedHt.has(j) && d.start <= t.end && d.end >= t.start);
      if (k >= 0) usedHt.add(k);
    });
    const free = all.filter((t, j) => !usedHt.has(j) && t.end >= today);
    let next = 0;
    return Array.from({ length: count }, (_, i) => {
      const d = fixed[i];
      const t = d ? (all.find((h) => d.start <= h.end && d.end >= h.start) || null) : (free[next++] || null);
      const proposed = t ? { start: t.start, end: dateStrAdd(t.start, days - 1) } : null;
      return baseWindow(rule, `${rule.id}-${sy}-${i + 1}`, {
        title: `${rule.label} ${i + 1} of ${count}, ${syLabel(sy)}`,
        days,
        range: t ? { start: t.start, end: t.end } : { start: `${sy}-09-01`, end: `${sy + 1}-07-31` },
        proposed,
        deadline: noticeDeadline(proposed && proposed.start, p),
        firm: !!(t && t.firm),
        note: t ? `${t.label}.` : (d ? 'Planned outside a half-term.' : 'No half-term left in this school year — check whether this one was already used.'),
      });
    });
  },
  'per-school-year-weekend'(rule, sy, periods, today) {
    const p = rule.params || {};
    const count = Number(p.count) || 1;
    const earliest = maxD(`${sy}-09-01`, addMonths(today, Number(p.noticeMonths) || 0));
    const latest = `${sy + 1}-06-30`;
    const title = (n) => `${rule.label} ${n} of ${count}, ${syLabel(sy)}`;
    if (earliest > latest) {
      return Array.from({ length: count }, (_, i) => baseWindow(rule, `${rule.id}-${sy}-${i + 1}`, {
        title: title(i + 1), days: 3, range: { start: `${sy}-09-01`, end: latest }, proposed: null,
        note: 'Too late in the school year to give the notice needed — needs agreement.',
      }));
    }
    const span = daysBetween(earliest, latest);
    // Term time, clear of half-terms, Christmas and Easter.
    const easter = easterSunday(sy + 1);
    const avoid = [...periods, ...halfTerms(sy, periods),
      { start: `${sy}-12-15`, end: `${sy + 1}-01-08` },
      { start: dateStrAdd(easter, -12), end: dateStrAdd(easter, 10) }];
    const clash = (fri) => avoid.some((x) => x.start <= dateStrAdd(fri, 2) && x.end >= dateStrAdd(fri, -5));
    return Array.from({ length: count }, (_, i) => {
      let fri = nextDow(dateStrAdd(earliest, Math.round((span * (i + 1)) / (count + 1))), 5);
      for (let k = 0; k < 8 && clash(fri); k++) fri = dateStrAdd(fri, 7);
      return baseWindow(rule, `${rule.id}-${sy}-${i + 1}`, {
        title: title(i + 1), days: 3,
        range: { start: earliest, end: latest },
        proposed: { start: fri, end: dateStrAdd(fri, 2) },
        deadline: noticeDeadline(fri, p),
        note: 'Any term-time weekend; suggested dates spread them across the year.',
      });
    });
  },
  'per-calendar-year-visit'(rule, y) {
    const p = rule.params || {};
    return [baseWindow(rule, `${rule.id}-${y}`, {
      title: `${rule.label} ${y}`,
      days: null,
      range: { start: `${y}-01-01`, end: `${y}-12-31` },
      destination: p.destination || settings().homeCity || '',
      note: p.note || 'No dates set: agree them in writing in good time.',
    })];
  },
  'birthday-reminder'(rule, y) {
    const p = rule.params || {};
    const s = settings();
    if (!s.childDob) return [];
    const d = `${y}-${s.childDob.slice(5, 10)}`;
    const age = y - Number(s.childDob.slice(0, 4));
    return [baseWindow(rule, `${rule.id}-${y}`, {
      title: `${s.childName} turns ${age}`,
      days: null, refs: rule.refs || [], range: { start: d, end: d }, proposed: { start: d, end: d },
      deadline: { date: dateStrAdd(d, -(Number(p.reminderDaysBefore) || 10)), ref: '', text: p.reminderText || 'Birthday reminder' },
      destination: '',
    })];
  },
};
// Dates already settled for a window id: a linked trip's, else the plan's.
function slotDates(id) {
  const p = store().plans[id];
  if (!p) return null;
  const trip = p.tripId && (data.trips || []).find((t) => t.id === p.tripId);
  if (trip && trip.startDate) return { start: trip.startDate, end: trip.endDate || trip.startDate };
  if (p.start) return { start: p.start, end: p.end || p.start };
  return null;
}
const SCHOOL_YEAR_TYPES = new Set(['per-school-year-in-half-term', 'per-school-year-weekend']);
const isReminderOnly = (w) => w.kind === 'birthday-reminder';

// The effective dates of a window: a linked trip's dates win, then the
// dates typed into the plan, then the suggestion.
function tripFor(w) {
  const p = store().plans[w.id];
  if (!p || !p.tripId) return null;
  return (data.trips || []).find((t) => t.id === p.tripId) || null;
}
function effectiveDates(w) {
  const trip = tripFor(w);
  if (trip && trip.startDate) return { start: trip.startDate, end: trip.endDate || trip.startDate, source: 'trip' };
  const p = store().plans[w.id] || {};
  if (p.start) return { start: p.start, end: p.end || p.start, source: 'plan' };
  if (w.proposed) return { ...w.proposed, source: 'proposed' };
  return { start: '', end: '', source: '' };
}

function childArrangementWindows(fromDate = todayStr(), toDate = addMonths(todayStr(), HORIZON_MONTHS)) {
  const o = order();
  if (!o) return [];
  const periods = schoolPeriods();
  const today = todayStr();
  const y0 = Number(fromDate.slice(0, 4)) - 1;
  const y1 = Number(toDate.slice(0, 4)) + 1;
  const stay = o.stayClauses || [];
  const all = [];
  o.rules.forEach((rule) => {
    const fn = RULE_TYPES[rule.type];
    if (!fn) return;
    for (let y = y0; y <= y1; y++) all.push(...fn(rule, y, periods, today));
  });
  return foldYearlyVisits(all.map((w) => {
    const plan = store().plans[w.id] || {};
    const eff = effectiveDates(w);
    let deadline = w.deadline;
    // Notice-based windows take their deadline from the planned dates.
    const p = w.rule.params || {};
    if ((SCHOOL_YEAR_TYPES.has(w.kind) || w.kind === 'per-calendar-year-visit') && eff.start) deadline = noticeDeadline(eff.start, p) || deadline;
    return {
      ...w,
      deadline,
      plan,
      planStatus: plan.status || '',
      dates: eff,
      status: SETTLED.has(plan.status) ? plan.status : (w.firm ? 'firm' : 'provisional'),
      clauses: [...new Set([...w.refs, ...(isReminderOnly(w) ? [] : stay)])].map(clause).filter(Boolean),
      tripId: tripFor(w) ? plan.tripId : '',
    };
  }), today).filter((w) => {
    const end = w.dates.end || (w.range && w.range.end) || '';
    const start = w.dates.start || (w.range && w.range.start) || '';
    if (end && end < fromDate) return false;
    const earliestMark = [start, w.deadline && w.deadline.date].filter(Boolean).sort()[0] || start;
    return earliestMark && earliestMark <= toDate;
  }).sort((a, b) => (a.dates.start || a.range.start).localeCompare(b.dates.start || b.range.start));
}

// ---------- the yearly visit to you rides on a holiday visit ----------
// A 'per-calendar-year-visit' (the child brought to you once a calendar year)
// is not a visit of its own: it happens during one of that year's holiday
// visits at your home (Christmas, Easter, summer). Each year's yearly window
// is folded into ONE of them, the host: plans[<yearlyId>].hostWindowId when
// you've picked one, else the first that hasn't ended yet ("suggested"). The
// host shows a badge and a picker, carries the yearly rule's clauses, and
// takes the earlier of the two notice deadlines. A year with no such holiday
// visit keeps the yearly window as a row of its own.
const HOST_KINDS = new Set(['christmas-alternating', 'easter-alternating', 'summer-block']);
const startOf = (w) => w.dates.start || (w.range && w.range.start) || '';
const endOf = (w) => w.dates.end || (w.range && w.range.end) || startOf(w);
function foldYearlyVisits(list, today) {
  const homeCity = settings().homeCity || '';
  const yearly = list.filter((w) => w.kind === 'per-calendar-year-visit');
  if (!yearly.length) return list;
  const drop = new Set();
  yearly.forEach((y) => {
    const year = String((y.range && y.range.start) || '').slice(0, 4);
    const candidates = list.filter((w) => w !== y && HOST_KINDS.has(w.kind) && startOf(w).slice(0, 4) === year
      && w.planStatus !== 'skipped' && !w.yearly && isHomeWindow(w, homeCity))
      .sort((a, b) => startOf(a).localeCompare(startOf(b)));
    if (!candidates.length) return;
    const picked = candidates.find((c) => c.id === (y.plan || {}).hostWindowId);
    const host = picked || candidates.find((c) => endOf(c) >= today) || candidates[candidates.length - 1];
    const p = y.rule.params || {};
    const yd = noticeDeadline(startOf(host), p);
    const refs = new Set(host.clauses.map((c) => c.ref));
    host.clauses = [...host.clauses, ...y.clauses.filter((c) => !refs.has(c.ref))];
    host.yearly = {
      id: y.id, title: y.title, label: y.kindLabel, entitlement: y.entitlement, suggested: !picked,
      candidates: candidates.map((c) => ({ id: c.id, title: c.title, past: endOf(c) < today })), deadline: yd,
    };
    if (yd && (!host.deadline || yd.date < host.deadline.date)) host.deadline = { ...yd, text: `${yd.text}, incl. the yearly visit` };
    drop.add(y);
  });
  return drop.size ? list.filter((w) => !drop.has(w)) : list;
}
function yearlyHtml(w, compact) {
  const y = w.yearly;
  if (!y) return '';
  const badge = `<span class="ca-chip ca-yearly-badge" title="${escapeHtml(y.title)}${y.suggested ? ' (suggested: pick the visit it happens in)' : ''}">+ ${escapeHtml(y.label || 'yearly visit')}${y.suggested ? ' · suggested' : ''}</span>`;
  if (compact) return `<span class="ca-yearly" data-ca-window="${escapeHtml(y.id)}">${badge}</span>`;
  const opts = y.candidates.filter((c) => c.id === w.id || !c.past).map((c) => `<option value="${escapeHtml(c.id)}"${c.id === w.id ? ' selected' : ''}>${c.id === w.id ? 'this visit' : `move to ${escapeHtml(c.title)}`}</option>`).join('');
  const pick = y.candidates.filter((c) => c.id === w.id || !c.past).length > 1 ? `<select class="mini" data-ca-yearly-host="${escapeHtml(y.id)}" title="Which of this year's holiday visits the yearly visit happens in">${opts}</select>` : '';
  return `<div class="ca-yearly" data-ca-window="${escapeHtml(y.id)}">${badge} ${pick}${y.entitlement ? ` <span class="ca-sub">${escapeHtml(y.entitlement)}</span>` : ''}</div>`;
}

// ---------- leave ----------
let bankHolidays = null;
let bankHolidaysLoading = false;
function loadBankHolidays() {
  if (bankHolidays || bankHolidaysLoading) return;
  bankHolidaysLoading = true;
  import('./schoolcalendar.js')
    .then((m) => m.fetchGovUkHolidays('england-and-wales'))
    .then((h) => { bankHolidays = h || []; renderChildArrangements(); })
    .catch(() => { bankHolidays = []; });
}
function leaveDaysFor(start, end) {
  if (!start || !end || end < start) return 0;
  const hol = new Set((bankHolidays || []).map((h) => h.date));
  let n = 0;
  for (let d = start, i = 0; d <= end && i < 60; d = dateStrAdd(d, 1), i++) {
    const wd = dow(d);
    if (wd !== 0 && wd !== 6 && !hol.has(d)) n++;
  }
  return n;
}
const leaveYearStart = (d) => (Number(d.slice(5, 7)) >= 4 ? `${d.slice(0, 4)}-04-01` : `${Number(d.slice(0, 4)) - 1}-04-01`);
function leaveBalance(forDate, excludeTripId) {
  const ys = leaveYearStart(forDate);
  const year = (data.leaveYears || []).find((y) => y.startDate === ys);
  const ent = year ? Number(year.entitlementDays) || 0 : 0;
  const ye = dateStrAdd(addMonths(ys, 12), -1);
  let used = 0;
  // Counted exactly as the Leave panel counts it (leave.js): a trip's dates
  // from tripRangeFor (so a trip dated only by its legs counts too), the
  // whole trip in the leave year it starts in, effectiveLeaveDays for the
  // days -- so the two panels never disagree.
  (data.trips || []).forEach((t) => {
    if (!t.leaveStatus || t.id === excludeTripId) return;
    const { start } = tripRangeFor(t);
    if (!start || start < ys || start > ye) return;
    used += Number(effectiveLeaveDays(t, bankHolidays || [])) || 0;
  });
  return { yearLabel: syLabel(Number(ys.slice(0, 4))), entitlement: ent, used, left: ent - used, known: !!year && ent > 0 };
}

// ---------- reminders ----------
function deadlineState(w) {
  if (!w.deadline || SETTLED.has(w.planStatus)) return null;
  const n = daysUntil(w.deadline.date);
  if (n < 0) return { cls: 'overdue', n, text: `${w.deadline.text}: was due ${fmtDate(w.deadline.date)}` };
  if (n <= SOON_DAYS) return { cls: 'soon', n, text: `${w.deadline.text} by ${fmtDate(w.deadline.date)} (${n === 0 ? 'today' : `${n} day${n === 1 ? '' : 's'}`})` };
  return { cls: 'later', n, text: `${w.deadline.text} by ${fmtDate(w.deadline.date)}` };
}

// For nudges.js (needs a small hook there to call this).
function childArrangementNudges() {
  return childArrangementWindows().filter((w) => {
    const s = deadlineState(w);
    return s && (s.cls === 'overdue' || s.cls === 'soon') && !isReminderOnly(w);
  }).map((w) => {
    const s = deadlineState(w);
    return {
      text: `${w.title} with ${settings().childName} — ${s.text}.`,
      target: { type: 'childArrangement', id: w.id },
      signals: { kind: 'child-arrangement-deadline', daysUntil: s.n },
      category: 'family',
    };
  });
}

// ---------- the canonical window reference ----------
function revealWindow(id) {
  import('../tabs.js').then(({ switchTab }) => {
    switchTab('family');
    openWindow = id;
    renderChildArrangements();
    setTimeout(() => scrollAndFlash(`[data-ca-window="${id}"]`), 80);
  });
}
function windowLinkHtml(w) {
  return `<span class="inline-goto-link" data-ca-open="${escapeHtml(w.id)}">${w.icon} ${escapeHtml(w.title)}</span>`;
}

// ---------- rendering ----------
let tripChip = null;
// Which window's clause fold is open: this device's UI state only, never
// written into the synced settings (it used to be, so every reveal
// changed the document and synced to the other devices).
let openWindow = '';
const aiBusy = {};
const aiErrors = {};

function statusChipHtml(w) {
  const map = {
    provisional: ['ca-st-prov', 'Provisional', 'School holiday dates not known yet: these are typical dates'],
    firm: ['ca-st-firm', 'School dates known', 'From the school calendar check'],
    agreed: ['ca-st-agreed', 'Agreed', 'Agreed in writing'],
    done: ['ca-st-done', 'Done', ''],
    skipped: ['ca-st-skip', 'Not taking', ''],
  };
  if (w.planStatus === 'requested') return '<span class="ca-chip ca-st-req" title="Requested, waiting for agreement">Requested</span>';
  const [cls, label, title] = map[w.status] || map.provisional;
  return `<span class="ca-chip ${cls}" title="${escapeHtml(title)}">${label}</span>`;
}

function deadlineBadgeHtml(w) {
  const s = deadlineState(w);
  if (!s) return w.deadline && SETTLED.has(w.planStatus) ? '<span class="ca-badge ok">✓ Agreed</span>' : '';
  return `<span class="ca-badge ${s.cls}">${escapeHtml(s.text)}</span>`;
}

function clausesHtml(w) {
  return `<details class="ca-clauses"${openWindow === w.id || (w.yearly && openWindow === w.yearly.id) ? ' open' : ''}><summary>What the order says (${w.clauses.map((c) => escapeHtml(c.ref)).join(', ') || 'not covered'})</summary>
${w.clauses.map((c) => `<blockquote class="ca-clause"><span class="ca-ref">${escapeHtml(c.ref)}</span> <strong>${escapeHtml(c.title || '')}.</strong> ${escapeHtml(c.text || '')}</blockquote>`).join('') || '<div class="settings-note">The order does not mention this.</div>'}
</details>`;
}

function aiPlanHtml(w) {
  const p = w.plan.aiPlan;
  if (aiBusy[w.id]) return '<div class="ca-ai"><span class="sync-status">Asking Claude…</span></div>';
  if (aiErrors[w.id]) return `<div class="ca-ai ca-ai-err">${aiErrors[w.id]}</div>`;
  if (!p || !p.result) return '';
  const r = p.result;
  const labels = { travel: 'Travel', handover: 'Handover', weather: 'Weather', costNote: 'Cost', why: 'Why' };
  const opts = (r.options || []).map((o) => `<div class="ca-ai-opt"><div class="ca-ai-opt-head"><strong>${escapeHtml(o.title || '')}</strong>${o.dates ? ` <span class="ca-sub">${escapeHtml(o.dates)}</span>` : ''}${o.leaveDays != null ? ` <span class="ca-badge later">${escapeHtml(String(o.leaveDays))} leave day${Number(o.leaveDays) === 1 ? '' : 's'}</span>` : ''}</div>
${Object.keys(labels).filter((k) => o[k]).map((k) => `<div class="ca-ai-line"><span class="ca-sub">${labels[k]}:</span> ${escapeHtml(String(o[k]))}</div>`).join('')}</div>`).join('');
  return `<div class="ca-ai"><div class="ca-ai-head">Claude’s plan <span class="ca-sub">${escapeHtml(fmtDate(String(p.at || '').slice(0, 10)))}</span></div>
${r.summary ? `<p class="ca-ai-sum">${escapeHtml(r.summary)}</p>` : ''}${opts}
${(r.watchouts || []).length ? `<ul class="ca-ai-watch">${r.watchouts.map((x) => `<li>${escapeHtml(String(x))}</li>`).join('')}</ul>` : ''}
<div class="ca-sub">Check times and prices before booking: this is a plan, not live availability.</div></div>`;
}

// --- visit ideas hook: places within a few hours of the child's city that suit the month ---
function visitIdeas(w) {
  const start = w.dates.start || w.range.start;
  if (!start) return [];
  // Only for visits based near the child's city: a London visit gets none.
  return ideasFor(w.destination || settings().childCity, Number(start.slice(5, 7)), w.days);
}
function ideasHtml(w) {
  const ideas = visitIdeas(w);
  if (!ideas.length) return '';
  ideas.hub = hubFor(w.destination || settings().childCity).label;
  const row = (d) => `<li><strong>${escapeHtml(d.name)}</strong> <span class="ca-sub">${escapeHtml(d.country)} · ${d.by.map((b) => `${escapeHtml(b.mode)} ${fmtMins(b.mins)}${b.confidence === 'low' ? '?' : ''}`).join(', ')}</span>
<div class="ca-sub">${escapeHtml(d.note)}</div><div>${d.kids.slice(0, 3).map(escapeHtml).join(' · ')}</div></li>`;
  return `<details class="ca-ideas"><summary>Destination ideas for this window (${ideas.length})</summary>
<ul>${ideas.map(row).join('')}</ul>
<div class="ca-sub">Typical journey times from ${escapeHtml(ideas.hub)} by public transport, checked ${escapeHtml(fmtDate(IDEAS_CHECKED))}; “?” means unconfirmed. Check timetables before booking.</div></details>`;
}
function ideasPromptLines(w) {
  const top = visitIdeas(w).slice(0, 3);
  if (!top.length) return [];
  return ['', 'DESTINATION IDEAS THAT SUIT THIS MONTH (typical public transport times; weigh them against just staying put):',
    ...top.map((d) => `- ${d.name}, ${d.country}: ${d.by.map((b) => `${b.mode} ${fmtMins(b.mins)} (${b.operators}, ${b.freq})`).join('; ')}. ${d.note} For children: ${d.kids.slice(0, 3).join(', ')}.`)];
}
// --- end visit ideas hook ---

function windowRowHtml(w, compact) {
  const trip = tripFor(w);
  const reminder = isReminderOnly(w);
  const leave = w.dates.start && !reminder ? leaveDaysFor(w.dates.start, w.dates.end) : null;
  const id = escapeHtml(w.id);
  const rangeNote = w.range && !reminder ? `<span class="ca-sub">Possible: ${escapeHtml(fmtRange(w.range.start, w.range.end))}</span>` : '';
  const tripHtml = trip
    ? `${tripChip ? tripChip(trip) : escapeHtml(trip.title)}${trip.leaveStatus ? ` <span class="ca-sub">leave ${escapeHtml(trip.leaveStatus)}</span>` : ''}`
    : (reminder ? '' : `<button type="button" class="sync-btn sm inline" data-ca-trip="${id}"${w.dates.start ? '' : ' disabled title="Set the dates first"'}>Create draft trip</button>`);
  const datesEditor = reminder ? '' : `<span class="ca-edit"><input type="date" class="settings-input" data-ca-field="${id}:start" value="${escapeHtml(w.dates.start || '')}" title="Planned first day together"><span class="ca-sub">to</span><input type="date" class="settings-input" data-ca-field="${id}:end" value="${escapeHtml(w.dates.end || '')}" title="Planned last day">${w.dates.source === 'proposed' ? '<span class="ca-sub" title="Suggested from the rules and the school calendar; change to your agreed dates">suggested</span>' : ''}</span>`;
  const statusSel = reminder ? '' : `<select class="mini" data-ca-field="${id}:status" title="Where this visit has got to">${PLAN_STATUSES.map((s) => `<option value="${s.value}"${s.value === w.planStatus ? ' selected' : ''}>${s.label}</option>`).join('')}</select>`;
  const actions = reminder ? '' : `<button type="button" class="sync-btn sm inline" data-ca-ai="${id}" title="Ask Claude for travel options, handovers and how to use the fewest leave days">Plan with Claude</button><button type="button" class="sync-btn sm inline" data-ca-copy="${id}" title="Copy the planning prompt to paste into Claude">Copy prompt</button>`;
  return `<div class="ca-window${compact ? ' compact' : ''}" data-ca-window="${id}">
<div class="ca-when"><div class="ca-dates">${escapeHtml(fmtRange(w.dates.start, w.dates.end))}</div>${w.days ? `<div class="ca-sub">${w.days} day${w.days === 1 ? '' : 's'} together</div>` : ''}${leave != null ? `<div class="ca-sub" title="Weekdays in those dates, minus England and Wales bank holidays">≈ ${leave} leave day${leave === 1 ? '' : 's'}</div>` : ''}</div>
<div class="ca-what">
<div class="ca-title-row">${compact ? windowLinkHtml(w) : `<span class="ca-title">${w.icon} ${escapeHtml(w.title)}</span>`} ${statusChipHtml(w)} ${deadlineBadgeHtml(w)}</div>
<div class="ca-ent">${escapeHtml(w.entitlement)}${w.note ? ` <span class="ca-sub">${escapeHtml(w.note)}</span>` : ''}</div>
${yearlyHtml(w, compact)}
${compact ? '' : `<div class="ca-row-tools">${datesEditor}${statusSel}</div>`}
<div class="ca-row-tools">${tripHtml}${homeTripHtml(w)}${deadlineTaskHtml(w)}${compact ? '' : actions}${compact ? '' : rangeNote}</div>
${compact ? '' : clausesHtml(w)}
${compact ? '' : aiPlanHtml(w)}
${compact || reminder ? '' : ideasHtml(w)}
</div></div>`;
}

function reminderRowHtml(w) {
  const s = deadlineState(w);
  return `<div class="ca-reminder ${s.cls}"><span class="ca-rem-date">${escapeHtml(fmtDate(w.deadline.date, { weekday: 'short', day: 'numeric', month: 'short' }))}</span> <span>${escapeHtml(w.deadline.text)} — ${windowLinkHtml(w)}</span> ${w.deadline.ref ? `<span class="ca-ref">${escapeHtml(w.deadline.ref)}</span>` : ''}</div>`;
}

function timelineHtml(windows, compact) {
  const today = todayStr();
  const groups = new Map();
  const add = (ym, html, sortKey) => { if (!groups.has(ym)) groups.set(ym, []); groups.get(ym).push({ html, sortKey }); };
  windows.forEach((w) => {
    if (compact && isReminderOnly(w)) return;
    const start = w.dates.start || w.range.start;
    add(monthKey(maxD(start, today)), windowRowHtml(w, compact), `${start}b`);
    const s = deadlineState(w);
    if (s && w.deadline.date >= today) add(monthKey(w.deadline.date), reminderRowHtml(w), `${w.deadline.date}a`);
  });
  return [...groups.keys()].sort().map((ym) => `<div class="ca-month"><div class="ca-month-head">${escapeHtml(monthLabel(ym))}</div>${groups.get(ym).sort((a, b) => a.sortKey.localeCompare(b.sortKey)).map((x) => x.html).join('')}</div>`).join('');
}

function needsActionHtml(windows) {
  const urgent = windows.filter((w) => { const s = deadlineState(w); return s && (s.cls === 'overdue' || s.cls === 'soon'); })
    .sort((a, b) => a.deadline.date.localeCompare(b.deadline.date));
  const bulk = bulkTaskHtml(windows);
  if (!urgent.length) return `<div class="ca-action ok">Nothing to agree in the next ${SOON_DAYS} days. ${bulk}</div>`;
  return `<div class="ca-action"><div class="ca-action-head">Needs action ${bulk}</div>${urgent.map((w) => { const s = deadlineState(w); return `<div class="ca-action-row ${s.cls}">${windowLinkHtml(w)} <span>${escapeHtml(s.text)}</span> ${deadlineTaskHtml(w)}</div>`; }).join('')}</div>`;
}

function schoolStatusHtml() {
  const u = schoolUpdate();
  const site = schoolSites().find((s) => s.key === settings().schoolSiteKey);
  const link = '<span class="inline-goto-link" data-goto-tab="family" data-goto-target="#school-calendar-panel">School calendar</span>';
  return u
    ? `School holidays: from the ${escapeHtml(site ? site.label : 'school')} check of ${escapeHtml(fmtDate(String(u.foundAt || '').slice(0, 10)))}, in ${link}. Windows it covers show “School dates known”.`
    : `School holidays not loaded yet, so every window uses typical dates and shows “Provisional”. Run the check in ${link} and they firm up.`;
}

function ongoingHtml() {
  const items = (order() || {}).ongoing || [];
  if (!items.length) return '';
  return `<details class="ca-ongoing"><summary>Every week, and whenever ${escapeHtml(settings().childName)} is with you</summary><ul>
${items.map((it) => { const c = clause(it.ref); return `<li>${escapeHtml(it.text || '')}${it.ref ? ` <span class="ca-ref" title="${escapeHtml(c ? c.text : '')}">${escapeHtml(it.ref)}</span>` : ''}</li>`; }).join('')}
</ul></details>`;
}

function settingsHtml() {
  const s = settings();
  const sites = ['<option value="">None</option>', ...schoolSites().map((x) => `<option value="${escapeHtml(x.key)}"${x.key === s.schoolSiteKey ? ' selected' : ''}>${escapeHtml(x.label)}</option>`)].join('');
  const summer = (order().rules || []).find((r) => r.type === 'summer-block');
  let daysSel = '';
  if (summer) {
    const min = Number((summer.params || {}).minDays) || 7;
    const max = Number((summer.params || {}).maxDays) || min;
    const cur = Math.min(max, Math.max(min, Number(s.summerDays) || min));
    const opts = [];
    for (let n = min; n <= max; n++) opts.push(`<option value="${n}"${n === cur ? ' selected' : ''}>${n} days</option>`);
    daysSel = `<label class="settings-note" style="margin:0;">Summer stay <select class="mini" data-ca-setting="summerDays">${opts.join('')}</select></label>`;
  }
  return `<div class="sync-row ca-settings" style="align-items:center;flex-wrap:wrap;gap:8px;"><label class="settings-note" style="margin:0;">School calendar <select class="mini" data-ca-setting="schoolSiteKey">${sites}</select></label>${daysSel}</div>`;
}

function emptyStateHtml(suffix) {
  return `<div class="ca-empty"><div>Load your private details file to see the visit windows. The arrangements are kept in your private synced data, never in the app’s code.</div>
<label class="sync-btn sm inline ca-file">Load private details<input type="file" accept=".json,application/json" data-ca-private="${suffix}" hidden></label><span class="sync-status" data-ca-private-status="${suffix}"></span></div>`;
}

function renderChildArrangements() {
  const fam = document.getElementById('ca-family-body');
  const trav = document.getElementById('ca-travel-body');
  const badge = document.getElementById('ca-count');
  const badge2 = document.getElementById('ca-travel-count');
  if (!order()) {
    if (fam) fam.innerHTML = emptyStateHtml('family');
    if (trav) trav.innerHTML = emptyStateHtml('travel');
    if (badge) badge.textContent = '';
    if (badge2) badge2.textContent = '';
    return;
  }
  loadBankHolidays();
  if (!tripChip) {
    import('./travel.js').then((m) => { tripChip = m.tripChipHtml; m.bindTripChips(); renderChildArrangements(); }).catch(() => {});
  }
  const windows = childArrangementWindows();
  syncHomeTrips(windows);
  const horizon = addMonths(todayStr(), HORIZON_MONTHS);
  const meta = order().meta || {};
  if (fam) {
    fam.innerHTML = `${needsActionHtml(windows)}
<div class="settings-note" style="margin:6px 0;">${schoolStatusHtml()}</div>
${ongoingHtml()}
${settingsHtml()}
<div class="ca-timeline">${timelineHtml(windows, false)}</div>
<div class="ca-sub" style="margin-top:6px;">${escapeHtml([meta.title, meta.court, meta.made ? `made ${fmtDate(meta.made)}` : ''].filter(Boolean).join(', '))}. Shown to ${escapeHtml(fmtDate(horizon))}.</div>`;
  }
  if (trav) {
    trav.innerHTML = `${needsActionHtml(windows)}<div class="ca-timeline compact">${timelineHtml(windows, true)}</div>
<div class="ca-sub" style="margin-top:6px;">Clause text, dates and Claude planning for each visit are in <span class="inline-goto-link" data-goto-tab="family" data-goto-target="#child-arrangements-panel">Contact visits</span>.</div>`;
  }
  const urgent = windows.filter((w) => { const s = deadlineState(w); return s && (s.cls === 'overdue' || s.cls === 'soon'); }).length;
  if (badge) badge.textContent = urgent ? `${urgent} to agree` : '';
  if (badge2) badge2.textContent = urgent ? `${urgent} to agree` : '';
}

// ---------- home trips (js/features/homestays.js) ----------
// Keeps one draft "at home" trip per visit that happens at your home, so the booking evaluator can
// warn about letting those rooms. Runs when the visits are worked out, and writes only when the
// visits or your rooms changed since the last run.
let homeTripsKey = '';
function syncHomeTrips(windows) {
  const key = JSON.stringify([windows.map((w) => [w.id, w.dates.start, w.dates.end, w.dates.source, w.planStatus, w.tripId, !!w.plan.noHomeTrip, w.range && w.range.start, w.range && w.range.end, w.yearly && w.yearly.id]),
    (data.airbnbListings || []).map((l) => [l.id, l.ownerConnectionId, l.ownerLabel, l.needsCleaning]), (data.trips || []).map((t) => [t.id, t.startDate, t.endDate, t.title, t.caWindowId, t.destinations, (t.people || []).map((p) => [p.name, p.relation]), t.homeStay && t.homeStay.listingIds])]);
  if (key === homeTripsKey) return;
  homeTripsKey = key;
  import('./homestays.js').then((m) => {
    const s = settings();
    if (m.reconcileHomeTrips(windows, { childName: s.childName || '', homeCity: s.homeCity || '' })) {
      import('./travel.js').then((t) => t.renderTravel()).catch(() => {});
      import('./airbnb.js').then((a) => a.renderAirbnb && a.renderAirbnb()).catch(() => {});
      renderChildArrangements();
    }
  }).catch((err) => console.error('Home trips failed:', err));
}
function homeTripHtml(w) {
  const t = (data.trips || []).find((x) => x.id === `home-${w.id}`);
  if (!t && w.plan && w.plan.noHomeTrip && !w.tripId) return ` <button class="sync-btn sm inline" type="button" data-ca-home-trip="${escapeHtml(w.id)}" title="You deleted the draft home trip for this visit">Plan at home</button>`;
  if (!t || !tripChip) return '';
  return ` ${tripChip(t)}${t.homeStay && t.homeStay.wide ? ' <span class="ca-sub" title="Spans the widest dates this visit could fall on until the dates are agreed or typed in">widest dates</span>' : ''}`;
}

// ---------- AI planning ----------
function seasonOf(d) {
  const m = Number(d.slice(5, 7));
  return m === 12 || m <= 2 ? 'winter' : m <= 5 ? 'spring' : m <= 8 ? 'summer' : 'autumn';
}
function planningPrompt(w) {
  const pr = (order() || {}).prompt || {};
  const start = w.dates.start || w.range.start;
  const end = w.dates.end || w.range.end;
  const bal = leaveBalance(start, w.plan.tripId);
  const hols = (bankHolidays || []).filter((h) => h.date >= dateStrAdd(start, -7) && h.date <= dateStrAdd(end, 7)).map((h) => `${h.date} ${h.title || h.name || ''}`.trim());
  const notes = pr.ruleNotes || {};
  const ruleNote = notes[(w.rule.params || {}).promptKey] || notes[w.ruleId] || notes.default || '';
  const lines = [
    pr.familyContext || 'Help me plan this visit under our parenting arrangements.',
    '',
    `VISIT: ${w.title}`,
    `Entitlement: ${w.entitlement}.`,
    w.dates.start ? `Planned dates together: ${w.dates.start} to ${w.dates.end}${w.dates.source === 'proposed' ? ' (a suggestion, can move within the possible range)' : ''}.` : 'No dates chosen yet.',
    `Possible range: ${w.range.start} to ${w.range.end} (${w.firm ? 'from the school calendar' : 'typical school holiday dates, not yet confirmed'}).`,
    `Season: ${seasonOf(start)}.`,
    '',
    'WHAT THE ORDER SAYS (verbatim):',
    ...w.clauses.map((c) => `- ${c.ref}: ${c.text}`),
    '',
    'MY CONSTRAINTS',
    `- I work full time. Annual leave year ${bal.yearLabel}: ${bal.known ? `${bal.entitlement} days, about ${bal.used} already planned, ${bal.left} left` : 'balance not recorded'}.`,
    `- England & Wales bank holidays near these dates: ${hols.length ? hols.join('; ') : 'none'}.`,
    '- I want to use as few days of leave as possible: travel after work on a Friday or early on a Monday, work remotely on travel days where realistic, and use bank holidays.',
    ...(pr.constraints || []).map((c) => `- ${c}`),
    ...(ruleNote ? [`- ${ruleNote}`] : []),
    ...(pr.travelNotes ? [`- ${pr.travelNotes}`] : []),
    ...ideasPromptLines(w), // visit ideas hook
    '',
    'Reply with JSON only, in this shape:',
    '{"summary": "two or three sentences", "options": [{"title": "", "dates": "exact travel and handover dates", "travel": "flights/buses with typical times", "handover": "where and when", "leaveDays": 0, "weather": "", "costNote": "", "why": ""}], "watchouts": ["notice deadlines, school dates to confirm, anything easy to miss"]}',
    'Give 2 to 4 options, ordered by fewest leave days.',
  ];
  return lines.join('\n');
}

const findWindow = (id) => childArrangementWindows(dateStrAdd(todayStr(), -400), addMonths(todayStr(), 30)).find((x) => x.id === id || (x.yearly && x.yearly.id === id));

async function runAiPlan(id) {
  const w = findWindow(id);
  if (!w) return;
  aiBusy[id] = true; delete aiErrors[id];
  openWindow = id;
  renderChildArrangements();
  try {
    const { callTextJson } = await import('../ai.js');
    const res = await callTextJson(planningPrompt(w), 4000, null, 'Visit planning');
    const result = (res && (res.data || res)) || {};
    planFor(id).aiPlan = { at: new Date().toISOString(), result: { summary: result.summary || '', options: Array.isArray(result.options) ? result.options : [], watchouts: Array.isArray(result.watchouts) ? result.watchouts : [] } };
    queueSave();
  } catch (err) {
    aiErrors[id] = err && err.name === 'MissingKeyError'
      ? `Add your Anthropic key in ${MISSING_KEY_LINK_HTML} to plan with Claude, or use Copy prompt.`
      : `Claude could not plan this: ${escapeHtml(String((err && err.message) || err))}`;
  } finally {
    delete aiBusy[id];
    renderChildArrangements();
  }
}

// ---------- actions ----------
async function createDraftTrip(id) {
  const w = findWindow(id);
  if (!w || !w.dates.start) return;
  const name = settings().childName;
  const { createTrip, renderTravel } = await import('./travel.js');
  const trip = await createTrip({
    title: `Draft — ${w.title} with ${name}`,
    destinations: w.destination ? [w.destination] : [],
    people: [{ id: uid(), name, relation: 'child', connectionId: null, autoPlacedDates: [] }],
  });
  trip.startDate = w.dates.start;
  trip.endDate = w.dates.end;
  trip.leaveStatus = 'draft';
  const p = planFor(id);
  p.tripId = trip.id;
  if (!p.start) { p.start = w.dates.start; p.end = w.dates.end; }
  queueSave();
  renderTravel();
  import('./leave.js').then((m) => m.renderLeave()).catch(() => {});
  renderChildArrangements();
}

function setField(id, field, value, { render = true } = {}) {
  const p = planFor(id);
  p[field] = value;
  const trip = tripFor({ id });
  if (trip && (field === 'start' || field === 'end')) {
    if (field === 'start') { trip.startDate = value; if (!trip.endDate || trip.endDate < value) trip.endDate = value; }
    if (field === 'end') trip.endDate = value;
  }
  if (trip && field === 'status') {
    // Agreed: the trip stops being a draft and its leave firms up.
    if (value === 'agreed' || value === 'done') {
      trip.title = trip.title.replace(/^Draft — /, '');
      if (trip.leaveStatus === 'draft') trip.leaveStatus = 'firm';
    }
    if (value === 'skipped' && trip.leaveStatus === 'draft') trip.leaveStatus = '';
  }
  queueSave();
  if (trip) {
    import('./travel.js').then((m) => m.renderTravel()).catch(() => {});
    import('./leave.js').then((m) => m.renderLeave()).catch(() => {});
  }
  if (render) renderChildArrangements();
}

// A date box saves on every 'change' but only re-renders when you leave it
// (or press Enter): Chrome fires 'change' for each keystroke that leaves a
// valid date (a day typed over an existing date, a year of 0002), and a
// re-render then wipes the box mid-typing. Saving straight away means
// nothing is lost if the page goes away before the box loses focus.
const isCaDate = (n) => !!(n && n.type === 'date' && n.dataset && n.dataset.caField);
function saveDate(t, { render }) {
  if (t.value && Number(t.value.slice(0, 4)) < 1900) return;
  const [id, field] = t.dataset.caField.split(':');
  setField(id, field, t.value, { render });
}

function bindBody(el) {
  if (!el || el.dataset.caBound) return;
  el.dataset.caBound = '1';
  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-ca-home-trip],[data-ca-trip],[data-ca-ai],[data-ca-copy],[data-ca-open],[data-ca-task],[data-ca-tasks-bulk]');
    if (!t) return;
    if (t.dataset.caTask || t.hasAttribute('data-ca-tasks-bulk')) {
      t.disabled = true;
      loadTaskApi().then(() => {
        if (t.dataset.caTask) { const w = findWindow(t.dataset.caTask); if (w) makeDeadlineTask(w); renderChildArrangements(); }
        else makeBulkTasks();
      }).catch(() => { t.disabled = false; });
      return;
    }
    if (t.dataset.caHomeTrip) { import('./homestays.js').then((m) => { m.restoreHomeTrip(t.dataset.caHomeTrip); renderChildArrangements(); }); return; }
    if (t.dataset.caOpen) return revealWindow(t.dataset.caOpen);
    if (t.dataset.caTrip) { t.disabled = true; createDraftTrip(t.dataset.caTrip); return; }
    if (t.dataset.caAi) return runAiPlan(t.dataset.caAi);
    if (t.dataset.caCopy) {
      const w = findWindow(t.dataset.caCopy);
      if (!w) return;
      navigator.clipboard.writeText(planningPrompt(w)).then(() => { t.textContent = 'Copied'; setTimeout(() => { t.textContent = 'Copy prompt'; }, 1500); }).catch(() => { t.textContent = 'Copy failed'; });
    }
  });
  el.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.caPrivate) {
      const file = t.files && t.files[0];
      if (!file) return;
      const status = el.querySelector(`[data-ca-private-status="${t.dataset.caPrivate}"]`);
      if (status) status.textContent = 'Loading…';
      import('../privatedata.js')
        .then((m) => m.importPrivateFile(file))
        .then(() => renderChildArrangements())
        .catch((err) => { if (status) status.textContent = `Could not load that file: ${String((err && err.message) || err)}`; });
      return;
    }
    if (t.dataset.caField) {
      if (isCaDate(t)) {
        const focused = document.activeElement === t;
        if (focused) t.dataset.caPending = '1';
        return saveDate(t, { render: !focused });
      }
      const [id, field] = t.dataset.caField.split(':');
      return setField(id, field, t.value);
    }
    if (t.dataset.caYearlyHost) {
      planFor(t.dataset.caYearlyHost).hostWindowId = t.value;
      queueSave();
      return renderChildArrangements();
    }
    if (t.dataset.caSetting) {
      store().settings[t.dataset.caSetting] = t.dataset.caSetting === 'summerDays' ? Number(t.value) : t.value;
      queueSave();
      renderChildArrangements();
    }
  });
  // Moving straight to the other date box skips the re-render, so the box
  // you clicked into survives; its own blur renders.
  el.addEventListener('focusout', (e) => {
    const t = e.target;
    if (!isCaDate(t) || !t.dataset.caPending) return;
    delete t.dataset.caPending;
    if (isCaDate(e.relatedTarget) && el.contains(e.relatedTarget)) e.relatedTarget.dataset.caPending = '1'; // it renders when you leave it
    else renderChildArrangements();
  });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && isCaDate(e.target)) e.target.blur(); });
}

// --- deadline tasks hook: an agree-by / notice deadline becomes a real task ---
let taskApi = null;
function loadTaskApi() {
  if (taskApi) return Promise.resolve(taskApi);
  return import('./tasks.js').then((m) => { taskApi = m; m.bindTaskChips(); return m; });
}
const TASK_KIND = 'child arrangement';
const taskKeyOf = (w) => `ca:${w.id}:${w.deadline.date}`;
function deadlineTask(w) {
  if (!w.deadline) return null;
  const keys = new Set([taskKeyOf(w), ...(w.yearly ? [`ca:${w.yearly.id}:${w.deadline.date}`] : [])]);
  return (data.tasks || []).find((t) => t.source && t.source.kind === TASK_KIND && keys.has(t.source.key)) || null;
}
function wantsTask(w) { return !!deadlineState(w) && !deadlineTask(w); }
function makeDeadlineTask(w) {
  if (!taskApi || !wantsTask(w)) return null;
  const t = taskApi.captureTask({
    title: `${w.deadline.text}: ${w.title}`,
    due: w.deadline.date,
    notes: [w.entitlement, w.deadline.ref ? `Clause ${w.deadline.ref}` : ''].filter(Boolean).join(' · '),
    source: { kind: TASK_KIND, key: taskKeyOf(w), windowId: w.id, label: w.title },
  });
  const trip = tripFor(w);
  if (trip) { t.tripId = trip.id; queueSave(); }
  return t;
}
function deadlineTaskHtml(w) {
  const t = deadlineTask(w);
  if (t) return taskApi ? taskApi.taskChipHtml(t) : escapeHtml(t.title);
  return wantsTask(w) ? `<button type="button" class="sync-btn sm inline" data-ca-task="${escapeHtml(w.id)}" title="Add “${escapeHtml(w.deadline.text)}” to Tasks, due ${escapeHtml(fmtDate(w.deadline.date))}">Make a task</button>` : '';
}
function bulkTaskHtml(windows) {
  const until = addMonths(todayStr(), 6);
  const n = windows.filter((w) => wantsTask(w) && w.deadline.date <= until).length;
  return n ? `<button type="button" class="sync-btn sm inline" data-ca-tasks-bulk title="One task per agree-by date in the next 6 months; ones already made are skipped">Make tasks for the next 6 months (${n})</button>` : '';
}
function makeBulkTasks() {
  const until = addMonths(todayStr(), 6);
  const made = childArrangementWindows().filter((w) => wantsTask(w) && w.deadline.date <= until).map(makeDeadlineTask).filter(Boolean);
  renderChildArrangements();
  return made;
}
// --- end deadline tasks hook ---

function initChildArrangements() {
  loadTaskApi().then(() => renderChildArrangements()).catch(() => {});
  bindBody(document.getElementById('ca-family-body'));
  bindBody(document.getElementById('ca-travel-body'));
  renderChildArrangements();
}

export { renderChildArrangements, initChildArrangements, childArrangementWindows, childArrangementNudges, revealWindow, windowLinkHtml, planningPrompt, RULE_TYPES };
