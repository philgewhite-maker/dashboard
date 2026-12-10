// Date rules shared by anything that recurs: repeating tasks (tasks.js), and
// anything with a placeholder date that firms up later (an event whose real
// date is announced each year). No DOM state and no app data here, apart
// from the editor helpers, which only build and read their own inputs.
//
// A rule is a small plain object:
//   {type:'interval', every:N, unit:'day'|'week'|'month'|'year'}   every N units from an anchor date
//   {type:'monthDay', day:1-31 | -1 (last day), every:1-12}        day D of every N months
//   {type:'nthWeekday', nth:1-4 | -1 (last), weekday:0-6, every:1-12}  e.g. 3rd Saturday of every month
//   {type:'yearlyDate', month:1-12, day:1-31}                       same date each year
//   {type:'yearlyNth', month:1-12, nth:1-4 | -1, weekday:0-6}       e.g. last Sunday of May
//   {type:'weekdays'}                                               every Monday to Friday
// Dates are 'YYYY-MM-DD' strings throughout; all maths is in UTC day numbers
// so a clock change never moves a date.

const DAY_MS = 86400000;
const dayNum = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / DAY_MS; };
const dayStr = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const dowOf = (n) => new Date(n * DAY_MS).getUTCDay();
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const int = (v, lo, hi, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const RULE_TYPES = [
  { value: 'interval', label: 'Every N days / weeks / months' },
  { value: 'nthWeekday', label: 'A weekday of the month (e.g. 3rd Saturday)' },
  { value: 'monthDay', label: 'A day of the month (e.g. the 15th)' },
  { value: 'yearlyDate', label: 'Once a year on a date' },
  { value: 'yearlyNth', label: 'Once a year on a weekday (e.g. last Sunday of May)' },
  { value: 'weekdays', label: 'Every weekday (Mon–Fri)' },
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ORD = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', '-1': 'last' };
const UNITS = { day: ['day', 'days'], week: ['week', 'weeks'], month: ['month', 'months'], year: ['year', 'years'] };

// The old fixed repeat values ('daily', 'weekly', ...) as rules, so old
// tasks and new rules go through one code path.
const LEGACY = {
  daily: { type: 'interval', every: 1, unit: 'day' },
  weekly: { type: 'interval', every: 1, unit: 'week' },
  fortnightly: { type: 'interval', every: 2, unit: 'week' },
  monthly: { type: 'interval', every: 1, unit: 'month' },
  yearly: { type: 'interval', every: 1, unit: 'year' },
};
function legacyRule(repeat) { return LEGACY[repeat] ? { ...LEGACY[repeat] } : null; }

function normaliseRule(rule) {
  const r = rule && typeof rule === 'object' ? rule : {};
  const type = RULE_TYPES.some((t) => t.value === r.type) ? r.type : 'interval';
  const nth = Number(r.nth) === -1 ? -1 : int(r.nth, 1, 4, 1);
  switch (type) {
    case 'interval': return { type, every: int(r.every, 1, 365, 1), unit: UNITS[r.unit] ? r.unit : 'week' };
    case 'monthDay': return { type, day: Number(r.day) === -1 ? -1 : int(r.day, 1, 31, 1), every: int(r.every, 1, 12, 1) };
    case 'nthWeekday': return { type, nth, weekday: int(r.weekday, 0, 6, 6), every: int(r.every, 1, 12, 1) };
    case 'yearlyDate': return { type, month: int(r.month, 1, 12, 1), day: int(r.day, 1, 31, 1) };
    case 'yearlyNth': return { type, month: int(r.month, 1, 12, 1), nth, weekday: int(r.weekday, 0, 6, 0) };
    default: return { type: 'weekdays' };
  }
}

// Day number of the nth weekday (or last) in month m (0-based) of year y.
function nthWeekdayOf(y, m, nth, weekday) {
  if (nth < 0) { const last = Date.UTC(y, m + 1, 0) / DAY_MS; return last - ((dowOf(last) - weekday + 7) % 7); }
  const first = Date.UTC(y, m, 1) / DAY_MS;
  return first + ((weekday - dowOf(first) + 7) % 7) + (nth - 1) * 7;
}
function dayOfMonth(y, m, d) {
  const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, d === -1 ? dim : Math.min(dim, d)) / DAY_MS;
}
// Month-stepped interval: same day of month, clamped (31 Jan + 1 month = 28/29 Feb).
function addMonths(n, months) {
  const d = new Date(n * DAY_MS);
  const y = d.getUTCFullYear(); const m = d.getUTCMonth() + months; const day = d.getUTCDate();
  return dayOfMonth(Math.floor(y + Math.floor(m / 12)), ((m % 12) + 12) % 12, day);
}

// The first occurrence strictly after `afterDate`. `anchor` is where an
// interval rule counts from (a task's current due date), and which month
// an every-N-months rule is in step with; it defaults to afterDate.
function nextOccurrence(rule, afterDate = todayIso(), { anchor } = {}) {
  const r = normaliseRule(rule);
  const after = dayNum(isDate(afterDate) ? afterDate : todayIso());
  const base = isDate(anchor) ? dayNum(anchor) : after;
  if (r.type === 'interval') {
    if (r.unit === 'day' || r.unit === 'week') {
      const step = r.every * (r.unit === 'week' ? 7 : 1);
      const k = base > after ? 0 : Math.floor((after - base) / step) + 1;
      return dayStr(base + k * step);
    }
    const months = r.every * (r.unit === 'year' ? 12 : 1);
    let k = 1;
    let n = addMonths(base, months);
    if (base > after) return dayStr(base);
    while (n <= after && k < 5000) n = addMonths(base, months * ++k);
    return dayStr(n);
  }
  if (r.type === 'weekdays') {
    let n = after + 1;
    while (dowOf(n) === 0 || dowOf(n) === 6) n++;
    return dayStr(n);
  }
  const a = new Date(after * DAY_MS);
  const anchorDate = new Date(base * DAY_MS);
  const anchorIdx = anchorDate.getUTCFullYear() * 12 + anchorDate.getUTCMonth();
  for (let i = 0; i < 12 * 30; i++) {
    const idx = a.getUTCFullYear() * 12 + a.getUTCMonth() + i;
    const y = Math.floor(idx / 12); const m = idx % 12;
    let n = null;
    if (r.type === 'monthDay' || r.type === 'nthWeekday') {
      if (((idx - anchorIdx) % r.every + r.every) % r.every !== 0) continue;
      n = r.type === 'monthDay' ? dayOfMonth(y, m, r.day) : nthWeekdayOf(y, m, r.nth, r.weekday);
    } else if (m === r.month - 1) {
      n = r.type === 'yearlyDate' ? dayOfMonth(y, m, r.day) : nthWeekdayOf(y, m, r.nth, r.weekday);
    }
    if (n != null && n > after) return dayStr(n);
  }
  return '';
}

// Every occurrence from `from` to `to`, both inclusive (capped at 1000).
function occurrences(rule, from, to, { anchor } = {}) {
  const out = [];
  if (!isDate(from) || !isDate(to)) return out;
  let cur = dayStr(dayNum(from) - 1);
  while (out.length < 1000) {
    const next = nextOccurrence(rule, cur, { anchor: anchor || from });
    if (!next || next > to) break;
    out.push(next);
    cur = next;
  }
  return out;
}

function describeRule(rule) {
  if (!rule) return '';
  const r = normaliseRule(rule);
  const everyMonths = (n) => (n === 1 ? 'every month' : `every ${n} months`);
  switch (r.type) {
    case 'interval': {
      if (r.every === 1) return { day: 'Daily', week: 'Weekly', month: 'Monthly', year: 'Yearly' }[r.unit];
      if (r.every === 2 && r.unit === 'week') return 'Every 2 weeks';
      return `Every ${r.every} ${UNITS[r.unit][1]}`;
    }
    case 'monthDay': return `${r.day === -1 ? 'Last day' : `Day ${r.day}`} of ${everyMonths(r.every)}`;
    case 'nthWeekday': return `${ORD[r.nth]} ${WEEKDAYS[r.weekday]} of ${everyMonths(r.every)}`;
    case 'yearlyDate': return `Every ${r.day} ${MONTHS[r.month - 1]}`;
    case 'yearlyNth': return `${ORD[r.nth]} ${WEEKDAYS[r.weekday]} of ${MONTHS[r.month - 1]} each year`;
    default: return 'Every weekday';
  }
}

// A placeholder date range for a year from a rule, for something whose real
// date is announced later (a fixture, a festival). The real dates win once
// recorded: pass them as actualStart/actualEnd and they come back unmarked.
function placeholderDates(rule, year, { nights = 1, actualStart = '', actualEnd = '' } = {}) {
  if (isDate(actualStart)) return { start: actualStart, end: isDate(actualEnd) ? actualEnd : actualStart, placeholder: false };
  const start = nextOccurrence(rule, `${year - 1}-12-31`, { anchor: `${year}-01-01` });
  if (!start || !start.startsWith(String(year))) return null;
  return { start, end: dayStr(dayNum(start) + Math.max(0, Number(nights) - 1)), placeholder: true };
}

// ---- Editor: dropdowns only, no free text. Every input carries
// data-rule="<prefix>" and data-rule-field="<field>"; the caller listens for
// change events and calls readRuleEditor to get the rule back. Only the
// fields the current type needs are drawn, so a type change re-renders.
function ruleEditorHtml(rule, prefix) {
  const r = normaliseRule(rule);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const p = esc(prefix);
  const sel = (field, options, value, title = '') => `<select class="mini" data-rule="${p}" data-rule-field="${field}"${title ? ` title="${esc(title)}"` : ''}>${options.map(([v, label]) => `<option value="${v}"${String(v) === String(value) ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>`;
  const range = (lo, hi, fmt = (n) => n) => Array.from({ length: hi - lo + 1 }, (_, i) => [lo + i, fmt(lo + i)]);
  const ordOpts = [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [-1, 'last']];
  const dayOpts = WEEKDAYS.map((w, i) => [i, w]);
  const monthOpts = MONTHS.map((mo, i) => [i + 1, mo]);
  const everyMonthOpts = range(1, 12, (n) => (n === 1 ? 'every month' : `every ${n} months`));
  let fields = '';
  if (r.type === 'interval') fields = `every ${sel('every', range(1, 30), r.every)} ${sel('unit', [['day', 'days'], ['week', 'weeks'], ['month', 'months'], ['year', 'years']], r.unit)}`;
  if (r.type === 'nthWeekday') fields = `${sel('nth', ordOpts, r.nth)} ${sel('weekday', dayOpts, r.weekday)} of ${sel('every', everyMonthOpts, r.every)}`;
  if (r.type === 'monthDay') fields = `${sel('day', [...range(1, 31, (n) => `day ${n}`), [-1, 'last day']], r.day)} of ${sel('every', everyMonthOpts, r.every)}`;
  if (r.type === 'yearlyDate') fields = `${sel('day', range(1, 31), r.day)} ${sel('month', monthOpts, r.month)}`;
  if (r.type === 'yearlyNth') fields = `${sel('nth', ordOpts, r.nth)} ${sel('weekday', dayOpts, r.weekday)} of ${sel('month', monthOpts, r.month)}`;
  return `<span class="date-rule-editor">${sel('type', RULE_TYPES.map((t) => [t.value, t.label]), r.type, 'How it repeats')} ${fields}</span>`;
}

function readRuleEditor(root, prefix) {
  const out = {};
  root.querySelectorAll(`[data-rule="${CSS.escape(prefix)}"]`).forEach((el) => {
    const v = el.value;
    out[el.dataset.ruleField] = /^-?\d+$/.test(v) ? Number(v) : v;
  });
  return normaliseRule(out);
}

export { RULE_TYPES, legacyRule, normaliseRule, nextOccurrence, occurrences, describeRule, placeholderDates, ruleEditorHtml, readRuleEditor };
