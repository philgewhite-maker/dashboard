import { unfoldIcsLines, parseIcsProperty } from './icsparse.js';
import { photoUrl } from './db.js';

function todayStr() { return new Date().toISOString().slice(0, 10); }

function daysAgoStr(n) {
const d = new Date();
d.setDate(d.getDate() - n);
return d.toISOString().slice(0, 10);
}

// Entirely UTC, deliberately -- parsing "${base}T00:00:00" as LOCAL
// midnight and then reading it back via toISOString() (UTC) is timezone-
// dependent, and confirmed live as a real bug (planner.js's 14-day grid):
// in a timezone where local midnight converts to the PREVIOUS UTC day,
// adding 1 day and losing 1 day to that conversion cancel out exactly, so
// a day never actually advances. Date.UTC + getUTCDate/setUTCDate never
// touches the local clock at all. Shared here (not left local to
// planner.js) so travel.js's trip-date defaulting can't reintroduce the
// same bug by rolling its own version.
function dateStrAdd(base, days) {
const [y, m, d] = base.split('-').map(Number);
const dt = new Date(Date.UTC(y, m - 1, d));
dt.setUTCDate(dt.getUTCDate() + days);
return dt.toISOString().slice(0, 10);
}

// ---- ICS (RFC5545) parsing primitives ------------------------------------
// unfoldIcsLines/parseIcsProperty now live in js/icsparse.js and are
// re-exported here so every existing caller keeps its import unchanged.
// They moved because the service worker background refresh needs them and
// cannot import this file -- utils.js is full of DOM helpers, and a worker
// has no document. See icsparse.js's own header.

// A DTSTART/DTEND value is either date-only ("VALUE=DATE:20260926", an
// all-day block) or a full timestamp ("20260926T200000" local, or
// "...Z" UTC) -- unlike airbnb.js's icsDateOnly (which only ever needs
// the date half for a reservation range), this keeps the time-of-day
// when one is present. No timezone-database conversion -- a `Z` or
// `TZID`-qualified value is read at face value, the same admitted
// simplification planner.js's legDatesFor already carries for trip-leg
// dates, not a new gap.
function icsDateTime(value) {
const digits = String(value || '').replace(/Z$/, '').replace(/[^0-9T]/g, '');
if (digits.length < 8) return null;
const date = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
const timePart = digits.split('T')[1] || '';
const time = timePart.length >= 4 ? `${timePart.slice(0, 2)}:${timePart.slice(2, 4)}` : '';
return { date, time };
}

// Parses a loosely-formatted date(+time) string into fixed components,
// tolerant of the shapes a trip leg's date fields actually hold (free
// text -- travel.js's legFieldRowHtml, not a real date input; see its own
// comment) -- ISO ("2026-09-19T15:00" or "2026-09-19"), day/month[/year]
// as this app is used in throughout (en-GB, "19/09/2026") -- confirmed
// live as a real leg that went missing here: JS's own Date.parse assumes
// US month-first order for slash dates, so "19/09/2026" either fails
// outright (day > 12, no such month) or, worse, silently parses as the
// WRONG date when day <= 12 ("03/04/2026" as 3 April, not 4 March) -- and
// free text Date.parse can otherwise make sense of ("15 Sep 2026, 14:30").
// Returns {date:'YYYY-MM-DD', time:'HH:MM'} (time '' if none found), or
// null if nothing recognizable. `hintYear` corrects a year-less date (very
// common on accommodation confirmations -- "Check-in: 15 Sep") to a known
// year instead of trusting whatever year Date.parse would otherwise guess
// (usually "now", wrong once the trip isn't this year).
function parseLooseDateTime(v, hintYear) {
const str = String(v || '').trim();
if (!str) return null;
const timeMatch = str.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/i);
let time = '';
if (timeMatch) {
let h = parseInt(timeMatch[1], 10);
const ap = (timeMatch[3] || '').toLowerCase();
if (ap === 'pm' && h < 12) h += 12;
if (ap === 'am' && h === 12) h = 0;
time = `${String(h).padStart(2, '0')}:${timeMatch[2]}`;
}
const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
if (isoMatch) return { date: isoMatch[0], time };
const dmy = str.match(/(\d{1,2})[/\-.](\d{1,2})(?:[/\-.](\d{2,4}))?/);
if (dmy) {
const day = parseInt(dmy[1], 10), month = parseInt(dmy[2], 10);
if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
let year = dmy[3] ? parseInt(dmy[3], 10) : hintYear;
if (year && year < 100) year += 2000;
if (year) return { date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, time };
}
}
if (/^\d{1,2}:\d{2}\s*(am|pm)?$/i.test(str)) return null; // just a time, no date content at all
const parsed = new Date(str);
if (isNaN(parsed)) return null;
if (hintYear && !/\b(19|20)\d{2}\b/.test(str)) parsed.setFullYear(hintYear);
// LOCAL fields, not toISOString() (UTC) -- same UTC/local-timezone
// reasoning dateStrAdd's own fix this session already established.
const y = parsed.getFullYear(), m = String(parsed.getMonth() + 1).padStart(2, '0'), d = String(parsed.getDate()).padStart(2, '0');
return { date: `${y}-${m}-${d}`, time };
}

function last7Dates() {
const arr = [];
for (let i = 6; i >= 0; i--) arr.push(daysAgoStr(i));
return arr;
}

function uid() { return Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4); }

