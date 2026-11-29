// v955: scroll and zoom for the month-bar charts (Income by month, Average night rate).
//
// A window is {span, end}: `span` months shown, ending `end` months after the current one
// (0 = this month, 6 = six months ahead). It never reaches past `maxForward` months ahead
// (the booking projection's furthest month) or before `maxBack` months ago.
//
// Ways to move it, all on the chart itself:
//   - the control row above the chart: < and > step by a third of the span, 6m / 12m / 24m /
//     36m set the zoom, Now goes back to the default view;
//   - drag sideways on the chart (mouse or finger); vertical swipes still scroll the page;
//   - a sideways trackpad swipe or shift + wheel pans; a pinch (ctrl + wheel) zooms.
// The window is remembered per chart on this device (localStorage), not synced.

const SPANS = [6, 12, 24, 36];

function createMonthWindow({ key, span = 21, end = 6, maxForward = 12, maxBack = 120 }) {
const storeKey = `month-window:${key}`;
const defaults = { span, end };
let view = { ...defaults };
try { const saved = JSON.parse(localStorage.getItem(storeKey) || 'null'); if (saved && saved.span > 0) view = { span: saved.span, end: saved.end }; } catch (e) { /* private mode */ }
const listeners = [];

const clamp = () => {
view.span = Math.max(3, Math.min(maxBack + maxForward + 1, Math.round(view.span)));
view.end = Math.max(-maxBack + view.span - 1, Math.min(maxForward, Math.round(view.end)));
};
clamp();
const save = () => { try { localStorage.setItem(storeKey, JSON.stringify(view)); } catch (e) { /* private mode */ } };
const changed = () => { clamp(); save(); listeners.forEach((fn) => fn()); };

const api = {
// Month offsets from the current month: first shown, last shown.
offsets() { return { back: view.span - 1 - view.end, forward: view.end }; },
get() { return { ...view }; },
pan(months) { view.end += months; changed(); },
zoom(span) { const mid = view.end - (view.span - 1) / 2; view.span = span; view.end = Math.round(mid + (span - 1) / 2); changed(); },
reset() { view = { ...defaults }; changed(); },
onChange(fn) { listeners.push(fn); },
controlsHtml() {
const s = view.span;
return `<div class="month-window" role="group" aria-label="Months shown">
<button type="button" class="mw-btn" data-mw="back" title="Earlier months" aria-label="Earlier months">&#8249;</button>
${SPANS.map((n) => `<button type="button" class="mw-btn${n === s ? ' on' : ''}" data-mw-span="${n}">${n}m</button>`).join('')}
<button type="button" class="mw-btn" data-mw="fwd" title="Later months" aria-label="Later months"${view.end >= maxForward ? ' disabled' : ''}>&#8250;</button>
<button type="button" class="mw-btn" data-mw="now" title="Back to the default view">Now</button>
</div>`;
},
// Wire the controls container and the canvas. getBarWidth() gives the current px per month.
bind(controlsEl, canvas, getBarWidth) {
const paint = () => { if (controlsEl) controlsEl.innerHTML = api.controlsHtml(); };
paint();
listeners.push(paint);
if (controlsEl) controlsEl.addEventListener('click', (e) => {
const b = e.target.closest('[data-mw],[data-mw-span]');
if (!b) return;
const step = Math.max(1, Math.round(view.span / 3));
if (b.dataset.mwSpan) api.zoom(Number(b.dataset.mwSpan));
else if (b.dataset.mw === 'back') api.pan(-step);
else if (b.dataset.mw === 'fwd') api.pan(step);
else api.reset();
});
if (!canvas) return api;
canvas.style.touchAction = 'pan-y';
let drag = null;
canvas.addEventListener('pointerdown', (e) => { if (e.button === 0) drag = { x: e.clientX, end: view.end, id: e.pointerId, moved: false }; });
canvas.addEventListener('pointermove', (e) => {
if (!drag || e.pointerId !== drag.id) return;
const bw = Math.max(4, getBarWidth() || 20);
const months = Math.round((drag.x - e.clientX) / bw);
if (!drag.moved && Math.abs(drag.x - e.clientX) < 6) return;
if (!drag.moved) { drag.moved = true; try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* fine */ } }
const target = drag.end + months;
if (target !== view.end) { view.end = target; changed(); }
});
const stop = () => { drag = null; };
canvas.addEventListener('pointerup', stop);
canvas.addEventListener('pointercancel', stop);
let acc = 0;
canvas.addEventListener('wheel', (e) => {
if (e.ctrlKey) { // trackpad pinch, or ctrl + wheel
e.preventDefault();
acc += e.deltaY;
if (Math.abs(acc) < 40) return;
// The nearest preset at or above the current span (the default 21 sits between 12 and 24).
let at = SPANS.findIndex((n) => n >= view.span);
if (at < 0) at = SPANS.length - 1;
const exact = SPANS[at] === view.span;
const next = acc > 0 ? SPANS[Math.min(SPANS.length - 1, exact ? at + 1 : at)] : SPANS[Math.max(0, at - 1)];
acc = 0;
if (next && next !== view.span) api.zoom(next);
return;
}
const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
if (!dx) return; // a plain vertical wheel scrolls the page
e.preventDefault();
acc += dx;
const bw = Math.max(4, getBarWidth() || 20);
const months = Math.trunc(acc / bw);
if (months) { acc -= months * bw; api.pan(months); }
}, { passive: false });
return api;
},
};
return api;
}

export { createMonthWindow };
