// Edits that had not reached the disk when the page went away.
//
// A save is a write to IndexedDB, which the browser drops when a page is reloaded or closed in the middle of it.
// localStorage is written before the call returns, so when the page is hidden or closed the CHANGED records (not the
// whole document) go there first. A save that lands removes the note; a note still there at the next start holds edits
// that never landed, and they are put back.
//
// A note never replaces newer data. Each entry carries what the record was before the edit: a disk copy that still
// says that takes the edit, and one that has moved on is merged field by field, disk first (js/sync/merge.js).
// On this device only: never synced, never exported, and an older build simply doesn't look at it.
import { mergeValue } from './sync/merge.js';

const PREFIX = 'unsaved-edits:';
const SAVED_KEY = 'unsaved-edits-saved'; // IndexedDB: the notes the last save covered, written in that save's own transaction
const tab = Math.random().toString(36).slice(2, 10);
let seq = 0;
let lastKeys = ''; // what this tab's latest note says
let held = []; // notes this tab still has to see saved: its own latest, and any it took over at start-up

const withIds = (a) => Array.isArray(a) && a.every((x) => x && typeof x === 'object' && typeof x.id === 'string' && x.id) && new Set(a.map((x) => x.id)).size === a.length;
const textOf = (v) => { const s = JSON.stringify(v); return s === undefined ? null : s; };
const parsed = (s) => (s == null ? undefined : JSON.parse(s));

// `now`: {top-level key: json} of the document in memory. `befores`: the same for what may be on disk: the last save
// first, then any still being written. Null when nothing differs.
function diffNote(now, befores, skip) {
  const keys = {};
  new Set([...Object.keys(now), ...Object.keys(befores[0])]).forEach((k) => {
    const was = befores.map((b) => b[k] ?? null), mine = now[k] ?? null;
    if (skip.has(k) || mine === was[0]) return;
    const mineV = parsed(mine), wasV = was.map(parsed);
    if (!withIds(mineV) || !wasV.every(withIds)) { keys[k] = { was: [...new Set(was)], now: mine }; return; }
    const maps = wasV.map((a) => new Map(a.map((r) => [r.id, textOf(r)]))), mineM = new Map(mineV.map((r) => [r.id, textOf(r)]));
    const recs = [];
    new Set([...mineM.keys(), ...maps[0].keys()]).forEach((id) => {
      const n = mineM.get(id) ?? null;
      if (n !== (maps[0].get(id) ?? null)) recs.push([id, [...new Set(maps.map((m) => m.get(id) ?? null))], n]);
    });
    const order = [...mineM.keys()];
    keys[k] = { recs, ...(order.join('\n') !== [...maps[0].keys()].join('\n') ? { order } : {}) };
  });
  return Object.keys(keys).length ? { at: new Date().toISOString(), keys } : null;
}

// What the disk has (as json, null = not there) with the edit put in: {value} or {gone: true}.
function settle(cur, was, now, path, conflicts) {
  if (cur === now || was.includes(cur)) return now;
  if (now === null) return cur; // deleted here, changed there since: kept
  if (cur === null) return now; // changed here, deleted there: kept, as the sync merge does
  return textOf(mergeValue(parsed(was[0]), parsed(now), parsed(cur), path, conflicts));
}

// Puts a note's edits into `doc` (the copy read from disk). Returns whether it changed, and where the disk's version won.
function applyNote(doc, note) {
  const conflicts = [];
  let changed = false;
  Object.entries(note.keys || {}).forEach(([k, e]) => {
    if (!e.recs) {
      const cur = textOf(doc[k]), next = settle(cur, e.was, e.now, `.${k}`, conflicts);
      if (next === cur) return;
      changed = true;
      if (next === null) delete doc[k]; else doc[k] = JSON.parse(next);
      return;
    }
    if (doc[k] !== undefined && !withIds(doc[k])) { conflicts.push(`.${k}`); return; }
    const list = doc[k] || [], out = new Map(list.map((r) => [r.id, r]));
    let touched = false;
    e.recs.forEach(([id, was, now]) => {
      const cur = textOf(out.get(id)), next = settle(cur, was, now, `.${k}[${id}]`, conflicts);
      if (next === cur) return;
      touched = true;
      if (next === null) out.delete(id); else out.set(id, JSON.parse(next));
    });
    let ids = [...out.keys()];
    if (e.order) {
      const known = new Set(e.order), mine = e.order.filter((id) => out.has(id));
      // A record another tab added stays next to the one it followed there.
      ids.forEach((id, i) => { if (!known.has(id)) mine.splice(i ? mine.indexOf(ids[i - 1]) + 1 : 0, 0, id); });
      if (mine.join('\n') !== ids.join('\n')) touched = true;
      ids = mine;
    }
    if (touched) { changed = true; doc[k] = ids.map((id) => out.get(id)); }
  });
  return { changed, conflicts };
}

// Called as the page goes away, and when the disk refuses a save. Must stay synchronous.
function keepUnsaved(now, befores, skip) {
  try {
    const note = diffNote(now, befores, skip);
    if (!note) return;
    const key = `${PREFIX}${tab}.${++seq}`, text = JSON.stringify(note);
    const mine = held.find((h) => h.startsWith(`${PREFIX}${tab}.`)), old = mine && localStorage.getItem(mine);
    const says = JSON.stringify(note.keys);
    if (old && says === lastKeys) return; // nothing new to add
    if (mine) localStorage.removeItem(mine); // the new one covers it
    try { localStorage.setItem(key, text); } catch (e) { if (old) localStorage.setItem(mine, old); throw e; }
    held = held.filter((h) => h !== mine).concat(key);
    lastKeys = says;
  } catch (e) { console.warn('Could not note the unsaved edits:', e); } // too big or blocked: the ordinary save is still tried
}

const isNote = (key) => String(key || '').startsWith(PREFIX);
const heldNotes = () => held.slice();
function dropNotes(keys) {
  if (!keys.length) return;
  held = held.filter((h) => !keys.includes(h));
  keys.forEach((k) => { try { localStorage.removeItem(k); } catch (e) { /* found saved at the next start */ } });
}

// At start-up: puts back whatever earlier pages could not save. `savedKeys`: notes a finished save already covers.
// The notes stay until a save holding them has landed. `onDisk`: `doc` is what the disk holds, so a note that adds
// nothing to it is finished with.
function restoreUnsaved(doc, savedKeys, { onDisk }) {
  let changed = false;
  const drop = [];
  try {
    const keys = Object.keys(localStorage).filter((k) => isNote(k));
    const notes = [];
    keys.forEach((k) => {
      if (savedKeys.includes(k)) { drop.push(k); return; }
      try { notes.push([k, JSON.parse(localStorage.getItem(k))]); } catch (e) { drop.push(k); }
    });
    notes.sort((a, b) => String(a[1].at).localeCompare(String(b[1].at))).forEach(([k, note]) => {
      const r = applyNote(doc, note);
      if (r.conflicts.length) console.warn(`Unsaved edits put back; the newer saved version was kept for ${r.conflicts.join(', ')}.`);
      changed = changed || r.changed;
      if (r.changed || !onDisk) held = held.filter((h) => h !== k).concat(k); else drop.push(k);
    });
  } catch (e) { console.warn('Could not read the unsaved edits:', e); }
  dropNotes(drop);
  return changed;
}

export { SAVED_KEY, isNote, diffNote, applyNote, keepUnsaved, heldNotes, dropNotes, restoreUnsaved };
