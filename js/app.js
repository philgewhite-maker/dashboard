// Must stay the first import: it starts remembering errors before anything else loads.
import { bindGearInputs } from './gearvalues.js';
import { initDiagnostics } from './diagnostics.js';
import './imgfallback.js';
import { initLockState } from './lockstate.js';
import { initUpdateCheck } from './updatecheck.js';
import { initHomeLinks } from './features/homelinks.js';
import { initSettingsVault } from './settingsvault.js';
import { initTheme } from './theme.js';
import { initActivity } from './features/activity.js';
import { initLettingOccupancy } from './features/lettingoccupancy.js';
import { initBookingEvaluatorSettings } from './features/bookingsettings.js';
import { initDirectFeed } from './features/directfeed.js';
import { initBookingEvaluator } from './features/bookingevaluator.js';
import { initPriceBreakdown } from './features/pricebreakdown.js';
import { initHotelBasket } from './features/hotelbasket.js';
import { initModelReview } from './features/modelreview.js';
import { initModelDrift } from './features/modeldrift.js';
import { initMailHistory } from './features/mailledger.js';
import { initAutoLink } from './features/autolink.js';
import { initDayQueue } from './features/dayqueue.js';
import { initAiRuns } from './airuns.js';
import { initRenderBus } from './render-bus.js';
import { initEmptyAdd } from './emptyadd.js';
import { askToPersist } from './db.js';
import { loadData, setSaveStatusHandler, setExternalUpdateHandler, saveBeforeLeaving, takeOverUnsaved } from './state.js';
import { isNote } from './unsaved.js';
import { renderAll, renderTab, prewarmStaleTabs } from './render-all.js';
import { whenQuiet } from './drafts.js';
import { switchTab, setTabRenderer } from './tabs.js';
import { initPageSearch } from './pagesearch.js';
import { initHabitForm } from './features/habits.js';
import { initHeating } from './features/heating.js';
import { initClimate } from './features/climate.js';
import { initDampAdvice } from './features/dampadvice.js';
import { initClimateNotes } from './features/climatenotes.js';
import { initMoistureSources } from './features/moisturesources.js';
import { initClimateExport } from './features/climateexport.js';
import { initSensorSetup } from './features/sensorsetup.js';
import { initClimateReport } from './features/climatereport.js';
import { initBlinds } from './features/blinds.js';
import { initWifiPresence } from './features/wifipresence.js';
import { initGoalForm } from './features/goals.js';
import { initJobForm } from './features/jobs.js';
import { initConnectionForm, initSensitiveFields, initRatingCategoriesSettings, initFlagRulesSettings, initHideArchivedFaded } from './features/connections.js';
import { initOverviewPrefs } from './features/overview.js';
import { initCalendarForm, initCalendarSync, initCalendarListLoader } from './features/calendars.js';
import { initVoucherForm } from './features/vouchers.js';
import { initSubscriptionForm } from './features/subscriptions.js';
import { initFinanceAccountForm } from './features/financeaccounts.js';
import { initSwitchOffers } from './features/switchoffers.js';
import { initShopping } from './features/shopping.js';
import { initRecipes } from './features/recipes.js';
import { initIdeaForm } from './features/ideas.js';
import { initEnhancementForm } from './features/enhancements.js';
import { initTasks } from './features/tasks.js';
import { initGoogleTasksFeed } from './features/googletasksfeed.js';
import { initQuestions } from './features/questions.js';
import { initPhotoAlbums } from './features/photoalbums.js';
import { initPhotoSync } from './features/photosync.js';
import { initHealthSync, initHealthDaily, initHealthChart } from './features/health.js';
import { initAirbnbListingsForm, initAirbnbSync, initAirbnbAddBooking, initAirbnbKeys, initKeysSettingsForm } from './features/airbnb.js';
import { initAirbnbRateReview } from './features/airbnbrates.js';
import { initScheduled } from './features/scheduled.js';
import { initLocationFillIns } from './features/tagcleanup.js';
import { initPhotoQuality } from './features/photoquality.js';
import { initShareTarget } from './features/sharetarget.js';
import { initCaptureInbox } from './features/captureinbox.js';
import { initReadingList } from './features/readinglist.js';
import { initMedia } from './features/media.js';
import { initMediaRecs } from './features/mediarecs.js';
import { initKindle } from './features/kindle.js';
import { initFamily } from './features/family.js';
import { initBooks } from './features/books.js';
import { initVoiceCapture } from './features/voicecapture.js';
import { initTravel } from './features/travel.js';
import { initMarriottAvailability } from './features/marriottavailability.js';
import { initLoyaltyBalances } from './features/loyaltybalances.js';
import { initApOrders } from './features/aporders.js';
import { initPlanner, rolloverTaskEntries } from './features/planner.js';
import { initTelegramFamily } from './features/telegramfamily.js';
// Photos whose bytes aren't on this device are fetched from your own host.
// Registered rather than imported: the implementation reaches state.js, and
// state.js imports utils.js, so importing it back would be a cycle.
import { setPhotoFallback, scrollAndFlash, setPanelCollapsed, setCardCollapsed } from './utils.js';
import { serverPhotoUrl } from './files.js';
// Imported for its side effect: it registers the Notion controls with
// tasks.js, which keeps that dependency pointing one way.
import './features/notionplan.js';
import { initNudges } from './features/nudges.js';
import { initTicker } from './features/ticker.js';
import { initLetting, accrueLettings } from './features/letting.js';
import { initLoans } from './features/loans.js';
import { initMoneyPlan } from './features/moneyplan.js';
import { initChildArrangements } from './features/childarrangements.js';
import { initMarriottPoints } from './features/marriottpoints.js';
import { initToday } from './features/today.js';
import { initTaskBatches } from './features/taskbatches.js';
import { initTaskPlan } from './features/taskplan.js';
import { initSettings } from './features/settings.js';
import { initGoogleAccount } from './features/googleaccount.js';
import { initMail } from './features/mail.js';
import { initAutoSync } from './sync/autosync.js';
import { initConnectionSync } from './sync/connectionsync.js';
import { initRecordSync } from './sync/recordsync.js';

