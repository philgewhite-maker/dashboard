// Bump this whenever cached assets change shape. The activate handler
// deletes every cache that isn't the current name, so raising the version is
// what actually evicts a stale copy from a device that has been running the
// app for a while.
const CACHE_NAME = 'dashboard-v1111';
const CORE_ASSETS = [
'./',
'./index.html',
'./css/style.css',
'./js/app.js',
'./js/db.js',
'./js/state.js',
'./js/migrations.js',
'./js/utils.js',
'./js/recordpicker.js',
'./js/todaydiff.js',
'./js/features/today.js',
'./js/emptyadd.js',
'./js/bookroute.js',
'./js/unsaved.js',
'./js/features/booklinks.js',
'./js/gearvalues.js',
'./js/drafts.js',
'./js/bankLogos.js',
'./js/brandLogos.js',
'./js/providers.js',
'./js/ai.js',
'./js/contactscan.js',
'./js/features/habits.js',
'./js/features/heating.js',
'./js/features/climate.js',
'./js/features/dampadvice.js',
'./js/features/climatenotes.js',
'./js/features/moisturesources.js',
  './js/features/climateexport.js',
  './js/features/sensorsetup.js',
'./js/features/blinds.js',
'./js/features/goals.js',
'./js/features/jobs.js',
'./js/features/connections.js',
'./js/features/calendars.js',
'./js/features/airbnb.js',
'./js/features/airbnbrates.js',
'./js/features/vouchers.js',
'./js/features/subscriptions.js',
'./js/features/subscriptionscan.js',
'./js/features/financeaccounts.js',
'./js/features/switchoffers.js',
'./js/features/ideas.js',
'./js/features/enhancements.js',
'./js/features/overview.js',
'./js/features/tasks.js',
'./js/features/agentinbox.js',
'./js/features/questions.js',
'./js/features/tagcleanup.js',
'./js/features/photoquality.js',
'./js/features/nudges.js',
'./js/features/settings.js',
'./js/features/googleaccount.js',
'./js/features/mail.js',
'./js/features/mailActions.js',
'./js/features/mailRules.js',
'./js/features/mailviewer.js',
'./js/features/scheduled.js',
'./js/features/sitehealth.js',
'./js/features/securityupdates.js', './js/features/ups.js',
'./js/securityreport.js',
'./js/climatereport.js',
'./js/features/climatereport.js',
'./js/bgsync.js',
'./js/theme.js',
'./js/features/activity.js',
'./js/render-bus.js',
'./js/viewstamp.js',
'./js/channels.js',
'./js/features/lettingoccupancy.js',
'./js/features/bookingrequests.js',
'./js/features/toprated.js',
'./js/features/bookingsettings.js',
'./js/features/directfeed.js',
'./js/features/bookingmodel.js',
'./js/features/bookingmodel-v6.js',
'./js/features/bookingmodel-v8.js',
'./js/features/wifipresence.js',
'./js/features/homestays.js',
'./js/features/guestprice.js',
'./js/features/bookingevaluator.js',
'./js/features/bookingprojection.js',
'./js/features/pricebreakdown.js',
'./js/features/priceledger.js',
'./js/features/airbnbcalendar.js',
'./js/features/hotelbasket.js',
'./js/features/modelreview.js',
'./js/features/modeldrift.js',
'./js/features/marketdata.js',
'./js/features/modelearly.js',
'./js/features/airbnbearnings.js',
'./js/features/mailledger.js',
'./js/features/autolink.js',
'./js/features/dayqueue.js',
'./js/airuns.js',
'./js/features/airunsview.js',
'./js/features/providerssettings.js',
'./js/features/chatlinks.js',
'./js/icsparse.js',
'./js/eventcalendar.js',
'./js/roomowner.js',
'./js/sync/config.js',
'./js/sync/googleauth.js',
'./js/sync/googledrive.js',
'./js/sync/merge.js',
'./js/sync/selfhost.js',
'./js/sync/autosync.js',
'./js/sync/agentstaging.js',
'./js/sync/connectionsync.js',
'./js/sync/collections.js',
'./js/diagnostics.js',
'./js/settingsvault.js',
'./js/backupgate.js',
'./js/sync/recordsync.js',
'./js/localcopies.js',
'./js/sync/storerestore.js',
'./js/googlecalendar.js',
'./js/googlecontacts.js',
'./js/googletasks.js',
'./js/files.js',
'./js/features/googletasksfeed.js',
'./js/features/photoalbums.js',
'./js/features/tinderimport.js',
'./js/features/manualimport.js',
'./js/features/health.js',
'./js/features/healthparse.js',
'./js/features/renpho.js',
'./js/features/wellness.js',
'./js/features/healthrollup.js',
'./js/features/healthchart.js',
'./js/features/travel.js',
'./js/features/leave.js',
'./js/features/catsitting.js',
'./js/features/marriottavailability.js',
'./js/features/marriottscan.js',
'./js/features/loyaltybalances.js',
'./js/features/aporders.js',
'./js/features/loans.js',
'./js/features/moneyplan.js',
'./js/features/orderdocs.js',
'./js/features/schoolfees.js',
'./js/features/mortgage.js',
'./js/data/bankrate.js',
'./js/data/visitideas.js',
'./js/features/childarrangements.js',
'./js/privatedata.js',
'./js/features/healthalerts.js', './js/features/deadvoids.js',
'./js/features/marriottpoints.js',
'./js/features/taskbatches.js',
'./js/features/taskplan.js',
'./js/taskbrief.js',
'./js/daterules.js',
'./js/features/packing.js',
'./js/features/planner.js',
'./js/features/telegramfamily.js',
'./js/features/photosync.js',
'./js/render-all.js',
'./js/tabs.js',
'./js/pagesearch.js',
'./js/features/telegramimport.js',
'./js/features/whatsappimport.js',
'./js/features/longletcheck.js',
'./js/features/shopping.js',
'./js/features/recipes.js',
'./js/features/sharetarget.js',
'./js/features/captureinbox.js',
'./js/features/captureOutcomes.js',
'./js/features/readinglist.js',
'./js/features/media.js',
'./js/features/kindle.js',
'./js/kindlematch.js',
'./js/booktitle.js',
'./js/bookask.js',
'./js/booklookup.js',
'./js/features/booktidy.js',
'./js/features/mediarecs.js',
'./js/features/family.js',
'./js/features/schoolcalendar.js',
'./js/features/books.js',
'./js/catalogue.js',
'./js/cashback.js',
'./js/retailers/agentprovocateur.js',
'./js/retailers/ebay.js',
'./js/features/stockwatch.js',
'./js/features/setfinder.js',
'./js/features/setcompletion.js',
'./js/homeagent.js',
'./js/updatecheck.js',
'./js/imgfallback.js',
'./js/lockstate.js',
'./js/features/homelinks.js',
'./js/features/monthwindow.js',
'./js/features/voicecapture.js',
'./js/features/contacts.js',
'./js/features/photoscan.js',
'./js/features/letting.js',
'./js/features/partysize.js',
'./js/features/pricebasis.js',
'./js/features/bookingexport.js',
'./js/xlsx.js',
'./js/features/superhost.js',
'./js/features/airbnbreviews.js',
'./js/features/lettingreport.js',
'./js/features/ticker.js',
'./js/features/modelcheck.js',
'./js/features/switchadvisoradmin.js',
'./js/features/yearlyperks.js',
'./js/synccrypto.js',
'./js/cryptobox.js',
'./js/features/notionplan.js',
'./js/pairing.js',
'./js/notion.js',
'./js/googlemail.js',
'./manifest.webmanifest',
];

