// What a task from the agent inbox must say, and how it is read (Dec 2026).
//
// A proposal's notes start with labelled lines, one each. Plain text, so they get through any version of
// server/agent-write.php, which passes notes on untouched:
//   Time: 15 min            2, 5, 15, 30, 60 or 120 (other numbers round up)
//   Kind: deploy            deploy | build | research | admin | call | errand | diy
//   Priority: high          urgent | high | normal | low
//   Key: nas-agent-update   the same job always has the same key: a newer batch updates the open task
//   First: <key or title>   what must be done before it (repeat the line for more)
//   Done when: ...          the check that proves it worked
//   Why: ...                what happens if it isn't done
// Accept turns the first five into the task's own fields and leaves the rest as notes. Pure functions only.

const MINUTES = [2, 5, 15, 30, 60, 120];
const KINDS = ['deploy', 'build', 'research', 'admin', 'call', 'errand', 'diy'];
const PRIORITIES = ['urgent', 'high', 'normal', 'low'];
const LINE = /^\s*(time|kind|priority|key|first|done when|why)\s*:\s*(.+?)\s*$/i;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

function parseMinutes(s) {
  const m = /(\d+(?:\.\d+)?)\s*(h|hour)?/i.exec(String(s));
  if (!m) return null;
  const n = Number(m[1]) * (m[2] ? 60 : 1);
  return n > 0 ? MINUTES.find((x) => n <= x) || 120 : null;
}

function parseBrief(notes) {
  const out = { estMins: null, kind: '', priority: '', key: '', first: [], doneWhen: '', why: '', notes: '' };
  const kept = [];
  let head = true; // labelled lines count only at the top, so prose further down is never eaten
  String(notes || '').replace(/\r/g, '').split('\n').forEach((line) => {
    const m = head ? LINE.exec(line) : null;
    if (!m) { if (line.trim()) head = false; kept.push(line); return; }
    const v = m[2]; const f = m[1].toLowerCase();
    if (f === 'time') out.estMins = parseMinutes(v);
    else if (f === 'kind' && KINDS.includes(v.toLowerCase())) out.kind = v.toLowerCase();
    else if (f === 'priority' && PRIORITIES.includes(v.toLowerCase())) out.priority = v.toLowerCase();
    else if (f === 'key' && SLUG.test(v.toLowerCase())) out.key = v.toLowerCase();
    else if (f === 'first') out.first.push(v);
    else if (f === 'done when') { out.doneWhen = v; kept.push(`Done when: ${v}`); }
    else if (f === 'why') { out.why = v; kept.push(`Why: ${v}`); }
    else kept.push(line); // a value it can't read stays visible
  });
  out.notes = kept.join('\n').trim();
  return out;
}

// Places as sessions have named them, onto the ones "What to do now" knows.
const PLACES = {
  pc: ['Home PC'], computer: ['Home PC'], desktop: ['Home PC'], laptop: ['Home PC'], 'at computer': ['Home PC'], nas: ['Home PC'], qnap: ['Home PC'],
  'web host': ['Home PC'], host: ['Home PC'], browser: ['Home PC'], mobile: ['Phone'], dashboard: ['Phone', 'Home PC'], claude: ['With Claude'], call: ['Calls'],
};
const places = (list) => [...new Set((Array.isArray(list) ? list : []).map((c) => String(c || '').trim()).filter(Boolean).flatMap((c) => PLACES[c.toLowerCase()] || [c]))];

function guessKind(node, groupKey) {
  const t = String(node.title || '').toLowerCase();
  if (places(node.contexts).some((c) => c.toLowerCase() === 'with claude') || groupKey === 'build') return 'build';
  if (/\b(call|ring|phone|ask|email|message|tell)\b/.test(t)) return 'call';
  if (/\b(upload|deploy|install|rebuild|restart|update the nas|reload)\b/.test(t) || groupKey === 'test-deploy') return 'deploy';
  if (/\b(read|compare|look into|research|find out)\b/.test(t)) return 'research';
  return 'admin';
}
function guessMinutes(node, kind) {
  const t = String(node.title || '').toLowerCase();
  if (kind === 'build') return 60;
  if (/\b(reload|tick|untick|print|set|enter|tell)\b/.test(t)) return 5;
  if (/\b(nas|docker|container|agent)\b/.test(t)) return 30;
  if (/\bupload\b/.test(t)) return 15;
  return kind === 'call' ? 15 : 15;
}

