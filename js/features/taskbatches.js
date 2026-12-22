// Task batches: find good runs of things to do from where you are.
//
// Three light attributes on a task, all optional and all set by dropdown
// (or one AI pass for the untagged ones):
//   estMins  2 | 5 | 15 | 30 | 60 | 120   roughly how long it takes
//   kind     deploy | build | research | admin | call | errand | diy
//   noise    'quiet' (needs quiet: a call, focused work) | 'noisy' (drilling,
//            hoovering) | '' either. With guests in, neither fits.
// Plus the task's existing contexts.
//
// A "situation" (Out on my phone, At home with guests in, At my desk...) is a
// set of contexts it can do, the kinds that make sense there and the noise it
// rules out. Where you are now and where you go next are remembered on this
// device only (localStorage), since they differ per device. The situation
// definitions themselves sync (data.prefs.taskSituations) and can be edited.
//
// Deploy steps show what has to happen first: an earlier open step under the
// same parent, or open build steps in the same agent project.
//
// Also here: "Things to build" capture. A list of lines -- pasted, or the
// body of an email with the subject marker "zxc B" -- becomes one task per
// line under the dashboard project's Build group, kind 'build', context
// 'With Claude'. Indented lines become subtasks of the line above.
import { data, queueSave, SHOPPING_CONTEXTS } from '../state.js';
import { escapeHtml, todayStr, daysUntil } from '../utils.js';
import { captureTask, revealTask, toggleTaskDone, dateBadgeHtml, isDormant, renderTasks, displayTaskTitle } from './tasks.js';
import { tripChipHtml, bindTripChips } from './travel.js';

const TASK_MINUTES = [
  { value: 2, label: '2 min' }, { value: 5, label: '5 min' }, { value: 15, label: '15 min' },
  { value: 30, label: '30 min' }, { value: 60, label: '1 hour' }, { value: 120, label: '2 hours+' },
];
const TASK_KINDS = [
  { value: 'deploy', label: 'Deploy / upload step', icon: '🚀' },
  { value: 'build', label: 'Build (with Claude)', icon: '🛠️' },
  { value: 'research', label: 'Research / reading', icon: '🔎' },
  { value: 'admin', label: 'Admin / paperwork', icon: '🗂️' },
  { value: 'call', label: 'Call / message', icon: '📞' },
  { value: 'errand', label: 'Errand (out and about)', icon: '🛒' },
  { value: 'diy', label: 'Hands-on / DIY', icon: '🔧' },
];
const TASK_NOISE = [
  { value: 'quiet', label: 'Needs quiet' },
  { value: 'noisy', label: 'Makes noise' },
];
const KIND_BY = Object.fromEntries(TASK_KINDS.map((k) => [k.value, k]));

const DEFAULT_SITUATIONS = [
  { id: 'phone', label: 'Out, on my phone', icon: '📱', contexts: ['Outdoor errands', 'Errands', 'Phone', 'Calls', 'Supermarket', 'Pharmacy'], kinds: ['call', 'admin', 'research', 'errand'], excludeNoise: ['noisy'] },
  { id: 'commute', label: 'Commuting', icon: '🚆', contexts: ['Phone'], kinds: ['admin', 'research'], excludeNoise: ['quiet', 'noisy'] },
  { id: 'home-quiet', label: 'At home, quiet', icon: '🏠', contexts: ['Home', 'DIY', 'Home PC', 'With Claude', 'Phone', 'Calls'], kinds: ['deploy', 'build', 'research', 'admin', 'call', 'diy'], excludeNoise: [] },
  { id: 'home-guests', label: 'At home, guests in', icon: '👥', contexts: ['Home', 'Home PC', 'With Claude', 'Phone'], kinds: ['deploy', 'build', 'research', 'admin'], excludeNoise: ['quiet', 'noisy'] },
  { id: 'desk', label: 'At my desk', icon: '💻', contexts: ['Home PC', 'Office', 'With Claude', 'Phone', 'Calls'], kinds: ['deploy', 'build', 'research', 'admin', 'call'], excludeNoise: [] },
  { id: 'office', label: 'At the office', icon: '🏢', contexts: ['Office', 'Phone'], kinds: ['research', 'admin', 'call'], excludeNoise: [] },
];
const TIME_CHIPS = [{ value: 0, label: 'Any length' }, { value: 5, label: '≤ 5 min' }, { value: 15, label: '≤ 15 min' }, { value: 30, label: '≤ 30 min' }, { value: 60, label: '≤ 1 hour' }];
const BATCHES = [
  { id: 'quick', label: 'Quick ones (5 minutes or less)', test: (t) => Number(t.estMins) > 0 && Number(t.estMins) <= 5 },
  { id: 'deploy', label: 'Deploy steps', test: (t, k) => k === 'deploy' },
  { id: 'build', label: 'Build with Claude', test: (t, k) => k === 'build' },
  { id: 'research', label: 'Research', test: (t, k) => k === 'research' },
  { id: 'call', label: 'Calls and messages', test: (t, k) => k === 'call' },
  { id: 'errand', label: 'Errands', test: (t, k) => k === 'errand' },
  { id: 'rest', label: 'Everything else', test: () => true },
];
const ROWS_PER_BATCH = 6;
const LS_NOW = 'taskSituationNow';
const LS_NEXT = 'taskSituationNext';
const LS_TIME = 'taskSituationTime';
const BUILD_PROJECT_KEY = 'dashboard';
const BUILD_GROUP_KEY = 'build';
const BUILD_CONTEXT = 'With Claude';
const BUILD_SEED_RULE = { id: 'seed-subject-build', inputMethod: 'emailSubject', trigger: 'B', outcome: 'buildList' };