// Lets a plain "Alena" search match a stored "Alëna" (and vice versa) by
// decomposing accented letters into base + combining mark (NFD) and
// dropping the marks -- apply to both sides of any free-text match.
function foldDiacritics(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function daysSince(dateStr) {
const d = new Date(dateStr);
const now = new Date(todayStr());
return Math.round((now - d) / 86400000);
}

function daysUntil(dateStr) {
const evt = new Date(String(dateStr).slice(0, 10));
const now = new Date(todayStr());
return Math.round((evt - now) / 86400000);
}

// A pasted/typed value that's JUST a URL, nothing else around it -- the
// signal every "add" input (Tasks, Shopping, Planner ideas, Job hunt)
// uses to offer a "🪄 Resolve title" action instead of leaving a raw
// link sitting as the record's whole title, confirmed live as a real
// gap: an Amazon link pasted into Shopping's own capture input became
// a task titled with the entire raw URL, and the link itself was never
// even saved.
function looksLikeUrl(text) {
return /^https?:\/\/\S+$/i.test(String(text || '').trim());
}

// Something readable rather than 300 characters of tracking parameters,
// for anywhere a URL ends up standing in for a title it never actually
// had (a share with no page title, a link pasted as-is). Originally
// media.js's own displayTitle, pulled out here once tasks.js needed the
// identical logic for a share-created Inbox task titled by its raw link.
function prettyUrl(url, maxLen = 60) {
try {
const u = new URL(url);
const firstSegment = u.pathname.split('/').filter(Boolean)[0] || '';
const pretty = `${u.hostname.replace(/^www\./, '')}${firstSegment ? `/${firstSegment}` : ''}`;
return pretty.length > maxLen ? `${pretty.slice(0, maxLen)}…` : pretty;
} catch (e) {
return String(url || '').slice(0, maxLen);
}
}

// Cuts a fetched page's own weight before it ever reaches an AI call --
// confirmed live as real money: a real editorial page's raw HTML is
// mostly <script>/<style>/tracking payloads and utility-class soup, not
// the text an extraction prompt actually needs. This app runs entirely
// client-side, so DOMParser is just sitting there to use rather than
// hand-rolling a regex stripper. Removes script/style/svg/link/iframe/
// head entirely, then strips every attribute except an anchor's own
// href (the one thing a caller here -- findLatestArticleUrl's jump-off
// link search -- actually needs from markup rather than from text).
// Best-effort: a parse failure just returns the original HTML rather
// than blocking the extraction it was only ever meant to cheapen.
function stripHtmlForExtraction(html) {
try {
const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
doc.querySelectorAll('script, style, noscript, svg, link, iframe, template, head').forEach((el) => el.remove());
doc.querySelectorAll('*').forEach((el) => {
const href = el.tagName === 'A' ? el.getAttribute('href') : null;
[...el.attributes].forEach((attr) => el.removeAttribute(attr.name));
if (href) el.setAttribute('href', href);
});
const root = doc.body || doc.documentElement;
return root ? root.innerHTML.replace(/\s+/g, ' ').trim() : String(html || '');
} catch (e) {
return String(html || '');
}
}

// Escapes for both text content AND attribute values, which is what nearly
// every caller here needs — this codebase builds HTML strings and drops
// values into `attr="..."` constantly.
//
// The obvious implementation (textContent in, innerHTML out) does NOT escape
// quotes, because quotes need no escaping in text. In an attribute they very
// much do: one `"` in a tag name or note ends the attribute early and
// corrupts the rest of the tag. That bit for real — a JSON payload in a
// data- attribute silently truncated at its first quote.
function escapeHtml(str) {
return String(str == null ? '' : str)
.replace(/&/g, '&amp;')
.replace(/</g, '&lt;')
.replace(/>/g, '&gt;')
.replace(/"/g, '&quot;')
.replace(/'/g, '&#39;');
}

// A real logo image (hotlinked, never downloaded/stored locally) with a
// coloured-initials fallback -- originally financeaccounts.js's own
// accountBadgeHtml/bindLogoFallbacks, promoted here once a second and
// third feature (Vouchers, Loyalty balances) wanted the identical
// pattern rather than each growing its own copy. `extraClasses` carries
// whatever the caller's own `.account-badge` modifier needs (a colour,
// a size class) -- this function doesn't know or care what those mean.
function logoBadgeHtml(logoUrl, initials, extraClasses = '') {
const cls = `account-badge ${extraClasses}`.trim();
if (logoUrl) {
return `<span class="${cls} account-badge-logo"><img src="${escapeHtml(logoUrl)}" alt="" data-badge-img="1"><span class="account-badge-fallback" data-badge-fallback hidden>${escapeHtml(initials)}</span></span>`;
}
return `<span class="${cls}">${escapeHtml(initials)}</span>`;
}
// `img[error]` doesn't bubble, so the fallback-reveal has to be bound
// per-image after insertion -- call this after every render that might
// contain a logoBadgeHtml() output.
function bindLogoFallbacks(root) {
root?.querySelectorAll('img[data-badge-img]').forEach((img) => {
img.addEventListener('error', () => {
// closest() has to run BEFORE remove() -- once detached, the img has
// no parent left to walk up from and the lookup silently finds
// nothing, leaving the fallback stuck hidden behind a blank badge.
const badge = img.closest('.account-badge');
img.remove();
badge?.querySelector('[data-badge-fallback]')?.removeAttribute('hidden');
}, { once: true });
});
}

// For plain text that may carry a stray HTML entity even though it was
// never real markup -- confirmed live: an Eventim calendar (.ics)
// invite's own LOCATION value literally contained "Vereinigtes
// K&ouml;nigreich" as six raw characters, not a real "ö", a bug on
// THEIR calendar-export side (building the field from an HTML template
// without decoding it first). ICS escaping (unescapeIcsValue, mail.js)
// only undoes RFC5545's own backslash escapes and has no reason to know
// about HTML entities at all, so this was passed straight through into
// a Date Event's location, then correctly re-escaped by escapeHtml()
// at render time -- '&' to '&amp;' -- which is what actually produced
// the visible "K&amp;ouml;nigreich" garble. The DOM's own parser does
// the decoding correctly for every named/numeric entity there is, via
// a detached element that's never inserted into the page -- decoding
// text, not executing it.
function decodeHtmlEntities(str) {
if (!str || !/&[a-zA-Z#][a-zA-Z0-9]*;/.test(str)) return str; // no entity-shaped substring -- skip the DOM round-trip
const el = document.createElement('textarea');
el.innerHTML = str;
return el.value;
}

// A MissingKeyError (ai.js) is caught and reported in ~20 different files --
// every one of them used to write "...in Settings." as dead plain text.
// One shared, real link instead of 20 copies of the same markup string, so
// the target id only has to be right in one place. Always safe to splice
// into an innerHTML assignment as-is (fully static, no user input).
const MISSING_KEY_LINK_HTML = '<span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#anthropic-key-input">Settings</span>';

// Same idea, for the several features (Health, recipe web import, Notion)
// that need self-hosted live sync configured first -- selfhost.js's own
// NotConfiguredError carries the plain-text version of this message.
const SYNC_LINK_HTML = '<span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#sync-url-input">Settings</span>';

// For notion.js's own NotionNotConfiguredError -- a different field than
// SYNC_LINK_HTML above (the Notion proxy URL/database id, not the sync
// URL/secret), even though Notion reuses the sync secret under the hood.
const NOTION_LINK_HTML = '<span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#notion-url-input">Settings</span>';

// Lets family members be messaged and reply back into the app (Family
// panel, Dating admin tab) -- telegramfamily.js's own setup message.
const TELEGRAM_BOT_LINK_HTML = '<span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#telegrambot-url-input">Settings</span>';

// Amazon Associates tag -- run through EVERY Amazon link this app renders
// (a shopping search result, a task captured from a shared Amazon link, a
// Buy nudge, a reading-list item, an email link), not just the shopping
// feature, so a click-through earns commission no matter which surface it
// came from. No-op for a non-Amazon URL. Never overwrites a `tag` the URL
// already carries -- a link shared with someone else's tag on it keeps
// that tag rather than getting silently reassigned.
const AMAZON_ASSOCIATES_TAG = 'dodaydash-21';
function affiliateLink(url) {
const s = String(url || '');
if (!s) return s;
let u;
try { u = new URL(s); } catch (e) { return s; }
if (!/^https?:$/.test(u.protocol) || !/amazon\./i.test(u.hostname)) return s;
if (!u.searchParams.get('tag')) u.searchParams.set('tag', AMAZON_ASSOCIATES_TAG);
return u.toString();
}

// Only http(s), mailto, tel, relative and hash URLs survive; anything else (javascript:, data:, ...) becomes '#'.
function safeHref(url) {
const s = String(url == null ? "" : url).replace(/[\u0000-\u001f\u007f]/g, "").trim();
if (!s) return s;
const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
if (!m) return s;
return /^(https?|mailto|tel)$/i.test(m[1]) ? s : '#';
}

function initials(name) {
return (name || '?').trim().charAt(0).toUpperCase();
}

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Minimal quote-aware CSV line split -- a field can contain a comma as
// long as it's wrapped in double quotes ("Legs, Bum, No Boobs, Retry"),
// same shape both renpho.js's own export (a free-text Remarks column)
// and a manual connections import need. Originally written for Renpho,
// promoted here once a second feature needed the identical logic rather
// than a second hand-rolled copy.
function splitCsvLine(line) {
const out = [];
let cur = '';
let inQuotes = false;
for (let i = 0; i < line.length; i++) {
const c = line[i];
if (c === '"') { inQuotes = !inQuotes; continue; }
if (c === ',' && !inQuotes) { out.push(cur); cur = ''; continue; }
cur += c;
}
out.push(cur);
return out;
}

// Every OTHER connection's own City is a real, known-good value (unlike
// free text, which is too unreliable to guess a place name from) — so
// scanning incoming text for a case-insensitive exact hit against one is
// exact, not a guess. Shared by tinderimport.js's own highlightCities()
// (which layers Cyrillic transliteration on top, so stays local there)
// and highlightFlagValues() below. Takes `connections` as a parameter
// rather than importing state.js, which already imports this module.
function knownCityMap(connections) {
const map = new Map(); // lowercase -> original casing (first one seen)
(connections || []).forEach((c) => {
(c.location || []).forEach((raw) => {
const loc = String(raw || '').trim();
if (loc && !map.has(loc.toLowerCase())) map.set(loc.toLowerCase(), loc);
});
});
return map;
}

// Scalar analogue of knownCityMap() -- every distinct value already on
// file for a single-value field (Drinking, Smoking), original casing
// preserved, most-used first so a pill row built from this leads with
// what's actually common in this dataset. Never hardcoded: Tinder's own
// wording for these isn't guaranteed stable, and an empty list that
// fills itself in from real scrapes beats a wrong guess dressed up as
// complete (same reasoning knownCityMap() and tagcleanup.js's
// languageFrequencies() already follow).
function knownScalarValues(connections, field) {
const counts = new Map(); // lowercase -> { value, count }
(connections || []).forEach((c) => {
const v = String(c[field] || '').trim();
if (!v) return;
const key = v.toLowerCase();
const entry = counts.get(key) || { value: v, count: 0 };
entry.count += 1;
counts.set(key, entry);
});
return [...counts.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).map((e) => e.value);
}

// Pure markup for a single-select fixed-list picker -- one pill per known
// value (current value highlighted active), plus a "+ add" custom-value
// fallback so a value not yet on file is never blocked. `field`
// namespaces the data attributes so a page with more than one of these
// (Drinking AND Smoking) can tell them apart in one delegated handler --
// the caller owns what clicking a pill actually DOES (write straight to
// a saved connection, or to a staged pending field), this only builds
// the HTML.
function pickChipHtml(field, current, knownValues) {
const val = String(current || '');
return knownValues.map((v) => `<span class="pick-chip${v.toLowerCase() === val.toLowerCase() ? ' active' : ''}" data-pick-field="${escapeHtml(field)}" data-pick-value="${escapeHtml(v)}">${escapeHtml(v)}</span>`).join('')
+ `<input type="text" autocomplete="off" class="tag-add-input" placeholder="+ add" data-pick-add="${escapeHtml(field)}">`;
}

// Wraps any free-text occurrence of a flag-rule value (from ANY rule's
// green/amber/red list, any field), a known city name, or a country
// name/nationality adjective in a clickable span — the same mechanisms
// tinderimport.js's fuller highlightCities() uses on incoming profile text
// (minus the Cyrillic-transliteration pass, which needs pending's
// in-progress scan state), extracted so every OTHER place that shows chat
// or notes text — an already-saved connection's Notes and chat history,
// the WhatsApp/Telegram import review screens — gets the same click-to-add
// treatment from one place instead of each growing its own copy. `cityMap`
// is optional — omit it to skip city detection. Takes `rules` as a
// parameter (data.flagRules) rather than importing state.js, which already
// imports this module. Longest values first so a multi-word value ("Want
// kids") wins whole rather than a shorter one matching a substring of it
// first; the negative lookbehind on "non-"/"non " stops "Non-smoker" being
// flagged as "Smoker" (the hyphen is its own word boundary). City wins
// over country/nationality wins over flag-rule on a same-value collision,
// matching the priority order that already existed before country names
// were added here.
// The country/nationality lookup derived from COUNTRY_NAME_TO_NATIONALITY
// is pure static data -- rebuilding it from that constant on every call was
// pointless work repeated identically forever. Lazily built once (not at
// module load, since COUNTRY_NAME_TO_NATIONALITY is declared further down
// this file) and cached from then on.
let countryMatchDataCache = null;
function countryMatchData() {
if (countryMatchDataCache) return countryMatchDataCache;
const countryMap = new Map(Object.entries(COUNTRY_NAME_TO_NATIONALITY).map(([name, nat]) => [name.toLowerCase(), { name, nat }]));
[...new Set(Object.values(COUNTRY_NAME_TO_NATIONALITY))].forEach((adj) => {
const key = adj.toLowerCase();
if (!countryMap.has(key)) countryMap.set(key, { name: adj, nat: adj });
});
countryMatchDataCache = { countryMap, countryNames: [...countryMap.values()].map((v) => v.name) };
return countryMatchDataCache;
}

// The expensive part of highlightFlagValues() split out on its own: builds
// the color map, city set, and compiled regex ONCE for a given (rules,
// cityMap) pair, so a caller scanning many pieces of text against the same
// rules/cities (chatTranscriptHtml, one chat line at a time) can build this
// a single time and reuse it, instead of paying this cost per line. A chat
// history with a few thousand lines was confirmed live to turn "search box
// re-renders a card" into a multi-second stall for exactly this reason --
// the color map, city set, and a length-sorted, freshly-compiled RegExp
// were being rebuilt from scratch per line, not once per render.
function buildFlagMatcher(rules, cityMap) {
const map = new Map();
(rules || []).forEach((rule) => {
['green', 'amber', 'red'].forEach((color) => {
(rule[color] || []).forEach((v) => {
const key = String(v).toLowerCase().trim();
if (key && !map.has(key)) map.set(key, { label: v, color });
});
});
});
const cities = cityMap ? [...cityMap.values()] : [];
const cityLower = new Set(cities.map((c) => c.toLowerCase()));
const { countryMap, countryNames } = countryMatchData();
const values = [...cities, ...countryNames, ...[...map.values()].map((v) => v.label)].sort((a, b) => b.length - a.length);
if (!values.length) return null;
const regex = new RegExp(values.map((v) => `(?<!non-)(?<!non )\\b${escapeRegex(v)}\\b`).join('|'), 'gi');
return { regex, cityLower, countryMap, map };
}

// Applies a matcher built by buildFlagMatcher() above to one piece of text.
// A null matcher (nothing to match against) just escapes the text.
function applyFlagMatcher(text, matcher) {
const str = String(text || '');
if (!matcher) return escapeHtml(str);
const { regex, cityLower, countryMap, map } = matcher;
regex.lastIndex = 0; // matcher is reused across calls -- a shared RegExp keeps state between exec() calls otherwise
let out = '';
let last = 0;
let m;
while ((m = regex.exec(str))) {
out += escapeHtml(str.slice(last, m.index));
const hit = m[0];
const hitLower = hit.toLowerCase();
if (cityLower.has(hitLower)) {
out += `<span class="tinder-city-hit" data-tinder-city="${escapeHtml(hit)}" title="Click to set as City">${escapeHtml(hit)}</span>`;
} else if (countryMap.has(hitLower)) {
const { nat } = countryMap.get(hitLower);
out += `<span class="tinder-city-hit" data-tinder-add-label="Nationality" data-tinder-add-value="${escapeHtml(nat)}" title="Click to add ${escapeHtml(nat)} to Nationality">${escapeHtml(hit)}</span>`;
} else {
const { color } = map.get(hitLower);
out += `<span class="tinder-flag-hit tinder-flag-hit-${color}" title="Flagged ${color}">${escapeHtml(hit)}</span>`;
}
last = m.index + hit.length;
}
out += escapeHtml(str.slice(last));
return out;
}

// Convenience wrapper for every single-call site (Notes, the bulk-import
// mention scanner) -- builds a matcher and applies it in one call, exactly
// the previous behavior. chatTranscriptHtml() below is the one caller that
// bypasses this and calls buildFlagMatcher()/applyFlagMatcher() directly,
// since it needs the matcher built once and reused across many lines.
function highlightFlagValues(text, rules, cityMap) {
return applyFlagMatcher(text, buildFlagMatcher(rules, cityMap));
}

// Moved here from tinderimport.js's own highlightCities() so WhatsApp and
// Telegram import (which have no per-profile `pending` state to hang a
// local copy off) can offer the same click-to-add-Nationality treatment on
// country names and their adjective forms, not just city names. Pure data,
// no dependency on any importer's state.
const COUNTRY_NAME_TO_NATIONALITY = {
Andorra: 'Andorran', 'United Arab Emirates': 'Emirati', Afghanistan: 'Afghan', 'Antigua and Barbuda': 'Antiguan',
Anguilla: 'Anguillan', Albania: 'Albanian', Armenia: 'Armenian', Angola: 'Angolan', Argentina: 'Argentine',
'American Samoa': 'American Samoan', Austria: 'Austrian', Australia: 'Australian', Aruba: 'Aruban', Azerbaijan: 'Azerbaijani',
'Bosnia and Herzegovina': 'Bosnian', Barbados: 'Barbadian', Bangladesh: 'Bangladeshi', Belgium: 'Belgian',
'Burkina Faso': 'Burkinabe', Bulgaria: 'Bulgarian', Bahrain: 'Bahraini', Burundi: 'Burundian', Benin: 'Beninese',
Bermuda: 'Bermudian', Brunei: 'Bruneian', Bolivia: 'Bolivian', Brazil: 'Brazilian', Bahamas: 'Bahamian',
Bhutan: 'Bhutanese', Botswana: 'Motswana', Belarus: 'Belarusian', Belize: 'Belizean',
Canada: 'Canadian', 'DR Congo': 'Congolese', 'Central African Republic': 'Central African', Congo: 'Congolese',
Switzerland: 'Swiss', 'Ivory Coast': 'Ivorian', "Cote d'Ivoire": 'Ivorian', Chile: 'Chilean', Cameroon: 'Cameroonian',
China: 'Chinese', Colombia: 'Colombian', 'Costa Rica': 'Costa Rican', Cuba: 'Cuban', 'Cape Verde': 'Cape Verdean',
Cyprus: 'Cypriot', 'Czech Republic': 'Czech', Czechia: 'Czech',
Germany: 'German', Djibouti: 'Djiboutian', Denmark: 'Danish', Dominica: 'Dominican', 'Dominican Republic': 'Dominican',
Algeria: 'Algerian',
Ecuador: 'Ecuadorian', Estonia: 'Estonian', Egypt: 'Egyptian', Eritrea: 'Eritrean', Spain: 'Spanish', Ethiopia: 'Ethiopian',
Finland: 'Finnish', Fiji: 'Fijian', Micronesia: 'Micronesian', France: 'French',
Gabon: 'Gabonese', 'United Kingdom': 'British', UK: 'British',
England: 'English', Scotland: 'Scottish', Wales: 'Welsh', 'Northern Ireland': 'Northern Irish',
Grenada: 'Grenadian', Georgia: 'Georgian',
Ghana: 'Ghanaian', Gambia: 'Gambian', Guinea: 'Guinean', 'Equatorial Guinea': 'Equatorial Guinean', Greece: 'Greek',
Guatemala: 'Guatemalan', 'Guinea-Bissau': 'Guinea-Bissauan', Guyana: 'Guyanese', Gibraltar: 'Gibraltarian',
Greenland: 'Greenlandic', Guam: 'Guamanian',
'Hong Kong': 'Hong Konger', Honduras: 'Honduran', Croatia: 'Croatian', Haiti: 'Haitian', Hungary: 'Hungarian',
Indonesia: 'Indonesian', Ireland: 'Irish', Israel: 'Israeli', India: 'Indian', Iraq: 'Iraqi', Iran: 'Iranian',
Iceland: 'Icelandic', Italy: 'Italian',
Jamaica: 'Jamaican', Jordan: 'Jordanian', Japan: 'Japanese',
Kenya: 'Kenyan', Kyrgyzstan: 'Kyrgyz', Cambodia: 'Cambodian', Kiribati: 'I-Kiribati', Comoros: 'Comorian',
'Saint Kitts and Nevis': 'Kittitian', 'North Korea': 'North Korean', 'South Korea': 'South Korean', Kuwait: 'Kuwaiti',
'Cayman Islands': 'Caymanian', Kazakhstan: 'Kazakhstani',
Laos: 'Lao', Lebanon: 'Lebanese', 'Saint Lucia': 'Saint Lucian', Liechtenstein: 'Liechtensteiner', 'Sri Lanka': 'Sri Lankan',
Liberia: 'Liberian', Lesotho: 'Basotho', Lithuania: 'Lithuanian', Luxembourg: 'Luxembourgish', Latvia: 'Latvian', Libya: 'Libyan',
Morocco: 'Moroccan', Monaco: 'Monegasque', Moldova: 'Moldovan', Montenegro: 'Montenegrin', Madagascar: 'Malagasy',
'Marshall Islands': 'Marshallese', 'North Macedonia': 'Macedonian', Mali: 'Malian', Myanmar: 'Burmese', Burma: 'Burmese',
Mongolia: 'Mongolian', Macau: 'Macanese', Macao: 'Macanese', Mauritania: 'Mauritanian', Malta: 'Maltese',
Mauritius: 'Mauritian', Maldives: 'Maldivian', Malawi: 'Malawian', Mexico: 'Mexican', Malaysia: 'Malaysian', Mozambique: 'Mozambican',
Namibia: 'Namibian', 'New Caledonia': 'New Caledonian', Niger: 'Nigerien', Nigeria: 'Nigerian', Nicaragua: 'Nicaraguan',
Netherlands: 'Dutch', Norway: 'Norwegian', Nepal: 'Nepali', Nauru: 'Nauruan', 'New Zealand': 'New Zealand',
Oman: 'Omani',
Panama: 'Panamanian', Peru: 'Peruvian', 'French Polynesia': 'French Polynesian', 'Papua New Guinea': 'Papua New Guinean',
Philippines: 'Filipino', Pakistan: 'Pakistani', Poland: 'Polish', 'Puerto Rico': 'Puerto Rican', Palestine: 'Palestinian',
Portugal: 'Portuguese', Palau: 'Palauan', Paraguay: 'Paraguayan',
Qatar: 'Qatari',
Romania: 'Romanian', Serbia: 'Serbian', Russia: 'Russian', Rwanda: 'Rwandan',
'Saudi Arabia': 'Saudi', 'Solomon Islands': 'Solomon Islander', Seychelles: 'Seychellois', Sudan: 'Sudanese',
Sweden: 'Swedish', Singapore: 'Singaporean', Slovenia: 'Slovenian', Slovakia: 'Slovak', 'Sierra Leone': 'Sierra Leonean',
'San Marino': 'Sammarinese', Senegal: 'Senegalese', Somalia: 'Somali', Suriname: 'Surinamese', 'South Sudan': 'South Sudanese',
'Sao Tome and Principe': 'Sao Tomean', 'El Salvador': 'Salvadoran', Syria: 'Syrian', Eswatini: 'Swazi', Swaziland: 'Swazi',
Chad: 'Chadian', Togo: 'Togolese', Thailand: 'Thai', Tajikistan: 'Tajik', 'Timor-Leste': 'Timorese', 'East Timor': 'Timorese',
Turkmenistan: 'Turkmen', Tunisia: 'Tunisian', Tonga: 'Tongan', Turkey: 'Turkish', 'Türkiye': 'Turkish',
'Trinidad and Tobago': 'Trinidadian', Tuvalu: 'Tuvaluan', Taiwan: 'Taiwanese', Tanzania: 'Tanzanian',
Ukraine: 'Ukrainian', Uganda: 'Ugandan', 'United States': 'American', USA: 'American', 'United States of America': 'American',
Uruguay: 'Uruguayan', Uzbekistan: 'Uzbekistani',
'Vatican City': 'Vatican', 'Saint Vincent and the Grenadines': 'Vincentian', Venezuela: 'Venezuelan', Vietnam: 'Vietnamese',
Vanuatu: 'Ni-Vanuatu',
Samoa: 'Samoan',
Yemen: 'Yemeni',
'South Africa': 'South African', Zambia: 'Zambian', Zimbabwe: 'Zimbabwean',
};

// A short {value, field} chip list for a bulk import review (many chats at
// once, where echoing the whole message text back with inline spans isn't
// practical) -- built directly on highlightFlagValues()'s own output
// rather than re-running the city/country detection separately, so there's
// exactly one place that logic lives. Flag-rule hits are left out here
// (they're a colour/warning, not a "which field" click-to-add), which is
// why this can't just be "count the spans" -- it reads each span's own
// data attributes to know whether it's a city or a country/nationality
// hit and what field that maps to.
function findMentions(text, connections, flagRules) {
const str = String(text || '');
if (!str.trim()) return [];
const highlighted = highlightFlagValues(str, flagRules, knownCityMap(connections));
if (!highlighted || highlighted === escapeHtml(str)) return [];
const wrapper = document.createElement('div');
wrapper.innerHTML = highlighted;
const seen = new Set();
const hits = [];
wrapper.querySelectorAll('[data-tinder-city], [data-tinder-add-value]').forEach((span) => {
const field = span.dataset.tinderCity !== undefined ? 'location' : (span.dataset.tinderAddLabel === 'Nationality' ? 'nationality' : null);
const value = span.dataset.tinderCity !== undefined ? span.dataset.tinderCity : span.dataset.tinderAddValue;
if (!field || !value) return;
const dedupeKey = `${field}:${value.toLowerCase()}`;
if (seen.has(dedupeKey)) return;
seen.add(dedupeKey);
hits.push({ value, field });
});
return hits;
}

// Parses "[HH:MM] Sender: message" lines (the shape the Tinder import
// writes into chatLog) into styled bubbles instead of a wall of plain
// text — shared with tinderimport.js's own chatHistoryHtml() there, which
// additionally runs highlightCities() (city names + Cyrillic
// transliteration, on top of the flag-value pass above) per line; that
// fuller version stays local to the importer since city/Cyrillic
// detection needs pending's in-progress scan state, not just
// data.flagRules. A line that doesn't match the pattern (older notes, a
// manually-typed line) still renders, just without the time/sender pill.
// "…T00:00:00" rather than parsing the bare "YYYY-MM-DD" directly --
// JS treats a date-only ISO string as UTC midnight, which a negative
// UTC-offset timezone would otherwise roll back to the previous day.
function formatChatDay(iso) {
return new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

// `matcher` is a pre-built buildFlagMatcher() result (or null to skip
// highlighting entirely) -- the caller's job, not this function's, since a
// caller rendering many transcripts in one pass (connections.js, one card
// per connection) needs to build it ONCE for the whole render rather than
// once per transcript. Passed in by connections.js so a saved chat gets the
// same live click-to-add-City/Nationality treatment Notes already has (a
// city or country mentioned mid-conversation is exactly the kind of thing
// worth catching), omitted anywhere else this is called where that
// wouldn't make sense. `lines` is either a plain string (split on \n here,
// no per-line source) or a pre-tagged [{source, text}] array — connections.js
// passes the latter once a chat spans more than one platform, plus a
// sourceIcons map ({source: {icon, label}}) so each line can carry a tiny
// icon showing which app it came from, since a merged, interleaved chat
// with no per-line indication of platform is exactly what read as "weird"
// before this.
function chatTranscriptHtml(lines, matcher, sourceIcons) {
const arr = Array.isArray(lines) ? lines : String(lines || '').split('\n').filter(Boolean).map((text) => ({ text }));
let lastDate = '';
return arr.map(({ text: line, source }) => {
// The date prefix is optional -- older chatLog text saved before the
// console snippet started threading a date onto each message (or a
// message that came before the first day-divider Tinder showed) still
// parses fine, just without a day heading.
const m = line.match(/^\[(?:(\d{4}-\d{2}-\d{2}) )?(\d{1,2}:\d{2})\]\s*([^:]+):\s*(.*)$/);
if (!m) return `<div class="tinder-chat-line">${escapeHtml(line)}</div>`;
const [, date, time, sender, message] = m;
const senderName = sender.trim();
const senderClass = senderName === 'You' ? 'tinder-chat-you' : 'tinder-chat-them';
let dayHtml = '';
if (date && date !== lastDate) {
dayHtml = `<div class="tinder-chat-day">${escapeHtml(formatChatDay(date))}</div>`;
lastDate = date;
}
const body = matcher ? applyFlagMatcher(message, matcher) : escapeHtml(message);
const info = sourceIcons && source ? sourceIcons[source] : null;
const srcIcon = info ? `<span class="tinder-chat-src" title="${escapeHtml(info.label)}">${info.icon}</span> ` : '';
return dayHtml + `<div class="tinder-chat-line">${srcIcon}<span class="tinder-chat-time">[${escapeHtml(time)}]</span> <span class="${senderClass}">${escapeHtml(senderName)}</span>: ${body}</div>`;
}).join('');
}

// Renders an avatar/photo <div> with a data-photo-bg placeholder; call
// hydratePhotoBackgrounds() after inserting the returned HTML into the DOM
// to fill in the actual blob URL asynchronously (IndexedDB reads are async,
// but HTML string building is synchronous, so photo src is always a
// two-step render).
function avatarHtml(photoId, name, sizeClass) {
const cls = `avatar ${sizeClass || ''}`;
if (photoId) {
return `<div class="${cls}" data-photo-bg="${escapeHtml(photoId)}">${escapeHtml(initials(name))}</div>`;
}
return `<div class="${cls}">${escapeHtml(initials(name))}</div>`;
}

// Resolver for photos whose bytes aren't on this device. Registered by
// app.js rather than imported, because the implementation lives in files.js,
// which reaches state.js — and state.js imports this module, so importing it
// back would be a cycle.
let photoFallback = null;
function setPhotoFallback(fn) { photoFallback = fn; }

// Fills in every [data-photo-bg] placeholder as a CSS background-image
// rather than a real <img> element — a plain <img> is natively draggable,
// and nudging one a pixel mid-click was enough on Windows Chrome to kick
// off an OS-level drag of the blob: URL, popping File Explorer instead of
// (or alongside) a click handler. draggable=false plus an explicit
// dragstart preventDefault() on the <img> both turned out not to be
// reliable enough on their own (confirmed still happening live, repeatedly,
// across every photo grid in the app). A CSS background-image has no
// drag-source behaviour at all — there's no <img> element for Chromium's
// drag detection to find, so there's nothing left to suppress. This is now
// the ONLY photo-thumbnail renderer in the app; do not add a new
// <img>-based one for a future photo grid.
//
// Photos are stored per-device, so an id that synced from another device
// has no local blob; the fallback fetches those from your own host.
// Anything still unresolved is marked rather than left blank — an empty
// square looks identical to "no photo was ever added", which is the wrong
// thing to conclude.
async function hydratePhotoBackgrounds(root) {
const nodes = [...root.querySelectorAll('[data-photo-bg]')].filter((el) => !el.classList.contains('photo-bg-done') && !el.closest('details.match-details:not([open])'));
await Promise.all(nodes.map(async (el) => {
const id = el.dataset.photoBg;
let url = await photoUrl(id);
if (!url && photoFallback) {
el.classList.add('photo-loading');
try { url = await photoFallback(id); } catch (e) { /* leave it marked missing */ }
el.classList.remove('photo-loading');
}
if (url) {
el.style.backgroundImage = `url("${url}")`;
el.classList.add('photo-bg-done');
// Clears any fallback initials text (avatarHtml renders a letter as a
// placeholder before the photo loads) so it doesn't sit on top of the
// image once painted in.
el.textContent = '';
} else {
el.classList.add('photo-missing');
el.title = 'This photo is only on the device it was added on — see Settings → Photo sync.';
}
}));
}

// Full-screen photo preview, painted as a CSS background rather than a real
// <img> — see hydratePhotoBackgrounds() above. This is the one every photo
// thumbnail click leads to, so it's the highest-traffic spot in the app for
// the native-drag-pops-File-Explorer bug; draggable=false plus an explicit
// dragstart preventDefault() on a real <img> here were both confirmed still
// not reliable enough on Windows Chrome. Shared by the Connections gallery
// and the Tinder import photo grid rather than duplicated per feature.
function openLightbox(url) {
const box = document.createElement('div');
box.className = 'lightbox';
box.innerHTML = '<div class="lightbox-img"></div>';
box.querySelector('.lightbox-img').style.backgroundImage = `url("${url}")`;
box.addEventListener('click', () => box.remove());
document.body.appendChild(box);
}

// Shared by app.js's panel-collapse-toggle click handler and by
// scrollAndFlash's own auto-expand below, so the glyph swap and the
// localStorage key can't drift out of sync between the two. Device-local
// (not data.prefs) -- collapse state is a pure per-device UI convenience,
// same reasoning LOCAL_SETTINGS_KEY elsewhere in this app already applies
// to things that shouldn't sync.
function setPanelCollapsed(panel, collapsed) {
if (!panel) return;
panel.classList.toggle('panel-collapsed', collapsed);
const toggle = panel.querySelector(':scope > .panel-head > .panel-collapse-toggle');
if (toggle) toggle.innerHTML = collapsed ? '&#9656;' : '&#9662;';
try { localStorage.setItem(`panelCollapsed:${panel.id}`, collapsed ? '1' : '0'); } catch (e) { /* private browsing etc -- still works for this load */ }
}

// Per-record version of the panel collapse above, for a card taller than
// about a quarter of the screen (a trip, say): the card keeps its header row
// and a one-line summary, everything else hides. Mark the card
// `data-collapsible-card="<record id>"` plus `class="card-collapsible"`, give
// its header row `card-keep`, put `cardToggleHtml(id)` inside that header and
// an optional `<div class="card-summary">` beside it; app.js's delegated
// click handler does the rest, so no re-render is needed to toggle. The set
// of collapsed ids is device-local, like panel collapse.
const CARD_COLLAPSED_KEY = 'cardCollapsed';
function collapsedCardIds() {
try { return new Set(JSON.parse(localStorage.getItem(CARD_COLLAPSED_KEY) || '[]')); } catch (e) { return new Set(); }
}
function isCardCollapsed(id) { return collapsedCardIds().has(String(id)); }
function setCardCollapsed(card, collapsed) {
if (!card) return;
const id = card.dataset.collapsibleCard;
card.classList.toggle('card-collapsed', collapsed);
const toggle = card.querySelector('[data-card-collapse]');
if (toggle) { toggle.innerHTML = collapsed ? '&#9656;' : '&#9662;'; toggle.title = collapsed ? 'Expand' : 'Collapse'; }
if (!id) return;
const ids = collapsedCardIds();
if (collapsed) ids.add(id); else ids.delete(id);
try { localStorage.setItem(CARD_COLLAPSED_KEY, JSON.stringify([...ids])); } catch (e) { /* private browsing etc -- still works for this load */ }
}
function cardToggleHtml(id) {
const collapsed = isCardCollapsed(id);
return `<span class="card-collapse-toggle" data-card-collapse="${escapeHtml(String(id))}" title="${collapsed ? 'Expand' : 'Collapse'}">${collapsed ? '&#9656;' : '&#9662;'}</span>`;
}

function scrollAndFlash(selector) {
const el = document.querySelector(selector);
if (!el) return;
// Same reasoning as the panel below, one level down: a link to a card (or
// something inside one) must open it first.
const card = el.closest('.card-collapsed');
if (card) setCardCollapsed(card, false);
// A collapsed panel (css/style.css's .panel-collapsed) hides every
// child but its own header -- scrolling to something inside one would
// otherwise silently do nothing, since a `display:none` element has no
// box to scroll to. Same "don't land somewhere there's nothing to see"
// reasoning app.js's own goto-link handler already applies to a
// collapsed <details> ancestor.
const panel = el.closest('section.panel.panel-collapsed');
if (panel) setPanelCollapsed(panel, false);
el.scrollIntoView({ behavior: 'smooth', block: 'center' });
el.classList.add('flash-new');
setTimeout(() => el.classList.remove('flash-new'), 1800);
}

// Closes a backdrop-style dialog on a genuine click OUTSIDE its content,
// but not on a text-selection drag that merely STARTED inside the
// dialog and slipped past its own edge before the mouse button lifted --
// confirmed live as a real, repeated data-loss bug (reported directly: a
// part-filled form lost by dragging to select text, the drag ending
// over the backdrop). A 'click' event's own target resolves to the
// common ancestor of where the mouse went DOWN and where it came UP, so
// that drag produces a click whose target is the backdrop itself, same
// as it would be for an actual outside click -- the backdrop's own
// click handler couldn't tell the two apart. This can: it only closes
// when BOTH the mousedown AND the resulting click targeted the backdrop
// directly, which a drag that started inside the dialog never does.
// Every backdrop-dismiss dialog in the app used the same one-line
// `addEventListener('click', (e) => { if (e.target === dialog) close() })`
// copy, so fixed once here rather than patched 13 times over.
function bindBackdropClose(backdrop, close) {
let downOnBackdrop = false;
backdrop.addEventListener('mousedown', (e) => { downOnBackdrop = e.target === backdrop; });
backdrop.addEventListener('click', (e) => {
if (e.target === backdrop && downOnBackdrop) close();
});
}

// Binds an add-panel's button directly (no <form> submit) — some mobile
// browsers swallow the first tap after a keyboard closes, so pointerdown
// (fires the instant a finger touches the screen) is paired with click as
// a fallback rather than relying on either alone.
function bindForm(containerId, handler) {
const container = document.getElementById(containerId);
if (!container) return;
const btn = container.querySelector('button');
let handledByPointer = false;
if (btn) {
btn.addEventListener('pointerdown', (e) => {
e.preventDefault();
handledByPointer = true;
const original = btn.textContent;
btn.textContent = '✓ Added';
handler();
setTimeout(() => { btn.textContent = original; }, 500);
});
btn.addEventListener('click', () => {
if (handledByPointer) { handledByPointer = false; return; }
handler();
});
}
container.querySelectorAll('input[type=text], input[type=date]').forEach((input) => {
input.addEventListener('keydown', (e) => {
if (e.key === 'Enter') {
e.preventDefault();
handler();
}
});
});
}

// HEIC/HEIF — the default photo format on iPhone — has no built-in browser
// decoder, so `new Image()` fails on it. On desktop that's a clean
// `onerror`; on Android it was seen to just hang forever instead — nothing
// attached, nothing reported, because there was nothing to catch.
//
// This check used to trust `file.type` and the filename extension, but
// those come from whatever handed the file to the browser, and on Android
// that's frequently wrong: a file picked via a chat app or Samsung's own
// file picker can arrive as `application/octet-stream` or with no
// extension at all even though the bytes are still HEIC. Reading the
// file's own header is the only way that's actually reliable.
function looksLikeHeic(file) {
const type = (file.type || '').toLowerCase();
const name = (file.name || '').toLowerCase();
return type.includes('heic') || type.includes('heif') || /\.hei[cf]$/.test(name);
}

// HEIC/HEIF/AVIF all use the ISO-BMFF container: a size word, then the
// ASCII bytes "ftyp", then a 4-byte brand. Reading just the first 32 bytes
// is enough to catch the major brand and the first couple of compatible
// brands, which covers real-world photos without parsing the full box
// structure.
const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1'];
async function sniffsAsHeic(file) {
try {
const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
if (String.fromCharCode(...head.slice(4, 8)) !== 'ftyp') return false;
const tail = String.fromCharCode(...head.slice(8, 32));
return HEIC_BRANDS.some((b) => tail.includes(b));
} catch (e) {
return false;
}
}

// AVIF uses the SAME ISO-BMFF "ftyp" box HEIC does, just a different
// brand -- but unlike HEIC, Chrome/Android's own <img>/canvas decode
// already handles AVIF natively, so this is deliberately its own check
// rather than one more entry in HEIC_BRANDS above: adding it there would
// route a perfectly decodable AVIF through the HEIC-only heic-to
// conversion library (which isn't built for AVIF), trading a working
// format for a broken one instead of fixing anything. Checked alongside
// sniffsAsRasterImage in captureItemKind, not sniffsAsHeic.
const AVIF_BRANDS = ['avif', 'avis'];
async function sniffsAsAvif(file) {
try {
const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
if (String.fromCharCode(...head.slice(4, 8)) !== 'ftyp') return false;
const tail = String.fromCharCode(...head.slice(8, 32));
return AVIF_BRANDS.some((b) => tail.includes(b));
} catch (e) {
return false;
}
}

// The SAME "Android's own MIME type can't be trusted" problem sniffsAsHeic
// exists for, generalised to the common raster formats too -- confirmed
// live: a plain JPEG shared straight into Capture Inbox hit the exact same
// "just a link, no thumbnail" failure a HEIC file did before sniffsAsHeic
// existed, because it *also* arrived with no usable image/... type. Magic
// bytes only (JPEG/PNG/GIF/BMP/WEBP's own fixed header signatures) --
// deliberately NOT a real decode attempt (unlike resizeImageToBlob, which
// needs one and has its own 10s timeout guard for exactly this reason):
// this only has to answer "is this worth trying to decode as a photo at
// all", cheaply and for every captured file, not "can it actually be
// decoded" -- a real decode failure still surfaces via resizeImageToBlob's
// own timeout/reject afterwards, same as any other bad image already does.
async function sniffsAsRasterImage(file) {
try {
const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
if (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return true; // JPEG
if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return true; // PNG
if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return true; // GIF
if (head[0] === 0x42 && head[1] === 0x4D) return true; // BMP
const asText = String.fromCharCode(...head);
if (asText.startsWith('RIFF') && asText.slice(8, 12) === 'WEBP') return true;
return false;
} catch (e) {
return false;
}
}

// Same "don't trust the MIME type" problem, for a shared voice-memo clip
// (see captureinbox.js's captureItemKind). Magic bytes for the common
// audio containers: WAV (RIFF....WAVE), OGG/Opus (OggS), WebM/Matroska
// audio (the EBML header MediaRecorder's own default output uses), MP3
// (an ID3 tag, or a bare frame sync 0xFFEx-0xFFFx), and M4A/AAC (the same
// ISO-BMFF "ftyp" box sniffsAsHeic/sniffsAsAvif above already parse, with
// audio-specific brands).
const M4A_BRANDS = ['M4A ', 'M4B ', 'isom', 'mp42', 'mp41'];
async function sniffsAsAudio(file) {
try {
const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
const asText = String.fromCharCode(...head.slice(0, 12));
if (asText.startsWith('RIFF') && asText.slice(8, 12) === 'WAVE') return true;
if (asText.startsWith('OggS')) return true;
if (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3) return true; // EBML/WebM
if (asText.startsWith('ID3')) return true;
if (head[0] === 0xFF && (head[1] & 0xE0) === 0xE0) return true; // bare MP3 frame sync
if (String.fromCharCode(...head.slice(4, 8)) === 'ftyp') {
const brand = String.fromCharCode(...head.slice(8, 12));
return M4A_BRANDS.includes(brand);
}
return false;
} catch (e) {
return false;
}
}

// heic-to (https://github.com/hoppergee/heic-to) wraps libheif compiled to
// WASM. Loaded from CDN rather than bundled, since this project has no
// build step — everything else here is a plain ES module import too. The
// `/csp` build is a single self-contained file with no `eval()`, so it
// doesn't need a Content-Security-Policy exception. It's ~3MB; the browser's
// own HTTP cache keeps that to a one-time cost per device, not per photo.
// Cached as a promise (not just the resolved module) so two photos picked
// at once share one fetch instead of racing two.
const HEIC_TO_URL = 'https://cdn.jsdelivr.net/npm/heic-to@1.5.2/dist/csp/heic-to.js';
let heicToModule = null;
function loadHeicTo() {
if (!heicToModule) heicToModule = import(/* webpackIgnore: true */ HEIC_TO_URL);
return heicToModule;
}

// jsPDF, for the Letting income owner report (lettingreport.js) --
// loaded via jsDelivr's own `+esm` resolver rather than the library's
// own UMD build, so it's a real `import()`-able ES module (a named
// `jsPDF` export) instead of a global `window.jspdf` this no-build-step
// app would otherwise have to rely on. Same lazy, cached-promise
// pattern as loadHeicTo() above -- the ~450KB download only ever
// happens once per device, the moment a report is first generated.
const JSPDF_URL = 'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/+esm';
let jsPdfModule = null;
function loadJsPdf() {
if (!jsPdfModule) jsPdfModule = import(/* webpackIgnore: true */ JSPDF_URL);
return jsPdfModule;
}

// Converts a HEIC/HEIF file to a real JPEG File in the browser — nothing
// leaves the device. Every image-consuming flow (photo capture, the AI
// screenshot parsers) should run its input through this first, since a HEIC
// file is equally unreadable to a `<canvas>` decode and to Claude's vision
// API. Returns the file unchanged if it isn't HEIC.
async function ensureBrowserReadableImage(file) {
if (!(looksLikeHeic(file) || await sniffsAsHeic(file))) return file;
let heicTo;
try {
({ heicTo } = await loadHeicTo());
} catch (err) {
heicToModule = null; // let the next attempt retry the fetch rather than replay this failure forever
throw new Error(`Couldn't load the HEIC converter (needs an internet connection the first time) — ${err.message || err}`);
}
let jpegBlob;
try {
jpegBlob = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
} catch (err) {
throw new Error(`"${file.name || 'That photo'}" looks like HEIC/HEIF but couldn't be converted (${err.message || err}). On iPhone: Settings → Camera → Formats → Most Compatible, then re-share it. On Android, opening it once in Gallery and re-saving/re-sharing usually converts it too.`);
}
const jpegName = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
return new File([jpegBlob], jpegName, { type: 'image/jpeg', lastModified: file.lastModified });
}

async function resizeImageToBlob(file, maxDim, quality) {
file = await ensureBrowserReadableImage(file);
return new Promise((resolve, reject) => {
// A decode that never calls back — seen on Android for formats the
// browser can't handle — would otherwise hang the whole capture
// silently. Timing it out turns that into a normal, visible failure.
// Only wired onto the actual resolve/reject calls below, not any
// intermediate step, so it stays armed until the promise truly settles.
const timer = setTimeout(() => reject(new Error(`"${file.name || 'That photo'}" didn't load — it may be a format this browser can't read. Try converting it to JPEG first.`)), 10000);
const settle = (fn) => (...args) => { clearTimeout(timer); fn(...args); };
const resolveOnce = settle(resolve);
const rejectOnce = settle(reject);

const reader = new FileReader();
reader.onload = () => {
const img = new Image();
img.onload = () => {
let w = img.naturalWidth, h = img.naturalHeight;
const scale = Math.min(1, maxDim / Math.max(w, h));
w = Math.round(w * scale); h = Math.round(h * scale);
const canvas = document.createElement('canvas');
canvas.width = w; canvas.height = h;
canvas.getContext('2d').drawImage(img, 0, 0, w, h);
canvas.toBlob((blob) => blob ? resolveOnce(blob) : rejectOnce(new Error('toBlob failed')), 'image/jpeg', quality || 0.85);
};
img.onerror = () => rejectOnce(new Error('decode failed'));
img.src = reader.result;
};
reader.onerror = () => rejectOnce(new Error('read failed'));
reader.readAsDataURL(file);
});
}

// SHA-256 of the raw bytes, so the same picture is recognised however it
// reached the app — re-picked from an album, re-downloaded, or renamed.
// Hashing the bytes rather than name+size means a rename doesn't defeat the
// cache and two different photos of the same size don't collide.
async function hashFile(file) {
const buf = await file.arrayBuffer();
const digest = await crypto.subtle.digest('SHA-256', buf);
return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// When the photo was actually taken, which is what an age read off it is
// true as of. Three sources, best first:
//
//  1. EXIF DateTimeOriginal — right for camera photos, absent from most
//     screenshots (PNGs carry no EXIF at all).
//  2. The filename — phones name screenshots by date
//     ("Screenshot_20240312-101500", "IMG_20240312_101500", "2024-03-12 ...").
//  3. File.lastModified — the weakest, because downloading a photo rewrites
//     it to the download date, which would make an old screenshot look new.
//
// Returns {date, source} where source ranks how much to trust it — see
// CAPTURE_DATE_RANK. The rank matters because the same image can reach the
// app twice with different evidence (once with its original filename, once
// renamed), and the weaker showing must not overwrite the stronger one.
const CAPTURE_DATE_RANK = { exif: 3, filename: 2, modified: 1, '': 0 };

async function captureDateOf(file) {
const fromExif = await exifDateTimeOriginal(file).catch(() => '');
if (fromExif) return { date: fromExif, source: 'exif' };
const fromName = dateFromFilename(file.name || '');
if (fromName) return { date: fromName, source: 'filename' };
if (file.lastModified) {
const d = new Date(file.lastModified);
if (!isNaN(d)) return { date: d.toISOString().slice(0, 10), source: 'modified' };
}
return { date: '', source: '' };
}

function betterCaptureDate(a, b) {
return CAPTURE_DATE_RANK[(b || {}).source || ''] > CAPTURE_DATE_RANK[(a || {}).source || ''] ? b : a;
}

function dateFromFilename(name) {
// 2024-03-12 / 2024_03_12 / 20240312, each with a plausible year.
const m = name.match(/(20\d{2})[-_]?(0[1-9]|1[0-2])[-_]?(0[1-9]|[12]\d|3[01])/);
if (!m) return '';
return `${m[1]}-${m[2]}-${m[3]}`;
}

// Minimal EXIF reader: walks the JPEG segment list to APP1, then the TIFF
// IFD looking for tag 0x9003 (DateTimeOriginal). Only reads the first 128KB,
// since EXIF lives at the very start and reading a whole 5MB photo to find a
// date would be wasteful.
async function exifDateTimeOriginal(file) {
if (!/jpe?g/i.test(file.type || '') && !/\.jpe?g$/i.test(file.name || '')) return '';
const head = await file.slice(0, 131072).arrayBuffer();
const view = new DataView(head);
if (view.byteLength < 4 || view.getUint16(0) !== 0xFFD8) return ''; // not a JPEG
let offset = 2;
while (offset + 4 < view.byteLength) {
if (view.getUint8(offset) !== 0xFF) break;
const marker = view.getUint8(offset + 1);
const size = view.getUint16(offset + 2);
if (marker === 0xE1) { // APP1
const start = offset + 4;
if (view.getUint32(start) !== 0x45786966) return ''; // not "Exif"
return readTiffDate(view, start + 6);
}
offset += 2 + size;
}
return '';
}

function readTiffDate(view, tiffStart) {
if (tiffStart + 8 > view.byteLength) return '';
const little = view.getUint16(tiffStart) === 0x4949;
const ifdOffset = view.getUint32(tiffStart + 4, little);
// Walk IFD0, then follow its ExifIFD pointer (tag 0x8769) where
// DateTimeOriginal actually lives.
for (const dirStart of [tiffStart + ifdOffset, null]) {
if (dirStart === null) break;
const found = scanIfd(view, tiffStart, dirStart, little);
if (found) return found;
}
return '';
}

function scanIfd(view, tiffStart, dirStart, little, depth = 0) {
if (depth > 2 || dirStart + 2 > view.byteLength) return '';
const count = view.getUint16(dirStart, little);
for (let i = 0; i < count; i++) {
const entry = dirStart + 2 + i * 12;
if (entry + 12 > view.byteLength) return '';
const tag = view.getUint16(entry, little);
if (tag === 0x9003 || tag === 0x9004) { // DateTimeOriginal / DateTimeDigitized
const valueOffset = tiffStart + view.getUint32(entry + 8, little);
if (valueOffset + 19 > view.byteLength) continue;
let text = '';
for (let j = 0; j < 19; j++) text += String.fromCharCode(view.getUint8(valueOffset + j));
// EXIF writes "2024:03:12 10:15:00"
const m = text.match(/^(\d{4}):(\d{2}):(\d{2})/);
if (m) return `${m[1]}-${m[2]}-${m[3]}`;
}
if (tag === 0x8769) { // ExifIFD pointer
const sub = tiffStart + view.getUint32(entry + 8, little);
const found = scanIfd(view, tiffStart, sub, little, depth + 1);
if (found) return found;
}
}
return '';
}

function fileToBase64(file) {
return new Promise((resolve, reject) => {
const reader = new FileReader();
reader.onload = () => resolve(reader.result.split(',')[1]);
reader.onerror = () => reject(new Error('Could not read file'));
reader.readAsDataURL(file);
});
}

function loadImage(dataUrlOrFile) {
return new Promise((resolve, reject) => {
const img = new Image();
img.onload = () => resolve(img);
img.onerror = () => reject(new Error('Could not decode image'));
if (typeof dataUrlOrFile === 'string') {
img.src = dataUrlOrFile;
} else {
img.src = URL.createObjectURL(dataUrlOrFile);
}
});
}

// Deterministic backstop for the vision model repeatedly boxing a text/UI
// card (bio, a prompt-and-answer widget, an app menu) as if it were a
// profile photo -- two rounds of tightening the prompt's wording didn't
// stop it. A card in this app-family's style is an overwhelmingly white/
// near-white background with a small fraction of near-black text and
// almost no color, which a real photo essentially never is (even a plain
// or washed-out one). Thresholds set conservatively strict on both axes
// so a real photo is never mistaken for a card -- missing a genuine text
// misfire is a much smaller cost than silently dropping a wanted photo.
function looksLikeTextCard(ctx, size) {
const { data } = ctx.getImageData(0, 0, size, size);
let white = 0; let satSum = 0; let n = 0;
for (let i = 0; i < data.length; i += 16) { // sample every 4th pixel (4 channels) for speed
const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
const max = Math.max(r, g, b); const min = Math.min(r, g, b);
if (r > 240 && g > 240 && b > 240) white++;
satSum += max === 0 ? 0 : (max - min) / max;
n++;
}
return n > 0 && (white / n) > 0.65 && (satSum / n) < 0.10;
}

// Crops a tight square thumbnail from a fractional bounding box (0..1,
// top-left origin) as returned by the vision-based screenshot import.
function cropThumbnailToBlob(img, bbox) {
return new Promise((resolve) => {
if (!bbox) { resolve(null); return; }
const { x, y, w, h } = bbox;
if ([x, y, w, h].some((v) => typeof v !== 'number' || v < 0 || v > 1) || w <= 0 || h <= 0) { resolve(null); return; }
const SIZE = 160;
const canvas = document.createElement('canvas');
canvas.width = SIZE; canvas.height = SIZE;
const ctx = canvas.getContext('2d');
let sx = x * img.naturalWidth;
let sy = y * img.naturalHeight;
let sw = w * img.naturalWidth;
let sh = h * img.naturalHeight;
if (sw <= 0 || sh <= 0) { resolve(null); return; }
const side = Math.min(sw, sh);
sx = sx + (sw - side) / 2;
sy = sy + (sh - side) / 2;
ctx.drawImage(img, sx, sy, side, side, 0, 0, SIZE, SIZE);
if (looksLikeTextCard(ctx, SIZE)) { resolve(null); return; }
canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.85);
});
}

// A screenshot of a single photo, taken full-screen on a phone whose own
// aspect ratio doesn't match the photo's, comes with solid letterbox (top/
// bottom) or pillarbox (left/right) bars baked in -- not the actual photo
// content. Detecting and trimming those matters for two things: the photo
// itself shouldn't be stored with black/white bars in it, and the trimmed
// CONTENT aspect ratio is what should decide "is this a photo or a tall
// composite screenshot", not the raw file's aspect ratio (a modern tall
// phone screen's native ratio, e.g. ~1:2.17 on a Galaxy S25 Ultra, already
// sits past a naive "photos are wider than 1:2" cutoff before any bars are
// even trimmed).
//
// Downscaled to a small sample width for speed -- band detection doesn't
// need full resolution, just enough rows/columns to tell "flat" from "has
// content". A row/column counts as flat by its LOCAL variance -- the
// average pixel-to-pixel colour change along it -- rather than by distance
// from one "dominant" colour. That distinction matters: a full-screen
// photo-view screenshot's chrome is often a gradient scrim behind the
// status bar/caption, not a solid bar (confirmed live: a solid-colour
// check left a real photo screenshot completely untrimmed, since a
// gradient has no single dominant colour to measure against). A smooth
// gradient has low pixel-to-pixel variance same as a solid bar; real photo
// content (edges, texture, a face) has high variance even when its
// average colour is similar. Trimming is capped per edge so a genuinely
// flat photo (a solid-colour studio background, say) never gets crushed
// to nothing -- letterboxing is a border, not most of the image.
const BAND_SAMPLE_WIDTH = 100;
const BAND_FLATNESS_THRESHOLD = 12; // avg per-step summed-RGB delta allowed
const BAND_MAX_TRIM_FRACTION = 0.45;
// A status-bar clock or battery icon sitting inside an otherwise-solid
// letterbox bar is only a few sample-rows/columns tall -- confirmed live
// against real Android photo-viewer screenshots: the old scan stopped
// trimming the instant it touched the icon, leaving almost the entire black
// bar (and the photo misclassified as a screenshot, since the untrimmed
// content ratio landed under PHOTO_ASPECT_THRESHOLD). Requiring a run this
// long of consecutive non-flat samples before calling it "real content"
// lets the scan skip over an icon-sized blip and keep trimming into the
// flat margin beyond it.
const BAND_CONTENT_RUN = 6;
const BAND_MAX_CHROMA = 18; // max channel spread of a bar's average colour
const BAND_EDGE_DARK = 22; // a bar at the image edge is this dark...
const BAND_EDGE_LIGHT = 235; // ...or this light
const PHONE_SCREEN_MIN_RATIO = 1.9; // height/width of a full-screen phone screenshot;
const PHONE_SCREEN_MAX_RATIO = 2.4; // camera photos (4:3, 16:9) sit below this range
const STATUS_BAR_OF_WIDTH = 0.095;
const BAND_LUMA_DRIFT = 25; // how far the bar's brightness may drift inward (a fading scrim)

function contentCropBounds(img) {
const w = img.naturalWidth, h = img.naturalHeight;
if (!w || !h) return { x: 0, y: 0, w: 1, h: 1 };
const sw = Math.min(BAND_SAMPLE_WIDTH, w);
const sh = Math.max(1, Math.round(h * (sw / w)));
const canvas = document.createElement('canvas');
canvas.width = sw; canvas.height = sh;
const ctx = canvas.getContext('2d');
ctx.drawImage(img, 0, 0, sw, sh);
const { data } = ctx.getImageData(0, 0, sw, sh);
const px = (x, y) => (y * sw + x) * 4;

// Smooth isn't enough: a clear sky, a plain wall or shadowed paving is just
// as smooth as a bar once downsampled (confirmed live: the blue sky above a
// photo-viewer screenshot, and the dark paving below it, were both trimmed
// away with the black bars, chopping the photo top and bottom). So a sample
// is described by its smoothness AND its average colour, and an edge is only
// trimmed when it starts with a real bar: neutral and near-black or
// near-white. Trimming then continues only while the colour stays close to
// that bar's, so it stops where the photo begins rather than wherever the
// photo happens to be smooth.
const stat = (idxs, step) => {
let total = 0, r = 0, g = 0, b = 0;
for (let k = 0; k < idxs.length; k++) {
const i = idxs[k];
r += data[i]; g += data[i + 1]; b += data[i + 2];
if (k) { const q = idxs[k - 1]; total += Math.abs(data[i] - data[q]) + Math.abs(data[i + 1] - data[q + 1]) + Math.abs(data[i + 2] - data[q + 2]); }
}
const n = idxs.length || 1;
r /= n; g /= n; b /= n;
return {
flat: n < 2 || total / (n - 1) <= BAND_FLATNESS_THRESHOLD,
chroma: Math.max(r, g, b) - Math.min(r, g, b),
luma: 0.299 * r + 0.587 * g + 0.114 * b,
};
};
const rowStat = (y) => stat(Array.from({ length: sw }, (_, x) => px(x, y)));
const colStat = (x) => stat(Array.from({ length: sh }, (_, y) => px(x, y)));
const isBarStart = (st) => st.flat && st.chroma <= BAND_MAX_CHROMA && (st.luma <= BAND_EDGE_DARK || st.luma >= BAND_EDGE_LIGHT);

// Scans inward from an edge, trimming bar samples. A non-bar sample only
// ends the trim if it starts a run of at least BAND_CONTENT_RUN consecutive
// non-bar samples (real content); a shorter run is a blip (a status-bar
// icon) -- skipped over, scan continues past it. `index(i)` maps a 0-based
// scan step to the actual row/column, so the same logic serves all four
// edges.
function findEdge(maxTrim, statAt, index) {
let ref = null;
for (let i = 0; i < Math.min(BAND_CONTENT_RUN, maxTrim) && !ref; i++) {
const st = statAt(index(i));
if (isBarStart(st)) ref = st.luma;
}
if (ref === null) return 0;
const isBar = (j) => {
const st = statAt(j);
return st.flat && st.chroma <= BAND_MAX_CHROMA && Math.abs(st.luma - ref) <= BAND_LUMA_DRIFT;
};
let i = 0;
while (i < maxTrim) {
if (isBar(index(i))) { i++; continue; }
let run = 0;
while (i + run < maxTrim && !isBar(index(i + run))) run++;
if (run >= BAND_CONTENT_RUN) return i;
i += run;
}
return maxTrim;
}

const maxTopBottom = Math.floor(sh * BAND_MAX_TRIM_FRACTION);
const maxLeftRight = Math.floor(sw * BAND_MAX_TRIM_FRACTION);
let top = findEdge(maxTopBottom, rowStat, (i) => i);
// A full-screen phone screenshot whose photo runs right up to the top has
// the status bar (clock, icons) drawn over the photo, with no bar colour to
// detect. When the image has a phone screen's shape and nothing was trimmed
// at the top, cut the status bar's usual height instead (about 9.5% of the
// screen's width on Android, confirmed against a real 1080x2340 one).
if (top === 0 && h / w >= PHONE_SCREEN_MIN_RATIO && h / w <= PHONE_SCREEN_MAX_RATIO) {
top = Math.round(sw * STATUS_BAR_OF_WIDTH);
}
const bottom = sh - 1 - findEdge(maxTopBottom, rowStat, (i) => sh - 1 - i);
const left = findEdge(maxLeftRight, colStat, (i) => i);
const right = sw - 1 - findEdge(maxLeftRight, colStat, (i) => sw - 1 - i);

if (bottom <= top || right <= left) return { x: 0, y: 0, w: 1, h: 1 };
return { x: left / sw, y: top / sh, w: (right - left + 1) / sw, h: (bottom - top + 1) / sh };
}

// Crops an image down to fractional bounds (as returned by
// contentCropBounds), optionally also capping the longer side to maxDim —
// unlike cropThumbnailToBlob, this keeps the source's aspect ratio rather
// than squashing to a fixed thumbnail, since the result is meant to be
// stored as the real photo, not a preview. Crop and resize happen in the
// same canvas draw so a photo needing both isn't put through two separate
// JPEG re-encodes (crop-then-resize as two passes loses more to
// compression than doing both at once).
function cropToContentBlob(img, bounds, quality, maxDim) {
return new Promise((resolve) => {
const sx = bounds.x * img.naturalWidth;
const sy = bounds.y * img.naturalHeight;
const sw = bounds.w * img.naturalWidth;
const sh = bounds.h * img.naturalHeight;
if (sw <= 0 || sh <= 0) { resolve(null); return; }
const scale = maxDim ? Math.min(1, maxDim / Math.max(sw, sh)) : 1;
const dw = Math.max(1, Math.round(sw * scale));
const dh = Math.max(1, Math.round(sh * scale));
const canvas = document.createElement('canvas');
canvas.width = dw; canvas.height = dh;
canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality || 0.9);
});
}

// Below this width:height ratio (narrower than 1:2), a file is treated as
// a composite/scrolling screenshot rather than a single photo -- there's
// comfortable separation between a real photo's content aspect ratio (even
// an extreme full-body portrait rarely goes past ~1:1.8) and a genuine
// multi-section scrolled profile screenshot (typically 1:5 or narrower),
// once letterbox bars are trimmed out of the comparison.
const PHOTO_ASPECT_THRESHOLD = 0.5;

// Loads a file, trims letterbox/pillarbox bars, and classifies it as a
// single photo (direct save, no AI) or a composite screenshot (needs the
// banded AI parse) based on the CONTENT aspect ratio, not the raw file's.
async function classifyProfileUpload(file) {
const img = await loadImage(file);
const bounds = contentCropBounds(img);
const contentW = img.naturalWidth * bounds.w;
const contentH = img.naturalHeight * bounds.h;
const ratio = contentH > 0 ? contentW / contentH : 1;
return { img, bounds, isScreenshot: ratio < PHOTO_ASPECT_THRESHOLD };
}

// Android/Samsung screenshot filenames embed a capture timestamp --
// "Screenshot_20260825_235939_Bumble.jpg" -- down to the second, not just
// the day dateFromFilename() extracts. Used to tell "two screenshots taken
// back to back while scrolling one profile" apart from "two unrelated
// screenshots that happen to look similar", below.
function screenshotTimeFromName(name) {
const m = String(name || '').match(/(20\d{2})(\d{2})(\d{2})[-_](\d{2})(\d{2})(\d{2})/);
if (!m) return null;
const [, y, mo, d, h, mi, s] = m;
const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}`);
return Number.isNaN(ms) ? null : ms;
}

// Deterministic signal for "were these several screenshots captured as
// native-resolution pieces of the SAME longer scroll", with no AI call --
// matching the precedent classifyProfileUpload itself already set (a
// cheap, explainable check the manual/explicit import path can rely on
// without an unreliable classifier layer in between, see extractDating
// Screenshot's own comment on why that layer was removed once already).
// Takes classifyProfileUpload's own already-loaded {img, bounds} per file
// so this doesn't reload anything. All signals must agree:
//  - RAW pixel width matches exactly -- two pieces of the same profile,
//    captured on the same device in the same sitting, share one screen
//    width by construction, so this should never legitimately differ.
//    Deliberately NOT the content-cropped width (naturalWidth * bounds.w):
//    tried that first and it failed on two real, genuinely-matching
//    screenshots (both 1080px raw) because contentCropBounds' letterbox
//    trim -- built to strip incidental padding around a single photo, not
//    to be a precision measurement -- landed at 972px for one and 1037px
//    for the other purely from each image's own content differing near
//    the edges. A ~6% content-width gap on an identical-resolution pair
//    is normal noise for that algorithm, not a signal these are
//    different-resolution captures;
//  - filenames carry timestamps within 15 minutes of each other, when
//    every file has one -- plausibly the same capture sitting, not
//    coincidentally similar-looking screenshots from different days.
// A false negative here just means the pieces import as separate (wrong)
// candidates needing manual cleanup, or the user falls back to the
// explicit "combine" checkbox in Dating admin -- not silent data loss --
// so this can afford to be conservative rather than guess.
function looksLikeSameScreenshotPieces(pieces) {
if (pieces.length < 2) return false;
const widths = pieces.map((p) => p.img.naturalWidth);
if (widths.some((w) => w !== widths[0])) return false;
const times = pieces.map((p) => screenshotTimeFromName(p.file.name)).filter((t) => t !== null);
if (times.length === pieces.length && (Math.max(...times) - Math.min(...times)) > 15 * 60 * 1000) return false;
return true;
}

// The actual "should these raw Files be combined into one profile"
// decision, wrapping classifyProfileUpload + looksLikeSameScreenshot
// Pieces together. PUSH/PULL CONSISTENCY: both extractDatingScreenshot
// (connections.js, push) and Dating admin's own file-picker handler
// (connections.js, pull) call this exact function rather than each
// independently classifying files and invoking the heuristic -- when
// this was first written, the classify-then-check glue was duplicated
// near-verbatim in both places instead, which the user caught and asked
// about directly. If the combinability decision ever needs a new
// signal, add it here once, not in every caller.
async function screenshotsLookCombinable(files) {
if (files.length < 2) return false;
const classified = await Promise.all(files.map(async (f) => ({ file: f, ...(await classifyProfileUpload(f)) })));
return classified.every((c) => c.isScreenshot) && looksLikeSameScreenshotPieces(classified);
}

// Weekly-window pace from a data.claudeSubscriptionUsage reading. The
// window's start is resetsAt minus 7 days, so the expected share used is
// computed live (always current) against the last reported percentUsed.
function claudeWeeklyPace(sub, now = Date.now()) {
const wk = sub && sub.weekly;
if (!wk || wk.percentUsed == null || !wk.resetsAt) return null;
const end = new Date(wk.resetsAt).getTime();
if (isNaN(end)) return null;
const WEEK_MS = 7 * 86400000;
const start = end - WEEK_MS;
const elapsed = Math.min(Math.max(now - start, 0), WEEK_MS);
const expected = (elapsed / WEEK_MS) * 100;
const used = Number(wk.percentUsed);
const exhaustAt = used > 0 && elapsed > 0 ? start + (elapsed * 100) / used : null;
// Past resetsAt the reading describes the previous week: the window has
// rolled over but no newer reading has arrived to say what the new one holds.
return { used, expected, points: used - expected, exhaustAt: exhaustAt && exhaustAt < end ? exhaustAt : null, expired: now >= end };
}

export {
claudeWeeklyPace, todayStr, daysAgoStr, dateStrAdd, unfoldIcsLines, parseIcsProperty, icsDateTime, parseLooseDateTime, last7Dates, uid, daysSince, daysUntil, foldDiacritics, MISSING_KEY_LINK_HTML, SYNC_LINK_HTML, NOTION_LINK_HTML, TELEGRAM_BOT_LINK_HTML, looksLikeUrl, prettyUrl, stripHtmlForExtraction,
safeHref, escapeHtml, decodeHtmlEntities, setPanelCollapsed, isCardCollapsed, setCardCollapsed, cardToggleHtml, affiliateLink, initials, avatarHtml, hydratePhotoBackgrounds, openLightbox, chatTranscriptHtml, highlightFlagValues, buildFlagMatcher, applyFlagMatcher, knownCityMap, knownScalarValues, pickChipHtml, splitCsvLine, scrollAndFlash, bindForm, bindBackdropClose, logoBadgeHtml, bindLogoFallbacks,
findMentions, COUNTRY_NAME_TO_NATIONALITY,
resizeImageToBlob, fileToBase64, loadImage, cropThumbnailToBlob, loadJsPdf,
hashFile, captureDateOf, betterCaptureDate, dateFromFilename,
ensureBrowserReadableImage, setPhotoFallback, looksLikeHeic, sniffsAsHeic, sniffsAsRasterImage, sniffsAsAvif, sniffsAsAudio,
contentCropBounds, cropToContentBlob, classifyProfileUpload, looksLikeSameScreenshotPieces, screenshotsLookCombinable,
};
