// Talks to your own sync.php (see server/sync.php). Unlike the Google Drive
// path this needs no OAuth, so there's no hourly token to re-request and no
// popup to be blocked — the URL and secret are configured once per device
// and just work from then on.
//
// The secret lives in device-local settings, never in the repo (which is
// public) and never in a backup export.
import { getLocalSettings, setLocalSetting } from '../state.js';

class NotConfiguredError extends Error {
constructor() {
super('Live sync isn\'t set up on this device yet — add your sync URL and secret in Settings.');
this.name = 'NotConfiguredError';
}
}

// Thrown when the server rejected our write because someone else saved
// first. Carries the newer document so the caller can adopt it.
class ConflictError extends Error {
constructor(remote) {
super('Another device saved a newer version.');
this.name = 'ConflictError';
this.remote = remote;
}
}

// Thrown when sync.php says this build's sync code is older than the oldest it still accepts (HTTP 426).
class UpdateRequiredError extends Error {
constructor(minFormat) {
super('This copy of the dashboard is out of date for sync. Reload the page to update it.');
this.name = 'UpdateRequiredError';
this.minFormat = minFormat;
}
}

// The version of this build's sync code, sent as ?format= on every request. sync.php refuses (426) any request
// below the lowest format it still allows. Raise this only when the document's shape changes in a way older
// code would misread. 2: the collections read from the record store (recordsync.js flippedKeys) are left out
// of the whole document, which an older build would read as empty lists. 3 (v1051): every build before it is shut
// out, so the data-loss fixes up to v1046 are in all code that can still write; the record store checks it too.
// How to ship a change every device needs: docs/two-stage-changes.md. An app rolled back to older code must keep
// this number, as the server's floor never goes down.
const SYNC_FORMAT = 3;
// The lowest format the server allows, from its last reply: null until a reply says (an older sync.php never
// does, and then nothing is left out of the document). Kept in localStorage so a push before this session's
// first pull already knows.
const MIN_FORMAT_LS = 'sync-min-format';
let serverMinFormat = (() => { try { const v = localStorage.getItem(MIN_FORMAT_LS); return v === null ? null : Number(v); } catch (e) { return null; } })();
function noteMinFormat(payload) {
if (!payload || typeof payload !== 'object' || !('minFormat' in payload)) return;
const v = Number(payload.minFormat);
if (!Number.isFinite(v)) return;
serverMinFormat = v;
try { localStorage.setItem(MIN_FORMAT_LS, String(v)); } catch (e) { /* in memory is enough for this session */ }
}
// Whether the server checks formats at all: the next push then raises its floor to SYNC_FORMAT.
function serverHasFormatGate() { return serverMinFormat !== null; }
// Has the server confirmed that nothing older than format `n` can read or write? Stage 2 of a change (writing the
// new shape) waits for this; until then the build reads both shapes and goes on writing the old one.
function formatReached(n) { return serverMinFormat !== null && serverMinFormat >= n; }
function withQuery(url, params) {
const q = Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
return q ? `${url}${url.includes('?') ? '&' : '?'}${q}` : url;
}

async function getConfig() {
const settings = await getLocalSettings();
const url = (settings.syncUrl || '').trim();
const secret = (settings.syncSecret || '').trim();
return { url, secret, configured: !!(url && secret) };
}

async function isConfigured() {
return (await getConfig()).configured;
}

// The last revision this device knows about. Sent on every write so the
// server can tell whether we're writing on top of what we last saw.
async function getKnownRev() {
const settings = await getLocalSettings();
return Number(settings.syncKnownRev || 0);
}

async function setKnownRev(rev) {
await setLocalSetting('syncKnownRev', Number(rev) || 0);
}

// Without this a stalled connection (bad DNS, a host that accepts the TCP
// connection then never replies, a captive portal) leaves the request
// pending forever, and the UI sits on "Testing…" with no explanation. A
// definite failure you can act on beats an indefinite wait.
const REQUEST_TIMEOUT_MS = 15000;

// `rawBody` (optional): an already-serialised JSON request body, sent as is instead of JSON.stringify(body).
// `query` (optional): extra query parameters; ?format= is always added.
async function requestOnce(method, body, rawBody, query = {}) {
const { url, secret, configured } = await getConfig();
if (!configured) throw new NotConfiguredError();

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
let res;
try {
res = await fetch(withQuery(url, { format: SYNC_FORMAT, ...query }), {
method,
headers: { 'Content-Type': 'application/json', 'X-Sync-Secret': secret },
body: rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body)),
signal: controller.signal,
});
} catch (networkErr) {
clearTimeout(timer);
if (networkErr.name === 'AbortError') {
throw new Error(`No reply from ${url} within ${REQUEST_TIMEOUT_MS / 1000}s — check the URL is right and the file is uploaded.`);
}
// fetch() rejects (rather than returning a non-ok response) for offline,
// DNS failure, mixed content, and CORS rejection. Those are wildly
// different problems from a 4xx, so they get their own message.
throw new Error(`Couldn't reach the sync server — check the URL, that it's https, and that you're online. (${networkErr.message})`);
}

clearTimeout(timer);

