// Claude's tasks: export them, apply a reviewed plan to them, undo it (Dec 2026).
//
// Export: a read-only file of the tasks that came through the agent inbox (source.kind 'claude'), their
// parents and subtasks, and which records link to them. Nothing else of yours is in it beyond open titles
// sharing the "With Claude" context, so duplicates can be spotted.
//
// Plan: a file {kind:'dashboard-task-plan', planId, changes:[...]} worked out from an export. Loading it only
// shows it; nothing changes until Apply, and each row can be unticked. Tasks are edited IN PLACE: same id, so
// links from trips, orders, planner entries and history survive. Nothing is ever deleted (the record store
// refuses bulk deletes anyway): finished, merged and dropped ones move to Done with the reason.
//   {op:'update', id, was:{field:value}, set:{field:value}, why}
//   {op:'done',   id, was:{...}, note, why}
//   {op:'add',    key, set:{title,...}, parentId | parentKey, why}
// `was` is what the export said: if you have edited one of those fields since, the row is left alone.
//
// Undo: every apply keeps the old values (on this device, and as a file any device can load). Undo puts back
// only what still reads as the plan left it, so an edit made afterwards wins.
import { data, queueSave, flushSave, catchUpWithDisk, blankTask, TASK_BUCKETS } from '../state.js';
import { escapeHtml, todayStr, safeHref } from '../utils.js';
import { kvGet, kvSet } from '../db.js';
import { takeCopy } from '../localcopies.js';
import { renderTasks, revealTask } from './tasks.js';

const UNDO_KEY = 'task-plan-undo';
const FIELDS = ['title', 'notes', 'bucket', 'contexts', 'kind', 'estMins', 'noise', 'urgent', 'important', 'due', 'startDate', 'bringForward', 'link', 'parentId', 'blockedBy'];
const KINDS = ['', 'deploy', 'build', 'research', 'admin', 'call', 'errand', 'diy'];
const LABEL = { title: 'Title', notes: 'Notes', bucket: 'List', contexts: 'Contexts', kind: 'Kind', estMins: 'Minutes', noise: 'Noise', urgent: 'Urgent', important: 'Important', due: 'Due', startDate: 'Start', bringForward: 'Bring forward', link: 'Link', parentId: 'Part of', blockedBy: 'Needs first' };

const fromClaude = (t) => !!t && !!t.source && t.source.kind === 'claude';
const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
// Unset, '', false, [] and null all read as "nothing there".
const norm = (v) => (v === undefined || v === null || v === false || v === '' || (Array.isArray(v) && !v.length) ? '' : JSON.stringify(v));
const same = (a, b) => norm(a) === norm(b);

// ---------- export ----------
// Where a task's id appears in any other collection: {taskId: ['trips.taskId', ...]}, names only.
function refsTo(ids, doc) {
  const out = {};
  const walk = (v, path, depth) => {
    if (typeof v === 'string') { if (ids.has(v)) (out[v] = out[v] || new Set()).add(path); return; }
    if (!v || typeof v !== 'object' || depth > 7) return;
    if (Array.isArray(v)) v.forEach((x) => walk(x, path, depth + 1));
    else Object.entries(v).forEach(([k, x]) => walk(x, ids.has(k) ? path : `${path}.${k}`, depth + 1));
  };
  Object.keys(doc).forEach((k) => { if (k !== 'tasks' && k !== 'settingsVault' && k !== 'agentInbox') walk(doc[k], k, 0); });
  return Object.fromEntries(Object.entries(out).map(([id, s]) => [id, [...s].slice(0, 5)]));
}

