// The one picker for choosing a RECORD (a connection, a trip, ...) anywhere in the app.
//
// A plain <option> can never show a picture or a second line, so a native <select> listing records leaves
// same-named people (three with one first name) or same-titled trips indistinguishable until one is picked. This
// trigger+panel widget shows each record the way its chip does (avatar + name + app · age for a connection,
// plane + title + dates for a trip), is search-filterable, and keeps a <select>'s read/write contract: a
// hidden <input id="${id}"> holds the chosen value ('' for none) and fires a bubbling 'change' when it
// changes, so `document.getElementById(id).value` and delegated change listeners work unchanged.
//
// Lives in its own module (only state.js and utils.js below it) so any feature can use it without an
// import cycle through connections.js, which re-exports the connection functions for older callers.
//
// Per-row widgets (one picker per import row, say): give each its own id and an `attrs` data attribute,
// then listen for 'change' on the container and read e.target.closest('.conn-picker').dataset.
import { data, displayAge } from './state.js';
import { escapeHtml, avatarHtml, hydratePhotoBackgrounds, foldDiacritics } from './utils.js';

const fold = (s) => foldDiacritics(String(s || '')).toLowerCase();

// ---- generic --------------------------------------------------------------

// One row. `searchText` is what the panel's search box matches against; `innerHtml` is what the row (and,
// once picked, the trigger) shows.
function pickerRowHtml(value, searchText, innerHtml) {
  return `<button type="button" class="conn-picker-row" data-conn-picker-value="${escapeHtml(value)}" data-conn-picker-search="${escapeHtml(fold(searchText))}">${innerHtml}</button>`;
}

// A non-record row a caller adds: "Nobody", "Everyone", "— skip —". Its label shows in the trigger once picked.
function pickerExtraRowHtml(value, label, glyph = '') {
  return pickerRowHtml(value, label, `${glyph ? `<span class="avatar sm conn-picker-plus">${glyph}</span>` : ''}<span class="conn-picker-row-info"><strong>${escapeHtml(label)}</strong></span>`);
}

// A record row for any other type: a glyph (the type's own chip glyph), a title and a second line that tells
// two same-titled records apart (dates, a due badge, an owner). `captionHtml` is trusted HTML (a badge);
// `searchText` adds words to search on beyond the title.
function recordRowHtml(value, { title, captionHtml = '', glyph = '', searchText = '' }) {
  return pickerRowHtml(value, `${title} ${searchText}`, `${glyph ? `<span class="avatar sm conn-picker-plus" aria-hidden="true">${glyph}</span>` : ''}
<span class="conn-picker-row-info"><strong>${escapeHtml(title || 'Untitled')}</strong>${captionHtml ? `<span class="compare-caption">${captionHtml}</span>` : ''}</span>`);
}

const groupLabelHtml = (label) => `<div class="conn-picker-group">${escapeHtml(label)}</div>`;

// The widget. `rowsHtml` is every row, in order. `value` preselects one; `valueLabelHtml` is what the
// trigger shows for it (defaults to that row's own content). `attrs` is raw attribute text for the wrapper.
// The preselected value's avatar sits in the trigger as soon as the caller inserts the HTML; paint it once
// the caller's render has finished, whether or not that caller hydrates its own container.
let hydrateQueued = false;
function hydrateTriggersSoon() {
  if (hydrateQueued) return;
  hydrateQueued = true;
  setTimeout(() => { hydrateQueued = false; document.querySelectorAll('.conn-picker-trigger').forEach((t) => hydratePhotoBackgrounds(t)); }, 0);
}

// `inputAttrs` is raw attribute text for the hidden input itself, for a caller whose existing change handler
// is bound by attribute to the field (`[data-x-field]`) and reads input.value.
function recordPickerHtml(id, placeholder, rowsHtml, { value = '', valueLabelHtml = '', attrs = '', inputAttrs = '', className = '', pending = false } = {}) {
  let label = placeholder;
  if (value) {
    if (valueLabelHtml) label = valueLabelHtml;
    else {
      const m = new RegExp(`data-conn-picker-value="${escapeHtml(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>([\\s\\S]*?)</button>`).exec(rowsHtml);
      if (m) label = m[1];
    }
  }
  bindConnPickers();
  if (value) hydrateTriggersSoon();
  return `<div class="conn-picker${className ? ` ${className}` : ''}" data-conn-picker-id="${escapeHtml(id)}" data-conn-picker-placeholder="${escapeHtml(placeholder)}"${attrs ? ` ${attrs}` : ''}>
<input type="hidden" id="${escapeHtml(id)}" value="${escapeHtml(value || '')}"${inputAttrs ? ` ${inputAttrs}` : ''}>
<button type="button" class="conn-picker-trigger" data-conn-picker-trigger>${label}</button>
<div class="conn-picker-panel" hidden>
<input type="text" class="conn-picker-search" placeholder="Search&hellip;" autocomplete="off">
<div class="conn-picker-list" data-conn-picker-list${pending ? ' data-conn-picker-pending' : ''}>${pending ? '' : rowsHtml}</div>
</div>
</div>`;
}