const expanded = new Set();
let aiBusy = false;

const ls = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } };

// Read-only: your edited list if you have one, else the defaults -- nothing
// is written to synced data just by showing the panel (so later changes to
// the defaults still reach you until you edit them).
const copyDefaults = () => DEFAULT_SITUATIONS.map((s) => ({ ...s, contexts: [...(s.contexts || [])], kinds: [...(s.kinds || [])], excludeNoise: [...(s.excludeNoise || [])] }));
let defaultsView = null;
function situations() {
  const own = data.prefs && data.prefs.taskSituations;
  if (Array.isArray(own) && own.length) return own;
  return defaultsView || (defaultsView = copyDefaults());
}
// For an edit: makes the list your own first.
function editableSituations() {
  if (!data.prefs) data.prefs = {};
  if (!Array.isArray(data.prefs.taskSituations) || !data.prefs.taskSituations.length) data.prefs.taskSituations = copyDefaults();
  return data.prefs.taskSituations;
}
const situationById = (id) => situations().find((s) => s.id === id) || situations()[0];
const lc = (s) => String(s || '').toLowerCase();

// The task's kind: set by hand, or read from where an agent batch filed it
// (a 'test-deploy' group means deploy steps, a 'build' group build work),
// walking up to the nearest ancestor that says.
function kindOf(t, byId) {
  if (t.kind) return t.kind;
  let cur = t; let guard = 0;
  while (cur && guard++ < 20) {
    if (cur.agentGroupKey === 'test-deploy' || cur.agentGroupKey === 'deploy') return 'deploy';
    if (cur.agentGroupKey === 'build') return 'build';
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  if ((t.contexts || []).some((c) => lc(c) === 'with claude')) return 'build';
  return '';
}

// Leaves you can act on: in Inbox or Next actions, not tickled away, not a
// repeating task whose next date is more than a week off, and with no open
// subtasks of its own (then the subtasks are the actions).
function actionableTasks() {
  const openKids = new Set();
  data.tasks.forEach((t) => { if (t.parentId && t.bucket !== 'done') openKids.add(t.parentId); });
  return data.tasks.filter((t) => (t.bucket === 'next' || t.bucket === 'inbox')
    && !isDormant(t) && !openKids.has(t.id)
    && !(t.repeat && t.due && daysUntil(t.due) > 7)
    // Trip tasks have their own batches: before-trip ones near the trip,
    // during-trip ones while it is on (see the trip section below).
    && !t.tripPhase);
}

function fitsSituation(t, kind, sit) {
  const ctx = (t.contexts || []).map(lc);
  const sitCtx = (sit.contexts || []).map(lc);
  if (t.noise && (sit.excludeNoise || []).includes(t.noise)) return false;
  if (ctx.length) {
    if (!ctx.some((c) => sitCtx.includes(c))) return false;
    // A context fits; a kind that can't be done here still rules it out
    // (a deploy step tagged Phone is still not something to do on a bus).
    return !kind || (sit.kinds || []).includes(kind) || ctx.some((c) => SHOPPING_CONTEXTS.map(lc).includes(c));
  }
  // No context: only when its kind says it belongs here.
  return !!kind && (sit.kinds || []).includes(kind);
}

// What has to happen before a deploy step: earlier open steps under the same
// parent, and open build steps in the same project.
function prereqsOf(t, byId) {
  // Said outright (the agent inbox's "First:" line, or a reviewed plan): that alone decides.
  if (Array.isArray(t.blockedBy)) return t.blockedBy.map((id) => byId.get(id)).filter((s) => s && s.bucket !== 'done');
  const out = [];
  // A long-lived agent group holds unrelated jobs, so only steps that arrived in the same batch are in order.
  const parentTask = t.parentId ? byId.get(t.parentId) : null;
  const batch = (x) => (x.source && x.source.kind === 'claude' ? x.source.label : '');
  const related = (s) => !(parentTask && parentTask.agentGroupKey) || (!!batch(t) && batch(s) === batch(t));
  if (t.parentId) {
    data.tasks.forEach((s) => {
      if (s.id !== t.id && s.parentId === t.parentId && s.bucket !== 'done' && (s.createdAt || '') < (t.createdAt || '') && related(s)) out.push(s);
    });
    const parent = byId.get(t.parentId);
    if (parent && parent.parentId) {
      const buildGroup = data.tasks.find((g) => g.parentId === parent.parentId && g.agentGroupKey === BUILD_GROUP_KEY && g.id !== parent.id && g.bucket !== 'done');
      if (buildGroup) data.tasks.forEach((s) => { if (s.parentId === buildGroup.id && s.bucket !== 'done' && related(s)) out.push(s); });
    }
  }
  return out;
}

function score(t, blocked) {
  let s = 0;
  if (t.due) { const d = daysUntil(t.due); s -= d < 0 ? 1000 : d <= 2 ? 500 : d <= 7 ? 200 : 0; }
  if (t.urgent) s -= 300;
  if (t.important) s -= 150;
  if (blocked) s += 800;
  s += Number(t.estMins) || 20;
  return s;
}

function tasksFor(sitId, maxMins) {
  if (sitId === NEXT_VISIT) return [];
  const sit = situationById(sitId);
  const byId = new Map(data.tasks.map((t) => [t.id, t]));
  const rows = [];
  actionableTasks().forEach((t) => {
    const kind = kindOf(t, byId);
    if (!fitsSituation(t, kind, sit)) return;
    if (maxMins && !(Number(t.estMins) > 0 && Number(t.estMins) <= maxMins)) return;
    const prereqs = kind === 'deploy' || Array.isArray(t.blockedBy) ? prereqsOf(t, byId) : [];
    rows.push({ t, kind, prereqs, score: score(t, prereqs.length > 0) });
  });
  rows.sort((a, b) => a.score - b.score);
  return rows;
}

function batched(rows) {
  const used = new Set();
  return BATCHES.map((b) => {
    const items = rows.filter((r) => !used.has(r.t.id) && b.test(r.t, r.kind));
    items.forEach((r) => used.add(r.t.id));
    return { ...b, items };
  }).filter((b) => b.items.length);
}

// ---------- rendering ----------
function attrSelectsHtml(t, inferredKind) {
  const est = `<select class="mini tb-attr" data-tb-attr="${t.id}:estMins" title="How long it takes"><option value="">⏱</option>${TASK_MINUTES.map((m) => `<option value="${m.value}"${String(t.estMins ?? '') === String(m.value) ? ' selected' : ''}>${m.label}</option>`).join('')}</select>`;
  const kind = `<select class="mini tb-attr" data-tb-attr="${t.id}:kind" title="Kind of work"><option value="">kind</option>${TASK_KINDS.map((k) => `<option value="${k.value}"${t.kind === k.value ? ' selected' : ''}>${k.icon} ${k.label}</option>`).join('')}</select>`;
  return `${t.estMins ? '' : est}${t.kind || inferredKind ? '' : kind}`;
}

function rowHtml(r) {
  const t = r.t;
  const k = KIND_BY[r.kind];
  const mins = Number(t.estMins) ? `<span class="tb-chip">${TASK_MINUTES.find((m) => m.value === Number(t.estMins))?.label || `${t.estMins} min`}</span>` : '';
  const noise = t.noise ? `<span class="tb-chip" title="${t.noise === 'quiet' ? 'Needs quiet' : 'Makes noise'}">${t.noise === 'quiet' ? '🤫' : '🔊'}</span>` : '';
  const pre = r.prereqs.length
    ? `<div class="tb-prereq">First: ${r.prereqs.slice(0, 3).map((p) => `<span class="inline-goto-link" data-tb-open="${p.id}">${escapeHtml(displayTaskTitle(p))}</span>`).join(', ')}${r.prereqs.length > 3 ? ` and ${r.prereqs.length - 3} more` : ''}</div>`
    : '';
  return `<li class="tb-row${r.prereqs.length ? ' blocked' : ''}">
<input type="checkbox" class="tb-done" data-tb-done="${t.id}" title="Done">
<span class="tb-main"><span class="tb-title inline-goto-link" data-tb-open="${t.id}" title="Open the task">${k ? `${k.icon} ` : ''}${escapeHtml(displayTaskTitle(t))}</span> ${dateBadgeHtml(t)} ${mins}${noise} ${attrSelectsHtml(t, r.kind)}${pre}</span>
</li>`;
}

function situationChipsHtml(attr, current) {
  return situations().map((s) => `<button type="button" class="pick-chip tb-sit${s.id === current ? ' active' : ''}" data-${attr}="${escapeHtml(s.id)}">${s.icon || ''} ${escapeHtml(s.label)}</button>`).join('');
}

function batchesHtml(rows, scope, limit = ROWS_PER_BATCH) {
  if (!rows.length) return '<div class="settings-note">Nothing tagged for here yet. Give tasks a context, a kind or a time in their details (or use “Suggest with AI” below) and they will show up.</div>';
  return batched(rows).map((b) => {
    const key = `${scope}:${b.id}`;
    const open = expanded.has(key);
    const shown = open ? b.items : b.items.slice(0, limit);
    const mins = b.items.reduce((n, r) => n + (Number(r.t.estMins) || 0), 0);
    return `<div class="tb-batch">
<div class="tb-batch-head"><span class="tb-batch-title">${escapeHtml(b.label)}</span> <span class="tb-count">${b.items.length}</span>${mins ? ` <span class="tb-sub">about ${mins >= 60 ? `${Math.round(mins / 6) / 10} h` : `${mins} min`} tagged</span>` : ''}</div>
<ul class="tb-list">${shown.map(rowHtml).join('')}</ul>
${b.items.length > limit ? `<button type="button" class="tb-more" data-tb-more="${key}">${open ? 'Show fewer' : `Show all ${b.items.length}`}</button>` : ''}
</div>`;
  }).join('');
}

function untagged() {
  const byId = new Map(data.tasks.map((t) => [t.id, t]));
  return actionableTasks().filter((t) => !t.attrsSuggestedAt && (!t.estMins || !kindOf(t, byId)));
}

function renderTaskBatches() {
  const nowEl = document.getElementById('task-now-body');
  const nextEl = document.getElementById('task-next-body');
  if (!nowEl && !nextEl) return;
  ensureBuildRule();
  const now = ls(LS_NOW, 'home-quiet');
  const next = ls(LS_NEXT, 'home-quiet');
  const maxMins = Number(ls(LS_TIME, '0')) || 0;
  if (nowEl) {
    const rows = tasksFor(now, maxMins);
    const badge = document.getElementById('task-now-count');
    if (badge) badge.textContent = `${rows.length} doable`;
    const un = untagged().length;
    nowEl.innerHTML = `<div class="tb-chips">${situationChipsHtml('tb-now', now)}</div>
<div class="tb-chips tb-time">${TIME_CHIPS.map((c) => `<button type="button" class="pick-chip${c.value === maxMins ? ' active' : ''}" data-tb-time="${c.value}">${c.label}</button>`).join('')}</div>
${beforeTripBatchesHtml()}
${batchesHtml(rows, 'now')}
<div class="tb-foot">${un ? `<span class="settings-note" style="margin:0;">${un} task${un === 1 ? '' : 's'} with no time or kind yet.</span> <button type="button" class="sync-btn sm inline" id="tb-ai-btn"${aiBusy ? ' disabled' : ''}>${aiBusy ? 'Asking Claude…' : 'Suggest with AI'}</button>` : ''}<span class="sync-status" id="tb-ai-status"></span></div>
${buildImporterHtml()}
${situationEditorHtml()}`;
  }
  if (nextEl) {
    const badge = document.getElementById('task-next-count');
    const visitChip = `<button type="button" class="pick-chip tb-sit${next === NEXT_VISIT ? ' active' : ''}" data-tb-next="${NEXT_VISIT}">🧳 On the next visit</button>`;
    if (next === NEXT_VISIT) {
      const trip = nextTripWithPeople();
      const items = trip ? duringTasksFor(trip) : [];
      if (badge) badge.textContent = `${items.length} for the visit`;
      nextEl.innerHTML = `<div class="tb-chips">${situationChipsHtml('tb-next', next)}${visitChip}</div>
${trip ? `<div class="settings-note" style="margin:4px 0 8px;">Things to do with ${escapeHtml(peopleNames(trip))} on ${tripChipHtml(trip)}.</div>${duringListHtml(trip, items)}` : '<div class="settings-note">No upcoming trip with anyone on it.</div>'}`;
    } else {
      const rows = tasksFor(next, 0);
      if (badge) badge.textContent = `${rows.length} waiting`;
      nextEl.innerHTML = `<div class="tb-chips">${situationChipsHtml('tb-next', next)}${visitChip}</div>
<div class="settings-note" style="margin:4px 0 8px;">What is lined up for when you get there, so you can batch it on arrival.</div>
${batchesHtml(rows, 'next', 4)}`;
    }
  }
  renderTripNow();
}

function buildImporterHtml() {
  return `<details class="tb-fold" id="tb-build-import"><summary>Paste a list of things to build</summary>
<div class="settings-note">One task per line, e.g. typed up from a notebook. Bullets and numbers are stripped; indented lines become subtasks of the line above. They go into the Dashboard project's Build group with the ${escapeHtml(BUILD_CONTEXT)} context. You can also email them in: put <code>zxc B</code> in the subject and the list in the body, then press Refresh mail (needs a mail search for <code>zxc</code>, see <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#mail-searches-block">Mail searches</span>).</div>
<textarea id="tb-build-text" rows="5" class="settings-input" style="width:100%;" placeholder="- Flag same-day cleans&#10;- Add arrival times to stays&#10;    - only show when set"></textarea>
<div class="sync-row" style="margin-top:6px;align-items:center;"><button type="button" class="sync-btn sm inline" id="tb-build-add">Add as build tasks</button><span class="sync-status" id="tb-build-status"></span></div>
</details>`;
}

function situationEditorHtml() {
  const contexts = [...new Set([...(data.taskContexts || []), ...situations().flatMap((s) => s.contexts || [])])];
  const rows = situations().map((s) => `<tr><th scope="row">${s.icon || ''} ${escapeHtml(s.label)}</th>
<td>${contexts.map((c) => `<label class="tb-check"><input type="checkbox" data-tb-sit-ctx="${escapeHtml(s.id)}" value="${escapeHtml(c)}"${(s.contexts || []).includes(c) ? ' checked' : ''}>${escapeHtml(c)}</label>`).join('')}</td>
<td>${TASK_KINDS.map((k) => `<label class="tb-check" title="${escapeHtml(k.label)}"><input type="checkbox" data-tb-sit-kind="${escapeHtml(s.id)}" value="${k.value}"${(s.kinds || []).includes(k.value) ? ' checked' : ''}>${k.icon}</label>`).join('')}</td>
<td>${TASK_NOISE.map((n) => `<label class="tb-check"><input type="checkbox" data-tb-sit-noise="${escapeHtml(s.id)}" value="${n.value}"${(s.excludeNoise || []).includes(n.value) ? ' checked' : ''}>no ${n.label.toLowerCase()}</label>`).join('')}</td></tr>`).join('');
  return `<details class="tb-fold"><summary>What each place allows</summary>
<div class="settings-note">Tick the contexts each place can do, the kinds of work that make sense there, and what it rules out. A task with no context shows wherever its kind is ticked.</div>
<div style="overflow-x:auto;"><table class="rs-table tb-sit-table"><thead><tr><th>Place</th><th>Contexts</th><th>Kinds</th><th>Rules out</th></tr></thead><tbody>${rows}</tbody></table></div>
<button type="button" class="sync-btn sm inline" id="tb-sit-reset" style="margin-top:6px;">Reset to the defaults</button>
</details>`;
}

function bindTaskBatches() {
  bindTripChips();
  ['task-now-body', 'task-next-body', 'trip-now-body'].forEach((id) => {
    const root = document.getElementById(id);
    if (!root || root.dataset.bound) return;
    root.dataset.bound = '1';
    root.addEventListener('click', (e) => {
      const el = e.target.closest('[data-tb-now],[data-tb-next],[data-tb-time],[data-tb-open],[data-tb-more],#tb-ai-btn,#tb-build-add,#tb-sit-reset');
      if (!el) return;
      if (el.dataset.tbNow) { lsSet(LS_NOW, el.dataset.tbNow); return renderTaskBatches(); }
      if (el.dataset.tbNext) { lsSet(LS_NEXT, el.dataset.tbNext); return renderTaskBatches(); }
      if (el.dataset.tbTime != null) { lsSet(LS_TIME, el.dataset.tbTime); return renderTaskBatches(); }
      if (el.dataset.tbOpen) return revealTask(el.dataset.tbOpen);
      if (el.dataset.tbMore) { if (expanded.has(el.dataset.tbMore)) expanded.delete(el.dataset.tbMore); else expanded.add(el.dataset.tbMore); return renderTaskBatches(); }
      if (el.id === 'tb-ai-btn') return suggestAttributes();
      if (el.id === 'tb-sit-reset') { if (data.prefs) data.prefs.taskSituations = []; defaultsView = null; queueSave(); return renderTaskBatches(); }
      if (el.id === 'tb-build-add') {
        const ta = document.getElementById('tb-build-text');
        const status = document.getElementById('tb-build-status');
        const res = importBuildList(ta ? ta.value : '', { source: { kind: 'paste', label: 'Pasted build list', url: '' } });
        if (!res.added) { if (status) status.textContent = res.skipped ? `All ${res.skipped} were already there.` : 'Nothing to add: type one task per line.'; return; }
        if (ta) ta.value = '';
        renderTaskBatches();
        const s2 = document.getElementById('tb-build-status');
        if (s2) s2.innerHTML = `Added ${res.added} to <span class="inline-goto-link" data-tb-open="${res.group.id}">${escapeHtml(res.group.title)}</span>${res.skipped ? `; ${res.skipped} already there` : ''}.`;
      }
    });
    root.addEventListener('change', (e) => {
      const el = e.target;
      if (el.dataset.tbDone) {
        toggleTaskDone(el.dataset.tbDone, true);
        queueSave(); renderTasks(); renderTaskBatches();
        return;
      }
      if (el.dataset.tbAttr) {
        const [tid, field] = el.dataset.tbAttr.split(':');
        const t = data.tasks.find((x) => x.id === tid);
        if (!t) return;
        t[field] = field === 'estMins' ? (el.value === '' ? null : Number(el.value)) : el.value;
        queueSave(); renderTaskBatches();
        return;
      }
      const toggleIn = (sitId, key, value, on) => {
        const s = editableSituations().find((x) => x.id === sitId);
        if (!s) return;
        const list = new Set(s[key] || []);
        if (on) list.add(value); else list.delete(value);
        s[key] = [...list];
        queueSave(); renderTaskBatches();
      };
      if (el.dataset.tbSitCtx) return toggleIn(el.dataset.tbSitCtx, 'contexts', el.value, el.checked);
      if (el.dataset.tbSitKind) return toggleIn(el.dataset.tbSitKind, 'kinds', el.value, el.checked);
      if (el.dataset.tbSitNoise) return toggleIn(el.dataset.tbSitNoise, 'excludeNoise', el.value, el.checked);
    });
  });
}

// ---------- AI: suggest time/kind/noise for untagged tasks ----------
async function suggestAttributes() {
  // Looked up when written: the busy re-render below replaces the element.
  const say = (html) => { const el = document.getElementById('tb-ai-status'); if (el) el.innerHTML = html; };
  const list = untagged().slice(0, 60);
  if (!list.length) return;
  aiBusy = true; renderTaskBatches();
  try {
    const { callTextJson, useModel, MissingKeyError } = await import('../ai.js');
    const items = list.map((t) => ({ id: t.id, title: t.title, notes: String(t.notes || '').slice(0, 160), contexts: t.contexts || [] }));
    const prompt = `For each task below, estimate how long it takes and what kind of work it is, so the user can batch similar tasks.
Return ONLY a JSON array: [{"id": "...", "estMins": 2|5|15|30|60|120, "kind": "deploy"|"build"|"research"|"admin"|"call"|"errand"|"diy", "noise": "quiet"|"noisy"|""}].
- deploy: uploading/installing/running something on a server, NAS or device; build: software work done with an AI coding assistant; research: reading, comparing, looking things up; admin: forms, emails, accounts, bookings; call: phone or video calls, messages; errand: needs going somewhere; diy: hands-on physical work at home.
- noise: "quiet" if it needs a quiet room (calls, deep focus); "noisy" if it makes noise others would hear (drilling, hoovering); "" otherwise.
Tasks:
${JSON.stringify(items)}`;
    let res;
    try { res = await callTextJson(prompt, 4000, useModel('claude-haiku-5-5'), 'Task batching', 'low'); }
    catch (err) {
      if (err instanceof MissingKeyError) { aiBusy = false; renderTaskBatches(); say('Needs your Anthropic key: add it in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#settings-group-ai">Settings → AI features</span>.'); return; }
      throw err;
    }
    const arr = Array.isArray(res && res.data) ? res.data : [];
    const now = new Date().toISOString();
    let n = 0;
    arr.forEach((s) => {
      const t = data.tasks.find((x) => x.id === s.id);
      if (!t) return;
      if (!t.estMins && TASK_MINUTES.some((m) => m.value === Number(s.estMins))) t.estMins = Number(s.estMins);
      if (!t.kind && KIND_BY[s.kind]) t.kind = s.kind;
      if (!t.noise && (s.noise === 'quiet' || s.noise === 'noisy')) t.noise = s.noise;
      t.attrsSuggestedAt = now;
      n++;
    });
    list.forEach((t) => { if (!t.attrsSuggestedAt) t.attrsSuggestedAt = now; });
    queueSave();
    aiBusy = false;
    renderTaskBatches();
    say(`Tagged ${n} of ${list.length}. Change any in the row or the task's details.`);
  } catch (err) {
    console.error('[taskbatches] suggest failed', err);
    aiBusy = false;
    renderTaskBatches();
    say(`Couldn't suggest: ${escapeHtml(String(err.message || err))}`);
  } finally {
    aiBusy = false;
  }
}

// ---------- Things to build: a list of lines into the Build group ----------
function withClaudeContext() {
  if (!Array.isArray(data.taskContexts)) data.taskContexts = [];
  let known = data.taskContexts.find((c) => lc(c) === lc(BUILD_CONTEXT));
  if (!known) { data.taskContexts.push(BUILD_CONTEXT); known = BUILD_CONTEXT; }
  return known;
}

function buildGroup() {
  let project = data.tasks.find((t) => t.agentProjectKey === BUILD_PROJECT_KEY && t.bucket !== 'done')
    || data.tasks.find((t) => !t.parentId && t.bucket === 'project' && lc(t.title).trim() === 'dashboard');
  if (!project) project = captureTask({ title: 'Dashboard', bucket: 'project', agentProjectKey: BUILD_PROJECT_KEY, source: { kind: 'claude', label: 'Dashboard', url: '' } });
  else if (!project.agentProjectKey) project.agentProjectKey = BUILD_PROJECT_KEY;
  let group = data.tasks.find((t) => t.parentId === project.id && t.agentGroupKey === BUILD_GROUP_KEY && t.bucket !== 'done');
  if (!group) group = captureTask({ title: 'Build', parentId: project.id, bucket: 'next', agentGroupKey: BUILD_GROUP_KEY, contexts: [withClaudeContext()] });
  return group;
}

// Lines of an email body or a pasted list -> [{title, depth}]. Stops at a
// signature or the quoted original of a reply.
function parseLines(text) {
  const out = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    if (/^\s*(--\s*$|sent from my|on .+ wrote:|-----original message)/i.test(raw)) break;
    if (/^\s*>/.test(raw)) continue;
    const depth = /^(\t| {2,})/.test(raw) ? 1 : 0;
    const title = raw.replace(/^\s*(?:[-*•–·]|\d+[.)]|\[\s?\])\s*/, '').trim();
    if (title.length < 3 || /^zxc\s+[a-z]\b/i.test(title)) continue;
    out.push({ title: title.slice(0, 300), depth });
  }
  return out;
}

