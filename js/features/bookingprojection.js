// Saved projections of the voids (the free nights between now and the end of the sixth full month, or 13 months for the weekly long run): run on
// request, kept in data.bookingProjections, drawn onto the Letting charts, and compared with what
// happened by the monthly model review (js/features/modelreview.js). The engine is
// js/features/bookingmodel.js (makeProjection).
import { data, queueSave, blankBookingProjection } from '../state.js';
import { todayStr, dateStrAdd } from '../utils.js';
import { isUnconfirmedStay } from '../icsparse.js';

const KEEP_DAYS = 400;
// A projection this many days old is called stale on the charts: the calendar has moved on.
const STALE_DAYS = 7;
// v953: the standard run covers the rest of this month plus SIX full calendar months (span 7 in
// defaultProjectionEnd's terms); a LONG run, made by the scheduled task about weekly, reaches 13 months
// so the income chart's year ahead has something to draw. A shorter run never hides a longer one's far
// months: projectionForMonth picks, per month, the newest projection that covers it.
const STANDARD_SPAN = 7;
const LONG_SPAN = 13;
const LONG_EVERY_DAYS = 7;

const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);

function showProjection() { return data.prefs.showProjection !== false; }

// The saved projection in use: from the most recent day one was made, the one reaching furthest, then the newest.
// (Two can exist for one day when another device or tab re-ran a three-month one before the six-month one reached
// it; the shorter, slightly newer one must not hide the far months.)
function latestProjection() {
const today = todayStr();
const list = (data.bookingProjections || []).filter((p) => p.to && p.to > today);
list.sort((a, b) => String(b.today).localeCompare(String(a.today)) || String(b.to).localeCompare(String(a.to)) || String(b.madeAt).localeCompare(String(a.madeAt)));
return list[0] || null;
}

// What the charts draw: the latest projection, if the pref is on and `ym` is a month it covers.
function projectionForMonth(ym) {
if (!showProjection()) return null;
const p = latestProjection();
if (p && p.months && p.months[ym]) return p;
// A month past the latest one's reach: the newest projection that does cover it (the weekly long run).
const today = todayStr();
const list = (data.bookingProjections || []).filter((x) => x.to && x.to > today && x.months && x.months[ym]);
list.sort((a, b) => String(b.today).localeCompare(String(a.today)) || String(b.madeAt).localeCompare(String(a.madeAt)));
return list[0] || null;
}

function ageDays(p) { return Math.max(0, daysBetween(String(p.madeAt).slice(0, 10) || p.today, todayStr())); }

function statusText(p = latestProjection()) {
if (!p) return 'No projection yet.';
const age = ageDays(p);
const when = age === 0 ? 'today' : `${age} day${age === 1 ? '' : 's'} ago`;
const short = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
// From an older projection, only the nights still ahead count (isLiveNight); the frozen total included the days since.
const today = todayStr();
let ahead = p.total.expected, live = p.voids;
if (p.today < today) {
ahead = 0;
live = p.voids.filter((v) => v.to > today);
live.forEach((v) => { for (let i = 0; i < v.nights; i++) if (dateStrAdd(v.from, i) >= today) ahead += v.nightIncome[i] || 0; });
}
return `Projected ${when}: ${short(p.today < today ? today : p.today)} to ${short(dateStrAdd(p.to, -1))}, about £${Math.round(ahead).toLocaleString('en-GB')} more from ${live.length} void${live.length === 1 ? '' : 's'}${age >= STALE_DAYS ? ' (out of date: run it again)' : ''}.`;
}

// Per room, the projected income and probability of being booked for each date: the voids' per-night
// arrays laid out by date. Map key `${roomKey}|${date}` -> {p, income}.
function projectedNights(p) {
const out = new Map();
(p.voids || []).forEach((v) => {
for (let i = 0; i < v.nights; i++) out.set(`${v.roomKey}|${dateStrAdd(v.from, i)}`, { p: v.nightProb[i] || 0, income: v.nightIncome[i] || 0, voidId: v.id });
});
return out;
}