// ---- connections ----------------------------------------------------------

// The second line that tells two people with one name apart: where they're from, how old, how far along.
function connectionCaption(c, { stage = false } = {}) {
  return [c.app, displayAge(c), stage ? c.stage : ''].filter(Boolean).join(' · ');
}

function connectionPickerRowHtml(c, opts = {}) {
  const caption = typeof opts.caption === 'function' ? opts.caption(c) : connectionCaption(c, opts);
  return pickerRowHtml(c.id, `${c.name} ${caption}`, `${avatarHtml(c.photoId, c.name, 'sm')}
<span class="conn-picker-row-info"><strong>${escapeHtml(c.name || 'Unnamed')}</strong>${caption ? `<span class="compare-caption">${escapeHtml(caption)}</span>` : ''}</span>`);
}

// Used by Capture Inbox and Photos albums, which can create the person on the spot.
function connectionPickerNewRowHtml(label = 'Add new connection') {
  return pickerExtraRowHtml('__new__', label, '+');
}

// The trigger's label for a picked connection: avatar + name, with the caption as a tooltip.
function connectionTriggerHtml(c) {
  return `${avatarHtml(c.photoId, c.name, 'sm')}<span title="${escapeHtml(connectionCaption(c, { stage: true }))}">${escapeHtml(c.name || 'Unnamed')}</span>`;
}

// opts: value (preselected id), inputAttrs, suggestedIds (listed first, under "Suggested"), filter (c => bool),
// stage (add the stage to each caption), caption (c => string, replaces the default), attrs, className.
function connectionPickerListHtml(extraRowsHtml, opts = {}) {
  const pool = (data.connections || []).filter((c) => !opts.filter || opts.filter(c));
  const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
  const suggested = (opts.suggestedIds || []).map((id) => pool.find((c) => c.id === id)).filter(Boolean);
  const sugIds = new Set(suggested.map((c) => c.id));
  const rest = pool.filter((c) => !sugIds.has(c.id)).sort(byName);
  const row = (c) => connectionPickerRowHtml(c, opts);
  return (extraRowsHtml || '')
    + (suggested.length ? groupLabelHtml('Suggested') + suggested.map(row).join('') + (rest.length ? groupLabelHtml('Everyone else') : '') : '')
    + rest.map(row).join('');
}

// A list of everyone is five elements a person, and Travel alone draws one picker per trip, so the rows are only
// built when a picker is first opened (or asked for a row that isn't a connection). {picker id: how to build them}
const pendingRows = new Map();
function fillRows(wrap) {
  const list = wrap.querySelector('[data-conn-picker-pending]');
  const build = list && pendingRows.get(wrap.dataset.connPickerId);
  if (!build) return;
  list.removeAttribute('data-conn-picker-pending');
  list.innerHTML = build();
}

function connectionPickerHtml(id, placeholder, extraRowsHtml, opts = {}) {
  pendingRows.set(id, () => connectionPickerListHtml(extraRowsHtml, opts));
  const c = opts.value ? (data.connections || []).find((x) => x.id === opts.value) : null;
  return recordPickerHtml(id, placeholder, extraRowsHtml || '', {
    pending: true,
    value: opts.value || '', valueLabelHtml: c ? connectionTriggerHtml(c) : '', attrs: opts.attrs, inputAttrs: opts.inputAttrs, className: opts.className,
  });
}

