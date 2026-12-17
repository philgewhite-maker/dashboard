// The search box at the top of Settings and the Guide. One box finds sections of both: type "backup", press a result,
// and the section opens with the matching line in view. Reads the page as it stands when the box is used, so a setting
// added later is found with nothing to register here.
// Also names fields that have no label of their own (labelFields), for screen readers and voice control.
import { escapeHtml, scrollAndFlash } from './utils.js';
import { switchTab } from './tabs.js';

const PANELS = [['settings', 'settings-panel', 'Settings'], ['guide', 'guide-panel', 'Guide']];
const MAX_RESULTS = 12;
// Words people type for things the app calls something else.
const ALSO = {
wifi: ['router'], password: ['secret', 'passphrase'], token: ['secret', 'key'], phone: ['mobile', 'device'],
restore: ['backup'], undo: ['recently deleted'], theme: ['dark'], notification: ['alert'], notifications: ['alert'],
email: ['mail', 'gmail'], heating: ['neohub', 'heatmiser', 'climate'], temperature: ['climate', 'heating'],
};

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ'’]/g, '').replace(/wi-fi/g, 'wifi').replace(/[\s\-–—/]+/g, ' ').trim();
// What a cell says in one line: the chosen option, the typed value, or its first line of text.
function cellName(c) {
const sel = c.querySelector('select');
if (sel) return tidy(sel.selectedOptions[0] && sel.selectedOptions[0].textContent);
const inp = c.querySelector('input:not([type=checkbox]):not([type=radio])');
if (inp && inp.value) return tidy(inp.value);
return tidy(c.innerText.trim().split('\n')[0]);
}

const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function headingOf(details) {
const s = details.querySelector(':scope > summary');
if (!s) return '';
const copy = s.cloneNode(true);
copy.querySelectorAll('button,select,input,.count-badge,.panel-settings-link,svg').forEach((n) => n.remove());
return tidy(copy.textContent);
}

// The text of a section without its sub-sections, which are entries of their own.
function ownTextNodes(section) {
const walker = document.createTreeWalker(section, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
acceptNode(n) {
if (n.nodeType === 3) return n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
if (n !== section && (n.tagName === 'DETAILS' || n.tagName === 'SCRIPT' || n.tagName === 'PRE' || n.tagName === 'OPTION')) return NodeFilter.FILTER_REJECT;
if (n.tagName === 'SUMMARY' && n.parentElement === section) return NodeFilter.FILTER_REJECT;
if (n.hidden || n.classList.contains('page-search') || n.classList.contains('settings-pill-row')) return NodeFilter.FILTER_REJECT;
return NodeFilter.FILTER_SKIP;
},
});
const out = [];
while (walker.nextNode()) out.push(walker.currentNode);
return out;
}

function buildIndex() {
const entries = [];
PANELS.forEach(([tab, panelId, label]) => {
const panel = document.getElementById(panelId);
if (!panel) return;
panel.querySelectorAll('details').forEach((el) => {
const title = headingOf(el);
if (!title || el.closest('[hidden]')) return;
const trail = [];
for (let p = el.parentElement && el.parentElement.closest('details'); p; p = p.parentElement && p.parentElement.closest('details')) trail.unshift(headingOf(p));
const text = ownTextNodes(el).map((n) => n.textContent).join(' ');
const hints = [...el.querySelectorAll('input[placeholder],[title]')].filter((n) => n.closest('details') === el).map((n) => `${n.placeholder || ''} ${n.title || ''}`).join(' ');
// "About this" and the like say nothing on their own: show the section they belong to.
const generic = /^(about this|more|details|how it works)$/i.test(title) && trail.length;
entries.push({ tab, el, label, title: generic ? trail.pop() : title, trail, fTitle: fold(title), fTrail: fold(trail.join(' ')), text: tidy(text), fAll: fold(`${title} ${trail.join(' ')} ${text} ${hints}`) });
});
});
return entries;
}

function search(entries, query, homeTab) {
const words = fold(query).split(' ').filter(Boolean);
if (!words.length) return [];
const phrase = words.join(' ');
const hit = (hay, w) => hay.includes(w) || (ALSO[w] || []).some((a) => hay.includes(a));
return entries.map((e) => {
if (!words.every((w) => hit(e.fAll, w))) return null;
let score = 0;
if (e.fTitle.includes(phrase)) score += 60;
if (e.fTitle.startsWith(phrase)) score += 20;
words.forEach((w) => {
if (e.fTitle.includes(w)) score += 30; else if (hit(e.fTitle, w)) score += 12;
if (e.fTrail.includes(w)) score += 5;
if (e.fAll.includes(w)) score += 4;
});
if (words.length > 1 && e.fAll.includes(phrase)) score += 45;
if (e.tab === homeTab) score += 15;
return { ...e, score };
}).filter(Boolean).sort((a, b) => b.score - a.score);
}

// A few words either side of the first match, so results with similar titles can be told apart.
function snippetOf(entry, query) {
const q = tidy(query).toLowerCase(), low = entry.text.toLowerCase();
const at = [q, ...q.split(' ').sort((a, b) => b.length - a.length)].map((w) => low.indexOf(w)).find((i) => i >= 0) ?? -1;
const from = Math.max(0, at < 0 ? 0 : at - 35);
const cut = entry.text.slice(from, from + 110);
return cut ? `${from ? '…' : ''}${cut}${from + 110 < entry.text.length ? '…' : ''}` : '';
}