// The Settings pill row (settings.js) sticks itself just below the main
// tab bar -- but the tab bar's own height isn't fixed, it `flex-wrap`s
// into 1-4 lines depending on viewport width, so a hardcoded sticky
// `top:` offset would overlap it at some widths and leave a gap at
// others. Measured here instead and exposed as a CSS custom property,
// kept current on load, on resize (a rotation or a window resize can
// change how many lines the bar wraps to), and on every tabshown (a tab
// button's own width can change -- e.g. `.active` styling -- which can
// shift the wrap).
function updateTabBarHeightVar() {
const bar = document.querySelector('.tab-bar');
if (bar) document.documentElement.style.setProperty('--tabbar-h', `${bar.offsetHeight}px`);
}

// Every top-level panel gets a collapse toggle, added here once rather
// than per-feature -- all 46 of them share the exact same `.panel-head`-
// as-first-child shape (confirmed against index.html), so one generic
// pass covers all of them with no per-panel code to write or maintain.
// `.panel-head` itself is static markup in every panel (a feature's own
// render function only ever touches a count/list INSIDE it, never
// replaces the head wholesale), so the toggle inserted here survives
// every later re-render without needing to be re-added.
function initPanelCollapse() {
document.querySelectorAll('section.panel[id]').forEach((panel) => {
const head = panel.querySelector(':scope > .panel-head');
if (!head || head.querySelector('.panel-collapse-toggle')) return;
const toggle = document.createElement('span');
toggle.className = 'panel-collapse-toggle';
toggle.title = 'Collapse/expand this panel';
toggle.innerHTML = '&#9662;';
// Prepended INTO the h2, not as a third sibling of .panel-head itself --
// .panel-head is `justify-content:space-between`, built for exactly two
// items (the title on the left, .panel-head-total on the right). A
// third top-level child (this toggle) got caught in that same spread,
// landing the title dead-centre with the toggle and total pinned to
// the far edges instead of the toggle sitting next to its own title --
// confirmed live from a screenshot, worst on a collapsed panel where
// the header is the only thing left to look at. The h2 is already its
// own flex row with a gap (for its dot + text), so the toggle joins
// that group and .panel-head is back to its real two items.
const h2 = head.querySelector(':scope > h2') || head;
h2.insertBefore(toggle, h2.firstChild);
let collapsed = false;
try { collapsed = localStorage.getItem(`panelCollapsed:${panel.id}`) === '1'; } catch (e) { /* ignore -- stays open */ }
if (collapsed) setPanelCollapsed(panel, true);
});
// One delegated listener for all 46, same convention as the goto-link
// handler just below -- survives every re-render with nothing extra to
// wire up per panel.
document.addEventListener('click', (e) => {
const toggle = e.target.closest('.panel-collapse-toggle');
if (!toggle) return;
const panel = toggle.closest('section.panel[id]');
if (!panel) return;
setPanelCollapsed(panel, !panel.classList.contains('panel-collapsed'));
});
// Per-record cards (a trip...), same one delegated listener idea.
document.addEventListener('click', (e) => {
const toggle = e.target.closest('[data-card-collapse]');
if (!toggle) return;
const card = toggle.closest('[data-collapsible-card]');
if (card) setCardCollapsed(card, !card.classList.contains('card-collapsed'));
});
}

