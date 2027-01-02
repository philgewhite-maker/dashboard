// Reads the weekly security check out of agent-write mailbox entries. Pure: no state import, so it can be tested
// alone. The report is JSON after a marker line in the notes of a one-task batch with this project key, which lets
// it use the existing mailbox. Everything in it is outside text: only known fields and values are kept.
const PROJECT_KEY = 'security-report';
const MARKER = 'REPORT-JSON';
// urgent: act today. security: the newer version fixes a security hole. update: newer version, no known hole.
const STATUSES = ['urgent', 'security', 'update', 'unknown', 'ok'];
const needsAction = (i) => i.status === 'urgent' || i.status === 'security';
const AREAS = ['web', 'nas', 'pc'];

const isSecurityEntry = (e) => !!e && e.projectKey === PROJECT_KEY;
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// The JSON after the marker line in an entry's notes, or null. Also used by js/climatereport.js.
function reportJson(entry) {
  try {
    const notes = String(entry.nodes[0].notes || '');
    const cut = notes.indexOf(`\n${MARKER}\n`);
    return cut < 0 ? null : JSON.parse(notes.slice(cut + MARKER.length + 2));
  } catch { return null; }
}

function parseSecurityEntry(entry) {
  try {
    const raw = reportJson(entry);
    if (!raw || !Array.isArray(raw.items) || Number.isNaN(Date.parse(raw.at))) return null;
    const items = raw.items.filter((i) => i && i.id && i.name && STATUSES.includes(i.status) && AREAS.includes(i.area)).map((i) => ({
      id: text(i.id, 80), area: i.area, name: text(i.name, 90), installed: text(i.installed, 90), latest: text(i.latest, 90), status: i.status,
      why: text(i.why, 300), fix: text(i.fix, 300), url: /^https:\/\//.test(i.url || '') ? text(i.url, 300) : '',
    }));
    return items.length ? { at: new Date(raw.at).toISOString(), summary: text(raw.summary, 300), items } : null;
  } catch { return null; }
}

// Puts the newest report from `entries` (and any left in data.agentInbox) into data.securityReport. `since` is the
// day an item first needed attention, carried over while it still does. Returns true if data changed.
function takeSecurityEntries(data, entries) {
  const strays = data.agentInbox.filter(isSecurityEntry);
  if (strays.length) data.agentInbox = data.agentInbox.filter((e) => !isSecurityEntry(e));
  let changed = strays.length > 0;
  [...strays, ...entries].map(parseSecurityEntry).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at)).forEach((rep) => {
    const prev = data.securityReport;
    if (prev && prev.at >= rep.at) return;
    const before = new Map(((prev && prev.items) || []).filter(needsAction).map((i) => [i.id, i.since]));
    rep.items.forEach((i) => { i.since = needsAction(i) ? before.get(i.id) || rep.at.slice(0, 10) : ''; });
    data.securityReport = rep;
    changed = true;
  });
  return changed;
}

export { reportJson, isSecurityEntry, parseSecurityEntry, takeSecurityEntries, needsAction, STATUSES, AREAS };
