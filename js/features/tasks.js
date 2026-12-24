// A GTD-shaped task system: capture without thinking, decide where things
// belong as a separate deliberate step, then work from context-filtered
// lists.
//
// Two design choices worth knowing:
//
// 1. Filing is available by BOTH drag-and-drop and plain controls. Drag is
//    nicer with a mouse, but HTML5 drag-and-drop is unreliable-to-absent on
//    touch, and this dashboard gets used on a phone constantly — so the
//    dropdowns are the real interface and dragging is an enhancement on top,
//    never the only way to do something.
//
// 2. `bringForward` hides a task from the active lists until its date. That
//    is the point of a tickler: something you genuinely cannot act on until
//    March should not be adding noise in January.
import { safeHref } from '../utils.js';
import { data, queueSave, TASK_BUCKETS, SHOPPING_CONTEXTS, blankTask } from '../state.js';
import { photoDelete } from '../db.js';
import { uid, todayStr, dateStrAdd, escapeHtml, affiliateLink, hydratePhotoBackgrounds, resizeImageToBlob, daysUntil, daysSince, scrollAndFlash, looksLikeUrl, prettyUrl, bindBackdropClose } from '../utils.js';
import { legacyRule, nextOccurrence, describeRule, ruleEditorHtml, readRuleEditor } from '../daterules.js';
import { TASK_KINDS, TASK_MINUTES, TASK_NOISE } from './taskbatches.js';
import { uploadAttachment, storePhoto, deleteAttachment, openAttachment, formatBytes } from '../files.js';

const BUCKET_LABEL = Object.fromEntries(TASK_BUCKETS.map((b) => [b.bucket, b.label]));
// Buckets shown as filing destinations. `done` is reached by ticking a task
// off, not by filing something into it.
const FILING_BUCKETS = TASK_BUCKETS.filter((b) => b.bucket !== 'done' && b.bucket !== 'inbox');

let contextFilter = 'all';
// Free-text filter over the Lists panel: matches a task's title or notes and
// shows its whole tree, ignoring the context filter and the "hidden kinds".
let searchQuery = '';
let showDone = false;
const expandedTasks = new Set();

function taskById(id) { return data.tasks.find((t) => t.id === id); }
function childrenOf(id) { return data.tasks.filter((t) => t.parentId === id); }

// The one place a task's bucket flips to/from 'done' -- both this file's
// own checkbox handler (bindTaskRows) and Planner's quick-close checkbox
// (planner.js) call this, so there's exactly one copy of the logic, not
// two that could drift. Caller is responsible for its own re-render(s)
// and queueSave().
const REPEAT_LABELS = { daily: 'Daily', weekly: 'Weekly', fortnightly: 'Every 2 weeks', monthly: 'Monthly', yearly: 'Yearly' };

// The next date a repeating task is due, strictly after today: counted on
// from its current due date (so a weekly bin day stays on its weekday even
// if ticked a day late), and caught up past today if it was left to lapse.
function nextRepeatDate(due, repeat) {
const today = todayStr();
const step = (from, n) => {
if (repeat === 'daily') return dateStrAdd(from, n);
if (repeat === 'weekly') return dateStrAdd(from, 7 * n);
if (repeat === 'fortnightly') return dateStrAdd(from, 14 * n);
const [y, m, d] = from.split('-').map(Number);
const months = (repeat === 'yearly' ? 12 : 1) * n;
const target = new Date(Date.UTC(y, m - 1 + months, 1));
target.setUTCDate(Math.min(d, new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()));
return target.toISOString().slice(0, 10);
};
const base = due || today;
let k = 1;
let next = step(base, k);
while (next <= today && k < 4000) next = step(base, ++k);
return next;
}

// A task's repeat as a date rule (js/daterules.js): a custom rule
// ('3rd Saturday of the month') or one of the old fixed choices.
function repeatRuleOf(t) {
if (t.repeat === 'custom') return t.repeatRule || null;
return REPEAT_LABELS[t.repeat] ? legacyRule(t.repeat) : null;
}
function repeatLabelOf(t) {
const rule = repeatRuleOf(t);
return rule ? describeRule(rule) : '';
}

function toggleTaskDone(id, done) {
const t = taskById(id);
if (!t) return;
// A repeating task isn't finished by ticking it: it stays on its list with
// the next due date, and a note of when it was last done.
if (done && t.repeat && REPEAT_LABELS[t.repeat]) {
t.due = nextRepeatDate(t.due, t.repeat);
t.lastDoneAt = new Date().toISOString();
return;
}
// A custom rule: the next date the rule gives after today (or after the
// current due date, if it was ticked early), so it stays on its rule.
if (done && t.repeat === 'custom' && t.repeatRule) {
const today = todayStr();
const after = t.due && t.due > today ? t.due : today;
t.due = nextOccurrence(t.repeatRule, after, { anchor: t.due || today }) || t.due;
t.lastDoneAt = new Date().toISOString();
return;
}
if (done) {
t.bucket = 'done';
t.completedAt = new Date().toISOString();
} else {
// Un-ticking has to land somewhere sensible; "next action" is the
// most likely thing you meant, and it's one tap to move it on.
t.bucket = 'next';
t.completedAt = '';
}
}

// One pass over the whole array instead of one filter() PER NODE -- the
// recursive tree render below used to call childrenOf() (a full data.tasks
// scan) once for every task in the tree, which is O(n) work times O(n)
// nodes. Built once per render, threaded through the recursive calls.
function buildChildrenMap() {
const map = new Map();
data.tasks.forEach((t) => {
if (!t.parentId) return;
if (!map.has(t.parentId)) map.set(t.parentId, []);
map.get(t.parentId).push(t);
});
return map;
}

// A task is "dormant" while its bring-forward date is still in the future.
// It stays in the document and in the Scheduled list, but keeps out of the
// lists you work from.
function isDormant(t) {
return !!t.bringForward && daysUntil(t.bringForward) > 0;
}

// Who shows up in Planner's draggable "priority tasks" pool -- mirrors
// isPriorityConnection's shape (connections.js): explicit flags OR a
// derived condition, rather than either alone. Reuses DUE_SOON_DAYS
// (below) rather than a second copy of "7". Recurses into every
// descendant, not just direct children, for "parent of such a task" --
// same no-depth-limit spirit as this file's own tree rendering. Excludes
// done/dormant tasks even if flagged urgent/important: a dormant task
// shouldn't clutter the pool just because it's also pinned.
function isPriorityTask(t, childrenMap, seen = new Set()) {
if (t.bucket === 'done' || isDormant(t) || seen.has(t.id)) return false;
seen.add(t.id);
const dueSoon = !!t.due && daysUntil(t.due) <= DUE_SOON_DAYS;
const startingSoon = !!t.startDate && daysUntil(t.startDate) <= 2;
if (t.urgent || t.important || dueSoon || startingSoon) return true;
const kids = childrenMap ? (childrenMap.get(t.id) || []) : childrenOf(t.id);
return kids.some((k) => isPriorityTask(k, childrenMap, seen));
}

// Kinds of task that live in data.tasks but really belong to another
// feature: shopping items (the Shopping view is a filter over tasks carrying
// a SHOPPING_CONTEXTS context) and the project a Trip or a Business idea
// creates. Kept off the main lists by default so they don't bury the real
// to-dos -- each has an "Also show" toggle -- EXCEPT when anything in that
// project is due within DUE_SOON_DAYS (overdue included): an action needed
// this week belongs on the list you work from, whichever feature made it.
// Judged by the ROOT task, so a trip's subtasks go wherever the trip goes.
const OTHER_KINDS = [
{ key: 'trip', label: 'Trips', test: (t) => t.source?.kind === 'trip' },
{ key: 'idea', label: 'Business ideas', test: (t) => t.source?.kind === 'business idea' },
{ key: 'shopping', label: 'Shopping', test: (t) => (t.contexts || []).some((c) => SHOPPING_CONTEXTS.includes(c)) },
];
const DUE_SOON_DAYS = 7;
const shownKinds = new Set();

