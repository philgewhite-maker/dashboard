// v975: subscriptions found in Gmail, for review. Three stages, and only the last costs anything:
//   1. Search: one Gmail query for sign-up, renewal, cancellation, trial, Direct Debit and receipt wording
//      (subject only), since the last scan (400 days the first time, so yearly renewals show up).
//   2. Exclude, then group: the exclusion rules (data.subscriptionScanRules) drop messages BEFORE anything is
//      grouped or read; what's left becomes one review item per sender domain (27 emails from one sender = one
//      item), stored in data.subscriptionLeads with id `sublead-<domain>` so two devices scanning agree.
//   3. Read: only when "Read with AI" is pressed on an item, its few most telling emails go to the AI
//      (ai.js extractSubscriptionFromEmails), and the answer is offered as Add / Update / Mark ending.
// Nothing becomes a subscription without a click.
import { data, queueSave, blankSubscriptionLead, blankSubscriptionScanRule } from '../state.js';
import { escapeHtml, safeHref, uid, todayStr, MISSING_KEY_LINK_HTML } from '../utils.js';
import { resolveProvider } from '../providers.js';

const LAST_SCAN_KEY = 'subscription-scan-last';
const AUTO_EVERY_MS = 20 * 60 * 60 * 1000;
const FIRST_LOOKBACK_DAYS = 400;
const KEEP_MESSAGES = 30;
const READ_AT_MOST = 4;

const SCAN_QUERY = 'subject:(subscription OR subscribed OR membership OR "your plan" OR renewal OR renews OR renewed OR "auto-renew" OR trial OR cancelled OR canceled OR cancellation OR "direct debit" OR receipt OR invoice OR "payment confirmation" OR "welcome to") -in:chats';

