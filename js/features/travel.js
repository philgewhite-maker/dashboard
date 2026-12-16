// Trips: logistics (flights, car hire, accommodation, transfers) enriched
// from emails or screenshots, people involved, and an offline itinerary
// export. Deliberately built ON TOP of the existing GTD system rather than
// as a separate concept -- a trip IS a `bucket:'project'` task (captureTask,
// tasks.js) plus this module's own richer detail, the same split
// notionplan.js already uses for a project task ↔ its Notion page. The
// detail has to live here rather than in Notion because the itinerary
// export has to work fully offline.
import { safeHref } from '../utils.js';
import { data, queueSave, blankTrip, blankTripLeg, LEG_KINDS, LEG_FIELD_DEFS, LEG_SOFT_FIELDS, LEG_FIELD_LABELS, LEG_STATUSES, LEG_STATUS_LABELS, LEG_DATE_FIELDS, STAY_TYPE_SUGGESTIONS } from '../state.js';
import { escapeHtml, uid, todayStr, dateStrAdd, daysAgoStr, hydratePhotoBackgrounds, parseLooseDateTime, scrollAndFlash, isCardCollapsed, cardToggleHtml } from '../utils.js';
import { deleteAttachment, formatBytes, openAttachment } from '../files.js';
import { tripPickerHtml, setConnPickerValue } from '../recordpicker.js';

function tripById(id) { return data.trips.find((t) => t.id === id); }

// A leg's earliest known date, for sorting the itinerary merge below --
// legs aren't stored in date order (trip.legs is just add-order), and
// their date fields are free text per-kind (LEG_DATE_FIELDS), so this
// reuses the same loose parser the mini-grid day-matching already
// depends on. No date found at all sorts last, same convention
// dateEventSortKey (just below) uses for an undated Date Event.
function legPrimaryDate(leg) {
const fields = LEG_DATE_FIELDS[leg.kind] || [];
for (const f of fields) {
const parsed = parseLooseDateTime(leg.fields[f]);
if (parsed) return parsed;
}
return null;
}
function legSortKey(leg) {
const parsed = legPrimaryDate(leg);
return parsed ? `${parsed.date}T${parsed.time || '00:00'}` : '9999-99-99T99:99';
}
function legHasDate(leg) { return !!legPrimaryDate(leg); }
function dateEventSortKey(a) {
const entry = data.plannerEntries.find((e) => e.kind === 'activity' && e.activityId === a.id);
if (!entry) return '9999-99-99T99:99';
return `${entry.date}T${a.eventTime || '00:00'}`;
}
function legById(tripId, legId) {
const trip = tripById(tripId);
return trip ? trip.legs.find((l) => l.id === legId) : null;
}

// A finished trip stops being current business a week after it wraps up --
// past that, it's clutter at the top of a list meant for what's coming, not
// an archive. No endDate (still being planned, or an odd historical entry)
// never counts as "past" -- there's nothing to measure the week against.
function isPastTrip(trip) {
return !!trip.endDate && trip.endDate < daysAgoStr(7);
}

// Which legs are expanded past their one-line summary -- a leg with every
// field filled in doesn't need its whole card open just to be seen in the
// list; collapsed is the default, same reasoning as tasks.js's own
// expandedTasks (a leg card carries as much detail as a task's).
const expandedLegs = new Set();

// Mirrors tasks.js's showDone -- module state read by renderTravel and
// flipped by the panel-head checkbox in initTravel.
let showPastTrips = false;

// Every field LEG_FIELD_DEFS says this kind needs, still blank, and not
// explicitly waved off as not applicable -- the literal "prompt to fill in
// or confirm n/a" from the request, checkable per leg rather than an inert
// "some things might be missing".
function gapsFor(leg) {
const defs = LEG_FIELD_DEFS[leg.kind] || [];
return defs.filter((f) => !LEG_SOFT_FIELDS.has(f) && !String(leg.fields[f] || '').trim() && leg.gapStatus[f] !== 'confirmed-na');
}
// A trip with zero legs isn't "complete", it's just empty -- there's
// nothing yet for a gap to have been resolved against.
function tripIsComplete(trip) {
return trip.legs.length > 0 && trip.legs.every((l) => gapsFor(l).length === 0);
}
function tripGapCount(trip) {
return trip.legs.reduce((n, l) => n + gapsFor(l).length, 0);
}

// The task exists so a trip's open logistics show up in the normal Tasks
// workflow (and so notionplan.js's existing "draft a plan" button is free
// on it) -- captureTask already handles the render/save side of creating one.
async function createTrip({ title, destinations = [], people = [] }) {
const { captureTask } = await import('./tasks.js');
const trip = blankTrip({ title, destinations, people });
const task = captureTask({ title: `Trip: ${title}`, bucket: 'project', source: { kind: 'trip', label: title, url: '' } });
trip.taskId = task.id;
data.trips.push(trip);
queueSave();
renderTravel();
return trip;
}

function addLeg(tripId, kind, source = null) {
const trip = tripById(tripId);
if (!trip) return null;
const leg = blankTripLeg({ kind: LEG_KINDS.includes(kind) ? kind : 'other', source });
trip.legs.push(leg);
queueSave();
return leg;
}

// A real value always wins over a stale "doesn't apply" from earlier --
// e.g. an email confirms the seat number after you'd already shrugged past
// it as N/A.
function updateLegField(tripId, legId, field, value) {
const leg = legById(tripId, legId);
if (!leg) return;
let v = String(value || '').trim();
// Date-bearing fields get enforced to one fixed form the moment they're
// typed in -- "19/09/2026" becomes "2026-09-19 15:00" -- rather than
// staying free text that only gets tolerantly re-parsed downstream every
// time planner.js needs to bucket the leg under a day. Left exactly as
// typed if it doesn't parse as a date at all (never silently discard
// what the user actually wrote); the trip's own startDate corrects a
// year-less value ("Check-in: 15 Sep") to the trip's real year.
if (v && (LEG_DATE_FIELDS[leg.kind] || []).includes(field)) {
const trip = tripById(tripId);
const hintYear = trip?.startDate ? parseInt(trip.startDate.slice(0, 4), 10) : undefined;
const parsed = parseLooseDateTime(v, hintYear);
if (parsed) v = parsed.time ? `${parsed.date} ${parsed.time}` : parsed.date;
}
if (v) { leg.fields[field] = v; delete leg.gapStatus[field]; }
else delete leg.fields[field];
fillTripDatesFromLegs(tripById(tripId));
queueSave();
}
function confirmGapNA(tripId, legId, field) {
const leg = legById(tripId, legId);
if (!leg) return;
leg.gapStatus[field] = 'confirmed-na';
queueSave();
}
function reopenGap(tripId, legId, field) {
const leg = legById(tripId, legId);
if (!leg) return;
delete leg.gapStatus[field];
queueSave();
}
function setLegStatus(tripId, legId, status) {
const leg = legById(tripId, legId);
if (!leg || !LEG_STATUSES.includes(status)) return;
leg.bookingStatus = status;
queueSave();
}
function updateLegNotes(tripId, legId, value) {
const leg = legById(tripId, legId);
if (!leg) return;
leg.notes = String(value || '');
queueSave();
}

// A leg-level "seat" can't represent more than one traveller -- this is the
// real per-passenger detail (seat, baggage) a multi-person booking actually
// needs, one row per person on that specific leg.
function addPassenger(tripId, legId, { name, seat = '', baggage = '' }) {
const leg = legById(tripId, legId);
const n = String(name || '').trim();
if (!leg || !n) return;
leg.passengers.push({ id: uid(), name: n, seat: String(seat || '').trim(), baggage: String(baggage || '').trim() });
queueSave();
}
function removePassenger(tripId, legId, passengerId) {
const leg = legById(tripId, legId);
if (!leg) return;
leg.passengers = leg.passengers.filter((p) => p.id !== passengerId);
queueSave();
}
function updatePassengerField(tripId, legId, passengerId, field, value) {
const leg = legById(tripId, legId);
const p = leg?.passengers.find((x) => x.id === passengerId);
if (!p || !['name', 'seat', 'baggage'].includes(field)) return;
p[field] = String(value || '').trim();
queueSave();
}

async function deleteLeg(tripId, legId) {
const trip = tripById(tripId);
const leg = trip && trip.legs.find((l) => l.id === legId);
if (!trip || !leg) return;
for (const att of leg.attachments) {
try { await deleteAttachment(att.id); } catch (err) { console.error('Could not delete a trip leg attachment:', err); }
}
trip.legs = trip.legs.filter((l) => l.id !== legId);
queueSave();
}