function rootOf(t, byId) {
const seen = new Set();
let cur = t;
while (cur.parentId && !seen.has(cur.id)) {
seen.add(cur.id);
const parent = byId.get(cur.parentId);
if (!parent) break;
cur = parent;
}
return cur;
}

function otherKindOf(t, byId) {
const root = rootOf(t, byId);
const hit = OTHER_KINDS.find((k) => k.test(root)) || OTHER_KINDS.find((k) => k.test(t));
return hit ? hit.key : null;
}

// Built once per render rather than per row -- the due-soon check has to
// look through every descendant, which per row would be O(n^2).
//
// contextMatchRoots does the same walk-up-to-root-and-mark trick as
// dueSoonRoots, for the same reason: renderLists() only ever filters
// ROOT tasks (parentId === null), with matching descendants shown nested
// underneath via taskRowHtml's own recursion. Without this, a subtask
// carrying the picked context but whose PARENT doesn't would never be
// reachable at all -- its root fails matchesContext and never gets past
// the first line of isListed, so the subtask never gets its own chance
// to render either. Confirmed live as the exact "Office (2)" pill vs. an
// empty list bug: renderContextFilter()'s own count loops over every
// task regardless of parentId, so it keeps counting a subtask the list
// below has no path to ever show.
function visibilityContext() {
const byId = new Map(data.tasks.map((t) => [t.id, t]));
const dueSoonRoots = new Set();
const contextMatchRoots = new Set();
const searchRoots = new Set();
data.tasks.forEach((t) => {
if (searchQuery && `${t.title || ''} ${t.notes || ''}`.toLowerCase().includes(searchQuery)) searchRoots.add(rootOf(t, byId).id);
if (t.bucket !== 'done' && t.due && daysUntil(t.due) <= DUE_SOON_DAYS) dueSoonRoots.add(rootOf(t, byId).id);
if (contextFilter !== 'all' && contextFilter !== 'none' && (t.contexts || []).includes(contextFilter)) contextMatchRoots.add(rootOf(t, byId).id);
});
return { byId, dueSoonRoots, contextMatchRoots, searchRoots };
}

function isListed(t, vis) {
if (searchQuery) return vis.searchRoots.has(t.id);
if (!matchesContext(t) && !vis.contextMatchRoots.has(t.id)) return false;
// Picking a specific context is a deliberate filter: show whatever has it.
if (contextFilter !== 'all' && contextFilter !== 'none') return true;
const kind = otherKindOf(t, vis.byId);
return !kind || shownKinds.has(kind) || vis.dueSoonRoots.has(rootOf(t, vis.byId).id);
}

function matchesContext(t) {
if (contextFilter === 'all') return true;
if (contextFilter === 'none') return (t.contexts || []).length === 0;
return (t.contexts || []).includes(contextFilter);
}

// ---- rendering pieces ----

// readOnly drops the remove-x/add-select controls -- for a display-only
// surface like Planner's task cards, which show context but don't edit it.
function contextChipsHtml(t, { readOnly = false } = {}) {
const chips = (t.contexts || []).map((c) => `<span class="task-context">${escapeHtml(c)}${readOnly ? '' : `<span class="tag-x" data-ctx-remove="${t.id}" data-ctx-name="${escapeHtml(c)}">&times;</span>`}</span>`).join('');
if (readOnly) return chips ? `<span class="task-contexts">${chips}</span>` : '';
const available = data.taskContexts.filter((c) => !(t.contexts || []).includes(c));
const adder = available.length
? `<select class="task-ctx-add" data-ctx-add="${t.id}">
<option value="">+ context</option>
</select>`
: '';
return `<span class="task-contexts">${chips}${adder}</span>`;
}

// The choices are put in when the box is first touched: written into every row they were most of the panel's elements.
function fillContextChoices(e) {
const sel = e.target instanceof Element ? e.target.closest('[data-ctx-add]') : null;
if (!sel || sel.options.length > 1) return;
const t = taskById(sel.dataset.ctxAdd);
if (t) data.taskContexts.filter((c) => !(t.contexts || []).includes(c)).forEach((c) => sel.add(new Option(c, c)));
}

// n/m completion count for a task's direct+indirect children -- factored
// out so Planner's task cards call the exact same thing taskRowHtml does
// below, rather than re-deriving the count a second way.
function childCountHtml(t, childrenMap) {
const kids = childrenMap ? (childrenMap.get(t.id) || []) : childrenOf(t.id);
if (!kids.length) return '';
const doneKids = kids.filter((k) => k.bucket === 'done').length;
return `<span class="task-kidcount">${doneKids}/${kids.length}</span>`;
}

function dateBadgeHtml(t) {
if (t.bucket === 'done') return '';
const repeatLabel = repeatLabelOf(t);
const repeatChip = repeatLabel ? ` <span class="task-badge" title="Repeats: ticking it done moves the due date on">&#8635; ${escapeHtml(repeatLabel)}</span>` : '';
if (t.due) {
const dn = daysUntil(t.due);
const cls = dn < 0 ? 'overdue' : dn <= 2 ? 'soon' : '';
const text = dn < 0 ? `${-dn}d overdue` : dn === 0 ? 'Due today' : `due in ${dn}d`;
return `<span class="task-badge ${cls}">${text}</span>${repeatChip}`;
}
if (isDormant(t)) return `<span class="task-badge dormant">back ${escapeHtml(t.bringForward)}</span>`;
return '';
}

// A share with no title of its own falls back to its raw link
// (sharetarget.js's composeTask) -- shown here as something readable
// rather than 300 characters of URL, same as media.js's own displayTitle
// does for the identical case. The REAL link still opens from "Open
// reference" once expanded (taskDetailHtml) or the Inbox card's own
// Open link (renderInbox) -- this only ever affects what text is shown.
function displayTaskTitle(t) {
const title = t.title || '(untitled)';
return looksLikeUrl(title) ? prettyUrl(title) : title;
}

function taskRowHtml(t, depth = 0, childrenMap) {
const kids = childrenMap ? (childrenMap.get(t.id) || []) : childrenOf(t.id);
const openDetail = expandedTasks.has(t.id);
return `<div class="task-row${t.bucket === 'done' ? ' done' : ''}${isDormant(t) ? ' dormant' : ''}" data-task-row="${t.id}" style="--depth:${depth};">
<div class="task-main">
<input type="checkbox" class="task-check" data-task-done="${t.id}" ${t.bucket === 'done' ? 'checked' : ''}>
<span class="task-title" data-task-expand="${t.id}">${escapeHtml(displayTaskTitle(t))}</span>
${childCountHtml(t, childrenMap)}
${dateBadgeHtml(t)}
${contextChipsHtml(t)}
<span class="del-x" style="opacity:1;" data-task-del="${t.id}">&times;</span>
</div>
${openDetail ? taskDetailHtml(t) : ''}
${kids.map((k) => taskRowHtml(k, depth + 1, childrenMap)).join('')}
</div>`;
}

// createdAt has always been stamped on capture, but was never actually
// shown anywhere — for a task landing on the dashboard from Claude, "when
// was this written" is exactly the context missing without it.
function createdAtHtml(t) {
if (!t.createdAt) return '';
const d = new Date(t.createdAt);
if (isNaN(d)) return '';
return `<div class="task-source">Created ${escapeHtml(d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</div>`;
}

