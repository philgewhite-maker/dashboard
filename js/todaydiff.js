// The two judgements the Today page makes that are worth testing on their own. Imports nothing.

// Does this email's subject ask for something? A word list, so it can miss one or pick a wrong one; everything it
// passes over is still listed under "Also new".
const ASKS = /\b(action (is )?(needed|required)|consent|permission (slip|form)|please (reply|respond|confirm|complete|sign|review|pay|check|return|send)|repl(y|ies) (needed|required|by)|respond by|rsvp|(needed|required|due|return|pay|book|confirm|complete|deadline) by|deadline|overdue|payment (due|failed|declined)|final (notice|reminder)|expir(es|ing) (today|tomorrow|soon|in \d+)|reminder:|can you|could you|sign(ature)? (needed|required))\b/i;
const subject = (s) => ASKS.test(String(s || ''));

const same = (a, b) => (a && b && a.length > 10 && b.length > 10 ? Date.parse(a) === Date.parse(b) : a === b);

// kept: {cals: {name: {at, events: {id: {title, date}}}}, news: [...]}; status: data.calendarStatus.
// Compares each calendar with the copy kept from its previous sync. Returns the new copy and the news still in date.
// Google gives only the next few events, so one that has merely come into view, or dropped past the end, is not news.
function calendarDiff(kept, calendars, status, { now, keepMs }) {
  const cals = {};
  let changed = false;
  const news = (kept.news || []).filter((n) => now - Date.parse(n.at) < keepMs);
  if (news.length !== (kept.news || []).length) changed = true;
  const add = (n) => { const i = news.findIndex((x) => x.id === n.id && x.what === n.what); if (i >= 0) { if (n.was && news[i].was) n.was = news[i].was; news.splice(i, 1); } news.push(n); };
  calendars.forEach((cal) => {
    const st = status[cal.name], old = (kept.cals || {})[cal.name];
    if (!st || st.error || st.missing || !Array.isArray(st.events) || !st.events.every((e) => e.id)) { if (old) cals[cal.name] = old; return; }
    if (old && old.at >= (st.syncedAt || '')) { cals[cal.name] = old; return; }
    changed = true;
    const events = Object.fromEntries(st.events.map((e) => [e.id, { title: e.title, date: e.date }]));
    cals[cal.name] = { at: st.syncedAt || '', events };
    const added = new Map(); // title -> news: a repeating event is one line
    st.events.forEach((e) => {
      const was = old && old.events[e.id];
      if (was) {
        if (!same(was.date, e.date)) add({ id: e.id, what: 'moved', cal: cal.name, title: e.title, was: was.date, date: e.date, at: e.updated || st.syncedAt });
        return;
      }
      if (e.mine || !e.created || now - Date.parse(e.created) >= keepMs) return;
      const first = added.get(e.title);
      if (first) { first.more = (first.more || 0) + 1; return; }
      const n = { id: e.id, what: 'new', cal: cal.name, title: e.title, date: e.date, at: e.created };
      added.set(e.title, n); add(n);
    });
    if (!old) return;
    const lastDate = st.events.reduce((m, e) => Math.max(m, Date.parse(e.date)), 0);
    const full = st.events.length >= Object.keys(old.events).length; // as many as before: one past the end was only pushed out
    Object.entries(old.events).forEach(([id, e]) => {
      const at = Date.parse(e.date);
      if (events[id] || at <= now || (full && at >= lastDate)) return;
      if (/^\d{4}-\d\d-\d\d$/.test(e.date) && at + 86400000 <= now) return;
      add({ id, what: 'gone', cal: cal.name, title: e.title, date: e.date, at: st.syncedAt });
    });
  });
  if (Object.keys(kept.cals || {}).some((k) => !(k in cals))) changed = true;
  return { cals, news, changed };
}

export { subject, calendarDiff };
