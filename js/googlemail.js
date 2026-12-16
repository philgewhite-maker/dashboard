// Reads Gmail (the top 5 starred, tracked senders, searches) and, in one place only (sendMessage, below), sends —
// opt-in gmail.send scope, explicit confirm only. Uses the same shared Google sign-in as Drive and
// Calendar (googleauth.js), via `gmail.readonly` (reading) and the optional `gmail.send` (sending).
import { googleFetch } from './sync/googleauth.js';
import { kvGet, kvSet } from './db.js';

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

// ---- Quota guard: every Gmail call goes through gmailFetch ------------------
// Google cut the per-user limit to 6,000 quota units a minute for projects
// made since 1 May 2026 and priced each call by method (messages.get 20,
// list 5, history/profile 1-2, send 100). Callers used to fire independently
// (an Airbnb Sync alone runs about eight scans), so bursts hit 403
// rateLimitExceeded. Now: one shared budget, a cap on calls in flight,
// backoff on a rate refusal, and a pause (not a retry storm) on a daily one.
const UNITS = { list: 5, get: 20, attachment: 20, profile: 1, send: 100 };
const BUDGET_PER_MIN = 4000; // well under 6,000, leaving room for the NAS or another device
const MAX_IN_FLIGHT = 3;
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'RATE_LIMIT_EXCEEDED']);
const DAILY_REASONS = new Set(['dailyLimitExceeded', 'dailyLimitExceededUnreg']);
const spent = []; // [{t, u}] within the last minute
let inFlight = 0;
let pausedUntil = 0;
let pauseReason = '';
const stats = { calls: 0, units: 0, cacheHits: 0, refusals: 0, lastRefusal: null };

