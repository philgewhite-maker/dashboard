// Presses the Sync buttons for you.
//
// That is meant literally, and is the reason this file is 150 lines rather
// than a refactor of six others: each task names an existing button, and
// running it dispatches a click. Every sync keeps its own code path, its
// own status line and its own error handling, unchanged -- nothing here
// can make a sync behave differently from how it behaves when you press
// it yourself, because it IS you pressing it. The cost is that a button
// renamed without updating BUTTON_ID here silently stops being scheduled,
// which is what the Settings panel's "never run" line is for.
//
// WHEN THIS RUNS: on app open, and on returning to the tab. Not while the
// app is closed -- for that see js/bgsync.js, which covers the two tasks
// that need no Google sign-in. The split isn't arbitrary: Google's token
// client (js/sync/googleauth.js) issues a ~1 hour access token with no
// refresh token, so Calendar, Mail, Contacts and Google Tasks physically
// cannot run without a signed-in page -- unless Google is linked to the web
// host (server/google-token.php), which is also what lets the NAS runner
// below run them with every device closed.
import { data, queueSave, flushSave } from '../state.js';
import { escapeHtml, todayStr } from '../utils.js';
import { canAttemptGoogleAction } from '../sync/googleauth.js';
import { track } from './activity.js';

// Long enough that opening the app twice in a morning doesn't re-run
// everything, short enough that once a day is comfortably covered.
const DEFAULT_INTERVAL_HOURS = 6;