// The project task exists solely to represent this trip in the Tasks
// workflow, so it (and any subtasks under it) goes with the trip -- same
// "the record and its skeleton task are one unit" reasoning as everywhere
// else a source-linked task tracks something that can itself be deleted.
async function deleteTrip(tripId) {
const trip = tripById(tripId);
if (!trip) return;
for (const leg of trip.legs) {
for (const att of leg.attachments) {
try { await deleteAttachment(att.id); } catch (err) { console.error('Could not delete a trip leg attachment:', err); }
}
}
if (trip.taskId) data.tasks = data.tasks.filter((t) => t.id !== trip.taskId && t.parentId !== trip.taskId);
// Same "the record and its dependents are one unit" reasoning as the
// task cleanup just above -- without this, every day syncTripPeopleEntries()
// (planner.js) placed for this trip's people is orphaned: still in
// data.plannerEntries, invisible forever since no trip panel exists any
// more to show it.
data.plannerEntries = data.plannerEntries.filter((e) => e.tripId !== tripId);
data.trips = data.trips.filter((t) => t.id !== tripId);
queueSave();
}

function addPerson(tripId, { name, relation = 'other', connectionId = null }) {
const trip = tripById(tripId);
const n = String(name || '').trim();
if (!trip || !n) return;
// autoPlacedDates: dates syncTripPeopleEntries() (planner.js) has already
// placed a planner entry for this person on -- see that function's own
// comment for why it's tracked permanently rather than re-derived.
trip.people.push({ id: uid(), name: n, relation, connectionId: connectionId || null, autoPlacedDates: [] });
queueSave();
}
function removePerson(tripId, personId) {
const trip = tripById(tripId);
if (!trip) return;
const person = trip.people.find((p) => p.id === personId);
// Drop only the entries THIS feature placed for this person on this trip
// -- matched by exactly the dates in their own autoPlacedDates, not a
// blanket "any entry for this connection on this trip" sweep, which
// would also catch an entry for the same person independently dragged
// in via destinationConnectionsPoolHtml's separate pool (planner.js).
if (person?.connectionId && Array.isArray(person.autoPlacedDates)) {
data.plannerEntries = data.plannerEntries.filter((e) => !(e.tripId === tripId && e.connectionId === person.connectionId && person.autoPlacedDates.includes(e.date)));
}
trip.people = trip.people.filter((p) => p.id !== personId);
queueSave();
}

// Only ever WRITES a field the extraction actually found -- same principle
// wellness.js's band interpolation follows for numbers: state what's real,
// never invent a value to fill a gap. `kind` is allowed to reclassify a
// leg still sitting at 'other' once real content reveals what it actually
// is (a boarding pass parsed onto a leg that was created blank).
// A trip built from emails never had its own Start/End filled, so it sorted
// last, never left the list and got a weekend packing list. Whenever a leg
// gains a date, blank trip dates are filled from the earliest and latest
// dated leg fields (never overwriting dates you set yourself).
function fillTripDatesFromLegs(trip) {
if (!trip || (trip.startDate && trip.endDate)) return;
const dates = trip.legs.flatMap((l) => (LEG_DATE_FIELDS[l.kind] || []).map((f) => parseLooseDateTime(l.fields[f], trip.startDate ? parseInt(trip.startDate.slice(0, 4), 10) : undefined)?.date)).filter(Boolean).sort();
if (!dates.length) return;
if (!trip.startDate) trip.startDate = dates[0];
if (!trip.endDate) trip.endDate = dates[dates.length - 1] >= trip.startDate ? dates[dates.length - 1] : trip.startDate;
}

function enrichLegFromExtraction(tripId, legId, extraction) {
const leg = legById(tripId, legId);
if (!leg) return { filled: 0 };
if (extraction.kind && LEG_KINDS.includes(extraction.kind) && leg.kind === 'other') leg.kind = extraction.kind;
const trip = tripById(tripId);
const hintYear = trip?.startDate ? parseInt(trip.startDate.slice(0, 4), 10) : undefined;
let filled = 0;
Object.entries(extraction.fields || {}).forEach(([k, v]) => {
let val = String(v || '').trim();
if (!val || !(LEG_FIELD_DEFS[leg.kind] || []).includes(k)) return;
// Same fixed-form enforcement updateLegField applies to manual entry --
// the AI extraction is explicitly allowed to write "just what's printed"
// when unsure (ai.js's TRIP_FIELD_GUIDE), so a date field landing here
// needs exactly the same normalization, not a second, divergent path.
if ((LEG_DATE_FIELDS[leg.kind] || []).includes(k)) {
const parsed = parseLooseDateTime(val, hintYear);
if (parsed) val = parsed.time ? `${parsed.date} ${parsed.time}` : parsed.date;
}
leg.fields[k] = val;
delete leg.gapStatus[k];
filled++;
});
fillTripDatesFromLegs(trip);
// Matched by name (case-insensitive) so re-reading the same confirmation,
// or a follow-up email that only updates a seat, refines the same
// passenger rather than duplicating them.
(extraction.passengers || []).forEach((p) => {
const name = String(p.name || '').trim();
if (!name) return;
const existing = leg.passengers.find((x) => x.name.trim().toLowerCase() === name.toLowerCase());
if (existing) {
if (p.seat) existing.seat = p.seat;
if (p.baggage) existing.baggage = p.baggage;
} else {
leg.passengers.push({ id: uid(), name, seat: p.seat || '', baggage: p.baggage || '' });
}
filled++;
});
if (!leg.label && extraction.label) leg.label = String(extraction.label).trim();
// Detail that doesn't fit a fixed field (ticket type, a split-fare journey
// routed via an intermediate stop, a booking PIN) -- appended rather than
// overwritten since a manually-typed note may already be here, and never
// duplicated if a re-read of the same email produces the same text again.
if (extraction.notes && !leg.notes.includes(extraction.notes)) {
leg.notes = leg.notes ? `${leg.notes}\n\n${extraction.notes}` : extraction.notes;
filled++;
}
// A "Manage booking"/"View ticket" link the confirmation carried --
// never overwrites one already there (manually added, or from an
// earlier read of the same email).
if (extraction.link && !leg.link) { leg.link = extraction.link; filled++; }
// A confirmation document was just successfully read, so the booking is
// no longer merely planned -- never downgrades a status the user already
// set by hand (there's no path from 'confirmed' back to anything lower
// here in the first place, since this only ever moves forward).
if (filled > 0 && leg.bookingStatus !== 'confirmed') leg.bookingStatus = 'confirmed';
queueSave();
return { filled };
}

// The one place both enrichment paths (mail.js's "+ trip leg", Capture
// Inbox's "Extract into a trip leg") land once a target's picked --
// creates the trip first if the picker's "+ New trip" option was chosen,
// then a leg, then merges. Kept here rather than duplicated in each caller.
async function applyLegExtraction({ tripId, newTripTitle, kind, extraction, source }) {
let trip = tripId === '__new__' ? null : tripById(tripId);
if (tripId === '__new__') {
const title = (newTripTitle || '').trim() || extraction.suggestedTripTitle || 'New trip';
trip = await createTrip({ title });
}
if (!trip) throw new Error('Pick a trip first.');
const resolvedKind = (extraction.kind && LEG_KINDS.includes(extraction.kind)) ? extraction.kind : (kind || 'other');
const leg = addLeg(trip.id, resolvedKind, source);
const { filled } = enrichLegFromExtraction(trip.id, leg.id, extraction);
renderTravel();
return { trip, leg, filled };
}

