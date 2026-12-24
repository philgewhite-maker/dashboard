// The Family tab: the kids as the point
// of the view, not an exclusion filter -- they already exist as
// `isFamily: true` connections purely so Dating's own pipeline and
// Overview filter them OUT (state.js's own comment on isFamily). This
// is where they're the reason the tab exists instead.
//
// Editing happens HERE, not via a link to the Dating tab -- confirmed
// live that the Dating tab literally cannot show one: renderConnections()
// builds its entire list from `data.connections.filter(c => !c.isFamily)`
// unconditionally, with none of the "always reveal the person you
// navigated to" bypass expandConnection() already has for an archived/
// faded match. That's not a bug worth patching into Dating's own
// pipeline-shaped UI (stage, reach-out threshold, priority-as-romantic-
// interest -- none of it means anything for a 7-year-old); a kid's own
// card belongs here, scoped to the one thing this tab actually needs
// from it: a date of birth, since Books' "next to read" can't tell one
// child's age from another's without it.
//
// Deliberately thin beyond the strip + Books for now: a full person-
// centric view across tasks/travel/media/Airbnb is real future work,
// not built out here as empty placeholder sections that would look
// broken rather than deliberately deferred.
import { data, queueSave, currentAge, blankConnection } from '../state.js';
import { escapeHtml, avatarHtml, hydratePhotoBackgrounds, bindBackdropClose } from '../utils.js';
import { photoDelete } from '../db.js';
import { ROUTES, routeOf, linkRequests } from '../bookroute.js';
import { initSchoolCalendar, renderSchoolCalendar } from './schoolcalendar.js';

function kidCardHtml(c) {
const age = currentAge(c);
const route = routeOf(c);
const asks = (route === 'pdf-link' ? linkRequests() : (data.kindleBooks || []).filter((k) => k.supply !== 'pdf-link')).filter((k) => k.forId === c.id && (k.status === 'requested' || k.status === 'ready')).length;
const books = asks ? `<span class="inline-goto-link" data-goto-tab="media" data-goto-target="${route === 'pdf-link' ? '#books-links' : '#kindle-panel'}">${asks} book request${asks === 1 ? '' : 's'}</span>` : '';
return `<div class="mail-row" data-family-kid-row="${c.id}">
${avatarHtml(c.photoId, c.name, 'sm')}
<span class="mail-subject">${escapeHtml(c.name)}</span>
${age ? `<span class="settings-note" style="margin:0;">${age.value} yrs</span>` : `<span class="settings-note" style="margin:0;">No date of birth set</span>`}
${books}
<button type="button" class="sync-btn sm book-inline-btn" data-family-edit="${c.id}">Edit</button>
</div>`;
}

export function openFamilyMember(id) { openKidDialog(id); }