const SCHEDULED_TASKS = [
{
// v951: a function, not a button. It used to press 'health-sync-refresh', which is
// Settings' raw-payload VIEWER, so the scheduled run fetched 20 entries, showed them and
// never parsed anything into the Health tab.
id: 'health', label: 'Health data', needsGoogle: false,
note: 'Re-parses what your phone has already sent to health.php.',
run: async () => {
const { parseAndStoreHealthData } = await import('./health.js');
await parseAndStoreHealthData(document.getElementById('health-parse-status'));
},
},
{
id: 'airbnb', label: 'Airbnb calendars', buttonId: 'airbnb-sync-btn', needsGoogle: false,
note: 'The ICS feeds always run; the external-booking and cleaner scans need Google.',
},
{
// v953: keeps the booking projection current without anyone pressing the button: today's run if
// none was made today or the model has changed, and about weekly a 13-month run for the year ahead.
// The NAS app runner runs this too, so the slow long run needn't happen on a phone.
id: 'projection', label: 'Booking projection', needsGoogle: false,
note: 'Re-runs the 6-month booking projection once a day (and after a model upgrade), and a 13-month one about weekly.',
run: async () => {
const { scheduledProjection } = await import('./bookingprojection.js');
const r = await scheduledProjection();
if (r && r.error) throw new Error(r.error);
},
},
{
// The odd one out: a real function rather than a button, because
// there's no single button that means "check every want" -- each want
// has its own, and the whole point is doing them together so a page
// two wants share is fetched once.
id: 'stock', label: 'Stock watch', needsGoogle: false,
note: 'Checks active wants against their product pages, in her sizes.',
run: async () => {
const { runStockCheck } = await import('./stockwatch.js');
await runStockCheck();
const { refreshShopping } = await import('./shopping.js');
refreshShopping();
},
},
{
// A function, not a button, since this is a monthly check with its
// own internal staleness gate (mediarecs.js's own RECHECK_DAYS) rather
// than something re-run at this file's ordinary (hours-scale) cadence
// -- opening the app daily triggers this task daily, but mediarecs.js
// itself quietly no-ops every time except roughly once a month.
id: 'media-recs', label: 'Media recommendations', needsGoogle: false,
note: 'Reads your configured source pages (Settings → Media recommendations) about once a month and ranks what\'s worth watching.',
run: async () => {
const { runMediaRecsCheck } = await import('./mediarecs.js');
await runMediaRecsCheck();
},
},
{
// The other half of a standing want. TheTVDB adds a race weekend's
// episodes when it adds them; nothing else notices, so this re-applies
// each monitored series' filter and Sonarr picks up what's new.
id: 'monitors', label: 'Series monitoring', needsGoogle: false,
note: 'Re-applies each monitored series’ episode filter in Sonarr.',
run: async () => {
const { reconcileMonitors } = await import('./media.js');
await reconcileMonitors();
},
},
{
// Also a function rather than a button, for the same reason 'stock' is:
// this is several independent checks bundled as one. Runs at ordinary
// app-open cadence, same as everything else here, but each check inside
// gates its OWN staleness to about a week -- see sitehealth.js -- so
// this firing far more often than that doesn't re-run anything early.
id: 'site-health', label: 'Site health checks', needsGoogle: false,
note: 'Confirms the NAS-browser fetches other scheduled tasks and features depend on haven’t silently broken (a site redesign, a new anti-bot block). See Settings → Site health for the full list and current status.',
noteHtml: escapeHtml('Confirms the NAS-browser fetches other scheduled tasks and features depend on haven’t silently broken (a site redesign, a new anti-bot block). ') + 'See <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#site-health-table">Settings → Site health</span> for the full list and current status.',
run: async () => {
const { runAllChecks } = await import('./sitehealth.js');
await runAllChecks();
},
},
{
// Walks data.cashbackTracked -- every retailer a shopping search or an
// Agent Provocateur want has EVER actually returned a result for (grown
// automatically, see stockwatch.js's registerCashbackTracked), never a
// fixed list maintained by hand. refreshCashbackRates' own per-slug
// `due` gate (RATE_MAX_AGE_MS, js/cashback.js -- a week) is what actually
// enforces "at least weekly" here, same as this file's own DEFAULT_
// INTERVAL_HOURS comment already relies on for 'stock' -- this task
// firing at ordinary app-open cadence (far more often than weekly) costs
// nothing extra, since almost every slug will still not be due.
id: 'cashback-sweep', label: 'Cashback rates', needsGoogle: false,
note: 'Refreshes Quidco/TopCashback rates for every retailer a shopping search has ever turned up, at least weekly.',
run: async () => {
const sources = Object.values(data.cashbackTracked).map((t) => ({ brand: t.name }));
if (!sources.length) return;
const { refreshCashbackRates } = await import('./stockwatch.js');
await refreshCashbackRates(sources);
},
},
{
// Once a month, gated INSIDE runModelCheck (data.modelCheck.checkedMonth)
// -- this fires at ordinary app-open cadence and almost every call
// returns immediately. Silent with no API key. Report-only: it flags
// newer models, never changes one.
id: 'model-check', label: 'Model upgrade check', needsGoogle: false,
note: 'Monthly, from the 15th: compares the models your API usage log shows against what Anthropic currently offers, and flags anything that cost $1+ in a month with a newer model in its family (shown as a ticker tile).',
run: async () => {
const { runModelCheck } = await import('./modelcheck.js');
await runModelCheck();
},
},
{
// Own weekly threshold lives INSIDE runAutomaticSwitchCheck (see
// switchoffers.js's AUTO_RECHECK_DAYS), same shape as 'cashback-sweep'
// just above -- this firing at ordinary app-open cadence costs nothing
// extra when it isn't yet due. Silently does nothing when the home
// agent isn't configured (AgentNotConfiguredError, caught inside), so
// this never nags about setup the way a real failure should.
id: 'switch-offers', label: 'Bank switch offers', needsGoogle: false,
note: 'Fetches MoneySavingExpert\'s switch-offers page via the home agent and re-checks your eligibility, at least weekly.',
run: async () => {
const { runAutomaticSwitchCheck } = await import('./switchoffers.js');
await runAutomaticSwitchCheck();
},
},
{
// Own weekly/1-May-to-found gate lives INSIDE runSchoolCalendarCheck
// (schoolcalendar.js), same shape as 'media-recs' above -- this firing
// at ordinary app-open cadence costs nothing extra when it isn't due.
// The check itself is deliberately AI-free (a content hash, compared
// year over year); AI only ever runs in the rare case a real change
// is found, not on every one of these no-op calls.
id: 'school-calendar', label: 'School/uni calendar watch', needsGoogle: false,
note: 'Checks each family school/university term-date page weekly (1 May – found each year) for a real change. See the Family tab for anything found.',
run: async () => {
const { runSchoolCalendarCheck } = await import('./schoolcalendar.js');
await runSchoolCalendarCheck();
},
},
{
// Own per-set backoff gate lives INSIDE runSetCompletionSearch
// (setcompletion.js), same shape as 'school-calendar' above -- this
// firing at ordinary app-open cadence costs nothing extra when
// nothing's due. The eBay fallback (a real fetch against eBay's own
// search filters, not AI -- see retailers/ebay.js) only ever runs once
// a set's own Agent Provocateur attempts have already backed off to
// monthly+, not on every one of these no-op calls.
id: 'set-completion-search', label: 'Lingerie set completion search', needsGoogle: false,
note: 'Weekly at first, slowing per set over time -- searches Agent Provocateur, then eBay, for the exact missing Bra/Knickers of each incomplete owned set. See Shopping → Inventory.',
run: async () => {
const { runSetCompletionSearch } = await import('./setcompletion.js');
await runSetCompletionSearch();
},
},
{
// Same shape again -- own per-set/per-style staleness gate lives
// INSIDE runResaleEstimateSweep (shopping.js), a flat monthly refresh
// rather than set-completion's own taper (see that function's own
// comment for why). Asked for directly, alongside the manual
// per-item "Resale value?" button that already existed.
id: 'resale-estimate-sweep', label: 'Lingerie resale value refresh', needsGoogle: false,
note: 'Monthly, across everything currently unassigned -- re-checks what each owned style/piece would fetch secondhand on eBay. See Shopping → Inventory.',
run: async () => {
const { runResaleEstimateSweep } = await import('./shopping.js');
await runResaleEstimateSweep();
},
},
{
// Own per-listing/date-range dedup gate lives INSIDE
// runAirbnbRateReview (airbnbrates.js), a flat ~quarterly refresh --
// same shape as the two above. Asked for directly: look up to 13
// months out (a ticket on-sale or fixture list can land that far
// ahead), one task with a subtask per proposed date range, the first
// run proposing more than usual since nothing's suggested yet.
id: 'airbnb-rate-review', label: 'Airbnb rate review', needsGoogle: false,
note: 'Roughly quarterly -- proposes rate-uplift date ranges for real upcoming London events, as a task with one subtask per proposal. See Property → Airbnb.',
run: async () => {
const { runAirbnbRateReview } = await import('./airbnbrates.js');
await runAirbnbRateReview();
},
},
{
id: 'calendar', label: 'Calendars', buttonId: 'sync-cal-btn', needsGoogle: true,
note: 'Upcoming events for each tracked calendar.',
},
{
id: 'mail', label: 'Mail', buttonId: 'sync-mail-btn', needsGoogle: true,
note: 'Re-runs your configured Gmail searches.',
},
{
// A function, not a button, same reasoning as media-recs just above --
// each loyalty program keeps its own ~28-day cadence gate inside
// loyaltybalances.js, so this file's own (hours-scale) interval just
// decides when it's even ATTEMPTED, not when it actually does anything.
// needsGoogle: true because it searches Gmail -- confirmed this can
// only ever fire from here on app-open/tab-return, never from
// bgsync.js's periodicsync (no signed-in page there to get a token).
id: 'loyalty-balances', label: 'Loyalty balance scan', needsGoogle: true,
note: 'Reads known loyalty-program emails (British Airways, Marriott Bonvoy, Virgin, Tesco Clubcard, Boots) about once a month for a real balance.',
run: async () => {
const { runLoyaltyBalanceScan } = await import('./loyaltybalances.js');
await runLoyaltyBalanceScan({ quiet: true });
},
},
{
// Own ~28-day cadence gate lives inside aporders.js, same split as
// the loyalty-balances entry just above -- this file's own interval
// just decides when it's even attempted.
id: 'ap-orders', label: 'AP order capture', needsGoogle: true,
note: 'Reads Agent Provocateur order-confirmation emails about once a month, as the authoritative record for returns-by-elimination. See Shopping → AP orders.',
run: async () => {
const { runApOrderCapture } = await import('./aporders.js');
await runApOrderCapture();
},
},
{
// Own one-day cadence gate inside aporders.js. Refund emails turn up days after a return is
// posted, so this looks far more often than the monthly order capture does.
id: 'ap-refunds', label: 'AP refund check', needsGoogle: true,
note: 'Looks for Agent Provocateur "We have processed your refund request" emails, checks each against what you expected back, and raises a task if they differ. See Shopping → AP orders.',
run: async () => {
const { runApRefundCheck } = await import('./aporders.js');
await runApRefundCheck();
},
},
{
// No cadence gate of its own (unlike ap-orders/loyalty-balances) --
// catinaflat bookings are rare enough, and dedup is already by
// sourceMessageId, that attempting every time this file's own
// interval fires costs nothing extra.
id: 'cat-sitting', label: 'Cat-sitting email import', needsGoogle: true,
note: 'Reads catinaflat.com booking-confirmation emails to capture real cat-sitting bookings. See Travel → Cat sitting.',
run: async () => {
const { runCatSittingEmailImport } = await import('./catsitting.js');
await runCatSittingEmailImport();
},
},
];