// Rebuilds a static picker (list content + the previously chosen value, if still valid). The first call
// fills the empty "#${id}-mount" div index.html declares; later calls replace the widget wholesale.
function renderConnPicker(id, placeholder, extraRowsHtml) {
  const existing = document.querySelector(`[data-conn-picker-id="${id}"]`);
  const mount = existing ? null : document.getElementById(`${id}-mount`);
  if (!existing && !mount) return;
  const previous = document.getElementById(id)?.value || '';
  const html = connectionPickerHtml(id, placeholder, extraRowsHtml);
  if (existing) existing.outerHTML = html; else mount.innerHTML = html;
  const stillValid = previous === '__new__' || (data.connections || []).some((c) => c.id === previous);
  if (previous && stillValid) setConnPickerValue(id, previous, { silent: true });
}

// Sets a picker's value in both places it lives (the hidden input and the trigger's label) and fires a real
// 'change', as a <select> would. { silent: true } skips the event. `label` (trusted HTML) overrides the
// trigger text; otherwise a connection id shows that connection, and any other value shows its own row.
function setConnPickerValue(id, value, { silent, label } = {}) {
  const wrap = document.querySelector(`[data-conn-picker-id="${id}"]`);
  if (!wrap) return;
  const hidden = wrap.querySelector('input[type=hidden]');
  const trigger = wrap.querySelector('[data-conn-picker-trigger]');
  hidden.value = value || '';
  if (!value) {
    trigger.innerHTML = wrap.dataset.connPickerPlaceholder;
  } else if (label) {
    trigger.innerHTML = label;
  } else {
    const c = (data.connections || []).find((x) => x.id === value);
    if (!c) fillRows(wrap);
    const row = [...wrap.querySelectorAll('.conn-picker-row')].find((r) => r.dataset.connPickerValue === value);
    if (c) trigger.innerHTML = connectionTriggerHtml(c);
    else if (row) trigger.innerHTML = row.innerHTML;
    else { trigger.innerHTML = wrap.dataset.connPickerPlaceholder; hidden.value = ''; }
  }
  hydratePhotoBackgrounds(trigger);
  if (!silent) hidden.dispatchEvent(new Event('change', { bubbles: true }));
}

// ---- trips ----------------------------------------------------------------

const fmtDay = (d) => { const x = new Date(`${d}T12:00:00`); return Number.isNaN(x.getTime()) ? d : x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
const tripRange = (t, rangeFor) => (rangeFor ? rangeFor(t) : null) || { start: t.startDate, end: t.endDate };
function tripDatesText(t, rangeFor) {
  const { start, end } = tripRange(t, rangeFor);
  if (!start) return 'no dates yet';
  return end && end !== start ? `${fmtDay(start)} – ${fmtDay(end)}` : fmtDay(start);
}

// Same identity cues as tripChipHtml (plane, or a house for a stay at home, + title), plus the dates and
// destinations, which are what tell two "Weekend away"s apart. `rangeFor(trip)` -> {start, end} lets a caller
// that already derives dates from legs (planner.js's tripRangeFor) show those for an undated trip.
function tripPickerRowHtml(t, { rangeFor } = {}) {
  const caption = [tripDatesText(t, rangeFor), (t.destinations || []).join(', ')].filter(Boolean).join(' · ');
  return pickerRowHtml(t.id, `${t.title} ${caption}`, `<span class="avatar sm conn-picker-plus" aria-hidden="true">${t.homeStay ? '&#127968;' : '&#9992;'}</span>
<span class="conn-picker-row-info"><strong>${escapeHtml(t.title || 'Untitled trip')}</strong><span class="compare-caption">${escapeHtml(caption)}</span></span>`);
}

// opts: value, filter (t => bool), rangeFor, extraRowsHtml, attrs, className. Soonest first, undated last.
function tripPickerHtml(id, placeholder, opts = {}) {
  const key = (t) => tripRange(t, opts.rangeFor).start || '9999';
  const trips = (data.trips || []).filter((t) => !opts.filter || opts.filter(t)).sort((a, b) => String(key(a)).localeCompare(String(key(b))));
  return recordPickerHtml(id, placeholder, (opts.extraRowsHtml || '') + trips.map((t) => tripPickerRowHtml(t, opts)).join(''), opts);
}

// ---- behaviour (delegated once, document-wide) ------------------------------

// A picker inside a scrolling table, a narrow card grid or any other box that clips its overflow would have
// its panel cut off, so there the panel is lifted out as position:fixed under (or, near the bottom of the
// screen, above) its trigger. Anywhere else it keeps the plain absolute position from the stylesheet.
function clipsOverflow(el) {
  for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (cs.transform !== 'none' || cs.filter !== 'none') return false; // fixed would be relative to n: keep it simple
    if (/(auto|scroll|hidden|clip)/.test(cs.overflow + cs.overflowX + cs.overflowY)) return true;
  }
  return false;
}
function placePanel(trigger, panel) {
  panel.style.cssText = '';
  if (!clipsOverflow(panel)) return;
  const r = trigger.getBoundingClientRect();
  const width = Math.min(Math.max(260, r.width), window.innerWidth - 16);
  const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
  const below = window.innerHeight - r.bottom;
  panel.style.position = 'fixed';
  panel.style.left = `${left}px`;
  panel.style.width = `${width}px`;
  panel.style.maxWidth = 'none';
  panel.style.zIndex = '1000';
  if (below < 320 && r.top > below) { panel.style.top = 'auto'; panel.style.bottom = `${window.innerHeight - r.top + 4}px`; panel.style.marginTop = '0'; }
  else { panel.style.top = `${r.bottom}px`; }
}