// Reused by both mail.js and captureinbox.js so the "pick a target trip"
// UI exists in exactly one place. Framed as two explicit buttons rather
// than a single dropdown with a "+ New trip" option buried in it, per the
// user's own suggestion -- and with exactly one trip open, "Existing trip"
// auto-routes straight to it with nothing left to pick (see setMode below),
// so the common case (one trip in flight) is a single click, not a lookup.
// The trip a new leg most likely belongs to: the next one still to come, else the latest.
function defaultLegTargetTripId() {
const today = todayStr();
const dated = data.trips.filter((t) => t.startDate).sort((a, b) => a.startDate.localeCompare(b.startDate));
const next = dated.find((t) => (t.endDate || t.startDate) >= today) || dated[dated.length - 1] || data.trips[0];
return next ? next.id : '';
}
function legTargetPickerHtml(prefix) {
const hasTrips = data.trips.length > 0;
return `<div class="leg-target-picker" data-leg-target-picker="${prefix}">
<div class="leg-target-mode-row">
<button type="button" class="leg-target-mode-btn" data-leg-target-mode-btn="${prefix}" data-mode="existing"${hasTrips ? '' : ' disabled title="No trips yet"'}>Existing trip</button>
<button type="button" class="leg-target-mode-btn" data-leg-target-mode-btn="${prefix}" data-mode="new">New trip</button>
</div>
${tripPickerHtml(`leg-target-trip-${prefix}`, 'Pick a trip…', { value: defaultLegTargetTripId(), attrs: `data-leg-target-trip="${prefix}"` })}
<span class="settings-note" data-leg-target-single="${prefix}" hidden></span>
<input type="text" class="tag-add-input" data-leg-target-title="${prefix}" placeholder="Trip name" hidden>
<select data-leg-target-kind="${prefix}">
${LEG_KINDS.map((k) => `<option value="${k}">${escapeHtml(LEG_KIND_LABELS[k])}</option>`).join('')}
</select>
</div>`;
}
function bindLegTargetPicker(root, prefix) {
const container = root.querySelector(`[data-leg-target-picker="${prefix}"]`);
const modeBtns = root.querySelectorAll(`[data-leg-target-mode-btn="${prefix}"]`);
const tripSel = root.querySelector(`[data-leg-target-trip="${prefix}"]`);
const singleNote = root.querySelector(`[data-leg-target-single="${prefix}"]`);
const titleInput = root.querySelector(`[data-leg-target-title="${prefix}"]`);
if (!container || !tripSel || !titleInput) return;

function setMode(mode) {
container.dataset.mode = mode;
modeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
if (mode === 'new') {
tripSel.hidden = true;
singleNote.hidden = true;
titleInput.hidden = false;
} else if (data.trips.length === 1) {
// Only one trip open -- nothing to choose, so skip the dropdown
// entirely and just say where this is going.
tripSel.hidden = true;
setConnPickerValue(`leg-target-trip-${prefix}`, data.trips[0].id, { silent: true });
singleNote.hidden = false;
singleNote.innerHTML = `→ ${tripChipHtml(data.trips[0])}`;
bindTripChips();
titleInput.hidden = true;
} else {
tripSel.hidden = false;
singleNote.hidden = true;
titleInput.hidden = true;
}
}

modeBtns.forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
setMode(data.trips.length > 0 ? 'existing' : 'new');
}
function readLegTargetPicker(root, prefix) {
const container = root.querySelector(`[data-leg-target-picker="${prefix}"]`);
const mode = container?.dataset.mode || (data.trips.length > 0 ? 'existing' : 'new');
const tripSel = root.querySelector(`[data-leg-target-trip="${prefix}"]`);
return {
tripId: mode === 'new' ? '__new__' : (tripSel?.querySelector('input[type=hidden]')?.value || '__new__'),
newTripTitle: root.querySelector(`[data-leg-target-title="${prefix}"]`)?.value || '',
kind: root.querySelector(`[data-leg-target-kind="${prefix}"]`)?.value || 'other',
};
}

const LEG_KIND_LABELS = { flight: 'Flight', car_hire: 'Car hire', accommodation: 'Accommodation', transfer: 'Transfer', other: 'Other' };
const RELATION_LABELS = { self: 'Me', partner: 'Date / partner', child: 'Child', other: 'Other' };

// A trip companion linked to a real connection gets the standard
// connectionChipHtml() treatment (avatar + name + click-through to their
// card) instead of bare text -- the clearest violation the record-
// reference-convention audit found (no photo, no link, despite holding a
// real connectionId). connections.js is deliberately not statically
// imported here (this whole file stays lazy-loadable -- see this file's
// own header comment), so the chip starts as plain text and is upgraded
// in place once renderTravel()'s existing dynamic import resolves (see
// the `[data-person-chip-mount]` fill-in there) -- same "mount now, fill
// in once loaded" shape the "+ person" picker itself already uses just
// below. A freetext-only companion (no connectionId) has no record to
// link to, so stays plain text permanently.
function personChipHtml(tripId, p) {
// The relationship decides which companion packing modules apply (Partner,
// Kids), so it is a control rather than fixed text: changing it re-checks the packing list.
const relationSuffix = ` <select class="tag-add-input" style="width:auto;max-width:120px;font-size:11px;padding:1px 2px;" data-trip-person-rel="${tripId}" data-person-id="${p.id}" title="Who they are to you. Partner and Child add extra items to the packing list.">${Object.entries(RELATION_LABELS).map(([k, v]) => `<option value="${k}"${p.relation === k ? ' selected' : ''}>${escapeHtml(v)}</option>`).join('')}</select>`;
const removeBtn = `<span class="tag-x" data-trip-remove-person="${tripId}" data-person-id="${p.id}">&times;</span>`;
const nameHtml = p.connectionId ? `<span data-person-chip-mount="${p.id}">${escapeHtml(p.name)}</span>` : escapeHtml(p.name);
return `<span class="tag-chip">${nameHtml}${relationSuffix}${removeBtn}</span>`;
}

// The "+ person" picker's own extra row -- deliberately NOT
// connectionPickerNewRowHtml() from connections.js, which creates a real
// dating connection. A trip companion who isn't already a connection
// (family, a friend, a colleague) shouldn't become one just for being
// added here; picking this row reveals a plain name field instead (see
// the picker mount's 'change' handler in bindTravel).
function personPickerFreetextRowHtml() {
return `<button type="button" class="conn-picker-row" data-conn-picker-value="__freetext__" data-conn-picker-search="someone else">
<span class="avatar sm conn-picker-plus">+</span>
<span class="conn-picker-row-info"><strong>Someone else&hellip;</strong></span>
</button>`;
}

// A <datalist> per leg field that wants the expandable-dropdown
// treatment (suggested values you can still type past) -- same shape as
// connections.js's tagDatalistsHtml() for Nationality/Interests. Only
// stayType uses this today; seeded with the canonical suggestions plus
// whatever's already been typed across every leg, so it grows with use.
function legFieldDatalistsHtml() {
const typed = new Set();
data.trips.forEach((t) => t.legs.forEach((l) => {
const v = (l.fields.stayType || '').trim();
if (v) typed.add(v);
}));
const values = [...new Set([...STAY_TYPE_SUGGESTIONS, ...typed])];
return `<datalist id="taglist-leg-stayType">${values.map((v) => `<option value="${escapeHtml(v)}"></option>`).join('')}</datalist>`;
}

function legFieldRowHtml(trip, leg, field) {
const value = leg.fields[field] || '';
const label = LEG_FIELD_LABELS[field] || field;
const isNA = leg.gapStatus[field] === 'confirmed-na';
const soft = LEG_SOFT_FIELDS.has(field);
if (isNA) {
return `<div class="field-block"><span class="field-label">${escapeHtml(label)}</span>
<span class="settings-note" style="display:flex;align-items:center;gap:6px;">N/A <span class="tag-x" data-leg-reopen-gap="${leg.id}" data-trip-id="${trip.id}" data-field="${field}" title="This does have a value after all">&times;</span></span></div>`;
}
const isOpenGap = !soft && !String(value).trim();
// Not plain free text: stayType gets the datalist-backed expandable
// dropdown (connections.js's Nationality/Interest pattern), since it's
// really a pick from a known-but-growing set, not an open description.
const listAttr = field === 'stayType' ? ' list="taglist-leg-stayType"' : '';
return `<div class="field-block"><span class="field-label">${escapeHtml(label)}${isOpenGap ? ' ⚠' : ''}</span>
<div style="display:flex;gap:4px;">
<input type="text" data-leg-field="${field}" data-leg-id="${leg.id}" data-trip-id="${trip.id}" value="${escapeHtml(value)}" placeholder="${isOpenGap ? 'Still needed' : soft ? 'If known' : ''}"${listAttr}>
${isOpenGap ? `<button class="todo-add-btn" type="button" data-leg-confirm-na="${leg.id}" data-trip-id="${trip.id}" data-field="${field}" title="Doesn't apply to this leg">N/A</button>` : ''}
</div></div>`;
}

function passengerRowHtml(tripId, leg, p) {
return `<div class="attach-row" data-passenger-row="${p.id}">
<input type="text" data-passenger-field="name" data-passenger-id="${p.id}" data-leg-id="${leg.id}" data-trip-id="${tripId}" value="${escapeHtml(p.name)}" placeholder="Name" style="flex:1;min-width:100px;">
<input type="text" data-passenger-field="seat" data-passenger-id="${p.id}" data-leg-id="${leg.id}" data-trip-id="${tripId}" value="${escapeHtml(p.seat)}" placeholder="Seat" style="width:56px;">
<input type="text" data-passenger-field="baggage" data-passenger-id="${p.id}" data-leg-id="${leg.id}" data-trip-id="${tripId}" value="${escapeHtml(p.baggage)}" placeholder="Baggage" style="flex:2;min-width:140px;">
<span class="tag-x" data-passenger-remove="${p.id}" data-leg-id="${leg.id}" data-trip-id="${tripId}" title="Remove this passenger">&times;</span>
</div>`;
}

