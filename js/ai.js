// Calls the Anthropic Messages API directly from the browser using a key
// the user pastes into Settings (js/state.js keeps it in a device-local
// IndexedDB store that's never included in exports or synced anywhere).
// This only works because of the `anthropic-dangerous-direct-browser-access`
// header — normal server-side calls don't need it, but a client-only app
// with no backend does. See README for the tradeoffs.
import { getLocalSettings, setLocalSetting, data, queueSave } from './state.js';
import { fileToBase64, loadImage, cropThumbnailToBlob, hashFile, captureDateOf, betterCaptureDate, ensureBrowserReadableImage, todayStr } from './utils.js';
import { parseCacheGet, parseCachePut } from './db.js';
import { newRunId, logRun } from './airuns.js';

const API_URL = 'https://api.anthropic.com/v1/messages';
// Every model a feature is CONFIGURED to call: each model constant passes
// through useModel(), which records it here. The monthly model check judges
// "is there a newer model than the one in use" against this set rather than
// against usage history, which keeps listing a model for weeks after the
// last feature using it was moved off.
const MODELS_IN_USE = new Set();
function useModel(id) { MODELS_IN_USE.add(id); return id; }
function modelsInUse() { return new Set(MODELS_IN_USE); }
const DEFAULT_MODEL = useModel('claude-opus-5-5');

// Anthropic list prices in USD per million tokens, from
// https://platform.claude.com/docs/en/about-claude/pricing (checked
// 2026-12-22). Only ever used for the spend estimate shown in Settings --
// nothing functional depends on it, so a stale entry costs you an inaccurate
// number, not a broken feature. An unknown model shows tokens but no cost
// rather than guessing. Models nothing calls yet are listed so the monthly
// model check can compare rates.
const PRICES_PER_MTOK = {
'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
// Two rate cards: a prompt over 100K tokens (cached tokens included) is
// charged at the higher one. The media-recommendations flow can reach it.
'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, longOver: 100000, long: { input: 0.5, output: 2.5, cacheRead: 0.05 } },
// Kept: past months' usage log still has entries under the old model.
'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
'claude-haiku-4-5-20251001': { input: 1, output: 5, cacheRead: 0.1 },
};
// Web search is billed per search on top of tokens ($10 per 1,000). Web fetch
// has no fee of its own.
const WEB_SEARCH_USD = 0.01;