function importBuildList(text, { source = null } = {}) {
  const lines = parseLines(text);
  if (!lines.length) return { added: 0, skipped: 0, group: null, tasks: [] };
  const group = buildGroup();
  const ctx = withClaudeContext();
  const existing = new Set(data.tasks.filter((t) => t.parentId === group.id).map((t) => lc(t.title).trim()));
  let added = 0; let skipped = 0; let lastTop = null;
  const tasks = [];
  lines.forEach(({ title, depth }) => {
    const parentId = depth && lastTop ? lastTop.id : group.id;
    if (parentId === group.id && existing.has(lc(title))) { skipped++; lastTop = data.tasks.find((t) => t.parentId === group.id && lc(t.title).trim() === lc(title)) || null; return; }
    const task = captureTask({ title, parentId, bucket: 'next', contexts: [ctx], source });
    task.kind = 'build';
    tasks.push(task);
    added++;
    if (!depth) { lastTop = task; existing.add(lc(title)); }
  });
  queueSave();
  return { added, skipped, group, tasks };
}

// The "zxc B" subject marker for emailed build lists. Settings shows and can
// change it like the other markers; added once here so it reaches devices
// with synced prefs (the same id the state.js seed list would use).
function ensureBuildRule() {
  const rules = data.prefs && data.prefs.captureRules;
  if (!Array.isArray(rules) || rules.some((r) => r.id === BUILD_SEED_RULE.id)) return;
  if (rules.some((r) => r.inputMethod === 'emailSubject' && r.trigger === 'B')) return;
  rules.push({ ...BUILD_SEED_RULE });
  queueSave();
}