function buildExport(doc = data) {
  const byId = new Map(doc.tasks.map((t) => [t.id, t]));
  const keep = new Set(doc.tasks.filter(fromClaude).map((t) => t.id));
  let grew = true;
  while (grew) { // subtasks of Claude's tasks, whoever added them
    grew = false;
    doc.tasks.forEach((t) => { if (t.parentId && keep.has(t.parentId) && !keep.has(t.id)) { keep.add(t.id); grew = true; } });
  }
  [...keep].forEach((id) => { let t = byId.get(id); let g = 0; while (t && t.parentId && g++ < 20) { keep.add(t.parentId); t = byId.get(t.parentId); } });
  const tasks = doc.tasks.filter((t) => keep.has(t.id)).map((t) => ({ ...copy(t), fromClaude: fromClaude(t) }));
  const stamp = typeof document !== 'undefined' && document.getElementById('build-stamp');
  return {
    kind: 'dashboard-tasks-export', takenAt: new Date().toISOString(), build: stamp ? stamp.textContent : '',
    counts: { allTasks: doc.tasks.length, exported: tasks.length, fromClaude: tasks.filter((t) => t.fromClaude).length },
    tasks,
    otherOpenWithClaude: doc.tasks.filter((t) => !keep.has(t.id) && t.bucket !== 'done' && (t.contexts || []).some((c) => String(c).toLowerCase() === 'with claude')).map((t) => ({ id: t.id, title: t.title, createdAt: t.createdAt })),
    pendingInbox: copy(doc.agentInbox || []),
    contexts: copy(doc.taskContexts || []),
    situations: copy((doc.prefs && doc.prefs.taskSituations) || null),
    refs: refsTo(new Set(tasks.map((t) => t.id)), doc),
  };
}

