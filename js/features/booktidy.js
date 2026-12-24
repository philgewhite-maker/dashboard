// Keeps the book lists tidy without being asked: titles and authors that came from file names are cleaned
// (js/booktitle.js), and a missing series, number or cover is filled from Open Library (js/booklookup.js).
//   - Something you typed is never changed: a hard copy, or a Kindle request you logged, only has blanks filled.
//   - Every change keeps the old value in `tidied.was`, so one click puts it back, and it then stays put.
//   - Anything uncertain waits in a short list instead.
// tidied: {at, by: 'rule' | 'you' | 'undone', was: {field: old value}}. 'you' and 'undone' are left alone for good.
import { data, queueSave } from '../state.js';
import { escapeHtml, bindBackdropClose } from '../utils.js';
import { tidyBooks, tidyAuthor, authorKey, seriesKey } from '../booktitle.js';
import { authorWorks, findWork } from '../booklookup.js';
import { titleKey, onAKindle, sameBook } from '../kindlematch.js';

const FIELDS = ['title', 'author', 'series', 'seriesOrder'];
const LOOKED_KEY = 'bookLookups'; // this device's note of what Open Library was asked and when: {record id: day number}
const ASK_AGAIN_DAYS = 30;
const PACE_MS = 1200;
const NOT_A_BOOK = /^(index|read ?me|cover|contents|catalogue|sample|test|untitled|unknown|notes?|metadata)$/;

const ui = { open: false, busy: '', armed: false };
const kindle = () => (data.kindleBooks || []).filter((k) => k.supply !== 'pdf-link'); // those titles were typed by a person
const all = () => [...(data.books || []), ...kindle()];
const settled = (r) => ['you', 'undone'].includes(r.tidied?.by);
const fromFile = (r) => r.source === 'preload';
const byId = (id) => all().find((r) => r.id === id);

function knownSeries() {
  // The owner's own spelling first, so it is the one kept.
  return [...new Set([...(data.books || []), ...kindle()].map((b) => (b.series || '').trim()).filter(Boolean))];
}

function change(r, patch) {
  const was = { ...(r.tidied?.was || {}) };
  Object.entries(patch).forEach(([f, v]) => { if (FIELDS.includes(f) && (r[f] || '') !== v && !(f in was)) was[f] = r[f] || ''; });
  Object.assign(r, patch, { tidied: { at: new Date().toISOString(), by: 'rule', was } });
}

// ---- titles and authors, by rule ----

const proposals = () => tidyBooks(kindle().filter((k) => fromFile(k) && !settled(k) && !('title' in (k.tidied?.was || {})))
  .map((k) => ({ id: k.id, title: k.title, author: k.author, series: k.series || '', seriesOrder: k.seriesOrder || '', path: k.nasPath })), knownSeries(), (data.books || []).map((b) => b.author).filter(Boolean));

const patchOf = (p, fields = FIELDS) => Object.fromEntries(p.changed.filter((f) => fields.includes(f)).map((f) => [f, p[f]]));

// Returns how many books were changed.
function tidyTitles() {
  let n = 0;
  proposals().forEach((p, id) => {
    const patch = patchOf(p, p.sure ? FIELDS : p.swapped ? [] : ['author']);
    if (Object.keys(patch).length) { change(byId(id), patch); n += 1; }
  });
  if (n) queueSave();
  return n;
}

// ---- series, number and cover, from Open Library ----

function looked() { try { return JSON.parse(localStorage.getItem(LOOKED_KEY) || '{}'); } catch (e) { return {}; } }
const today = () => Math.floor(Date.now() / 86400000);
const needsCover = (r) => !r.imageUrl && !r.prepared?.coverId;
const incomplete = (r) => !(r.series || '').trim() || !(r.seriesOrder || '').trim() || needsCover(r);