if (res.status === 409) {
// The 409 body carries the newer document, which the caller adopts —
// so it needs unsealing exactly like a pull. Missed, this is the path
// that writes an envelope into the app as if it were the data.
const conflictBody = await res.json();
noteMinFormat(conflictBody);
throw new ConflictError(await unseal(conflictBody));
}
if (res.status === 426) {
let min = null;
try { const b = await res.json(); noteMinFormat(b); min = b.minFormat; } catch (e) { /* the status alone says enough */ }
throw new UpdateRequiredError(min);
}
if (!res.ok) {
let detail = `HTTP ${res.status}`;
try { detail = (await res.json()).error || detail; } catch (e) { /* not JSON, keep the status */ }
if (res.status === 423) throw new Error('The web host is locked, so nothing syncs. This device keeps its own copy and sends your edits once it is unlocked.');
if (res.status === 401) throw new Error(`Sync server rejected the secret — check it matches sync.php exactly.`);
throw new Error(`Sync server error: ${detail}`);
}
const json = await res.json();
noteMinFormat(json);
return json;
}

// A response body truncated mid-transfer (confirmed live: "Unterminated
// string in JSON..." on an otherwise-OK response, for a large document --
// most plausibly a hosting resource limit or a flaky connection cutting
// the response short, not anything wrong with the document itself) is
// worth one retry, a fresh request from scratch since a Response body can
// only be read once. Retrying a POST here is safe even if the first
// attempt's WRITE actually went through server-side and only the reply
// got cut off: the rev it sends is unchanged, so the server either
// accepts it again (nothing to accept twice -- same rev means nothing
// else wrote in between) or, if it really did already advance, correctly
// 409s into the existing adopt-the-newer-copy path -- never a double
// write. Anything else (a real network failure, a 401, a genuine server
// error) is deterministic and retrying it would just fail the same way,
// so only a JSON.parse-shaped SyntaxError gets the second attempt.
async function request(method, body, rawBody, query) {
try {
return await requestOnce(method, body, rawBody, query);
} catch (err) {
if (!(err instanceof SyntaxError)) throw err;
console.warn('Sync response failed to parse -- retrying once:', err);
try {
return await requestOnce(method, body, rawBody, query);
} catch (err2) {
if (!(err2 instanceof SyntaxError)) throw err2;
// Still cut short on a second, independent request -- not a one-off
// blip, so say what's actually worth checking instead of surfacing
// the raw "Unterminated string in JSON..." text, which says nothing
// about WHY. A large document is the most likely cause (Settings ->
// Monitoring -> Document size shows how big it actually is); a host
// cutting off a slow/large PHP response (memory_limit,
// max_execution_time) is the next thing to check there.
throw new Error('Sync server cut off its reply twice in a row -- likely your hosting\'s PHP memory/time limits struggling with a large document (check Document size in Settings) rather than a one-off network blip.');
}
}
}

// Encryption sits at these two functions and nowhere else: they are the
// only places a document crosses between this app and the network, so
// putting it here means nothing else — autosync, Settings, the conflict
// path — has to know the document is ever ciphertext. See synccrypto.js.
async function unseal(payload) {
if (!payload || payload.data === null || payload.data === undefined) return payload;
const crypt = await import('../synccrypto.js');
if (!crypt.isEnvelope(payload.data)) return payload;
// Seeing ciphertext is how a device learns the rule, rather than from a
// setting it might not have been told about. Set BEFORE the decrypt can
// throw, so a device that cannot read the document still knows not to
// push plaintext over it.
await crypt.setEncrypted(true);
return { ...payload, data: await crypt.decryptDocument(payload.data) };
}

// Returns {rev, updatedAt, data}. `data` is null when the server has never
// been written to, which the caller treats as "seed me from this device".
// Throws LockedError if the server's copy is encrypted and this device
// hasn't got the key — deliberately a throw rather than a null, because
// every caller treats null as "seed me", and seeding over an encrypted
// document would destroy it.
async function pullRemote() {
return unseal(await request('GET'));
}

// Just {rev, updatedAt} (sync.php GET ?rev=1), so a poll can skip downloading the document when nothing moved.
// null when the server is too old to answer that way (it would send the whole document).
async function probeRemoteRev() {
if (!serverHasFormatGate()) return null;
const r = await request('GET', undefined, undefined, { rev: 1 });
return r && typeof r.rev === 'number' && !('data' in r) ? r : null;
}

// Writes `data`, but only if the server is still at the revision we last
// saw. Throws ConflictError (carrying the newer document) if not.
// `text` (optional, with `data` left undefined): the document already serialised as JSON. A plaintext push sends
// it verbatim; only the encrypted path needs the parsed object.
async function pushRemote(data, { text = null } = {}) {
const crypt = await import('../synccrypto.js');
let payload = data;
let rawData = text;
if (await crypt.isEncrypted()) {
// Refusing is the whole safety property. A device that has lost its
// key would otherwise quietly replace an encrypted document with a
// plaintext one — readable by the host again, and unreadable by every
// other device.
if (!(await crypt.hasKey())) {
throw new crypt.LockedError('This device has no encryption key, so it won\'t overwrite the encrypted copy on the server. Paste the recovery key in Settings.');
}
payload = await crypt.encryptDocument(data !== undefined ? data : JSON.parse(text));
rawData = null;
}
const rev = await getKnownRev();
const query = serverHasFormatGate() && serverMinFormat < SYNC_FORMAT ? { raiseFormat: SYNC_FORMAT } : {};
const result = rawData !== null && data === undefined
? await request('POST', undefined, `{"rev":${JSON.stringify(rev)},"data":${rawData}}`, query)
: await request('POST', { rev, data: payload }, undefined, query);
await setKnownRev(result.rev);
return result;
}

export {
NotConfiguredError, ConflictError, UpdateRequiredError, SYNC_FORMAT,
getConfig, isConfigured, getKnownRev, setKnownRev, pullRemote, pushRemote, probeRemoteRev, serverHasFormatGate, formatReached,
};