function legCardHtml(trip, leg) {
const defs = LEG_FIELD_DEFS[leg.kind] || [];
const gaps = gapsFor(leg);
const sourceLabel = leg.source?.kind === 'mail' ? `Parsed from an email${leg.source.label ? `: ${leg.source.label}` : ''}`
: leg.source?.kind === 'screenshot' ? 'Parsed from a screenshot' : 'Entered manually';
const sourceHtml = leg.source?.url
? `<a href="${escapeHtml(safeHref(leg.source.url))}" target="_blank" rel="noopener">${escapeHtml(sourceLabel)}</a>`
: escapeHtml(sourceLabel);
const expanded = expandedLegs.has(leg.id);
return `<div class="alloc-card" data-leg-card="${leg.id}" style="margin-top:8px;">
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
<span class="leg-toggle" data-leg-toggle="${leg.id}" title="${expanded ? 'Collapse' : 'Expand'} this leg">${expanded ? '&#9662;' : '&#9656;'}</span>
<select data-leg-kind="${leg.id}" data-trip-id="${trip.id}">
${LEG_KINDS.map((k) => `<option value="${k}"${k === leg.kind ? ' selected' : ''}>${escapeHtml(LEG_KIND_LABELS[k])}</option>`).join('')}
</select>
<input type="text" data-leg-label="${leg.id}" data-trip-id="${trip.id}" value="${escapeHtml(leg.label)}" placeholder="${escapeHtml(LEG_KIND_LABELS[leg.kind])}" style="flex:1;min-width:120px;">
<select data-leg-status="${leg.id}" data-trip-id="${trip.id}">
${LEG_STATUSES.map((s) => `<option value="${s}"${s === leg.bookingStatus ? ' selected' : ''}>${escapeHtml(LEG_STATUS_LABELS[s])}</option>`).join('')}
</select>
<span class="settings-note" data-leg-toggle="${leg.id}" style="cursor:pointer;">${gaps.length ? `${gaps.length} still needed` : 'complete'}</span>
<span class="del-x" data-leg-delete="${leg.id}" data-trip-id="${trip.id}" title="Delete this leg">&times;</span>
</div>
${expanded ? `
<div class="details-grid" style="background:var(--slate-bg);">
${defs.map((f) => legFieldRowHtml(trip, leg, f)).join('')}
</div>
<div style="margin-top:8px;">
<span class="field-label">Passengers</span>
<div style="display:flex;flex-direction:column;gap:4px;margin-top:4px;">
${leg.passengers.map((p) => passengerRowHtml(trip.id, leg, p)).join('')}
</div>
<div class="attach-row">
<input type="text" class="tag-add-input" data-passenger-add-name="${leg.id}" data-trip-id="${trip.id}" placeholder="+ passenger name">
<input type="text" class="tag-add-input" data-passenger-add-seat="${leg.id}" placeholder="Seat" style="width:56px;">
<input type="text" class="tag-add-input" data-passenger-add-baggage="${leg.id}" placeholder="Baggage">
<button class="todo-add-btn" type="button" data-passenger-add="${leg.id}" data-trip-id="${trip.id}">Add</button>
</div>
</div>
${leg.attachments.length ? `<div style="margin-top:6px;">${leg.attachments.map((a) => `<div class="attach-row"><button class="attach-name" type="button" data-leg-attach-open="${leg.id}" data-trip-id="${trip.id}" data-attach-id="${escapeHtml(a.id)}">${escapeHtml(a.name || 'file')}</button><span class="attach-size">${escapeHtml(formatBytes(a.size))}</span></div>`).join('')}</div>` : ''}
<textarea data-leg-notes="${leg.id}" data-trip-id="${trip.id}" placeholder="Notes" style="width:100%;margin-top:8px;min-height:44px;">${escapeHtml(leg.notes)}</textarea>
<div class="settings-note" style="margin-top:4px;">${sourceHtml}${leg.link ? ` &middot; <a href="${escapeHtml(safeHref(leg.link))}" target="_blank" rel="noopener">Open reference &#8599;</a>` : ''}</div>
<button type="button" class="todo-add-btn" data-ask-telegram="trip" data-ask-telegram-trip="${trip.id}" data-ask-telegram-leg="${leg.id}" title="Ask a family member about this leg via Telegram" style="margin-top:6px;">Ask via Telegram</button>
${legHasDate(leg) ? `<div style="display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap;">
<select class="settings-input" data-leg-cal="${leg.id}" data-trip-id="${trip.id}" style="max-width:220px;"><option value="">Loading your calendars…</option></select>
<button type="button" class="todo-add-btn" data-leg-check-cal="${leg.id}" data-trip-id="${trip.id}">&#128197; Check/update calendar</button>
<span class="sync-status" data-leg-cal-status="${leg.id}">${leg.googleEventId ? 'Already linked to your calendar.' : ''}</span>
</div>` : ''}
` : ''}
</div>`;
}

// The trip-itinerary ADAPTER (not a leg -- see state.js's own comment on
// blankPlannerActivity.tripId): a lightweight, mostly read-only row for a
// Date Event linked to this trip, sitting chronologically among the real
// legs below. Deliberately NOT a second full editor for the same record --
// that already lives on Planner's own Date Events section (Phase 5), and
// duplicating passenger/status/attachment editing here would just be two
// places that could drift out of sync with each other. "Edit in Planner"
// jumps straight to the real card instead.
function dateEventAsLegRowHtml(trip, a) {
const conn = a.connectionId ? data.connections.find((x) => x.id === a.connectionId) : null;
const entry = data.plannerEntries.find((e) => e.kind === 'activity' && e.activityId === a.id);
const detail = [entry?.date, a.eventTime, a.location].filter(Boolean).join(' · ');
// Same mount-now-upgrade-once-connections.js-loads shape as personChipHtml
// just above -- this file stays lazy-loadable, so the real avatar+name
// chip only replaces this plain-text placeholder once renderTravel()'s
// own dynamic import of connections.js resolves (see its existing
// [data-person-chip-mount] upgrade, extended just below it).
const connHtml = conn ? ` <span data-dateevent-conn-chip-mount="${escapeHtml(a.id)}">${escapeHtml(conn.name)}</span>` : '';
return `<div class="alloc-card" data-dateevent-leg-row="${escapeHtml(a.id)}" style="margin-top:8px;">
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
<span class="field-label" style="margin:0;">&#128197; ${escapeHtml(a.title)}</span>${connHtml}
<span class="settings-note" style="margin:0;">${escapeHtml(detail)}</span>
<span class="settings-note" style="margin:0;">${escapeHtml(LEG_STATUS_LABELS[a.bookingStatus] || a.bookingStatus)}</span>
<button type="button" class="todo-add-btn" data-dateevent-goto-planner="${escapeHtml(a.id)}" style="padding:3px 8px;">Edit in Planner</button>
</div>
</div>`;
}

// Same shape as connections.js's tagChips() (City field) minus the
// flag-rule color lookup, which is a connections-only concept -- a trip's
// destinations are plain text, no per-value coloring.
function destinationChipsHtml(trip) {
return trip.destinations.map((d, i) => `<span class="tag-chip">${escapeHtml(d)}<span class="tag-x" data-trip-dest-remove="${trip.id}" data-trip-dest-idx="${i}">&times;</span></span>`).join('')
+ `<input type="text" autocomplete="off" class="tag-add-input" placeholder="+ destination" data-trip-dest-add="${trip.id}">`
+ `<button type="button" class="todo-add-btn" data-trip-dest-add-btn="${trip.id}" style="padding:3px 8px;">+</button>`;
}

