// Airbnb booking requests and enquiries, read from the inbox.
//
// Two of Airbnb's host emails carry a guest's interest before anything is booked:
//   "Pending: Reservation Request at <listing title> for 27–29 Nov 2026" (Request to Book:
//     guest, "Identity verified · 30 reviews", city, the listing's rooms id, check-in/out,
//     party size, "Based on your rate of £158 per night ... your potential payout for this
//     reservation is £317", and the HM... code the confirmed stay will carry), and
//   "Enquiry for <listing title> for 27 Nov – 5 Dec 2026" (a question with dates: the same
//     guest details and the Airbnb thread id, but no payout or code).
// Since Dec 2026 enquiries arrive as "<Guest> has sent an enquiry for 18–30 Jun 2027" instead:
// no listing title in the subject, but the body now has an earnings table (nights x rate, TOTAL).
// A question about staying tonight is "Same-day enquiry for <listing title> for today until 19 November 2026".
// "Reminder:" and "RE:" copies are not matched. Any other subject the search finds is named on the
// panel (unreadEmails), so the next change of wording shows up instead of losing enquiries quietly.
//
// Each becomes a data.bookingRequests record (blankBookingRequest, state.js), including the
// ones that never became stays: that is the demand the booking evaluator calibrates
// against. Whether one became a stay is worked out here too (resolveRequestOutcomes).
import { data, queueSave, blankBookingRequest, mergeEvaluatorCopies } from '../state.js';
import { escapeHtml, todayStr, dateStrAdd } from '../utils.js';
import { canAttemptGoogleAction } from '../sync/googleauth.js';
import { nightRateRooms } from './letting.js';
import { collectStays } from './lettingoccupancy.js';
import { isUnconfirmedStay } from '../icsparse.js';
import { parseEarnings, askPayout } from './toprated.js';

const QUERY = 'from:automated@airbnb.com (subject:"Pending: Reservation Request" OR subject:"Enquiry for" OR subject:"has sent an enquiry")';
const SUBJECT_RE = /^(Pending:\s*Reservation Request at|Enquiry for)\s+(.+)\s+for\s+(\d.+)$/i;
const SENT_RE = /^(?!(?:re|fwd?|reminder)\s*:)(.+?)\s+has sent an enquiry for\s+(\d.+)$/i;
const SAME_DAY_RE = /^Same-day enquiry for\s+(.+)\s+for today until\s+(\d.+)$/i;
const COPY_RE = /^\s*(re|fwd?|reminder)\s*:/i;
// The parts of a subject we can read, or null: { kind, title, guest, dates }.
function readSubject(subject) {
  const s = String(subject || '').trim();
  const sent = SENT_RE.exec(s);
  if (sent) return { kind: 'enquiry', title: '', guest: sent[1].trim(), dates: sent[2] };
  const day = SAME_DAY_RE.exec(s);
  if (day) return { kind: 'enquiry', title: day[1].trim(), guest: '', dates: '', until: day[2] };
  const m = SUBJECT_RE.exec(s);
  return m ? { kind: /^Enquiry/i.test(m[1]) ? 'enquiry' : 'request', title: m[2].trim(), guest: '', dates: m[3] } : null;
}
// Emails the search found but that couldn't be read, by Gmail id, this session only: kept out of the
// saved data so a later build that can read them does.
const unreadEmails = new Map();
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RECENT_LIMIT = 30;
// The backfill walks back this many months, one month per search, so no single search
// asks Gmail for hundreds of messages at once.
const BACKFILL_MONTHS = 24;
const BACKFILL_WINDOW_LIMIT = 30;

const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const monthIdx = (s) => MONTHS.indexOf(String(s || '').slice(0, 3).toLowerCase());
const num = (s) => (s == null ? null : Number(String(s).replace(/,/g, '')));

