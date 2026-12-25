// Per-record storage. Every collection starts in SHADOW MODE: copies the five
// core tabs' data (js/sync/collections.js) into server/records.php one row per
// record, alongside the whole-document sync, which stays the source of truth.
// In shadow mode nothing here changes `data` -- it only writes to the store
// and keeps track of what the store holds, so the "Record store check" in
// Settings can show whether the two copies agree.
//
// A collection that agrees can then be SWITCHED OVER from the same panel. The
// switch is one row in the store (meta/flipped), so every device follows it.
// A switched-over collection is read from the store: rows other devices wrote
// are merged into `data` (three-way, against the copy last seen from the
// store), and autosync.js stops letting the whole document overwrite it. The
// whole document still receives it on the pushes it makes anyway, so
// switching back needs no data recovery.
//
// Inactive until records.php answers its ping, so shipping this changes
// nothing for a server that doesn't have the file yet.
import { bindStoreRestore } from './storerestore.js';
import { data, setLocalChangeHandler, mergeChatLog, queueSave, flushSave, catchUpWithDisk } from '../state.js';
import { kvGet, kvSet } from '../db.js';
import { isConfigured, getConfig, SYNC_FORMAT } from './selfhost.js';
import { COLLECTIONS, cleanIds, rowsOf, rowIndex, rowId, hashValue, rowLabel, NOT_YET, keyPlace, unregisteredKeys } from './collections.js';
import { mergeValue } from './merge.js';
import { whenQuiet } from '../drafts.js';
import { takeCopy } from '../localcopies.js';

const PUSH_DEBOUNCE_MS = 5000;
const POLL_MS = 120000;
const BATCH = 200;
const BIG_BATCH = 30;
const STATE_KEY = 'recsync-state';
const SEP = '\u0001';
// v962: a collection in shadow mode switches over by itself once this device and the store have agreed row for
// row on AUTO_RUNS runs in a row spanning at least AUTO_AFTER_MS. One switched back by hand is "held" (kept in the
// meta/flipped row, so every device respects it) and is never switched over automatically again.
const AUTO_RUNS = 3;
const AUTO_AFTER_MS = 30 * 60 * 1000;

let active = false;
let checkedServer = false;
let serverInfo = null; // {ok, version, user} once pinged
let lastError = '';
let running = null;
let pushTimer = null;

// ---- Deletion safety net (Dec 2026) ----------------------------------------
// Every record another device's deletion removes from THIS device is first
// copied into a local "recently deleted" list (IndexedDB via kvSet), so it can
// be put back with one click from Settings -> Record store. A run that
// removes more than a few records of one list, or that this device held back
// from sending, is written to a small local log; js/features/healthalerts.js
// turns recent entries into a ticker alert. Values never leave the device.
const TRASH_KEY = 'recsync-trash';
const TRASH_MAX = 3000;
const TRASH_DAYS = 60;
const DEL_LOG_LS = 'recsync-deletion-log';
const LAST_OK_LS = 'recsync-last-ok';
let pendingTrash = [];
let restoreNote = '';
let trashCache = null;