function initTaskBatches() {
  bindTaskBatches();
  renderTaskBatches();
}

// ---------- Trips: before / during tasks ----------
// A trip task is a subtask of the trip's own project task (trips[].taskId),
// the link that already exists, so it shows under the trip in Tasks too; a
// trip with no project task links by t.tripId instead. tripPhase says when:
// 'before' (buy a present, book an activity) or 'during' (a food request, a
// thing to do together). A 'during' task with no trip but a tripPersonKey is
// a standing idea for the next visit with that person.
const NEXT_VISIT = '__next-visit';
const BEFORE_DAYS = 28;
const TRIP_CATEGORIES = [
  { value: 'food', label: 'Food request', icon: '🍝', phase: 'during' },
  { value: 'present', label: 'Present', icon: '🎁', phase: 'before' },
  { value: 'activity', label: 'Activity', icon: '🎡', phase: 'during' },
  { value: 'packing', label: 'Packing', icon: '🧳', phase: 'before' },
  { value: 'admin', label: 'Admin', icon: '🗂️', phase: 'before' },
];
const CAT_BY = Object.fromEntries(TRIP_CATEGORIES.map((c) => [c.value, c]));
const CAT_KIND = { present: 'errand', admin: 'admin' };

const personKey = (p) => (p.connectionId ? `c:${p.connectionId}` : `n:${lc(p.name).trim()}`);
const othersOn = (trip) => (trip.people || []).filter((p) => p.relation !== 'self' && (p.name || p.connectionId));
function personName(p) {
  if (p.connectionId) { const c = (data.connections || []).find((x) => x.id === p.connectionId); if (c && c.name) return c.name; }
  return p.name || 'them';
}
function peopleNames(trip) { const ps = othersOn(trip).map(personName); return ps.length ? ps.join(' and ') : 'everyone'; }