function fillFrom(r, w, names) {
  const patch = {};
  const same = !(r.series || '').trim() || seriesKey(r.series) === seriesKey(w.series);
  if (w.series && same) {
    if (!(r.series || '').trim()) patch.series = names.get(seriesKey(w.series)) || w.series;
    if (!(r.seriesOrder || '').trim() && w.order) patch.seriesOrder = w.order;
  }
  if (Object.keys(patch).length) change(r, patch);
  if (needsCover(r) && w.cover) r.imageUrl = w.cover;
  if (w.id && !r.externalIds?.openlibrary) r.externalIds = { ...(r.externalIds || {}), openlibrary: w.id };
  if ('link' in r && !r.link && w.id) r.link = `https://openlibrary.org/works/${w.id}`;
  if (patch.series) names.set(seriesKey(patch.series), patch.series);
}

async function lookUp(onStep) {
  const seen = looked();
  const now = today();
  const doubts = proposals();
  const todo = all().filter((r) => !settled(r) && (r.author || '').trim() && (incomplete(r) || doubts.has(r.id)) && !(now - seen[r.id] < ASK_AGAIN_DAYS));
  const byAuthor = new Map();
  todo.forEach((r) => { const k = authorKey(r.author); if (!byAuthor.has(k)) byAuthor.set(k, []); byAuthor.get(k).push(r.id); });
  const names = new Map(knownSeries().reverse().map((s) => [seriesKey(s), s]));
  let i = 0;
  for (const ids of byAuthor.values()) {
    i += 1;
    ui.busy = `Looking up series and covers: author ${i} of ${byAuthor.size}`;
    let list;
    try { list = await authorWorks(tidyAuthor(byId(ids[0])?.author)); } catch (err) { console.error('Open Library lookup stopped:', err); break; }
    ids.forEach((id) => {
      const r = byId(id);
      if (!r || settled(r)) return; // removed or edited meanwhile
      const p = doubts.get(id);
      if (p && !p.sure) {
        // The catalogue settles what the rules couldn't: is it "Clues" or "39 Clues"?
        if (findWork(r, list)) r.tidied = { at: new Date().toISOString(), by: 'rule', was: { ...(r.tidied?.was || {}), title: r.title } };
        else { const w = findWork(p, list); if (w && (!p.series || seriesKey(w.series) === seriesKey(p.series))) change(r, patchOf(p)); }
      }
      const w = findWork(r, list);
      if (w) fillFrom(r, w, names);
      seen[id] = now;
    });
    try { localStorage.setItem(LOOKED_KEY, JSON.stringify(seen)); } catch (e) { /* asked again next time */ }
    if (i % 5 === 0) queueSave();
    onStep();
    await new Promise((ok) => { setTimeout(ok, PACE_MS); });
  }
  ui.busy = '';
  if (byAuthor.size) { queueSave(); onStep(); }
}

// Called on every redraw of the shelf or the Kindle list; does the work once, a few seconds after it is first on screen
// (so the first sync has landed). `again` after books were added.
function tidySoon(rerender, again = false) {
  if (ui.armed && !again) return;
  if (!document.querySelector('#books-list, #kindle-body') || ![...document.querySelectorAll('#books-list, #kindle-body')].some((el) => el.offsetParent)) return;
  ui.armed = true;
  setTimeout(async () => {
    if (ui.running) return;
    ui.running = true;
    try { if (tidyTitles()) rerender(); await lookUp(rerender); } finally { ui.running = false; ui.busy = ''; }
  }, again ? 300 : 5000);
}

// ---- the list: what needs a look, and what was changed ----

function toCheck() {
  const out = [];
  proposals().forEach((p, id) => { if (!p.sure && p.changed.some((f) => p.swapped || f !== 'author')) out.push({ kind: 'title', r: byId(id), p }); });
  const mine = onAKindle();
  mine.forEach((k, i) => {
    if (k.tidied?.by !== 'you' && fromFile(k)) {
      if (NOT_A_BOOK.test(titleKey(k.title))) out.push({ kind: 'junk', r: k });
      else if (!titleKey(k.author) || titleKey(k.author) === 'unknown') out.push({ kind: 'author', r: k });
    }
    if (!k.dupOk) { const twin = mine.slice(0, i).find((x) => x.forId === k.forId && !x.dupOk && sameBook(x, k)); if (twin) out.push({ kind: 'twice', r: k, twin }); }
  });
  return out;
}

