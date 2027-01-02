// Drains server/agent-write.php's always-plaintext staging mailbox into
// the real, synced (and possibly end-to-end-encrypted) data -- the ONE
// place allowed to, since this runs in the browser, which holds the
// E2E encryption key (js/synccrypto.js) that agent-write.php itself
// never has and never should. See that PHP file's own header comment
// for the full reasoning: the staging file exists specifically because
// a server-side script cannot read or splice a field into an encrypted
// document, only the browser can.
//
// Wired into js/sync/autosync.js's existing poll/visibility/init call
// sites, independently gated (its own config check, its own try/catch)
// so it never interferes with the main sync's own busy/isConfigured()
// state.
import { data, queueSave, getLocalSettings } from '../state.js';
import { isSecurityEntry, takeSecurityEntries } from '../securityreport.js';
import { isClimateEntry, takeClimateEntries } from '../climatereport.js';

async function getConfig() {
const settings = await getLocalSettings();
const url = (settings.agentWriteUrl || '').trim();
const secret = (settings.agentSecret || '').trim();
return { url, secret, configured: !!(url && secret) };
}

let draining = false;

async function drainAgentStaging() {
if (draining) return;
const { url, secret, configured } = await getConfig();
if (!configured) return;
draining = true;
try {
let res;
try {
res = await fetch(`${url}?fields=claudeSubscriptionUsage,agentInbox`, { headers: { 'X-Agent-Secret': secret } });
} catch {
return; // offline or misconfigured -- same quiet-skip resilience pull() already has
}
if (!res.ok) { try { localStorage.setItem('agent-staging-last-error', JSON.stringify({ at: new Date().toISOString(), status: res.status })); } catch { /* storage full */ } return; }
const body = await res.json();
// Health alerts (js/features/healthalerts.js) flag a mailbox nobody has drained for a day.
try { localStorage.setItem('agent-staging-last-ok', new Date().toISOString()); localStorage.removeItem('agent-staging-last-error'); } catch { /* storage full */ }
const { rev, claudeSubscriptionUsage, agentInbox } = body;
let changed = false;
if (claudeSubscriptionUsage) {
data.claudeSubscriptionUsage = claudeSubscriptionUsage;
changed = true;
window.dispatchEvent(new CustomEvent('claude-usage-updated'));
}
// The weekly security and climate checks arrive through the same mailbox but are reports, not proposed tasks. One that a
// device on an older build already filed in the inbox is picked out of there too.
const box = Array.isArray(agentInbox) ? agentInbox : [];
const reports = box.filter(isSecurityEntry);
if (takeSecurityEntries(data, reports)) {
changed = true;
window.dispatchEvent(new CustomEvent('security-report-updated'));
}
const climate = box.filter(isClimateEntry);
if (takeClimateEntries(data, climate)) {
changed = true;
window.dispatchEvent(new CustomEvent('climate-report-updated'));
}
const newEntries = box.filter((e) => !isSecurityEntry(e) && !isClimateEntry(e) && !data.agentInbox.some((x) => x.id === e.id));
if (newEntries.length) {
data.agentInbox.push(...newEntries);
changed = true;
}
if (changed) queueSave();

// Consume by id, never a blanket clear -- avoids dropping something
// the external script appends in the gap between the GET above and
// the consume/replace calls below.
const taken = [...newEntries, ...reports, ...climate].map((e) => e.id);
if (taken.length) {
await postConsume(url, secret, rev, taken).catch(() => {});
}
if (claudeSubscriptionUsage) {
// A flat value is always safely superseded by the next write -- no
// id-tracking needed, unlike the array above.
await postReplace(url, secret, rev, 'claudeSubscriptionUsage', null).catch(() => {});
}
} finally {
draining = false;
}
}

async function postConsume(url, secret, rev, ids) {
await fetch(url, {
method: 'POST',
headers: { 'X-Agent-Secret': secret, 'Content-Type': 'application/json' },
body: JSON.stringify({ rev, action: 'consume', field: 'agentInbox', ids }),
});
}
async function postReplace(url, secret, rev, field, value) {
await fetch(url, {
method: 'POST',
headers: { 'X-Agent-Secret': secret, 'Content-Type': 'application/json' },
body: JSON.stringify({ rev, action: 'replace', field, value }),
});
}

export { drainAgentStaging };
