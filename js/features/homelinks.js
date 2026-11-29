// v954: links to the admin pages on the home network (Home Assistant, the router, the NAS,
// Plex and the *arrs). Kept in data.prefs.homeLinks [{id, label, url, panel}] and edited in
// Settings -> Other data sources -> Home network links. `panel` is the id of the panel whose
// header also shows the link (a small chip next to its title), or '' for Settings only. The
// panel is picked from a fixed list, not typed.
//
// They are plain LAN addresses, so they only open from a device at home (or on the VPN); the
// dashboard itself never fetches them.
import { data, queueSave, DEFAULT_PREFS } from '../state.js';
import { escapeHtml } from '../utils.js';

const PANELS = [
['', 'Settings only'],
['heating-panel', 'Climate'],
['wifi-panel', 'Wi-Fi arrivals'],
['blinds-panel', 'Blinds'],
['media-panel', 'Watch & listen'],
];

const links = () => (Array.isArray(data.prefs.homeLinks) ? data.prefs.homeLinks : []);
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '');

// The chips in each panel's header.
function renderPanelLinks() {
PANELS.forEach(([panelId]) => {
if (!panelId) return;
const head = document.querySelector(`#${panelId} .panel-head`);
if (!head) return;
let box = head.querySelector('.home-links');
const mine = links().filter((l) => l.panel === panelId && safeUrl(l.url));
if (!mine.length) { if (box) box.remove(); return; }
if (!box) {
box = document.createElement('span');
box.className = 'home-links';
const badge = head.querySelector('.count-badge');
head.insertBefore(box, badge ? badge.nextSibling : null);
}
box.innerHTML = mine.map((l) => `<a class="home-link" href="${escapeHtml(safeUrl(l.url))}" target="_blank" rel="noopener" title="Open ${escapeHtml(l.label || l.url)} (home network only)">${escapeHtml(l.label || 'Link')} &#8599;</a>`).join('');
});
}

function settingsHtml() {
const rows = links().map((l, i) => `<div class="home-link-row" data-home-link="${i}">
<input type="text" class="settings-input" data-hl-field="label" value="${escapeHtml(l.label || '')}" placeholder="Name" aria-label="Name">
<input type="url" class="settings-input" data-hl-field="url" value="${escapeHtml(l.url || '')}" placeholder="http://192.168.0.70:8123" aria-label="Address">
<select class="settings-input" data-hl-field="panel" aria-label="Also show on">${PANELS.map(([v, t]) => `<option value="${v}"${(l.panel || '') === v ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select>
${safeUrl(l.url) ? `<a class="sync-btn sm inline" href="${escapeHtml(safeUrl(l.url))}" target="_blank" rel="noopener">Open</a>` : ''}
<button type="button" class="mini-task-btn" data-hl-remove aria-label="Remove ${escapeHtml(l.label || 'link')}">&times;</button>
</div>`).join('');
return `${rows || '<div class="empty">No links yet.</div>'}
<div class="sync-row" style="margin-top:8px;align-items:center;"><button type="button" class="sync-btn sm inline" data-hl-add>Add a link</button><button type="button" class="sync-btn sm inline" data-hl-defaults>Add the usual ones back</button></div>`;
}

function renderSettings() {
const el = document.getElementById('home-links-body');
if (!el) return;
const a = document.activeElement;
if (a && el.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
el.innerHTML = settingsHtml();
}

function renderHomeLinks() { renderPanelLinks(); renderSettings(); }

function save() { queueSave(); renderPanelLinks(); }

function initHomeLinks() {
const el = document.getElementById('home-links-body');
if (el) {
el.addEventListener('change', (e) => {
const row = e.target.closest('[data-home-link]');
const f = e.target.dataset.hlField;
if (!row || !f) return;
const list = links().map((x) => ({ ...x }));
const i = Number(row.dataset.homeLink);
if (!list[i]) return;
list[i][f] = e.target.value.trim();
data.prefs.homeLinks = list;
save();
el.innerHTML = settingsHtml();
});
el.addEventListener('click', (e) => {
if (e.target.closest('[data-hl-add]')) {
data.prefs.homeLinks = [...links(), { id: `hl-${Date.now().toString(36)}`, label: '', url: 'http://', panel: '' }];
save(); el.innerHTML = settingsHtml();
const last = el.querySelectorAll('[data-hl-field="label"]'); if (last.length) last[last.length - 1].focus();
return;
}
if (e.target.closest('[data-hl-defaults]')) {
const have = new Set(links().map((l) => l.id));
data.prefs.homeLinks = [...links(), ...DEFAULT_PREFS.homeLinks.filter((l) => !have.has(l.id)).map((l) => ({ ...l }))];
save(); el.innerHTML = settingsHtml();
return;
}
const rm = e.target.closest('[data-hl-remove]');
if (rm) {
const i = Number(rm.closest('[data-home-link]').dataset.homeLink);
data.prefs.homeLinks = links().filter((_, j) => j !== i);
save(); el.innerHTML = settingsHtml();
}
});
}
renderHomeLinks();
}

export { initHomeLinks, renderHomeLinks };