// "27–29 Nov 2026", "27 Nov – 5 Dec 2026", "30 Dec 2026 – 2 Jan 2027", or with no year at
// all, in which case the stay is the next one on or after the day the email arrived.
function parseDateRange(text, receivedIso) {
const m = /^(\d{1,2})(?:\s+([a-z]+))?(?:\s+(\d{4}))?\s*[–—-]\s*(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?/i.exec(String(text || '').trim());
if (!m) return null;
const endMonth = monthIdx(m[5]);
const startMonth = m[2] ? monthIdx(m[2]) : endMonth;
if (endMonth < 0 || startMonth < 0) return null;
const received = receivedIso || todayStr();
let endYear = m[6] ? Number(m[6]) : null;
let startYear = m[3] ? Number(m[3]) : null;
if (!endYear && !startYear) {
startYear = Number(received.slice(0, 4));
if (iso(startYear, startMonth + 1, Number(m[1])) < dateStrAdd(received, -1)) startYear += 1;
endYear = startMonth > endMonth ? startYear + 1 : startYear;
} else if (!startYear) startYear = startMonth > endMonth ? endYear - 1 : endYear;
else if (!endYear) endYear = startMonth > endMonth ? startYear + 1 : startYear;
const checkin = iso(startYear, startMonth + 1, Number(m[1]));
const checkout = iso(endYear, endMonth + 1, Number(m[4]));
return checkout > checkin ? { checkin, checkout } : null;
}

// "today until 19 November 2026": check-in is the London date the email arrived.
function parseSameDay(until, receivedAt) {
  const m = /^(\d{1,2})\s+([a-z]+)\s+(\d{4})/i.exec(String(until || '').trim());
  const month = m ? monthIdx(m[2]) : -1;
  if (month < 0) return null;
  const checkin = new Date(receivedAt || Date.now()).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const checkout = iso(Number(m[3]), month + 1, Number(m[1]));
  return checkout > checkin ? { checkin, checkout } : null;
}

function listingForAirbnbId(airbnbId) {
if (!airbnbId) return null;
return (data.airbnbListings || []).find((l) => (String(l.icsUrl || '').match(/ical\/(\d+)/) || [])[1] === airbnbId) || null;
}

const decodeEntities = (s) => String(s || '').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"');
const titleCase = (s) => String(s || '').toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (a, b, c) => b + c.toUpperCase());

