// Keeps this device's document and the server's in step without you pressing
// anything. Pushes shortly after you stop editing, and pulls on load, on
// returning to the tab, and on a slow poll while the tab is visible.
//
// The safety model is unchanged from the manual flows: the server refuses a
// write whose revision is stale (see server/sync.php), so a save here can
// never silently erase a save made on another device. When that happens the
// newer document wins and a backup of what this device had is downloaded
// first, matching what "Pull from Google Drive" already does.
import { data, replaceData, setLocalChangeHandler, hasPendingSave, flushSave, SYNC_DIRTY_KEY, docSignatures, joinSignatures } from '../state.js';
import { offerBackup, backupOutcomePhrase } from '../backupgate.js';
import { kvGet, kvSet, kvDeleteIf } from '../db.js';
import { mergeDocuments } from './merge.js';
import { redrawAfterRemote } from '../render-bus.js';
import { ConflictError, NotConfiguredError, UpdateRequiredError, isConfigured, pullRemote, pushRemote, probeRemoteRev, formatReached, setKnownRev, getKnownRev } from './selfhost.js';
import { LockedError } from '../synccrypto.js';
import { drainAgentStaging } from './agentstaging.js';
import { flippedKeys } from './recordsync.js';
import { takeCopy } from '../localcopies.js';
import { isMachineWritten, COLLECTIONS } from './collections.js';
import { busyEditing } from '../updatecheck.js';

const PUSH_DEBOUNCE_MS = 2500;
// Only fires while the tab is visible (see the visibilitychange handler), so
// a backgrounded phone isn't polling all day.
const POLL_MS = 45000;
// drainAgentStaging() used to ride this same 45s timer -- confirmed live as
// the actual cause of agent-write.php's own 60/hour rate limit getting
// permanently maxed out: 3600/45 = 80 requests/hour from ONE open tab alone,
// already over the ceiling before counting a second device or tab. Agent
// proposals aren't time-critical to the second the way multi-device sync is,
// so this gets its own, much slower timer instead of a faster shared one.
const DRAIN_MS = 300000;

let pushTimer = null;
let pollTimer = null;
let drainTimer = null;
let busy = false;
let statusEl = null;
// The sync-dirty token pull() last scheduled a "stranded edit" push for.
let strandedTokenTried = null;

// `html` defaults off -- this is the one status line shown on EVERY tab
// (the global page header), fed by plain strings from several call sites
// (some built from raw err.message/server text), so blanket-switching to
// innerHTML would be fragile. Only a call site that KNOWS it's passing
// safe, deliberately-authored markup (the LockedError branches below)
// opts in.
function setStatus(text, kind, { html = false } = {}) {
if (!statusEl) statusEl = document.getElementById('live-sync-status');
if (!statusEl) return;
if (html) statusEl.innerHTML = text; else statusEl.textContent = text;
statusEl.className = `live-sync-status${kind ? ' ' + kind : ''}`;
}

// A locked document (this device has no key, or the wrong one) names a
// real next step -- the recovery-key paste field in Settings -- so it
// gets a link rather than joining the generic plain-text error path
// every other failure here uses.
const LOCKED_STATUS_HTML = 'This device can\'t read the encrypted copy. If you have the recovery key, paste it in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#encrypt-key-input">Settings</span>.';

// Does this device hold anything worth preserving? A brand-new install
// carries the sample habits and goals, so this errs towards "yes" and an
// occasional pointless backup file — much the better mistake to make than
// skipping the backup on a device that did have real data.
function hasLocalContent() {
return ['connections', 'habits', 'goals', 'jobs', 'vouchers', 'businessIdeas',
'subscriptions', 'financeAccounts', 'enhancementIdeas', 'calendars']
.some((key) => Array.isArray(data[key]) && data[key].length > 0);
}

