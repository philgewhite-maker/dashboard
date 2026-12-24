// Airbnb reservation dates, via each listing's own calendar-export (ICS)
// feed -- not the unofficial zxol/airbnbapi wrapper, which was
// investigated and rejected (dead since 2019, confirmed broken by its own
// users, real account-ban risk for a reverse-engineered token). Airbnb's
// own export is officially supported, needs no login token, and gives
// reservation date ranges -- but never a guest's name, on any plan, for
// any host; that's a genuine Airbnb privacy limit, which is why a
// FEED-sourced reservation's guestName is only ever filled in after the
// fact, by hand or from the booking email. A hand-typed external event
// is the exception -- its title carries the name, and that's read off it.
import { safeHref, bindLogoFallbacks } from '../utils.js';
import { channelChoices, channelName, channelById, applyStayChannel } from '../channels.js';
import { channelBadgeHtml } from '../providers.js';
import { data, queueSave, blankAirbnbListing, blankAirbnbReservation, blankAirbnbKey, blankAirbnbKeyAssignment, KEY_CUSTODIAN_TYPES } from '../state.js';
import { escapeHtml, todayStr, dateStrAdd, uid, MISSING_KEY_LINK_HTML, pickChipHtml, scrollAndFlash } from '../utils.js';
import { owners, ownerNameFor, ownerKeyFor, shareRuleAt, money, CAP_KEEPS_FROM, payoutDateFor } from './letting.js';
import { askPayout } from './toprated.js';
import { gmailLink } from '../googlemail.js';
import { track } from './activity.js';
import { recordMail, registerRetry } from './mailledger.js';
import { parseIcsReservations, parseIcsBlocks, isUnconfirmedStay, isForgettableStay } from '../icsparse.js';

// How long a finished, not-yet-charged stay stays listed so its income can
// still be entered (see syncAirbnbListing's removal step).
const AWAITING_INCOME_DAYS = 30;
import { fetchIcs } from '../files.js';
import { connectionPickerHtml, pickerExtraRowHtml } from '../recordpicker.js';
import { wifiByStay, stayWifiHtml, cleanerPresence } from './wifipresence.js';
import { canAttemptGoogleAction, hasCalendarWrite, isSignedIn, signIn } from '../sync/googleauth.js';
import { listCalendars, createEvent, findEvents, getEvent, patchEventDates } from '../googlecalendar.js';

// Same fixed palette every other coloured chip in the app already uses
// (css/style.css's --X custom properties + .dot.X), plus blue/pink added
// specifically for this feature -- there's no free colour picker anywhere
// else in the app to reuse instead.
const AIRBNB_COLOURS = ['blue', 'pink', 'sage', 'amber', 'slate', 'rose', 'teal', 'plum', 'red'];

// Native HTML5 drag-and-drop does NOT auto-scroll the page as the cursor
// nears the viewport edge -- confirmed as the reported bug: dragging a
// key toward a reservation below the fold on mobile just has the cursor
// stall there with no way to reach it. Ported verbatim from planner.js's
// own autoScrollDuringPlannerDrag/plannerDragActive (which solved the
// identical problem for its day-grid), kept airbnb-local rather than
// shared so the two features' drag states can never interfere with each
// other's unrelated drags.
let keysDragActive = false;
const AIRBNB_SCROLL_EDGE = 90;
const AIRBNB_SCROLL_MAX_SPEED = 24;
function autoScrollDuringKeyDrag(e) {
if (!keysDragActive) return;
const y = e.clientY;
// The sticky tab bar covers the top of the screen (203px on a phone, where
// it wraps to several rows), so the scroll-up strip starts below it --
// measured at 375px wide, where a fixed strip from y=0 sat entirely under it.
const bar = document.querySelector('.tab-bar');
const top = Math.max(0, bar ? bar.getBoundingClientRect().bottom : 0);
if (y < top + AIRBNB_SCROLL_EDGE) {
window.scrollBy(0, -Math.ceil(((top + AIRBNB_SCROLL_EDGE - Math.max(y, top)) / AIRBNB_SCROLL_EDGE) * AIRBNB_SCROLL_MAX_SPEED));
} else if (y > window.innerHeight - AIRBNB_SCROLL_EDGE) {
window.scrollBy(0, Math.ceil(((y - (window.innerHeight - AIRBNB_SCROLL_EDGE)) / AIRBNB_SCROLL_EDGE) * AIRBNB_SCROLL_MAX_SPEED));
}
}

// ---- Sync ---------------------------------------------------------------
//
// The feed parser itself lives in js/icsparse.js, which imports nothing.
// It was moved out of this file so the service worker's background
// refresh (js/bgsync.js) can read the same feeds with no page open -- a
// worker has no `document`, and this file reaches most of the app. One
// parser, used both ways, rather than a copy that drifts the first time a
// real feed shows up something unexpected.

// The feed moved this booking's dates (a guest extended or shortened the
// stay). Keep what they were, and if a payout is already on file mark it for
// checking: it was read from the first confirmation email, and Airbnb's
// "Reservation updated" email has no amounts.
function noteDateChange(r, checkin, checkout) {
if (!Array.isArray(r.revisions)) r.revisions = [];
r.revisions.push({ at: new Date().toISOString(), oldCheckin: r.checkin, oldCheckout: r.checkout, newCheckin: checkin, newCheckout: checkout });
if (r.revisions.length > 20) r.revisions = r.revisions.slice(-20);
if (r.income != null) r.payoutCheck = true;
}

const AIRBNB_RESERVATION_URL = 'https://www.airbnb.co.uk/hosting/reservations/details/';
function reservationPageUrl(r) {
return r && r.confirmationCode ? `${AIRBNB_RESERVATION_URL}${encodeURIComponent(r.confirmationCode)}` : '';
}
// Airbnb's booking code, from the reservation link every host email carries.
// Two forms in the confirmation email: the link, and a "CONFIRMATION CODE"
// heading followed by the code (which survives HTML stripping).
const CONFIRMATION_CODE_RE = /reservations\/details\/([A-Z0-9]{6,14})/;
const CONFIRMATION_CODE_HEADING_RE = /confirmation\s+code\s*[:\s]\s*([A-Z0-9]{6,14})\b/i;
function confirmationCodeFrom(bodyText) {
const text = bodyText || '';
const m = CONFIRMATION_CODE_RE.exec(text) || CONFIRMATION_CODE_HEADING_RE.exec(text);
// A real code always has a digit; a plain word after the heading is not one.
return m && /\d/.test(m[1]) ? m[1].toUpperCase() : '';
}

// Merges one listing's feed into data.airbnbReservations, keyed on the
// feed's OWN event uid (not this record's id) so re-running Sync updates
// in place instead of piling up duplicates every time.
async function syncAirbnbListing(listing) {
const text = await fetchIcs(listing.icsUrl);
const today = todayStr();
// Completed stays aren't tracked at all -- this feature is about what's
// coming up (occupancy stripes, nudges, the Overview list, the Google
// Calendar push), not a booking history, and Airbnb's export can carry
// years of past reservations that would otherwise just sit in the synced
// document forever, growing it for no benefit (same "don't let an
// ever-growing log make every save heavier" reasoning health.php's own
// separate append-only log exists for). Filtered here, before a past
// event is ever turned into a stored record, not just hidden from a
// display list downstream.
const events = parseIcsReservations(text).filter((e) => e.checkout >= today);
// A truncated, non-ICS or empty feed is a failed fetch, not "every booking cancelled": change nothing and say so.
if (!/BEGIN:VCALENDAR/.test(text) || !/END:VCALENDAR/.test(text) || (!events.length && data.airbnbReservations.some((r) => r.listingId === listing.id && (r.source || 'ics') === 'ics' && !r.movedFrom && (r.status || 'booked') === 'booked' && r.checkout >= today))) {
  throw new Error('The calendar feed came back empty or incomplete, so it was ignored and no bookings were changed. It will be checked again on the next sync.');
}
// The feed's "Not available" blocks (a host's manual blocks, e.g. over Christmas) are not stays, but they are not free nights
// either: kept per listing, for the booking projection and the occupancy timeline. Airbnb also puts one at the far edge of
// its booking window, a year out; anything starting beyond 400 days is of no use and left out.
const horizon = dateStrAdd(today, 400);
const blocks = parseIcsBlocks(text).filter((e) => e.checkout >= today && e.checkin <= horizon).map((e) => ({ id: `${listing.id}|${e.checkin}|${e.checkout}`, listingId: listing.id, from: e.checkin, to: e.checkout }));
data.airbnbBlocks = [...(data.airbnbBlocks || []).filter((b) => b.listingId !== listing.id), ...blocks];
// Feed-sourced reservations ONLY. This map's leftovers get deleted at
// the end of the pass as cancelled bookings, and an external or manual
// booking on the same listing has no feed `uid` to match on -- it would
// sit in the map under the key '' and be swept every sync. Latent
// wherever a listing has both a feed and an external prefix (a booking
// from a friend on a real Airbnb listing, which the Settings tooltip
// explicitly invites); certain the moment a booking can be typed in by
// hand.
// Completed stays are past and can't be in the feed again; a cancelled one
// can (a feed hiccup, or the guest rebooked), and then comes back to booked.
// A stay is known by its own calendar id and any others it has appeared under
// (altUids), so a second id for the same booking never adds a second stay.
const feedStays = data.airbnbReservations.filter((r) => r.listingId === listing.id && (r.source || 'ics') === 'ics' && !r.movedFrom && r.status !== 'completed');
const existingByUid = new Map();
feedStays.forEach((r) => { [r.uid, ...(r.altUids || [])].filter(Boolean).forEach((u) => { if (!existingByUid.has(u)) existingByUid.set(u, r); }); });
const seenStays = new Set();
// A booking moved to another listing by hand (see the room picker on a booking) still has its
// event in this listing's feed; recognise it so the feed neither re-adds it here nor sweeps it.
const movedByUid = new Map(
data.airbnbReservations.filter((r) => r.movedFrom && r.movedFrom.listingId === listing.id && r.movedFrom.uid).map((r) => [r.movedFrom.uid, r])
);
let added = 0, updated = 0;
events.forEach(({ uid: evUid, checkin, checkout }) => {
const moved = movedByUid.get(evUid);
if (moved) {
if (moved.checkin !== checkin || moved.checkout !== checkout) { noteDateChange(moved, checkin, checkout); moved.checkin = checkin; moved.checkout = checkout; updated++; }
return;
}
let existing = existingByUid.get(evUid);
if (!existing) {
// A new calendar id for a room and dates already on file is the same
// booking (one room holds one guest a night): note the id on that stay.
const twin = data.airbnbReservations.find((r) => r.listingId === listing.id && r.status !== 'cancelled' && r.checkin === checkin && r.checkout === checkout && !seenStays.has(r.id));
if (twin) {
if (!Array.isArray(twin.altUids)) twin.altUids = [];
if (twin.uid && twin.uid !== evUid && !twin.altUids.includes(evUid)) twin.altUids.push(evUid);
else if (!twin.uid) twin.uid = evUid;
existing = twin;
updated++;
}
}
if (existing) {
if (existing.status === 'cancelled') { existing.status = 'booked'; existing.cancelledOn = ''; updated++; }
if (existing.checkin !== checkin || existing.checkout !== checkout) { noteDateChange(existing, checkin, checkout); existing.checkin = checkin; existing.checkout = checkout; updated++; }
seenStays.add(existing.id);
} else {
// The id comes from the listing and calendar id, so two devices adding the
// same event before they sync write one record, not two (the same rule as the
// background refresh in js/bgsync.js).
const fresh = blankAirbnbReservation({ id: `feed-${listing.id}-${evUid}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 190), listingId: listing.id, uid: evUid, checkin, checkout });
data.airbnbReservations.push(fresh);
seenStays.add(fresh.id);
added++;
}
});
// Whatever booked stay was not matched by any of its calendar ids has
// dropped out of the feed: past its checkout it finished, otherwise it was
// cancelled. The record stays either way (retireStay), so its income,
// refunds and every id pointing at it keep working; past events are filtered
// out above, so nothing completed returns.
let removed = 0;
feedStays.forEach((r) => { if (!seenStays.has(r.id) && retireStay(r, today)) removed++; });
return { added, updated, removed, blocks: blocks.length };
}

// A booked stay that is no longer on its calendar: completed if it has ended,
// cancelled if not. Returns whether anything changed.
function retireStay(r, today) {
if (r.status !== 'booked' && r.status) return false;
// An enquiry hold that lapsed (nothing confirmed it, nothing refers to it) is
// forgotten, not recorded as a cancelled booking.
if (isForgettableStay(r, data, today)) { data.airbnbReservations = data.airbnbReservations.filter((x) => x.id !== r.id); return true; }
if (r.checkout && r.checkout < today) { r.status = 'completed'; return true; }
r.status = 'cancelled';
r.cancelledOn = today;
return true;
}

// Booked, current or upcoming: what the Airbnb panel, planner stripes, nudges,
// cleaning and calendar push mean by "a booking". Completed and cancelled
// stays stay on file for income, refunds and the occupancy chart.
function isLiveStay(r) { return !!r && (r.status || 'booked') === 'booked'; }
function notCancelled(r) { return !!r && r.status !== 'cancelled'; }

async function syncAllAirbnbListings() {
for (const listing of data.airbnbListings) {
// A listing with no feed URL isn't broken -- it's a booking calendar
// that was never on Airbnb (the plumber, the decorator, the cat
// sitter), tracked here purely so its bookings get the same occupancy
// stripes, calendar push and nudges as a real listing. Its bookings
// arrive through externalPrefix instead (syncExternalBookings below),
// or are simply entered by hand. Fetching "" threw, and that error was
// then shown on the Overview panel and in the sync status as if the
// feed were misconfigured.
//
// Any status left over from before the URL was cleared goes too --
// otherwise a stale error keeps being reported for a listing this pass
// deliberately didn't touch.
if (!listing.icsUrl) { delete data.airbnbSyncStatus[listing.id]; continue; }
try {
const result = await syncAirbnbListing(listing);
data.airbnbSyncStatus[listing.id] = { ok: true, syncedAt: new Date().toISOString(), ...result };
} catch (err) {
const message = err.message || String(err);
data.airbnbSyncStatus[listing.id] = { ok: false, syncedAt: new Date().toISOString(), error: message };
// The sync-button status line points here on a failure -- previously
// a broken promise, nothing was ever actually logged per listing, so
// "see console" showed an empty console. Logged per listing (not
// just once for the whole batch) so a mix of one broken feed and two
// working ones doesn't bury which is which.
console.error(`Airbnb sync failed for "${listing.label || listing.prefix || listing.id}":`, err);
}
}
queueSave();
}

// How far ahead a hand-typed external booking is expected to already be
// visible on the shared calendar -- unlike the ICS feed sync above (no
// artificial window needed, just "not checked out yet"), findEvents
// requires a real timeMax.
const EXTERNAL_SCAN_WINDOW_DAYS = 180;

// Airbnb's standard turnaround, and the reason a pushed booking is a timed
// event rather than an all-day one. An all-day event's end date is
// EXCLUSIVE in Google Calendar, so a checkout on the 14th used to finish
// the event at the close of the 13th -- the departure day, the one the
// cleaner actually needs, simply wasn't on the calendar. These also make
// the changeover legible: a checkout at 11am and the next check-in at 3pm
// show the four-hour gap rather than two blocks colliding on one day.
const CHECKIN_TIME = '15:00';
const CHECKOUT_TIME = '11:00';

// A booking typed straight into the shared Google Calendar for a listing
// that never touches Airbnb at all -- recognised by `externalPrefix`
// appearing in the event's title, a deliberately different tag from the
// listing's real `prefix` (see blankAirbnbListing's own comment, state.js)
// so it's never mistaken for a real Airbnb reservation when one of THOSE
// gets pushed. Keyed on the Calendar event's own id, not a feed uid --
// there's no feed behind something that was never on Airbnb -- otherwise
// the same re-sync-updates-in-place / gone-means-removed shape
// syncAirbnbListing already uses above.
// What counts as "the bit before the name" in a hand-typed event title.
// Every dash a keyboard, a phone, or an autocorrect can produce is in
// here: the app's own pushed titles use an em dash, but nobody types one
// by hand, and "Flatx - AC Contractors" with a plain hyphen has to work
// exactly as well as "Flatx — AC Contractors". Colon, middle dot and
// pipe are in for the same reason -- they're what people actually reach
// for -- and the whole run is matched, so "Flatx -- AC" works too.
const SEPARATOR_SOURCE = '[-‐‑‒–—―−:·|~]+';
const LEADING_SEPARATOR_RE = new RegExp(`^\\s*${SEPARATOR_SOURCE}\\s*`);

// The name a hand-typed external booking carries after its prefix --
// "Flatx - AC Contractors" is the contractor, and it was being thrown
// away: the reservation came through with the right dates and no name at
// all, which on a trades calendar is most of the information.
//
// Returns '' when there's nothing after the prefix, which is a legitimate
// state (a bare "Flatx" block), not a failure.
function externalNameFromSummary(summary, prefix) {
let rest = String(summary || '');
const at = prefix ? rest.indexOf(prefix) : -1;
if (at >= 0) rest = rest.slice(at + prefix.length);
return rest.replace(LEADING_SEPARATOR_RE, '').trim();
}

// Google Calendar stores an all-day event's end.date as EXCLUSIVE: a
// block covering the 28th alone comes back as 28 -> 29. A reservation's
// `checkout` here is the last day it OCCUPIES -- airbnbSegmentsForDay
// paints checkin..checkout inclusive, and the push writes an 11am
// checkout ON that day -- so reading end.date straight through added a
// day at both ends of the feature: a hand-typed all-day 28th showed as
// "28 Sept -> 29 Sept · 1 night" and painted two days of occupancy on
// the planner.
//
// A TIMED event needs no adjustment: its end is a real moment on the
// real last day, which is also why the push itself writes times rather
// than an all-day block (see CHECKIN_TIME/CHECKOUT_TIME above).
function eventDayRange(e) {
const checkin = e.start?.date || (e.start?.dateTime || '').slice(0, 10);
if (!e.end?.date) return { checkin, checkout: (e.end?.dateTime || '').slice(0, 10) };
const inclusiveEnd = dateStrAdd(e.end.date, -1);
// A zero-length all-day event (end.date === start.date) shouldn't be
// able to produce a checkout BEFORE its checkin -- Google shouldn't
// emit one, but a booking that reads as negative would be worse than
// one read as same-day.
return { checkin, checkout: inclusiveEnd < checkin ? checkin : inclusiveEnd };
}

async function syncExternalBookingsForListing(listing, calendarId) {
if (!listing.externalPrefix) return { added: 0, updated: 0, removed: 0 };
const today = todayStr();
const items = await findEvents(calendarId, {
timeMin: `${today}T00:00:00Z`,
timeMax: `${dateStrAdd(today, EXTERNAL_SCAN_WINDOW_DAYS)}T00:00:00Z`,
q: listing.externalPrefix,
});
// q is a broad free-text match across summary/description/etc (see
// findEvents' own comment) -- re-check the prefix is actually IN THE
// TITLE, same discipline pushReservation's own adoption step already
// applies before trusting a search hit.
const matching = items.filter((e) => (e.summary || '').includes(listing.externalPrefix));
// Includes a booking moved to another listing by hand (it keeps the calendar event it came from),
// so the scan updates its dates instead of adding a second copy here.
const existingByEventId = new Map(
data.airbnbReservations
.filter((r) => r.status !== 'completed')
.filter((r) => (r.listingId === listing.id && r.source === 'external' && !r.movedFrom) || (r.movedFrom && r.movedFrom.listingId === listing.id && r.movedFrom.googleEventId))
.map((r) => [r.movedFrom && r.movedFrom.googleEventId ? r.movedFrom.googleEventId : r.googleEventId, r])
);
let added = 0, updated = 0;
matching.forEach((e) => {
const { checkin, checkout } = eventDayRange(e);
if (!checkin || !checkout) return;
const name = externalNameFromSummary(e.summary, listing.externalPrefix);
const existing = existingByEventId.get(e.id);
if (existing) {
let changed = false;
if (existing.status === 'cancelled') { existing.status = 'booked'; existing.cancelledOn = ''; changed = true; }
if (existing.checkin !== checkin || existing.checkout !== checkout) { existing.checkin = checkin; existing.checkout = checkout; changed = true; }
// Filled only when blank, never overwritten -- the same rule
// syncGuestNamesFromEmail already follows, and for the same reason:
// a name typed into the dashboard is the more considered of the two
// and shouldn't lose to whatever the calendar event happens to be
// called this week.
if (name && !existing.guestName) { existing.guestName = name; changed = true; }
if (changed) updated++;
existingByEventId.delete(e.id);
} else {
data.airbnbReservations.push(blankAirbnbReservation({
listingId: listing.id, checkin, checkout, source: 'external',
guestName: name, googleEventId: e.id, googleCalendarId: calendarId,
}));
added++;
}
});
// Whatever's left is a booking that's been deleted/renamed off the
// calendar since the last scan -- same "gone means gone" reasoning
// syncAirbnbListing's own cancelled-booking cleanup already follows.
let removed = 0;
existingByEventId.forEach((r) => {
if (r.movedFrom) return; // moved by hand: it is now this dashboard's own record, not the calendar's
// Off the calendar now: finished, or cancelled -- kept on file either way.
// The scan only looks from today forward, so a stay that ended is simply
// out of the window, not deleted.
if (retireStay(r, today)) removed++;
});
return { added, updated, removed };
}

// One pass over every listing that's opted in (externalPrefix set) --
// silently a no-op if the shared calendar itself isn't configured yet,
// same guard syncCleanerEvents already applies for the same reason.
async function syncExternalBookings() {
const calendarId = data.prefs.airbnbCalendarId;
if (!calendarId) return;
for (const listing of data.airbnbListings) {
if (!listing.externalPrefix) continue;
try { await syncExternalBookingsForListing(listing, calendarId); }
catch (err) { console.error(`External-booking scan failed for "${listing.label || listing.prefix || listing.id}":`, err); }
}
queueSave();
}

// ---- Planner occupancy stripes ------------------------------------------

// One segment per occupied LISTING, not per room -- a same-day changeover
// between two listings sharing a room colour genuinely shows two segments
// of that colour on the turnover date, one for whoever's checking out and
// one for whoever's checking in. That's why checkout is treated as
// INCLUSIVE here, unlike the exclusive-checkout convention used
// everywhere else (the ICS parser, the Google Calendar push) -- this is
// "what's happening with this room today" (checkout, mid-stay, check-in),
// not strictly "who slept here last night", confirmed against the exact
// "3 stripes on a changeover day" example this was built from: without an
// inclusive checkout, a departing guest's stripe vanishes a day too
// early and a same-day changeover only ever shows the arriving side.
// Deliberately no text on the segment itself, only in its title tooltip
// -- the Planner grid doesn't need the prefix, only the Google Calendar
// push does (see pushReservation below).
function airbnbSegmentsForDay(dateStr) {
return data.airbnbReservations
.filter((r) => notCancelled(r) && r.checkin <= dateStr && dateStr <= r.checkout)
.map((r) => {
const listing = data.airbnbListings.find((l) => l.id === r.listingId);
if (!listing) return null;
return { colour: listing.colour, title: `${listing.label || listing.prefix}${r.guestName ? ' — ' + r.guestName : ''}` };
})
.filter(Boolean);
}

// ---- Settings: listing config --------------------------------------------

// A scheduled future change to the plain Share % above -- [{id,
// fromDate, pct, capAmount}], resolved by letting.js's shareRuleAt()
// as "the latest rule whose date has arrived". A rule whose fromDate
// is already past is shown read-only (no × to remove it) -- it's part
// of real history by then (a report may already reference it), not
// something to quietly edit away. capAmount is optional: "the smaller
// of X% or £Y" when set, just the percentage when blank.
function rateHistoryHtml(l) {
const rules = (l.shareRules || []).slice().sort((a, b) => String(a.fromDate).localeCompare(String(b.fromDate)));
const todayStr = new Date().toISOString().slice(0, 10);
const rows = rules.map((r) => {
const isPast = r.fromDate <= todayStr;
const capText = r.capAmount != null && r.capAmount !== '' ? `, cap £${escapeHtml(String(r.capAmount))}` : '';
return `<div class="settings-note" style="margin:2px 0 0;white-space:nowrap;">${escapeHtml(r.fromDate)}: ${escapeHtml(String(r.pct))}%${capText}${isPast ? '' : ` <span class="del-x" data-del-rate-rule="${escapeHtml(l.id)}:${escapeHtml(r.id)}" title="Remove this scheduled change">&times;</span>`}</div>`;
}).join('');
return `${rows}
<details style="margin-top:3px;">
<summary class="settings-note" style="margin:0;cursor:pointer;">+ schedule a change</summary>
<div style="margin-top:3px;display:flex;gap:3px;flex-wrap:wrap;">
<input type="date" data-rate-rule-date="${escapeHtml(l.id)}" style="width:125px;" title="The date this rule takes over -- the plain Share % (or an earlier scheduled rule) applies right up until this date.">
<input type="number" min="0" max="100" step="1" data-rate-rule-pct="${escapeHtml(l.id)}" placeholder="%" style="width:64px;">
<input type="number" min="0" step="1" data-rate-rule-cap="${escapeHtml(l.id)}" placeholder="Cap £ (optional)" style="width:116px;">
<button type="button" class="todo-add-btn" data-rate-rule-add="${escapeHtml(l.id)}">Add</button>
</div>
</details>`;
}

function renderAirbnbListings() {
const el = document.getElementById('airbnb-listings');
if (!el) return;
if (data.airbnbListings.length === 0) {
el.innerHTML = '<div class="settings-note" style="margin:0;">No listings yet — add one below.</div>';
return;
}
el.innerHTML = `<table class="limits-table">
<thead><tr><th>Label</th><th title="An Airbnb listing's iCal export. Leave it blank for a booking calendar that was never on Airbnb — a plumber, a decorator, a cat sitter — and give it an External prefix instead, so its bookings come from events you type into the shared Google Calendar. Sync skips a listing with no URL rather than reporting it as a broken feed." style="cursor:help; text-decoration:underline dotted;">Calendar export URL</th><th title="Identifies the physical ROOM, not the listing — give two listings for the same room the same prefix. Once you rename any manually-entered Google Calendar events for a room to include its prefix, &quot;Push to Google Calendar&quot; recognises and adopts them instead of duplicating." style="cursor:help; text-decoration:underline dotted;">Prefix</th><th title="A SECOND, different tag for a booking from outside Airbnb entirely (a friend, another platform) — type it into that Calendar event's title (e.g. &quot;ES-Lg - Jane Doe&quot;) and Sync pulls it in as a reservation on this listing, taking whatever follows the prefix as the name. Any dash, colon or pipe works as the separator. Deliberately not the same as Prefix — never mistaken for a real Airbnb booking when one of those gets pushed. Leave blank to skip this for a listing." style="cursor:help; text-decoration:underline dotted;">External prefix</th><th title="Identifies the physical ROOM, not the listing — give two listings for the same room the same colour." style="cursor:help; text-decoration:underline dotted;">Colour</th><th title="Whose listing this is. Their share of what each stay earns becomes a debt on the day the guests leave — see Letting income on the Finances tab." style="cursor:help; text-decoration:underline dotted;">Owner</th><th title="What they owe you of this listing's takings." style="cursor:help; text-decoration:underline dotted;">Share %</th><th title="Off for a space that isn't actually a guest-facing let -- a catch-all &quot;Flat&quot; used to log contractor/maintenance visits rather than a real room. Turning it off hides the Check-in/out clean chips for this listing's bookings and stops the checkout-clean nudge, since neither makes sense for a space nobody's actually staying in." style="cursor:help; text-decoration:underline dotted;">Needs cleaning</th><th></th></tr></thead>
<tbody>${data.airbnbListings.map((l) => `<tr>
<td><input type="text" autocomplete="off" data-airbnb-listing-field="label" data-airbnb-listing-id="${l.id}" value="${escapeHtml(l.label)}" placeholder="e.g. Entire studio"></td>
<td><input type="text" autocomplete="off" data-airbnb-listing-field="icsUrl" data-airbnb-listing-id="${l.id}" value="${escapeHtml(l.icsUrl)}" placeholder="https://www.airbnb..../calendar/ical/....ics — or blank if not on Airbnb"></td>
<td><input type="text" autocomplete="off" data-airbnb-listing-field="prefix" data-airbnb-listing-id="${l.id}" value="${escapeHtml(l.prefix)}" placeholder="e.g. ES-L" style="width:70px;"></td>
<td><input type="text" autocomplete="off" data-airbnb-listing-field="externalPrefix" data-airbnb-listing-id="${l.id}" value="${escapeHtml(l.externalPrefix)}" placeholder="e.g. ES-Lg" style="width:70px;"></td>
<td><select data-airbnb-listing-field="colour" data-airbnb-listing-id="${l.id}">
${AIRBNB_COLOURS.map((c) => `<option value="${c}"${c === l.colour ? ' selected' : ''}>${c.charAt(0).toUpperCase()}${c.slice(1)}</option>`).join('')}
</select></td>
<td style="min-width:160px;">${connectionPickerHtml(`airbnb-owner-${l.id}`, 'Nobody', pickerExtraRowHtml('', 'Nobody'), { value: l.ownerConnectionId || '', inputAttrs: `data-airbnb-listing-field="ownerConnectionId" data-airbnb-listing-id="${escapeHtml(l.id)}"`, className: 'block' })}
<input type="text" autocomplete="off" data-airbnb-listing-field="ownerLabel" data-airbnb-listing-id="${l.id}" value="${escapeHtml(l.ownerLabel || '')}" placeholder="or a name" style="width:100px;margin-top:3px;" title="Use this when the owner isn't a connection — a child, say. The dropdown wins if both are set."></td>
<td>
<input type="number" min="0" max="100" step="1" data-airbnb-listing-field="sharePct" data-airbnb-listing-id="${l.id}" value="${escapeHtml(String(l.sharePct ?? 50))}" style="width:60px;" title="The CURRENT rate, used until a scheduled rule below takes over. See Property → Letting income's own split logic for how a scheduled rule overrides this once its date arrives.">
${rateHistoryHtml(l)}
</td>
<td style="text-align:center;"><input type="checkbox" data-airbnb-listing-field="needsCleaning" data-airbnb-listing-id="${l.id}"${l.needsCleaning ? ' checked' : ''}></td>
<td><span class="del-x" style="opacity:1;" data-del-airbnb-listing="${l.id}">&times;</span></td>
</tr>`).join('')}</tbody>
</table>`;

el.querySelectorAll('[data-airbnb-listing-field]').forEach((input) => {
input.addEventListener('change', () => {
const listing = data.airbnbListings.find((l) => l.id === input.dataset.airbnbListingId);
if (!listing) return;
listing[input.dataset.airbnbListingField] = input.type === 'checkbox' ? input.checked : input.value.trim();
queueSave();
if (input.dataset.airbnbListingField === 'needsCleaning') renderAirbnb();
});
});
el.querySelectorAll('[data-del-airbnb-listing]').forEach((x) => {
x.addEventListener('click', () => {
const id = x.dataset.delAirbnbListing;
const delL = data.airbnbListings.find((l) => l.id === id);
const delN = data.airbnbReservations.filter((r) => r.listingId === id).length;
// Income and requests are kept as history, but no longer know which listing they were for.
const orphans = [['income row', data.lettingLedger], ['earnings row', data.airbnbEarnings], ['booking request', data.bookingRequests]]
.map(([name, rows]) => [name, (rows || []).filter((r) => r.listingId === id).length]).filter(([, n]) => n).map(([name, n]) => `${n} ${name}${n === 1 ? '' : 's'}`);
if (!confirm(`Delete listing "${(delL && delL.label) || "Untitled"}"? Its ${delN} reservation${delN === 1 ? "" : "s"} and sync status are removed with it.${orphans.length ? ` These stay, but lose their listing: ${orphans.join(', ')}.` : ''} This can't be undone.`)) return;
data.airbnbListings = data.airbnbListings.filter((l) => l.id !== id);
data.airbnbReservations = data.airbnbReservations.filter((r) => r.listingId !== id);
delete data.airbnbSyncStatus[id];
renderAirbnbListings();
renderAirbnb();
queueSave();
});
});
el.querySelectorAll('[data-rate-rule-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const listing = data.airbnbListings.find((l) => l.id === btn.dataset.rateRuleAdd);
if (!listing) return;
const dateInput = el.querySelector(`[data-rate-rule-date="${CSS.escape(btn.dataset.rateRuleAdd)}"]`);
const pctInput = el.querySelector(`[data-rate-rule-pct="${CSS.escape(btn.dataset.rateRuleAdd)}"]`);
const capInput = el.querySelector(`[data-rate-rule-cap="${CSS.escape(btn.dataset.rateRuleAdd)}"]`);
const fromDate = dateInput?.value || '';
const pct = Number(pctInput?.value);
const cap = capInput?.value ? Number(capInput.value) : null;
if (!fromDate || !Number.isFinite(pct)) return;
if (!Array.isArray(listing.shareRules)) listing.shareRules = [];
listing.shareRules.push({ id: uid(), fromDate, pct, capAmount: Number.isFinite(cap) ? cap : null });
queueSave();
renderAirbnbListings();
});
});
el.querySelectorAll('[data-del-rate-rule]').forEach((x) => {
x.addEventListener('click', () => {
const [listingId, ruleId] = x.dataset.delRateRule.split(':');
const listing = data.airbnbListings.find((l) => l.id === listingId);
if (!listing) return;
listing.shareRules = (listing.shareRules || []).filter((r) => r.id !== ruleId);
queueSave();
renderAirbnbListings();
});
});
}