// Everything one email says, or null when the subject isn't one of the two kinds. Pure,
// so it can be checked against a real email's text.
function parseRequestEmail({ subject, bodyText, snippet, receivedAt }) {
const sm = readSubject(subject);
if (!sm) return null;
const { kind } = sm;
const receivedIso = String(receivedAt || '').slice(0, 10) || todayStr();
const range = sm.until ? parseSameDay(sm.until, receivedAt) : parseDateRange(sm.dates, receivedIso);
if (!range) return null;
const body = String(bodyText || '');
// The name is the line just above the guest's avatar link; the "Respond to X's ..."
// heading (upper-cased in the text part) and the snippet are fallbacks.
// In the newer layout the name is in the subject, or (upper-cased) on the same line as that link.
let guestName = sm.guest || titleCase(((/\n([^\n[\]]{1,60}?) https?:\S*AVATAR/.exec(body) || [])[1] || '').trim());
if (!guestName) guestName = ((/\n([^\n[\]]{1,60}?)\s*\n+\s*\[https?:[^\]]*AVATAR/.exec(body) || [])[1] || '').trim();
if (!guestName) guestName = ((/Respond to (.+?)'s (?:request|enquiry)/i.exec(decodeEntities(snippet)) || [])[1] || '').trim();
if (!guestName) guestName = titleCase(((/RESPOND TO (.+?)[’']S (?:REQUEST|ENQUIRY)/.exec(body) || [])[1] || '').trim());
const reviewsMatch = /(\d+)\s+reviews?\b/i.exec(body.slice(0, 1500));
const newMember = /On Airbnb since \d{4}/i.test(body);
const cityMatch = /(?:reviews?|On Airbnb since \d{4})\s*\n\s*\n?\s*([^\n[\]]{2,60}?,[^\n[\]]{1,40})\s*\n/i.exec(body);
const guestsMatch = /GUESTS\s*\n+\s*(\d+)\s+adults?(?:[,\s]+(\d+)\s+(?:children|child))?/i.exec(body);
const airbnbListingId = (/\/rooms\/(\d+)/.exec(body) || [])[1] || '';
const listing = listingForAirbnbId(airbnbListingId);
return {
kind,
listingId: listing ? listing.id : '',
airbnbListingId,
listingTitle: sm.title,
checkin: range.checkin,
checkout: range.checkout,
guests: guestsMatch ? Number(guestsMatch[1]) + (guestsMatch[2] ? Number(guestsMatch[2]) : 0) : null,
guestName,
guestReviews: reviewsMatch ? Number(reviewsMatch[1]) : (newMember ? 0 : null),
identityVerified: /Identity verified/i.test(body),
guestCity: cityMatch ? cityMatch[1].trim() : '',
nightlyRate: num((/rate of £\s*([\d,]+(?:\.\d+)?)\s*per night/i.exec(body) || /\d+\s+nights?\s+x\s+£\s*([\d,]+(?:\.\d+)?)/i.exec(body) || [])[1]),
payout: num((/payout for this\s+reservation is £\s*([\d,]+(?:\.\d+)?)/i.exec(body) || /POTENTIAL EARNINGS[\s\S]{0,600}?TOTAL \(GBP\)\s*£\s*([\d,]+(?:\.\d+)?)/i.exec(body) || [])[1]),
earnings: kind === 'enquiry' ? parseEarnings(body) : null,
confirmationCode: (/reservations\/details\/(HM[A-Z0-9]+)/.exec(body) || [])[1] || '',
airbnbThreadId: (/hosting\/thread\/(\d+)/.exec(body) || [])[1] || '',
receivedAt: receivedAt || '',
};
}

// Reads the emails of one Gmail search into data.bookingRequests. Messages already on file
// (by Gmail id) or that couldn't be read before are not fetched again.
async function readSearch(query, limit) {
const { fetchMailSearches, getMessageDetail } = await import('../googlemail.js');
const sections = await fetchMailSearches([{ kind: 'query', value: query, maxDays: 0, maxEvents: limit }], limit);
// The old saved skip list held emails an earlier build couldn't read for good: drop it.
delete data.prefs.bookingRequestsSkipped;
const known = new Set((data.bookingRequests || []).map((r) => r.messageId));
let added = 0;
let unmatchedListing = 0;
for (const m of sections[0]?.messages || []) {
if (known.has(m.id) || unreadEmails.has(m.id) || COPY_RE.test(m.subject || '')) continue;
if (!readSubject(m.subject)) { unreadEmails.set(m.id, m.subject || ''); continue; }
let detail;
try { detail = await getMessageDetail(m.id); } catch (err) { console.error('Booking request email fetch failed:', err); continue; }
const receivedAt = new Date(m.date).toISOString();
const parsed = parseRequestEmail({ subject: m.subject, bodyText: detail.bodyText, snippet: m.snippet, receivedAt });
if (!parsed) { unreadEmails.set(m.id, m.subject || ''); continue; }
if (!parsed.listingId) unmatchedListing++;
const { listingTitle, ...fields } = parsed;
// The id comes from the Gmail message, so two devices (or two runs) reading the same email
// write the same record instead of two.
data.bookingRequests.push(blankBookingRequest({ ...fields, id: `req-${m.id}`, messageId: m.id }));
known.add(m.id);
added++;
}
// v953: a new enquiry is demand the projection should see.
if (added) import('./bookingprojection.js').then((m) => m.refreshProjection()).catch(() => {});
return { added, unmatchedListing };
}

// Open enquiries read before v1041 have a payout but not the table it came from: read those emails once more.
async function fillEarnings() {
const { getMessageDetail } = await import('../googlemail.js');
for (const q of data.bookingRequests || []) {
if (q.kind !== 'enquiry' || q.payout == null || q.earnings || !q.messageId || q.checkin < todayStr() || !isOpenAsk(q)) continue;
try { q.earnings = parseEarnings((await getMessageDetail(q.messageId)).bodyText); } catch (err) { console.error('Enquiry earnings re-read failed:', err); }
}
}

// Recent requests and enquiries, run with every Airbnb Sync.
async function syncBookingRequestsFromEmail() {
if (!(await canAttemptGoogleAction())) return { added: 0 };
let result;
try {
result = await readSearch(`${QUERY} newer_than:45d`, RECENT_LIMIT);
} catch (err) {
console.error('Booking request email search failed:', err);
return { added: 0, error: err.message || String(err) };
}
await fillEarnings();
resolveRequestOutcomes();
queueSave();
return result;
}

// The whole history, a month at a time, newest first. Gmail limits how many reads a second an
// app may make (it answers 403 past that), so each month is a small search, there is a pause
// between months, and a refused month is retried after a longer wait. `onProgress(text)` for
// a status line.
async function backfillBookingRequests(onProgress = () => {}) {
if (!(await canAttemptGoogleAction())) return { added: 0, error: 'Not signed in to Google.' };
const fmt = (d) => d.replace(/-/g, '/');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let added = 0;
let unmatchedListing = 0;
let end = dateStrAdd(todayStr(), 1);
for (let i = 0; i < BACKFILL_MONTHS; i++) {
const start = dateStrAdd(end, -31);
let tries = 0;
for (;;) {
onProgress(`Reading ${start.slice(0, 7)}${tries ? ` (retry ${tries})` : ''}…`);
try {
const r = await readSearch(`${QUERY} after:${fmt(start)} before:${fmt(end)}`, BACKFILL_WINDOW_LIMIT);
added += r.added;
unmatchedListing += r.unmatchedListing;
break;
} catch (err) {
tries++;
if (tries > 3) {
console.error('Booking request backfill failed:', err);
resolveRequestOutcomes();
queueSave();
return { added, unmatchedListing, error: `${err.message || String(err)} (read up to ${end.slice(0, 7)}; run it again to carry on)` };
}
await wait(15000 * tries);
}
}
queueSave();
await wait(1500);
end = start;
}
data.prefs.bookingRequestsBackfilledAt = new Date().toISOString();
resolveRequestOutcomes();
queueSave();
return { added, unmatchedListing };
}

// The physical room a listing is (two listings of one room count as the same room).
function roomOf(listingId) {
const room = nightRateRooms().find((r) => r.listingIds.includes(listingId));
return room ? room.key : listingId;
}
function nameFits(stayName, reqName) {
const a = String(stayName || '').trim().toLowerCase();
const b = String(reqName || '').trim().toLowerCase().split(/\s+/)[0];
if (!a || !b) return true; // a stay with no name yet can still be this guest's
return a.startsWith(b) || a.includes(b);
}

// Direct (non-Airbnb) stays a request or enquiry may have turned into: income entries marked
// Other with a check-in and nights, and stays marked Other. id is 'led:<entry id>' or 'res:<stay id>'.
function directEntries() {
const out = [];
(data.lettingLedger || []).forEach((e) => {
if (e.platform !== 'other' || !['earned', 'accrual'].includes(e.kind)) return;
const start = e.startDate || e.checkin || '';
const n = Number(e.nights);
if (!start || !(n > 0)) return;
out.push({ id: `led:${e.id}`, listingId: e.listingId || '', start, end: dateStrAdd(start, n), guest: e.guest || e.note || '' });
});
(data.airbnbReservations || []).forEach((r) => {
if (r.platform !== 'other' || r.status === 'cancelled' || !r.checkin || !r.checkout) return;
out.push({ id: `res:${r.id}`, listingId: r.listingId, start: r.checkin, end: r.checkout, guest: r.guestName || '' });
});
return out;
}
// Whether each request or enquiry became a stay. A request matches by its HM code; failing
// that (and for an enquiry, which has none) by the same room, the same check-in or
// check-out, and a guest name that fits. With no stay, a request is 'not-booked' two days
// after it arrived (Airbnb gives 24 hours to answer) and an enquiry once its check-in has
// passed or 24 hours after it arrived, when Airbnb expires it (one that turns into a stay later is still matched to it). A decision you set yourself ('declined') is left alone.
const ENQUIRY_OPEN_MS = 24 * 3600 * 1000;
function askLapsed(q, now = Date.now()) {
  const today = todayStr();
  if (q.kind === 'request') { const on = String(q.receivedAt || '').slice(0, 10); return !!on && dateStrAdd(on, 2) < today; }
  if (q.checkin < today) return true;
  // A pre-approval also lasts 24 hours, but only its day is kept, so it stays to the end of the next day.
  if (q.decision === 'preapproved' && q.decidedOn) return dateStrAdd(q.decidedOn, 1) < today;
  const at = Date.parse(q.receivedAt || '');
  return Number.isFinite(at) && now - at > ENQUIRY_OPEN_MS;
}
// Enquiries past their 24 hours leave the waiting list when it is drawn, without waiting for the next Sync. Requests are left to
// the Sync, which first looks for the stay they became.
function lapseEnquiries() {
  let n = 0;
  (data.bookingRequests || []).forEach((q) => { if (q.kind === 'enquiry' && isOpenAsk(q) && askLapsed(q)) { q.decision = 'not-booked'; n++; } });
  if (n) queueSave();
  return n;
}
function resolveRequestOutcomes() {
const heldBefore = (data.bookingRequests || []).length;
data.bookingRequests = mergeEvaluatorCopies(data.bookingRequests || []);
const allStays = data.airbnbReservations || [];
// Airbnb holds a request's dates on the calendar ("Reserved") while it waits for your answer: that hold is not a booking. Only a
// stay with a confirmation code, a name or an income can be what a request became.
const stays = allStays.filter((s) => !isUnconfirmedStay(s));
// Older stays are known only from their Letting income entry (no stay record, no code).
const ledgerStays = collectStays().filter((s) => String(s.id).startsWith('led:') && s.status === 'stay');
const directs = directEntries();
const today = todayStr();
let changed = heldBefore - data.bookingRequests.length;
(data.bookingRequests || []).forEach((q) => {
// Undo an earlier match to a calendar hold (the request was wrongly marked as having become a stay).
if (q.decision === 'accepted' && q.reservationId) {
const held = allStays.find((s) => s.id === q.reservationId);
if (held && isUnconfirmedStay(held)) { q.decision = ''; q.reservationId = ''; q.decidedOn = ''; changed++; }
}
// An enquiry can only be pre-approved; builds before v1040 recorded that as accepted.
if (q.kind === 'enquiry' && q.decision === 'accepted' && !q.reservationId && q.evaluation && q.checkin >= today) { q.decision = 'preapproved'; changed++; }
if (q.decision === 'declined' || q.decision === 'accepted' || q.decision === 'direct' || q.decision === 'withdrawn') return;
let stay = q.confirmationCode ? stays.find((s) => s.confirmationCode === q.confirmationCode) : null;
if (!stay) {
stay = stays.find((s) => roomOf(s.listingId) === roomOf(q.listingId)
&& (s.checkin === q.checkin || s.checkout === q.checkout)
&& nameFits(s.guestName, q.guestName));
}
if (stay) {
q.decision = 'accepted';
q.reservationId = stay.id;
if (!q.listingId) q.listingId = stay.listingId; // an email for a listing id not in any ICS link
q.decidedOn = stay.confirmedOn || String(q.receivedAt || '').slice(0, 10);
changed++;
return;
}
// An income entry carrying the request's code (from the Airbnb earnings export).
const coded = q.confirmationCode ? (data.lettingLedger || []).find((e) => e.confirmationCode === q.confirmationCode) : null;
if (coded) {
q.decision = 'accepted';
if (!q.listingId && coded.listingId) q.listingId = coded.listingId;
q.decidedOn = coded.bookedOn || String(q.receivedAt || '').slice(0, 10);
changed++;
return;
}
const sameRoom = (listingId) => !q.listingId || roomOf(listingId) === roomOf(q.listingId);
const old = ledgerStays.find((s) => sameRoom(s.listingId) && (s.checkin === q.checkin || s.checkout === q.checkout) && nameFits(s.guest, q.guestName));
if (old) {
q.decision = 'accepted';
if (!q.listingId) q.listingId = old.listingId;
q.decidedOn = String(q.receivedAt || '').slice(0, 10);
changed++;
return;
}
// It went direct: a direct stay in the same room whose dates overlap, under the same guest name.
const direct = directs.find((x) => sameRoom(x.listingId) && x.start < q.checkout && x.end > q.checkin && x.guest && q.guestName && nameFits(x.guest, q.guestName));
if (direct) { q.decision = 'direct'; q.directEntryId = direct.id; q.decidedOn = String(q.receivedAt || '').slice(0, 10); changed++; return; }
if (askLapsed(q) && q.decision !== 'not-booked') { q.decision = 'not-booked'; changed++; }
});
// Several requests that became the same stay (a guest who changed the dates and sent a new request): the one whose
// dates match the stay, else the newest, stands for it; the others point at it and drop out of the list and the model.
const byStay = new Map();
(data.bookingRequests || []).forEach((q) => {
if (q.decision === 'accepted' && q.reservationId) { if (!byStay.has(q.reservationId)) byStay.set(q.reservationId, []); byStay.get(q.reservationId).push(q); }
});
const keepers = new Map();
byStay.forEach((list, resId) => {
if (list.length < 2) return;
const stay = allStays.find((s) => s.id === resId);
const exact = stay ? list.filter((q) => q.checkin === stay.checkin && q.checkout === stay.checkout) : [];
const pool = exact.length ? exact : list;
const keep = pool.slice().sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)))[0];
list.forEach((q) => { if (q !== keep) keepers.set(q.id, keep.id); });
});
(data.bookingRequests || []).forEach((q) => {
const want = keepers.get(q.id) || '';
if ((q.supersededBy || '') !== want) { q.supersededBy = want; changed++; }
});
return changed;
}

// ---- List on the Airbnb panel ---------------------------------------------------

// Nothing settled yet: not answered, or an enquiry you pre-approved that the guest hasn't booked.
const isOpenAsk = (q) => !q.decision || q.decision === 'preapproved';
const DECISION_LABEL = { '': 'Waiting', preapproved: 'Pre-approved, guest to book', accepted: 'Became a stay', 'not-booked': 'Not booked', declined: 'Declined', direct: 'Went direct', withdrawn: 'Withdrawn by guest' };
const nightsOf = (q) => Math.round((new Date(`${q.checkout}T00:00:00`) - new Date(`${q.checkin}T00:00:00`)) / 86400000);
const shortDate = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

function requestRowHtml(q, stayChip, directs) {
const listing = (data.airbnbListings || []).find((l) => l.id === q.listingId);
const n = nightsOf(q);
const ask = askPayout(q);
const money = ask.value != null ? `£${Math.round(ask.value)}` : (q.nightlyRate != null ? `£${Math.round(q.nightlyRate)}/night` : '');
const who = `${q.guestName || 'Guest'}${q.guestReviews != null ? ` · ${q.guestReviews} review${q.guestReviews === 1 ? '' : 's'}` : ''}${q.identityVerified ? '' : ' · not verified'}`;
const stay = q.reservationId ? (data.airbnbReservations || []).find((r) => r.id === q.reservationId) : null;
let outcome = q.decision === 'accepted' && stay ? stayChip(stay) : `<span class="bkreq-outcome ${escapeHtml(q.decision || 'waiting')}">${escapeHtml(DECISION_LABEL[q.decision] || q.decision)}</span>`;
if (q.decision === 'direct') {
const x = directs.find((d) => d.id === q.directEntryId);
outcome = `<span class="bkreq-outcome accepted">Went direct:</span> ${x ? `<span class="inline-goto-link" data-bkreq-direct-open="${escapeHtml(x.id)}" title="Open the direct booking">${escapeHtml(`${String(x.guest).split(',').pop().trim() || 'Guest'} · ${shortDate(x.start)} – ${shortDate(x.end)}`)}</span>` : '<span class="settings-note" style="margin:0;">entry no longer there</span>'} <span class="del-x" data-bkreq-undirect="${escapeHtml(q.id)}" title="Not this one">&times;</span>`;
} else if (q.decision === 'not-booked') {
// A request that didn't become an Airbnb stay may have been booked direct: offer the direct
// stays in the same room within two months of it.
const near = directs.filter((x) => (!q.listingId || !x.listingId || roomOf(x.listingId) === roomOf(q.listingId)) && x.end > dateStrAdd(q.checkin, -60) && x.start < dateStrAdd(q.checkout, 60));
if (near.length) outcome += ` <select class="mini" data-bkreq-direct="${escapeHtml(q.id)}" title="It was booked direct instead"><option value="">Went direct?</option>${near.map((x) => `<option value="${escapeHtml(x.id)}">${escapeHtml(`${String(x.guest).split(',').pop().trim() || 'Guest'} · ${shortDate(x.start)} – ${shortDate(x.end)}`)}</option>`).join('')}</select>`;
}
const waiting = isOpenAsk(q) && q.checkin >= todayStr();
const clashes = homeStays && q.checkout >= todayStr() && q.listingId ? homeStays.tripClashes(q) : [];
const amended = (data.bookingRequests || []).filter((x) => x.supersededBy === q.id).length;
const mark = waiting ? `<select class="mini" data-bkreq-mark="${escapeHtml(q.id)}" title="Record an answer the inbox doesn't show"><option value="">Mark as…</option>${q.kind === 'enquiry' && q.decision !== 'preapproved' ? '<option value="preapproved">Pre-approved</option>' : ''}<option value="declined">Declined</option><option value="withdrawn">Withdrawn by guest</option></select>` : '';
return `<div class="bkreq-row${waiting ? ' waiting' : ''}" data-bkreq="${escapeHtml(q.id)}">
<div class="bkreq-line">
<span class="bkreq-kind ${escapeHtml(q.kind)}">${q.kind === 'enquiry' ? 'Enquiry' : 'Request'}</span>
<span class="bkreq-dates"><span class="dot ${escapeHtml((listing && listing.colour) || 'slate')}" title="${escapeHtml((listing && listing.label) || 'Listing not matched')}"></span>${escapeHtml(`${shortDate(q.checkin)} – ${shortDate(q.checkout)}`)} <span class="settings-note" style="margin:0;">${n} night${n === 1 ? '' : 's'}</span></span>
<span class="bkreq-money"${ask.topRated !== 'no' ? ` title="${escapeHtml(`After the top-rated-guest discount, which the email leaves out (it says £${Math.round(ask.email)})${ask.topRated === 'assumed' ? ". Assumed from the review count: enter the guest's rating in Evaluate to be sure" : ''}`)}"` : ''}>${escapeHtml(money)}</span>${homeStays ? homeStays.clashMarkHtml(clashes) : ''}
</div>
${waiting && ask.topRated !== 'no' ? `<div class="settings-note" style="margin:0;">${ask.topRated === 'assumed' ? `If rated 4.8 or more; £${Math.round(ask.email)} if not` : `Top-rated guest; the email says £${Math.round(ask.email)}`}</div>` : ''}
${waiting && homeStays ? homeStays.clashRowHtml(clashes) : ''}
<div class="bkreq-line">
<span class="bkreq-who">${escapeHtml(who)}${amended ? ` <span class="settings-note" style="margin:0;" title="The guest sent ${amended} earlier request${amended === 1 ? '' : 's'} for this stay with other dates; only this one is counted">· dates changed</span>` : ''}</span>
${q.messageId ? `<span class="bkreq-mail" data-bkreq-open="${escapeHtml(q.messageId)}" title="Read the email">&#9993;</span>` : ''}
</div>
<div class="bkreq-line bkreq-acts">
<span class="bkreq-out">${outcome}</span>
${mark}
${waiting ? `<button class="sync-btn sm inline" type="button" data-bkreq-eval="${escapeHtml(q.id)}" title="Weigh accepting this against keeping the dates open">Evaluate</button>` : ''}
</div>
</div>`;
}

let bound = false;
let autoOpened = false;
let homeStays = null; // js/features/homestays.js, loaded on render
async function renderBookingRequests() {
const el = document.getElementById('booking-requests');
if (!el) return;
const { stayChipHtml, bindStayChips } = await import('./airbnb.js');
bindStayChips();
try { homeStays = await import('./homestays.js'); await homeStays.loadTravel(); } catch (e) { homeStays = null; }
const directs = directEntries();
lapseEnquiries();
const all = (data.bookingRequests || []).slice().sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
const today = todayStr();
const shownAll = all.filter((q) => !q.supersededBy);
const isWaiting = (q) => isOpenAsk(q) && q.checkin >= today;
const waitingList = shownAll.filter(isWaiting);
const open = shownAll.filter((q) => q.checkout >= today);
const decided = open.filter((q) => !isWaiting(q));
const past = shownAll.filter((q) => q.checkout < today);
const requests = shownAll.filter((q) => q.kind === 'request');
const became = requests.filter((q) => q.decision === 'accepted').length;
const wentDirect = shownAll.filter((q) => q.decision === 'direct').length;
const since = all.length ? String(all[all.length - 1].receivedAt).slice(0, 10) : '';
const summary = all.length
? `${requests.length} request${requests.length === 1 ? '' : 's'} (${became} became Airbnb stays) and ${shownAll.length - requests.length} enquir${shownAll.length - requests.length === 1 ? 'y' : 'ies'} on file${since ? ` since ${shortDate(since)} ${since.slice(0, 4)}` : ''}${wentDirect ? `; ${wentDirect} went direct instead` : ''}.`
: 'None read yet.';
const wasOpen = el.open;
const waiting = waitingList;
el.innerHTML = `<summary>Requests and enquiries <span class="settings-note" style="margin:0;">${waiting.length ? `${waiting.length} waiting${open.length > waiting.length ? ', ' : ''}` : ''}${open.length ? `${open.length > waiting.length || !waiting.length ? `${open.length} ` : ''}for upcoming dates` : ''}</span> <button class="sync-btn sm inline" type="button" data-bkreq-sim title="Open the booking simulator: on the newest request still waiting for an answer, or blank if there is none">Simulate</button></summary>
<div class="settings-note" style="margin:4px 0 6px;">Every booking request and enquiry read from your inbox, including the ones that never became stays: the demand the booking evaluator learns from. ${escapeHtml(summary)}</div>
<div class="bkreq-list">${waiting.map((q) => requestRowHtml(q, stayChipHtml, directs)).join('') || '<div class="settings-note" style="margin:0;">Nothing waiting for an answer.</div>'}</div>
${unreadEmails.size ? `<div class="settings-note" style="margin:6px 0 0;"><b>Couldn't read ${unreadEmails.size} Airbnb email${unreadEmails.size === 1 ? '' : 's'}</b> that look${unreadEmails.size === 1 ? 's' : ''} like a request or enquiry: ${[...unreadEmails].slice(0, 5).map(([id, subject]) => `${escapeHtml(subject || 'No subject')} <span class="bkreq-mail" data-bkreq-open="${escapeHtml(id)}" title="Read the email">&#9993;</span>`).join('; ')}</div>` : ''}
${decided.length ? `<details style="margin-top:6px;"><summary class="settings-note" style="margin:0;cursor:pointer;">Answered, upcoming dates (${decided.length})</summary><div class="bkreq-list">${decided.map((q) => requestRowHtml(q, stayChipHtml, directs)).join('')}</div></details>` : ''}
${past.length ? `<details style="margin-top:6px;"><summary class="settings-note" style="margin:0;cursor:pointer;">Earlier (${past.length})</summary><div class="bkreq-list">${past.slice(0, 200).map((q) => requestRowHtml(q, stayChipHtml, directs)).join('')}</div></details>` : ''}
<div class="sync-row" style="margin-top:8px;align-items:center;">
<button class="sync-btn sm inline" type="button" id="booking-requests-backfill" title="Reads every request and enquiry email from the last ${BACKFILL_MONTHS} months. Safe to run again: emails already read are skipped.">Read past requests from the inbox</button>
<span class="sync-status" id="booking-requests-status">${data.prefs.bookingRequestsBackfilledAt ? `Last read ${escapeHtml(String(data.prefs.bookingRequestsBackfilledAt).slice(0, 10))}.` : ''}</span>
</div>`;
if (!autoOpened && waiting.length) { el.open = true; autoOpened = true; } else el.open = wasOpen;
if (!bound) {
bound = true;
el.addEventListener('change', (e) => {
const markSel = e.target.closest('[data-bkreq-mark]');
if (markSel && markSel.value) {
const q = (data.bookingRequests || []).find((x) => x.id === markSel.dataset.bkreqMark);
if (q) { q.decision = markSel.value; q.decidedOn = todayStr(); queueSave(); renderBookingRequests(); }
return;
}
const sel = e.target.closest('[data-bkreq-direct]');
if (!sel || !sel.value) return;
const q = (data.bookingRequests || []).find((x) => x.id === sel.dataset.bkreqDirect);
if (!q) return;
q.decision = 'direct'; q.directEntryId = sel.value; q.decidedOn = String(q.receivedAt || '').slice(0, 10);
queueSave();
renderBookingRequests();
});
el.addEventListener('click', async (e) => {
const sim = e.target.closest('[data-bkreq-sim]');
if (sim) {
// The button sits in the summary: don't let the click fold the list open or shut.
e.preventDefault();
const today = todayStr();
const waiting = (data.bookingRequests || []).filter((q) => !q.decision && q.checkin >= today).sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)))[0];
const { openEvaluator } = await import('./bookingevaluator.js');
openEvaluator(waiting ? { requestId: waiting.id } : {});
return;
}
const undo = e.target.closest('[data-bkreq-undirect]');
if (undo) {
const q = (data.bookingRequests || []).find((x) => x.id === undo.dataset.bkreqUndirect);
// Back to "not booked"; set as declined so the automatic match doesn't put it straight back.
if (q) { q.decision = 'declined'; q.directEntryId = ''; queueSave(); renderBookingRequests(); }
return;
}
const dOpen = e.target.closest('[data-bkreq-direct-open]');
if (dOpen) {
const [kind, id] = [dOpen.dataset.bkreqDirectOpen.slice(0, 3), dOpen.dataset.bkreqDirectOpen.slice(4)];
const { switchTab } = await import('../tabs.js');
const { scrollAndFlash } = await import('../utils.js');
if (kind === 'led') { switchTab('property'); requestAnimationFrame(() => scrollAndFlash(`[data-letting-date="${CSS.escape(id)}"]`)); }
else { switchTab('property'); requestAnimationFrame(() => scrollAndFlash(`[data-airbnb-row="${CSS.escape(id)}"]`)); }
return;
}
const ev = e.target.closest('[data-bkreq-eval]');
if (ev) { const { openEvaluator } = await import('./bookingevaluator.js'); openEvaluator({ requestId: ev.dataset.bkreqEval }); return; }
const mail = e.target.closest('[data-bkreq-open]');
if (mail) { const { openMessage } = await import('./mailviewer.js'); openMessage(mail.dataset.bkreqOpen); return; }
if (!e.target.closest('#booking-requests-backfill')) return;
const btn = e.target.closest('#booking-requests-backfill');
const status = () => document.getElementById('booking-requests-status');
btn.disabled = true;
const r = await backfillBookingRequests((t) => { if (status()) status().textContent = t; });
btn.disabled = false;
await renderBookingRequests();
el.open = true;
if (status()) status().textContent = r.error ? `Stopped: ${r.error}` : `Read ${r.added} new email${r.added === 1 ? '' : 's'}${r.unmatchedListing ? `; ${r.unmatchedListing} for a listing not set up here` : ''}.`;
});
}
}

export { askLapsed, lapseEnquiries, parseRequestEmail, parseDateRange, syncBookingRequestsFromEmail, backfillBookingRequests, resolveRequestOutcomes, renderBookingRequests };