// Everything Accept needs for one node, with what was missing. `guessed` names the parts filled in here.
function briefFor(node, { groupKey = '', isStep = true } = {}) {
  const b = parseBrief(node.notes);
  const missing = []; const guessed = [];
  const contexts = places(node.contexts);
  if (!isStep) return { ...b, contexts, missing, guessed };
  if (!b.kind) { b.kind = guessKind(node, groupKey); guessed.push('kind'); }
  if (!b.estMins) { b.estMins = guessMinutes(node, b.kind); guessed.push('time'); }
  if (!contexts.length) { contexts.push(b.kind === 'build' ? 'With Claude' : b.kind === 'call' ? 'Calls' : b.kind === 'diy' ? 'Home' : b.kind === 'errand' ? 'Outdoor errands' : 'Home PC'); guessed.push('place'); }
  if (!b.priority) { b.priority = 'normal'; missing.push('priority'); }
  if (!b.doneWhen) missing.push('done when');
  if (!b.why) missing.push('why');
  return { ...b, contexts, missing, guessed };
}

// ---------- duplicates ----------
const STOP = new Set('a an and as at by for from in into is it its of on or so that the then this to with your you new again now over existing next server host web file files dashboard'.split(' '));
const words = (s) => new Set(String(s || '').toLowerCase().replace(/\bv?\d+(\.\d+)+\b|\bv\d+\b/g, ' ').replace(/[^a-z0-9.]+/g, ' ').split(' ').map((w) => w.replace(/^\.+|\.+$/g, '')).filter((w) => w.length > 1 && !STOP.has(w)));
// 1 = the same words once version numbers and filler are gone; 0 = nothing in common.
function likeness(a, b) {
  const x = words(a); const y = words(b);
  if (!x.size || !y.size) return 0;
  let hit = 0; x.forEach((w) => { if (y.has(w)) hit++; });
  return hit / (x.size + y.size - hit);
}
// The closest existing task: {task, how:'key'|'same'|'similar'} or null. An open one wins over a finished one.
function findLike(title, key, tasks) {
  if (key) { const t = tasks.find((x) => x.agentTaskKey === key && x.bucket !== 'done'); if (t) return { task: t, how: 'key' }; }
  let best = null;
  tasks.forEach((t) => {
    const s = likeness(title, t.title);
    if (s < 0.6) return;
    const rank = s + (t.bucket === 'done' ? 0 : 1);
    if (!best || rank > best.rank) best = { task: t, how: s > 0.99 ? 'same' : 'similar', rank };
  });
  return best ? { task: best.task, how: best.how } : null;
}

function selfTest() {
  const res = [];
  const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
  const b = parseBrief('Time: 10 min\nKind: deploy\nPriority: high\nKey: nas-agent-update\nFirst: web-files\nDone when: the log says 1.31\nWhy: heating button fails\n\n1. Copy it.\nTime: not a label here');
  ok('labels read', b.estMins === 15 && b.kind === 'deploy' && b.priority === 'high' && b.key === 'nas-agent-update' && b.first[0] === 'web-files', b);
  ok('notes keep the check, the reason and the steps', b.notes === 'Done when: the log says 1.31\nWhy: heating button fails\n\n1. Copy it.\nTime: not a label here', b.notes);
  ok('hours and ranges', parseMinutes('1.5 hours') === 120 && parseMinutes('2 min') === 2 && parseMinutes('45') === 60 && parseMinutes('soon') === null);
  ok('an unreadable value stays visible', /Kind: magic/.test(parseBrief('Kind: magic\nx').notes));
  ok('places mapped', places(['Desktop', 'NAS', 'Mobile', 'Home']).join() === 'Home PC,Phone,Home', places(['Desktop', 'NAS', 'Mobile', 'Home']));
  const f = briefFor({ title: 'Update the NAS agent to 1.30', notes: 'steps' }, { groupKey: 'test-deploy' });
  ok('gaps filled and named', f.kind === 'deploy' && f.estMins === 30 && f.contexts[0] === 'Home PC' && f.missing.join() === 'priority,done when,why' && f.guessed.join() === 'kind,time,place', f);
  const T = [{ id: '1', title: 'Update the NAS agent to 1.29', bucket: 'next' }, { id: '2', title: 'Buy milk', bucket: 'next' }, { id: '3', title: 'Print the runbooks', bucket: 'done' }, { id: '4', title: 'Other', bucket: 'next', agentTaskKey: 'k1' }];
  ok('same job, newer version', findLike('Update the NAS agent to 1.30', '', T)?.how === 'same');
  ok('key wins', findLike('Totally different', 'k1', T)?.task.id === '4');
  ok('unrelated is not a match', findLike('Book the dentist', '', T) === null);
  ok('finished ones are found', findLike('Print the runbooks', '', T)?.task.id === '3');
  return res;
}

export { MINUTES, KINDS, parseBrief, briefFor, places, likeness, findLike, selfTest };