const link = (r, text) => (kindle().includes(r)
  ? `<span class="task-chip" data-open-kindle="${escapeHtml(r.id)}">${escapeHtml(text || r.title)}</span>`
  : `<span class="task-chip" data-open-book="${escapeHtml(r.id)}">${escapeHtml(text || r.title)}</span>`);
const full = (b) => `${b.title}${b.author ? `, ${b.author}` : ''}${b.series ? ` (${b.series}${b.seriesOrder ? ` #${b.seriesOrder}` : ''})` : ''}`;
const btn = (act, id, label) => `<button type="button" class="sync-btn sm inline" data-tidy-${act}="${escapeHtml(id)}">${label}</button>`;

function checkRowHtml({ kind, r, p, twin }) {
  const body = kind === 'title' ? `${link(r)} &rarr; ${escapeHtml(full(p))}?` : kind === 'twice' ? `${link(r)} is on the Kindle twice (${link(twin, 'the other')})`
    : kind === 'junk' ? `${link(r)}: is this a book?` : `${link(r)} has no author`;
  const acts = kind === 'title' ? btn('yes', r.id, 'Yes') + btn('no', r.id, 'No, leave it') : kind === 'twice' ? btn('twice', r.id, 'That\'s fine')
    : kind === 'junk' ? btn('no', r.id, 'Yes') + btn('drop', r.id, 'No, drop it') : btn('edit', r.id, 'Add&hellip;');
  return `<div class="mail-row book-tidy-row"><span>${body}</span><span class="book-tidy-acts">${acts}</span></div>`;
}

const LABEL = { title: 'title', author: 'author', series: 'series', seriesOrder: 'number' };
function changedRowHtml(r) {
  const was = Object.entries(r.tidied.was).map(([f, v]) => (v ? `${LABEL[f]} was "${escapeHtml(v)}"` : `${LABEL[f]} added`)).join(', ');
  return `<div class="mail-row book-tidy-row"><span>${link(r, full(r))} <span class="settings-note" style="margin:0;display:inline;">${was}</span></span><span class="book-tidy-acts">${btn('undo', r.id, 'Undo')}</span></div>`;
}

function changedRecords() {
  return all().filter((r) => r.tidied?.by === 'rule' && FIELDS.some((f) => f in r.tidied.was && r.tidied.was[f] !== (r[f] || '')))
    .sort((a, b) => b.tidied.at.localeCompare(a.tidied.at));
}

function renderTidy() {
  const host = document.getElementById('books-tidy');
  if (!host) return;
  const check = toCheck();
  const changed = changedRecords();
  if (!check.length && !changed.length && !ui.busy) { host.innerHTML = ''; return; }
  const label = [check.length ? `${check.length} to check` : '', changed.length ? `${changed.length} tidied` : '', ui.busy].filter(Boolean).join(' &middot; ');
  host.innerHTML = `<details class="settings-subgroup" id="books-tidy-box"${ui.open ? ' open' : ''}><summary>${label}</summary>${ui.open ? `
${check.map(checkRowHtml).join('')}
${changed.length ? `<div class="kindle-finder-head" style="margin-top:8px;">Changed for you ${btn('undoall', 'all', 'Undo all')}</div>${changed.slice(0, 100).map(changedRowHtml).join('')}${changed.length > 100 ? `<div class="settings-note">and ${changed.length - 100} more</div>` : ''}` : ''}` : ''}</details>`;
}

function undo(r) {
  Object.assign(r, r.tidied.was, { tidied: { at: new Date().toISOString(), by: 'undone', was: {} } });
}
const mineNow = () => ({ at: new Date().toISOString(), by: 'you', was: {} });