// sync.php refused this build as too old (selfhost.js UpdateRequiredError). Unsent edits are already on disk
// (the sync-dirty marker survives a reload), so the page reloads itself once per session to pick up the new
// build; if it is still refused after that, the status line says so with a reload link. Never while something is
// being typed: what is in an open box isn't saved yet, so the reload is offered instead.
async function handleUpdateRequired() {
if (busyEditing()) {
setStatus('Sync paused: a newer version is needed. Finish what you are typing, then <a href="">reload</a>. Your changes are kept on this device.', 'error', { html: true });
return;
}
let reloaded = false;
try { reloaded = sessionStorage.getItem('sync-update-reload') === '1'; } catch (e) { reloaded = true; }
if (!reloaded) {
try { sessionStorage.setItem('sync-update-reload', '1'); } catch (e) { /* still reload once */ }
try { if (hasPendingSave()) await flushSave(); } catch (e) { /* the reload keeps what is on disk */ }
syncLog('server needs a newer build, reloading');
location.reload();
return;
}
setStatus('Sync paused: this copy of the dashboard is out of date. <a href="">Reload to update</a>.', 'error', { html: true });
}

function describeError(err) {
if (err instanceof NotConfiguredError) return '';
return err.message || String(err);
}

// The document as it was at the last successful sync with the server --
// the "base" a three-way merge needs to tell what THIS device changed from
// what the SERVER changed. Kept in IndexedDB so it survives a reload.
const BASE_KEY = 'sync-base';
// Caches and last-run stamps each device refreshes for itself: never a reason
// to push on their own, and never a merge conflict worth a backup file.
const VOLATILE_KEYS = ['tickerCache', 'airbnbSyncStatus', 'airbnbCleanerSyncStatus', 'siteHealth', 'calendarStatus'];
// The baseline's per-key JSON ({key: json}), kept in memory next to the stored text so a push compares strings
// instead of parsing the baseline and re-serialising every key of it. Used only while BASE_KEY still holds
// exactly `text` (another tab may have rewritten it), so it can never disagree with what is stored.
let baseCache = null;
// `sigs` (optional): docSignatures() of the document `jsonText` was joined from, so it needs no re-parsing.
async function saveBase(jsonText, sigs) {
try {
await kvSet(BASE_KEY, jsonText);
if (sigs) baseCache = { text: jsonText, sigs };
} catch (err) { console.warn('Could not store the sync baseline:', err); }
}
// The collections left out of the whole document: those read from the record store, once sync.php has confirmed
// that it shuts out older builds, which would read them as empty (selfhost.js formatReached).
// Before that, everything is sent as it always was.
const STRIP_FORMAT = 3; // not SYNC_FORMAT: a later bump must not put the collections back for a while
function strippedKeys() { return formatReached(STRIP_FORMAT) ? flippedKeys() : []; }
// docSignatures() of a document as it goes to (or came from) the server: without the stripped collections.
function outgoingSigs(doc) {
const sigs = docSignatures(doc);
strippedKeys().forEach((k) => { delete sigs[k]; });
return sigs;
}
// Serialises a document once, key by key: the baseline text and its per-key map from one pass.
function baselineOf(doc) {
const sigs = outgoingSigs(doc);
return { text: joinSignatures(sigs), sigs };
}
// A server document with a collection missing (left out by a device reading it from the record store, or
// written before the collection existed) never empties this device's copy: the missing list is taken from
// here. Without this, a device that reads that list from the whole document would see it emptied, and its
// record-store shadow would then send every row as deleted.
const COLLECTION_KEYS = COLLECTIONS.map((e) => e.key);
function withLocalCollections(remoteData) {
if (!remoteData || typeof remoteData !== 'object') return remoteData;
const out = { ...remoteData };
COLLECTION_KEYS.forEach((k) => { if (!(k in out) && k in data) out[k] = data[k]; });
return out;
}

