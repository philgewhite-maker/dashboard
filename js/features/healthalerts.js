// Health alerts: the things that broke silently in the 9 Dec 2026 incident,
// checked on every device and shouted about instead of discovered a week
// later.
//
// - A device-only setting that matters is missing here: the agent-write
//   channel (no proposals or Claude usage arrive), the sync login, the
//   encryption key, the Anthropic key, the Google link. Worse when another
//   device has it (the settings vault holds it) or this device used to
//   (a local presence history: booleans only, never values).
// - A pipeline has gone quiet: the agent-write mailbox not drained for a
//   day, no Claude usage reading for two days, the record store not synced
//   for hours, the home agent not seen.
// - Large deletions: another device removed many records here, or this
//   device held back sending a bulk delete (js/sync/recordsync.js keeps the
//   log and a restorable copy of every record removed).
//
// Shown as one red ticker tile (ticker.js), and as a "Needs attention"
// block at the top of Settings. Checked on load, every 5 minutes, when the
// tab comes back, and when a watched Settings field changes.
import { getLocalSettings } from '../state.js';
import { data } from '../state.js';
import { escapeHtml } from '../utils.js';

const SEEN_LS = 'health-alerts-seen'; // {settingKey: true} -- this device has had it at some point
const IGNORED_LS = 'health-alerts-ignored'; // {alertId: true} -- "not used on this device"
const HEARTBEAT_LS = 'health-alerts-agent-beat'; // {at, seenAt, configured}
const STARTED = Date.now();
const GRACE_MS = 3 * 60 * 1000; // pipelines get a few minutes after load before they count as quiet
const REFRESH_MS = 5 * 60 * 1000;

const PATH = {
sync: 'Settings → Account & sync → Self-hosted sync → Live sync (your own server)',
agent: 'Settings → Account & sync → Self-hosted sync → Agent-write channel (Claude proposals)',
vault: 'Settings → Account & sync → Self-hosted sync → Settings carried between devices',
store: 'Settings → Account & sync → Self-hosted sync → Record store (preview)',
encrypt: 'Settings → Account & sync → Security → Encryption',
anthropic: 'Settings → AI features → Anthropic API key',
google: 'Settings → Account & sync → Google → Google account',
};

let alerts = [];
let onChange = () => {};
let started = false;
let refreshing = null;

