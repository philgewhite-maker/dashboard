// The web host's lock (server/auth.php, server/lockdown.php). While it is on,
// every endpoint answers 423 and does nothing, so this device simply carries
// on from its own copy: no request here is ever read as an empty document.
//
// js/diagnostics.js sees every response and dispatches 'dash-host-locked' /
// 'dash-host-open'; this shows one bar for the former and clears it on the
// latter. Nothing in the app can unlock the host, so the bar says how the
// owner does it.
import { getConfig } from './sync/selfhost.js';

let bar = null;
let hidden = false; // "Hide" lasts until the page is reloaded

function showBar() {
if (hidden || bar) return;
bar = document.createElement('div');
bar.className = 'update-bar';
bar.id = 'host-locked-bar';
bar.setAttribute('role', 'alert');
bar.innerHTML = `<details><summary><strong>The web host is locked.</strong> This device keeps working from its own copy; nothing syncs until you unlock it.</summary>
<ol style="margin:8px 0 0;padding-left:20px;"><li>Find out why it locked: check the alert sent to you (Telegram or email).</li><li>If it wasn't a false alarm, change the leaked secrets before unlocking.</li><li>In your hosting control panel, open File Manager, go to the folder above public_html and delete the file <code>dashboard-LOCKED</code>.</li><li>Come back here: your edits are kept and sync on their own within a minute.</li></ol></details><button type="button" class="update-later" data-host-locked-hide>Hide</button>`;
bar.querySelector('[data-host-locked-hide]').addEventListener('click', () => { hidden = true; clearBar(); });
document.body.appendChild(bar);
}
function clearBar() { if (bar) { bar.remove(); bar = null; } }

async function call(action, body) {
const { url, secret, configured } = await getConfig();
if (!configured) throw new Error('Live sync is not set up on this device, so there is no web host to lock.');
const endpoint = url.replace(/sync\.php(\?.*)?$/, 'lockdown.php');
if (endpoint === url) throw new Error('The sync URL does not end in sync.php.');
const res = await fetch(`${endpoint}?action=${action}`, {
method: body ? 'POST' : 'GET',
headers: { 'X-Sync-Secret': secret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
body: body ? JSON.stringify(body) : undefined,
cache: 'no-store',
});
let json = null;
try { json = await res.json(); } catch (e) { /* not JSON */ }
if (!res.ok) throw new Error(res.status === 404 ? 'lockdown.php is not on the web host yet: upload it next to sync.php.' : (json && json.error) || `HTTP ${res.status}`);
return json || {};
}

function describe(s) {
const alerts = [s.alerts && s.alerts.telegram ? 'Telegram' : '', s.alerts && s.alerts.email ? 'email' : ''].filter(Boolean).join(' and ');
const watch = s.watch === 'ok' ? 'watch list loaded' : s.watch === 'broken' ? 'the watch list has a mistake in it, so nothing is being watched' : 'no watch list installed';
return `${s.locked ? `Locked since ${s.at ? new Date(s.at).toLocaleString('en-GB') : 'an unknown time'}${s.by ? ` (${s.by})` : ''}` : 'Not locked'}; ${watch}; alerts by ${alerts || 'nothing yet'}.`;
}

function initLockState() {
window.addEventListener('dash-host-locked', showBar);
window.addEventListener('dash-host-open', clearBar);
const out = document.getElementById('host-lock-status');
const run = (btn, work) => btn?.addEventListener('click', async () => {
btn.disabled = true;
try { out.textContent = await work(); } catch (err) { out.textContent = err.message || String(err); } finally { btn.disabled = false; }
});
run(document.getElementById('host-lock-check-btn'), async () => describe(await call('status')));
run(document.getElementById('host-lock-test-btn'), async () => {
const { sent = {} } = await call('test', {});
const word = (v) => (v === true ? 'sent' : v === false ? 'FAILED' : 'not set up');
return `Telegram: ${word(sent.telegram)}. Email: ${word(sent.email)}. Check that it arrived.`;
});
run(document.getElementById('host-lock-btn'), async () => {
if (!confirm('Lock the web host now?\n\nEvery device stops syncing and the home agent stops taking commands. Only deleting a file in your hosting control panel undoes it.')) return 'Not locked.';
await call('lock', { reason: 'from the app' });
showBar();
return 'Locked.';
});
}

export { initLockState };