// One row per attachment. The name is a button rather than a link because
// the bytes may not be local yet — it fetches (or reads the cache) and then
// hands the browser a download.
//
// An image attachment (most commonly a photo/screenshot shared straight
// into a Task via Capture Inbox's "Attach to a Task") also gets a real
// thumbnail, not just a filename -- confirmed live pain point: a shared
// screenshot showed up as a bare text link with no visual preview at
// all. `a.id` is already a storePhoto() id regardless of how the
// attachment arrived (storePhoto uploads through the exact same
// endpoint uploadAttachment does, id and all -- see files.js), the same
// id-space t.photoIds' own gallery just below already resolves through
// hydratePhotoBackgrounds/photoFallback, so this reuses that unchanged
// rather than a new image-loading path.
function attachmentsHtml(t) {
const rows = (t.attachments || []).map((a) => {
const isImage = (a.type || '').startsWith('image/');
return `<div class="attach-row">
${isImage ? `<span class="thumb-img attach-thumb" data-photo-bg="${escapeHtml(a.id)}"></span>` : ''}
<button class="attach-name" type="button" data-attach-open="${t.id}" data-attach-id="${escapeHtml(a.id)}" title="Download ${escapeHtml(a.name || 'attachment')}">${escapeHtml(a.name || 'attachment')}</button>
<span class="attach-size">${escapeHtml(formatBytes(a.size))}</span>
<span class="tag-x" data-attach-remove="${t.id}" data-attach-id="${escapeHtml(a.id)}" title="Remove">&times;</span>
</div>`;
}).join('');
return `<div class="task-attachments">
<div class="attach-head">Attachments <span class="attach-hint">any file — synced to your other devices</span></div>
${rows}
<div class="attach-actions">
<label class="file-btn" for="task-attach-${t.id}">+ Attach a file</label>
<input type="file" id="task-attach-${t.id}" multiple style="display:none;" data-task-attach-add="${t.id}">
<span class="sync-status" data-attach-status="${t.id}"></span>
</div>
</div>`;
}

// "Part of" used to be a plain <select> listing EVERY other task's title
// as an <option> -- reported directly as "the widest ever dropdown...
// contains EVERYTHING unfiltered": a native <select>'s own open-dropdown
// width is set by its longest option, and with potentially hundreds of
// tasks as candidates (no search, no limit) that's exactly what it became.
// Same trigger+search-panel shape connections.js's own connectionPickerHtml
// already established for "pick one of a potentially large list" -- see
// the CSS comment (style.css) for why this is a SEPARATE set of classes
// rather than a reuse of .conn-picker's.
function taskPickerRowHtml(task) {
return `<button type="button" class="task-picker-row" data-task-picker-value="${escapeHtml(task.id)}" data-task-picker-search="${escapeHtml((task.title || '').toLowerCase())}">
<span>${escapeHtml(task.title || '(untitled)')}</span>
</button>`;
}

function taskPickerListHtml(forTaskId) {
// Same exclusion the old <select> already applied: not itself, and not
// anything already filed under it (which would make it its own ancestor).
const candidates = data.tasks.filter((o) => o.id !== forTaskId && o.parentId !== forTaskId);
const nothingRow = '<button type="button" class="task-picker-row" data-task-picker-value="" data-task-picker-search="">\n<span>— nothing —</span>\n</button>';
return nothingRow + candidates.map(taskPickerRowHtml).join('');
}

function taskPickerHtml(t) {
const current = t.parentId ? taskById(t.parentId) : null;
const label = current ? escapeHtml(current.title || '(untitled)') : '— nothing —';
// The hidden input carries the SAME data-task-field/data-task-id pair the
// old <select> did -- bindTaskRows()'s existing [data-task-field] change
// handler (cycle guard, renderTasks, queueSave) picks it up unchanged,
// nothing about that wiring needed to move.
return `<div class="task-picker" data-task-picker-for="${escapeHtml(t.id)}">
<input type="hidden" data-task-field="parentId" data-task-id="${escapeHtml(t.id)}" value="${escapeHtml(t.parentId || '')}">
<button type="button" class="task-picker-trigger" data-task-picker-trigger><span>${label}</span></button>
<div class="task-picker-panel" hidden>
<input type="text" class="task-picker-search" placeholder="Search…" autocomplete="off">
<div class="task-picker-list" data-task-picker-list>${taskPickerListHtml(t.id)}</div>
</div>
</div>`;
}

// Delegated once on document -- every task-picker is rebuilt wholesale on
// every render (bindTaskRows re-binds [data-task-field] each time, same as
// it always did), so binding individual elements would mean re-binding
// after every single render, same reasoning bindTaskChips/bindConnPickers
// already settled on. Selecting a row only sets the hidden input's value
// and dispatches 'change' -- the existing handler does the cycle-guard,
// re-render and save, so the fresh re-render already shows the right
// label and a closed panel; nothing else needs updating here.
let taskPickersBound = false;
function bindTaskPickers() {
if (taskPickersBound) return;
taskPickersBound = true;
document.addEventListener('click', (e) => {
const trigger = e.target.closest('[data-task-picker-trigger]');
if (trigger) {
const wrap = trigger.closest('.task-picker');
const panel = wrap.querySelector('.task-picker-panel');
const wasOpen = !panel.hidden;
document.querySelectorAll('.task-picker-panel').forEach((p) => { p.hidden = true; });
panel.hidden = wasOpen;
if (!panel.hidden) {
const search = panel.querySelector('.task-picker-search');
search.value = '';
panel.querySelectorAll('.task-picker-row').forEach((r) => { r.hidden = false; });
search.focus();
}
return;
}
const row = e.target.closest('.task-picker-row');
if (row) {
const wrap = row.closest('.task-picker');
const hidden = wrap.querySelector('input[type="hidden"]');
hidden.value = row.dataset.taskPickerValue || '';
hidden.dispatchEvent(new Event('change', { bubbles: true }));
return;
}
if (!e.target.closest('.task-picker-panel')) {
document.querySelectorAll('.task-picker-panel').forEach((p) => { p.hidden = true; });
}
});
document.addEventListener('input', (e) => {
if (!e.target.classList.contains('task-picker-search')) return;
const query = e.target.value.toLowerCase().trim();
const list = e.target.closest('.task-picker-panel').querySelector('.task-picker-list');
list.querySelectorAll('.task-picker-row').forEach((r) => {
r.hidden = query.length > 0 && !r.dataset.taskPickerSearch.includes(query);
});
});
document.addEventListener('keydown', (e) => {
if (e.key !== 'Escape') return;
const openPanel = document.querySelector('.task-picker-panel:not([hidden])');
if (openPanel) openPanel.hidden = true;
});
}