// The room-nights booked right now, as `${roomKey}|${date}`. A saved projection only knows the bookings
// there were when it was made; a stay that came in since sits on nights it still counts as free (confirmed
// live: an En-Suite stay drawn under a projected void, its income counted twice on the pace line). Every
// reader of a saved projection skips these nights. Cancelled stays and unconfirmed enquiries don't count.
function bookedNightKeys(reservations, roomKeyOf) {
const out = new Set();
(reservations || []).forEach((s) => {
if (!s || s.status === 'cancelled' || !s.checkin || !s.checkout || isUnconfirmedStay(s)) return;
const rk = roomKeyOf(s.listingId);
for (let d = s.checkin, k = 0; d < s.checkout && k < 400; d = dateStrAdd(d, 1), k++) out.add(`${rk}|${d}`);
});
return out;
}

// Whether a saved projection's night still counts as "projected, not yet booked": not before today (a past
// night is either booked or gone; tonight can still sell) and not booked since the projection was made.
// Every chart/total that draws a saved projection goes through this, so a projection a few days old never
// shows income for yesterday. The model review reads p.months directly: it scores what was projected then.
function isLiveNight(roomKey, date, booked, today = todayStr()) {
return date >= today && !(booked && booked.has(`${roomKey}|${date}`));
}

// Expected projected nights and income by date (all rooms, or one room), for the pace charts.
// `booked` (from bookedNightKeys) leaves out nights booked since the projection was made; past nights are left out too.
function projectedByDate(p, roomKey = '', booked = null) {
const out = new Map();
const today = todayStr();
(p.voids || []).forEach((v) => {
if (roomKey && v.roomKey !== roomKey) return;
for (let i = 0; i < v.nights; i++) {
const d = dateStrAdd(v.from, i);
if (!isLiveNight(v.roomKey, d, booked, today)) continue;
const cur = out.get(d) || { nights: 0, income: 0 };
cur.nights += v.nightProb[i] || 0; cur.income += v.nightIncome[i] || 0;
out.set(d, cur);
}
});
return out;
}

// One month of a saved projection as it stands now, per room: {nights, income} of its live nights only
// (isLiveNight). Replaces reading p.months[ym], which is frozen at the day the projection was made.
function projectedMonthNow(p, ym, booked = null) {
const rooms = {};
let nights = 0, income = 0;
const today = todayStr();
const first = `${ym}-01`;
const [y, m] = ym.split('-').map(Number);
const next = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
(p.voids || []).forEach((v) => {
if (!(v.to > first && v.from < next)) return;
for (let i = 0; i < v.nights; i++) {
const d = dateStrAdd(v.from, i);
if (d < first || d >= next || !isLiveNight(v.roomKey, d, booked, today)) continue;
const r = rooms[v.roomKey] || (rooms[v.roomKey] = { nights: 0, income: 0 });
const pn = v.nightProb[i] || 0, inc = v.nightIncome[i] || 0;
r.nights += pn; r.income += inc; nights += pn; income += inc;
}
});
return { nights, income, rooms };
}

// Lets the page paint between slices. In a background tab there is nothing to paint and the browser clamps
// timers to a second or a minute (a half-minute run took many minutes), so there it just carries on.
function yieldToPage() {
if (typeof document !== 'undefined' && document.hidden) return Promise.resolve();
return new Promise((resolve) => setTimeout(resolve, 0));
}

// A void the projection expects to fill with less than one night, and less than half its nights: as
// it stands it will most likely stay empty. A void running past the projection window isn't judged
// (its far end isn't known).
const DEAD_VOID_NIGHTS = 1;
function isDeadVoid(v) {
return !!v && !v.open && v.nights >= 1 && v.expectedNights < DEAD_VOID_NIGHTS && v.expectedNights < v.nights * 0.5;
}
// The dead voids still ahead in a projection.
function deadVoidsOf(p = latestProjection()) {
const today = todayStr();
return p ? (p.voids || []).filter((v) => v.to > today && isDeadVoid(v)) : [];
}
const deadKey = (v) => `${v.roomKey}|${v.from}|${v.to}`;
const shortDay = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const money0 = (n) => `£${Math.round(n).toLocaleString('en-GB')}`;