function tripCardHtml(trip) {
const gapCount = tripGapCount(trip);
const complete = tripIsComplete(trip);
// What stays visible when the card is collapsed: dates, where, how much is
// booked and whether anything still needs confirming.
const summary = [
trip.homeStay ? `🏠 at home${trip.homeStay.wide ? ' (draft, widest dates)' : ''}` : '',
[trip.startDate, trip.endDate].filter(Boolean).join(' – '),
trip.destinations.join(', '),
`${trip.legs.length} leg${trip.legs.length === 1 ? '' : 's'}`,
trip.legs.length === 0 ? '' : complete ? 'itinerary complete' : `${gapCount} thing${gapCount === 1 ? '' : 's'} still need confirming`,
].filter(Boolean).join(' · ');
return `<div class="alloc-card card-collapsible${isCardCollapsed(trip.id) ? ' card-collapsed' : ''}" data-trip-card="${trip.id}" data-collapsible-card="${trip.id}">
<div class="alloc-title card-keep" style="display:flex;align-items:center;gap:8px;">
${cardToggleHtml(trip.id)}
<input type="text" data-trip-title="${trip.id}" value="${escapeHtml(trip.title)}" placeholder="Trip title" style="flex:1;font-weight:700;">
<span class="del-x" data-trip-delete="${trip.id}" title="Delete this trip">&times;</span>
</div>
<div class="card-summary">${escapeHtml(summary)}</div>
<div class="tag-editor" style="margin-top:4px;">${destinationChipsHtml(trip)}</div>
<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
<input type="date" data-trip-start="${trip.id}" value="${escapeHtml(trip.startDate)}">
<input type="date" data-trip-end="${trip.id}" value="${escapeHtml(trip.endDate)}" min="${escapeHtml(trip.startDate)}">
${trip.startDate && (trip.endDate || trip.startDate) >= todayStr() ? `<span class="inline-goto-link" data-goto-tab="planner" data-goto-target="[data-planner-trip='${trip.id}']">Show in Planner</span>` : ''}
</div>
<div data-hs-mount="${trip.id}"></div>
<div data-leave-mount="${trip.id}"></div>
<div data-mvcp-mount="${trip.id}"></div>
<div data-trip-tasks-mount="${trip.id}"></div>
<div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center;margin-top:8px;">
${trip.people.map((p) => personChipHtml(trip.id, p)).join('')}
<span data-trip-person-picker-mount="${trip.id}"></span>
<input type="text" class="tag-add-input" data-trip-person-freetext="${trip.id}" placeholder="Name" hidden>
<select data-trip-person-relation="${trip.id}">${Object.entries(RELATION_LABELS).map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`).join('')}</select>
<button class="todo-add-btn" type="button" data-trip-add-person="${trip.id}">Add</button>
</div>
<div class="settings-note" style="margin-top:6px;">${trip.legs.length === 0 ? 'No legs yet.' : complete ? 'Itinerary complete.' : `${gapCount} thing${gapCount === 1 ? '' : 's'} still need confirming.`}</div>
${trip.taskId ? `<div style="margin-top:4px;" data-trip-task-mount="${trip.id}"></div>` : ''}
<div data-packing-mount="${trip.id}"></div>
${(() => {
// One chronological itinerary: real legs plus any Date Event linked to
// this trip (blankPlannerActivity.tripId, the adapter -- see state.js's
// own comment), sorted by whichever date each actually has. Legs aren't
// stored in date order to begin with, so this is the first point either
// kind gets sorted at all, not just where the two get interleaved.
const linkedActivities = data.plannerActivities.filter((a) => a.tripId === trip.id);
const rows = [
...trip.legs.map((l) => ({ key: legSortKey(l), html: legCardHtml(trip, l) })),
...linkedActivities.map((a) => ({ key: dateEventSortKey(a), html: dateEventAsLegRowHtml(trip, a) })),
].sort((x, y) => x.key.localeCompare(y.key));
return rows.map((r) => r.html).join('');
})()}
<div data-catsitting-mount="${trip.id}"></div>
<div class="alloc-controls" style="margin-top:8px;">
<select data-trip-add-leg-kind="${trip.id}">${LEG_KINDS.map((k) => `<option value="${k}">${escapeHtml(LEG_KIND_LABELS[k])}</option>`).join('')}</select>
<button class="todo-add-btn" type="button" data-trip-add-leg="${trip.id}">+ Add leg</button>
<button class="todo-add-btn" type="button" data-trip-download="${trip.id}">Download itinerary</button>
</div>
<span class="sync-status" data-trip-status="${trip.id}"></span>
</div>`;
}

// Runs fn with a lazily loaded module: at once when it is already loaded, else when it arrives. A redraw
// used to fill every card's sections through import().then(), so for a frame the whole list was hundreds of
// pixels shorter and the page jumped under you on every sync. Now only the first draw fills in late.
const loadedModules = new Map();
function withModule(path, fn) {
const m = loadedModules.get(path);
if (m) { try { fn(m); } catch (err) { console.error(`[travel] ${path}`, err); } return; }
import(path).then((mod) => { loadedModules.set(path, mod); fn(mod); }).catch((err) => console.error(`[travel] ${path}`, err));
}

function renderTravel() {
const el = document.getElementById('travel-list');
if (!el) return;
const countEl = document.getElementById('travel-count');
if (countEl) countEl.textContent = data.trips.length ? `${data.trips.length} trip${data.trips.length === 1 ? '' : 's'}` : '';
const sorted = [...data.trips].sort((a, b) => (a.startDate || '9999').localeCompare(b.startDate || '9999') || a.createdAt.localeCompare(b.createdAt));
const pastCount = sorted.filter(isPastTrip).length;
const visible = showPastTrips ? sorted : sorted.filter((t) => !isPastTrip(t));
const toggleLabel = document.getElementById('show-past-trips-label');
const toggleText = document.getElementById('show-past-trips-text');
if (toggleLabel) toggleLabel.hidden = pastCount === 0;
if (toggleText) toggleText.textContent = `Show past trip${pastCount === 1 ? '' : 's'} (${pastCount})`;
const toggleCheckbox = document.getElementById('show-past-trips-toggle');
if (toggleCheckbox) toggleCheckbox.checked = showPastTrips;
el.innerHTML = (visible.length ? visible.map(tripCardHtml).join('')
: pastCount ? '<div class="empty">Nothing upcoming — every trip is past. Tick "Show past trips" above to see them.</div>'
: '<div class="empty">No trips yet. Add one below, or turn a "city-break" nudge or a booking email into one.</div>')
+ legFieldDatalistsHtml();
bindTravel(el);
// Lazy-populate each expanded leg's own calendar select, same load-once
// idiom planner.js's Date Events section and mail.js's "Check calendar"
// action already use -- checked for a real sign-in FIRST
// (canAttemptGoogleAction never itself prompts), since calling
// listCalendars() straight away when signed out pops a real Google
// sign-in window the instant a leg with a date is expanded.
el.querySelectorAll('[data-leg-cal]').forEach((select) => {
import('../sync/googleauth.js').then(({ canAttemptGoogleAction }) => canAttemptGoogleAction()).then((signedIn) => {
if (!signedIn) { select.innerHTML = '<option value="">Sign in to Google at the top of Overview first</option>'; return; }
return import('../googlecalendar.js').then(({ listCalendars }) => listCalendars()).then((cals) => {
select.innerHTML = cals.length ? cals.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.summary)}</option>`).join('') : '<option value="">No calendars found</option>';
});
}).catch(() => { select.innerHTML = '<option value="">Couldn\'t load calendars</option>'; });
});
// The trip's own linked project task (createTrip's "Trip: <title>"),
// shown via the canonical taskChipHtml/bindTaskChips pattern rather
// than a bespoke link -- per CLAUDE.md, anywhere a task is referenced
// outside its own card. Confirmed live as a real gap, reported
// directly: the task already existed and already held the trip's own
// sub-tasks, but nothing on the trip card itself pointed back at it.
if (el.querySelector('[data-trip-task-mount]')) {
withModule('./tasks.js', ({ taskChipHtml, bindTaskChips, taskById }) => {
bindTaskChips();
el.querySelectorAll('[data-trip-task-mount]').forEach((mount) => {
const trip = tripById(mount.dataset.tripTaskMount);
const task = trip && trip.taskId ? taskById(trip.taskId) : null;
if (task) mount.innerHTML = taskChipHtml(task);
else mount.remove();
});
});
}
// Packing, same lazy-loaded mount-then-fill shape as the person picker
// just below -- most sessions open Travel without ever touching
// packing.js's own module-library logic, so it stays out of this tab's
// up-front load.
if (el.querySelector('[data-packing-mount]')) {
withModule('./packing.js', ({ packingSectionHtml, bindPacking }) => {
el.querySelectorAll('[data-packing-mount]').forEach((mount) => {
// Nothing generated until "Generate packing list" is pressed -- a new
// trip carries no packing list at all by default, see packing.js.
mount.outerHTML = packingSectionHtml(tripById(mount.dataset.packingMount));
});
bindPacking(el);
});
}
// At-home toggle and room picker (js/features/homestays.js), same lazy shape.
if (el.querySelector('[data-hs-mount]')) {
withModule('./childarrangements.js', ({ childArrangementWindows }) => withModule('./homestays.js', ({ homeStayControlHtml, bindHomeStayControls }) => {
const windows = childArrangementWindows();
el.querySelectorAll('[data-hs-mount]').forEach((mount) => {
mount.outerHTML = homeStayControlHtml(tripById(mount.dataset.hsMount), windows);
});
bindHomeStayControls(el, renderTravel);
}));
}
// Annual leave control, same lazy mount-then-fill shape as packing just
// above -- most sessions open Travel without touching leave tracking.
if (el.querySelector('[data-leave-mount]')) {
withModule('./leave.js', ({ leaveControlHtml, bindLeaveControls }) => {
el.querySelectorAll('[data-leave-mount]').forEach((mount) => {
mount.outerHTML = leaveControlHtml(tripById(mount.dataset.leaveMount));
});
bindLeaveControls(el);
});
}
// Marriott points control (draft/booked points on the trip), same lazy
// mount-then-fill shape as leave -- see marriottpoints.js.
if (el.querySelector('[data-mvcp-mount]')) {
withModule('./marriottpoints.js', ({ marriottTripControlHtml, bindMarriottTripControls }) => {
el.querySelectorAll('[data-mvcp-mount]').forEach((mount) => {
mount.outerHTML = marriottTripControlHtml(tripById(mount.dataset.mvcpMount));
});
bindMarriottTripControls(el, renderTravel);
});
}
// Tasks linked to this trip (before/during), from whichever tasks module
// exports tripTasksHtml. Guarded: if neither does yet, the mount stays empty.
if (el.querySelector('[data-trip-tasks-mount]')) {
const fillTripTasks = (m) => {
if (!m) return;
el.querySelectorAll('[data-trip-tasks-mount]').forEach((mount) => {
try { mount.outerHTML = m.tripTasksHtml(tripById(mount.dataset.tripTasksMount)) || ''; } catch (err) { console.warn('[travel] trip tasks', err); }
});
if (typeof m.bindTripTasks === 'function') m.bindTripTasks(el, renderTravel);
};
if (tripTasksModule) fillTripTasks(tripTasksModule); else loadTripTasksModule().then(fillTripTasks);
}
// Cat sitting day grid, same shape.
if (el.querySelector('[data-catsitting-mount]')) {
withModule('./catsitting.js', ({ catSittingSectionHtml, bindCatSitting, renderCatSittingRollup }) => {
el.querySelectorAll('[data-catsitting-mount]').forEach((mount) => {
mount.outerHTML = catSittingSectionHtml(tripById(mount.dataset.catsittingMount));
});
bindCatSitting(el);
renderCatSittingRollup();
});
}
// The "+ person" picker's row list needs the live Dating module, kept as
// a dynamic import so this module never has to load connections.js (and
// everything it pulls in) up front for a tab most sessions won't touch --
// same reasoning and same mount-then-fill shape captureinbox.js's own
// connection picker already uses.
if (el.querySelector('[data-trip-person-picker-mount]')) {
withModule('./connections.js', ({ connectionPickerHtml, bindConnPickers, connectionChipHtml, bindConnectionChips }) => {
bindConnPickers();
bindConnectionChips();
el.querySelectorAll('[data-trip-person-picker-mount]').forEach((mount) => {
const tripId = mount.dataset.tripPersonPickerMount;
mount.innerHTML = connectionPickerHtml(`trip-person-picker-${tripId}`, 'Pick a connection&hellip;', personPickerFreetextRowHtml());
});
// Upgrades each connection-linked person's chip from the plain-text
// placeholder personChipHtml() rendered synchronously (see that
// function's own comment) to the real avatar+name+click-through chip,
// now that connections.js has loaded.
el.querySelectorAll('[data-person-chip-mount]').forEach((mount) => {
const personId = mount.dataset.personChipMount;
let person = null;
for (const trip of data.trips) { person = trip.people.find((p) => p.id === personId); if (person) break; }
const conn = person?.connectionId ? data.connections.find((c) => c.id === person.connectionId) : null;
if (conn) mount.outerHTML = connectionChipHtml(conn);
});
// Same upgrade, for a Date Event's own connection chip
// (dateEventAsLegRowHtml, just below the legs it's merged in among).
el.querySelectorAll('[data-dateevent-conn-chip-mount]').forEach((mount) => {
const activity = data.plannerActivities.find((a) => a.id === mount.dataset.dateeventConnChipMount);
const conn = activity?.connectionId ? data.connections.find((c) => c.id === activity.connectionId) : null;
if (conn) mount.outerHTML = connectionChipHtml(conn);
});
hydratePhotoBackgrounds(el);
});
}
}