// Chrome wakes this periodically once the app is installed and it decides
// you use it enough -- roughly daily at best, on its own schedule, never
// on demand. Treated as a bonus on top of js/features/scheduled.js's
// run-on-open rather than a replacement: if it never fires, the same
// syncs happen when the app is next opened.
//
// Only the two that need no Google sign-in run here, which is a hard
// limit rather than a choice -- see js/bgsync.js's header.
self.addEventListener('periodicsync', (event) => {
if (event.tag !== 'dashboard-refresh') return;
event.waitUntil((async () => {
try {
// An open page keeps its own document and syncs it itself. This run
// writes IndexedDB and the server behind that page's back, which made
// the page's next save fail its revision check and reload from disk,
// dropping whatever it hadn't saved yet. Only run with no page open.
const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
if (open.length) { console.log('Background refresh skipped: the app is open.'); return; }
const { runBackgroundRefresh } = await import('./js/bgsync.js');
const result = await runBackgroundRefresh();
console.log('Background refresh:', result);
} catch (err) {
// Nothing is lost by a failed background run -- the same tasks are
// still due next time the app is opened.
console.error('Background refresh failed:', err);
}
})());
});

self.addEventListener('install', (event) => {
event.waitUntil(
// `cache: 'reload'` skips the browser's own HTTP cache (GitHub Pages sends max-age=600): without it a fresh install right after a
// deploy could store the previous version's files under the new version's name and keep them until the next bump.
caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())
);
});