// What to change on Airbnb for a dead void, in words, from the option the model found best.
function adviceText(v, a) {
if (!a || !a.best) return 'No change the model tried (1-night stays, a price cut) beats leaving it as it is.';
const { best, base } = a;
const parts = [];
if (best.minNights < a.curMin) parts.push(`allow ${best.minNights}-night stays`);
if (best.pct > 0) parts.push(`take about ${best.pct}% off`);
return `${parts.join(' and ')}: expected ${money0(base.net)} → ${money0(best.net)} after cleaning (${base.nights.toFixed(1)} → ${best.nights.toFixed(1)} nights booked of ${v.nights}).`;
}

// For each dead void: what the model says to change, and a task for you to make the change on Airbnb.
async function assessDeadVoids(record, ctx, params, model) {
const dead = deadVoidsOf(record).slice(0, 8);
record.deadVoids = [];
if (!dead.length) return;
const { captureTask } = await import('./tasks.js');
for (const v of dead) {
let advice = null;
try { advice = model.optimiseVoid(ctx, v, { params }); } catch (err) { console.error('Dead void modelling failed:', err); }
if (advice && advice.error) advice = null;
const key = deadKey(v);
let task = (data.tasks || []).find((t) => t.source && t.source.kind === 'dead void' && t.source.key === key);
const text = adviceText(v, advice);
if (!task && advice && advice.best) {
const what = [advice.best.minNights < advice.curMin ? 'allow 1-night stays' : '', advice.best.pct > 0 ? `${advice.best.pct}% off` : ''].filter(Boolean).join(' + ');
task = captureTask({
title: `Airbnb: ${what} for ${shortDay(v.from)}–${shortDay(v.to)} (${v.roomLabel})`,
notes: `A dead void: ${v.nights} free night${v.nights === 1 ? '' : 's'}, ${shortDay(v.from)} to ${shortDay(v.to)} in ${v.roomLabel}, expected to fill only ${v.expectedNights.toFixed(1)} of them. ${text}`,
source: { kind: 'dead void', label: 'Dead void', key, roomKey: v.roomKey, from: v.from, to: v.to },
});
}
record.deadVoids.push({ id: v.id, roomKey: v.roomKey, from: v.from, to: v.to, nights: v.nights, expectedNights: v.expectedNights, text, gain: advice && advice.best ? advice.gain : 0, best: advice && advice.best ? { minNights: advice.best.minNights, pct: advice.best.pct } : null, taskId: task ? task.id : '' });
}
}

// The void plans (what you set on Airbnb) this projection was made with, kept on it, and for every void a plan touches the
// same void projected WITHOUT any plan (same demand, same random draws) next to the with-plan figures. Both are needed
// for the model review to judge a plan: what actually happened can be set against either.
async function attachPlans(result, ctx, proj, model) {
const today = todayStr();
const plans = (ctx.s.voidPlans || [])
.filter((p) => p && p.roomKey && p.to > today && (p.minNights != null || Number(p.discountPct) > 0))
.map((p) => ({ id: p.id, roomKey: p.roomKey, from: p.from, to: p.to, minNights: p.minNights == null ? null : Number(p.minNights), discountPct: Number(p.discountPct) || 0, madeOn: p.madeOn || '' }));
result.plans = plans;
if (!plans.length) return;
try {
const bare = model.makeProjection({ ...ctx, s: { ...ctx.s, voidPlans: [] } }, { from: result.from, to: result.to, runs: proj.runs, params: proj.params });
if (bare.error) return;
while (!bare.step(25)) await yieldToPage();
const b = bare.finish();
result.voids.forEach((v) => {
const hit = plans.filter((p) => p.roomKey === v.roomKey && p.from < v.to && p.to > v.from);
if (!hit.length) return;
v.planIds = hit.map((p) => p.id);
const bv = b.voids.find((x) => x.id === v.id);
if (bv) v.noPlan = { expectedNights: bv.expectedNights, expected: bv.expected, nightProb: bv.nightProb, nightIncome: bv.nightIncome };
});
} catch (err) { console.error('Projection without the plans failed:', err); }
}

