// The Today page (tab key still 'overview'): what needs an answer, the day ahead, and what is new or changed.
//
// Nothing here is a second copy of a record. Every line is worked out at draw time from the records themselves, and most
// already carry the date this needs (createdAt, revisions, cancelledOn, requestedAt, foundAt...). Two things are kept:
//  - data.prefs.todaySeen {item key: date}: what was cleared with "Got it" or opened. Synced, so it clears everywhere.
//    An item's key holds the value it is about, so a further change to the same record is a new item.
//  - localStorage (this device only): the last calendar events seen, because the synced copy holds only the latest ones
//    and a moved event needs its old time; and when this page was last looked at, for the line between new and older.
// Only things that arrive from outside are listed as new. What you type in yourself is left out.
import { data, queueSave } from '../state.js';
import { escapeHtml, todayStr, daysUntil, dateStrAdd, scrollAndFlash } from '../utils.js';
import { switchTab } from '../tabs.js';
import { isUnconfirmedStay } from '../icsparse.js';
import { toggleTaskDone, revealTask, displayTaskTitle, isDormant, renderTasks, taskById } from './tasks.js';
import { tasksFor, renderTaskBatches } from './taskbatches.js';
import { isLiveStay, openStay } from './airbnb.js';
import { askLapsed } from './bookingrequests.js';
import { unansweredQuestions } from './questions.js';
import { recentMail } from './mail.js';
import { subject as mailNeedsYou, calendarDiff } from '../todaydiff.js';

const NEW_HOURS = 36;
const HOUR = 3600000;
const TASKS_A_DAY = 3;
const WEEK = 7;
const SEEN_KEPT_DAYS = 60;
const EXPIRY_DAYS = 30;
const LS_CAL = 'todayCalendar', LS_LOOKED = 'todayLookedAt';

const ls = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private browsing: works for this load */ } };

let lookedAt = ls(LS_LOOKED) || 0; // when this page was last looked at before now
let showCleared = false;
const openFolds = new Set();
const justDone = new Set(); // task ids ticked here, so they can be undone
let shown = new Map(); // item key -> item, for the click handlers