// Holds a share handed over by Android until the page can pick it up. Kept
// out of the version-eviction below: a share can arrive moments before a new
// service worker activates, and wiping it would silently lose whatever was
// just shared.
const SHARE_CACHE = 'pending-share';

self.addEventListener('activate', (event) => {
event.waitUntil(
caches.keys().then((keys) => Promise.all(
keys.filter((k) => k !== CACHE_NAME && k !== SHARE_CACHE).map((k) => caches.delete(k))
)).then(() => self.clients.claim())
);
});

// Android's share sheet POSTs here (see share_target in the manifest). This
// is served from GitHub Pages, which cannot handle a POST at all, so the
// service worker *is* the endpoint: it stashes the payload, then redirects
// to the app, which picks it up and turns it into a task.
//
// On the user's phone, file shares arrive here with zero parts (a Chrome
// WebAPK bug -- see below), so image shares go through the Dashboard
// Capture Android app instead (android-relay/, picked up by sharetarget.js's
// takeRelayShare). An absolute share_target action was tried as a fix on
// 18 Sept and didn't help, so the manifest keeps the relative "./share".
const SHARE_MAX_BYTES = 25 * 1024 * 1024;
const SHARE_MAX_TEXT = 10000;
async function handleShare(request) {
const shareUrl = (name) => new URL(name, self.registration.scope).href;
// Cheap facts about the request itself, read before formData() consumes
// the body. These are what let sharetarget.js recognise the known
// Chrome/Android failure where a file share arrives as a multipart
// envelope containing zero parts -- confirmed on 18 Sept as a browser
// bug, not an app one (a plain link share through this same endpoint
// works, every source app behaves identically, and Google's own Squoosh
// PWA fails to receive a shared image on the same device). A whole-body
// clone+read used to sit here too while that was being tracked down;
// removed once the cause was established, since it doubled the memory
// and latency of every genuine file share for a diagnostic no longer
// needed.
const requestContentType = request.headers.get('content-type') || '';
const requestContentLength = request.headers.get('content-length') || '';
try {
const form = await request.formData();
const stamp = Date.now();
const cache = await caches.open(SHARE_CACHE);
const meta = {
title: String(form.get('title') || '').slice(0, SHARE_MAX_TEXT),
text: String(form.get('text') || '').slice(0, SHARE_MAX_TEXT),
url: String(form.get('url') || '').slice(0, SHARE_MAX_TEXT),
files: [],
at: stamp,
requestContentType,
requestContentLength,
// Every field name formData() actually parsed out, regardless of
// whether it's one this code reads (title/text/url/files) -- if the
// source app sent the file under some other field name, or the
// manifest's declared "files" param name and what actually arrived
// don't match for some reason, this is what would show it.
formFieldNames: [...new Set([...form.keys()])],
};
// A file entry can arrive in the FormData but be unreadable (0 bytes).
// Recording the attempt count here (before the size>0 filter below
// drops it) is what lets sharetarget.js tell "nothing was shared"
// apart from "something was shared but couldn't be read" -- the two
// look identical downstream otherwise, and the whole point is not
// leaving a share that silently lost its content indistinguishable from
// one that never had any.
const fileAttempts = form.getAll('files').filter((f) => f && typeof f === 'object');
meta.fileAttemptCount = fileAttempts.length;
meta.emptyFileNames = fileAttempts.filter((f) => !(f.size > 0)).map((f) => f.name || '').filter(Boolean);
let sharedBytes = 0;
const shared = fileAttempts.filter((f) => {
if (!(f.size > 0) || sharedBytes + f.size > SHARE_MAX_BYTES) return false;
sharedBytes += f.size;
return true;
});
for (let i = 0; i < shared.length; i++) {
const file = shared[i];
const key = shareUrl(`__share-file-${stamp}-${i}`);
await cache.put(key, new Response(file, {
headers: { 'Content-Type': file.type || 'application/octet-stream' },
}));
meta.files.push({ key, name: file.name || `shared-${i + 1}`, type: file.type || '' });
}
await cache.put(shareUrl('__share-meta'), new Response(JSON.stringify(meta), {
headers: { 'Content-Type': 'application/json' },
}));
} catch (err) {
// Redirect regardless: landing in the app with nothing captured is
// recoverable, being left on a blank error page is not.
console.error('Share handling failed:', err);
// Best-effort: still stash SOMETHING so this doesn't vanish with no
// task and no banner at all -- indistinguishable, until now, from the
// share never having reached this handler in the first place. If
// request.formData() itself is what threw (a real possibility --
// that's the exact call whose output is currently unexplained), this
// is the only record of the attempt that survives.
try {
const cache = await caches.open(SHARE_CACHE);
await cache.put(shareUrl('__share-meta'), new Response(JSON.stringify({
title: '', text: '', url: '', files: [], at: Date.now(),
requestContentType, requestContentLength, formFieldNames: [],
handlerError: String(err && err.message || err),
}), { headers: { 'Content-Type': 'application/json' } }));
} catch (err2) { /* even the fallback stash failed -- truly nothing left to record */ }
}
// 303 so the browser follows with a GET rather than re-POSTing.
return Response.redirect(shareUrl('index.html?shared=1'), 303);
}