// What a subject suggests, cheapest signal first. Shown as chips, and used to decide what to read and whether
// a reviewed sender comes back for another look.
const HINTS = [
['cancel', 'Cancelled', /cancel+(ed|ation)|has ended|will end|won'?t renew|expir(ed|ing|es)/i],
['trial', 'Trial', /\btrial\b/i],
['dd', 'Direct Debit', /direct debit/i],
['signup', 'Sign-up', /welcome|subscribed|thanks for (subscribing|joining)|subscription (is )?(active|confirmed)|your (new )?(plan|membership)|you'?re (now )?a member/i],
['renew', 'Renewal', /renew|auto-?renew/i],
['receipt', 'Receipt', /receipt|invoice|payment/i],
];
const REOPENING = new Set(['cancel', 'trial', 'dd', 'signup']);
const hintOf = (subject) => (HINTS.find(([, , re]) => re.test(subject || '')) || ['other'])[0];
const hintLabel = (k) => (HINTS.find(([key]) => key === k) || [k, ''])[1];

function addressOf(from) {
const m = String(from || '').match(/<([^>]+)>/);
return (m ? m[1] : String(from || '')).trim().toLowerCase();
}
function displayNameOf(from) {
const m = String(from || '').match(/^\s*"?([^"<]+?)"?\s*</);
return m ? m[1].trim() : addressOf(from);
}
// email.proton.me -> proton.me; mail.bbc.co.uk -> bbc.co.uk.
function domainOf(from) {
const host = addressOf(from).split('@')[1] || '';
const parts = host.split('.').filter(Boolean);
if (parts.length <= 2) return host;
const second = parts[parts.length - 2];
const keep = parts[parts.length - 1].length === 2 && ['co', 'com', 'org', 'net', 'ac', 'gov', 'ltd', 'plc', 'me'].includes(second) ? 3 : 2;
return parts.slice(-keep).join('.');
}

function ruleMatches(rule, m) {
const v = String(rule.value || '').trim().toLowerCase();
if (!v) return false;
if (rule.kind === 'domain') { const d = domainOf(m.from); const host = addressOf(m.from).split('@')[1] || ''; return d === v || host === v || host.endsWith(`.${v}`); }
if (rule.kind === 'from') return String(m.from || '').toLowerCase().includes(v);
if (rule.kind === 'subject') return String(m.subject || '').toLowerCase().includes(v);
return false;
}
const excluded = (m) => (data.subscriptionScanRules || []).some((r) => ruleMatches(r, m));

// A subscription already tracked for this sender: one updated from it before (mailDomain), or one whose provider
// name is the sender's own name ("Proton" for proton.me).
function trackedFor(lead) {
const subs = data.subscriptions || [];
const byDomain = subs.find((s) => s.mailDomain && s.mailDomain === lead.domain);
if (byDomain) return byDomain;
const stem = lead.domain.split('.')[0].replace(/[^a-z0-9]/g, '');
const key = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
return subs.find((s) => { const k = key(s.provider); return k.length >= 3 && (k === stem || stem.startsWith(k) || k.startsWith(stem)); })
|| (lead.ai && lead.ai.provider ? subs.find((s) => key(s.provider) === key(lead.ai.provider)) : null) || null;
}

// ---- 1 + 2: search, exclude, group --------------------------------------------------------------------------

let scanning = false;
let statusHtml = '';
const say = (html) => { statusHtml = html; const el = document.getElementById('sub-scan-status'); if (el) el.innerHTML = html; };

async function scanMail({ quiet = false } = {}) {
if (scanning) return;
scanning = true;
if (!quiet) say('Searching your mail…');
try {
const last = Number(localStorage.getItem(LAST_SCAN_KEY) || 0);
const days = last ? Math.max(7, Math.ceil((Date.now() - last) / 86400000) + 3) : FIRST_LOOKBACK_DAYS;
const { fetchMailSearches } = await import('../googlemail.js');
const [section] = await fetchMailSearches([{ kind: 'query', value: SCAN_QUERY, maxDays: days, maxEvents: 330 }], 330);
const all = (section && section.messages) || [];
const kept = all.filter((m) => !excluded(m));
const groups = new Map();
kept.forEach((m) => {
const domain = domainOf(m.from);
if (!domain) return;
if (!groups.has(domain)) groups.set(domain, []);
groups.get(domain).push(m);
});
let added = 0; let reopened = 0;
groups.forEach((msgs, domain) => {
const id = `sublead-${domain}`;
let lead = data.subscriptionLeads.find((l) => l.id === id);
const fresh = msgs.filter((m) => !(lead && lead.messages.some((x) => x.id === m.id)));
if (!fresh.length) return;
const rows = fresh.map((m) => ({ id: m.id, subject: m.subject, from: m.from, date: m.date ? new Date(m.date).toISOString() : '', link: m.link, hint: hintOf(m.subject) }));
if (!lead) {
lead = blankSubscriptionLead({ id, domain, senderName: displayNameOf(msgs[0].from), messages: [] });
data.subscriptionLeads.push(lead);
added++;
} else if (lead.status !== 'pending' && rows.some((r) => REOPENING.has(r.hint))) {
lead.status = 'pending';
lead.reopened = true;
lead.ai = null;
reopened++;
}
lead.messages = [...rows, ...lead.messages].sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, KEEP_MESSAGES);
lead.total = (lead.total || 0) + rows.length;
lead.lastAt = lead.messages[0]?.date || lead.lastAt;
lead.firstAt = [lead.firstAt, ...rows.map((r) => r.date)].filter(Boolean).sort()[0] || '';
});
try { localStorage.setItem(LAST_SCAN_KEY, String(Date.now())); } catch (e) { /* per-device nicety */ }
if (added || reopened) queueSave();
const skipped = all.length - kept.length;
say(`Looked at ${all.length} email${all.length === 1 ? '' : 's'} from the last ${days} days${skipped ? ` (${skipped} left out by your exclusions)` : ''}: ${added} new sender${added === 1 ? '' : 's'} to review${reopened ? `, ${reopened} reviewed sender${reopened === 1 ? '' : 's'} back with a sign-up or cancellation` : ''}.${all.length >= 500 ? ' That hit the 500-email limit; scan again to fetch the rest.' : ''}`);
} catch (err) {
console.error('Subscription mail scan failed:', err);
say(`Couldn't search your mail: ${escapeHtml(err.message || String(err))}`);
} finally {
scanning = false;
renderSubscriptionLeads();
}
}

