// What was happening, as only you know it: a door shut, the MVHR on bypass or boost, washing drying, nobody home.
// Each note covers a stretch of time you are sure about (an hour by default). The shower check, the MVHR readout and
// the moisture-source analysis read them; times with no note are treated as unknown, never as "closed" or "off".
// data.climateNotes [{id, kind, value, room, from, to, run?}]: epoch ms, room '' = the whole flat.
// run (set by the damp advice's "Doing it" button): {startRh, startTemp, targetRh, targetTemp, end?: {at, rh, temp, reached}}.
import { data, queueSave, onDataChange } from '../state.js';
import { escapeHtml, uid } from '../utils.js';
import { zoneOfSensor, isDuctSensor } from './climate.js';

// [kind, label, values, needs a room, short text for a value]
const KINDS = [
['door', 'Door', ['closed', 'open'], true, (v) => `door ${v}`],
['window', 'Window', ['open', 'closed'], true, (v) => `window ${v}`],
['laundry', 'Washing drying', ['yes'], true, () => 'washing drying'],
['towels', 'Wet towels', ['towel + mat', 'mat', 'none'], true, (v) => (v === 'none' ? 'no wet towels' : `wet ${v}`)],
  ['cooking', 'Cooking', ['yes'], false, () => 'cooking'],
['steam', 'Steam test', ['yes'], true, () => 'steam test'],
['wiped', 'Wiped down', ['yes'], true, () => 'tiles and glass wiped'],
['condensation', 'Window condensation', ['yes', 'none'], true, (v) => (v === 'none' ? 'no window condensation' : 'window condensation')],
['other', 'Other known cause', ['yes'], true, () => 'other known cause'],
['away', 'Nobody home', ['yes'], false, () => 'nobody home'],
['shower', 'Whose shower', ['me', 'guest'], true, (v) => (v === 'me' ? 'my shower' : 'guest shower')],
['doors', 'All internal doors', ['shut', 'open'], false, (v) => `all doors ${v}`],
['dehumidifier', 'Dehumidifier', ['high', 'low'], true, (v) => `dehumidifier ${v}`],
['dry', 'AC Dry Mode', ['on'], true, () => 'Dry Mode'],
['bypass', 'MVHR bypass', ['on', 'off'], false, (v) => `bypass ${v}`],
['boost', 'MVHR boost', ['on', 'off'], false, (v) => `boost ${v}`],
];
const KIND = Object.fromEntries(KINDS.map((k) => [k[0], { label: k[1], values: k[2], room: k[3], short: k[4] }]));
const HOUR = 3600e3;
const MAX_SPAN = 14 * 24 * HOUR;

const titleCase = (s) => String(s).replace(/(^|\s)[a-z]/g, (c) => c.toUpperCase());
// The name a sensor's room goes by everywhere in the climate features: its heating zone, else its own name.
const roomOf = (sensor) => titleCase(zoneOfSensor(sensor) || sensor.name || 'Sensor');

// Every room you can note something against: each sensor's room plus heating zones with no sensor.
function roomNames() {
const out = new Map();
((data.climateReading && data.climateReading.sensors) || []).filter((s) => !isDuctSensor(s)).forEach((s) => { const r = roomOf(s); out.set(r.toLowerCase(), r); });
((data.heatingReading && data.heatingReading.zones) || []).forEach((z) => { if (z.zone && !out.has(z.zone.toLowerCase())) out.set(z.zone.toLowerCase(), titleCase(z.zone)); });
return [...out.values()].sort();
}

const notes = () => (Array.isArray(data.climateNotes) ? data.climateNotes : []);
const sameRoom = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
// Notes overlapping [from, to) that apply to a room: its own, and whole-flat ones. room '' = any room.
function notesOver(from, to, room = '', list = notes()) {
return list.filter((n) => n.from < to && n.to > from && (!room || !n.room || sameRoom(n.room, room)));
}
const noteShort = (n) => (KIND[n.kind] ? KIND[n.kind].short(n.value) : n.kind) + (n.room && KIND[n.kind] && KIND[n.kind].room ? ` (${n.room})` : '');
// "door closed, boost on", for a stretch: each kind once, the latest note of it winning.
function notesText(from, to, room) {
const by = new Map();
notesOver(from, to, room).sort((a, b) => a.from - b.from).forEach((n) => by.set(`${n.kind}|${n.room}`, n));
return [...by.values()].map(noteShort).join(', ');
}