async function loadTrash(fresh = false) {
if (trashCache && !fresh) return trashCache;
const t = await kvGet(TRASH_KEY);
trashCache = Array.isArray(t) ? t : [];
return trashCache;
}
async function addToTrash(items) {
const t = await loadTrash(true); // re-read: another tab may have written it
const cutoff = Date.now() - TRASH_DAYS * 864e5;
const at = new Date().toISOString();
const next = [...t.filter((x) => new Date(x.at).getTime() > cutoff), ...items.map((x) => ({ ...x, at }))].slice(-TRASH_MAX);
trashCache = next;
await kvSet(TRASH_KEY, next);
}
function deletionLog() {
try { const l = JSON.parse(localStorage.getItem(DEL_LOG_LS) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
}
function logDeletion(entry) {
const log = deletionLog();
const now = Date.now();
// The same held-back batch is retried every run: log it once per 6 hours.
if (log.some((e) => e.dir === entry.dir && e.coll === entry.coll && e.count === entry.count && now - new Date(e.at).getTime() < 6 * 3600e3)) return;
log.push({ ...entry, at: new Date(now).toISOString(), seen: false });
try { localStorage.setItem(DEL_LOG_LS, JSON.stringify(log.slice(-50))); } catch { /* storage full */ }
window.dispatchEvent(new CustomEvent('health-alerts-refresh'));
}
function dismissDeletionLog() {
const log = deletionLog().map((e) => ({ ...e, seen: true }));
try { localStorage.setItem(DEL_LOG_LS, JSON.stringify(log)); } catch { /* storage full */ }
window.dispatchEvent(new CustomEvent('health-alerts-refresh'));
}
// A held-back delete that a later run no longer wants to send is over (the
// rows came back or were loaded): its alert clears by itself.
function resolveHeldLog(stillHeld) {
const log = deletionLog();
let touched = false;
log.forEach((e) => { if (e.dir === 'held' && !e.seen && !stillHeld.includes(e.coll)) { e.seen = true; e.resolved = true; touched = true; } });
if (!touched) return;
try { localStorage.setItem(DEL_LOG_LS, JSON.stringify(log)); } catch { /* storage full */ }
window.dispatchEvent(new CustomEvent('health-alerts-refresh'));
}
function collLabel(coll) { const e = COLLECTIONS.find((x) => x.key === coll); return e ? e.label : coll; }

async function recordsUrl() {
const { url } = await getConfig();
if (!/\/sync\.php(\?.*)?$/.test(url || '')) return '';
return url.replace(/\/sync\.php(\?.*)?$/, '/records.php');
}

async function request(method, query, body) {
const url = await recordsUrl();
const { secret } = await getConfig();
const res = await fetch(`${url}${query ? `${query}&` : '?'}format=${SYNC_FORMAT}`, {
method,
headers: { 'Content-Type': 'application/json', 'X-Sync-Secret': secret },
body: body === undefined ? undefined : JSON.stringify(body),
// A stalled request would hold the lock every open tab waits for.
signal: AbortSignal.timeout(60000),
});
if (!res.ok) {
let detail = `HTTP ${res.status}`;
try { detail = (await res.json()).error || detail; } catch (e) { /* not JSON */ }
const err = new Error(`Record store: ${detail}`);
err.status = res.status;
throw err;
}
return res.json();
}

// State: {cursor, user, rows: {"coll\u0001id": [rev, hashOfServerCopy|null, deleted]}}
async function getState() {
const s = await kvGet(STATE_KEY);
const state = s && typeof s === 'object' && s.rows ? s : { cursor: 0, user: '', rows: {} };
if (!state.base) state.base = {};
return state;
}

// Which collections are read from the store. Mirrored in localStorage so
// autosync can ask synchronously on boot, before anything has been fetched.
const FLIP_LS = 'recsync-flipped';
const tracked = () => new Set(COLLECTIONS.map((e) => e.key));
function readFlipped() {
try { return new Set((JSON.parse(localStorage.getItem(FLIP_LS) || '[]') || []).filter((k) => tracked().has(k))); } catch (e) { return new Set(); }
}
let flipped = readFlipped();
function setFlippedLocal(keys) {
flipped = new Set([...keys].filter((k) => tracked().has(k)));
try { localStorage.setItem(FLIP_LS, JSON.stringify([...flipped])); } catch (e) { /* the store row still holds it */ }
}
function flippedKeys() { return [...flipped]; }
// The list above also goes into the sync state. If this browser lost its copy
// in localStorage, the device would fall back to shadow mode: noting newer
// rows without taking them in, then sending its older ones over them.
// It is also what another open tab last decided, which this tab's memory isn't.
function recoverFlipped(state) {
let local = null; // null: lost
try { if (localStorage.getItem(FLIP_LS) !== null) local = readFlipped(); } catch (e) { local = flipped.size ? flipped : null; }
const kept = Array.isArray(state.flippedKeys) ? new Set(state.flippedKeys) : null;
if (kept) setFlippedLocal(kept); else if (local) flipped = local;
// Lost, or the two disagree (a tab on an older build changed one of them): read the store again from the
// start, where the switch-over row arrives first and settles it.
const agree = kept && local ? kept.size === local.size && [...kept].every((k) => local.has(k)) : !!local;
if (!agree && state.rows[`meta${SEP}flipped`]) state.cursor = 0;
}

// What a run changed in `data` must be on disk BEFORE the note of how far it
// has read. The other way round, a page that died in between came back with
// older records beside a newer reading position, and sent them as its edits
// (or their absence as deletions).
// Always asked, not only when this run changed something: an earlier run may
// have changed `data` and then failed. With nothing new it writes nothing.
async function saveDataThenState(state) {
if ((await flushSave()) === false) {
throw new Error('could not save on this device (storage may be full), so this sync will be repeated');
}
state.flippedKeys = flippedKeys();
await kvSet(STATE_KEY, state);
}

// One tab or window at a time: they share the sync state.
const LOCK = 'dashboard-recsync';
function withTabLock(fn, opts = {}) {
return navigator.locks ? navigator.locks.request(LOCK, opts, fn) : fn(true);
}

async function crypt() {
return import('../synccrypto.js');
}

async function sealRow(value) {
const c = await crypt();
return (await c.isEncrypted()) ? c.encryptDocument(value) : value;
}

async function openRow(payload) {
const c = await crypt();
return c.isEnvelope(payload) ? c.decryptDocument(payload) : payload;
}

// Row hashes, remembered against each row's JSON text. Hashing a row (canonical form + hash) dominated every run,
// and runs happen on every edit, poll and refocus, mostly with nothing (or one row) changed: one JSON.stringify
// of the row decides whether it must be hashed again. The text is always taken from the live row, so the memo
// cannot go stale; a different key order or any edit is just a miss. Rebuilt each run, so deleted rows drop out.
let rowHashMemo = new Map(); // stateKey -> {sig, hash}

// Every local row of every collection: Map(stateKey -> {entry, id, value, hash}).
function localRows() {
const out = new Map();
const nextMemo = new Map();
COLLECTIONS.forEach((entry) => {
rowsOf(entry, data[entry.key]).forEach((value, id) => {
const key = `${entry.key}${SEP}${id}`;
let sig;
try { sig = JSON.stringify(value); } catch (e) { sig = undefined; }
const memo = sig !== undefined ? rowHashMemo.get(key) : undefined;
const hash = memo && memo.sig === sig ? memo.hash : hashValue(value);
if (sig !== undefined) nextMemo.set(key, { sig, hash });
out.set(key, { entry, id, value, hash });
});
});
rowHashMemo = nextMemo;
return out;
}

async function remember(state, coll, id, rev, deleted, payload) {
let hash = null;
if (!deleted && payload !== undefined) hash = hashValue(payload === null ? null : await openRow(payload)); // an empty value (null) matches an empty value here
state.rows[`${coll}${SEP}${id}`] = [rev, hash, !!deleted];
}

const hashOf = (v) => (v === undefined ? null : hashValue(v));

function sortDir(arr, field) {
if (arr.length < 2) return 1;
let asc = true, desc = true;
for (let i = 1; i < arr.length; i++) {
const c = String((arr[i - 1] || {})[field] || '').localeCompare(String((arr[i] || {})[field] || ''));
if (c > 0) asc = false;
if (c < 0) desc = false;
}
return asc ? 1 : desc ? -1 : 0;
}

// Writes one row into the live document (value undefined removes it).
function putRow(entry, id, value) {
const k = entry.key;
if (entry.kind === 'singleton') { if (value !== undefined) data[k] = value; return; }
if (entry.kind === 'prefs') {
if (!data.prefs || typeof data.prefs !== 'object') data.prefs = {};
const name = Object.keys(data.prefs).find((n) => rowId(n) === id) || id;
if (value === undefined) delete data.prefs[name]; else data.prefs[name] = value;
return;
}
if (!Array.isArray(data[k])) data[k] = [];
const arr = data[k];
const idx = rowIndex(entry, arr).get(id);
const dir = entry.kind === 'dated' ? sortDir(arr, entry.dateField) : 0;
if (value === undefined) { if (idx !== undefined) arr.splice(idx, 1); return; }
if (idx !== undefined) arr[idx] = value; else arr.push(value);
if (dir) arr.sort((a, b) => dir * String(a[entry.dateField] || '').localeCompare(String(b[entry.dateField] || '')));
}

// When a collection is switched over, the copy this device holds is the
// agreed starting point for later three-way merges.
function seedBase(state, key) {
const entry = COLLECTIONS.find((e) => e.key === key);
if (!entry) return;
rowsOf(entry, data[key]).forEach((value, id) => {
const k = `${key}${SEP}${id}`;
const known = state.rows[k];
if (known && !known[2] && known[1] === hashValue(value)) state.base[k] = value;
});
}

function dropBase(state, key) {
Object.keys(state.base).forEach((k) => { if (k.startsWith(`${key}${SEP}`)) delete state.base[k]; });
}

function adoptFlipSet(state, keys) {
const next = new Set(keys.filter((k) => tracked().has(k)));
[...next].filter((k) => !flipped.has(k)).forEach((k) => seedBase(state, k));
[...flipped].filter((k) => !next.has(k)).forEach((k) => dropBase(state, k));
setFlippedLocal(next);
}

// Takes one row received from the store. A collection still in shadow mode
// just notes the store's revision. A switched-over one also brings the row
// into `data`: straight in if this device hasn't touched it since the last
// sync, otherwise merged with what this device changed. Returns whether
// `data` changed.
async function absorb(state, ch) {
const entry = COLLECTIONS.find((e) => e.key === ch.coll);
// The store has never heard of this row (revision 0, nothing in it), though
// this device may have synced it before: the store was replaced. That is not "another
// device blanked it": keep ours and let the next run send it as new.
if (!ch.rev) {
delete state.rows[`${ch.coll}${SEP}${ch.id}`];
delete state.base[`${ch.coll}${SEP}${ch.id}`];
state.cursor = 0; // its numbering started again too, so read it from the start
return false;
}
// Reclaiming after a held-back bulk delete: a row the store still has but
// this device lost comes back, whatever this device thinks it deleted.
if (entry && state.reclaim && state.reclaim.includes(ch.coll) && !ch.deleted) {
const theirsR = cleanIds(await openRow(ch.data));
if (theirsR !== undefined && rowsOf(entry, data[ch.coll]).get(ch.id) === undefined) {
putRow(entry, ch.id, theirsR);
await remember(state, ch.coll, ch.id, ch.rev, ch.deleted, ch.data);
state.base[`${ch.coll}${SEP}${ch.id}`] = theirsR;
reclaimed.set(ch.coll, (reclaimed.get(ch.coll) || 0) + 1);
return true;
}
}
if (!entry || !flipped.has(ch.coll)) {
await remember(state, ch.coll, ch.id, ch.rev, ch.deleted, ch.data);
return false;
}
const key = `${ch.coll}${SEP}${ch.id}`;
const known = state.rows[key];
const theirs = ch.deleted ? undefined : cleanIds(await openRow(ch.data));
// Its id was not safe to put in a page and has been changed, and the changed record is here already: the old row is
// only noted, and the next push removes it.
if (theirs && entry.kind === 'records' && theirs.id && !ch.id.includes('~') && rowId(theirs.id) !== ch.id && rowsOf(entry, data[ch.coll]).has(rowId(theirs.id))) {
await remember(state, ch.coll, ch.id, ch.rev, ch.deleted, ch.data);
return false;
}
const ours = rowsOf(entry, data[ch.coll]).get(ch.id);
const dirty = ours === undefined ? !!(known && !known[2]) : (!known || known[1] !== hashValue(ours));
// The very revision this device last sent or read, coming round again (a pull hears this device's own writes too): not
// another device's edit. Whatever has changed here since is newer, so it is measured against that copy and kept.
const seen = known && known[0] === ch.rev && !!known[2] === !!ch.deleted && (ch.deleted || (known[1] !== null && known[1] === hashOf(theirs)));
const base = seen ? theirs : state.base[key];
let result;
if (!dirty) result = theirs;
else if (ours === undefined) result = (base !== undefined && theirs !== undefined && hashOf(theirs) === hashOf(base)) ? undefined : theirs;
else if (theirs === undefined) result = (base !== undefined && hashOf(ours) === hashOf(base)) ? undefined : ours;
else {
const conflicts = [];
result = mergeValue(base, ours, theirs, key, conflicts);
if (conflicts.length && ch.coll === 'connections') result = keepBothSides(result, ours, key, conflicts);
if (conflicts.length) console.warn(`Record store: ${key} changed on two devices, store value kept for`, conflicts);
}
const changed = hashOf(result) !== hashOf(ours);
// About to remove this device's copy because another device deleted it: keep it in the local trash first.
if (changed && result === undefined && ours !== undefined) pendingTrash.push({ coll: ch.coll, id: ch.id, label: rowLabel(entry, ch.id, ours), value: JSON.parse(JSON.stringify(ours)) });
if (changed) putRow(entry, ch.id, result);
await remember(state, ch.coll, ch.id, ch.rev, ch.deleted, ch.data);
if (theirs === undefined) delete state.base[key]; else state.base[key] = theirs;
return changed;
}

// A connection edited on two devices: where both changed the same list (tags,
// photos, dedup keys) keep both sides' entries, and where both added to one
// chat thread keep both transcripts' lines, as the older connection sync did
// (mergeConnectionInto). A plain field both changed still takes the store's
// value, like every other collection. Works on a copy: `result` can share
// objects with the store's copy, which is kept as the merge base.
function keepBothSides(result, ours, key, conflicts) {
const out = JSON.parse(JSON.stringify(result));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
conflicts.forEach((path) => {
const rest = path.slice(key.length);
const chat = rest.match(/^\.identities\[([^\]]+)\]\.chatLog$/);
if (chat) {
const mine = (ours.identities || []).find((r) => String(r.id) === chat[1]);
const row = (out.identities || []).find((r) => String(r.id) === chat[1]);
if (mine && row && mine.chatLog) mergeChatLog(row, mine.chatLog);
return;
}
const field = rest.match(/^\.([A-Za-z0-9_]+)$/);
if (!field) return;
const mine = ours[field[1]], kept = out[field[1]];
if (!Array.isArray(mine) || !Array.isArray(kept)) return;
mine.forEach((x) => { if (!kept.some((y) => same(x, y))) kept.push(x); });
});
return out;
}

async function rerender() {
try { const { renderAll } = await import('../render-all.js'); whenQuiet('store', () => renderAll()); } catch (err) { console.warn('Record store: re-render failed', err); }
}

// Brings the local picture of the store up to date (one page at a time), and
// applies what arrived to every switched-over collection. Returns whether
// `data` changed.
let reclaimed = new Map();
let reclaimNote = '';
async function readSince(since) {
const incoming = [];
let cursor = since, mark = 0;
for (let guard = 0; guard < 200; guard++) {
const page = await request('GET', `?since=${cursor}`);
incoming.push(...page.changes);
cursor = page.seq;
if (page.changes.length) mark = page.seq; // where the last row itself sits; the cursor can move on past it
if (!page.more) return { incoming, cursor, mark, complete: true };
}
return { incoming, cursor, mark, complete: false };
}

// Is this still the store this device last read? Asked once per page load and then hourly, for one row: the last one
// read, or a newer one. A store rebuilt or put back from a snapshot has nothing there, or a different row,
// and asking only "what is new since then" would answer "nothing" for ever. Reading it from the start settles it.
const PROBE_MS = 60 * 60 * 1000;
let probedAt = 0;
async function checkSameStore(state) {
if (!state.cursor || Date.now() - probedAt < PROBE_MS) return;
const at = state.mark || state.cursor;
const page = await request('GET', `?since=${at - 1}&limit=1`);
const ch = page.changes[0];
const known = ch && state.rows[`${ch.coll}${SEP}${ch.id}`];
const same = ch && (page.seq > at || (known && known[0] === ch.rev));
if (!same) {
console.warn('Record store: the server no longer holds what this device last read, so it is read again from the start.');
await takeCopy('Before reading a replaced record store', data);
state.cursor = 0;
} else if (flipped.size) {
// The same store, but is the row saying which lists are read from it still there? If not, restoreFlipRow writes it.
const flag = await request('GET', '?action=history&coll=meta&id=flipped');
if (flag && flag.current === null) delete state.rows[`meta${SEP}flipped`];
}
probedAt = Date.now();
}

// A device that has never synced, meeting a store that holds records but has lost the row saying which lists are read
// from it. Its own lists are blank or defaults, and without that row it would send them over the real ones. It
// sends nothing, and only looks for the row, until a device that knows the list writes it back (restoreFlipRow).
const WAITING = 'This device is new and the record store is missing its list of what to read from it, so nothing is sent or read yet. Open the dashboard on a device you have used before and it will be put right.';
async function newDeviceMustWait(state) {
const fresh = !state.cursor && !Object.keys(state.rows).length && !flipped.size;
if (!fresh && !state.waiting) return false;
const { incoming, cursor } = await readSince(state.waiting || 0);
const listed = incoming.some((ch) => ch.coll === 'meta' && ch.id === 'flipped');
const holds = state.waiting || incoming.some((ch) => !ch.deleted);
state.cursor = 0; state.rows = {}; state.base = {};
if (listed || !holds) { delete state.waiting; return false; }
state.waiting = cursor;
return true;
}

// The way out when there is no other device: take everything the store holds as what to read from it.
async function readAllFromStore() {
await running;
await withTabLock(async () => {
const state = await getState();
if (!state.waiting) return;
const { incoming } = await readSince(0);
const keys = [...tracked()].filter((k) => incoming.some((ch) => ch.coll === k && !ch.deleted));
await takeCopy('Before reading everything from the record store', data);
state.cursor = 0; state.rows = {}; state.base = {};
if (!incoming.some((ch) => ch.coll === 'meta' && ch.id === 'flipped') && !(await writeFlipRow(state, new Set(keys), []))) throw new Error('another device has just put it right, press the check again');
delete state.waiting;
state.rows = {};
await kvSet(STATE_KEY, state);
});
}

// The store has no row saying which lists are read from it, but this device knows: write it back before sending
// anything else, so a newly paired device finds it.
async function restoreFlipRow(state) {
if (!flipped.size || state.rows[`meta${SEP}flipped`]) return;
if (await writeFlipRow(state, flipped, state.held || [])) console.warn('Record store: put back the list of what is read from the store.');
}

async function pull(state) {
reclaimed = new Map();
let from = state.cursor;
let { incoming, cursor, mark, complete } = await readSince(from);
// A row arriving with a lower revision than the one seen before: this is not the store it was.
if (from && incoming.some((ch) => ch.rev < ((state.rows[`${ch.coll}${SEP}${ch.id}`] || [0])[0]))) {
await takeCopy('Before reading a replaced record store', data);
from = 0;
({ incoming, cursor, mark, complete } = await readSince(0));
}
// Read from the very start, the list is everything the store holds. A row noted here that isn't on it is not in the
// store, whatever this device remembers sending: forget the note, so the next push sends the record as new.
if (!from && complete) {
const there = new Set(incoming.map((ch) => `${ch.coll}${SEP}${ch.id}`));
Object.keys(state.rows).forEach((key) => { if (!there.has(key)) { delete state.rows[key]; delete state.base[key]; } });
}
// The switch-over setting first, so rows in the same batch are treated by
// the rules that now apply to them.
const isFlag = (ch) => ch.coll === 'meta' && ch.id === 'flipped';
const flag = incoming.filter(isFlag).pop();
if (flag) {
await remember(state, flag.coll, flag.id, flag.rev, flag.deleted, flag.data);
const v = flag.deleted ? {} : ((await openRow(flag.data)) || {});
state.held = Array.isArray(v.held) ? v.held : [];
adoptFlipSet(state, v.keys || []);
}
let changed = false;
pendingTrash = [];
// A lot at once from other devices: keep a copy of how things were here.
if (state.cursor && incoming.filter((ch) => flipped.has(ch.coll)).length >= BIG_BATCH) await takeCopy('Before a large batch of changes from other devices', data);
for (const ch of incoming) {
if (isFlag(ch)) continue;
if (await absorb(state, ch)) changed = true;
}
if (pendingTrash.length) {
const removed = pendingTrash;
pendingTrash = [];
await addToTrash(removed);
const byColl = new Map();
removed.forEach((x) => byColl.set(x.coll, (byColl.get(x.coll) || 0) + 1));
byColl.forEach((n, coll) => {
const entry = COLLECTIONS.find((e) => e.key === coll);
const left = entry ? rowsOf(entry, data[coll]).size : 0;
if (n > MAX_DELETES_PER_RUN && n > (left + n) * 0.1) {
logDeletion({ dir: 'in', coll, count: n, of: left + n });
console.warn(`Record store: another device deleted ${n} of ${left + n} ${collLabel(coll)} rows; copies kept in Recently deleted.`);
}
});
}
state.cursor = cursor;
if (mark || !from) state.mark = mark;
if (state.reclaim) {
if (reclaimed.size) console.warn('Record store: brought back rows this device had lost:', Object.fromEntries(reclaimed));
reclaimNote = reclaimed.size ? `Brought back from the store: ${[...reclaimed].map(([c, n]) => `${n} ${collLabel(c)}`).join(', ')}.` : '';
delete state.reclaim;
}
if (changed) await rerender();
return changed;
}

// Sends every row whose content differs from the store's copy, and a
// tombstone for every row the store has that this document no longer does.
async function push(state) {
const local = localRows();
const writes = [];
for (const [key, row] of local) {
const known = state.rows[key];
if (known && !known[2] && known[1] === row.hash) continue;
const value = JSON.parse(JSON.stringify(row.value)); // as it is now: the live one can be edited while this is on its way
writes.push({ key, hash: row.hash, value, w: { coll: row.entry.key, id: row.id, rev: known ? known[0] : 0, data: await sealRow(value) } });
}
const trackedKeys = tracked();
const deletes = [];
const emptyHere = new Set();
// A collection that is empty here while the store holds several rows has
// most likely not been loaded yet, not been emptied on purpose.
const liveKnown = new Map(), liveLocal = new Map();
Object.keys(state.rows).forEach((key) => { if (!state.rows[key][2]) { const c = key.split(SEP)[0]; liveKnown.set(c, (liveKnown.get(c) || 0) + 1); } });
local.forEach((row) => liveLocal.set(row.entry.key, (liveLocal.get(row.entry.key) || 0) + 1));
Object.keys(state.rows).forEach((key) => {
const [coll, id] = key.split(SEP);
const known = state.rows[key];
if (!trackedKeys.has(coll) || known[2] || local.has(key)) return;
if (!liveLocal.get(coll) && (liveKnown.get(coll) || 0) >= 5) { emptyHere.add(coll); return; }
deletes.push({ key, hash: null, w: { coll, id, rev: known[0], deleted: true } });
});
// 9 Dec 2026: a device with a part-empty copy deleted most records from the store, and every other device then
// deleted its own copy. A run that would delete more than a few rows of one collection, or more than a tenth of
// it, now holds those deletions back and says so, instead of sending them.
const delBy = new Map();
deletes.forEach((d) => delBy.set(d.w.coll, (delBy.get(d.w.coll) || 0) + 1));
const heldDeletes = [];
deletes.forEach((d) => {
const n = delBy.get(d.w.coll), live = liveKnown.get(d.w.coll) || 0;
if (n > MAX_DELETES_PER_RUN && n > live * 0.1) { heldDeletes.push(d.w.coll); return; }
writes.push(d);
});
let held = '';
if (heldDeletes.length) {
const summary = [...new Set(heldDeletes)].map((c) => `${c} (${delBy.get(c)})`).join(', ');
held = `Held back deletions this device was about to send, as too many at once: ${summary}. Nothing was deleted from the store.`;
[...new Set(heldDeletes)].forEach((c) => logDeletion({ dir: 'held', coll: c, count: delBy.get(c), of: liveKnown.get(c) || 0 }));
console.warn(`Record store: ${held}`);
}
let sent = 0, conflicts = 0, changed = false;
for (let i = 0; i < writes.length; i += BATCH) {
const chunk = writes.slice(i, i + BATCH);
const res = await request('POST', '', { writes: chunk.map((x) => x.w) });
for (let j = 0; j < res.results.length; j++) {
const r = res.results[j], x = chunk[j];
if (r.ok) {
  state.rows[x.key] = [r.rev, x.hash, !!x.w.deleted];
  // What was sent is now what both sides share: the next merge starts from it, or a later edit here loses to its own echo.
  if (x.w.deleted) delete state.base[x.key]; else if (flipped.has(x.w.coll)) state.base[x.key] = x.value;
  sent++;
}
else if (r.refused) {
// The server (records.php v2) refused a bulk delete: same as holding it
// back here -- say so and fetch the rows back.
if (!heldDeletes.includes(x.w.coll)) { heldDeletes.push(x.w.coll); logDeletion({ dir: 'held', coll: x.w.coll, count: delBy.get(x.w.coll) || 1, of: liveKnown.get(x.w.coll) || 0 }); }
if (!held) held = `Held back by the server, which refused deletions this device tried to send: ${r.error || x.w.coll}. Nothing was deleted from the store.`;
}
else if (r.conflict) {
// Another device wrote this row first. A collection in shadow mode
// just learns the store's revision (the whole document is still its
// source of truth); a switched-over one merges the store's copy with
// this device's. Either way the next run sends this device's copy if
// it still differs.
if (await absorb(state, { coll: x.w.coll, id: x.w.id, rev: r.conflict.rev, deleted: r.conflict.deleted, data: r.conflict.data })) changed = true;
conflicts++;
}
}
}
// Lists that are empty here while the store has rows are fetched back too (reclaim in runOnce).
return { sent, conflicts, changed, held, heldColls: [...new Set([...heldDeletes, ...emptyHere])] };
}

// Writes the switch-over row (which collections are read from the store, and which were switched back by hand).
// Returns false when another device wrote it first; its copy is then remembered and arrives on the next pull.
async function writeFlipRow(state, keys, held) {
const metaKey = `meta${SEP}flipped`;
const known = state.rows[metaKey];
const value = { keys: [...keys], held: [...held] };
const res = await request('POST', '', { writes: [{ coll: 'meta', id: 'flipped', rev: known ? known[0] : 0, data: await sealRow(value) }] });
const r = res.results[0];
if (!r.ok) {
if (r.conflict) await remember(state, 'meta', 'flipped', r.conflict.rev, r.conflict.deleted, r.conflict.data);
return false;
}
state.rows[metaKey] = [r.rev, hashValue(value), false];
state.held = [...held];
return true;
}

// Does this collection agree with the store row for row (and has something in it)?
function agrees(state, key, local) {
let n = 0;
for (const [k, row] of local) {
if (row.entry.key !== key) continue;
n++;
const known = state.rows[k];
if (!known || known[2] || known[1] !== row.hash) return false;
}
if (!n) return false;
const prefix = `${key}${SEP}`;
return !Object.keys(state.rows).some((k) => k.startsWith(prefix) && !state.rows[k][2] && !local.has(k));
}

// v962: switches over every shadow collection that has agreed with the store for long enough (see AUTO_RUNS).
async function autoSwitch(state) {
if (!state.clean) state.clean = {};
const held = new Set(state.held || []);
const local = localRows();
const now = Date.now();
const ready = [];
COLLECTIONS.forEach((e) => {
const k = e.key;
if (flipped.has(k) || held.has(k) || !agrees(state, k, local)) { delete state.clean[k]; return; }
const c = state.clean[k] || (state.clean[k] = { since: now, runs: 0 });
c.runs++;
if (c.runs >= AUTO_RUNS && now - c.since >= AUTO_AFTER_MS) ready.push(k);
});
if (!ready.length) return;
const next = new Set([...flipped, ...ready]);
if (!(await writeFlipRow(state, next, held))) return;
ready.forEach((k) => { seedBase(state, k); delete state.clean[k]; });
setFlippedLocal(next);
state.autoSwitched = [...(state.autoSwitched || []), ...ready.map((key) => ({ key, at: new Date(now).toISOString() }))].slice(-200);
console.info('Record store: switched over automatically after matching the store:', ready);
}

// Paused 9-10 Dec 2026 after most records vanished across devices (lifted once restored): while true no device pulls or pushes
// record-store rows, so tombstones already on the server can't delete a surviving device's local copy, and no
// device can send more. Each device keeps what it has. Lift only once the data has been recovered.
const RECORD_SYNC_PAUSED = false;
// More deletions than this from one collection in one run are held back (see push).
const MAX_DELETES_PER_RUN = 5;
async function ping() {
checkedServer = true;
if (RECORD_SYNC_PAUSED) { active = false; lastError = 'Record store sync is paused while lost data is recovered.'; console.warn(lastError); return false; }
if (!(await isConfigured()) || !(await recordsUrl())) { active = false; return false; }
try {
serverInfo = await request('GET', '?ping');
active = !!serverInfo.ok;
} catch (err) {
active = false;
lastError = err.status === 404 ? '' : (err.message || String(err));
}
return active;
}

// One pull + push. Runs are serialised; a run asked for while one is in
// flight waits for it rather than overlapping.
async function runOnce() {
if (!active) return null;
if (running) return running;
running = withTabLock(async (lock) => {
// Another tab is syncing: what it saves is picked up by catchUpWithDisk on the next run.
try {
if (!lock) { schedule(); return null; }
await catchUpWithDisk();
const state = await getState();
recoverFlipped(state);
if (serverInfo && state.user && state.user !== serverInfo.user) {
// A different user's credential on this device: start the picture
// afresh rather than mix two users' revisions.
state.cursor = 0; state.rows = {}; state.base = {};
}
state.user = serverInfo ? serverInfo.user : '';
if (await newDeviceMustWait(state)) {
await kvSet(STATE_KEY, state);
lastError = WAITING;
return { sent: 0, conflicts: 0, changed: false, waiting: true };
}
await checkSameStore(state);
await pull(state);
await restoreFlipRow(state);
// Encryption switched on (or off) since the store was filled: rows sent
// before are still in the old form, so send every row again.
const enc = await (await crypt()).isEncrypted();
if (state.enc !== undefined && state.enc !== enc) Object.values(state.rows).forEach((row) => { row[1] = null; });
state.enc = enc;
const result = await push(state);
if (!result.conflicts) await autoSwitch(state);
await saveDataThenState(state);
lastError = result.held || '';
if (!state.reclaim) resolveHeldLog(result.heldColls || []);
// A held-back bulk delete almost always means this device lost rows, not
// that you removed them: re-read the store from the start and put back
// what it still holds (at most once every 6 hours per list).
if (result.heldColls && result.heldColls.length) {
state.reclaimAt = state.reclaimAt || {};
const due = result.heldColls.filter((c) => !state.reclaimAt[c] || Date.now() - state.reclaimAt[c] > 6 * 36e5);
if (due.length) {
due.forEach((c) => { state.reclaimAt[c] = Date.now(); });
state.reclaim = due;
state.cursor = 0;
await kvSet(STATE_KEY, state);
schedule();
}
}
try { localStorage.setItem(LAST_OK_LS, new Date().toISOString()); } catch { /* storage full */ }
if (result.changed) await rerender();
if (result.conflicts) schedule();
return result;
} catch (err) {
lastError = err.message || String(err);
console.warn('Record store shadow sync failed:', err);
return null;
} finally {
running = null;
}
}, { ifAvailable: true });
const job = running;
// The lock itself can be refused (a page being closed): then the code above never ran to clear `running`.
job.catch((err) => { lastError = err.message || String(err); if (running === job) running = null; });
return job;
}

function schedule() {
if (!active) return;
clearTimeout(pushTimer);
pushTimer = setTimeout(runOnce, PUSH_DEBOUNCE_MS);
}

// Switches one collection over to (or back from) the store. Only allowed when
// this device's copy and the store agree row for row, so nothing is lost by
// changing which side is read. The setting is a row in the store, so the
// other devices pick it up on their next pull.
async function setCollectionFlipped(key, on) {
if (!active) throw new Error('the record store is not reachable');
const entry = COLLECTIONS.find((e) => e.key === key);
if (!entry) throw new Error('unknown collection');
await running;
const job = withTabLock(async () => {
await catchUpWithDisk();
const state = await getState();
recoverFlipped(state);
if (await newDeviceMustWait(state)) throw new Error(WAITING);
await checkSameStore(state);
await pull(state);
await restoreFlipRow(state);
if (on) {
const stale = [...rowsOf(entry, data[key])].filter(([id, value]) => { const known = state.rows[`${key}${SEP}${id}`]; return !known || known[2] || known[1] !== hashValue(value); });
if (stale.length) throw new Error(`${entry.label}: ${stale.length} row${stale.length === 1 ? '' : 's'} differ from the store, run the check and let it settle first`);
}
const next = new Set(flipped);
const held = new Set(state.held || []);
if (on) { next.add(key); held.delete(key); } else { next.delete(key); held.add(key); }
if (!(await writeFlipRow(state, next, held))) {
await saveDataThenState(state);
throw new Error('another device changed this setting at the same moment, try again');
}
if (on) seedBase(state, key); else dropBase(state, key);
setFlippedLocal(next);
await saveDataThenState(state);
});
running = job;
try { await job; } finally { if (running === job) running = null; }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function listHtml(items) {
const shown = items.slice(0, 8).map(esc).join(', ');
return items.length > 8 ? `${shown} and ${items.length - 8} more` : shown;
}

function reportHtml(r) {
// Problems first, each with its records named; then one aligned table of everything, state as a pill and the
// action in its own right-hand column; matching lists folded away.
const items = r.collections.map((c) => {
const bad = c.differ.length + c.missing.length + c.extra.length;
const isOn = r.flipped.includes(c.entry.key);
const isHeld = (r.held || []).includes(c.entry.key);
const auto = (r.autoSwitched || []).filter((a) => a.key === c.entry.key).pop();
const tab = `<span class="inline-goto-link" data-goto-tab="${c.entry.tab}">${esc(c.entry.label)}</span>`;
const state = isOn
? `<span class="rs-pill on" title="${auto ? `Switched over automatically ${esc(auto.at.slice(0, 10))}` : 'Read from the store'}">Store</span>`
: isHeld ? '<span class="rs-pill held" title="Switched back by hand: kept on the whole document">Whole doc (by hand)</span>'
: '<span class="rs-pill shadow" title="Copied into the store alongside the whole document; switches over by itself once it has matched for half an hour">Shadow</span>';
const action = isOn
? `<button class="sync-btn sm inline" type="button" data-flip-off="${c.entry.key}">Switch back</button>`
: (!bad && c.local ? `<button class="sync-btn sm inline" type="button" data-flip-on="${c.entry.key}">Read from the store</button>` : '');
const count = c.entry.kind === 'singleton' ? (c.local ? '1 row' : '–') : String(c.local || 0);
return { c, bad, tab, state, action, count };
});
const problems = items.filter((x) => x.bad);
const fine = items.filter((x) => !x.bad);
const rowHtml = (x) => `<tr class="${x.bad ? 'rs-bad' : ''}"><td>${x.tab}</td><td class="rs-num">${x.count}</td><td>${x.bad ? `<span class="rs-pill bad">${x.bad} to check</span>` : (x.c.local ? '<span class="rs-pill ok">Matches</span>' : '<span class="rs-pill empty">Empty</span>')}</td><td>${x.state}</td><td class="rs-act">${x.action}</td></tr>`;
const issueHtml = (x) => {
const groups = [['missing', 'Not in the store yet', x.c.missing], ['differ', 'Different in the store', x.c.differ], ['extra', 'Only in the store', x.c.extra]].filter((g) => g[2].length);
return `<div class="rs-issue"><div class="rs-issue-head">${x.tab}<span class="rs-pill bad">${x.bad} of ${x.c.local}</span><span class="rs-act">${x.action}</span></div>${groups.map(([k, label, list]) => `<div class="rs-issue-row"><span class="rs-issue-kind ${k}">${label}</span><span>${listHtml(list)}</span></div>`).join('')}</div>`;
};
const heldNote = (reclaimNote ? `<div class="rs-summary ok"><strong>${esc(reclaimNote)}</strong></div>` : '') + (lastError && /^Held back/.test(lastError) ? `<div class="rs-alert">${esc(lastError)}</div>` : '') + (restoreNote ? `<div class="rs-summary ok"><strong>${esc(restoreNote)}</strong></div>` : '');
restoreNote = '';
return `<div class="rs-summary ${problems.length ? 'warn' : 'ok'}"><strong>${problems.length ? `${problems.length} list${problems.length === 1 ? ' needs' : 's need'} attention` : 'Everything matches'}</strong><span>${fine.length} matching</span><span>${r.flipped.length} read from the store</span><span>Signed in as <strong>${esc(r.user || '?')}</strong></span></div>
${heldNote}
${problems.length ? `<div class="settings-note" style="margin:6px 0;">Differences usually clear on the next sync; one that stays is worth a look.</div>${problems.map(issueHtml).join('')}` : ''}
<details class="rs-all"${problems.length ? '' : ' open'}><summary>All lists (${items.length})</summary>
<div class="rs-table-wrap"><table class="rs-table"><thead><tr><th>List</th><th class="rs-num">Rows</th><th>Check</th><th>Source</th><th></th></tr></thead><tbody>${[...problems, ...fine].map(rowHtml).join('')}</tbody></table></div></details>
${deletionsHtml()}
${outsideHtml()}`;
}

// The local deletion log and the "recently deleted" list, each record restorable.
function deletionsHtml() {
const log = deletionLog().slice(-10).reverse();
const trash = (trashCache || []).slice().reverse();
const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const logHtml = log.length ? `<div class="settings-note" style="margin:8px 0 4px;"><strong>Large deletions seen on this device</strong></div><ul class="ha-dellog">${log.map((e) => `<li>${esc(when(e.at))}: ${e.dir === 'held' ? 'this device held back sending' : 'another device deleted'} ${e.count}${e.of ? ` of ${e.of}` : ''} ${esc(collLabel(e.coll))}${e.dir === 'held' ? ' (nothing was deleted)' : ''}</li>`).join('')}</ul>` : '';
if (!trash.length) return logHtml;
const groups = new Map();
trash.forEach((x) => { if (!groups.has(x.coll)) groups.set(x.coll, []); groups.get(x.coll).push(x); });
const groupHtml = [...groups].map(([coll, rows]) => `<div class="rs-issue"><div class="rs-issue-head"><span>${esc(collLabel(coll))}</span><span class="rs-pill empty">${rows.length}</span><span class="rs-act"><button class="sync-btn sm inline" type="button" data-trash-restore-coll="${esc(coll)}">Restore all ${rows.length}</button></span></div>
<div class="rs-issue-row"><span>${rows.slice(0, 30).map((x) => `<span class="ha-trash-item">${esc(x.label || x.id)} <span class="ha-sub">${esc(when(x.at))}</span> <button class="sync-btn sm inline" type="button" data-trash-restore="${esc(x.coll)}${SEP}${esc(x.id)}">Restore</button></span>`).join('')}${rows.length > 30 ? ` and ${rows.length - 30} more` : ''}</span></div></div>`).join('');
return `${logHtml}<details class="rs-all" id="record-store-trash"><summary>Recently deleted here (${trash.length})</summary><div class="settings-note" style="margin:6px 0;">Records another device's deletion removed from this device in the last ${TRASH_DAYS} days. Restoring puts the record back and sends it to the store again.</div>${groupHtml}</details>`;
}

// Puts trashed records back (only where the record is not already present again).
async function restoreDeleted(keys) {
const t = await loadTrash(true);
const want = new Set(keys);
let restored = 0;
const keep = [];
t.forEach((x) => {
const k = `${x.coll}${SEP}${x.id}`;
if (!want.has(k)) { keep.push(x); return; }
want.delete(k);
const entry = COLLECTIONS.find((e) => e.key === x.coll);
if (!entry) { keep.push(x); return; }
if (rowsOf(entry, data[x.coll]).get(x.id) === undefined) { putRow(entry, x.id, x.value); restored++; }
});
trashCache = keep;
await kvSet(TRASH_KEY, keep);
if (restored) { queueSave(); await rerender(); schedule(); }
return restored;
}
async function recentlyDeleted() { return (await loadTrash(true)).slice(); }

// For health alerts: is the record store syncing, and when did it last succeed?
// Does the store hold this record exactly as it is here? (As last heard from the server: no request is made.)
async function storeHolds(collKey, id) {
const entry = COLLECTIONS.find((e) => e.key === collKey);
if (!entry) return false;
const value = rowsOf(entry, data[collKey]).get(rowId(id));
const known = (await getState()).rows[`${collKey}${SEP}${rowId(id)}`];
return value !== undefined && !!known && !known[2] && known[1] === hashValue(value);
}

function recordSyncHealth() {
let lastOk = '';
try { lastOk = localStorage.getItem(LAST_OK_LS) || ''; } catch { /* no storage */ }
return { checked: checkedServer, active, lastOk, lastError, held: /^Held back/.test(lastError || '') };
}

// Settings -> Sync -> Record store: one button, one report per collection.
// Each collection names its tab as a link, and lists the records that
// differ by name, so a mismatch can be found rather than just counted.
function bindRecordStoreCheck() {
const btn = document.getElementById('record-store-check-btn');
const out = document.getElementById('record-store-status');
if (!btn || !out) return;
out.addEventListener('click', async (ev) => {
const t = ev.target.closest('[data-read-all],[data-flip-on],[data-flip-off],[data-flip-clear],[data-trash-restore],[data-trash-restore-coll]');
if (!t) return;
t.disabled = true;
try {
if (t.dataset.trashRestore || t.dataset.trashRestoreColl) {
const keys = t.dataset.trashRestore ? [t.dataset.trashRestore] : (trashCache || []).filter((x) => x.coll === t.dataset.trashRestoreColl).map((x) => `${x.coll}${SEP}${x.id}`);
const n = await restoreDeleted(keys);
restoreNote = n ? `Restored ${n} record${n === 1 ? '' : 's'}; they are sent to the store on the next sync.` : 'Nothing restored: those records are already back.';
btn.click();
return;
}
if (t.dataset.readAll) await readAllFromStore();
else if (t.dataset.flipClear) { setFlippedLocal([]); const s = await getState(); s.flippedKeys = []; await kvSet(STATE_KEY, s); }
else await setCollectionFlipped(t.dataset.flipOn || t.dataset.flipOff, !!t.dataset.flipOn);
btn.click();
} catch (err) {
out.textContent = `Could not change that: ${err.message || err}`;
}
});
btn.addEventListener('click', async () => {
btn.disabled = true;
out.textContent = 'Reading the whole store…';
try {
if (active) await runOnce();
const r = await compareWithStore();
if (r.waiting) { out.innerHTML = `${esc(r.reason)} <button class="sync-btn sm inline" type="button" data-read-all="1">No other device: read everything from the store</button>`; return; }
if (!r.active) {
const stuck = flippedKeys();
out.innerHTML = `${esc(`Not active: ${r.reason}.${r.error ? ` (${r.error})` : ''}`)} The whole-document sync carries on as before.${stuck.length ? ` <button class="sync-btn sm inline" type="button" data-flip-clear="1">Stop reading ${stuck.length} collection${stuck.length === 1 ? '' : 's'} from the store on this device</button>` : ''}`;
return;
}
out.innerHTML = reportHtml(r);
} catch (err) {
out.textContent = `Check failed: ${err.message || err}`;
} finally {
btn.disabled = false;
}
});
}

// v960: what is still outside the record store (collections.js NOT_YET), and anything in neither list, in red.
function outsideHtml() {
const keys = Object.keys(data);
const bad = unregisteredKeys(keys);
const notYet = keys.filter((k) => keyPlace(k) === 'not-yet').map((k) => NOT_YET[k]).sort();
const parts = [];
if (bad.length) parts.push(`<div style="color:var(--red);margin-top:6px;"><strong>Not registered:</strong> ${listHtml(bad)}. These are stored only in the whole document and are on no list; each needs adding to js/sync/collections.js.</div>`);
if (notYet.length) parts.push(`<div class="settings-note" style="margin:6px 0 0;">Still only in the whole document, waiting to move: ${esc(notYet.join(', '))}.</div>`);
return parts.join('');
}
function warnUnregistered() {
const bad = unregisteredKeys(Object.keys(data));
if (bad.length) console.error(`Record store: ${bad.length} data key${bad.length === 1 ? ' is' : 's are'} in no list in js/sync/collections.js (COLLECTIONS, NOT_YET or WHOLE_DOC), so stored only in the whole document:`, bad);
}

async function initRecordSync() {
bindRecordStoreCheck();
loadTrash().catch(() => {});
bindStoreRestore();
warnUnregistered();
if (!(await ping())) return;
setLocalChangeHandler(schedule);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(); });
setInterval(() => { if (document.visibilityState === 'visible') runOnce(); }, POLL_MS);
// Deferred so the first paint and the whole-document pull land first.
setTimeout(runOnce, 15000);
}

