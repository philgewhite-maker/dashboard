// Settings -> Monitoring -> Security updates: the latest weekly check of the PC, web host and NAS.
// Shows data.securityReport only; a scheduled Claude task on the PC makes it (see js/securityreport.js).
import { data } from '../state.js';
import { escapeHtml } from '../utils.js';
import { STATUSES, AREAS, needsAction } from '../securityreport.js';

const CHIP = { urgent: ['red', 'Urgent'], security: ['amber', 'Security fix'], update: ['', 'Newer version'], unknown: ['', 'Not known'], ok: ['green', 'Up to date'] };
const AREA = { web: 'Web host', nas: 'NAS', pc: 'PC' };
const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

function rowHtml(i) {
  const [tone, label] = CHIP[i.status];
  const link = i.url ? ` <a href="${escapeHtml(i.url)}" target="_blank" rel="noopener noreferrer">Details</a>` : '';
  const newer = i.latest && i.latest !== i.installed ? `${i.installed ? ' &rarr; ' : ''}<b>${escapeHtml(i.latest)}</b>` : '';
  const note = (html) => (html ? `<div class="settings-note" style="margin:0;">${html}</div>` : '');
  return `<div id="security-row-${escapeHtml(i.id)}" style="padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere;">
<div style="display:flex;gap:8px;justify-content:space-between;align-items:center;"><strong>${escapeHtml(i.name)}</strong><span class="tag-chip${tone ? ` tag-chip-${tone}` : ''}" style="white-space:nowrap;">${label}</span></div>
${note(`${escapeHtml(i.installed)}${newer}${i.since ? `${i.installed || newer ? ' &middot; ' : ''}since ${escapeHtml(day(i.since))}` : ''}`)}${note(`${escapeHtml(i.why)}${link}`)}${note(i.fix ? `<b>Fix:</b> ${escapeHtml(i.fix)}` : '')}</div>`;
}

function renderSecurityUpdates() {
  const el = document.getElementById('security-updates');
  if (!el) return;
  const rep = data.securityReport;
  if (!rep) { el.innerHTML = '<div class="settings-note" style="margin:0;">No check has arrived yet.</div>'; return; }
  const wasOpen = !!el.querySelector('details[open]');
  const list = (rows) => rows.map(rowHtml).join('');
  const sorted = [...rep.items].sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || a.name.localeCompare(b.name));
  const todo = sorted.filter(needsAction);
  const rest = sorted.filter((i) => !todo.includes(i));
  const count = (s) => rest.filter((i) => i.status === s).length;
  el.innerHTML = `<div style="margin:0 0 10px;"><strong>${escapeHtml(rep.summary)}</strong><div class="settings-note" style="margin:0;">Checked ${escapeHtml(day(rep.at))}</div></div>
${AREAS.map((a) => { const rows = todo.filter((i) => i.area === a); return rows.length ? `<h4 style="margin:12px 0 4px;">${AREA[a]}</h4>${list(rows)}` : ''; }).join('')}
${rest.length ? `<details${wasOpen ? ' open' : ''} style="margin-top:12px;"><summary>Everything else: ${count('ok')} up to date, ${count('update')} with a routine new version, ${count('unknown')} not known</summary>${list(rest)}</details>` : ''}`;
}

export { renderSecurityUpdates };