function tripForTask(t) {
  const trips = data.trips || [];
  if (t.tripId) return trips.find((tr) => tr.id === t.tripId) || null;
  return t.parentId ? trips.find((tr) => tr.taskId && tr.taskId === t.parentId) || null : null;
}
function tasksOfTrip(trip, phase) {
  return data.tasks.filter((t) => t.tripPhase && (!phase || t.tripPhase === phase)
    && ((trip.taskId && t.parentId === trip.taskId) || t.tripId === trip.id));
}
function standingIdeasFor(trip) {
  const keys = new Set(othersOn(trip).map(personKey));
  return data.tasks.filter((t) => t.tripPhase === 'during' && t.bucket !== 'done' && t.tripPersonKey && keys.has(t.tripPersonKey) && !tripForTask(t));
}
function duringTasksFor(trip) {
  return [...tasksOfTrip(trip, 'during').filter((t) => t.bucket !== 'done'), ...standingIdeasFor(trip)];
}
function upcomingTrips() {
  const today = todayStr();
  return (data.trips || []).filter((tr) => tr.startDate && (tr.endDate || tr.startDate) >= today).sort((a, b) => a.startDate.localeCompare(b.startDate));
}
function nextTripWithPeople() { return upcomingTrips().find((tr) => othersOn(tr).length) || null; }
function activeTrips() { const today = todayStr(); return upcomingTrips().filter((tr) => tr.startDate <= today && othersOn(tr).length); }