// ---- 3: read one sender with AI, then apply --------------------------------------------------------------------

const reading = new Set();
async function readLead(lead) {
if (reading.has(lead.id)) return;
reading.add(lead.id);
lead.readError = '';
renderSubscriptionLeads();
try {
// The most telling first: sign-ups, cancellations, trials and Direct Debits, newest first; then the newest other.
const ranked = [...lead.messages].sort((a, b) => (REOPENING.has(b.hint) - REOPENING.has(a.hint)) || (b.date || '').localeCompare(a.date || ''));
const pick = ranked.slice(0, READ_AT_MOST).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
const [{ getMessageDetail }, ai] = await Promise.all([import('../googlemail.js'), import('../ai.js')]);
const emails = await Promise.all(pick.map(async (m) => ({ ...m, bodyText: (await getMessageDetail(m.id)).bodyText })));
const r = await ai.extractSubscriptionFromEmails(lead.domain, emails);
lead.ai = { ...r, readAt: new Date().toISOString() };
queueSave();
} catch (err) {
console.error(`Subscription read failed for ${lead.domain}:`, err);
lead.readError = err?.name === 'MissingKeyError' ? `Add an Anthropic API key in ${MISSING_KEY_LINK_HTML} to read these.` : escapeHtml(err.message || String(err));
} finally {
reading.delete(lead.id);
renderSubscriptionLeads();
}
}

async function applyLead(lead) {
const a = lead.ai;
if (!a) return;
let sub = trackedFor(lead);
const ending = a.state === 'cancelled' || a.state === 'ended';
if (!sub) {
const resolved = resolveProvider(a.provider || lead.senderName);
sub = { id: uid(), provider: resolved.provider || a.provider || lead.senderName, logoUrl: resolved.logoUrl || '', name: a.plan || resolved.what || a.provider || lead.senderName, frequency: a.frequency, amount: null, nextRenewal: '', notes: '' };
data.subscriptions.push(sub);
}
if (a.amount != null && a.currency === 'GBP') sub.amount = a.amount;
if (a.frequency && a.frequency !== 'Other') sub.frequency = a.frequency;
if (a.nextRenewal && !ending) sub.nextRenewal = a.nextRenewal;
if (a.state === 'trial' && a.trialEnds) sub.nextRenewal = a.trialEnds;
sub.endsOn = ending ? (a.endsOn || todayStr()) : '';
sub.mailDomain = lead.domain;
const extra = [a.amount != null && a.currency !== 'GBP' ? `${a.currency} ${a.amount} per payment` : '', a.state === 'trial' ? `Free trial until ${a.trialEnds || '?'}` : '', a.note].filter(Boolean).join('. ');
if (extra && !String(sub.notes || '').includes(extra)) sub.notes = [sub.notes, extra].filter(Boolean).join(' · ');
lead.status = 'added';
lead.subscriptionId = sub.id;
lead.reviewedAt = new Date().toISOString();
lead.reopened = false;
queueSave();
const { renderSubscriptions, revealSubscription } = await import('./subscriptions.js');
renderSubscriptions();
revealSubscription(sub.id);
}

function dismissLead(lead) {
lead.status = 'dismissed';
lead.reviewedAt = new Date().toISOString();
lead.reopened = false;
queueSave();
renderSubscriptionLeads();
}

function excludeSender(lead) {
data.subscriptionScanRules.push(blankSubscriptionScanRule({ kind: 'domain', value: lead.domain }));
data.subscriptionLeads = data.subscriptionLeads.filter((l) => l.id !== lead.id);
queueSave();
renderSubscriptionLeads();
}

// ---- render ----------------------------------------------------------------------------------------------------