// Which top-level sections of `nowText` differ from the last-synced baseline,
// and which of those are worth a push (not a per-device cache, not a
// collection read from the record store). `hasBase` false means there is no
// baseline to compare with. `sameShape` is false when a section was added or
// removed. One definition, used by push() to decide whether to send and by
// pull() to decide whether this device holds unsent edits. `nowSigs` is the
// current document's docSignatures() map (one serialisation, made by the caller).
async function meaningfulChanges(nowSigs) {
const baseText = await kvGet(BASE_KEY);
if (!baseText) return { hasBase: false, changed: [], meaningful: [], sameShape: false };
let baseSigs;
if (baseCache && baseCache.text === baseText) baseSigs = baseCache.sigs;
else { baseSigs = docSignatures(JSON.parse(baseText)); baseCache = { text: baseText, sigs: baseSigs }; }
const left = strippedKeys();
const nowKeys = Object.keys(nowSigs).filter((k) => nowSigs[k] !== undefined && !left.includes(k));
const baseKeys = Object.keys(baseSigs).filter((k) => !left.includes(k));
const changed = nowKeys.filter((k) => nowSigs[k] !== baseSigs[k]);
const fromStore = flippedKeys();
const meaningful = changed.filter((k) => !VOLATILE_KEYS.includes(k) && !fromStore.includes(k));
return { hasBase: true, changed, meaningful, sameShape: baseKeys.length === nowKeys.length };
}

// Clears the persisted "unsent edits" marker, but only if it still holds the
// token read before the push serialised the document: an edit saved after
// that (this tab or another) keeps its own marker.
async function clearDirty(token) {
if (!token) return;
try { await kvDeleteIf(SYNC_DIRTY_KEY, token); } catch (err) { console.warn('Could not clear the sync-dirty marker:', err); }
}

// Does this device hold edits the server has not seen? In-memory signals
// first (an edit not yet saved, a push still on its debounce), then the
// persisted marker (survives a reload), then a content check against the
// baseline as a backstop (data saved by an older build without the marker,
// or a marker another tab cleared for data this tab never held).
async function hasUnsentEdits() {
if (hasPendingSave() || pushTimer) return true;
try { if (await kvGet(SYNC_DIRTY_KEY)) return true; } catch (err) { return true; }
try {
const { hasBase, meaningful, sameShape } = await meaningfulChanges(outgoingSigs(data));
return hasBase && (meaningful.length > 0 || !sameShape);
} catch (err) {
// Can't tell: err on the side of pushing, whose conflict path merges.
return true;
}
}

// A short, local-only trail of the moments this device's document was
// replaced or merged by the server's -- so a "my edit vanished" report can
// be checked against what actually happened. Read it in the console with
// JSON.parse(localStorage['dash-sync-log']).
function syncLog(event, detail) {
console.warn(`Live sync: ${event}`, detail || '');
try {
const log = JSON.parse(localStorage.getItem('dash-sync-log') || '[]');
log.push({ at: new Date().toISOString(), event, detail: detail || '' });
localStorage.setItem('dash-sync-log', JSON.stringify(log.slice(-40)));
} catch (err) { /* storage unavailable: the console line above still stands */ }
}

// Another device may have carried a setting (js/settingsvault.js) in the copy
// just taken; imported on demand so autosync doesn't depend on it loading.
function settingsAfterRemote() {
import('../settingsvault.js').then((m) => m.reconcileSyncedSettings()).catch(() => {});
}

// Adopts the server's copy: keeps a local safety backup first, then replaces
// and re-renders. `fromRemote` stops this write from being treated as a local
// edit and bounced straight back up.
async function adoptRemote(remote, { backupFirst }) {
// Kept on this device whatever the download setting says. Not awaited: an edit made meanwhile would be lost.
if (backupFirst) takeCopy("Before taking the server's copy", data);
// Whether a file reaches Downloads is this device's choice (js/backupgate.js).
const backup = backupFirst ? await offerBackup("This device's data is about to be replaced by the server's copy.") : null;
// Collections read from the record store (js/sync/recordsync.js) are not
// the whole document's to overwrite: this device's copy came from the store.
const kept = {};
flippedKeys().forEach((k) => { if (k in data) kept[k] = data[k]; });
// replaceData() swaps `data` synchronously, before its first await: the baseline is taken from that adopted
// document right away, so a local edit made while the write and setKnownRev() run is not folded into the
// baseline (which would make the push it triggers look like "nothing changed" and skip it).
// `kept` goes in with the document, so what is written to disk has it too: put back afterwards, an edit made during
// the write was overwritten by the older copy, and a page closed before the next save came back with the server
// document's stale rows and sent them to the store.
const replacing = replaceData({ ...withLocalCollections(remote.data), ...kept }, { fromRemote: true });
const adopted = baselineOf(data);
await replacing;
await setKnownRev(remote.rev);
await saveBase(adopted.text, adopted.sigs);
redrawAfterRemote();
settingsAfterRemote();
return backup;
}