function runs() {
if (!data.scheduledRuns || typeof data.scheduledRuns !== 'object') data.scheduledRuns = {};
return data.scheduledRuns;
}

function isEnabled(task) {
const off = data.prefs.scheduledOff || [];
return !off.includes(task.id);
}

function intervalHours() {
const n = Number(data.prefs.scheduledIntervalHours);
return Number.isFinite(n) && n > 0 ? n : DEFAULT_INTERVAL_HOURS;
}

// In-memory only: after a network-caused failure a task is not stamped as run (so it retries on the next open/visibility),
// but not again for 5 minutes, so a dead connection can't cause a tight retry loop.
const RETRY_GAP_MS = 5 * 60000;
const retryAfter = {};

// ---- One device at a time -------------------------------------------------
// Every open device runs the same scheduled tasks, and two running one at once (both reading the same mail, both
// posting the same payouts) only made merge conflicts. So before running, a device claims its due tasks:
// it takes the server's latest copy, stamps {claimBy, claimAt} on each task still due, and pushes straight away.
// The server takes one write at a time (a push against an old revision is refused and merged), and the merge rule
// for scheduledRuns (js/sync/merge.js) keeps the claim that reached the server first, so the device that loses sees
// the other's claim after its merge and leaves the task alone. Its panels still update: the results arrive with the
// next pull and are redrawn like any other change from another device. A claim lapses after CLAIM_TTL_MS, so a
// device closed mid-run holds nothing up for long. Without live sync configured, every device just runs.
const CLAIM_TTL_MS = 15 * 60000;
function deviceTag() {
try {
let t = localStorage.getItem('dash-device-tag');
if (!t) { t = Math.random().toString(36).slice(2, 10); localStorage.setItem('dash-device-tag', t); }
return t;
} catch (e) { return 'this-device'; }
}
function claimedElsewhere(task) {
const r = runs()[task.id];
return !!(r && r.claimBy && r.claimBy !== deviceTag() && r.claimAt && Date.now() - new Date(r.claimAt).getTime() < CLAIM_TTL_MS);
}
async function claimDue(tasks) {
let sync = null;
try { sync = await import('../sync/autosync.js'); await sync.pull(); } catch (e) { sync = null; }
const due = tasks.filter((t) => isDue(t));
if (!due.length) return [];
const me = deviceTag();
const at = new Date().toISOString();
due.forEach((t) => { runs()[t.id] = { ...(runs()[t.id] || {}), claimBy: me, claimAt: at }; });
queueSave();
try { await flushSave(); if (sync) await sync.push({ force: true }); } catch (e) { /* offline: run anyway, the merge still settles it */ }
return due.filter((t) => (runs()[t.id] || {}).claimBy === me);
}

