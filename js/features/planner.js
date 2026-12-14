// The Planner tab: a rolling-horizon grid of drop-target day boxes, fed by
// three draggable pools (priority connections, priority TASKS, a reusable
// "things to do" list), each placement markable draft or firm. Trips
// already in data.trips get their own mini version of the same grid
// further down the page, scoped to that trip's own known dates, with its
// existing legs (flights/accommodation/etc.) shown read-only for context.
// See js/state.js's blankPlannerEntry/blankPlannerActivity for the data
// shapes.
//
// A plannerEntry with kind:'task' is the one exception to "Planner
// entries are deliberately lightweight, not real tasks" -- its taskId
// points at a REAL data.tasks record, rendered/completed via tasks.js's
// own dateBadgeHtml/revealTask/childCountHtml/contextChipsHtml/
// toggleTaskDone, never a re-derived copy. See CLAUDE.md's record-
// reference standards and taskEntryCardHtml below.
//
// Drag-and-drop mechanics deliberately mirror tasks.js's bindAllocation
// (the Tasks tab's Inbox allocation workspace) rather than inventing a new
// pattern: draggable="true" + dragstart setting a text/plain dataTransfer
// payload, .dragging/.over CSS classes already defined in style.css for
// that feature and reused here unchanged. Extended for this tab's several
// drag sources by tagging the payload's kind: "connection:<id>",
// "activity:<id>", "task:<id>", or "entry:<entryId>" for an already-placed
// card being dragged to a different day OR reordered within the same day
// (see reorderEntry).
//
// Also mirrors tasks.js's OTHER half: HTML5 drag-and-drop never fires at
// all on iOS Safari specifically (confirmed -- Planner's grid was
// completely inert on an iPhone until this existed). CORRECTION, also
// confirmed live: this is NOT a general touch-vs-mouse gap -- Android
// Chrome's own native drag-and-drop works fine over touch, so a select
// shown unconditionally to every browser was dead weight for anyone not
// actually on the one platform it exists for. IS_IOS below gates it to
// iOS only; everyone else gets drag alone, same as a mouse user always
// has. See plannerDaySelectOptionsHtml for the option list itself.
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
import { safeHref } from '../utils.js';
import { data, queueSave, blankPlannerEntry, blankPlannerActivity, isDormantStage, isTravelPaused, LEG_DATE_FIELDS, LEG_STATUSES, LEG_STATUS_LABELS } from '../state.js';
import { escapeHtml, uid, todayStr, dateStrAdd, avatarHtml, hydratePhotoBackgrounds, bindForm, foldDiacritics, scrollAndFlash, parseLooseDateTime, looksLikeUrl } from '../utils.js';
import { isPriorityConnection, renderConnPicker, bindConnPickers, expandConnection, connectionChipHtml, bindConnectionChips } from './connections.js';
import { isPriorityTask, buildChildrenMap, childCountHtml, contextChipsHtml, dateBadgeHtml, toggleTaskDone, displayTaskTitle, taskById, captureTask, renderTasks, revealTask } from './tasks.js';
import { switchTab } from '../tabs.js';
import { revealTrip } from './travel.js';
import { airbnbSegmentsForDay } from './airbnb.js';
import { formatBytes } from '../files.js';
import { revealRecipe } from './recipes.js';
import { connectionPickerHtml, recordPickerHtml, recordRowHtml, tripPickerHtml, pickerExtraRowHtml } from '../recordpicker.js';

// The 14-day grid (and a long trip's mini-grid) routinely runs well past
// the fold, but native HTML5 drag-and-drop does NOT auto-scroll the page
// as the cursor nears the viewport edge -- confirmed live: dragging a
// connection toward a day box below the bottom of the screen just has the
// cursor stall there with no way to reach it short of dropping, scrolling
// manually, and dragging again. Guarded by plannerDragActive (set true/
// false around every planner-sourced drag in bindPlannerEvents below) so
// this document-level listener -- bound once in initPlanner(), not
// per-render -- never scrolls the page during some unrelated drag
// elsewhere in the app (e.g. the Tasks tab's own allocation drag).
let plannerDragActive = false;
// Which day box(es) currently show their inline "+" add area (see
// plannerDayHtml/dayAddAreaHtml) -- keyed "date|tripId" since the main
// grid and a trip's own mini-grid can both have a box for the same date.
// Value is the currently-selected DAY_ADD_KINDS key for that box (defaults
// to 'activity' on open, preserving the one-click add-an-activity flow).
// UI-only/session-only, same as every other "is this expanded" Set/Map in
// the app; never persisted.
const plannerAddOpenKeys = new Map();
// Which EMPTY day boxes have been manually expanded past their default
// collapsed row (see plannerDayHtml) -- same session-only idiom as
// plannerAddOpenKeys above. A day that's no longer empty renders expanded
// regardless, so this only ever matters for a day that's STILL empty.
const expandedPlannerDays = new Set();
const PLANNER_SCROLL_EDGE = 90;
const PLANNER_SCROLL_MAX_SPEED = 24;
function autoScrollDuringPlannerDrag(e) {
if (!plannerDragActive) return;
const y = e.clientY;
// The sticky tab bar covers the top of the screen (203px on a phone, where
// it wraps to several rows), so the scroll-up strip starts below it --
// measured at 375px wide, where a fixed strip from y=0 sat entirely under it.
const bar = document.querySelector('.tab-bar');
const top = Math.max(0, bar ? bar.getBoundingClientRect().bottom : 0);
if (y < top + PLANNER_SCROLL_EDGE) {
window.scrollBy(0, -Math.ceil(((top + PLANNER_SCROLL_EDGE - Math.max(y, top)) / PLANNER_SCROLL_EDGE) * PLANNER_SCROLL_MAX_SPEED));
} else if (y > window.innerHeight - PLANNER_SCROLL_EDGE) {
window.scrollBy(0, Math.ceil(((y - (window.innerHeight - PLANNER_SCROLL_EDGE)) / PLANNER_SCROLL_EDGE) * PLANNER_SCROLL_MAX_SPEED));
}
}