function tripRowHtml(t, { standing = false } = {}) {
  const c = CAT_BY[t.tripCategory];
  return `<li class="tb-row${t.bucket === 'done' ? ' done' : ''}">
<input type="checkbox" class="tb-done" data-tb-done="${t.id}"${t.bucket === 'done' ? ' checked disabled' : ''} title="Done">
<span class="tb-main"><span class="tb-title inline-goto-link" data-tb-open="${t.id}">${c ? `${c.icon} ` : ''}${escapeHtml(displayTaskTitle(t))}</span>${standing ? ' <span class="tb-chip" title="A standing idea for any visit with this person">any visit</span>' : ''} ${dateBadgeHtml(t)}</span></li>`;
}

function duringListHtml(trip, items) {
  if (!items.length) return '<div class="settings-note">Nothing noted yet. Add food requests and activities on the trip card in Travel.</div>';
  const standing = new Set(standingIdeasFor(trip).map((t) => t.id));
  return TRIP_CATEGORIES.map((c) => {
    const list = items.filter((t) => (t.tripCategory || 'activity') === c.value);
    return list.length ? `<div class="tb-batch"><div class="tb-batch-head"><span class="tb-batch-title">${c.icon} ${escapeHtml(c.label)}</span> <span class="tb-count">${list.length}</span></div><ul class="tb-list">${list.map((t) => tripRowHtml(t, { standing: standing.has(t.id) })).join('')}</ul></div>` : '';
  }).join('');
}

