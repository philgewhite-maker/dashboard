// "At home" trips: the children come to stay with you, in your own let rooms.
//
// A trip with `homeStay: { listingIds }` uses those listings itself. They are
// not blocked on Airbnb; instead anything that would let the same room on
// those nights is flagged (the booking evaluator, the requests list and the
// Airbnb stay rows), so you can book the stay elsewhere before accepting.
//
// Contact visits that happen at your home (Christmas, Easter, summer, and any
// rule whose destination is your home city) each get ONE draft home trip,
// id `home-<windowId>`, made and kept up to date by reconcileHomeTrips(). Until
// the visit's dates are agreed (or typed in), it spans the widest dates the
// visit could fall on; then it shrinks to the real ones. Anything you change
// on the trip yourself (dates, rooms, title) is never overwritten: the values
// last written automatically are kept in homeStay.auto and compared.
import { data, queueSave, blankTrip } from '../state.js';
import { escapeHtml, todayStr } from '../utils.js';
import { isMyOwnListing, nightRateRooms } from './letting.js';
import { tripRangeFor } from './planner.js';

// Rule types whose visits are with you at home unless the rule says otherwise
// (params.atHome: true/false overrides; a destination equal to your home city
// also counts). The ≤4h city breaks and weekends near the child are away.
const HOME_TYPES = new Set(['christmas-alternating', 'easter-alternating', 'summer-block']);

let travelMod = null;
let travelLoad = null;
function loadTravel() {
  if (!travelLoad) travelLoad = import('./travel.js').then((m) => { travelMod = m; m.bindTripChips(); return m; });
  return travelLoad;
}
const chip = (t) => (travelMod && travelMod.tripChipHtml ? travelMod.tripChipHtml(t) : `<span class="trip-chip" data-open-trip="${escapeHtml(t.id)}">${escapeHtml(t.title)}</span>`);

const isHomeTrip = (t) => !!(t && t.homeStay && Array.isArray(t.homeStay.listingIds));
const ownListings = () => (data.airbnbListings || []).filter((l) => isMyOwnListing(l));
// The rooms you'd use by default: your own listings that are let and cleaned.
const defaultHomeListingIds = () => ownListings().filter((l) => l.needsCleaning !== false).map((l) => l.id);
const listingLabel = (id) => { const l = (data.airbnbListings || []).find((x) => x.id === id); return l ? (l.label || l.prefix || 'Listing') : 'a listing no longer there'; };

// Listing id -> every listing id sharing its physical room (nightRateRooms groups them), so a home
// trip on one listing clashes with a request on another listing of the same room.
function roomMates() {
  const map = new Map();
  let rooms = [];
  try { rooms = nightRateRooms(); } catch (e) { rooms = []; }
  rooms.forEach((r) => r.listingIds.forEach((id) => map.set(id, new Set(r.listingIds))));
  return (id) => map.get(id) || new Set([id]);
}

// ---------- which visits are at home ----------
function isHomeWindow(w, homeCity) {
  const p = (w.rule && w.rule.params) || {};
  if (p.atHome === true) return true;
  if (p.atHome === false) return false;
  if (w.kind === 'birthday-reminder') return false;
  if (HOME_TYPES.has(w.kind)) return true;
  return !!(homeCity && p.destination && String(p.destination).trim().toLowerCase() === String(homeCity).trim().toLowerCase());
}

// The dates the home trip should span: the agreed/typed dates once there are any, else the widest
// window. A visit with no natural window (a once-a-year London visit can be any time) waits for dates.
function wantedDates(w) {
  const settled = w.planStatus === 'agreed' || w.planStatus === 'done';
  if (w.dates && w.dates.start && (w.dates.source === 'plan' || settled)) return { start: w.dates.start, end: w.dates.end || w.dates.start, wide: false };
  if (w.kind === 'per-calendar-year-visit') return null;
  if (w.range && w.range.start) return { start: w.range.start, end: w.range.end || w.range.start, wide: true };
  return null;
}

const sameList = (a, b) => (a || []).slice().sort().join('|') === (b || []).slice().sort().join('|');