function download(obj, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------- plan ----------
function badField(f, v) {
  if (!FIELDS.includes(f)) return `unknown field ${f}`;
  if (f === 'title' && !(typeof v === 'string' && v.trim() && v.length <= 200)) return 'title';
  if (f === 'bucket' && !TASK_BUCKETS.some((b) => b.bucket === v)) return 'list';
  if (f === 'kind' && !KINDS.includes(v)) return 'kind';
  if (f === 'estMins' && !(v === null || [2, 5, 15, 30, 60, 120].includes(v))) return 'minutes';
  if (['due', 'startDate', 'bringForward'].includes(f) && !(v === '' || /^\d{4}-\d\d-\d\d$/.test(v))) return LABEL[f].toLowerCase();
  if (['contexts', 'blockedBy'].includes(f) && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) return LABEL[f].toLowerCase();
  if (['urgent', 'important'].includes(f) && typeof v !== 'boolean') return LABEL[f].toLowerCase();
  if (['notes', 'link', 'noise'].includes(f) && typeof v !== 'string') return LABEL[f].toLowerCase();
  if (f === 'link' && v && (!/^https?:\/\//i.test(v) || safeHref(v) === '#')) return 'link';
  if (f === 'parentId' && !(v === null || typeof v === 'string')) return 'parent';
  return '';
}

// Each change with what would happen to it now: {c, i, state:'ok'|'skip', reason, task}. Pure.
// `ticked` (a Set of indexes, or null for all) lets a row that depends on an unticked one say so.
function checkPlan(plan, doc = data, ticked = null) {
  if (!plan || plan.kind !== 'dashboard-task-plan' || !plan.planId || !Array.isArray(plan.changes)) throw new Error("That file isn't a task plan. Nothing was changed.");
  const byId = new Map(doc.tasks.map((t) => [t.id, t]));
  const on = (i) => !ticked || ticked.has(i);
  const rows = plan.changes.map((c, i) => {
    const skip = (reason) => ({ c, i, state: 'skip', reason, task: byId.get(c.id) || null });
    if (c.op === 'add') {
      if (!c.key || !c.set || badField('title', c.set.title)) return skip('incomplete');
      const bad = Object.entries(c.set).map(([f, v]) => badField(f, v)).find(Boolean);
      if (bad) return skip(`not valid: ${bad}`);
      if (doc.tasks.some((t) => t.planKey === `${plan.planId}:${c.key}`)) return skip('already added');
      if (c.parentId && !byId.has(c.parentId)) return skip('its project is gone');
      return { c, i, state: 'ok', reason: '', task: null };
    }
    const t = byId.get(c.id);
    if (!t) return skip('no longer there');
    if (!fromClaude(t)) return skip('not one of Claude’s tasks');
    if (c.op === 'done') {
      if (t.bucket === 'done') return skip('already done');
    } else if (c.op === 'update') {
      const bad = Object.entries(c.set || {}).map(([f, v]) => badField(f, v)).find(Boolean);
      if (bad) return skip(`not valid: ${bad}`);
      if (t.bucket === 'done') return skip('already done');
      if (!Object.keys(c.set || {}).some((f) => !same(t[f], c.set[f]))) return skip('already like this');
      if (c.set.parentId) {
        let p = byId.get(c.set.parentId); let g = 0;
        if (!p) return skip('its project is gone');
        while (p && g++ < 50) { if (p.id === t.id) return skip('would sit under itself'); p = byId.get(p.parentId); }
      }
    } else return skip('unknown step');
    const edited = Object.keys(c.was || {}).filter((f) => FIELDS.includes(f) && !same(t[f], c.was[f]));
    if (edited.length) return skip(`you changed its ${edited.map((f) => LABEL[f].toLowerCase()).join(', ')} since the export`);
    return { c, i, state: 'ok', reason: '', task: t };
  });
  // Finishing a task must not hide open ones under it: loop, as one skip can cause another.
  const will = () => new Set(rows.filter((r) => r.state === 'ok' && on(r.i)).map((r) => r.i));
  let changed = true;
  while (changed) {
    changed = false;
    const live = will();
    const doneIds = new Set(rows.filter((r) => live.has(r.i) && r.c.op === 'done').map((r) => r.c.id));
    const moved = new Map(rows.filter((r) => live.has(r.i) && r.c.op === 'update' && 'parentId' in r.c.set).map((r) => [r.c.id, r.c.set.parentId]));
    const keys = new Set(rows.filter((r) => live.has(r.i) && r.c.op === 'add').map((r) => r.c.key));
    rows.forEach((r) => {
      if (!live.has(r.i)) return;
      if (r.c.op === 'done') {
        const open = doc.tasks.filter((k) => (moved.has(k.id) ? moved.get(k.id) : k.parentId) === r.c.id && k.bucket !== 'done' && !doneIds.has(k.id));
        if (open.length) { r.state = 'skip'; r.reason = `still has ${open.length} open subtask${open.length === 1 ? '' : 's'}`; changed = true; }
      } else if (r.c.op === 'add' && r.c.parentKey && !keys.has(r.c.parentKey) && !doc.tasks.some((t) => t.planKey === `${plan.planId}:${r.c.parentKey}`)) {
        r.state = 'skip'; r.reason = 'its group is not being added'; changed = true;
      }
    });
  }
  return rows;
}

// Applies the ticked rows to `doc`; returns the undo record. Does no saving, so the self-test can use it.
function applyRows(plan, rows, doc = data, at = new Date().toISOString()) {
  const undo = { kind: 'dashboard-task-undo', planId: plan.planId, at, items: [], added: [] };
  const keyIds = new Map(doc.tasks.filter((t) => t.planKey && t.planKey.startsWith(`${plan.planId}:`)).map((t) => [t.planKey.slice(plan.planId.length + 1), t.id]));
  const byId = new Map(doc.tasks.map((t) => [t.id, t]));
  const contexts = (list) => list.map((name) => {
    const known = (doc.taskContexts || []).find((c) => c.toLowerCase() === name.toLowerCase());
    if (!known) doc.taskContexts.push(name);
    return known || name;
  });
  const adds = rows.filter((r) => r.c.op === 'add');
  adds.forEach((r) => {
    const t = blankTask({ bucket: 'next', ...copy(r.c.set), planKey: `${plan.planId}:${r.c.key}`, source: { kind: 'claude', label: plan.label || 'Task tidy', url: '' }, createdAt: at });
    t.contexts = contexts(t.contexts || []);
    doc.tasks.push(t); byId.set(t.id, t); keyIds.set(r.c.key, t.id);
  });
  adds.forEach((r) => {
    const t = byId.get(keyIds.get(r.c.key));
    t.parentId = r.c.parentKey ? keyIds.get(r.c.parentKey) || null : r.c.parentId || null;
    undo.added.push(t.id);
  });
  // "key:x" in blockedBy names a task this plan adds.
  const ids = (list) => list.map((x) => (x.startsWith('key:') ? keyIds.get(x.slice(4)) : x)).filter((x) => x && byId.has(x));
  adds.forEach((r) => { const t = byId.get(keyIds.get(r.c.key)); if (t.blockedBy) t.blockedBy = ids(t.blockedBy); });
  rows.filter((r) => r.c.op !== 'add').forEach((r) => {
    const t = byId.get(r.c.id);
    const set = r.c.op === 'done'
      ? { bucket: 'done', completedAt: at, notes: [t.notes, r.c.note].filter(Boolean).join('\n\n') }
      : { ...copy(r.c.set), ...(r.c.set.contexts ? { contexts: contexts(r.c.set.contexts) } : {}), ...(r.c.set.blockedBy ? { blockedBy: ids(r.c.set.blockedBy) } : {}) };
    const item = { id: t.id, title: t.title, before: {}, after: {} };
    Object.keys(set).forEach((f) => {
      if (same(t[f], set[f])) return;
      if (t[f] !== undefined) item.before[f] = copy(t[f]);
      item.after[f] = copy(set[f]);
      t[f] = set[f];
    });
    undo.items.push(item);
  });
  return undo;
}

// Puts back what still reads as the plan left it. An added task moves to Done rather than being deleted.
function undoRows(undo, doc = data, at = new Date().toISOString()) {
  if (!undo || undo.kind !== 'dashboard-task-undo' || !Array.isArray(undo.items)) throw new Error("That file isn't an undo file. Nothing was changed.");
  const byId = new Map(doc.tasks.map((t) => [t.id, t]));
  const out = { restored: 0, kept: [], removed: 0 };
  undo.items.forEach((it) => {
    const t = byId.get(it.id);
    if (!t) { out.kept.push(`${it.title} (no longer there)`); return; }
    let left = 0;
    Object.keys(it.after).filter((f) => FIELDS.includes(f) || f === 'completedAt').forEach((f) => {
      if (!same(t[f], it.after[f])) { if (!same(t[f], it.before[f])) left++; return; }
      if (f in it.before) t[f] = copy(it.before[f]); else delete t[f];
    });
    if (left) out.kept.push(`${t.title} (your later edit kept)`); else out.restored++;
  });
  (undo.added || []).forEach((id) => {
    const t = byId.get(id);
    if (!t || t.bucket === 'done') return;
    t.bucket = 'done'; t.completedAt = at; t.notes = [t.notes, 'Closed by undoing the plan that added it.'].filter(Boolean).join('\n\n');
    out.removed++;
  });
  return out;
}

// ---------- panel ----------
let loaded = null; // {plan, ticked:Set}
let msg = '';

const show = (f, v) => {
  if (f === 'parentId') { const p = data.tasks.find((t) => t.id === v); return p ? p.title : 'nothing'; }
  if (f === 'blockedBy') return (v || []).map((id) => { const p = data.tasks.find((t) => t.id === id); return p ? p.title : 'a new task'; }).join(', ') || 'nothing';
  if (f === 'bucket') { const b = TASK_BUCKETS.find((x) => x.bucket === v); return b ? b.label : String(v || ''); }
  if (Array.isArray(v)) return v.join(', ') || 'none';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  return v === undefined || v === null || v === '' ? 'none' : String(v);
};

function rowHtml(r) {
  const { c, task } = r;
  const title = c.op === 'update' && c.set.title ? c.set.title : task ? task.title : (c.set && c.set.title) || c.title || 'Task';
  const diffs = c.op === 'done' ? [`<div>${escapeHtml(c.note || '')}</div>`]
    : Object.keys(c.set).filter((f) => c.op === 'add' ? f !== 'title' : !same(task && task[f], c.set[f]))
      .map((f) => `<div><strong>${LABEL[f] || escapeHtml(f)}:</strong> ${c.op === 'update' ? `<s>${escapeHtml(show(f, task && task[f]))}</s> &rarr; ` : ''}${escapeHtml(show(f, c.set[f]))}</div>`);
  const box = r.state === 'ok' ? `<input type="checkbox" data-tp-tick="${r.i}"${loaded.ticked.has(r.i) ? ' checked' : ''} aria-label="Include ${escapeHtml(title)}">` : '';
  const link = task ? `<span class="inline-goto-link" data-tp-open="${escapeHtml(task.id)}" title="Open the task">open</span>` : '';
  return `<li style="margin:4px 0;display:flex;gap:8px;align-items:flex-start;">${box}<details style="flex:1;min-width:0;"><summary style="text-transform:none;letter-spacing:normal;font-family:inherit;font-size:14px;">${escapeHtml(title)}${r.state === 'skip' ? ` <em>&middot; ${escapeHtml(r.reason)}</em>` : ''}</summary>
<div class="settings-note" style="white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 8px;">${c.why ? `<div>${escapeHtml(c.why)}</div>` : ''}${diffs.join('')}${link}</div></details></li>`;
}

function planHtml() {
  if (!loaded) return '';
  const rows = checkPlan(loaded.plan, data, loaded.ticked);
  const ok = rows.filter((r) => r.state === 'ok');
  const n = ok.filter((r) => loaded.ticked.has(r.i)).length;
  const sect = (label, list) => (list.length ? `<h4 style="margin:10px 0 2px;">${label} (${list.length})</h4><ul style="list-style:none;padding:0;margin:0;">${list.map(rowHtml).join('')}</ul>` : '');
  return `<div class="settings-note" style="margin:8px 0;">${escapeHtml(loaded.plan.label || 'Task plan')}. Untick any you don't want. Nothing has changed yet.</div>
${sect('Rewrite', ok.filter((r) => r.c.op === 'update'))}
${sect('Move to Done', ok.filter((r) => r.c.op === 'done'))}
${sect('Add', ok.filter((r) => r.c.op === 'add'))}
${sect('Left alone', rows.filter((r) => r.state === 'skip'))}
<div class="sync-row" style="margin-top:8px;"><button type="button" class="sync-btn sm inline" data-tp-apply${n ? '' : ' disabled'}>Apply ${n}</button> <button type="button" class="sync-btn sm inline" data-tp-cancel>Cancel</button></div>`;
}

async function renderTaskPlan() {
  const el = document.getElementById('task-plan-body');
  if (!el) return;
  const undo = await kvGet(UNDO_KEY);
  el.innerHTML = `<div class="sync-row" style="flex-wrap:wrap;gap:6px;">
<button type="button" class="sync-btn sm inline" data-tp-export>Export tasks</button>
<label class="sync-btn sm inline" style="cursor:pointer;">Load a plan or undo file<input type="file" accept=".json,application/json" data-tp-file style="display:none;"></label>
${undo ? `<button type="button" class="sync-btn sm inline" data-tp-undo>Undo the plan of ${escapeHtml(new Date(undo.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</button>` : ''}
</div><div class="sync-status" role="status">${escapeHtml(msg)}</div>${planHtml()}`;
}
const say = (t) => { msg = t; return renderTaskPlan(); };

async function applyLoaded() {
  if (!loaded) return;
  const { plan, ticked } = loaded;
  await catchUpWithDisk(); // another tab may hold newer edits
  const rows = checkPlan(plan, data, ticked).filter((r) => r.state === 'ok' && ticked.has(r.i));
  if (!rows.length) { await say('Nothing left to change.'); return; }
  const at = new Date().toISOString();
  const kept = await takeCopy(`Before task plan ${plan.planId} (${at.slice(11, 19)})`, data);
  if (!kept) { await say('No backup could be kept on this device, so nothing was changed. Try on the PC.'); return; }
  const undo = applyRows(plan, rows, data, at);
  await kvSet(UNDO_KEY, undo);
  download(undo, `task-undo-${todayStr()}.json`);
  queueSave();
  await flushSave();
  loaded = null;
  renderTasks();
  await say(`Changed ${rows.length}. Undo file saved to Downloads.`);
}

async function runUndo(undo, fromDevice) {
  await catchUpWithDisk();
  await takeCopy(`Before undoing task plan ${undo.planId} (${new Date().toISOString().slice(11, 19)})`, data);
  const r = undoRows(undo);
  queueSave();
  await flushSave();
  if (fromDevice) await kvSet(UNDO_KEY, null);
  renderTasks();
  await say(`Undone: ${r.restored} put back${r.removed ? `, ${r.removed} added ones closed` : ''}${r.kept.length ? `. Left alone: ${r.kept.join('; ')}` : ''}.`);
}

function initTaskPlan() {
  const el = document.getElementById('task-plan-body');
  if (!el) return;
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-tp-export],[data-tp-apply],[data-tp-cancel],[data-tp-undo],[data-tp-open]');
    if (!b) return;
    try {
      if ('tpExport' in b.dataset) {
        await catchUpWithDisk();
        const x = buildExport();
        download(x, `dashboard-tasks-${todayStr()}.json`);
        await say(`Exported ${x.counts.fromClaude} of Claude's tasks to Downloads. Nothing was changed.`);
      } else if ('tpApply' in b.dataset) { b.disabled = true; await applyLoaded(); }
      else if ('tpCancel' in b.dataset) { loaded = null; await say('Nothing was changed.'); }
      else if ('tpUndo' in b.dataset) { const u = await kvGet(UNDO_KEY); if (u && confirm('Put the tasks back as they were before the plan?')) await runUndo(u, true); }
      else if (b.dataset.tpOpen) revealTask(b.dataset.tpOpen);
    } catch (err) { console.error('[taskplan]', err); await say(err.message || String(err)); }
  });
  el.addEventListener('change', async (e) => {
    if (e.target.dataset.tpTick) {
      const i = Number(e.target.dataset.tpTick);
      if (e.target.checked) loaded.ticked.add(i); else loaded.ticked.delete(i);
      const btn = el.querySelector('[data-tp-apply]');
      const n = checkPlan(loaded.plan, data, loaded.ticked).filter((r) => r.state === 'ok' && loaded.ticked.has(r.i)).length;
      if (btn) { btn.textContent = `Apply ${n}`; btn.disabled = !n; }
      return;
    }
    if (!('tpFile' in e.target.dataset) || !e.target.files[0]) return;
    try {
      const j = JSON.parse(await e.target.files[0].text());
      if (j && j.kind === 'dashboard-task-undo') { if (confirm('Put the tasks back as they were before that plan?')) await runUndo(j, false); return; }
      checkPlan(j);
      loaded = { plan: j, ticked: new Set(j.changes.map((c, i) => i)) };
      await say('');
    } catch (err) { loaded = null; await say(err instanceof SyntaxError ? "That file can't be read. Nothing was changed." : err.message); }
  });
  renderTaskPlan();
}

// Made-up data only. In the console: (await import('./js/features/taskplan.js')).selfTest()
function selfTest() {
  const res = [];
  const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
  const claude = { kind: 'claude', label: 'Batch', url: '' };
  const mk = () => ({
    taskContexts: ['Home PC'], agentInbox: [], trips: [{ id: 'tr', taskId: 'a' }],
    tasks: [
      { ...blankTask(), id: 'p', title: 'Dashboard', bucket: 'project', source: claude, agentProjectKey: 'dashboard' },
      { ...blankTask(), id: 'a', title: 'Upload file', bucket: 'next', parentId: 'p', source: claude, notes: 'old' },
      { ...blankTask(), id: 'b', title: 'Upload file again', bucket: 'next', parentId: 'p', source: claude },
      { ...blankTask(), id: 'c', title: 'Edited since', bucket: 'next', parentId: 'p', source: claude, notes: 'my own note' },
      { ...blankTask(), id: 'g', title: 'Group', bucket: 'next', parentId: 'p', source: claude },
      { ...blankTask(), id: 'h', title: 'My subtask', bucket: 'next', parentId: 'g' },
      { ...blankTask(), id: 'mine', title: 'Buy milk', bucket: 'next' },
    ],
  });
  const plan = {
    kind: 'dashboard-task-plan', planId: 'test', changes: [
      { op: 'update', id: 'a', was: { title: 'Upload file', notes: 'old' }, set: { title: 'Upload x.php', estMins: 5, kind: 'deploy', important: true, contexts: ['home pc'], blockedBy: ['key:n1'] } },
      { op: 'done', id: 'b', was: { title: 'Upload file again' }, note: 'Merged into Upload x.php' },
      { op: 'update', id: 'c', was: { notes: '' }, set: { notes: 'overwritten' } },
      { op: 'done', id: 'g', was: {}, note: 'x' },
      { op: 'done', id: 'mine', was: {}, note: 'x' },
      { op: 'add', key: 'n1', parentId: 'p', set: { title: 'New step', estMins: 2 } },
      { op: 'update', id: 'gone', was: {}, set: { title: 'x' } },
      { op: 'update', id: 'p', was: {}, set: { link: 'javascript:alert(1)' } },
      { op: 'update', id: 'p', was: {}, set: { parentId: 'a' } },
    ],
  };
  const d = mk(); const before = JSON.stringify(d.tasks);
  const rows = checkPlan(plan, d);
  ok('only safe rows pass', rows.map((r) => (r.state === 'ok' ? 1 : 0)).join('') === '110001000', rows.map((r) => r.reason || 'ok'));
  ok('checking changes nothing', JSON.stringify(d.tasks) === before);
  const un = applyRows(plan, rows.filter((r) => r.state === 'ok'), d, '2026-01-01T00:00:00Z');
  const t = (id) => d.tasks.find((x) => x.id === id);
  ok('edited in place, known context reused', t('a').title === 'Upload x.php' && t('a').contexts[0] === 'Home PC' && d.trips[0].taskId === 'a', t('a'));
  ok('merged one is done, not deleted', t('b').bucket === 'done' && /Merged/.test(t('b').notes) && d.tasks.length === 8);
  ok('new task linked as the blocker', t('a').blockedBy[0] === un.added[0] && t(un.added[0]).parentId === 'p');
  ok('owner tasks and edits untouched', t('mine').bucket === 'next' && t('c').notes === 'my own note' && t('h').parentId === 'g');
  const again = checkPlan(plan, d);
  ok('loading it twice does nothing', again.every((r) => r.state === 'skip'), again.map((r) => r.reason || 'ok'));
  t('a').title = 'My better title';
  const r = undoRows(JSON.parse(JSON.stringify(un)), d);
  ok('undo keeps a later edit', t('a').title === 'My better title' && t('a').estMins === undefined && !t('a').important && r.kept.length === 1, r);
  ok('undo reopens the merged one exactly', JSON.stringify(t('b')) === JSON.stringify(mkTask(before, 'b')), t('b'));
  ok('undo closes the added one', t(un.added[0]).bucket === 'done');
  const d2 = mk(); const s2 = JSON.stringify(d2.tasks);
  const u2 = applyRows(plan, checkPlan({ ...plan, changes: plan.changes.slice(0, 2) }, d2).filter((x) => x.state === 'ok'), d2);
  undoRows(u2, d2);
  ok('undo restores every task exactly', JSON.stringify(d2.tasks) === s2);
  const x = buildExport(mk());
  ok('export: Claude\'s tasks and their subtasks only', x.tasks.map((k) => k.id).join() === 'p,a,b,c,g,h' && x.counts.fromClaude === 5, x.counts);
  ok('export: links listed', x.refs.a && x.refs.a[0] === 'trips.taskId', x.refs);
  return res;
}
const mkTask = (json, id) => JSON.parse(json).find((x) => x.id === id);

export { initTaskPlan, renderTaskPlan, buildExport, checkPlan, applyRows, undoRows, selfTest };