const fmtMonth = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }) : '');
const fmtDay = (iso) => (iso ? new Date(`${iso.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const subLink = (s) => `<span class="inline-goto-link" data-sub-reveal="${escapeHtml(s.id)}" title="Go to this subscription">${escapeHtml([s.provider, s.name && s.name !== s.provider ? s.name : ''].filter(Boolean).join(' · '))}</span>`;
let showReviewed = false;

function proposalHtml(lead, tracked) {
const a = lead.ai;
if (!a) return '';
if (!a.isSubscription) {
return `<div class="sub-lead-ai"><strong>Doesn't look like a paid subscription.</strong>${a.note ? ` ${escapeHtml(a.note)}` : ''}
<div class="sub-lead-actions"><button class="mini-task-btn" type="button" data-lead-dismiss="${lead.id}">Not a subscription</button><button class="mini-task-btn" type="button" data-lead-apply="${lead.id}">Add it anyway</button></div></div>`;
}
const money = a.amount != null ? `${a.currency === 'GBP' ? '£' : `${escapeHtml(a.currency)} `}${a.amount.toFixed(2)} ${escapeHtml(a.frequency.toLowerCase())}` : escapeHtml(a.frequency);
const state = a.state === 'cancelled' || a.state === 'ended' ? `<span class="expiry-badge expired">Cancelled${a.endsOn ? `, ends ${escapeHtml(fmtDay(a.endsOn))}` : ''}</span>`
: a.state === 'trial' ? `<span class="expiry-badge soon">Trial${a.trialEnds ? ` until ${escapeHtml(fmtDay(a.trialEnds))}` : ''}</span>`
: `<span class="expiry-badge">Active${a.nextRenewal ? `, renews ${escapeHtml(fmtDay(a.nextRenewal))}` : ''}</span>`;
const ending = a.state === 'cancelled' || a.state === 'ended';
const label = tracked ? (ending ? 'Mark as ending' : 'Update it') : (ending ? 'Add as ending' : 'Add subscription');
return `<div class="sub-lead-ai"><strong>${escapeHtml(a.provider || lead.senderName)}${a.plan ? ` · ${escapeHtml(a.plan)}` : ''}</strong> ${money} ${state}${a.note ? `<div class="settings-note" style="margin:2px 0 0;">${escapeHtml(a.note)}</div>` : ''}
<div class="sub-lead-actions"><button class="mini-task-btn sub-lead-primary" type="button" data-lead-apply="${lead.id}">${label}</button>${tracked ? `<span class="settings-note" style="margin:0;">changes ${subLink(tracked)}</span>` : ''}${ending && !tracked ? `<button class="mini-task-btn" type="button" data-lead-dismiss="${lead.id}">Nothing to track</button>` : ''}</div></div>`;
}

function leadHtml(lead) {
const tracked = trackedFor(lead);
const hints = [...new Set(lead.messages.map((m) => m.hint))].filter((h) => h !== 'other');
const chips = hints.map((h) => `<span class="task-context sub-hint-${h}">${escapeHtml(hintLabel(h))}</span>`).join('');
const range = lead.firstAt && fmtMonth(lead.firstAt) !== fmtMonth(lead.lastAt) ? `${fmtMonth(lead.firstAt)} – ${fmtMonth(lead.lastAt)}` : fmtMonth(lead.lastAt);
const subjects = [];
lead.messages.forEach((m) => { if (subjects.length < 3 && !subjects.some((x) => x.subject === m.subject)) subjects.push(m); });
const more = (lead.total || lead.messages.length) - subjects.length;
const busy = reading.has(lead.id);
const reviewed = lead.status !== 'pending';
return `<div class="sub-lead${reviewed ? ' reviewed' : ''}" data-sub-lead="${lead.id}">
<div class="sub-lead-head"><strong>${escapeHtml(lead.senderName || lead.domain)}</strong><span class="settings-note" style="margin:0;">${escapeHtml(lead.domain)} · ${lead.total || lead.messages.length} email${(lead.total || lead.messages.length) === 1 ? '' : 's'}${range ? ` · ${escapeHtml(range)}` : ''}</span>${chips}
${lead.reopened ? '<span class="expiry-badge soon" title="Reviewed before; a new sign-up, trial or cancellation email arrived since">New since you reviewed it</span>' : ''}
${tracked ? `<span class="settings-note" style="margin:0;">tracked: ${subLink(tracked)}</span>` : ''}</div>
<ul class="sub-lead-subjects">${subjects.map((m) => `<li><a href="${escapeHtml(safeHref(m.link))}" target="_blank" rel="noopener">${escapeHtml(m.subject)}</a> <span class="settings-note" style="margin:0;">${escapeHtml(fmtDay(m.date))}</span></li>`).join('')}${more > 0 ? `<li class="settings-note" style="margin:0;">and ${more} more</li>` : ''}</ul>
${reviewed ? `<div class="sub-lead-actions"><span class="settings-note" style="margin:0;">${lead.status === 'added' ? 'Added' : 'Not a subscription'}${lead.reviewedAt ? ` (${escapeHtml(fmtDay(lead.reviewedAt))})` : ''}</span><button class="mini-task-btn" type="button" data-lead-putback="${lead.id}">Review again</button><button class="mini-task-btn" type="button" data-lead-exclude="${lead.id}" title="Leave this sender out of every future scan">Exclude sender</button></div>`
: `${proposalHtml(lead, tracked)}${lead.readError ? `<div class="settings-note cc-bad" style="margin:4px 0;">${lead.readError}</div>` : ''}
<div class="sub-lead-actions">${lead.ai ? '' : `<button class="mini-task-btn sub-lead-primary" type="button" data-lead-read="${lead.id}"${busy ? ' disabled' : ''} title="Reads up to ${READ_AT_MOST} of these emails with AI (one call) and proposes the subscription">${busy ? 'Reading…' : 'Read with AI'}</button>`}
${lead.ai && lead.ai.isSubscription === false ? '' : `<button class="mini-task-btn" type="button" data-lead-dismiss="${lead.id}" title="Hide it; it comes back only if a sign-up, trial or cancellation email arrives">Not a subscription</button>`}
<button class="mini-task-btn" type="button" data-lead-exclude="${lead.id}" title="Leave this sender out of every future scan">Exclude sender</button></div>`}
</div>`;
}

const RULE_KINDS = [['domain', 'Sender domain'], ['from', 'Sender contains'], ['subject', 'Subject contains']];
function rulesHtml() {
const rules = data.subscriptionScanRules || [];
return `<details class="settings-subgroup" id="sub-scan-rules"><summary>Exclusions (${rules.length})</summary>
<div class="settings-note" style="margin:6px 0;">Applied to every scan before emails are grouped or read. "Exclude sender" on an item adds its domain here.</div>
${rules.length ? `<ul class="sub-rule-list">${rules.map((r) => `<li><span class="task-context">${escapeHtml((RULE_KINDS.find(([k]) => k === r.kind) || [, r.kind])[1])}</span> ${escapeHtml(r.value)} <span class="del-x" data-rule-remove="${r.id}" title="Remove this exclusion">&times;</span></li>`).join('')}</ul>` : ''}
<div class="sync-row" style="align-items:flex-start;"><select class="mini" id="sub-rule-kind">${RULE_KINDS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
<input type="text" autocomplete="off" id="sub-rule-value" placeholder="e.g. newsletter, or amazon.co.uk" style="flex:1;min-width:160px;">
<button class="sync-btn sm inline" type="button" id="sub-rule-add">Add exclusion</button></div>
</details>`;
}

function renderSubscriptionLeads() {
const host = document.getElementById('sub-scan-list');
if (!host) return;
const leads = (data.subscriptionLeads || []).filter((l) => !l.messages.every((m) => excluded(m)));
const pending = leads.filter((l) => l.status === 'pending').sort((a, b) => (b.reopened - a.reopened) || (b.lastAt || '').localeCompare(a.lastAt || ''));
const reviewed = leads.filter((l) => l.status !== 'pending').sort((a, b) => (b.reviewedAt || '').localeCompare(a.reviewedAt || ''));
const count = document.getElementById('sub-scan-count');
if (count) count.textContent = pending.length ? String(pending.length) : '';
const st = document.getElementById('sub-scan-status');
if (st && statusHtml) st.innerHTML = statusHtml;
const scanBtn = document.getElementById('sub-scan-btn');
if (scanBtn) { scanBtn.disabled = scanning; scanBtn.textContent = scanning ? 'Scanning…' : 'Scan mail'; }
host.innerHTML = (pending.length ? pending.map(leadHtml).join('') : `<div class="empty">${leads.length ? 'Nothing new to review.' : 'Not scanned yet on this device, or nothing found.'}</div>`)
+ (reviewed.length ? `<button class="mini-task-btn" type="button" id="sub-scan-show-reviewed" style="margin-top:6px;">${showReviewed ? 'Hide' : 'Show'} reviewed (${reviewed.length})</button>${showReviewed ? reviewed.map(leadHtml).join('') : ''}` : '')
+ rulesHtml();
bind(host);
}

function bind(host) {
const leadFor = (id) => data.subscriptionLeads.find((l) => l.id === id);
host.querySelectorAll('[data-lead-read]').forEach((b) => b.addEventListener('click', () => { const l = leadFor(b.dataset.leadRead); if (l) readLead(l); }));
host.querySelectorAll('[data-lead-apply]').forEach((b) => b.addEventListener('click', () => { const l = leadFor(b.dataset.leadApply); if (l) applyLead(l); }));
host.querySelectorAll('[data-lead-dismiss]').forEach((b) => b.addEventListener('click', () => { const l = leadFor(b.dataset.leadDismiss); if (l) dismissLead(l); }));
host.querySelectorAll('[data-lead-exclude]').forEach((b) => b.addEventListener('click', () => { const l = leadFor(b.dataset.leadExclude); if (l) excludeSender(l); }));
host.querySelectorAll('[data-lead-putback]').forEach((b) => b.addEventListener('click', () => { const l = leadFor(b.dataset.leadPutback); if (l) { l.status = 'pending'; l.ai = null; queueSave(); renderSubscriptionLeads(); } }));
host.querySelectorAll('[data-sub-reveal]').forEach((el) => el.addEventListener('click', async () => { const { revealSubscription } = await import('./subscriptions.js'); revealSubscription(el.dataset.subReveal); }));
host.querySelectorAll('[data-rule-remove]').forEach((x) => x.addEventListener('click', () => { data.subscriptionScanRules = data.subscriptionScanRules.filter((r) => r.id !== x.dataset.ruleRemove); queueSave(); renderSubscriptionLeads(); }));
const toggle = host.querySelector('#sub-scan-show-reviewed');
if (toggle) toggle.addEventListener('click', () => { showReviewed = !showReviewed; renderSubscriptionLeads(); });
const add = host.querySelector('#sub-rule-add');
if (add) add.addEventListener('click', () => {
const value = host.querySelector('#sub-rule-value').value.trim();
if (!value) return;
data.subscriptionScanRules.push(blankSubscriptionScanRule({ kind: host.querySelector('#sub-rule-kind').value, value }));
queueSave();
renderSubscriptionLeads();
const det = document.getElementById('sub-scan-rules');
if (det) det.open = true;
});
}

function initSubscriptionScan() {
const btn = document.getElementById('sub-scan-btn');
if (btn) btn.addEventListener('click', async () => {
const { canAttemptGoogleAction } = await import('../sync/googleauth.js');
if (!(await canAttemptGoogleAction())) { say('Sign in to Google at the <span class="inline-goto-link" data-goto-tab="overview" data-goto-target="#google-bar">top of Overview</span> first.'); return; }
scanMail();
});
// Once a day, quietly, and only when Google is already signed in (never a sign-in popup from here).
setTimeout(async () => {
try {
const last = Number(localStorage.getItem(LAST_SCAN_KEY) || 0);
if (Date.now() - last < AUTO_EVERY_MS) return;
const { isSignedIn } = await import('../sync/googleauth.js');
if (isSignedIn()) scanMail({ quiet: true });
} catch (e) { /* the button still works */ }
}, 15000);
renderSubscriptionLeads();
}

export { initSubscriptionScan, renderSubscriptionLeads, scanMail, domainOf, hintOf, ruleMatches };