function isDue(task) {
if (retryAfter[task.id] && Date.now() < retryAfter[task.id]) return false;
if (claimedElsewhere(task)) return false;
const last = runs()[task.id]?.at;
if (!last) return true;
return Date.now() - new Date(last).getTime() >= intervalHours() * 3600000;
}

// A click is fire-and-forget -- the handler behind it is async and this
// has no handle on its promise. Waiting for the button to come back from
// disabled covers the ones that disable themselves (Airbnb does); for the
// rest this just paces the queue so four syncs don't all hit Google at
// once. Either way the run is recorded as attempted, not as succeeded:
// the truth about whether it worked is in each panel's own status line,
// which is exactly where it already was.
const SETTLE_TIMEOUT_MS = 30000;
function clickAndWait(btn) {
btn.click();
return new Promise((resolve) => {
const started = Date.now();
const check = () => {
if (!btn.disabled || Date.now() - started > SETTLE_TIMEOUT_MS) resolve();
else setTimeout(check, 400);
};
setTimeout(check, 300);
});
}

let running = false;

// `trigger` is recorded so the Settings panel can say whether a task last
// ran because you opened the app or because you pressed Run now -- when a
// scheduled run hasn't happened for days, knowing which is the difference
// between "it's broken" and "you haven't opened the app".
// PERF C5: let the browser handle input/paint between tasks (idle slot, 2s cap; setTimeout where
// requestIdleCallback doesn't exist).
function yieldToMain() {
return new Promise((resolve) => {
if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 2000 });
else setTimeout(resolve, 0);
});
}

