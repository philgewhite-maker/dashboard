import { safeHref } from '../utils.js';
import { data, reachOutThreshold, isDormantStage, isTravelPaused, getLocalSettings, setLocalSetting } from '../state.js';
import { escapeHtml, todayStr, affiliateLink, scrollAndFlash, daysSince, daysUntil, MISSING_KEY_LINK_HTML } from '../utils.js';
import { switchTab } from '../tabs.js';
import { callTextJson, MissingKeyError, useModel } from '../ai.js';
import { gapsFor } from './travel.js';
import { accountLabel } from './financeaccounts.js';
import { reviewDueMonth } from './bookingprojection.js';

const TARGET_TABS = { connection: 'dating', search: 'dating', habit: 'overview', goal: 'overview', job: 'jobhunt', voucher: 'finances', financeAccount: 'finances', switchOffers: 'finances', calendar: 'overview', business: 'business', task: 'tasks', want: 'shopping', health: 'health', trip: 'travel', 'trip-suggestion': 'travel', airbnb: 'property', media: 'media', modelReview: 'finances', bookingRequest: 'property', agentInbox: 'tasks', childArrangement: 'family', marriott: 'travel' };
// Child-arrangement reminders (notice deadlines, upcoming visits) come from
// childarrangements.js, loaded once on first use so the pool stays synchronous.
let childArrMod = null;
import('./childarrangements.js').then((m) => { childArrMod = m; }).catch(() => {});
let marriottMod = null;
import('./marriottpoints.js').then((m) => { marriottMod = m; }).catch(() => {});
// Lead time for the "trip's coming up and still has gaps" nudge -- same
// 14-day window as NEW_MATCH_STAGES below, so a trip nudge doesn't start
// nagging the moment it's created, only once it's genuinely close.
const TRIP_GAP_LEAD_DAYS = 14;
const AIRBNB_CLEAN_LEAD_DAYS = 2; // "line up the clean" reminder, this many days before a checkout
const AIRBNB_GREET_LEAD_DAYS = 1; // "guest arriving" reminder, this many days before a check-in
const TOP_N = 6;
// Cheap, fast model for a ranking task — no need for the vision model the
// user may have set for screenshot import.
const RANK_MODEL = useModel('claude-haiku-5-5');
// 300 was fine under Haiku 4.5, which never thought unless asked. Haiku
// 5.5 thinks adaptively by default and that counts against max_tokens.
// 'low' effort (passed at the call site below) does NOT reliably
// suppress it -- confirmed live, not assumed: a real failed response
// here (reported directly as "Couldn't rank smartly") showed
// stop_reason:"max_tokens" with the ENTIRE 500-token budget spent on a
// thinking block and nothing left for the actual ranking JSON, despite
// 'low' already being set. Same lesson independently confirmed
// elsewhere this session (school-calendar extraction). Sized with real
// headroom past a thinking pass now, not just past the bare JSON --
// still a cheap Haiku-tier call a handful of times a session, so the
// extra ceiling costs nothing in the case that doesn't need it.
const RANK_MAX_TOKENS = 3000;
let currentPool = [];
let currentShown = [];
let renderGen = 0; // guards a slow AI response from clobbering a newer render
let aiCache = { signature: '', order: null };

function groupByLocation() {
const groups = {};
data.connections.forEach((c) => {
(c.location || []).forEach((loc) => {
if (!groups[loc]) groups[loc] = [];
groups[loc].push(c);
});
});
return groups;
}

// A newly-imported high-priority match hasn't had time to become
// "overdue" by the usual timer below — lastContact is set to today at
// import, so that check wouldn't fire for weeks. Surfaced separately so
// a 4-5 star match doesn't just sit unseen in the pool until then. "No
// real outreach yet" is approximated as still sitting at Matched or
// Chatting in app — anything further along already has something
// happening. Bounded to the last 14 days so this doesn't keep duplicating
// the normal overdue-contact nudge forever once that one takes over.
const NEW_MATCH_STAGES = new Set(['Matched', 'Chatting in app']);