function initAirbnbListingsForm() {
const addBtn = document.getElementById('add-airbnb-listing-btn');
if (!addBtn) return;
renderAirbnbListings();
addBtn.addEventListener('click', () => {
data.airbnbListings.push(blankAirbnbListing());
renderAirbnbListings();
queueSave();
});
}

// ---- Settings: keyring config -----------------------------------------------
//
// A keyring's static facts (label, contents, which listings it opens) are
// configured here, same split as Airbnb listings themselves -- current
// CUSTODY (who has it, who it's for) is edited on the Airbnb panel itself
// (renderAirbnbKeys, above), not here.
function renderKeysSettings() {
const el = document.getElementById('keys-settings');
if (!el) return;
if (data.airbnbKeys.length === 0) {
el.innerHTML = '<div class="settings-note" style="margin:0;">No keyrings yet — add one below.</div>';
return;
}
el.innerHTML = `<table class="limits-table">
<thead><tr><th>Label</th><th>Contents</th><th>Opens</th><th></th></tr></thead>
<tbody>${data.airbnbKeys.map((k) => `<tr>
<td><input type="text" autocomplete="off" data-key-settings-field="label" data-key-settings-id="${k.id}" value="${escapeHtml(k.label)}" placeholder="e.g. Keyring 4"></td>
<td><input type="text" autocomplete="off" data-key-settings-field="contents" data-key-settings-id="${k.id}" value="${escapeHtml(k.contents)}" placeholder="e.g. Building fob, apartment door"></td>
<td>${data.airbnbListings.length
? data.airbnbListings.map((l) => `<label style="display:inline-flex;align-items:center;gap:3px;margin-right:8px;white-space:nowrap;">
<input type="checkbox" data-key-settings-listing="${k.id}" data-listing-id="${l.id}"${k.listingIds.includes(l.id) ? ' checked' : ''}>${escapeHtml(l.label || l.prefix || 'Listing')}
</label>`).join('')
: '<span class="settings-note" style="margin:0;">Add a listing first</span>'}
</td>
<td><span class="del-x" style="opacity:1;" data-del-key-settings="${k.id}">&times;</span></td>
</tr>`).join('')}</tbody>
</table>`;

el.querySelectorAll('[data-key-settings-field]').forEach((input) => {
input.addEventListener('change', () => {
const key = data.airbnbKeys.find((k) => k.id === input.dataset.keySettingsId);
if (!key) return;
key[input.dataset.keySettingsField] = input.value.trim();
queueSave();
});
});
el.querySelectorAll('[data-key-settings-listing]').forEach((cb) => {
cb.addEventListener('change', () => {
const key = data.airbnbKeys.find((k) => k.id === cb.dataset.keySettingsListing);
if (!key) return;
const listingId = cb.dataset.listingId;
if (cb.checked) { if (!key.listingIds.includes(listingId)) key.listingIds.push(listingId); }
else { key.listingIds = key.listingIds.filter((id) => id !== listingId); }
queueSave();
});
});
el.querySelectorAll('[data-del-key-settings]').forEach((x) => {
x.addEventListener('click', () => {
const delK = data.airbnbKeys.find((k) => k.id === x.dataset.delKeySettings);
if (!confirm(`Delete key "${(delK && delK.label) || "Untitled"}"? This can't be undone.`)) return;
data.airbnbKeys = data.airbnbKeys.filter((k) => k.id !== x.dataset.delKeySettings);
renderKeysSettings();
queueSave();
});
});
}

function initKeysSettingsForm() {
const addBtn = document.getElementById('add-key-settings-btn');
if (!addBtn) return;
renderKeysSettings();
addBtn.addEventListener('click', () => {
data.airbnbKeys.push(blankAirbnbKey());
renderKeysSettings();
queueSave();
});
}

// ---- Overview panel -------------------------------------------------------

// Confirmed live: dropping the year made a genuine year-out date ("2
// Sept 2027") look identical to today's date ("2 Sept 2026") -- read as
// a bogus same-day "reservation" until the raw feed was checked. Only
// shown when it's not the current year, so the common case (a booking a
// few weeks or months out) stays as terse as before.
function formatAirbnbDate(iso) {
const d = new Date(`${iso}T00:00:00`);
if (isNaN(d)) return iso;
const opts = { day: 'numeric', month: 'short' };
if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
return d.toLocaleDateString('en-GB', opts);
}

// A stay's dates for its row badge, with the year at most once: "21–27 Apr 2027", "30 Jun → 7 Jul 2027",
// "30 Dec → 2 Jan 2027". Writing the year on both ends ("21 Apr 2027 → 27 Apr 2027") made the badge so wide
// that it squeezed the guest-name box beside it to nothing (confirmed live: three named stays looked blank).
function formatAirbnbRange(checkin, checkout) {
const a = new Date(`${checkin}T00:00:00`); const b = new Date(`${checkout}T00:00:00`);
if (isNaN(a) || isNaN(b)) return `${formatAirbnbDate(checkin)} → ${formatAirbnbDate(checkout)}`;
const thisYear = new Date().getFullYear();
const mon = (d) => d.toLocaleDateString('en-GB', { month: 'short' });
if (a.getFullYear() !== b.getFullYear()) return `${formatAirbnbDate(checkin)} → ${b.getDate()} ${mon(b)} ${b.getFullYear()}`;
const yr = b.getFullYear() !== thisYear ? ` ${b.getFullYear()}` : '';
if (a.getMonth() === b.getMonth()) return `${a.getDate()}–${b.getDate()} ${mon(b)}${yr}`;
return `${a.getDate()} ${mon(a)} → ${b.getDate()} ${mon(b)}${yr}`;
}

// ---- Cleaner events (read-only Google Calendar search) -------------------

// Independent of nudges.js's own AIRBNB_CLEAN_LEAD_DAYS (a "remind me to
// book a clean" lead time) -- this is "how far from the stay date is a
// cleaner event still plausibly for THIS turnover," a different question.
const CLEANER_MATCH_WINDOW_DAYS = 4;
// How long a clean added from here is trusted without the calendar scan finding it.
const CLEANER_KEEP_UNSEEN_MS = 3 * 86400000;

function parseCleanerEventName(summary) {
const m = new RegExp(`^cleaner\\s*${SEPARATOR_SOURCE}\\s*(.+)$`, 'i').exec(String(summary || '').trim());
return m ? m[1].trim() : null;
}

// Cleaner events are typed straight into Google Calendar by hand (see
// nudges.js's buildAirbnbNudges comment) on the SAME calendar "Push to..."
// targets (data.prefs.airbnbCalendarId) -- confirmed with the user, no
// separate per-listing calendar exists for this. Read-only: calendar.
// readonly is a base sign-in scope (sync/googleauth.js), always present,
// so no hasCalendarWrite() gate is needed here, only canAttemptGoogleAction()
// (checked implicitly -- findEvents/googleFetch already surface a clear
// error if signed out, same as every other read in this file). `q` is a
// cheap server-side prefilter (same pattern pushReservation's own search
// already uses); the regex above is the real confirmation.
async function syncCleanerEvents() {
const calendarId = data.prefs.airbnbCalendarId;
const upcoming = data.airbnbReservations.filter((r) => isLiveStay(r) && r.checkout >= todayStr());
if (!calendarId || !upcoming.length) { data.airbnbCleanerEvents = []; return; }
const earliest = upcoming.reduce((min, r) => (r.checkin < min ? r.checkin : min), upcoming[0].checkin);
const latest = upcoming.reduce((max, r) => (r.checkout > max ? r.checkout : max), upcoming[0].checkout);
try {
const items = await findEvents(calendarId, {
timeMin: `${dateStrAdd(earliest, -CLEANER_MATCH_WINDOW_DAYS)}T00:00:00Z`,
timeMax: `${dateStrAdd(latest, CLEANER_MATCH_WINDOW_DAYS)}T00:00:00Z`,
q: 'Cleaner',
});
// A re-scan only knows date + name, so the stay edge a clean was added
// for is carried over from the previous list by that pair; without this
// the pin is lost on the next Sync and the clean is date-matched again.
// Read AFTER the await: a clean added while this scan was in flight is in
// the list by now and must survive it.
const previous = data.airbnbCleanerEvents || [];
const byId = new Map(previous.filter((e) => e.id && e.reservationId && e.edge).map((e) => [e.id, e]));
const pins = new Map();
previous.filter((e) => e.reservationId && e.edge).forEach((e) => {
const k = `${e.date}|${String(e.name).trim().toLowerCase()}`;
pins.set(k, [...(pins.get(k) || []), { reservationId: e.reservationId, edge: e.edge }]);
});
const scanned = items
.map((e) => ({ id: e.id, date: e.start?.date || (e.start?.dateTime || '').slice(0, 10), name: parseCleanerEventName(e.summary) }))
.filter((e) => e.date && e.name)
.map((e) => {
const pinned = byId.get(e.id);
if (pinned) return { ...e, reservationId: pinned.reservationId, edge: pinned.edge };
const list = pins.get(`${e.date}|${e.name.trim().toLowerCase()}`);
return list && list.length ? { ...e, ...list.shift() } : e;
});
// Google's text search (`q`) can take a while to index a just-created
// event, so a clean added here in the last few days that the scan didn't
// return is kept rather than bounced back to TBC.
const seen = new Set(scanned.map((e) => e.id));
const seenKey = new Set(scanned.map((e) => `${e.date}|${e.name.trim().toLowerCase()}`));
const recent = previous.filter((e) => e.addedAt && Date.now() - e.addedAt < CLEANER_KEEP_UNSEEN_MS
&& !seen.has(e.id) && !seenKey.has(`${e.date}|${String(e.name).trim().toLowerCase()}`));
data.airbnbCleanerEvents = [...scanned, ...recent];
// A name typed into Google Calendar by hand joins the pool too.
data.airbnbCleanerEvents.forEach((e) => rememberCleaner(e.name));
data.airbnbCleanerSyncStatus = { ok: true, syncedAt: new Date().toISOString() };
} catch (err) {
data.airbnbCleanerSyncStatus = { ok: false, syncedAt: new Date().toISOString(), error: err.message || String(err) };
console.error('Cleaner-event scan failed:', err);
}
// Self-contained save, same as syncAllAirbnbListings -- this runs AFTER
// that function's own queueSave(), so without this call the freshly
// scanned cleaner events would sit unsaved until some later, unrelated
// change happened to trigger one.
queueSave();
}

// `gapStart`/`gapEnd` is the span between a candidate cleaner event and
// the reservation edge it would apply to. ANY other same-listing stay
// that overlaps that span at all disqualifies the candidate -- not just
// one that sits entirely inside it (a guest who checked in before a
// would-be check-out clean is already a real scheduling problem even if
// their own stay runs past the clean's window). Standard half-open
// interval overlap test, consistent with checkout already being treated
// as exclusive everywhere else in this file -- a same-day turnover
// (checkout == next checkin) correctly does NOT count as overlap.
function otherStayOverlaps(sameListing, gapStart, gapEnd) {
return sameListing.some((o) => o.checkin < gapEnd && o.checkout > gapStart);
}

function daysBetween(a, b) {
return Math.round(Math.abs(new Date(`${a}T00:00:00`) - new Date(`${b}T00:00:00`)) / 86400000);
}

// Which cleaner event serves which reservation edge. Two rules keep a clean
// from spilling onto turnovers it can't cover:
//  1. An event added through this app is pinned to the exact stay edge it
//     was added for (reservationId + edge) and serves nothing else.
//  2. An event typed straight into Google Calendar has no stay on it, so it
//     is matched by date -- but to its NEAREST edge only, never to every
//     edge inside the window. A clean on the double room's checkout day is
//     claimed by that checkout (0 days away) and is no longer also offered to
//     an ensuite checkout the day before (1 day away). Edges tied at the
//     same distance on a same-day clean all claim it (one visit, several
//     rooms); a tie further out is ambiguous and is left unassigned.
// Scoped to the same listingId for the "no other stay in between" test, not
// other listings that might share a physical room -- a known limitation.
// A room stays clean until the next guest arrives: a clean on or after a check-out also serves the next check-in on the same
// listing, and a clean before a check-in also serves the previous check-out, when no other stay falls in between and it is
// within the match window (so a check-out clean on the 10th marks a check-in on the 13th done too). This was lost when
// calendar cleans were limited to their nearest edge; that limit stays for edges on OTHER listings (a clean on one room's
// check-out day is not offered to a neighbouring room's), but the other edge of the SAME gap is the same visit. A same-day
// turnover is the zero-days case of this. An edge already claimed by its own clean is left alone.
function extendAcrossGaps(claims, stays) {
const live = data.airbnbReservations.filter(notCancelled);
const eligible = new Set(stays.map((r) => r.id));
[...claims.entries()].forEach(([key, e]) => {
const at = key.lastIndexOf(':');
const r = live.find((x) => x.id === key.slice(0, at));
if (!r) return;
const edge = key.slice(at + 1);
const onListing = live.filter((o) => o.listingId === r.listingId);
let other = null;
if (edge === 'checkout') {
other = onListing.filter((o) => o.id !== r.id && o.checkin >= e.date && o.checkin <= dateStrAdd(e.date, CLEANER_MATCH_WINDOW_DAYS)).sort((a, b) => (a.checkin < b.checkin ? -1 : 1))[0];
if (other && otherStayOverlaps(onListing.filter((o) => o.id !== other.id), e.date, other.checkin)) other = null;
} else {
other = onListing.filter((o) => o.id !== r.id && o.checkout <= e.date && o.checkout >= dateStrAdd(e.date, -CLEANER_MATCH_WINDOW_DAYS)).sort((a, b) => (a.checkout < b.checkout ? 1 : -1))[0];
if (other && otherStayOverlaps(onListing.filter((o) => o.id !== other.id), other.checkout, e.date)) other = null;
}
if (!other || !eligible.has(other.id)) return;
const k2 = `${other.id}:${edge === 'checkout' ? 'checkin' : 'checkout'}`;
if (!claims.has(k2)) claims.set(k2, e);
});
}