async function runDueTasks(trigger = 'open') {
if (running) return null;
running = true;
let t = null;
try {
const signedIn = await canAttemptGoogleAction().catch(() => false);
// Only what this device can run is claimed: a Google task without a sign-in is left for a device that has one.
const runnable = SCHEDULED_TASKS.filter((task) => isEnabled(task) && isDue(task) && !(task.needsGoogle && (!signedIn || navigator.onLine === false)));
const mine = new Set((runnable.length ? await claimDue(runnable) : []).map((task) => task.id));
const due = SCHEDULED_TASKS.filter((task) => mine.has(task.id));
// Stay invisible when nothing is due (the common case on every app open);
// otherwise one card names each task as it runs and what happened to it.
if (due.length) {
t = track({
id: 'scheduled-run', label: 'Background refresh', hint: '1-2 minutes', leave: 'stops', quiet: trigger === 'open',
where: [{ tab: 'settings', target: '#scheduled-tasks', label: 'Scheduled tasks (last-run table)' }],
});
}
const failures = [];
const ran = [];
const notSignedIn = [];
let step = 0;
for (const task of SCHEDULED_TASKS) {
if (!isEnabled(task)) continue;
if (!mine.has(task.id)) {
if (task.needsGoogle && !signedIn && isDue(task)) notSignedIn.push(task.label);
continue;
}
if (task.needsGoogle && !signedIn) { notSignedIn.push(task.label); continue; }
// Offline: skip without stamping, so it runs on the next open once back online.
if (task.needsGoogle && navigator.onLine === false) { continue; }
if (t) t.step(step++, due.length, `${task.label}…`);
await yieldToMain();
// A task is either a button to press or a function to call. The
// button form is the common one (it reuses a sync's whole existing
// path, status line included); a function is for work that has no
// single button, like checking every want at once.
if (task.run) {
try { await task.run(); ran.push(task.label); } catch (err) {
console.error(`Scheduled "${task.id}" failed:`, err);
failures.push(`${task.label} (${(err && err.message) || err})`);
}
runs()[task.id] = { at: new Date().toISOString(), trigger };
continue;
}
const btn = document.getElementById(task.buttonId);
if (!btn) {
runs()[task.id] = { at: new Date().toISOString(), trigger, skipped: 'no button' };
failures.push(`${task.label} (its button wasn't on the page)`);
continue;
}
await clickAndWait(btn);
// The button's handler flags a network-caused failure; don't record that as a completed run.
if (btn.dataset.netFail === '1') { retryAfter[task.id] = Date.now() + RETRY_GAP_MS; runs()[task.id] = { ...runs()[task.id], claimBy: '', claimAt: '' }; failures.push(`${task.label} (couldn't reach Google, will retry)`); continue; }
ran.push(task.label);
runs()[task.id] = { at: new Date().toISOString(), trigger };
}
if (ran.length || failures.length) queueSave(); // only a run stamp to save when something actually ran
renderScheduled();
if (t) {
const parts = [];
if (ran.length) parts.push(`Ran ${ran.join(', ')}.`);
if (notSignedIn.length) parts.push(`Skipped (not signed in to Google): ${notSignedIn.join(', ')}.`);
if (failures.length) parts.push(`Failed: ${failures.join('; ')}.`);
if (failures.length) t.fail(parts.join(' '));
else if (!ran.length) t.zero(parts.join(' ') || 'Nothing ran.');
else t.done(parts.join(' '));
}
return { ran, failures, notSignedIn };
} catch (err) {
if (t) t.fail(err);
throw err;
} finally {
running = false;
}
}