function initTabs() {
initPanelCollapse();
initPageSearch();
document.querySelectorAll('[data-tab-btn]').forEach((btn) => {
btn.addEventListener('click', () => switchTab(btn.dataset.tabBtn));
});
updateTabBarHeightVar();
window.addEventListener('resize', updateTabBarHeightVar);
document.addEventListener('tabshown', updateTabBarHeightVar);
// One shared, document-level binding for "go to the X tab" text mentions
// anywhere in the app (`<span class="inline-goto-link" data-goto-tab="...">`)
// -- bound ONCE here rather than re-bound per feature file on every one of
// their own re-renders, since a plain switchTab() call needs nothing
// feature-specific to work. Delegated (one listener on the document, not
// one per element) so it keeps working across every re-render of whatever
// panel the link happens to live in, with nothing extra to wire up there.
//
// An optional `data-goto-target="<selector>"` alongside `data-goto-tab`
// also opens every collapsed `<details>` ancestor of that element and
// scrolls/flashes it -- confirmed live as a real dead end otherwise:
// Settings' own accordion sections are collapsed by default, so "add one
// in Settings" landed on the tab with five closed sections and no clue
// which one, for every such link pointing into Settings, not just one.
// Walks up through EVERY <details> ancestor, not just the nearest -- once
// Settings grew a second and third collapse tier (group -> sub-group ->
// individual setting), a target can sit three <details> deep, and this
// has to open all of them or the deepest ones stay hidden. Agnostic to
// class name and depth on purpose, so a future tier never needs this
// touched again. Safe to omit for a link that isn't going into a
// collapsed section (a bare `data-goto-tab` alone still works exactly as
// before).
// Opens every fold around an element and scrolls to it: #<tab>:@<element id>, so a task's link can point at
// one exact setting or panel.
// A panel may have moved since a link to it was written or saved: go to the tab it is on now.
const goHome = (target) => {
const home = target.closest('[data-tab]')?.dataset.tab;
if (home && !target.offsetParent && location.hash.slice(1) !== home) switchTab(home);
};
const goToAnchor = (id) => {
const target = document.getElementById(id);
if (!target) return;
goHome(target);
for (let node = target.closest('details'); node; node = node.parentElement?.closest('details') ?? null) node.setAttribute('open', '');
scrollAndFlash(`#${CSS.escape(id)}`);
};
// Such a link pressed inside the app goes there directly instead of opening a second copy of the app.
document.addEventListener('click', (e) => {
const a = e.target.closest('a[href*="#"]');
if (!a) return;
const m = /^#([a-z]+):@([\w-]+)$/.exec(a.hash);
if (!m || a.origin !== location.origin || a.pathname.replace(/index\.html$/, '') !== location.pathname.replace(/index\.html$/, '')) return;
e.preventDefault();
switchTab(m[1]);
setTimeout(() => goToAnchor(m[2]), 60);
});
document.addEventListener('click', (e) => {
const link = e.target.closest('[data-goto-tab]');
if (!link) return;
switchTab(link.dataset.gotoTab);
const targetSelector = link.dataset.gotoTarget;
if (targetSelector) {
setTimeout(() => {
const target = document.querySelector(targetSelector);
if (!target) return;
goHome(target);
let node = target.closest('details');
while (node) {
node.setAttribute('open', '');
node = node.parentElement?.closest('details') ?? null;
}
scrollAndFlash(targetSelector);
}, 60);
}
});
// A task's `link` (or any pasted URL) can point at #<tab> to open the app
// straight onto that tab — falls back to overview for a missing/unknown
// hash rather than landing on a blank tab bar with nothing shown. An
// optional #<tab>:<connId> suffix (used by "Save & open profile" in the
// Tinder importer, since this is a single-page app with no other way to
// give a connection its own real URL) also expands and scrolls to that
// connection once the tab's switched to.
const validTabs = new Set([...document.querySelectorAll('[data-tab-btn]')].map((b) => b.dataset.tabBtn));
// A pairing link is #pair=..., which is not a tab. Taken here because the
// next line replaces the hash, and by the time Settings is wired the code
// would already be gone -- it has to be read before the router rewrites
// the URL, not after.
const pairing = /^#pair=/.test(location.hash) ? location.hash : '';
if (pairing) {
sessionStorage.setItem('pendingPairing', pairing);
// Scrub the key from the address bar/history right away (keeps path + search).
try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* non-fatal */ }
switchTab('settings');
} else {
const [fromHash, connId] = location.hash.slice(1).split(':');
switchTab(validTabs.has(fromHash) ? fromHash : 'overview');
if (connId && connId[0] === '@') setTimeout(() => goToAnchor(connId.slice(1)), 300);
else if (connId) {
import('./features/connections.js').then((m) => {
m.expandConnection(connId);
setTimeout(() => scrollAndFlash(`[data-conn-row="${connId}"]`), 80);
});
}
}
}

