// Copies of this device's data, kept on this device (Dec 2026).
//
// One a day at start-up, before anything loads or tidies the data, and one
// before each thing that can replace a lot of it: an import, a restore, a
// Drive pull, adopting the server's copy, a big batch from the record store.
// Every earlier safety net was either a banner that vanished on reload or a
// single slot the next press overwrote.
//
// Never synced, and as readable on this device as the data itself. Photos and
// attachments aren't in them (the document only holds their ids). Each copy is
// its own IndexedDB entry, so taking one never rewrites the others.
import { kvGet, kvSet, kvDelete } from './db.js';

const INDEX_KEY = 'local-copies';
const DAILY_KEEP = 10;
const EVENT_KEEP = 8;
const EVENT_GAP_MS = 10 * 60 * 1000;

let queue = Promise.resolve();
const keyOf = (at) => `local-copy:${at}`;

async function listCopies() {
const l = await kvGet(INDEX_KEY);
return Array.isArray(l) ? l : [];
}

// Asked first at start-up, so the whole document isn't turned into text on every open.
async function hasDailyCopy() {
const today = new Date().toISOString().slice(0, 10);
try { return (await listCopies()).some((c) => c.daily && c.at.slice(0, 10) === today); } catch (err) { return false; }
}

// `doc` is stored as text, so a later edit of the live object can't reach it.
// Resolves the copy's entry, or null: a copy that can't be kept (storage full)
// must never stop what it was protecting, so this doesn't throw.
async function takeCopy(reason, doc, { daily = false } = {}) {
if (!doc || typeof doc !== 'object') return null;
let text;
try { text = JSON.stringify(doc); } catch (err) { return null; } // before any await
// One at a time: two at once would each rewrite the list without the other's entry.
queue = queue.then(() => keepCopy(reason, text, daily));
return queue;
}

async function keepCopy(reason, text, daily) {
try {
const at = new Date().toISOString();
const list = await listCopies();
if (daily && list.some((c) => c.daily && c.at.slice(0, 10) === at.slice(0, 10))) return null;
// The same thing again within minutes: the first copy is the one that shows how it was before.
if (!daily && list.some((c) => !c.daily && c.reason === reason && Date.now() - new Date(c.at).getTime() < EVENT_GAP_MS)) return null;
const entry = { at, reason, daily, size: text.length };
await kvSet(keyOf(at), text);
const all = [...list, entry].sort((a, b) => a.at.localeCompare(b.at));
const keep = new Set([...all.filter((c) => c.daily).slice(-DAILY_KEEP), ...all.filter((c) => !c.daily).slice(-EVENT_KEEP)]);
await kvSet(INDEX_KEY, all.filter((c) => keep.has(c)));
for (const c of all) if (!keep.has(c)) await kvDelete(keyOf(c.at));
return entry;
} catch (err) {
console.warn('Could not keep a local copy:', err);
return null;
}
}

async function readCopy(at) {
const text = await kvGet(keyOf(at));
return typeof text === 'string' ? text : null;
}

export { takeCopy, hasDailyCopy, listCopies, readCopy };
