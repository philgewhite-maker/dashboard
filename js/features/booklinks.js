// The Books panel's one box for a request made to you by phone or message, and the requests answered with a link.
//
// Someone whose books go on a Kindle: Log hands the title to kindle.js, which finds, converts and checks it.
// Someone whose books come as PDFs: the request waits here. You put the file in OneDrive, paste its link, and send the
// reply yourself. The app never looks for the file, opens the link or sends anything by itself.
import { data, queueSave } from '../state.js';
import { escapeHtml, todayStr, scrollAndFlash, hydratePhotoBackgrounds } from '../utils.js';
import { connectionPickerHtml } from '../recordpicker.js';
import { connectionChipHtml, bindConnectionChips } from './connections.js';
import { typedBook } from '../bookask.js';
import { sameBook, onAKindle, kindleChipHtml, bindKindleChips } from '../kindlematch.js';
import { routeOf, byLink, linkRequests, openLinkRequest, oneDriveLink } from '../bookroute.js';

const ui = { forId: '', links: {}, replies: {}, say: {}, sending: new Set(), doneOpen: false };
const person = (id) => (data.connections || []).find((c) => c.id === id);
const byId = (id) => linkRequests().find((k) => k.id === id);
const readers = () => (data.connections || []).filter((c) => c.isFamily && routeOf(c));

// ---- the one box ----

function logFor() {
  const all = readers();
  return all.find((c) => c.id === ui.forId) || all.find((c) => c.id === data.prefs.kindleForId) || all.find((c) => routeOf(c) === 'kindle') || all[0] || null;
}

function renderLogFor() {
  const el = document.getElementById('books-log-for');
  if (!el) return;
  const html = readers().length > 1 ? '<span class="settings-note" style="margin:0;">Log for</span>' + connectionPickerHtml('books-log-who', 'For\u2026', '', { value: logFor()?.id || '', filter: (c) => c.isFamily && routeOf(c) }) : '';
  if (el.dataset.html === html) return;
  el.dataset.html = html;
  el.innerHTML = html;
  hydratePhotoBackgrounds(el);
}

const say = (html) => { const el = document.getElementById('books-log-status'); if (el) el.innerHTML = html; };

async function logTyped(anyway = false) {
  const box = document.getElementById('books-search');
  const want = typedBook(box.value);
  if (!want.title) { box.focus(); return; }
  const who = logFor();
  if (!who) { say('Say how someone gets their books first: <span class="inline-goto-link" data-goto-tab="family" data-goto-target="#family-kids-strip">Family</span>, Edit, Books come.'); return; }
  const pdf = routeOf(who) === 'pdf-link';
  if (!pdf && !anyway) {
    const there = onAKindle().filter((k) => k.forId === who.id && sameBook(want, k));
    if (there.length) { say(`Already on the Kindle: ${there.map((k) => kindleChipHtml(k)).join(' ')} <button class="sync-btn sm inline" type="button" data-books-log-anyway>Log it anyway</button>`); return; }
  }
  box.value = '';
  box.dispatchEvent(new Event('input', { bubbles: true }));
  say('');
  if (pdf) { revealLinkRequest((await addLinkRequest(who.id, want)).id); return; }
  const { logAndPrepare, revealKindleBook } = await import('./kindle.js');
  revealKindleBook(logAndPrepare({ ...want, forId: who.id, requestedById: who.id }).id);
}

// ---- requests answered with a link ----

async function addLinkRequest(forId, fields) {
  const there = openLinkRequest(forId, fields.title);
  if (there) return there;
  const { addKindleRequest } = await import('./kindle.js');
  const b = addKindleRequest({ source: 'call', ...fields, forId, requestedById: forId, supply: 'pdf-link' });
  renderBookLinks();
  return b;
}

const replyFor = (b) => `Hi ${(person(b.forId)?.name || '').split(' ')[0] || 'there'}, here's ${b.title}: ${b.linkUrl}`;