// ---------- small helpers ----------
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };
const dayOnly = (s) => /^\d{4}-\d\d-\d\d$/.test(String(s || ''));
// A stamp that is only a day counts as new until the end of the next day.
const isRecent = (iso) => (dayOnly(iso) ? daysUntil(iso) >= -1 && daysUntil(iso) <= 0 : (() => { const t = ms(iso); return t > 0 && Date.now() - t < NEW_HOURS * HOUR; })());
const shortDate = (d) => { const x = new Date(`${String(d).slice(0, 10)}T00:00:00`); return Number.isNaN(x.getTime()) ? String(d || '') : x.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); };
const clock = (s) => (/T\d\d:\d\d/.test(String(s || '')) ? String(s).slice(11, 16) : '');
const listingOf = (id) => (data.airbnbListings || []).find((l) => l.id === id);
const listingName = (id) => { const l = listingOf(id); return l ? (l.label || l.prefix || 'Listing') : ''; };
const connName = (id) => { const c = (data.connections || []).find((x) => x.id === id); return c ? c.name : ''; };
const nights = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
function whenText(iso) {
  if (!iso) return '';
  if (dayOnly(iso)) { const d = daysUntil(iso); return d === 0 ? 'Today' : d === -1 ? 'Yest.' : shortDate(iso); }
  const d = new Date(ms(iso));
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${hm}`;
}

// ---------- where a line goes ----------
const later = (sel) => setTimeout(() => {
  const el = document.querySelector(sel);
  for (let n = el && el.closest('details'); n; n = n.parentElement && n.parentElement.closest('details')) n.open = true;
  scrollAndFlash(sel);
}, 80);
const GO = {
  task: (id) => { switchTab('tasks'); revealTask(id); },
  stay: (id) => openStay(id),
  request: (id) => { switchTab('property'); const d = document.getElementById('booking-requests'); if (d) d.open = true; later(`[data-bkreq="${CSS.escape(id)}"]`); },
  trip: (id) => import('./travel.js').then((m) => { switchTab('travel'); m.revealTrip(id); }),
  book: (id) => import('./kindle.js').then((m) => { switchTab('media'); m.revealKindleBook(id); }),
  media: (id) => import('./media.js').then((m) => { switchTab('media'); m.revealMediaItem(id); }),
  mail: (id, item) => import('./mailviewer.js').then((m) => m.openMessage(id, { subject: item.text })),
  connection: (id) => import('./connections.js').then((m) => { switchTab('dating'); m.expandConnection(id); later(`[data-conn-row="${CSS.escape(id)}"]`); }),
  at: (sel, item) => { switchTab(item.tab); later(sel); },
};
function openItem(item) { if (item && item.go) GO[item.go[0]](item.go[1], item); }

// ---------- coming up ----------
// Each: {day: days from today, time: 'HH:MM' | '', kind, text, sub, go}
function calendarItems() {
  const pushed = new Set((data.airbnbReservations || []).map((r) => r.googleEventId).filter(Boolean));
  const out = [];
  (data.calendars || []).forEach((cal) => {
    const st = (data.calendarStatus || {})[cal.name];
    ((st && st.events) || []).forEach((e) => {
      if (e.id && pushed.has(e.id)) return; // the stay itself is listed
      let day = daysUntil(String(e.date).slice(0, 10));
      if (day < 0) day = 0; // Google still lists it, so it is still going on
      if (day <= WEEK) out.push({ day, time: clock(e.date), kind: 'Calendar', text: e.title, sub: cal.name, go: ['at', `[data-cal-row="${CSS.escape(cal.name)}"]`], tab: 'overview' });
    });
  });
  // The same event in two calendars is one line.
  const seen = new Set();
  return out.filter((e) => { const k = `${e.day}|${e.time}|${e.text.trim().toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

function stayItems() {
  const out = [];
  (data.airbnbReservations || []).forEach((r) => {
    if (!isLiveStay(r) || isUnconfirmedStay(r)) return;
    const l = listingOf(r.listingId);
    if (!l) return;
    const name = r.guestName || 'Guest';
    const dIn = daysUntil(r.checkin), dOut = daysUntil(r.checkout);
    const n = nights(r.checkin, r.checkout);
    if (dIn >= 0 && dIn <= WEEK) out.push({ day: dIn, time: r.arrivalTime || '', kind: 'Property', text: `${name} arrives`, sub: `${listingName(r.listingId)}, ${plural(n, 'night')}`, go: ['stay', r.id] });
    if (dOut >= 0 && dOut <= WEEK) out.push({ day: dOut, time: r.departureTime || '', kind: 'Property', text: `${name} checks out`, sub: `${listingName(r.listingId)}${l.needsCleaning ? '. Needs a clean' : ''}`, go: ['stay', r.id] });
  });
  return out;
}

function tripItems() {
  const out = [];
  (data.trips || []).forEach((t) => {
    const title = t.title || (t.destinations || []).join(', ') || 'Trip';
    const from = t.startDate ? daysUntil(t.startDate) : null;
    if (from !== null && from >= 0 && from <= WEEK) {
      const n = t.endDate ? nights(t.startDate, t.endDate) : 0;
      out.push({ day: from, time: '', kind: 'Travel', text: `${title} starts`, sub: n > 0 ? plural(n, 'night') : '', go: ['trip', t.id] });
    }
    (t.legs || []).forEach((l) => {
      const f = l.fields || {};
      const at = f.departTime || f.pickupTime || f.checkIn || f.when;
      if (!at) return;
      const day = daysUntil(String(at).slice(0, 10));
      if (!(day >= 0 && day <= WEEK)) return;
      const what = { flight: 'Flight', car_hire: 'Car hire', accommodation: 'Check in', transfer: 'Transfer' }[l.kind] || 'Travel';
      const to = f.arriveAirport || f.to || f.name || f.provider || '';
      out.push({ day, time: clock(at), kind: 'Travel', text: `${what}${to ? `: ${to}` : ''}`, sub: title, go: ['trip', t.id] });
    });
  });
  return out;
}

function plannerItems() {
  return (data.plannerEntries || []).filter((p) => p.date && p.kind !== 'task' && !p.calendarPushed).map((p) => {
    const day = daysUntil(p.date);
    if (day < 0 || day > WEEK) return null;
    if (p.kind === 'connection') { const n = connName(p.connectionId); return n && { day, time: '', kind: 'Planner', text: n, sub: p.status === 'draft' ? 'Draft plan' : 'Planned', go: ['connection', p.connectionId] }; }
    const a = p.kind === 'activity' && (data.plannerActivities || []).find((x) => x.id === p.activityId);
    return a ? { day, time: '', kind: 'Planner', text: a.title || a.name || 'Activity', sub: p.status === 'draft' ? 'Draft plan' : 'Planned', go: ['at', '#planner-panel'], tab: 'planner' } : null;
  }).filter(Boolean);
}

// Up to three for today (dated first, then the best fit for where you are) and three for tomorrow.
function taskItems() {
  const line = (t, day) => {
    const dn = t.due ? daysUntil(t.due) : null;
    return { day, time: '', kind: 'Task', text: displayTaskTitle(t), sub: dn === null ? '' : dn < 0 ? `${plural(-dn, 'day')} overdue` : dn === 0 ? 'Due today' : 'Due tomorrow', go: ['task', t.id], taskId: t.id };
  };
  const live = (data.tasks || []).filter((t) => t.bucket !== 'done' && !isDormant(t));
  const planned = new Set((data.plannerEntries || []).filter((p) => p.kind === 'task' && p.date === todayStr()).map((p) => p.taskId));
  const dated = live.filter((t) => planned.has(t.id) || (t.due && daysUntil(t.due) <= 0)).sort((a, b) => String(a.due || '9').localeCompare(String(b.due || '9')));
  const done = [...justDone].map(taskById).filter((t) => t && t.bucket === 'done');
  const today = dated.slice(0, TASKS_A_DAY);
  if (today.length < TASKS_A_DAY) {
    const rows = tasksFor(currentPlace(), 0).filter((r) => !r.prereqs.length && !dated.includes(r.t) && !(r.t.due && daysUntil(r.t.due) === 1));
    today.push(...rows.slice(0, TASKS_A_DAY - today.length).map((r) => r.t));
  }
  const tomorrow = live.filter((t) => t.due && daysUntil(t.due) === 1);
  return {
    items: [...done.map((t) => ({ ...line(t, 0), done: true })), ...today.map((t) => line(t, 0)), ...tomorrow.slice(0, TASKS_A_DAY).map((t) => line(t, 1))],
    more: { 0: Math.max(0, dated.length - today.length), 1: Math.max(0, tomorrow.length - TASKS_A_DAY) },
  };
}
function currentPlace() { try { return localStorage.getItem('taskSituationNow') || 'home-quiet'; } catch (e) { return 'home-quiet'; } }

// ---------- new and changed ----------
// Each: {key, at, kind, text, sub | was + now, needs, action, go}. `needs`: stays under "needs you" until dealt with or cleared.
function propertyNews() {
  const out = [];
  const today = todayStr();
  (data.airbnbReservations || []).forEach((r) => {
    if (!r.checkout || r.checkout < today || !listingOf(r.listingId)) return;
    const name = r.guestName || 'Guest', where = listingName(r.listingId), go = ['stay', r.id];
    const span = `${shortDate(r.checkin)} to ${shortDate(r.checkout)}`;
    if (r.status === 'cancelled') {
      if (isRecent(r.cancelledOn)) out.push({ key: `stay:${r.id}:x${r.cancelledOn}`, at: r.cancelledOn, kind: 'Property', text: `Stay cancelled: ${name}, ${span}`, sub: `${where}. Dates are open again`, go });
      return;
    }
    if (isUnconfirmedStay(r)) return;
    if (r.source !== 'manual' && isRecent(r.createdAt)) { out.push({ key: `stay:${r.id}:new`, at: r.createdAt, kind: 'Property', text: `New stay: ${name}, ${span}`, sub: `${where}, ${plural(nights(r.checkin, r.checkout), 'night')}`, go }); return; }
    const recent = (r.revisions || []).filter((v) => isRecent(v.at));
    if (!recent.length) return;
    const was = recent[0]; // several changes to one stay are one line, from the first
    if (was.oldCheckin === r.checkin && was.oldCheckout === r.checkout) return;
    out.push({ key: `stay:${r.id}:${r.checkin}:${r.checkout}`, at: recent[recent.length - 1].at, kind: 'Property', text: `${name}’s stay changed`, was: `${shortDate(was.oldCheckin)} to ${shortDate(was.oldCheckout)}`, now: span, go });
  });
  (data.bookingRequests || []).forEach((q) => {
    if (q.decision || q.supersededBy || !q.checkin || q.checkin < today || askLapsed(q)) return;
    const isRequest = q.kind === 'request';
    if (!isRequest && !isRecent(q.receivedAt)) return;
    const by = isRequest && !dayOnly(q.receivedAt) && ms(q.receivedAt) ? ms(q.receivedAt) + 24 * HOUR : 0;
    const money = q.payout != null ? `£${Math.round(q.payout)}. ` : '';
    out.push({
      key: `req:${q.id}`, at: q.receivedAt, kind: 'Property', needs: isRequest, action: 'Review',
      text: `${isRequest ? 'Booking request' : 'Enquiry'}: ${q.guestName || 'a guest'}, ${shortDate(q.checkin)} to ${shortDate(q.checkout)}`,
      sub: `${money}${listingName(q.listingId)}${by > Date.now() ? `. Reply before ${whenText(new Date(by).toISOString())}` : ''}`, go: ['request', q.id],
    });
  });
  const rates = (data.airbnbRateProposals || []).filter((p) => isRecent(p.proposedAt) && (p.endDate || p.startDate) >= today && (taskById(p.subtaskId) || {}).bucket !== 'done');
  if (rates.length) {
    const p = rates[rates.length - 1];
    out.push({ key: `rates:${p.proposedAt}`, at: p.proposedAt, kind: 'Property', text: `${plural(rates.length, 'price change')} suggested`, sub: `${[...new Set(rates.map((r) => r.reason).filter(Boolean))].slice(0, 2).join(', ')}`, go: ['task', p.taskId] });
  }
  return out;
}

// Diffs the synced events against the ones this device saw last, once per calendar sync.
function calendarNews() {
  const kept = ls(LS_CAL) || { cals: {}, news: [] };
  const next = calendarDiff(kept, data.calendars || [], data.calendarStatus || {}, { now: Date.now(), keepMs: NEW_HOURS * HOUR });
  if (next.changed) lsSet(LS_CAL, { cals: next.cals, news: next.news });
  const pushed = new Set((data.airbnbReservations || []).map((r) => r.googleEventId).filter(Boolean));
  return next.news.filter((n) => !pushed.has(n.id) && isRecent(n.at)).map((n) => {
    const spell = (d) => `${shortDate(d)}${clock(d) ? ` ${clock(d)}` : ''}`;
    const base = { key: `cal:${n.id}:${n.what}:${n.date}`, at: n.at, kind: 'Calendar', go: ['at', `[data-cal-row="${CSS.escape(n.cal)}"]`], tab: 'overview' };
    if (n.what === 'new') return { ...base, text: `Added: ${n.title}`, sub: `${spell(n.date)}${n.more ? `, and ${n.more} more like it` : ''}` };
    if (n.what === 'gone') return { ...base, text: `Cancelled: ${n.title}`, sub: spell(n.date) };
    return { ...base, text: n.title, was: spell(n.was), now: spell(n.date) };
  });
}

function familyNews() {
  const out = [];
  (data.kindleBooks || []).forEach((b) => {
    if (b.status !== 'requested' || !(b.requestedById || b.supply === 'pdf-link') || b.source === 'call') return;
    const who = connName(b.requestedById || b.forId);
    const link = b.supply === 'pdf-link';
    if (!link && !isRecent(b.requestedAt)) return;
    out.push({ key: `book:${b.id}`, at: b.requestedAt, kind: 'Family', needs: true, action: link ? 'Add link' : 'Find it', text: `${who ? `${who} asked for` : 'Asked for'}: ${b.title}`, sub: b.author || 'Book', go: ['book', b.id] });
  });
  (data.mediaItems || []).forEach((m) => {
    if (m.status !== 'wanted' || !m.requestedBy || !isRecent(m.addedAt)) return;
    out.push({ key: `media:${m.id}`, at: m.addedAt, kind: 'Family', text: `${m.requestedBy} asked for: ${m.title}`, sub: '', go: ['media', m.id] });
  });
  (data.telegramThreads || []).forEach((t) => {
    if (t.status !== 'replied' || !isRecent(t.repliedAt)) return;
    out.push({ key: `tg:${t.id}:${t.repliedAt}`, at: t.repliedAt, kind: 'Family', text: `${connName(t.connectionId) || 'Family'} replied: ${String(t.replyText || '').slice(0, 90)}`, sub: t.question || '', go: ['at', '#telegramfamily-body'], tab: 'settings' });
  });
  (data.telegramUnclaimed || []).forEach((u) => {
    if (!isRecent(u.receivedAt)) return;
    out.push({ key: `tgu:${u.chatId}:${u.receivedAt}`, at: u.receivedAt, kind: 'Family', needs: true, action: 'Sort it', text: `Message from someone not linked yet: ${u.fromName || 'unknown'}`, sub: String(u.text || '').slice(0, 90), go: ['at', '#telegramfamily-body'], tab: 'settings' });
  });
  (data.schoolCalendarUpdates || []).forEach((u) => {
    if (!isRecent(u.foundAt)) return;
    const n = (u.periods || []).filter((p) => !p.pushed).length;
    if (n) out.push({ key: `school:${u.id}`, at: u.foundAt, kind: 'Family', needs: true, action: 'Check dates', text: `${u.label}: ${plural(n, 'date')} to check`, sub: 'School calendar', go: ['at', '#school-calendar-list'], tab: 'family' });
  });
  return out;
}

function moneyNews() {
  const out = [];
  // Said when it first comes within a month, and again in its last week.
  const expiry = (key, name, date, go, tab) => {
    const dn = daysUntil(date);
    if (!(dn >= 0 && dn <= EXPIRY_DAYS)) return;
    const last = dn <= 7;
    if (!last && dn < EXPIRY_DAYS - 1) return;
    out.push({ key: `${key}:${date}:${last ? 'last' : 'month'}`, at: dateStrAdd(date, last ? -7 : -EXPIRY_DAYS), kind: 'Money', noTime: true, needs: last, action: 'See it', text: `${name} ${dn === 0 ? 'expires today' : `expires in ${plural(dn, 'day')}`}`, sub: shortDate(date), go, tab });
  };
  (data.vouchers || []).forEach((v) => { if (v.expiry && !v.used) expiry(`v:${v.id}`, v.name || 'Voucher', v.expiry, ['at', `[data-voucher-row="${CSS.escape(v.id)}"]`], 'finances'); });
  const latest = new Map();
  (data.loyaltyBalances || []).forEach((b) => { const k = `${b.programId}|${b.label}`; const c = latest.get(k); if (!c || String(b.date) > String(c.date)) latest.set(k, b); });
  latest.forEach((b, k) => {
    if (!b.expiryDate || !(b.balance > 0) || b.voucherLinkStatus === 'linked') return;
    const p = (data.loyaltyPrograms || []).find((x) => x.id === b.programId);
    expiry(`l:${k}`, `${p ? p.name : 'Points'}: ${Number(b.balance).toLocaleString('en-GB')} ${b.unit || b.label || 'points'}`, b.expiryDate, ['at', '#loyalty-balances-panel'], 'finances');
  });
  (data.apOrders || []).forEach((o) => {
    const go = ['at', '#ap-orders-list'];
    if (isRecent(o.shippedAt)) out.push({ key: `ord:${o.id}:sent`, at: o.shippedAt, kind: 'Shopping', text: `Order ${o.orderNumber} is on its way`, sub: plural((o.lines || []).length, 'item'), go, tab: 'shopping' });
    (o.refunds || []).filter((f) => isRecent(f.date)).forEach((f) => out.push({ key: `ord:${o.id}:r${f.date}`, at: f.date, kind: 'Shopping', text: `Refund on order ${o.orderNumber}`, sub: f.valueRefunded != null ? `£${f.valueRefunded}` : '', go, tab: 'shopping' }));
  });
  return out;
}

function appNews() {
  const out = [];
  const qs = unansweredQuestions();
  if (qs.length) out.push({ key: `q:${qs.map((q) => q.id).sort().join(',')}`, at: qs.map((q) => q.asked || '').sort().pop(), kind: 'Claude', needs: true, action: 'Answer', text: qs.length === 1 ? qs[0].question : `${qs.length} questions from Claude`, sub: qs.length === 1 ? '' : qs.slice(0, 2).map((q) => q.topic).filter(Boolean).join(', '), go: ['at', '#questions-panel'], tab: 'overview' });
  const box = data.agentInbox || [];
  if (box.length) {
    const at = box.map((e) => e.createdAt || '').sort().pop();
    out.push({ key: `inbox:${box.map((e) => e.id).sort().join(',')}`, at, kind: 'Claude', needs: true, action: 'Review', text: 'Claude suggested some tasks', sub: `${box.slice(0, 2).map((e) => e.label || 'Task').join('; ')}${box.length > 2 ? '…' : ''}`, go: ['at', '#agent-inbox-panel'], tab: 'tasks' });
  }
  const sec = data.securityReport;
  if (sec && isRecent(sec.at)) {
    const n = (s) => sec.items.filter((i) => i.status === s).length;
    if (n('urgent') || n('security')) out.push({ key: `sec:${sec.at}`, at: sec.at, kind: 'App', needs: n('urgent') > 0, action: 'Open', text: n('urgent') ? plural(n('urgent'), 'urgent security update') : plural(n('security'), 'security update'), sub: sec.summary || '', go: ['at', '#security-updates'], tab: 'settings' });
  }
  const clim = data.climateReport;
  if (clim && isRecent(clim.at)) out.push({ key: `clim:${clim.at}`, at: clim.at, kind: 'App', needs: false, action: 'Open', text: 'Weekly climate check', sub: clim.summary || '', go: ['at', '#climate-report'], tab: 'property' });
  Object.entries(data.siteHealth || {}).forEach(([id, s]) => {
    if (s && s.ok === false && isRecent(s.brokenSince)) out.push({ key: `site:${id}:${s.brokenSince}`, at: s.brokenSince, kind: 'App', text: `Stopped working: ${id.replace(/[-_]/g, ' ')}`, sub: String(s.detail || '').slice(0, 120), go: ['at', '#site-health-table'], tab: 'settings' });
  });
  Object.entries(data.calendarStatus || {}).forEach(([name, s]) => {
    if (s && (s.error || s.missing) && (data.calendars || []).some((c) => c.name === name)) out.push({ key: `calerr:${name}:${s.error ? 'e' : 'm'}`, at: s.syncedAt, kind: 'App', text: `Couldn’t read the ${name} calendar`, sub: s.error || 'No calendar with that name', go: ['at', '#calendars-panel'], tab: 'overview' });
  });
  return out;
}

function mailNews() {
  return recentMail().filter((m) => isRecent(new Date(m.date).toISOString())).map((m) => ({
    key: `mail:${m.id}`, at: new Date(m.date).toISOString(), kind: 'Mail', needs: mailNeedsYou(m.subject), action: 'Open',
    text: m.subject || '(no subject)', sub: m.sender, go: ['mail', m.id],
  }));
}

function allNews() {
  return [propertyNews, calendarNews, familyNews, mailNews, moneyNews, appNews].flatMap((fn) => {
    try { return fn(); } catch (err) { console.error(`Today: ${fn.name} failed:`, err); return []; }
  }).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

// ---------- drawing ----------
const chip = (k) => `<span class="td-kind td-${k.toLowerCase()}">${k}</span>`;
function lineHtml(it, id) {
  const sub = it.was ? `<s>${escapeHtml(it.was)}</s> &rarr; <b>${escapeHtml(it.now)}</b>` : escapeHtml(it.sub || '');
  const title = it.go ? `<button type="button" class="td-title" data-td-open="${id}">${escapeHtml(it.text)}</button>` : `<span class="td-title">${escapeHtml(it.text)}</span>`;
  const side = it.key ? `<button type="button" class="td-btn" data-td-ok="${id}"${it.cleared ? ' title="Show it again"' : ''}>${it.cleared ? 'Put back' : 'Got it'}</button>`
    : it.taskId ? `<button type="button" class="td-btn" data-td-done="${escapeHtml(it.taskId)}">${it.done ? 'Undo' : 'Done'}</button>` : '';
  const act = it.needs && it.action && !it.cleared ? `<button type="button" class="td-btn go" data-td-open="${id}">${escapeHtml(it.action)}</button>` : '';
  return `<div class="td-line${it.done ? ' done' : ''}"><span class="td-time">${escapeHtml(it.key ? (it.noTime ? '' : whenText(it.at)) : (it.time || (it.taskId ? '' : 'All day')))}</span>
<div class="td-main">${chip(it.kind)}${title}${sub ? `<div class="td-sub">${sub}</div>` : ''}</div>${act || side ? `<div class="td-side">${act}${side}</div>` : ''}</div>`;
}

function render() {
  const el = document.getElementById('today-body');
  if (!el) return;
  shown = new Map();
  let n = 0;
  const line = (it) => { const id = `t${n++}`; shown.set(id, it); return lineHtml(it, id); };
  const seen = data.prefs.todaySeen || {};
  const news = allNews();
  const live = news.filter((i) => !seen[i.key]);
  const cleared = news.filter((i) => seen[i.key]);
  const needs = live.filter((i) => i.needs), rest = live.filter((i) => !i.needs);

  const tasks = taskItems();
  const ahead = [...calendarItems(), ...stayItems(), ...tripItems(), ...plannerItems(), ...tasks.items]
    .sort((a, b) => a.day - b.day || String(a.time || (a.taskId ? '99' : '00')).localeCompare(String(b.time || (b.taskId ? '99' : '00'))));
  const day = (d) => ahead.filter((i) => i.day === d);
  const nowHm = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const next = day(0).find((i) => i.time && i.time >= nowHm) || day(0).find((i) => !i.taskId && !i.time);
  const lead = `${needs.length ? `${plural(needs.length, 'thing')} ${needs.length === 1 ? 'needs' : 'need'} you.` : 'Nothing needs you.'} ${next ? `Next: ${next.text}${next.time ? ` at ${next.time}` : ' today'}.` : ''}`;

  const more = (d) => (tasks.more[d] ? `<button type="button" class="td-more" data-goto-tab="tasks" data-goto-target="#tasks-panel">${plural(tasks.more[d], 'more task')} due</button>` : '');
  const dayHtml = (d, title) => `<div><div class="td-head"><h3>${title}</h3><span>${shortDate(dateStrAdd(todayStr(), d))}</span></div>${day(d).map(line).join('') || '<div class="td-none">Nothing booked.</div>'}${more(d)}</div>`;
  // After tomorrow, one line a day.
  const laterDays = [];
  for (let d = 2; d <= WEEK; d++) {
    const list = day(d).filter((i) => !i.taskId);
    if (list.length) laterDays.push(`<div class="td-line"><span class="td-time">${escapeHtml(new Date(`${dateStrAdd(todayStr(), d)}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' }))}</span><div class="td-main">${list.map((i) => { const id = `t${n++}`; shown.set(id, i); return `<button type="button" class="td-title" data-td-open="${id}">${escapeHtml(i.text)}${i.time ? ` ${escapeHtml(i.time)}` : ''}</button>`; }).join('<span class="td-dot">&middot;</span>')}</div></div>`);
  }

  // The rest, one fold per subject, with a line where this page was last looked at.
  const folds = (list, part) => {
    const by = new Map();
    list.forEach((i) => { if (!by.has(i.kind)) by.set(i.kind, []); by.get(i.kind).push(i); });
    return [...by].map(([k, items]) => {
      const id = `${part}:${k}`;
      return `<details class="td-fold" data-td-fold="${id}"${openFolds.has(id) ? ' open' : ''}><summary>${chip(k)}<span>${items.length > 1 ? `<b>${items.length}</b> ` : ''}${items.slice(0, 3).map((i) => escapeHtml(i.text) + (i.now ? ` now ${escapeHtml(i.now)}` : '')).join('; ')}${items.length > 3 ? '…' : ''}</span></summary>${items.map(line).join('')}</details>`;
    }).join('');
  };
  const since = (i) => (dayOnly(i.at) ? ms(i.at) + 24 * HOUR : ms(i.at)) > lookedAt;
  const fresh = rest.filter(since), older = rest.filter((i) => !since(i));
  const mark = lookedAt && older.length ? `<div class="td-mark">You last looked here ${escapeHtml(whenText(new Date(lookedAt).toISOString()))}</div>` : '';

  const habits = (data.habits || []).length ? `<div class="td-head"><h3>Habits</h3><span>${data.habits.filter((h) => h.completions[todayStr()]).length} of ${data.habits.length}</span></div><div class="td-habits">${data.habits.map((h) => { const on = !!h.completions[todayStr()]; return `<button type="button" class="pick-chip${on ? ' active' : ''}" aria-pressed="${on}" data-td-habit="${escapeHtml(h.id)}">${on ? '&#10003; ' : ''}${escapeHtml(h.name)}</button>`; }).join('')}</div>` : '';

  el.innerHTML = `<p class="td-lead">${escapeHtml(lead)}</p>
${needs.length ? `<div class="td-needs">${needs.map(line).join('')}</div>` : ''}
<div class="td-days">${dayHtml(0, 'Today')}<div>${dayHtml(1, 'Tomorrow')}${laterDays.length ? `<div class="td-head"><h3>Later this week</h3></div>${laterDays.join('')}` : ''}</div></div>
<div class="td-head"><h3>Also new</h3><span>${rest.length ? `<button type="button" class="td-btn" data-td-all="1">Clear all ${rest.length}</button>` : ''}</span></div>
${rest.length ? folds(fresh, 'new') + mark + folds(older, 'old') : '<div class="td-none">Nothing else in the last 36 hours.</div>'}
${cleared.length ? `<button type="button" class="td-more" data-td-cleared="1">${showCleared ? 'Hide' : 'Show'} ${cleared.length} cleared</button>${showCleared ? cleared.map((i) => line({ ...i, cleared: true })).join('') : ''}` : ''}
${habits}`;
}

function setSeen(items, on = true) {
  const cutoff = dateStrAdd(todayStr(), -SEEN_KEPT_DAYS);
  const next = Object.fromEntries(Object.entries(data.prefs.todaySeen || {}).filter(([, d]) => d >= cutoff));
  items.forEach((i) => { if (on) next[i.key] = todayStr(); else delete next[i.key]; });
  data.prefs.todaySeen = next;
  queueSave();
  render();
}

function noteLooked() { lsSet(LS_LOOKED, Date.now()); }
const onPage = () => { const el = document.getElementById('today-body'); return !!(el && el.offsetParent); };

function initToday() {
  const el = document.getElementById('today-body');
  if (!el) return;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset, item = shown.get(d.tdOpen || d.tdOk);
    if (d.tdOpen && item) {
      openItem(item);
      // Opening clears a piece of news. Something that needs an answer stays until it has one, or "Got it" is pressed.
      if (item.key && !item.needs && !item.cleared) setSeen([item]);
    } else if (d.tdOk && item) setSeen([item], !item.cleared);
    else if (d.tdAll) setSeen([...shown.values()].filter((i) => i.key && !i.needs && !i.cleared));
    else if (d.tdCleared) { showCleared = !showCleared; render(); }
    else if (d.tdDone) {
      const t = taskById(d.tdDone);
      if (!t) return;
      const undo = t.bucket === 'done';
      toggleTaskDone(t.id, !undo);
      if (undo) justDone.delete(t.id); else justDone.add(t.id);
      queueSave(); renderTasks(); renderTaskBatches(); render();
    } else if (d.tdHabit) {
      const h = (data.habits || []).find((x) => x.id === d.tdHabit);
      if (!h) return;
      h.completions[todayStr()] = !h.completions[todayStr()];
      queueSave(); render();
    }
  });
  el.addEventListener('toggle', (e) => {
    const id = e.target.dataset && e.target.dataset.tdFold;
    if (id) { if (e.target.open) openFolds.add(id); else openFolds.delete(id); }
  }, true);
  // The line stays put while you are here and moves on for the next visit.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (onPage()) noteLooked(); return; }
    const last = ls(LS_LOOKED) || 0;
    if (Date.now() - last > HOUR / 2) { lookedAt = last; justDone.clear(); }
    render(); // times and "today" move on while the app is in the background
  });
  window.addEventListener('pagehide', () => { if (onPage()) noteLooked(); });
  document.addEventListener('questionsloaded', render);
  document.addEventListener('mailloaded', render);
}

export { render as renderToday, initToday };
