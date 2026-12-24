// Kindle books (Media tab): a child's book requests, usually taken on a phone call, through to the book
// arriving on their Kindle.
//
//   1. Log the request (what, who asked, when, how).
//   2. Find it: the ebook share on the NAS (indexed by the home agent's ebook helper), a free public-domain copy
//      (Project Gutenberg), or a link to buy it for Kindle. No other sources.
//   3-4. Prepare it: the NAS converts MOBI/AZW3 to EPUB (Send to Kindle by email no longer takes MOBI) and
//      checks the result; the cover, the book's own title/author and a text sample show here to eyeball.
//   5. Send it from your Gmail to the Kindle's Send-to-Kindle address (a field on the family member's record).
//   6. It's recorded as on the Kindle, so it is never sent twice by accident.
//
// Plus a one-off setup checklist (registering, approving your Gmail, preloading by USB, collections), each step
// becoming a real task. Records: data.kindleBooks. The NAS index is a device-local cache (it's large and
// rebuilt on demand). Names come from data only: nothing personal is written here.
import { data, queueSave } from '../state.js';
import { escapeHtml, todayStr, uid, scrollAndFlash, hydratePhotoBackgrounds } from '../utils.js';
import { connectionPickerHtml, bindConnPickers, setConnPickerValue } from '../recordpicker.js';
import { connectionChipHtml, bindConnectionChips } from './connections.js';
import { bookChipHtml, bindBookChips } from './books.js';
import { hardCopies, sameBook, titleKey } from '../kindlematch.js';
import { routeOf, byLink } from '../bookroute.js';
import { tidyBooks, tidyAuthor, authorKey, seriesKey } from '../booktitle.js';
import { tidySoon, tidyTitles, toCheck, openKindleEdit, bookListsHtml } from './booktidy.js';
import { run as agentRun } from '../homeagent.js';
import { fetchAttachment, formatBytes, uploadAttachment } from '../files.js';
import { sendMessage } from '../googlemail.js';
import { isSignedIn, signIn, canAttemptGoogleAction, hasGmailSend } from '../sync/googleauth.js';

const INDEX_KEY = 'kindleNasIndex';
const SOURCES = [['call', 'Phone call'], ['message', 'Message'], ['in person', 'In person'], ['preload', 'Preload']];
const STATUS_LABELS = { requested: 'Requested', ready: 'Ready to send', 'on-kindle': 'On the Kindle', dropped: 'Dropped' };
const VIA_LABELS = { email: 'emailed', usb: 'copied by USB', store: 'bought on Amazon', web: 'Send to Kindle web' };

const ui = { open: new Set(), free: {}, busy: {}, err: {}, sendBox: new Set(), nasQuery: '', haveQuery: '', picked: new Set(), covers: {}, batch: null, groups: new Set() };

const books = () => (Array.isArray(data.kindleBooks) ? data.kindleBooks : (data.kindleBooks = []));
// Whoever gets their books as PDF links has no part in this panel, nor do their requests (booklinks.js).
const family = () => (data.connections || []).filter((c) => c.isFamily && routeOf(c) !== 'pdf-link');
function reader() {
  const id = data.prefs.kindleForId;
  return family().find((c) => c.id === id) || family().find((c) => c.kindleEmail) || family()[0] || null;
}
const readerName = () => reader()?.name || 'the';
const possessive = (n) => (n === 'the' ? 'the' : `${n}'s`);

function loadIndex() { try { return JSON.parse(localStorage.getItem(INDEX_KEY) || 'null'); } catch (e) { return null; } }
function saveIndex(idx) { try { localStorage.setItem(INDEX_KEY, JSON.stringify(idx)); } catch (e) { /* too big for this device: kept in memory */ } ui.index = idx; }
const nasIndex = () => ui.index || (ui.index = loadIndex());

