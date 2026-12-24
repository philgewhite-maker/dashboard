// Review UI for data.agentInbox -- whole task trees proposed via
// server/agent-write.php (an unattended external Claude Code channel)
// but not yet reviewed. Nothing here is ever written by that channel
// directly -- entries only ever arrive via js/sync/agentstaging.js's
// drainAgentStaging(), copied out of an always-plaintext staging
// mailbox into this real, synced (and possibly end-to-end-encrypted)
// array. This module is the actual abuse-prevention backstop for the
// whole feature: agent-write.php has no code path to data.tasks at
// all -- only a human's own Accept click here ever calls the real
// captureTask().
import { data, queueSave } from '../state.js';
import { escapeHtml, isCardCollapsed, cardToggleHtml, safeHref } from '../utils.js';
import { captureTask, revealTask } from './tasks.js';
import { briefFor, findLike, places } from '../taskbrief.js';

// Rows you have ticked or unticked on a waiting batch: {entryId: {tempId: bool}}. Not saved.
const picks = {};

// Topological (parent-first) walk. Defensive against a malformed tree
// even though agent-write.php already validates shape at propose time
// (exactly one root, every parentTempId resolves, no cycles) -- a node
// whose parent never resolves is simply never reached rather than
// looping forever.
function orderedNodes(nodes) {
const out = [];
const root = nodes.find((n) => !n.parentTempId);
if (!root) return out;
let guard = 0;
const walk = (node, depth) => {
out.push({ node, depth });
nodes.filter((n) => n.parentTempId === node.tempId).forEach((c) => { if (guard++ < 200) walk(c, depth + 1); });
};
walk(root, 0);
return out;
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
function cleanKey(k) {
const s = typeof k === 'string' ? k.trim().toLowerCase() : '';
return KEY_RE.test(s) ? s : '';
}

// A proposal's projectKey names a long-lived project the dashboard files
// every batch into; the first batch creates it, later ones find it. Also
// adopts a project you already made by hand when its title matches
// projectLabel, so the first batch doesn't duplicate it.
function findProject(entry) {
const key = cleanKey(entry.projectKey);
if (!key) return null;
const byKey = data.tasks.find((t) => t.agentProjectKey === key && t.bucket !== 'done');
if (byKey) return byKey;
const label = String(entry.projectLabel || '').trim().toLowerCase();
if (!label) return null;
return data.tasks.find((t) => !t.parentId && t.bucket === 'project' && String(t.title || '').trim().toLowerCase() === label) || null;
}

// The already-existing task a node maps onto, or null if it needs creating.
// With a projectKey the root IS the project; a groupKey node reuses the
// group of that key under the same parent.
function existingFor(node, isRoot, hasProject, project, parentTask) {
if (isRoot && hasProject) return project;
const gk = cleanKey(node.groupKey);
if (!gk) return null;
if (isRoot) return data.tasks.find((t) => t.agentGroupKey === gk && !t.parentId && t.bucket !== 'done') || null;
if (!parentTask) return null;
return data.tasks.find((t) => t.agentGroupKey === gk && t.parentId === parentTask.id && t.bucket !== 'done') || null;
}

// Agent-proposed contexts are matched case-insensitively to the known set
// and added to it when new, so "with claude" lands as the existing
// "With Claude" rather than a near-duplicate chip.
function canonContexts(list) {
const out = [];
places(list).forEach((raw) => {
const name = String(raw || '').trim();
if (!name) return;
let known = data.taskContexts.find((c) => c.toLowerCase() === name.toLowerCase());
if (!known) { data.taskContexts.push(name); known = name; }
if (!out.includes(known)) out.push(known);
});
return out;
}

// With a projectKey the root only names the project, so a batch of one task would lose that task.
function nodesOf(entry) {
const nodes = entry.nodes || [];
if (nodes.length !== 1 || !cleanKey(entry.projectKey)) return nodes;
return [{ tempId: '__project', parentTempId: null, title: entry.projectLabel || entry.projectKey }, { ...nodes[0], parentTempId: '__project', groupKey: '' }];
}

function planFor(entry) {
const order = orderedNodes(nodesOf(entry));
const hasProject = !!cleanKey(entry.projectKey);
const project = hasProject ? findProject(entry) : null;
const map = new Map();
order.forEach(({ node }) => {
const isRoot = !node.parentTempId;
map.set(node.tempId, existingFor(node, isRoot, hasProject, project, isRoot ? null : map.get(node.parentTempId)));
});
// What each new task says about itself, and any task you already have that looks like it.
const kids = new Set(order.map(({ node }) => node.parentTempId).filter(Boolean));
const byTemp = new Map(order.map(({ node }) => [node.tempId, node]));
const info = new Map();
order.forEach(({ node }) => {
let g = node; let groupKey = '';
const seen = new Set(); // a malformed entry (no tempId, or a loop) must not hang the app at start-up
while (g && !groupKey && !seen.has(g)) { seen.add(g); groupKey = cleanKey(g.groupKey); g = byTemp.get(g.parentTempId); }
const isStep = !cleanKey(node.groupKey) && !kids.has(node.tempId) && !(hasProject && !node.parentTempId);
const brief = briefFor(node, { groupKey, isStep });
const like = isStep && !map.get(node.tempId) ? findLike(node.title, brief.key, data.tasks) : null;
const picked = (picks[entry.id] || {})[node.tempId];
// Same words as one still open: left out unless you tick it. Merely similar, or already finished: only flagged.
const on = picked !== undefined ? picked : !(like && like.how === 'same' && like.task.bucket !== 'done');
info.set(node.tempId, { brief, isStep, like, on });
});
return { order, hasProject, project, map, info };
}

const PRIORITY_LABEL = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' };
function likeHtml(like) {
if (!like) return '';
const link = `<span class="inline-goto-link" data-agentinbox-open="${escapeHtml(like.task.id)}" title="Open the task">${escapeHtml(like.task.title)}</span>`;
if (like.how === 'key') return `Updates ${link}`;
if (like.task.bucket === 'done') return `You finished one like this: ${link}`;
return `${like.how === 'same' ? 'You already have' : 'Looks like'} ${link}`;
}

function nodeSummaryHtml(node, depth, existing, { brief, isStep, like, on }, entryId) {
const indent = depth > 0 ? `<span style="padding-left:${depth * 16}px;">&#8618; </span>` : '';
const attachHint = (node.attachments || []).length ? ` &middot; ${node.attachments.length} file${node.attachments.length === 1 ? '' : 's'}` : '';
const facts = isStep && !existing
? ` &middot; ${brief.estMins} min${brief.guessed.includes('time') ? ' (guess)' : ''} &middot; ${escapeHtml(brief.contexts.join(', '))}${brief.missing.includes('priority') ? '' : ` &middot; ${PRIORITY_LABEL[brief.priority]}`}`
: brief.contexts.length ? ` &middot; ${escapeHtml(brief.contexts.join(', '))}` : '';
const flags = isStep && !existing
? [likeHtml(like), brief.first.length ? `After: ${escapeHtml(brief.first.join(', '))}` : '', brief.missing.length ? `<em>Doesn't say: ${escapeHtml(brief.missing.join(', '))}</em>` : ''].filter(Boolean) : [];
const box = isStep && !existing ? `<input type="checkbox" data-agentinbox-pick="${escapeHtml(entryId)}|${escapeHtml(node.tempId)}"${on ? ' checked' : ''} aria-label="Include ${escapeHtml(node.title)}"> ` : '';
const tag = existing ? ' <em>(existing)</em>' : (cleanKey(node.groupKey) ? ' <em>(new group)</em>' : '');
// Everything Accept would file is shown first: a later Claude session reads the notes as part of the task.
const files = (node.attachments || []).map((a) => a.name || 'unnamed file').join(', ');
const extra = [brief.notes ? escapeHtml(brief.notes) : '', node.link ? `Link: ${escapeHtml(node.link)}` : '', files ? `Files: ${escapeHtml(files)}` : ''].filter(Boolean);
const detail = !existing && extra.length ? `<div style="margin:2px 0 6px ${depth * 16 + 12}px;font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:12em;overflow:auto;">${extra.join('\n')}</div>` : '';
return `<div class="settings-note" style="margin:2px 0;">${indent}${box}${escapeHtml(node.title)}${tag}${node.due ? ` &mdash; due ${escapeHtml(node.due)}` : ''}${facts}${attachHint}</div>${flags.map((f) => `<div class="settings-note" style="margin:0 0 2px ${depth * 16 + 12}px;">${f}</div>`).join('')}${detail}`;
}

function entryCardHtml(entry) {
const { order, hasProject, project, map, info } = planFor(entry);
const steps = order.filter(({ node }) => info.get(node.tempId).isStep && !map.get(node.tempId));
const mins = steps.reduce((n, { node }) => n + (info.get(node.tempId).on ? info.get(node.tempId).brief.estMins : 0), 0);
const dupes = steps.filter(({ node }) => info.get(node.tempId).like).length;
const projectLine = hasProject
? `<div class="settings-note" style="margin:0 0 4px;">Project: <strong>${escapeHtml(entry.projectLabel || entry.projectKey)}</strong> &middot; ${project ? 'files into your existing project' : 'new project'}</div>`
: '';
return `<div class="alloc-card card-collapsible${isCardCollapsed(entry.id) ? ' card-collapsed' : ''}" data-agentinbox-card="${escapeHtml(entry.id)}" data-collapsible-card="${escapeHtml(entry.id)}">
<div class="task-source card-keep">From claude${entry.createdAt ? ` &middot; ${new Date(entry.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}</div>
<div class="settings-note card-keep" style="margin:0 0 4px;font-weight:600;display:flex;align-items:center;gap:6px;">${cardToggleHtml(entry.id)}${escapeHtml(entry.label || 'Proposed task')}</div>
<div class="card-summary">${steps.length} task${steps.length === 1 ? '' : 's'} &middot; about ${mins} min${dupes ? ` &middot; ${dupes} like one you have` : ''}${hasProject ? ` &middot; ${escapeHtml(entry.projectLabel || entry.projectKey)}` : ''}</div>
${projectLine}
${order.map(({ node, depth }) => nodeSummaryHtml(node, depth, map.get(node.tempId), info.get(node.tempId), entry.id)).join('')}
<div class="alloc-controls card-keep" style="margin-top:6px;">
<button class="todo-add-btn" type="button" data-agentinbox-accept="${escapeHtml(entry.id)}">Accept</button>
<button class="del-x" type="button" data-agentinbox-decline="${escapeHtml(entry.id)}" title="Discard this proposal">&times;</button>
</div>
</div>`;
}

function renderAgentInbox() {
const el = document.getElementById('agent-inbox-list');
if (!el) return; // panel not in this build's DOM
const countEl = document.getElementById('agent-inbox-count');
if (countEl) countEl.textContent = data.agentInbox.length ? String(data.agentInbox.length) : '';
const panel = document.getElementById('agent-inbox-panel');
if (panel) panel.toggleAttribute('data-empty', !data.agentInbox.length);
// O6: with two or more batches waiting, one button accepts them all (each still files exactly as its own Accept would).
const n = data.agentInbox.length;
el.innerHTML = n
? `${n > 1 ? `<div class="sync-row" style="align-items:center;margin-bottom:6px;"><button class="sync-btn sm inline" type="button" data-agentinbox-accept-all>Accept all ${n}</button></div>` : ''}${data.agentInbox.map(entryCardHtml).join('')}`
: '';
bindAgentInbox(el);
}

function bindAgentInbox(root) {
root.querySelectorAll('[data-agentinbox-accept]').forEach((btn) => {
btn.addEventListener('click', () => acceptAgentInboxEntry(btn.dataset.agentinboxAccept));
});
root.querySelectorAll('[data-agentinbox-pick]').forEach((box) => {
box.addEventListener('change', () => {
const [entryId, tempId] = box.dataset.agentinboxPick.split('|');
(picks[entryId] = picks[entryId] || {})[tempId] = box.checked;
renderAgentInbox();
});
});
root.querySelectorAll('[data-agentinbox-open]').forEach((el) => {
el.addEventListener('click', () => revealTask(el.dataset.agentinboxOpen));
});
root.querySelectorAll('[data-agentinbox-accept-all]').forEach((btn) => {
btn.addEventListener('click', () => {
const ids = data.agentInbox.map((e) => e.id);
let last = null;
ids.forEach((id) => { last = acceptAgentInboxEntry(id, { reveal: false }) || last; });
if (last) revealTask(last.id);
});
});
root.querySelectorAll('[data-agentinbox-decline]').forEach((btn) => {
btn.addEventListener('click', () => declineAgentInboxEntry(btn.dataset.agentinboxDecline));
});
}

// Walks the tree parent-first, creating a REAL task per node via the
// real captureTask() -- the only place in this whole feature that
// ever does. tempId -> real task id is remapped as it goes, so
// children get the correct real parentId. forConnectionId is
// revalidated against the real data.connections HERE (agent-write.php
// has no read access to connections, so a proposal's claim can't be
// checked server-side) -- an id that doesn't resolve to a real
// connection is dropped, along with its wantSpec, rather than creating
// a task that references nothing real.
function acceptAgentInboxEntry(entryId, { reveal = true } = {}) {
const entry = data.agentInbox.find((e) => e.id === entryId);
if (!entry) return;
const projectKey = cleanKey(entry.projectKey);
const { order, hasProject, info } = planFor(entry);
let project = hasProject ? findProject(entry) : null;
const rootNode = order[0] && order[0].node;
if (hasProject && !project) {
const title = (entry.projectLabel || (rootNode && rootNode.title) || projectKey).trim();
project = captureTask({ title, bucket: 'project', agentProjectKey: projectKey, source: { kind: 'claude', label: title, url: '' } });
} else if (project && !project.agentProjectKey) {
project.agentProjectKey = projectKey;
}
const tempToTask = new Map();
const filed = [];
let firstNew = null;
order.forEach(({ node }, i) => {
const isRoot = !node.parentTempId;
const parentTask = isRoot ? null : tempToTask.get(node.parentTempId) || null;
const existing = existingFor(node, isRoot, hasProject, project, parentTask);
if (existing) { tempToTask.set(node.tempId, existing); return; }
const { brief, isStep, like, on } = info.get(node.tempId);
if (!on) { if (parentTask) tempToTask.set(node.tempId, parentTask); return; }
if (isStep && like && like.how === 'key' && data.tasks.includes(like.task)) {
updateFromBrief(like.task, node, brief);
tempToTask.set(node.tempId, like.task);
filed.push({ task: like.task, brief });
if (!firstNew) firstNew = like.task;
return;
}
const connId = node.forConnectionId || '';
const connOk = connId && data.connections.some((c) => c.id === connId);
const task = captureTask({
title: node.title,
notes: brief.notes,
due: node.due || '',
link: (() => { const h = safeHref(node.link || ''); return h === '#' ? '' : h; })(),
contexts: canonContexts(brief.contexts),
parentId: parentTask ? parentTask.id : null,
bucket: (parentTask || i > 0) ? 'next' : (order.length > 1 ? 'project' : undefined),
attachments: Array.isArray(node.attachments) ? node.attachments : [],
forConnectionId: connOk ? connId : '',
wantSpec: connOk ? (node.wantSpec || null) : null,
agentGroupKey: cleanKey(node.groupKey),
source: { kind: 'claude', label: entry.label || node.title, url: '' },
});
if (isStep) { setBrief(task, brief); filed.push({ task, brief }); }
tempToTask.set(node.tempId, task);
if (!firstNew) firstNew = task;
});
// "First:" names another step by key or title: of this batch, or one already open.
filed.forEach(({ task, brief }) => {
if (!brief.first.length) return;
const same = (s) => String(s || '').trim().toLowerCase();
const ids = brief.first.map((f) => (filed.find((x) => x.task !== task && (x.brief.key === same(f) || same(x.task.title) === same(f))) || {}).task
|| data.tasks.find((t) => t !== task && t.bucket !== 'done' && (t.agentTaskKey === same(f) || same(t.title) === same(f)))).filter(Boolean).map((t) => t.id);
if (ids.length) task.blockedBy = [...new Set(ids)];
});
delete picks[entryId];
data.agentInbox = data.agentInbox.filter((e) => e.id !== entryId);
queueSave();
renderAgentInbox();
const target = firstNew || project;
if (target && reveal) revealTask(target.id);
return target;
}

// Fields a task only has when something set them, like the ones on its own editor.
function setBrief(task, brief) {
task.estMins = brief.estMins;
task.kind = brief.kind;
if (brief.priority === 'urgent') task.urgent = true;
if (brief.priority === 'urgent' || brief.priority === 'high') task.important = true;
if (brief.key) task.agentTaskKey = brief.key;
}
// A newer version of a job you already have open: the same task, with the new steps on top of the old notes.
function updateFromBrief(task, node, brief) {
const old = String(task.notes || '').split('\n\nEarlier notes:\n')[0].trim();
task.title = node.title;
task.notes = old && old !== brief.notes ? `${brief.notes}\n\nEarlier notes:\n${old}` : brief.notes;
if (node.due) task.due = node.due;
const h = safeHref(node.link || '');
if (h && h !== '#') task.link = h;
task.contexts = [...new Set([...canonContexts(brief.contexts), ...(task.contexts || [])])];
setBrief(task, brief);
}

function declineAgentInboxEntry(entryId) {
data.agentInbox = data.agentInbox.filter((e) => e.id !== entryId);
queueSave();
renderAgentInbox();
}

export { renderAgentInbox };