// This device has edits the server hasn't seen and the server moved on.
// Rather than throwing the local edits away, merge both: what only this
// device changed is kept, what only the server changed is taken, and only
// a field both sides changed differently goes to the server's value (with
// a backup downloaded first). Returns whether a merge happened; with no
// baseline to merge against it falls back to adopting the server's copy.
async function mergeWithRemote(remote) {
// The server holds no document at all (lost, or never written). That is not
// "another device emptied everything": send this device's copy instead.
if (remote.data === null || remote.data === undefined) {
syncLog('the server had no document, sending this device\'s copy', `rev ${remote.rev}`);
await setKnownRev(remote.rev);
return { merged: true, conflicts: [], backup: null, seed: true };
}
const baseText = await kvGet(BASE_KEY);
const ours = JSON.parse(JSON.stringify(data));
if (!baseText) {
syncLog('no baseline, took the server copy', `rev ${remote.rev}`);
const backup = await adoptRemote(remote, { backupFirst: true });
return { merged: false, conflicts: [], backup };
}
// Normalised in memory only: disk keeps this device's own copy (and its
// sync-dirty marker) until the merged result is written below, so a page
// that dies mid-merge comes back with its unsent edits intact.
await replaceData(withLocalCollections(remote.data), { fromRemote: true, persist: false });
const theirs = JSON.parse(JSON.stringify(data));
const fromStore = flippedKeys();
const { merged, conflicts: allConflicts } = mergeDocuments(JSON.parse(baseText), ours, theirs, VOLATILE_KEYS.concat(fromStore, ['heatingReading']));
// A clash inside a reading, status or cache (collections.js isMachineWritten) keeps the server's copy without asking:
// nothing you typed is lost, so a backup offer would be noise.
const topKey = (path) => String(path).replace(/^\./, '').split(/[.[]/)[0];
const conflicts = allConflicts.filter((p) => !isMachineWritten(topKey(p)));
if (allConflicts.length > conflicts.length) syncLog('machine-written values changed on both devices, server copy kept for', allConflicts.filter((p) => isMachineWritten(topKey(p))).slice(0, 8).join(', '));
// Read from the record store, so this device's copy stands (mergeDocuments
// would otherwise take the server document's older one).
fromStore.forEach((k) => { if (k in ours) merged[k] = ours[k]; });
// First, with nothing awaited since `ours` was copied: an edit made in between would be lost.
await replaceData(merged, { fromRemote: true });
let backup = null;
if (conflicts.length) {
// Same field changed on both sides: this device's version is offered as a
// file (or not, per this device's setting) before the server's value wins.
backup = await offerBackup(`Two devices changed the same thing (${conflicts.slice(0, 3).join(', ')}) and the other device's version was kept.`, ours);
}
await setKnownRev(remote.rev);
redrawAfterRemote();
settingsAfterRemote();
syncLog(conflicts.length ? 'merged, server value kept for' : 'merged cleanly', conflicts.length ? conflicts.slice(0, 8).join(', ') : `rev ${remote.rev}`);
return { merged: true, conflicts, backup };
}

async function pull({ announce } = {}) {
if (busy || !(await isConfigured())) return;
busy = true;
try {
// A poll with nothing new asks for the revision alone instead of downloading the document. The full pull
// still runs on load (announce) and whenever the revision moved.
if (!announce) {
const probe = await probeRemoteRev().catch((err) => { if (err instanceof UpdateRequiredError) throw err; return null; });
if (probe && probe.rev === (await getKnownRev()) && (await kvGet(BASE_KEY))) {
let token = null;
try { token = await kvGet(SYNC_DIRTY_KEY); } catch (err) { token = null; }
if (token && token !== strandedTokenTried && !pushTimer) { strandedTokenTried = token; schedulePush(); }
return;
}
}
const remote = await pullRemote();
try { sessionStorage.removeItem('sync-update-reload'); } catch (e) { /* only arms the next auto-reload */ }
if (remote.data === null) {
// Server has never been written to — seed it from this device rather
// than wiping this device with an empty document.
await setKnownRev(remote.rev);
await push({ force: true, seed: true });
return;
}
const knownRev = await getKnownRev();
if (remote.rev !== knownRev) {
// A device that has never synced before, but already holds data of its
// own, is about to have all of it replaced by the server's copy. That
// one deserves the same safety net "Pull from Google Drive" gives.
// Later pulls skip it: by then this device's own edits have been pushed
// up, so there's nothing unique left to lose, and a download on every
// remote change would be unbearable.
const firstAdoption = knownRev === 0 && hasLocalContent();
// An older revision than this device has seen: the server's copy was put back from a backup.
if (remote.rev < knownRev) takeCopy("Before taking an older server copy", data);
// The unsent-edit test survives a reload (persisted marker + content
// check), not just this session: a phone that edited offline, or was
// swiped away within the push debounce, must not have that edit replaced.
if (!firstAdoption && (await hasUnsentEdits())) {
// An edit is still on its way up. Replacing the document now would
// silently drop it, so send it first; if the server has moved on the
// push's conflict path merges the two.
if (hasPendingSave()) await flushSave();
clearTimeout(pushTimer);
pushTimer = null;
busy = false;
if ((await push()) !== 'skipped') return;
}
const backup = await adoptRemote(remote, { backupFirst: firstAdoption });
if (!firstAdoption) syncLog('adopted newer server copy', `rev ${remote.rev}`);
setStatus(firstAdoption
? `Loaded from server — previous data on this device: ${backupOutcomePhrase(backup).replace(/^yours /, '')}`
: `Updated from server ${new Date().toLocaleTimeString()}`, 'ok');
} else {
// Same revision as the server: its copy IS the last synced state, so it
// is the right baseline for any later merge. Stored once, not per poll.
if (!hasPendingSave() && !pushTimer && !(await kvGet(BASE_KEY))) { const b = baselineOf(remote.data); await saveBase(b.text, b.sigs); }
// An edit saved on this device but never pushed (the page closed inside
// the push debounce, or the push failed) would otherwise wait for the
// next local edit. Send it now -- once per marker per page, so a push the
// server keeps refusing doesn't repeat on every poll.
let token = null;
try { token = await kvGet(SYNC_DIRTY_KEY); } catch (err) { token = null; }
if (token && token !== strandedTokenTried && !pushTimer) {
strandedTokenTried = token;
schedulePush();
}
if (announce) setStatus('Up to date', 'ok');
}
} catch (err) {
if (err instanceof UpdateRequiredError) {
await handleUpdateRequired();
} else if (err instanceof LockedError) {
setStatus(LOCKED_STATUS_HTML, 'error', { html: true });
} else {
const msg = describeError(err);
if (msg) setStatus(msg, 'error');
}
console.error('Live sync pull failed:', err);
} finally {
busy = false;
}
}

// `seed`: the server has no document, so send even when nothing changed here since the last sync.
async function push({ force, attempt = 0, seed = false } = {}) {
if ((busy && !force) || !(await isConfigured())) return;
const wasBusy = busy;
busy = true;
let token = null;
try {
setStatus('Saving…');
// Read BEFORE serialising: an edit saved after this point writes a new
// token, which the compare-and-clear below leaves in place.
try { token = await kvGet(SYNC_DIRTY_KEY); } catch (err) { token = null; }
// One serialisation, key by key: `sent` is its exact text, and the same map is what the change check compares.
const sentSigs = outgoingSigs(data);
const sent = joinSignatures(sentSigs);
// Which top-level sections this push actually changed, kept in the local
// sync log so a chatty writer (a poll, a scheduled task, another open
// device) can be identified from the keys that keep appearing here.
let skip = false;
try {
const { hasBase, changed, meaningful, sameShape } = await meaningfulChanges(sentSigs);
if (hasBase) {
// A collection read from the record store changes whenever another
// device edits it; that arrives via the store, not as a reason to push.
if (!seed && !meaningful.length && sameShape) {
// Nothing worth sending. A pull's re-render can queue a save that changes
// nothing, and a quote/weather refresh or sync-status stamp changes only
// per-device caches; pushing either bumped the server revision, which
// made every other open device pull and do the same -- a ping-pong.
skip = true;
} else {
syncLog('pushing changes to', changed.slice(0, 12).join(', '));
}
}
} catch (err) { /* diagnostic only */ }
if (skip) {
await clearDirty(token);
setStatus(`Synced ${new Date().toLocaleTimeString()}`, 'ok');
return 'skipped';
}
// Exactly the text the baseline records, so base and server agree.
await pushRemote(undefined, { text: sent });
await saveBase(sent, sentSigs);
await clearDirty(token);
setStatus(`Synced ${new Date().toLocaleTimeString()}`, 'ok');
} catch (err) {
if (err instanceof ConflictError) {
// Someone else saved between our last pull and this push. Merge their
// changes with ours instead of discarding either; the merged document
// is then pushed again (a couple of tries, in case it moves again).
const result = await mergeWithRemote(err.remote);
if (!result.merged) {
// No baseline: the server copy was adopted (with this device's copy
// offered as a backup first), so nothing unsent is left here.
await clearDirty(token);
setStatus(`Another device had newer data — took theirs, ${backupOutcomePhrase(result.backup)}`, 'error');
} else if (result.conflicts.length) {
setStatus(`Merged with another device — one field changed on both sides, theirs kept, ${backupOutcomePhrase(result.backup)}`, 'error');
} else {
setStatus('Merged with changes from another device', 'ok');
}
if (result.merged && attempt < 2) await push({ force: true, attempt: attempt + 1, seed: !!result.seed });
} else if (err instanceof UpdateRequiredError) {
await handleUpdateRequired();
} else if (err instanceof LockedError) {
setStatus(LOCKED_STATUS_HTML, 'error', { html: true });
console.error('Live sync push failed:', err);
} else {
const msg = describeError(err);
if (msg) setStatus(msg, 'error');
console.error('Live sync push failed:', err);
}
} finally {
busy = wasBusy ? busy : false;
}
}

function schedulePush() {
clearTimeout(pushTimer);
// The handle is cleared when it fires, so `pushTimer` means "a push is
// waiting on its debounce" and nothing more; unsent edits after that are
// tracked by the persisted sync-dirty marker.
pushTimer = setTimeout(() => { pushTimer = null; push(); }, PUSH_DEBOUNCE_MS);
}

function startPolling() {
clearInterval(pollTimer);
pollTimer = setInterval(() => {
if (document.visibilityState !== 'visible') return;
pull();
}, POLL_MS);
// drainAgentStaging() is independently gated (its own agentWriteUrl/
// agentSecret config check, its own try/catch) -- its own slower timer,
// not the main sync poll above (see DRAIN_MS's own comment on why).
clearInterval(drainTimer);
drainTimer = setInterval(() => {
if (document.visibilityState !== 'visible') return;
drainAgentStaging();
}, DRAIN_MS);
}

async function initAutoSync() {
if (!(await isConfigured())) return;

setLocalChangeHandler(schedulePush);

document.addEventListener('visibilitychange', () => {
if (document.visibilityState === 'visible') { pull(); drainAgentStaging(); }
});
// A pending debounce would be cancelled by the page tearing down, losing
// the last few seconds of edits — same gap flushSave() closes locally.
window.addEventListener('pagehide', () => {
if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; push(); }
});
// Back online: try again at once, including a push that already failed.
window.addEventListener('online', () => { strandedTokenTried = null; pull(); });
// The web host was locked and now answers (js/diagnostics.js): send whatever was refused meanwhile, which the poll
// would otherwise not try again until the next edit or reload.
window.addEventListener('dash-host-open', () => { strandedTokenTried = null; schedulePush(); });

await pull({ announce: true });
settingsAfterRemote();
drainAgentStaging();
startPolling();
}

// Used by Settings after the URL/secret are entered, so sync starts working
// immediately instead of only after a reload.
async function restartAutoSync() {
clearTimeout(pushTimer);
clearInterval(pollTimer);
clearInterval(drainTimer);
await initAutoSync();
}

export { initAutoSync, restartAutoSync, pull, push, syncLog };
