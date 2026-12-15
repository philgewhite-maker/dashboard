// The known brands, styles, pieces, sizes and colours, offered as a dropdown on every box that asks for one
// (her card's "Has" and "Sizes" rows, the Inventory list, the add/record item dialogs). Typing something new
// is how a value gets added: once saved on an item it is offered everywhere.
//
// A box opts in with `gearAttrs(field)`; its container carries `data-gear-row` so the list can follow what the
// row already says (the styles of the brand picked, the colours that style comes in). Containers may also set
// data-gear-conn (her id: her own sizes come first) and data-gear-brand / data-gear-piece where those aren't
// boxes in the row. One shared <datalist>, filled when a box is focused, so a long inventory doesn't carry
// five lists per row.
import { data, SIZE_GROUPS, sizeGroupFor } from './state.js';
import { escapeHtml } from './utils.js';
import { RETAILER as AP, rangeFromName, COLOURS } from './retailers/agentprovocateur.js';

const LIST_ID = 'gear-values';
const norm = (v) => String(v || '').trim().toLowerCase();

// Everything on file that names an item, as {brand, style, piece, size, colour}.
function gearRecords() {
  const out = [];
  (data.inventory || []).forEach((o) => out.push(o));
  (data.apOrders || []).forEach((order) => (order.lines || []).forEach((l) => {
    const name = String(l.name || '').trim();
    const style = rangeFromName(name);
    out.push({ brand: AP, style, piece: name.slice(style.length).trim(), size: l.size, colour: l.colour });
  }));
  (data.tasks || []).forEach((t) => {
    const s = t.wantSpec;
    if (!s) return;
    out.push({ brand: s.brand, style: s.style });
    (s.pieces || []).forEach((piece) => out.push({ brand: s.brand, style: s.style, piece }));
    (s.colours || []).forEach((colour) => out.push({ brand: s.brand, style: s.style, colour }));
  });
  (data.connections || []).forEach((c) => (c.sizes || []).forEach((s) => {
    out.push({ brand: s.retailer });
    [s.usual, s.backup, s.backup2].forEach((size) => { if (size) out.push({ brand: s.retailer, piece: s.category, size, sizeOnly: true }); });
  }));
  return out;
}

// [{value, label}], best matches for the rest of the row first, then most used.
function gearOptions(field, ctx = {}) {
  const brand = norm(ctx.brand), style = norm(ctx.style), group = ctx.piece ? sizeGroupFor(ctx.piece) : '';
  const found = new Map();
  const add = (value, score, label = '') => {
    const v = String(value || '').trim();
    if (!v) return;
    const e = found.get(norm(v)) || { value: v, score: -1, count: 0, label: '' };
    e.score = Math.max(e.score, score);
    e.count += 1;
    e.label = e.label || label;
    found.set(norm(v), e);
  };
  if (field === 'size' && ctx.connId) {
    const conn = (data.connections || []).find((c) => c.id === ctx.connId);
    ((conn && conn.sizes) || []).forEach((s) => {
      const fits = (!brand || norm(s.retailer) === brand) && (!group || sizeGroupFor(s.category) === group);
      [['usual', 'her usual'], ['backup', 'her backup'], ['backup2', 'her second backup']].forEach(([k, label]) => {
        add(s[k], fits ? 9 : 4, [label, s.retailer, s.category].filter(Boolean).join(' · '));
      });
    });
  }
  gearRecords().forEach((r) => {
    if (r.sizeOnly && field !== 'size') return;
    const sameBrand = brand && norm(r.brand) === brand, sameStyle = style && norm(r.style) === style;
    // A style belongs to its brand: another brand's styles are noise once the brand is known.
    if (field === 'style' && brand && r.brand && !sameBrand) return;
    if (field === 'size' && group && r.piece && sizeGroupFor(r.piece) !== group) return;
    add(r[field], (sameBrand ? 1 : 0) + (field !== 'style' && sameStyle ? 2 : 0));
  });
  if (field === 'brand') add(AP, 0);
  if (field === 'piece') SIZE_GROUPS.forEach((g) => add(g.group, -1));
  if (field === 'colour') COLOURS.forEach((c) => add(c.name, -1));
  return [...found.values()].sort((a, b) => b.score - a.score || b.count - a.count || a.value.localeCompare(b.value));
}
// For pill rows: only what is really on file, not the generic piece and colour fallbacks (score -1).
const gearValues = (field, ctx) => gearOptions(field, ctx).filter((o) => o.score >= 0).map((o) => o.value);

const gearAttrs = (field) => `list="${LIST_ID}" data-gear="${escapeHtml(field)}" title="Pick one already on file, or type a new one to add it"`;

function contextOf(input) {
  const row = input.closest('[data-gear-row]');
  const read = (f) => { const el = row && row.querySelector(`[data-gear="${f}"]`); return el && el !== input ? el.value : ''; };
  const set = (row && row.dataset) || {};
  return { brand: read('brand') || set.gearBrand, style: read('style'), piece: read('piece') || set.gearPiece, connId: set.gearConn };
}

let bound = false;
function bindGearInputs() {
  if (bound) return;
  bound = true;
  const list = document.createElement('datalist');
  list.id = LIST_ID;
  document.body.appendChild(list);
  document.addEventListener('focusin', (e) => {
    const input = e.target.closest && e.target.closest('input[data-gear]');
    if (!input) return;
    list.innerHTML = gearOptions(input.dataset.gear, contextOf(input))
      .map((o) => `<option value="${escapeHtml(o.value)}"${o.label ? ` label="${escapeHtml(o.label)}"` : ''}></option>`).join('');
  });
  // An empty box opens its list on the first click, not the second. (A filled one doesn't: picking a pill inside a
  // <label> also clicks the box.)
  document.addEventListener('click', (e) => {
    const input = e.target.closest && e.target.closest('input[data-gear]');
    if (input && !input.value && input.showPicker) { try { input.showPicker(); } catch (err) { /* not allowed here: typing still suggests */ } }
  });
  // Wants are matched to sizes by the retailer's NAME, so "agent provocateur" is saved as the spelling already on
  // file. Capture phase: runs before the panel's own change handler reads the box.
  document.addEventListener('change', (e) => {
    const input = e.target.closest && e.target.closest('input[data-gear]');
    if (!input || !input.value.trim()) return;
    const known = gearOptions(input.dataset.gear, contextOf(input)).find((o) => norm(o.value) === norm(input.value));
    if (known) input.value = known.value;
  }, true);
}

export { gearAttrs, gearValues, gearOptions, bindGearInputs };