function taskDetailHtml(t) {
const photos = (t.photoIds || []).map((id, i) => `<div class="gallery-thumb"><span class="thumb-img" data-photo-bg="${escapeHtml(id)}"></span><span class="tag-x" data-task-photo-remove="${t.id}" data-photo-idx="${i}">&times;</span></div>`).join('');
return `<div class="task-detail">
<label class="full">Title<input type="text" autocomplete="off" data-task-field="title" data-task-id="${t.id}" value="${escapeHtml(t.title)}"></label>
<label class="full">Notes<textarea rows="2" data-task-field="notes" data-task-id="${t.id}">${escapeHtml(t.notes || '')}</textarea></label>
<div class="task-detail-grid">
<label>List<select data-task-field="bucket" data-task-id="${t.id}">
${TASK_BUCKETS.map((b) => `<option value="${b.bucket}"${b.bucket === t.bucket ? ' selected' : ''}>${escapeHtml(b.label)}</option>`).join('')}
</select></label>
<label>Due<input type="date" data-task-field="due" data-task-id="${t.id}" value="${escapeHtml(t.due || '')}"></label>
<label>Bring forward<input type="date" data-task-field="bringForward" data-task-id="${t.id}" value="${escapeHtml(t.bringForward || '')}"></label>
<label title="Ticking it done moves the due date on and keeps the task, instead of finishing it">Repeats<select data-task-field="repeat" data-task-id="${t.id}"><option value="">Never</option>${Object.entries(REPEAT_LABELS).map(([k, label]) => `<option value="${k}"${t.repeat === k ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('')}<option value="custom"${t.repeat === 'custom' ? ' selected' : ''}>Custom rule…</option></select></label>
<label>Part of${taskPickerHtml(t)}</label>
<label title="Roughly how long it takes, so short ones can be batched">Takes<select data-task-field="estMins" data-task-id="${t.id}"><option value="">Not set</option>${TASK_MINUTES.map((m) => `<option value="${m.value}"${String(t.estMins ?? '') === String(m.value) ? ' selected' : ''}>${escapeHtml(m.label)}</option>`).join('')}</select></label>
<label title="What kind of work it is, for batching (deploy steps, research, calls...)">Kind<select data-task-field="kind" data-task-id="${t.id}"><option value="">Not set</option>${TASK_KINDS.map((k) => `<option value="${k.value}"${t.kind === k.value ? ' selected' : ''}>${escapeHtml(k.label)}</option>`).join('')}</select></label>
<label title="Whether it needs quiet, or makes noise -- with guests in, neither fits">Noise<select data-task-field="noise" data-task-id="${t.id}"><option value="">Either</option>${TASK_NOISE.map((n) => `<option value="${n.value}"${t.noise === n.value ? ' selected' : ''}>${escapeHtml(n.label)}</option>`).join('')}</select></label>
</div>
${t.repeat === 'custom' ? `<div class="task-repeat-rule">Repeats ${ruleEditorHtml(t.repeatRule, `task-${t.id}`)}${t.due ? '' : ' <span class="settings-note" style="margin:0;">Set a due date for the first one.</span>'}</div>` : ''}
<label class="full">Reference link (OneNote, doc, anything)<input type="text" autocomplete="off" placeholder="https://…" data-task-field="link" data-task-id="${t.id}" value="${escapeHtml(t.link || '')}"></label>
${t.link ? `<a class="task-link" href="${escapeHtml(safeHref(affiliateLink(t.link)))}" target="_blank" rel="noopener">Open reference &#8599;</a>` : ''}
${t.source ? `<div class="task-source">From ${escapeHtml(t.source.kind)}: ${t.source.url ? `<a href="${escapeHtml(safeHref(affiliateLink(t.source.url)))}" target="_blank" rel="noopener">${escapeHtml(t.source.label)}</a>${originLinkHtml(t) ? ' ' + originLinkHtml(t) : ''}` : originLinkHtml(t) ? originLinkHtml(t) : t.source.ideaId ? `<span class="inline-goto-link" data-goto-tab="business" data-goto-target="[data-idea-row='${escapeHtml(t.source.ideaId)}']" title="Open the idea on the Business tab">${escapeHtml(t.source.label)}</span>` : t.source.recipeId ? `<span class="inline-goto-link" data-goto-tab="menu" data-goto-target="[data-recipe-row='${escapeHtml(t.source.recipeId)}']" title="Open the recipe on the Menu tab">${escapeHtml(t.source.label)}</span>` : escapeHtml(t.source.label)}</div>` : ''}
${createdAtHtml(t)}
<div class="task-photos">${photos}<label class="gallery-add" for="task-photo-${t.id}">+</label>
<input type="file" id="task-photo-${t.id}" accept="image/*" multiple style="display:none;" data-task-photo-add="${t.id}"></div>
${attachmentsHtml(t)}
<button class="todo-add-btn" type="button" data-task-addsub="${t.id}">+ Subtask</button>
<button class="todo-add-btn" type="button" data-ask-telegram="task" data-ask-telegram-task="${t.id}" title="Ask a family member about this via Telegram">Ask via Telegram</button>
${notionPanel.html(t)}
</div>`;
}

// notionplan.js imports from here, so it registers its renderer rather than
// being imported back — same one-way pattern as the contacts picker.
let notionPanel = { html: () => '', bind: () => {} };
function setNotionPanel(html, bind) { notionPanel = { html, bind }; }

// ---- the three panels ----

function renderCapture() {
const el = document.getElementById('task-contexts-list');
if (!el) return;
el.innerHTML = data.taskContexts.map((c) => `<span class="tag-chip">${escapeHtml(c)}<span class="tag-x" data-delctx="${escapeHtml(c)}">&times;</span></span>`).join('')
+ '<input type="text" autocomplete="off" class="tag-add-input" id="new-context-input" placeholder="+ add context">';
el.querySelectorAll('[data-delctx]').forEach((x) => {
x.addEventListener('click', () => {
const name = x.dataset.delctx;
const inUse = data.tasks.filter((t) => (t.contexts || []).includes(name)).length;
if (inUse && !confirm(`Remove the "${name}" context? It is on ${inUse} task${inUse === 1 ? '' : 's'}, and will be taken off ${inUse === 1 ? 'it' : 'them'}.`)) return;
data.taskContexts = data.taskContexts.filter((c) => c !== name);
// Leaving the context on tasks would show a chip you can no longer
// filter by or re-add, so strip it everywhere.
data.tasks.forEach((t) => { t.contexts = (t.contexts || []).filter((c) => c !== name); });
renderTasks();
queueSave();
});
});
const input = el.querySelector('#new-context-input');
input.addEventListener('keydown', (e) => {
if (e.key !== 'Enter') return;
e.preventDefault();
const name = input.value.trim();
if (!name || data.taskContexts.some((c) => c.toLowerCase() === name.toLowerCase())) { input.value = ''; return; }
data.taskContexts.push(name);
renderTasks();
queueSave();
});
}

// Shared by a task row's × and an Inbox card's Discard: same cleanup either
// way -- subtasks, local photos, and server-side attachments, which would
// otherwise be stranded with nothing pointing at them.
async function confirmDeleteTask(id) {
const t = taskById(id);
if (!t) return;
const kids = childrenOf(t.id);
const msg = kids.length
? `Delete "${t.title}" and its ${kids.length} subtask${kids.length === 1 ? '' : 's'}?`
: `Delete "${t.title}"?`;
if (!confirm(msg)) return;
const doomed = [t.id, ...kids.map((k) => k.id)];
for (const doomedId of doomed) {
const task = taskById(doomedId);
for (const pid of (task?.photoIds || [])) await photoDelete(pid);
// Best-effort: a failure here must not block the delete.
for (const a of (task?.attachments || [])) {
try {
await deleteAttachment(a.id);
await photoDelete(a.id);
} catch (err) {
console.error(`Couldn't delete attachment "${a.name}" from the server:`, err);
}
}
}
data.tasks = data.tasks.filter((x) => !doomed.includes(x.id));
renderTasks();
queueSave();
}