function buildNudgePool() {
const pool = [];

data.connections.forEach((c) => {
const since = daysSince(c.lastContact);
// Standby/Travelling deliberately takes someone out of reach-out rotation
// — the whole point is not being nagged about a foreign-city match every
// few days, so every nudge below that's really just "it's been a while"
// in disguise skips her while paused. Explicit todos still fire below —
// those are a decision you already made, not a cadence check.
if (!isTravelPaused(c)) {
// lastContact defaults to the match date at import (see the comment
// above), so it only moves forward once real outreach happens. Without
// this check, marking someone contacted (which sets lastContact but
// doesn't necessarily change stage) had no effect on this nudge -- it
// kept firing "reach out?" for up to 14 days after you already had.
const createdDate = String(c.createdAt || '').slice(0, 10);
const contactedSinceMatch = c.lastContact && c.lastContact > createdDate;
if (!contactedSinceMatch && (c.priority || 0) >= 4 && NEW_MATCH_STAGES.has(c.stage) && daysSince(createdDate) <= 14) {
pool.push({
text: `You rated ${c.name} ${c.priority} stars — reach out?`,
target: { type: 'connection', id: c.id },
signals: { kind: 'high-priority-new-match', priority: c.priority },
category: 'dating',
});
}
if (c.stage === 'Superswiped') {
// Not matched yet, so "reach out — you last spoke" doesn't apply; this
// is a fixed 7-day check rather than the priority-scaled one below,
// since there's no relationship yet to weigh by priority.
if (since >= 7) {
pool.push({
text: `Still no match with ${c.name} after ${since} days — worth a follow-up superswipe, or time to move on?`,
target: { type: 'connection', id: c.id },
signals: { kind: 'superswipe-follow-up', daysSince: since },
category: 'dating',
});
}
} else {
const overdue = !isDormantStage(c.stage) && since >= reachOutThreshold(c.priority, c.stage);
if (overdue) {
pool.push({
text: `Reach out to ${c.name} — it's been ${since} days since you last spoke.`,
target: { type: 'connection', id: c.id },
signals: { kind: 'overdue-contact', daysSince: since, priority: c.priority || 0 },
category: 'dating',
});
}
}
}
(c.todos || []).filter((t) => !t.done).forEach((t) => {
pool.push({
text: `What about that "${t.text}" with ${c.name}?`,
target: { type: 'connection', id: c.id, todoId: t.id },
signals: { kind: 'todo', priority: c.priority || 0 },
category: 'dating',
});
});
});
// A location with 2+ connections is a genuinely different suggestion from
// "go see this one person" — worth framing as its own trip rather than
// just repeating the single-connection phrasing N times. Your own home
// city (Settings → Privacy → My info) is excluded entirely: "plan a trip
// to see everyone in the city you already live in" isn't a suggestion.
const myCity = String(data.myCity || '').trim().toLowerCase();
Object.entries(groupByLocation()).forEach(([loc, conns]) => {
if (myCity && loc.trim().toLowerCase() === myCity) return;
if (conns.length >= 2) {
// Clicking this nudge creates the trip directly (see goToTarget's
// 'trip-suggestion' branch) -- the "via a nudge" trip-creation path,
// pre-seeded with the people it's actually about rather than a blank
// trip you'd have to re-add them to.
pool.push({
text: `You've got ${conns.length} connections in ${loc} — worth planning a city-break weekend to see them all?`,
target: { type: 'trip-suggestion', location: loc, connectionIds: conns.map((c) => c.id) },
signals: { kind: 'city-break-suggestion', count: conns.length },
category: 'creative',
});
} else {
pool.push({
text: `What about visiting your connection in ${loc}?`,
target: { type: 'search', term: loc },
signals: { kind: 'suggestion' },
category: 'creative',
});
}
});

// A trip getting close with logistics still unconfirmed is worth
// surfacing here too, not just as a standing warning inside the Travel
// tab itself -- same "don't make someone go looking for it" reasoning
// every other deadline-style nudge in this pool follows.
data.trips.forEach((t) => {
const legDates = t.legs.map((l) => l.fields.departTime || l.fields.checkIn || l.fields.pickupTime || l.fields.when).filter(Boolean).sort();
const earliest = legDates[0] ? legDates[0].slice(0, 10) : t.startDate;
if (!earliest) return;
const until = daysUntil(earliest);
const gapCount = t.legs.reduce((n, l) => n + gapsFor(l).length, 0);
if (until !== null && until >= 0 && until <= TRIP_GAP_LEAD_DAYS && gapCount > 0) {
pool.push({
text: `Your trip to ${t.destinations.length ? t.destinations.join(', ') : t.title} is in ${until} day${until === 1 ? '' : 's'} — ${gapCount} thing${gapCount === 1 ? '' : 's'} still need confirming.`,
target: { type: 'trip', id: t.id },
signals: { kind: 'trip-gaps', daysUntil: until, gaps: gapCount },
category: 'creative',
});
}
});

data.habits.forEach((h) => {
let streak = 0;
for (let i = 0; i < 60; i++) {
const d = new Date(); d.setDate(d.getDate() - i);
if (h.completions[d.toISOString().slice(0, 10)]) streak++; else break;
}
if (streak === 0) {
// How long the streak was before it broke — a lapsed 30-day streak is a
// bigger deal than a habit that was never really going.
let priorStreak = 0;
for (let i = 1; i < 90; i++) {
const d = new Date(); d.setDate(d.getDate() - i);
if (h.completions[d.toISOString().slice(0, 10)]) priorStreak++; else break;
}
pool.push({
text: `Keep your streak going — log "${h.name}" today.`,
target: { type: 'habit', id: h.id },
signals: { kind: 'habit-streak-broken', priorStreak },
category: 'habit',
});
}
});

data.goals.filter((g) => g.progress < 50).forEach((g) => {
pool.push({
text: `Your goal "${g.title}" is at ${g.progress}% — worth a push?`,
target: { type: 'goal', id: g.id },
signals: { kind: 'goal', progress: g.progress },
category: 'goal',
});
});

// Waits a week from the day the job reached this stage (jobs.js stamps
// stageAt), so marking something Applied doesn't nudge you straight away.
data.jobs.filter((j) => j.stage === 'Applied' || j.stage === 'Interview').forEach((j) => {
const waiting = j.stageAt ? daysSince(j.stageAt) : 0;
if (waiting < 7) return;
pool.push({
text: `Follow up on your ${j.stage.toLowerCase()} application to ${j.company}? It has been ${waiting} days.`,
target: { type: 'job', id: j.id },
signals: { kind: 'job-followup', stage: j.stage, daysSince: waiting },
category: 'job',
});
});

// Someone else's request is the one media want with a social cost to
// forgetting, so it's the only one that nudges. Your own list sitting
// there unwatched is a list, not a problem.
(data.mediaItems || []).forEach((m) => {
if (m.status !== 'wanted' || !m.requestedBy) return;
const waiting = daysSince(m.addedAt);
if (waiting >= 14) {
pool.push({
text: `${m.requestedBy} asked for "${m.title}" ${waiting} days ago — still not sorted.`,
target: { type: 'media', id: m.id },
signals: { kind: 'media-requested', daysWaiting: waiting },
category: 'media',
});
}
});

data.vouchers.forEach((v) => {
if (!v.expiry || v.used) return;
const dn = daysUntil(v.expiry);
if (dn >= 0 && dn <= 30) {
pool.push({
text: `${v.name} expires in ${dn} day${dn === 1 ? '' : 's'} — use it soon.`,
target: { type: 'voucher', id: v.id },
signals: { kind: 'voucher-expiring', daysUntil: dn },
category: 'voucher',
});
}
});

// A closed account's old deal isn't actionable any more -- same "don't
// nudge about something already resolved" reasoning the voucher block
// above doesn't need (a voucher has no close-date equivalent).
data.financeAccounts.forEach((a) => {
if (!a.dealEndDate || a.closeDate) return;
const dn = daysUntil(a.dealEndDate);
if (dn >= 0 && dn <= 30) {
pool.push({
text: `${accountLabel(a)}: "${a.deal || 'deal'}" ends in ${dn === 0 ? 'today' : dn + ' day' + (dn === 1 ? '' : 's')}.`,
target: { type: 'financeAccount', id: a.id },
signals: { kind: 'account-deal-expiring', daysUntil: dn },
category: 'finance',
});
}
});

// Checking MoneySavingExpert's switch offers is a deliberate, costs-an-
// API-call action (see switchoffers.js's own Scan button) -- this nudge
// only ever points at the button, never runs the scan itself.
{
const checkedAt = data.prefs.switchOffersCheckedAt;
if (!checkedAt || daysSince(checkedAt) >= 30) {
pool.push({
text: 'Worth a look: check for new bank switch offers — it\'s been over a month.',
target: { type: 'switchOffers' },
signals: { kind: 'switch-offers-check', daysSince: checkedAt ? daysSince(checkedAt) : Infinity },
category: 'finance',
});
}
}

data.calendars.forEach((cal) => {
const status = data.calendarStatus[cal.name];
// Nudge on every upcoming event within a week, not just the soonest —
// a calendar showing 5 events shouldn't hide four of them from here.
((status && status.events) || []).forEach((event) => {
if (!event.date) return;
const dn = daysUntil(event.date);
if (dn >= 0 && dn <= 7) {
pool.push({
text: `${cal.name}: "${event.title}" is in ${dn === 0 ? 'today' : dn + ' day' + (dn === 1 ? '' : 's')}.`,
target: { type: 'calendar', name: cal.name },
signals: { kind: 'upcoming-event', daysUntil: dn },
category: 'calendar',
});
}
});
});

// Tasks. The inbox one is deliberately a single nudge about the pile
// rather than one per item — an unprocessed inbox is one decision ("go
// and file these"), not fifteen.
const inbox = data.tasks.filter((t) => t.bucket === 'inbox');
if (inbox.length > 0) {
const oldest = Math.max(...inbox.map((t) => daysSince(String(t.createdAt).slice(0, 10))));
pool.push({
text: `${inbox.length} thing${inbox.length === 1 ? '' : 's'} sitting unfiled in your task inbox.`,
target: { type: 'task', id: inbox[0].id },
signals: { kind: 'inbox-unprocessed', count: inbox.length, daysSince: oldest },
category: 'task',
});
}

// Claude proposals waiting for review (data.agentInbox). Names the batches rather than giving a bare count.
const proposals = data.agentInbox || [];
if (proposals.length > 0) {
const n = proposals.length;
const labels = proposals.slice(0, 3).map((e) => e.label || 'Proposed task').join(', ') + (n > 3 ? '…' : '');
const stamps = proposals.map((e) => daysSince(String(e.createdAt || '').slice(0, 10))).filter((d) => Number.isFinite(d));
pool.push({
text: `Claude proposed ${n} batch${n === 1 ? '' : 'es'} for you to review: ${labels}.`,
target: { type: 'agentInbox', id: proposals[0].id },
signals: { kind: 'agent-inbox-pending', count: n, daysSince: stamps.length ? Math.max(...stamps) : 0 },
category: 'task',
});
}

data.tasks.forEach((t) => {
if (t.bucket === 'done') return;
// A bring-forward date that has arrived is the whole reason you set one.
if (t.bringForward && daysUntil(t.bringForward) <= 0 && t.bucket !== 'inbox') {
pool.push({
text: `"${t.title}" was scheduled to come back on ${t.bringForward}.`,
target: { type: 'task', id: t.id },
signals: { kind: 'task-resurfaced', daysSince: -daysUntil(t.bringForward) },
category: 'task',
});
}
if (t.due) {
const dn = daysUntil(t.due);
if (dn <= 3) {
pool.push({
text: dn < 0 ? `"${t.title}" is ${-dn} day${dn === -1 ? '' : 's'} overdue.` : `"${t.title}" is due ${dn === 0 ? 'today' : `in ${dn} day${dn === 1 ? '' : 's'}`}.`,
target: { type: 'task', id: t.id },
signals: { kind: 'task-due', daysUntil: dn },
category: 'task',
});
}
} else if (t.bucket === 'next') {
// No due date, but sitting in "doable now" for a while unattended — the
// broader project/build-config work that has no natural deadline of its
// own, so it never trips the due-date check above and would otherwise
// only ever surface via the allocation workspace.
const age = daysSince(String(t.createdAt).slice(0, 10));
if (!(t.bringForward && daysUntil(t.bringForward) > 0) && age >= 10) {
pool.push({
text: `"${t.title}" has been sitting in Next actions for ${age} days.`,
target: { type: 'task', id: t.id },
signals: { kind: 'task-stale-next', daysSince: age },
category: 'task',
});
}
}
});

// A "waiting for" that nobody has chased in a fortnight has usually been
// forgotten rather than genuinely still pending.
data.tasks.filter((t) => t.bucket === 'waiting').forEach((t) => {
const age = daysSince(String(t.createdAt).slice(0, 10));
if (age >= 14) {
pool.push({
text: `Still waiting on "${t.title}" after ${age} days — worth a chase?`,
target: { type: 'task', id: t.id },
signals: { kind: 'waiting-stale', daysSince: age },
category: 'task',
});
}
});

// Only an idea still being thought about: not shelved or finished, not
// already tracked as a Project/task, and left alone for a week.
data.businessIdeas.filter((i) => i.status !== 'Shelved' && i.status !== 'Done' && !i.taskId).forEach((idea) => {
const days = daysSince(idea.date);
if (days >= 7) {
pool.push({
text: `Still thinking about "${idea.title}"? Logged ${days} days ago.`,
target: { type: 'business', id: idea.id },
signals: { kind: 'stale-idea', daysSince: days },
category: 'business',
});
}
});

// A Supermarket item with a fresh price check is exactly what a nudge
// should surface without you having to remember to look — the whole point
// of auto-checking on capture (shopping.js's runAutoPriceCheck, called from
// captureOutcomes.js's `supermarket` outcome and this file's own text
// capture) is that the next time you open the app, there's already a link
// ready. No lead-time window and no natural expiry, unlike most nudges
// here — it persists until the item's ticked done, same as an overdue task
// already does. `results` is price-sorted (searchShoppingItem's own doing),
// so [0] is the cheapest found, not necessarily the AI's own recommendation
// — good enough for a one-line nudge; the full reasoning is on the Shopping
// tab itself.
data.tasks.filter((t) => t.bucket !== 'done' && (t.contexts || []).includes('Supermarket') && t.priceCheck && t.priceCheck.results.length).forEach((t) => {
const best = t.priceCheck.results[0];
pool.push({
text: `"${t.title}" — ${best.retailer || 'a retailer'}${best.price ? ` ${best.price}` : ''}. Ready to buy.`,
target: { type: 'task', id: t.id },
signals: { kind: 'supermarket-ready', daysSince: daysSince(String(t.priceCheck.checkedAt).slice(0, 10)) },
category: 'task',
buyUrl: best.url,
});
});

buildHealthNudges(pool);
buildAirbnbNudges(pool);
buildBookingRequestNudges(pool);
buildModelReviewNudge(pool);
buildStockNudges(pool);

if (childArrMod && childArrMod.childArrangementNudges) { try { pool.push(...childArrMod.childArrangementNudges()); } catch (e) { console.warn('[nudges] child arrangements', e); } }
if (marriottMod && marriottMod.marriottNudges) { try { pool.push(...marriottMod.marriottNudges()); } catch (e) { console.warn('[nudges] marriott', e); } }
return pool;
}