function bindTravel(root) {
root.querySelectorAll('[data-trip-title]').forEach((input) => {
input.addEventListener('change', () => {
const t = tripById(input.dataset.tripTitle);
if (!t) return;
t.title = input.value.trim();
// The trip's linked Tasks project carries the name too ("Trip: <title>").
const linked = t.taskId ? data.tasks.find((x) => x.id === t.taskId) : null;
if (linked && /^Trip: /.test(linked.title || '')) linked.title = `Trip: ${t.title}`;
queueSave();
renderTravel();
});
});
root.querySelectorAll('[data-trip-dest-remove]').forEach((el) => {
el.addEventListener('click', () => {
const t = tripById(el.dataset.tripDestRemove);
if (!t) return;
t.destinations.splice(parseInt(el.dataset.tripDestIdx, 10), 1);
queueSave();
renderTravel();
});
});
const commitDestAdd = (tripId, inputEl) => {
const t = tripById(tripId);
const raw = inputEl.value.trim().replace(/,$/, '').trim();
if (!t || !raw) return;
if (!t.destinations.some((d) => d.toLowerCase() === raw.toLowerCase())) t.destinations.push(raw);
queueSave();
renderTravel();
};
root.querySelectorAll('[data-trip-dest-add]').forEach((input) => {
input.addEventListener('keydown', (e) => {
if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commitDestAdd(input.dataset.tripDestAdd, input); }
});
});
root.querySelectorAll('[data-trip-dest-add-btn]').forEach((btn) => {
btn.addEventListener('click', () => {
const input = root.querySelector(`[data-trip-dest-add="${btn.dataset.tripDestAddBtn}"]`);
if (input) commitDestAdd(btn.dataset.tripDestAddBtn, input);
});
});
root.querySelectorAll('[data-trip-start]').forEach((input) => {
input.addEventListener('change', () => {
const t = tripById(input.dataset.tripStart);
if (!t) return;
t.startDate = input.value;
const endInput = input.closest('[data-trip-card]')?.querySelector('[data-trip-end]');
if (endInput) {
endInput.min = input.value; // stops picking an end date before the trip starts, whether or not it's blank
// Only when the end date hasn't been set yet -- a start-date correction
// on an already-dated trip shouldn't clobber an end date the user
// already chose. showPicker() (where supported) opens the end-date
// calendar straight to the value just filled in, so "opens from that
// date" and "defaults to start+2" are the same one fix.
if (input.value && !endInput.value) {
endInput.value = dateStrAdd(input.value, 2);
t.endDate = endInput.value;
try { endInput.showPicker?.(); } catch (e) { /* unsupported browser -- the filled-in default still stands */ }
}
}
queueSave();
});
});
root.querySelectorAll('[data-trip-end]').forEach((input) => {
input.addEventListener('change', () => { const t = tripById(input.dataset.tripEnd); if (t) { t.endDate = input.value; queueSave(); } });
});
root.querySelectorAll('[data-trip-delete]').forEach((btn) => {
btn.addEventListener('click', async () => {
const t = tripById(btn.dataset.tripDelete);
if (!t) return;
if (!confirm(`Delete "${t.title || 'this trip'}"? This also removes its linked task.`)) return;
// An automatic at-home draft deleted by hand stays deleted (its contact visit offers it again).
if (t.caWindowId && String(t.id).startsWith('home-')) (await import('./homestays.js')).declineHomeTrip(t.caWindowId);
await deleteTrip(t.id);
renderTravel();
});
});
// Bound to the stable mount span, not the hidden input inside it -- the
// picker's markup lands asynchronously (see renderTravel's dynamic import
// above), so the input doesn't exist yet at bind time here. 'change'
// bubbles up from it once it does, same pattern captureinbox.js's own
// connection picker already uses.
root.querySelectorAll('[data-trip-person-picker-mount]').forEach((mount) => {
const tripId = mount.dataset.tripPersonPickerMount;
mount.addEventListener('change', () => {
const picker = document.getElementById(`trip-person-picker-${tripId}`);
const freeInput = root.querySelector(`[data-trip-person-freetext="${tripId}"]`);
if (freeInput) freeInput.hidden = !picker || picker.value !== '__freetext__';
});
});
// A packing list that has already been generated tops itself up when the
// people or legs change (Generate is a safe additive merge), so a companion
// joining later brings their items without another click on Refresh. A trip
// with no list yet stays as it was: lists are only started on request.
async function topUpPacking(tripId) {
const trip = tripById(tripId);
if (!trip || !trip.packing || !trip.packing.generatedAt) return;
try { (await import('./packing.js')).generatePackingItems(trip); } catch (err) { console.error('Packing top-up failed:', err); }
}
root.querySelectorAll('[data-trip-person-rel]').forEach((sel) => {
sel.addEventListener('change', async () => {
const trip = tripById(sel.dataset.tripPersonRel);
const person = trip && trip.people.find((p) => p.id === sel.dataset.personId);
if (!person) return;
person.relation = sel.value;
queueSave();
await topUpPacking(trip.id);
renderTravel();
});
});
root.querySelectorAll('[data-trip-add-person]').forEach((btn) => {
btn.addEventListener('click', async () => {
const tripId = btn.dataset.tripAddPerson;
const relSel = root.querySelector(`[data-trip-person-relation="${tripId}"]`);
const picker = document.getElementById(`trip-person-picker-${tripId}`);
const freeInput = root.querySelector(`[data-trip-person-freetext="${tripId}"]`);
const pickerValue = picker ? picker.value : '';
if (pickerValue === '__freetext__') {
if (!freeInput || !freeInput.value.trim()) return;
addPerson(tripId, { name: freeInput.value, relation: relSel?.value || 'other' });
} else if (pickerValue) {
const conn = data.connections.find((c) => c.id === pickerValue);
if (!conn) return;
addPerson(tripId, { name: conn.name, relation: relSel?.value || 'other', connectionId: conn.id });
} else {
return;
}
// Immediate feedback rather than waiting for a Planner-tab visit --
// renderPlanner()'s own trip loop already calls this as a general
// backstop, this is just the fast path. Dynamic import to avoid a
// circular import (planner.js already imports revealTrip from this
// file) -- same shape this file's own connections.js import already
// uses above.
import('./planner.js').then(({ syncTripPeopleEntries }) => syncTripPeopleEntries(tripById(tripId)));
await topUpPacking(tripId);
renderTravel();
});
});
root.querySelectorAll('[data-trip-remove-person]').forEach((x) => {
x.addEventListener('click', () => { removePerson(x.dataset.tripRemovePerson, x.dataset.personId); renderTravel(); });
});
root.querySelectorAll('[data-trip-add-leg]').forEach((btn) => {
btn.addEventListener('click', () => {
const tripId = btn.dataset.tripAddLeg;
const kindSel = root.querySelector(`[data-trip-add-leg-kind="${tripId}"]`);
addLeg(tripId, kindSel?.value || 'other');
renderTravel();
});
});
root.querySelectorAll('[data-leg-kind]').forEach((sel) => {
sel.addEventListener('change', () => {
const leg = legById(sel.dataset.tripId, sel.dataset.legKind);
if (leg) { leg.kind = sel.value; queueSave(); renderTravel(); }
});
});
root.querySelectorAll('[data-leg-label]').forEach((input) => {
input.addEventListener('change', () => {
const leg = legById(input.dataset.tripId, input.dataset.legLabel);
if (leg) { leg.label = input.value.trim(); queueSave(); }
});
});
root.querySelectorAll('[data-leg-delete]').forEach((x) => {
x.addEventListener('click', async () => {
const trip = tripById(x.dataset.tripId);
const leg = trip && trip.legs.find((l) => l.id === x.dataset.legDelete);
const hasContent = leg && (Object.keys(leg.fields || {}).length || (leg.attachments || []).length);
if (hasContent && !confirm(`Delete this ${leg.kind} booking${(leg.attachments || []).length ? ' and its attached files' : ''}? This can't be undone.`)) return;
await deleteLeg(x.dataset.tripId, x.dataset.legDelete);
renderTravel();
});
});
root.querySelectorAll('[data-leg-toggle]').forEach((el) => {
el.addEventListener('click', () => {
const id = el.dataset.legToggle;
if (expandedLegs.has(id)) expandedLegs.delete(id); else expandedLegs.add(id);
renderTravel();
});
});
root.querySelectorAll('[data-leg-status]').forEach((sel) => {
sel.addEventListener('change', () => { setLegStatus(sel.dataset.tripId, sel.dataset.legStatus, sel.value); });
});
root.querySelectorAll('[data-leg-notes]').forEach((ta) => {
ta.addEventListener('change', () => { updateLegNotes(ta.dataset.tripId, ta.dataset.legNotes, ta.value); });
});
root.querySelectorAll('[data-passenger-field]').forEach((input) => {
input.addEventListener('change', () => {
updatePassengerField(input.dataset.tripId, input.dataset.legId, input.dataset.passengerId, input.dataset.passengerField, input.value);
renderTravel();
});
});
root.querySelectorAll('[data-passenger-remove]').forEach((x) => {
x.addEventListener('click', () => { removePassenger(x.dataset.tripId, x.dataset.legId, x.dataset.passengerRemove); renderTravel(); });
});
root.querySelectorAll('[data-passenger-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const legId = btn.dataset.passengerAdd;
const tripId = btn.dataset.tripId;
const nameInput = root.querySelector(`[data-passenger-add-name="${legId}"]`);
const seatInput = root.querySelector(`[data-passenger-add-seat="${legId}"]`);
const baggageInput = root.querySelector(`[data-passenger-add-baggage="${legId}"]`);
if (!nameInput || !nameInput.value.trim()) return;
addPassenger(tripId, legId, { name: nameInput.value, seat: seatInput?.value, baggage: baggageInput?.value });
renderTravel();
});
});
root.querySelectorAll('[data-leg-field]').forEach((input) => {
input.addEventListener('change', () => { updateLegField(input.dataset.tripId, input.dataset.legId, input.dataset.legField, input.value); renderTravel(); });
});
root.querySelectorAll('[data-leg-confirm-na]').forEach((btn) => {
btn.addEventListener('click', () => { confirmGapNA(btn.dataset.tripId, btn.dataset.legConfirmNa, btn.dataset.field); renderTravel(); });
});
root.querySelectorAll('[data-leg-reopen-gap]').forEach((x) => {
x.addEventListener('click', () => { reopenGap(x.dataset.tripId, x.dataset.legReopenGap, x.dataset.field); renderTravel(); });
});
root.querySelectorAll('[data-leg-attach-open]').forEach((btn) => {
btn.addEventListener('click', () => {
const leg = legById(btn.dataset.tripId, btn.dataset.legAttachOpen);
const att = leg?.attachments.find((a) => a.id === btn.dataset.attachId);
if (att) openAttachment(att).catch((err) => console.error("Couldn't open that attachment:", err));
});
});
// A Date Event merged into this trip's itinerary (dateEventAsLegRowHtml)
// isn't edited here -- jumps to the real card on Planner's own Date
// Events section instead (its revealPlannerActivity, which expands and
// scrolls to it).
root.querySelectorAll('[data-dateevent-goto-planner]').forEach((btn) => {
btn.addEventListener('click', async () => {
const [{ switchTab }, planner] = await Promise.all([import('../tabs.js'), import('./planner.js')]);
switchTab('planner');
planner.revealPlannerActivity(btn.dataset.dateeventGotoPlanner);
});
});
// Same search-first adopt-or-create dedup as airbnb.js's own push and
// planner.js's Date Events section -- independent per leg, since a trip
// can have some legs already on the real calendar and some not.
root.querySelectorAll('[data-leg-check-cal]').forEach((btn) => {
btn.addEventListener('click', async (e) => {
e.preventDefault();
const tripId = btn.dataset.tripId;
const legId = btn.dataset.legCheckCal;
const leg = legById(tripId, legId);
if (!leg) return;
const statusEl = root.querySelector(`[data-leg-cal-status="${CSS.escape(legId)}"]`);
const say = (msg) => { if (statusEl) statusEl.textContent = msg; };
const parsed = legPrimaryDate(leg);
if (!parsed) { say('No date known on this leg yet — nothing to search against.'); return; }
const calendarId = root.querySelector(`[data-leg-cal="${CSS.escape(legId)}"]`)?.value || '';
if (!calendarId) { say('Pick a calendar first.'); return; }
const { canAttemptGoogleAction, hasCalendarWrite } = await import('../sync/googleauth.js');
if (!(await canAttemptGoogleAction())) { say('Sign in to Google at the top of Overview first.'); return; }
if (!hasCalendarWrite()) { statusEl.innerHTML = 'Turn on "Allow creating events in Google Calendar" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#calendar-write-toggle">Settings</span>, then sign out and back in.'; return; }
const title = leg.label || LEG_KIND_LABELS[leg.kind];
btn.disabled = true;
say('Checking…');
try {
const { findEvents, createEvent } = await import('../googlecalendar.js');
if (leg.googleEventId && leg.googleCalendarId === calendarId) {
say('Already linked — nothing new created.');
btn.disabled = false;
return;
}
const candidates = await findEvents(calendarId, {
timeMin: `${dateStrAdd(parsed.date, -1)}T00:00:00Z`, timeMax: `${dateStrAdd(parsed.date, 2)}T00:00:00Z`, q: title,
});
if (candidates.length === 1) {
leg.googleEventId = candidates[0].id;
leg.googleCalendarId = calendarId;
say(`Matched an existing "${candidates[0].summary}" — adopted, nothing new created.`);
} else if (candidates.length > 1) {
say(`${candidates.length} existing events near ${parsed.date} already match "${title}" — too ambiguous to adopt automatically.`);
} else {
const created = await createEvent(calendarId, {
title, description: leg.notes || '', date: parsed.date, startTime: parsed.time || '',
});
leg.googleEventId = created.id;
leg.googleCalendarId = calendarId;
say('Pushed to your calendar.');
}
queueSave();
} catch (err) {
console.error('Leg calendar check failed:', err);
say(`Couldn't check the calendar: ${err.message || err}`);
}
btn.disabled = false;
});
});
root.querySelectorAll('[data-trip-download]').forEach((btn) => {
btn.addEventListener('click', async () => {
const trip = tripById(btn.dataset.tripDownload);
if (!trip) return;
const status = root.querySelector(`[data-trip-status="${trip.id}"]`);
const gapCount = tripGapCount(trip);
if (gapCount > 0 && !confirm(`${gapCount} thing${gapCount === 1 ? '' : 's'} still unconfirmed — download anyway? They'll be flagged in the file.`)) return;
const html = generateItineraryHtml(trip);
const blob = new Blob([html], { type: 'text/html' });
const url = URL.createObjectURL(blob);
const a = document.createElement('a');
a.href = url;
a.download = `itinerary-${(trip.title || 'trip').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.html`;
document.body.appendChild(a);
a.click();
a.remove();
setTimeout(() => URL.revokeObjectURL(url), 60000);
if (status) status.textContent = 'Downloaded.';
});
});
}