// The one NAS file that is certainly this book (best format first), or null: only then is it used without asking.
const FORMATS = ['epub', 'azw3', 'azw', 'mobi'];
function certainNasMatch(req) {
  const idx = nasIndex();
  if (!idx || !titleKey(req.title)) return null;
  if (ui.tidiedFor !== idx) {
    const tidy = tidyBooks(idx.items.map((it) => ({ id: it.path, title: it.title || it.name, author: it.author || '', series: '', seriesOrder: '', path: it.path })), [], (data.books || []).map((b) => b.author).filter(Boolean));
    ui.tidyIndex = idx.items.map((it) => { const t = tidy.get(it.path); return { it, title: t?.title || it.title || it.name, author: t?.author ?? it.author ?? '', series: t?.series || '' }; });
    ui.tidiedFor = idx;
  }
  const hits = ui.tidyIndex.filter((x) => FORMATS.includes(x.it.ext) && x.author && sameBook(req, x));
  // Without an author in the request, only a title one author has.
  if (!hits.length || (!req.author && new Set(hits.map((h) => authorKey(h.author))).size > 1)) return null;
  return hits.sort((a, b) => FORMATS.indexOf(a.it.ext) - FORMATS.indexOf(b.it.ext))[0].it;
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const words = (s) => norm(s).split(' ').filter((w) => w.length >= 3 && !['the', 'and', 'series', 'book', 'books', 'complete'].includes(w));

// NAS files that look like this request: every title word that matches scores, an author word adds a little.
function nasMatches(req) {
  const idx = nasIndex();
  if (!idx || !req.title) return [];
  const tw = words(req.title), aw = words(req.author);
  if (!tw.length) return [];
  return idx.items.map((it) => {
    const hay = ` ${norm(`${it.title} ${it.name} ${it.folder}`)} `;
    const hits = tw.filter((w) => hay.includes(` ${w}`)).length;
    const auth = aw.filter((w) => norm(`${it.author} ${it.folder}`).includes(w)).length;
    return { it, score: hits / tw.length + (auth ? 0.2 : 0) };
  }).filter((m) => m.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, 8).map((m) => m.it);
}

// The deliveries that would make sending this again a duplicate: the same NAS file, or the same title, already
// on this reader's Kindle.
function alreadyOnKindle(req) {
  return books().filter((b) => b.forId === req.forId && (b.deliveries || []).length
    && (b.id === req.id || (req.nasPath && b.nasPath === req.nasPath) || sameBook(req, b)));
}
// Every NAS file whose book is on the Kindle, including the duplicate copies a batch left out (otherPaths).
const onKindlePaths = () => new Set(books().filter((b) => (b.deliveries || []).length).flatMap((b) => [b.nasPath, ...(b.otherPaths || [])]).filter(Boolean));
const topFolder = (path) => (String(path || '').includes('/') ? path.split('/')[0] : '');

// ---- rendering -----------------------------------------------------------------------------------------

function readerHtml() {
  const kids = family();
  if (!kids.length) {
    return `<div class="settings-note">Add the reader as a family member first, on <span class="inline-goto-link" data-goto-tab="family" data-goto-target="#family-kids-strip">Family</span>.</div>`;
  }
  const r = reader();
  const editChip = connectionChipHtml(r).replace('data-open-connection=', 'data-open-edit data-open-connection=');
  const addr = r.kindleEmail
    ? `Send-to-Kindle address <b>${escapeHtml(r.kindleEmail)}</b> &middot; change it on ${editChip}`
    : `<b>No Send-to-Kindle address yet.</b> Click ${editChip} to add it (step 2 of the setup below says where to find it).`;
  return `<div class="sync-row" style="align-items:flex-start;flex-wrap:wrap;gap:8px;">
<span style="font-size:12px;">Books for</span>${connectionPickerHtml('kindle-for', 'Choose…', '', { value: r.id, filter: (c) => family().includes(c) })}
<span class="settings-note" style="margin:0;">${addr}</span></div>`;
}

function formHtml() {
  const r = reader();
  return `<div class="settings-note" style="margin:6px 0 0;">Quickest: type the title in <span class="inline-goto-link" data-goto-tab="media" data-goto-target="#books-search">Books</span> and press <b>Log</b>.</div>
<details class="settings-subgroup" id="kindle-new"${ui.newOpen ? ' open' : ''}><summary>Log with more detail</summary><div class="kindle-form sync-row" style="flex-wrap:wrap;align-items:flex-start;gap:6px;margin-top:8px;">
<input type="text" autocomplete="off" class="tag-add-input" id="kindle-new-title" placeholder="Book title (or series)" style="flex:2 1 200px;">
<input type="text" autocomplete="off" class="tag-add-input" id="kindle-new-author" placeholder="Author (if known)" list="book-authors" style="flex:1 1 140px;">${bookListsHtml()}
${connectionPickerHtml('kindle-new-by', 'Who asked?', '', { value: r?.id || '', suggestedIds: family().map((c) => c.id) })}
<select id="kindle-new-source" class="mini" title="How the request came in">${SOURCES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
<input type="date" id="kindle-new-date" value="${todayStr()}" class="mini">
<button class="add-btn" type="button" id="kindle-new-add">Log request</button></div></details>`;
}

function statusBadge(b) {
  return `<span class="task-context kindle-status kindle-${escapeHtml(b.status)}">${escapeHtml(STATUS_LABELS[b.status] || b.status)}</span>`;
}

function deliveryLine(d) {
  return `${escapeHtml(VIA_LABELS[d.via] || d.via)} ${escapeHtml(d.at || '')}${d.format ? ` as ${escapeHtml(d.format)}` : ''}${d.to ? ` to ${escapeHtml(d.to)}` : ''}`;
}

// Few characters is no fault in a poem, a short piece or a book of pictures, so that alone is a question.
const onlyShort = (c) => !c?.ok && (c?.problems || []).length === 1 && /^Almost no text/.test(c.problems[0]);
function checkHtml(p) {
  const c = p.check || {};
  if (c.ok === undefined) return `<span class="settings-note" style="margin:0;">${escapeHtml(formatBytes(p.size || 0))}</span>`;
  if (onlyShort(c)) return `<b>Very short</b> <span class="settings-note" style="margin:0;">${(c.chars || 0).toLocaleString('en-GB')} characters &middot; ${escapeHtml(formatBytes(p.size || 0))}. Fine for a poem or a picture book; otherwise look at the file first.</span>${(c.warnings || []).length ? `<ul class="kindle-check-list">${c.warnings.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>` : ''}`;
  const head = c.ok
    ? `<span class="kindle-ok">&#10003; Well-formed</span>`
    : `<span class="kindle-bad">&#9888; Problems found</span>`;
  const list = [...(c.problems || []).map((x) => `<li class="kindle-bad">${escapeHtml(x)}</li>`), ...(c.warnings || []).map((x) => `<li>${escapeHtml(x)}</li>`)].join('');
  return `${head} <span class="settings-note" style="margin:0;">${(c.chars || 0).toLocaleString('en-GB')} characters in ${c.chapters || 0} sections &middot; ${escapeHtml(formatBytes(p.size || 0))}${p.converted ? ' &middot; converted to EPUB' : ''}</span>${list ? `<ul class="kindle-check-list">${list}</ul>` : ''}`;
}

function preparedHtml(b) {
  const p = b.prepared;
  if (!p) return '';
  const dupes = alreadyOnKindle(b);
  return `<div class="kindle-prepared">
${coverHtml(b, 'div')}
<div class="kindle-prepared-info">
<div><b>${escapeHtml(p.title || '(no title in the book)')}</b>${p.author ? ` &mdash; ${escapeHtml(p.author)}` : ''}</div>
<div class="settings-note" style="margin:2px 0;">${escapeHtml(p.fileName || '')}${b.nasPath ? ` &middot; from ${escapeHtml(b.nasPath)}` : ''}${b.gutenbergId ? ` &middot; <a href="https://www.gutenberg.org/ebooks/${escapeHtml(String(b.gutenbergId))}" target="_blank" rel="noopener">Project Gutenberg #${escapeHtml(String(b.gutenbergId))}</a>` : ''}</div>
<div>${checkHtml(p)}</div>
${p.sample ? `<blockquote class="kindle-sample">${escapeHtml(p.sample.slice(0, 500))}&hellip;</blockquote>` : ''}
${dupes.length && b.status !== 'on-kindle' ? `<div class="kindle-bad" style="font-size:12px;">Already on the Kindle: ${dupes.map((d) => (d.deliveries || []).map(deliveryLine).join('; ')).join('; ')}.</div>` : ''}
${p.fileId ? `<div class="sync-row" style="align-items:flex-start;gap:6px;margin-top:4px;">
<button class="sync-btn sm inline" type="button" data-kindle-send="${b.id}">Send to Kindle&hellip;</button>
<button class="sync-btn sm inline" type="button" data-kindle-download="${b.id}">Download EPUB</button>
</div>` : ''}
<div data-kindle-send-box="${b.id}"></div>
</div></div>`;
}

// The book's own cover from the file server, else the one Open Library has for it.
function coverHtml(b, tag = 'span') {
  const id = b.prepared?.coverId || '';
  const web = !id && b.imageUrl ? ` style="background-image:url('${escapeHtml(encodeURI(b.imageUrl))}')"` : '';
  return `<${tag} class="kindle-cover" data-kindle-cover="${escapeHtml(id)}"${web}>${id || web ? '' : '<span>No cover</span>'}</${tag}>`;
}

function finderHtml(b) {
  if (!ui.open.has(b.id) || b.status === 'on-kindle') return '';
  const idx = nasIndex();
  const matches = nasMatches(b);
  const onK = onKindlePaths();
  const nas = !idx
    ? `<div class="settings-note">The NAS library hasn't been read on this device yet: <button class="sync-btn sm inline" type="button" data-kindle-index>Read the NAS library</button></div>`
    : matches.length
      ? matches.map((it) => `<div class="kindle-match"><span>${escapeHtml(it.path)}</span> <span class="settings-note" style="margin:0;">${escapeHtml(it.ext.toUpperCase())} &middot; ${escapeHtml(formatBytes(it.size))}${onK.has(it.path) ? ' &middot; already on the Kindle' : ''}</span> <button class="sync-btn sm inline" type="button" data-kindle-prepare="${b.id}" data-kindle-path="${escapeHtml(it.path)}">Use this</button></div>`).join('')
      : `<div class="settings-note">Nothing on the NAS matches "${escapeHtml(b.title)}".</div>`;
  const free = ui.free[b.id];
  const freeHtml = free
    ? (free.length ? free.map((r) => `<div class="kindle-match"><span>${escapeHtml(r.title)}</span> <span class="settings-note" style="margin:0;">${escapeHtml(r.authors.join(', '))} &middot; ${escapeHtml(r.languages.join(', '))}</span> <button class="sync-btn sm inline" type="button" data-kindle-free-use="${b.id}" data-kindle-gid="${escapeHtml(String(r.id))}">Use this</button></div>`).join('')
      : '<div class="settings-note">No free public-domain copy found (only out-of-copyright books are there).</div>')
    : '';
  const q = encodeURIComponent([b.title, b.author].filter(Boolean).join(' '));
  return `<div class="kindle-finder">
<div class="kindle-finder-head">On your NAS</div>${nas}
<div class="kindle-finder-head">Elsewhere</div>
<div class="sync-row" style="align-items:flex-start;gap:6px;flex-wrap:wrap;">
<button class="sync-btn sm inline" type="button" data-kindle-free="${b.id}" title="Project Gutenberg: free, public-domain books only">Free classic?</button>
<a class="sync-btn sm inline" href="https://www.amazon.co.uk/s?k=${q}&i=digital-text" target="_blank" rel="noopener" title="Buy the Kindle edition; at checkout choose to deliver it to their Kindle">Buy for Kindle</a>
<a class="sync-btn sm inline" href="https://standardebooks.org/ebooks?query=${q}" target="_blank" rel="noopener" title="Standard Ebooks: free, carefully produced public-domain books">Standard Ebooks</a>
</div>${freeHtml}
${ui.busy[b.id] ? `<div class="sync-status">${escapeHtml(ui.busy[b.id])}</div>` : ''}
${ui.err[b.id] ? `<div class="sync-status kindle-bad">${escapeHtml(ui.err[b.id])}</div>` : ''}
</div>`;
}

function requestRowHtml(b) {
  const by = (data.connections || []).find((c) => c.id === b.requestedById);
  const paper = hardCopies(b);
  const src = (SOURCES.find(([v]) => v === b.source) || [])[1] || b.source || '';
  return `<div class="mail-row kindle-row" data-kindle-row="${b.id}" style="flex-wrap:wrap;align-items:flex-start;">
<div style="flex:1 1 260px;min-width:0;">
<div><b>${escapeHtml(b.title)}</b>${b.author ? ` &mdash; ${escapeHtml(b.author)}` : ''}${b.series ? ` <span class="settings-note" style="margin:0;display:inline;">${escapeHtml(b.series)}${b.seriesOrder ? ` #${escapeHtml(b.seriesOrder)}` : ''}</span>` : ''} ${statusBadge(b)}</div>
<div class="settings-note" style="margin:2px 0;display:flex;gap:6px;align-items:center;flex-wrap:wrap;">${by ? connectionChipHtml(by) : ''}<span>${escapeHtml(src)} &middot; ${escapeHtml(b.requestedAt || '')}</span>${(b.deliveries || []).map((d) => `<span>&middot; ${deliveryLine(d)}</span>`).join('')}${b.source === 'message' && b.notes ? `<span>&middot; "${escapeHtml(b.notes.slice(0, 120))}"</span>` : ''}${b.status !== 'on-kindle' && alreadyOnKindle(b).length ? '<span class="kindle-bad">&middot; already on the Kindle</span>' : ''}${paper.length ? `<span>&middot; hard copy:</span>${paper.map((x) => bookChipHtml(x)).join('')}` : ''}</div>
</div>
<div class="sync-row" style="align-items:flex-start;gap:4px;flex:0 0 auto;">
${b.status !== 'on-kindle' ? `<button class="mini-task-btn" type="button" data-kindle-find="${b.id}">${ui.open.has(b.id) ? 'Hide' : 'Find&hellip;'}</button>` : ''}
<button class="mini-task-btn" type="button" data-kindle-edit-book="${b.id}">Edit</button>
<select class="mini" data-kindle-mark="${b.id}" title="Record a book that got onto the Kindle some other way"><option value="">Got there another way&hellip;</option><option value="store">Bought on Amazon</option><option value="usb">Copied by USB</option><option value="web">Send to Kindle web</option><option value="pdf-link">Send a PDF link instead</option></select>
${b.status !== 'dropped' && b.status !== 'on-kindle' ? `<button class="mini-task-btn" type="button" data-kindle-drop="${b.id}" title="No longer wanted">Drop</button>` : ''}
<span class="del-x" data-kindle-remove="${b.id}" title="Remove">&times;</span>
</div>
<div style="flex:1 1 100%;">${finderHtml(b)}${b.status !== 'on-kindle' || ui.open.has(b.id) ? preparedHtml(b) : ''}</div>
</div>`;
}

// ---- what's on the Kindle: covers, under their series or author ------------------------------------------------

const seriesSort = (a, b) => (parseFloat(a.seriesOrder) || 999) - (parseFloat(b.seriesOrder) || 999) || a.title.localeCompare(b.title, 'en', { numeric: true });
// Three or more of a series share a heading, then three or more by an author; the rest are together at the end.
function shelfGroups(list) {
  const by = (keyOf) => { const m = new Map(); list.forEach((b) => { const k = keyOf(b); if (k) m.set(k, (m.get(k) || 0) + 1); }); return m; };
  const series = by((b) => seriesKey(b.series)), authors = by((b) => (series.get(seriesKey(b.series)) >= 3 ? '' : authorKey(b.author)));
  const groups = new Map();
  list.forEach((b) => {
    const sk = seriesKey(b.series), ak = authorKey(b.author);
    const [key, name] = sk && series.get(sk) >= 3 ? [`s:${sk}`, b.series] : ak && authors.get(ak) >= 3 ? [`a:${ak}`, tidyAuthor(b.author)] : ['other', 'Other books'];
    if (!groups.has(key)) groups.set(key, { key, name, list: [] });
    groups.get(key).list.push(b);
  });
  return [...groups.values()].sort((x, y) => (x.key === 'other') - (y.key === 'other') || x.name.localeCompare(y.name));
}

function haveHtml(onK) {
  const q = norm(ui.haveQuery);
  const list = onK.filter((b) => !q || norm(`${b.title} ${b.author} ${b.series || ''} ${b.nasPath}`).includes(q));
  const groups = shelfGroups(list);
  const tile = (b) => (ui.open.has(b.id)
    ? `<div class="kindle-grid-open"><button class="mini-task-btn" type="button" data-kindle-find="${b.id}">Close</button>${requestRowHtml(b)}</div>`
    : `<button type="button" class="kindle-tile" data-kindle-row="${b.id}" data-kindle-find="${b.id}" title="${escapeHtml((b.deliveries || []).map((d) => `${VIA_LABELS[d.via] || d.via} ${d.at || ''}`).join('; '))}">${coverHtml(b)}<b>${b.series && b.seriesOrder ? `${escapeHtml(b.seriesOrder)}. ` : ''}${escapeHtml(b.title)}</b><small>${escapeHtml(b.author || '')}${hardCopies(b).length ? ' &middot; hard copy too' : ''}</small></button>`);
  // Only an open group is drawn: a full Kindle is a couple of hundred covers.
  const body = groups.map((g) => {
    const open = !!q || groups.length === 1 || ui.groups.has(g.key);
    return `<details class="kindle-shelf" data-kindle-shelf="${escapeHtml(g.key)}"${open ? ' open' : ''}><summary><b>${escapeHtml(g.name)}</b> <span class="settings-note" style="margin:0;">${g.list.length}</span></summary>${open ? `<div class="kindle-grid">${g.list.sort(seriesSort).map(tile).join('')}</div>` : ''}</details>`;
  }).join('');
  return `<input type="search" autocomplete="off" class="tag-add-input" id="kindle-have-search" placeholder="Search title, author or series" value="${escapeHtml(ui.haveQuery)}">
${body || `<div class="empty">${onK.length ? 'Nothing matches.' : 'Nothing recorded yet.'}</div>`}`;
}

// ---- record a converted batch (home-agent/ebooks/batch.py) ---------------------------------------------------
// Its output folder holds state.json (every book, with its NAS path) and covers/. Only those are read; the books
// themselves go to Amazon through Send to Kindle on the web.

const batchFolder = (path) => topFolder(path) || '(top level)';

function batchPlan() {
  const { state } = ui.batch;
  const r = reader();
  const have = onKindlePaths();
  const same = (x) => `${norm(x.title)}|${norm(x.author)}`;
  // By the file's own title too: the one shown here may since have been tidied.
  const haveBooks = new Set(books().filter((b) => b.forId === r?.id && (b.deliveries || []).length).flatMap((b) => [same(b), b.prepared ? same(b.prepared) : '']));
  const plan = { fresh: [], known: 0, problems: [] };
  Object.entries(state).forEach(([path, x]) => {
    if (x.kind === 'ready') { if (have.has(path) || haveBooks.has(same(x))) plan.known += 1; else plan.fresh.push({ path, ...x }); }
    else if (x.kind !== 'duplicates') plan.problems.push({ path, ...x });
  });
  return plan;
}

function batchHtml() {
  const pick = `<div class="sync-row" style="align-items:flex-start;gap:6px;flex-wrap:wrap;"><label class="sync-btn sm inline">Choose the converted folder&hellip;<input type="file" id="kindle-batch-folder" webkitdirectory style="display:none;"></label><span class="sync-status" id="kindle-batch-status">${escapeHtml(ui.batchMsg || '')}</span>${ui.batchTidy ? `<span class="inline-goto-link" data-goto-tab="family" data-goto-target="#books-tidy">${escapeHtml(ui.batchTidy)}</span>` : ''}</div>
<div class="settings-note">After uploading a batch to <a href="https://www.amazon.co.uk/sendtokindle" target="_blank" rel="noopener">Send to Kindle</a>, choose its folder here. Only the list and covers are read, not the books.</div>`;
  if (!ui.batch) return pick;
  const { fresh, known, problems } = batchPlan();
  const groups = new Map();
  fresh.forEach((x) => { const g = batchFolder(x.path); groups.set(g, (groups.get(g) || 0) + 1); });
  const n = fresh.filter((x) => !ui.batch.off.has(batchFolder(x.path))).length;
  return `${pick}
<div style="font-size:13px;margin-top:6px;"><b>${fresh.length} new</b>${known ? `, ${known} already recorded` : ''}${problems.length ? `, ${problems.length} not ready` : ''}. Untick any folder you haven't uploaded yet.</div>
<div class="kindle-lib">${[...groups.entries()].map(([g, c]) => `<label class="kindle-lib-row" style="padding-left:0;"><input type="checkbox" data-kindle-batch-group="${escapeHtml(g)}" ${ui.batch.off.has(g) ? '' : 'checked'}> <span>${escapeHtml(g)}</span> <span class="settings-note" style="margin:0;">${c}</span></label>`).join('')}</div>
${problems.length ? `<details class="kindle-folder"><summary>Not ready (${problems.length})</summary>${problems.map((x) => `<div class="kindle-lib-row"><span>${escapeHtml(x.path)}</span> <span class="settings-note" style="margin:0;">${escapeHtml((x.notes || []).join('; '))}</span></div>`).join('')}</details>` : ''}
<button class="sync-btn sm inline" type="button" data-kindle-batch-go ${n && !ui.batch.busy ? '' : 'disabled'}>Record ${n} as on ${escapeHtml(possessive(readerName()))} Kindle</button>`;
}

async function loadBatch(files) {
  const all = [...files];
  const depth = (f) => f.webkitRelativePath.split('/').length;
  const list = all.filter((f) => f.name === 'state.json').sort((a, b) => depth(a) - depth(b))[0];
  ui.batch = null;
  ui.batchMsg = '';
  if (!list) ui.batchMsg = "That folder has no state.json: choose the converter's output folder.";
  else {
    try {
      const state = JSON.parse(await list.text());
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('not a book list');
      const root = list.webkitRelativePath.slice(0, -'state.json'.length);
      const covers = new Map(all.filter((f) => f.webkitRelativePath.startsWith(`${root}covers/`)).map((f) => [f.webkitRelativePath.slice(root.length), f]));
      ui.batch = { state, covers, off: new Set(), busy: false };
    } catch (err) { ui.batchMsg = `Couldn't read state.json: ${err.message || err}`; }
  }
  renderKindle();
}

// Covers can be megabytes each; 240px wide is plenty for a tile.
async function smallCover(file) {
  const bmp = await createImageBitmap(file);
  const w = Math.min(240, bmp.width), h = Math.max(1, Math.round((bmp.height * w) / bmp.width));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', 0.82));
  return new File([blob], 'cover.jpg', { type: 'image/jpeg' });
}

async function recordBatch() {
  const batch = ui.batch;
  const forId = reader()?.id || '';
  const todo = batchPlan().fresh.filter((x) => !batch.off.has(batchFolder(x.path)));
  const dupes = Object.entries(batch.state).filter(([, x]) => x.kind === 'duplicates' && x.same_as);
  const say = (t) => { ui.batchMsg = t; const el = document.getElementById('kindle-batch-status'); if (el) el.textContent = t; };
  batch.busy = true;
  renderKindle();
  let noCover = 0;
  let done = 0;
  let stopped = '';
  for (let i = 0; i < todo.length; i += 1) {
    const x = todo[i];
    say(`Saving ${i + 1} of ${todo.length}\u2026`);
    let coverId = '';
    const file = batch.covers.get(x.thumb);
    if (file) {
      try { coverId = (await uploadAttachment(await smallCover(file))).id || ''; } catch (err) {
        // One unreadable picture is that book's problem; if the server refuses, stop, so the rest keep their covers.
        if (!(err instanceof DOMException)) { stopped = err.message || String(err); break; }
      }
    }
    if (!coverId) noCover += 1;
    books().push(blankKindleBook({
      title: x.title, author: x.author || '', series: x.series || '', seriesOrder: x.series_order || '', forId, source: 'preload', status: 'on-kindle', nasPath: x.path,
      otherPaths: dupes.filter(([, d]) => d.same_as === x.path).map(([p]) => p),
      prepared: { fileId: '', fileName: String(x.out || '').split('/').pop(), size: x.size || 0, coverId, check: {}, sample: '', title: x.title, author: x.author || '', converted: true, preparedAt: new Date().toISOString() },
      deliveries: [{ at: todayStr(), via: 'web', format: 'EPUB' }],
    }));
    done += 1;
    if (done % 25 === 0) queueSave();
  }
  queueSave();
  batch.busy = false;
  const tidied = done ? tidyTitles() : 0;
  const doubts = done ? toCheck().length : 0;
  if (done) { ui.haveOpen = true; refreshShelf(); tidySoon(refreshBoth, true); }
  ui.batchMsg = `Recorded ${done} of ${todo.length}${done ? (noCover ? `, ${noCover} without a cover` : ', all with covers') : ''}.${stopped ? ` Stopped: couldn't save a cover (${stopped.replace(/\.+$/, '')}). Press Record to carry on.` : ''}`;
  ui.batchTidy = tidied || doubts ? `${tidied} titles tidied${doubts ? `, ${doubts} to check` : ''}` : '';
  renderKindle();
}

function libraryHtml() {
  const idx = nasIndex();
  const onK = onKindlePaths();
  const head = `<div class="sync-row" style="align-items:flex-start;gap:6px;flex-wrap:wrap;">
<button class="sync-btn sm inline" type="button" data-kindle-index>${idx ? 'Re-read the NAS library' : 'Read the NAS library'}</button>
<span class="settings-note" style="margin:0;">${idx ? `${idx.items.length} books, read ${escapeHtml(new Date(idx.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}` : 'Not read on this device yet.'}</span>
<span class="sync-status" id="kindle-index-status"></span></div>`;
  if (!idx) return head;
  const q = norm(ui.nasQuery);
  const items = idx.items.filter((it) => (!q || norm(`${it.path}`).includes(q)) && (!ui.onlyMissing || !onK.has(it.path)));
  const groups = new Map();
  items.forEach((it) => { const top = it.folder === '.' ? '(top level)' : it.folder.split('/')[0]; if (!groups.has(top)) groups.set(top, []); groups.get(top).push(it); });
  const picked = ui.picked;
  const body = [...groups.entries()].map(([g, list]) => {
    const on = list.filter((it) => onK.has(it.path)).length;
    return `<details class="kindle-folder"><summary><label><input type="checkbox" data-kindle-pick-folder="${escapeHtml(g)}" ${list.every((it) => picked.has(it.path)) ? 'checked' : ''}> ${escapeHtml(g)}</label> <span class="settings-note" style="margin:0;">${list.length} book${list.length === 1 ? '' : 's'}${on ? `, ${on} on the Kindle` : ''}</span></summary>
${list.map((it) => `<label class="kindle-lib-row"><input type="checkbox" data-kindle-pick="${escapeHtml(it.path)}" ${picked.has(it.path) ? 'checked' : ''}> <span>${escapeHtml(it.path.slice(g === '(top level)' ? 0 : g.length + 1))}</span> <span class="settings-note" style="margin:0;">${escapeHtml(it.ext.toUpperCase())} &middot; ${escapeHtml(formatBytes(it.size))}${onK.has(it.path) ? ' &middot; <b>on the Kindle</b>' : ''}</span></label>`).join('')}
</details>`;
  }).join('');
  return `${head}
<div class="sync-row" style="align-items:flex-start;gap:6px;flex-wrap:wrap;margin-top:6px;">
<input type="search" autocomplete="off" class="tag-add-input" id="kindle-nas-search" placeholder="Filter by title, author or folder" value="${escapeHtml(ui.nasQuery)}" style="flex:1 1 200px;">
<label style="font-size:12px;"><input type="checkbox" id="kindle-only-missing" ${ui.onlyMissing ? 'checked' : ''}> Only what isn't on the Kindle</label>
<button class="sync-btn sm inline" type="button" data-kindle-bulk="request" ${picked.size ? '' : 'disabled'}>Log ${picked.size || ''} as requests</button>
<button class="sync-btn sm inline" type="button" data-kindle-bulk="usb" ${picked.size ? '' : 'disabled'} title="After copying them onto the Kindle by USB">Mark ${picked.size || ''} as copied by USB</button>
</div>
<div class="kindle-lib">${body || '<div class="settings-note">Nothing matches.</div>'}</div>`;
}

// ---- setup checklist --------------------------------------------------------------------------------------

const MYC = 'https://www.amazon.co.uk/hz/mycd/digital-console/contentlist/booksAll/dateDsc';
function setupSteps() {
  const n = readerName();
  const their = possessive(n);
  return [
    { id: 'account', title: `Find out which Amazon account ${their} Kindle is registered to`, body: `On the Kindle: <b>Settings &rarr; Your Account</b> shows the account. Everything sent to the Kindle lands in that account's library, so the next steps are done signed in to that account (it may be the other parent's).
<br><b>Important:</b> Amazon can't add personal documents to an <i>Amazon Kids</i> child profile (<a href="https://www.amazon.co.uk/gp/help/customer/display.html?nodeId=G84RX2PWJ3WAU76K" target="_blank" rel="noopener">Amazon help</a>). Books you email or copy across only show when the Kindle is used without a child profile, or on the main profile. Kindle-store books you buy can be shared into a child profile: <a href="https://parents.amazon.co.uk" target="_blank" rel="noopener">Parent Dashboard</a> &rarr; <b>Content</b> &rarr; search the title &rarr; <b>Add</b> &rarr; switch on for the child.` },
    { id: 'address', title: `Get ${their} Send-to-Kindle email address`, body: `Signed in to that account: <a href="${MYC}" target="_blank" rel="noopener">Manage Your Content and Devices</a> &rarr; <b>Devices</b> &rarr; <b>Kindle</b> &rarr; ${escapeHtml(their)} Kindle. Its email address (ending <code>@kindle.com</code>) is shown there. Then add it to ${escapeHtml(their)} family record: click the name next to "Books for" above.` },
    { id: 'approve', title: 'Approve your Gmail as a sender', body: `Same account: <a href="${MYC}" target="_blank" rel="noopener">Manage Your Content and Devices</a> &rarr; <b>Preferences</b> &rarr; <b>Personal Document Settings</b> &rarr; <b>Approved Personal Document Email List</b> &rarr; <b>Add a new e-mail address</b> &rarr; your Gmail address &rarr; <b>Add Address</b> (<a href="https://www.amazon.co.uk/gp/help/customer/display.html?nodeId=GX9XLEVV8G4DB28H" target="_blank" rel="noopener">Amazon help</a>). Up to 15 senders; mail from anyone else is ignored.` },
    { id: 'nas', title: 'Start the ebook helper on the NAS', body: `It reads the ebook share (read-only), converts MOBI to EPUB and checks each book. The steps are in your <span class="inline-goto-link" data-goto-tab="tasks" data-goto-target="#agent-inbox-panel">agent inbox</span>. Then press <b>Read the NAS library</b> below.` },
    { id: 'test', title: 'Send one test book', body: 'Log a request for <i>Treasure Island</i>, press <b>Find&hellip; &rarr; Free classic? &rarr; Use this</b>, check the cover and sample, then <b>Send to Kindle</b>. With the Kindle on Wi-Fi it appears in its Library within a few minutes. Gmail sending must be allowed in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#gmail-send-toggle">Settings &rarr; Gmail sending</span>.' },
    { id: 'preload', title: 'Preload the starter set', body: `Three ways, all fine for the folders on the NAS:
<ul><li><b>A whole library at once</b>: convert it on the NAS with <code>home-agent/ebooks/batch.py</code>, upload the results at <a href="https://www.amazon.co.uk/sendtokindle" target="_blank" rel="noopener">Send to Kindle</a>, then <span class="inline-goto-link" data-goto-tab="media" data-goto-target="#kindle-batch">record the batch</span>.</li>
<li><b>By email from here</b>: each book is converted to EPUB and goes to the account's cloud library, so it survives a reset and shows on any of the account's Kindles. Limit: 25 files and 50&nbsp;MB per email (<a href="https://www.amazon.co.uk/gp/help/customer/display.html?nodeId=G7NECT4B4ZWHQ8WV" target="_blank" rel="noopener">Amazon help</a>), so tick books below and <b>Log as requests</b>, then send each.</li>
<li><b>By USB cable</b>, quicker for dozens of books: on Windows the Kindle shows as <b>Kindle</b> in File Explorer; open its <b>documents</b> folder and copy the <b>.mobi / .azw3</b> files in (keep each full path under 256 characters, no more than 2,000 files at a time: <a href="https://www.amazon.co.uk/gp/help/customer/display.html?nodeId=TCUBEdEkbIhK07ysFu" target="_blank" rel="noopener">Amazon help</a>). EPUB files copied by cable don't open; MOBI/AZW3 do (Amazon's own page doesn't list them, but they are the Kindle's native formats). These copies live only on that Kindle, not in the cloud. Afterwards tick them below and press <b>Mark as copied by USB</b>.</li></ul>` },
    { id: 'collections', title: 'Sort the books into collections', body: 'Folders don\'t carry over: the Kindle shows one flat library. On the Kindle: <b>Library &rarr; &#8942; (menu) &rarr; Create a collection</b>, name it (e.g. after an author or series folder below), tick its books, <b>Done</b>. Collections of emailed books sync to the account\'s cloud; ones made of USB copies stay on that Kindle. A dozen collections mirroring the top-level folders is plenty.' },
  ];
}

function nextVisitStart() {
  const today = todayStr();
  const t = (data.trips || []).filter((x) => ((x.caWindowId && x.caWindowId !== 'none') || (x.homeStay && (x.homeStay.listingIds || []).length)) && x.startDate && x.startDate >= today)
    .sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
  return t ? t.startDate : '';
}

let taskApi = null;
const stepTask = (id) => (data.tasks || []).find((t) => t.source && t.source.kind === 'kindle setup' && t.source.key === id);

function setupHtml() {
  const steps = setupSteps();
  const due = nextVisitStart();
  const done = steps.filter((s) => stepTask(s.id)?.bucket === 'done').length;
  const missing = steps.filter((s) => !stepTask(s.id)).length;
  return `<details class="settings-subgroup kindle-setup" id="kindle-setup"><summary>Set up ${escapeHtml(possessive(readerName()))} Kindle <span class="settings-note" style="display:inline;margin:0;">${done} of ${steps.length} done</span></summary>
${missing ? `<div class="sync-row" style="align-items:flex-start;gap:6px;margin:6px 0;"><span class="settings-note" style="margin:0;">Due by</span><input type="date" id="kindle-setup-due" class="mini" value="${escapeHtml(due)}"><button class="sync-btn sm inline" type="button" data-kindle-setup-tasks>Add ${missing} step${missing === 1 ? '' : 's'} as tasks</button></div>` : ''}
<ol class="kindle-steps">${steps.map((s) => {
    const t = stepTask(s.id);
    return `<li data-kindle-step="${s.id}"${t?.bucket === 'done' ? ' class="done"' : ''}><div class="kindle-step-title">${t ? `<input type="checkbox" data-kindle-step-done="${escapeHtml(t.id)}" ${t.bucket === 'done' ? 'checked' : ''}> ` : ''}<b>${escapeHtml(s.title)}</b> ${t && taskApi ? taskApi.taskChipHtml(t) : ''}</div><div class="settings-note" style="margin:2px 0 8px;">${s.body}</div></li>`;
  }).join('')}</ol></details>`;
}

const refreshShelf = () => import('./books.js').then((m) => m.renderBooks());
const refreshBoth = () => { renderKindle(); refreshShelf(); };

// ---- main render -----------------------------------------------------------------------------------------

function renderKindle() {
  const host = document.getElementById('kindle-body');
  if (!host) return;
  const r = reader();
  const mine = books().filter((b) => !byLink(b) && (!r || b.forId === r.id || !b.forId));
  const open = mine.filter((b) => b.status === 'requested' || b.status === 'ready').sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
  const onK = mine.filter((b) => b.status === 'on-kindle').sort((a, b) => String((b.deliveries || []).slice(-1)[0]?.at || '').localeCompare(String((a.deliveries || []).slice(-1)[0]?.at || '')));
  const dropped = mine.filter((b) => b.status === 'dropped');
  const count = document.getElementById('kindle-count');
  if (count) count.textContent = mine.length ? `${open.length} to do · ${onK.length} on the Kindle` : '';
  const act = document.activeElement;
  const focusId = act && ['kindle-nas-search', 'kindle-have-search'].includes(act.id) ? act.id : '';
  const focus = focusId ? act.selectionStart : null;
  host.innerHTML = `${readerHtml()}${formHtml()}
<div class="kindle-list">${open.length ? open.map(requestRowHtml).join('') : '<div class="empty">No open requests.</div>'}</div>
<details class="settings-subgroup" id="kindle-have"${ui.haveOpen ? ' open' : ''}><summary>On ${escapeHtml(possessive(readerName()))} Kindle (${onK.length})</summary>${haveHtml(onK)}</details>
<details class="settings-subgroup" id="kindle-batch"${ui.batch || ui.batchOpen ? ' open' : ''}><summary>Record a converted batch</summary>${batchHtml()}</details>
${dropped.length ? `<details class="settings-subgroup"><summary>Dropped (${dropped.length})</summary><div class="kindle-list">${dropped.map(requestRowHtml).join('')}</div></details>` : ''}
<details class="settings-subgroup" id="kindle-nas-library"${ui.libOpen ? ' open' : ''}><summary>Your ebook library on the NAS</summary>${libraryHtml()}</details>
${setupHtml()}`;
  hydratePhotoBackgrounds(host);
  paintCovers(host);
  tidySoon(refreshBoth);
  ui.sendBox.forEach((id) => { const b = byId(id); if (b?.status === 'ready') openSendBox(b); else ui.sendBox.delete(id); });
  if (focusId) { const s = document.getElementById(focusId); if (s) { s.focus(); s.setSelectionRange(focus, focus); } }
}

// A cover is fetched when it scrolls into view: a full Kindle is a couple of hundred of them.
const coverWatches = new WeakMap();
function paintCovers(host) {
  coverWatches.get(host)?.disconnect();
  const coverWatch = new IntersectionObserver((entries) => entries.forEach((en) => {
    if (!en.isIntersecting) return;
    coverWatch.unobserve(en.target);
    paintCover(en.target);
  }), { rootMargin: '200px' });
  coverWatches.set(host, coverWatch);
  host.querySelectorAll('[data-kindle-cover]').forEach((el) => {
    const id = el.dataset.kindleCover;
    if (!id) return;
    if (ui.covers[id]) el.style.backgroundImage = `url("${ui.covers[id]}")`;
    else coverWatch.observe(el);
  });
}

async function paintCover(el) {
  const id = el.dataset.kindleCover;
  try {
    if (!ui.covers[id]) ui.covers[id] = URL.createObjectURL(await fetchAttachment(id));
    el.style.backgroundImage = `url("${ui.covers[id]}")`;
  } catch (e) { el.innerHTML = '<span>Cover unavailable</span>'; }
}

// ---- actions ------------------------------------------------------------------------------------------------

function blankKindleBook(fields) {
  return { id: uid(), title: '', author: '', forId: reader()?.id || '', requestedById: '', requestedAt: todayStr(), source: 'call', status: 'requested', nasPath: '', gutenbergId: '', prepared: null, deliveries: [], notes: '', createdAt: new Date().toISOString(), ...fields };
}

const byId = (id) => books().find((b) => b.id === id);

// Log a request from anywhere (the form, a Telegram message, "next in the series"). `id` makes it safe to repeat.
function addKindleRequest(fields) {
  const there = fields.id && byId(fields.id);
  if (there) return there;
  const b = blankKindleBook(fields);
  books().unshift(b);
  ui.open.add(b.id);
  queueSave();
  renderKindle();
  return b;
}

// Straight on to converting and checking when the book is certainly on the NAS. Sending still waits for you.
async function prepareIfCertain(b) {
  if (byLink(b) || alreadyOnKindle(b).length) return;
  if (!nasIndex()) {
    ui.busy[b.id] = 'Reading the NAS library…'; ui.err[b.id] = '';
    renderKindle();
    try { saveIndex({ at: new Date().toISOString(), items: (await agentRun('ebooks.index', {}, { timeoutMs: 120000 })).items || [] }); } catch (err) { ui.err[b.id] = `Couldn't read the NAS library: ${err.message || err}`; }
    ui.busy[b.id] = '';
    renderKindle();
    if (byId(b.id)?.status !== 'requested' || byLink(b)) return; // dropped, or prepared by hand, meanwhile
  }
  const it = certainNasMatch(b);
  if (it) prepareFrom(b, 'ebooks.prepare', { path: it.path }, { nasPath: it.path, gutenbergId: '' });
}

// A request typed in: the same one again is not logged twice.
function logAndPrepare(fields) {
  const there = books().find((b) => !byLink(b) && b.forId === fields.forId && (b.status === 'requested' || b.status === 'ready') && sameBook(fields, b));
  const b = there || addKindleRequest(fields);
  if (b.status === 'requested' && !ui.busy[b.id]) prepareIfCertain(b);
  return b;
}

// A link request that is to go on a Kindle after all.
function takeOver(b) {
  if (!family().some((c) => c.id === b.forId)) b.forId = reader()?.id || '';
  queueSave();
  revealKindleBook(b.id);
  prepareIfCertain(b);
}

async function readIndex() {
  const st = document.getElementById('kindle-index-status');
  const say = (t) => { const el = document.getElementById('kindle-index-status'); if (el) el.textContent = t; };
  if (st) st.textContent = 'Asking the NAS…';
  try {
    const res = await agentRun('ebooks.index', {}, { timeoutMs: 120000 });
    saveIndex({ at: new Date().toISOString(), items: res.items || [] });
    ui.libOpen = true;
    renderKindle();
    say(`Read ${res.count} books.`);
  } catch (err) {
    say(`Couldn't read the NAS library: ${err.message || err}`);
  }
}

async function prepareFrom(b, verb, args, patch) {
  ui.busy[b.id] = verb === 'ebooks.freeFetch' ? 'Downloading from Project Gutenberg and checking it…' : 'Converting and checking on the NAS (up to a couple of minutes for a MOBI)…';
  ui.err[b.id] = '';
  renderKindle();
  try {
    const p = await agentRun(verb, args, { timeoutMs: 300000 });
    Object.assign(b, patch, {
      status: 'ready',
      prepared: { fileId: p.file?.id || '', fileName: p.filename || p.file?.name || '', size: p.size || p.file?.size || 0, coverId: p.cover?.id || '', check: p.check || {}, sample: p.sample || '', title: p.title || '', author: p.author || '', converted: !!p.converted, preparedAt: new Date().toISOString() },
    });
    if (!b.author && p.author) b.author = p.author;
    queueSave();
    // Nothing to question: the one press left is Send.
    if (b.prepared.fileId && b.prepared.check.ok && !alreadyOnKindle(b).length && (data.connections || []).find((c) => c.id === b.forId)?.kindleEmail) ui.sendBox.add(b.id);
  } catch (err) {
    ui.err[b.id] = `Couldn't prepare it: ${err.message || err}`;
  } finally {
    ui.busy[b.id] = '';
    renderKindle();
  }
}

function openSendBox(b) {
  const box = document.querySelector(`[data-kindle-send-box="${b.id}"]`);
  if (!box || !b.prepared) return;
  const r = (data.connections || []).find((c) => c.id === b.forId) || reader();
  const to = r?.kindleEmail || '';
  const subject = b.prepared.title || b.title;
  const dupes = alreadyOnKindle(b);
  box.innerHTML = `<div class="settings-note kindle-send-confirm">
<div><b>About to send an email from your Gmail.</b></div>
<div><b>To:</b> ${to ? escapeHtml(to) : '<span class="kindle-bad">no Send-to-Kindle address</span>'} ${r ? connectionChipHtml(r).replace('data-open-connection=', 'data-open-edit data-open-connection=') : ''}</div>
<div><b>Subject:</b> ${escapeHtml(subject)}</div>
<div><b>Attachment:</b> ${escapeHtml(b.prepared.fileName)} (${escapeHtml(formatBytes(b.prepared.size || 0))})</div>
${b.prepared.check && !b.prepared.check.ok && !onlyShort(b.prepared.check) ? '<div class="kindle-bad">The check found problems: it may not open on the Kindle.</div>' : ''}
${dupes.length ? `<label class="kindle-bad"><input type="checkbox" data-kindle-resend-ok> It's already on the Kindle; send it again anyway</label>` : ''}
<div class="sync-row" style="align-items:flex-start;gap:6px;margin-top:6px;"><button class="sync-btn sm inline" type="button" data-kindle-send-go="${b.id}">Send</button><button class="sync-btn sm inline" type="button" data-kindle-send-cancel="${b.id}">Cancel</button><span class="sync-status" data-kindle-send-status></span></div></div>`;
}

async function sendNow(b, box) {
  const out = (h) => { const el = box.querySelector('[data-kindle-send-status]'); if (el) el.innerHTML = h; };
  const r = (data.connections || []).find((c) => c.id === b.forId) || reader();
  const to = r?.kindleEmail || '';
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) { out('Add the Send-to-Kindle address first: click the name above. Nothing was sent.'); return; }
  if (alreadyOnKindle(b).length && !box.querySelector('[data-kindle-resend-ok]')?.checked) { out('Tick the box to confirm sending it again. Nothing was sent.'); return; }
  if (!hasGmailSend()) {
    out('Sending needs permission first: turn on "Allow sending email from my Gmail" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#gmail-send-toggle">Settings → Gmail sending</span>, then sign out and back in. Nothing was sent.');
    return;
  }
  if (ui.sending === b.id) return;
  ui.sending = b.id;
  ui.sendBox.delete(b.id); // a redraw must not offer Send again while this one is going
  const btn = box.querySelector('[data-kindle-send-go]');
  btn.disabled = true;
  try {
    if (!isSignedIn()) { out('Signing in to Google…'); await signIn(); }
    if (!(await canAttemptGoogleAction())) { out('Sign in to Google at the top of Overview first. Nothing was sent.'); return; }
    out('Fetching the book…');
    const blob = await fetchAttachment(b.prepared.fileId);
    out('Sending…');
    const subject = b.prepared.title || b.title;
    await sendMessage({ to, subject, body: `${subject}${b.prepared.author ? ` by ${b.prepared.author}` : ''}.\n`, attachment: { filename: b.prepared.fileName || 'book.epub', mimeType: 'application/epub+zip', bytes: new Uint8Array(await blob.arrayBuffer()) } });
    b.deliveries = [...(b.deliveries || []), { at: todayStr(), via: 'email', format: 'EPUB', to }];
    b.status = 'on-kindle';
    queueSave();
    ui.open.delete(b.id);
    renderKindle();
    scrollAndFlash(`[data-kindle-row="${b.id}"]`);
  } catch (err) {
    out(`Couldn't send: ${escapeHtml(err.message || String(err))}. Nothing was sent.`);
  } finally {
    ui.sending = '';
    btn.disabled = false;
  }
}

function addSetupTasks() {
  if (!taskApi) return;
  const due = document.getElementById('kindle-setup-due')?.value || '';
  setupSteps().forEach((s) => {
    if (stepTask(s.id)) return;
    taskApi.captureTask({ title: s.title, due, notes: 'Kindle setup: the how-to is on Media → Kindle books → setup.', source: { kind: 'kindle setup', key: s.id, label: 'Kindle setup' } });
  });
  renderKindle();
}

function bindKindle() {
  const host = document.getElementById('kindle-body');
  if (!host || host.dataset.bound) return;
  host.dataset.bound = '1';
  bindConnPickers();
  bindConnectionChips();
  bindBookChips();
  host.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'kindle-for') { data.prefs.kindleForId = t.value; queueSave(); renderKindle(); return; }
    if (t.id === 'kindle-batch-folder') { loadBatch(t.files); return; }
    if (t.id === 'kindle-only-missing') { ui.onlyMissing = t.checked; ui.libOpen = true; renderKindle(); return; }
    if (t.dataset.kindleBatchGroup !== undefined) { if (t.checked) ui.batch.off.delete(t.dataset.kindleBatchGroup); else ui.batch.off.add(t.dataset.kindleBatchGroup); renderKindle(); return; }
    if (t.dataset.kindleMark !== undefined && t.value) {
      const b = byId(t.dataset.kindleMark);
      if (b && t.value === 'pdf-link') {
        b.supply = 'pdf-link'; b.status = 'requested';
        queueSave(); renderKindle();
        import('./booklinks.js').then((m) => m.revealLinkRequest(b.id));
        return;
      }
      if (b) {
        b.deliveries = [...(b.deliveries || []), { at: todayStr(), via: t.value, format: t.value === 'store' ? 'Kindle' : t.value === 'usb' ? (b.nasPath.split('.').pop() || '').toUpperCase() : 'EPUB' }];
        b.status = 'on-kindle';
        queueSave(); renderKindle();
      }
      return;
    }
    if (t.dataset.kindlePick !== undefined) { if (t.checked) ui.picked.add(t.dataset.kindlePick); else ui.picked.delete(t.dataset.kindlePick); ui.libOpen = true; renderKindle(); return; }
    if (t.dataset.kindlePickFolder !== undefined) {
      const g = t.dataset.kindlePickFolder;
      (nasIndex()?.items || []).filter((it) => (it.folder === '.' ? '(top level)' : it.folder.split('/')[0]) === g).forEach((it) => (t.checked ? ui.picked.add(it.path) : ui.picked.delete(it.path)));
      ui.libOpen = true; renderKindle(); return;
    }
    if (t.dataset.kindleStepDone !== undefined && taskApi) { taskApi.toggleTaskDone(t.dataset.kindleStepDone, t.checked); renderKindle(); }
  });
  host.addEventListener('input', (e) => {
    if (e.target.id === 'kindle-nas-search') { ui.nasQuery = e.target.value; clearTimeout(ui.qTimer); ui.qTimer = setTimeout(renderKindle, 200); }
    if (e.target.id === 'kindle-have-search') { ui.haveQuery = e.target.value; clearTimeout(ui.qTimer); ui.qTimer = setTimeout(renderKindle, 200); }
  });
  host.addEventListener('toggle', (e) => { if (e.target.id === 'kindle-nas-library') ui.libOpen = e.target.open; if (e.target.id === 'kindle-have') ui.haveOpen = e.target.open; if (e.target.id === 'kindle-new') ui.newOpen = e.target.open; if (e.target.id === 'kindle-batch') ui.batchOpen = e.target.open;
    const g = e.target.dataset?.kindleShelf;
    if (g && !ui.haveQuery && e.target.open !== ui.groups.has(g)) { if (e.target.open) ui.groups.add(g); else ui.groups.delete(g); renderKindle(); } }, true);
  host.addEventListener('click', (e) => {
    const el = e.target.closest('button, [data-kindle-remove]');
    if (!el) return;
    const d = el.dataset;
    if (el.id === 'kindle-new-add') {
      const title = document.getElementById('kindle-new-title').value.trim();
      if (!title) { document.getElementById('kindle-new-title').focus(); return; }
      prepareIfCertain(addKindleRequest({ title, author: document.getElementById('kindle-new-author').value.trim(), requestedById: document.getElementById('kindle-new-by').value, source: document.getElementById('kindle-new-source').value, requestedAt: document.getElementById('kindle-new-date').value || todayStr() }));
      return;
    }
    if (d.kindleEditBook) { openKindleEdit(byId(d.kindleEditBook), refreshBoth); return; }
    if (d.kindleFind) { if (ui.open.has(d.kindleFind)) ui.open.delete(d.kindleFind); else ui.open.add(d.kindleFind); renderKindle(); return; }
    if (d.kindleIndex !== undefined) { readIndex(); return; }
    if (d.kindlePrepare) { const b = byId(d.kindlePrepare); if (b) prepareFrom(b, 'ebooks.prepare', { path: d.kindlePath }, { nasPath: d.kindlePath, gutenbergId: '' }); return; }
    if (d.kindleFree) {
      const b = byId(d.kindleFree); if (!b) return;
      ui.busy[b.id] = 'Searching Project Gutenberg…'; ui.err[b.id] = ''; renderKindle();
      agentRun('ebooks.freeSearch', { q: [b.title, b.author].filter(Boolean).join(' ') }, { timeoutMs: 60000 })
        .then((res) => { ui.free[b.id] = res.results || []; })
        .catch((err) => { ui.err[b.id] = `Couldn't search: ${err.message || err}`; })
        .finally(() => { ui.busy[b.id] = ''; renderKindle(); });
      return;
    }
    if (d.kindleFreeUse) { const b = byId(d.kindleFreeUse); if (b) prepareFrom(b, 'ebooks.freeFetch', { id: d.kindleGid }, { gutenbergId: d.kindleGid, nasPath: '' }); return; }
    if (d.kindleSend) { const b = byId(d.kindleSend); if (b) openSendBox(b); return; }
    if (d.kindleSendCancel) { ui.sendBox.delete(d.kindleSendCancel); const box = document.querySelector(`[data-kindle-send-box="${d.kindleSendCancel}"]`); if (box) box.innerHTML = ''; return; }
    if (d.kindleSendGo) { const b = byId(d.kindleSendGo); const box = el.closest('[data-kindle-send-box]'); if (b && box) sendNow(b, box); return; }
    if (d.kindleDownload) {
      const b = byId(d.kindleDownload); if (!b?.prepared?.fileId) return;
      fetchAttachment(b.prepared.fileId).then((blob) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = b.prepared.fileName || 'book.epub';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      }).catch((err) => { ui.err[b.id] = `Couldn't fetch the EPUB: ${err.message || err}`; renderKindle(); });
      return;
    }
    if (d.kindleDrop) { const b = byId(d.kindleDrop); if (b) { b.status = 'dropped'; queueSave(); renderKindle(); } return; }
    if (d.kindleRemove) {
      const b = byId(d.kindleRemove);
      if (b && confirm(`Remove "${b.title}" from the Kindle list?`)) { data.kindleBooks = books().filter((x) => x.id !== b.id); queueSave(); renderKindle(); }
      return;
    }
    if (d.kindleBulk) {
      const idx = nasIndex(); if (!idx) return;
      const r = reader();
      const chosen = idx.items.filter((it) => ui.picked.has(it.path));
      const existing = new Set(books().filter((b) => b.forId === r?.id).map((b) => b.nasPath).filter(Boolean));
      chosen.forEach((it) => {
        let b = books().find((x) => x.forId === r?.id && x.nasPath === it.path);
        if (!b) {
          b = blankKindleBook({ title: it.title || it.name, author: it.author || '', nasPath: it.path, source: 'preload', requestedById: '' });
          books().push(b);
        }
        if (d.kindleBulk === 'usb' && !(b.deliveries || []).some((x) => x.via === 'usb')) {
          b.deliveries = [...(b.deliveries || []), { at: todayStr(), via: 'usb', format: it.ext.toUpperCase() }];
          b.status = 'on-kindle';
        }
      });
      const added = chosen.filter((it) => !existing.has(it.path)).length;
      ui.picked.clear();
      tidyTitles();
      queueSave(); renderKindle();
      const st = document.getElementById('kindle-index-status');
      if (st) st.textContent = d.kindleBulk === 'usb' ? `Marked ${chosen.length} as on the Kindle.` : `Logged ${added} new request${added === 1 ? '' : 's'}.`;
      return;
    }
    if (d.kindleBatchGo !== undefined) { recordBatch(); return; }
    if (d.kindleSetupTasks !== undefined) { addSetupTasks(); }
  });
}

function revealKindleBook(id) {
  const b = byId(id);
  if (!b) return;
  if (byLink(b)) { import('./booklinks.js').then((m) => m.revealLinkRequest(id)); return; }
  if (b.forId && b.forId !== reader()?.id) { data.prefs.kindleForId = b.forId; queueSave(); }
  ui.haveOpen = true;
  ui.haveQuery = '';
  shelfGroups(books().filter((x) => x.status === 'on-kindle' && (!x.forId || x.forId === b.forId))).forEach((g) => { if (g.list.includes(b)) ui.groups.add(g.key); });
  ui.open.add(id);
  renderKindle();
  setTimeout(() => scrollAndFlash(`[data-kindle-row="${id}"]`), 60);
}

function initKindle() {
  if (!Array.isArray(data.kindleBooks)) data.kindleBooks = [];
  bindKindle();
  import('./tasks.js').then((m) => { taskApi = m; m.bindTaskChips(); renderKindle(); }).catch(() => {});
  renderKindle();
}

export { initKindle, renderKindle, revealKindleBook, paintCovers, addKindleRequest, alreadyOnKindle, logAndPrepare, takeOver };