function initSaveNote() {
const note = document.getElementById('save-note');
setSaveStatusHandler((status) => {
if (!note) return;
if (status === 'ok') note.textContent = 'Changes save automatically on this device';
else if (status === 'conflict') note.textContent = 'Reloaded newer data found on disk — your last change here may not have been saved. Check it and redo it if needed.';
else note.textContent = "Couldn't save — your browser may be low on storage or in private mode";
});
setExternalUpdateHandler(() => whenQuiet('external', () => renderAll()));
}

// A debounced save can lose its last ~250ms of edits if the tab is closed,
// refreshed, or backgrounded before the timer fires — the pending
// setTimeout is simply cancelled when the page tears down. visibilitychange
// (tab hidden, app switched, phone locked) and pagehide (navigation, tab
// close) cover the ways that happens. The save itself can still be cut off
// by the page going, so the edits are noted first (js/unsaved.js).
function initSaveFlush() {
document.addEventListener('visibilitychange', () => {
if (document.visibilityState === 'hidden') saveBeforeLeaving();
});
window.addEventListener('pagehide', () => { saveBeforeLeaving(); });
// Fires here when ANOTHER tab leaves a note. One still there after a few seconds is a save that never finished.
window.addEventListener('storage', (e) => {
if (!isNote(e.key) || !e.newValue) return;
setTimeout(() => { if (localStorage.getItem(e.key) === e.newValue) takeOverUnsaved().catch((err) => console.error('Taking over unsaved edits failed:', err)); }, 4000);
});
}

function registerServiceWorker() {
if (!('serviceWorker' in navigator)) return;
// Called from deep inside main(), well after several awaited IndexedDB
// round-trips -- by then the page's own `load` event has almost always
// already fired (confirmed live: registrations were empty on a totally
// clean load, every time), and a listener attached after an event fires
// never receives it. Register immediately if the page is already done
// loading; only wait for `load` if it genuinely hasn't happened yet.
// type:'module' so the periodicsync handler can import() the background
// refresh and its parsers -- a classic worker cannot use ES imports.
const register = () => navigator.serviceWorker.register('./sw.js', { type: 'module' }).catch(() => { /* offline support is best-effort */ });
if (document.readyState === 'complete') register();
else window.addEventListener('load', register);
}