function initTravel() {
import('./leave.js').then(({ initLeave }) => initLeave());
import('./catsitting.js').then(({ initCatSitting }) => initCatSitting());
const btn = document.getElementById('travel-new-trip-btn');
const titleInput = document.getElementById('travel-new-trip-title');
const destInput = document.getElementById('travel-new-trip-destination');
document.getElementById('show-past-trips-toggle')?.addEventListener('change', (e) => {
showPastTrips = e.target.checked;
renderTravel();
});
if (!btn || !titleInput) return;
btn.addEventListener('click', async () => {
const title = titleInput.value.trim();
if (!title) return;
const destValue = (destInput?.value || '').trim();
await createTrip({ title, destinations: destValue ? [destValue] : [] });
titleInput.value = '';
if (destInput) destInput.value = '';
});
}

function revealTrip(id) {
// A chip/link pointing at a trip that's since dropped off the default
// list (isPastTrip, 7+ days after it ended) must still land on it --
// otherwise every trip reference eventually starts silently failing.
const trip = tripById(id);
if (trip && isPastTrip(trip)) showPastTrips = true;
renderTravel();
setTimeout(() => scrollAndFlash(`[data-trip-card="${id}"]`), 60);
}

// The canonical trip reference -- this record type had none until now
// (dashboard/CLAUDE.md's own Record-reference standards only covered
// connection/task/chip-value), confirmed live as a real gap: a trip-leg
// success message named a trip in plain text with no way to click through
// and check it. Mirrors connectionChipHtml/bindConnectionChips
// (connections.js) exactly -- same delegated click pattern, same
// switchTab → reveal → scroll-and-flash shape, just no avatar (a trip has
// no photo) and a plane glyph instead.
// Cached once: the module that exports tripTasksHtml/bindTripTasks
// (taskbatches.js, else tasks.js), or null if neither does.
let tripTasksModulePromise = null;
let tripTasksModule = null;
function loadTripTasksModule() {
if (!tripTasksModulePromise) {
tripTasksModulePromise = import('./taskbatches.js').catch(() => null)
.then((m) => (m && typeof m.tripTasksHtml === 'function' ? m : import('./tasks.js').catch(() => null)))
.then((m) => (m && typeof m.tripTasksHtml === 'function' ? m : null))
.then((m) => { tripTasksModule = m; return m; });
}
return tripTasksModulePromise;
}