// The allocation workspace: everything still in the Inbox, each with a
// one-tap route to a bucket, plus drop zones for mouse users.
// Inbox cards file straight from here with no expand step, unlike
// taskRowHtml's row (one tap from taskDetailHtml's own createdAt/source/
// Open-reference) -- so this is the only place a just-captured, not-yet-
// triaged item's provenance is visible at all. Confirmed gap: a bare-
// link share with no title showed nothing here to go on except "from
// share" and the same raw URL already shown (badly) as the title -- no
// when, no clue what page it actually was, until after it had already
// been filed and expanded.
// WF6: link a feature-created task back to the record that made it. The creators don't store the record id on
// task.source; the records point at the task (trip.taskId, order.taskId, offer.taskId), so look them up in reverse.
// The chip helpers live in travel.js/aporders.js, which import this file, so they are loaded dynamically in initTasks;
// until then trips and AP orders return '' and the plain label shows.
const originChips = {};
function originLinkHtml(t) {
if (!t || !t.source || !t.id) return '';
if (t.source.kind === 'trip' && originChips.tripChipHtml) {
const trip = (data.trips || []).find((x) => x.taskId === t.id);
if (trip) return originChips.tripChipHtml(trip);
}
if (originChips.apOrderChipHtml) {
const order = (data.apOrders || []).find((o) => o.taskId === t.id);
if (order) return originChips.apOrderChipHtml(order);
}
const offer = (data.switchOffers || []).find((o) => o.taskId === t.id);
if (offer) return `<span class="inline-goto-link" data-goto-tab="finances" data-goto-target="[data-switch-offer='${escapeHtml(offer.id)}']" title="Open this offer on Finances">${escapeHtml(offer.bank)}</span>`;
if (t.source.kind === 'child arrangement' && t.source.windowId) {
return `<span class="inline-goto-link" data-goto-tab="family" data-goto-target="[data-ca-window='${escapeHtml(t.source.windowId)}']" title="Open this visit window on Family">${escapeHtml(t.source.label || 'Visit window')}</span>`;
}
if (t.source.kind === 'kindle setup') {
return `<span class="inline-goto-link" data-goto-tab="media" data-goto-target="[data-kindle-step='${escapeHtml(t.source.key || '')}']" title="Open this step on Media → Kindle books">Kindle setup</span>`;
}
if (t.source.kind === 'dead void') {
const voids = document.getElementById('occ-dead-voids');
const target = voids && !voids.hidden ? '#occ-dead-voids' : '#letting-occupancy-section';
return `<span class="inline-goto-link" data-goto-tab="property" data-goto-target="${target}" title="Open the dead voids on Property">Dead void</span>`;
}
return '';
}
function inboxMetaHtml(t) {
const bits = [];
if (t.createdAt) {
const d = new Date(t.createdAt);
if (!isNaN(d)) bits.push(escapeHtml(d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })));
}
if (t.source) {
const label = t.source.label && t.source.label !== t.title ? t.source.label : t.source.kind;
const origin = originLinkHtml(t);
bits.push(t.source.url ? `<a href="${escapeHtml(safeHref(affiliateLink(t.source.url)))}" target="_blank" rel="noopener">${escapeHtml(label)}</a>${origin ? ' ' + origin : ''}` : (origin || escapeHtml(label)));
}
return bits.length ? `<div class="alloc-source">${bits.join(' · ')}</div>` : '';
}

function renderInbox() {
const el = document.getElementById('task-inbox');
const inbox = data.tasks.filter((t) => t.bucket === 'inbox');
document.getElementById('inbox-count').textContent = inbox.length ? `${inbox.length} to file` : 'empty';
if (inbox.length === 0) {
el.innerHTML = '<div class="empty">Inbox clear. Anything you capture lands here to be filed.</div>';
return;
}
el.innerHTML = `<div class="alloc-grid">
<div class="alloc-cards">
${inbox.map((t) => { const titleIsUrl = looksLikeUrl(t.title); return `<div class="alloc-card" draggable="true" data-alloc-card="${t.id}">
<div class="alloc-title">${titleIsUrl
? `<a href="${escapeHtml(safeHref(affiliateLink(t.title)))}" target="_blank" rel="noopener">${escapeHtml(prettyUrl(t.title))} &#8599;</a>`
: escapeHtml(t.title || '(untitled)')}</div>
${t.notes ? `<div class="alloc-notes">${escapeHtml(t.notes)}</div>` : ''}
<details class="inbox-edit"><summary>Edit</summary>
<label>Title<input type="text" autocomplete="off" class="settings-input" data-inbox-field="title" data-inbox-id="${t.id}" value="${escapeHtml(t.title || '')}"></label>
<label>Notes<textarea class="settings-input" rows="2" data-inbox-field="notes" data-inbox-id="${t.id}">${escapeHtml(t.notes || '')}</textarea></label>
<label>Due<input type="date" class="settings-input" data-inbox-field="due" data-inbox-id="${t.id}" value="${escapeHtml(t.due || '')}"></label>
</details>
${(t.photoIds || []).length ? `<div class="alloc-photo"><span class="thumb-img" data-photo-bg="${escapeHtml(t.photoIds[0])}"></span></div>` : ''}
${!titleIsUrl && t.link ? `<a class="task-link" href="${escapeHtml(safeHref(affiliateLink(t.link)))}" target="_blank" rel="noopener">Open reference &#8599;</a>` : ''}
${inboxMetaHtml(t)}
<div class="alloc-controls">
<select data-alloc-bucket="${t.id}">
<option value="">File to…</option>
${FILING_BUCKETS.map((b) => `<option value="${b.bucket}">${escapeHtml(b.label)}</option>`).join('')}
</select>
${contextChipsHtml(t)}
${titleIsUrl ? `<button class="mini-task-btn" type="button" data-alloc-resolve="${t.id}" title="Try to look up a real title for this link">&#10024; Resolve title</button>` : ''}
<button class="del-x" type="button" data-alloc-discard="${t.id}" title="Delete this outright, without filing it anywhere">Discard</button>
</div>
</div>`; }).join('')}
</div>
<div class="alloc-targets">
${FILING_BUCKETS.map((b) => `<div class="alloc-target" data-drop-bucket="${b.bucket}">
<strong>${escapeHtml(b.label)}</strong>
<span>${escapeHtml(b.hint)}</span>
</div>`).join('')}
</div>
</div>`;
hydratePhotoBackgrounds(el);
bindAllocation(el);
// Editing in place: the card is draggable, which stops text being selected
// or the cursor placed in a field inside it, so dragging is switched off
// while a field has focus.
el.querySelectorAll('[data-inbox-field]').forEach((input) => {
const card = input.closest('[data-alloc-card]');
input.addEventListener('focus', () => { if (card) card.draggable = false; });
input.addEventListener('blur', () => { if (card) card.draggable = true; });
input.addEventListener('change', () => {
const t = taskById(input.dataset.inboxId);
if (!t) return;
const field = input.dataset.inboxField;
t[field] = field === 'title' ? (input.value.trim() || t.title) : input.value;
queueSave();
if (field === 'title') {
const titleEl = card && card.querySelector('.alloc-title');
if (titleEl && !looksLikeUrl(t.title)) titleEl.textContent = t.title;
}
});
});
}

function renderLists() {
const el = document.getElementById('task-lists');
const childrenMap = buildChildrenMap();
const vis = visibilityContext();
const active = data.tasks.filter((t) => t.bucket !== 'inbox' && t.parentId === null);
const sections = TASK_BUCKETS.filter((b) => b.bucket !== 'inbox').map((b) => {
if (b.bucket === 'done' && !showDone) return '';
let items = active.filter((t) => t.bucket === b.bucket && isListed(t, vis));
// Dormant items live in their own section rather than cluttering the
// list you actually work from.
if (b.bucket !== 'done') items = items.filter((t) => !isDormant(t));
if (items.length === 0) return '';
items = [...items].sort((a, b2) => {
const ad = a.due ? daysUntil(a.due) : Infinity;
const bd = b2.due ? daysUntil(b2.due) : Infinity;
return ad - bd;
});
return `<div class="task-section">
<h3>${escapeHtml(b.label)} <span class="task-section-count">${items.length}</span></h3>
${items.map((t) => taskRowHtml(t, 0, childrenMap)).join('')}
</div>`;
}).filter(Boolean).join('');

const dormant = data.tasks.filter((t) => t.bucket !== 'done' && isDormant(t) && isListed(t, vis));
const dormantHtml = dormant.length ? `<div class="task-section">
<h3>Scheduled to surface <span class="task-section-count">${dormant.length}</span></h3>
${dormant.sort((a, b) => daysUntil(a.bringForward) - daysUntil(b.bringForward)).map((t) => taskRowHtml(t, 0, childrenMap)).join('')}
</div>` : '';

el.innerHTML = (sections + dormantHtml) || '<div class="empty">Nothing filed yet — capture something above, then file it from the Inbox.</div>';
hydratePhotoBackgrounds(el);
bindTaskRows(el);
}

