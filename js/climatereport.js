// Reads the weekly climate check out of agent-write mailbox entries: a scheduled Claude task on the PC compares a week
// of 1-minute sensor readings with each explanation for the flat's moisture. Same envelope as js/securityreport.js.
// Pure: no state import. Everything in it is outside text: only known fields and values are kept.
import { reportJson } from './securityreport.js';

const PROJECT_KEY = 'climate-report';
// likely / possible / unlikely: the explanation, on all evidence so far. open: this data can't say. info: not an explanation.
const VERDICTS = ['likely', 'possible', 'unlikely', 'open', 'info'];
const isClimateEntry = (e) => !!e && e.projectKey === PROJECT_KEY;
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function parseClimateEntry(entry) {
  const raw = reportJson(entry);
  if (!raw || !Array.isArray(raw.findings) || Number.isNaN(Date.parse(raw.at))) return null;
  const findings = raw.findings.filter((f) => f && f.id && f.title && VERDICTS.includes(f.verdict)).slice(0, 40).map((f) => ({
    id: text(f.id, 60), title: text(f.title, 90), verdict: f.verdict, moved: ['up', 'down'].includes(f.moved) ? f.moved : '', text: text(f.text, 300), next: text(f.next, 200),
  }));
  const questions = (Array.isArray(raw.questions) ? raw.questions : []).filter((q) => q && /^climate-[a-z0-9-]{1,60}$/.test(q.id || '') && q.question).slice(0, 6).map((q) => ({
    id: q.id, topic: 'Climate', asked: new Date(raw.at).toISOString().slice(0, 10), question: text(q.question, 240), why: text(q.why, 240),
    options: (Array.isArray(q.options) ? q.options : []).filter((o) => typeof o === 'string' && o).slice(0, 6).map((o) => o.slice(0, 60)),
  }));
  return findings.length ? { at: new Date(raw.at).toISOString(), from: text(raw.from, 10), to: text(raw.to, 10), summary: text(raw.summary, 300), findings, questions } : null;
}

// Newest report from `entries` (and any an older build left in data.agentInbox) into data.climateReport. True if data changed.
function takeClimateEntries(data, entries) {
  const strays = data.agentInbox.filter(isClimateEntry);
  if (strays.length) data.agentInbox = data.agentInbox.filter((e) => !isClimateEntry(e));
  let changed = strays.length > 0;
  [...strays, ...entries].map(parseClimateEntry).filter(Boolean).forEach((rep) => {
    if (data.climateReport && data.climateReport.at >= rep.at) return;
    data.climateReport = rep;
    changed = true;
  });
  return changed;
}

export { isClimateEntry, parseClimateEntry, takeClimateEntries, VERDICTS };