function cleanerClaims() {
const events = data.airbnbCleanerEvents || [];
const claims = new Map();
// Edges the user un-assigned with the x on a matched chip ("resId:edge").
const blocked = new Set(data.airbnbCleanerBlocks || []);
events.forEach((e) => {
if (e.reservationId && e.edge && !claims.has(`${e.reservationId}:${e.edge}`)) claims.set(`${e.reservationId}:${e.edge}`, e);
});
const cleaned = data.airbnbListings.filter((l) => l.needsCleaning).map((l) => l.id);
const stays = data.airbnbReservations.filter((r) => notCancelled(r) && cleaned.includes(r.listingId));
extendAcrossGaps(claims, stays);
events.filter((e) => !(e.reservationId && e.edge)).forEach((e) => {
const cands = [];
stays.forEach((r) => {
const sameListing = data.airbnbReservations.filter((o) => notCancelled(o) && o.listingId === r.listingId && o.id !== r.id);
if (e.date >= dateStrAdd(r.checkin, -CLEANER_MATCH_WINDOW_DAYS) && e.date <= r.checkin
&& !otherStayOverlaps(sameListing, e.date, r.checkin)) cands.push({ key: `${r.id}:checkin`, dist: daysBetween(e.date, r.checkin) });
if (e.date >= r.checkout && e.date <= dateStrAdd(r.checkout, CLEANER_MATCH_WINDOW_DAYS)
&& !otherStayOverlaps(sameListing, r.checkout, e.date)) cands.push({ key: `${r.id}:checkout`, dist: daysBetween(e.date, r.checkout) });
});
const free = cands.filter((c) => !claims.has(c.key));
if (!free.length) return;
const nearest = Math.min(...free.map((c) => c.dist));
const tied = free.filter((c) => c.dist === nearest);
if (nearest > 0 && tied.length > 1) return;
// An edge the user un-assigned still counts when working out which edge
// is nearest -- otherwise un-assigning the right one would just hand the
// clean to the next-nearest turnover, the very spill this exists to stop.
tied.filter((c) => !blocked.has(c.key)).forEach((c) => claims.set(c.key, e));
});
extendAcrossGaps(claims, stays);
blocked.forEach((k) => claims.delete(k));
return claims;
}

function findCleanerMatch(reservation, edge) {
return cleanerClaims().get(`${reservation.id}:${edge}`) || null;
}

// Which "TBC" chips currently show their inline name/date capture form,
// keyed "${reservationId}:${edge}" -- session-only, same idiom as every
// other "is this expanded" Set in the app (e.g. planner.js's
// plannerAddOpenKeys).
const openCleanerForms = new Set();

// Same-day turnover: another live stay in the same listing leaves on this
// stay's check-in day (checkin edge) or arrives on its checkout day
// (checkout edge), so the clean has to happen between 11:00 and 15:00.
function isSameDayTurnover(reservation, edge) {
const day = edge === 'checkin' ? reservation.checkin : reservation.checkout;
return data.airbnbReservations.some((o) => o.id !== reservation.id && o.listingId === reservation.listingId && notCancelled(o)
&& (edge === 'checkin' ? o.checkout === day : o.checkin === day));
}
// Weekday or weekend, because a weekday clean usually means paying
// someone and a weekend one can be done yourself. Plus the same-day "!".
function cleanDayTagHtml(reservation, edge, date) {
const d = new Date(`${date}T00:00:00`);
if (isNaN(d)) return '';
const dow = d.getDay();
const weekend = dow === 0 || dow === 6;
const name = d.toLocaleDateString('en-GB', { weekday: 'short' });
const same = isSameDayTurnover(reservation, edge);
return `<span class="clean-day ${weekend ? 'wkend' : 'wkday'}" title="${weekend ? 'Weekend clean: one you could do yourself' : 'Weekday clean: probably needs a cleaner'}">${name}</span>${same ? '<span class="clean-sameday" title="Same-day turnover: the next guest arrives the day this one leaves, so the clean must fit between check-out and check-in">!</span>' : ''}`;
}

function cleanerChipHtml(reservation, edge) {
const match = findCleanerMatch(reservation, edge);
const label = `${edge === 'checkin' ? '&rarr;&#129529;' : '&#129529;&rarr;'}${cleanDayTagHtml(reservation, edge, match ? match.date : (edge === 'checkin' ? reservation.checkin : reservation.checkout))}`;
const edgeName = edge === 'checkin' ? 'Check-in clean' : 'Check-out clean';
const here = match ? cleanerPresence(match.name) : '';
if (match) return `<span class="cal-badge cleaner-chip${here === 'live' ? ' wifi-live' : here === 'today' ? ' wifi-seen' : ''}" title="${edgeName}${here === 'live' ? `: ${escapeHtml(match.name)} is on the Wi-Fi now` : here === 'today' ? `: ${escapeHtml(match.name)} was on the Wi-Fi today` : ''}">${label} ${formatAirbnbDate(match.date)} &middot; ${escapeHtml(match.name)} <span class="tag-x" data-airbnb-cleaner-unassign="${reservation.id}:${edge}" title="Un-assign this clean from this stay. The calendar event stays where it is; it just stops counting for this ${edge === 'checkin' ? 'check-in' : 'check-out'}.">&times;</span></span>`;
const key = `${reservation.id}:${edge}`;
if (!openCleanerForms.has(key)) {
return `<span class="cal-badge cleaner-chip cleaner-chip-tbc" data-airbnb-cleaner-toggle="${key}" data-airbnb-cleaner-drop="${key}" title="${edgeName}: drop a cleaner here, or click to add who's doing this clean and when">${label} TBC</span><span class="sync-status" data-airbnb-cleaner-status="${key}"></span>`;
}
// Prefilled to the stay's own boundary -- the common case -- but still
// editable, since the actual clean can land a day either side of it.
const prefillDate = edge === 'checkin' ? reservation.checkin : reservation.checkout;
return `<span class="cal-badge cleaner-chip-form" title="${edgeName}">
${label}
<input type="text" autocomplete="off" list="airbnb-cleaner-names" class="tag-add-input" placeholder="Who" data-airbnb-cleaner-name="${key}" style="max-width:90px;">
<input type="date" class="tag-add-input" data-airbnb-cleaner-date="${key}" value="${escapeHtml(prefillDate)}" style="max-width:130px;">
<button class="sync-btn sm inline" type="button" data-airbnb-cleaner-add="${key}">Add</button>
<span class="tag-x" data-airbnb-cleaner-cancel="${key}" title="Cancel">&times;</span>
<span class="sync-status" data-airbnb-cleaner-status="${key}"></span>
</span>`;
}