function renderTasks() {
renderCapture();
renderContextFilter();
renderInbox();
renderLists();
// Shopping is a filtered view over this same task data, rendered by a
// separate module — dynamic import rather than a static one, since
// shopping.js already imports captureTask/revealTask from here and a
// static import back would be circular.
import('./shopping.js').then((m) => m.refreshShopping());
}

function renderContextFilter() {
const el = document.getElementById('task-filter');
if (!el) return;
const counts = {};
data.tasks.forEach((t) => {
if (t.bucket === 'done' || t.bucket === 'inbox' || isDormant(t)) return;
(t.contexts || []).forEach((c) => { counts[c] = (counts[c] || 0) + 1; });
});
const chip = (value, label, count, title = '') => `<button class="overview-chip${contextFilter === value ? ' active' : ''}" data-ctx-filter="${escapeHtml(value)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(label)}${count === undefined ? '' : ` (${count})`}</button>`;
const vis = visibilityContext();
const kindCounts = {};
data.tasks.forEach((t) => {
if (t.parentId || t.bucket === 'done' || t.bucket === 'inbox') return;
const kind = otherKindOf(t, vis.byId);
if (kind) kindCounts[kind] = (kindCounts[kind] || 0) + 1;
});
const toggles = OTHER_KINDS.filter((k) => kindCounts[k.key]).map((k) => `<button class="overview-chip${shownKinds.has(k.key) ? ' active' : ''}" data-kind-toggle="${k.key}" title="${shownKinds.has(k.key) ? 'Showing' : 'Hidden'} in the lists below except anything due within ${DUE_SOON_DAYS} days — tap to ${shownKinds.has(k.key) ? 'hide' : 'show'} all">${escapeHtml(k.label)} (${kindCounts[k.key]})</button>`).join('');
el.innerHTML = chip('all', 'All', undefined, `Everything except trips, business ideas and shopping, unless something in them is due within ${DUE_SOON_DAYS} days. Use "Also show" to include them all.`)
+ data.taskContexts.map((c) => chip(c, c, counts[c] || 0)).join('')
+ chip('none', 'No context')
+ (toggles ? `<span style="align-self:center;font-size:12px;opacity:0.75;margin-left:8px;">Also show:</span>${toggles}` : '');
el.querySelectorAll('[data-ctx-filter]').forEach((b) => {
b.addEventListener('click', () => {
contextFilter = b.dataset.ctxFilter;
renderContextFilter();
renderLists();
});
});
el.querySelectorAll('[data-kind-toggle]').forEach((b) => {
b.addEventListener('click', () => {
const key = b.dataset.kindToggle;
if (shownKinds.has(key)) shownKinds.delete(key); else shownKinds.add(key);
renderContextFilter();
renderLists();
});
});
}

// ---- event wiring ----

function bindAllocation(root) {
root.querySelectorAll('[data-alloc-bucket]').forEach((sel) => {
sel.addEventListener('change', () => {
fileTask(sel.dataset.allocBucket, sel.value);
});
});
bindContextControls(root);

root.querySelectorAll('[data-alloc-discard]').forEach((btn) => {
btn.addEventListener('click', () => confirmDeleteTask(btn.dataset.allocDiscard));
});
root.querySelectorAll('[data-alloc-resolve]').forEach((btn) => {
btn.addEventListener('click', async () => {
const t = taskById(btn.dataset.allocResolve);
if (!t) return;
btn.disabled = true;
btn.textContent = 'Looking…';
try {
const { resolveUrlTitle } = await import('../ai.js');
const title = await resolveUrlTitle(t.link || t.title);
if (title) { t.title = title; queueSave(); }
else { btn.textContent = 'Nothing found'; return; }
} catch (err) {
console.error("Couldn't resolve title:", err);
btn.textContent = "Couldn't look it up";
return;
}
renderInbox();
});
});

root.querySelectorAll('[data-alloc-card]').forEach((card) => {
card.addEventListener('dragstart', (e) => {
e.dataTransfer.setData('text/plain', card.dataset.allocCard);
e.dataTransfer.effectAllowed = 'move';
card.classList.add('dragging');
});
card.addEventListener('dragend', () => card.classList.remove('dragging'));
});
root.querySelectorAll('[data-drop-bucket]').forEach((zone) => {
zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
zone.addEventListener('dragleave', () => zone.classList.remove('over'));
zone.addEventListener('drop', (e) => {
e.preventDefault();
zone.classList.remove('over');
fileTask(e.dataTransfer.getData('text/plain'), zone.dataset.dropBucket);
});
});
}

// Every task worth offering as "an existing project to add this to" --
// anything already tagged bucket:'project' (the GTD outcome-needing-
// several-actions sense) OR anything that already has children, since a
// task doesn't need the 'project' label to already be acting as a
// parent (the AI-capture "project" step, voicecapture.js, creates one
// without ever setting that bucket). Union, not either alone -- missing
// either source would under-list real candidates.
function projectCandidates(excludeId) {
const childrenMap = buildChildrenMap();
// Reversed: data.tasks is append-order (oldest first), and the project
// you just created a minute ago to hold a batch of captures is almost
// always the one you want filing INTO next, not whichever came first
// ever -- so newest sits at the top of the list and as the select's
// own default, rather than making every filing re-pick it by hand.
return data.tasks.filter((t) => t.id !== excludeId && t.bucket !== 'done'
&& (t.bucket === 'project' || (childrenMap.get(t.id) || []).length > 0))
.reverse();
}