// Makes, refreshes or retires the auto home trips for `windows` (childArrangementWindows()).
// Writes only when something changed, so every device converges without sync churn.
function reconcileHomeTrips(windows, { childName = '', homeCity = '' } = {}) {
  if (!Array.isArray(windows) || !windows.length) return false; // order not loaded yet: touch nothing
  if (!Array.isArray(data.trips)) return false;
  const today = todayStr();
  const byWindow = new Map(windows.map((w) => [w.id, w]));
  let changed = false;
  const defaults = defaultHomeListingIds();

  windows.forEach((w) => {
    if (!isHomeWindow(w, homeCity)) return;
    const id = `home-${w.id}`;
    const trip = data.trips.find((t) => t.id === id);
    const dates = wantedDates(w);
    // No home trip needed: no dates to go on yet, the visit isn't being taken, or the window
    // already has a trip of its own (a home trip you made, or a trip away instead).
    const needed = dates && w.planStatus !== 'skipped' && !(w.tripId && w.tripId !== id) && dates.end >= today;
    if (!needed) { if (trip) changed = retire(trip, today) || changed; return; }
    const title = `${w.title} at home${childName ? ` with ${childName}` : ''}${w.yearly ? ' (incl. yearly visit)' : ''}`;
    if (!trip) {
      if (!defaults.length) return; // no rooms of your own to plan
      data.trips.push(blankTrip({
        id, title, startDate: dates.start, endDate: dates.end, destinations: homeCity ? [homeCity] : [],
        people: childName ? [{ id: `${id}-child`, name: childName, relation: 'child', connectionId: null, autoPlacedDates: [] }] : [],
        leaveStatus: '', caWindowId: w.id,
        homeStay: { listingIds: defaults.slice(), wide: dates.wide, stale: false, auto: { start: dates.start, end: dates.end, title, listingIds: defaults.slice() } },
        createdAt: `${today}T00:00:00.000Z`,
      }));
      changed = true;
      return;
    }
    if (!isHomeTrip(trip)) return; // turned into something else by hand: leave it
    const hs = trip.homeStay;
    const auto = hs.auto || {};
    const datesOwn = trip.startDate === auto.start && trip.endDate === auto.end;
    const titleOwn = trip.title === auto.title;
    const roomsOwn = sameList(hs.listingIds, auto.listingIds);
    const next = { ...auto };
    if (datesOwn && (trip.startDate !== dates.start || trip.endDate !== dates.end)) { trip.startDate = dates.start; trip.endDate = dates.end; next.start = dates.start; next.end = dates.end; changed = true; }
    if (datesOwn && hs.wide !== dates.wide) { hs.wide = dates.wide; changed = true; }
    if (!datesOwn && hs.wide) { hs.wide = false; changed = true; } // dates you set are not "widest possible"
    if (titleOwn && trip.title !== title) { trip.title = title; next.title = title; changed = true; }
    if (roomsOwn && defaults.length && !sameList(hs.listingIds, defaults)) { hs.listingIds = defaults.slice(); next.listingIds = defaults.slice(); changed = true; }
    if (hs.stale) { hs.stale = false; changed = true; }
    if (JSON.stringify(next) !== JSON.stringify(auto)) hs.auto = next;
  });

  // Auto trips whose window has gone (passed out of the list, or the order changed).
  data.trips.slice().forEach((t) => {
    if (!isHomeTrip(t) || !t.caWindowId || byWindow.has(t.caWindowId) || !String(t.id).startsWith('home-')) return;
    changed = retire(t, today) || changed;
  });
  if (changed) queueSave();
  return changed;
}

// An auto home trip that's no longer wanted: deleted when untouched and not yet over, else kept
// and marked stale so you can decide.
function retire(trip, today) {
  if (!isHomeTrip(trip)) return false;
  const { end } = tripRangeFor(trip);
  if (end && end < today) return false; // history: keep as it is
  if (untouched(trip)) {
    data.trips = data.trips.filter((t) => t !== trip);
    return true;
  }
  if (!trip.homeStay.stale) { trip.homeStay.stale = true; return true; }
  return false;
}
function untouched(trip) {
  const hs = trip.homeStay || {};
  const a = hs.auto;
  if (!a) return false;
  return trip.startDate === a.start && trip.endDate === a.end && trip.title === a.title && sameList(hs.listingIds, a.listingIds)
    && !(trip.legs || []).length && !trip.leaveStatus && !trip.taskId;
}

// ---------- clashes ----------
// Every trip overlapping checkin..checkout (nights checkin..checkout-1) for a stay or request on
// `listingId`. level 'red': a home trip using that room; 'amber': a home trip on another of your
// rooms, or a trip away.
function tripClashes({ listingId, checkin, checkout }) {
  if (!checkin || !checkout || checkout <= checkin) return [];
  const mates = roomMates()(listingId);
  const lastNight = new Date(`${checkout}T00:00:00Z`); lastNight.setUTCDate(lastNight.getUTCDate() - 1);
  const last = lastNight.toISOString().slice(0, 10);
  const out = [];
  (data.trips || []).forEach((t) => {
    const { start, end } = tripRangeFor(t);
    if (!start) return;
    const e = end || start;
    if (start > last || e < checkin) return;
    const from = start > checkin ? start : checkin;
    const to = e < last ? e : last;
    if (isHomeTrip(t)) {
      const same = t.homeStay.listingIds.filter((id) => mates.has(id));
      out.push({ trip: t, level: same.length ? 'red' : 'amber', kind: same.length ? 'home-same' : 'home-other', listingIds: same.length ? same : t.homeStay.listingIds, from, to, wide: !!t.homeStay.wide, stale: !!t.homeStay.stale });
    } else {
      out.push({ trip: t, level: 'amber', kind: 'away', from, to });
    }
  });
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'red' ? -1 : 1));
}

const short = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const span = (c) => (c.from === c.to ? short(c.from) : `${short(c.from)} – ${short(c.to)}`);