// PERF-PLAN C10: modules whose whole job is a panel on one tab are fetched and wired the
// first time that tab is shown (the tab button, a goto link, a chip or the URL hash all go
// through switchTab, which dispatches tabshown), not at boot. Each init* is called exactly
// as before, just later; none of them is needed by a background task or by another tab
// (checked: no other module imports them; their elements all sit inside the named tab).
// If the app opens already on that tab the load starts straight away. Files stay in sw.js
// CORE_ASSETS, so this still works offline.
function initOnFirstShow(tab, load) {
let started = false;
const go = () => {
if (started) return;
started = true;
document.removeEventListener('tabshown', onShow);
load().catch((err) => console.error(`Lazy init for the ${tab} tab failed:`, err));
};
function onShow(e) { if (e.detail && e.detail.tab === tab) go(); }
document.addEventListener('tabshown', onShow);
if (document.querySelector('[data-tab-btn].active')?.dataset.tabBtn === tab) go();
}
// One failing init must not stop the ones after it.
function runInits(list) {
list.forEach(([name, fn]) => { try { const r = fn(); if (r && r.catch) r.catch((err) => console.error(`${name} failed:`, err)); } catch (err) { console.error(`${name} failed:`, err); } });
}

async function main() {
document.getElementById('today-date').textContent = new Date().toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

initSaveNote();
initSaveFlush();
// Must be set before the first renderAll(), or that paint marks every
// server-held photo as missing.
setPhotoFallback(serverPhotoUrl);
await loadData();
askToPersist();
// Before renderAll(), not after (unlike accrueLettings below) -- renderAll
// DOES render Planner, so a rolled-over task needs to already be on
// today's date by the first paint, not fixed up a moment later in a
// visible correction flash.
rolloverTaskEntries();
// Both read device-local display preferences that renderAll() depends on
// (which tag fields are visible, which overview sections are folded), so
// they have to land before the first paint or it renders once wrong.
await Promise.all([initSensitiveFields(), initOverviewPrefs(), initHideArchivedFaded()]);
// Only the always-visible panels (ticker) now; every tab is drawn the first time it is
// shown, by switchTab, so initTabs() just below draws the one the app opens on before
// the boot gate lifts. renderAll() with no argument still draws everything.
renderAll({ onlyTab: null });
setTabRenderer(renderTab);

initTabs();
// Reveal the board (see the boot gate in css/style.css) now that the first paint's content is in.
document.documentElement.dataset.booted = '';
prewarmStaleTabs();
initGoogleAccount();
initMail();
initHabitForm();
initGoalForm();
initJobForm();
initConnectionForm();
initRatingCategoriesSettings();
initFlagRulesSettings();
initCalendarForm();
initCalendarSync();
initCalendarListLoader();
initVoucherForm();
initSubscriptionForm();
import('./features/subscriptionscan.js').then((m) => m.initSubscriptionScan()).catch((err) => console.error('Subscription scan failed to load:', err));
initFinanceAccountForm();
initSwitchOffers();
initHeating();
initClimate();
initDampAdvice();
initClimateNotes();
initMoistureSources();
initClimateExport();
initSensorSetup();
initClimateReport();
initBlinds();
initWifiPresence();
bindGearInputs();
initShopping();
initRecipes();
initIdeaForm();
initEnhancementForm();
initTasks();
initCaptureInbox();
initReadingList();
initMedia();
initMediaRecs();
initKindle();
initBooks();
initFamily();
initVoiceCapture();
initTravel();
initMarriottAvailability();
initLoyaltyBalances();
initApOrders();
initPlanner();
initTelegramFamily();
initGoogleTasksFeed();
initToday();
initQuestions();
initPhotoAlbums();
initOnFirstShow('dating', async () => {
const [contacts, photoscan, tinder, whatsapp, manual, telegram] = await Promise.all([
import('./features/contacts.js'), import('./features/photoscan.js'), import('./features/tinderimport.js'),
import('./features/whatsappimport.js'), import('./features/manualimport.js'), import('./features/telegramimport.js'),
]);
runInits([['initContacts', contacts.initContacts], ['initPhotoScan', photoscan.initPhotoScan], ['initTinderImport', tinder.initTinderImport],
['initWhatsAppImport', whatsapp.initWhatsAppImport], ['initDatingImport', manual.initDatingImport], ['initTelegramImport', telegram.initTelegramImport]]);
});
initOnFirstShow('property', async () => {
const m = await import('./features/airbnbearnings.js');
runInits([['initAirbnbEarningsImport', m.initAirbnbEarningsImport]]);
});
initOnFirstShow('settings', async () => {
const [advisor, providers, runs] = await Promise.all([
import('./features/switchadvisoradmin.js'), import('./features/providerssettings.js'), import('./features/airunsview.js'),
]);
runInits([['initSwitchAdvisorAdmin', advisor.initSwitchAdvisorAdmin], ['initProvidersSettings', providers.initProvidersSettings], ['initAiRunsView', runs.initAiRunsView]]);
});
initPhotoSync();
initHealthSync();
initHealthDaily();
initHealthChart();
initAirbnbListingsForm();
initBookingEvaluatorSettings();
initDirectFeed();
initKeysSettingsForm();
initAirbnbKeys();
initAirbnbSync();
initAirbnbRateReview();
initAirbnbAddBooking();
initScheduled();
import('./features/sitehealth.js').then(({ renderSiteHealth }) => renderSiteHealth());
import('./features/securityupdates.js').then(({ renderSecurityUpdates }) => renderSecurityUpdates());
import('./features/ups.js').then(({ initUps }) => initUps());
initLocationFillIns();
initPhotoQuality();
initNudges();
initTicker();
// Before the panel renders, so a stay that ended while the app was shut
// shows as owed the first time you look rather than the second.
accrueLettings();
initLetting();
initLoans();
initMoneyPlan();
import('./features/orderdocs.js').then((m) => m.initOrderDocs());
// Typing a year into a date box: Chrome fires 'change' as soon as the box
// holds any valid date (year 0002, 0020, 0204...), and panels that re-render
// on change then wipe the half-typed year. Swallow change events while the
// year is still implausible; the one for the finished year goes through.
document.addEventListener('change', (e) => {
const t = e.target;
if (t && t.type === 'date' && t.value && Number(t.value.slice(0, 4)) < 1900) e.stopImmediatePropagation();
}, true);
initChildArrangements();
initMarriottPoints();
initTaskBatches();
initTaskPlan();
await initSettings();
registerServiceWorker();
initUpdateCheck();
initHomeLinks();
// After the panels are wired, so the captured task renders into a live UI.
// Not awaited — an upload of a shared file shouldn't hold up the page.
initShareTarget();
// Last, and deliberately not awaited: it does network I/O, and nothing else
// on the page should wait on a slow or unreachable server to become usable.
initAutoSync();
// Additive per-record sync for Connections specifically -- see
// connectionsync.js's own header. Runs alongside initAutoSync() above,
// not instead of it; silently inactive until server/sync-connections.php
// is uploaded next to sync.php.
initConnectionSync();
// Shadow copy of the core tabs into server/records.php, one row per
// record -- see recordsync.js's header. Inactive until that file exists.
initRecordSync();
initDiagnostics();
initLockState();
initSettingsVault();
initTheme();
initActivity();
initLettingOccupancy();
initModelDrift();
initBookingEvaluator();
initPriceBreakdown();
initHotelBasket();
async function startModelReview() { await new Promise((r) => setTimeout(r, 0)); initModelReview(); }
startModelReview();
initMailHistory();
initAutoLink();
initAiRuns();
initDayQueue();
initRenderBus();
initEmptyAdd();
}

main();

// App-wide Escape: closes the top-most open dialog / overlay by driving its
// OWN existing close path (backdrop click, or its close button), so nothing
// is closed differently from how a mouse user would close it. mailviewer's
// two dialogs handle Escape themselves (data-esc-own) and are skipped.
document.addEventListener('keydown', (e) => {
if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
const open = Array.from(document.querySelectorAll('.mail-view-backdrop, .lightbox, #tag-picker-close, #dup-compare-close, #tinder-more-info-close, #cook-close'))
.filter((n) => !n.dataset.escOwn);
const top = open[open.length - 1];
if (!top) return;
e.preventDefault();
if (top.matches('.mail-view-backdrop')) {
// bindBackdropClose needs mousedown then click, both on the backdrop itself
top.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
top.dispatchEvent(new MouseEvent('click', { bubbles: true }));
} else if (top.matches('.lightbox')) {
top.click();
} else {
top.click(); // the overlay's own close button
}
});