// Filing to the "Projects" bucket used to mean one thing only: tag THIS
// task bucket:'project', no link to anything. That's "this IS a new
// project" -- it said nothing about "this belongs to one that already
// exists", which is what a multi-task capture actually needs and had no
// way to express. Confirmed live: 8 tasks from one Smart-capture
// instruction landed in Inbox with no project to file them under at
// all, because the only filing options were "tag as a new project" or
// an ordinary bucket -- "add to an existing project" wasn't a choice.
function openProjectFileDialog(taskId) {
const t = taskById(taskId);
if (!t) return;
const candidates = projectCandidates(taskId);
const dialog = document.createElement('div');
dialog.className = 'mail-view-backdrop';
dialog.innerHTML = `<div class="mail-view-card" style="max-width:420px;">
<div class="mail-view-subject">File "${escapeHtml(t.title || '(untitled)')}" to Projects</div>
<label class="pending-option">
<input type="radio" name="project-file-mode" value="new" checked>
<span class="pending-option-info">Make this itself a new project</span>
</label>
<label class="pending-option"${candidates.length ? '' : ' style="opacity:0.5;"'}>
<input type="radio" name="project-file-mode" value="existing" ${candidates.length ? '' : 'disabled'}>
<span class="pending-option-info">Add it to an existing project</span>
</label>
<select data-project-pick class="settings-input" ${candidates.length ? '' : 'disabled'} style="margin-top:2px;" ${candidates.length ? '' : 'hidden'}>
${candidates.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.title || '(untitled)')}</option>`).join('')}
</select>
${candidates.length ? '' : '<div class="settings-note" style="margin:4px 0 0;">No existing projects yet -- file one as new first.</div>'}
<div class="mail-view-actions">
<button class="sync-btn sm" type="button" data-project-file-cancel>Cancel</button>
<button class="add-btn" type="button" data-project-file-confirm>File it</button>
</div>
</div>`;
document.body.appendChild(dialog);
const close = () => dialog.remove();
bindBackdropClose(dialog, close);
dialog.querySelector('[data-project-file-cancel]').addEventListener('click', close);
const select = dialog.querySelector('[data-project-pick]');
dialog.querySelectorAll('input[name="project-file-mode"]').forEach((r) => {
r.addEventListener('change', () => { select.hidden = r.value !== 'existing' || !candidates.length; });
});
dialog.querySelector('[data-project-file-confirm]').addEventListener('click', () => {
const mode = dialog.querySelector('input[name="project-file-mode"]:checked')?.value;
if (mode === 'existing' && candidates.length) {
t.parentId = select.value;
// A child's OWN bucket is its actionable status, not "project" --
// matches the "+ Subtask" button's existing convention (line ~554),
// same reasoning: it's now one action inside the project, not the
// project-level outcome itself.
t.bucket = 'next';
} else {
t.bucket = 'project';
t.parentId = null;
}
renderTasks();
queueSave();
close();
});
}

function fileTask(taskId, bucket) {
if (!bucket) return;
const t = taskById(taskId);
if (!t) return;
if (bucket === 'project') {
// Reset synchronously, not left to renderTasks(): that only runs on
// Confirm, so a Cancel would otherwise leave the select showing
// "Projects" with no value CHANGE left to fire next time it's picked.
const sel = document.querySelector(`[data-alloc-bucket="${CSS.escape(taskId)}"]`);
if (sel) sel.value = '';
openProjectFileDialog(taskId);
return;
}
t.bucket = bucket;
renderTasks();
queueSave();
}

function bindContextControls(root) {
root.querySelectorAll('[data-ctx-add]').forEach((sel) => {
sel.addEventListener('change', () => {
const t = taskById(sel.dataset.ctxAdd);
if (!t || !sel.value) return;
if (!t.contexts.includes(sel.value)) t.contexts.push(sel.value);
renderTasks();
queueSave();
});
});
root.querySelectorAll('[data-ctx-remove]').forEach((x) => {
x.addEventListener('click', () => {
const t = taskById(x.dataset.ctxRemove);
if (!t) return;
t.contexts = t.contexts.filter((c) => c !== x.dataset.ctxName);
renderTasks();
queueSave();
});
});
}

function bindTaskRows(root) {
bindContextControls(root);
notionPanel.bind(root, renderTasks);

root.querySelectorAll('[data-task-done]').forEach((cb) => {
cb.addEventListener('change', () => {
toggleTaskDone(cb.dataset.taskDone, cb.checked);
renderTasks();
queueSave();
});
});

root.querySelectorAll('[data-task-expand]').forEach((el) => {
el.addEventListener('click', () => {
const id = el.dataset.taskExpand;
const closing = expandedTasks.has(id);
if (closing) expandedTasks.delete(id); else expandedTasks.add(id);
renderLists();
// Closing one you arrived at from another tab takes you back there.
if (closing && returnTabFor.has(id)) {
const tab = returnTabFor.get(id);
returnTabFor.delete(id);
import('../tabs.js').then(({ switchTab }) => switchTab(tab));
}
});
});

root.querySelectorAll('[data-task-field]').forEach((input) => {
input.addEventListener('change', () => {
const t = taskById(input.dataset.taskId);
if (!t) return;
const field = input.dataset.taskField;
if (field === 'parentId') {
// Guard against making a task its own ancestor, which would recurse
// forever when rendering the tree.
const wouldCycle = (candidate) => {
let cursor = candidate ? taskById(candidate) : null;
while (cursor) {
if (cursor.id === t.id) return true;
cursor = cursor.parentId ? taskById(cursor.parentId) : null;
}
return false;
};
if (wouldCycle(input.value)) {
// Left where it was (not detached): picking one of its own subtasks as
// its parent would make it its own ancestor.
alert('That would make the task part of its own subtask, so it was left where it is.');
} else {
t.parentId = input.value || null;
}
} else {
t[field] = input.value;
if (field === 'repeat' && input.value === 'custom' && !t.repeatRule) t.repeatRule = { type: 'nthWeekday', nth: 3, weekday: 6, every: 1 };
if (field === 'estMins') t.estMins = input.value === '' ? null : Number(input.value);
}
renderTasks();
queueSave();
});
});

// A custom repeat rule's dropdowns (js/daterules.js editor).
root.querySelectorAll('[data-rule^="task-"]').forEach((input) => {
input.addEventListener('change', () => {
const prefix = input.dataset.rule;
const t = taskById(prefix.slice(5));
if (!t) return;
t.repeatRule = readRuleEditor(input.closest('.date-rule-editor') || root, prefix);
renderTasks();
queueSave();
});
});

root.querySelectorAll('[data-task-del]').forEach((x) => {
x.addEventListener('click', () => confirmDeleteTask(x.dataset.taskDel));
});

root.querySelectorAll('[data-task-addsub]').forEach((btn) => {
btn.addEventListener('click', () => {
const parent = taskById(btn.dataset.taskAddsub);
if (!parent) return;
const sub = blankTask({ title: 'New subtask', bucket: 'next', parentId: parent.id, contexts: [...parent.contexts] });
data.tasks.push(sub);
expandedTasks.add(sub.id);
renderTasks();
queueSave();
});
});

root.querySelectorAll('[data-task-photo-add]').forEach((input) => {
input.addEventListener('change', async (e) => {
const t = taskById(input.dataset.taskPhotoAdd);
const files = Array.from(e.target.files);
e.target.value = '';
if (!t) return;
const failures = [];
for (const file of files.slice(0, 6 - (t.photoIds || []).length)) {
try {
const blob = await resizeImageToBlob(file, 1200, 0.85);
const id = await storePhoto(blob);
t.photoIds.push(id);
} catch (err) { console.error('Could not attach task photo:', err); failures.push(err.message); }
}
if (failures.length) alert(failures.join('\n\n'));
renderTasks();
queueSave();
});
});

root.querySelectorAll('[data-task-photo-remove]').forEach((x) => {
x.addEventListener('click', async () => {
const t = taskById(x.dataset.taskPhotoRemove);
if (!t) return;
if (!confirm("Delete this photo? The stored file is removed and can't be brought back.")) return;
const [removed] = t.photoIds.splice(parseInt(x.dataset.photoIdx, 10), 1);
if (removed) await photoDelete(removed);
renderTasks();
queueSave();
});
});

root.querySelectorAll('[data-task-attach-add]').forEach((input) => {
input.addEventListener('change', async (e) => {
const t = taskById(input.dataset.taskAttachAdd);
const files = Array.from(e.target.files);
e.target.value = '';
if (!t || files.length === 0) return;
const status = root.querySelector(`[data-attach-status="${CSS.escape(t.id)}"]`);
const say = (msg) => { if (status) status.textContent = msg; };
let done = 0;
for (const file of files) {
say(`Uploading ${file.name} (${++done} of ${files.length})…`);
try {
const meta = await uploadAttachment(file);
t.attachments.push(meta);
// Save after each one: a five-file upload interrupted halfway
// should keep the files that already made it.
queueSave();
} catch (err) {
console.error('Attachment upload failed:', err);
say('');
alert(`Couldn't attach "${file.name}": ${err.message || err}`);
break;
}
}
say('');
renderTasks();
});
});

root.querySelectorAll('[data-attach-open]').forEach((btn) => {
btn.addEventListener('click', async () => {
const t = taskById(btn.dataset.attachOpen);
const meta = t && (t.attachments || []).find((a) => a.id === btn.dataset.attachId);
if (!meta) return;
const original = btn.textContent;
btn.disabled = true;
btn.textContent = 'Fetching…';
try {
await openAttachment(meta);
} catch (err) {
console.error('Attachment download failed:', err);
alert(`Couldn't open "${meta.name}": ${err.message || err}`);
} finally {
btn.disabled = false;
btn.textContent = original;
}
});
});

root.querySelectorAll('[data-attach-remove]').forEach((x) => {
x.addEventListener('click', async () => {
const t = taskById(x.dataset.attachRemove);
if (!t) return;
const meta = (t.attachments || []).find((a) => a.id === x.dataset.attachId);
if (!meta) return;
if (!confirm(`Remove "${meta.name}"? This deletes it from the server for every device.`)) return;
// Remove from the task first, then delete the bytes. If the server call
// fails the row is still gone, which is what was asked for — an
// orphaned file on disk is the lesser problem.
t.attachments = t.attachments.filter((a) => a.id !== meta.id);
renderTasks();
queueSave();
try {
await deleteAttachment(meta.id);
await photoDelete(meta.id);
} catch (err) {
console.error('Attachment delete failed on the server:', err);
}
});
});
}