// The banner the evaluator shows above its verdict.
function clashBannerHtml(clashes) {
  if (!clashes.length) return '';
  loadTravel();
  return clashes.map((c) => {
    if (c.kind === 'home-same') {
      const draft = c.wide ? ' It is a draft using the widest dates the visit could fall on: agree the real dates to narrow it.' : '';
      return `<div class="hs-clash red"><strong>Clash:</strong> ${chip(c.trip)} plans to use ${escapeHtml(c.listingIds.map(listingLabel).join(' and '))} on ${escapeHtml(span(c))}. Book them elsewhere before accepting, or decline.${draft}</div>`;
    }
    if (c.kind === 'home-other') return `<div class="hs-clash amber">${chip(c.trip)} has the children staying in ${escapeHtml(c.listingIds.map(listingLabel).join(' and '))} on ${escapeHtml(span(c))}: a guest would share the house with them.</div>`;
    return `<div class="hs-clash amber">You're away ${chip(c.trip)} on ${escapeHtml(span(c))}: who hosts and cleans?</div>`;
  }).join('');
}

// A short marker for a list row (Airbnb stays, requests), red clashes only.
function clashMarkHtml(clashes) {
  const red = clashes.filter((c) => c.level === 'red');
  if (!red.length) return '';
  const why = red.map((c) => `${c.trip.title}: ${span(c)}${c.wide ? ' (draft, widest dates)' : ''}`).join('; ');
  return `<span class="hs-mark" title="Your own home trip uses this room on these nights: ${escapeHtml(why)}">&#9888;</span>`;
}
function clashRowHtml(clashes) {
  const red = clashes.filter((c) => c.level === 'red');
  if (!red.length) return '';
  loadTravel();
  return `<div class="hs-clash red small">Home trip in this room: ${red.map((c) => `${chip(c.trip)} ${escapeHtml(span(c))}${c.wide ? ' <span class="settings-note" style="display:inline;margin:0;">draft, widest dates</span>' : ''}`).join(', ')}</div>`;
}

// ---------- trip card control ----------
function homeStayControlHtml(trip) {
  if (!trip) return '';
  const on = isHomeTrip(trip);
  const own = ownListings();
  if (!own.length && !on) return '';
  const boxes = on ? own.map((l) => `<label class="hs-room"><input type="checkbox" data-hs-room="${escapeHtml(trip.id)}" value="${escapeHtml(l.id)}"${trip.homeStay.listingIds.includes(l.id) ? ' checked' : ''}> ${escapeHtml(l.label || l.prefix || 'Listing')}</label>`).join('') : '';
  const notes = [];
  if (on && trip.homeStay.wide) notes.push('Draft: spans the widest dates this visit could fall on, until the dates are agreed.');
  if (on && trip.homeStay.stale) notes.push('The contact visit this was made for has gone or changed: keep it or delete it.');
  if (on && trip.caWindowId) notes.push(`<span class="inline-goto-link" data-goto-tab="family" data-goto-target="[data-ca-window='${escapeHtml(trip.caWindowId)}']">Open the contact visit</span>`);
  return `<div class="hs-control" data-hs-control="${escapeHtml(trip.id)}">
<label class="hs-toggle"><input type="checkbox" data-hs-toggle="${escapeHtml(trip.id)}"${on ? ' checked' : ''}> &#127968; At home (our own rooms)</label>
${on ? `<span class="hs-rooms">${boxes || '<span class="settings-note" style="display:inline;margin:0;">No listings of your own.</span>'}</span>` : ''}
${notes.length ? `<div class="settings-note" style="margin:2px 0 0;">${notes.join(' ')}</div>` : ''}
</div>`;
}
let controlsBound = false;
function bindHomeStayControls(root, rerender) {
  if (controlsBound) return;
  controlsBound = true;
  document.addEventListener('change', (e) => {
    const tog = e.target.closest && e.target.closest('[data-hs-toggle]');
    const room = e.target.closest && e.target.closest('[data-hs-room]');
    if (!tog && !room) return;
    const trip = (data.trips || []).find((t) => t.id === (tog ? tog.dataset.hsToggle : room.dataset.hsRoom));
    if (!trip) return;
    if (tog) {
      if (tog.checked) trip.homeStay = { ...(trip.homeStay || {}), listingIds: (trip.homeStay && trip.homeStay.listingIds) || defaultHomeListingIds(), wide: false, stale: false };
      else delete trip.homeStay;
    } else {
      const ids = new Set(trip.homeStay.listingIds);
      if (room.checked) ids.add(room.value); else ids.delete(room.value);
      trip.homeStay.listingIds = [...ids];
    }
    queueSave();
    if (rerender) rerender();
    import('./airbnb.js').then((m) => m.renderAirbnb && m.renderAirbnb()).catch(() => {});
  });
}

export { reconcileHomeTrips, isHomeWindow, isHomeTrip, tripClashes, clashBannerHtml, clashMarkHtml, clashRowHtml, homeStayControlHtml, bindHomeStayControls, defaultHomeListingIds, loadTravel };