let bound = false;
function bindTidy(rerender) {
  if (bound) return;
  bound = true;
  const host = document.getElementById('books-tidy');
  if (!host) return;
  host.addEventListener('toggle', (e) => { if (e.target.id === 'books-tidy-box' && e.target.open !== ui.open) { ui.open = e.target.open; renderTidy(); } }, true);
  host.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if (d.tidyEdit) { openKindleEdit(byId(d.tidyEdit), rerender); return; }
    if (d.tidyUndoall) { const list = changedRecords(); if (!confirm(`Put back the old title, author and series of ${list.length} books?`)) return; list.forEach(undo); }
    const r = byId(d.tidyYes || d.tidyNo || d.tidyTwice || d.tidyUndo || d.tidyDrop);
    if (r) {
      if (d.tidyYes) { const p = proposals().get(r.id); if (p) change(r, patchOf(p)); }
      if (d.tidyNo) r.tidied = mineNow();
      if (d.tidyTwice) r.dupOk = true;
      if (d.tidyDrop) r.status = 'dropped'; // still listed under Dropped in Kindle books
      if (d.tidyUndo) undo(r);
    } else if (!d.tidyUndoall) return;
    queueSave();
    rerender();
  });
}

// ---- editing by hand ----

// Suggestions for an author or series box: what is already on file.
function bookListsHtml() {
  const authors = [...new Map(all().map((b) => tidyAuthor(b.author)).filter(Boolean).map((a) => [authorKey(a), a])).values()].sort();
  const series = [...new Map(knownSeries().reverse().map((s) => [seriesKey(s), s])).values()].sort();
  const list = (id, xs) => `<datalist id="${id}">${xs.map((x) => `<option value="${escapeHtml(x)}">`).join('')}</datalist>`;
  return list('book-authors', authors) + list('book-series', series);
}

function openKindleEdit(k, rerender) {
  if (!k) return;
  const dialog = document.createElement('div');
  dialog.className = 'mail-view-backdrop';
  const field = (f, label, attrs = '') => `<label style="font-size:12px;display:block;margin-bottom:6px;">${label}<input type="text" autocomplete="off" class="tag-add-input" data-kbook="${f}" value="${escapeHtml(k[f] || '')}" ${attrs} style="width:100%;display:block;"></label>`;
  dialog.innerHTML = `<div class="mail-view-card" style="max-width:420px;"><div class="mail-view-subject">Edit Kindle book</div>
${field('title', 'Title')}${field('author', 'Author', 'list="book-authors"')}${field('series', 'Series', 'list="book-series"')}${field('seriesOrder', 'Number in the series', 'inputmode="decimal"')}
${k.prepared?.title && k.prepared.title !== k.title ? `<div class="settings-note" style="margin:0 0 8px;">On the Kindle itself: ${escapeHtml(k.prepared.title)}</div>` : ''}${bookListsHtml()}
<div class="mail-view-actions"><button class="sync-btn sm" type="button" data-kbook-cancel>Cancel</button><button class="add-btn" type="button" data-kbook-save>Save</button></div></div>`;
  document.body.appendChild(dialog);
  const close = () => dialog.remove();
  bindBackdropClose(dialog, close);
  dialog.querySelector('[data-kbook-cancel]').addEventListener('click', close);
  dialog.querySelector('[data-kbook-save]').addEventListener('click', () => {
    const val = (f) => dialog.querySelector(`[data-kbook="${f}"]`).value.trim();
    const live = byId(k.id);
    if (!val('title') || !live) return;
    FIELDS.forEach((f) => { live[f] = val(f); });
    live.tidied = mineNow();
    queueSave();
    close();
    rerender();
  });
}

export { tidySoon, tidyTitles, renderTidy, bindTidy, openKindleEdit, bookListsHtml, toCheck, changedRecords, mineNow };