class GmailQuotaError extends Error {
constructor(message) { super(message); this.name = 'GmailQuotaError'; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function unitsLastMinute(now) {
while (spent.length && now - spent[0].t > 60000) spent.shift();
return spent.reduce((sum, e) => sum + e.u, 0);
}

async function acquire(units) {
for (;;) {
const now = Date.now();
if (inFlight < MAX_IN_FLIGHT && unitsLastMinute(now) + units <= BUDGET_PER_MIN) {
inFlight++;
spent.push({ t: now, u: units });
return;
}
const wait = spent.length && inFlight < MAX_IN_FLIGHT ? Math.max(50, 60000 - (now - spent[0].t)) : 100;
await sleep(Math.min(wait, 2000));
}
}

async function refusalOf(res) {
try {
const body = await res.json();
const err = body && body.error;
const reason = (err && Array.isArray(err.errors) && err.errors[0] && err.errors[0].reason) || (err && err.status) || '';
return { reason, message: (err && err.message) || '' };
} catch (e) { return { reason: '', message: '' }; }
}

function pause(ms, why) {
pausedUntil = Math.max(pausedUntil, Date.now() + ms);
pauseReason = why;
}

function untilLabel(t) {
return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Resolves with the Response for anything but a quota refusal (callers keep
// their own !res.ok handling); a quota refusal throws GmailQuotaError, and a
// 403 for any other reason throws with Google's own reason and message.
async function gmailFetch(url, units, options) {
for (let attempt = 0; ; attempt++) {
if (Date.now() < pausedUntil) throw new GmailQuotaError(`Gmail is paused until ${untilLabel(pausedUntil)} (${pauseReason}).`);
await acquire(units);
let res;
try { res = await googleFetch(url, options); } finally { inFlight--; }
stats.calls++;
stats.units += units;
if (res.status !== 403 && res.status !== 429) return res;
const { reason, message } = await refusalOf(res);
stats.refusals++;
stats.lastRefusal = { at: new Date().toISOString(), status: res.status, reason, message };
try { localStorage.setItem('gmail-last-refusal', JSON.stringify(stats.lastRefusal)); } catch (e) { /* diagnostics only */ }
console.warn('Gmail refused a request:', res.status, reason, message);
if (DAILY_REASONS.has(reason)) {
pause(60 * 60000, 'daily Gmail quota used up; trying again hourly');
throw new GmailQuotaError(`Gmail's daily quota is used up (${reason}). Paused until ${untilLabel(pausedUntil)}.`);
}
if (res.status === 429 || RATE_REASONS.has(reason) || /rate limit|quota/i.test(message)) {
if (attempt < 3) {
const retryAfter = Number(res.headers.get('Retry-After')) || 0;
await sleep(Math.max(retryAfter * 1000, 2000 * 2 ** attempt + Math.random() * 1000));
continue;
}
pause(2 * 60000, 'too many Gmail requests a minute');
throw new GmailQuotaError(`Gmail is limiting requests (${reason || res.status}). Paused until ${untilLabel(pausedUntil)}.`);
}
throw new Error(`Gmail refused the request (${res.status}${reason ? ` ${reason}` : ''})${message ? `: ${message}` : ''}`);
}
}

function gmailQuotaStatus() {
return { ...stats, unitsLastMinute: unitsLastMinute(Date.now()), budgetPerMin: BUDGET_PER_MIN, pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null, pauseReason };
}

// ---- Search cache --------------------------------------------------------------
// The mailbox's historyId changes whenever anything in it changes, so a search
// already run against the same historyId would return the same ids. Within
// one Sync, the eight scans and the backfills reuse each other's searches;
// a new email changes the historyId and searches run fresh. The profile call
// costs 1 unit and is shared for 30 seconds.
let profileMemo = null; // {at, promise}
function currentHistoryId() {
if (profileMemo && Date.now() - profileMemo.at < 30000) return profileMemo.promise;
const promise = gmailFetch(`${GMAIL_API}/profile`, UNITS.profile)
.then((res) => (res.ok ? res.json() : null))
.then((json) => (json && json.historyId) || null)
.catch((err) => { if (err instanceof GmailQuotaError) throw err; return null; });
profileMemo = { at: Date.now(), promise };
return promise;
}
const searchMemo = new Map(); // `${query}|${max}` -> {historyId, promise}

async function searchMessageIdsLive(query, maxResults) {
const params = new URLSearchParams({ q: query, maxResults: String(maxResults) });
const res = await gmailFetch(`${GMAIL_API}/messages?${params}`, UNITS.list);
if (!res.ok) throw new Error(`Gmail search failed: ${res.status}`);
const json = await res.json();
return (json.messages || []).map((m) => m.id);
}

async function searchMessageIds(query, maxResults) {
const historyId = await currentHistoryId();
const key = `${query}|${maxResults}`;
const hit = searchMemo.get(key);
if (historyId && hit && hit.historyId === historyId) { stats.cacheHits++; return hit.promise; }
const promise = searchMessageIdsLive(query, maxResults);
if (historyId) {
searchMemo.set(key, { historyId, promise });
promise.catch(() => { if (searchMemo.get(key)?.promise === promise) searchMemo.delete(key); });
}
return promise;
}

// Gmail's web UI is asked for one specific message by its RFC822
// Message-ID, not by the API's thread id.
//
// `#all/<threadId>` used to open the thread, and stopped: the API's
// thread id is a hex string, while Gmail's own URLs now use a different
// permalink id (FMfcg...), and an id it doesn't recognise simply drops
// you in the inbox -- which is exactly the reported symptom. A
// Message-ID search is the stable way to address one message: it's the
// id the mail itself carries, so it doesn't depend on Google's internal
// id scheme at all.
function gmailLink(headers, threadId, id) {
// The MESSAGE id, not the thread id. Both come back from the same API
// response and it's easy to reach for the wrong one -- the first
// version of this used threadId and always landed on the inbox.
// `#all/` rather than `#inbox/` so an archived message still resolves.
//
// Still not certain this id space works at all: Gmail's own URLs use a
// different permalink id (FMfcg...) that the API never returns, and a
// thread id in this position is definitely ignored. If a message id is
// ignored too, no URL we can build will open a specific message, and
// the answer is to render it in the app instead.
return `https://mail.google.com/mail/u/0/#all/${id}`;
}

async function getMessageSummary(id) {
const params = new URLSearchParams({ format: 'metadata' });
['From', 'Subject', 'Date', 'Message-ID'].forEach((h) => params.append('metadataHeaders', h));
const res = await gmailFetch(`${GMAIL_API}/messages/${id}?${params}`, UNITS.get);
if (!res.ok) throw new Error(`Gmail message fetch failed: ${res.status}`);
const json = await res.json();
const headers = {};
(json.payload?.headers || []).forEach((h) => { headers[h.name] = h.value; });
return {
id,
threadId: json.threadId,
from: headers.From || '(unknown sender)',
subject: headers.Subject || '(no subject)',
date: headers.Date || '',
snippet: json.snippet || '',
link: gmailLink(headers, json.threadId, id),
};
}

// Device-local cache of message summaries, keyed by message id. A message's
// headers, snippet and threadId never change, and a deleted message simply
// stops appearing in messages.list, so a stored summary can't go stale. Only
// the one metadata shape above is cached (fixed header list), hence one key;
// change that shape and bump the key. Every IDB failure falls back to a
// plain fetch. Bounded: the newest META_CACHE_MAX entries by usedAt are kept.
const META_KEY = 'gmail-meta-v1';
const META_CACHE_MAX = 3000;
let metaCache = null; // Map id -> { s: summary, usedAt }
let metaLoading = null;

async function loadMetaCache() {
if (metaCache) return metaCache;
if (!metaLoading) {
metaLoading = (async () => {
const map = new Map();
try {
const stored = await kvGet(META_KEY);
if (stored && typeof stored === 'object') {
for (const [id, e] of Object.entries(stored)) {
if (e && e.s && e.s.id === id) map.set(id, e);
}
}
} catch (e) { /* unreadable cache = empty cache */ }
metaCache = map;
return map;
})();
}
return metaLoading;
}

async function saveMetaCache(map) {
try {
if (map.size > META_CACHE_MAX) {
const keep = [...map.entries()].sort((a, b) => b[1].usedAt - a[1].usedAt).slice(0, META_CACHE_MAX);
map.clear();
keep.forEach(([id, e]) => map.set(id, e));
}
await kvSet(META_KEY, Object.fromEntries(map));
} catch (e) { /* cache is best-effort */ }
}

// Runs fn over items with at most `limit` in flight, so a big cold run
// doesn't fire hundreds of gets at once and trip Gmail's rate limit (403).
async function runPool(items, limit, fn) {
let next = 0;
const worker = async () => {
while (next < items.length) await fn(items[next++]);
};
await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// Turns one configured row into a Gmail query string. Returns null when
// there's nothing to search for, so an incomplete row is skipped rather
// than sent as an empty query — Gmail would read that as "everything".
function buildQuery(search) {
const value = String(search.value || '').trim();
let base;
switch (search.kind) {
case 'starred': base = 'is:starred'; break;
case 'from': base = value && `from:${value}`; break;
case 'to': base = value && `to:${value}`; break;
case 'subject': base = value && `subject:(${value})`; break;
case 'contains': base = value; break;
default: base = value; // raw Gmail query
}
if (!base) return null;
const days = Math.max(0, Number(search.maxDays) || 0);
return days > 0 ? `${base} newer_than:${days}d` : base;
}

// Runs each configured search and returns [{label, messages}] in the order
// they're listed. A message matching several rows appears only under the
// first — you control the order, so first-match-wins is predictable, and it
// keeps the panel from repeating the same email under three headings.
async function fetchMailSearches(searches, defaultCount) {
const runnable = (searches || [])
.map((s) => ({ search: s, query: buildQuery(s) }))
.filter((r) => r.query);

const results = await Promise.all(runnable.map(async ({ search, query }) => {
const limit = Math.max(1, Number(search.maxEvents) || Number(defaultCount) || 5);
// Fetched generously above `limit` -- js/features/mail.js hides any
// message already turned into a task/trip-leg/date-event in its own
// collapsed section, without it counting against this search's
// configured count. Gmail's own maxResults can't exclude specific ids
// server-side, so the only way an already-processed message doesn't
// silently crowd out a genuinely new one is fetching enough headroom
// that filtering some out at render time still leaves `limit` worth of
// actionable ones in the common case.
const fetchLimit = Math.ceil(limit * 1.5) + 5;
return { search, limit, ids: await searchMessageIds(query, fetchLimit) };
}));

const seen = new Set();
const sections = [];
for (const { search, limit, ids } of results) {
const unique = ids.filter((id) => !seen.has(id));
unique.forEach((id) => seen.add(id));
sections.push({ search, limit, ids: unique });
}

const allIds = sections.flatMap((s) => s.ids);
const summaries = {};
let cache = null;
try { cache = await loadMetaCache(); } catch (e) { /* fetch everything */ }
const now = Date.now();
const misses = [];
let quotaErr = null;
for (const id of allIds) {
const hit = cache && cache.get(id);
if (hit) { hit.usedAt = now; summaries[id] = { ...hit.s }; } else misses.push(id);
}
await runPool(misses, MAX_IN_FLIGHT, async (id) => {
try {
const s = await getMessageSummary(id);
summaries[id] = s;
if (cache) cache.set(id, { s: { ...s }, usedAt: now });
} catch (e) { if (e instanceof GmailQuotaError) quotaErr = quotaErr || e; /* else skip unreadable message */ }
});
if (cache && misses.length) await saveMetaCache(cache);
// Paused for quota with nothing to show: say so instead of returning an empty list as if no mail matched.
if (quotaErr && misses.every((id) => !summaries[id])) throw quotaErr;

return sections.map(({ search, limit, ids }) => ({
search,
limit,
messages: ids.map((id) => summaries[id]).filter(Boolean)
.sort((a, b) => new Date(b.date) - new Date(a.date)),
}));
}

// Gmail's API uses URL-safe base64 (- and _ instead of + and /), often
// without the trailing = padding a normal atob() needs. Returns raw bytes --
// base64UrlDecode below is the text-specific wrapper most callers actually
// want (a message body, an .ics file); an image/PDF attachment needs the
// bytes themselves, undecoded as text, so it gets this one directly.
function base64UrlDecodeBytes(data) {
const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
const binary = atob(padded);
const bytes = new Uint8Array(binary.length);
for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
return bytes;
}

function base64UrlDecode(data) {
return new TextDecoder('utf-8').decode(base64UrlDecodeBytes(data));
}

function stripHtml(html) {
const doc = new DOMParser().parseFromString(html, 'text/html');
return (doc.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

// Depth-first search through a (possibly multipart/nested) message payload
// for the first part of the given MIME type's raw base64 body data.
function findBodyPart(payload, mimeType) {
if (!payload) return null;
if (payload.mimeType === mimeType && payload.body?.data) return payload.body.data;
for (const part of payload.parts || []) {
const found = findBodyPart(part, mimeType);
if (found) return found;
}
return null;
}

function bodyTextFromPayload(payload) {
const plain = findBodyPart(payload, 'text/plain');
if (plain) return base64UrlDecode(plain);
const html = findBodyPart(payload, 'text/html');
if (html) return stripHtml(base64UrlDecode(html));
return '';
}

// Depth-first walk collecting every part that's a real attachment (inline
// or not -- a boarding-pass QR is often inline, a "Manage booking" PDF
// usually isn't, and this doesn't need to tell the two apart). `size` comes
// free with the metadata (no attachment fetch needed to know it), which is
// what lets js/features/mail.js's ticket-attachment heuristic filter before
// ever spending a byte on a tiny tracking-pixel image.
function findAttachmentParts(payload) {
if (!payload) return [];
const found = [];
if (payload.body?.attachmentId) {
// Content-ID is what an inline image in the HTML body points at
// (`<img src="cid:...">`) -- an e-ticket's QR code is almost always
// one of these rather than a plain attachment, so without it the
// reader can only list the file, never put it back where the sender
// meant it to appear. Gmail wraps the value in angle brackets.
const partHeaders = {};
(payload.headers || []).forEach((h) => { partHeaders[h.name.toLowerCase()] = h.value; });
const contentId = (partHeaders['content-id'] || '').replace(/^<|>$/g, '').trim();
found.push({
attachmentId: payload.body.attachmentId,
filename: payload.filename || '',
mimeType: payload.mimeType || '',
size: payload.body.size || 0,
contentId,
inline: /^inline/i.test(partHeaders['content-disposition'] || '') || !!contentId,
});
}
(payload.parts || []).forEach((part) => found.push(...findAttachmentParts(part)));
return found;
}

// The one rich per-message fetch every mail.js extraction flow (task, trip
// leg, date event) needs -- body text (for the AI fallback each already
// reads), the .ics calendar invite's text when one is attached (date-
// event's own ICS-first waterfall), and every attachment's metadata (so a
// caller can decide which ones look like a ticket/QR and fetch just those
// bytes via fetchMessageAttachmentBytes below). One format=full fetch
// serves all three, rather than three separate fetches of the same message.
// A message never changes once sent, so its full read is kept: each scan
// (cancellations, refunds, guest names, booking dates, party sizes...) used
// to fetch the same bodies again on every Sync, at 20 units each. In memory
// for the session (and shared by callers asking at once), and on this device
// in IndexedDB for the newest DETAIL_CACHE_MAX messages.
const DETAIL_PREFIX = 'gmail-full-v1:';
const DETAIL_INDEX_KEY = 'gmail-full-v1-index';
const DETAIL_CACHE_MAX = 600;
const detailMemo = new Map(); // id -> promise
let detailIndex = null; // Map id -> usedAt
let detailIndexSave = null;

async function loadDetailIndex() {
if (detailIndex) return detailIndex;
const map = new Map();
try {
const stored = await kvGet(DETAIL_INDEX_KEY);
if (stored && typeof stored === 'object') Object.entries(stored).forEach(([id, t]) => map.set(id, Number(t) || 0));
} catch (e) { /* empty cache */ }
detailIndex = detailIndex || map;
return detailIndex;
}

function saveDetailIndexSoon() {
if (detailIndexSave) return;
detailIndexSave = setTimeout(async () => {
detailIndexSave = null;
try {
if (detailIndex.size > DETAIL_CACHE_MAX) {
const drop = [...detailIndex.entries()].sort((a, b) => a[1] - b[1]).slice(0, detailIndex.size - DETAIL_CACHE_MAX);
for (const [id] of drop) { detailIndex.delete(id); await kvSet(DETAIL_PREFIX + id, null); }
}
await kvSet(DETAIL_INDEX_KEY, Object.fromEntries(detailIndex));
} catch (e) { /* best-effort */ }
}, 1500);
}

function getMessageDetail(id) {
if (detailMemo.has(id)) { stats.cacheHits++; return detailMemo.get(id); }
const promise = (async () => {
try {
const index = await loadDetailIndex();
if (index.has(id)) {
const stored = await kvGet(DETAIL_PREFIX + id);
if (stored && stored.id === id) { index.set(id, Date.now()); saveDetailIndexSoon(); stats.cacheHits++; return stored; }
}
} catch (e) { /* fall through to a fetch */ }
const detail = await getMessageDetailLive(id);
try {
await kvSet(DETAIL_PREFIX + id, detail);
(await loadDetailIndex()).set(id, Date.now());
saveDetailIndexSoon();
} catch (e) { /* best-effort */ }
return detail;
})();
detailMemo.set(id, promise);
promise.catch(() => detailMemo.delete(id)); // a failed read is retried next time
return promise;
}

async function getMessageDetailLive(id) {
const res = await gmailFetch(`${GMAIL_API}/messages/${id}?format=full`, UNITS.get);
if (!res.ok) throw new Error(`Gmail message fetch failed: ${res.status}`);
const json = await res.json();
const bodyText = bodyTextFromPayload(json.payload);
// The HTML part as sent, for the in-app reader (mailviewer.js) to show
// in a sandboxed frame. Separate from bodyText, which is deliberately
// stripped to plain text for the AI extractions -- they want words, the
// reader wants the layout the sender intended.
const htmlPart = findBodyPart(json.payload, 'text/html');
const bodyHtml = htmlPart ? base64UrlDecode(htmlPart) : '';
const headers = {};
(json.payload?.headers || []).forEach((h) => { headers[h.name.toLowerCase()] = h.value; });
const attachments = findAttachmentParts(json.payload);
const icsPart = attachments.find((a) => a.mimeType === 'text/calendar' || /\.ics$/i.test(a.filename || ''));
let icsText = null;
if (icsPart) {
try { icsText = new TextDecoder('utf-8').decode(await fetchMessageAttachmentBytes(id, icsPart.attachmentId)); }
catch (err) { /* attachment fetch failing shouldn't block the AI fallback */ }
}
return {
id, bodyText, bodyHtml, icsText, attachments,
from: headers.from || '', to: headers.to || '',
subject: headers.subject || '', date: headers.date || '',
// Gmail puts SENT only on mail this account sent itself; a forged From address can't earn it.
sentByMe: (json.labelIds || []).includes('SENT'),
};
}

// Raw bytes of one attachment, by the id findAttachmentParts/getMessageDetail
// already found -- a second Gmail call, since format=full never inlines
// attachment content itself, only its metadata.
async function fetchMessageAttachmentBytes(id, attachmentId) {
const res = await gmailFetch(`${GMAIL_API}/messages/${id}/attachments/${attachmentId}`, UNITS.attachment);
if (!res.ok) throw new Error(`Gmail attachment fetch failed: ${res.status}`);
const json = await res.json();
if (!json.data) throw new Error('Attachment had no data.');
return base64UrlDecodeBytes(json.data);
}


// ---- Sending (the one write in this file) ----------------------------------
// Everything above only reads. This is used by exactly one caller, the letting report's explicit "Send"
// button (js/features/lettingreport.js), and needs the opt-in gmail.send scope (hasGmailSend() in
// sync/googleauth.js); never call it without a confirm step that showed the recipient.
function bytesToBase64(bytes) {
let bin = '';
for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
return btoa(bin);
}
function utf8Base64(text) { return bytesToBase64(new TextEncoder().encode(text)); }
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n').trimEnd();
// A plain-text message with one attachment, as RFC 2822 text. `attachment` = { filename, mimeType, bytes: Uint8Array }.
function buildMimeMessage({ to, subject, body, attachment }) {
const boundary = `=_dash_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
const lines = [
`To: ${to}`,
`Subject: =?UTF-8?B?${utf8Base64(subject)}?=`,
'MIME-Version: 1.0',
`Content-Type: multipart/mixed; boundary="${boundary}"`,
'',
`--${boundary}`,
'Content-Type: text/plain; charset="UTF-8"',
'Content-Transfer-Encoding: base64',
'',
wrap76(utf8Base64(body)),
];
if (attachment) {
const name = attachment.filename.replace(/["\r\n\\]/g, '_');
lines.push(
`--${boundary}`,
`Content-Type: ${attachment.mimeType}; name="${name}"`,
'Content-Transfer-Encoding: base64',
`Content-Disposition: attachment; filename="${name}"`,
'',
wrap76(bytesToBase64(attachment.bytes)),
);
}
lines.push(`--${boundary}--`, '');
return lines.join('\r\n');
}
async function sendMessage(message) {
const mime = buildMimeMessage(message);
// The MIME text is pure ASCII (headers, base64 parts), so it goes straight through base64url.
const raw = btoa(mime).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const res = await gmailFetch(`${GMAIL_API}/messages/send`, UNITS.send, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({ raw }),
});
if (!res.ok) throw new Error(`Gmail send failed: ${res.status}`);
return res.json();
}

export { gmailQuotaStatus, GmailQuotaError, fetchMailSearches, buildQuery, getMessageDetail, fetchMessageAttachmentBytes, gmailLink, buildMimeMessage, sendMessage };