// One run at a time: a second request (a push while one is going) waits for and shares the first.
let inflight = null;
// Runs the projection (in slices, so the page keeps responding), saves it and returns the record.
// `onProgress(0..1)` for a status line.
function runProjection(opts = {}) {
// A run asked for with a set span while a quiet refresh is under way waits for it, then runs its own.
if (inflight && opts.months) return inflight.catch(() => {}).then(() => runProjection(opts));
if (!inflight) inflight = runProjectionOnce(opts).finally(() => { inflight = null; });
return inflight;
}

// `months`: the span in defaultProjectionEnd's terms (STANDARD_SPAN, or LONG_SPAN for the weekly long run).
async function runProjectionOnce({ onProgress = () => {}, months = null } = {}) {
const model = await import('./bookingmodel.js');
const ctx = model.buildContext();
const span = months || STANDARD_SPAN;
const proj = model.makeProjection(ctx, { to: model.defaultProjectionEnd(ctx.today, span) });
if (proj.error) return { error: proj.error };
while (!proj.step(25)) {
onProgress(proj.progress);
await yieldToPage();
}
const result = proj.finish();
if (result.error) return { error: result.error };
delete result.stayEnds; // for the Superhost forecast only, not kept with the projection
await attachPlans(result, ctx, proj, model);
const record = blankBookingProjection({ ...result, madeAt: new Date().toISOString() });
try { await assessDeadVoids(record, ctx, proj.params, model); } catch (err) { console.error('Dead void check failed:', err); }
// One per day: a re-run replaces today's, unless today's already reaches further (a long run), so a
// standard re-run after a booking never wipes the far months. Older ones past the retention are dropped.
const cutoff = dateStrAdd(todayStr(), -KEEP_DAYS);
data.bookingProjections = (data.bookingProjections || []).filter((p) => (p.today !== record.today || String(p.to) > String(record.to)) && String(p.today) >= cutoff);
data.bookingProjections.push(record);
queueSave();
import('./superhost.js').then((m) => m.invalidateSuperhostProjection()).catch(() => {}); // the Superhost forecast re-projects too
import('./ticker.js').then((m) => m.renderTicker()).catch(() => {});
return { record };
}

// Re-runs the projection after something changed the bookings (a stay pushed to the calendar) and
// redraws everything that shows it. Quiet: a failure here is only logged.
async function refreshProjection(opts = {}) {
try {
const r = await runProjection(opts);
if (r.error) return r;
const occ = await import('./lettingoccupancy.js');
occ.renderLettingOccupancy();
import('./letting.js').then((m) => m.renderLetting()).catch(() => {});
return r;
} catch (err) {
console.error('Projection refresh failed:', err);
return { error: String(err.message || err) };
}
}

// A long run (LONG_SPAN) of the current model version made in the last LONG_EVERY_DAYS. v959: the version counts too,
// so a model upgrade re-runs the far months instead of leaving them on the old model's long run.
function hasFreshLong(model, today = todayStr()) {
const longEnd = model.defaultProjectionEnd(today, LONG_SPAN);
return (data.bookingProjections || []).some((x) => String(x.to) >= longEnd && Number(x.modelVersion || 1) === Number(model.MODEL_VERSION) && daysBetween(x.today || today, today) < LONG_EVERY_DAYS);
}
// v953: the scheduled task (scheduled.js 'projection'). A standard run when there is none from today or the
// model has changed since the latest; a long run when none reaching LONG_SPAN was made in LONG_EVERY_DAYS.
async function scheduledProjection() {
const model = await import('./bookingmodel.js');
const today = todayStr();
const p = latestProjection();
if (!hasFreshLong(model, today)) return refreshProjection({ months: LONG_SPAN });
if (!p || p.today !== today || Number(p.modelVersion || 1) !== Number(model.MODEL_VERSION)) return refreshProjection();
return { skipped: true };
}