// Plain day-count from date string `a` to `b` (positive when b is later).
// dateStrAdd's own UTC-noon-free construction, run in reverse -- kept
// local rather than a new utils.js export since nothing outside this
// file needs a generic date-delta yet.
function daysBetween(a, b) {
const [ay, am, ad] = a.split('-').map(Number);
const [by, bm, bd] = b.split('-').map(Number);
return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

// True when `dateStr` falls anywhere in the entry's own span -- a single
// day (no endDate) is just the degenerate one-day case of the same check.
function entryCoversDay(entry, dateStr) {
return dateStr >= entry.date && dateStr <= (entry.endDate || entry.date);
}

function entriesForDay(date, tripId = '') {
return data.plannerEntries.filter((e) => entryCoversDay(e, date) && (e.tripId || '') === (tripId || ''))
.sort((a, b) => a.order - b.order);
}

// The one place a placeable KIND registers which field on blankPlannerEntry
// it points through -- a new kind is a one-line addition here, not a
// change to placeEntry itself. 'recipe' (a Menu-tab recipe planned for a
// day) points at a real data.recipes record, shown via the recipe
// reference helpers in recipes.js.
const KIND_REF_FIELD = { connection: 'connectionId', activity: 'activityId', task: 'taskId', recipe: 'recipeId' };

// A planner entry's endDate is its LAST day, but an all-day Google Calendar
// event's end date is the day AFTER its last one -- so a 12-14 Nov entry
// has to be sent as ending on the 15th or it appears as 12-13 Nov. A timed
// event does end on its own last date.
function allDayEndFor(endDate, startTime) {
if (!endDate) return '';
return startTime ? endDate : dateStrAdd(endDate, 1);
}

function placeEntry(kind, refId, date, tripId = '') {
const order = entriesForDay(date, tripId).length; // append to the end of this day's own order
const entry = blankPlannerEntry({
kind, date, tripId, order,
[KIND_REF_FIELD[kind]]: refId,
});
data.plannerEntries.push(entry);
queueSave();
renderPlanner();
return entry;
}

// Shared body of createDateEventFromExtraction/createDateEventsFromExtractions
// below -- builds and pushes the record and places it on its day, but
// leaves the save/render to the caller so the plural path can do both once
// for the whole batch instead of once per event.
function buildDateEventActivity(result, { connectionId = '', source = null } = {}) {
const activity = blankPlannerActivity({
title: result.title || 'Untitled', notes: result.notes || '', connectionId,
location: result.location || '', eventTime: result.eventTime || '', endTime: result.endTime || '',
link: result.link || '', source,
});
data.plannerActivities.push(activity);
if (result.date) placeEntry('activity', activity.id, result.date, '');
return activity;
}

// Turns a date-event extraction result (Mail's ICS/AI waterfall shape --
// {title, notes, date, location, eventTime, endTime, link}) into a real
// Planner idea, placed on the day if one was found. Shared by mail.js's
// own manual "Add idea" button and voicecapture.js's auto-drafted
// 'dateEvent' step (js/features/captureOutcomes.js's emailSubject
// marker), so there's exactly one place that knows how a resolved
// extraction becomes a record, not two copies drifting apart.
function createDateEventFromExtraction(result, opts = {}) {
const activity = buildDateEventActivity(result, opts);
queueSave();
renderPlanner();
return activity;
}

// Plural sibling of createDateEventFromExtraction above, for a single
// email that turned out to describe more than one separate date-specific
// thing (Mail's multi-event ICS/AI waterfall, js/features/mail.js) --
// creates one record per result, each with its own source label (falling
// back to the shared `source`'s label when a result has no title of its
// own), and saves/re-renders once for the whole batch rather than once
// per event.
function createDateEventsFromExtractions(results, { connectionId = '', source = null } = {}) {
const activities = results.map((result) => buildDateEventActivity(result, {
connectionId, source: source ? { ...source, label: result.title || source.label } : null,
}));
queueSave();
renderPlanner();
return activities;
}

// Also updates tripId to match wherever it was dropped -- an entry moved
// from the main grid into a trip's own mini-grid (or back) should belong
// to that zone, not silently keep pointing at the old one.
//
// A multi-day entry renders once per day it spans (see entryCoversDay),
// so the SAME entry can be the thing being dragged regardless of which
// of its own occurrences was actually grabbed -- HTML5 drag-and-drop
// gives no way to tell those apart. Two things follow from that:
// - Dropping shifts BOTH date and endDate by the same delta, preserving
//   the span's length ("this is where it now starts"), rather than
//   overwriting date alone and leaving endDate stale relative to it.
// - Dropping back onto a day that's already within the entry's OWN
//   current span (re-grabbing, say, its 3rd-day occurrence and letting
//   go without really moving it) is a no-op, not a reshift -- otherwise
//   an accidental re-drop onto its own box would silently yank the
//   whole span to start there instead.
function moveEntry(entryId, date, tripId = '') {
const entry = data.plannerEntries.find((e) => e.id === entryId);
if (!entry) return;
if ((entry.tripId || '') === (tripId || '') && entryCoversDay(entry, date)) return;
if (entry.endDate) {
const delta = daysBetween(entry.date, date);
entry.endDate = dateStrAdd(entry.endDate, delta);
}
entry.date = date;
entry.tripId = tripId;
entry.order = entriesForDay(date, tripId).filter((e) => e.id !== entryId).length; // append, same convention placeEntry uses
queueSave();
renderPlanner();
}

// Drop-between-two-cards, within the SAME existing drag/drop scheme
// (data-planner-entry's own dragstart already sets "entry:<id>") rather
// than a third pattern -- each already-rendered card ALSO becomes a drop
// target (see bindPlannerEvents), computing before/after from the
// cursor's position relative to the card's own midpoint. `order` is one
// value per entry, not per occurrence day, so a multi-day span's
// ordering can look arbitrary on a SECOND day it covers -- acceptable;
// only connection/activity spans are ever multi-day, task entries always
// single-day.
function reorderEntry(draggedId, targetId, { before, date, tripId }) {
const dragged = data.plannerEntries.find((e) => e.id === draggedId);
if (!dragged || draggedId === targetId) return;
if (dragged.endDate) {
const delta = daysBetween(dragged.date, date);
dragged.endDate = dateStrAdd(dragged.endDate, delta);
}
dragged.date = date;
dragged.tripId = tripId;
const list = entriesForDay(date, tripId).filter((e) => e.id !== draggedId);
const targetIdx = list.findIndex((e) => e.id === targetId);
const insertAt = targetIdx < 0 ? list.length : (before ? targetIdx : targetIdx + 1);
list.splice(insertAt, 0, dragged);
list.forEach((e, i) => { e.order = i; });
queueSave();
renderPlanner();
}

// A task-kind entry whose date is in the past, found on reopen, just gets
// silently reassigned to today -- no "rolled over from X" marker, no
// separate UI state (confirmed decision). A completed or since-deleted
// task is left exactly where it is: dateBadgeHtml already shows nothing
// for a done task either way, and there's nothing left to roll for a
// deleted one. Called once from app.js, BEFORE renderAll() (renderPlanner
// is part of it) -- see app.js's own call site for why that ordering
// matters here specifically, unlike letting.js's accrueLettings.
function rolloverTaskEntries() {
const today = todayStr();
let changed = false;
data.plannerEntries.forEach((e) => {
if (e.kind !== 'task' || e.date >= today) return;
const t = taskById(e.taskId);
if (!t || t.bucket === 'done') return;
const delta = daysBetween(e.date, today);
if (e.endDate) e.endDate = dateStrAdd(e.endDate, delta);
e.date = today;
e.order = entriesForDay(today, e.tripId).filter((x) => x.id !== e.id).length; // append, same convention moveEntry/placeEntry use
changed = true;
});
if (changed) queueSave();
}

// The »/« buttons on a placed entry -- delta +1 extends the span one day
// later, -1 pulls it back one day (clearing endDate, i.e. back to
// single-day, once it would no longer be after `date`).
function extendEntry(entryId, delta) {
const entry = data.plannerEntries.find((e) => e.id === entryId);
if (!entry) return;
if (delta > 0) {
entry.endDate = dateStrAdd(entry.endDate || entry.date, 1);
} else {
const shrunk = dateStrAdd(entry.endDate || entry.date, -1);
entry.endDate = shrunk > entry.date ? shrunk : '';
}
queueSave();
renderPlanner();
}

function setEntryStatus(entryId, status) {
const entry = data.plannerEntries.find((e) => e.id === entryId);
if (!entry) return;
entry.status = status;
queueSave();
renderPlanner();
}

function removeEntry(entryId) {
data.plannerEntries = data.plannerEntries.filter((e) => e.id !== entryId);
queueSave();
renderPlanner();
}

function addActivity(title, link = '') {
const t = String(title || '').trim();
if (!t) return;
data.plannerActivities.push(blankPlannerActivity({ title: t, link }));
queueSave();
renderPlanner();
}

// A day box's own "+" (see plannerDayHtml) -- one step instead of the
// usual two (add to the Activities pool below, then drag it up to the
// right day), for the common case of "this one thing, this one day"
// with nothing reusable about it. Still lands in the pool afterwards
// (same blankPlannerActivity everything else there goes through), so
// it's just as draggable to a DIFFERENT day later if that turns out to
// be wanted -- this isn't a separate, lesser kind of entry.
function addActivityToDay(date, tripId, title) {
const t = String(title || '').trim();
if (!t) return;
const activity = blankPlannerActivity({ title: t });
data.plannerActivities.push(activity);
const order = entriesForDay(date, tripId).length; // append to the end, same convention placeEntry uses
data.plannerEntries.push(blankPlannerEntry({ kind: 'activity', date, tripId, activityId: activity.id, order }));
queueSave();
renderPlanner();
}

// Also drops any entries referencing it -- an activity gone from the pool
// shouldn't leave a dangling reference sitting in a day box (plannerEntryHtml
// would otherwise just skip rendering it, but the record would linger).
function removeActivity(id) {
data.plannerActivities = data.plannerActivities.filter((a) => a.id !== id);
data.plannerEntries = data.plannerEntries.filter((e) => !(e.kind === 'activity' && e.activityId === id));
queueSave();
renderPlanner();
}

function formatDayLabel(dateStr) {
const d = new Date(`${dateStr}T00:00:00`);
return isNaN(d) ? dateStr : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

// The main grid's rolling window -- was a flat 14, hardcoded separately
// in both this file's own mainGridHtml and plannerDayTargets below (a
// classic "two copies of the same fact" risk). Shortened to 10 per the
// user's own ask, with data.plannerExtraDays (addPlannerExtraDay/
// removePlannerExtraDay below) as the escape hatch for anything further
// out that's worth seeing right now.
const MAIN_HORIZON_DAYS = 10;

// The main grid's day list: the rolling MAIN_HORIZON_DAYS-day window plus
// any manually-added day beyond it -- the single source of truth for
// BOTH the visual grid (mainGridHtml) and the <select> fallback's option
// list (plannerDayTargets), so the two can never offer a different set
// of days to place something onto.
function mainGridDays() {
const today = todayStr();
const horizonEnd = dateStrAdd(today, MAIN_HORIZON_DAYS - 1);
const base = Array.from({ length: MAIN_HORIZON_DAYS }, (_, i) => dateStrAdd(today, i));
const extra = (data.plannerExtraDays || []).filter((d) => d > horizonEnd).sort();
return [...base, ...extra];
}

// "Plan this" on a recipe (Menu tab): puts it on the chosen day of the main
// grid, adding that day to the grid first when it is beyond the rolling
// window. Returns the new entry so the caller can link to it. A past date
// would never show (the grid starts today), so it is refused with null.
function planRecipe(recipeId, dateStr) {
if (!dateStr || dateStr < todayStr()) return null;
if (dateStr > dateStrAdd(todayStr(), MAIN_HORIZON_DAYS - 1) && !data.plannerExtraDays.includes(dateStr)) data.plannerExtraDays.push(dateStr);
return placeEntry('recipe', recipeId, dateStr, '');
}

function addPlannerExtraDay(dateStr) {
if (!dateStr || data.plannerExtraDays.includes(dateStr)) return;
data.plannerExtraDays.push(dateStr);
queueSave();
renderPlanner();
}
function removePlannerExtraDay(dateStr) {
data.plannerExtraDays = data.plannerExtraDays.filter((d) => d !== dateStr);
queueSave();
renderPlanner();
}

// Every "day box" the grid currently renders, as {tripId, label, days[]}
// groups -- the single source of truth behind BOTH the visual grid
// (mainGridHtml/tripPanelHtml, built independently below) and the
// <select> fallback controls this powers, so the two can't drift about
// which days actually exist to place/move something onto right now.
// Trip filtering/ordering mirrors renderPlanner's own sortedTrips exactly
// -- a finished or undated trip has no day boxes to target either way.
function plannerDayTargets() {
const targets = [{ tripId: '', label: 'Main planner', days: mainGridDays() }];
const today = todayStr();
[...data.trips]
.filter((t) => { const { end } = tripRangeFor(t); return !end || end >= today; })
.sort((a, b) => {
const as = tripRangeFor(a).start || '9999', bs = tripRangeFor(b).start || '9999';
return as.localeCompare(bs) || a.createdAt.localeCompare(b.createdAt);
})
.forEach((trip) => {
const { start, end } = tripRangeFor(trip);
if (!start || !end || start > end) return;
const days = [];
let cur = start;
for (let i = 0; i < 60 && cur <= end; i++) { days.push(cur); cur = dateStrAdd(cur, 1); } // same 60-day cap tripPanelHtml's own day loop uses
if (days.length) targets.push({ tripId: trip.id, label: tripLabel(trip), days });
});
return targets;
}

// Touch devices -- iOS Safari chief among them -- never fire HTML5 drag
// events at all, so a Planner used entirely by touch had no way to place
// or move anything. Same gap, and same fix, as tasks.js's Inbox filing
// cards: a <select> that performs the identical action as a drop, always
// present rather than gated behind a touch/mouse detection guess -- drag
// stays a mouse enhancement, this is the real interface. optionsHtml is
// shared between the "place a pool card" and "move a placed entry"
// selects below; `selected` is only set for the latter.
function plannerDaySelectOptionsHtml(selected) {
return plannerDayTargets().map((scope) => `<optgroup label="${escapeHtml(scope.label)}">
${scope.days.map((d) => `<option value="${d}|${scope.tripId}"${selected && d === selected.date && scope.tripId === (selected.tripId || '') ? ' selected' : ''}>${escapeHtml(formatDayLabel(d))}</option>`).join('')}
</optgroup>`).join('');
}

// Urgent wins the one glyph slot over important when a task is somehow
// both -- same "cost zero row width" reasoning the draft/firm redesign
// below already used to justify a dot+arrows layout over a text pill.
function taskFlagIconHtml(t) {
if (!t.urgent && !t.important) return '';
const title = t.urgent && t.important ? 'Urgent & important' : t.urgent ? 'Urgent' : 'Important';
return `<span class="planner-task-flag" title="${title}">${t.urgent ? '🔥' : '⭐'}</span>`;
}

// A real data.tasks record placed on a day -- rendered/completed via
// tasks.js's own helpers (dateBadgeHtml/childCountHtml/contextChipsHtml/
// toggleTaskDone/revealTask), never a re-derived copy. Two rows: row 1 is
// the "act on this" row (checkbox, title+link, flag, unschedule), row 2
// is the "context" row (days-to-go badge, child count, read-only context
// chips) -- mirrors the existing split between a connection/activity
// card's own link row and controls row just below.
function taskEntryCardHtml(entry, childrenMap) {
const t = taskById(entry.taskId);
if (!t) return ''; // the task was deleted since this was placed
return `<div class="planner-entry alloc-card status-${entry.status} planner-task-card${t.bucket === 'done' ? ' done' : ''}" draggable="true" data-planner-entry="${entry.id}">
<div class="planner-task-top">
<input type="checkbox" class="task-check" data-planner-task-done="${t.id}" ${t.bucket === 'done' ? 'checked' : ''}>
<span class="planner-entry-link planner-entry-label" data-planner-open-task="${t.id}" title="Open on the Tasks tab">${escapeHtml(displayTaskTitle(t))}</span>
${taskFlagIconHtml(t)}
<span class="planner-entry-remove" data-planner-remove="${entry.id}" title="Unschedule (keeps the task itself)">&times;</span>
</div>
<div class="planner-task-meta">${dateBadgeHtml(t)}${childCountHtml(t, childrenMap)}${contextChipsHtml(t, { readOnly: true })}</div>
${IS_IOS ? `<select class="planner-select" data-planner-move="${entry.id}" title="Move to a different day">${plannerDaySelectOptionsHtml({ date: entry.date, tripId: entry.tripId })}</select>` : ''}
</div>`;
}

function plannerEntryHtml(entry, childrenMap) {
if (entry.kind === 'task') return taskEntryCardHtml(entry, childrenMap);
let label, avatar = '', openAttr = '', activityConnChip = '', detailTitle = '', pinHtml = '';
if (entry.kind === 'connection') {
const c = data.connections.find((x) => x.id === entry.connectionId);
if (!c) return ''; // the connection was deleted since this was placed
label = escapeHtml(c.name);
avatar = avatarHtml(c.photoId, c.name, 'sm');
openAttr = ` data-planner-open-connection="${c.id}"`;
} else if (entry.kind === 'recipe') {
const rec = data.recipes.find((x) => x.id === entry.recipeId);
if (!rec) return ''; // the recipe was deleted since this was placed
label = escapeHtml(rec.name);
avatar = '<span class="planner-recipe-glyph" aria-hidden="true">&#127858;</span> ';
openAttr = ` data-planner-open-recipe="${rec.id}"`;
detailTitle = 'Planned recipe: click to open it on the Menu tab';
} else {
const a = data.plannerActivities.find((x) => x.id === entry.activityId);
if (!a) return ''; // the activity was removed from the pool since this was placed
// The time leads the title ("19:30 Gig") so it can be read on a phone, where
// the hover tooltip that used to carry it does not exist.
label = `${a.eventTime ? `<span class="planner-entry-time">${escapeHtml(a.eventTime)}</span> ` : ''}${escapeHtml(a.title)}`;
// connectionId is optional on an activity (Mail's "+ date event" action
// is the one place that sets it, js/features/mail.js) -- quietly omit
// the chip if it's blank or points at a since-deleted connection, same
// "nothing extra" rule the connection-kind/activity-kind branches above
// already follow for a dangling reference.
if (a.connectionId) {
const linkedConn = data.connections.find((x) => x.id === a.connectionId);
if (linkedConn) activityConnChip = connectionChipHtml(linkedConn);
}
detailTitle = activityDetailTitle(a);
pinHtml = activityPinHtml(a) + activityLinkHtml(a) + activityAttachHtml(a);
}
// Draft/firm used to be a wide text pill ("DRAFT"/"FIRM") -- confirmed
// live to crowd the name off a phone's 2-column day grid. Replaced with
// signals that cost zero row width: the card's own border (dashed vs
// solid+rose, via the status-${status} class) and the label's weight
// (italic vs bold). The dot/plane/remove controls that took the pill's
// place still crowded a longer name on one line (confirmed live) -- moved
// onto their own row below the name instead of competing with it for the
// same line.
return `<div class="planner-entry alloc-card status-${entry.status}" draggable="true" data-planner-entry="${entry.id}">
<span class="planner-entry-link"${openAttr}>${avatar}<span class="planner-entry-label"${detailTitle ? ` title="${escapeHtml(detailTitle)}"` : ''}>${label}</span>${pinHtml}</span>
${activityConnChip}
<div class="planner-entry-controls">
<button type="button" class="planner-status-dot status-${entry.status}" data-planner-toggle-status="${entry.id}" title="${entry.status === 'draft' ? 'Draft' : 'Firm'} — click to mark ${entry.status === 'draft' ? 'firm' : 'draft'}"></button>
${entry.endDate ? `<button type="button" class="planner-span-btn" data-planner-shrink="${entry.id}" title="Shrink by one day">&laquo;</button>` : ''}
<button type="button" class="planner-span-btn" data-planner-extend="${entry.id}" title="Extend to the next day">&raquo;</button>
${entry.tripId ? `<span class="planner-entry-trip-link" data-planner-open-trip="${entry.tripId}" title="Open this trip on the Travel tab">&#9992;</span>` : ''}
<span class="planner-entry-remove" data-planner-remove="${entry.id}" title="Remove">&times;</span>
</div>
${IS_IOS ? `<select class="planner-select" data-planner-move="${entry.id}" title="Move to a different day">${plannerDaySelectOptionsHtml({ date: entry.date, tripId: entry.tripId })}</select>` : ''}
</div>`;
}

// Same stripe on a trip's own mini-grid as the main grid -- useful there
// too (e.g. "will a room be occupied while I'm away"), not just on the
// main 14-day view. airbnbSegmentsForDay() is date-only and doesn't care
// which grid is asking, so this needs no tripId branch at all any more.
function airbnbStripeHtml(dateStr) {
const segments = airbnbSegmentsForDay(dateStr);
if (!segments.length) return '';
return `<div class="planner-day-stripe">${segments.map((s) => `<span class="stripe-seg stripe-${escapeHtml(s.colour)}" title="${escapeHtml(s.title)}"></span>`).join('')}</div>`;
}

// The connection name or activity title a plannerEntryHtml card ALSO
// needs, factored out only for the mirror chip below (which wants just
// the text, not the avatar/open-link plannerEntryHtml's own version
// builds alongside it) -- null when the thing it pointed at was since
// deleted, same "quietly omit" rule plannerEntryHtml already follows.
function entryLabel(entry) {
if (entry.kind === 'connection') {
const c = data.connections.find((x) => x.id === entry.connectionId);
return c ? c.name : null;
}
if (entry.kind === 'task') {
const t = taskById(entry.taskId);
return t ? displayTaskTitle(t) : null;
}
if (entry.kind === 'recipe') {
const rec = data.recipes.find((x) => x.id === entry.recipeId);
return rec ? rec.name : null;
}
const a = data.plannerActivities.find((x) => x.id === entry.activityId);
return a ? a.title : null;
}

// Everything placed on this same calendar date anywhere ELSE -- the
// main grid, or any other trip -- regardless of whether that other
// scope's own grid happens to be scrolled into view right now.
function mirrorEntriesForDay(dateStr, ownTripId) {
return data.plannerEntries.filter((e) => (e.tripId || '') !== (ownTripId || '') && entryCoversDay(e, dateStr));
}

// Read-only pointers to entries placed elsewhere on this same day --
// same visual shape as legChipsForDay's own chips, its own class since
// it's a conceptually different kind (an entry living somewhere else,
// not a leg belonging to THIS trip). Never draggable, no remove
// control -- the entry still only belongs to, and is only editable
// from, wherever it actually lives; clicking just scrolls there
// (renderPlanner always renders the main grid and every dated trip's
// mini-grid together on the one page, so the real card is always
// reachable this way, no cross-tab jump needed either direction).
function plannerMirrorChipsHtml(dateStr, ownTripId) {
const chips = mirrorEntriesForDay(dateStr, ownTripId).map((e) => {
const label = entryLabel(e);
if (!label) return '';
let ownerLabel;
if (e.tripId) {
const owner = data.trips.find((t) => t.id === e.tripId);
if (!owner) return ''; // the owning trip was since deleted -- dangling, skip
ownerLabel = tripLabel(owner);
} else {
ownerLabel = 'Main planner';
}
return `<span class="planner-mirror-chip" data-planner-goto-entry="${e.id}" title="Also placed on this day, in ${escapeHtml(ownerLabel)} — click to jump there">${escapeHtml(label)} <span class="planner-mirror-chip-source">(${escapeHtml(ownerLabel)})</span></span>`;
}).filter(Boolean).join('');
return chips ? `<div class="planner-mirror-chips">${chips}</div>` : '';
}

// Kinds the day-box "+" control can add directly -- a new kind is a
// one-line addition here plus one new branch in dayAddControlHtml, not a
// rewrite of either.
const DAY_ADD_KINDS = [
{ key: 'activity', label: 'Quick to-do' },
{ key: 'task', label: 'Task' },
{ key: 'connection', label: 'Person' },
{ key: 'recipe', label: 'Recipe' },
];

function dayAddControlHtml(dateStr, tripId, kind) {
if (kind === 'task') {
const placed = placedTaskIds();
const candidates = data.tasks.filter((t) => t.bucket !== 'done' && !placed.has(t.id)).slice().reverse();
// Each task with its due badge (and parent, when it has one), as on Tasks, so two "Book flights" can be told apart.
const taskRow = (t) => { const parent = t.parentId ? taskById(t.parentId) : null; return recordRowHtml(t.id, { title: displayTaskTitle(t), glyph: '&#10003;', captionHtml: [dateBadgeHtml(t), parent ? `in ${escapeHtml(displayTaskTitle(parent))}` : ''].filter(Boolean).join(' ') }); };
return `${recordPickerHtml(`planner-add-task-${dateStr}-${tripId}`, 'Pick an existing task…', candidates.map(taskRow).join(''), { attrs: `data-planner-add-task-pick="${dateStr}" data-planner-add-trip="${tripId}"` })}
<input type="text" autocomplete="off" class="planner-day-add-input" placeholder="…or type a new task & press Enter" data-planner-add-newtask="${dateStr}" data-planner-add-trip="${tripId}">`;
}
if (kind === 'connection') {
const placedHere = new Set(entriesForDay(dateStr, tripId).filter((e) => e.kind === 'connection').map((e) => e.connectionId));
const candidates = data.connections.filter((c) => !isDormantStage(c.stage) && !placedHere.has(c.id));
const ok = new Set(candidates.map((c) => c.id));
return connectionPickerHtml(`planner-add-conn-${dateStr}-${tripId}`, 'Pick someone…', '', { filter: (c) => ok.has(c.id), stage: true, attrs: `data-planner-add-conn-pick="${dateStr}" data-planner-add-trip="${tripId}"` });
}
if (kind === 'recipe') {
const placedHere = new Set(entriesForDay(dateStr, tripId).filter((e) => e.kind === 'recipe').map((e) => e.recipeId));
const candidates = data.recipes.filter((r) => !placedHere.has(r.id)).slice().sort((a, b) => a.name.localeCompare(b.name));
return `<select class="planner-select" data-planner-add-recipe-pick="${dateStr}" data-planner-add-trip="${tripId}"><option value="">${candidates.length ? 'Pick a recipe…' : 'No recipes to add'}</option>${candidates.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')}</select>`;
}
// kind === 'activity' -- today's exact existing behaviour, unchanged
return `<input type="text" autocomplete="off" class="planner-day-add-input" placeholder="Add & press Enter…" data-planner-add-input="${dateStr}" data-planner-add-trip="${tripId}">`;
}

function dayAddAreaHtml(dateStr, tripId, kind) {
return `<div class="planner-day-add">
<select class="planner-day-add-kind" data-planner-add-kind="${dateStr}" data-planner-add-trip="${tripId}">
${DAY_ADD_KINDS.map((k) => `<option value="${k.key}"${k.key === kind ? ' selected' : ''}>${escapeHtml(k.label)}</option>`).join('')}
</select>
${dayAddControlHtml(dateStr, tripId, kind)}
</div>`;
}

function plannerDayHtml(dateStr, tripId = '', legChipsHtml = '', childrenMap, isExtra = false) {
const entries = entriesForDay(dateStr, tripId);
const key = `${dateStr}|${tripId}`;
const isToday = dateStr === todayStr() && !tripId;
const unfiledCount = isToday ? data.tasks.filter((t) => t.bucket === 'inbox').length : 0;
const removable = isExtra && entries.length === 0 && !legChipsHtml;
const removeX = removable ? `<span class="tag-x" data-planner-remove-extraday="${dateStr}" title="Remove this day">&times;</span>` : '';
const isEmpty = entries.length === 0 && !legChipsHtml && !unfiledCount && !airbnbSegmentsForDay(dateStr).length && !mirrorEntriesForDay(dateStr, tripId).length;
const expanded = !isEmpty || expandedPlannerDays.has(key);

if (!expanded) {
return `<div class="planner-day planner-day-collapsed alloc-target" data-planner-day="${dateStr}" data-planner-trip="${tripId}">
<span class="planner-day-collapsed-label" data-planner-day-toggle="${key}">${formatDayLabel(dateStr)}</span>${removeX}
</div>`;
}

const addKind = plannerAddOpenKeys.get(key);
return `<div class="planner-day alloc-target" data-planner-day="${dateStr}" data-planner-trip="${tripId}">
<div class="planner-day-label"${isEmpty ? ` data-planner-day-toggle="${key}"` : ''}>${formatDayLabel(dateStr)}${removeX}<button type="button" class="planner-day-add-toggle" data-planner-add-toggle="${dateStr}" data-planner-add-trip="${tripId}" title="Add something for this day">+</button></div>
${unfiledCount ? `<div class="planner-unfiled-banner" data-goto-tab="tasks" title="Go file them">${unfiledCount} unfiled task${unfiledCount === 1 ? '' : 's'}</div>` : ''}
${legChipsHtml}
${plannerMirrorChipsHtml(dateStr, tripId)}
<div class="planner-day-entries">${entries.map((e) => plannerEntryHtml(e, childrenMap)).join('')}</div>
${addKind ? dayAddAreaHtml(dateStr, tripId, addKind) : ''}
${airbnbStripeHtml(dateStr)}
</div>`;
}

function mainGridHtml(childrenMap) {
const days = mainGridDays();
const base = new Set(Array.from({ length: MAIN_HORIZON_DAYS }, (_, i) => dateStrAdd(todayStr(), i)));
return days.map((d) => plannerDayHtml(d, '', '', childrenMap, !base.has(d))).join('');
}

// Confirmed live as a real problem: a long-lived priority pool (40+
// connections for a heavy Tinder-import user) stacked one full row per
// card reads as "big and ugly" regardless of how compact any one card
// is -- there's just no getting 40 rows to look small. Same "show a
// sane default, expand on request" idea as Nudges' own TOP_N, but a
// plain click-to-expand rather than a curated pick, since every item
// here is equally actionable (nothing here is worth silently ranking
// above another). Session-only UI state, same as this file's own
// plannerAddOpenKeys -- never persisted, resets on reload.
const POOL_COLLAPSE_LIMIT = 8;
const expandedPools = new Set(); // 'priority' | 'activities'
// Which Date Event cards (below, the full-width section) are expanded to
// their detail view -- same session-only Set idiom as expandedPools just
// above and travel.js's own expandedLegs.
const expandedDateEvents = new Set();
function poolListHtml(cards, poolKey) {
if (cards.length <= POOL_COLLAPSE_LIMIT || expandedPools.has(poolKey)) {
const collapseBtn = cards.length > POOL_COLLAPSE_LIMIT
? `<button type="button" class="planner-pool-more" data-planner-pool-more="${poolKey}">Show fewer</button>` : '';
return cards.join('') + collapseBtn;
}
const remaining = cards.length - POOL_COLLAPSE_LIMIT;
return cards.slice(0, POOL_COLLAPSE_LIMIT).join('')
+ `<button type="button" class="planner-pool-more" data-planner-pool-more="${poolKey}">Show ${remaining} more…</button>`;
}

function priorityPoolHtml() {
const priority = data.connections.filter(isPriorityConnection);
if (!priority.length) return '<div class="empty">No priority connections yet — pin someone (📌) below, on the <span class="inline-goto-link" data-goto-tab="dating" data-goto-target="#connections-panel">Contacts tab</span>, or they\'ll appear automatically once things reach "Planning to meet" or later.</div>';
const cards = priority.map((c) => `<div class="planner-pool-card alloc-card" draggable="true" data-planner-drag="connection:${c.id}">
<span class="planner-entry-link" data-planner-open-connection="${c.id}">${avatarHtml(c.photoId, c.name, 'sm')}<span>${escapeHtml(c.name)}</span></span>
${IS_IOS ? `<select class="planner-select" data-planner-place="connection:${c.id}"><option value="">Place on…</option>${plannerDaySelectOptionsHtml()}</select>` : ''}
</div>`);
return poolListHtml(cards, 'priority');
}

// Every task already placed somewhere (any day, any trip) as a
// kind:'task' entry -- the pool only ever offers an UNPLACED priority
// task, so dragging one off the pool doesn't leave a ghost duplicate
// still sitting there.
function placedTaskIds() {
return new Set(data.plannerEntries.filter((e) => e.kind === 'task').map((e) => e.taskId));
}

function priorityTaskPoolHtml(childrenMap) {
const placed = placedTaskIds();
const priority = data.tasks.filter((t) => !placed.has(t.id) && isPriorityTask(t, childrenMap));
if (!priority.length) return '<div class="empty">Nothing urgent, important, due within 7d, or starting within 2d right now.</div>';
const cards = priority.map((t) => `<div class="planner-pool-card alloc-card" draggable="true" data-planner-drag="task:${t.id}">
<span class="planner-entry-link" data-planner-open-task="${t.id}">${taskFlagIconHtml(t)}<span>${escapeHtml(displayTaskTitle(t))}</span></span>
${dateBadgeHtml(t)}${childCountHtml(t, childrenMap)}
${IS_IOS ? `<select class="planner-select" data-planner-place="task:${t.id}"><option value="">Place on…</option>${plannerDaySelectOptionsHtml()}</select>` : ''}
</div>`);
return poolListHtml(cards, 'tasks');
}

// The auto-priority filter (flag OR stage) is deliberately narrow -- this
// picker is the escape hatch for anyone else worth dragging in just for a
// particular window (a friend visiting, a family member), without having
// to go pin them on the Dating tab first. Picking someone here sets the
// same priorityFlag the 📌 button on their connection card does, so they
// keep showing up in this pool afterwards too, not just for one drag.
function addConnectionToPriority(connId) {
const c = data.connections.find((x) => x.id === connId);
if (!c) return;
if (!c.priorityFlag) { c.priorityFlag = true; queueSave(); }
// Cleared before renderPlanner() re-renders the picker, so it resets to
// its placeholder instead of renderConnPicker restoring the just-picked
// value (which would leave it looking stuck on the last person added).
const picker = document.getElementById('planner-add-connection-picker');
if (picker) picker.value = '';
renderPlanner();
}

// eventTime/location/endTime (js/state.js's blankPlannerActivity, filled by
// Mail's ICS-or-AI date-event waterfall) are deliberately never written out
// inline on a card -- a hover tooltip plus a small outbound map link
// instead, shared by both places an activity's title renders below.
function activityDetailTitle(a) {
const bits = [];
if (a.eventTime) bits.push(a.endTime ? `${a.eventTime}–${a.endTime}` : a.eventTime);
// Just the venue, not the whole address -- confirmed live this was
// otherwise showing "Electric Ballroom, London, Vereinigtes
// Königreich" on a day-grid card/pool card/Date Events summary line,
// where city+country is clutter, not information (you already know
// which city your own trip/date is in). The full address is still
// there in full, unshortened, in the expanded Location field below --
// this only shortens the AT-A-GLANCE line.
if (a.location) bits.push(a.location.split(',')[0].trim());
return bits.join(' · ');
}
function activityPinHtml(a) {
if (!a.location) return '';
return ` <a class="planner-pin-link" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a.location)}" target="_blank" rel="noopener" title="${escapeHtml(a.location)}">&#128205;</a>`;
}
// The booking's own "Manage booking"/"View ticket" URL, when Mail's
// extraction found one (js/state.js's blankPlannerActivity.link) -- same
// small-glyph-next-to-the-title treatment as the map pin above, never
// written out as a full URL on the card.
function activityLinkHtml(a) {
if (!a.link) return '';
return ` <a class="planner-pin-link" href="${escapeHtml(safeHref(a.link))}" target="_blank" rel="noopener" title="Open reference">&#128279;</a>`;
}
// A QR/ticket image or PDF Mail's extraction grabbed from the email
// (js/state.js's blankPlannerActivity.attachments, same shape/mechanism
// tasks.js's attachmentsHtml and travel.js's legCardHtml already show) --
// opens the first one directly rather than a full attach-row list, since
// there's realistically ever one ticket per idea; the tooltip names all of
// them for the rare case there's more.
function activityAttachHtml(a) {
if (!a.attachments || !a.attachments.length) return '';
const names = a.attachments.map((f) => f.name || 'attachment').join(', ');
return ` <span class="planner-pin-link" data-planner-attach-open="${escapeHtml(a.id)}" title="Open ${escapeHtml(names)}">&#128206;</span>`;
}

function activitiesPoolHtml() {
if (!data.plannerActivities.length) return '<div class="empty">Nothing yet — add one below.</div>';
const cards = data.plannerActivities.map((a) => {
// connectionId is optional -- set by Mail's "+ date event" action
// (js/features/mail.js), blank for an idea added here directly. Same
// quietly-omit-a-dangling-reference rule as plannerEntryHtml's own
// activity branch.
const conn = a.connectionId ? data.connections.find((x) => x.id === a.connectionId) : null;
const detailTitle = activityDetailTitle(a);
return `<div class="planner-pool-card alloc-card" draggable="true" data-planner-drag="activity:${a.id}">
<span${detailTitle ? ` title="${escapeHtml(detailTitle)}"` : ''}>${escapeHtml(a.title)}</span>${activityPinHtml(a)}${activityLinkHtml(a)}${activityAttachHtml(a)}
${conn ? connectionChipHtml(conn) : ''}
<span class="tag-x" data-planner-del-activity="${a.id}" title="Remove from the list">&times;</span>
${IS_IOS ? `<select class="planner-select" data-planner-place="activity:${a.id}"><option value="">Place on…</option>${plannerDaySelectOptionsHtml()}</select>` : ''}
</div>`;
});
return poolListHtml(cards, 'activities');
}

// ---- A real home for Date Events (Phase 5) ----
//
// activitiesPoolHtml above stays exactly as it is for its own job -- a
// compact drag source for placing an idea on the grid. This is a
// separate, full-width section with real room: passengers, confirmation
// ref, booking status, the attachment gallery, and its own sort/filter
// chips -- the exact treatment books.js's own booksControlsHtml already
// established, copied directly rather than reinvented.
let dateEventsSort = 'date'; // 'date' | 'title'
let dateEventsFilter = 'all'; // 'all' | 'events' | 'dates'
// Hidden by default -- same "a trip 7+ days past just clutters the
// default list" reasoning as travel.js's own showPastTrips, confirmed
// live as a real complaint: completed Date Events never dropped out of
// view on their own. An undated activity (entry?.date blank) is never
// treated as past -- nothing to compare against, so it stays visible.
let showPastDateEvents = false;

// A "date" is an Event that happens to be with a connection -- derived
// from connectionId's existing presence/meaning rather than a second
// field that could drift out of sync with it. If this proves too blunt
// in practice (an event merely tagged with a connection, not a romantic
// one) that's a real, separate follow-up, not guessed at now.
function isDateEvent(a) { return !!a.connectionId; }

// The entry (if any) that places this activity on a day -- an activity
// can exist with none yet (an undated idea), which sorts/shows last
// rather than erroring.
function entryForActivity(a) {
return data.plannerEntries.find((e) => e.kind === 'activity' && e.activityId === a.id) || null;
}

function dateEventsControlsHtml() {
if (!data.plannerActivities.length) return '';
const sortChip = (v, label) => `<button type="button" class="overview-chip${dateEventsSort === v ? ' active' : ''}" data-dateevents-sort="${v}">${label}</button>`;
const filterChip = (v, label) => `<button type="button" class="overview-chip${dateEventsFilter === v ? ' active' : ''}" data-dateevents-filter="${v}">${label}</button>`;
return `<div class="overview-chips" style="margin-bottom:8px;">
<span class="settings-note" style="margin:0;">Sort:</span>
${sortChip('date', 'Date')}${sortChip('title', 'Title')}
<span class="settings-note" style="margin:0 0 0 10px;">Show:</span>
${filterChip('all', 'All')}${filterChip('events', 'Events')}${filterChip('dates', 'Dates')}
<button type="button" class="overview-chip${showPastDateEvents ? ' active' : ''}" data-dateevents-show-past>${showPastDateEvents ? 'Hide past' : 'Show past'}</button>
</div>`;
}

function visibleDateEvents() {
let list = [...data.plannerActivities];
if (dateEventsFilter === 'events') list = list.filter((a) => !isDateEvent(a));
else if (dateEventsFilter === 'dates') list = list.filter(isDateEvent);
if (!showPastDateEvents) {
const today = todayStr();
list = list.filter((a) => (entryForActivity(a)?.date || '') >= today || !entryForActivity(a)?.date);
}
if (dateEventsSort === 'title') {
list.sort((a, b) => a.title.localeCompare(b.title));
} else {
const dateFor = (a) => entryForActivity(a)?.date || '9999-99-99';
list.sort((a, b) => dateFor(a).localeCompare(dateFor(b)) || a.title.localeCompare(b.title));
}
return list;
}

// Same shape/dataset-per-field idiom as travel.js's own passengerRowHtml,
// keyed by activityId alone rather than tripId+legId -- a Date Event
// isn't nested under a trip the way a leg is nested under one.
function dateEventPassengerRowHtml(a, p) {
return `<div class="attach-row" data-de-passenger-row="${p.id}">
<input type="text" data-de-passenger-field="name" data-de-passenger-id="${p.id}" data-activity-id="${a.id}" value="${escapeHtml(p.name)}" placeholder="Name" style="flex:1;min-width:100px;">
<input type="text" data-de-passenger-field="seat" data-de-passenger-id="${p.id}" data-activity-id="${a.id}" value="${escapeHtml(p.seat)}" placeholder="Seat" style="width:56px;">
<span class="tag-x" data-de-passenger-remove="${p.id}" data-activity-id="${a.id}" title="Remove">&times;</span>
</div>`;
}

function dateEventCardHtml(a) {
const expanded = expandedDateEvents.has(a.id);
const conn = a.connectionId ? data.connections.find((x) => x.id === a.connectionId) : null;
const entry = entryForActivity(a);
const detailTitle = activityDetailTitle(a);
return `<div class="alloc-card" data-dateevent-card="${a.id}" style="margin-top:8px;">
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
<span class="leg-toggle" data-dateevent-toggle="${a.id}" title="${expanded ? 'Collapse' : 'Expand'}">${expanded ? '&#9662;' : '&#9656;'}</span>
<input type="text" data-dateevent-title="${a.id}" value="${escapeHtml(a.title)}" placeholder="Title" style="flex:1;min-width:120px;font-weight:600;">
<select data-dateevent-status="${a.id}">
${LEG_STATUSES.map((s) => `<option value="${s}"${s === a.bookingStatus ? ' selected' : ''}>${escapeHtml(LEG_STATUS_LABELS[s])}</option>`).join('')}
</select>
${conn ? connectionChipHtml(conn) : ''}
<span class="settings-note" style="margin:0;">${entry ? escapeHtml(entry.date) : 'Undated'}${detailTitle ? ` &middot; ${escapeHtml(detailTitle)}` : ''}</span>
<span class="del-x" data-dateevent-delete="${a.id}" title="Delete">&times;</span>
</div>
${expanded ? `
<div class="details-grid" style="background:var(--slate-bg);">
<div class="field-block"><span class="field-label">Confirmation ref</span><input type="text" data-dateevent-confref="${a.id}" value="${escapeHtml(a.confirmationRef)}" placeholder="If known"></div>
<div class="field-block"><span class="field-label">Location</span><input type="text" data-dateevent-location="${a.id}" value="${escapeHtml(a.location)}" placeholder="Venue/address"></div>
<div class="field-block"><span class="field-label">Date</span><input type="date" data-dateevent-date="${a.id}" value="${escapeHtml(entry ? entry.date : '')}"></div>
<div class="field-block"><span class="field-label">Time</span><input type="time" data-dateevent-eventtime="${a.id}" value="${escapeHtml(a.eventTime)}"></div>
<div class="field-block"><span class="field-label">Part of a trip?</span>
${tripPickerHtml(`dateevent-trip-${a.id}`, 'Not part of a trip', { value: a.tripId || '', rangeFor: tripRangeFor, extraRowsHtml: pickerExtraRowHtml('', 'Not part of a trip'), inputAttrs: `data-dateevent-trip="${escapeHtml(a.id)}"`, className: 'block' })}
</div>
</div>
<div style="margin-top:8px;">
<span class="field-label">Passengers</span>
<div style="display:flex;flex-direction:column;gap:4px;margin-top:4px;">
${a.passengers.map((p) => dateEventPassengerRowHtml(a, p)).join('')}
</div>
<div class="attach-row">
<input type="text" class="tag-add-input" data-de-passenger-add-name="${a.id}" placeholder="+ passenger name">
<input type="text" class="tag-add-input" data-de-passenger-add-seat="${a.id}" placeholder="Seat" style="width:56px;">
<button class="todo-add-btn" type="button" data-de-passenger-add="${a.id}">Add</button>
</div>
</div>
${a.attachments.length ? `<div style="margin-top:6px;">${a.attachments.map((f) => `<div class="attach-row"><button class="attach-name" type="button" data-dateevent-attach-open="${a.id}" data-attach-id="${escapeHtml(f.id)}">${escapeHtml(f.name || 'file')}</button><span class="attach-size">${escapeHtml(formatBytes(f.size))}</span></div>`).join('')}</div>` : ''}
<textarea data-dateevent-notes="${a.id}" placeholder="Notes" style="width:100%;margin-top:8px;min-height:44px;">${escapeHtml(a.notes)}</textarea>
<div style="display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap;">
<select class="settings-input" data-dateevent-cal="${a.id}" style="max-width:220px;"><option value="">Loading your calendars…</option></select>
<button type="button" class="todo-add-btn" data-dateevent-check-cal="${a.id}">&#128197; Check/update calendar</button>
<span class="sync-status" data-dateevent-cal-status="${a.id}">${a.googleEventId ? 'Already linked to your calendar.' : ''}</span>
</div>
` : ''}
</div>`;
}

function dateEventsSectionHtml() {
const list = visibleDateEvents();
if (!list.length) return data.plannerActivities.length ? '<div class="empty">Nothing matches this filter.</div>' : '<div class="empty">No Date Events yet — add one above, or capture one from an email in Mail.</div>';
return list.map(dateEventCardHtml).join('');
}

// A leg's date fields are free text (travel.js's legFieldRowHtml normalizes
// them to a fixed form on capture, but older/AI-extracted values may still
// be loose) -- parseLooseDateTime (utils.js) is the shared parser travel.js
// also uses, so both sides tolerate the same shapes identically. `hintYear`
// corrects a year-less date to the trip's own known year rather than
// whatever Date.parse would otherwise guess. Doesn't handle a trip spanning
// a New Year's Eve boundary correctly (a leg dated "2 Jan" would get the
// trip's START year, not start+1) -- a real but rare imperfection, and a
// wrong-year bucket is still strictly better than the leg vanishing
// entirely.
function legDatesFor(leg, hintYear) {
const fields = LEG_DATE_FIELDS[leg.kind] || [];
return fields.map((f) => parseLooseDateTime(leg.fields[f], hintYear)?.date).filter(Boolean);
}

function legChipsForDay(trip, dateStr) {
const hintYear = trip.startDate ? parseInt(trip.startDate.slice(0, 4), 10) : undefined;
const legs = trip.legs.filter((l) => legDatesFor(l, hintYear).includes(dateStr));
if (!legs.length) return '';
return `<div class="planner-leg-chips">${legs.map((l) => `<span class="planner-leg-chip" data-planner-open-trip="${escapeHtml(trip.id)}" title="Already scheduled — click to edit on the Travel tab">${escapeHtml(l.label || l.kind)}</span>`).join('')}</div>`;
}

// Best-known bounds, falling back to legs' earliest/latest dated fields when
// the trip-level dates aren't filled in yet -- same "refined as legs fill
// in" reasoning blankTrip's own comment already documents.
function tripRangeFor(trip) {
let start = trip.startDate, end = trip.endDate;
if (!start || !end) {
// Explicit wrapper, not a bare `legDatesFor` reference -- flatMap's
// callback gets (leg, index, array), and legDatesFor's 2nd param is
// hintYear; passing it directly would silently feed the array INDEX in as
// a year (setFullYear(1), setFullYear(2)...) for every leg after the
// first. No year hint available at this point anyway -- that's exactly
// what this fallback is trying to establish.
const legDates = trip.legs.flatMap((l) => legDatesFor(l)).sort();
if (legDates.length) {
start = start || legDates[0];
end = end || legDates[legDates.length - 1];
}
}
return { start, end };
}

// Who's actually reachable at a trip's destination(s), pickable straight
// into that trip's own day grid -- "who's around while I'm there" rather
// than making the user go check Connections' City field separately.
// foldDiacritics matches knownCityMap's own reasoning (utils.js) for
// loosely matching a place name; the dormant/paused exclusion matches the
// app's established "who's actually in rotation" predicate pair (see e.g.
// connections.js's reachOutOverdueAmount).
function connectionsAtDestinations(destinations) {
const wanted = (destinations || []).map((d) => foldDiacritics(String(d).trim().toLowerCase())).filter(Boolean);
if (!wanted.length) return [];
return data.connections.filter((c) => !isDormantStage(c.stage) && !isTravelPaused(c)
&& (c.location || []).some((loc) => wanted.includes(foldDiacritics(String(loc).trim().toLowerCase()))));
}

function destinationConnectionsPoolHtml(trip) {
if (!trip.destinations.length) return '';
const matches = connectionsAtDestinations(trip.destinations);
const body = matches.length
? `<div class="planner-pool-list">${matches.map((c) => `<div class="planner-pool-card alloc-card" draggable="true" data-planner-drag="connection:${c.id}">
<span class="planner-entry-link" data-planner-open-connection="${c.id}">${avatarHtml(c.photoId, c.name, 'sm')}<span>${escapeHtml(c.name)}</span></span>
${IS_IOS ? `<select class="planner-select" data-planner-place="connection:${c.id}"><option value="">Place on…</option>${plannerDaySelectOptionsHtml()}</select>` : ''}
</div>`).join('')}</div>`
: `<div class="empty">No non-archived connections listed at ${escapeHtml(trip.destinations.join(', '))} yet.</div>`;
return `<h4>Connections in ${escapeHtml(trip.destinations.join(', '))}</h4>${body}`;
}

// Shared with plannerMirrorChipsHtml's own label for a trip-owned entry.
function tripLabel(trip) {
return trip.title || trip.destinations.join(', ') || 'Trip';
}

function tripPanelHtml(trip, childrenMap) {
const { start, end } = tripRangeFor(trip);
if (!start || !end || start > end) return ''; // nothing dated yet -- nothing to lay a grid out against
const days = [];
let cur = start;
// A trip's real length rather than a fixed cap would be nicer, but a
// runaway loop from a garbage date is worse than a capped one -- 60 days
// covers any real holiday with headroom.
for (let i = 0; i < 60 && cur <= end; i++) { days.push(cur); cur = dateStrAdd(cur, 1); }
return `<div class="planner-trip-panel">
<h3 class="planner-trip-title-link" data-planner-open-trip="${trip.id}" title="Open this trip on the Travel tab">${escapeHtml(tripLabel(trip))}</h3>
<div class="planner-grid planner-grid-trip">${days.map((d) => plannerDayHtml(d, trip.id, legChipsForDay(trip, d), childrenMap)).join('')}</div>
${destinationConnectionsPoolHtml(trip)}
</div>`;
}

// Fills in any day of the trip's KNOWN range that hasn't already been
// synced for a given person -- idempotent and safe to call repeatedly (on
// every Planner render, and right after someone's added to a trip), since
// autoPlacedDates permanently marks a (person, date) pair as handled the
// first time, so a day the user later drags this person OFF never gets
// silently re-filled, even if the trip's dates are edited again
// afterwards. Only ever ADDS entries -- a date range that shrinks is left
// alone, same "no silent deletion" reasoning airbnb.js and
// tinderimport.js's overrideFallbackFrom marker already follow elsewhere.
function syncTripPeopleEntries(trip) {
if (!trip) return;
const { start, end } = tripRangeFor(trip);
if (!start || !end || start > end) return;
let changed = false;
trip.people.forEach((p) => {
// 'self' has no connection to place, and freetext-only people (added
// via the picker's "someone not in Connections yet" row) have no
// connectionId either -- nothing for a planner entry to point at.
if (!p.connectionId || p.relation === 'self') return;
if (!Array.isArray(p.autoPlacedDates)) p.autoPlacedDates = [];
let cur = start;
for (let i = 0; i < 60 && cur <= end; i++) { // same 60-day cap tripPanelHtml's own day loop already uses
if (!p.autoPlacedDates.includes(cur)) {
p.autoPlacedDates.push(cur);
data.plannerEntries.push(blankPlannerEntry({ date: cur, tripId: trip.id, kind: 'connection', connectionId: p.connectionId }));
changed = true;
}
cur = dateStrAdd(cur, 1);
}
});
if (changed) queueSave();
}

function renderPlanner() {
const panel = document.getElementById('planner-panel');
if (!panel) return; // tab not in this build's DOM
const childrenMap = buildChildrenMap();
const priorityEl = document.getElementById('planner-priority-pool');
const taskPoolEl = document.getElementById('planner-task-pool');
const activitiesEl = document.getElementById('planner-activities-pool');
const gridEl = document.getElementById('planner-main-grid');
const tripsEl = document.getElementById('planner-trips');
priorityEl.innerHTML = priorityPoolHtml();
if (taskPoolEl) taskPoolEl.innerHTML = priorityTaskPoolHtml(childrenMap);
renderConnPicker('planner-add-connection-picker', 'Add someone else&hellip;', '');
activitiesEl.innerHTML = activitiesPoolHtml();
gridEl.innerHTML = mainGridHtml(childrenMap);
const dateEventsControlsEl = document.getElementById('planner-dateevents-controls');
const dateEventsListEl = document.getElementById('planner-dateevents-list');
if (dateEventsControlsEl) dateEventsControlsEl.innerHTML = dateEventsControlsHtml();
if (dateEventsListEl) {
dateEventsListEl.innerHTML = dateEventsSectionHtml();
bindConnectionChips(); // for each expanded Date Event's optional connection chip
// Lazy-populate each expanded card's own calendar select, same
// load-once-on-open idiom mail.js's "Check calendar" action already
// uses -- only the EXPANDED cards render this select at all, so this
// never fires for a collapsed one. Checked for a real sign-in FIRST
// (canAttemptGoogleAction never itself prompts) -- confirmed live that
// skipping this check and calling listCalendars() straight away pops a
// real Google sign-in window the instant a card is expanded, with no
// click of the user's own aimed at Google at all, exactly the
// unwanted-popup case googleauth.js's own getAccessToken comment warns
// against.
dateEventsListEl.querySelectorAll('[data-dateevent-cal]').forEach((select) => {
import('../sync/googleauth.js').then(({ canAttemptGoogleAction }) => canAttemptGoogleAction()).then((signedIn) => {
if (!signedIn) { select.innerHTML = '<option value="">Sign in to Google at the top of Overview first</option>'; return; }
return import('../googlecalendar.js').then(({ listCalendars }) => listCalendars()).then((cals) => {
select.innerHTML = cals.length ? cals.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.summary)}</option>`).join('') : '<option value="">No calendars found</option>';
});
}).catch(() => { select.innerHTML = '<option value="">Couldn\'t load calendars</option>'; });
});
}
// Same "this is about what's coming up, not history" reasoning as the
// Airbnb sync's own past-reservation exclusion -- a trip that's already
// finished (a real end date, already before today) has nothing left to
// plan, so its whole mini-grid panel is dropped rather than sitting
// here as dead weight below the still-relevant ones. An undated trip
// (tripRangeFor has no end yet) is left alone here -- tripPanelHtml
// already renders nothing for it either way, nothing to filter.
const today = todayStr();
const sortedTrips = [...data.trips]
.filter((t) => { const { end } = tripRangeFor(t); return !end || end >= today; })
.sort((a, b) => {
const as = tripRangeFor(a).start || '9999', bs = tripRangeFor(b).start || '9999';
return as.localeCompare(bs) || a.createdAt.localeCompare(b.createdAt);
});
// General backstop for syncTripPeopleEntries() -- covers a trip whose
// dates only just became known (a start/end date typed in, a leg date
// filled in) with no hook needed anywhere in travel.js for date edits;
// the very next time this tab renders, it catches up. Cheap and
// idempotent when there's nothing new to add.
sortedTrips.forEach(syncTripPeopleEntries);
const tripPanels = sortedTrips.map((trip) => tripPanelHtml(trip, childrenMap)).filter(Boolean).join('');
tripsEl.innerHTML = tripPanels || '<div class="empty">No trips with known dates yet — add dates on the <span class="inline-goto-link" data-goto-tab="travel">Travel tab</span> and they\'ll show up here.</div>';
hydratePhotoBackgrounds(priorityEl);
hydratePhotoBackgrounds(gridEl);
hydratePhotoBackgrounds(tripsEl);
bindPlannerEvents(panel);
}

function bindPlannerEvents(root) {
root.querySelectorAll('[data-planner-pool-more]').forEach((btn) => {
btn.addEventListener('click', () => {
const key = btn.dataset.plannerPoolMore;
if (expandedPools.has(key)) expandedPools.delete(key); else expandedPools.add(key);
renderPlanner();
});
});
// The touch/no-drag fallback -- see plannerDaySelectOptionsHtml's own
// comment. Parses the same "kind:refId" / "date|tripId" encodings the
// drag payload and drop-zone dataset already use, then calls the exact
// same placeEntry/moveEntry the drag path calls, so the two routes can
// never produce different results for the same action.
root.querySelectorAll('[data-planner-place]').forEach((sel) => {
sel.addEventListener('change', () => {
if (!sel.value) return;
const sep = sel.dataset.plannerPlace.indexOf(':');
const kind = sel.dataset.plannerPlace.slice(0, sep);
const refId = sel.dataset.plannerPlace.slice(sep + 1);
const [date, tripId] = sel.value.split('|');
placeEntry(kind, refId, date, tripId);
});
});
root.querySelectorAll('[data-planner-move]').forEach((sel) => {
sel.addEventListener('change', () => {
const [date, tripId] = sel.value.split('|');
moveEntry(sel.dataset.plannerMove, date, tripId);
});
});
root.querySelectorAll('[data-planner-drag]').forEach((card) => {
card.addEventListener('dragstart', (e) => {
e.dataTransfer.setData('text/plain', card.dataset.plannerDrag);
e.dataTransfer.effectAllowed = 'move';
card.classList.add('dragging');
plannerDragActive = true;
});
card.addEventListener('dragend', () => { card.classList.remove('dragging'); plannerDragActive = false; });
});
root.querySelectorAll('[data-planner-entry]').forEach((card) => {
card.addEventListener('dragstart', (e) => {
e.dataTransfer.setData('text/plain', `entry:${card.dataset.plannerEntry}`);
e.dataTransfer.effectAllowed = 'move';
card.classList.add('dragging');
plannerDragActive = true;
});
card.addEventListener('dragend', () => { card.classList.remove('dragging'); plannerDragActive = false; });
// Drop-between-two-cards (within-day reordering) -- only intercepts an
// already-placed entry: a pool-card payload dropped on a card's edge
// still bubbles up to the day zone's own drop handler below and places
// normally, so today's placement behaviour is untouched.
card.addEventListener('dragover', (e) => {
if (!e.dataTransfer.types.includes('text/plain')) return;
e.preventDefault();
e.stopPropagation(); // keep the day box's own 'over' highlight from double-firing underneath
const before = (e.clientY - card.getBoundingClientRect().top) < card.offsetHeight / 2;
card.classList.toggle('drop-before', before);
card.classList.toggle('drop-after', !before);
});
card.addEventListener('dragleave', () => card.classList.remove('drop-before', 'drop-after'));
card.addEventListener('drop', (e) => {
const payload = e.dataTransfer.getData('text/plain');
if (!payload.startsWith('entry:')) return; // not an already-placed card -- let it bubble to the day zone
e.preventDefault();
e.stopPropagation();
const before = card.classList.contains('drop-before');
card.classList.remove('drop-before', 'drop-after');
const zone = card.closest('[data-planner-day]');
reorderEntry(payload.slice('entry:'.length), card.dataset.plannerEntry, { before, date: zone.dataset.plannerDay, tripId: zone.dataset.plannerTrip || '' });
});
});
root.querySelectorAll('[data-planner-day]').forEach((zone) => {
zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
zone.addEventListener('dragleave', () => zone.classList.remove('over'));
zone.addEventListener('drop', (e) => {
e.preventDefault();
zone.classList.remove('over');
const payload = e.dataTransfer.getData('text/plain');
const sep = payload.indexOf(':');
if (sep < 0) return;
const kind = payload.slice(0, sep);
const refId = payload.slice(sep + 1);
const date = zone.dataset.plannerDay;
const tripId = zone.dataset.plannerTrip || '';
if (kind === 'entry') moveEntry(refId, date, tripId);
else if (kind === 'connection' || kind === 'activity' || kind === 'task') placeEntry(kind, refId, date, tripId);
});
});
root.querySelectorAll('[data-planner-add-toggle]').forEach((btn) => {
btn.addEventListener('click', () => {
const key = `${btn.dataset.plannerAddToggle}|${btn.dataset.plannerAddTrip}`;
if (plannerAddOpenKeys.has(key)) plannerAddOpenKeys.delete(key); else plannerAddOpenKeys.set(key, 'activity');
renderPlanner();
if (plannerAddOpenKeys.has(key)) {
const input = document.querySelector(`[data-planner-add-input="${btn.dataset.plannerAddToggle}"][data-planner-add-trip="${btn.dataset.plannerAddTrip}"]`);
if (input) input.focus();
}
});
});
root.querySelectorAll('[data-planner-add-kind]').forEach((sel) => {
sel.addEventListener('change', () => {
const key = `${sel.dataset.plannerAddKind}|${sel.dataset.plannerAddTrip}`;
plannerAddOpenKeys.set(key, sel.value);
renderPlanner();
});
});
root.querySelectorAll('[data-planner-add-task-pick]').forEach((sel) => {
sel.addEventListener('change', (e) => {
if (!e.target.value) return;
const key = `${sel.dataset.plannerAddTaskPick}|${sel.dataset.plannerAddTrip}`;
plannerAddOpenKeys.delete(key); // close the add-form on success, same convention addActivityToDay already follows
placeEntry('task', e.target.value, sel.dataset.plannerAddTaskPick, sel.dataset.plannerAddTrip);
});
});
root.querySelectorAll('[data-planner-add-newtask]').forEach((input) => {
input.addEventListener('keydown', (e) => {
if (e.key !== 'Enter' || !input.value.trim()) return;
e.preventDefault();
const key = `${input.dataset.plannerAddNewtask}|${input.dataset.plannerAddTrip}`;
plannerAddOpenKeys.delete(key);
// Straight to 'next', not 'inbox' -- scheduling it onto a day IS the
// triage step, it shouldn't also need filing separately afterwards.
const task = captureTask({ title: input.value.trim(), bucket: 'next' });
placeEntry('task', task.id, input.dataset.plannerAddNewtask, input.dataset.plannerAddTrip);
});
});
root.querySelectorAll('[data-planner-add-conn-pick]').forEach((sel) => {
sel.addEventListener('change', (e) => {
if (!e.target.value) return;
const key = `${sel.dataset.plannerAddConnPick}|${sel.dataset.plannerAddTrip}`;
plannerAddOpenKeys.delete(key);
placeEntry('connection', e.target.value, sel.dataset.plannerAddConnPick, sel.dataset.plannerAddTrip);
});
});
root.querySelectorAll('[data-planner-add-recipe-pick]').forEach((sel) => {
sel.addEventListener('change', () => {
if (!sel.value) return;
const key = `${sel.dataset.plannerAddRecipePick}|${sel.dataset.plannerAddTrip}`;
plannerAddOpenKeys.delete(key);
placeEntry('recipe', sel.value, sel.dataset.plannerAddRecipePick, sel.dataset.plannerAddTrip);
});
});
root.querySelectorAll('[data-planner-add-input]').forEach((input) => {
const key =`${input.dataset.plannerAddInput}|${input.dataset.plannerAddTrip}`;
input.addEventListener('keydown', (e) => {
if (e.key === 'Escape') { plannerAddOpenKeys.delete(key); renderPlanner(); return; }
if (e.key !== 'Enter') return;
e.preventDefault();
// Cleared BEFORE the add -- addActivityToDay's own renderPlanner() (part
// of its normal queueSave+renderPlanner pattern) is what actually redraws
// the day box, so the key needs to already be gone by then, or that
// render just redraws the SAME now-stale input right back in (confirmed
// live: the input stayed visibly open, inert, after a successful add).
plannerAddOpenKeys.delete(key);
addActivityToDay(input.dataset.plannerAddInput, input.dataset.plannerAddTrip, input.value);
});
// Left empty and clicked away from -- close it rather than leaving a
// stray blank input sitting open in the day box.
input.addEventListener('blur', () => {
if (!input.value.trim() && plannerAddOpenKeys.has(key)) { plannerAddOpenKeys.delete(key); renderPlanner(); }
});
});
root.querySelectorAll('[data-planner-toggle-status]').forEach((btn) => {
btn.addEventListener('click', () => {
const entry = data.plannerEntries.find((e) => e.id === btn.dataset.plannerToggleStatus);
if (entry) setEntryStatus(entry.id, entry.status === 'draft' ? 'firm' : 'draft');
});
});
root.querySelectorAll('[data-planner-remove]').forEach((btn) => {
btn.addEventListener('click', () => removeEntry(btn.dataset.plannerRemove));
});
root.querySelectorAll('[data-planner-extend]').forEach((btn) => {
btn.addEventListener('click', () => extendEntry(btn.dataset.plannerExtend, 1));
});
root.querySelectorAll('[data-planner-shrink]').forEach((btn) => {
btn.addEventListener('click', () => extendEntry(btn.dataset.plannerShrink, -1));
});
// A mirror chip is read-only -- this just jumps to the real card, same
// scrollAndFlash "record-reference" convention every other in-app
// cross-reference already uses.
root.querySelectorAll('[data-planner-goto-entry]').forEach((chip) => {
chip.addEventListener('click', () => scrollAndFlash(`[data-planner-entry="${chip.dataset.plannerGotoEntry}"]`));
});
root.querySelectorAll('[data-planner-del-activity]').forEach((btn) => {
btn.addEventListener('click', () => {
if (confirm("Remove this from the things-to-do list? Any day it's already placed on loses it too.")) removeActivity(btn.dataset.plannerDelActivity);
});
});
root.querySelectorAll('[data-planner-attach-open]').forEach((el) => {
el.addEventListener('click', async () => {
const a = data.plannerActivities.find((x) => x.id === el.dataset.plannerAttachOpen);
const att = a?.attachments?.[0];
if (!att) return;
const { openAttachment } = await import('../files.js');
openAttachment(att).catch((err) => console.error("Couldn't open that attachment:", err));
});
});
// Same cross-tab jump already used by app.js's "Save & open profile" hash
// handler and nudges.js's goToTarget -- switch tab, expand that
// connection's Details, scroll/flash it. stopPropagation so a click here
// (inside a draggable card) never bubbles into anything drag-related.
root.querySelectorAll('[data-planner-open-connection]').forEach((el) => {
el.addEventListener('click', (e) => {
e.stopPropagation();
const id = el.dataset.plannerOpenConnection;
switchTab('dating');
expandConnection(id);
setTimeout(() => scrollAndFlash(`[data-conn-row="${id}"]`), 80);
});
});
// A planned recipe: same cross-tab jump, via the one canonical recipe
// reveal in recipes.js (Menu tab, card expanded, scrolled and flashed).
root.querySelectorAll('[data-planner-open-recipe]').forEach((el) => {
el.addEventListener('click', (e) => {
e.stopPropagation();
revealRecipe(el.dataset.plannerOpenRecipe);
});
});
// CLAUDE.md's task record-reference standard, verbatim: switchTab('tasks')
// -> revealTask(id). revealTask's own returnTo param means closing the
// expanded detail there lands back on Planner.
root.querySelectorAll('[data-planner-open-task]').forEach((el) => {
el.addEventListener('click', (e) => {
e.stopPropagation();
switchTab('tasks');
revealTask(el.dataset.plannerOpenTask, { returnTo: 'planner' });
});
});
// Quick-close -- calls the SAME toggleTaskDone the Tasks tab's own
// checkbox calls (tasks.js), so there's exactly one copy of the bucket-
// flip logic. Keeps both tabs' DOM in sync immediately rather than only
// on next full reload.
root.querySelectorAll('[data-planner-task-done]').forEach((cb) => {
cb.addEventListener('change', (e) => {
e.stopPropagation();
toggleTaskDone(cb.dataset.plannerTaskDone, cb.checked);
queueSave();
renderTasks();
renderPlanner();
});
});
root.querySelectorAll('[data-planner-remove-extraday]').forEach((x) => {
x.addEventListener('click', (e) => { e.stopPropagation(); removePlannerExtraDay(x.dataset.plannerRemoveExtraday); });
});
root.querySelectorAll('[data-planner-day-toggle]').forEach((el) => {
el.addEventListener('click', (e) => {
e.stopPropagation();
const key = el.dataset.plannerDayToggle;
if (expandedPlannerDays.has(key)) expandedPlannerDays.delete(key); else expandedPlannerDays.add(key);
renderPlanner();
});
});
root.querySelectorAll('[data-planner-open-trip]').forEach((el) => {
el.addEventListener('click', (e) => {
e.stopPropagation();
switchTab('travel');
revealTrip(el.dataset.plannerOpenTrip);
});
});
// Generic "this phrase just names a whole tab, not a specific record on
// it" link -- no scrollAndFlash target, unlike data-planner-open-trip
// above, since there's nothing more specific to point at (e.g.
// priorityPoolHtml's empty state naming the Dating tab in general, not
// any one connection).
root.querySelectorAll('[data-goto-tab]:not([data-goto-target])').forEach((el) => {
el.addEventListener('click', (e) => {
e.stopPropagation();
switchTab(el.dataset.gotoTab);
});
});

// ---- Date Events section (Phase 5) ----
root.querySelectorAll('[data-dateevents-sort]').forEach((btn) => {
btn.addEventListener('click', () => { dateEventsSort = btn.dataset.dateeventsSort; renderPlanner(); });
});
root.querySelectorAll('[data-dateevents-filter]').forEach((btn) => {
btn.addEventListener('click', () => { dateEventsFilter = btn.dataset.dateeventsFilter; renderPlanner(); });
});
root.querySelectorAll('[data-dateevents-show-past]').forEach((btn) => {
btn.addEventListener('click', () => { showPastDateEvents = !showPastDateEvents; renderPlanner(); });
});
root.querySelectorAll('[data-dateevent-toggle]').forEach((el) => {
el.addEventListener('click', () => {
const id = el.dataset.dateeventToggle;
if (expandedDateEvents.has(id)) expandedDateEvents.delete(id); else expandedDateEvents.add(id);
renderPlanner();
});
});
root.querySelectorAll('[data-dateevent-title]').forEach((input) => {
input.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === input.dataset.dateeventTitle);
if (a) { a.title = input.value.trim() || 'Untitled'; queueSave(); }
renderPlanner();
});
});
root.querySelectorAll('[data-dateevent-status]').forEach((sel) => {
sel.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === sel.dataset.dateeventStatus);
if (a && LEG_STATUSES.includes(sel.value)) { a.bookingStatus = sel.value; queueSave(); }
});
});
root.querySelectorAll('[data-dateevent-confref]').forEach((input) => {
input.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === input.dataset.dateeventConfref);
if (a) { a.confirmationRef = input.value.trim(); queueSave(); }
});
});
root.querySelectorAll('[data-dateevent-location]').forEach((input) => {
input.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === input.dataset.dateeventLocation);
if (a) { a.location = input.value.trim(); queueSave(); }
renderPlanner();
});
});
root.querySelectorAll('[data-dateevent-trip]').forEach((sel) => {
sel.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === sel.dataset.dateeventTrip);
if (a) { a.tripId = sel.value; queueSave(); }
});
});
// An undated event (one captured from an email with no date in it) is
// dated here; an already-placed one is moved to the new day.
root.querySelectorAll('[data-dateevent-date]').forEach((input) => {
input.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === input.dataset.dateeventDate);
if (!a || !input.value) return;
const existing = entryForActivity(a);
if (existing) moveEntry(existing.id, input.value, existing.tripId || '');
else placeEntry('activity', a.id, input.value, '');
});
});
root.querySelectorAll('[data-dateevent-eventtime]').forEach((input) => {
input.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === input.dataset.dateeventEventtime);
if (a) { a.eventTime = input.value.trim(); queueSave(); }
renderPlanner();
});
});
root.querySelectorAll('[data-dateevent-notes]').forEach((ta) => {
ta.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === ta.dataset.dateeventNotes);
if (a) { a.notes = ta.value; queueSave(); }
});
});
root.querySelectorAll('[data-dateevent-delete]').forEach((x) => {
x.addEventListener('click', () => {
const id = x.dataset.dateeventDelete;
if (!confirm('Delete this date event? It is removed from any day it is placed on too.')) return;
data.plannerActivities = data.plannerActivities.filter((a) => a.id !== id);
data.plannerEntries = data.plannerEntries.filter((e) => !(e.kind === 'activity' && e.activityId === id));
queueSave();
renderPlanner();
});
});
root.querySelectorAll('[data-de-passenger-field]').forEach((input) => {
input.addEventListener('change', () => {
const a = data.plannerActivities.find((x) => x.id === input.dataset.activityId);
const p = a?.passengers.find((x) => x.id === input.dataset.dePassengerId);
if (p) { p[input.dataset.dePassengerField] = input.value.trim(); queueSave(); }
});
});
root.querySelectorAll('[data-de-passenger-remove]').forEach((x) => {
x.addEventListener('click', () => {
const a = data.plannerActivities.find((y) => y.id === x.dataset.activityId);
if (a) { a.passengers = a.passengers.filter((p) => p.id !== x.dataset.dePassengerRemove); queueSave(); }
renderPlanner();
});
});
root.querySelectorAll('[data-de-passenger-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const id = btn.dataset.dePassengerAdd;
const a = data.plannerActivities.find((x) => x.id === id);
if (!a) return;
const nameInput = root.querySelector(`[data-de-passenger-add-name="${CSS.escape(id)}"]`);
const seatInput = root.querySelector(`[data-de-passenger-add-seat="${CSS.escape(id)}"]`);
if (!nameInput || !nameInput.value.trim()) return;
a.passengers.push({ id: uid(), name: nameInput.value.trim(), seat: (seatInput?.value || '').trim(), baggage: '' });
queueSave();
renderPlanner();
});
});
root.querySelectorAll('[data-dateevent-attach-open]').forEach((btn) => {
btn.addEventListener('click', async () => {
const a = data.plannerActivities.find((x) => x.id === btn.dataset.dateeventAttachOpen);
const att = a?.attachments.find((f) => f.id === btn.dataset.attachId);
if (att) {
const { openAttachment } = await import('../files.js');
openAttachment(att).catch((err) => console.error("Couldn't open that attachment:", err));
}
});
});
root.querySelectorAll('[data-dateevent-check-cal]').forEach((btn) => {
btn.addEventListener('click', async (e) => {
e.preventDefault();
const id = btn.dataset.dateeventCheckCal;
const activity = data.plannerActivities.find((a) => a.id === id);
if (!activity) return;
const statusEl = root.querySelector(`[data-dateevent-cal-status="${CSS.escape(id)}"]`);
const say = (msg) => { if (statusEl) statusEl.textContent = msg; };
const entry = entryForActivity(activity);
if (!entry) { say('Place this on a day first — nothing to search a date against yet.'); return; }
const calendarId = root.querySelector(`[data-dateevent-cal="${CSS.escape(id)}"]`)?.value || '';
if (!calendarId) { say('Pick a calendar first.'); return; }
const { canAttemptGoogleAction, hasCalendarWrite } = await import('../sync/googleauth.js');
if (!(await canAttemptGoogleAction())) { say('Sign in to Google at the top of Overview first.'); return; }
if (!hasCalendarWrite()) { statusEl.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in.'; return; }
btn.disabled = true;
say('Checking…');
try {
const { findEvents, createEvent } = await import('../googlecalendar.js');
if (activity.googleEventId && activity.googleCalendarId === calendarId) {
say('Already linked — nothing new created.');
btn.disabled = false;
return;
}
const candidates = await findEvents(calendarId, {
timeMin: `${dateStrAdd(entry.date, -1)}T00:00:00Z`, timeMax: `${dateStrAdd(entry.endDate || entry.date, 2)}T00:00:00Z`, q: activity.title,
});
if (candidates.length === 1) {
activity.googleEventId = candidates[0].id;
activity.googleCalendarId = calendarId;
say(`Matched an existing "${candidates[0].summary}" — adopted, nothing new created.`);
} else if (candidates.length > 1) {
say(`${candidates.length} existing events near ${entry.date} already match "${activity.title}" — too ambiguous to adopt automatically.`);
} else {
const created = await createEvent(calendarId, {
title: activity.title, description: [activity.location, activity.notes].filter(Boolean).join(' — '),
date: entry.date, endDate: allDayEndFor(entry.endDate, activity.eventTime), startTime: activity.eventTime || '', endTime: activity.endTime || '',
});
activity.googleEventId = created.id;
activity.googleCalendarId = calendarId;
say('Pushed to your calendar.');
}
queueSave();
} catch (err) {
console.error('Date event calendar check failed:', err);
say(`Couldn't check the calendar: ${err.message || err}`);
}
btn.disabled = false;
});
});
}

// ---- Push to Google Calendar ----
//
// Privacy: a pushed event's TITLE never carries a connection's name -- the
// whole reason this exists (the user's own words: not wanting "tomorrow's
// girl's name showing on my watch or phone while out for dinner today").
// It borrows a same-day activity's title if there is one ("Dinner"),
// otherwise falls back to a neutral placeholder. The real detail (who,
// draft/firm, notes) goes in the DESCRIPTION instead, which a watch face or
// lock-screen banner never surfaces -- only visible if the event is opened.

function calendarTitleFor(entry) {
if (entry.kind === 'activity') {
const a = data.plannerActivities.find((x) => x.id === entry.activityId);
return a ? a.title : 'Personal plans';
}
// A task's own title is fine to push as the event TITLE -- it's yours,
// not a connection's name, so none of the privacy reasoning above
// (never surface who a date is with) applies here.
if (entry.kind === 'task') {
const t = taskById(entry.taskId);
return t ? displayTaskTitle(t) : 'Personal plans';
}
// A recipe's name is fine as a title too (a meal to cook, nobody's name).
if (entry.kind === 'recipe') {
const rec = data.recipes.find((x) => x.id === entry.recipeId);
return rec ? `Cook: ${rec.name}` : 'Personal plans';
}
const sibling = data.plannerEntries.find((e) => e.kind === 'activity' && e.date === entry.date && (e.tripId || '') === (entry.tripId || ''));
if (sibling) {
const a = data.plannerActivities.find((x) => x.id === sibling.activityId);
if (a) return a.title;
}
return 'Personal plans';
}

function plannerEntrySummaryLabel(entry) {
if (entry.kind === 'connection') {
const c = data.connections.find((x) => x.id === entry.connectionId);
return c ? c.name : '(deleted connection)';
}
if (entry.kind === 'task') {
const t = taskById(entry.taskId);
return t ? displayTaskTitle(t) : '(deleted task)';
}
if (entry.kind === 'recipe') {
const rec = data.recipes.find((x) => x.id === entry.recipeId);
return rec ? `Cook: ${rec.name}` : '(deleted recipe)';
}
const a = data.plannerActivities.find((x) => x.id === entry.activityId);
return a ? a.title : '(removed activity)';
}

function calendarDescriptionFor(entry) {
const parts = [plannerEntrySummaryLabel(entry), entry.status === 'firm' ? 'Firm' : 'Draft'];
if (entry.notes && entry.notes.trim()) parts.push(entry.notes.trim());
return parts.join(' — ');
}

function pushListHtml() {
const firm = data.plannerEntries.filter((e) => e.status === 'firm');
if (!firm.length) return '<div class="empty">No firm plans yet — mark an entry Firm first.</div>';
return firm.map((e) => `<label class="pending-option">
<input type="checkbox" data-planner-push-check="${e.id}" ${e.calendarPushed ? '' : 'checked'}>
<span class="pending-option-info">
<strong>${escapeHtml(formatDayLabel(e.date))}${e.tripId ? ' · trip' : ''} — ${escapeHtml(plannerEntrySummaryLabel(e))}</strong>
<span class="compare-caption">${e.calendarPushed ? 'Already pushed — re-check to push again' : 'Not yet pushed'}</span>
</span>
</label>`).join('');
}

async function openPushPanel() {
const status = document.getElementById('planner-push-status');
const panel = document.getElementById('planner-push-panel');
status.textContent = '';
const { canAttemptGoogleAction, hasCalendarWrite } = await import('../sync/googleauth.js');
if (!(await canAttemptGoogleAction())) { status.textContent = 'Sign in to Google at the top of Overview first.'; return; }
if (!hasCalendarWrite()) { status.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in.'; return; }
const { listCalendars } = await import('../googlecalendar.js');
const calSelect = document.getElementById('planner-push-calendar');
try {
const calendars = await listCalendars();
if (!calendars.length) { status.textContent = "No calendars found on this account."; return; }
calSelect.innerHTML = calendars.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.summary)}</option>`).join('');
} catch (err) {
status.textContent = `Couldn't load your calendars: ${err.message}`;
return;
}
document.getElementById('planner-push-list').innerHTML = pushListHtml();
panel.hidden = false;
}

async function confirmPush() {
const status = document.getElementById('planner-push-status');
const calendarId = document.getElementById('planner-push-calendar').value;
if (!calendarId) { status.textContent = 'Pick a calendar first.'; return; }
const checked = [...document.querySelectorAll('[data-planner-push-check]:checked')].map((el) => el.dataset.plannerPushCheck);
if (!checked.length) { status.textContent = 'Nothing ticked.'; return; }
const { createEvent } = await import('../googlecalendar.js');
status.textContent = `Pushing ${checked.length}…`;
let pushed = 0, failed = 0;
for (const id of checked) {
const entry = data.plannerEntries.find((e) => e.id === id);
if (!entry) continue;
// A connection-kind entry has no activity, hence no eventTime, and stays
// all-day exactly as before -- only an activity-kind entry can carry a
// real time of day (blankPlannerActivity.eventTime/endTime).
const activity = entry.kind === 'activity' ? data.plannerActivities.find((a) => a.id === entry.activityId) : null;
try {
await createEvent(calendarId, {
title: calendarTitleFor(entry), description: calendarDescriptionFor(entry),
date: entry.date, endDate: allDayEndFor(entry.endDate, activity?.eventTime),
startTime: activity?.eventTime || '', endTime: activity?.endTime || '',
});
entry.calendarPushed = true;
pushed++;
} catch (err) {
failed++;
}
}
queueSave();
status.textContent = `Pushed ${pushed}${failed ? `, ${failed} failed` : ''}.`;
document.getElementById('planner-push-panel').hidden = true;
renderPlanner();
}

function initPlanner() {
bindConnPickers();
bindConnectionChips(); // for the optional connection chip on an activity card/entry, see plannerEntryHtml/activitiesPoolHtml
const addDayBtn = document.getElementById('planner-add-day-btn');
const addDayInput = document.getElementById('planner-add-day-input');
if (addDayBtn && addDayInput) {
addDayBtn.addEventListener('click', () => { addDayInput.style.display = ''; addDayInput.showPicker?.(); addDayInput.focus(); });
addDayInput.addEventListener('change', () => {
if (addDayInput.value) addPlannerExtraDay(addDayInput.value);
addDayInput.value = '';
addDayInput.style.display = 'none';
});
}
const activityInput = document.getElementById('planner-activity-input');
const activityResolveBtn = document.getElementById('planner-activity-resolve-btn');
bindForm('planner-activity-form', () => {
if (!activityInput) return;
const value = activityInput.value;
addActivity(value, looksLikeUrl(value) ? value.trim() : '');
activityInput.value = '';
if (activityResolveBtn) activityResolveBtn.hidden = true;
});
if (activityInput && activityResolveBtn) {
activityInput.addEventListener('input', () => { activityResolveBtn.hidden = !looksLikeUrl(activityInput.value); });
activityResolveBtn.addEventListener('click', async () => {
const url = activityInput.value.trim();
if (!looksLikeUrl(url)) return;
activityResolveBtn.disabled = true;
activityResolveBtn.textContent = 'Resolving…';
try {
const { resolveUrlTitle } = await import('../ai.js');
const title = await resolveUrlTitle(url);
if (title) activityInput.value = title;
} catch (err) {
console.error('Resolving URL title failed:', err);
} finally {
activityResolveBtn.disabled = false;
activityResolveBtn.textContent = '✨ Resolve title';
activityResolveBtn.hidden = true;
}
});
}
const pushBtn = document.getElementById('planner-push-btn');
const cancelBtn = document.getElementById('planner-push-cancel-btn');
const confirmBtn = document.getElementById('planner-push-confirm-btn');
if (pushBtn) pushBtn.addEventListener('click', openPushPanel);
if (cancelBtn) cancelBtn.addEventListener('click', () => { document.getElementById('planner-push-panel').hidden = true; });
if (confirmBtn) confirmBtn.addEventListener('click', confirmPush);
document.addEventListener('dragover', autoScrollDuringPlannerDrag);
// The picker's own row-click handler (connections.js's bindConnPickers)
// fires a bubbling 'change' on the hidden input -- delegated here once
// rather than re-bound every render, same reasoning as the dragover
// listener above.
document.addEventListener('change', (e) => {
if (e.target.id === 'planner-add-connection-picker' && e.target.value) addConnectionToPriority(e.target.value);
});
}

// Cross-tab jump target for connections.js's reverse "Plans" chip row --
// mirrors travel.js's own revealTrip exactly.
function revealPlannerEntry(entryId) {
renderPlanner();
setTimeout(() => {
const el = document.querySelector(`[data-planner-entry="${entryId}"]`);
if (el) {
el.scrollIntoView({ behavior: 'smooth', block: 'center' });
el.classList.add('flash-new');
setTimeout(() => el.classList.remove('flash-new'), 1800);
}
}, 60);
}

// Cross-tab jump target for a Planner "idea" (data.plannerActivities), e.g.
// Mail's "+ date event" success message, or a trip itinerary row's own
// "Edit in Planner" link (travel.js's dateEventAsLegRowHtml). The Date
// Events section (below the small pool) is where real editing actually
// happens now, so this expands the real card there and lands on IT --
// falling back to the small pool card only if that section's own container
// isn't in this build's DOM at all.
function revealPlannerActivity(activityId) {
expandedDateEvents.add(activityId);
renderPlanner();
setTimeout(() => {
const el = document.querySelector(`[data-dateevent-card="${activityId}"]`)
|| document.querySelector(`[data-planner-drag="activity:${activityId}"]`);
if (el) {
el.scrollIntoView({ behavior: 'smooth', block: 'center' });
el.classList.add('flash-new');
setTimeout(() => el.classList.remove('flash-new'), 1800);
}
}, 60);
}

// The canonical Planner-idea reference for a generated message elsewhere
// (e.g. Mail's "+ date event" success line) -- mirrors tripChipHtml
// (travel.js) and taskChipHtml (tasks.js): same delegated click pattern,
// landing on revealPlannerActivity's placed-entry-or-pool-card lookup.
function plannerActivityChipHtml(activity, extraHtml = '') {
return `<span class="planner-chip" data-open-planner-activity="${escapeHtml(activity.id)}">&#128197; ${escapeHtml(activity.title)}</span>${extraHtml}`;
}
let plannerActivityChipsBound = false;
function bindPlannerActivityChips() {
if (plannerActivityChipsBound) return;
plannerActivityChipsBound = true;
document.addEventListener('click', (e) => {
const chip = e.target.closest('[data-open-planner-activity]');
if (!chip) return;
import('../tabs.js').then(({ switchTab }) => {
switchTab('planner');
revealPlannerActivity(chip.dataset.openPlannerActivity);
});
});
}

export { planRecipe, renderPlanner, initPlanner, revealPlannerEntry, revealPlannerActivity, plannerActivityChipHtml, bindPlannerActivityChips, syncTripPeopleEntries, placeEntry, addActivityToDay, createDateEventFromExtraction, createDateEventsFromExtractions, rolloverTaskEntries, addPlannerExtraDay, removePlannerExtraDay, tripRangeFor };