// "You can buy this now." The stock check already knows what's available
// in her size -- this is the only part that reaches you without opening
// the Shopping tab and looking.
//
// Two shapes, because they're different news. Something newly buyable is
// worth acting on; something down to its last one is worth acting on
// SOON, and says so. A want whose check found nothing produces no nudge
// at all -- absence of news isn't news.
function buildStockNudges(pool) {
data.tasks.forEach((t) => {
if (!t.forConnectionId || t.wantState === 'suspended' || t.bucket === 'done') return;
const results = (t.stockCheck?.results || []).filter((r) => r.available.length);
if (!results.length) return;
const conn = data.connections.find((c) => c.id === t.forConnectionId);
const who = conn ? (conn.name || 'someone') : 'someone';
// Cheapest first: if only one thing is worth saying, say the one
// you'd most likely act on.
const best = results.reduce((a, b) => ((b.net != null && (a.net == null || b.net < a.net)) ? b : a));
const price = best.net != null ? ` — £${Number.isInteger(best.net) ? best.net : best.net.toFixed(2)}${best.code ? ` with ${best.code}` : ''}` : '';
const sizes = best.available.map((s) => s.size).join('/');
const lastOne = results.some((r) => r.available.some((s) => s.lastOne));
const more = results.length > 1 ? ` (+${results.length - 1} more in her size)` : '';
pool.push({
text: lastOne
? `${best.piece}${best.colour ? ` in ${best.colour}` : ''} is down to its last one in ${who}'s size ${sizes}${price}.`
: `${best.piece}${best.colour ? ` in ${best.colour}` : ''} is in stock in ${who}'s size ${sizes}${price}${more}.`,
target: { type: 'want', id: t.id },
signals: { kind: 'stock-available', lastOne, count: results.length },
category: 'shopping',
});
});
}