let connPickersBound = false;
function bindConnPickers() {
  if (connPickersBound) return;
  connPickersBound = true;
  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-conn-picker-trigger]');
    if (trigger) {
      const wrap = trigger.closest('.conn-picker');
      const panel = wrap.querySelector('.conn-picker-panel');
      const wasOpen = !panel.hidden;
      document.querySelectorAll('.conn-picker-panel').forEach((p) => { p.hidden = true; });
      panel.hidden = wasOpen;
      if (!panel.hidden) {
        fillRows(wrap);
        const search = panel.querySelector('.conn-picker-search');
        search.value = '';
        panel.querySelectorAll('.conn-picker-row, .conn-picker-group').forEach((r) => { r.hidden = false; });
        hydratePhotoBackgrounds(panel);
        placePanel(trigger, panel);
        search.focus();
      }
      return;
    }
    const row = e.target.closest('.conn-picker-row');
    if (row) {
      const wrap = row.closest('.conn-picker');
      setConnPickerValue(wrap.dataset.connPickerId, row.dataset.connPickerValue);
      wrap.querySelector('.conn-picker-panel').hidden = true;
      return;
    }
    if (!e.target.closest('.conn-picker-panel')) {
      document.querySelectorAll('.conn-picker-panel').forEach((p) => { p.hidden = true; });
    }
  });
  document.addEventListener('input', (e) => {
    if (!e.target.classList.contains('conn-picker-search')) return;
    const query = fold(e.target.value).trim();
    const list = e.target.closest('.conn-picker-panel').querySelector('.conn-picker-list');
    list.querySelectorAll('.conn-picker-row').forEach((r) => {
      r.hidden = query.length > 0 && !r.dataset.connPickerSearch.includes(query);
    });
    list.querySelectorAll('.conn-picker-group').forEach((g) => { g.hidden = query.length > 0; });
  });
  // A lifted-out (fixed) panel follows its trigger when the page scrolls (a phone's keyboard opening scrolls
  // it too), and closes once the trigger has scrolled out of sight.
  const follow = (e) => {
    if (e && e.target instanceof Element && e.target.closest('.conn-picker-panel')) return;
    document.querySelectorAll('.conn-picker-panel:not([hidden])').forEach((p) => {
      if (p.style.position !== 'fixed') return;
      const trigger = p.closest('.conn-picker').querySelector('[data-conn-picker-trigger]');
      const r = trigger.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) { p.hidden = true; return; }
      placePanel(trigger, p);
    });
  };
  document.addEventListener('scroll', follow, true);
  window.addEventListener('resize', () => follow());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const openPanel = document.querySelector('.conn-picker-panel:not([hidden])');
      if (openPanel) openPanel.hidden = true;
      return;
    }
    // Enter in the search box picks the first row still showing, as a <select> would on type-ahead.
    if (e.key === 'Enter' && e.target.classList?.contains('conn-picker-search')) {
      e.preventDefault();
      const first = [...e.target.closest('.conn-picker-panel').querySelectorAll('.conn-picker-row')].find((r) => !r.hidden);
      if (first) first.click();
    }
  });
}

export {
  pickerRowHtml, pickerExtraRowHtml, recordRowHtml, recordPickerHtml,
  connectionCaption, connectionPickerRowHtml, connectionPickerNewRowHtml, connectionPickerListHtml, connectionPickerHtml,
  renderConnPicker, setConnPickerValue, bindConnPickers,
  tripPickerRowHtml, tripPickerHtml,
};