// ---- capture ----

// Exported so Mail and Calendar rows can push straight into the Inbox,
// carrying a link back to whatever prompted the task.
// `bucket` defaults to blankTask's own 'inbox' when omitted — only passed
// through when a caller (like Shopping's quick-capture) already knows where
// something belongs and wants to skip the triage step.
// Named parameters, not a spread of whatever the caller passes -- a typo'd
// field would otherwise be silently accepted and silently ignored. Which
// means a NEW task field has to be added here too, or it never survives
// capture: forConnectionId/wantSpec/wantState were each dropped exactly
// that way on their first run.
function captureTask({ title, notes = '', source = null, photoIds = [], attachments = [], due = '', link = '', contexts = [], bucket, parentId = null,
forConnectionId = '', wantSpec = null, wantState = 'active', agentProjectKey = '', agentGroupKey = '' }) {
const fields = { title, notes, source, photoIds, attachments, due, link, contexts, parentId, forConnectionId, wantSpec, wantState, agentProjectKey, agentGroupKey };
if (bucket) fields.bucket = bucket;
const task = blankTask(fields);
data.tasks.push(task);
renderTasks();
queueSave();
return task;
}

function initTasks() {
['pointerdown', 'focusin'].forEach((type) => document.addEventListener(type, fillContextChoices, true));
Promise.all([import('./travel.js'), import('./aporders.js')]).then(([tr, ap]) => {
originChips.tripChipHtml = tr.tripChipHtml;
originChips.apOrderChipHtml = ap.apOrderChipHtml;
tr.bindTripChips();
ap.bindApOrderChips();
renderTasks();
}).catch(() => {});
const input = document.getElementById('capture-input');
const status = document.getElementById('capture-status');
const resolveBtn = document.getElementById('capture-resolve-btn');

// The URL a resolved title came from. Without this, clicking "Resolve
// title" REPLACED the pasted URL with a readable name and the link was
// lost outright -- `link` below reads whatever text is left, which after
// resolving is no longer a URL. So the one action whose whole purpose is
// to make a link readable was the one that threw the link away.
let resolved = null; // { url, title }

const submit = () => {
const title = input.value.trim();
if (!title) return;
// An unresolved URL still becomes the link, same as it always did.
captureTask({ title, link: (resolved && title === resolved.title) ? resolved.url : (looksLikeUrl(title) ? title : '') });
resolved = null;
input.value = '';
if (resolveBtn) resolveBtn.hidden = true;
status.textContent = 'Captured to Inbox.';
setTimeout(() => { status.textContent = ''; }, 2000);
};
document.getElementById('capture-btn').addEventListener('click', submit);
input.addEventListener('keydown', (e) => {
if (e.key === 'Enter') { e.preventDefault(); submit(); }
});
if (resolveBtn) {
input.addEventListener('input', () => {
resolveBtn.hidden = !looksLikeUrl(input.value);
// Typing over the resolved title abandons the URL it came from.
if (resolved && input.value.trim() !== resolved.title) resolved = null;
});
resolveBtn.addEventListener('click', async () => {
const url = input.value.trim();
if (!looksLikeUrl(url)) return;
resolveBtn.disabled = true;
resolveBtn.textContent = 'Resolving…';
try {
const { resolveUrlTitle } = await import('../ai.js');
const title = await resolveUrlTitle(url);
if (title) { input.value = title; resolved = { url, title }; }
} catch (err) {
console.error('Resolving URL title failed:', err);
} finally {
resolveBtn.disabled = false;
resolveBtn.textContent = '✨ Resolve title';
resolveBtn.hidden = true;
}
});
}

document.getElementById('capture-photo-input').addEventListener('change', async (e) => {
const files = Array.from(e.target.files);
e.target.value = '';
if (files.length === 0) return;
status.textContent = 'Saving…';
const photoIds = [];
let lastError = null;
for (const file of files) {
try {
const blob = await resizeImageToBlob(file, 1200, 0.85);
const id = await storePhoto(blob);
photoIds.push(id);
} catch (err) { console.error('Could not save captured photo:', err); lastError = err; }
}
if (photoIds.length === 0) { status.textContent = (lastError && lastError.message) || "Couldn't read those images."; return; }
captureTask({ title: input.value.trim() || `Screenshot ${todayStr()}`, photoIds, source: { kind: 'photo', label: 'Captured image' } });
input.value = '';
status.textContent = `Captured ${photoIds.length} image${photoIds.length === 1 ? '' : 's'} to Inbox.`;
setTimeout(() => { status.textContent = ''; }, 3000);
});

document.getElementById('show-done-toggle').addEventListener('change', (e) => {
showDone = e.target.checked;
renderLists();
});
document.getElementById('task-search')?.addEventListener('input', (e) => {
searchQuery = e.target.value.trim().toLowerCase();
renderLists();
});

bindTaskPickers();
}

// Opens a task's detail and scrolls to it — used when arriving from a mail
// row that was already captured, or a Shopping item that's already ticked
// off. A done task is hidden by the "Show done" filter by default, which
// would otherwise make this silently fail to find anything to scroll to.
// Where to send you back to when you close a task you arrived at from
// somewhere else. A shopping item lives on the Shopping tab but opens on
// Tasks (that's where the full editor is), so closing it used to strand
// you on Tasks -- a tab you never chose to be on, with your place in the
// shopping list lost. Keyed per task, and cleared when it's used, so it
// only ever affects the one you actually navigated to.
const returnTabFor = new Map();

function revealTask(id, { returnTo } = {}) {
if (returnTo) returnTabFor.set(id, returnTo); else returnTabFor.delete(id);
expandedTasks.add(id);
const t = taskById(id);
if (t && t.bucket === 'done' && !showDone) {
showDone = true;
const toggle = document.getElementById('show-done-toggle');
if (toggle) toggle.checked = true;
}
// Same failure mode for a task the filters hide: a trip or business idea
// (hidden by default), or one outside the context chip currently picked.
// The lists filter by top-level task, so it's the root that has to be listed.
if (t && t.bucket !== 'inbox') {
const vis = visibilityContext();
const root = rootOf(t, vis.byId);
if (!matchesContext(root)) contextFilter = 'all';
if (!isListed(root, vis)) {
const kind = otherKindOf(root, vis.byId);
if (kind) shownKinds.add(kind);
}
}
renderTasks();
setTimeout(() => scrollAndFlash(`[data-task-row="${id}"], [data-alloc-card="${id}"]`), 60);
}

// The canonical task reference for a generated message or another feature's
// row -- mirrors tripChipHtml/bindTripChips (travel.js) and
// connectionChipHtml/bindConnectionChips (connections.js): same delegated
// click pattern, same switchTab -> reveal -> scroll-and-flash shape.
function taskChipHtml(task, extraHtml = '') {
return `<span class="task-chip" data-open-task="${escapeHtml(task.id)}">&#9989; ${escapeHtml(task.title)}</span>${extraHtml}`;
}
let taskChipsBound = false;
function bindTaskChips() {
if (taskChipsBound) return;
taskChipsBound = true;
document.addEventListener('click', (e) => {
const chip = e.target.closest('[data-open-task]');
if (!chip) return;
import('../tabs.js').then(({ switchTab }) => {
switchTab('tasks');
revealTask(chip.dataset.openTask);
});
});
}

export { repeatRuleOf, repeatLabelOf, renderTasks, initTasks, captureTask, isDormant, setNotionPanel, revealTask, taskChipHtml, bindTaskChips, isPriorityTask, buildChildrenMap, childCountHtml, contextChipsHtml, dateBadgeHtml, toggleTaskDone, displayTaskTitle, taskById };