function tripChipHtml(trip, extraHtml = '') {
return `<span class="trip-chip" data-open-trip="${escapeHtml(trip.id)}">${trip.homeStay ? '&#127968;' : '&#9992;'} ${escapeHtml(trip.title)}</span>${extraHtml}`;
}
let tripChipsBound = false;
function bindTripChips() {
if (tripChipsBound) return;
tripChipsBound = true;
document.addEventListener('click', (e) => {
const chip = e.target.closest('[data-open-trip]');
if (!chip) return;
import('../tabs.js').then(({ switchTab }) => {
switchTab('travel');
revealTrip(chip.dataset.openTrip);
});
});
}

// The literal offline itinerary: one self-contained HTML file, no external
// requests, so it opens exactly the same on a phone in airplane mode as it
// does right after downloading. Open gaps are printed in the file itself
// (not omitted) — that IS the "prompt me" from the request, in the one
// place that still matters once you're standing in an airport with no
// signal and can't see the app's own gap warnings.
function generateItineraryHtml(trip) {
const fmt = (s) => s ? escapeHtml(s) : '';
const legSortKey = (l) => l.fields.departTime || l.fields.checkIn || l.fields.pickupTime || l.fields.when || '';
const sortedLegs = [...trip.legs].sort((a, b) => legSortKey(a).localeCompare(legSortKey(b)));
const legHtml = sortedLegs.map((l) => {
const defs = LEG_FIELD_DEFS[l.kind] || [];
const rows = defs.map((f) => {
const val = l.fields[f];
const na = l.gapStatus[f] === 'confirmed-na';
if (val) return `<tr><th>${fmt(LEG_FIELD_LABELS[f] || f)}</th><td>${fmt(val)}</td></tr>`;
if (na) return `<tr><th>${fmt(LEG_FIELD_LABELS[f] || f)}</th><td class="muted">n/a</td></tr>`;
if (LEG_SOFT_FIELDS.has(f)) return '';
return `<tr><th>${fmt(LEG_FIELD_LABELS[f] || f)}</th><td class="gap">⚠ not yet confirmed</td></tr>`;
}).join('');
const passengerRows = l.passengers.map((p) => `<tr><th>${fmt(p.name)}</th><td>${[p.seat, p.baggage].filter(Boolean).map(fmt).join(' — ') || '—'}</td></tr>`).join('');
return `<section class="leg">
<h2>${fmt(l.label) || fmt(LEG_KIND_LABELS[l.kind])} <span class="status">${fmt(LEG_STATUS_LABELS[l.bookingStatus] || l.bookingStatus)}</span></h2>
<table>${rows}</table>
${passengerRows ? `<h3>Passengers</h3><table>${passengerRows}</table>` : ''}
${l.notes ? `<p class="notes">${fmt(l.notes)}</p>` : ''}
</section>`;
}).join('');
const peopleHtml = trip.people.length ? `<ul>${trip.people.map((p) => `<li>${fmt(p.name)}${p.relation !== 'other' ? ` — ${fmt(RELATION_LABELS[p.relation] || p.relation)}` : ''}</li>`).join('')}</ul>` : '<p class="muted">No one listed.</p>';
const gapCount = tripGapCount(trip);
return `<!doctype html><html><head><meta charset="utf-8"><title>${fmt(trip.title) || 'Itinerary'}</title>
<style>
body{font-family:Georgia,'Times New Roman',serif;max-width:720px;margin:2rem auto;padding:0 1.2rem;color:#1a1a1a;background:#fdfaf3;}
h1{font-size:1.8rem;margin-bottom:.2rem;}
.sub{color:#666;font-family:Arial,sans-serif;font-size:.9rem;margin-bottom:1.5rem;}
.warn{background:#fff3d6;border:1px solid #e0a800;padding:.6rem 1rem;border-radius:6px;font-family:Arial,sans-serif;font-size:.9rem;margin-bottom:1.5rem;}
h2{font-family:Arial,sans-serif;font-size:1.05rem;border-bottom:1px solid #ccc;padding-bottom:.3rem;margin-top:2rem;}
h2 .status{font-size:.7rem;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#7a7a7a;border:1px solid #ccc;border-radius:4px;padding:1px 6px;margin-left:.5rem;vertical-align:middle;}
h3{font-family:Arial,sans-serif;font-size:.85rem;color:#666;margin:1rem 0 .3rem;}
table{width:100%;border-collapse:collapse;font-family:Arial,sans-serif;font-size:.92rem;}
th{text-align:left;color:#666;font-weight:600;padding:.3rem .6rem .3rem 0;width:38%;vertical-align:top;}
td{padding:.3rem 0;}
td.gap{color:#a35b00;font-weight:600;}
td.muted{color:#999;}
.muted{color:#999;}
p.notes{font-family:Arial,sans-serif;font-size:.88rem;color:#444;white-space:pre-wrap;margin:.6rem 0 0;}
@media print{body{background:#fff;}}
</style></head><body>
<h1>${fmt(trip.title) || 'Trip'}${trip.destinations.length ? ` — ${fmt(trip.destinations.join(', '))}` : ''}</h1>
<div class="sub">${trip.startDate ? fmt(trip.startDate) : ''}${trip.startDate && trip.endDate ? ' to ' : ''}${trip.endDate ? fmt(trip.endDate) : ''}</div>
${gapCount > 0 ? `<div class="warn">⚠ ${gapCount} thing${gapCount === 1 ? '' : 's'} below still ${gapCount === 1 ? 'needs' : 'need'} confirming.</div>` : ''}
<h2>People</h2>
${peopleHtml}
${legHtml || '<p class="muted">No logistics added yet.</p>'}
<p class="sub" style="margin-top:2rem;">Generated ${fmt(new Date().toISOString().slice(0, 10))} — offline copy, may be out of date if anything changed since.</p>
</body></html>`;
}

export {
createTrip, addLeg, updateLegField, confirmGapNA, reopenGap, deleteLeg, deleteTrip,
setLegStatus, updateLegNotes, addPassenger, removePassenger, updatePassengerField,
addPerson, removePerson, gapsFor, tripIsComplete, tripGapCount, enrichLegFromExtraction,
applyLegExtraction, legTargetPickerHtml, bindLegTargetPicker, readLegTargetPicker,
generateItineraryHtml, renderTravel, initTravel, revealTrip, tripById, legById,
tripChipHtml, bindTripChips, isPastTrip, RELATION_LABELS, LEG_KIND_LABELS,
};