// What one call cost, split in two: `base` is plain input + output at the
// ordinary rate (what the calls/input/output counters alone can reproduce),
// `extra` is everything they can't: cached tokens, search fees and the
// long-prompt rate. Null when the model has no price on file.
function costOfCall(model, usage) {
const u = usage || {};
const input = u.input_tokens || 0;
const output = u.output_tokens || 0;
const cacheRead = u.cache_read_input_tokens || 0;
const cacheWrite = u.cache_creation_input_tokens || 0;
const write1h = Math.min(cacheWrite, (u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0);
const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
const price = PRICES_PER_MTOK[model];
if (!price) return { base: null, extra: null, cacheRead, cacheWrite, searches };
const base = (input * price.input + output * price.output) / 1e6;
const rate = price.longOver && input + cacheRead + cacheWrite > price.longOver ? price.long : price;
const full = (input * rate.input + output * rate.output + cacheRead * rate.cacheRead
+ (cacheWrite - write1h) * rate.input * 1.25 + write1h * rate.input * 2) / 1e6 + searches * WEB_SEARCH_USD;
return { base, extra: full - base, cacheRead, cacheWrite, searches };
}

// Adds one call's extras to a running {cost, searches, cacheRead, cacheWrite}.
function addExtras(prev, c) {
const p = prev || {};
return {
cost: (p.cost || 0) + (c.extra || 0),
searches: (p.searches || 0) + c.searches,
cacheRead: (p.cacheRead || 0) + c.cacheRead,
cacheWrite: (p.cacheWrite || 0) + c.cacheWrite,
};
}
const hasExtras = (c) => !!(c.extra || c.searches || c.cacheRead || c.cacheWrite);

// Effort to ask for when a caller names none. Older models default to "high";
// Opus from 5.5 and Sonnet from 5.6 default to "medium", so moving a feature
// to one would quietly make its answers shallower. Asking for "high" there
// keeps the depth every caller was tuned on. '' = send nothing (the model's
// own default is already "high", or, like Haiku 4.5, it rejects the setting).
function defaultEffort(model) {
const m = /^claude-(opus|sonnet)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(String(model || ''));
if (!m) return '';
const rank = Number(m[2]) * 100 + Number(m[3] || 0);
return rank >= (m[1] === 'opus' ? 505 : 506) ? 'high' : '';
}

// Claude's vision API only accepts an EXACT match against these four MIME
// strings — a browser's own Blob/File.type can carry extra parameters
// (e.g. "image/webp;charset=binary") or a non-standard variant
// ("image/jpg") that look right but fail the API's strict check with a
// 400. Confirmed live: a Tinder-fetched webp failed AI photo comparison
// with exactly that error. Strips parameters and normalises known
// variants rather than trusting a blob's raw type string directly.
const ANTHROPIC_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
function normalizeImageMediaType(type) {
const base = String(type || '').split(';')[0].trim().toLowerCase();
if (ANTHROPIC_IMAGE_TYPES.has(base)) return base;
if (base === 'image/jpg') return 'image/jpeg';
return 'image/jpeg';
}

function currentMonthKey() { return new Date().toISOString().slice(0, 7); }

// null for a model with no price on file -- callers show that as unknown
// rather than guessing, same rule as the spend estimate itself.
function priceFor(model) { return PRICES_PER_MTOK[model] || null; }

// Usage is bucketed by month, then by purpose+model, so Settings can show
// "photo import cost this much, nudges cost that much" and price each at the
// right rate. Stored in device-local settings (never exported or synced) —
// it describes this device's API spend, not your dashboard data.
async function recordUsage(purpose, model, usage) {
if (!usage) return;
const month = currentMonthKey();
const settings = await getLocalSettings();
const all = { ...(settings.apiUsage || {}) };
const monthEntry = { ...(all[month] || {}) };
const key = `${purpose}|${model}`;
const prev = monthEntry[key] || { calls: 0, input: 0, output: 0 };
const c = costOfCall(model, usage);
const extras = hasExtras(c) ? addExtras(prev.extras, c) : prev.extras;
monthEntry[key] = {
calls: prev.calls + 1,
input: prev.input + (usage.input_tokens || 0),
output: prev.output + (usage.output_tokens || 0),
...(extras ? { extras } : {}),
};
all[month] = monthEntry;
await setLocalSetting('apiUsage', all);
pushUsageToSynced(month, purpose, model, usage);
}

// Synced, cross-device counterpart to the per-device log just above --
// each real call pushes its OWN tokens straight into
// data.claudeApiSpend.months[month], merged additively (never
// overwritten), so two devices' calls both land correctly instead of
// racing to overwrite each other's running total. No delta-snapshot
// bookkeeping needed: this runs exactly once per real call, the same
// place the per-device log above already records it, so there's
// nothing to double-count on a repeat save.
function pushUsageToSynced(month, purpose, model, usage) {
if (!data.claudeApiSpend || typeof data.claudeApiSpend !== 'object') return;
if (!data.claudeApiSpend.months || typeof data.claudeApiSpend.months !== 'object') data.claudeApiSpend.months = {};
const months = data.claudeApiSpend.months;
const prev = months[month] || { calls: 0, input: 0, output: 0, cost: 0 };
const inputTokens = usage.input_tokens || 0;
const outputTokens = usage.output_tokens || 0;
const c = costOfCall(model, usage);
const callCost = (c.base || 0) + (c.extra || 0);
// Per purpose+model, same key as the device-local log, so the
// itemised table can be all-devices too. Months written before this
// existed have totals but no byKey; summarizeSyncedUsage reports the
// gap as "earlier, not itemised".
const byKey = { ...(prev.byKey || {}) };
const key = `${purpose}|${model}`;
const kPrev = byKey[key] || { calls: 0, input: 0, output: 0 };
byKey[key] = { calls: kPrev.calls + 1, input: kPrev.input + inputTokens, output: kPrev.output + outputTokens };
months[month] = {
calls: prev.calls + 1,
input: prev.input + inputTokens,
output: prev.output + outputTokens,
cost: prev.cost + callCost,
byKey,
};
// Beside `months`, not inside it: a device still on an older build rewrites
// a month's entry with only the fields it knows, which would drop these.
if (hasExtras(c)) {
const spend = data.claudeApiSpend;
if (!spend.extras || typeof spend.extras !== 'object') spend.extras = {};
const mine = { ...(spend.extras[month] || {}) };
mine[key] = addExtras(mine[key], c);
spend.extras[month] = mine;
}
// Rolling 12 months -- drop anything older so this never grows unbounded.
const cutoff = new Date();
cutoff.setMonth(cutoff.getMonth() - 12);
const cutoffKey = cutoff.toISOString().slice(0, 7);
[months, data.claudeApiSpend.extras || {}].forEach((o) => Object.keys(o).forEach((k) => { if (k < cutoffKey) delete o[k]; }));
data.claudeApiSpend.lastDeviceUpdateAt = new Date().toISOString();
queueSave();
}

// One display row from a counter entry plus its extras (either may be old and
// lack them). `searches` and `cached` are for showing, `cost` includes both.
function usageRow(key, v, extras) {
const [purpose, model] = key.split('|');
const x = extras || {};
const price = PRICES_PER_MTOK[model];
const cost = price ? (v.input * price.input + v.output * price.output) / 1e6 + (x.cost || 0) : null;
return { purpose, model, calls: v.calls, input: v.input, output: v.output, searches: x.searches || 0, cached: (x.cacheRead || 0) + (x.cacheWrite || 0), cost };
}

// Rolls the stored buckets for one month into display rows plus a total.
// `cost` is null for a model missing from PRICES_PER_MTOK, which the caller
// renders as "—" rather than as $0.
function summarizeUsage(apiUsage, month) {
const entry = (apiUsage || {})[month] || {};
let totalCost = 0;
let anyUnpriced = false;
const rows = Object.entries(entry).map(([key, v]) => {
const row = usageRow(key, v, v.extras);
if (row.cost === null) anyUnpriced = true; else totalCost += row.cost;
return row;
}).sort((a, b) => (b.cost || 0) - (a.cost || 0));
return { rows, totalCost, anyUnpriced };
}

// The all-devices counterpart of summarizeUsage: same row shape, from the
// synced month entry. Anything counted before itemising began (or by a
// device not yet updated) is the difference between the month's totals and
// the itemised rows, shown as one honest "earlier" row rather than dropped.
function summarizeSyncedUsage(claudeApiSpend, month) {
const entry = ((claudeApiSpend && claudeApiSpend.months) || {})[month];
if (!entry) return null;
const extras = (claudeApiSpend.extras || {})[month] || {};
let itemCost = 0;
let anyUnpriced = false;
const sums = { calls: 0, input: 0, output: 0 };
const rows = Object.entries(entry.byKey || {}).map(([key, v]) => {
const row = usageRow(key, v, extras[key]);
if (row.cost === null) anyUnpriced = true; else itemCost += row.cost;
sums.calls += v.calls; sums.input += v.input; sums.output += v.output;
return row;
}).sort((a, b) => (b.cost || 0) - (a.cost || 0));
const rest = { calls: (entry.calls || 0) - sums.calls, input: (entry.input || 0) - sums.input, output: (entry.output || 0) - sums.output, cost: (entry.cost || 0) - itemCost };
if (rest.calls > 0) rows.push({ purpose: 'Earlier, not itemised', model: '', calls: rest.calls, input: Math.max(rest.input, 0), output: Math.max(rest.output, 0), cost: Math.max(rest.cost, 0) });
return { rows, totalCost: entry.cost || 0, totalCalls: entry.calls || 0, anyUnpriced };
}

// Rolls up the synced, cross-device data.claudeApiSpend into one total --
// the "all devices, last 12 months" figure Settings shows alongside the
// per-device current-month breakdown summarizeUsage already produces.
function summarizeClaudeApiSpend(claudeApiSpend) {
const months = (claudeApiSpend && claudeApiSpend.months) || {};
const entries = Object.values(months);
return {
totalCost: entries.reduce((sum, m) => sum + (m.cost || 0), 0),
totalCalls: entries.reduce((sum, m) => sum + (m.calls || 0), 0),
monthCount: entries.length,
};
}

class MissingKeyError extends Error {
constructor() { super('No Anthropic API key set. Add one in Settings.'); this.name = 'MissingKeyError'; }
}

// A screenshot with more people/fields than expected can make the response
// hit max_tokens mid-array — the model wrote valid JSON for the first N
// entries and got cut off starting the (N+1)th. Rather than fail the whole
// import, find the longest prefix of complete top-level array elements and
// parse just that, so "found 20, screenshot had 24" beats "found nothing."
// Tracks string/escape state so a `}` or `,` inside a name string (or a
// bounding-box object) doesn't get mistaken for a top-level boundary.
function salvageArrayPrefix(text) {
if (text[0] !== '[') return null;
let depth = 0;
let inString = false;
let escape = false;
const cutPoints = [];
for (let i = 0; i < text.length; i++) {
const ch = text[i];
if (inString) {
if (escape) escape = false;
else if (ch === '\\') escape = true;
else if (ch === '"') inString = false;
continue;
}
if (ch === '"') { inString = true; continue; }
if (ch === '{' || ch === '[') depth++;
else if (ch === '}' || ch === ']') {
depth--;
if (depth === 1 && ch === '}') cutPoints.push(i + 1);
}
}
for (let i = cutPoints.length - 1; i >= 0; i--) {
try { return JSON.parse(text.slice(0, cutPoints[i]) + ']'); } catch (e) { /* try an earlier cut point */ }
}
return null;
}

// Pulls the first balanced {...} or [...] out of a string. Claude is told
// to respond with ONLY JSON, but "only" is a request, not a guarantee — a
// stray "Here's what I found:" before the JSON, or a trailing caveat after
// it, is enough to break a bare JSON.parse. This is more forgiving than
// stripping markdown fences alone. Returns { data, truncated }.
function extractJson(text) {
const trimmed = text.trim();
try { return { data: JSON.parse(trimmed), truncated: false }; } catch (e) { /* fall through */ }
const stripped = trimmed.replace(/```json|```/g, '').trim();
try { return { data: JSON.parse(stripped), truncated: false }; } catch (e) { /* fall through */ }
const start = stripped.search(/[[{]/);
if (start !== -1) {
const opener = stripped[start];
const closer = opener === '{' ? '}' : ']';
const end = stripped.lastIndexOf(closer);
if (end !== -1 && end > start) {
try { return { data: JSON.parse(stripped.slice(start, end + 1)), truncated: false }; } catch (e) { /* fall through */ }
}
const salvaged = salvageArrayPrefix(stripped.slice(start));
if (salvaged) return { data: salvaged, truncated: true };
}
throw new Error(`Response wasn't JSON: ${stripped.slice(0, 200)}`);
}

async function callAnthropic(content, maxTokens, modelOverride, purpose, tools, effort) {
const settings = await getLocalSettings();
const apiKey = (settings.anthropicApiKey || '').trim();
if (!apiKey) throw new MissingKeyError();
const model = modelOverride || settings.anthropicModel || DEFAULT_MODEL;
const effortToSend = effort || defaultEffort(model);
// Every call is logged (js/airuns.js) with what was sent and what came back,
// so a flow can be rated and its inputs replayed on a newer model. Logging
// only queues; it can never fail or slow the call itself.
const run = { id: newRunId(), flow: purpose || 'other', model, effort: effortToSend, maxTokens: maxTokens || 1500, tools: tools || null, content };
const startedAt = performance.now();
const logFailure = (message, extra = {}) => logRun({ ...run, ...extra, ms: performance.now() - startedAt, error: String(message || 'failed').slice(0, 500) });

// No call here used to have any time limit, so a stalled one left "Reading…"
// on screen forever. Web-search calls legitimately run for minutes; plain
// extraction should not.
const timeoutMs = tools ? 240000 : 90000;
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), timeoutMs);
let res;
try {
res = await fetch(API_URL, {
method: 'POST',
signal: controller.signal,
headers: {
'content-type': 'application/json',
'x-api-key': apiKey,
'anthropic-version': '2023-06-01',
'anthropic-dangerous-direct-browser-access': 'true',
},
body: JSON.stringify({
model,
max_tokens: maxTokens || 1500,
messages: [{ role: 'user', content }],
...(tools ? { tools } : {}),
// Confirmed against Anthropic's docs: Sonnet 5 defaults to "high"
// effort with no `thinking` param needed to trigger it -- "at higher
// effort levels, Claude thinks on most requests and at greater
// length; at lower levels, it can skip thinking entirely for simpler
// problems." That thinking counts against max_tokens the same as the
// real answer, which is exactly what starved a wellness extraction of
// any room for its JSON (see WELLNESS_MAX_TOKENS's own comment).
// Callers doing plain structured extraction (not open-ended
// reasoning) pass 'low' here so the model skips thinking rather than
// silently eating the token budget on a task that doesn't need it.
// When the caller names none, see defaultEffort above.
...(effortToSend ? { output_config: { effort: effortToSend } } : {}),
}),
});
} catch (networkErr) {
clearTimeout(timer);
logFailure(networkErr && networkErr.name === 'AbortError' ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `network: ${networkErr && networkErr.message}`);
if (networkErr && networkErr.name === 'AbortError') {
throw new Error(`The AI didn't answer within ${Math.round(timeoutMs / 1000)}s, so the request was stopped. Try again.`);
}
// fetch() throws (not a rejected .ok) on DNS failure, offline, or a CORS
// rejection — surface that distinctly since "couldn't read the image"
// would be a misleading diagnosis for a connectivity problem.
console.error('Anthropic API request failed before a response was received:', networkErr);
throw new Error(`Network error calling the Anthropic API: ${networkErr.message}`);
}

if (!res.ok) {
const body = await res.text().catch(() => '');
clearTimeout(timer);
console.error(`Anthropic API error ${res.status}:`, body);
let detail = body;
try { detail = JSON.parse(body).error?.message || body; } catch (e) { /* not JSON, use as-is */ }
logFailure(`HTTP ${res.status}: ${detail.slice(0, 300)}`);
// The two money stops read like faults otherwise; nothing is broken and
// retrying won't help.
if (/API usage limits/i.test(detail) || /enforced_spend_limit/i.test(body)) {
throw new Error('Anthropic spend limit reached, so AI features are paused. Raise it at platform.claude.com/spending/spend-limits, or wait for it to reset.');
}
if (/credit balance is too low/i.test(detail)) {
throw new Error('Anthropic API credit has run out, so AI features are paused. Top up in the Claude Console, under Billing.');
}
throw new Error(`Anthropic API error ${res.status}: ${detail.slice(0, 300)}`);
}
let result;
try {
result = await res.json();
} catch (bodyErr) {
if (bodyErr && bodyErr.name === 'AbortError') throw new Error(`The AI didn't finish answering within ${Math.round(timeoutMs / 1000)}s, so the request was stopped. Try again.`);
throw bodyErr;
} finally {
clearTimeout(timer);
}
// Record before parsing: the call was billed whether or not the JSON that
// came back turns out to be usable, so a parse failure shouldn't quietly
// under-report spend.
await recordUsage(purpose || 'other', model, result.usage);
if (result.stop_reason === 'max_tokens') {
console.warn('Response was truncated at max_tokens — the JSON may be incomplete.', result);
}
// A server-executed tool (like web_search) runs inside this same response —
// no client-side loop needed — but it interleaves non-text tool-use/result
// blocks with one or more text blocks, so the final answer isn't always the
// single text block a plain call would have. Concatenating every text block
// gets the full answer regardless of how many search rounds it took.
const text = tools
? (result.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
: ((result.content || []).find((b) => b.type === 'text') || {}).text;
// Every current model can decline like this (an ordinary HTTP 200, no
// error) -- a bare "No text in response" would
// have been genuinely misleading here, since nothing actually broke.
const runResult = { stopReason: result.stop_reason || '', usage: result.usage, responseText: text || null };
if (!text && result.stop_reason === 'refusal') {
const category = (result.stop_details && result.stop_details.category) || 'unspecified';
logFailure(`refusal (${category})`, runResult);
throw new Error(`Claude declined this request (${category}) rather than erroring — try different wording or content.`);
}
if (!text) {
// A bare "No text in response" told a user nothing actionable when this
// fired for real (a wellness screenshot that should have parsed fine) --
// stop_reason and what block types actually came back are the two things
// that explain WHY, so both the console and the thrown message (which
// callers surface straight to the user) now carry them.
const blockTypes = (result.content || []).map((b) => b.type).join(', ') || 'none';
console.error('Anthropic response had no text block:', result);
logFailure(`no text (stop_reason ${result.stop_reason || 'unknown'}, content ${blockTypes})`, runResult);
throw new Error(`No text in response (stop_reason: ${result.stop_reason || 'unknown'}, content: ${blockTypes})`);
}
try {
const parsed = extractJson(text);
logRun({ ...run, ...runResult, parsed: parsed.data, truncated: parsed.truncated, ms: performance.now() - startedAt });
// runId lets the screen that uses this answer record what you did with it.
return { ...parsed, runId: run.id };
} catch (parseErr) {
logFailure(`unparseable response${result.stop_reason === 'max_tokens' ? ' (cut off at max_tokens)' : ''}`, runResult);
console.error('Could not parse JSON from Claude response:', text);
// Confirmed live: a wellness extraction failed with a raw "Response
// wasn't JSON" dump of a cut-off object -- the real cause (hit
// max_tokens before the closing brace) was buried in a console.warn
// several lines above stop_reason==='max_tokens', not in the error the
// user actually saw. Object responses can't be salvaged the way
// extractJson's salvageArrayPrefix repairs a cut-off array, so this is
// the one place that can name the real cause plainly instead of dumping
// unparseable text at whoever's reading the error message.
if (result.stop_reason === 'max_tokens') {
throw new Error(`Response was cut off at the ${maxTokens || 1500}-token limit before it finished — try again, or this call may need a higher limit.`);
}
throw parseErr;
}
}

// purpose: 'Photo import: …', so each screenshot type is costed and rated on
// its own. All of them used to be logged as plain "Photo import".
async function callVision(base64, mediaType, promptText, maxTokens, modelOverride, effort, purpose = 'Photo import') {
return callAnthropic([
{ type: 'image', source: { type: 'base64', media_type: normalizeImageMediaType(mediaType), data: base64 } },
{ type: 'text', text: promptText },
], maxTokens, modelOverride || null, purpose, null, effort);
}

// Text-only Claude call, no image — used for reasoning-over-JSON tasks like
// ranking nudges. modelOverride lets a cheap/fast task (like ranking) skip
// past the user's chosen vision model without touching their Settings.
async function callTextJson(promptText, maxTokens, modelOverride, purpose, effort) {
return callAnthropic([{ type: 'text', text: promptText }], maxTokens, modelOverride, purpose || 'other', null, effort);
}

// maxTokens defaults are generous on purpose: output tokens are cheap
// relative to the cost of a screenshot import silently failing because a
// busy matches list didn't fit. A long scrolling screenshot can cost far
// more per person than a compact grid (more scroll positions, longer names/
// bios in view), so this is sized well above the typical case rather than
// the average one; if a screenshot still overflows it, the caller gets back
// whichever prefix parsed and a `truncated: true` flag instead of an error.
const MATCHES_MAX_TOKENS = 16000;
const PROFILE_MAX_TOKENS = 3000;
// Explicitly locked rather than left to inherit settings.anthropicModel/
// DEFAULT_MODEL (Opus 5.5) -- reading a profile's stats/bio and drawing photo
// bounding boxes is structured extraction, not a task that benefits from
// Opus-tier reasoning, and Haiku undersells accuracy on the nuanced bits
// (height written as "5'7\"" vs "170cm", a bio that needs summarising).
// Sonnet 5 is the deliberate middle tier for this job. Now banded for long
// profile screenshots (see safeBandHeight below), so this runs more than
// once per import -- worth pricing right, not just inheriting the user's
// chosen default.
const PROFILE_PARSE_MODEL = useModel('claude-sonnet-5-5');
// Escalation for an image too tall for one standard-tier band. Chosen when
// only Opus was thought to have the larger image budget; Anthropic's docs say
// Sonnet 5 and later have it too (see VISION_TIER_STANDARD), so this could
// move to Sonnet once a side-by-side test shows the same quality.
const PROFILE_PARSE_MODEL_TALL = useModel('claude-opus-5-5');
// Bumped whenever profilePrompt()'s requested fields change. The rich-parse
// cache is keyed on this alongside the image hash -- without it, re-parsing
// the exact same screenshot after a prompt change (a genuinely common thing
// to do while testing a fix) silently serves the OLD cached result forever,
// since nothing else about the cache key ever changes. Confirmed live:
// re-uploading the same screenshot twice after adding new fields to the
// prompt kept returning the pre-change result with no error or indication
// why nothing was different.
const PROFILE_SCHEMA_VERSION = 11;

// A vision model estimating bounding-box coordinates has no pixel grid to
// anchor against, so a raw absolute-position guess drifts the further down
// a long image it's looking (observed: roughly half an avatar's diameter
// off by ~26 rows into a long Tinder screenshot). The main fix is in the
// prompt below — anchoring each avatar box to that row's name text instead
// of guessing an absolute position. Banding is a secondary safety net,
// but a band that's too tall carries its own accuracy cost -- see
// safeBandHeight below.
//
// Confirmed live against Anthropic's current vision docs (2026-08-25):
// the standard resolution tier caps an image at a 1568px long edge AND a
// 1568-visual-token budget (28x28px patches); anything past either limit
// is silently downscaled server-side before the model reads it. A fixed
// 4000px band height was well past that on the long edge alone -- for a
// real 540-wide, 8712-tall profile screenshot (a Bumble profile,
// root-caused from the actual file rather than guessed at), each 4000px
// band was getting downscaled to roughly 210px wide, past where already-
// small profile text stays legible. That screenshot came back with the
// wrong age and almost every other field empty. safeBandHeight computes
// the tallest band THIS image's actual width can carry at native
// resolution, so bands are only as tall as they can be without triggering
// any server-side downscale, rather than a single guessed constant.
//
// These numbers are the older, smaller tier. Corrected 2026-12-22: the vision
// docs put "Claude 4.7 and later models" on the high-resolution tier below,
// and Anthropic's model guide names Sonnet 5 as the first Sonnet with it. So
// standard-tier bands are safe but smaller (and more numerous) than needed.
// Left as they are until a side-by-side test, because band size changes what
// the model sees.
const VISION_TIER_STANDARD = { longEdge: 1568, maxTokens: 1568 };
// The high-resolution tier: Opus from 4.7, Sonnet from 5. Used today only
// for a too-tall profile screenshot, in extractProfileBandsFromFile.
const VISION_TIER_HIGH_RES = { longEdge: 2576, maxTokens: 4784 };
const VISION_PATCH = 28;
function safeBandHeight(width, tier) {
const patchesW = Math.max(1, Math.ceil(width / VISION_PATCH));
const maxPatchesH = Math.max(1, Math.floor(tier.maxTokens / patchesW));
return Math.min(tier.longEdge, maxPatchesH * VISION_PATCH);
}
// Widened from a fixed 220 -- that was sized for avatar-row drift on
// matches lists, but a profile's bio/prompt-answer text widget is taller
// than an avatar row (often 300-500px). A widget straddling the boundary
// without fitting fully inside the overlap gets a partial view in BOTH
// adjacent bands, and each now correctly declines to guess-complete a
// partial read (see profilePrompt's isBand text-skip instruction) -- so
// instead of a duplicate, it goes missing from both. A wider overlap
// makes it more likely any single widget lands fully inside the shared
// zone. Capped to a fraction of the actual band height in planBands
// below, since bands are now often much shorter than the old fixed 4000px
// -- an uncapped 500px overlap against, say, a 1120px band would waste
// nearly half of it re-covering the same content.
const BAND_OVERLAP = 500;

function matchesPrompt(isBand, app) {
return `This is a screenshot of ${app ? `the ${app} app's` : 'a dating app'} matches or chat list`
+ (isBand ? ', showing one vertical section of a longer scrolling screenshot' : '')
+ '. For each distinct person visible, return their display name, their age if shown next to the name, a tight bounding box around ONLY their small circular avatar photo (not the name, text, or row background) as fractions of THIS IMAGE (0 to 1, top-left origin, keys x,y,w,h), and their stage: "Matched" if they appear in a row of just avatars with no message preview (e.g. a "New Matches" strip) — meaning you haven\'t started chatting; "Chatting in app" if their row shows a message preview/snippet or timestamp of a conversation, meaning you\'re already messaging.'
+ ' Estimate each avatar box relative to that row\'s name text rather than guessing its absolute position on the page: first locate the name you just read, then place the box immediately next to it (usually to its left) with the box\'s vertical center matching the name text\'s vertical center — anchoring to the name you\'re already reading is far more reliable than an independent guess at where a row falls in a long, uniform list. The box should be a tight square around just the circle — err on the side of too small rather than too large, since a box that\'s too tall will bleed into the next row.'
+ (isBand ? ' If a row is cut off at the very top or very bottom edge of this image (less than half the avatar visible), SKIP it entirely — it is fully visible in an adjacent section and will be captured there instead.' : '')
+ ' Return ONLY a JSON array, no other text, no markdown fences. Example: [{"name":"Alex","age":"29","stage":"Chatting in app","bbox":{"x":0.05,"y":0.12,"w":0.09,"h":0.09}}]. Use null for age or bbox if not visible or unsure, and use "Matched" for stage if you can\'t tell. If no people are visible, return [].';
}

// [{ y0, h }, ...] in source-image pixels. A single band covering the whole
// image when it's already short, so typical screenshots take the same one
// unsliced path as before. Band height is derived from the image's own
// width (see safeBandHeight) rather than a fixed constant, so a band is
// never taller than what THIS image's width can carry without the API
// silently downscaling it.
function planBands(totalWidth, totalHeight, tier) {
const targetHeight = safeBandHeight(totalWidth, tier);
if (totalHeight <= targetHeight * 1.3) return [{ y0: 0, h: totalHeight }];
const overlap = Math.min(BAND_OVERLAP, Math.floor(targetHeight * 0.25));
const bands = [];
let y0 = 0;
while (y0 < totalHeight) {
const h = Math.min(targetHeight, totalHeight - y0);
bands.push({ y0, h });
if (y0 + h >= totalHeight) break;
y0 += targetHeight - overlap;
}
return bands;
}

function sliceToBase64(img, y0, h) {
return new Promise((resolve, reject) => {
const canvas = document.createElement('canvas');
canvas.width = img.naturalWidth;
canvas.height = h;
canvas.getContext('2d').drawImage(img, 0, y0, img.naturalWidth, h, 0, 0, img.naturalWidth, h);
canvas.toBlob(async (blob) => {
if (!blob) { reject(new Error('Could not slice image band')); return; }
resolve((await fileToBase64(blob)));
}, 'image/png');
});
}

// Two bands overlap on purpose (see BAND_OVERLAP above), so a row fully
// inside the overlap zone can legitimately come back from both bands
// intact. Same name + near-identical translated y position is treated as
// the same person; the first occurrence (from the earlier band) wins.
function dedupeByNameAndPosition(list) {
const out = [];
for (const r of list) {
const dupe = out.some((o) => o.name && r.name
&& o.name.trim().toLowerCase() === String(r.name).trim().toLowerCase()
&& o.bbox && r.bbox && Math.abs(o.bbox.y - r.bbox.y) < 0.03);
if (!dupe) out.push(r);
}
return out;
}

// Screenshot of a matches/chat list — many small avatars + names. Long
// screenshots are sliced into overlapping bands (see planBands) so bounding
// boxes stay accurate; each band is a separate, independent vision call.
async function extractMatchesFromScreenshot(file, app) {
file = await ensureBrowserReadableImage(file);
const base64 = await fileToBase64(file);
const mediaType = file.type || 'image/png';
const dataUrl = `data:${mediaType};base64,${base64}`;
const img = await loadImage(dataUrl);
// Standard tier, not the escalate-to-Opus treatment extractProfileFrom
// Screenshot gets -- this path sends no modelOverride to callVision, so
// it resolves to whatever the user has set as their default model in
// Settings (falling back to DEFAULT_MODEL). Standard-tier band sizing is
// always a safe floor regardless of which model that ends up being: a
// high-res-eligible model just gets more bands than it strictly needs,
// never smaller-than-safe ones.
const bands = planBands(img.naturalWidth, img.naturalHeight, VISION_TIER_STANDARD);
const isBanded = bands.length > 1;

const settled = await Promise.allSettled(bands.map(async (band) => {
const bandBase64 = isBanded ? await sliceToBase64(img, band.y0, band.h) : base64;
const bandMediaType = isBanded ? 'image/png' : mediaType;
const { data: raw, truncated } = await callVision(bandBase64, bandMediaType, matchesPrompt(isBanded, app), MATCHES_MAX_TOKENS, null, undefined, 'Photo import: matches list');
if (!Array.isArray(raw)) return { people: [], truncated: false };
const people = raw.filter((r) => r.bbox).map((r) => ({
...r,
bbox: { x: r.bbox.x, y: (band.y0 + r.bbox.y * band.h) / img.naturalHeight, w: r.bbox.w, h: (r.bbox.h * band.h) / img.naturalHeight },
})).concat(raw.filter((r) => !r.bbox));
return { people, truncated };
}));

const people = [];
let truncated = false;
settled.forEach((result, i) => {
if (result.status === 'fulfilled') {
people.push(...result.value.people);
truncated = truncated || result.value.truncated;
} else {
console.error(`Screenshot band ${i + 1}/${bands.length} failed:`, result.reason);
}
});
if (settled.every((r) => r.status === 'rejected')) throw settled[0].reason;

const merged = isBanded ? dedupeByNameAndPosition(people) : people;
const candidates = [];
for (const r of merged) {
const photoBlob = await cropThumbnailToBlob(img, r.bbox);
candidates.push({ name: r.name || '', age: r.age || '', stage: r.stage === 'Chatting in app' ? 'Chatting in app' : 'Matched', photoBlob });
}
return { candidates, truncated };
}

// The cheap first pass. Reads only enough to decide who a screenshot is
// about and whether it's worth a full parse — a small fast model and a tiny
// token budget, so scanning a whole album costs a fraction of a penny rather
// than a full profile extraction each.
//
// Cached by a hash of the image bytes, so re-reviewing the same album never
// bills twice for the same photo.
const QUICK_SCAN_MODEL = useModel('claude-haiku-5-5');
// Was 400 under Haiku 4.5, which never thought unless asked. Haiku 5.5
// thinks adaptively by default and that counts against max_tokens, so a
// cap this tight risked the exact failure model-migration.md warns about
// -- a response cut off mid-thought before any JSON text. 'low' effort
// (added below) keeps actual spend close to before; this is headroom,
// not an expected cost increase.
const QUICK_SCAN_MAX_TOKENS = 600;

async function quickScanScreenshot(file, app) {
file = await ensureBrowserReadableImage(file);
const hash = await hashFile(file);
const cached = await parseCacheGet(hash, 'quick');
// Keep whichever showing of this image carried the better-evidenced date —
// a renamed copy falling back to its download date must not overwrite an
// EXIF or filename date recorded earlier.
const captured = betterCaptureDate(await captureDateOf(file), cached && cached.captured);
if (cached) {
if ((captured || {}).source !== (cached.captured || {}).source) {
await parseCachePut(hash, 'quick', { ...cached, captured });
}
return { ...cached.result, hash, captureDate: (captured || {}).date || '', fromCache: true };
}

const base64 = await fileToBase64(file);
const mediaType = file.type || 'image/png';
const prompt = `This is a screenshot from ${app || 'a dating app'}. Identify ONLY the following, quickly and cheaply — do not describe anything else. Return ONLY a JSON object, no other text, no markdown fences:
{"name":"", "age":"", "kind":"profile|matches|chat|other", "richness":"rich|thin"}
- name: the person's display name if one is clearly visible, else "".
- age: their age if shown as a number next to the name, else "".
- kind: "profile" for a single person's profile page, "matches" for a list of several people, "chat" for a conversation, "other" for anything else.
- richness: "rich" if the screenshot shows substantial profile detail worth extracting later (bio, job, height, education, prompts); "thin" if it is mostly just a photo, a name, or a chat.`;

const { data: raw } = await callAnthropic(
[
{ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
{ type: 'text', text: prompt },
],
QUICK_SCAN_MAX_TOKENS,
QUICK_SCAN_MODEL,
'Photo quick scan',
null,
'low',
);
const result = {
name: raw.name || '',
age: raw.age || '',
kind: raw.kind || 'other',
richness: raw.richness === 'rich' ? 'rich' : 'thin',
};
await parseCachePut(hash, 'quick', { result, model: QUICK_SCAN_MODEL, captured });
return { ...result, hash, captureDate: (captured || {}).date || '', fromCache: false };
}

// Looks for a single hand-drawn or highlighted capital letter marked
// somewhere in a shared photo -- captureinbox.js's own capture-routing
// step (see captureOutcomes.js's matchCaptureRule), same cost tier as
// quickScanScreenshot above and only ever called when every cheaper,
// filename-based signal has already come up empty. Same
// hash/cache/model pattern as quickScanScreenshot, so a re-share of the
// identical image never pays for a second call.
async function scanForCaptureMarker(file) {
file = await ensureBrowserReadableImage(file);
const hash = await hashFile(file);
const cached = await parseCacheGet(hash, 'marker');
if (cached) return cached.result;

const base64 = await fileToBase64(file);
const mediaType = file.type || 'image/png';
const prompt = `Look ONLY for a single capital letter that was deliberately marked onto this image afterwards -- hand-drawn, highlighted, or added with an annotation/markup tool -- distinct from the photo's own real content (not a letter that's just part of a sign, label, or screenshot text). It's usually in a corner. Return ONLY a JSON object, no other text, no markdown fences:
{"letter":""}
- letter: the single capital letter marked on, e.g. "T", or "" if there's no deliberately-added marker.`;

const { data: raw } = await callAnthropic(
[
{ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
{ type: 'text', text: prompt },
],
QUICK_SCAN_MAX_TOKENS,
QUICK_SCAN_MODEL,
'Capture-marker scan',
null,
'low',
);
const letter = String(raw.letter || '').trim().toUpperCase().slice(0, 1);
const result = { letter: /^[A-Z]$/.test(letter) ? letter : '' };
await parseCachePut(hash, 'marker', { result, model: QUICK_SCAN_MODEL });
return result;
}

// Same fields+shape as the unbanded prompt, plus banded-mode caveats: only
// report a field if it's genuinely visible in THIS section (another band
// supplies what this one can't see, rather than this one guessing), and
// skip a photo box cut off at the very top/bottom edge (under half
// visible) since it's fully visible in the adjacent overlapping band.
// Drinking/smoking get their own explicit instruction rather than a
// clause buried in the general extraction sentence -- confirmed live as
// unreliable without it. Bumble shows these as a bare icon + one-word
// answer with NO text field-label anywhere on screen (a wine-glass icon
// next to "Rarely", a cigarette icon next to "No"), so a model told to
// find a "drinking habit... shown by icon+label" has nothing to anchor
// "label" on and can miss the field entirely. Tinder, by contrast, prints
// a real field label ("Drinking", "How often do you smoke?") with a
// fuller answer ("Socially, at the weekend", "Trying to quit"). Both
// icon conventions and a realistic value range are spelled out so the
// model recognises either layout and reports the value verbatim.
const HABIT_FIELD_GUIDE = 'Their drinking habit and smoking habit specifically -- look for these even when there is NO text field-label at all, just an icon with a short word or phrase next to it: a wine glass, cocktail, or beer icon means drinking; a cigarette icon means smoking. Report the value exactly as shown, whichever form it takes -- a bare word ("Yes", "No", "Rarely", "Socially"), or a fuller phrase ("Socially, at the weekend", "Trying to quit", "Non-smoker", "Sober"). Leave empty only if genuinely not shown, not because it lacks a text label.';

function profilePrompt(isBand, app) {
return `This is a screenshot of ONE person's ${app ? `${app} ` : 'dating app '}profile page`
+ (isBand ? ', showing one vertical section of a longer scrolling screenshot' : '') + '.'
+ ' Extract what\'s visible: name, age, their height exactly as written (e.g. "5\'7\\"" or "170cm", empty if not shown), their education or university (empty if not shown), a short list of languages they speak (array), a short list of nationalities (array, empty if not stated), whether they mention having kids (short phrase or empty), their job/occupation (the exact short text/title only, literally as written, e.g. "Software Engineer" or "Student" — never invent, expand, or paraphrase into a longer description; leave empty if not shown or if you are not confident you\'re reading it correctly), their location or city (empty if not shown), their bio/about-me text -- capture ALL of it verbatim, not a summary: a plain free-text paragraph if that\'s what\'s shown, OR if the app shows separate named prompt-and-answer sections (e.g. Bumble/Hinge style "My simple pleasures are..." followed by their answer), include every one of those prompts with its answer, joined together, a short list of their stated interests/hobbies shown as distinct tag/chip UI elements (array, e.g. "Tennis", "Wine" — not free-text bio content) -- only include a tag if you can actually see its chip/pill shape and read its label text; do not infer or add a plausible-sounding interest just because it fits the person\'s vibe, what they say they\'re looking for/relationship goal (short phrase exactly as written, e.g. "Open to seeing where things go", empty if not shown). ' + HABIT_FIELD_GUIDE + ' Also give rough bounding boxes (fractions 0 to 1 of the full image, keys x,y,w,h) around each distinct profile PHOTOGRAPH visible in the screenshot -- an actual camera picture of the person, there may be several. Do NOT box a text/UI card as if it were a photo -- for example: a white or solid-colored card containing paragraph text (the bio, or a named prompt-and-answer widget like "My simple pleasures are..."), a location badge (a pin icon next to an address like "Alnwick, North East, United Kingdom"), an app menu or options overlay (e.g. "Unmatch" / "Report"), or any panel whose content is mostly typed characters on a plain background rather than a camera image. Only box a region that is clearly continuous-tone photographic imagery -- skin, clothing, scenery, objects. When unsure, leave it out rather than boxing it.'
+ (isBand ? ' Only report a field if its value is genuinely visible in THIS section — leave it empty rather than guessing from context, since another section will supply it. This applies to text just as much as photos: if the bio, or one of its named prompt-and-answer widgets (e.g. "My simple pleasures are..."), is cut off at the very top or bottom edge of this image so you cannot see its complete content, leave the bio field EMPTY for this section entirely rather than completing it from context or reporting a partial/uncertain read — another section has the complete, uncut version, and a partial guess here will just create a near-duplicate with different wording alongside the real one. If a photo is cut off at the very top or bottom edge of this image (less than half visible), SKIP its bounding box entirely — it is fully visible in an adjacent section and will be captured there instead.' : '')
+ ' Return ONLY a JSON object, no other text, no markdown fences, in this exact shape: {"name":"Alex","age":"29","height":"","education":"","languages":["English"],"nationality":[],"kids":"","job":"","location":"","bio":"","interests":["Tennis","Wine"],"lookingFor":"","drinking":"Rarely","smoking":"No","photoBoxes":[{"x":0.1,"y":0.05,"w":0.8,"h":0.4}]}. Use empty string/array if something is not visible or unsure — do not guess.';
}

// Two bands overlap on purpose (see BAND_OVERLAP) -- a photo box fully
// inside the overlap zone can legitimately come back from both bands
// intact. No name to key off here (unlike dedupeByNameAndPosition), so
// this dedupes on position alone.
function dedupePhotoBoxesByPosition(boxes) {
const out = [];
for (const b of boxes) {
const dupe = out.some((o) => Math.abs(o.y - b.y) < 0.03 && Math.abs(o.x - b.x) < 0.05);
if (!dupe) out.push(b);
}
return out;
}

// Merges one result per band into the single flat shape the rest of this
// function (and the cache) expects. Scalars: first band to actually see
// the field wins (the isBand prompt above asks each band not to guess a
// field it can't see, so "first non-empty" is "the band that saw it," not
// a race). Arrays union; bio concatenates (a bio can itself span a band
// boundary). Photo boxes are handled separately, per source file, by the
// caller -- unlike text, a box's coordinates only mean something relative
// to the ONE image it was read from, so once a profile spans more than
// one source file (see extractProfileFromScreenshot) they can't be
// merged into a single shared coordinate space the way bands within one
// file's own image already can.
function mergeProfileBandResults(results) {
const firstNonEmpty = (key) => (results.map((r) => r[key]).find((v) => String(v || '').trim())) || '';
const unionArr = (key) => {
const seen = new Set(); const out = [];
results.forEach((r) => (Array.isArray(r[key]) ? r[key] : []).forEach((v) => {
const k = String(v || '').trim().toLowerCase();
if (k && !seen.has(k)) { seen.add(k); out.push(v); }
}));
return out;
};
const bios = [...new Set(results.map((r) => String(r.bio || '').trim()).filter(Boolean))];
return {
name: firstNonEmpty('name'), age: firstNonEmpty('age'), height: firstNonEmpty('height'),
education: firstNonEmpty('education'), languages: unionArr('languages'), nationality: unionArr('nationality'),
kids: firstNonEmpty('kids'), job: firstNonEmpty('job'), location: firstNonEmpty('location'),
bio: bios.join(' '), interests: unionArr('interests'), lookingFor: firstNonEmpty('lookingFor'),
drinking: firstNonEmpty('drinking'), smoking: firstNonEmpty('smoking'),
};
}

// Runs the band-plan -> vision -> photo-box pipeline for one already-
// loaded source image. Split out so extractProfileFromScreenshot can run
// it once per file when a profile was captured as several native-
// resolution pieces instead of one long stitched screenshot -- some
// phones' scroll-capture tools silently downscale a single very-tall
// stitched capture to keep it under an internal size cap, discarding
// detail no amount of banding downstream can recover; shorter, native-
// resolution pieces avoid that at the source. Returns photoBoxes already
// translated to whole-image fractions (dedup'd against this image's own
// other bands), NOT yet cropped -- cropping needs to know which source
// file each box belongs to, which only the caller has.
async function extractProfileBandsFromFile(img, file, app) {
const base64 = await fileToBase64(file);
const mediaType = file.type || 'image/png';

let bands = planBands(img.naturalWidth, img.naturalHeight, VISION_TIER_STANDARD);
let parseModel = PROFILE_PARSE_MODEL;
if (bands.length > 1) {
parseModel = PROFILE_PARSE_MODEL_TALL;
bands = planBands(img.naturalWidth, img.naturalHeight, VISION_TIER_HIGH_RES);
}
const isBanded = bands.length > 1;
const settled = await Promise.allSettled(bands.map(async (band) => {
const bandBase64 = isBanded ? await sliceToBase64(img, band.y0, band.h) : base64;
const bandMediaType = isBanded ? 'image/png' : mediaType;
const { data } = await callVision(bandBase64, bandMediaType, profilePrompt(isBanded, app), PROFILE_MAX_TOKENS, parseModel, 'low', 'Photo import: profile');
return data;
}));
const textResults = [];
const okBands = [];
settled.forEach((r, i) => {
if (r.status === 'fulfilled') { textResults.push(r.value); okBands.push(bands[i]); }
else console.error(`Profile band ${i + 1}/${bands.length} failed:`, r.reason);
});
if (!textResults.length) throw settled[0].reason;

const photoBoxes = dedupePhotoBoxesByPosition(
textResults.flatMap((r, i) => (Array.isArray(r.photoBoxes) ? r.photoBoxes : []).map((b) => ({
x: b.x, y: (okBands[i].y0 + b.y * okBands[i].h) / img.naturalHeight, w: b.w, h: (b.h * okBands[i].h) / img.naturalHeight,
}))),
);
return { textResults, photoBoxes };
}

// Screenshot(s) of ONE person's full profile page — richer fields,
// possibly several photos. Accepts a single File or an array of them:
// a profile is sometimes captured as two or three shorter, native-
// resolution pieces rather than one long stitched screenshot (see
// extractProfileBandsFromFile for why that's often better, not just
// different). Each file's own long composite content is independently
// sliced into overlapping bands (see planBands, same mechanism
// extractMatchesFromScreenshot already uses) so text stays legible and
// photo boxes stay accurate -- sent whole, a tall enough image gets
// downscaled by the API to fit its size budget, which for an extreme
// portrait aspect ratio can squash small text into illegibility before
// Claude ever reads it.
async function extractProfileFromScreenshot(files, app) {
files = Array.isArray(files) ? files : [files];
files = await Promise.all(files.map((f) => ensureBrowserReadableImage(f)));

// The text half is cached; the cropped photos are not, because they're
// blobs that would bloat the cache and are cheap to re-cut from the
// image. The cache key joins every file's own hash -- for the common
// single-file call this reduces to that one hash unchanged (nothing to
// join), so existing single-screenshot cache entries keep working.
const fileHashes = await Promise.all(files.map((f) => hashFile(f)));
const hash = fileHashes.join('_');
const richCacheKind = `rich-v${PROFILE_SCHEMA_VERSION}`;
const cachedText = await parseCacheGet(hash, richCacheKind);
const quickCached = await parseCacheGet(hash, 'quick');
// Reuse a better-evidenced date recorded by an earlier scan of any of
// these same images, whichever pass found it.
let captured = betterCaptureDate(cachedText && cachedText.captured, quickCached && quickCached.captured);
for (const f of files) captured = betterCaptureDate(await captureDateOf(f), captured);
const captureDate = (captured || {}).date || '';

const imgs = await Promise.all(files.map(async (f) => {
const base64 = await fileToBase64(f);
const mediaType = f.type || 'image/png';
return loadImage(`data:${mediaType};base64,${base64}`);
}));

let raw;
if (cachedText) {
raw = cachedText.result;
} else {
const perFile = await Promise.all(files.map((f, i) => extractProfileBandsFromFile(imgs[i], f, app)));
const allTextResults = perFile.flatMap((p) => p.textResults);
// Each box remembers which source file it came from -- with more than
// one file involved, x/y/w/h are only meaningful relative to that ONE
// image, unlike bands within a single file's own image, which do
// share one coordinate space (see mergeProfileBandResults).
const photoBoxes = perFile.flatMap((p, fi) => p.photoBoxes.map((b) => ({ ...b, fileIndex: fi })));
raw = { ...mergeProfileBandResults(allTextResults), photoBoxes };
await parseCachePut(hash, richCacheKind, { result: raw, captured });
}

const photoBoxes = Array.isArray(raw.photoBoxes) ? raw.photoBoxes : [];
const photoBlobs = [];
for (const box of photoBoxes) {
const img = imgs[box.fileIndex || 0];
if (!img) continue;
const blob = await cropThumbnailToBlob(img, box);
if (blob) photoBlobs.push(blob);
}
return {
name: raw.name || 'unidentified',
age: raw.age || '',
// The date the screenshot was taken is when that age was true — it feeds
// straight into ageAsOf, so a 2023 screenshot doesn't claim a 2023 age is
// current.
ageAsOf: captureDate,
height: raw.height || '',
education: raw.education || '',
languages: Array.isArray(raw.languages) ? raw.languages : [],
nationality: Array.isArray(raw.nationality) ? raw.nationality : [],
kids: raw.kids || '',
job: raw.job || '',
location: raw.location || '',
bio: raw.bio || '',
interests: Array.isArray(raw.interests) ? raw.interests : [],
lookingFor: raw.lookingFor || '',
drinking: raw.drinking || '',
smoking: raw.smoking || '',
photoBlobs,
fromCache: !!cachedText,
};
}

// ---- Recipe extraction (Menu tab) ----
//
// Three intake formats share one output shape and one prompt, differing
// only in how the source material reaches Claude: an image goes through the
// same vision path as everything else in this file; a PDF uses the
// Messages API's "document" content block (base64, same shape as an image
// block, verified against Anthropic's current docs rather than assumed —
// this is a shape that has changed before); a web page's HTML is fetched
// server-side (the browser can't read most sites' HTML cross-origin any
// more than it can read Google's photo bytes) and sent as plain text, no
// vision needed.
const RECIPE_MAX_TOKENS = 3000;
function recipePrompt() {
return 'Extract this recipe. Return ONLY a JSON object, no other text, no markdown fences: '
+ '{"name":"", "ingredients":["1 tbsp olive oil", "2 cloves garlic, minced"], "instructions":["Step one.", "Step two."], "notes":""}. '
+ 'ingredients: one string per ingredient, quantity included where given, in the order listed. '
+ 'instructions: one string per step, in order, as written — do not merge or split steps. '
+ 'notes: anything else worth keeping (serving size, prep/cook time, a tip) that isn\'t an ingredient or a step, or "" if none. '
+ 'If no recipe is present, return {"name":"", "ingredients":[], "instructions":[], "notes":""}.';
}

async function extractRecipeFromImage(file) {
const readable = await ensureBrowserReadableImage(file);
const base64 = await fileToBase64(readable);
const { data: raw } = await callAnthropic([
{ type: 'image', source: { type: 'base64', media_type: normalizeImageMediaType(readable.type), data: base64 } },
{ type: 'text', text: recipePrompt() },
], RECIPE_MAX_TOKENS, null, 'Recipe import');
return normaliseRecipeExtract(raw);
}

async function extractRecipeFromPdf(file) {
const base64 = await fileToBase64(file);
const { data: raw } = await callAnthropic([
{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
{ type: 'text', text: recipePrompt() },
], RECIPE_MAX_TOKENS, null, 'Recipe import');
return normaliseRecipeExtract(raw);
}

// `html` arrives already fetched by recipe-fetch.php — most recipe sites
// embed a schema.org Recipe as JSON-LD for search-engine rich snippets,
// which recipes.js checks for and passes through directly when present
// (reliable and free — no model call needed). This is the fallback: hand
// the raw HTML to Claude as text when no such structured data was found.
async function extractRecipeFromHtml(html, sourceUrl) {
const truncated = html.length > 60000 ? html.slice(0, 60000) : html;
const { data: raw } = await callTextJson(
`This is the HTML of a recipe page${sourceUrl ? ` (${sourceUrl})` : ''}. ${recipePrompt()}\n\nHTML:\n${truncated}`,
RECIPE_MAX_TOKENS,
null,
'Recipe import',
);
return normaliseRecipeExtract(raw);
}

function normaliseRecipeExtract(raw) {
return {
name: (raw && raw.name) || '',
ingredients: Array.isArray(raw && raw.ingredients) ? raw.ingredients.map(String) : [],
instructions: Array.isArray(raw && raw.instructions) ? raw.instructions.map(String) : [],
notes: (raw && raw.notes) || '',
};
}

// ---- ingredient parsing + per-ingredient diet assessment ----
//
// Two separate, deliberately small AI calls rather than one big
// "assess this recipe" call: parseIngredients turns the free-text
// ingredients lines a recipe already has into structured objects
// (recipes.js keeps the free text as the thing you actually edit; this
// is a derived, regenerate-on-demand parse of it). assessIngredient
// looks up ONE ingredient at a time, cached by recipes.js in a shared
// reference table (data.ingredientReference) keyed by name+form and
// reused across every recipe that contains it -- so a recipe's own
// totals end up being arithmetic over cached numbers (see recipes.js),
// not a fresh AI call every time.

const INGREDIENT_PARSE_MAX_TOKENS = 2000;
function ingredientParsePrompt(lines) {
return 'Parse each of these recipe ingredient lines into a structured object. '
+ 'Return ONLY a JSON array, no other text, no markdown fences, exactly one object per input line IN THE SAME ORDER: '
+ '[{"name":"", "form":"", "quantity":0, "unit":"", "notes":"", "statedGrams":null, "optional":false}, ...]. '
+ 'name: the canonical, singular ingredient name (e.g. "wheat flour" not "2 cups plain flour"; "chickpeas" not "1 tin chickpeas, drained"). '
+ 'form: a preparation/state ONLY when it plausibly changes nutrition or FODMAP content (e.g. "tinned", "dried", "fresh", "frozen", "cooked") -- "" when it doesn\'t apply or isn\'t stated. '
+ 'quantity: a plain number in `unit`, normalised toward grams or millilitres where sensible, otherwise a countable unit the line itself used (e.g. "clove", "medium", "tbsp", "tsp"); null if the amount is too vague to give a number ("a pinch", "to taste", "a splash"). '
+ 'unit: the unit `quantity` is in, or "" if quantity is null. '
+ 'notes: anything else from the line worth keeping (e.g. "drained", "minced") that isn\'t the name/quantity/unit itself, or "" if none. '
+ 'statedGrams: ONLY when this line\'s own text directly states a GRAM figure for this same quantity (e.g. "1 stick (5g) cinnamon" -> 5; "2 tbsp (30g) honey" -> 30; "400g tin chickpeas (240g drained)" -> 240, with quantity/unit describing whichever amount is the ingredient\'s actual usable quantity) -- the number of grams stated, for the FULL quantity above (not divided down to one unit). Ignore a stated ML/volume figure (a different measure, not grams) -- leave null unless a genuine gram figure is written in the line itself; never estimate or invent one here. '
+ 'optional: true ONLY when the line\'s own wording marks it as not really part of the dish itself -- "to serve", "optional", "for garnish", "on the side", "if desired" and similar; false for anything actually cooked into or making up the dish, including a normal garnish that\'s always used (a squeeze of lemon stirred through isn\'t optional just because it\'s a small amount). This is just a starting guess -- easy to correct by hand afterward, so when genuinely unsure, false.\n\nLines:\n'
+ lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
}
function normaliseIngredientParse(raw, expectedCount) {
const arr = Array.isArray(raw) ? raw : [];
const out = [];
for (let i = 0; i < expectedCount; i += 1) {
const item = arr[i] || {};
const statedGrams = (typeof item.statedGrams === 'number' && isFinite(item.statedGrams) && item.statedGrams > 0) ? item.statedGrams : null;
out.push({
name: String(item.name || '').trim(),
form: String(item.form || '').trim(),
quantity: (typeof item.quantity === 'number' && isFinite(item.quantity)) ? item.quantity : null,
unit: String(item.unit || '').trim(),
notes: String(item.notes || '').trim(),
statedGrams,
optional: item.optional === true,
});
}
return out;
}
async function parseIngredients(lines) {
if (!lines.length) return [];
const { data: raw } = await callTextJson(ingredientParsePrompt(lines), INGREDIENT_PARSE_MAX_TOKENS, null, 'Ingredient parse');
return normaliseIngredientParse(raw, lines.length);
}

// The standard UK/EU 14 labelled allergens -- a known, finite checklist
// rather than an arbitrary/open list, so "not mentioned" reliably means
// "checked, absent" rather than "not checked". Exported so recipes.js
// can render the same fixed list a diet analysis is assessed against.
const ALLERGEN_LIST = ['Cereals containing gluten', 'Crustaceans', 'Eggs', 'Fish', 'Peanuts', 'Soybeans', 'Milk', 'Tree nuts', 'Celery', 'Mustard', 'Sesame', 'Sulphites', 'Lupin', 'Molluscs'];
// Common dietary-restriction facts about an ingredient, assessed and
// stored the SAME way as the 14 labelled allergens above (a fixed
// checklist, per-ingredient, additive across a recipe) even though
// they aren't legally "allergens" -- a kosher, halal, vegetarian, or
// vegan kitchen has exactly the same need to know "does this ingredient
// contain X", per feedback.
const DIETARY_FLAGS = ['Pork', 'Shellfish', 'Alcohol', 'Meat (non-vegetarian)', 'Animal product (non-vegan)'];
// The five standard FODMAP components -- assessed individually rather
// than one bucketed score, per feedback.
const FODMAP_COMPONENTS = ['fructans', 'gos', 'lactose', 'excessFructose', 'polyols'];
const FODMAP_LEVELS = ['none', 'low', 'moderate', 'high'];

// Real published (Monash-style) symptom-risk thresholds, per the user's
// own research -- ABSOLUTE GRAMS of the actual carbohydrate present, not
// grams of the food. This is the crucial correction over an earlier
// version of this feature, which stored a flat low/moderate/high rating
// per ingredient at one arbitrary reference amount: that can't be scaled
// (a category isn't a number), and conflated "how much of this food" with
// "how much of the actual FODMAP compound it contains". The right model
// -- confirmed by the user's own sourced data -- is that the compound
// mass genuinely IS additive and linear (real chemistry: more food really
// does contain proportionally more of the sugar/fibre in question), so
// what belongs in the reference table is a per-ingredient CONCENTRATION
// (grams of the compound per unitBasis), and the threshold that turns a
// gram figure into low/moderate/high is fixed and universal, not
// per-ingredient. [lowMax, highMin) -- below lowMax is "low", from
// lowMax up to (not including) highMin is "moderate", at/above highMin
// is "high". Oligosaccharides (fructans/GOS) have a stricter threshold
// for vegetables/fruits than for grains/legumes/nuts; excess fructose
// has a stricter threshold when other FODMAPs are also present, which a
// real multi-ingredient recipe almost always has -- so that row (not the
// single-FODMAP row) is the one used throughout this app.
const FODMAP_THRESHOLDS_G = {
fructans: { grain_legume_nut: [0.30, 0.45], veg_fruit: [0.20, 0.30] },
gos: { grain_legume_nut: [0.30, 0.45], veg_fruit: [0.20, 0.30] },
lactose: { any: [1.00, 4.00] },
excessFructose: { any: [0.15, 0.25] },
polyols: { any: [0.40, 0.60] }, // "total polyols combined" row -- sorbitol and mannitol aren't broken out individually
};
const OLIGO_CATEGORIES = ['grain_legume_nut', 'veg_fruit'];

// Turns an actual gram figure into a level using the fixed table above --
// the ONE place that decision is made, so a recipe's totals and a single
// ingredient's own contribution are always judged the same way.
// oligoCategory only matters for fructans/gos; ignored for the other three.
function fodmapLevelFromGrams(component, grams, oligoCategory) {
if (!(grams > 0)) return 'none';
const table = FODMAP_THRESHOLDS_G[component];
if (!table) return 'none';
const bounds = table.any || table[oligoCategory] || table.veg_fruit;
const [lowMax, highMin] = bounds;
if (grams < lowMax) return 'low';
if (grams < highMin) return 'moderate';
return 'high';
}

// Standard published Glycemic Load bands (University of Sydney GI
// Database convention), PER PORTION -- same "fixed threshold against a
// summed real quantity" shape as FODMAP_THRESHOLDS_G above, not a
// per-ingredient verdict: glycemic load genuinely is additive across a
// recipe's ingredients (GL = GI x available-carbohydrate-grams / 100),
// so the level a dish reads at has to come from the SUM, not the worst
// single ingredient.
const GLYCEMIC_LOAD_THRESHOLDS = { low: 10, high: 20 };
function glycemicLevelFromLoad(load) {
if (!(load > 0)) return 'none';
if (load <= GLYCEMIC_LOAD_THRESHOLDS.low) return 'low';
if (load < GLYCEMIC_LOAD_THRESHOLDS.high) return 'moderate';
return 'high';
}

const INGREDIENT_ASSESS_MAX_TOKENS = 1200;
function ingredientAssessPrompt(name, form) {
return `Assess this single food ingredient: "${name}"${form ? ` (${form})` : ''}. Return ONLY a JSON object, no other text, no markdown fences: `
+ '{"unitBasis":{"quantity":100,"unit":"g"}, '
+ '"nutrition":{"calories":0,"protein":0,"carbs":0,"sugars":0,"fat":0,"saturates":0,"fibre":0,"salt":0}, '
+ '"oligoCategory":"veg_fruit", '
+ '"fodmapGrams":{"fructans":0,"gos":0,"lactose":0,"excessFructose":0,"polyols":0}, '
+ '"glycemicIndex":null, "antioxidantMmol":null, '
+ '"allergens":[], "dietaryFlags":[], "unitWeights":{}, "subs":[{"name":"","note":"","subQuantity":0,"subUnit":"","origQuantity":0,"origUnit":""}]}. '
+ 'unitBasis: pick an amount close to how much of this a person actually uses in ONE dish, not a fixed default -- {"quantity":100,"unit":"g"} for a vegetable, meat, or other ingredient normally used in bulk; a countable unit like {"quantity":1,"unit":"clove"} / {"quantity":1,"unit":"medium"} for produce typically counted rather than weighed; but for anything used in small, potent amounts -- a spice, herb, stock cube, extract, seasoning -- use ITS typical amount instead ({"quantity":1,"unit":"tsp"}, {"quantity":1,"unit":"clove"}, {"quantity":1,"unit":"cube"}...), never 100g of something no dish would ever contain 100g of. '
+ 'nutrition: standard nutrition-label figures, PER unitBasis. '
+ `oligoCategory: which published FODMAP threshold table this food's fructans/GOS are judged against -- "grain_legume_nut" for a grain, legume, pulse, or nut/seed; "veg_fruit" for a vegetable or fruit (use "veg_fruit" for anything that's neither, e.g. a spice, dairy, or meat). `
+ 'fodmapGrams: how many GRAMS OF THE ACTUAL CARBOHYDRATE (fructans, GOS, lactose, excess fructose, total polyols) this ingredient contains PER unitBasis -- NOT a low/moderate/high rating, an actual gram figure (can be a decimal like 0.15, or 0 if genuinely absent) -- these get compared against fixed published thresholds separately, so give your best real estimate of the amount present, not a category. '
+ 'glycemicIndex: this food\'s standard Glycemic Index (glucose = 100 reference), as a plain number 0-110, or null if it has no meaningful digestible carbohydrate at all (meat, fish, eggs, fats/oils, most herbs/spices in typical amounts) -- never force a number onto something GI genuinely doesn\'t apply to, and never guess one just to avoid null. '
+ 'antioxidantMmol: this food\'s total antioxidant content in mmol PER unitBasis, on the FRAP-assay scale used by Carlsen et al. (2010, "The total antioxidant content of more than 3100 foods, beverages, spices, herbs and supplements used worldwide", Nutrition Journal) -- anchor your estimate against real values from that study: dried cloves ~277 mmol/100g, walnuts ~22 mmol/100g, red wine ~2.5 mmol/100ml, most everyday vegetables/meats/grains under 1 mmol/100g. null if this ingredient has no meaningful antioxidant content (salt, sugar, most refined starches/oils) -- never force a number, never guess just to avoid null. '
+ `allergens: which of these EXACT strings this ingredient contains, as a subset of ${JSON.stringify(ALLERGEN_LIST)} -- [] if none apply. `
+ `dietaryFlags: which of these EXACT strings apply, as a subset of ${JSON.stringify(DIETARY_FLAGS)} -- e.g. "Pork" for bacon/chorizo/lard, "Alcohol" for wine/beer/spirits used as an ingredient (not a trace that fully cooks off), "Meat (non-vegetarian)" for any meat/poultry INCLUDING one already covered by Pork, "Animal product (non-vegan)" for meat, fish, dairy, eggs, or honey -- [] if none apply. `
+ 'unitWeights: OTHER units a DIFFERENT recipe might reasonably use for this SAME ingredient instead of your own unitBasis above -- e.g. if unitBasis is 100g, give {"medium":110,"large":150,"small":70} for an onion, or {"tsp":5,"tbsp":15} for a paste/puree, or {"clove":5} for garlic -- each value is how many GRAMS ONE of that unit weighs. This is what lets a recipe parsed as "1 medium onion" or "2 tsp tomato puree" be scaled correctly even though it wasn\'t assessed in that exact unit -- include 2-4 realistic alternates a recipe might plausibly use, or {} if this ingredient is essentially only ever measured the one way (e.g. already unitBasis itself, or something with no other sensible unit). '
+ 'subs: 1-3 common substitutes for this ingredient (useful for a gluten-free, dairy-free, low-FODMAP, diabetic/low-glycemic, kosher/halal/vegetarian/vegan, or otherwise restricted kitchen where relevant), each a short note on when/why -- [] if nothing sensible applies. Include a SAME-ingredient, different-PREPARATION substitute when it materially changes something worth knowing -- most notably cooling (then optionally reheating) a cooked starch like pasta, rice, or potatoes, which measurably raises resistant starch and lowers its effective glycemic impact: give that a `name` matching this same ingredient\'s own name (e.g. "pasta") with a `form` describing the prep (e.g. "cooked and cooled"), so it gets assessed as its own reference entry with its own lower glycemicIndex, same as any other substitute. ALSO give the practical substitution ratio whenever there is a clear one: subQuantity of subUnit (the SUBSTITUTE) that replaces origQuantity of origUnit (THIS ingredient) -- e.g. "1 tbsp garlic-infused oil replaces 2 cloves of garlic" -> subQuantity:1, subUnit:"tbsp", origQuantity:2, origUnit:"clove" (a same-ingredient prep swap like the cooled-pasta case above is typically a plain 1:1 -- same amount, same unit, just prepared differently). Leave subQuantity/origQuantity as 0 (and subUnit/origUnit as "") when there\'s no clean amount-for-amount swap (e.g. "a tiny pinch fried in oil" has no real ratio) -- never invent one just to fill the field. '
+ 'Give a reasonable best estimate -- this is a starting point a person can correct, not a lab measurement.';
}
function normaliseIngredientAssess(raw) {
const r = raw || {};
const unitBasis = (r.unitBasis && typeof r.unitBasis === 'object') ? r.unitBasis : {};
const nutrition = (r.nutrition && typeof r.nutrition === 'object') ? r.nutrition : {};
const fodmapRaw = (r.fodmapGrams && typeof r.fodmapGrams === 'object') ? r.fodmapGrams : {};
const numOr0 = (v) => ((typeof v === 'number' && isFinite(v)) ? v : 0);
const fodmapGrams = {};
FODMAP_COMPONENTS.forEach((k) => { fodmapGrams[k] = Math.max(0, numOr0(fodmapRaw[k])); });
// Grams-per-one for any OTHER unit a recipe might call this ingredient
// by -- the bridge that lets "1 medium onion" scale correctly against
// an entry assessed per 100g, without ever guessing a conversion that
// wasn't actually supplied (see recipes.js's unitConversionRatio).
const unitWeightsRaw = (r.unitWeights && typeof r.unitWeights === 'object') ? r.unitWeights : {};
const unitWeights = {};
Object.keys(unitWeightsRaw).forEach((u) => {
const key = String(u || '').trim().toLowerCase();
const v = unitWeightsRaw[u];
if (key && typeof v === 'number' && isFinite(v) && v > 0) unitWeights[key] = v;
});
return {
unitBasis: { quantity: numOr0(unitBasis.quantity) || 100, unit: String(unitBasis.unit || 'g') },
unitWeights,
nutrition: {
calories: numOr0(nutrition.calories), protein: numOr0(nutrition.protein), carbs: numOr0(nutrition.carbs),
sugars: numOr0(nutrition.sugars), fat: numOr0(nutrition.fat), saturates: numOr0(nutrition.saturates),
fibre: numOr0(nutrition.fibre), salt: numOr0(nutrition.salt),
},
// Defaults to the STRICTER table (veg_fruit) on anything unrecognised --
// same conservative-by-default reasoning as the excess-fructose
// threshold row always being the "multiple FODMAPs present" one.
oligoCategory: OLIGO_CATEGORIES.includes(r.oligoCategory) ? r.oligoCategory : 'veg_fruit',
fodmapGrams,
// null means "not applicable" (meat, oil, most herbs/spices) -- kept
// distinct from 0, which would wrongly claim glucose-flat behaviour for
// something that just wasn't assessed. Only a genuine in-range number
// overrides that default.
glycemicIndex: (typeof r.glycemicIndex === 'number' && isFinite(r.glycemicIndex) && r.glycemicIndex >= 0) ? r.glycemicIndex : null,
// Same null-means-not-applicable treatment as glycemicIndex above (salt,
// sugar, most refined oils/starches genuinely have none).
antioxidantMmol: (typeof r.antioxidantMmol === 'number' && isFinite(r.antioxidantMmol) && r.antioxidantMmol >= 0) ? r.antioxidantMmol : null,
allergens: Array.isArray(r.allergens) ? r.allergens.filter((a) => ALLERGEN_LIST.includes(a)) : [],
dietaryFlags: Array.isArray(r.dietaryFlags) ? r.dietaryFlags.filter((f) => DIETARY_FLAGS.includes(f)) : [],
// No id assigned here -- ai.js stays a pure call-and-normalise layer;
// recipes.js assigns ids when it actually persists a sub into
// data.ingredientReference. The four ratio fields are kept ALL-OR-
// NOTHING (a partial ratio -- an amount with no unit, say -- isn't a
// usable fact) so recipes.js can trust that subQuantity present means
// all four are.
subs: Array.isArray(r.subs) ? r.subs.map((s) => {
const subQuantity = s && typeof s.subQuantity === 'number' && isFinite(s.subQuantity) && s.subQuantity > 0 ? s.subQuantity : null;
const origQuantity = s && typeof s.origQuantity === 'number' && isFinite(s.origQuantity) && s.origQuantity > 0 ? s.origQuantity : null;
const subUnit = String((s && s.subUnit) || '').trim();
const origUnit = String((s && s.origUnit) || '').trim();
const hasRatio = subQuantity != null && origQuantity != null && subUnit && origUnit;
return {
name: String((s && s.name) || '').trim(),
note: String((s && s.note) || '').trim(),
subQuantity: hasRatio ? subQuantity : null,
subUnit: hasRatio ? subUnit : '',
origQuantity: hasRatio ? origQuantity : null,
origUnit: hasRatio ? origUnit : '',
};
}).filter((s) => s.name) : [],
};
}
async function assessIngredient(name, form) {
const { data: raw } = await callTextJson(ingredientAssessPrompt(name, form), INGREDIENT_ASSESS_MAX_TOKENS, null, 'Ingredient assessment');
return normaliseIngredientAssess(raw);
}

// A single missing unitWeights entry (recipes.js's resolveUnitMismatch)
// -- e.g. "how many grams is 1 stick of lemongrass" -- deliberately its
// own small, targeted call rather than a full assessIngredient re-run,
// so answering it can never touch anything else already on the entry
// (the FODMAP/nutrition figures, an existing userEdited correction...).
const UNIT_WEIGHT_MAX_TOKENS = 200;
// `substitutingFor`, when given, means `unit` actually belongs to a
// DIFFERENT ingredient this one is standing in for (e.g. the recipe line
// says "clove" but is measuring GARLIC, while `name` here is "garlic-
// infused oil", its chosen substitute) -- asking "how many grams is 1
// clove of garlic-infused oil" is nonsense (oil doesn't come in cloves);
// the real question is a substitution equivalence, not a same-ingredient
// unit conversion, and needs different phrasing entirely.
function unitWeightPrompt(name, form, unit, substitutingFor) {
if (substitutingFor) {
return `As a low-FODMAP/allergen-friendly substitute, "${unit}" of "${substitutingFor}" is typically replaced by how many GRAMS of "${name}"${form ? ` (${form})` : ''}? Return ONLY a JSON object, no other text, no markdown fences: {"grams": 0}. Give your best real-world estimate of a typical substitution amount -- this is a starting point a person can correct, not a lab measurement.`;
}
return `How many GRAMS does ONE "${unit}" of "${name}"${form ? ` (${form})` : ''} weigh? Return ONLY a JSON object, no other text, no markdown fences: {"grams": 0}. Give your best real-world estimate for a typical example of this unit (one average stick, one average clove, one average teaspoon...) -- this is a starting point a person can correct, not a lab measurement.`;
}
function normaliseUnitWeight(raw) {
const g = raw && typeof raw.grams === 'number' && isFinite(raw.grams) ? raw.grams : 0;
return g > 0 ? g : 0;
}
async function assessUnitWeight(name, form, unit, substitutingFor) {
const { data: raw } = await callTextJson(unitWeightPrompt(name, form, unit, substitutingFor), UNIT_WEIGHT_MAX_TOKENS, null, 'Unit weight assessment');
return normaliseUnitWeight(raw);
}

// A gram figure only bridges a mismatch when the entry's OWN reference
// amount is ALSO in grams -- confirmed live gap: an entry assessed "per
// 1 tsp" (a spice/potent ingredient, per this file's own unitBasis
// guidance) can't be bridged to "1 stick" by asking for the stick's own
// weight alone, since nothing ever asked how many grams 1 tsp is either
// ("grams doesn't help - we need how many tsp in 1 stick"). This asks
// the DIRECT question instead -- how the two units compare to EACH
// OTHER -- which needs no grams fact for either one.
const UNIT_RATIO_MAX_TOKENS = 200;
// Same substitutingFor distinction as unitWeightPrompt above -- "how many
// tbsp is 1 clove of garlic-infused oil" is nonsense when `unit` (clove)
// actually belongs to the ingredient being SUBSTITUTED, not this one.
function unitRatioPrompt(name, form, unit, basisQuantity, basisUnit, substitutingFor) {
if (substitutingFor) {
return `As a low-FODMAP/allergen-friendly substitute, "${unit}" of "${substitutingFor}" is typically replaced by how many "${basisUnit}" of "${name}"${form ? ` (${form})` : ''}? Return ONLY a JSON object, no other text, no markdown fences: {"ratio": 0} -- e.g. if 1 clove of garlic is typically replaced by 0.5 "${basisUnit}" of "${name}", ratio would be 0.5. For reference, "${name}" is normally measured in units of ${basisQuantity} "${basisUnit}". Give your best real-world estimate of a typical substitution amount -- this is a starting point a person can correct, not a lab measurement.`;
}
return `For the food ingredient "${name}"${form ? ` (${form})` : ''}: how many "${basisUnit}" is ONE "${unit}" equivalent to? Return ONLY a JSON object, no other text, no markdown fences: {"ratio": 0} -- e.g. if 1 "${unit}" of this ingredient is roughly equivalent to 2 "${basisUnit}", ratio would be 2. For reference, this ingredient is normally measured in units of ${basisQuantity} "${basisUnit}". Give your best real-world estimate -- this is a starting point a person can correct, not a lab measurement.`;
}
function normaliseUnitRatio(raw) {
const v = raw && typeof raw.ratio === 'number' && isFinite(raw.ratio) ? raw.ratio : 0;
return v > 0 ? v : 0;
}
async function assessUnitRatio(name, form, unit, basisQuantity, basisUnit, substitutingFor) {
const { data: raw } = await callTextJson(unitRatioPrompt(name, form, unit, basisQuantity, basisUnit, substitutingFor), UNIT_RATIO_MAX_TOKENS, null, 'Unit ratio assessment');
return normaliseUnitRatio(raw);
}

// ---- "make it like this": turning a recipe's per-line substitute/
// reduce/drop overrides (recipes.js's lineOverrides -- a "what if"
// exploration, saved per recipe as dietOverrides) into an actual rewritten
// recipe someone could cook. Same shape as extractRecipeFromImage/
// parseIngredients -- a prompt + a normaliser, following this file's
// own established pattern.
const REGENERATE_VARIANT_MAX_TOKENS = 3000;
function regenerateVariantPrompt(ingredients, instructions, changes) {
return `Rewrite this recipe to reflect the changes listed below, keeping everything else as close to the original as sensible. Return ONLY a JSON object, no other text, no markdown fences: `
+ '{"ingredients":["...", "..."], "instructions":["...", "..."]}. '
+ `Original ingredients (one per line): ${JSON.stringify(ingredients)}. `
+ `Original instructions (one step per line): ${JSON.stringify(instructions)}. `
+ `Changes to apply: ${changes.map((c) => `- ${c}`).join(' ')}. `
+ 'ingredients: the full ingredient list AFTER applying every change above -- an omitted ingredient is removed from the list entirely; a substituted one is renamed (and re-quantified only if the substitute is naturally measured differently, e.g. swapping a liquid for a solid); a reduced one has its quantity updated to the new amount given. Ingredients NOT mentioned in the changes are copied over unchanged, in the same order. '
+ 'instructions: the full method AFTER applying every change above -- update any step that names a changed ingredient (a renamed substitute, an omitted ingredient removed from its step, a reduced quantity mentioned in a step) so the method still reads naturally and correctly for the new ingredient list. Steps that don\'t mention a changed ingredient are copied over unchanged, in the same order -- only drop a whole step if it becomes genuinely pointless (entirely about an omitted ingredient and nothing else).';
}
function normaliseRegenerateVariant(raw, fallbackIngredients, fallbackInstructions) {
const r = raw || {};
const clean = (v) => (Array.isArray(v) ? v.map((s) => String(s || '').trim()).filter(Boolean) : null);
return {
ingredients: clean(r.ingredients) || fallbackIngredients,
instructions: clean(r.instructions) || fallbackInstructions,
};
}
// `changes` is a list of plain-English instructions (recipes.js's
// describeLineOverrides) -- one per overridden ingredient line.
async function regenerateRecipeVariant(ingredients, instructions, changes) {
const { data: raw } = await callTextJson(regenerateVariantPrompt(ingredients, instructions, changes), REGENERATE_VARIANT_MAX_TOKENS, null, 'Recipe variant regeneration');
return normaliseRegenerateVariant(raw, ingredients, instructions);
}

// Disambiguates a fuzzy name match against an incoming photo — "Alena" and
// "Alena A" are a plausible fuzzy match on name alone, but obviously
// different people once both faces are visible. Deliberately not run for
// exact name matches (they don't need it) or wired to auto-apply anything;
// it only ever informs a human decision already in progress, same as every
// other AI-assisted match in this app.
const FACE_COMPARE_MODEL = useModel('claude-haiku-5-5');
// Was 200 under Haiku 4.5 -- same headroom-for-adaptive-thinking reason
// as QUICK_SCAN_MAX_TOKENS above.
const FACE_COMPARE_MAX_TOKENS = 400;
async function compareFaces(blobA, blobB) {
const [base64A, base64B] = await Promise.all([fileToBase64(blobA), fileToBase64(blobB)]);
const prompt = 'Image 1 is a photo already saved for a tracked person. Image 2 is a photo from a Google Photos album being considered for the same person. Do these two images show the same person? Reply with ONLY a JSON object, no other text: {"same": true, "reason": "one short sentence"} — using true, false, or the string "unsure" for "same". Say "unsure" rather than guessing if the photos differ too much in angle, lighting or quality to tell, or if either image doesn\'t clearly show a face.';
const { data } = await callAnthropic([
{ type: 'image', source: { type: 'base64', media_type: normalizeImageMediaType(blobA.type), data: base64A } },
{ type: 'image', source: { type: 'base64', media_type: normalizeImageMediaType(blobB.type), data: base64B } },
{ type: 'text', text: prompt },
], FACE_COMPARE_MAX_TOKENS, FACE_COMPARE_MODEL, 'Face comparison', null, 'low');
return {
same: data && data.same === true ? true : data && data.same === false ? false : null,
reason: (data && data.reason) || '',
};
}

// ---- Shopping price search ----
//
// Uses Anthropic's server-hosted web_search tool: the search itself runs on
// Anthropic's infrastructure inside this one request, not as a second round
// trip this app has to drive. Billed per-search on top of tokens — that
// per-search fee isn't in PRICES_PER_MTOK, so the Settings usage estimate
// undercounts this purpose specifically.
// Upgraded from Haiku 4.5 -- confirmed live, repeatedly, as genuinely not
// reliable enough for this: a multi-step tool-orchestration task with hard
// constraints (site-scoped search per retailer, fetch-if-no-price, Amazon
// mandatory regardless) is exactly the kind of thing a cheap/fast tier
// under-follows. This runs rarely (one capture, one manual refresh), so
// the small extra cost buys real reliability rather than another retry.
const SHOPPING_SEARCH_MODEL = useModel('claude-sonnet-5-5');
// Confirmed live: 2000 wasn't a comfortable margin, it was undersized outright
// -- a real run hit stop_reason:'max_tokens' with NO text block at all after
// 4 full rounds of thinking + tool calls (3 site-scoped searches, 2 fetches,
// one more search), the budget exhausted before the model ever got to write
// the closing JSON. This prompt's own hard requirements (a separate search
// PER retailer, plus a fetch whenever a snippet has no price) make it a much
// heavier multi-round tool-orchestration call than a single vision
// extraction -- WELLNESS_MAX_TOKENS's 4000 wasn't enough headroom either by
// the same math, so this is sized well past that, same "output tokens are
// cheap, a failed import isn't" reasoning already applied there.
const SHOPPING_SEARCH_MAX_TOKENS = 8000;
// See the note at the callAnthropic call below. max_tokens is only a
// ceiling -- you pay for what's generated, not what's allowed -- so 8000
// stays: it costs nothing when thinking is reined in, and is the
// difference between a truncated run and a working one when a search
// genuinely needs the rounds.
const SHOPPING_SEARCH_EFFORT = 'medium';
// The 10-character product id in an Amazon URL's own /dp/ or
// /gp/product/ path segment -- a far more exact search term than a
// product NAME (possibly AI-guessed via resolveUrlTitle below, possibly
// just slightly different wording from Amazon's own listing title),
// confirmed worth using directly rather than only via the resolved name.
function asinFromUrl(url) {
const m = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i.exec(String(url || ''));
return m ? m[1].toUpperCase() : null;
}

// `link`, when given, is the exact page the item was captured from (any
// retailer, not just Tesco/Amazon) -- fetched directly rather than
// re-found by search, so a price from a shared link is never lost just
// because it's from somewhere else.
function shoppingSearchPrompt(item, link) {
return `Find where to buy "${item}" online in the UK.

HARD REQUIREMENTS, in order:
1. tesco.com and amazon.co.uk are BOTH MANDATORY -- Amazon must appear in your results every single time, never dropped even if a third retailer's results are cleaner or a multibuy variant is more interesting. If your first amazon.co.uk search comes up empty, try again (a plainer query, no site: prefix) before giving up -- do not simply omit Amazon.
2. Run a SEPARATE, SITE-SCOPED search per retailer -- \`site:tesco.com ${item}\`, \`site:amazon.co.uk ${item}\`, and one more for a third well-known UK retailer that suits this item (e.g. a pharmacy for a medicine, a hardware/homeware site for a cleaning product) -- not one combined general search, which tends to surface price-comparison or .com pages instead of the actual UK retailer page.
3. A search snippet frequently carries no price at all. For any retailer OTHER than Amazon, whenever a promising page turns up with no price in the snippet, FETCH that exact page (you have a fetch tool for this) and read the real price off it -- never report "no price shown" or drop a result just because the snippet itself lacked one. For amazon.co.uk specifically, DO NOT fetch the product page -- Amazon blocks this kind of automated fetch outright (it returns an error page, not the real one), so a fetch attempt there always fails and only wastes a tool call. Report the Amazon result with whatever price (if any) already appears in the search snippet itself, leave price blank otherwise, and move on -- getting the real Amazon price is handled by a separate mechanism outside this search.
4. At most 2 results per retailer, even if more variants exist -- don't let one retailer's multiple product variants crowd Amazon or the third retailer out of the response.
` + (link && !/amazon\./i.test(link) ? `5. Also check the exact price at this page, whichever retailer it's from: ${link}\n` : '')
+ (link && /amazon\./i.test(link) && asinFromUrl(link) ? `6. The exact Amazon product is ASIN ${asinFromUrl(link)} -- search \`site:amazon.co.uk ${asinFromUrl(link)}\` specifically, in addition to the name-based Amazon search in step 2, so the result is that exact listing and not a same-name variant. Still never fetch the Amazon page itself (see step 3).\n` : '')
+ 'For each result, note the retailer, the exact product name, the price if shown, the direct product page URL, and: '
+ 'for Tesco, any multibuy or Clubcard offer shown ("offer", e.g. "3 for 2", "Clubcard price £2.50" — blank if none); '
+ 'for Amazon, the Subscribe & Save price/discount if the page shows one ("subscribeSave", e.g. "£4.49 with 15% Subscribe & Save" — blank if not offered or not shown). '
+ `Then write one short, honest sentence of advice ("recommendation") comparing them. Note: the user does a standing Tesco order roughly weekly with a ~£50 minimum — that minimum is NOT a reason to steer away from Tesco for one small item, since it just rides along in an order that's happening anyway; only mention it as neutral context ("this can go in your next Tesco order"), never as a downside. Lead the recommendation with actual price and any offers found; flag Subscribe & Save when this reads as something bought repeatedly (a cleaning product, a toiletry), not for a clear one-off. `
+ 'Respond with ONLY a JSON object, no other text, no markdown fences, in this exact shape: '
+ '{"results":[{"retailer":"","name":"","price":"","url":"","offer":"","subscribeSave":""}],"recommendation":""}. '
+ 'retailer/name/price/offer/subscribeSave are clean, factual values only -- no meta-commentary about how you found it or whether it "shows up in search" (a real product page you reached is valid regardless of whether it happened to appear in that retailer\'s own on-site search results specifically) -- any caveat belongs only in the one recommendation sentence, if it\'s actually worth mentioning. '
+ 'Only include results with a real product URL you actually found (via search, or the given page) — never invent one. Best matches first, at most 6 results. If nothing useful turns up, return {"results":[],"recommendation":""}.';
}
// Best-effort leading-price parse ("£4.99", "4.99", "£12" -> 4.99/12) for a
// presentation-only sort — not a recommendation decision, that stays the
// model's own sentence above. A price that doesn't parse sinks to the end
// rather than being dropped, so an unparsed-but-real result still shows.
function parsePriceForSort(price) {
const m = /([\d]+(?:[.,]\d+)?)/.exec(String(price || ''));
return m ? parseFloat(m[1].replace(',', '.')) : Infinity;
}
async function searchShoppingItem(item, link) {
// allowed_callers: ["direct"] confirmed live as required here -- without
// it the API assumes a server tool might be invoked via programmatic
// (code-execution-triggered) tool calling, which Haiku 4.5 doesn't
// support, and rejects the request outright even though nothing here
// ever uses code execution.
// user_location biases results toward the UK -- confirmed live as a
// real gap without it: a generic "Method Floor Cleaner" query returned
// nothing usable for Amazon despite an obvious amazon.co.uk match,
// most likely because the search defaulted toward .com/US results for
// a query with no location signal at all.
// web_fetch is NOT conditional on `link` -- confirmed live as a real gap
// without it: web_search alone found the right retailer product page, but
// a search SNIPPET routinely carries no price at all, and with no fetch
// tool available the model had no way to go further and actually read one
// off the page. Always available now, for Tesco/the third retailer (the
// prompt above explicitly excludes Amazon from this -- confirmed live as
// a dead end, Amazon blocks automated fetches outright, so a fetch there
// never gets a price, it only burns a tool call and the max_tokens budget
// chasing one; max_uses capped at 2 to match "at most one fetch per
// non-Amazon retailer" now that Amazon is never a fetch target).
const tools = [{
type: 'web_search_20260209', name: 'web_search', max_uses: 4, allowed_callers: ['direct'],
user_location: { type: 'approximate', country: 'GB' },
}, {
type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2, allowed_callers: ['direct'],
}];
const { data: raw } = await callAnthropic(
[{ type: 'text', text: shoppingSearchPrompt(item, link) }],
SHOPPING_SEARCH_MAX_TOKENS,
SHOPPING_SEARCH_MODEL,
'Shopping search',
tools,
// The one caller that was still on Sonnet 5's DEFAULT effort, which is
// 'high' -- "thinks on most requests and at greater length". That was
// never a decision: the model was raised from Haiku for Amazon
// reliability (13 Sept) and the effort argument simply wasn't passed,
// so every search has been paying for long thinking on top of the
// dearer model ever since. Raising SHOPPING_SEARCH_MAX_TOKENS to 8000
// straight afterwards was treating the symptom -- the budget was being
// eaten by thinking, not by the answer.
//
// 'medium' rather than the 'low' every other caller uses: those are
// single-shot extractions, this is multi-round tool orchestration with
// hard constraints (a search per retailer, a conditional fetch, Amazon
// mandatory) -- exactly what the cheap tier was measured under-
// following before. Medium keeps room to follow them without thinking
// at length on a task that is mostly sequencing.
SHOPPING_SEARCH_EFFORT,
);
const results = Array.isArray(raw && raw.results) ? raw.results : [];
const sorted = results.filter((r) => r && r.url).slice(0, 6).map((r) => ({
retailer: String(r.retailer || ''), name: String(r.name || ''), price: String(r.price || ''), url: String(r.url || ''),
offer: String(r.offer || ''), subscribeSave: String(r.subscribeSave || ''),
})).sort((a, b) => parsePriceForSort(a.price) - parsePriceForSort(b.price));
return { results: sorted, recommendation: String((raw && raw.recommendation) || '') };
}

// Same web_search+web_fetch tool shape as searchShoppingItem above, for a
// genuinely different question: not "where's this cheapest" across
// Tesco/Amazon, but "does this designer item turn up anywhere OUTSIDE the
// brand's own site" -- a set-completion search (setfinder.js) only ever
// checks Agent Provocateur's own storefront, but a discontinued or
// clearance piece routinely resurfaces on eBay, or in a department
// store's own designer lingerie section, neither of which the brand's own
// site would ever mention.
function broaderRetailSearchPrompt(query) {
return `Find where else "${query}" might be available to buy online in the UK, OUTSIDE the brand's own website -- specifically check eBay UK (ebay.co.uk) and well-known UK department stores that sometimes stock designer lingerie (e.g. House of Fraser, Selfridges, John Lewis, Harvey Nichols, Debenhams).

HARD REQUIREMENTS:
1. Run a SEPARATE, SITE-SCOPED search for ebay.co.uk, and at least one more for a department store likely to carry this brand -- not one combined general search, which tends to surface price-comparison pages instead of a real listing.
2. For an eBay result specifically, note the LISTING CONDITION exactly as the listing itself states it ("New with tags", "New without tags", "Used", "Pre-owned", etc.) in a "condition" field -- never guess or infer one, leave it blank if the listing genuinely doesn't say.
3. A search snippet frequently carries no price. Whenever a promising page turns up with no price in the snippet, FETCH that exact page and read the real price off it.
4. At most 3 results per site.

For each result, note the site/retailer, the exact listing title, the price if shown, the condition (eBay only, "" elsewhere), and the direct URL.
Respond with ONLY a JSON object, no other text, no markdown fences: {"results":[{"retailer":"","name":"","price":"","condition":"","url":""}]}.
Only include results with a real URL you actually found via search or a fetch -- never invent one. If nothing useful turns up anywhere, return {"results":[]}.`;
}
async function searchAgentProvocateurElsewhere(query) {
const tools = [{
type: 'web_search_20260209', name: 'web_search', max_uses: 4, allowed_callers: ['direct'],
user_location: { type: 'approximate', country: 'GB' },
}, {
type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2, allowed_callers: ['direct'],
}];
const { data: raw } = await callAnthropic(
[{ type: 'text', text: broaderRetailSearchPrompt(query) }],
SHOPPING_SEARCH_MAX_TOKENS, SHOPPING_SEARCH_MODEL, 'Broader AP search', tools, SHOPPING_SEARCH_EFFORT,
);
const results = Array.isArray(raw && raw.results) ? raw.results : [];
return results.filter((r) => r && r.url).slice(0, 8).map((r) => ({
retailer: String(r.retailer || ''), name: String(r.name || ''), price: String(r.price || ''),
condition: String(r.condition || ''), url: String(r.url || ''),
})).sort((a, b) => parsePriceForSort(a.price) - parsePriceForSort(b.price));
}

// A different question again: not "where can I buy this", but "what do
// CURRENT eBay listings for this style/piece suggest it would sell for" --
// used to estimate resale value for something already owned (shopping.js's
// inventory panel). Deliberately ignores colour/size (per the user's own
// framing: resale value tracks the style and piece, not the specific
// colourway or size someone happens to own) and never fetches a listing
// page -- eBay's own search RESULTS page already shows the price for
// every listing, so there's nothing a fetch would add that a careful
// search doesn't already have, unlike the "snippet has no price" problem
// the other two searches above exist to work around.
function ebayResaleSearchPrompt(query) {
return `Search eBay UK (ebay.co.uk) for "${query}" and report what CURRENT listings suggest this would sell for -- this is a resale-value estimate for something already owned, not a purchase search.

1. Search ebay.co.uk for the item. Note the price and condition ("New with tags", "New without tags", "Used", "Pre-owned", etc. -- exactly as each listing states it, never guessed) for every genuinely matching listing you find, up to 8.
2. Colour and exact size don't matter here -- a listing for the same style/piece in a different colour or size is still a valid comparable for resale value, so don't filter those out.
3. Never fetch a listing page -- eBay's own search results already show price and condition for each one.
4. The "estimate" you give MUST be based on "New with tags" (BNWT) listings specifically, NOT "Used"/"Pre-owned"/"New without tags" ones -- the owned item is unworn with tags still on, so a Used listing's price is not a comparable for it and would understate what it's actually worth. If you found any BNWT listings, base "estimate" only on those; only fall back to the other conditions if truly nothing BNWT turned up at all. Still report every listing you found in "listings" regardless of condition (and its real condition), for reference -- that's where the BNWT-vs-not distinction is visible, not in "estimate" itself.

"estimate" is NUMBERS ONLY, never a sentence or any explanation -- the reader sees the full reasoning in "listings" already. Either a single figure like "~£74", or a range like "£32-£114" if prices vary. No words at all beyond the £ sign and digits (not even "BNWT" or "approx"). Use "" only if nothing comparable turned up at all.

Respond with ONLY a JSON object, no other text, no markdown fences: {"listings":[{"name":"","price":"","condition":"","url":""}],"estimate":""}`;
}
// Belt-and-braces against prompt drift or a model that just doesn't
// comply: pulls every £ amount out of whatever "estimate" came back and
// reformats it as bare numbers, regardless of how much surrounding
// prose arrived with it -- confirmed live as a real problem (a full
// sentence like "No listings explicitly labeled... range from about
// £31.90 to £113.89, so that's the best current resale estimate
// available" shown verbatim where a short figure belongs).
function cleanEstimateText(raw) {
const amounts = [...String(raw || '').matchAll(/£\s*([\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1].replace(/,/g, '')));
if (!amounts.length) return String(raw || '').trim();
if (amounts.length === 1) return `~£${Math.round(amounts[0])}`;
const low = Math.round(Math.min(...amounts));
const high = Math.round(Math.max(...amounts));
return low === high ? `~£${low}` : `£${low}-£${high}`;
}
async function searchEbayResaleEstimate(query) {
const tools = [{
type: 'web_search_20260209', name: 'web_search', max_uses: 2, allowed_callers: ['direct'],
user_location: { type: 'approximate', country: 'GB' },
}];
const { data: raw } = await callAnthropic(
[{ type: 'text', text: ebayResaleSearchPrompt(query) }],
SHOPPING_SEARCH_MAX_TOKENS, SHOPPING_SEARCH_MODEL, 'eBay resale estimate', tools, SHOPPING_SEARCH_EFFORT,
);
const listings = Array.isArray(raw && raw.listings) ? raw.listings : [];
return {
listings: listings.filter((l) => l && l.url).slice(0, 8).map((l) => ({
name: String(l.name || ''), price: String(l.price || ''), condition: String(l.condition || ''), url: String(l.url || ''),
})).sort((a, b) => parsePriceForSort(a.price) - parsePriceForSort(b.price)),
estimate: cleanEstimateText((raw && raw.estimate) || ''),
};
}

// A genuinely different question from searchEbayResaleEstimate just
// above: that one is "what would this style/piece sell for, any colour/
// size" (a resale estimate, colour/size deliberately ignored); the
// exact-missing-piece eBay search (setcompletion.js's eBay fallback,
// "Search eBay now" in Inventory) used to live here too, but is now a
// real fetch against eBay's own structured search filters
// (retailers/ebay.js) rather than an AI web search -- confirmed live
// those filters genuinely narrow by band/cup/colour (bras) and size/
// colour (knickers), so there's no need to ask a model to go looking.
// This one (department stores, not eBay) keeps the same colour/size
// hard-requirement shape that search used, since completing one
// particular set is still the point, not "anything similar in the
// range" -- but AI stays the right tool here, unlike eBay: there's no
// one well-understood site with known filters to fetch directly, just
// "somewhere among several possible UK stores".
function departmentStoreMissingPieceSearchPrompt(query, colour, boundsText) {
return `Find "${query}" in stock NEW at a UK department store or other retailer -- specifically check well-known UK stores that sometimes stock designer lingerie (e.g. House of Fraser, Selfridges, John Lewis, Harvey Nichols, Debenhams). Do NOT check eBay, Vinted, Depop or any other resale/marketplace site -- that's a separate search.

HARD REQUIREMENTS:
1. The colour must match "${colour}" exactly (or an unambiguous synonym/shade the listing itself states) -- do not report a listing in a different colour just because it's the same style.
2. The size must fall within this range: ${boundsText}. Read the size from the listing's own title/description; skip anything outside this range or where the size can't be determined.
3. Run a SEPARATE, SITE-SCOPED search per store rather than one combined general search, which tends to surface price-comparison pages instead of a real listing.
4. A search snippet frequently carries no price. Whenever a promising page turns up with no price in the snippet, FETCH that exact page and read the real price and size availability off it.
5. At most 3 results, best (closest match, then cheapest) first.

For each result, note the retailer, the exact listing title, the price, and the direct URL.
Respond with ONLY a JSON object, no other text, no markdown fences: {"results":[{"retailer":"","name":"","price":"","url":""}]}. Only include a result with a real URL you actually found via search or a fetch -- never invent one. If nothing matches both the colour and size range at any store, return {"results":[]}.`;
}
async function searchDepartmentStoresForMissingSetPiece(query, colour, boundsText) {
const tools = [{
type: 'web_search_20260209', name: 'web_search', max_uses: 4, allowed_callers: ['direct'],
user_location: { type: 'approximate', country: 'GB' },
}, {
type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2, allowed_callers: ['direct'],
}];
const { data: raw } = await callAnthropic(
[{ type: 'text', text: departmentStoreMissingPieceSearchPrompt(query, colour, boundsText) }],
SHOPPING_SEARCH_MAX_TOKENS, SHOPPING_SEARCH_MODEL, 'Department-store missing-piece search', tools, SHOPPING_SEARCH_EFFORT,
);
const results = Array.isArray(raw && raw.results) ? raw.results : [];
const first = results.find((r) => r && r.url);
return first ? {
name: String(first.name || ''), retailer: String(first.retailer || ''), price: String(first.price || ''), url: String(first.url || ''),
} : null;
}

// Quarterly Airbnb rate-adjustment proposals (js/features/airbnbrates.js)
// -- real, confirmed demand-driving London dates (concerts, England
// matches, Wimbledon, NYE, bank holidays...) over a long look-ahead
// window, since a ticket on-sale date or a fixture list can land many
// months before the date itself. A genuine web-search question, not
// something to answer from training data alone -- a 13-month-out event
// calendar is exactly the kind of thing that's wrong unless actually
// looked up. `alreadyProposed` is sent back to the model explicitly (on
// top of the caller's own after-the-fact dedup) so a repeat suggestion
// is avoided at the source, not just filtered out afterwards.
const RATE_REVIEW_MODEL = useModel('claude-sonnet-5-5');
const RATE_REVIEW_MAX_TOKENS = 8000;
const RATE_REVIEW_EFFORT = 'medium';
function airbnbRateReviewPrompt({ listings, windowStart, windowEnd, alreadyProposed, count, area }) {
return `You're helping a London host review short-let pricing for ${listings.length} premium room listing(s) (£150+/night normally) ${area ? `near ${area}` : 'in London'}.

Find up to ${count} specific date ranges, between ${windowStart} and ${windowEnd}, where real demand in London would justify a price increase above the normal rate: major concerts/gigs at venues a visitor would travel in for (The O2, Wembley Stadium/Arena, Tottenham Hotspur Stadium, Emirates Stadium, large London arenas/stadiums generally), England international matches, Wimbledon, other major sporting finals held in or near London, New Year's Eve, and any other genuinely demand-driving event or bank holiday weekend you can CONFIRM with a real search.

LISTINGS (every listing is the same kind of premium room in the same location -- pick whichever one(s) a proposal applies to, but don't try to invent a DIFFERENT reason per listing just for variety; the room TYPE (en-suite, double, whole flat...) isn't what drives the uplift here, the event and the location are):
${listings.map((l) => `- ${l.label}`).join('\n')}

ALREADY PROPOSED in an earlier review -- do not suggest any of these again, even a nearby or slightly different date range for the same event:
${alreadyProposed.length ? alreadyProposed.map((p) => `- ${p.reason}, ${p.startDate} to ${p.endDate}`).join('\n') : '(none yet -- this is the first review)'}

The real point of each proposal is the WHY behind the SIZE of the uplift -- not just "there's an event", but why THIS much, for THIS listing's actual location. A reader should be able to tell a small bump from a big one and see the reasoning, not just the number. In "notes", cover:
1. What makes the demand big or small -- the event's own real scale (a stadium's capacity, whether it's a one-off or a short residency, how far fans typically travel for it, how it compares to a similar past event if you can find one) -- not an assumed "big event = big uplift".
2. The actual journey from ${area || 'the listing'} to the venue/area -- which line, how many stops or minutes -- since that's what makes THIS location relevant to THAT event specifically, not a generic "London is handy for everything".
3. Any real, search-confirmed data point backing the number -- a reported price surge for the same or a similar past event, a sell-out/high-demand signal, typical hotel/short-let pricing behaviour around it -- cited plainly, never invented. If you can't find a supporting data point, say the uplift is a judgement call based on (1) and (2) alone rather than implying evidence that isn't there.

HARD REQUIREMENTS:
1. Every date range needs a REAL, SEARCH-CONFIRMED reason with an actual date -- if you can't confirm a specific date for an event, leave it out rather than guess one.
2. State the uplift as EITHER a percentage OR a flat £ amount above the normal rate (whichever reads more naturally for that event) -- set the other to null.
3. Suggest a minimum-stay in nights where a host would normally want one around a big event (most hosts ask for 2-3+ nights rather than letting a single peak night go alone) -- or null if no change is needed.
4. At most ${count} proposals, best (most confident, highest real demand) first, spread across the date window rather than clustering in one month where the real events genuinely allow it.

Respond with ONLY a JSON object, no other text, no markdown fences: {"proposals":[{"listing":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","reason":"","upliftPct":null,"upliftAmount":null,"minStayNights":null,"notes":""}]}. "reason" is a short label for the event itself (e.g. "Oasis at Wembley Stadium"); "notes" is where the WHY above goes, in full. "listing" must exactly match one of the listing names given above. Use upliftPct OR upliftAmount, never both non-null. If you can't confirm anything real for a slot, return fewer than ${count} rather than padding with a guess.`;
}
async function generateAirbnbRateReview({ listings, windowStart, windowEnd, alreadyProposed, count, area }) {
const tools = [{
type: 'web_search_20260209', name: 'web_search', max_uses: 8, allowed_callers: ['direct'],
user_location: { type: 'approximate', country: 'GB' },
}, {
type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 4, allowed_callers: ['direct'],
}];
const { data: raw } = await callAnthropic(
[{ type: 'text', text: airbnbRateReviewPrompt({ listings, windowStart, windowEnd, alreadyProposed, count, area }) }],
RATE_REVIEW_MAX_TOKENS, RATE_REVIEW_MODEL, 'Airbnb rate review', tools, RATE_REVIEW_EFFORT,
);
const proposals = Array.isArray(raw && raw.proposals) ? raw.proposals : [];
return proposals
.filter((p) => p && p.listing && p.startDate && p.endDate && p.reason)
.slice(0, count)
.map((p) => ({
listing: String(p.listing), startDate: String(p.startDate), endDate: String(p.endDate), reason: String(p.reason),
upliftPct: p.upliftPct != null && Number.isFinite(Number(p.upliftPct)) ? Number(p.upliftPct) : null,
upliftAmount: p.upliftAmount != null && Number.isFinite(Number(p.upliftAmount)) ? Number(p.upliftAmount) : null,
minStayNights: p.minStayNights != null && Number.isFinite(Number(p.minStayNights)) ? Number(p.minStayNights) : null,
notes: String(p.notes || ''),
}));
}

// A genuinely different question from scanSwitchOffers (switchoffers.js):
// not "what NEW switch bonus am I eligible for", but "is one of my OWN
// existing current accounts bringing so little ongoing benefit that
// moving it is worth considering" -- weighing two things that actually
// need READING AND JUDGING free text (the account's own recorded deal
// against what's on offer elsewhere, and a bank's own switch-exclusion
// wording), NOT a third thing that doesn't: whether the alternative is a
// Current Account Switch Service (CASS) participant. That one has a
// real, authoritative, machine-readable answer -- the actual participant
// list at currentaccountswitch.co.uk/banks-building-societies/ -- so
// switchoffers.js's checkAccountValue fetches and name-matches against
// it directly (cassParticipants/isCassParticipant) rather than asking
// the model to search the web and guess at something that's just a
// lookup. Confirmed live: a web-search tool here was overkill AND less
// reliable than the real list for a question the real list already
// answers exactly.
// cashbackText/switchText are the two sections of the SAME MSE page
// (switchoffers.js's extractSection, anchored at "cashback" and "switch"
// respectively) -- one fetch already covers both, so this is always
// called alongside (never instead of) the switch-offers scan rather than
// costing a second page fetch of its own.
function accountValueReviewPrompt(cashbackText, switchText, ownAccounts) {
return `Below is the "ongoing cashback & perks" section of MoneySavingExpert's bank account comparison page, followed by its "switch bonuses" section (same page), followed by my own current accounts.

ONGOING CASHBACK/PERKS SECTION:
"""
${cashbackText}
"""

SWITCH BONUSES SECTION (for checking exclusion wording below):
"""
${switchText}
"""

MY OWN CURRENT ACCOUNTS (JSON):
${JSON.stringify(ownAccounts)}

For each of my own accounts, decide whether it's bringing meaningfully LESS ongoing benefit than something listed in the cashback/perks section above (weigh its own recorded deal/dealOngoing/accountFee against the account fee, if any, that account actually charges). Skip any account that's already clearly a good deal, or where there's too little information to judge -- only report ones genuinely worth a second look.

For each one worth reporting:
1. Name a SPECIFIC alternative from the cashback/perks section above, with its real perk as stated there, and the alternative's own provider name on its own (e.g. "Chase", not "Chase current account") so it can be matched against a participant list afterwards.
2. Check the SWITCH BONUSES section for my CURRENT bank's own switch-bonus wording (e.g. "no account since 1 Jan 2023", "no previous bonus ever"). If closing my current account would help me qualify for a FUTURE switch bonus from that same bank later, say so explicitly -- staying put can itself be what's blocking it, not protecting it. If the exclusion is permanent ("never held one") rather than date-based, say that instead -- leaving and coming back wouldn't help.

Reply with ONLY a JSON object, no other text, no markdown fences:
{"reviews":[{"currentBank":"","currentAccountName":"","currentBenefitSummary":"","suggestedProvider":"","suggestedPerkSummary":"","futureEligibilityNote":"","recommendation":""}]}
"recommendation" is one or two honest sentences weighing both factors together -- never just "switch to X", say why, including any future-eligibility caveat that actually matters. If nothing is worth flagging, reply {"reviews":[]}.`;
}
// Sized the same as switchoffers.js's own SWITCH_MAX_TOKENS, for the same
// reason confirmed live there: two whole page sections is a lot for the
// model to think through at default (high) effort before it ever gets to
// the JSON answer, and a thinking-exhausted call returns no answer at
// all (stop_reason: 'max_tokens') rather than a short one.
const ACCOUNT_VALUE_MAX_TOKENS = 16000;
async function analyseOngoingAccountValue(cashbackText, switchText, ownAccounts) {
const { data: raw } = await callTextJson(
accountValueReviewPrompt(cashbackText, switchText, ownAccounts),
ACCOUNT_VALUE_MAX_TOKENS, SHOPPING_SEARCH_MODEL, 'Ongoing account value review',
// Same reasoning as switchoffers.js's own SWITCH_MODEL comment --
// interpreting exclusion wording deserves a real reasoning pass, not
// the cheap tier.
undefined,
);
const reviews = Array.isArray(raw && raw.reviews) ? raw.reviews : [];
return reviews.map((r) => ({
currentBank: String(r?.currentBank || ''), currentAccountName: String(r?.currentAccountName || ''),
currentBenefitSummary: String(r?.currentBenefitSummary || ''),
suggestedProvider: String(r?.suggestedProvider || ''), suggestedPerkSummary: String(r?.suggestedPerkSummary || ''),
futureEligibilityNote: String(r?.futureEligibilityNote || ''),
recommendation: String(r?.recommendation || ''),
}));
}

// ---- Resolving a pasted URL into a real title ----
//
// The "🪄 Resolve title" action every quick-add input (Tasks, Shopping,
// Planner ideas, Job hunt) offers when what got typed/pasted is just a
// bare URL -- confirmed live as a real gap: an Amazon link pasted into
// Shopping's own capture input became a task titled with the entire raw
// URL, and the link itself was never even saved by that input at all.
const RESOLVE_URL_MODEL = useModel('claude-sonnet-5-5');
const RESOLVE_URL_MAX_TOKENS = 2000;

// Same web_search/web_fetch pair, UK bias, and Amazon-fetch exclusion
// searchShoppingItem already proved out live above -- reused as-is, not
// a second lookup mechanism.
function resolveUrlTools() {
return [
{ type: 'web_search_20260209', name: 'web_search', max_uses: 3, allowed_callers: ['direct'], user_location: { type: 'approximate', country: 'GB' } },
{ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2, allowed_callers: ['direct'] },
];
}

async function resolveUrlTitle(url) {
const prompt = `This URL was pasted somewhere a short, human-readable TITLE is needed instead of the raw link: "${url}"

Use web_search to find out what this page/product/listing actually is (a retailer product page, an article, a listing, anything else). For an amazon.* URL specifically, do NOT use web_fetch on it -- Amazon blocks automated fetches outright, so it only wastes a tool call; the search result's own snippet almost always already has the product name. For any other domain, web_fetch the page itself if search alone doesn't give a clear enough title.

Reply with ONLY a JSON object, no other text, no markdown fences: {"title":""} -- a short, specific title as you'd want to see it in a task list (e.g. "Sudafed Blocked Nose Spray, 15ml", not "Amazon.co.uk: Sudafed Blocked Nose Spray..."), or "" if you genuinely can't tell what it is.`;
const { data } = await callAnthropic([{ type: 'text', text: prompt }], RESOLVE_URL_MAX_TOKENS, RESOLVE_URL_MODEL, 'Resolve URL title', resolveUrlTools());
return String((data && data.title) || '').trim();
}

// Same idea as resolveUrlTitle, but for Job hunt's two separate fields --
// a job posting's own page title is rarely just "Company — Role" cleanly,
// so this asks for the two parts directly rather than splitting a title
// string after the fact.
async function resolveJobPostingUrl(url) {
const prompt = `This URL is a job listing/posting, pasted somewhere that needs the hiring company and the role kept as two SEPARATE fields, not the raw link: "${url}"

Use web_search (and web_fetch the page itself if the search result snippet doesn't already make both clear) to find out which company is hiring and for what role/job title.

Reply with ONLY a JSON object, no other text, no markdown fences: {"company":"","role":""} -- leave either "" if you genuinely can't tell.`;
const { data } = await callAnthropic([{ type: 'text', text: prompt }], RESOLVE_URL_MAX_TOKENS, RESOLVE_URL_MODEL, 'Resolve job posting URL', resolveUrlTools());
return { company: String((data && data.company) || '').trim(), role: String((data && data.role) || '').trim() };
}

// Same idea as resolveUrlTitle again, for the one part of a book record
// no free, keyless catalogue carries: Open Library's search (catalogue.js
// searchTitle/searchOpenLibrary) answers title/author/year/cover from an
// ISBN instantly, but has no series, series order or reading-age fields
// at all -- the things you'd actually go and google. Best-effort, every
// field left blank rather than guessed when genuinely unclear; the
// caller shows them as editable suggestions, never saves them silently.
async function resolveBookDetails(title, author) {
const who = author ? ` by ${author}` : '';
const prompt = `This is a children's book: "${title}"${who}.

Use web_search to find out: (1) which SERIES it belongs to, if any, and its position/order within that series (a bare number, e.g. "3" for the third book -- omit if it's a standalone book or you can't find a clear series order); (2) the publisher-recommended reading age range, as a MINIMUM and MAXIMUM age in whole years (e.g. a "5-7 years" label means min 5, max 7).

Reply with ONLY a JSON object, no other text, no markdown fences: {"series":"","seriesOrder":"","minAge":"","maxAge":""} -- leave any field "" you can't find a clear answer for. Never guess an age range from the book's general reputation alone; only report one if a retailer or publisher actually states it.`;
const { data } = await callAnthropic([{ type: 'text', text: prompt }], RESOLVE_URL_MAX_TOKENS, RESOLVE_URL_MODEL, 'Resolve book details', resolveUrlTools());
return {
series: String((data && data.series) || '').trim(),
seriesOrder: String((data && data.seriesOrder) || '').trim(),
minAge: String((data && data.minAge) || '').trim(),
maxAge: String((data && data.maxAge) || '').trim(),
};
}

// The "find the rest of the range" ask for a book series -- same shape
// as agentprovocateur.js's own findRangeItems/jsonLdRangeItems existing
// for exactly this reason on the shopping side ("you added one Lorna
// item, here's the rest of the Lorna range to choose from"), except
// there's no retailer catalogue to scrape for a book series, so this
// asks the model to find the list instead. Best-effort: an empty array
// means genuinely nothing found, not an error.
async function resolveSeriesBooks(series, author) {
const who = author ? ` by ${author}` : '';
const prompt = `List every book in the "${series}"${who} series, in reading/publication order.

Use web_search to find the complete, correct list.

Reply with ONLY a JSON object, no other text, no markdown fences: {"books":[{"title":"","seriesOrder":""}]} -- seriesOrder is a bare number as a string ("1","2"...). Omit any book you can't confirm is actually part of this series. Empty "books":[] if you can't find a reliable list at all.`;
const { data } = await callAnthropic([{ type: 'text', text: prompt }], RESOLVE_URL_MAX_TOKENS, RESOLVE_URL_MODEL, 'Resolve series books', resolveUrlTools());
const books = Array.isArray(data && data.books) ? data.books : [];
return books.map((b) => ({ title: String(b.title || '').trim(), seriesOrder: String(b.seriesOrder || '').trim() })).filter((b) => b.title);
}

// ---- Product identification from a photo ----
//
// Only needed for the image-marker capture path (captureOutcomes.js's
// 'supermarket' outcome) -- a marker-triggered capture has no real product
// name yet, just a filename, and searching for that wouldn't find anything.
// Text/voice/URL captures already have a real title and skip this entirely.
// Cheap/fast tier, same as quickScanScreenshot's own reasoning: reading a
// product off its packaging is straightforward recognition, not a task that
// benefits from a bigger model.
const IDENTIFY_PRODUCT_MODEL = useModel('claude-haiku-5-5');
// Was 200 under Haiku 4.5 -- same headroom reason as QUICK_SCAN_MAX_TOKENS.
const IDENTIFY_PRODUCT_MAX_TOKENS = 400;
async function identifyProduct(file) {
const base64 = await fileToBase64(file);
const prompt = 'This photo shows a household, grocery, or pharmacy product (or its packaging/label, possibly empty -- being photographed as a reminder to buy more). Identify the exact product name and brand as you\'d search for it online, e.g. "Method Floor Cleaner, Lavender" or "Sudafed Blocked Nose 12 tablets". Reply with ONLY a JSON object, no other text: {"name":""} -- empty string if you can\'t make out a specific product.';
const { data } = await callVision(base64, file.type, prompt, IDENTIFY_PRODUCT_MAX_TOKENS, IDENTIFY_PRODUCT_MODEL, 'low', 'Photo import: product');
return String((data && data.name) || '').trim();
}

// ---- Translation ----
//
// A free, local Chrome LanguageDetector check happens client-side before
// this is ever called (see tinderimport.js) — this is only reached once
// that's confirmed the text isn't already English, so a cheap/fast model
// is the right call here rather than whatever vision model Settings has
// configured for photo work.
const TRANSLATE_MODEL = useModel('claude-haiku-5-5');
// Was 800 under Haiku 4.5 -- same headroom reason as QUICK_SCAN_MAX_TOKENS.
const TRANSLATE_MAX_TOKENS = 1200;
function translatePrompt(text) {
return `Detect the language of this dating-profile text and translate it into natural English. Text: ${JSON.stringify(text)}\n\n`
+ 'Reply with ONLY a JSON object, no other text, no markdown fences: {"language":"Spanish","translation":"..."} — "language" is the English name of the detected language (e.g. "Spanish", "Russian"), or "English" if it\'s already English (in which case "translation" can just repeat the original text).';
}
async function translateText(text) {
const { data } = await callAnthropic(
[{ type: 'text', text: translatePrompt(text) }],
TRANSLATE_MAX_TOKENS, TRANSLATE_MODEL, 'Translation', null, 'low',
);
return {
language: String((data && data.language) || '').trim(),
translation: String((data && data.translation) || '').trim(),
};
}

// ---- Name romanization ----
//
// A guest's name as Airbnb's own confirmation email carries it (their
// profile name, in whatever script they typed it in) isn't something to
// "translate" -- a name has no meaning to translate, just a standard
// Latin-alphabet form. Distinct, narrower prompt from translatePrompt
// above rather than a reuse of its dating-profile-specific wording.
// Same cheap/fast tier: this is a lookup, not reasoning.
const ROMANIZE_MODEL = useModel('claude-haiku-5-5');
// Was 200 under Haiku 4.5 -- same headroom reason as QUICK_SCAN_MAX_TOKENS.
const ROMANIZE_MAX_TOKENS = 400;
function romanizeNamePrompt(name) {
return `Give the standard English-readable (Latin-alphabet) form of this person's name, as it would normally be written in English -- given name first if that's the usual convention for the name's origin, standard romanization for a non-Latin script (e.g. Korean "은영 박" -> "Eunyoung Park"). Name: ${JSON.stringify(name)}\n\n`
+ 'Reply with ONLY a JSON object, no other text, no markdown fences: {"name":"Eunyoung Park"}';
}
async function romanizeName(name) {
const { data } = await callAnthropic(
[{ type: 'text', text: romanizeNamePrompt(name) }],
ROMANIZE_MAX_TOKENS, ROMANIZE_MODEL, 'Guest name romanization', null, 'low',
);
return String((data && data.name) || '').trim();
}

// ---- Capture intent parsing (voice / one-shot text capture) ----
//
// Turns free text -- typed, or transcribed from live speech or a shared
// audio clip -- into a small ordered list of steps against this app's real
// record types, from a fixed, closed vocabulary the executor
// (voicecapture.js) knows how to run. Structured extraction, not
// open-ended tool use -- the step vocabulary is closed, so one JSON-
// returning call is the right tier (same "nuanced reading, not deep
// reasoning" tier PROFILE_MODEL's own comment describes). Sonnet 5, not
// Haiku: resolving "1st November to 5th" against today's date, and
// picking which existing trip "my Lisbon trip" means, takes more judgement
// than a lookup.
const CAPTURE_INTENT_MODEL = useModel('claude-sonnet-5-5');
const CAPTURE_INTENT_MAX_TOKENS = 2000;
function captureIntentPrompt(text, trips) {
const tripList = trips.length
? trips.map((t) => `- id ${t.id}: "${t.title}"${t.startDate ? ` (${t.startDate} to ${t.endDate || t.startDate})` : ''}`).join('\n')
: '(none yet)';
return `Today is ${todayStr()}. Turn this instruction into an ordered list of steps this app can execute. Instruction: ${JSON.stringify(text)}\n\n`
+ `Existing trips -- match a phrase like "my Lisbon trip" against these by name; use the real id if one clearly matches, or "__new__" with a newTripTitle if none does or the instruction explicitly says to create one:\n${tripList}\n\n`
+ 'Each step is one JSON object, one of these exact shapes -- omit fields you have nothing for rather than inventing a value:\n'
+ '{"type":"project","title":"..."} -- ONLY when the instruction explicitly asks for a project/group of tasks (e.g. "create a project for X with tasks..."), not for an ordinary multi-item capture. Comes FIRST, before the tasks that belong to it.\n'
+ '{"type":"task","title":"...","notes":"...","due":"YYYY-MM-DD","partOfProject":true} -- set partOfProject ONLY when this task belongs under a "project" step earlier in THIS SAME list (it attaches to that one, not to any pre-existing project); omit it entirely for a standalone task, including when the instruction is just several unrelated things to remember\n'
+ '{"type":"reading","title":"...","url":"...","notes":"..."}\n'
+ '{"type":"media","kind":"film|tv|album|track|podcast|other","title":"...","creator":"...","year":"YYYY","url":"...","notes":"..."} -- something to watch or listen to ("watch The Bear", "get the new Sault album")\n'
+ '{"type":"trip","title":"...","destinations":["..."],"startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD"}\n'
+ '{"type":"tripActivity","tripId":"<existing id, or __new__>","newTripTitle":"...","title":"...","date":"YYYY-MM-DD"}\n'
+ '{"type":"connection","name":"..."}\n'
+ '{"type":"placeConnection","tripId":"<existing id, or __new__>","newTripTitle":"...","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD"} -- this step is ALWAYS placing whoever a preceding "connection" step in this same list just created, never an existing person you were not asked to create\n\n'
+ 'Resolve every relative or partial date against today\'s date and, for a range like "1st November to 5th", against the month already established earlier in the same instruction. If the instruction is one simple thing (a reminder, a link to read later), return just one step -- don\'t invent steps nothing in the text asked for.\n\n'
+ 'Reply with ONLY a JSON object, no other text, no markdown fences: {"steps":[{...}, ...]}';
}
async function parseCaptureIntent(text) {
const { data: appData } = await import('./state.js');
const trips = (appData.trips || []).map((t) => ({ id: t.id, title: t.title, startDate: t.startDate, endDate: t.endDate }));
const { data, runId } = await callAnthropic(
[{ type: 'text', text: captureIntentPrompt(text, trips) }],
CAPTURE_INTENT_MAX_TOKENS, CAPTURE_INTENT_MODEL, 'Capture intent parsing', null, 'low',
);
return { steps: Array.isArray(data && data.steps) ? data.steps : [], runId };
}

// ---- Wellness screenshot (Samsung Health) ----
//
// Reads one of four Samsung Health 7-day charts (Antioxidant index, AGEs
// index, Sleeping HRV, Sleeping heart rate) confirmed against real
// screenshots: each shows a
// row of day-of-month numbers under the chart, sometimes with an explicit
// "16–22 Aug"-style header and sometimes without (e.g. the HRV chart is
// often seen mid-scroll on a longer page, header cropped out). Structured
// extraction, same tier as profile parsing -- Sonnet 5, not the user's
// chosen vision model, for the same reasoning profilePrompt's own comment
// gives (nuanced reading, not deep reasoning).
const WELLNESS_MODEL = useModel('claude-sonnet-5-5');
// Confirmed live: this model returns a "thinking" content block even though
// nothing here ever requests one (no `thinking` param is sent) -- and that
// block counts against max_tokens the same as the actual answer. At 800,
// then even at 1500, the whole budget went to thinking and the call hit
// stop_reason:'max_tokens' with NO text block at all, let alone finished
// JSON. Unlike the matches-list extraction elsewhere in this file, a
// truncated JSON *object* also can't be salvaged the way a truncated array
// can (extractJson's salvageArrayPrefix only closes off a cut-off array), so
// this failed outright rather than degrading gracefully. Sized generously
// enough to leave real room after thinking, same "output tokens are cheap, a
// failed import isn't" reasoning PROFILE_MAX_TOKENS/MATCHES_MAX_TOKENS
// already use. If this model's thinking is actually an account-level default
// (an Anthropic Console setting on the API key, not something this app
// requests), no client-side token budget fixes the underlying waste -- worth
// checking there if this keeps needing headroom.
const WELLNESS_MAX_TOKENS = 4000;
// Bumped whenever wellnessPrompt()'s requested fields or WELLNESS_BANDS
// change -- same reason PROFILE_SCHEMA_VERSION exists above: without it,
// re-extracting the exact same screenshot after a prompt change would
// silently keep serving the OLD cached result forever, which is exactly
// what would happen re-testing the screenshots that motivated this.
const WELLNESS_SCHEMA_VERSION = 6;

// Real category-band numeric ranges, confirmed by the user against their
// own live Samsung Health app -- these charts have no numbered y-axis, but
// the bands they ARE labelled with (Low/Adequate/High/...) correspond to
// fixed, known ranges. Feeding the model the band ORDER (so it can match
// what's actually printed on the chart) and doing the label->range->value
// lookup here, rather than asking the model to recall or reproduce these
// numbers itself, keeps the one part that must be exactly right out of
// generation entirely.
const WELLNESS_BANDS = {
ages: [
{ label: 'low', min: 190, max: 398 },
{ label: 'adequate', min: 398, max: 436 },
{ label: 'high', min: 436, max: 644 },
{ label: 'very high', min: 644, max: 796 },
],
antioxidant: [
{ label: 'very low', min: 0, max: 49 },
{ label: 'low', min: 50, max: 74 },
{ label: 'adequate', min: 75, max: 100 },
],
};

function bandRange(metric, label) {
const bands = WELLNESS_BANDS[metric];
if (!bands) return null;
const norm = String(label || '').trim().toLowerCase();
return bands.find((b) => b.label === norm) || null;
}

// Same top-to-bottom screen order named in wellnessPrompt() below --
// exported as data here (not just prose in the prompt) so
// resolveBandedDayValue can turn "N band labels" into "N+1 boundary
// y-fractions" without re-deriving the order from anywhere else.
const WELLNESS_BAND_SCREEN_ORDER = {
antioxidant: ['adequate', 'low', 'very low'],
ages: ['very high', 'high', 'adequate', 'low'],
};

// Confirmed live: asking the model to directly judge "how far up within
// this band" a dot sits (a 0.0-1.0 fraction, no anchor to check itself
// against) produced wildly wrong values -- two dots visibly almost level
// with a known-correct 41 came back as ~2. Proportional-position-within-an-
// unlabelled-region is exactly the kind of fine judgement vision models are
// unreliable at. What they ARE reliably good at (this app's own matches-
// screenshot importer already relies on it for avatar bounding boxes) is
// reporting a coordinate anchored to something visible -- so the model's
// job here is now just "where is each gridline, where is each dot", both
// plain pixel-fraction coordinates, and the interpolation into an actual
// value is done afterward with real arithmetic against those two measured
// positions, not a self-reported guess.
function resolveBandedDayValue(metric, yFractions, dotY) {
const order = WELLNESS_BAND_SCREEN_ORDER[metric];
if (!order || !Array.isArray(yFractions) || yFractions.length !== order.length + 1) return null;
if (typeof dotY !== 'number') return null;
// yFractions must be monotonically increasing top-to-bottom (0=top of
// image) -- a model reporting them out of order means it didn't actually
// locate the lines, and no value here can be trusted.
for (let i = 1; i < yFractions.length; i++) if (yFractions[i] <= yFractions[i - 1]) return null;
const y = Math.min(yFractions[yFractions.length - 1], Math.max(yFractions[0], dotY));
for (let i = 0; i < order.length; i++) {
const top = yFractions[i], bottom = yFractions[i + 1];
if (y < top || y > bottom) continue;
const range = bandRange(metric, order[i]);
if (!range) return null;
// Higher up the screen (smaller y) = higher value, for every band on
// both of these charts -- so fractionUp is 1.0 at the band's top edge
// (its max) and 0.0 at its bottom edge (its min).
const fractionUp = bottom > top ? (bottom - y) / (bottom - top) : 0.5;
return Math.round(range.min + fractionUp * (range.max - range.min));
}
return null;
}

function wellnessPrompt(todayIso) {
return `This is a screenshot from the Samsung Health app (measurements taken via a Galaxy Watch). It shows ONE of these four 7-day charts: Antioxidant index, AGEs (Advanced Glycation End-products) index, Sleeping heart rate variability (HRV), or Sleeping heart rate (resting heart rate overnight -- NOT variability; Samsung doesn't export this one to Android's Health Connect at all, which is why it's read from a screenshot the same as the others). Distinguish the two heart-rate charts by their unit and typical range, not just the title: HRV is in milliseconds (ms), usually a two-digit number; Sleeping heart rate is in beats per minute (bpm), usually 40-90. Today's date is ${todayIso}.

Work out the actual calendar date for each day-of-month number on the x-axis. If a date-range header is visible (e.g. "16–22 Aug"), use its month directly. If only bare day-of-month numbers are visible with no month shown, assume the LAST (rightmost/highest) day number falls within the same calendar month as today (${todayIso}) unless that day number is greater than today's day-of-month, in which case it falls in the previous calendar month -- then count backwards from there for the earlier days (a run of consecutive day-of-month numbers on one chart never crosses more than one month boundary).

Identify which metric this is, then extract:
- The period average, min, and max if shown as text (e.g. "Average 46", "Min 43", "Max 50", or "410 (Daily average)").
- The headline grade/category text if shown (e.g. "Good", "Adequate", "Low", "Very low", "High", "Very high") for the period or the most recent reading.
- The unit if shown (e.g. "ms" for HRV).
- For an Antioxidant or AGEs chart specifically, which are divided into horizontal bands labelled along the right edge (Antioxidant, top to bottom: Adequate, Low, Very low. AGEs, top to bottom: Very high, High, Adequate, Low) with a horizontal gridline at every boundary between them: report the y-position of EVERY boundary gridline as "gridlines", an array of fractions from 0.0 (very top of the whole image) to 1.0 (very bottom of the whole image), to the nearest 0.01, ordered top to bottom -- for Antioxidant (3 bands) that's 4 lines: above Adequate, between Adequate/Low, between Low/Very low, below Very low; for AGEs (4 bands) that's 5 lines. Look for the actual drawn horizontal rule lines, not the text labels (a label usually sits inside a band, not on its boundary line). Omit "gridlines" entirely (leave it null) if the lines genuinely aren't visible or countable -- don't estimate their positions from the labels alone.
- For EACH day with a visible plotted dot, resolve its ISO date (YYYY-MM-DD), then:
  - If a number is printed directly on or next to that dot -- including a callout/tooltip bubble showing one specific day's exact value, which appears when that day has been tapped/highlighted -- record it as "value" with "exact":true.
  - Otherwise, for an Antioxidant or AGEs chart where "gridlines" was reported above: record ONLY the dot's own vertical position as "yFraction", 0.0 (very top of the image) to 1.0 (very bottom), same coordinate system as "gridlines", to the nearest 0.01, with "exact":false. Use the vertical CENTER of the dot marker itself, not its top edge or outer rim -- a dot has a visible radius, and measuring from its edge instead of its middle biases every reading in the same direction. Do NOT judge which band it's in or how far within it -- just the dot's plain y-position; the band and value are computed afterward from where you placed the gridlines.
  - If none of the above apply to a dot (an HRV chart with no number printed at that point, for instance, or gridlines weren't reported), leave that day out of "days" entirely rather than guessing.

Reply with ONLY a JSON object, no other text, no markdown fences:
{"metric":"hrv"|"antioxidant"|"ages"|"sleepingHr"|"unrecognized","periodLabel":"16–22 Aug"|null,"asOfDate":"2026-08-22","gridlines":[0.12,0.38,0.61,0.85]|null,"days":[{"date":"2026-08-22","value":38,"exact":true},{"date":"2026-08-19","yFraction":0.47,"exact":false}],"average":46|null,"min":43|null,"max":50|null,"headlineGrade":"Good"|null,"unit":"ms"|null}
- "asOfDate": the resolved date of the LAST (rightmost/most recent) day the chart covers -- always include this even when "days" is empty, since it's what the period average/min/max/grade describe.
- "days": can be empty if a chart shows no printed numbers, no tapped-day callout, and (for HRV specifically, which has no bands) no other way to place a dot.
- If "metric" is "unrecognized", every other field should be null/empty -- don't guess at a chart type you're not confident about.`;
}

async function extractWellnessScreenshot(file) {
file = await ensureBrowserReadableImage(file);
const hash = await hashFile(file);
const cacheKind = `wellness-v${WELLNESS_SCHEMA_VERSION}`;
const cached = await parseCacheGet(hash, cacheKind);
if (cached) return { ...cached.result, fromCache: true };

const base64 = await fileToBase64(file);
const mediaType = normalizeImageMediaType(file.type || 'image/png');
const todayIso = new Date().toISOString().slice(0, 10);
const { data: raw } = await callAnthropic(
[
{ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
{ type: 'text', text: wellnessPrompt(todayIso) },
],
// 'low' effort: confirmed live this model thinks by default (Sonnet 5's
// API default is 'high' effort, which "thinks on most requests") even
// though nothing here ever asked for it, and that thinking ate the whole
// max_tokens budget before any JSON came out -- see WELLNESS_MAX_TOKENS's
// own comment. This is plain structured extraction, not reasoning, so
// low effort is the correct fix, not just a workaround: it tells the
// model to skip thinking on a task simple enough not to need it.
WELLNESS_MAX_TOKENS, WELLNESS_MODEL, 'Wellness screenshot', null, 'low',
);
const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const metric = ['hrv', 'antioxidant', 'ages', 'sleepingHr'].includes(raw.metric) ? raw.metric : 'unrecognized';
const gridlines = Array.isArray(raw.gridlines) && raw.gridlines.every((n) => typeof n === 'number') ? raw.gridlines : null;
// The model only ever reports plain pixel-fraction coordinates -- where the
// gridlines are, where a dot is -- never a value or a band judgement it
// worked out itself. resolveBandedDayValue does that arithmetic here
// against WELLNESS_BANDS' real, user-confirmed ranges, so neither a vision
// misjudgement of "how far within this band" nor an arithmetic slip can
// produce a wrong reading (see its own comment for why this replaced
// asking the model to self-report that fraction directly).
const days = Array.isArray(raw.days) ? raw.days.map((d) => {
if (!isIsoDate(d.date)) return null;
if (d.exact === true && typeof d.value === 'number') return { date: d.date, value: d.value, exact: true };
if (d.exact === false && typeof d.yFraction === 'number' && gridlines) {
const value = resolveBandedDayValue(metric, gridlines, d.yFraction);
if (value == null) return null;
return { date: d.date, value, exact: false };
}
return null;
}).filter(Boolean) : [];
const result = {
metric,
periodLabel: raw.periodLabel || null,
asOfDate: isIsoDate(raw.asOfDate) ? raw.asOfDate : null,
days,
average: typeof raw.average === 'number' ? raw.average : null,
min: typeof raw.min === 'number' ? raw.min : null,
max: typeof raw.max === 'number' ? raw.max : null,
headlineGrade: raw.headlineGrade || null,
unit: raw.unit || null,
};
await parseCachePut(hash, cacheKind, { result });
return { ...result, fromCache: false };
}

// ---- Trip logistics (screenshot + email) ----
//
// Two input paths (a booking confirmation screenshot dropped in Capture
// Inbox, or an email's full body read via Gmail), one shared field guide and
// result shape -- both only ever report a field they actually found stated
// in the source, same "never invent a gap-filling guess" principle
// wellnessPrompt's band-interpolation comment already establishes for
// numbers. travel.js's enrichLegFromExtraction is what actually writes
// these onto a leg.
const TRIP_MODEL = useModel('claude-sonnet-5-5');
// Room for several passengers each with their own seat/baggage line -- a
// family-of-5 booking confirmation genuinely needs more output than a
// single-traveller one, and 1000 tokens was confirmed live to be tight
// enough that a 3-passenger Ryanair confirmation came back with names and
// baggage dropped even though every one of them was printed in the email.
const TRIP_MAX_TOKENS = 1800;
// Bumped whenever tripFieldGuide()'s field list changes -- same reason
// WELLNESS_SCHEMA_VERSION exists, so a prompt change doesn't silently keep
// serving a stale cached screenshot result. v2: added per-passenger
// seat/baggage (previously a single leg-level "seat" field, which can't
// represent more than one traveller) and a `company` field for transfer.
// v3: added free-text `notes` for detail that doesn't fit any fixed field
// (ticket type, a split-fare journey routed via an intermediate station,
// a booking PIN) -- confirmed a real gap live: a Stansted Express split-
// fare-via-Harlow-Town transfer had exactly this kind of detail and the
// old shape had nowhere to put it.
// v4: added `link` -- a booking's own "Manage booking"/"View ticket" URL,
// found real and worth keeping on a Sixt car-hire confirmation.
const TRIP_SCHEMA_VERSION = 4;

const LEG_KIND_SET = new Set(['flight', 'car_hire', 'accommodation', 'transfer', 'other']);

// Shared by all three mail-extraction prompts (trip leg, task, date event)
// -- a booking confirmation's own "Manage booking"/"View ticket"/"Track
// order" link is real, useful reach-back to the outside world that a plain
// mail-thread link doesn't give you, confirmed live wanted on a Sixt car-
// hire confirmation. Deliberately NOT the generic unsubscribe/social/logo
// links every marketing email also carries -- those are noise, not a
// reference worth keeping.
function actionLinkInstruction() {
return `If the email contains a link to manage, view, track, cancel or check in to this specific booking/order (e.g. "Manage booking", "View your ticket", "Track your order"), include its exact URL as "link" -- never an unsubscribe link, a social/app-store icon link, or the sender's generic homepage. Leave "link" "" if there's nothing like that.`;
}

// Shared by the same three mail-extraction prompts as actionLinkInstruction
// above -- the Mail tab's "Complex…" action (js/features/mail.js) is for the
// rare email the normal one-click extraction gets wrong (an order covering
// more than one separate thing, an easy-to-miscategorise booking), and lets
// the user say in their own words what this actually is and what they want
// out of it; this is how that free text actually reaches the model, placed
// right after the email body so it reframes how the rest of the prompt gets
// read rather than arriving as an afterthought. Blank (the overwhelming
// majority of extractions, which never go through Complex) adds nothing to
// the prompt at all.
function guidanceInstruction(guidance) {
return guidance ? `\n\nThe user looked at this email and told you this about it -- treat it as more reliable than your own read of the body: "${guidance}"\n` : '';
}

const TRIP_FIELD_GUIDE = `- flight: airline, flightNumber, departAirport, departTime (ISO date+time if both known, else just what's printed), arriveAirport, arriveTime, confirmationRef (booking reference / PNR)
- car_hire: company, pickupLocation, pickupTime, dropoffLocation, dropoffTime, confirmationRef, carType
- accommodation: name, address, checkIn, checkOut, confirmationRef, contactPhone
- transfer: company (the train operator or taxi/transfer firm, if named), mode (e.g. "taxi", "train"), from, to, departTime, confirmationRef
- other: description, when, confirmationRef`;

function tripExtractionInstructions() {
return `Identify which ONE of these five kinds of travel logistics this is: flight, car_hire, accommodation, transfer, or other. Then extract ONLY the fields below that are actually stated in the source -- never guess or infer a value that isn't really there; leave a field out entirely if it's not present rather than filling it with something plausible.

Fields by kind (use exactly these JSON key names, only the ones for the kind you identified):
${TRIP_FIELD_GUIDE}

Separately, list EVERY named passenger/traveller/guest on this booking, each with whatever of these is printed for them specifically: their seat (e.g. "12A"), and their baggage/luggage allowance exactly as printed (e.g. "Checked Bag (20kg), Priority & 2 Cabin Bags"). Keep each name as printed, honorific included if shown (e.g. "Mr JOHN SMITH"). A booking can have several passengers each with a DIFFERENT seat and baggage mix -- list all of them, don't collapse them into one.

Also write a short "notes" string with any OTHER booking detail that's genuinely useful to have on hand but doesn't fit one of the fixed fields above -- ticket type/fare class, a journey routed via an intermediate stop or requiring a change (name the stop), a booking PIN or the instructions around it, fare conditions (refundable/changeable), or similar. Keep it to what's actually printed, a few short lines at most -- not a restatement of the fields you already extracted. Omit "notes" entirely (or leave it "") if there's nothing like this.

${actionLinkInstruction()}

Reply with ONLY a JSON object, no other text, no markdown fences. Example, for a 3-passenger Ryanair flight confirmation:
{"kind":"flight","label":"Outbound: London Stansted to Zadar","suggestedTripTitle":"Zadar trip","fields":{"airline":"Ryanair","flightNumber":"FR1234","departAirport":"London (Stansted) - STN","departTime":"Sat 22 Aug 2026, 20:10","arriveAirport":"Zadar - ZAD","arriveTime":"23:30","confirmationRef":"ABC123"},"passengers":[{"name":"Mr JOHN SMITH","seat":"12A","baggage":"Baby equipment, Checked Bag (20kg), Priority & 2 Cabin Bags"},{"name":"Mr TOM SMITH","seat":"12B","baggage":"Priority & 2 Cabin Bags"},{"name":"Ms ANNA SMITH","seat":"12C","baggage":"Priority & 2 Cabin Bags"}],"notes":"","link":""}
Another example, for a split-fare train ticket: {"kind":"transfer","label":"Stansted Airport to London Liverpool Street","suggestedTripTitle":null,"fields":{"company":"Greater Anglia","mode":"train","from":"Stansted Airport","to":"London Liverpool Street","departTime":"Sun 30 Aug 2026, 23:58","confirmationRef":"1653717056324612"},"passengers":[],"notes":"Split-fare ticket, connects via Harlow Town (stay on the same train). PIN 5367 confirms identity by phone -- do not disclose.","link":""}
A car-hire confirmation with a "Manage booking" link: {"kind":"car_hire","label":"Sixt car hire, Malaga Airport","suggestedTripTitle":null,"fields":{"company":"Sixt","pickupLocation":"Malaga Airport","confirmationRef":"AB123456"},"passengers":[],"notes":"","link":"https://click.e.sixt.com/?qs=..."}
If nothing recognisable as travel logistics is present, reply {"kind":null,"label":null,"suggestedTripTitle":null,"fields":{},"passengers":[],"notes":"","link":""}.`;
}

function shapeTripExtraction(raw) {
const passengers = Array.isArray(raw.passengers)
? raw.passengers.filter((p) => p && String(p.name || '').trim()).map((p) => ({
name: String(p.name).trim(), seat: p.seat ? String(p.seat).trim() : '', baggage: p.baggage ? String(p.baggage).trim() : '',
}))
: [];
return {
kind: LEG_KIND_SET.has(raw.kind) ? raw.kind : null,
label: raw.label || null,
suggestedTripTitle: raw.suggestedTripTitle || null,
fields: (raw.fields && typeof raw.fields === 'object') ? raw.fields : {},
passengers,
notes: raw.notes ? String(raw.notes).trim() : '',
link: raw.link ? String(raw.link).trim() : '',
};
}

async function extractTripScreenshot(file) {
file = await ensureBrowserReadableImage(file);
const hash = await hashFile(file);
const cacheKind = `trip-v${TRIP_SCHEMA_VERSION}`;
const cached = await parseCacheGet(hash, cacheKind);
if (cached) return { ...cached.result, fromCache: true };

const base64 = await fileToBase64(file);
const mediaType = normalizeImageMediaType(file.type || 'image/png');
const prompt = `This is a screenshot of a travel booking confirmation (a flight boarding pass or e-ticket, a car hire confirmation, a hotel/accommodation booking, or a transfer/taxi booking). ${tripExtractionInstructions()}`;
const { data: raw } = await callAnthropic(
[
{ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
{ type: 'text', text: prompt },
],
TRIP_MAX_TOKENS, TRIP_MODEL, 'Trip screenshot', null, 'low',
);
const result = shapeTripExtraction(raw);
await parseCachePut(hash, cacheKind, { result });
return { ...result, fromCache: false };
}

// A screenshot of something to watch or listen to: a poster, a Netflix
// or iPlayer row, a Spotify/Bandcamp album page, a review. Same shape as
// extractTripScreenshot above (vision call, hash-keyed parse cache, low
// effort) -- the difference is only what it's looking for. Returns
// {kind, title, creator, year}; an empty title means "couldn't tell",
// and the caller keeps whatever title the capture already carried.
const MEDIA_SCHEMA_VERSION = 1;

async function extractMediaScreenshot(file) {
file = await ensureBrowserReadableImage(file);
const hash = await hashFile(file);
const cacheKind = `media-v${MEDIA_SCHEMA_VERSION}`;
const cached = await parseCacheGet(hash, cacheKind);
if (cached) return { ...cached.result, fromCache: true };

const base64 = await fileToBase64(file);
const mediaType = normalizeImageMediaType(file.type || 'image/png');
// A screenshot of an IMDb/TVDB/Letterboxd/Spotify page usually has the
// catalogue's own id or URL visible somewhere -- the address bar, a
// share sheet, the page furniture. That id is worth far more than the
// title it sits next to (it's what makes "is this on Plex" answerable
// without matching strings), so it's asked for explicitly rather than
// left to be re-derived from the title later.
const prompt = `This is a screenshot of something to watch or listen to -- a film or TV poster, a streaming app's title page, a music album page, or a review.

Identify the ONE main title it is about. Reply with JSON only:
{"kind":"film|tv|album|track|artist|podcast|other","title":"","creator":"","year":"","catalogue":"","catalogueUrl":"","catalogueId":""}

- "title" is the work's own name, not the app's ("The Bear", not "Netflix").
- "creator" is the director for a film, the showrunner or network for TV, the artist for music. "" if it isn't shown.
- "year" is the release year as 4 digits, "" if it isn't shown.
- "catalogue" is which site or app this is a screenshot OF, lowercase, if you can tell: imdb, thetvdb, tmdb, letterboxd, trakt, rottentomatoes, spotify, appleMusic, bandcamp, discogs, goodreads, netflix, iplayer, plex, other.
- "catalogueUrl" is any URL visible anywhere in the image (an address bar, a share panel, printed on the page), copied exactly. "" if none is visible.
- "catalogueId" is any visible catalogue identifier, such as an IMDb id like tt0468569. "" if none is visible.
- If the screenshot shows a list of several titles rather than one, or you can't tell what it is, reply with empty strings and "other".`;
const { data: raw } = await callAnthropic(
[
{ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
{ type: 'text', text: prompt },
],
600, TRIP_MODEL, 'Media screenshot', null, 'low',
);
const kinds = ['film', 'tv', 'album', 'track', 'artist', 'podcast', 'other'];
const result = {
kind: kinds.includes(raw?.kind) ? raw.kind : 'other',
title: String(raw?.title || '').trim(),
creator: String(raw?.creator || '').trim(),
year: String(raw?.year || '').trim(),
catalogue: String(raw?.catalogue || '').trim(),
catalogueUrl: String(raw?.catalogueUrl || '').trim(),
catalogueId: String(raw?.catalogueId || '').trim(),
};
await parseCachePut(hash, cacheKind, { result });
return { ...result, fromCache: false };
}

async function extractTripLegFromEmail(subject, from, bodyText, guidance = '') {
const prompt = `This is an email that may be a travel booking confirmation. Subject: "${subject || ''}". From: "${from || ''}".

Email body:
"""
${String(bodyText || '').slice(0, 12000)}
"""
${guidanceInstruction(guidance)}
${tripExtractionInstructions()}`;
const { data: raw } = await callTextJson(prompt, TRIP_MAX_TOKENS, TRIP_MODEL, 'Trip email', 'low');
return shapeTripExtraction(raw);
}

// ---- Mail-action extraction: task / date event ----
//
// Both js/features/mail.js's "+ task"/"+ date event" buttons default to a
// pure metadata read (subject/snippet, zero cost, zero AI) -- these two are
// the explicit "✨ Use AI" opt-in for when a subject line genuinely isn't
// enough (an invoice with the real deadline three paragraphs down, a
// theatre confirmation whose actual date is only in the body). Same tier
// as extractTripLegFromEmail above (Sonnet 5, 'low' effort) -- reading a
// varied, real email body is the same class of problem, not the cheap/fast
// recognition tasks elsewhere in this file.
const MAIL_EXTRACT_MODEL = useModel('claude-sonnet-5-5');
// Smaller than TRIP_MAX_TOKENS -- no passenger list, just a title/notes/
// date shape -- but still real body text with real variety, not a fixed
// little form.
const MAIL_EXTRACT_MAX_TOKENS = 1000;

// A relative deadline ("renew within 30 days", "by next Friday") is common
// in exactly the kind of email this exists for -- todayStr() is what lets
// the model resolve that into a real ISO date instead of leaving it out or
// guessing wrong, same reasoning already established for instruction
// parsing elsewhere in this file.
// AI fallback for a loyalty program added without a hand-written
// regex extractor (js/features/loyaltybalances.js) -- only called
// when no deterministic extractor exists for that program, since
// every built-in program (BA, Marriott Bonvoy, Virgin, Tesco, Boots)
// already has a real, confirmed-against-a-live-email regex and never
// reaches this function. Same shape as extractTaskFromEmail just
// below: one plain-text prompt, one JSON reply, every field coerced
// defensively since the model's own tolerant JSON parser can still
// hand back a missing or wrongly-typed field.
async function extractLoyaltyBalanceWithAI(programName, bodyText) {
const prompt = `This is a marketing or account-update email from the loyalty program "${programName}". Look for the member's own current balance (points/miles), membership tier/status, and expiry date if stated -- not a promotional bonus amount, not a "boost" or "earn more" figure, the account's OWN current standing.

Email body:
"""
${String(bodyText || '').slice(0, 12000)}
"""

Reply with ONLY a JSON object, no other text, no markdown fences: {"balance":"","unit":"","tier":"","expiryDate":"","membershipNumber":""} -- balance is the number only (no commas/units), expiryDate is an ISO yyyy-mm-dd or "", leave any field "" if it genuinely isn't in this email.`;
const { data: raw } = await callTextJson(prompt, MAIL_EXTRACT_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'Loyalty balance email (AI fallback)', 'low');
const balanceNum = Number(String((raw && raw.balance) || '').replace(/,/g, ''));
return {
balance: Number.isFinite(balanceNum) ? balanceNum : null,
unit: String((raw && raw.unit) || '').trim(),
tier: String((raw && raw.tier) || '').trim(),
expiryDate: String((raw && raw.expiryDate) || '').trim(),
membershipNumber: String((raw && raw.membershipNumber) || '').trim(),
};
}

// v975: the subscription mail scan (js/features/subscriptionscan.js). One call per sender, reading its few most
// telling emails together (newest sign-up/cancellation/renewal first), so "welcome" plus a later "cancelled" give one
// answer: is this a paid subscription, and what is its state now. Only runs when a review item is opened for reading.
async function extractSubscriptionFromEmails(domain, emails) {
const blocks = (emails || []).map((e, i) => `--- Email ${i + 1} (${e.date || 'undated'}) ---
From: ${e.from || ''}
Subject: ${e.subject || ''}
${String(e.bodyText || '').slice(0, 5000)}`).join(String.fromCharCode(10, 10));
const prompt = `Today is ${todayStr()}. These emails are all from one sender (${domain}). Decide whether they show a PAID recurring subscription or membership the reader has (or had), and its state now. A newsletter or mailing list, a one-off purchase, a free account, marketing for a plan the reader doesn't have, or a bill for a utility/insurance/loan is NOT a subscription.

${blocks}

Reply with ONLY a JSON object, no other text, no markdown fences:
{"isSubscription":true|false,"provider":"","plan":"","amount":null,"currency":"GBP","frequency":"Monthly|Yearly|Weekly|Other","nextRenewal":"","state":"active|trial|cancelled|ended","endsOn":"","trialEnds":"","note":""}
- provider: the company's everyday name ("Proton", not "Proton AG"). plan: the plan name if stated.
- amount: one payment in the stated currency, as a number, or null if not stated. currency: ISO code.
- nextRenewal: the next charge date (yyyy-mm-dd) if stated or clearly implied by a renewal date and frequency; else "".
- state: from the NEWEST email that says anything about it. endsOn: when access stops after a cancellation, else "". trialEnds: end of a free trial, else "".
- note: one short sentence a person would want (e.g. "Price rises to £5.99 from March"), or "".`;
const { data: raw, runId } = await callTextJson(prompt, MAIL_EXTRACT_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'Subscription email', 'low');
const str = (k) => String((raw && raw[k]) || '').trim();
const amount = raw && raw.amount != null && Number.isFinite(Number(raw.amount)) ? Number(raw.amount) : null;
const freq = ['Monthly', 'Yearly', 'Weekly', 'Other'].includes(str('frequency')) ? str('frequency') : 'Other';
const state = ['active', 'trial', 'cancelled', 'ended'].includes(str('state')) ? str('state') : 'active';
const date = (k) => (/^\d{4}-\d{2}-\d{2}$/.test(str(k)) ? str(k) : '');
return { isSubscription: !!(raw && raw.isSubscription), provider: str('provider'), plan: str('plan'), amount, currency: str('currency') || 'GBP', frequency: freq, nextRenewal: date('nextRenewal'), state, endsOn: date('endsOn'), trialEnds: date('trialEnds'), note: str('note'), runId };
}

async function extractTaskFromEmail(subject, from, bodyText, guidance = '') {
const prompt = `Today is ${todayStr()}. This is an email that might need following up on as a task. Subject: "${subject || ''}". From: "${from || ''}".

Email body:
"""
${String(bodyText || '').slice(0, 12000)}
"""
${guidanceInstruction(guidance)}
Propose a task for this: a short, specific title (not just the subject line restated -- say what actually needs doing, e.g. "Renew car insurance before it lapses" not "Your insurance"), a few lines of notes with whatever detail from the body is actually useful to have on hand (amounts, reference numbers, what's being asked), and a due date ONLY if the email states or clearly implies a real deadline (resolve a relative one like "within 30 days" against today's date) -- leave it blank if there's genuinely no deadline, never invent one.

${actionLinkInstruction()}

Reply with ONLY a JSON object, no other text, no markdown fences: {"title":"","notes":"","due":"","link":""} -- due is an ISO yyyy-mm-dd or "".`;
const { data: raw, runId } = await callTextJson(prompt, MAIL_EXTRACT_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'Task email', 'low');
return {
title: String((raw && raw.title) || '').trim(),
notes: String((raw && raw.notes) || '').trim(),
due: String((raw && raw.due) || '').trim(),
link: String((raw && raw.link) || '').trim(),
runId,
};
}

// This is the AI fallback in mail.js's ICS-first waterfall (js/features/
// mail.js's extractDateEventFromIcs runs first and free -- this only runs
// when there's no .ics attachment, or it didn't have a title+date) -- so
// the shape matches what an ICS VEVENT gives: location/eventTime alongside
// title/notes/date, not just notes, even though this path is reading prose.
//
// Returns {events: [...]}, one entry per separate date-specific thing the
// email actually describes -- a single order confirmation can cover more
// than one (e.g. two different gigs' tickets in one purchase), and the old
// single-object shape silently kept only whichever the model mentioned
// first. attachmentHints carries filenames the email body text itself
// states belong to that one entry (mail.js's grabEmailAttachments matches
// on these when present, falling back to attaching everything to every
// event when the email doesn't actually spell out the mapping).
async function extractDateEventFromEmail(subject, from, bodyText, guidance = '') {
const prompt = `Today is ${todayStr()}. This is an email that might describe something to do on a particular day -- a booking, an invitation, a show. Subject: "${subject || ''}". From: "${from || ''}".

Email body:
"""
${String(bodyText || '').slice(0, 12000)}
"""
${guidanceInstruction(guidance)}
Propose an idea for each separate date-specific thing this email actually describes -- usually just one, but an order confirmation can cover more than one (e.g. tickets for two different shows bought together); return one entry per thing, don't collapse them into one. For each: a short, specific title (e.g. "Hamilton at the Victoria Palace", not the subject line restated), a venue/location if one is stated, a time of day if one is stated, a few lines of notes with whatever else is actually useful (booking reference, quantity, collection instructions), a date ONLY if the email states a real, specific date for the thing itself (resolve a relative one like "this Saturday" against today's date) -- leave date blank if there's no real date, or if this isn't really date-specific at all (a general offer, a newsletter) -- and attachmentHints: filenames the email body explicitly says belong to THIS entry (e.g. "Tickets: 123-1.pdf, 123-2.pdf" under this thing's own heading) -- leave it an empty list when the email doesn't state that mapping, never guess one. If nothing in the email is really date-specific, return an empty events list.

${actionLinkInstruction()}

Reply with ONLY a JSON object, no other text, no markdown fences: {"events":[{"title":"","notes":"","date":"","location":"","eventTime":"","link":"","attachmentHints":[]}]} -- date is an ISO yyyy-mm-dd or "", eventTime is "HH:MM" (24-hour) or "".`;
const { data: raw } = await callTextJson(prompt, MAIL_EXTRACT_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'Date event email', 'low');
const events = Array.isArray(raw && raw.events) ? raw.events : [];
return {
events: events.map((e) => ({
title: String((e && e.title) || '').trim(),
notes: String((e && e.notes) || '').trim(),
date: String((e && e.date) || '').trim(),
location: String((e && e.location) || '').trim(),
eventTime: String((e && e.eventTime) || '').trim(),
link: String((e && e.link) || '').trim(),
attachmentHints: Array.isArray(e && e.attachmentHints) ? e.attachmentHints.map((h) => String(h || '').trim()).filter(Boolean) : [],
})),
};
}

// Pasted "new this month" article/list text -> candidate watch/listen
// items, same extraction shape as the mail pulls above (one prompt, one
// JSON reply) but fed from a paste box on the Media tab, or HTML a page
// proxy already fetched (js/features/mediarecs.js's monthly check) --
// see media.js's recommendations panel. Deliberately returns plain
// candidates, not media.js records: title/kind/year/creator feed
// straight into the EXISTING addMediaItem()/catalogue lookup/Plex-check/
// whereToWatch pipeline (dashboard/CLAUDE.md -- reuse the one canonical
// path for a record type, don't build a second one). Works directly on
// raw HTML too, same as extractRecipeFromHtml above -- Claude reads the
// structure fine without it being stripped first.
// Confirmed live: a Rotten Tomatoes "25 most popular" page is 126K
// characters, and every single title on it -- the whole list, not just
// the tail end -- starts past character 46K, well beyond the old 20K
// cutoff. Nav/header/ad boilerplate on a real editorial page routinely
// runs tens of thousands of characters before the actual list starts,
// so a budget sized for "a short article" silently saw nothing at all
// on a page shaped like this -- not a filtering problem, an extraction
// one. 150K comfortably covers a page that size in full; extractRecipe
// FromHtml's own 60K (ai.js, above) is the right order of magnitude for
// a single recipe, not a 25-item list page.
//
// The OUTPUT budget needed the same rethink once the input one grew:
// confirmed live TWICE now -- a RadioTimes page at the old 2500, then a
// Rotten Tomatoes "best new movies" page at 8000 -- stop_reason:
// 'max_tokens' before the JSON finished. A response shaped as a
// top-level OBJECT ({"items":[...]}) can't be partially recovered by
// extractJson's own salvageArrayPrefix repair (which only handles a
// cut-off ARRAY), so hitting the ceiling used to lose the WHOLE source's
// results, not just its last few items -- confirmed, "Best New Movies
// Ranked by Tomatometer" failed outright rather than returning however
// many titles it got through. Reply format changed below to a bare
// array for exactly this reason: salvage now recovers everything found
// before the cutoff instead of nothing. The raised ceiling is headroom
// on top of that, not the only defence.
const MEDIA_RECS_MAX_TOKENS = 12000;
// Deliberately its own constant, not MAIL_EXTRACT_MODEL -- this is
// closed-schema structured extraction (title/kind/year/creator/reason
// from text, nothing resembling date resolution or picking-which-trip
// judgment), not the "varied real body, genuine judgement" tier
// MAIL_EXTRACT_MODEL's own comment describes. Confirmed live: 28 calls
// at Sonnet cost $2.68 for 795K input tokens before the HTML got
// stripped down -- for a task this mechanical, worth the same test as
// every other Haiku-candidate call this session, and simple extraction
// is a much easier bar to clear than CAPTURE_INTENT_MODEL/SHOPPING_
// SEARCH_MODEL's own reasoning-heavy jobs. rankMediaCandidates (the
// optional AI top-up, below) stays on MAIL_EXTRACT_MODEL deliberately --
// its whole point is qualitative judgement a cheap model is the wrong
// tool for, and it runs once per full check, not once per source, so
// its own cost contribution here was never the problem.
const MEDIA_RECS_MODEL = useModel('claude-haiku-5-5');
async function extractMediaRecommendations(text, guidance = '') {
const prompt = `This is text (possibly raw HTML) from an article or list recommending films, TV series, albums or books to watch/listen to (e.g. "New on Apple TV+ this month", a best-of list, a genre roundup, an all-time-best ranking).

Text:
"""
${String(text || '').slice(0, 150000)}
"""
${guidanceInstruction(guidance)}
List every distinct title actually recommended (not every title merely mentioned in passing, and not nav/footer/ad junk if this is HTML). For each: its exact title, a kind (one of film, tv, album, track, artist, book, podcast, other), a year if stated, a creator/director/artist/author if stated, and a short reason (why it's recommended -- genre, rating, one-line pitch from the text). If the source text doesn't actually say enough to give a real reason, leave reason as "" -- never describe the extraction itself (e.g. don't write "details cut off" or "not enough information given"), only report what's genuinely there.

title MUST be the exact, real title of the work, spelled as it would appear in a streaming catalogue or film database -- never a paraphrased description standing in for a title you don't actually know. "Australian MMA drama" and "teen romcom about a nerd and a prom queen" are NOT titles. A long page often drifts past its own curated list into other sections (related-article teasers, cross-promotion for other pieces) where a title is never actually stated, only described -- skip those entirely rather than inventing a label for them. If you are not looking at the real title as text, leave it out.

Reply with ONLY a JSON array, no other text, no markdown fences, no wrapping object: [{"title":"","kind":"film","year":"","creator":"","reason":""}]`;
const { data: raw } = await callTextJson(prompt, MEDIA_RECS_MAX_TOKENS, MEDIA_RECS_MODEL, 'Media recommendations', 'low');
// A bare array at the top level (not {"items":[...]}) ON PURPOSE -- see
// MEDIA_RECS_MAX_TOKENS's own comment: this is what lets a truncated
// reply salvage every complete item found before the cutoff instead of
// losing the whole source. The .items fallback is only for a model that
// ignores the instruction and wraps anyway.
const items = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.items) ? raw.items : []);
const validKinds = new Set(['film', 'tv', 'album', 'track', 'artist', 'book', 'podcast', 'other']);
return items.map((it) => ({
title: String((it && it.title) || '').trim(),
kind: validKinds.has(it && it.kind) ? it.kind : 'other',
year: String((it && it.year) || '').trim(),
creator: String((it && it.creator) || '').trim(),
reason: String((it && it.reason) || '').trim(),
})).filter((it) => it.title);
}

// Some recommendation sources (mediarecs.js's "jump-off" sources) publish
// the actual dated article at a URL that changes every week/month, reached
// only via an evergreen landing page that links out to whichever one is
// current (e.g. a Guardian "best shows to stream" index linking to that
// week's own /2026/jan/09/-dated piece). This finds that link rather than
// extracting recommendations from the landing page itself, which is
// usually just a stub pointing at the real thing.
// Was 600 under an always-silent-unless-asked model; same adaptive-
// thinking headroom reasoning as every Haiku migration this session --
// this is a "find one link" lookup, simpler even than the extraction
// above, so MEDIA_RECS_MODEL applies here too.
const FIND_LATEST_MAX_TOKENS = 1200;
async function findLatestArticleUrl(html, guidance = '') {
const prompt = `This is the HTML of a "landing" or index page that links out to the CURRENT (most recent) edition of a recurring article -- e.g. this week's or this month's "what to watch" piece. The actual recommendations live on that linked page, not here.

HTML:
"""
${String(html || '').slice(0, 60000)}
"""
${guidanceInstruction(guidance)}
Find the single link to the most recent/current edition -- usually the first or most prominent such link, often with a date in its own URL. Give the href exactly as it appears in the HTML (relative or absolute, don't resolve it).

Reply with ONLY a JSON object, no other text, no markdown fences: {"href":""} -- "" if no such link is findable.`;
const { data } = await callTextJson(prompt, FIND_LATEST_MAX_TOKENS, MEDIA_RECS_MODEL, 'Find latest recommendations article', 'low');
return String((data && data.href) || '').trim();
}

// The "optional AI top-up" half of mediarecs.js's ranking. Deliberately
// narrow: it picks AMONG the candidates the deterministic pass already
// resolved from real source pages (by index -- never asked for a title,
// so it cannot hallucinate a new one into the list) and explains why in
// a few words, the qualitative judgement a genre+rating formula can't
// make ("you rated two Villeneuve films highly", "this director's style
// mirrors something already watched"). Returns indexes to flag as
// aiPick, not a reordering -- mediarecs.js keeps its own deterministic
// sort and only layers the flag/note on top, so a flaky or empty AI
// reply degrades to "no AI picks this run", never a scrambled list.
const MEDIA_RANK_MAX_TOKENS = 800;
async function rankMediaCandidates(candidates, preferences = {}) {
if (!candidates.length) return [];
const list = candidates.map((c, i) => `${i}. ${c.title}${c.year ? ` (${c.year})` : ''} [${c.kind}]${c.genres?.length ? ` — ${c.genres.join(', ')}` : ''}${c.rating ? `, rated ${c.rating}/10` : ''}${c.reason ? ` — "${c.reason}"` : ''}`).join('\n');
const prefBits = [];
if (preferences.genres?.length) prefBits.push(`Preferred genres: ${preferences.genres.join(', ')}.`);
if (preferences.minRating) prefBits.push(`Minimum rating normally wanted: ${preferences.minRating}/10.`);
const prompt = `Here is a ranked list of film/TV/album/book recommendations already scored by genre match and rating. ${prefBits.join(' ')}

${list}

Pick up to 3 of these (by their number) that are especially worth a second look for reasons a simple genre+rating score would miss -- a director/artist/author whose other work tends to land well, an unusual pairing of genres, something that reads as a stronger fit than its score alone suggests. Don't pick something just because it's already top of the list. If nothing stands out beyond the existing ranking, return an empty list.

Reply with ONLY a JSON object, no other text, no markdown fences: {"picks":[{"index":0,"note":""}]} -- index must be one of the numbers above, note is under 15 words.`;
const { data: raw } = await callTextJson(prompt, MEDIA_RANK_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'Media recommendation top-up', 'low');
const picks = Array.isArray(raw && raw.picks) ? raw.picks : [];
return picks
.map((p) => ({ index: Number(p && p.index), note: String((p && p.note) || '').trim() }))
.filter((p) => Number.isInteger(p.index) && p.index >= 0 && p.index < candidates.length);
}

// ---- School/university term-date extraction ----
//
// Runs rarely (js/features/schoolcalendar.js gates this behind a plain
// content-hash check, deliberately AI-free, that only fires once a
// real yearly change is detected -- a few calls total per year, not a
// per-check cost). On MAIL_EXTRACT_MODEL rather than a Haiku tier
// deliberately: the output feeds real Google Calendar events the user
// will trust, and the three source pages are genuinely varied (loose
// prose with typos, a clean HTML table, prose plus a closures list) --
// exactly the "real body text, real variety, genuine judgement" case
// MAIL_EXTRACT_MODEL's own siblings already use it for, not the
// closed-schema mechanical extraction the Haiku tier is for.
// Generous on purpose, and effort left at its Sonnet-5 default ('high',
// thinking enabled) rather than passed as 'low' -- confirmed live this
// was the actual cause of empty termRanges on two of the three sites:
// 'low' effort is right for plain mechanical extraction (see
// WELLNESS_MAX_TOKENS's own comment) but wrong here, where picking the
// right termRanges genuinely requires judgement (one table has
// separate "Last Day of Classes"/"Last Day of Exams" columns; another
// lists both a "Terms" section and an unrelated "Semesters" breakdown
// of the same year) -- exactly the ambiguity 'low' effort skips
// thinking through, while breaks/holidays (no ambiguity to resolve)
// still came out fine. Thinking tokens count against maxTokens the same
// as the JSON reply, so this needs real headroom past the 3000 that was
// enough for a no-thinking call -- same "output tokens are cheap, a
// wrong result isn't" sizing PROFILE_MAX_TOKENS/WELLNESS_MAX_TOKENS
// already apply, and this runs only a handful of times a year.
const SCHOOL_CALENDAR_MAX_TOKENS = 8000;
// Not guidanceInstruction() -- that helper's own wording ("The user
// looked at this email and told you this about it") is email-specific
// and would call a term-dates webpage an email. Kept as its own small
// wrapper rather than genericising the shared one, since that one's
// exact framing ("more reliable than your own read of the body") is
// deliberate for mail extraction's actual use case (a human correcting
// a misread), not this one (a structural note about where on the page
// to look).
function schoolCalendarGuidanceInstruction(guidance) {
return guidance ? `\n\nNote about this specific page's structure, from whoever set this check up: ${guidance}\n` : '';
}
async function extractSchoolCalendar(text, guidance = '') {
const prompt = `This is text from a school or university's term-dates / academic-calendar page.

Text:
"""
${String(text || '').slice(0, 60000)}
"""
${schoolCalendarGuidanceInstruction(guidance)}
Extract three things, as ISO yyyy-mm-dd dates:

1. termRanges -- every term/semester's own start and end date (the span pupils/students are actually enrolled for, not including holidays either side). This is the most important field -- work to populate it even when the page also lists closures or individual holidays separately; a page that names its own terms/semesters almost always states clear start and end dates for them, so an empty termRanges list should be rare, not the default. If the page lists more than one date structure for the same year (e.g. both "Terms" and "Semesters", or a table with several date columns per term), use whichever the guidance above says to, or otherwise whichever one most directly answers "when is a student actually enrolled," end to end. If the page describes the SAME block of time twice -- once as a single broad/summary range, and again as a breakdown into two or more shorter sessions within that exact span (e.g. a "full semester" row, plus a separate table splitting that same window into a first and second half) -- extract only the more detailed breakdown, not the summary: the gap between those shorter sessions is real not-at-school time the summary range would otherwise paper over.
2. breaks -- every named break, holiday or closure period WITHIN or between those terms (half-term, mid-semester break, Christmas/winter break, Easter/spring break, summer break, a stated closure range) -- each with a short label taken from the page's own wording, and start/end dates taken only from what the page itself states for that exact label. Don't turn a single calendar-table entry into a multi-day break just because it's near a weekend or "reads like" a long weekend -- if the page gives it one date, it belongs in holidays (below) instead, not here with an invented end date.
3. holidays -- any individual public/statutory holiday dates the page explicitly lists by name (e.g. a university's own "Holidays/Closures" table), as a single date each -- leave this empty if the page doesn't list any itself, don't infer or guess at national holidays that aren't actually written on the page.

Only extract dates that are actually stated on the page. Never infer a date from a pattern or guess at what "probably" follows -- leave a range out entirely if its start or end isn't clearly given.

A real page can still have its own typo -- most often a year left over from copy-pasting the previous year's version, on just one date out of many. If a term's own stated start/end year conflicts with other dates clearly given for that SAME term elsewhere on the page (a break inside it, an "end of term"/"last day of school" date, the next term's own start), treat the single outlier as the likely typo, not the several consistent ones, and use whichever year keeps that term's own dates -- and its position relative to the terms before and after it -- in proper order. An explicit "last day of school"/"end of year" date, when the page states one, is the authoritative end boundary for the final term of the year, even if a term heading nearby gives a conflicting end date of its own.

Reply with ONLY a JSON object, no other text, no markdown fences: {"termRanges":[{"start":"","end":""}],"breaks":[{"label":"","start":"","end":""}],"holidays":[{"label":"","date":""}]}`;
const { data } = await callTextJson(prompt, SCHOOL_CALENDAR_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'School calendar extraction');
const isoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim()) ? String(v).trim() : '';
const termRanges = (Array.isArray(data && data.termRanges) ? data.termRanges : [])
.map((r) => ({ start: isoDate(r && r.start), end: isoDate(r && r.end) }))
.filter((r) => r.start && r.end);
const breaks = (Array.isArray(data && data.breaks) ? data.breaks : [])
.map((b) => ({ label: String((b && b.label) || '').trim() || 'Break', start: isoDate(b && b.start), end: isoDate(b && b.end) }))
.filter((b) => b.start && b.end);
const holidays = (Array.isArray(data && data.holidays) ? data.holidays : [])
.map((h) => ({ label: String((h && h.label) || '').trim() || 'Holiday', date: isoDate(h && h.date) }))
.filter((h) => h.date);
return { termRanges, breaks, holidays };
}

// ---- School fees extraction ----
//
// The fees page is separate from the term-dates page (the school
// publishes it once a year, ahead of the 1 May re-enrolment deadline). Same model and token budget as the calendar extraction:
// one call a year, only when the page's text has actually changed.
async function extractSchoolFees(text, guidance = '') {
const prompt = `This is text from a school's fees page.

Text:
"""
${String(text || '').slice(0, 40000)}
"""
${guidance ? `Guidance for this page: ${guidance}\n` : ''}
Extract the TUITION fees per year group (grade) band, and any re-enrolment fee for returning pupils. Ignore one-off fees for new pupils (assessment, first-time enrolment), meals, transport, uniforms, exams and other extras.

- schoolYear: the school year the fees are for, as "YYYY-YY" (e.g. "2026-27"); "" if the page doesn't say.
- currency: ISO code of the amounts (EUR, GBP, HRK...).
- bands: one per tuition row. yearFrom/yearTo are the year/grade numbers the row covers (e.g. "Years (Grades) 1 - 6" -> 1 and 6). annual is the per-year amount as a plain number; monthly the per-month amount if stated (else null); instalments the number of instalments a year if the page says (else null).
- reEnrolment: the re-enrolment fee for returning pupils per band (same yearFrom/yearTo idea; for "primary school" vs "high school" columns, map primary to the primary year range and high school to the high school year range used in the tuition rows).
- paymentNote: one short sentence on how/when fees are paid, from the page's own wording.

Only use numbers the page actually states. Reply with ONLY a JSON object, no other text, no markdown fences: {"schoolYear":"","currency":"","bands":[{"label":"","yearFrom":0,"yearTo":0,"annual":0,"monthly":null,"instalments":null}],"reEnrolment":[{"yearFrom":0,"yearTo":0,"amount":0}],"paymentNote":""}`;
const { data } = await callTextJson(prompt, SCHOOL_CALENDAR_MAX_TOKENS, MAIL_EXTRACT_MODEL, 'School fees extraction');
const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, '')); return isFinite(n) && n > 0 ? n : null; };
const int = (v) => { const n = Math.round(Number(v)); return isFinite(n) && n >= 0 && n <= 14 ? n : null; };
const schoolYear = /^\d{4}-\d{2}$/.test(String(data && data.schoolYear || '').trim()) ? String(data.schoolYear).trim() : '';
const currency = String((data && data.currency) || '').trim().toUpperCase().slice(0, 3) || 'EUR';
const bands = (Array.isArray(data && data.bands) ? data.bands : [])
.map((b) => ({ label: String((b && b.label) || '').trim(), yearFrom: int(b && b.yearFrom), yearTo: int(b && b.yearTo), annual: num(b && b.annual), monthly: num(b && b.monthly), instalments: int(b && b.instalments) }))
.filter((b) => b.yearFrom != null && b.yearTo != null && b.yearTo >= b.yearFrom && (b.annual || b.monthly));
const reEnrolment = (Array.isArray(data && data.reEnrolment) ? data.reEnrolment : [])
.map((r) => ({ yearFrom: int(r && r.yearFrom), yearTo: int(r && r.yearTo), amount: num(r && r.amount) }))
.filter((r) => r.yearFrom != null && r.yearTo != null && r.amount);
return { schoolYear, currency, bands, reEnrolment, paymentNote: String((data && data.paymentNote) || '').trim() };
}

// ---- Country lookup ----
//
// For a city, school or university name — often not in English, and
// sometimes already transliterated out of Cyrillic — so the country isn't
// obvious just from the text alone the way it would be for a well-known
// English place name.
const COUNTRY_MODEL = useModel('claude-haiku-5-5');
// Was 200 under Haiku 4.5 -- same headroom reason as QUICK_SCAN_MAX_TOKENS.
const COUNTRY_MAX_TOKENS = 400;
function countryPrompt(place) {
return `What country is this place in: ${JSON.stringify(place)}? It may be a city, school or university name, possibly not in English or already transliterated out of another script.\n\n`
+ 'Reply with ONLY a JSON object, no other text, no markdown fences: {"country":"Italy"} — the country\'s common English name. If you genuinely can\'t tell, use {"country":""}.';
}
async function identifyCountry(place) {
const { data } = await callAnthropic(
[{ type: 'text', text: countryPrompt(place) }],
COUNTRY_MAX_TOKENS, COUNTRY_MODEL, 'Country lookup', null, 'low',
);
return { country: String((data && data.country) || '').trim() };
}

// Where a first name's spelling points: transliteration conventions (Ukrainian passport "-iia" vs Russian "-ya"),
// regional names (Aroa is Basque), and how many people live where it's common. Used as one clue among several
// on the Tinder import; the strongest model, since the nuance is the point.
const NAME_ORIGIN_MAX_TOKENS = 700;
async function nameOrigin(name, context = '') {
const prompt = `A woman's first name as written on a dating profile: ${JSON.stringify(String(name || '').trim())}.`
+ (context ? `
Other profile details, only to help tell close options apart: ${JSON.stringify(String(context).slice(0, 600))}` : '')
+ '\n\nWhich nationalities, and which first languages, is this exact spelling most typical of? Weigh transliteration conventions'
+ ' (for example Ukrainian official romanisation "Nataliia", older Ukrainian or Russian "Nataliya", Russian "Natalya"), regional'
+ ' origins (for example Aroa and Ainhoa are Basque, so Spanish), and the relative sizes of the populations involved.'
+ '\n\nReply with ONLY a JSON object, no other text, no markdown fences:'
+ ' {"guesses":[{"nationality":"Ukrainian","language":"Ukrainian","likelihood":0.7,"why":"official Ukrainian -iia spelling"}],"note":"Most likely Ukrainian, possibly Russian."}'
+ ' 1 to 3 guesses, most likely first, likelihoods between 0 and 1 summing to at most 1; nationality as an English adjective, language as its English name; "why" under 12 words.'
+ ' If the spelling gives no real signal (Anna, Maria, Sofia), reply {"guesses":[],"note":"Common in many countries: no signal."}';
const { data } = await callTextJson(prompt, NAME_ORIGIN_MAX_TOKENS, null, 'Name origin', 'low');
const guesses = (Array.isArray(data && data.guesses) ? data.guesses : []).slice(0, 3).map((g) => ({
nationality: String(g.nationality || '').trim(), language: String(g.language || '').trim(),
likelihood: Math.max(0, Math.min(1, Number(g.likelihood) || 0)), why: String(g.why || '').trim(),
})).filter((g) => g.nationality || g.language);
return { guesses, note: String((data && data.note) || '').trim() };
}

// Where a school and a city on a dating profile are, two ways, so the answers are independent evidence:
// "blind" looks at each place's own text only (one call per place, nothing else sent); "informed" sees every
// place together plus the rest of the profile (languages, scripts, other text). Agreement is a strong clue;
// disagreement is shown, not hidden. Sonnet: an acronym like "РМАТ" needs more than Haiku, less than Opus.
const PLACE_MODEL = useModel('claude-sonnet-5-5');
const PLACE_REPLY = 'Reply with ONLY a JSON object, no other text, no markdown fences: {"country":"Italy","place":"University of Bologna, Bologna","confidence":"high"}'
+ ' country as its common English name, place as the full name and city if you can tell, confidence "high", "medium" or "low". If you genuinely can\'t tell, {"country":"","place":"","confidence":"low"}.';
const cleanPlace = (d) => ({
country: String((d && d.country) || '').trim(), place: String((d && d.place) || '').trim(),
confidence: ['high', 'medium', 'low'].includes(d && d.confidence) ? d.confidence : 'low', why: String((d && d.why) || '').trim(),
});
async function identifyPlaces(items, context = '') {
const list = (items || []).filter((x) => x && String(x.text || '').trim());
const blindCalls = list.map((x) => callTextJson(
`A ${x.label === 'School' ? 'school, college or university' : 'place (city, town or district)'} as written on a dating profile: ${JSON.stringify(String(x.text).trim())}.`
+ ' It may be an abbreviation, in another script, or transliterated. Judge it from this text alone.\n\nWhich country is it in? ' + PLACE_REPLY,
400, PLACE_MODEL, 'Place lookup (blind)', 'low',
).then((r) => cleanPlace(r.data)).catch(() => cleanPlace(null)));
const informedCall = callTextJson(
'Places from one dating profile, to locate together:\n' + list.map((x) => `- ${x.label}: ${JSON.stringify(String(x.text).trim())}`).join('\n')
+ (context ? `\nOther profile details that may help (languages, scripts, text): ${JSON.stringify(String(context).slice(0, 900))}` : '')
+ '\n\nUse everything above together. For each place, which country is it in?'
+ ' Reply with ONLY a JSON object, no other text, no markdown fences:'
+ ' {"items":[{"label":"School","country":"Russia","place":"full name, city","confidence":"high","why":"under 15 words"}]} with one entry per place listed, in the same order,'
+ ' country as its common English name, confidence "high", "medium" or "low"; empty country if you genuinely can\'t tell.',
700, PLACE_MODEL, 'Place lookup (with context)', 'low',
);
const [blind, informed] = await Promise.all([Promise.all(blindCalls), informedCall]);
const inItems = Array.isArray(informed.data && informed.data.items) ? informed.data.items : [];
return list.map((x, k) => ({ label: x.label, ...cleanPlace(inItems[k]), blind: blind[k] }));
}

// Three short openers to a new match, in her language and its own script, each with an English gloss (and a
// romanisation when the script isn't Latin). Grammatical gender set for a man writing to a woman.
const OPENERS_MAX_TOKENS = 1200;
async function suggestOpeners(name, language, context = '') {
const prompt = `Write 3 different short opening messages from a man to a woman he has just matched with on a dating app.`
+ ` Her name: ${JSON.stringify(String(name || '').trim())}. Write them in ${language}, in its native script, with correct grammatical gender`
+ ' (a man writing to a woman). Warm, natural and light; no pickup lines, nothing cheesy; each under 20 words.'
+ ' Vary them: one simple greeting with an easy question, one that picks up something specific from her profile (if the details below give anything), and one that notices he is writing in her language.'
+ (context ? `
Her profile details: ${JSON.stringify(String(context).slice(0, 900))}` : '')
+ '\n\nReply with ONLY a JSON object, no other text, no markdown fences:'
+ ' {"openers":[{"text":"in the native script","romanized":"Latin-letter version, or empty if the script is already Latin","english":"what it says"}]}';
const { data } = await callTextJson(prompt, OPENERS_MAX_TOKENS, null, 'Dating openers', 'low');
const openers = (Array.isArray(data && data.openers) ? data.openers : []).slice(0, 3).map((o) => ({
text: String(o.text || '').trim(), romanized: String(o.romanized || '').trim(), english: String(o.english || '').trim(),
})).filter((o) => o.text);
return { openers };
}

export {
MissingKeyError, extractMatchesFromScreenshot, extractProfileFromScreenshot, quickScanScreenshot, scanForCaptureMarker,
callTextJson, DEFAULT_MODEL, useModel, modelsInUse, summarizeUsage, summarizeSyncedUsage, summarizeClaudeApiSpend, costOfCall, defaultEffort, currentMonthKey, priceFor, compareFaces,
extractRecipeFromImage, extractRecipeFromPdf, extractRecipeFromHtml, searchShoppingItem, searchAgentProvocateurElsewhere, searchEbayResaleEstimate, cleanEstimateText, searchDepartmentStoresForMissingSetPiece, generateAirbnbRateReview, analyseOngoingAccountValue, identifyProduct, translateText, romanizeName, parseCaptureIntent,
resolveUrlTitle, resolveJobPostingUrl, resolveBookDetails, resolveSeriesBooks,
identifyCountry, identifyPlaces, nameOrigin, suggestOpeners, extractWellnessScreenshot,
extractTripScreenshot, extractMediaScreenshot, extractTripLegFromEmail, extractTaskFromEmail, extractSubscriptionFromEmails, extractDateEventFromEmail, extractMediaRecommendations, rankMediaCandidates, findLatestArticleUrl, extractSchoolCalendar, extractSchoolFees, extractLoyaltyBalanceWithAI,
parseIngredients, assessIngredient, ALLERGEN_LIST, DIETARY_FLAGS, FODMAP_COMPONENTS, FODMAP_LEVELS,
FODMAP_THRESHOLDS_G, OLIGO_CATEGORIES, fodmapLevelFromGrams, regenerateRecipeVariant, assessUnitWeight, assessUnitRatio,
GLYCEMIC_LOAD_THRESHOLDS, glycemicLevelFromLoad,
};