// Checkout -> "line up the clean" and check-in -> "greet the guest" --
// deliberately just reminders, not calendar entries of their own; the
// user adds cleaner/kids-staying events to Google Calendar by hand
// separately (js/features/airbnb.js's push only ever creates the
// RESERVATION event itself). No snooze/dismiss, matching every other
// nudge in this pool -- none of them have one, the pool re-shuffles each
// render instead.
// The monthly review of the booking model's projections and verdicts, in the first days of a month
// (see reviewDueMonth, js/features/bookingprojection.js). Clears once the review has been opened.
function buildModelReviewNudge(pool) {
const ym = reviewDueMonth();
if (!ym) return;
const name = new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long' });
pool.push({
text: `Review the booking model for ${name}: projections against what happened, and booking pace and typical stay from recent requests.`,
target: { type: 'modelReview', id: ym },
signals: { kind: 'model-review', month: ym },
category: 'airbnb',
});
}

// O4: a booking request nobody has answered yet and whose check-in is still ahead. Requests to book are
// time-limited, so every waiting one is nudged until it is decided (accepted, declined, gone direct) or the
// check-in passes. Enquiries are not nudged: they are only a question. Clicking opens the request.
function buildBookingRequestNudges(pool) {
const today = todayStr();
(data.bookingRequests || []).forEach((q) => {
if (q.kind !== 'request' || q.decision || !q.checkin || q.checkin < today) return;
const listing = data.airbnbListings.find((l) => l.id === q.listingId);
const dIn = daysUntil(q.checkin);
pool.push({
text: `Booking request waiting: ${q.guestName || 'a guest'}${listing ? ` for ${listing.label || listing.prefix || 'a listing'}` : ''}, check-in ${dIn === 0 ? 'today' : dIn === 1 ? 'tomorrow' : `in ${dIn} days`} — accept or decline.`,
target: { type: 'bookingRequest', id: q.id },
signals: { kind: 'booking-request-waiting', daysUntil: dIn },
category: 'airbnb',
});
});
}