const readJson = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || ''); return v && typeof v === 'object' ? v : d; } catch { return d; } };
const writeJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full */ } };
const hoursSince = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 3600e3 : Infinity);
const ago = (h) => (h === Infinity ? 'never on this device' : h < 48 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)} days ago`);

// A missing device-only setting. `level` rises to 'bad' when it is known to
// exist elsewhere (vault) or this device used to have it.
function missingSetting({ id, label, why, target, path, present, vault, seen, baseLevel = 'warn' }) {
if (present) return null;
const where = vault ? 'Set on another device but missing here.' : seen ? 'This device used to have it.' : '';
return { id, level: vault || seen ? 'bad' : baseLevel, title: `${label} missing on this device`, why: `${why}${where ? ` ${where}` : ''}`, target, path, ignorable: !vault && !seen && baseLevel !== 'bad' };
}

async function compute() {
const s = await getLocalSettings();
const out = [];
const seen = readJson(SEEN_LS, {});
const has = (k) => !!String(s[k] || '').trim();
['syncUrl', 'syncSecret', 'agentWriteUrl', 'agentSecret', 'anthropicApiKey', 'googleConnected'].forEach((k) => { if (s[k]) seen[k] = true; });
writeJson(SEEN_LS, seen);

let vaultHolds = () => false;
try { ({ vaultHolds } = await import('../settingsvault.js')); } catch { /* vault unavailable */ }
const syncOn = has('syncUrl') && has('syncSecret');

// Sync login: everything else rides on it.
out.push(missingSetting({ id: 'sync', label: 'Live sync login', why: 'Without it this device neither saves to nor reads from your server, and the home agent, record store and settings vault are all off.', target: '#sync-url-input', path: PATH.sync, present: syncOn, seen: seen.syncUrl, baseLevel: seen.syncUrl ? 'bad' : 'warn' }));

// Encryption key, when the document is encrypted.
try {
const { isEncrypted, hasKey } = await import('../synccrypto.js');
if (syncOn && (await isEncrypted()) && !(await hasKey())) {
out.push({ id: 'encrypt-key', level: 'bad', title: 'Encryption key missing on this device', why: 'Your data is encrypted but this device has no key, so it cannot read or save the synced copy.', target: '#encrypt-key-input', path: PATH.encrypt });
}
} catch { /* crypto module unavailable */ }

// Agent-write channel.
const agentOn = has('agentWriteUrl') && has('agentSecret');
out.push(missingSetting({ id: 'agent-write', label: 'Agent-write URL and secret', why: 'Claude’s proposed tasks and the Claude usage reading wait undelivered on the server until a device with these picks them up.', target: '#agent-write-url-input', path: PATH.agent, present: agentOn, vault: vaultHolds('agentWriteUrl') || vaultHolds('agentSecret'), seen: seen.agentWriteUrl || seen.agentSecret }));

// Anthropic key.
out.push(missingSetting({ id: 'anthropic', label: 'Anthropic API key', why: 'AI features (reading emails, fee pages, planning, scoring) stop working on this device.', target: '#anthropic-key-input', path: PATH.anthropic, present: has('anthropicApiKey'), vault: vaultHolds('anthropicApiKey'), seen: seen.anthropicApiKey }));

// Google: the host link if the host offers one, otherwise this device's own sign-in.
try {
const g = await import('../sync/googleauth.js');
const st = syncOn && g.hostedGoogleStatus ? await g.hostedGoogleStatus(false) : null;
if (st && st.available && st.configured && !st.linked && !s.googleHostedOff) {
out.push({ id: 'google-host', level: 'bad', title: 'Google needs linking to your host again', why: 'Calendar, Contacts, Tasks and Gmail syncs run off the host’s Google link; without it they ask to sign in again on every device.', target: '#google-host-link', path: PATH.google });
} else if (st && st.available && st.linked && st.lastError) {
out.push({ id: 'google-host-error', level: 'warn', title: 'Google link on your host is failing', why: `The host’s last Google refresh failed: ${String(st.lastError).slice(0, 140)}`, target: '#google-host-link', path: PATH.google });
} else if (!(st && st.available && st.linked) && !s.googleConnected && seen.googleConnected) {
out.push({ id: 'google-device', level: 'warn', title: 'Google signed out on this device', why: 'This device was signed in to Google before; Google syncs here are off until you sign in again.', target: '#google-bar', path: 'the Sign in to Google button at the top of the page' });
}
} catch { /* google module unavailable */ }

const settled = Date.now() - STARTED > GRACE_MS;

// Agent-write mailbox not drained.
if (agentOn && settled) {
let lastOk = '';
try { lastOk = localStorage.getItem('agent-staging-last-ok') || ''; } catch { /* no storage */ }
const err = readJson('agent-staging-last-error', null);
const h = hoursSince(lastOk);
if (h > 24) out.push({ id: 'agent-drain', level: 'bad', title: 'Agent-write mailbox not collected', why: `This device last collected Claude’s proposals and usage readings ${ago(h)}.${err ? ` The last try was refused (HTTP ${err.status}): check the URL and secret.` : ''}`, target: '#agent-write-settings', path: PATH.agent });
}

// Claude usage reading gone stale (the hourly task, or nobody draining).
const sub = data.claudeSubscriptionUsage;
if (sub && sub.asOf) {
const h = hoursSince(sub.asOf);
if (h > 48) out.push({ id: 'claude-usage', level: 'warn', title: 'No Claude usage reading', why: `The last reading is ${ago(h)}. Either the hourly Claude Code task has stopped, or no device is collecting the agent-write mailbox.`, target: '#agent-write-settings', path: PATH.agent });
}

// The weekly security check: something urgent, or the check itself has stopped.
const sec = data.securityReport;
if (sec) {
const urgent = sec.items.filter((i) => i.status === 'urgent');
const at = { target: '#security-updates', path: 'Settings → Monitoring → Security updates' };
if (urgent.length) out.push({ id: 'security-urgent', level: 'bad', title: `${urgent.length} urgent security update${urgent.length === 1 ? '' : 's'}`, why: `${urgent.slice(0, 3).map((i) => i.name).join(', ')}${urgent.length > 3 ? '…' : ''}.`, ...at });
if (hoursSince(sec.at) > 9 * 24) out.push({ id: 'security-stale', level: 'warn', title: 'Weekly security check not run', why: `The last one was ${ago(hoursSince(sec.at))}. It runs when the PC is on and the Claude app is open.`, ...at });
}

// Record store sync and deletions.
try {
const rs = await import('../sync/recordsync.js');
const h = rs.recordSyncHealth();
if (syncOn && settled && h.checked && h.active && hoursSince(h.lastOk) > 6) {
out.push({ id: 'store-quiet', level: 'warn', title: 'Record store not synced', why: `Last successful record-store sync ${ago(hoursSince(h.lastOk))}.${h.lastError && !h.held ? ` Last error: ${String(h.lastError).slice(0, 140)}` : ''}`, target: '#record-store-settings', path: PATH.store });
}
const recent = rs.deletionLog().filter((e) => !e.seen && hoursSince(e.at) < 24 * 7);
if (recent.length) {
const lines = recent.slice(-4).map((e) => `${e.dir === 'held' ? 'held back sending' : 'another device deleted'} ${e.count}${e.of ? ` of ${e.of}` : ''} ${labelFor(e.coll)}`);
out.push({ id: 'deletions', level: 'bad', title: `Large deletion${recent.length === 1 ? '' : 's'}: ${lines[lines.length - 1]}`, why: `${lines.join('; ')}. Copies of anything removed here are in Recently deleted, ready to restore.`, target: '#record-store-settings', path: PATH.store, dismissable: true });
} else if (h.held) {
out.push({ id: 'deletions-held', level: 'bad', title: 'Deletions held back', why: h.lastError, target: '#record-store-settings', path: PATH.store });
}
} catch { /* record store unavailable */ }

// Home agent: heartbeat checked at most every 30 minutes.
if (syncOn && settled) {
let beat = readJson(HEARTBEAT_LS, null);
if (!beat || hoursSince(beat.at) > 0.5) {
try {
const { agentHeartbeat } = await import('../homeagent.js');
const b = await agentHeartbeat();
beat = { at: new Date().toISOString(), seenAt: b ? b.seenAt : '' };
} catch { beat = { at: new Date().toISOString(), seenAt: beat ? beat.seenAt : '', failed: true }; }
writeJson(HEARTBEAT_LS, beat);
}
const h = hoursSince(beat.seenAt);
if (beat.seenAt && h > 2) out.push({ id: 'home-agent', level: 'warn', title: 'Home agent not seen', why: `The NAS agent last checked in ${ago(h)}: page fetches, climate readings and SONIA through it are stopped.`, target: '#site-health-table', path: 'Settings → Monitoring → Site health' });
}

// Battery backup on the NAS: mains off, low or ageing battery (js/features/ups.js).
if (syncOn) {
try { const u = await import('./ups.js'); out.push(...u.upsAlerts(await u.readUps())); } catch { /* not set up, or offline */ }
}

// Dead voids: short unsellable gaps between stays, over the target rate.
try {
const dv = await import('./deadvoids.js');
dv.renderDeadVoidCheck();
const s = dv.deadVoidStats();
if (s.over && s.voids.length) out.push({ id: 'dead-voids', level: 'warn', ignorable: true, tab: 'property', title: `${s.voids.length} dead void${s.voids.length === 1 ? '' : 's'} in the next 90 days`, why: `${s.unit === 'week' ? `${s.perWeek.toFixed(2)} a week` : `${s.perDay.toFixed(2)} a day`}, above your target of under ${s.target} a ${s.unit}: gaps between stays too short to sell.`, target: '#dead-void-check', path: 'Finances → Letting forecast and pricing → Dead-void check' });
} catch { /* no Airbnb data here */ }

const ignored = readJson(IGNORED_LS, {});
return out.filter(Boolean).filter((a) => !(a.ignorable && ignored[a.id]))
.sort((a, b) => (a.level === b.level ? 0 : a.level === 'bad' ? -1 : 1));
}

function labelFor(coll) {
const pretty = { tasks: 'tasks', connections: 'contacts', financeAccounts: 'finance accounts', trips: 'trips', lettingLedger: 'ledger rows', habits: 'habits' };
return pretty[coll] || coll;
}

function blockHtml() {
if (!alerts.length) return '';
const item = (a) => `<li class="ha-item ${a.level}">
<span class="ha-dot" aria-hidden="true"></span>
<div class="ha-body"><div class="ha-title">${escapeHtml(a.title)}</div>
<div class="ha-why">${escapeHtml(a.why)} <span class="inline-goto-link" data-goto-tab="${escapeHtml(a.tab || 'settings')}" data-goto-target="${escapeHtml(a.target)}">${escapeHtml(a.path)}</span></div></div>
${a.dismissable ? `<button class="sync-btn sm inline" type="button" data-ha-dismiss="${escapeHtml(a.id)}">Got it</button>` : ''}
${a.ignorable ? `<button class="sync-btn sm inline" type="button" data-ha-ignore="${escapeHtml(a.id)}" title="Stop flagging this on this device">Not used here</button>` : ''}
</li>`;
const bad = alerts.filter((a) => a.level === 'bad').length;
return `<div class="ha-head"><strong>Needs attention</strong><span class="ha-count">${bad ? `${bad} to fix` : ''}${bad && alerts.length > bad ? ', ' : ''}${alerts.length > bad ? `${alerts.length - bad} to check` : ''}</span></div><ul class="ha-list">${alerts.map(item).join('')}</ul>`;
}

function renderBlock() {
const el = document.getElementById('health-alerts-panel');
if (!el) return;
const html = blockHtml();
el.hidden = !html;
el.innerHTML = html;
}

async function refreshHealthAlerts() {
if (refreshing) return refreshing;
refreshing = (async () => {
try {
const next = await compute();
const changed = JSON.stringify(next) !== JSON.stringify(alerts);
alerts = next;
renderBlock();
if (changed) onChange();
} catch (err) {
console.warn('[healthalerts] check failed', err);
} finally {
refreshing = null;
}
})();
return refreshing;
}

function healthAlerts() { return alerts; }

// Started once, by the ticker (always rendered), so no app.js wiring is needed.
function ensureHealthAlerts(changeHandler) {
if (changeHandler) onChange = changeHandler;
if (started) return;
started = true;
refreshHealthAlerts();
setTimeout(refreshHealthAlerts, GRACE_MS + 5000);
setInterval(() => { if (document.visibilityState === 'visible') refreshHealthAlerts(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshHealthAlerts(); });
window.addEventListener('health-alerts-refresh', () => refreshHealthAlerts());
window.addEventListener('claude-usage-updated', () => refreshHealthAlerts());
window.addEventListener('security-report-updated', () => refreshHealthAlerts());
const WATCHED = new Set(['sync-url-input', 'sync-secret-input', 'agent-write-url-input', 'agent-secret-input', 'anthropic-key-input', 'encrypt-key-input']);
document.addEventListener('change', (e) => { if (e.target && WATCHED.has(e.target.id)) setTimeout(refreshHealthAlerts, 800); });
document.addEventListener('click', async (e) => {
const d = e.target.closest('[data-ha-dismiss],[data-ha-ignore]');
if (!d) return;
if (d.dataset.haIgnore) { const ig = readJson(IGNORED_LS, {}); ig[d.dataset.haIgnore] = true; writeJson(IGNORED_LS, ig); }
if (d.dataset.haDismiss === 'deletions') { try { (await import('../sync/recordsync.js')).dismissDeletionLog(); } catch { /* unavailable */ } }
refreshHealthAlerts();
});
}

export { ensureHealthAlerts, refreshHealthAlerts, healthAlerts };