// In the "What to do now" panel: before-trip tasks for any trip starting in
// the next four weeks, whatever the situation, soonest trip first.
function beforeTripBatchesHtml() {
  const today = todayStr();
  return upcomingTrips().filter((tr) => tr.startDate > today && daysUntil(tr.startDate) <= BEFORE_DAYS).map((tr) => {
    const list = tasksOfTrip(tr, 'before').filter((t) => t.bucket !== 'done' && !isDormant(t));
    if (!list.length) return '';
    const dn = daysUntil(tr.startDate);
    return `<div class="tb-batch tb-trip-batch"><div class="tb-batch-head"><span class="tb-batch-title">Before ${tripChipHtml(tr)}</span> <span class="tb-count">${list.length}</span> <span class="tb-sub">${dn === 1 ? 'tomorrow' : `in ${dn} days`}</span></div><ul class="tb-list">${list.map((t) => tripRowHtml(t)).join('')}</ul></div>`;
  }).join('');
}

// The big "With <person> now" panel, only while a trip with people is on.
function renderTripNow() {
  const panel = document.getElementById('trip-now-panel');
  const body = document.getElementById('trip-now-body');
  if (!panel || !body) return;
  const trips = activeTrips();
  panel.hidden = !trips.length;
  if (!trips.length) { body.innerHTML = ''; return; }
  const title = document.getElementById('trip-now-title');
  if (title) title.textContent = `With ${trips.map(peopleNames).join(', ')} now`;
  body.innerHTML = trips.map((tr) => `<div class="settings-note" style="margin:0 0 6px;">${tripChipHtml(tr)}</div>${duringListHtml(tr, duringTasksFor(tr))}`).join('');
}