function openKidDialog(id) {
const existing = id ? data.connections.find((c) => c.id === id) : null;
const dialog = document.createElement('div');
dialog.className = 'mail-view-backdrop';
dialog.innerHTML = `<div class="mail-view-card" style="max-width:360px;">
<div class="mail-view-subject">${existing ? 'Edit family member' : 'Add a family member'}</div>
<label style="font-size:12px;display:block;margin-bottom:6px;">Name<input type="text" autocomplete="off" class="tag-add-input" data-kid-field="name" value="${escapeHtml(existing?.name || '')}" style="width:100%;display:block;"></label>
<label style="font-size:12px;display:block;margin-bottom:6px;">Date of birth <span class="settings-note" style="display:inline;margin:0;">(what "next to read" matches age against)</span><input type="date" class="tag-add-input" data-kid-field="dob" value="${escapeHtml(existing?.dob || '')}" style="width:100%;display:block;"></label>
<label style="font-size:12px;display:block;margin-bottom:6px;">Email <span class="settings-note" style="display:inline;margin:0;">(where reports like the owner statement are sent)</span><input type="email" autocomplete="off" class="tag-add-input" data-kid-field="email" value="${escapeHtml(existing?.email || '')}" style="width:100%;display:block;"></label>
<label style="font-size:12px;display:block;margin-bottom:6px;">Send-to-Kindle email <span class="settings-note" style="display:inline;margin:0;">(ends @kindle.com; books from Media &rarr; Kindle books go here)</span><input type="email" autocomplete="off" class="tag-add-input" data-kid-field="kindleEmail" value="${escapeHtml(existing?.kindleEmail || '')}" style="width:100%;display:block;"></label>
<label style="font-size:12px;display:block;margin-bottom:6px;">Books come<select class="tag-add-input" data-kid-field="bookRoute" style="width:100%;display:block;">${ROUTES.map(([v, l]) => `<option value="${v}"${v === routeOf(existing) ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
<div class="mail-view-actions">
${existing ? '<button class="sync-btn sm" type="button" data-kid-remove title="Delete this family member">Remove</button>' : ''}
<button class="sync-btn sm" type="button" data-kid-cancel>Cancel</button>
<button class="add-btn" type="button" data-kid-save>${existing ? 'Save' : 'Add'}</button>
</div>
</div>`;
document.body.appendChild(dialog);
const close = () => dialog.remove();
bindBackdropClose(dialog, close);
dialog.querySelector('[data-kid-cancel]').addEventListener('click', close);
const removeBtn = dialog.querySelector('[data-kid-remove]');
if (removeBtn) removeBtn.addEventListener('click', async () => {
// Everything that points at this person is named in the confirm, and
// cleared on removal so nothing is left pointing at someone who no
// longer exists: books they hold go back to "at your home", inventory
// they hold likewise, and a trip's traveller entry keeps its name but
// loses the link.
const books = (data.books || []).filter((b) => b.holderId === existing.id);
const items = (data.inventory || []).filter((i) => i.holderId === existing.id);
const trips = (data.trips || []).filter((t) => (t.people || []).some((p) => p.connectionId === existing.id));
const notes = [];
if (books.length) notes.push(`${books.length} book${books.length === 1 ? '' : 's'} they hold will go back to "at your home"`);
if (items.length) notes.push(`${items.length} inventory item${items.length === 1 ? '' : 's'} they hold will go back to your home`);
if (trips.length) notes.push(`${trips.length} trip${trips.length === 1 ? '' : 's'} will keep their name but lose the link`);
if (!confirm(`Remove "${existing.name}"?${notes.length ? `\n\n${notes.join('.\n')}.` : ''}\n\nThis also deletes their stored photos and cannot be undone.`)) return;
books.forEach((b) => { b.holderId = ''; });
items.forEach((i) => { i.holderId = ''; });
trips.forEach((t) => t.people.forEach((p) => { if (p.connectionId === existing.id) p.connectionId = null; }));
for (const pid of existing.photoIds || []) { try { await photoDelete(pid); } catch (e) { /* already gone */ } }
for (const vid of existing.videoIds || []) { try { await photoDelete(vid); } catch (e) { /* already gone */ } }
data.connections = data.connections.filter((c) => c.id !== existing.id);
queueSave();
renderFamily();
close();
});
dialog.querySelector('[data-kid-save]').addEventListener('click', () => {
const name = dialog.querySelector('[data-kid-field="name"]').value.trim();
const dob = dialog.querySelector('[data-kid-field="dob"]').value.trim();
const email = dialog.querySelector('[data-kid-field="email"]').value.trim();
const kindleEmail = dialog.querySelector('[data-kid-field="kindleEmail"]').value.trim();
const bookRoute = dialog.querySelector('[data-kid-field="bookRoute"]').value;
if (!name) return;
if (existing) {
existing.name = name;
existing.dob = dob;
existing.email = email;
existing.kindleEmail = kindleEmail;
existing.bookRoute = bookRoute;
} else {
data.connections.push({ ...blankConnection({ name, dob, email, isFamily: true }), kindleEmail, bookRoute });
}
queueSave();
renderFamily();
import('./kindle.js').then((m) => m.renderKindle()).catch(() => {});
import('./booklinks.js').then((m) => m.renderBookLinks()).catch(() => {});
close();
});
}

function kidsStripHtml() {
const kids = data.connections.filter((c) => c.isFamily);
return (kids.length ? kids.map(kidCardHtml).join('') : '<div class="empty">No family connections yet — add one below.</div>')
+ '<div class="sync-row" style="margin-top:6px;"><button class="sync-btn sm" type="button" id="family-add-kid-btn">+ Add a family member</button></div>';
}

function renderFamily() {
const strip = document.getElementById('family-kids-strip');
if (strip) {
strip.innerHTML = kidsStripHtml();
hydratePhotoBackgrounds(strip);
strip.querySelectorAll('[data-family-edit]').forEach((btn) => {
btn.addEventListener('click', () => openKidDialog(btn.dataset.familyEdit));
});
const addBtn = document.getElementById('family-add-kid-btn');
if (addBtn) addBtn.addEventListener('click', () => openKidDialog(null));
}
renderSchoolCalendar();
}

function initFamily() {
initSchoolCalendar();
renderFamily();
}

export { initFamily, renderFamily };