// Network-first for same-origin app files (so edits show up quickly),
// falling back to cache when offline. Never intercepts API calls.
//
// `cache: 'no-store'` on the fetch itself matters: without it, "network-
// first" only means "ask the network" -- it does NOT mean the network
// actually gets asked. A plain fetch() still consults the browser's own
// native HTTP cache first (governed by whatever Cache-Control/Expires
// GitHub Pages happens to send), completely separate from this file's
// own CACHE_NAME/Cache-API storage below. Confirmed live: a genuine
// fresh reload showed the new build-stamp (index.html itself came
// through) while a deployed JS file's actual BEHAVIOUR was still the
// old version for a few minutes after push -- the exact silent-stale
// case this line exists to rule out, not just GitHub Pages' own CDN
// propagation delay (which no client-side fix can shorten, but at least
// isn't compounded by an extra, avoidable browser-cache layer on top).
self.addEventListener('fetch', (event) => {
const url = new URL(event.request.url);
if (url.origin !== self.location.origin) return;
// The recovery page must work however broken this worker's own logic or cache is.
if (url.pathname.endsWith('/recover.html')) return;
// Must come before the GET-only guard below — this is the one POST the
// worker is expected to answer itself.
//
// Awaits the full read before redirecting, so the payload is always
// stashed by the time the page loads and looks for it. A respond-first/
// read-in-waitUntil() variant was tried on 18 Sept against a theory that
// Android was revoking the shared file's content:// grant while this
// handler worked; it fixed nothing (the real cause is a browser-side
// bug -- see handleShare's own comment) and made this path racy, so it
// was reverted rather than left in on the strength of being a common
// pattern elsewhere.
if (event.request.method === 'POST' && url.pathname.endsWith('/share')) {
// Ignore a share POST submitted by another site's page (cross-site form).
// A genuine Android share has no Origin header or the app's own.
// Missing headers are NOT blocked (older WebViews/share sheets may omit them).
const reqOrigin = event.request.headers.get('origin');
const fetchSite = event.request.headers.get('sec-fetch-site');
if (reqOrigin && reqOrigin !== 'null' && reqOrigin !== self.location.origin) return;
if (fetchSite === 'cross-site') return;
// Origin 'null' (sandboxed/data: pages) is hostile unless the browser vouches it is ours or user-initiated.
if (reqOrigin === 'null' && fetchSite !== 'none' && fetchSite !== 'same-origin') return;
// Size caps: 25 MB of files in total, 10k chars per text field.
const declaredLen = parseInt(event.request.headers.get('content-length') || '0', 10);
if (declaredLen > SHARE_MAX_BYTES + 1024 * 1024) return;
event.respondWith(handleShare(event.request));
return;
}
if (event.request.method !== 'GET') return;

event.respondWith(
fetch(event.request, { cache: 'no-store' })
.then((res) => {
const clone = res.clone();
// updatecheck.js asks for ./sw.js?check=<time>: never store those, each is a new address.
if (!url.searchParams.has('check') && res.status === 200 && res.type !== 'opaque' && res.type !== 'error') caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
return res;
})
.catch(() => caches.match(event.request))
);
});