function buildAirbnbNudges(pool) {
data.airbnbReservations.forEach((r) => {
if ((r.status || 'booked') !== 'booked') return; // completed and cancelled stays stay on file but need nothing doing
if (!r.confirmationCode && !r.guestName && r.income == null && !r.accruedAt && (r.source || 'ics') === 'ics') return; // unconfirmed: may be an enquiry hold (isUnconfirmedStay)
const listing = data.airbnbListings.find((l) => l.id === r.listingId);
if (!listing) return;
const label = listing.label || listing.prefix || 'A listing';
const dOut = daysUntil(r.checkout);
if (listing.needsCleaning && dOut >= 0 && dOut <= AIRBNB_CLEAN_LEAD_DAYS) {
pool.push({
text: `${label}: checkout ${dOut === 0 ? 'today' : `in ${dOut} day${dOut === 1 ? '' : 's'}`} — line up the clean.`,
target: { type: 'airbnb', id: r.id },
signals: { kind: 'airbnb-clean', daysUntil: dOut },
category: 'airbnb',
});
}
const dIn = daysUntil(r.checkin);
if (dIn >= 0 && dIn <= AIRBNB_GREET_LEAD_DAYS) {
pool.push({
text: `${label}: ${r.guestName || 'a guest'} checks in ${dIn === 0 ? 'today' : 'tomorrow'}.`,
target: { type: 'airbnb', id: r.id },
signals: { kind: 'airbnb-greet', daysUntil: dIn },
category: 'airbnb',
});
}
// Key handoff reminders -- only meaningful once at least one keyring is
// actually assigned to this reservation (data.airbnbKeyAssignments, see
// airbnb.js's own drag-and-drop). Pre-checkin: still sitting with
// you/concierge/etc. the day before -- worth checking how it's actually
// reaching the guest. Post-checkout: still shows as with the guest days
// after they've left -- it didn't come back yet, worth chasing before
// it's forgotten. Both clear themselves once the key's own custodian
// changes, same as every other nudge here resolving via its underlying
// condition going false.
const assignedKeys = data.airbnbKeyAssignments
.filter((a) => a.reservationId === r.id)
.map((a) => data.airbnbKeys.find((k) => k.id === a.keyId))
.filter(Boolean);
if (assignedKeys.length) {
if (dIn >= 0 && dIn <= AIRBNB_GREET_LEAD_DAYS && assignedKeys.some((k) => k.custodian !== 'guest')) {
pool.push({
text: `${label}: how's ${r.guestName || 'the guest'} getting their key ${dIn === 0 ? 'today' : 'tomorrow'}?`,
target: { type: 'airbnb', id: r.id },
signals: { kind: 'airbnb-key-handoff', daysUntil: dIn },
category: 'airbnb',
});
}
if (dOut < 0 && -dOut <= AIRBNB_CLEAN_LEAD_DAYS && assignedKeys.some((k) => k.custodian === 'guest')) {
pool.push({
text: `${label}: where did the key go after checkout ${-dOut === 1 ? 'yesterday' : `${-dOut} days ago`}?`,
target: { type: 'airbnb', id: r.id },
signals: { kind: 'airbnb-key-reconcile', daysSince: -dOut },
category: 'airbnb',
});
}
}
});
}

// Sleep/weight/exercise only — heart rate and oxygen saturation are left out
// deliberately. The Health tab's HR range is known to be a partial picture
// while the bridge app's sync window is still catching up (see the Health
// tab investigation), so a nudge built on it would just be reacting to a
// sync gap, not a real signal. Steps/sleep/weight/exercise don't have that
// problem — they're either present for a day or they're not.
function buildHealthNudges(pool) {
const days = data.healthDaily || [];
const recent = days.slice(0, 7); // newest first, per healthparse.js

const sleepNights = recent.filter((d) => d.sleepMinutes > 0);
if (sleepNights.length >= 2) {
const avgMins = sleepNights.reduce((sum, d) => sum + d.sleepMinutes, 0) / sleepNights.length;
if (avgMins < 360) { // under 6h average
const avgH = Math.round((avgMins / 60) * 10) / 10;
pool.push({
text: `Average sleep the last ${sleepNights.length} logged nights is ${avgH}h — worth an early night?`,
target: { type: 'health' },
signals: { kind: 'health-low-sleep', avgHours: avgH },
category: 'health',
});
}
}

// Weigh-ins from the phone/watch AND the Renpho scale, one per date (the
// scale's reading wins when both exist), so someone who only uses the
// scale still gets this nudge.
const weightByDate = new Map();
days.forEach((d) => { if (d.weightKg != null) weightByDate.set(d.date, d.weightKg); });
(data.renphoDaily || []).forEach((d) => { if (d.weightKg != null) weightByDate.set(d.date, d.weightKg); });
const weighIns = [...weightByDate.entries()]
.map(([date, weightKg]) => ({ date, weightKg }))
.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // newest first
if (weighIns.length >= 2) {
const latest = weighIns[0];
const prior = weighIns[1];
const delta = Math.round((latest.weightKg - prior.weightKg) * 10) / 10;
const gapDays = Math.round((new Date(latest.date) - new Date(prior.date)) / 86400000);
if (Math.abs(delta) >= 1 && gapDays >= 3) {
pool.push({
text: `Weight's ${delta > 0 ? 'up' : 'down'} ${Math.abs(delta)}kg over the last ${gapDays} days — ${latest.weightKg}kg as of ${formatHealthDate(latest.date)}.`,
target: { type: 'health' },
signals: { kind: 'health-weight-trend', deltaKg: delta, daysSince: gapDays },
category: 'health',
});
}
}

const withCoverage = recent.filter((d) => d.steps > 0 || d.sleepMinutes > 0);
if (withCoverage.length >= 5 && recent.every((d) => d.exerciseMinutes === 0)) {
pool.push({
text: `No exercise logged in the last week.`,
target: { type: 'health' },
signals: { kind: 'health-no-exercise', daysSince: 7 },
category: 'health',
});
}
}