function rowHtml(b) {
  const who = person(b.forId);
  const done = b.status !== 'requested';
  const draft = ui.links[b.id];
  const badge = b.status === 'supplied' ? `Supplied ${escapeHtml(b.linkSentAt || '')}` : b.status === 'dropped' ? 'Dropped' : 'PDF link';
  const reply = b.linkUrl && !done ? `<label class="book-link-reply">Reply<textarea rows="2" data-book-link-reply="${b.id}">${escapeHtml(ui.replies[b.id] ?? replyFor(b))}</textarea></label>
<div class="sync-row book-link-acts">${who?.telegramChatId ? `<button class="add-btn" type="button" data-book-link-send="${b.id}"${ui.sending.has(b.id) ? ' disabled' : ''}>Send to ${escapeHtml(who.name)}</button>` : `<span class="settings-note" style="margin:0;">Not linked to <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#telegramfamily-panel">Telegram</span> yet</span>`}
<button class="sync-btn sm inline" type="button" data-book-link-copy="${b.id}">Copy</button>
<button class="sync-btn sm inline" type="button" data-book-link-done="${b.id}" title="You gave them the link some other way">Already sent it</button></div>` : '';
  return `<div class="book-link-row" data-book-link-row="${b.id}">
<div class="book-link-head"><b>${escapeHtml(b.title)}</b>${b.author ? ` ${escapeHtml(b.author)}` : ''} <span class="task-context">${badge}</span>
<span class="book-link-tools">${done ? `<button class="mini-task-btn" type="button" data-book-link-reopen="${b.id}">Reopen</button>` : `<button class="mini-task-btn" type="button" data-book-link-kindle="${b.id}" title="Send this one to a Kindle instead">Kindle instead</button><button class="mini-task-btn" type="button" data-book-link-drop="${b.id}" title="No longer wanted">Drop</button>`}<span class="del-x" data-book-link-remove="${b.id}" title="Remove">&times;</span></span></div>
<div class="settings-note book-link-who">${who ? connectionChipHtml(who) : ''}<span>${escapeHtml(b.requestedAt || '')}</span>${b.notes ? `<span>&ldquo;${escapeHtml(b.notes.slice(0, 120))}&rdquo;</span>` : ''}</div>
${b.linkUrl ? `<div class="book-link-url"><a href="${escapeHtml(b.linkUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(b.linkUrl)}</a></div>` : ''}
${done ? '' : `<div class="sync-row book-link-acts"><input type="url" autocomplete="off" class="tag-add-input" data-book-link-url="${b.id}" placeholder="${b.linkUrl ? 'Paste a different link' : 'Paste the OneDrive link'}" value="${escapeHtml(draft || '')}"><button class="sync-btn sm inline" type="button" data-book-link-save="${b.id}">Save link</button></div>`}
${reply}
<div class="sync-status" data-book-link-say>${ui.say[b.id] || ''}</div>
</div>`;
}

function renderBookLinks() {
  renderLogFor();
  const el = document.getElementById('books-links');
  if (!el) return;
  const all = linkRequests().slice().sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
  const open = all.filter((b) => b.status === 'requested'), done = all.filter((b) => b.status !== 'requested');
  el.innerHTML = all.length ? `<h3 class="book-link-title">PDF requests${open.length ? ` <span class="count-badge">${open.length}</span>` : ''}</h3>
${open.map(rowHtml).join('') || '<div class="settings-note" style="margin:0;">None waiting.</div>'}
${done.length ? `<details class="settings-subgroup" id="books-links-done"${ui.doneOpen ? ' open' : ''}><summary>Done (${done.length})</summary>${done.map(rowHtml).join('')}</details>` : ''}` : '';
  hydratePhotoBackgrounds(el);
}

function revealLinkRequest(id) {
  const b = byId(id);
  if (!b) return;
  if (b.status !== 'requested') ui.doneOpen = true;
  renderBookLinks();
  setTimeout(() => scrollAndFlash(`[data-book-link-row="${id}"]`), 60);
}

function saveLink(b, text) {
  const url = oneDriveLink(text);
  if (!url) { ui.links[b.id] = text; ui.say[b.id] = 'That isn\'t a OneDrive or SharePoint link. Nothing was saved.'; renderBookLinks(); return; }
  b.linkUrl = url;
  delete ui.links[b.id]; delete ui.replies[b.id];
  ui.say[b.id] = 'Link saved. Open it to check it\'s the right file.';
  queueSave();
  renderBookLinks();
}

function setStatus(b, status) {
  b.status = status;
  if (status === 'supplied') b.linkSentAt = todayStr();
  ui.say[b.id] = '';
  queueSave();
  renderBookLinks();
}

async function send(b) {
  if (ui.sending.has(b.id)) return;
  const text = (ui.replies[b.id] ?? replyFor(b)).trim();
  if (!text.includes(b.linkUrl)) { ui.say[b.id] = 'The link is missing from the reply. Nothing was sent.'; renderBookLinks(); return; }
  ui.sending.add(b.id);
  ui.say[b.id] = 'Sending\u2026';
  renderBookLinks();
  let said = '';
  try {
    const { tellFamily } = await import('./telegramfamily.js');
    await tellFamily(b.forId, text);
    b.status = 'supplied';
    b.linkSentAt = todayStr();
    ui.doneOpen = true;
    said = 'Sent.';
    queueSave();
  } catch (err) {
    said = `Couldn't send: ${escapeHtml(err.message || String(err))}`;
  }
  ui.sending.delete(b.id);
  ui.say[b.id] = said;
  renderBookLinks();
}