// Mirrors pushReservation's exact gating (signed in -> write scope ->
// push calendar configured), then writes the SAME "Cleaner - <Name>"
// title format syncCleanerEvents' own parseCleanerEventName already
// expects to read back -- so a cleaner added here is found by a later
// full Sync exactly as if it had been typed into Google Calendar by
// hand, and also updated locally right away so the chip flips to
// matched on the very next render without waiting for one.
async function addCleanerEvent(reservation, edge, name, date, statusEl) {
const trimmedName = String(name || '').trim();
if (!trimmedName) { statusEl.textContent = 'Name first.'; return; }
if (!date) { statusEl.textContent = 'Pick a date.'; return; }
if (!(await canAttemptGoogleAction())) { statusEl.textContent = 'Sign in to Google at the top of Overview first.'; return; }
if (!hasCalendarWrite()) { statusEl.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in.'; return; }
const calendarId = data.prefs.airbnbCalendarId;
if (!calendarId) { statusEl.textContent = 'Pick which calendar to push to, next to Sync, first.'; return; }
statusEl.textContent = 'Adding…';
try {
const created = await createEvent(calendarId, { title: `Cleaner - ${trimmedName}`, date });
// The event id makes each entry a record the sync can merge by id, so a scan
// written on another device can't wipe this assignment out.
data.airbnbCleanerEvents = [...(data.airbnbCleanerEvents || []), { id: (created && created.id) || `${date}|${trimmedName.toLowerCase()}`, date, name: trimmedName, reservationId: reservation.id, edge, addedAt: Date.now() }];
rememberCleaner(trimmedName);
// Assigning again lifts an earlier un-assign of this same stay edge.
data.airbnbCleanerBlocks = (data.airbnbCleanerBlocks || []).filter((k) => k !== `${reservation.id}:${edge}`);
openCleanerForms.delete(`${reservation.id}:${edge}`);
queueSave();
renderAirbnb();
} catch (err) {
statusEl.textContent = `Couldn't add: ${err.message || err}`;
}
}

// Which stays have their "more" row open (listing, booked date, channel, notes): session-only.
const openStayMore = new Set();
// stay id -> {item, live}: stays with devices seen on the guest Wi-Fi (js/features/wifipresence.js), rebuilt each render.
let wifiStays = new Map();
// js/features/homestays.js once loaded (renderAirbnb loads it): flags a stay in a room your own home trip uses.
let homeStays = null;
let homeStaysLoading = false;
// "Double - Name" -> "Double · N": the dot's colour already says whose it is; the full name is in the tooltip and the more row.
function shortListingLabel(label) {
const [room, ...rest] = String(label).split(/\s+[-–]\s+/);
const who = rest.join(' ').trim();
return who ? `${room} · ${who[0].toUpperCase()}` : room;
}
const AIRBNB_LOGO = '<svg class="airbnb-logo" viewBox="0 0 24 24" width="15" height="15" role="img" aria-label="Airbnb"><title>Airbnb</title><path fill="currentColor" d="M12.001 18.275c-1.353-1.697-2.148-3.184-2.413-4.457-.263-1.027-.16-1.848.291-2.465.477-.71 1.188-1.056 2.121-1.056s1.643.345 2.12 1.063c.446.61.558 1.432.286 2.465-.291 1.298-1.085 2.785-2.412 4.458zm9.601 1.14c-.185 1.246-1.034 2.28-2.2 2.783-2.253.98-4.483-.583-6.392-2.704 3.157-3.951 3.74-7.028 2.385-9.018-.795-1.14-1.933-1.695-3.394-1.695-2.944 0-4.563 2.49-3.927 5.382.37 1.565 1.352 3.343 2.917 5.332-.98 1.085-1.91 1.856-2.732 2.333-.636.344-1.245.558-1.828.609-2.679.399-4.778-2.2-3.825-4.88.132-.345.395-.98.845-1.961l.025-.053c1.464-3.178 3.242-6.79 5.285-10.795l.053-.132.58-1.116c.45-.822.635-1.19 1.351-1.643.346-.21.77-.315 1.246-.315.954 0 1.698.558 2.016 1.007.158.239.345.557.582.953l.558 1.089.08.159c2.041 4.004 3.821 7.608 5.279 10.794l.026.025.533 1.22.318.764c.243.613.294 1.222.213 1.858zm1.22-2.39c-.186-.583-.505-1.271-.9-2.094v-.03c-1.889-4.006-3.642-7.608-5.307-10.844l-.111-.163C15.317 1.461 14.468 0 12.001 0c-2.44 0-3.476 1.695-4.535 3.898l-.081.16c-1.669 3.236-3.421 6.843-5.308 10.849v.053l-.559 1.22c-.21.504-.317.768-.345.847C-.172 20.74 2.611 24 5.98 24c.027 0 .132 0 .265-.027h.372c1.75-.213 3.554-1.325 5.384-3.317 1.829 1.989 3.635 3.104 5.382 3.317h.372c.133.027.239.027.265.027 3.37.003 6.152-3.261 4.802-6.975z"/></svg>';

// Arrival/departure times and early/late requests, only when set.
function stayTimesHtml(r) {
const bits = [];
if (r.arrivalTime) bits.push(`<span class="stay-time" title="Arriving at ${escapeHtml(r.arrivalTime)}">&rarr;${escapeHtml(r.arrivalTime)}</span>`);
if (r.earlyRequested) bits.push('<span class="stay-time req" title="Asked for an early check-in">Early</span>');
if (r.departureTime) bits.push(`<span class="stay-time" title="Leaving at ${escapeHtml(r.departureTime)}">${escapeHtml(r.departureTime)}&rarr;</span>`);
if (r.lateRequested) bits.push('<span class="stay-time req" title="Asked for a late check-out">Late</span>');
return bits.join('');
}

function reservationRowHtml(r) {
const listing = data.airbnbListings.find((l) => l.id === r.listingId);
if (!listing) return '';
const pend = pendingRequestFor(r);
// "0 nights" is right arithmetic and a useless label: a listing that
// isn't on Airbnb at all (a plumber, a cat sitter -- see the Calendar
// export URL note in the Settings table) is routinely booked for a
// single day, and reading that as zero of anything makes a real booking
// look like a data error.
const nights = Math.round((new Date(`${r.checkout}T00:00:00`) - new Date(`${r.checkin}T00:00:00`)) / 86400000);
const lengthLabel = nights <= 0 ? 'same day' : `${nights} night${nights === 1 ? '' : 's'}`;
const label = listing.label || listing.prefix || 'Listing';
const more = openStayMore.has(r.id);
const wifi = wifiStays.get(r.id);
const isLong = r.letType === 'long' && (r.paymentIds || []).length > 0;
const clashes = homeStays && r.checkout >= todayStr() ? homeStays.tripClashes(r) : [];
const pushed = r.source === 'external'
? '<span class="stay-cal-ok" title="Found on the shared calendar by its external prefix: nothing to push, it is already there.">&#128197;&#10003;</span>'
: r.googleEventId
? '<span class="stay-cal-ok" title="Pushed to Google Calendar">&#128197;&#10003;</span>'
: `<button class="sync-btn inline" type="button" data-airbnb-push="${r.id}" title="Push to Google Calendar">Push</button>`;
return `<div class="cal-row stay-row" data-airbnb-row="${r.id}">
<div class="cal-head">
<span class="cal-name" title="${escapeHtml(label)}"><span class="dot ${escapeHtml(listing.colour)}"></span>${escapeHtml(shortListingLabel(label))}</span>
<input type="text" autocomplete="off" class="tag-add-input stay-guest${wifi ? (wifi.live ? ' wifi-live' : ' wifi-seen') : ''}"${wifi ? ` title="${wifi.live ? 'On the guest Wi-Fi now' : 'Devices seen on the guest Wi-Fi'}: open the stay's details for times"` : ''} placeholder="${escapeHtml(pend && pend.guestName ? `${pend.guestName} (pending)` : 'Guest name')}" data-airbnb-res-field="guestName" data-airbnb-res-id="${r.id}" value="${escapeHtml(r.guestName)}">
<span class="cal-badge ${escapeHtml(listing.colour)}" title="${escapeHtml(lengthLabel)}">${escapeHtml(formatAirbnbRange(r.checkin, r.checkout))} &middot; ${nights <= 0 ? 'day' : `${nights}n`}</span>${stayTimesHtml(r)}${homeStays ? homeStays.clashMarkHtml(clashes) : ''}
</div>
<div class="cal-turn-row">
${isLong ? `<span class="settings-note" style="margin:0;" title="One let paid by a schedule of income entries in Letting income. The entries are unchanged; this stay only says the nights are one let.">Long let &middot; ${r.paymentIds.length} payments</span>` : `<input type="number" step="0.01" min="0" class="tag-add-input" placeholder="${escapeHtml(pend && pend.payout != null ? `£${Math.round(pend.payout)} if accepted` : 'Income £')}" data-airbnb-res-field="income" data-airbnb-res-id="${r.id}" value="${r.income ?? ''}" style="max-width:86px;" title="What this stay earned. The owner's share becomes a debt on the checkout date — see Letting income on Finances.">`}
${r.platform !== 'other' ? (reservationPageUrl(r) ? `<a href="${escapeHtml(safeHref(reservationPageUrl(r)))}" target="_blank" rel="noopener noreferrer" title="Open this reservation on Airbnb">${AIRBNB_LOGO}</a>` : AIRBNB_LOGO) : `<span class="settings-note" style="margin:0;display:inline-flex;align-items:center;gap:4px;" title="Not booked through Airbnb">${channelBadgeHtml(channelById(data.prefs.lettingChannels, r.channel) || { name: channelName(data.prefs.lettingChannels, r.channel) })}${escapeHtml(channelName(data.prefs.lettingChannels, r.channel))}</span>`}
${pushed}
${data.prefs.airbnbCalendarId && listing.needsCleaning && !isLong ? `<div class="cal-clean-group">${cleanerChipHtml(r, 'checkin')}${cleanerChipHtml(r, 'checkout')}</div>` : ''}${reservationKeysHtml(r)}
<button type="button" class="stay-more-btn" data-airbnb-more="${r.id}" aria-expanded="${more}" title="Listing, notes, the booking date, the payout day, and the channel${r.notes ? `. Notes: ${escapeHtml(r.notes)}` : ''}">${r.notes ? '&#9998; ' : ''}<span class="stay-more-caret">&#9662;</span></button>
</div>
<div class="sync-status" data-airbnb-push-status="${r.id}">${pushNoteHtml(r)}</div>
<div class="stay-more"${more ? '' : ' hidden'}>
${data.airbnbListings.length > 1 ? `<label>Listing <select data-airbnb-res-move="${r.id}" title="Which listing this stay belongs to. Change it when someone else rented the room out this time, e.g. you took the booking yourself, so the income and occupancy go to the right listing and owner.">${data.airbnbListings.map((l) => `<option value="${escapeHtml(l.id)}"${l.id === r.listingId ? ' selected' : ''}>${escapeHtml(l.label || l.prefix || 'Listing')}</option>`).join('')}</select></label>` : ''}
<label>Guests <input type="number" min="1" max="30" step="1" class="tag-add-input" data-airbnb-res-field="guests" data-airbnb-res-id="${r.id}" value="${r.guests != null ? escapeHtml(String(r.guests)) : ''}" style="max-width:64px;" title="Paying guests on this stay (adults and children; infants don't count). Read from the confirmation email by Sync; correct it here if it is wrong. Airbnb's extra-guest fee is part of the payout and depends on this."></label>
<label>Arrives <input type="time" class="tag-add-input" data-airbnb-res-field="arrivalTime" data-airbnb-res-id="${r.id}" value="${escapeHtml(r.arrivalTime || '')}" style="max-width:96px;" title="Expected arrival time, if the guest said. Check-in is from ${CHECKIN_TIME}."></label>
<label><input type="checkbox" data-airbnb-res-field="earlyRequested" data-airbnb-res-id="${r.id}"${r.earlyRequested ? ' checked' : ''}> Early check-in asked</label>
<label>Leaves <input type="time" class="tag-add-input" data-airbnb-res-field="departureTime" data-airbnb-res-id="${r.id}" value="${escapeHtml(r.departureTime || '')}" style="max-width:96px;" title="Expected departure time, if the guest said. Check-out is by ${CHECKOUT_TIME}."></label>
<label><input type="checkbox" data-airbnb-res-field="lateRequested" data-airbnb-res-id="${r.id}"${r.lateRequested ? ' checked' : ''}> Late check-out asked</label>
<label>Booked <input type="date" class="tag-add-input" data-airbnb-res-field="confirmedOn" data-airbnb-res-id="${r.id}" value="${escapeHtml(r.confirmedOn || '')}" style="max-width:130px;" title="The day this booking was made (the confirmation email's date). Lead times in the booking model and the Nights booked chart are worked out from it. Sync fills it in when the confirmation email is in your inbox."></label>
${r.checkin ? `<span class="stay-paidout" title="Airbnb pays the owner out the day after check-in, so a capped owner's monthly limit counts this stay in that month.">Paid out ${escapeHtml(payoutDateFor(r))}</span>` : ''}
<label>Channel ${channelBadgeHtml(channelById(data.prefs.lettingChannels, r.channel) || { name: r.channel || '?' })} <select data-airbnb-stay-channel="${r.id}" title="Where this stay came from (channels are edited in Settings). The Letting income chart on Property draws Airbnb solid and every other channel striped. A channel that is a long let by default also sets the let type to long.">${channelChoices(data.prefs.lettingChannels, r.channel).map((c) => `<option value="${escapeHtml(c.id)}"${c.id === r.channel ? ' selected' : ''}>${escapeHtml(c.name)}${c.active ? '' : ' (inactive)'}</option>`).join('')}</select></label>
<label>Let <select data-airbnb-stay-lettype="${r.id}"${isLong ? ' disabled' : ''} title="${isLong ? 'Fixed while payments are linked. ' : ''}A long let takes the room off the market for the whole run and is not a short-let request. To fold a run of income entries into one long let, use Merge into one long let in Settings."><option value="short"${r.letType !== 'long' ? ' selected' : ''}>Short let</option><option value="long"${r.letType === 'long' ? ' selected' : ''}>Long let</option></select></label>
<input type="text" autocomplete="off" class="tag-add-input stay-notes" placeholder="Notes" data-airbnb-res-field="notes" data-airbnb-res-id="${r.id}" value="${escapeHtml(r.notes)}">
${assignSelectsHtml(r, isLong)}
${wifi ? stayWifiHtml(wifi.item, (x) => stayChipHtml(x)) : ''}
${homeStays ? homeStays.clashRowHtml(clashes) : ''}
${r.source === 'manual' ? `<span class="del-x" style="opacity:1;" data-airbnb-res-del="${r.id}" title="Delete this booking — nothing else records it, so it won't come back on the next Sync">&times;</span>` : ''}
</div>
${calendarDriftHtml(r)}
${unconfirmedHtml(r)}
${payoutCheckHtml(r)}
</div>`;
}

// O2: stays that "Push all unpushed" would push -- upcoming, not found on the calendar, not already linked.
function unpushedStays() {
return data.airbnbReservations.filter((r) => notCancelled(r) && r.source !== 'external' && !r.googleEventId && r.checkout >= todayStr() && data.airbnbListings.some((l) => l.id === r.listingId));
}
function updatePushAllButton() {
const btn = document.getElementById('airbnb-push-all-btn');
if (!btn) return;
const n = unpushedStays().length;
btn.hidden = !n || !data.prefs.airbnbCalendarId;
btn.textContent = n ? `Push all unpushed (${n})` : 'Push all unpushed';
}
// Explicit click only (never automatic): runs the ordinary per-stay push for each one in turn, so every
// stay still gets the same adopt-an-exact-match-or-create logic. Stops at the first failure.
async function pushAllUnpushed() {
const btn = document.getElementById('airbnb-push-all-btn');
const status = document.getElementById('airbnb-sync-status');
const list = unpushedStays();
if (!list.length) { if (status) status.textContent = 'Nothing to push.'; return; }
if (btn) btn.disabled = true;
let pushed = 0;
try {
for (const r of list) {
if (status) status.textContent = `Pushing ${pushed + 1} of ${list.length}…`;
const statusEl = document.querySelector(`[data-airbnb-push-status="${r.id}"]`) || document.createElement('div');
await pushReservation(r, statusEl);
const live = data.airbnbReservations.find((x) => x.id === r.id);
if (!live || !live.googleEventId) {
if (status) status.innerHTML = `Pushed ${pushed} of ${list.length}, then stopped: ${stayChipHtml(r)} didn't push — the reason is on its row.`;
return;
}
pushed++;
}
if (status) status.textContent = `Pushed ${pushed} stay${pushed === 1 ? '' : 's'} to Google Calendar.`;
} finally {
if (btn) btn.disabled = false;
updatePushAllButton();
}
}

// O5: tap alternative to dragging a cleaner chip / keyring onto a stay. Two <select>s of KNOWN values
// only (cleaners from the pool, keyrings from Settings) -- no free text. Drag still works unchanged.
function assignSelectsHtml(r, isLong) {
const parts = [];
const names = cleanerNames();
const edges = ['checkin', 'checkout'].filter((e) => !findCleanerMatch(r, e));
const listing = data.airbnbListings.find((l) => l.id === r.listingId);
if (data.prefs.airbnbCalendarId && listing && listing.needsCleaning && !isLong && names.length && edges.length) {
parts.push(`<select class="stay-assign" data-airbnb-assign-cleaner="${r.id}" title="Book a known cleaner for a TBC clean without dragging (same calendar event as dropping the chip)"><option value="">Assign cleaner&hellip;</option>${edges.map((e) => `<optgroup label="${e === 'checkin' ? 'Check-in clean' : 'Check-out clean'}">${names.map((n) => `<option value="${e}|${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')}</optgroup>`).join('')}</select>`);
}
const free = (data.airbnbKeys || []).filter((k) => !data.airbnbKeyAssignments.some((a) => a.keyId === k.id && a.reservationId === r.id));
if (free.length) {
parts.push(`<select class="stay-assign" data-airbnb-assign-key="${r.id}" title="Earmark a keyring for this stay without dragging"><option value="">Add key&hellip;</option>${free.map((k) => `<option value="${escapeHtml(k.id)}">${escapeHtml(k.label || 'Keyring')}</option>`).join('')}</select>`);
}
return parts.join('');
}

// O3: a pushed stay whose dates no longer match its Google Calendar event. Read-only first:
// verifyPushedEvents (run by Sync) records what the event actually says, per reservation, in
// memory only (nothing is stored). The flagged row shows both date ranges, and the calendar is
// only written when the "Update calendar event" button is pressed -- never automatically.
const calendarDrift = new Map(); // reservationId -> { eventId, calendarId, checkin, checkout, allDay }
function calendarDriftHtml(r) {
const d = r.googleEventId && calendarDrift.get(r.id);
if (!d || d.eventId !== r.googleEventId) return '';
if (d.checkin === r.checkin && d.checkout === r.checkout) return '';
return `<div class="cal-event-row"><span class="settings-note" style="margin:0;"><b>Calendar event has different dates.</b> The stay is ${formatAirbnbDate(r.checkin)} &rarr; ${formatAirbnbDate(r.checkout)}, the Google Calendar event is ${formatAirbnbDate(d.checkin)} &rarr; ${formatAirbnbDate(d.checkout)}.</span> <button class="sync-btn sm inline" type="button" data-airbnb-redate="${r.id}" title="Changes only the start and end of the existing calendar event to match this stay. Nothing else on the event is touched.">Update calendar event</button></div>`;
}
async function redateCalendarEvent(reservation, statusEl) {
const out = pushStatusFor(reservation.id, statusEl);
const d = calendarDrift.get(reservation.id);
if (!d || !reservation.googleEventId) return;
if (!isSignedIn()) {
out.textContent = 'Signing in to Google…';
try { await signIn(); } catch (err) { out.textContent = `Couldn't sign in to Google: ${err.message || err}`; return; }
}
if (!(await canAttemptGoogleAction())) { out.textContent = 'Sign in to Google at the top of Overview first.'; return; }
if (!hasCalendarWrite()) { out.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in.'; return; }
out.textContent = 'Updating the calendar event…';
try {
const sameDay = reservation.checkin === reservation.checkout;
// Same shape the event already has: an all-day event stays all-day (its end is exclusive, eventDayRange
// reads it back inclusive), a pushed timed one keeps the check-in and check-out times.
const opts = d.allDay
? { date: reservation.checkin, endDate: dateStrAdd(reservation.checkout, 1) }
: sameDay ? { date: reservation.checkin } : { date: reservation.checkin, endDate: reservation.checkout, startTime: CHECKIN_TIME, endTime: CHECKOUT_TIME };
await patchEventDates(d.calendarId || reservation.googleCalendarId, reservation.googleEventId, opts);
calendarDrift.delete(reservation.id);
pushNotes.set(reservation.id, { t: 'Calendar event updated to match this stay.' });
renderAirbnb();
const again = document.querySelector(`[data-airbnb-push-status="${reservation.id}"]`);
if (again) again.textContent = 'Calendar event updated to match this stay.';
} catch (err) {
out.textContent = `Couldn't update the calendar event: ${err.message || err}`;
}
}

// A stay shown away from its own row (a booking request's outcome, the bookings either side
// of a gap in the booking evaluator): listing dot, guest and dates; click opens the stay.
// Upcoming stays and those still awaiting income are rows on this panel; an earlier or
// cancelled one is shown by its entry in Letting income instead.
function stayIsOnPanel(r) {
return notCancelled(r) && (r.checkout >= todayStr() || (!r.accruedAt && r.checkout > r.checkin && r.checkout >= dateStrAdd(todayStr(), -AWAITING_INCOME_DAYS)));
}
function stayChipHtml(r, extraHtml = '') {
const listing = data.airbnbListings.find((l) => l.id === r.listingId) || {};
const label = `${r.guestName || 'Guest'} · ${formatAirbnbDate(r.checkin)} → ${formatAirbnbDate(r.checkout)}${r.status === 'cancelled' ? ' (cancelled)' : ''}`;
return `<span class="stay-chip" data-open-stay="${escapeHtml(r.id)}" title="${escapeHtml(`${listing.label || 'Listing'}: open this stay`)}"><span class="dot ${escapeHtml(listing.colour || 'slate')}"></span>${escapeHtml(label)}</span>${extraHtml}`;
}
function openStay(id) {
const r = data.airbnbReservations.find((x) => x.id === id);
if (!r) return;
import('../tabs.js').then(({ switchTab }) => {
if (stayIsOnPanel(r)) {
switchTab('property');
requestAnimationFrame(() => scrollAndFlash(`[data-airbnb-row="${CSS.escape(id)}"]`));
return;
}
// A finished long let has no reservationId on its payments (they don't point back), so it opens its first one.
const entry = (data.lettingLedger || []).find((e) => e.reservationId === id)
|| (r.letType === 'long' && (r.paymentIds || []).length ? (data.lettingLedger || []).find((e) => e.id === r.paymentIds[0]) : null);
if (!entry) { switchTab('property'); requestAnimationFrame(() => scrollAndFlash('#airbnb-panel')); return; } // cancelled and unpaid: no row of its own
switchTab('property');
requestAnimationFrame(() => scrollAndFlash(`[data-letting-date="${CSS.escape(entry.id)}"]`));
});
}
let stayChipsBound = false;
function bindStayChips() {
if (stayChipsBound) return;
stayChipsBound = true;
document.addEventListener('click', (e) => {
const chip = e.target.closest('[data-open-stay]');
if (chip) openStay(chip.dataset.openStay);
});
}

// A feed event with no confirmation email, name or income yet. Airbnb's
// calendar shows "Reserved" for an enquiry it is holding dates for as well as
// for a booking, so this may be nothing: it clears itself when the
// confirmation email arrives, and is forgotten if the dates drop off the feed.
// The request or enquiry email behind a calendar hold, while nothing has been decided: it is where the guest's name and the
// potential payout are known before you accept. Shown, never written into the stay: only a confirmed booking carries a name
// and income (an income on a stay is charged to the owner at checkout, so a request that is declined must not leave one).
function pendingRequestFor(r) {
if (!isUnconfirmedStay(r)) return null;
const mine = (data.bookingRequests || []).filter((q) => (!q.decision || q.decision === 'preapproved') && q.checkin === r.checkin && q.checkout === r.checkout && (!q.listingId || q.listingId === r.listingId));
mine.sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
return mine[0] || null;
}

function unconfirmedHtml(r) {
if (!isUnconfirmedStay(r)) return '';
const q = pendingRequestFor(r);
if (q) {
const who = [q.guestName || 'A guest', q.guestReviews != null ? `${q.guestReviews} review${q.guestReviews === 1 ? '' : 's'}` : '', q.identityVerified ? '' : 'not verified', q.guests ? `${q.guests} guest${q.guests === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
const money = q.payout != null ? `potential payout £${Math.round(askPayout(q).value)}` : (q.nightlyRate != null ? `£${Math.round(q.nightlyRate)} a night` : '');
return `<div class="cal-event-row"><span class="settings-note" style="margin:0;"><b>${q.decision === 'preapproved' ? 'Pre-approved' : 'Pending'} ${q.kind === 'enquiry' ? 'enquiry' : 'request'}</b> from <span class="inline-goto-link" data-goto-tab="property" data-goto-target="[data-bkreq='${escapeHtml(q.id)}']" title="Open it in Requests and enquiries">${escapeHtml(who)}</span>${money ? `, ${escapeHtml(money)}` : ''}. Not a booking yet: the name and income are filled in from the confirmation email once ${q.kind === 'enquiry' ? 'the guest books' : 'you accept it on Airbnb'}.</span> <button class="sync-btn sm inline" type="button" data-airbnb-eval="${escapeHtml(r.id)}" title="Weigh accepting this against keeping the dates open">Evaluate</button></div>`;
}
return `<div class="cal-event-row"><span class="settings-note" style="margin:0;"><b>Unconfirmed.</b> On your Airbnb calendar, but no confirmation email, name or income yet. Airbnb also marks dates "Reserved" while it holds them for an enquiry, so this may not be a booking.</span> <button class="sync-btn sm inline" type="button" data-airbnb-eval="${escapeHtml(r.id)}" title="Weigh accepting this against keeping the dates open">Evaluate</button></div>`;
}

// Shown on a stay whose dates the feed changed after a payout was recorded.
// The new amount is not in Airbnb's change email and is never estimated here:
// the link goes to the reservation page (when the booking code is known) and
// typing the new income, or "Checked", clears it.
function payoutCheckHtml(r) {
if (!r.payoutCheck) return '';
const last = (r.revisions || [])[(r.revisions || []).length - 1];
const change = last ? `${formatAirbnbDate(last.oldCheckin)} &rarr; ${formatAirbnbDate(last.oldCheckout)} became ${formatAirbnbDate(last.newCheckin)} &rarr; ${formatAirbnbDate(last.newCheckout)}. ` : '';
const url = reservationPageUrl(r);
const page = url ? `<a href="${escapeHtml(safeHref(url))}" target="_blank" rel="noopener noreferrer">Airbnb reservation page &#8599;</a>` : 'no booking code on file yet, so open the booking in Airbnb';
const charged = r.accruedAt ? ' It has already been charged in Letting income; that entry updates when you change the income.' : '';
return `<div class="cal-event-row"><span class="settings-note" style="margin:0;"><b>Payout to check.</b> ${change}The payout was recorded before the dates changed and Airbnb's change email has no amounts: ${page}, then type the new income above.${charged}</span> <button class="sync-btn sm inline" type="button" data-airbnb-payout-checked="${r.id}" title="The payout shown is still right">Checked</button></div>`;
}

// A failed listing contributes zero reservations, which used to fail
// completely silently on this panel -- the only place its error ever
// showed was the sync button's OWN status line, gone the moment you
// navigate away or reload. Same "Sync error: ..." convention
// calendars.js's own renderCalendars() already uses for exactly this.
function airbnbSyncErrorsHtml() {
const failed = data.airbnbListings.filter((l) => {
const s = data.airbnbSyncStatus[l.id];
return s && !s.ok;
});
if (!failed.length) return '';
return failed.map((l) => `<div class="cal-row"><div class="cal-event-row"><span class="cal-event empty-state">${escapeHtml(l.label || l.prefix || 'Listing')}: sync error — ${escapeHtml(data.airbnbSyncStatus[l.id].error)}</span></div></div>`).join('');
}

// ---- Manual bookings ------------------------------------------------------

// A third source alongside 'ics' and 'external': typed straight in here,
// backed by no calendar event at all. It exists because the other two
// both route through something external -- an Airbnb feed, or an event
// you have to go and create in Google Calendar first -- and "the plumber
// is coming on the 25th" shouldn't need either. It can still be pushed
// to Calendar afterwards like any feed booking, which is why it gets no
// special casing in reservationRowHtml: no googleEventId means the Push
// button shows, and that's exactly right.
//
// The ICS sync deliberately ignores this source (see syncAirbnbListing's
// own filter) so a manual booking on a feed-backed listing survives.
function renderAirbnbAddBooking() {
const select = document.getElementById('airbnb-add-listing');
if (!select) return;
const previous = select.value;
select.innerHTML = data.airbnbListings.length
? data.airbnbListings.map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.label || l.prefix || 'Listing')}</option>`).join('')
: '<option value="">No listings yet</option>';
if (previous && data.airbnbListings.some((l) => l.id === previous)) select.value = previous;
}

function initAirbnbAddBooking() {
const btn = document.getElementById('airbnb-add-btn');
if (!btn) return;
renderAirbnbAddBooking();
btn.addEventListener('click', () => {
const select = document.getElementById('airbnb-add-listing');
const nameInput = document.getElementById('airbnb-add-name');
const fromInput = document.getElementById('airbnb-add-from');
const toInput = document.getElementById('airbnb-add-to');
const status = document.getElementById('airbnb-add-status');
const listingId = select.value;
const checkin = fromInput.value;
if (!listingId) { status.innerHTML = 'Add a listing in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#airbnb-listings">Settings</span> first.'; return; }
if (!checkin) { status.textContent = 'Pick a start date.'; return; }
// A blank "to" means a single day, not a missing field -- the common
// case on a trades calendar, and making it optional is the difference
// between two taps and four.
let checkout = toInput.value || checkin;
if (checkout < checkin) { status.textContent = "The last day is before the first — check the dates."; return; }
data.airbnbReservations.push(blankAirbnbReservation({
listingId, checkin, checkout, source: 'manual', guestName: nameInput.value.trim(),
}));
nameInput.value = '';
fromInput.value = '';
toInput.value = '';
status.textContent = 'Added.';
queueSave();
renderAirbnb();
// The planner's occupancy stripes read straight from these
// reservations, so they're stale the moment one is added -- same
// dynamic import the sync path already uses to avoid an import cycle.
import('./planner.js').then(({ renderPlanner }) => renderPlanner()).catch(() => {});
});
}

function renderAirbnb() {
renderAirbnbAddBooking();
renderAirbnbCleaners();
const el = document.getElementById('airbnb-list');
const countEl = document.getElementById('airbnb-count');
if (!el) return;
const upcoming = data.airbnbReservations
.filter(notCancelled)
.filter((r) => r.checkout >= todayStr() || (!r.accruedAt && r.checkout > r.checkin && r.checkout >= dateStrAdd(todayStr(), -AWAITING_INCOME_DAYS)))
.sort((a, b) => (a.checkin < b.checkin ? -1 : a.checkin > b.checkin ? 1 : 0));
if (countEl) countEl.textContent = upcoming.length ? String(upcoming.length) : '';
const errorsHtml = airbnbSyncErrorsHtml();
if (!homeStays && !homeStaysLoading) { homeStaysLoading = true; import('./homestays.js').then((m) => m.loadTravel().then(() => { homeStays = m; renderAirbnb(); })).catch((err) => console.error('Home trips failed to load:', err)); }
try { wifiStays = wifiByStay(data.airbnbReservations); } catch (err) { wifiStays = new Map(); console.error('Wi-Fi match failed:', err); }
el.innerHTML = errorsHtml + refundsPendingHtml() + (upcoming.length
? upcoming.map(reservationRowHtml).join('')
: (errorsHtml ? '' : '<div class="empty">Nothing upcoming — add a listing in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#airbnb-listings">Settings</span> and Sync.</div>'));

bindRefundsPending(el);
updatePushAllButton();
bindLogoFallbacks(el);
import('./bookingrequests.js').then((m) => m.renderBookingRequests()).catch((err) => console.error('Booking requests render failed:', err));
el.querySelectorAll('[data-airbnb-eval]').forEach((btn) => {
btn.addEventListener('click', () => import('./bookingevaluator.js').then((m) => m.openEvaluator({ reservationId: btn.dataset.airbnbEval })));
});
el.querySelectorAll('[data-airbnb-more]').forEach((btn) => {
btn.addEventListener('click', () => {
const id = btn.dataset.airbnbMore;
const open = !openStayMore.has(id);
if (open) openStayMore.add(id); else openStayMore.delete(id);
btn.setAttribute('aria-expanded', String(open));
const box = btn.closest('[data-airbnb-row]').querySelector('.stay-more');
if (box) box.hidden = !open;
});
});
el.querySelectorAll('[data-airbnb-res-field]').forEach((input) => {
input.addEventListener('change', () => {
const r = data.airbnbReservations.find((x) => x.id === input.dataset.airbnbResId);
if (!r) return;
const field = input.dataset.airbnbResField;
// Income is money, not text: stored as a number so the ledger can add
// it up, and a cleared box means "not known" rather than zero.
r[field] = field === 'income'
? (input.value.trim() === '' ? null : Number(input.value))
: field === 'guests'
? (input.value.trim() === '' || !(Number(input.value) >= 1) ? null : Math.round(Number(input.value)))
: input.type === 'checkbox' ? input.checked
: input.value;
if (['arrivalTime', 'departureTime', 'earlyRequested', 'lateRequested'].includes(field)) { queueSave(); renderAirbnb(); return; }
// A hand-corrected count no longer matches the email's adults/children breakdown.
if (field === 'guests' && r.guestDetail && r.guests !== (r.guestDetail.adults || 0) + (r.guestDetail.children || 0)) r.guestDetail = null;
// Typing the new payout is the answer to a "check the payout" flag.
if (field === 'income' && r.payoutCheck) { r.payoutCheck = false; renderAirbnb(); }
queueSave();
// Entering it on a stay that has already ended should charge it now
// rather than at the next app open -- that gap is exactly when you'd
// go to Finances to check the figure.
if (field === 'income' || field === 'paidOn') {
// An already-charged stay's ledger row follows the new figure (reconcileAccrual).
import('./letting.js').then((m) => { m.reconcileAccrual(r); m.accrueLettings(); m.renderLetting(); });
}
});
});
el.querySelectorAll('[data-airbnb-stay-channel]').forEach((select) => {
select.addEventListener('change', () => {
const r = data.airbnbReservations.find((x) => x.id === select.dataset.airbnbStayChannel);
if (!r) return;
applyStayChannel(r, data.prefs.lettingChannels, select.value);
queueSave();
renderAirbnb();
import('./letting.js').then((m) => m.renderLetting()).catch(() => {});
});
});
el.querySelectorAll('[data-airbnb-stay-lettype]').forEach((select) => {
select.addEventListener('change', () => {
const r = data.airbnbReservations.find((x) => x.id === select.dataset.airbnbStayLettype);
if (!r) return;
r.letType = select.value === 'long' ? 'long' : 'short';
queueSave();
renderAirbnb();
});
});
el.querySelectorAll('[data-airbnb-payout-checked]').forEach((btn) => {
btn.addEventListener('click', () => {
const r = data.airbnbReservations.find((x) => x.id === btn.dataset.airbnbPayoutChecked);
if (!r) return;
r.payoutCheck = false;
queueSave();
renderAirbnb();
});
});
// Moving a booking to another listing. Refused once its income has been charged to the old owner
// (that ledger row would still name them); before that nothing else refers to the listing.
el.querySelectorAll('[data-airbnb-res-move]').forEach((select) => {
select.addEventListener('change', async () => {
const r = data.airbnbReservations.find((x) => x.id === select.dataset.airbnbResMove);
const target = data.airbnbListings.find((l) => l.id === select.value);
if (!r || !target || target.id === r.listingId) return;
if (r.accruedAt) {
select.value = r.listingId;
const status = el.querySelector(`[data-airbnb-push-status="${r.id}"]`);
if (status) status.textContent = 'Already charged to its owner in Letting income, so it can\'t be moved. Remove that entry there first.';
return;
}
// Remember where it came from so the calendar feed (or shared calendar) doesn't re-add it there.
if (!r.movedFrom && (r.uid || r.googleEventId)) r.movedFrom = { listingId: r.listingId, uid: r.uid || '', googleEventId: r.googleEventId || '' };
r.listingId = target.id;
if (r.movedFrom && r.movedFrom.listingId === target.id) delete r.movedFrom; // back where it came from: the feed owns it again
queueSave();
renderAirbnb();
import('./letting.js').then((m) => { m.accrueLettings(); m.renderLetting(); }).catch(() => {});
import('./planner.js').then(({ renderPlanner }) => renderPlanner()).catch(() => {});
});
});
// Only manual bookings carry this -- a feed or external one is deleted
// by removing it at its source, and deleting it here would just see it
// reappear on the next Sync.
el.querySelectorAll('[data-airbnb-res-del]').forEach((x) => {
x.addEventListener('click', () => {
const delR = data.airbnbReservations.find((r) => r.id === x.dataset.airbnbResDel);
if (!confirm(`Delete this manual booking${delR && delR.checkin ? ` (${delR.checkin} to ${delR.checkout})` : ""}? Nothing else records it, so it will not come back on Sync.`)) return;
data.airbnbReservations = data.airbnbReservations.filter((r) => r.id !== x.dataset.airbnbResDel);
queueSave();
renderAirbnb();
import('./planner.js').then(({ renderPlanner }) => renderPlanner()).catch(() => {});
});
});
el.querySelectorAll('[data-airbnb-push]').forEach((btn) => {
btn.addEventListener('click', () => {
const r = data.airbnbReservations.find((x) => x.id === btn.dataset.airbnbPush);
const statusEl = el.querySelector(`[data-airbnb-push-status="${btn.dataset.airbnbPush}"]`);
if (r && statusEl) pushReservation(r, statusEl);
});
});
el.querySelectorAll('[data-airbnb-redate]').forEach((btn) => {
btn.addEventListener('click', () => {
const r = data.airbnbReservations.find((x) => x.id === btn.dataset.airbnbRedate);
const statusEl = el.querySelector(`[data-airbnb-push-status="${btn.dataset.airbnbRedate}"]`);
if (r && statusEl) redateCalendarEvent(r, statusEl);
});
});
// O5: the tap alternative to dragging -- known cleaners / keys only, picked from a list.
el.querySelectorAll('[data-airbnb-assign-cleaner]').forEach((sel) => {
sel.addEventListener('change', () => {
if (!sel.value) return;
const r = data.airbnbReservations.find((x) => x.id === sel.dataset.airbnbAssignCleaner);
const statusEl = el.querySelector(`[data-airbnb-push-status="${sel.dataset.airbnbAssignCleaner}"]`);
const sep = sel.value.indexOf('|');
const edge = sel.value.slice(0, sep);
const name = sel.value.slice(sep + 1);
if (r && statusEl) {
const before = (data.airbnbCleanerEvents || []).length;
addCleanerEvent(r, edge, name, edge === 'checkin' ? r.checkin : r.checkout, pushStatusFor(r.id, statusEl)).then(() => {
// A success redraws the row with the clean booked; drop the transient "Adding…" so it doesn't linger.
if ((data.airbnbCleanerEvents || []).length > before) {
pushNotes.delete(r.id);
const again = document.querySelector(`[data-airbnb-push-status="${r.id}"]`);
if (again) again.textContent = '';
}
});
}
sel.value = '';
});
});
el.querySelectorAll('[data-airbnb-assign-key]').forEach((sel) => {
sel.addEventListener('change', () => {
if (!sel.value) return;
assignKeyToReservation(sel.value, sel.dataset.airbnbAssignKey);
sel.value = '';
});
});
el.querySelectorAll('[data-airbnb-cleaner-toggle]').forEach((chip) => {
chip.addEventListener('click', () => {
openCleanerForms.add(chip.dataset.airbnbCleanerToggle);
renderAirbnb();
});
});
el.querySelectorAll('[data-airbnb-cleaner-unassign]').forEach((x) => {
x.addEventListener('click', () => {
const key = x.dataset.airbnbCleanerUnassign;
if (!Array.isArray(data.airbnbCleanerBlocks)) data.airbnbCleanerBlocks = [];
if (!data.airbnbCleanerBlocks.includes(key)) data.airbnbCleanerBlocks.push(key);
queueSave();
renderAirbnb();
});
});
el.querySelectorAll('[data-airbnb-cleaner-cancel]').forEach((x) => {
x.addEventListener('click', () => {
openCleanerForms.delete(x.dataset.airbnbCleanerCancel);
renderAirbnb();
});
});
el.querySelectorAll('[data-airbnb-cleaner-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const key = btn.dataset.airbnbCleanerAdd;
const sep = key.lastIndexOf(':');
const reservation = data.airbnbReservations.find((r) => r.id === key.slice(0, sep));
const edge = key.slice(sep + 1);
const nameInput = el.querySelector(`[data-airbnb-cleaner-name="${key}"]`);
const dateInput = el.querySelector(`[data-airbnb-cleaner-date="${key}"]`);
const statusEl = el.querySelector(`[data-airbnb-cleaner-status="${key}"]`);
if (reservation && nameInput && dateInput && statusEl) {
addCleanerEvent(reservation, edge, nameInput.value, dateInput.value, statusEl);
}
});
});
// A cleaner chip dropped on a "TBC" clean books it for that edge's own date
// (the stay's check-in or check-out day) -- the same calendar event, and the
// same write gating, as typing the name into the inline form. A clean that
// already has a cleaner isn't a drop target: a second event on the same edge
// would just make the match ambiguous.
el.querySelectorAll('[data-airbnb-cleaner-drop]').forEach((chip) => {
chip.addEventListener('dragover', (e) => { e.preventDefault(); chip.classList.add('over'); });
chip.addEventListener('dragleave', () => chip.classList.remove('over'));
chip.addEventListener('drop', (e) => {
e.preventDefault();
chip.classList.remove('over');
const payload = e.dataTransfer.getData('text/plain');
if (!payload.startsWith(CLEANER_DRAG_PREFIX)) return;
const key = chip.dataset.airbnbCleanerDrop;
const sep = key.lastIndexOf(':');
const reservation = data.airbnbReservations.find((r) => r.id === key.slice(0, sep));
const edge = key.slice(sep + 1);
const statusEl = el.querySelector(`[data-airbnb-cleaner-status="${key}"]`);
if (!reservation || !statusEl) return;
addCleanerEvent(reservation, edge, payload.slice(CLEANER_DRAG_PREFIX.length), edge === 'checkin' ? reservation.checkin : reservation.checkout, statusEl);
});
});
bindKeyCards(el);
el.querySelectorAll('[data-airbnb-key-drop]').forEach((zone) => {
zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
zone.addEventListener('dragleave', () => zone.classList.remove('over'));
zone.addEventListener('drop', (e) => {
e.preventDefault();
zone.classList.remove('over');
const keyId = e.dataTransfer.getData('text/plain');
assignKeyToReservation(keyId, zone.dataset.airbnbKeyDrop);
});
});
}

// ---- Cleaner pool -----------------------------------------------------------
//
// The cleaners booked so far, plus any added here, as chips to drag onto a
// "TBC" clean -- the same holding-zone idea as the keyrings below, except a
// cleaner is never "used up": the chip stays put and can be dropped on as
// many cleans as needed. The pool is the shared pick-a-known-value widget
// (pickChipHtml: one chip per known value plus a "+ add" box) so a new name
// is typed once and offered from then on; names found on the calendar join it
// automatically (syncCleanerEvents).
const CLEANER_DRAG_PREFIX = 'cleaner:';

function cleanerNames() {
const seen = new Map();
[...(data.airbnbCleaners || []), ...(data.airbnbCleanerEvents || []).map((e) => e.name)].forEach((n) => {
const t = String(n || '').trim();
if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
});
return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// Returns whether the pool changed (caller saves).
function rememberCleaner(name) {
const t = String(name || '').trim();
if (!t) return false;
if (!Array.isArray(data.airbnbCleaners)) data.airbnbCleaners = [];
if (data.airbnbCleaners.some((n) => n.toLowerCase() === t.toLowerCase())) return false;
data.airbnbCleaners.push(t);
return true;
}

function renderAirbnbCleaners() {
const el = document.getElementById('airbnb-cleaners-list');
if (!el) return;
const names = cleanerNames();
const onCalendar = new Set((data.airbnbCleanerEvents || []).map((e) => String(e.name || '').trim().toLowerCase()));
// The datalist also feeds the inline "Who" box on each TBC clean.
el.innerHTML = `<datalist id="airbnb-cleaner-names">${names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join('')}</datalist>`
+ (names.length ? '' : '<span class="settings-note" style="margin:0 6px 0 0;">No cleaners yet — add one, then drag it onto a clean:</span>')
+ pickChipHtml('airbnbCleaner', '', names);
el.querySelectorAll('.pick-chip').forEach((chip) => {
const name = chip.dataset.pickValue;
chip.draggable = true;
const here = cleanerPresence(name);
if (here) chip.classList.add(here === 'live' ? 'wifi-live' : 'wifi-seen');
chip.title = `${here === 'live' ? `${name} is on the Wi-Fi now. ` : here === 'today' ? `${name} was on the Wi-Fi today. ` : ''}Drag ${name} onto a "TBC" clean`;
// A name that's on the calendar comes back on the next scan, so only
// one added here by hand can be removed.
if (!onCalendar.has(name.toLowerCase()) && (data.airbnbCleaners || []).some((n) => n.toLowerCase() === name.toLowerCase())) {
chip.insertAdjacentHTML('beforeend', ' <span class="tag-x" data-cleaner-remove title="Remove from this list">&times;</span>');
}
chip.addEventListener('dragstart', (e) => {
e.dataTransfer.setData('text/plain', `${CLEANER_DRAG_PREFIX}${name}`);
e.dataTransfer.effectAllowed = 'copy';
chip.classList.add('dragging');
keysDragActive = true;
});
chip.addEventListener('dragend', () => { chip.classList.remove('dragging'); keysDragActive = false; });
const x = chip.querySelector('[data-cleaner-remove]');
if (x) x.addEventListener('click', (e) => {
e.stopPropagation();
data.airbnbCleaners = data.airbnbCleaners.filter((n) => n.toLowerCase() !== name.toLowerCase());
queueSave();
renderAirbnbCleaners();
});
});
const add = el.querySelector('[data-pick-add="airbnbCleaner"]');
if (add) add.addEventListener('change', () => {
const added = rememberCleaner(add.value);
add.value = '';
if (added) queueSave();
renderAirbnb();
});
}

// ---- Key custody ------------------------------------------------------------
//
// Physical keyrings and who currently has them -- current custody only, no
// handoff history (confirmed as sufficient). A keyring's static facts
// (label, contents, which listings it opens) are set in Settings, same
// split as Airbnb listings themselves (icsUrl/prefix/colour there, custody
// here) -- this section is drag-and-drop, mirroring planner.js's own
// mechanics exactly (draggable="true" + dragstart -> dataTransfer
// 'text/plain' + .dragging; a drop target gets dragover/dragleave/drop +
// .over -- same CSS classes already in style.css, not new ones), because a
// full row per keyring (the previous version) doesn't scale: a small
// "holding pen" of compact cards for whatever's unassigned, dragged onto
// whichever reservation it belongs to.
//
// custodian/custodianName live on the KEY (blankAirbnbKey, state.js) --
// there's one physical object, in one place, no matter how many upcoming
// reservations it's earmarked for. Earmarking is a separate, one-to-many
// join (data.airbnbKeyAssignments, blankAirbnbKeyAssignment) -- dragging
// the same key onto a second reservation adds a second assignment rather
// than moving it. Among a key's own assignments, only the EARLIEST
// (soonest checkin -- the current/imminent handoff) gets the real,
// editable custodian control; any later one reads "Pending" instead, since
// there's nothing real to say about custody for a stay that hasn't
// started -- it becomes editable in its place once the earlier one's
// assignment is removed.
const KEY_NEEDS_NAME = new Set(['cleaner', 'workman', 'other']);

// Only assignments to a stay still shown on this panel count: once a stay has
// finished (and its income is in), its row goes, and a key left earmarked to
// it would otherwise vanish from both the stay list and the unassigned pool.
// The assignment record is kept (history, nudges); it just stops holding the key.
function assignmentsForKey(keyId) {
return data.airbnbKeyAssignments.filter((a) => {
if (a.keyId !== keyId) return false;
const r = data.airbnbReservations.find((x) => x.id === a.reservationId);
return !!r && stayIsOnPanel(r);
});
}
function assignmentsForReservation(reservationId) {
return data.airbnbKeyAssignments.filter((a) => a.reservationId === reservationId);
}
// A key's own assignments, earliest-checkin first -- [0] is "current".
// Assignments whose reservation is gone are already dropped by state.js's
// own migration guard, so every entry here has a real reservation.
function sortedAssignmentsForKey(keyId) {
return assignmentsForKey(keyId)
.map((a) => ({ assignment: a, reservation: data.airbnbReservations.find((r) => r.id === a.reservationId) }))
.filter((x) => x.reservation)
.sort((a, b) => (a.reservation.checkin < b.reservation.checkin ? -1 : a.reservation.checkin > b.reservation.checkin ? 1 : 0));
}
function isCurrentAssignment(assignment) {
const sorted = sortedAssignmentsForKey(assignment.keyId);
return sorted.length > 0 && sorted[0].assignment.id === assignment.id;
}

function keyListingsLabel(k) {
if (!k.listingIds.length) return 'General';
const labels = k.listingIds.map((id) => {
const l = data.airbnbListings.find((x) => x.id === id);
return l ? (l.label || l.prefix || 'Listing') : null;
}).filter(Boolean);
return labels.length ? labels.join(', ') : 'General';
}

// Contents/listings are static config (set in Settings, not here) -- shown
// as a hover tooltip rather than taking up visible card space, per the
// "still too big" correction below.
function keyBadgeTitle(k) {
return [k.contents, keyListingsLabel(k)].filter(Boolean).join(' — ');
}

// One letter per custodian, cycled with a single click -- planner.js's own
// planner-status-dot (draft/firm, one click toggles) is the direct
// precedent; this is the same idea over six states instead of two. Same
// control used identically on a holding-pen card and a reservation's key
// chip (correction from your review: no separate narrower toggle for a
// reservation -- it could just as easily be with you or the concierge
// there as with the guest).
const KEY_CUSTODIAN_LETTERS = { me: 'M', concierge: 'C', guest: 'G', cleaner: 'L', workman: 'W', other: 'O' };
function custodianToggleHtml(k) {
const label = k.custodian.charAt(0).toUpperCase() + k.custodian.slice(1);
const nameSuffix = KEY_NEEDS_NAME.has(k.custodian) && k.custodianName ? ` (${k.custodianName})` : '';
return `<button type="button" class="key-custodian-toggle" data-key-toggle="${k.id}" title="${escapeHtml(label + nameSuffix)} — click to change">${KEY_CUSTODIAN_LETTERS[k.custodian] || '?'}</button>`;
}
// The name input only for cleaner/workman/other -- styled to read as plain
// text until focused (same input.alloc-title pattern used elsewhere), not
// a full form field, so it doesn't add visible bulk when it's not needed.
function custodianNameInputHtml(k) {
if (!KEY_NEEDS_NAME.has(k.custodian)) return '';
return `<input type="text" autocomplete="off" class="key-name-input" placeholder="Who" data-key-field="custodianName" data-key-id="${k.id}" value="${escapeHtml(k.custodianName)}">`;
}

// A holding-pen card -- an unassigned key (0 assignments). Draggable onto
// any reservation's drop zone; the free-text note covers a non-Airbnb
// custodian ("with the agent for repairs") without forcing that through a
// reservation picker.
function keyPoolCardHtml(k) {
return `<div class="key-pool-card" draggable="true" data-key-drag="${k.id}" title="${escapeHtml(keyBadgeTitle(k))}">
<span class="key-label">&#128273; ${escapeHtml(k.label || 'Keyring')}</span>
${custodianToggleHtml(k)}
${custodianNameInputHtml(k)}
<input type="text" autocomplete="off" class="key-note-input" placeholder="note" data-key-field="notes" data-key-id="${k.id}" value="${escapeHtml(k.notes)}">
</div>`;
}

// A key chip shown ON a reservation -- also draggable (onto a DIFFERENT
// reservation, to earmark the same key there too; planner.js's own placed
// entries stay draggable the same way, for moving between days). Mostly
// plain, ungapped surface to grab -- confirmed live as the actual reason
// the old wide <select> version was hard to pick up and drag to a second
// reservation, not a logic bug.
function keyChipHtml(assignment) {
const k = data.airbnbKeys.find((x) => x.id === assignment.keyId);
if (!k) return '';
const current = isCurrentAssignment(assignment);
return `<span class="key-chip" draggable="true" data-key-drag="${k.id}" title="${escapeHtml(keyBadgeTitle(k))}">
<span class="key-label">&#128273; ${escapeHtml(k.label || 'Keyring')}</span>
${current ? custodianToggleHtml(k) + custodianNameInputHtml(k) : '<span class="key-pending" title="Earmarked, but a nearer reservation has this key first">Pending</span>'}
<span class="tag-x" data-unassign-key="${assignment.id}" title="Remove from this reservation">&times;</span>
</span>`;
}

function reservationKeysHtml(r) {
const chips = assignmentsForReservation(r.id).map(keyChipHtml).join('');
return `<div class="key-drop-zone alloc-target" data-airbnb-key-drop="${r.id}">${chips}</div>`;
}

// Shared by both render passes below (a custodian/notes field can live in
// the pool OR on a reservation chip) -- change handling and drag start are
// identical either way, only where the card currently renders differs.
function bindKeyCards(el) {
el.querySelectorAll('[data-key-field]').forEach((input) => {
input.addEventListener('change', () => {
const key = data.airbnbKeys.find((k) => k.id === input.dataset.keyId);
if (!key) return;
key[input.dataset.keyField] = input.value;
queueSave();
renderAirbnbKeys();
renderAirbnb();
});
});
el.querySelectorAll('[data-key-toggle]').forEach((btn) => {
btn.addEventListener('click', (e) => {
e.stopPropagation();
const key = data.airbnbKeys.find((k) => k.id === btn.dataset.keyToggle);
if (!key) return;
const idx = KEY_CUSTODIAN_TYPES.indexOf(key.custodian);
const next = KEY_CUSTODIAN_TYPES[(idx + 1) % KEY_CUSTODIAN_TYPES.length];
key.custodian = next;
// Clears only when LEAVING the name-needing set -- cycling among
// cleaner/workman/other keeps whatever name was already typed.
if (!KEY_NEEDS_NAME.has(next)) key.custodianName = '';
queueSave();
renderAirbnbKeys();
renderAirbnb();
});
});
el.querySelectorAll('[data-key-drag]').forEach((card) => {
card.addEventListener('dragstart', (e) => {
e.dataTransfer.setData('text/plain', card.dataset.keyDrag);
e.dataTransfer.effectAllowed = 'move';
card.classList.add('dragging');
keysDragActive = true;
});
card.addEventListener('dragend', () => { card.classList.remove('dragging'); keysDragActive = false; });
});
el.querySelectorAll('[data-unassign-key]').forEach((x) => {
x.addEventListener('click', () => {
data.airbnbKeyAssignments = data.airbnbKeyAssignments.filter((a) => a.id !== x.dataset.unassignKey);
queueSave();
renderAirbnbKeys();
renderAirbnb();
});
});
}

// Adds the (key, reservation) assignment if it doesn't already exist --
// dropping a key that's already on this reservation is a no-op, not a
// duplicate.
function assignKeyToReservation(keyId, reservationId) {
if (!keyId || !reservationId) return;
const key = data.airbnbKeys.find((k) => k.id === keyId);
if (!key) return;
const exists = data.airbnbKeyAssignments.some((a) => a.keyId === keyId && a.reservationId === reservationId);
if (!exists) {
data.airbnbKeyAssignments.push(blankAirbnbKeyAssignment({ keyId, reservationId }));
queueSave();
renderAirbnbKeys();
renderAirbnb();
}
}

function renderAirbnbKeys() {
const el = document.getElementById('airbnb-keys-list');
if (!el) return;
const unassigned = data.airbnbKeys.filter((k) => assignmentsForKey(k.id).length === 0);
el.innerHTML = unassigned.length
? unassigned.map(keyPoolCardHtml).join('')
: (data.airbnbKeys.length
? '<div class="empty">Every keyring is assigned to a reservation below.</div>'
: '<div class="empty">No keyrings yet — add one in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#keys-settings">Settings</span>.</div>');
bindKeyCards(el);
}

function initAirbnbKeys() {
renderAirbnbKeys();
renderAirbnbCleaners();
// Bound once here, not inside renderAirbnb()/bindKeyCards (which re-run
// every render and would stack duplicate listeners) -- same "init once"
// placement planner.js uses for its own equivalent listener.
document.addEventListener('dragover', autoScrollDuringKeyDrag);
}

// ---- Guest names via email --------------------------------------------------
//
// The ICS feed (syncAirbnbListing, above) never carries a guest's name --
// a genuine Airbnb privacy limit (see this file's own top-of-file
// comment). Airbnb's OWN "Reservation confirmed" email to the host does
// carry it, in a fixed subject template: "Reservation confirmed - <name>
// arrives <date>". Requiring BOTH "Reservation confirmed" AND "arrives"
// in the subject (a raw Gmail query, not a user-configured mail search
// row) is what keeps this from also matching a reservation confirmation
// for a stay booked elsewhere AS A GUEST -- that uses different wording,
// with no "arrives" (that word only appears in the host-facing template,
// describing someone else arriving at your place).
const GUEST_NAME_SUBJECT_RE = /^Reservation confirmed\s*[-–—]\s*(.+?)\s+arrives\s+(.+)$/i;
const GUEST_NAME_QUERY = 'subject:"Reservation confirmed" subject:"arrives"';
const GUEST_NAME_SEARCH_LIMIT = 25;
// PERF A5: one Sync run asks for the same confirmation-email search from several steps (guest names,
// booking codes, booking dates). While a Sync click is running, guestMail() memoises the search by
// query+limit, so steps that ask for the same thing share one result; each step still reads the same
// messages it would have fetched itself. null outside a run (every other caller searches fresh).
let guestMailMemo = null;
function guestMail(fetchMailSearches, limit) {
const search = { kind: 'query', value: GUEST_NAME_QUERY, maxDays: 0, maxEvents: limit };
if (!guestMailMemo) return fetchMailSearches([search], limit);
const key = `${GUEST_NAME_QUERY}|${limit}`;
let p = guestMailMemo.get(key);
if (!p) {
p = fetchMailSearches([search], limit);
guestMailMemo.set(key, p);
// A failed search is not remembered: the next step retries, as it did before.
p.catch(() => { if (guestMailMemo && guestMailMemo.get(key) === p) guestMailMemo.delete(key); });
}
return p;
}
// The same email's payout breakdown -- "Host payout / Total Stay Price /
// £400.00 / Host service fee (3.0% + VAT) / -£14.40 / You earn / £385.60"
// -- "You earn" is the one line that's already the net figure, so no
// fee subtraction needs doing here. A loose gap between the words and
// the amount (rather than requiring them adjacent) since stripHtml
// turns Airbnb's own table layout into plain text with whatever
// whitespace/line breaks happened to fall between the two.
const PAYOUT_RE = /you\s*earn[\s\S]{0,60}?£\s*([\d,]+\.\d{2})/i;
// The same email's party size, a "GUESTS" heading followed by "1 adult" or
// "2 adults" (and, when present, ", 1 child" / "1 infant" / "1 pet" -- the
// intro sentence "Guests will now let you know if they're bringing children"
// has no number after it, so it can't match). Only the booker's name is in
// the email, so a party of more than one is marked on the name as "+N"
// rather than inventing the other names.
const GUEST_PARTY_RE = /\bguests\b\s*(\d+)\s+adults?((?:[\s,]+\d+\s+(?:children|child|infants?|pets?))*)/i;
function extraGuestsFrom(bodyText) {
const m = GUEST_PARTY_RE.exec(bodyText || '');
if (!m) return 0;
const kids = /(\d+)\s+(?:children|child)\b/i.exec(m[2] || '');
return Math.max(0, Number(m[1]) + (kids ? Number(kids[1]) : 0) - 1);
}
// Guest count from a confirmation/request email body: {guests, guestDetail} or null (never guessed).
// `guests` = adults + children (infants don't count towards Airbnb's extra-guest fee). Forms tried, most
// specific first: the "GUESTS / 2 adults, 1 child, 1 infant" block (the wording GUEST_PARTY_RE and
// bookingrequests.js already rely on), then "Guests: 2" / "Guests 2", then "2 guests". Anything else -> null.
const GUEST_UNIT_RE = /(\d+)\s+(adults?|children|child|infants?|pets?)\b/gi;
function guestCountFrom(bodyText) {
const text = String(bodyText || '');
const block = /\bguests?\b\s*[:\-]?\s*((?:\d+\s+(?:adults?|children|child|infants?|pets?)\b[\s,·&]*(?:and\s+)?)+)/i.exec(text);
if (block) {
const d = { adults: 0, children: 0, infants: 0 };
let seen = false;
for (const [, n, unit] of block[1].matchAll(GUEST_UNIT_RE)) {
const k = unit.toLowerCase();
if (k.startsWith('adult')) { d.adults += Number(n); seen = true; } else if (k === 'child' || k === 'children') { d.children += Number(n); seen = true; } else if (k.startsWith('infant')) { d.infants += Number(n); seen = true; }
}
const total = d.adults + d.children;
if (seen && total > 0 && total < 40) return { guests: total, guestDetail: d };
return null;
}
const plain = /\bguests?\b\s*[:\-]?\s*(\d{1,2})\b(?!\s*(?:adult|child|infant|pet|[:/£.]))/i.exec(text) || /\b(\d{1,2})\s+guests?\b/i.exec(text);
const n = plain ? Number(plain[1]) : 0;
return n > 0 && n < 40 ? { guests: n, guestDetail: null } : null;
}
// Fills guests only when none is on the stay yet, so a count typed by hand is never overwritten.
function applyGuestCount(reservation, bodyText) {
if (!reservation || reservation.guests != null) return false;
const g = guestCountFrom(bodyText);
if (!g) return false;
reservation.guests = g.guests;
if (g.guestDetail) reservation.guestDetail = g.guestDetail;
return true;
}
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// The subject carries a day+month with no year ("23 Sept" or "Sept 23"
// -- Airbnb's own template isn't pinned to one order, so both are tried).
// No year is needed: matchReservationForArrival below gets the year from
// whichever real reservation's own checkin actually lands on this
// day+month, rather than this function guessing one.
function parseArrivalDayMonth(text) {
const dayFirst = /(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,})/i.exec(text);
if (dayFirst) {
const month = MONTH_NAMES.indexOf(dayFirst[2].slice(0, 3).toLowerCase());
if (month !== -1) return { day: Number(dayFirst[1]), month: month + 1 };
}
const monthFirst = /([a-z]{3,})\s+(\d{1,2})(?:st|nd|rd|th)?/i.exec(text);
if (monthFirst) {
const month = MONTH_NAMES.indexOf(monthFirst[1].slice(0, 3).toLowerCase());
if (month !== -1) return { day: Number(monthFirst[2]), month: month + 1 };
}
return null;
}

// The one pending reservation (upcoming, no guest name entered yet --
// this never overwrites a name already typed in) whose real checkin date
// lands on this day+month, any year. More than one match is genuinely
// ambiguous -- skipped rather than guessed, same never-auto-pick-between-
// candidates discipline pushReservation's own Google Calendar match uses
// below.
function matchReservationForArrival(day, month) {
const candidates = data.airbnbReservations.filter((r) => {
if (!isLiveStay(r) || r.guestName || r.checkout < todayStr()) return false;
const d = new Date(`${r.checkin}T00:00:00`);
return d.getDate() === day && d.getMonth() + 1 === month;
});
return candidates.length === 1 ? candidates[0] : null;
}

// ---- Cancellation payout extraction ------------------------------------
//
// Posted straight to lettingLedger as its own 'cancellation' kind,
// bypassing accrueLettings() entirely: that function only ever fires at
// checkout, and a cancelled stay's checkout may never be reached by a
// reservation record that's about to vanish from the feed.
//
// Self-contained from the email alone, NOT dependent on a surviving
// reservation record -- confirmed real need, not a hypothetical one:
// the first real cancellation this feature saw (an October stay)
// went unposted because the reservation it needed was already gone by
// the time Sync ran. Two separate things can delete it first: the ICS
// sync right after this one in initAirbnbSync (syncAllAirbnbListings'
// own "whatever's left in existingByUid... gone" cleanup), or Chrome's
// own periodic background sync (bgsync.js's refreshAirbnbFeeds, which
// has no Gmail access at all and can fire while the app is closed) --
// either can win the race overnight, well before any Sync click. The
// listing is resolved instead by matching the email's own stated
// "Listing #<id>" against the numeric id embedded in each listing's
// icsUrl (confirmed against all three real listings: Airbnb's feed URL
// is always .../calendar/ical/<id>.ics?...); the guest name comes
// straight off "your guest X had to cancel" in the body. The old
// date-range match against a live reservation (matchReservationFor
// Cancellation) is kept only as a fallback for a listing whose icsUrl
// doesn't carry its id for some reason -- no longer load-bearing for
// the normal case.
//
// Airbnb's own email: subject "Cancelled: Reservation <CODE> for
// <D>[ <Month>]–<D> <Month>[ <Year>]" -- confirmed against ten real
// cancellation emails spanning several months that (a) the year is
// sometimes present and sometimes not, and (b) a stay crossing a month
// boundary ("23 Sept – 13 Oct") states BOTH months, not just one -- 3
// of those 10 do this. A single trailing month, assumed to cover both
// days, silently failed to match (no fallback, no "seen" marked, just
// dropped) on every one of those 3 until caught here; the start
// month is now its own optional group, defaulting to the end month
// when the stay doesn't cross a boundary. Body: "...your payout has
// been updated to £X.XX" (the REVISED, post-cancellation-policy
// payout, not the original booking's full price), "Listing #<id>",
// "your guest <Name> had to cancel".
const CANCELLATION_SUBJECT_RE = /^Cancelled:\s*Reservation\s+(\S+)\s+for\s+(\d{1,2})(?:\s+([a-z]+))?\s*[–—-]\s*(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/i;
const CANCELLATION_QUERY = 'subject:"Cancelled: Reservation"';
const CANCELLATION_REPLAY_VERSION = 1;
const CANCELLATION_SEARCH_LIMIT = 25;
// Loose gap between the words and the amount, same tolerance PAYOUT_RE
// above uses for stripped-HTML whitespace.
const CANCELLATION_PAYOUT_RE = /payout\s*has\s*been\s*updated\s*to[\s\S]{0,20}?£\s*([\d,]+\.\d{2})/i;
const CANCELLATION_LISTING_ID_RE = /Listing\s*#\s*(\d+)/i;
const CANCELLATION_GUEST_RE = /your\s+guest\s+(.+?)\s+had\s+to\s+cancel/i;

// Real example confirmed live (Gmail connector, "automated@airbnb.com",
// 22 Oct 2026 message): subject "You've sent Guest money", body (real
// text/plain part, not derived from HTML) "YOU'VE SENT £200 GBP TO
// GUEST" then, a few lines down, "22 Oct – 2 Nov 2026" -- the stay's own
// check-in/check-out range, with no listing id or reservation code
// anywhere in the email (unlike the cancellation template above). The
// link in the email itself (resolutions/CLA-...,
// claims/resolution_center/to_responder_offer_money) confirms this is
// specifically a Resolution Center payout -- money the host sent BACK
// to a guest, not income. Four more real examples (one a
// non-Latin name) confirmed the same subject/body shape holds
// across different guests and amounts.
const REFUND_SUBJECT_RE = /^You've sent (.+?) money$/i;
const REFUND_QUERY = 'from:(automated@airbnb.com) subject:"You\'ve sent"';
const REFUND_SEARCH_LIMIT = 25;
const REFUND_AMOUNT_RE = /sent\s*£([\d,]+\.?\d*)\s*GBP/i;
// The start month is omitted when both ends fall in the same month
// ("19–22 Oct 2026" vs "22 Oct – 2 Nov 2026") -- both seen in real emails.
const REFUND_DATE_RANGE_RE = /(\d{1,2})(?:\s+([A-Za-z]+))?\s*[–—-]\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/;

// The digits immediately before ".ics" in an Airbnb feed URL ARE the
// listing's public id -- confirmed against all three real listings
// (Settings -> Travel -> Airbnb listings), each shaped
// .../calendar/ical/<id>.ics?t=<token>.
function airbnbIdFromIcsUrl(url) {
const m = /(\d{6,})\.ics/i.exec(String(url || ''));
return m ? m[1] : '';
}
function listingByAirbnbId(airbnbId) {
if (!airbnbId) return null;
return (data.airbnbListings || []).find((l) => airbnbIdFromIcsUrl(l.icsUrl) === airbnbId) || null;
}

// Fallback only -- see this section's header comment for why the id
// match above is primary now. Both checkin AND checkout matched (not
// just checkin, the way arrival matching above only needs), with their
// OWN months (a stay can cross a month boundary), since the subject
// states the whole range here. More than one match is genuinely
// ambiguous -- skipped, same discipline as matchReservationForArrival.
function matchReservationForCancellation(startDay, startMonth, endDay, endMonth) {
const candidates = data.airbnbReservations.filter((r) => {
const inD = new Date(`${r.checkin}T00:00:00`);
const outD = new Date(`${r.checkout}T00:00:00`);
return inD.getDate() === startDay && inD.getMonth() + 1 === startMonth
&& outD.getDate() === endDay && outD.getMonth() + 1 === endMonth;
});
if (candidates.length === 1) return candidates[0];
// Same dates booked again after a cancellation: the stay that is not
// completed, and among those the cancelled one, is what the email is about.
const open = candidates.filter((r) => r.status !== 'completed');
if (open.length === 1) return open[0];
const cancelled = open.filter((r) => r.status === 'cancelled');
return cancelled.length === 1 ? cancelled[0] : null;
}

// Only needed when the subject itself has no year AND no reservation
// survived to read a real checkin year off. Picks whichever of last/
// this/next year actually lands closest to the email's OWN date header
// -- an anchor Airbnb itself stamped on the message, not a guess, same
// spirit as this file's everywhere-else "never guess a year" rule, just
// anchored to the email instead of a reservation.
function inferCancellationYear(day, month, emailDate) {
const anchor = new Date(emailDate);
if (isNaN(anchor)) return new Date().getFullYear();
let best = anchor.getFullYear();
let bestDiff = Infinity;
[best - 1, best, best + 1].forEach((y) => {
const diff = Math.abs(new Date(y, month - 1, day) - anchor);
if (diff < bestDiff) { bestDiff = diff; best = y; }
});
return best;
}

// Dedup is by Gmail message id (data.prefs.airbnbCancellationsSeen).
// Marked seen once the subject's own fields are read AND either a
// listing was found or genuinely couldn't be -- not any earlier, now
// that reading the email is unavoidable anyway (the id match needs the
// body) and a fetch failure specifically is worth retrying rather than
// silently eating one Gmail message forever.
async function syncCancellationsFromEmail() {
if (!(await canAttemptGoogleAction())) return { posted: 0 };
if (!Array.isArray(data.prefs.airbnbCancellationsSeen)) data.prefs.airbnbCancellationsSeen = [];
const seen = new Set(data.prefs.airbnbCancellationsSeen);
// One-time replay: payouts posted before the room and the real stay dates were
// recorded on the ledger row have neither. Reading those emails again fills them
// in on the existing row (the duplicate guard below stops a second payout being
// posted). Bump CANCELLATION_REPLAY_VERSION to run it again.
const replaying = (data.prefs.airbnbCancellationsReplayed || 0) < CANCELLATION_REPLAY_VERSION;
if (replaying) seen.clear();
let fetchFailures = 0;
let enriched = 0;

const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
const search = { kind: 'query', value: CANCELLATION_QUERY, maxDays: 0, maxEvents: CANCELLATION_SEARCH_LIMIT };
let sections;
try {
sections = await fetchMailSearches([search], CANCELLATION_SEARCH_LIMIT);
} catch (err) {
console.error('Cancellation email search failed:', err);
return { posted: 0, error: err.message || String(err) };
}

const { ownerKeyFor } = await import('./letting.js');
let posted = 0;
let unmatched = 0;
let unowned = 0;
for (const m of sections[0]?.messages || []) {
if (seen.has(m.id)) {
// Read before the ledger existed: give it a row (never overwriting a real outcome).
recordMail(m, 'airbnb-cancel', 'seen', { note: 'Read by an earlier sync.', onlyIfMissing: true });
continue;
}
const subjectMatch = CANCELLATION_SUBJECT_RE.exec(String(m.subject || '').trim());
if (!subjectMatch) {
recordMail(m, 'airbnb-cancel', 'nomatch', { note: 'Not a "reservation cancelled" subject in the format the reader knows.', onlyIfMissing: true });
continue;
}
const endMonthIdx = MONTH_NAMES.indexOf(subjectMatch[5].slice(0, 3).toLowerCase());
if (endMonthIdx === -1) { seen.add(m.id); recordMail(m, 'airbnb-cancel', 'nomatch', { note: 'The month in the subject was not recognised.' }); continue; }
// The start month is its own group only when the stay crosses a
// month boundary -- otherwise it's absent and shares the end month.
const startMonthIdx = subjectMatch[3] ? MONTH_NAMES.indexOf(subjectMatch[3].slice(0, 3).toLowerCase()) : endMonthIdx;
if (startMonthIdx === -1) { seen.add(m.id); recordMail(m, 'airbnb-cancel', 'nomatch', { note: 'The start month in the subject was not recognised.' }); continue; }
const startDay = Number(subjectMatch[2]);
const endDay = Number(subjectMatch[4]);
const subjectYear = subjectMatch[6] ? Number(subjectMatch[6]) : null;

let detail;
try {
detail = await getMessageDetail(m.id);
} catch (err) {
console.error('Cancellation email fetch failed:', err);
unmatched++;
fetchFailures++;
recordMail(m, 'airbnb-cancel', 'failed', { note: `Could not read the email: ${err.message || err}` });
continue; // not marked seen -- a fetch failure is worth retrying
}
const bodyText = detail.bodyText || '';
const payoutMatch = CANCELLATION_PAYOUT_RE.exec(bodyText);
if (!payoutMatch) { seen.add(m.id); unmatched++; recordMail(m, 'airbnb-cancel', 'nomatch', { note: 'No payout amount found in the email.' }); continue; }
const payout = Number(payoutMatch[1].replace(/,/g, ''));

const idMatch = CANCELLATION_LISTING_ID_RE.exec(bodyText);
let listing = idMatch ? listingByAirbnbId(idMatch[1]) : null;
let reservation = null;
if (!listing) {
reservation = matchReservationForCancellation(startDay, startMonthIdx + 1, endDay, endMonthIdx + 1);
if (reservation) listing = data.airbnbListings.find((l) => l.id === reservation.listingId);
}
if (!listing) { seen.add(m.id); unmatched++; recordMail(m, 'airbnb-cancel', 'nomatch', { note: 'Could not tell which of your listings this was for (no listing id, and no booking on those dates).' }); continue; }
const ownerKey = ownerKeyFor(listing);
if (!ownerKey) { unowned++; recordMail(m, 'airbnb-cancel', 'waiting', { note: `${listing.label || 'The listing'} has no owner yet. It posts once it does.` }); continue; } // not marked done: posts once the listing has an owner

const guestMatch = CANCELLATION_GUEST_RE.exec(bodyText);
const guestName = (guestMatch && guestMatch[1].trim()) || (reservation && reservation.guestName) || '';
// A subject year, when present, is stated after the END date -- if the
// stay also crosses a YEAR boundary (Dec checkin, Jan checkout), the
// checkin itself is one year earlier.
const checkinYear = subjectYear
? (startMonthIdx > endMonthIdx ? subjectYear - 1 : subjectYear)
: (reservation ? new Date(`${reservation.checkin}T00:00:00`).getFullYear() : inferCancellationYear(startDay, startMonthIdx + 1, detail.date || m.date));
const checkin = `${checkinYear}-${String(startMonthIdx + 1).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`;

// A content-level guard, not just the message-id `seen` set above --
// confirmed live as a real gap: a cancellation posted once by hand
// (console snippet, bypassing `seen` entirely) got posted a SECOND
// time automatically once this function's own id-based listing match
// no longer needed the reservation to survive. The same race is
// possible between two devices syncing close together too, each
// reading `seen` before the other's write has synced back. Skips a
// cancellation payout that's already recorded for this owner, this
// release date and this gross amount -- cheap, and a genuine second
// cancellation on the exact same date for the exact same payout is
// not a real scenario this app needs to support.
const releaseDate = dateStrAdd(checkin, 1);
// The stay's real last night: the subject states the end day and month.
const endYear = Number(checkin.slice(0, 4)) + (endMonthIdx < startMonthIdx ? 1 : 0);
const stayCheckout = `${endYear}-${String(endMonthIdx + 1).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;
const recorded = data.lettingLedger.find((e) => e.kind === 'cancellation' && e.ownerKey === ownerKey && e.date === releaseDate && Math.abs((Number(e.gross) || 0) - payout) < 0.01);
if (recorded) {
// Fills in what an older row lacks without touching its amounts.
let filled = false;
if (!recorded.listingId) { recorded.listingId = listing.id; filled = true; }
if (!recorded.checkin) { recorded.checkin = checkin; filled = true; }
if (!recorded.checkout && stayCheckout > checkin) { recorded.checkout = stayCheckout; filled = true; }
if (!recorded.reservationId && reservation) { recorded.reservationId = reservation.id; filled = true; }
if (filled) enriched++;
seen.add(m.id);
recordMail(m, 'airbnb-cancel', 'filed', { note: filled ? `This payout was already on the letting ledger. Room and stay dates (${checkin} to ${stayCheckout}) added to it.` : 'This payout was already on the letting ledger.', produced: [{ kind: 'letting', label: 'Letting income' }] });
continue;
}
const share = Number(listing.sharePct);
const pct = Number.isFinite(share) ? share : 50;
const amount = Math.round(payout * (pct / 100) * 100) / 100;
data.lettingLedger.push({
id: `cancel:${ownerKey}:${releaseDate}:${Math.round(payout * 100)}`, ownerKey, kind: 'cancellation', amount, gross: payout, pct,
// Which room and which night it was for, so the occupancy timeline can draw it hatched.
listingId: listing.id, checkin, ...(stayCheckout > checkin ? { checkout: stayCheckout } : {}),
// The stay itself, when it is on file: stays are never deleted now, so this id stays valid.
...(reservation ? { reservationId: reservation.id } : {}),
platform: 'airbnb',
// Matches the email's own stated timing ("released 24 hours after
// the check-in date"), not today -- so this lands in the right tax
// year/chart month even when Sync runs well after the fact.
date: releaseDate,
// Just the guest name -- the 'cancellation' kind badge already says
// what this is, same as an 'earned' row's note is just the payer's
// name with no "earned" repeated in the text itself.
note: guestName || listing.label || 'Cancellation payout',
guest: guestName || '', description: guestName ? '' : (listing.label || 'Cancellation payout'),
});
seen.add(m.id);
posted++;
recordMail(m, 'airbnb-cancel', 'filed', { note: `£${amount.toFixed(2)} cancellation payout for ${guestName || listing.label || 'a cancelled stay'}.`, produced: [{ kind: 'letting', label: 'Letting income' }] });
}
data.prefs.airbnbCancellationsSeen = [...seen];
// Only count the replay as done if every email could be read this time.
if (replaying && !fetchFailures) data.prefs.airbnbCancellationsReplayed = CANCELLATION_REPLAY_VERSION;
if (posted || unmatched || enriched || replaying) queueSave();
return { posted, unmatched, unowned, enriched };
}

// The ledger's Retry: forget this one message and run the cancellation sync again.
registerRetry('airbnb-cancel', {
retry: async (entry) => {
data.prefs.airbnbCancellationsSeen = (data.prefs.airbnbCancellationsSeen || []).filter((id) => id !== entry.messageId);
const before = entry.seenAt;
const result = await syncCancellationsFromEmail();
if (result && result.error) { recordMail({ id: entry.messageId }, 'airbnb-cancel', 'failed', { note: result.error }); return; }
const after = data.mailLedger.find((r) => r.key === entry.key);
if (after && after.seenAt === before) recordMail({ id: entry.messageId }, 'airbnb-cancel', entry.outcome, { note: "Gmail's search no longer returns this email (the sync reads the latest cancellation emails only)." });
queueSave();
},
});

// Posted to lettingLedger as a NEGATIVE 'refund' entry -- real money
// that left the business, not income, so it's excluded by construction
// from the per-night-rate chart (letting.js's own month-builder only
// ever counts 'earned'/'cancellation'/orphaned-'accrual' rows, and only
// when `gross` is set -- a refund row deliberately carries neither).
// Matched to a reservation purely by its stated check-in/check-out
// range (matchReservationForCancellation, already built for the
// cancellation email above) -- there's no listing id or reservation
// code anywhere in this email template to match on instead, unlike
// cancellations. Genuinely ambiguous (more than one reservation shares
// that exact date range) is left unmatched rather than guessed, same
// discipline as everywhere else in this file.
// A refund email arrives AFTER the stay, often once the guest has gone and
// the feed has dropped the reservation -- so this checks live reservations
// first, then the minimal record of finished stays kept by the ICS sync.
function matchStayForRefund(startDay, startMonth, endDay, endMonth) {
const hits = (list) => list.filter((r) => {
const inD = new Date(`${r.checkin}T00:00:00`);
const outD = new Date(`${r.checkout}T00:00:00`);
return inD.getDate() === startDay && inD.getMonth() + 1 === startMonth
&& outD.getDate() === endDay && outD.getMonth() + 1 === endMonth;
});
// Every stay is on file now (completed ones included), so one list answers.
const stays = hits(data.airbnbReservations.filter(notCancelled));
if (stays.length) return stays.length === 1 ? stays[0] : null;
// Stays that finished before past stays were kept at all: an income row
// already on the ledger records the listing, the checkout date and the
// number of nights, which is enough to rebuild the stay's dates.
const fromLedger = (data.lettingLedger || [])
.filter((e) => e.kind === 'accrual' && e.listingId && e.date && Number(e.nights) > 0)
.map((e) => ({ listingId: e.listingId, checkout: e.date, checkin: dateStrAdd(e.date, -Number(e.nights)), guestName: '' }));
const rebuilt = hits(fromLedger);
return rebuilt.length === 1 ? rebuilt[0] : null;
}

// A cancelled stay vanishes from every feed, but its cancellation payout
// row is on the ledger with the guest's name and a date one day after
// check-in -- so a refund for the same guest whose stay starts that day is
// the same booking.
function cancellationFor(guest, startDay, startMonth) {
const g = String(guest || '').trim().toLowerCase();
if (!g) return null;
return (data.lettingLedger || []).find((e) => {
if (e.kind !== 'cancellation' || !e.ownerKey || String(e.note || '').trim().toLowerCase() !== g) return false;
const checkin = new Date(`${dateStrAdd(e.date, -1)}T00:00:00`);
return checkin.getDate() === startDay && checkin.getMonth() + 1 === startMonth;
}) || null;
}

// The one place a refund row is written -- from Sync, or from mapping an
// unposted one by hand. Returns false when it was already on the ledger.
//
// From CAP_KEEPS_FROM a refund follows the payout split in reverse: with a
// 50% share, a £30 refund takes £15 off what the owner owes you (and £15
// off what they keep). Earlier refunds were charged to the owner's debt in
// full, and stay that way.
function postRefundRow({ ownerKey, amount, sentOn, guest, messageId, fallbackNote, listing }) {
const already = data.lettingLedger.some((e) => e.kind === 'refund' && (e.sourceMessageId === messageId
|| (e.ownerKey === ownerKey && (e.note || '') === (guest || '') && Math.abs((e.refundGross ?? -(Number(e.amount) || 0)) - amount) < 0.01
&& Math.abs(new Date(`${e.date}T00:00:00`) - new Date(`${sentOn}T00:00:00`)) <= 14 * 86400000)));
if (already) return false;
const shared = sentOn >= CAP_KEEPS_FROM;
const refundListing = listing || (data.airbnbListings || []).find((l) => ownerKeyFor(l) === ownerKey);
const pct = shared ? shareRuleAt(refundListing, sentOn).pct : 100;
data.lettingLedger.push({
id: uid(), ownerKey, kind: 'refund',
amount: shared ? -Math.round(amount * pct) / 100 : -amount, // money OUT, not in -- the whole point of this kind
...(shared ? { refundGross: -amount, pct } : {}),
platform: 'airbnb',
date: sentOn,
note: guest || fallbackNote || 'Refund to guest',
guest: guest || '', description: guest ? '' : (fallbackNote || 'Refund to guest'),
sourceMessageId: messageId,
});
return true;
}

// Unposted refunds, offered for mapping by hand: pick who it's charged to
// (the owners already on the ledger, not free text) and post it. The
// email link is the record reference back to the real message.
function refundsPendingHtml() {
const list = data.prefs.airbnbRefundsPending || [];
if (!list.length) return '';
const opts = owners().map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(ownerNameFor(k))}</option>`).join('');
return `<div class="settings-note" style="margin:6px 0 2px;font-weight:600;">Guest refunds waiting to be assigned</div>`
+ list.map((p) => `<div class="alloc-card" data-refund-card="${escapeHtml(p.id)}">
<div class="settings-note" style="margin:0;"><strong>${escapeHtml(p.guest)}</strong> &middot; ${escapeHtml(money(p.amount))} &middot; stay ${escapeHtml(p.range)} &middot; sent ${escapeHtml(p.sentOn)} &middot; <a href="${escapeHtml(gmailLink(null, null, p.id))}" target="_blank" rel="noopener">email</a></div>
<div class="settings-note" style="margin:2px 0 4px;">${escapeHtml(p.why)}${p.listingId ? ` &mdash; or set it once in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#airbnb-listings">Settings</span>` : ''}.</div>
<div class="alloc-controls"><select class="settings-input" data-refund-owner="${escapeHtml(p.id)}"><option value="">Charge to&hellip;</option>${opts}</select>
<button class="sync-btn sm inline" type="button" data-refund-post="${escapeHtml(p.id)}">Post</button>
<button class="del-x" type="button" data-refund-dismiss="${escapeHtml(p.id)}" title="Leave this refund off the ledger">&times;</button></div>
</div>`).join('');
}

function bindRefundsPending(root) {
const finish = (id, posted) => {
data.prefs.airbnbRefundsPending = (data.prefs.airbnbRefundsPending || []).filter((p) => p.id !== id);
if (!Array.isArray(data.prefs.airbnbRefundsDone)) data.prefs.airbnbRefundsDone = [];
data.prefs.airbnbRefundsDone.push(id); // stops Sync re-offering it
queueSave();
renderAirbnb();
if (posted) import('./letting.js').then((m) => m.renderLetting());
};
root.querySelectorAll('[data-refund-post]').forEach((btn) => btn.addEventListener('click', () => {
const id = btn.dataset.refundPost;
const p = (data.prefs.airbnbRefundsPending || []).find((x) => x.id === id);
const ownerKey = root.querySelector(`[data-refund-owner="${CSS.escape(id)}"]`).value;
if (!p || !ownerKey) return;
postRefundRow({ ownerKey, amount: p.amount, sentOn: p.sentOn, guest: p.guest, messageId: p.id });
finish(id, true);
}));
root.querySelectorAll('[data-refund-dismiss]').forEach((btn) => btn.addEventListener('click', () => finish(btn.dataset.refundDismiss, false)));
}

// Returns {posted, problems:[{guest, listingId?, why}]}. Nothing is dropped
// silently any more: an email that can't be posted is reported with the
// reason, and (unlike before) is retried on the next sync rather than being
// marked done -- so fixing the cause (setting a listing's owner) lets it post.
async function syncRefundsFromEmail() {
if (!(await canAttemptGoogleAction())) return { posted: 0, problems: [] };
// V2: the first version marked unmatched/ownerless emails as done
// forever, so those are given another chance under a fresh list.
if (!Array.isArray(data.prefs.airbnbRefundsDone)) data.prefs.airbnbRefundsDone = [];
const seen = new Set(data.prefs.airbnbRefundsDone);
const problems = [];

const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
const search = { kind: 'query', value: REFUND_QUERY, maxDays: 0, maxEvents: REFUND_SEARCH_LIMIT };
let sections;
try {
sections = await fetchMailSearches([search], REFUND_SEARCH_LIMIT);
} catch (err) {
console.error('Refund email search failed:', err);
return { posted: 0, problems, error: err.message || String(err) };
}

const { ownerKeyFor } = await import('./letting.js');
let posted = 0;
const mappable = [];
for (const m of sections[0]?.messages || []) {
if (seen.has(m.id)) continue;
const subjectMatch = REFUND_SUBJECT_RE.exec(String(m.subject || '').trim());
if (!subjectMatch) continue;
const guestName = subjectMatch[1].trim();

let detail;
try {
detail = await getMessageDetail(m.id);
} catch (err) {
console.error('Refund email fetch failed:', err);
problems.push({ guest: guestName, why: "couldn't read the email" });
continue;
}
const bodyText = detail.bodyText || '';
const amountMatch = REFUND_AMOUNT_RE.exec(bodyText);
const rangeMatch = REFUND_DATE_RANGE_RE.exec(bodyText);
if (!amountMatch || !rangeMatch) { seen.add(m.id); problems.push({ guest: guestName, why: "the email's amount or stay dates weren't in a form I recognise" }); continue; }
const amount = Number(amountMatch[1].replace(/,/g, ''));

const endMonthIdx = MONTH_NAMES.indexOf(rangeMatch[4].slice(0, 3).toLowerCase());
const startMonthIdx = rangeMatch[2] ? MONTH_NAMES.indexOf(rangeMatch[2].slice(0, 3).toLowerCase()) : endMonthIdx;
if (startMonthIdx === -1 || endMonthIdx === -1) { seen.add(m.id); problems.push({ guest: guestName, why: "the stay's month wasn't readable" }); continue; }
// The money left on the email's own date, not on whichever day Sync ran --
// matters now that a refund can be posted days after it was sent.
const sentOn = detail.date && !isNaN(new Date(detail.date)) ? new Date(detail.date).toISOString().slice(0, 10) : todayStr();

// Who it is charged to: the stay's listing if the stay can be found, else
// the cancellation payout already on the ledger for this same guest (a
// cancelled stay is gone from every feed, but its payout row remembers the
// owner and the check-in date).
const stay = matchStayForRefund(Number(rangeMatch[1]), startMonthIdx + 1, Number(rangeMatch[3]), endMonthIdx + 1);
const listing = stay ? data.airbnbListings.find((l) => l.id === stay.listingId) : null;
let ownerKey = listing ? ownerKeyFor(listing) : '';
let label = listing ? listing.label : '';
if (!ownerKey) {
const canc = cancellationFor(guestName, Number(rangeMatch[1]), startMonthIdx + 1);
if (canc) { ownerKey = canc.ownerKey; label = canc.note; }
}
if (!ownerKey) {
const p = {
id: m.id, guest: guestName, amount, sentOn, range: rangeMatch[0].trim(), listingId: listing ? listing.id : '',
why: listing ? `"${listing.label || 'the listing'}" has no owner set` : 'no single stay with those dates is on file',
};
problems.push(p);
mappable.push(p);
continue;
}
if (postRefundRow({ ownerKey, amount, sentOn, guest: guestName, messageId: m.id, fallbackNote: label, listing })) posted++;
seen.add(m.id);
}
data.prefs.airbnbRefundsDone = [...seen];
// Replaced wholesale each sync: what's still unposted is exactly what the
// Airbnb panel offers to map by hand.
data.prefs.airbnbRefundsPending = mappable;
queueSave();
return { posted, problems };
}

// Fills in the booking code on stays that were named before it was captured.
// Same confirmation emails; a stay is matched on its arrival day and month
// only when exactly one code-less stay arrives then (never guessed between
// candidates), and only that one email's body is fetched.
async function backfillConfirmationCodes() {
const need = () => data.airbnbReservations.filter((r) => isLiveStay(r) && !r.confirmationCode && (r.source || 'ics') === 'ics' && r.checkout >= todayStr());
if (!need().length || !(await canAttemptGoogleAction())) return { codes: 0 };
const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
let sections;
try {
sections = await guestMail(fetchMailSearches, GUEST_NAME_SEARCH_LIMIT);
} catch (err) {
console.error('Booking-code email search failed:', err);
return { codes: 0 };
}
let codes = 0;
for (const m of sections[0]?.messages || []) {
const subjectMatch = GUEST_NAME_SUBJECT_RE.exec(String(m.subject || '').trim());
const arrival = subjectMatch && parseArrivalDayMonth(subjectMatch[2]);
if (!arrival) continue;
const candidates = need().filter((r) => {
const d = new Date(`${r.checkin}T00:00:00`);
return d.getDate() === arrival.day && d.getMonth() + 1 === arrival.month;
});
if (candidates.length !== 1) continue;
try {
const detail = await getMessageDetail(m.id);
const code = confirmationCodeFrom(`${detail.bodyText || ''} ${detail.bodyHtml || ''}`);
// A code is one booking's: never put it on a second stay.
if (code && !data.airbnbReservations.some((r) => r.id !== candidates[0].id && r.confirmationCode === code)) { candidates[0].confirmationCode = code; codes++; applyGuestCount(candidates[0], detail.bodyText || ''); }
} catch (err) {
console.error('Reading a booking email for its code failed:', err);
}
}
if (codes) queueSave();
return { codes };
}

// One-off (owner-requested, 16 Nov): guest counts for stays that already had a code and name, so the
// code backfill above never re-read them. Same confirmation emails; a body is fetched only when some
// stay missing a count arrives on that email's day and month, and the email's booking code then
// picks the stay (by date only when exactly one candidate has no code to compare). Never overwrites.
async function backfillGuestCounts({ max = 150 } = {}) {
const need = () => data.airbnbReservations.filter((r) => r.guests == null && (r.source || 'ics') === 'ics' && r.checkin && r.status !== 'cancelled');
if (!need().length || !(await canAttemptGoogleAction())) return { filled: 0, read: 0, missing: need().length };
const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
const sections = await guestMail(fetchMailSearches, max);
let filled = 0;
let read = 0;
for (const m of sections[0]?.messages || []) {
const sm = GUEST_NAME_SUBJECT_RE.exec(String(m.subject || '').trim());
const arrival = sm && parseArrivalDayMonth(sm[2]);
if (!arrival) continue;
const candidates = need().filter((r) => { const d = new Date(`${r.checkin}T00:00:00`); return d.getDate() === arrival.day && d.getMonth() + 1 === arrival.month; });
if (!candidates.length) continue;
try {
const detail = await getMessageDetail(m.id);
read++;
const body = detail.bodyText || '';
const code = confirmationCodeFrom(`${body} ${detail.bodyHtml || ''}`);
const byCode = code ? candidates.find((r) => r.confirmationCode === code) : null;
const target = byCode || (candidates.length === 1 && (!code || !candidates[0].confirmationCode) ? candidates[0] : null);
if (target && applyGuestCount(target, body)) filled++;
} catch (err) {
console.error('Reading a booking email for its guest count failed:', err);
}
}
if (filled) queueSave();
return { filled, read, missing: need().length };
}

// Party sizes for the earnings-export rows (data.airbnbEarnings), which the booking evaluator needs to take Airbnb's
// extra-guest charge out of each past payout. Most rows belong to stays that exist only as Letting income entries, so
// neither backfill above ever reads their emails. Each row carries its booking code, and the "Reservation confirmed"
// email carries it too: Gmail is searched for up to 20 codes at a time, each email found is read once, and the count
// is put on the row whose code it carries (`guests`, `guestDetail`). A row whose stay already has a count, or that was
// searched before and found nothing (`guestsCheckedOn`; an email may be in another owner's inbox), isn't searched
// again. Never overwrites.
async function backfillEarningGuests({ maxRows = 60 } = {}) {
const known = new Set((data.airbnbReservations || []).filter((r) => r.confirmationCode && r.guests != null).map((r) => r.confirmationCode));
const need = (data.airbnbEarnings || []).filter((e) => String(e.type).toLowerCase() === 'reservation' && /^HM[A-Z0-9]+$/.test(e.confirmationCode || '') && e.guests == null && !e.guestsCheckedOn && !known.has(e.confirmationCode)).slice(0, maxRows);
if (!need.length || !(await canAttemptGoogleAction())) return { filled: 0, searched: 0 };
const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
const byCode = new Map(need.map((e) => [e.confirmationCode, e]));
let filled = 0;
const today = todayStr();
for (let i = 0; i < need.length; i += 20) {
const batch = need.slice(i, i + 20);
let sections;
try {
sections = await fetchMailSearches([{ kind: 'query', value: `from:airbnb subject:"Reservation confirmed" {${batch.map((e) => `"${e.confirmationCode}"`).join(' ')}}`, maxDays: 0, maxEvents: 40 }], 40);
} catch (err) {
console.error('Party-size email search failed:', err);
return { filled, searched: i };
}
for (const m of sections[0]?.messages || []) {
try {
const detail = await getMessageDetail(m.id);
const body = detail.bodyText || '';
const row = byCode.get(confirmationCodeFrom(`${body} ${detail.bodyHtml || ''}`));
const g = row && row.guests == null ? guestCountFrom(body) : null;
if (g) { row.guests = g.guests; if (g.guestDetail) row.guestDetail = g.guestDetail; filled++; }
} catch (err) {
console.error('Reading a confirmation email for its party size failed:', err);
}
}
batch.forEach((e) => { if (e.guests == null) e.guestsCheckedOn = today; });
}
queueSave();
return { filled, searched: need.length };
}

// Booking dates for stays that have none. Every "Reservation confirmed - Name arrives 27 Nov"
// email is dated the day the booking was made, and its subject names the arrival day and month,
// so an old stay can be dated from the inbox without opening a single message: the arrival
// date is the first one on or after the email's date with that day and month, and a stay is
// dated only when exactly one stay with that check-in (and a matching first name) fits. Once a
// day at most, since it reads the whole history.
async function backfillBookingDates() {
const todayKey = todayStr();
if (data.prefs.airbnbBookingDatesCheckedOn === todayKey) return { dates: 0 };
const need = () => data.airbnbReservations.filter((r) => !r.confirmedOn && (r.source || 'ics') === 'ics' && r.checkin);
// Older stays that exist only as an income entry in Letting income (no stay record): the entry
// carries the check-in (or the nights to count back from its date) and the guest in its note.
const liveIds = new Set(data.airbnbReservations.map((r) => r.id));
const ledgerCheckin = (e) => e.startDate || e.checkin || (Number(e.nights) > 0 && e.date ? dateStrAdd(e.date, -Number(e.nights)) : '');
const needLedger = () => (data.lettingLedger || []).filter((e) => !e.bookedOn && (e.kind === 'earned' || e.kind === 'cancellation' || (e.kind === 'accrual' && !liveIds.has(e.reservationId))) && ledgerCheckin(e));
if ((!need().length && !needLedger().length) || !(await canAttemptGoogleAction())) return { dates: 0 };
const { fetchMailSearches } = await import('../googlemail.js');
let sections;
try {
sections = await guestMail(fetchMailSearches, 150);
} catch (err) {
console.error('Booking-date email search failed:', err);
return { dates: 0 };
}
const iso = (y, mo, d) => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const ascii = (t) => !/[^\x00-\x7F]/.test(t);
let dates = 0;
for (const m of sections[0]?.messages || []) {
const sm = GUEST_NAME_SUBJECT_RE.exec(String(m.subject || '').trim());
const arrival = sm && parseArrivalDayMonth(sm[2]);
const sent = new Date(m.date);
if (!arrival || Number.isNaN(sent.getTime())) continue;
const booked = sent.toISOString().slice(0, 10);
let arrivalDate = iso(sent.getUTCFullYear(), arrival.month, arrival.day);
if (arrivalDate < booked) arrivalDate = iso(sent.getUTCFullYear() + 1, arrival.month, arrival.day);
const first = sm[1].trim().split(/\s+/)[0].toLowerCase();
const fits = (r) => !r.guestName || !ascii(r.guestName) || !ascii(first) || r.guestName.toLowerCase().startsWith(first);
const candidates = need().filter((r) => r.checkin === arrivalDate && fits(r));
if (candidates.length === 1) { candidates[0].confirmedOn = booked; dates++; continue; }
if (candidates.length) continue;
// An income entry's note is "room, guest" for a stay charged by the app, or just the guest.
const entryFits = (e) => { const g = String(e.note || '').split(', ').pop().trim().toLowerCase(); return !g || !ascii(g) || !ascii(first) || g.startsWith(first) || g.includes(first); };
const entries = needLedger().filter((e) => ledgerCheckin(e) === arrivalDate && entryFits(e));
if (entries.length === 1) { entries[0].bookedOn = booked; dates++; }
}
data.prefs.airbnbBookingDatesCheckedOn = todayKey;
queueSave();
return { dates };
}

// Runs the search and fills in whatever it can match; never touches a
// reservation that already has a name. A non-Latin name (the common case
// this exists for) is romanized via ai.js -- only when actually needed,
// same "check before spending an AI call" discipline the Chrome
// LanguageDetector pre-check in tinderimport.js uses ahead of
// translateText. The original script is kept in notes (appended, not
// overwriting anything already there) so the romanization can be
// double-checked against it rather than trusted blind.
//
// The payout ("You earn £X.XX") rides along on the SAME email, but isn't
// in the subject -- the search above only fetches metadata (cheap, fine
// for 25 messages at once), so a matched reservation gets ONE extra
// format=full fetch for its own body, not all of them up front.
async function syncGuestNamesFromEmail() {
const pending = data.airbnbReservations.filter((r) => isLiveStay(r) && !r.guestName && r.checkout >= todayStr());
if (!pending.length || !(await canAttemptGoogleAction())) return { filled: 0 };

const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
let sections;
try {
sections = await guestMail(fetchMailSearches, GUEST_NAME_SEARCH_LIMIT);
} catch (err) {
console.error('Guest-name email search failed:', err);
return { filled: 0, error: err.message || String(err) };
}

let filled = 0;
let romanizeFailed = 0;
let incomeFilled = 0;
for (const m of sections[0]?.messages || []) {
const subjectMatch = GUEST_NAME_SUBJECT_RE.exec(String(m.subject || '').trim());
if (!subjectMatch) continue;
const rawName = subjectMatch[1].trim();
const arrival = parseArrivalDayMonth(subjectMatch[2]);
if (!rawName || !arrival) continue;
const reservation = matchReservationForArrival(arrival.day, arrival.month);
if (!reservation) continue;

// One body fetch per matched reservation serves every extraction below.
// Never blocks the name fill this function exists for -- the party size and
// the payout are bonus extractions on top of it (the payout is typeable by
// hand same as always).
let bodyText = '';
let linkText = ''; // body plus the HTML part, which still has the links the stripped text loses
try {
const detail = await getMessageDetail(m.id);
bodyText = detail.bodyText || '';
linkText = `${bodyText} ${detail.bodyHtml || ''}`;
} catch (err) {
console.error('Reading the booking email body failed, skipping party size and payout:', err);
}
const emailCode = confirmationCodeFrom(linkText);
// A booking code belongs to exactly one booking. The match above is only by
// arrival day, so when this email's code is already on another stay (the
// same booking showing on a second listing's calendar), it is not this
// stay's email: skip it rather than copy another booking's name and payout.
if (emailCode && data.airbnbReservations.some((r) => r.id !== reservation.id && r.confirmationCode === emailCode)) continue;

let name = rawName;
if (/[^\x00-\x7F]/.test(rawName)) {
try {
const { romanizeName } = await import('../ai.js');
name = (await romanizeName(rawName)) || rawName;
} catch (err) {
// Falls back to the raw script rather than leaving the reservation
// unfilled -- still findable, still better than nothing -- but this
// used to fail SILENTLY (console.error only), so "why is this
// showing the raw name" had no visible answer. Most likely cause:
// the Anthropic key lives in device-LOCAL settings (never synced,
// state.js's own LOCAL_SETTINGS_KEY comment), so a device that ran
// Sync without ever having a key entered on IT specifically hits
// MissingKeyError here even though another device has one set.
console.error('Guest-name romanization failed, using the raw name:', err);
romanizeFailed++;
}
}
const romanized = name !== rawName;
if (!reservation.confirmationCode) reservation.confirmationCode = emailCode;
const extra = extraGuestsFrom(bodyText);
// A name already naming two people ("Ben & Sam") needs no marker.
if (extra > 0 && !/[&+]|\band\b/i.test(name)) name = `${name} +${extra}`;
reservation.guestName = name;
applyGuestCount(reservation, bodyText);
// The confirmation email's own date is when this was booked (not paid -- that
// can land much later). The earliest one wins, so a later change email
// can't move it. Feeds the booking-pace chart on Letting income.
const bookedDate = new Date(m.date);
if (!Number.isNaN(bookedDate.getTime())) {
const day = bookedDate.toISOString().slice(0, 10);
if (!reservation.confirmedOn || day < reservation.confirmedOn) reservation.confirmedOn = day;
}
if (romanized) {
reservation.notes = reservation.notes ? `${reservation.notes} · Booking name: ${rawName}` : `Booking name: ${rawName}`;
}
if (reservation.income == null) {
const payoutMatch = PAYOUT_RE.exec(bodyText);
if (payoutMatch) {
reservation.income = Number(payoutMatch[1].replace(/,/g, ''));
// The booking email's own date is when the guest paid -- the month a
// capped owner's monthly limit counts this stay in (see letting.js).
const paid = new Date(m.date);
if (!reservation.paidOn && !Number.isNaN(paid.getTime())) reservation.paidOn = paid.toISOString().slice(0, 10);
incomeFilled++;
}
}
filled++;
}
if (filled) queueSave();
return { filled, romanizeFailed, incomeFilled };
}

// ---- Google Calendar push -------------------------------------------------

// Two distinct jobs, in order: (1) never re-push a reservation this
// feature already pushed (reservation.googleEventId is a real fact once
// set, not a hopeful flag), (2) before creating anything new, search for
// an event the user already typed into Google Calendar by hand and adopt
// it instead -- see the Settings note on renaming manual entries to
// include the listing's prefix, which is what makes this search
// possible at all (Google's `q` is a general text search, no per-field
// match). Never auto-picks between multiple candidates -- same
// never-auto-merge discipline the duplicate-connection finder uses.
// The last Push message per reservation. A live-sync merge re-renders this
// list every few seconds and a re-render empties the status span, so a
// failure (blocked sign-in popup, no calendar picked) vanished before it could
// be read and Push looked like it did nothing. Kept here and redrawn with the row.
const pushNotes = new Map();
function pushStatusFor(id, fallbackEl) {
const el = () => document.querySelector(`[data-airbnb-push-status="${id}"]`) || fallbackEl;
return {
set textContent(v) { pushNotes.set(id, { t: v }); el().textContent = v; },
set innerHTML(v) { pushNotes.set(id, { h: v }); el().innerHTML = v; },
};
}
function pushNoteHtml(r) {
const n = !r.googleEventId && pushNotes.get(r.id);
return n ? (n.h !== undefined ? n.h : escapeHtml(n.t)) : '';
}

async function pushReservation(reservation, statusEl) {
const out = pushStatusFor(reservation.id, statusEl);
const listing = data.airbnbListings.find((l) => l.id === reservation.listingId);
if (!listing) return;
// The stay already has its event (pushed here or on another device) but this row was drawn before that
// arrived: redraw it, or the Push button sits there for good.
if (reservation.googleEventId) { pushNotes.delete(reservation.id); renderAirbnb(); return; }
// An expired token can only be renewed through a popup, and browsers
// only allow that straight after a click -- so ask for it here, first
// thing, rather than deep inside the first Calendar call (where the
// popup was being blocked and Push just failed).
if (!isSignedIn()) {
out.textContent = 'Signing in to Google…';
try { await signIn(); } catch (err) { out.textContent = `Couldn't sign in to Google: ${err.message || err}`; return; }
}
if (!(await canAttemptGoogleAction())) { out.textContent = 'Sign in to Google at the top of Overview first.'; return; }
if (!hasCalendarWrite()) { out.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in.'; return; }
const calendarId = data.prefs.airbnbCalendarId;
if (!calendarId) { out.textContent = 'Pick which calendar to push to, next to Sync, first.'; return; }

out.textContent = 'Checking…';
const title = `${listing.prefix || listing.label} — ${reservation.guestName || 'Guest'}`;
const description = [listing.label, reservation.notes].filter(Boolean).join(' — ');
try {
const candidates = listing.prefix
? await findEvents(calendarId, {
timeMin: `${dateStrAdd(reservation.checkin, -2)}T00:00:00Z`,
timeMax: `${dateStrAdd(reservation.checkout, 2)}T00:00:00Z`,
q: listing.prefix,
})
: [];
// Same exclusive-end correction as the external scan (eventDayRange),
// so a hand-typed ALL-DAY event's dates compare fairly against
// Google's own exclusive end.
// Events another reservation has already claimed are never adopted again --
// two reservations sharing one event id is the exact bug verifyPushedEvents
// exists to undo.
const claimed = new Set(data.airbnbReservations.filter((r) => r.id !== reservation.id && r.googleEventId).map((r) => r.googleEventId));
// The listing prefix is in the search, so every candidate is already this
// listing's; the check-in and check-out dates decide which is THIS stay.
// Any number of other events nearby (back-to-back guests, a cleaner's
// entry) no longer blocks a push: only an exact date match is adopted.
const exact = candidates.filter((e) => {
const range = eventDayRange(e);
return !claimed.has(e.id) && range.checkin === reservation.checkin && range.checkout === reservation.checkout;
});
const match = exact[0] || null;
const near = candidates.filter((e) => !claimed.has(e.id) && e !== match);
// Adopted only on an EXACT date match -- confirmed live as a real bug,
// not a hypothetical one: adopting the one same-prefix candidate
// REGARDLESS of how much its dates differed once silently linked a
// DIFFERENT, already-pushed booking's event to this reservation (two
// back-to-back guests on the same listing, the later one's event
// falling inside the earlier reservation's own +-2 day search window)
// -- "Pushed ✓" kept showing for a reservation whose real event, on
// Calendar, belonged to someone else's stay entirely. A near-miss is
// surfaced in the create branch below instead of acted on blind.
// Live sync can replace every record in `data` while the network calls
// above are in flight (a pull or merge swaps in fresh objects), leaving
// `reservation` pointing at a detached copy -- writing the event id onto
// that copy is silently lost, so the row kept saying "Push" even though
// the event now existed in Calendar. Always write to the live record.
const live = () => data.airbnbReservations.find((r) => r.id === reservation.id) || reservation;
if (match) {
const target = live();
target.googleEventId = match.id;
target.googleCalendarId = calendarId;
out.textContent = exact.length > 1
? `Matched an existing "${match.summary}" event — adopted, nothing new created. ${exact.length} events share these exact dates; the others were left alone.`
: `Matched an existing "${match.summary}" event — adopted, nothing new created.`;
} else {
// A same-day visit (the sprinkler service) has no stay to put check-in
// and check-out times on -- 15:00 to 11:00 the same day ends before it
// starts, which Google refuses with a 400. It goes in as an all-day event.
const sameDay = reservation.checkin === reservation.checkout;
const created = await createEvent(calendarId, sameDay
? { title, description, date: reservation.checkin }
: {
title, description,
date: reservation.checkin, endDate: reservation.checkout,
startTime: CHECKIN_TIME, endTime: CHECKOUT_TIME,
});
const target = live();
target.googleEventId = created.id;
target.googleCalendarId = calendarId;
// A duplicate on the calendar is cheap to delete; a stay missing from it
// isn't, so a near-miss never blocks the push -- it is just mentioned.
out.textContent = near.length
? `Pushed as a new event. ${near.length} nearby event${near.length === 1 ? '' : 's'} mention "${listing.prefix}" but ${near.length === 1 ? "its dates don't" : "their dates don't"} match this stay exactly (${near.slice(0, 3).map((e) => { const r = eventDayRange(e); return `${r.checkin} → ${r.checkout}`; }).join(', ')}), so none was adopted.`
: 'Pushed.';
}
// The row itself now shows it is on the calendar; a kept note would reappear beside Push if the link is later cleared.
pushNotes.delete(reservation.id);
queueSave();
renderAirbnb();
// A stay now on the calendar changes what the free nights ahead are worth: re-run the two-month projection.
if (reservation.checkout >= todayStr()) import('./bookingprojection.js').then((m) => m.refreshProjection());
} catch (err) {
out.textContent = `Couldn't push: ${err.message || err}`;
}
}

// "Pushed ✓" used to mean only "a create call once succeeded" -- reported
// directly as misleading once a booking's own event had genuinely
// vanished from Calendar (deleted by hand, or any other reason outside
// this app) while the dashboard kept showing Pushed forever, since
// nothing ever checked back. Re-verifies every upcoming pushed
// reservation's event still actually exists, and reverts it to "needs
// pushing" (clearing googleEventId/googleCalendarId, so
// pushReservation's own `if (reservation.googleEventId) return` no
// longer blocks a re-push) if it doesn't.
//
// Also catches a real, confirmed-live conflict: pushReservation's own
// adoption step once matched a DIFFERENT, already-pushed booking's
// event (same listing, dates inside this one's own +-2 day search
// window -- an ordinary case for back-to-back guests), silently
// linking two different reservations to ONE event. That's detected for
// free, with no network call, by simply noticing two reservations
// claiming the SAME googleEventId -- unambiguous, since an id can only
// really belong to one of them.
//
// Deliberately does NOT clear a UNIQUELY-claimed event just because its
// dates no longer match the reservation's own -- confirmed live as a
// real false positive otherwise, on an entirely different legitimate
// case: an all-day event's end date is exclusive on Calendar but
// eventDayRange() (correctly, for display) corrects that back to an
// INCLUSIVE last night, while a reservation's own `checkout` field
// stays exclusive -- comparing the two directly is comparing different
// conventions and is off by a day for every genuinely-correct all-day
// pushed/adopted event, not just a wrong one. A booking's dates can
// also legitimately change after it was pushed (an ICS-synced
// extension) with nobody re-pushing yet -- the event is still truly
// ITS OWN, just stale, and this app has no way to update an existing
// event's dates, so the right move is leaving the link alone, not
// abandoning it and letting a re-push create a duplicate beside it.
// Scoped to upcoming reservations only (checkout >= today) -- a past
// stay's event disappearing or drifting changes nothing worth
// re-pushing for.
async function verifyPushedEvents() {
const candidates = data.airbnbReservations.filter((r) => r.googleEventId && r.googleCalendarId && r.checkout >= todayStr());
const byEventId = new Map();
candidates.forEach((r) => {
if (!byEventId.has(r.googleEventId)) byEventId.set(r.googleEventId, []);
byEventId.get(r.googleEventId).push(r);
});
let missing = 0;
let named = 0;
for (const [eventId, group] of byEventId) {
let event;
try {
event = await getEvent(group[0].googleCalendarId, eventId);
} catch (err) {
// A real fetch failure (network, auth) says nothing about whether
// the event still exists -- left alone rather than wrongly
// un-pushing a booking just because this one check failed.
console.error(`Verifying the calendar event ${eventId} failed:`, err);
continue;
}
const gone = !event || event.status === 'cancelled';
if (group.length > 1) {
// A real conflict: clear it for every reservation except the one
// (if any) whose own dates actually match the event's real ones.
const range = gone ? null : eventDayRange(event);
// Writes go to the live records, looked up again by id: a sync can
// swap in fresh objects during the awaits above (see pushReservation).
const liveOf = (r) => data.airbnbReservations.find((x) => x.id === r.id);
group.forEach((r) => {
const keeps = !gone && range.checkin === r.checkin && range.checkout === r.checkout;
const t = liveOf(r);
if (!keeps && t) { t.googleEventId = ''; t.googleCalendarId = ''; missing++; }
});
} else if (gone) {
const t = data.airbnbReservations.find((x) => x.id === group[0].id);
if (t) { t.googleEventId = ''; t.googleCalendarId = ''; missing++; }
calendarDrift.delete(group[0].id);
} else {
// O3: a uniquely-claimed live event is still left linked, but if its dates differ from the stay's
// the difference is remembered (memory only) so the row can show it and offer "Update calendar event".
const range = eventDayRange(event);
const r0 = data.airbnbReservations.find((x) => x.id === group[0].id) || group[0];
// The event was written by pushReservation as "<prefix> — <guest name>", so a stay whose name has gone
// blank since (confirmed live: three stays with "ES-L — Guest Name" etc. on the calendar and no name in
// the dashboard) takes it back from there. Only fills a blank, never overwrites, and skips the
// "Guest" placeholder a stay pushed without a name gets.
if (!r0.guestName) {
const listing = (data.airbnbListings || []).find((l) => l.id === r0.listingId);
const name = listing ? externalNameFromSummary(event.summary, listing.prefix || listing.label) : '';
if (name && name !== 'Guest' && name !== event.summary) { r0.guestName = name; named++; }
}
if (range.checkin !== r0.checkin || range.checkout !== r0.checkout) {
calendarDrift.set(r0.id, { eventId, calendarId: r0.googleCalendarId, checkin: range.checkin, checkout: range.checkout, allDay: !!event.start?.date });
} else calendarDrift.delete(r0.id);
}
}
if (missing || named) queueSave();
return { checked: candidates.length, missing, drifted: calendarDrift.size, named };
}

// Populates the calendar picker from the real Google Calendar list.
// Confirmed live: calling this once at page load (the original design
// here) silently did nothing most of the time -- Google's silent
// reconnect is async and often hasn't resolved that early, so
// canAttemptGoogleAction() said no and this gave up for good, with no
// error and no retry. Now called both on every Sync click (by then
// sign-in has had time to settle) and lazily the moment the dropdown
// itself is opened (belt and braces for whichever comes first), and
// failures actually say why instead of leaving an unexplained empty
// picker.
// `silent` skips writing to the shared sync-status span -- used by the
// Sync click handler, which has its own, more relevant result text to
// show there (a calendar-picker sign-in nudge shouldn't clobber "Synced
// just now."); the initial load and the on-focus retry below have
// nothing competing for that span, so they show it directly.
async function loadAirbnbCalendarOptions({ silent } = {}) {
const select = document.getElementById('airbnb-push-calendar');
const status = document.getElementById('airbnb-sync-status');
if (!select) return;
if (!(await canAttemptGoogleAction())) {
if (!silent && status) status.textContent = 'Sign in to Google at the top of Overview to enable "Push to…".';
return;
}
if (!hasCalendarWrite()) {
if (!silent && status) status.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in, to enable "Push to…".';
return;
}
try {
const list = await listCalendars();
const current = data.prefs.airbnbCalendarId;
select.innerHTML = '<option value="">Push to…</option>'
+ list.map((c) => `<option value="${escapeHtml(c.id)}"${c.id === current ? ' selected' : ''}>${escapeHtml(c.summary || '(untitled)')}</option>`).join('');
} catch (err) {
console.error('Could not load calendars for the Airbnb push picker:', err);
if (!silent && status) status.textContent = `Couldn't load your Google Calendars: ${err.message || err}`;
}
}

function initAirbnbSync() {
const btn = document.getElementById('airbnb-sync-btn');
const status = document.getElementById('airbnb-sync-status');
if (!btn) return;
btn.addEventListener('click', async () => {
if (!data.airbnbListings.length) { status.innerHTML = 'Add a listing in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#airbnb-listings">Settings</span> first.'; return; }
btn.disabled = true;
// Seven named steps, so the tray shows which one is running and an ETA.
// Results land in the bookings list here and on the Planner stripes;
// payouts posted from emails land in Letting income (named in the result).
const t = track({
id: 'airbnb-sync', label: 'Airbnb sync', hint: '30-90 seconds', leave: 'stops', mirror: 'airbnb-sync-status',
retry: () => btn.click(),
where: [
{ tab: 'property', target: '#airbnb-panel', label: 'Airbnb bookings' },
{ tab: 'planner', target: '#planner-panel', label: 'Planner stripes' },
],
});
guestMailMemo = new Map();
try {
const STEPS = 8;
const blocksBefore = JSON.stringify(data.airbnbBlocks || []);
// The stays still ahead, as the projection sees them: a new, cancelled or re-dated stay (guests amend roughly one
// booking in 10-20) changes which nights are free just as a block does.
const staysAheadKey = () => { const t = todayStr(); return (data.airbnbReservations || []).filter((r) => r && r.checkout >= t).map((r) => `${r.id}|${r.listingId}|${r.checkin}|${r.checkout}|${r.status || ''}`).sort().join(','); };
const staysBefore = staysAheadKey();
// Must run BEFORE syncAllAirbnbListings -- that's the step that drops
// a cancelled reservation from data.airbnbReservations entirely (it's
// no longer in the feed), so this needs the record to still exist to
// match a cancellation email against it.
const canAttempt = await canAttemptGoogleAction();
t.step(0, STEPS, 'Reading cancellation emails…');
const cancelResult = await syncCancellationsFromEmail();
// Same ordering reason as the cancellation sync just above -- a refund
// is matched to a reservation by its stated check-in/check-out range,
// which needs the record to still be on file.
t.step(1, STEPS, 'Reading guest refund emails…');
const refundResult = await syncRefundsFromEmail();
t.step(2, STEPS, 'Fetching each listing’s calendar feed…');
await syncAllAirbnbListings();
// After the ICS sync, not before -- a reservation the feed just
// removed as genuinely cancelled is gone from data.airbnbReservations
// by now, so there's nothing left here to waste a calendar lookup on.
t.step(3, STEPS, 'Checking pushed calendar events still exist…');
const verifyResult = await verifyPushedEvents();
t.step(4, STEPS, 'Reading cleaner events…');
await syncCleanerEvents();
t.step(5, STEPS, 'Reading hand-typed external bookings…');
await syncExternalBookings();
t.step(6, STEPS, 'Reading booking confirmation emails for guest names…');
const guestResult = await syncGuestNamesFromEmail();
await backfillConfirmationCodes();
const dateResult = await backfillBookingDates();
// Party sizes for the earnings-export rows (the booking evaluator's extra-guest charge).
await backfillEarningGuests().catch((err) => console.error('Party-size backfill failed:', err));
// Booking requests and enquiries (the booking evaluator's demand data), after the stays
// above, so a request whose stay was just confirmed is matched to it.
const requestsMod = await import('./bookingrequests.js');
await requestsMod.syncBookingRequestsFromEmail();
requestsMod.renderBookingRequests();
t.step(7, STEPS, 'Reading guest review emails…');
const reviewResult = await import('./airbnbreviews.js').then((m) => m.syncReviewsFromEmail());
renderAirbnb();
// Nights newly blocked (or unblocked) on Airbnb, or a stay added, cancelled or moved, change which nights are free:
// redo the projection and redraw the timeline.
if (JSON.stringify(data.airbnbBlocks || []) !== blocksBefore || staysAheadKey() !== staysBefore) {
import('./bookingprojection.js').then((m) => m.refreshProjection()).finally(() => import('./lettingoccupancy.js').then((o) => o.renderLettingOccupancy())).catch(() => {});
}
loadAirbnbCalendarOptions({ silent: true });
// Stripes live on the Planner tab -- dynamic import avoids a static
// import cycle, since planner.js itself statically imports
// airbnbSegmentsForDay from this file. Same pattern connections.js/
// nudges.js already use to reach travel.js/planner.js.
const { renderPlanner } = await import('./planner.js');
renderPlanner();
const failed = data.airbnbListings.filter((l) => data.airbnbSyncStatus[l.id] && !data.airbnbSyncStatus[l.id].ok);
if (!failed.length) {
const guestNote = guestResult.filled
? ` Filled in ${guestResult.filled} guest name${guestResult.filled === 1 ? '' : 's'} from email${guestResult.romanizeFailed ? ` (${guestResult.romanizeFailed} left in the original script — add an Anthropic key on THIS device in ${MISSING_KEY_LINK_HTML} to romanize ${guestResult.romanizeFailed === 1 ? 'it' : 'them'})` : ''}${guestResult.incomeFilled ? `, ${guestResult.incomeFilled} with the payout too` : ''}.`
: '';
const reviewNote = reviewResult.rated || reviewResult.written
? ` Read ${reviewResult.rated ? `${reviewResult.rated} guest rating${reviewResult.rated === 1 ? '' : 's'}` : ''}${reviewResult.rated && reviewResult.written ? ' and ' : ''}${reviewResult.written ? `${reviewResult.written} review${reviewResult.written === 1 ? '' : 's'} with no rating shown` : ''} from email (<span class="inline-goto-link" data-goto-tab="property" data-goto-target="#letting-panel">Superhost assessment</span>).`
: '';
const dateNote = dateResult.dates ? ` Dated ${dateResult.dates} older booking${dateResult.dates === 1 ? '' : 's'} from their confirmation emails (the Nights booked chart uses it).` : '';
const cancelNote = cancelResult.posted
? ` Posted ${cancelResult.posted} cancellation payout${cancelResult.posted === 1 ? '' : 's'} to <span class="inline-goto-link" data-goto-tab="property" data-goto-target="#letting-panel">Letting income</span>.`
: '';
const refundNote = refundResult.posted
? ` Posted ${refundResult.posted} guest refund${refundResult.posted === 1 ? '' : 's'} to <span class="inline-goto-link" data-goto-tab="property" data-goto-target="#letting-panel">Letting income</span>.`
: '';
const refundProblems = refundResult.problems || [];
const refundProblemNote = refundProblems.length
? ` ${refundProblems.length} guest refund${refundProblems.length === 1 ? '' : 's'} couldn't be posted: ${refundProblems.map((p) => `${escapeHtml(p.guest)} (${escapeHtml(p.why)})`).join('; ')}.${refundProblems.some((p) => p.listingId) ? ' Set the owner in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#airbnb-listings">Settings</span> and Sync again.' : ''}`
: '';
const verifyNote = verifyResult.missing
? ` ${verifyResult.missing} booking${verifyResult.missing === 1 ? "'s calendar event wasn't" : "s' calendar events weren't"} actually there any more — marked as needing a push again.`
: "";
const driftNote = verifyResult.drifted ? ` ${verifyResult.drifted} pushed stay${verifyResult.drifted === 1 ? " has" : "s have"} dates that differ from ${verifyResult.drifted === 1 ? "its" : "their"} Google Calendar event — see the flagged row${verifyResult.drifted === 1 ? "" : "s"} below.` : "";
const namedNote = verifyResult.named ? ` ${verifyResult.named} stay${verifyResult.named === 1 ? "'s" : "s'"} missing guest name${verifyResult.named === 1 ? " was" : "s were"} restored from ${verifyResult.named === 1 ? "its" : "their"} Google Calendar event.` : "";
const unownedNote = cancelResult.unowned
? ` ${cancelResult.unowned} cancellation payout${cancelResult.unowned === 1 ? "" : "s"} not posted: the listing has no owner. Set one in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#airbnb-listings">Settings → Airbnb listings</span> and Sync again.`
: "";
const signedOutNote = canAttempt ? "" : " Signed out of Google: guest names, cancellations, refunds and cleaner events were not checked.";
// Steps that finished but reported an error used to read as "Synced just now."
const stepErrors = [['cancellation emails', cancelResult], ['refund emails', refundResult], ['guest names', guestResult], ['guest review emails', reviewResult]]
.filter(([, r]) => r && r.error).map(([name, r]) => `${name} (${escapeHtml(String(r.error))})`);
if (data.airbnbCleanerSyncStatus && data.airbnbCleanerSyncStatus.ok === false) stepErrors.push(`cleaner events (${escapeHtml(String(data.airbnbCleanerSyncStatus.error || 'failed'))})`);
const stepErrorNote = stepErrors.length ? ` Couldn't read: ${stepErrors.join('; ')}.` : '';
// What the feed sync actually changed, so "nothing new" is distinguishable from "did something".
const feedTotals = data.airbnbListings.reduce((n, l) => {
const s = data.airbnbSyncStatus[l.id] || {};
return { added: n.added + (s.added || 0), updated: n.updated + (s.updated || 0), removed: n.removed + (s.removed || 0) };
}, { added: 0, updated: 0, removed: 0 });
const feedParts = [];
if (feedTotals.added) feedParts.push(`${feedTotals.added} new booking${feedTotals.added === 1 ? '' : 's'}`);
if (feedTotals.updated) feedParts.push(`${feedTotals.updated} changed`);
if (feedTotals.removed) feedParts.push(`${feedTotals.removed} gone (cancelled or finished)`);
const feedNote = feedParts.length ? feedParts.join(', ') + '.' : 'No change to bookings.';
const message = `${feedNote}${guestNote}${reviewNote}${dateNote}${cancelNote}${unownedNote}${refundNote}${refundProblemNote}${verifyNote}${driftNote}${namedNote}${stepErrorNote}${signedOutNote}`;
const letting = [{ tab: 'property', target: '#letting-panel', label: 'Letting income' }];
const payouts = (cancelResult.posted || 0) + (refundResult.posted || 0);
// Payouts were posted to the ledger: refresh the Letting panel (and the loans that read it) now, not on reload.
if (payouts) import('./letting.js').then((m) => m.renderLetting()).catch(() => {});
if (stepErrors.length || !canAttempt) t.fail(message, { html: true, where: [{ tab: 'property', target: '#airbnb-panel', label: 'Airbnb bookings' }] });
else if (!feedParts.length && !guestResult.filled && !payouts && !reviewResult.rated && !reviewResult.written) t.zero(message, { html: true });
else t.done(message, { html: true, where: [{ tab: 'property', target: '#airbnb-panel', label: 'Airbnb bookings' }, { tab: 'planner', target: '#planner-panel', label: 'Planner stripes' }, ...(payouts ? letting : [])] });
} else {
// The actual error, right here -- not just a count pointing at devtools
// most people never open. Every failed listing likely has the SAME
// cause (an unconfigured/undeployed ics-proxy.php, a wrong secret), so
// showing just the first one's real message is more useful than a
// generic "N failed", not less informative.
const first = data.airbnbSyncStatus[failed[0].id];
// Counted against the listings that actually HAVE a feed, not every
// listing -- a feed-less one was never attempted, so "1 of 4 failed"
// when only two have feeds reads as a worse result than it is.
const withFeeds = data.airbnbListings.filter((l) => l.icsUrl).length;
t.fail(`Synced, but ${failed.length} of ${withFeeds} listing${failed.length === 1 ? '' : 's'} with a feed failed: ${first.error}`, { where: [{ tab: 'settings', target: '#airbnb-listings', label: 'Airbnb listings settings' }] });
}
} catch (err) {
t.fail(`Couldn't sync: ${err.message || err}`);
console.error('Airbnb sync failed:', err);
} finally {
guestMailMemo = null;
btn.disabled = false;
}
});
loadAirbnbCalendarOptions();
const pushAllBtn = document.getElementById('airbnb-push-all-btn');
if (pushAllBtn) pushAllBtn.addEventListener('click', () => pushAllUnpushed());
const calSelect = document.getElementById('airbnb-push-calendar');
if (calSelect) {
// Belt and braces alongside the page-load attempt above and the
// Sync-click one -- whichever of the three actually lands after
// sign-in has settled is the one that fixes it. Not { once: true }:
// cheap enough to re-attempt every time the picker is opened, and a
// one-shot listener that fires before sign-in settles would otherwise
// use up its only try and never get another.
calSelect.addEventListener('focus', () => loadAirbnbCalendarOptions());
calSelect.addEventListener('change', () => {
data.prefs.airbnbCalendarId = calSelect.value;
updatePushAllButton();
queueSave();
});
}
}

// The last three are exported only so they can be checked directly:
// each turns a real Google Calendar event into something this file
// stores, and each was wrong in a way that stayed invisible until a
// round-trip through Google -- an end date a day out, a name silently
// dropped, a title separator nobody types. Nothing else imports them.
export { openStay, guestCountFrom, backfillGuestCounts, backfillEarningGuests, backfillBookingDates, stayChipHtml, bindStayChips, isLiveStay, notCancelled, renderAirbnb, renderAirbnbListings, initAirbnbListingsForm, initAirbnbSync, airbnbSegmentsForDay, renderAirbnbKeys, initAirbnbKeys, initKeysSettingsForm, initAirbnbAddBooking, eventDayRange, externalNameFromSummary, parseCleanerEventName, findCleanerMatch };
