// Keeps what you are typing safe from automatic redraws (a sync, another tab, a panel catching up).
// Panels redraw by replacing their markup, which emptied a half-filled "add" box; pressing Add then did
// nothing, with no message (confirmed on a trip's food list, Dec 2026). A redraw landing between mouse down
// and mouse up also swallowed the click itself, as the button under the pointer had been replaced.
//   keepDrafts(fn)  runs a redraw and puts unsaved text, choices, focus and caret back into the same boxes.
//   whenQuiet(fn)   runs fn once no button is being pressed and typing has paused; calls with the same key merge.
//   pointerBusy()   a press is under way, or ended a moment ago.
let pointerDown = false;
let pointerAt = 0;
let keyAt = 0;
let enterAt = 0;
if (typeof document !== 'undefined') {
  const down = () => { pointerDown = true; pointerAt = Date.now(); };
  const up = () => { pointerDown = false; pointerAt = Date.now(); };
  document.addEventListener('pointerdown', down, true);
  ['pointerup', 'pointercancel', 'dragend'].forEach((n) => document.addEventListener(n, up, true));
  window.addEventListener('blur', () => { pointerDown = false; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter') enterAt = Date.now(); }, true);
  document.addEventListener('input', () => { keyAt = Date.now(); }, true);
}
// A press is never believed for more than 5 s: a missed pointerup must not stop redraws for good.
const pointerBusy = () => { const ago = Date.now() - pointerAt; return pointerDown ? ago < 5000 : ago < 250; };
const typing = () => Date.now() - keyAt < 1200;

const recentlyUsed = () => pointerDown || Date.now() - Math.max(pointerAt, keyAt, enterAt) < 3000;

const waiting = new Map();
function whenQuiet(key, fn, maxWait = 8000) {
  if (!waiting.has(key) && !pointerBusy() && !typing()) { fn(); return; }
  const had = waiting.get(key);
  const until = had ? had.until : Date.now() + maxWait;
  if (had) clearTimeout(had.timer);
  const check = () => {
    if (Date.now() < until && (pointerBusy() || typing())) { waiting.get(key).timer = setTimeout(check, 200); return; }
    waiting.delete(key);
    try { fn(); } catch (err) { console.error('Deferred redraw failed:', err); }
  };
  waiting.set(key, { until, timer: setTimeout(check, 200) });
}

const SKIP = new Set(['checkbox', 'file', 'button', 'submit', 'reset', 'hidden', 'image', 'range', 'color']);
const initialOf = (el) => {
  if (el.tagName === 'SELECT') { const o = [...el.options]; const i = o.findIndex((x) => x.defaultSelected); return i >= 0 ? o[i].value : (o[0] ? o[0].value : ''); }
  if (el.type === 'radio') return el.defaultChecked;
  return el.defaultValue;
};
const currentOf = (el) => (el.type === 'radio' ? el.checked : el.value);
// The same box in the old and the new markup: its id, name and data-* attributes.
// getAttributeNames, never el.attributes: that makes an object per attribute, and reading thousands of boxes
// that way in one go crashed the page with "Out of Memory" (16 Dec 2026, v1038).
const keyOf = (el) => {
  const parts = el.getAttributeNames().filter((n) => n === 'id' || n === 'name' || (n.startsWith('data-') && n !== 'data-ca-pending')).map((n) => `${n}=${el.getAttribute(n)}`);
  return `${el.tagName}|${el.type}|${parts.sort().join('|')}|${el.type === 'radio' ? el.value : ''}`;
};
// Map(key -> the boxes with it, in page order). One pass: comparing every draft with every box grew with the square.
function byKey(list) {
  const map = new Map();
  list.forEach((el) => { const k = keyOf(el); const same = map.get(k); if (same) same.push(el); else map.set(k, [el]); });
  return map;
}
const fields = () => [...document.querySelectorAll('input,textarea,select')].filter((el) => !SKIP.has(el.type));

let inside = false;
function keepDrafts(fn) {
  if (inside) return fn();
  const active = document.activeElement;
  const before = fields();
  const drafts = before.filter((el) => el === active || (el.type === 'radio' ? el.checked && !el.defaultChecked : currentOf(el) !== initialOf(el)));
  if (!drafts.length) return fn();
  const keyed = byKey(before);
  const saved = drafts.map((el) => {
    const s = { el, key: keyOf(el), value: currentOf(el), initial: initialOf(el), focused: el === active, start: null, end: null };
    if (s.focused) { try { s.start = el.selectionStart; s.end = el.selectionEnd; } catch (err) { /* not a text box */ } }
    s.index = keyed.get(s.key).indexOf(el);
    return s;
  });
  inside = true;
  try { return fn(); } finally {
    inside = false;
    let now = null;
    saved.forEach((s) => {
      if (s.el.isConnected) return; // not redrawn
      now = now || byKey(fields());
      const el = (now.get(s.key) || [])[s.index];
      if (!el) return;
      // Only a box that came back as it was first drawn: a value saved meanwhile is the newer one.
      if (s.value !== s.initial && initialOf(el) === s.initial && currentOf(el) === s.initial) {
        if (el.type === 'radio') el.checked = true; else el.value = s.value;
      }
      if (s.focused && el.offsetParent !== null) {
        el.focus({ preventScroll: true });
        if (s.start !== null) { try { el.setSelectionRange(s.start, s.end); } catch (err) { /* not a text box */ } }
      }
    });
  }
}

export { keepDrafts, whenQuiet, pointerBusy, recentlyUsed };