let nextId = 0;
function openEntry(entry, query) {
switchTab(entry.tab);
for (let d = entry.el; d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
const words = fold(query).split(' ').filter(Boolean);
let target = entry.el.querySelector(':scope > summary');
if (!words.every((w) => entry.fTitle.includes(w))) {
// The line with the most of the words, the whole phrase first; a bold word mid-sentence counts its sentence.
const phrase = words.join(' ');
const rate = (n) => {
const own = fold(n.textContent), around = fold((n.parentElement.closest('p,li,td,label,div') || n.parentElement).textContent);
const inOwn = words.filter((w) => own.includes(w)).length;
return inOwn && (own.includes(phrase) ? 100 : 0) + (around.length < 900 ? words.filter((w) => around.includes(w)).length * 10 : 0) + inOwn;
};
let node = null, best = 0;
ownTextNodes(entry.el).forEach((n) => { const v = rate(n); if (v > best) { best = v; node = n; } });
if (node) target = node.parentElement;
}
if (!target.id) target.id = `page-search-hit-${++nextId}`;
setTimeout(() => scrollAndFlash(`#${CSS.escape(target.id)}`), 80); // once the opened sections have been laid out
}

function addBox([tab, panelId, label]) {
const panel = document.getElementById(panelId);
const pills = panel && panel.querySelector(':scope > .settings-pill-row');
if (!pills || panel.querySelector('.page-search')) return;
const box = document.createElement('div');
box.className = 'page-search';
box.innerHTML = `<input type="search" id="${tab}-search" class="settings-input" autocomplete="off" aria-label="Search ${label}" placeholder="Search Settings and the Guide, e.g. ${tab === 'guide' ? 'push a booking' : 'backup'}">
<div class="page-search-results" role="status"></div>`;
panel.insertBefore(box, pills);
const input = box.querySelector('input');
const list = box.querySelector('.page-search-results');
let index = null, found = [], timer = null;
const draw = () => {
const q = input.value.trim();
if (q.length < 2) { list.innerHTML = ''; found = []; return; }
if (!index) index = buildIndex();
let all = search(index, q, tab);
// No section has every word: show the ones with most of them instead of nothing.
const words = fold(q).split(' ').filter((w) => w.length > 2);
const partial = !all.length && words.length > 1;
if (partial) {
const seen = new Map();
words.forEach((w) => search(index, w, tab).forEach((e) => { const s = seen.get(e.el); if (s) { s.n++; s.score += e.score; } else seen.set(e.el, { ...e, n: 1 }); }));
all = [...seen.values()].sort((a, b) => b.n - a.n || b.score - a.score).slice(0, 6);
}
found = all.slice(0, MAX_RESULTS);
list.innerHTML = found.length
? (partial ? '<div class="settings-note">No section has all of those words. Closest:</div>' : '') + found.map((e, i) => `<button type="button" class="page-search-hit" data-hit="${i}"><span class="page-search-where">${escapeHtml([e.label, ...e.trail].join(' › '))}</span><strong>${escapeHtml(e.title)}</strong><span class="page-search-text">${escapeHtml(snippetOf(e, q))}</span></button>`).join('')
+ (all.length > found.length ? `<div class="settings-note">${all.length - found.length} more. Add a word to narrow it down.</div>` : '')
: '<div class="settings-note">Nothing in Settings or the Guide matches that. Try one word.</div>';
};
input.addEventListener('focus', () => { index = null; });
input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(draw, 120); });
input.addEventListener('keydown', (e) => {
if (e.key === 'Enter') { clearTimeout(timer); draw(); if (found[0]) openEntry(found[0], input.value); }
if (e.key === 'Escape') { input.value = ''; draw(); }
});
list.addEventListener('click', (e) => {
const b = e.target.closest('[data-hit]');
if (b && found[b.dataset.hit]) openEntry(found[b.dataset.hit], input.value);
});
}

// A field with no label gets one from what a sighted reader goes by: its column heading and row, or the words before it.
function labelFields(root) {
root.querySelectorAll('input:not([type=hidden]),select,textarea').forEach((f) => {
if (f.getAttribute('aria-label') || f.getAttribute('aria-labelledby') || f.title || f.placeholder || (f.labels && f.labels.length)) return;
const cell = f.closest('td,th');
let name = '';
if (cell) {
const row = cell.parentElement;
const head = cell.closest('table').querySelector('tr');
const col = head && head !== row && head.cells[cell.cellIndex] ? tidy(head.cells[cell.cellIndex].textContent) : '';
const first = row.cells[0] !== cell ? cellName(row.cells[0]) : '';
name = [first.slice(0, 60), col].filter(Boolean).join(', ');
}
for (let n = f; !name && n && n !== root; n = n.parentElement) {
for (let p = n.previousSibling; p && !name; p = p.previousSibling) {
if (p.nodeType === 1 && p.querySelector('input,select,textarea')) break;
name = tidy(p.textContent).slice(-60);
}
if (n.tagName === 'DETAILS' || n.tagName === 'SECTION') break;
}
if (name) f.setAttribute('aria-label', name.replace(/[:\s]+$/, ''));
});
}

function initPageSearch() {
PANELS.forEach(addBox);
let timer = null;
const label = () => { clearTimeout(timer); timer = setTimeout(() => document.querySelectorAll('section.panel').forEach((s) => { if (s.style.display !== 'none') labelFields(s); }), 800); };
document.addEventListener('tabshown', label);
// Panels redraw their fields, so a redrawn one is named again as it is reached.
document.addEventListener('focusin', (e) => { const row = e.target.matches('input,select,textarea') && e.target.parentElement; if (row) labelFields(row.closest('table,section') || row); });
label();
}

export { initPageSearch, buildIndex, search, labelFields };