// ---- the form ----------------------------------------------------------------------------------
const pad = (n) => String(n).padStart(2, '0');
const toInput = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fromInput = (s) => { const t = Date.parse(s); return Number.isFinite(t) ? t : null; };
const thisHour = () => { const d = new Date(); d.setMinutes(0, 0, 0); return d.getTime(); };
const when = (n) => {
const a = new Date(n.from), b = new Date(n.to);
const day = a.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const t = (d) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
return `${day} ${t(a)}–${a.toDateString() === b.toDateString() ? t(b) : `${b.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${t(b)}`}`;
};
let formKind = 'door';
let formOpen = false;
let formMsg = '';

function render() {
const el = document.getElementById('climate-notes');
if (!el || el.contains(document.activeElement)) return;
const rooms = roomNames();
const k = KIND[formKind];
const start = thisHour();
const list = notes().slice().sort((a, b) => b.from - a.from).slice(0, 20);
el.hidden = false;
el.innerHTML = `<details class="damp-shower"${formOpen ? ' open' : ''}><summary>Notes</summary>
<div class="damp-why" style="margin:0 0 6px;">Only what you're sure of.</div>
<div class="sync-row damp-prices damp-note-form">
<select data-cn="kind" aria-label="What">${KINDS.map(([v, l]) => `<option value="${v}"${v === formKind ? ' selected' : ''}>${l}</option>`).join('')}</select>
${k.room ? `<select data-cn="room" aria-label="Room">${rooms.map((r) => `<option>${escapeHtml(r)}</option>`).join('')}</select>` : ''}
${k.values.length > 1 ? `<select data-cn="value" aria-label="State">${k.values.map((v) => `<option>${v}</option>`).join('')}</select>` : ''}
<label>from <input type="datetime-local" data-cn="from" value="${toInput(start)}"></label>
<label>to <input type="datetime-local" data-cn="to" value="${toInput(start + HOUR)}"></label>
<button type="button" class="sync-btn sm inline" data-cn-add>Add</button>
</div>
${formMsg ? `<div class="damp-why">${escapeHtml(formMsg)}</div>` : ''}
${list.length ? `<ul class="damp-opts damp-note-list">${list.map((n) => `<li>${escapeHtml(when(n))}: ${escapeHtml(noteShort(n))} <button type="button" class="sync-btn sm inline" data-cn-del="${escapeHtml(n.id)}" aria-label="Delete this note">✕</button></li>`).join('')}</ul>` : '<div class="damp-why">No notes yet.</div>'}
</details>`;
}

function add(el) {
const get = (f) => { const x = el.querySelector(`[data-cn="${f}"]`); return x ? x.value : ''; };
const k = KIND[formKind];
const from = fromInput(get('from')), to = fromInput(get('to'));
if (from == null || to == null || to <= from) { formMsg = 'The end has to be after the start.'; return; }
if (to - from > MAX_SPAN) { formMsg = 'Keep one note to 14 days or less.'; return; }
const note = { id: uid(), kind: formKind, value: k.values.length > 1 ? get('value') || k.values[0] : k.values[0], room: k.room ? get('room') : '', from, to };
data.climateNotes = [...notes(), note];
formMsg = `Added: ${when(note)}, ${noteShort(note)}.`;
queueSave();
window.dispatchEvent(new CustomEvent('climate-notes-changed'));
}

function initClimateNotes() {
const el = document.getElementById('climate-notes');
if (!el) return;
el.addEventListener('toggle', (e) => { if (e.target.classList.contains('damp-shower')) formOpen = e.target.open; }, true);
el.addEventListener('change', (e) => {
if (e.target.matches('[data-cn="kind"]')) { formKind = e.target.value; formMsg = ''; e.target.blur(); render(); }
});
el.addEventListener('click', (e) => {
const del = e.target.closest('[data-cn-del]');
if (del) {
data.climateNotes = notes().filter((n) => n.id !== del.dataset.cnDel);
formMsg = 'Note deleted.';
queueSave();
del.blur();
render();
window.dispatchEvent(new CustomEvent('climate-notes-changed'));
return;
}
if (e.target.closest('[data-cn-add]')) { add(el); e.target.blur(); render(); }
});
render();
onDataChange(render);
window.addEventListener('climate-updated', render);
}

// For one-click tags elsewhere (the shower charts). A note of the same kind and room over the same stretch is replaced.
function setNote(note) {
data.climateNotes = [...notes().filter((n) => !(n.kind === note.kind && sameRoom(n.room, note.room) && n.from < note.to && n.to > note.from)), { id: uid(), ...note }];
queueSave();
window.dispatchEvent(new CustomEvent('climate-notes-changed'));
}
function updateNote(id, patch) {
data.climateNotes = notes().map((n) => (n.id === id ? { ...n, ...patch } : n));
queueSave();
window.dispatchEvent(new CustomEvent('climate-notes-changed'));
}
function removeNote(id) {
data.climateNotes = notes().filter((n) => n.id !== id);
queueSave();
window.dispatchEvent(new CustomEvent('climate-notes-changed'));
}

function selfTest() {
const res = [];
const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
const t0 = Date.UTC(2026, 0, 1, 18);
const list = [
{ id: 'a', kind: 'door', value: 'closed', room: 'Bathroom', from: t0, to: t0 + HOUR },
{ id: 'b', kind: 'boost', value: 'on', room: '', from: t0 + HOUR / 2, to: t0 + 2 * HOUR },
{ id: 'c', kind: 'door', value: 'open', room: 'Ensuite', from: t0, to: t0 + HOUR },
];
ok('a room gets its own and whole-flat notes', notesOver(t0, t0 + HOUR, 'bathroom', list).map((n) => n.id).join() === 'a,b');
ok('touching ends do not overlap', notesOver(t0 + 2 * HOUR, t0 + 3 * HOUR, '', list).length === 0);
return res;
}

export { initClimateNotes, setNote, updateNote, removeNote, notesOver, notesText, noteShort, roomOf, roomNames, KIND, selfTest };