function formatHealthDate(iso) {
const d = new Date(`${iso}T00:00:00`);
return isNaN(d) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function goToTarget(target) {
if (!target) return;
const tab = TARGET_TABS[target.type];
if (tab) switchTab(tab);
if (target.type === 'connection') {
import('./connections.js').then((m) => {
m.expandConnection(target.id);
setTimeout(() => scrollAndFlash(`[data-conn-row="${target.id}"]`), 80);
});
} else if (target.type === 'search') {
setTimeout(() => {
const searchInput = document.getElementById('conn-search');
searchInput.value = target.term;
searchInput.dispatchEvent(new Event('input'));
searchInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
}, 50);
} else if (target.type === 'habit') {
setTimeout(() => scrollAndFlash(`[data-habit-row="${target.id}"]`), 50);
} else if (target.type === 'goal') {
setTimeout(() => scrollAndFlash(`[data-goal-row="${target.id}"]`), 50);
} else if (target.type === 'job') {
setTimeout(() => scrollAndFlash(`[data-job-row="${target.id}"]`), 50);
} else if (target.type === 'voucher') {
setTimeout(() => scrollAndFlash(`[data-voucher-row="${target.id}"]`), 50);
} else if (target.type === 'want') {
// Lands on the shopping row itself rather than opening the task:
// the stock result you're being nudged about is rendered there, so
// that's where the nudge's own claim can actually be checked.
setTimeout(() => scrollAndFlash(`[data-shop-open="${target.id}"]`), 80);
} else if (target.type === 'media') {
// revealMediaItem clears the list's own filters first when the item
// is finished or filtered out, same as the 'connection' branch's
// expandConnection does for a collapsed card.
import('./media.js').then((m) => m.revealMediaItem(target.id));
} else if (target.type === 'financeAccount') {
// financeaccounts.js's own expandAccountRow() does the open-then-
// scroll-and-flash itself (the account card is a <details>, unlike a
// voucher's flat row, so it needs marking open before anything can be
// scrolled to) -- dynamically imported, same pattern the 'connection'
// branch above already uses for its own feature file.
import('./financeaccounts.js').then((m) => m.expandAccountRow(target.id));
} else if (target.type === 'switchOffers') {
// Deliberately just scrolls there -- the scan itself costs an API call
// and is a manual button press, not something a nudge click should
// trigger on your behalf.
setTimeout(() => scrollAndFlash('#switch-offers-panel'), 50);
} else if (target.type === 'calendar') {
setTimeout(() => scrollAndFlash(`[data-cal-row="${CSS.escape(target.name)}"]`), 50);
} else if (target.type === 'airbnb') {
setTimeout(() => scrollAndFlash(`[data-airbnb-row="${target.id}"]`), 50);
} else if (target.type === 'bookingRequest') {
setTimeout(() => { const d = document.getElementById('booking-requests'); if (d) d.open = true; scrollAndFlash(`[data-bkreq="${CSS.escape(target.id)}"]`); }, 80);
} else if (target.type === 'modelReview') {
setTimeout(() => { const d = document.getElementById('model-review'); if (d) { d.open = true; scrollAndFlash('#model-review'); } }, 80);
} else if (target.type === 'business') {
setTimeout(() => scrollAndFlash(`[data-idea-row="${target.id}"]`), 50);
} else if (target.type === 'task') {
setTimeout(() => scrollAndFlash(`[data-task-row="${target.id}"], [data-alloc-card="${target.id}"]`), 50);
} else if (target.type === 'agentInbox') {
setTimeout(() => scrollAndFlash('#agent-inbox-panel'), 50);
} else if (target.type === 'marriott') {
import('./marriottpoints.js').then((m) => m.revealMarriott(target.id));
} else if (target.type === 'childArrangement') {
import('./childarrangements.js').then((m) => m.revealWindow(target.id));
} else if (target.type === 'trip') {
import('./travel.js').then((m) => m.revealTrip(target.id));
} else if (target.type === 'trip-suggestion') {
import('./travel.js').then(async (m) => {
const people = data.connections
.filter((c) => target.connectionIds.includes(c.id))
.map((c) => ({ id: c.id, name: c.name, relation: 'other', connectionId: c.id }));
const trip = await m.createTrip({ title: `${target.location} trip`, destinations: target.location ? [target.location] : [], people });
m.revealTrip(trip.id);
});
}
}

function itemKey(n) {
return `${n.target.type}:${n.target.id || n.target.term || n.target.name || n.target.location}:${n.text}`;
}

// A stable fingerprint of the current pool. Changes whenever an item is
// added/removed, or when any signal in its text changes (e.g. "3 days"
// becomes "4 days" tomorrow) — so a stale AI ranking never gets reused past
// the day it was computed for.
function poolSignature(pool) {
return pool.map(itemKey).sort().join('|');
}

// Round-robins across categories (one from dating, one from task, one from
// health, ...) before ever repeating a category, so the instant fallback
// shown while the AI ranking is still thinking is already a reasonable,
// varied set rather than whatever the dice happened to favour -- a pool
// with 15 overdue-contact nudges and one business idea would otherwise show
// 4 dating nudges nearly every shuffle just by sample size. Shuffled within
// each category too, so repeated shuffles still vary.
function diversePick(pool, n) {
const byCategory = new Map();
pool.forEach((item) => {
const cat = item.category || 'other';
if (!byCategory.has(cat)) byCategory.set(cat, []);
byCategory.get(cat).push(item);
});
byCategory.forEach((items) => items.sort(() => Math.random() - 0.5));
const cats = [...byCategory.keys()].sort(() => Math.random() - 0.5);
const picked = [];
for (let round = 0; picked.length < n && picked.length < pool.length; round++) {
let addedThisRound = false;
for (const cat of cats) {
if (picked.length >= n) break;
const items = byCategory.get(cat);
if (items[round]) { picked.push(items[round]); addedThisRound = true; }
}
if (!addedThisRound) break;
}
return picked;
}

// A nudge earns an inline "mark it done right here" button only when
// there's ONE unambiguous action that resolves it -- a goal's progress
// slider or "check for new offers" don't have that, so most nudges stay
// click-to-navigate only. label/action are resolved lazily (dynamic
// import, matching goToTarget's own connections.js import below) so
// nudges.js doesn't need to statically depend on every feature file just
// to build its own text.
function quickCompleteFor(n) {
const target = n.target;
switch (n.signals && n.signals.kind) {
case 'overdue-contact':
return { label: 'Contacted', action: async () => (await import('./connections.js')).logContactNow(target.id) };
case 'todo':
return { label: 'Done', action: async () => (await import('./connections.js')).setTodoDone(target.id, target.todoId, true) };
case 'habit-streak-broken':
return { label: 'Log it', action: async () => (await import('./habits.js')).logHabitToday(target.id) };
default:
return null;
}
}

function paintNudgeList(list) {
const el = document.getElementById('nudges-list');
currentShown = list;
if (list.length === 0) {
el.innerHTML = '<div class="nudge-empty">Nothing to nudge you about right now.</div>';
return;
}
el.innerHTML = `<div class="nudge-list">${list.map((n, i) => {
const quick = quickCompleteFor(n);
return `<div class="nudge-item" data-nudge-idx="${i}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
<span>${escapeHtml(n.text)} &rarr;</span>
${n.buyUrl ? `<a href="${escapeHtml(safeHref(affiliateLink(n.buyUrl)))}" target="_blank" rel="noopener noreferrer" class="add-btn" data-nudge-buy="${i}" style="padding:4px 9px;font-size:11px;flex-shrink:0;">Buy &rarr;</a>` : ''}
${quick ? `<button type="button" class="add-btn" data-nudge-quick="${i}" style="padding:4px 9px;font-size:11px;flex-shrink:0;">${escapeHtml(quick.label)}</button>` : ''}
</div>`;
}).join('')}</div>`;
el.querySelectorAll('[data-nudge-idx]').forEach((item) => {
item.addEventListener('click', () => {
goToTarget(currentShown[parseInt(item.dataset.nudgeIdx, 10)].target);
});
});
// A real navigable link, not a resolve-and-disappear quick action (unlike
// quickCompleteFor's buttons below) — buying doesn't mark the task done,
// that's still a manual tick once it's actually arrived, same as any other
// shopping item. Only needs to stop the click reaching the item-level
// listener above, which would otherwise ALSO navigate to the task.
el.querySelectorAll('[data-nudge-buy]').forEach((link) => {
link.addEventListener('click', (e) => e.stopPropagation());
});
// Bound AFTER the item-level click above, on the button itself -- and
// stops the click there, so tapping "Contacted" resolves the nudge in
// place instead of also navigating away to the connection it was about.
el.querySelectorAll('[data-nudge-quick]').forEach((btn) => {
btn.addEventListener('click', async (e) => {
e.stopPropagation();
const n = currentShown[parseInt(btn.dataset.nudgeQuick, 10)];
const quick = quickCompleteFor(n);
if (!quick) return;
btn.disabled = true;
btn.textContent = '✓';
await quick.action();
// The nudge's own underlying condition (overdue, undone todo, broken
// streak) is now resolved, so a fresh pool naturally won't include it
// any more -- simplest correct way to make it disappear, rather than
// hand-splicing this one item out of a list an AI ranking may have
// ordered.
renderNudges();
});
});
}

// A cheap LOCAL stand-in for "roughly how urgent", used only to trim the
// candidate list below -- not a substitute for the AI's own judgement
// (which still sees every signal on whatever it's actually shown).
// Larger daysSince/daysUntil-till-soon/priority/priorStreak/progress-gap
// all read as more worth surfacing; an item with no numeric signal at
// all (a bare "creative" suggestion, say) scores 0, not excluded --
// candidatesForRanking's own per-category round-robin below is what
// keeps a 0-scoring category from being shut out entirely.
function urgencyScore(n) {
const s = n.signals || {};
let score = 0;
if (typeof s.daysSince === 'number' && isFinite(s.daysSince)) score = Math.max(score, s.daysSince);
if (typeof s.daysUntil === 'number' && isFinite(s.daysUntil)) score = Math.max(score, 30 - s.daysUntil);
if (typeof s.priority === 'number') score += s.priority * 5;
if (typeof s.priorStreak === 'number') score += s.priorStreak;
if (typeof s.progress === 'number') score += (100 - s.progress) / 5;
if (typeof s.count === 'number') score += s.count;
if (typeof s.gaps === 'number') score += s.gaps * 3;
if (typeof s.deltaKg === 'number') score += Math.abs(s.deltaKg) * 5;
return score;
}

// Caps what actually gets shipped to the ranking call -- confirmed live
// as a real cost problem: an unbounded pool (every overdue connection,
// every open todo, every stale task...) was being JSON-stringified into
// the prompt IN FULL every single call, which scales with how much data
// is in the app, not with the 6 items that ever get chosen. Same
// category-round-robin shape diversePick already uses for its own
// instant fallback, so a rare/low-signal category still gets a fair
// shot -- but deterministic (urgency-sorted within each category, no
// Math.random() anywhere), unlike diversePick's own shuffle: an
// unchanged pool has to produce the exact same trimmed set every time,
// or renderNudges' aiCache (keyed on the pool's own signature) would
// never hit, turning "nothing actually changed" into a fresh, full-price
// call on every single render.
const RANK_CANDIDATE_CAP = 60;
function candidatesForRanking(pool) {
if (pool.length <= RANK_CANDIDATE_CAP) return pool;
const byCategory = new Map();
pool.forEach((item) => {
const cat = item.category || 'other';
if (!byCategory.has(cat)) byCategory.set(cat, []);
byCategory.get(cat).push(item);
});
byCategory.forEach((items) => items.sort((a, b) => urgencyScore(b) - urgencyScore(a)));
const cats = [...byCategory.keys()].sort();
const picked = [];
for (let round = 0; picked.length < RANK_CANDIDATE_CAP; round++) {
let addedThisRound = false;
for (const cat of cats) {
if (picked.length >= RANK_CANDIDATE_CAP) break;
const items = byCategory.get(cat);
if (items[round]) { picked.push(items[round]); addedThisRound = true; }
}
if (!addedThisRound) break;
}
return picked;
}

// Asks Claude to pick and order the TOP_N items worth surfacing right now,
// balancing urgency (deadlines/expiries/events), importance (priority/
// rating), and neglect (long overdue). Returns pool items, not rewritten
// text — the model only chooses indices, so a bad response can never
// hallucinate a click target that doesn't exist.
async function rankWithAI(pool) {
const candidates = candidatesForRanking(pool);
const items = candidates.map((n, i) => ({ i, text: n.text, category: n.category || 'other', ...n.signals }));
const prompt = `You're picking which reminders to surface on someone's personal dashboard home screen. Below is a JSON array of candidate reminders, each with an index "i", the reminder text, a "category" (dating, task, health, business, habit, goal, job, voucher, calendar, creative), and signal fields explaining why it might matter: daysSince/daysUntil (age or time to a deadline), priority (1-5, how much they personally rated that person/goal), progress (% complete, lower means more room to matter), priorStreak (a habit streak that just broke — bigger is a bigger loss), stage/kind (further context). Choose the ${TOP_N} most worth showing RIGHT NOW. Balance genuine time pressure (something expiring or happening soon), importance (high priority/rating items), and neglect (things aged the longest) — don't just pick the single biggest number in one field. Also actively prefer a MIX of categories over filling most slots from one — a panel that's nothing but "reach out to so-and-so" reads as naggy and one-note even when each one is individually justified. Only repeat a category if the pool genuinely has nothing else worth surfacing. Avoid picking near-duplicate items about the same person or thing. Respond with ONLY a JSON array of the chosen "i" values, most important first, e.g. [3,0,7,1]. No other text.

${JSON.stringify(items)}`;
const { data: order } = await callTextJson(prompt, RANK_MAX_TOKENS, RANK_MODEL, 'Smart nudges', 'low');
if (!Array.isArray(order)) throw new Error('Unexpected response shape from ranking call');
const picked = order.filter((i) => Number.isInteger(i) && i >= 0 && i < candidates.length).map((i) => candidates[i]);
return picked.slice(0, TOP_N);
}

async function renderNudges() {
// Folded away on the Today page: drawn when the fold opens, so a ranking nobody sees is never paid for.
const fold = document.getElementById('today-more');
if (fold && !fold.open) return;
currentPool = buildNudgePool();
const myGen = ++renderGen;
const status = document.getElementById('nudges-ai-status');
if (status) status.textContent = '';

if (currentPool.length === 0) {
paintNudgeList([]);
return;
}

const settings = await getLocalSettings();
if (myGen !== renderGen) return;
if (!settings.smartNudges) {
paintNudgeList(diversePick(currentPool, TOP_N));
return;
}

const sig = poolSignature(currentPool);
if (aiCache.signature === sig && aiCache.order) {
paintNudgeList(aiCache.order);
return;
}

// Smart mode, and nothing cached for this exact pool yet — show a diverse
// pick instantly so the panel isn't empty, then swap in Claude's ranking
// when it's ready. Both passes are diversity-aware, so the swap reads as a
// refinement rather than a contradiction.
paintNudgeList(diversePick(currentPool, TOP_N));
if (status) status.textContent = 'Thinking…';
try {
const ranked = await rankWithAI(currentPool);
if (myGen !== renderGen) return;
if (ranked.length > 0) {
aiCache = { signature: sig, order: ranked };
paintNudgeList(ranked);
}
if (status) status.textContent = '';
} catch (err) {
if (myGen !== renderGen) return;
console.error('Smart nudges failed, showing a random pick instead:', err);
if (status) {
if (err instanceof MissingKeyError) status.innerHTML = `Add an Anthropic API key in ${MISSING_KEY_LINK_HTML} to enable smart nudges.`;
else status.textContent = "Couldn't rank smartly — showing a random pick instead.";
}
}
}

async function shuffleNudges() {
const settings = await getLocalSettings();
if (settings.smartNudges) aiCache = { signature: '', order: null }; // force a fresh AI call
await renderNudges();
}

function initNudges() {
const fold = document.getElementById('today-more');
if (fold) fold.addEventListener('toggle', () => { if (fold.open) renderNudges(); });
document.getElementById('shuffle-nudge-btn').addEventListener('click', shuffleNudges);
const toggle = document.getElementById('smart-nudges-toggle');
if (toggle) {
getLocalSettings().then((settings) => { toggle.checked = !!settings.smartNudges; });
toggle.addEventListener('change', async () => {
await setLocalSetting('smartNudges', toggle.checked);
renderNudges();
});
}
}

export { renderNudges, initNudges };
