// Property -> Climate -> Weekly check: what the last week of sensor readings says about each explanation for the
// moisture (data.climateReport, see js/climatereport.js), and the daily save of the climate log that the check reads.
import { data } from '../state.js';
import { escapeHtml } from '../utils.js';
import { VERDICTS } from '../climatereport.js';
import { autosaveState, startAutosave, allowAutosave, stopAutosave } from './climateexport.js';

const CHIP = { likely: ['amber', 'Likely'], possible: ['', 'Possible'], unlikely: ['green', 'Unlikely'], open: ['', 'Can’t tell yet'], info: ['', 'Note'] };
const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
let open = false, save = { kind: 'none' }, saveErr = '';

const rowHtml = (f) => {
  const [tone, label] = CHIP[f.verdict];
  const arrow = f.moved === 'up' ? ' ↑' : f.moved === 'down' ? ' ↓' : '';
  return `<div style="padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere;"><div style="display:flex;gap:8px;justify-content:space-between;align-items:center;"><strong>${escapeHtml(f.title)}</strong><span class="tag-chip${tone ? ` tag-chip-${tone}` : ''}" style="white-space:nowrap;"${arrow ? ` title="${f.moved === 'up' ? 'More' : 'Less'} likely than last week"` : ''}>${label}${arrow}</span></div>
${f.text ? `<div class="damp-why">${escapeHtml(f.text)}</div>` : ''}${f.next ? `<div class="damp-why"><b>Next:</b> ${escapeHtml(f.next)}</div>` : ''}</div>`;
};

function saveHtml() {
  const err = saveErr ? ` <span class="sync-status">${escapeHtml(saveErr)}</span>` : '';
  const b = (k, l) => `<button type="button" class="sync-btn sm inline" data-clim-save="${k}">${l}</button>`;
  if (save.kind === 'unsupported') return '';
  if (save.kind === 'on') return `<div class="damp-foot">Climate log saved to “${escapeHtml(save.folder)}” every day${save.at ? `, last ${escapeHtml(day(save.at))}` : ''}. ${b('stop', 'Stop')}${err}</div>`;
  if (save.kind === 'paused') return `<div class="damp-foot">Chrome has paused the daily save. ${b('allow', 'Allow')} Pick “Allow on every visit”.${err}</div>`;
  return `<div class="damp-foot">The check also needs guests, notes and heating from here. ${b('start', 'Save them daily')}${err}</div>`;
}

function renderClimateReport() {
  const el = document.getElementById('climate-report');
  if (!el) return;
  const rep = data.climateReport;
  const foot = saveHtml();
  el.hidden = !rep && !foot;
  if (el.hidden) { el.innerHTML = ''; return; }
  const waiting = rep ? rep.questions.filter((q) => !(data.claudeAnswers || {})[q.id]).length : 0;
  const rows = rep ? [...rep.findings].sort((a, b) => (b.moved ? 1 : 0) - (a.moved ? 1 : 0) || VERDICTS.indexOf(a.verdict) - VERDICTS.indexOf(b.verdict)) : [];
  el.innerHTML = `<details class="damp-shower"${open ? ' open' : ''}><summary>Weekly check${rep ? ` · ${escapeHtml(day(rep.at))}${waiting ? ` · ${waiting} question${waiting === 1 ? '' : 's'}` : ''}` : ''}</summary>
${rep ? `<div style="margin:6px 0;"><strong>${escapeHtml(rep.summary)}</strong></div>${waiting ? `<div class="damp-why"><span class="inline-goto-link" data-goto-tab="overview" data-goto-target="#questions-panel">Answer ${waiting} question${waiting === 1 ? '' : 's'}</span></div>` : ''}${rows.map(rowHtml).join('')}` : ''}
${foot}</details>`;
}

async function refreshSave() { save = await autosaveState(); renderClimateReport(); }

function initClimateReport() {
  const el = document.getElementById('climate-report');
  if (!el) return;
  el.addEventListener('toggle', (e) => { if (e.target.tagName === 'DETAILS') open = e.target.open; }, true);
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-clim-save]');
    if (!b) return;
    b.disabled = true; saveErr = '';
    try { await { start: startAutosave, allow: allowAutosave, stop: stopAutosave }[b.dataset.climSave](); } catch (err) { if (err.name !== 'AbortError') saveErr = err.message || String(err); }
    refreshSave();
  });
  window.addEventListener('climate-autosaved', refreshSave);
  refreshSave();
}

export { renderClimateReport, initClimateReport };