// ---- Background refresh registration --------------------------------------

// Chrome only grants this to an INSTALLED app, and then decides the cadence
// itself from how much you use it -- roughly daily at best, never on
// demand. So this is a bonus on top of run-on-open, not a replacement for
// it: if it never fires, nothing is lost, the syncs just happen when you
// next open the app.
const PERIODIC_TAG = 'dashboard-refresh';
const PERIODIC_MIN_MS = 12 * 3600000;

async function registerPeriodicSync() {
if (!('serviceWorker' in navigator)) return { ok: false, why: 'no service worker' };
const reg = await navigator.serviceWorker.ready;
if (!reg.periodicSync) return { ok: false, why: 'not supported by this browser' };
try {
const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
if (status.state !== 'granted') return { ok: false, why: `permission ${status.state}` };
await reg.periodicSync.register(PERIODIC_TAG, { minInterval: PERIODIC_MIN_MS });
return { ok: true };
} catch (err) {
return { ok: false, why: err.message || String(err) };
}
}

// ---- Settings panel -------------------------------------------------------

function agoLabel(iso) {
if (!iso) return 'never run';
const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
if (mins < 1) return 'just now';
if (mins < 60) return `${mins} min ago`;
const hours = Math.round(mins / 60);
if (hours < 48) return `${hours}h ago`;
return `${Math.round(hours / 24)}d ago`;
}