// The trip card's own list and quick add (travel.js places it). Before and
// during, plus standing ideas for the people on it.
function tripTasksHtml(trip) {
  if (!trip) return '';
  const tid = escapeHtml(trip.id);
  const before = tasksOfTrip(trip, 'before');
  const during = tasksOfTrip(trip, 'during');
  const standing = standingIdeasFor(trip);
  const list = (items, opts) => (items.length ? `<ul class="tb-list">${items.sort((a, b) => (a.bucket === 'done') - (b.bucket === 'done')).map((t) => tripRowHtml(t, opts)).join('')}</ul>` : '<div class="tb-sub">Nothing yet.</div>');
  const people = othersOn(trip);
  const phaseOpts = [['before', 'Before the trip'], ['during', 'During the trip'], ...people.map((p) => [`any:${personKey(p)}`, `Any visit with ${personName(p)}`])];
  return `<div class="trip-tasks" data-trip-tasks="${tid}">
<div class="trip-tasks-cols">
<div><div class="tb-batch-title">Before</div>${list(before)}</div>
<div><div class="tb-batch-title">During${people.length ? ` with ${escapeHtml(peopleNames(trip))}` : ''}</div>${list(during)}${standing.length ? `<div class="tb-sub" style="margin-top:4px;">Ideas for any visit</div>${list(standing, { standing: true })}` : ''}</div>
</div>
<div class="trip-tasks-add">
<span class="tb-chips" role="radiogroup" aria-label="Category">${TRIP_CATEGORIES.map((c, i) => `<label class="pick-chip tb-cat"><input type="radio" name="tt-cat-${tid}" value="${c.value}" data-tt-cat="${tid}"${i === 0 ? ' checked' : ''}>${c.icon} ${escapeHtml(c.label)}</label>`).join('')}</span>
<span class="sync-row" style="align-items:center;gap:6px;flex-wrap:wrap;">
<select class="mini" data-tt-phase="${tid}" title="When it is for">${phaseOpts.map(([v, l]) => `<option value="${escapeHtml(v)}"${v === 'during' ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>
<input type="text" autocomplete="off" class="tag-add-input" data-tt-text="${tid}" placeholder="e.g. pancakes for breakfast" style="min-width:180px;flex:1 1 180px;">
<button type="button" class="sync-btn sm inline" data-tt-add="${tid}">Add</button>
</span>
</div>
</div>`;
}

function addTripTask(trip, { title, category, phaseValue }) {
  const text = String(title || '').trim();
  if (!text) return null;
  let phase = phaseValue;
  let personK = '';
  if (phaseValue.startsWith('any:')) { phase = 'during'; personK = phaseValue.slice(4); }
  const link = personK ? {} : trip.taskId && data.tasks.some((t) => t.id === trip.taskId) ? { parentId: trip.taskId } : {};
  const task = captureTask({ title: text, bucket: 'next', ...link });
  if (!personK && !link.parentId) task.tripId = trip.id;
  task.tripPhase = phase;
  task.tripCategory = category || '';
  if (personK) task.tripPersonKey = personK;
  if (CAT_KIND[category]) task.kind = CAT_KIND[category];
  queueSave();
  return task;
}

function bindTripTasks(root, rerender) {
  if (!root) return;
  bindTripChips();
  root.querySelectorAll('[data-trip-tasks]').forEach((box) => {
    if (box.dataset.ttBound) return;
    box.dataset.ttBound = '1';
    const trip = (data.trips || []).find((tr) => tr.id === box.dataset.tripTasks);
    if (!trip) return;
    const add = () => {
      const input = box.querySelector('[data-tt-text]');
      if (input && !input.value.trim()) { input.focus(); input.placeholder = 'Type it here first'; return; }
      const cat = box.querySelector('[data-tt-cat]:checked');
      const phase = box.querySelector('[data-tt-phase]');
      if (!addTripTask(trip, { title: input && input.value, category: cat ? cat.value : '', phaseValue: phase ? phase.value : 'during' })) return;
      if (rerender) rerender();
      else { const parent = box.parentElement; box.outerHTML = tripTasksHtml(trip); bindTripTasks(parent); }
      renderTaskBatches();
    };
    box.addEventListener('click', (e) => {
      if (e.target.closest('[data-tt-add]')) return add();
      const open = e.target.closest('[data-tb-open]');
      if (open) return revealTask(open.dataset.tbOpen);
    });
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('[data-tt-text]')) { e.preventDefault(); add(); } });
    // Picking a category suggests its usual phase (a present is bought before).
    box.addEventListener('change', (e) => {
      if (e.target.matches('[data-tt-cat]')) {
        const c = CAT_BY[e.target.value];
        const phase = box.querySelector('[data-tt-phase]');
        if (c && phase && !phase.value.startsWith('any:')) phase.value = c.phase;
        return;
      }
      if (e.target.dataset.tbDone) {
        toggleTaskDone(e.target.dataset.tbDone, true);
        queueSave(); renderTasks(); renderTaskBatches();
        if (rerender) rerender();
      }
    });
  });
}

export { tripTasksHtml, bindTripTasks, addTripTask, TRIP_CATEGORIES, TASK_KINDS, TASK_MINUTES, TASK_NOISE, renderTaskBatches, initTaskBatches, tasksFor, kindOf, importBuildList, parseLines, situations };