// For the Settings check: does the store hold exactly what this document
// holds? Reads the whole store again first (no push), rather than trusting this device's
// notes of what it holds, then compares row by row.
async function compareWithStore() {
if (!checkedServer) await ping();
if (!active) {
return { active: false, error: lastError, reason: (await recordsUrl()) ? 'records.php is not on the server yet' : 'live sync is not set up with a sync.php URL' };
}
await running;
const state = await withTabLock(async () => {
await catchUpWithDisk();
const s = await getState();
recoverFlipped(s);
if (await newDeviceMustWait(s)) { await kvSet(STATE_KEY, s); return null; }
s.cursor = 0;
await pull(s);
await saveDataThenState(s);
return s;
});
if (!state) return { active: false, waiting: true, error: '', reason: WAITING };
const local = localRows();
const byColl = new Map(COLLECTIONS.map((e) => [e.key, { entry: e, local: 0, differ: [], missing: [], extra: [] }]));
for (const [key, row] of local) {
const bucket = byColl.get(row.entry.key);
bucket.local++;
const known = state.rows[key];
if (!known || known[2]) bucket.missing.push(rowLabel(row.entry, row.id, row.value));
else if (known[1] !== row.hash) bucket.differ.push(rowLabel(row.entry, row.id, row.value));
}
Object.keys(state.rows).forEach((key) => {
const [coll, id] = key.split(SEP);
const bucket = byColl.get(coll);
if (bucket && !state.rows[key][2] && !local.has(key)) bucket.extra.push(id);
});
// Anything the store turned out to lack is sent on the next run.
if ([...byColl.values()].some((b) => b.missing.length || b.differ.length || b.extra.length) || (flipped.size && !state.rows[`meta${SEP}flipped`])) schedule();
return { active: true, user: serverInfo && serverInfo.user, collections: [...byColl.values()], flipped: flippedKeys(), held: state.held || [], autoSwitched: state.autoSwitched || [] };
}

export { reportHtml, initRecordSync, runOnce as syncRecordsNow, compareWithStore, flippedKeys, setCollectionFlipped, keepBothSides, deletionLog, dismissDeletionLog, recentlyDeleted, restoreDeleted, recordSyncHealth, storeHolds };