// v953: on app start, if the model has been upgraded since the latest projection, re-run it (quietly).
async function refreshIfModelChanged() {
const p = latestProjection();
if (!p) return;
const model = await import('./bookingmodel.js');
// v959: a new version re-runs the long projection (it covers the standard months too), not just the standard one.
if (!hasFreshLong(model)) await refreshProjection({ months: LONG_SPAN });
else if (Number(p.modelVersion || 1) !== Number(model.MODEL_VERSION)) await refreshProjection();
await ensureHindcast();
}

// The hindcast seed for the bled-in demand factor (modelbacktest.js hindcastSeed): run once per model version,
// after its first projection, or on demand from the model review. When it moves the factor, the projection is
// re-run so the charts use it.
let hindcastBusy = null;
async function runHindcast(onProgress) {
if (hindcastBusy) return hindcastBusy;
hindcastBusy = (async () => {
const model = await import('./bookingmodel.js');
const before = model.buildContext().scale.demand || 1;
const { hindcastSeed } = await import('./modelbacktest.js');
const r = await hindcastSeed({ onProgress });
data.bookingHindcast = r;
queueSave();
const after = model.buildContext().scale.demand || 1;
if (Math.abs(after / before - 1) > 0.005 && latestProjection()) await refreshProjection({ months: LONG_SPAN });
document.dispatchEvent(new CustomEvent('hindcast-updated'));
return { result: r, before, after };
})();
try { return await hindcastBusy; } finally { hindcastBusy = null; }
}
async function ensureHindcast() {
const model = await import('./bookingmodel.js');
const h = data.bookingHindcast;
if (h && Number(h.modelVersion) === Number(model.MODEL_VERSION)) return;
try { await runHindcast(); } catch (err) { console.error('Hindcast failed:', err); }
}
const hindcastRunning = () => !!hindcastBusy;

// The month whose model review is due: in the first ten days of a month, last month, if saved
// projections cover at least ten of its nights that have now passed and the review hasn't been opened
// since. Light on purpose (reads only the saved projections): the Today nudges call it on every build.
function reviewDueMonth() {
const today = todayStr();
if (Number(today.slice(8, 10)) > 10) return '';
const prev = dateStrAdd(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
if (data.prefs.modelReviewSeen === prev) return '';
const nights = new Set();
(data.bookingProjections || []).forEach((p) => (p.voids || []).forEach((v) => {
for (let i = 0; i < v.nights; i++) { const d = dateStrAdd(v.from, i); if (d.startsWith(prev) && d < today && d > String(p.madeAt).slice(0, 10)) nights.add(`${v.roomKey}|${d}`); }
}));
if (nights.size >= 10) return prev;
// The recent-requests proposal needs no saved projections, only requests: a month with a handful is worth a look too.
const asked = (data.bookingRequests || []).filter((q) => String(q.receivedAt || '').startsWith(prev)).length;
return asked >= 5 ? prev : '';
}

export { runHindcast, hindcastRunning, scheduledProjection, refreshIfModelChanged, STANDARD_SPAN, LONG_SPAN, latestProjection, projectionForMonth, projectedNights, projectedByDate, projectedMonthNow, isLiveNight, bookedNightKeys, runProjection, refreshProjection, isDeadVoid, deadVoidsOf, DEAD_VOID_NIGHTS, statusText, ageDays, showProjection, reviewDueMonth, STALE_DAYS };
