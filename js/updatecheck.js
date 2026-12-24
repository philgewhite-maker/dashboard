// v951: every open copy of the app notices a newer deploy and moves to it.
//
// The deployed build number already lives in one place, sw.js's CACHE_NAME
// ('dashboard-vNNN', bumped with index.html's build stamp on every deploy), so
// that IS the published "latest build": this fetches sw.js past every cache and
// compares it with this page's own stamp. Nothing new to bump on deploy.
//
// When newer: the service worker is told to update (it installs, skipWaiting,
// claims), and once it controls the page the page reloads, but only while
// nothing is being edited: no open dialog, no focused text box. Otherwise a bar
// offers the reload instead. Checked on start, when the app comes back into
// view, and every 30 minutes while open.
import { flushSave } from './state.js';

const EVERY_MS = 30 * 60 * 1000;
const TRIED_KEY = 'dash-update-tried'; // the build a reload was last attempted for, so a stale cache can't loop

const buildNum = (s) => { const m = /v(\d+)/.exec(s || ''); return m ? Number(m[1]) : 0; };
const ownBuild = () => buildNum((document.getElementById('build-stamp') || {}).textContent);

async function latestBuild() {
const res = await fetch(`./sw.js?check=${Date.now()}`, { cache: 'no-store' });
if (!res.ok) return 0;
const m = /CACHE_NAME\s*=\s*'dashboard-v(\d+)'/.exec(await res.text());
return m ? Number(m[1]) : 0;
}

function busyEditing() {
if (document.querySelector('dialog[open]')) return true;
const a = document.activeElement;
if (!a) return false;
return a.isContentEditable || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || (a.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'range', 'submit'].includes(a.type));
}

async function swapAndReload() {
try { await flushSave(); } catch (e) { /* the reload still beats running old code */ }
const sw = navigator.serviceWorker;
const reg = sw && (await sw.getRegistration().catch(() => null));
if (reg) {
// Wait for the new worker to take over, so the reload is served the new files, not the old cache.
const changed = new Promise((resolve) => { sw.addEventListener('controllerchange', resolve, { once: true }); setTimeout(resolve, 20000); });
await reg.update().catch(() => {});
if (reg.installing || reg.waiting) await changed;
try { await flushSave(); } catch (e) { /* as above */ } // anything edited while waiting
}
location.reload();
}

function showBar(build) {
let bar = document.getElementById('update-bar');
if (!bar) {
bar = document.createElement('div');
bar.id = 'update-bar';
bar.className = 'update-bar';
bar.setAttribute('role', 'status');
document.body.appendChild(bar);
bar.addEventListener('click', (e) => {
if (e.target.closest('[data-update-now]')) swapAndReload();
if (e.target.closest('[data-update-later]')) bar.hidden = true;
});
}
bar.innerHTML = `<span>A newer version (v${build}) is out; this tab is running v${ownBuild()}.</span><button type="button" class="sync-btn sm inline" data-update-now>Reload now</button><button type="button" class="update-later" data-update-later aria-label="Later">Later</button>`;
bar.hidden = false;
}

let checking = false;
async function check() {
if (checking || document.hidden || !navigator.onLine) return;
checking = true;
try {
const own = ownBuild();
const latest = await latestBuild();
if (!own || !latest || latest <= own) return;
// If the attempt can't be remembered, ask instead of reloading: an old cache would otherwise reload for ever.
let canReload = false;
if (!busyEditing()) {
try {
canReload = sessionStorage.getItem(TRIED_KEY) !== String(latest);
sessionStorage.setItem(TRIED_KEY, String(latest));
} catch (e) { canReload = false; }
}
if (!canReload) { showBar(latest); return; }
await swapAndReload();
} catch (e) {
// Offline or GitHub Pages hiccup: try again at the next check.
} finally {
checking = false;
}
}

function initUpdateCheck() {
setTimeout(check, 15000);
setInterval(check, EVERY_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
}

export { busyEditing, initUpdateCheck, check as checkForUpdate, buildNum };