function renderScheduled() {
const el = document.getElementById('scheduled-tasks');
if (!el) return;
el.innerHTML = `${nasRunnerHtml()}<table class="limits-table">
<thead><tr><th>Task</th><th>Last run</th><th title="Google-backed syncs need a Google sign-in: either this device's own, or Google linked to your web host (Settings → Google account → Stay signed in), which is what the NAS uses." style="cursor:help;text-decoration:underline dotted;">Needs sign-in</th><th>On</th></tr></thead>
<tbody>${SCHEDULED_TASKS.map((t) => {
const r = runs()[t.id];
return `<tr>
<td>${escapeHtml(t.label)}<div class="settings-note" style="margin:0;">${t.noteHtml || escapeHtml(t.note)}</div></td>
<td>${escapeHtml(agoLabel(r?.at))}${claimedElsewhere(t) ? ` <span class="settings-note" style="display:inline;margin:0;">(running on ${runs()[t.id].claimBy === 'nas' ? 'the NAS' : 'another device'})</span>` : ''}${r?.skipped ? ` <span class="settings-note" style="display:inline;margin:0;">(${escapeHtml(r.skipped)})</span>` : ''}</td>
<td>${t.needsGoogle ? 'Yes' : 'No'}</td>
<td><input type="checkbox" data-scheduled-toggle="${t.id}" ${isEnabled(t) ? 'checked' : ''}></td>
</tr>`;
}).join('')}</tbody>
</table>
<div class="sync-row" style="margin-top:8px;">
<label style="font-size:12px;">Run at most every
<input type="number" min="1" max="168" id="scheduled-interval" value="${escapeHtml(String(intervalHours()))}" style="width:60px;"> hours</label>
<button class="sync-btn sm inline" type="button" id="scheduled-run-now">Run due tasks now</button>
<span class="sync-status" id="scheduled-status"></span>
</div>`;

el.querySelectorAll('[data-scheduled-toggle]').forEach((cb) => {
cb.addEventListener('change', () => {
const off = new Set(data.prefs.scheduledOff || []);
if (cb.checked) off.delete(cb.dataset.scheduledToggle);
else off.add(cb.dataset.scheduledToggle);
data.prefs.scheduledOff = [...off];
queueSave();
});
});
const nasToggle = el.querySelector('#nas-runner-toggle');
if (nasToggle) nasToggle.addEventListener('change', () => {
data.prefs.nasRunner = { ...(data.prefs.nasRunner || {}), enabled: nasToggle.checked };
queueSave();
renderScheduled();
});
const interval = el.querySelector('#scheduled-interval');
if (interval) interval.addEventListener('change', () => {
data.prefs.scheduledIntervalHours = Math.max(1, Number(interval.value) || DEFAULT_INTERVAL_HOURS);
queueSave();
renderScheduled();
});
const runNow = el.querySelector('#scheduled-run-now');
if (runNow) runNow.addEventListener('click', async () => {
const status = document.getElementById('scheduled-status');
if (status) status.textContent = 'Running…';
// "Now" means now: clears the clock so everything enabled runs, rather
// than quietly doing nothing because nothing happens to be due.
SCHEDULED_TASKS.forEach((t) => { if (isEnabled(t)) delete runs()[t.id]; });
await runDueTasks('manual');
const after = document.getElementById('scheduled-status');
if (after) after.textContent = 'Done — see each panel for what it found.';
});
}

// ---- The NAS runner -------------------------------------------------------
// The home agent (home-agent/apprunner.py) opens this app every half hour in the NAS's own headless browser, as a
// device of its own (device tag 'nas'), and runs whatever is due, exactly as opening the app on a phone would. With
// Google linked to the web host it can run the Google syncs too, so they happen whether or not any device is open.
//
// Switchable both ways: the Settings checkbox (prefs.nasRunner.enabled, synced) is read by the runner page itself,
// so turning it off stops the NAS on its next visit; and devices never wait for the NAS. They keep running whatever
// is due when opened, as before, so a NAS that is off, unreachable or switched off here costs nothing but the gap:
// tasks simply become due on the next device open. Each NAS visit leaves a beat in scheduledRuns.nasRunner
// ({at, canGoogle, ran, failures}) for the status line.
const RUNNER_KEY = 'dash-runner';
const NAS_STALE_MS = 2 * 3600000;
function isRunnerPage() { try { return localStorage.getItem(RUNNER_KEY) === 'nas'; } catch (e) { return false; } }
const nasEnabled = () => !!(data.prefs.nasRunner && data.prefs.nasRunner.enabled);