function initBookLinks() {
  const panel = document.getElementById('books-panel');
  if (!panel) return;
  bindConnectionChips();
  bindKindleChips();
  panel.addEventListener('input', (e) => {
    const d = e.target.dataset || {};
    if (d.bookLinkUrl) ui.links[d.bookLinkUrl] = e.target.value;
    if (d.bookLinkReply) ui.replies[d.bookLinkReply] = e.target.value;
  });
  panel.addEventListener('change', (e) => { if (e.target.id === 'books-log-who') { ui.forId = e.target.value; say(''); } });
  panel.addEventListener('toggle', (e) => { if (e.target.id === 'books-links-done') ui.doneOpen = e.target.open; }, true);
  panel.addEventListener('keydown', (e) => {
    const id = e.key === 'Enter' && e.target.dataset?.bookLinkUrl;
    if (id && byId(id)) saveLink(byId(id), e.target.value);
  });
  panel.addEventListener('click', (e) => {
    const el = e.target.closest('button, .del-x');
    if (!el) return;
    const d = el.dataset;
    if (el.id === 'books-log-btn') { logTyped(); return; }
    if (d.booksLogAnyway !== undefined) { logTyped(true); return; }
    const key = Object.keys(d).find((k) => k.startsWith('bookLink'));
    const b = key && byId(d[key]);
    if (!b) return;
    if (key === 'bookLinkSave') saveLink(b, el.closest('.book-link-acts').querySelector('input').value);
    if (key === 'bookLinkSend') send(b);
    if (key === 'bookLinkCopy') navigator.clipboard.writeText(ui.replies[b.id] ?? replyFor(b)).then(() => { ui.say[b.id] = 'Copied.'; renderBookLinks(); }, () => { ui.say[b.id] = 'Couldn\'t copy: select the text instead.'; renderBookLinks(); });
    if (key === 'bookLinkDone') setStatus(b, 'supplied');
    if (key === 'bookLinkDrop') setStatus(b, 'dropped');
    if (key === 'bookLinkReopen') setStatus(b, 'requested');
    if (key === 'bookLinkKindle') {
      b.supply = '';
      queueSave();
      renderBookLinks();
      import('./kindle.js').then((m) => m.takeOver(b));
    }
    if (key === 'bookLinkRemove' && confirm(`Remove the request for "${b.title}"?`)) {
      data.kindleBooks = data.kindleBooks.filter((k) => k !== b);
      queueSave();
      renderBookLinks();
    }
  });
  renderBookLinks();
}

export { initBookLinks, renderBookLinks, addLinkRequest, revealLinkRequest, byLink };