async function runAsRunner() {
const finish = (result) => { window.__dashRunnerResult = { ...result, finishedAt: new Date().toISOString() }; return result; };
try {
const sync = await import('../sync/autosync.js');
const { getKnownRev } = await import('../sync/selfhost.js');
await sync.pull();
// Never act on a blank copy: a runner that failed to fetch the server's document must not push anything.
if (!(await getKnownRev())) return finish({ ok: false, error: "couldn't load the server's copy" });
if (!nasEnabled()) return finish({ ok: true, skipped: 'switched off in Settings → Scheduled syncs' });
const canGoogle = await canAttemptGoogleAction().catch(() => false);
const summary = (await runDueTasks('nas')) || { ran: [], failures: [], notSignedIn: [] };
const build = (document.getElementById('build-stamp') || {}).textContent || '';
runs().nasRunner = { at: new Date().toISOString(), build, canGoogle, ran: summary.ran, failures: summary.failures.slice(0, 10) };
queueSave();
await flushSave();
await sync.push({ force: true });
return finish({ ok: true, canGoogle, ...summary });
} catch (err) {
return finish({ ok: false, error: (err && err.message) || String(err) });
}
}

function nasRunnerHtml() {
const beat = runs().nasRunner;
let line;
if (!beat || !beat.at) line = 'The NAS hasn’t visited yet. It needs the app runner set up in the home agent (APP_RUNNER_URL in its .env).';
else {
const stale = Date.now() - new Date(beat.at).getTime() > NAS_STALE_MS;
line = `NAS last ran ${agoLabel(beat.at)}${beat.ran && beat.ran.length ? `: ${escapeHtml(beat.ran.join(', '))}` : ', nothing was due'}.`
+ (beat.canGoogle ? '' : ' It can’t reach Google, so the Google syncs stay with your devices: link Google under <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#google-host-link">Settings → Google account → Stay signed in</span>.')
+ (beat.failures && beat.failures.length ? ` Failed: ${escapeHtml(beat.failures.join('; '))}.` : '')
+ (stale && nasEnabled() ? ' <strong>That’s over 2 hours ago</strong>, so your devices are running scheduled syncs by themselves meanwhile.' : '');
}
return `<div class="settings-block" style="margin:0 0 10px;padding:0;">
<label class="settings-note" style="display:flex;align-items:center;gap:8px;cursor:pointer;margin:0 0 4px;">
<input type="checkbox" id="nas-runner-toggle" ${nasEnabled() ? 'checked' : ''}>
Let the NAS run these every half hour, even with every device closed
</label>
<div class="settings-note" style="margin:0;">${beat ? line : escapeHtml(line)} Devices still run anything due when you open them, so if the NAS is off or out of reach nothing stops; untick this to stop the NAS entirely.</div>
</div>`;
}

function initScheduled() {
if (isRunnerPage()) {
renderScheduled();
// The first paint, the document pull and the Google sign-in restore land first, as on a phone.
setTimeout(runAsRunner, 4000);
return;
}
renderScheduled();
// Deferred so the first paint, the initial document pull and the Google
// sign-in restore all land first -- a sync fired into a half-loaded app
// would just fail and burn its interval.
// The 8 s wait stays; the run itself then waits for an idle slot (30 s cap) so it never lands on typing.
setTimeout(() => {
if (typeof requestIdleCallback === 'function') requestIdleCallback(() => runDueTasks('open'), { timeout: 30000 });
else runDueTasks('open');
}, 8000);
document.addEventListener('visibilitychange', () => {
if (document.visibilityState === 'visible') { checkNewDay(); runDueTasks('open'); }
});
// A tab left open past midnight: redraw for the new date and run the daily tasks (the booking projection
// among them), checked once a minute while visible and on every return to the tab.
setInterval(() => { if (document.visibilityState === 'visible') checkNewDay(); }, 60000);
registerPeriodicSync();
}

let shownDay = todayStr();
function checkNewDay() {
const now = todayStr();
if (now === shownDay) return;
shownDay = now;
import('../render-bus.js').then((m) => m.redrawForNewDay()).catch((err) => console.error('New-day redraw failed:', err));
runDueTasks('open');
}

export { initScheduled, renderScheduled, runDueTasks, SCHEDULED_TASKS, registerPeriodicSync };
