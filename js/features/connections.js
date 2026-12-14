import { safeHref } from '../utils.js';
import { data, queueSave, whatSheHas, SIZE_GROUPS, reachOutThreshold, isDormantStage, isTravelPaused, getLocalSettings, setLocalSetting, TAG_FIELDS, CONTACT_STATUS_LABELS, currentAge, displayAge, photoCoverage, photoLinkLabels, averageRating, completeness, slugifyField, FLAG_FIELD_DEFS, DEFAULT_FLAG_RULES, computeFlags, valueColorForField, stripSharedSuffix, suggestedAction, suggestedQuestions, recordImportRun, importStatusLine, upsertIdentity, tinderMatchIds, mergeChatLog, blankConnection, blankPendingImport } from '../state.js';
import { captureTask, revealTask } from './tasks.js';
import { photoDelete, photoUrl } from '../db.js';
import { storePhoto, serverPhotoUrl } from '../files.js';
import {
uid, todayStr, daysSince, escapeHtml, avatarHtml, hydratePhotoBackgrounds, openLightbox, chatTranscriptHtml, buildFlagMatcher, applyFlagMatcher, knownCityMap, knownScalarValues, pickChipHtml, scrollAndFlash, bindForm, foldDiacritics, bindBackdropClose,
resizeImageToBlob, classifyProfileUpload, cropToContentBlob, contentCropBounds, loadImage, MISSING_KEY_LINK_HTML, isCardCollapsed, cardToggleHtml,
} from '../utils.js';
import { MissingKeyError, extractMatchesFromScreenshot, extractProfileFromScreenshot } from '../ai.js';
import { isSensitive, noCoverNote } from './photoalbums.js';
import { nameKey, editDistance } from '../googlecontacts.js';
import { switchTab } from '../tabs.js';
import { chatLinksRowHtml } from './chatlinks.js';

// 'Backlog review' is an active triage bucket (see the "Backlog review
// 180+" button below), not a resolved outcome -- it's excluded from
// isDormantStage() on purpose, so it still gets ordinary reach-out
// treatment (tune it via the per-stage Reach-out timing settings if it
// should nag less than that). 'FriendZone', 'Faded', 'Archived' and 'Got
// Away' ARE resolved outcomes -- grouped together below, and 'Got Away'
// additionally joins HIDDEN_BY_DEFAULT_STAGES further down, same as
// Faded/Archived (someone who slipped away is exactly the kind of
// resolved match that shouldn't keep cluttering the default browse).
const CONN_STAGES = ['Superswiped', 'Matched', 'Chatting in app', 'Moved to WhatsApp', 'Moved to Telegram', 'Planning to call', 'Planning to meet', 'Arranged to meet', 'Met in person', 'Dating', 'Backlog review', 'FriendZone', 'Faded', 'Archived', 'Got Away'];
const STAGE_RANK = { Dating: 10, 'Met in person': 9, 'Arranged to meet': 8, 'Planning to meet': 7, 'Planning to call': 6, 'Moved to Telegram': 5, 'Moved to WhatsApp': 4, 'Chatting in app': 3, Matched: 2, Superswiped: 1, 'Backlog review': 0, FriendZone: 0, Faded: 0, Archived: 0, 'Got Away': 0 };

// Who shows up in the Planner tab's draggable "priority" pool -- either
// explicitly pinned (c.priorityFlag, see the 📌 toggle on the card header)
// or far enough along that spending time with them is already imminent/
// ongoing (Planning to meet or later). Lives here rather than state.js
// because it needs STAGE_RANK, which state.js can't import without a cycle
// (connections.js already imports FROM state.js) -- same cross-module shape
// contacts.js's isPostAppStage already uses against this same table.
function isPriorityConnection(c) {
return !!c.priorityFlag || (STAGE_RANK[c.stage] ?? 0) >= STAGE_RANK['Planning to meet'];
}

// The reverse of Planner's forward links: every plannerEntry that placed
// this connection on a day, so a card shows what's already been planned
// with them instead of that living one-way in the Planner tab only.
function plannerEntriesForConnection(connId) {
return (data.plannerEntries || []).filter((e) => e.kind === 'connection' && e.connectionId === connId).sort((a, b) => a.date.localeCompare(b.date));
}
function shortPlanDate(iso) {
const d = new Date(`${iso}T00:00:00`);
return isNaN(d) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
// Click jumps to Planner and flashes the exact entry -- a DYNAMIC import of
// planner.js, not a static one: planner.js already imports several things
// (isPriorityConnection, renderConnPicker, bindConnPickers, expandConnection)
// FROM this file, so a static back-import here would cycle. Same technique
// nudges.js's goToTarget already uses for jumping to travel.js's revealTrip.
function reversePlansHtml(c) {
const entries = plannerEntriesForConnection(c.id);
if (!entries.length) return '';
return `<div class="conn-plans-row">${entries.map((e) => `<span class="conn-plan-chip conn-plan-${e.status}" data-conn-open-plan="${e.id}" title="${e.status === 'firm' ? 'Firm' : 'Draft'} plan — click to open in Planner">${e.tripId ? '&#9992; ' : ''}${escapeHtml(shortPlanDate(e.date))}</span>`).join('')}</div>`;
}
// Where a connection came from. Rendered into every source dropdown from
// here so the add form, the import picker, and the per-connection editor
// can't drift apart.
const CONN_APPS = ['Bumble', 'Tinder', 'Hinge', 'WhatsApp', 'Telegram', 'Instagram', 'Real life', 'Other'];
// Sources that are an actual app with a recognisable screenshot layout —
// worth naming in the vision prompt. "Real life"/"Other" describe how you
// met, not a UI, so they're deliberately left out of that hint.
const SCREENSHOT_APPS = new Set(['Bumble', 'Tinder', 'Hinge', 'WhatsApp', 'Telegram', 'Instagram']);

// One small icon per place evidence of this connection can come from —
// replaces the plain "TINDER" text label and the separate "In contacts"
// text badge with a single hoverable row (see sourceIconsHtml()). Keyed by
// c.app value where it's a real platform, plus the extra non-app sources
// (a chat field being populated, a linked Google Photos album, a matched
// Google Contact) that CONN_APPS has no slot for at all.
const SOURCE_ICONS = {
Bumble: { icon: '🐝', label: 'Bumble' },
Tinder: { icon: '🔥', label: 'Tinder' },
Hinge: { icon: '💜', label: 'Hinge' },
WhatsApp: { icon: '💬', label: 'WhatsApp', cls: 'src-whatsapp' },
Telegram: { icon: '✈️', label: 'Telegram', cls: 'src-telegram' },
Instagram: { icon: '📸', label: 'Instagram' },
'Real life': { icon: '🤝', label: 'Met in real life' },
Other: { icon: '❔', label: 'Other' },
googlePhotos: { icon: '🖼️', label: 'Google Photos' },
googleContacts: { icon: '📇', label: 'Google Contacts' },
};

// One icon per Stage value (see CONN_STAGES above) -- shown next to the
// source icons so the card's whole "where things stand" reads at a glance
// without needing to open the Stage dropdown.
const STAGE_ICONS = {
Superswiped: '🌟', Matched: '🔗', 'Chatting in app': '💭',
'Moved to WhatsApp': '💬', 'Moved to Telegram': '✈️',
'Planning to call': '📞', 'Planning to meet': '🗓️', 'Arranged to meet': '📌',
'Met in person': '🤝', Dating: '❤️', 'Backlog review': '📥', FriendZone: '🧑‍🤝‍🧑', Faded: '🌫️', Archived: '📦', 'Got Away': '🎣',
};

// One icon per milestone value (see MILESTONE_SUGGESTIONS below) -- a
// milestone typed as free text that isn't in this table still saves fine,
// it just doesn't get its own icon (falls back to a generic marker).
const MILESTONE_ICONS = {
'Exchanged details': '📱', Met: '🤝', Kissed: '💋',
'Slept together': '🍆', Holidayed: '🌴', Engaged: '💍', Married: '💒',
};
const MILESTONE_ICON_FALLBACK = '✳️';

function iconSpan(icon, label, extraCls) {
return `<span class="src-icon${extraCls ? ` ${extraCls}` : ''}" title="${escapeHtml(label)}">${icon}</span>`;
}

// Every place there's real evidence this connection exists somewhere --
// not just c.app (the original match platform), since a conversation
// routinely continues on a second app after matching (see the Stage
// values "Moved to WhatsApp"/"Moved to Telegram"), and Google Photos/
// Contacts are never "the app" but are still worth a glance-able icon.
function sourceIconsHtml(c) {
const parts = [];
const appInfo = SOURCE_ICONS[c.app];
if (appInfo) parts.push(iconSpan(appInfo.icon, appInfo.label, appInfo.cls));
// Platforms with a real chat thread (any identity row with text) -- not
// just the legacy chatLog/chatLogWhatsApp/chatLogTelegram scalars, which
// stop being written to once a thread is migrated onto its own identity
// row (see state.js's one-shot migration) and would otherwise go stale.
const chatPlatforms = new Set((c.identities || []).filter((r) => String(r.chatLog || '').trim()).map((r) => r.platform));
if (chatPlatforms.has('Tinder') && c.app !== 'Tinder') parts.push(iconSpan(SOURCE_ICONS.Tinder.icon, 'Tinder chat'));
if (chatPlatforms.has('WhatsApp') && c.app !== 'WhatsApp') parts.push(iconSpan(SOURCE_ICONS.WhatsApp.icon, 'WhatsApp chat', SOURCE_ICONS.WhatsApp.cls));
if (chatPlatforms.has('Telegram') && c.app !== 'Telegram') parts.push(iconSpan(SOURCE_ICONS.Telegram.icon, 'Telegram chat', SOURCE_ICONS.Telegram.cls));
if ((c.photoAlbums || []).length) {
const n = c.photoAlbums.length;
parts.push(iconSpan(SOURCE_ICONS.googlePhotos.icon, `Google Photos (${n} album${n === 1 ? '' : 's'})`));
}
if (c.contactStatus === 'linked') parts.push(iconSpan(SOURCE_ICONS.googleContacts.icon, 'In Google Contacts'));
return parts.join('');
}

function stageIconHtml(c) {
const icon = STAGE_ICONS[c.stage];
return icon ? iconSpan(icon, `Stage: ${c.stage}`) : '';
}

function milestoneIconsHtml(c) {
return (c.milestones || []).map((m) => iconSpan(MILESTONE_ICONS[m] || MILESTONE_ICON_FALLBACK, m)).join('');
}

// Keeps an unrecognised existing value (older data, or a source since removed
// from the list) as a selectable option instead of silently switching the
// connection to whatever happens to be first.
//
// blankLabel adds a value="" option at the top, selected whenever nothing
// else is -- used only for import-app-input (see fillAppSelect below), so
// leaving it untouched reads as "not deliberately set" (screenshotAppHint
// then falls back to reading the app off the filename) rather than
// silently defaulting to Bumble just because it's first in CONN_APPS.
// conn-app-input has no blankLabel: the manual add-connection form has no
// filename to fall back to, so defaulting to the first app is the best
// available guess there, same as before.
function appOptions(selected, blankLabel) {
const list = !selected || CONN_APPS.includes(selected) ? CONN_APPS : [selected, ...CONN_APPS];
const blank = blankLabel ? `<option value=""${!selected ? ' selected' : ''}>${blankLabel}</option>` : '';
return blank + list.map((a) => `<option value="${escapeHtml(a)}"${a === selected ? ' selected' : ''}>${escapeHtml(a)}</option>`).join('');
}

function fillAppSelect(id, blankLabel) {
const el = document.getElementById(id);
if (el) el.innerHTML = appOptions(el.value, blankLabel);
}

// Dial codes for entering a phone in a form the Contacts match can use.
// Only ISO code and dial code are stored — the flag is derived, since a flag
// emoji is just the two letters as regional indicator symbols, so there's no
// table of images to keep in step with anything.
const DIAL_CODES = [
['GB', '+44', 'United Kingdom'], ['IE', '+353', 'Ireland'], ['US', '+1', 'United States'],
['CA', '+1', 'Canada'], ['FR', '+33', 'France'], ['DE', '+49', 'Germany'],
['ES', '+34', 'Spain'], ['PT', '+351', 'Portugal'], ['IT', '+39', 'Italy'],
['CH', '+41', 'Switzerland'], ['AT', '+43', 'Austria'], ['NL', '+31', 'Netherlands'],
['BE', '+32', 'Belgium'], ['LU', '+352', 'Luxembourg'], ['DK', '+45', 'Denmark'],
['SE', '+46', 'Sweden'], ['NO', '+47', 'Norway'], ['FI', '+358', 'Finland'],
['IS', '+354', 'Iceland'], ['PL', '+48', 'Poland'], ['CZ', '+420', 'Czechia'],
['SK', '+421', 'Slovakia'], ['HU', '+36', 'Hungary'], ['RO', '+40', 'Romania'],
['BG', '+359', 'Bulgaria'], ['GR', '+30', 'Greece'], ['HR', '+385', 'Croatia'],
['SI', '+386', 'Slovenia'], ['RS', '+381', 'Serbia'], ['UA', '+380', 'Ukraine'],
['LT', '+370', 'Lithuania'], ['LV', '+371', 'Latvia'], ['EE', '+372', 'Estonia'],
['TR', '+90', 'Türkiye'], ['RU', '+7', 'Russia'], ['IL', '+972', 'Israel'],
['AE', '+971', 'United Arab Emirates'], ['ZA', '+27', 'South Africa'],
['AU', '+61', 'Australia'], ['NZ', '+64', 'New Zealand'], ['SG', '+65', 'Singapore'],
['HK', '+852', 'Hong Kong'], ['JP', '+81', 'Japan'], ['KR', '+82', 'South Korea'],
['CN', '+86', 'China'], ['IN', '+91', 'India'], ['TH', '+66', 'Thailand'],
['BR', '+55', 'Brazil'], ['AR', '+54', 'Argentina'], ['MX', '+52', 'Mexico'],
];

// Regional indicator symbols: 'GB' -> 🇬🇧 on iOS and Android.
//
// Windows ships no flag glyphs, so Chrome and Edge there fall back to
// rendering the two regional indicators as plain letters — "GB". That's why
// the ISO code is NOT written out separately: on a phone you get "🇬🇧 +44",
// on the desktop you get "GB +44", and never the "GB GB +44" that printing
// both produced.
function flagEmoji(iso) {
return iso.toUpperCase().replace(/./g, (ch) => String.fromCodePoint(0x1F1E6 + ch.charCodeAt(0) - 65));
}

// Splits a written international number into its country code and the rest.
// Longest dial code wins, so +353 isn't mistaken for +35 and +44 not for +4.
// Several countries share a code (+1 is US and Canada), so the label names
// all of them rather than picking one and being wrong half the time.
function splitDialCode(phone) {
const raw = String(phone || '').trim();
if (!raw.startsWith('+')) return null;
const digits = raw.replace(/[^\d+]/g, '');
const hit = [...DIAL_CODES]
.sort((a, b) => b[1].length - a[1].length)
.find(([, dial]) => digits.startsWith(dial));
if (!hit) return null;
const [, dial] = hit;
const sharing = DIAL_CODES.filter(([, d]) => d === dial);
return {
iso: hit[0],
dial,
name: sharing.map(([, , n]) => n).join(' / '),
rest: raw.slice(raw.indexOf(dial) + dial.length).trim(),
};
}

// The country code as a distinct tag so it reads at a glance — telling a
// +44 candidate from a +41 one is often the whole decision. Falls back to
// the plain number when there's no recognisable code (national format).
function phoneWithFlagHtml(phone) {
const parsed = splitDialCode(phone);
if (!parsed) return escapeHtml(phone || '');
return `<span class="dial-tag" title="${escapeHtml(parsed.name)}">${flagEmoji(parsed.iso)} ${escapeHtml(parsed.dial)}</span> ${escapeHtml(parsed.rest)}`;
}

function dialCodeOptions(selectedDial) {
return '<option value="">Country code…</option>' + DIAL_CODES
.map(([iso, dial, name]) => `<option value="${dial}" ${dial === selectedDial ? 'selected' : ''}>${flagEmoji(iso)} ${dial} — ${escapeHtml(name)}</option>`)
.join('');
}

let connectionSearchTerm = '';
let searchDebounceTimer = null;
let connectionSortPrimary = 'default';
let connectionSortSecondary = 'none';
// Set by the "None" chips in Connections Overview: {field, label}. Kept
// separate from the text search because "has nothing in this field" isn't
// something a substring match can express.
let emptyFieldFilter = null;
const expandedConnections = new Set();

// Works for the array tag fields and the plain text ones (location,
// education), so one "None" chip implementation covers every dimension.
// Derived dimensions have no backing property, so they're named explicitly —
// without this they'd test an undefined field, read as empty for everyone,
// and the None chip would "filter" to the entire list.
function isFieldEmpty(c, field) {
if (field === 'photoLinks') return photoLinkLabels(c).length === 0;
if (field === 'age') return currentAge(c) === null;
const value = c[field];
if (Array.isArray(value)) return value.length === 0;
return !String(value || '').trim();
}

// An explicit set of ids, used by Overview's drill-down mode — several
// combined facets can't be written as a single search term.
let idFilter = null; // { ids: Set, label }

function filterByIds(ids, label) {
emptyFieldFilter = null;
connectionSearchTerm = '';
const search = document.getElementById('conn-search');
if (search) search.value = '';
idFilter = { ids: new Set(ids), label };
renderConnections();
}

function clearFilters() {
idFilter = null;
emptyFieldFilter = null;
connectionSearchTerm = '';
const search = document.getElementById('conn-search');
if (search) search.value = '';
renderConnections();
}

// Drives the search box from elsewhere (an Overview chip, the contacts
// panel) so those places don't each have to know how filtering works.
function filterBySearch(term) {
emptyFieldFilter = null;
idFilter = null;
connectionSearchTerm = term;
const search = document.getElementById('conn-search');
if (search) search.value = term;
renderConnections();
const panel = document.getElementById('connections-panel');
if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Called by the Overview "None (n)" chips.
function filterByEmptyField(field, label) {
emptyFieldFilter = { field, label };
connectionSearchTerm = '';
const search = document.getElementById('conn-search');
if (search) search.value = '';
renderConnections();
const panel = document.getElementById('connections-panel');
if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Whether this device shows the `sensitive` tag fields (see TAG_FIELDS).
// Device-local, not part of the synced document — the notes themselves sync
// like everything else, this only controls whether they're on screen here.
let showSensitiveFields = false;
async function initSensitiveFields() {
const settings = await getLocalSettings();
showSensitiveFields = !!settings.showSensitiveFields;
}
function setShowSensitiveFields(v) { showSensitiveFields = !!v; }
// Read-only accessor for the gate, so other features (the Shopping tab's
// inventory panel) can respect it without importing the mutable flag or
// keeping a second copy that drifts.
function sensitiveFieldsShown() { return showSensitiveFields; }
function visibleTagFields() {
return TAG_FIELDS.filter((f) => showSensitiveFields || !f.sensitive);
}

// Bucket labels the Tinder importer's console snippet writes into
// c.distance — kept in sync with DISTANCE_BUCKETS in that snippet (in
// index.html) by hand, since a console snippet can't import from here. Both
// units are baked into each label (source profiles can be miles or km) —
// ≤10mi/16km etc, mile boundary rounded to the nearest km. Sorting is
// descending (higher getValue first, see the `b - a` below), so the
// closest bucket needs the HIGHEST rank, not the lowest.
const DISTANCE_BUCKET_ORDER = ['≤2mi/3km', '≤5mi/8km', '≤10mi/16km', '≤20mi/32km', '≤30mi/48km', '≤50mi/80km', '≤100mi/161km', '≤1000mi/1609km', '≤2000mi/3219km'];
function distanceRank(distance) {
const i = DISTANCE_BUCKET_ORDER.indexOf(distance);
return i === -1 ? 0 : DISTANCE_BUCKET_ORDER.length - i;
}

// Fixed sort options that always exist, regardless of what rating
// categories Settings currently has configured.
const FIXED_SORT_FIELDS = {
// Standby/Travelling sinks the same way a dormant stage does — a 144-day
// gap that's deliberate (out of rotation) shouldn't outrank someone
// genuinely overdue just because the raw day count is bigger.
default: { label: 'Reach-out priority', getValue: (c) => (isDormantStage(c.stage) || isTravelPaused(c) ? -999 : daysSince(c.lastContact) - reachOutThreshold(c.priority, c.stage) + reachOutQualityBonus(c)) },
priority: { label: 'Overall rating', getValue: (c) => c.priority || 0 },
average: { label: 'Average detailed rating', getValue: (c) => (averageRating(c) || {}).value || 0 },
completeness: { label: 'Record completeness', getValue: (c) => completeness(c) },
added: { label: 'Date added', getValue: (c) => (c.createdAt ? Date.parse(c.createdAt) : -1) || -1 },
contact: { label: 'Time since contact', getValue: (c) => daysSince(c.lastContact) },
stage: { label: 'Stage (Met in person → Matched)', getValue: (c) => STAGE_RANK[c.stage] ?? 0 },
distance: { label: 'Distance (closest first)', getValue: (c) => distanceRank(c.distance) },
};

// One sort option per configured rating category (looks, IQ, whatever
// Settings currently lists) — rebuilt on every call rather than cached, so
// adding or removing a category in Settings is reflected the next time the
// list renders without a separate refresh step to remember.
function sortFields() {
const fields = { ...FIXED_SORT_FIELDS };
(data.ratingCategories || []).forEach(({ field, label }) => {
fields[`rating:${field}`] = { label, getValue: (c) => (c.ratings && c.ratings[field]) || 0 };
});
return fields;
}

// Says where the displayed age came from, so "~31" isn't mysterious: either
// it's exact from a date of birth, or it's the number you entered carried
// forward from the date you entered it.
function ageNoteHtml(c) {
const age = currentAge(c);
if (!age) return '';
if (age.exact) return ` <span class="age-note">= ${age.value} from DOB</span>`;
if (age.drifted) return ` <span class="age-note">≈ ${age.value} now, from ${escapeHtml(c.ageAsOf)}</span>`;
return '';
}

// Groups on the CURRENT age, so someone recorded at 29 two years ago falls
// in the 30s where they belong.
function ageDecade(conn) {
const age = currentAge(conn);
if (!age) return null;
return `${Math.floor(age.value / 10) * 10}s`;
}

function ratingStars(label, cat, connId, value) {
const stars = [1, 2, 3, 4, 5].map((n) => `<svg class="star rate-star ${n <= value ? 'filled' : ''}" data-rate-conn="${connId}" data-rate-cat="${cat}" data-rate-star="${n}" viewBox="0 0 20 20" fill="currentColor"><path d="M10 1l2.6 5.9 6.4.6-4.8 4.3 1.4 6.2L10 14.9 4.4 18l1.4-6.2L1 7.5l6.4-.6z"/></svg>`).join('');
return `<div class="rating-row"><span class="rating-label">${escapeHtml(label)}</span><div class="stars">${stars}</div></div>`;
}

function averageRatingHtml(c) {
const avg = averageRating(c);
if (!avg) return '';
return ` <span class="rating-average">avg ${avg.value.toFixed(1)} (${avg.count} rated)</span>`;
}

// Unlike every other tag field, milestones has no real data to seed
// suggestions from the first time it's used -- offer this starter
// vocabulary until actual saved values take over.
const MILESTONE_SUGGESTIONS = ['Exchanged details', 'Met', 'Kissed', 'Slept together', 'Holidayed', 'Engaged', 'Married'];

// Every distinct value already used for `field`, keyed lowercase so the
// first spelling entered becomes the canonical one.
function existingTagValues(field) {
const byKey = new Map();
data.connections.forEach((c) => {
(c[field] || []).forEach((v) => {
const key = String(v).trim().toLowerCase();
if (key && !byKey.has(key)) byKey.set(key, String(v).trim());
});
});
if (field === 'milestones') {
MILESTONE_SUGGESTIONS.forEach((v) => {
const key = v.toLowerCase();
if (!byKey.has(key)) byKey.set(key, v);
});
}
return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

// One <datalist> per field, shared by every card's add-input. Native
// autocomplete, so it works on mobile keyboards too, and seeing "sporty"
// offered is what stops "Sporty" and "sporty " becoming separate tags.
function tagDatalistsHtml() {
return TAG_FIELDS.map(({ field }) => {
const values = existingTagValues(field);
if (values.length === 0) return '';
return `<datalist id="taglist-${field}">${values.map((v) => `<option value="${escapeHtml(v)}"></option>`).join('')}</datalist>`;
}).join('');
}

function tagChips(items, connId, field) {
return (items || []).map((t, i) => {
const color = valueColorForField(data.flagRules, field, t);
return `<span class="tag-chip${color ? ' tag-chip-' + color : ''}">${escapeHtml(t)}<span class="tag-x" data-tag-remove="${connId}" data-tag-field="${field}" data-tag-idx="${i}">&times;</span></span>`;
}).join('')
+ `<input type="text" autocomplete="off" class="tag-add-input" placeholder="+ add" list="taglist-${field}" data-tag-add="${connId}" data-tag-field="${field}">`
+ `<button type="button" class="todo-add-btn" data-tag-add-btn="${connId}" data-tag-add-btn-field="${field}" style="padding:3px 8px;">+</button>`;
}

// Albums linked from Google Photos, as thumbnails. Covers are rendered
// straight from their Google URL — the bytes can't be copied cross-origin,
// but displaying them is fine. A plain "Name_" album is captioned with the
// person's name; anything else shows just its qualifier, since the name is
// already the card you're looking at.
function coverPinHtml(connId, photoId, currentCoverId) {
const isCover = photoId === currentCoverId;
return `<button type="button" class="cover-pin${isCover ? ' is-cover' : ''}" data-set-cover="${connId}" data-set-cover-id="${escapeHtml(photoId)}" title="${isCover ? 'Cover photo' : 'Set as cover photo'}">${isCover ? '★' : '☆'}</button>`;
}

function albumListHtml(c) {
const albums = c.photoAlbums || [];
if (!albums.length) return '<div class="album-empty">None linked — name an album "' + escapeHtml(c.name) + '_" in Google Photos, then <span class="inline-goto-link" data-goto-tab="dating" data-goto-target="#import-connections-item">import it</span>.</div>';
return `<div class="album-strip">${albums.map((a, i) => `<div class="album-card sm${isSensitive(a) ? ' album-sensitive' : ''}">
<a class="album-thumb" href="${escapeHtml(safeHref(a.url))}" target="_blank" rel="noopener" title="${escapeHtml(a.title || a.url)}">
${a.coverPhotoId ? `<span class="thumb-img" data-photo-bg="${escapeHtml(a.coverPhotoId)}"></span>`
: a.cover ? `<img src="${escapeHtml(a.cover)}" alt="" draggable="false" loading="lazy" referrerpolicy="no-referrer" onerror="this.outerHTML='<span class=&quot;album-nocover&quot;>cover link expired &mdash; re-run the snippet</span>'">`
: `<span class="album-nocover">${escapeHtml(noCoverNote(a.count))}</span>`}
</a>
${a.coverPhotoId ? coverPinHtml(c.id, a.coverPhotoId, c.photoId) : ''}
<div class="album-caption">${escapeHtml([a.location, a.date, a.other].filter(Boolean).join(' · ') || c.name)}</div>
<span class="tag-x" data-album-remove="${c.id}" data-album-idx="${i}" title="Unlink">&times;</span>
</div>`).join('')}</div>`;
}

// A gallery thumbnail's own click already opens the lightbox (data-view-
// photo) -- "make this the cover" needed its own separate control rather
// than overloading that click, hence the small pin button rather than a
// click-the-photo-itself gesture. Same pin reused on album covers (only
// when a real stored coverPhotoId exists, see task #44 -- a live Google
// session URL isn't a storable photo id) so either source can become the
// connection's main photo.
function galleryHtml(c) {
// The replace control is always in the markup, not conditionally
// rendered -- whether a thumbnail IS low-res is only known once its
// actual pixel dimensions load (flagLowResThumbnails, async, after this
// HTML is already in the DOM), so visibility is purely CSS-gated on the
// .low-res class that async check adds.
const thumbs = (c.photoIds || []).map((id, i) => `<div class="gallery-thumb" data-gallery-thumb="${escapeHtml(id)}">
<span class="thumb-img" data-photo-bg="${escapeHtml(id)}" data-view-photo="${escapeHtml(id)}"></span>
${coverPinHtml(c.id, id, c.photoId)}
<label class="gallery-thumb-replace" for="replace-photo-${c.id}-${i}" title="Low resolution — click to replace with a full-size photo">&#8635;</label>
<input type="file" id="replace-photo-${c.id}-${i}" accept="image/*" style="display:none;" data-replace-photo="${c.id}" data-replace-idx="${i}">
<span class="tag-x" data-photo-remove="${c.id}" data-photo-idx="${i}">&times;</span>
</div>`).join('');
// Short profile video clips captured from Tinder -- a slide that was a
// <video>, not just a still. Stored as attachment ids like photos; the
// blob is set as the <video> src by hydrateConnectionVideos (below), in
// the same pass flagLowResThumbnails runs.
const videoThumbs = (c.videoIds || []).map((id, i) => `<div class="gallery-thumb gallery-thumb-video">
<video data-conn-video="${escapeHtml(id)}" controls muted playsinline preload="metadata"></video>
<span class="tag-x" data-video-remove="${c.id}" data-video-idx="${i}">&times;</span>
</div>`).join('');
return `<div class="photo-gallery">${thumbs}${videoThumbs}<label class="gallery-add" for="photo-add-${c.id}">+</label><input type="file" id="photo-add-${c.id}" accept="image/*" multiple style="display:none;" data-photo-add="${c.id}"></div>`;
}

// Sets each connection-card video thumb's src from its stored blob
// (local cache first, then the server), same resolve order
// hydratePhotoBackgrounds uses for photos.
async function hydrateConnectionVideos(root) {
const vids = [...root.querySelectorAll('video[data-conn-video]')].filter((el) => !el.dataset.connVideoDone && !el.closest('details.match-details:not([open])'));
await Promise.all(vids.map(async (el) => {
const id = el.dataset.connVideo;
let url = null;
try { url = await photoUrl(id); } catch (e) { /* fall through to server */ }
if (!url) { try { url = await serverPhotoUrl(id); } catch (e) { /* leave unresolved */ } }
if (url) { el.src = url; el.dataset.connVideoDone = '1'; }
}));
}

// cropThumbnailToBlob hard-codes every AI-cropped photo to exactly
// 160x160 -- specific enough that no genuine photo is likely to land on
// it by chance, so it doubles as a reliable "this is a placeholder, not
// a real upload" signature with no extra field needed on the connection
// itself. Only known once the actual bytes decode, hence async and run
// after the card's already in the DOM (same timing as
// hydratePhotoBackgrounds, which this runs alongside).
async function flagLowResThumbnails(root) {
hydrateConnectionVideos(root);
// Collapsed cards skip this: the expand handler re-renders and re-runs it for the opened card.
const thumbs = [...root.querySelectorAll('[data-gallery-thumb]')].filter((el) => !el.dataset.lowresChecked && !el.closest('details.match-details:not([open])'));
await Promise.all(thumbs.map(async (el) => {
try {
el.dataset.lowresChecked = '1';
const url = await photoUrl(el.dataset.galleryThumb);
if (!url) return;
const img = await loadImage(url);
if (img.naturalWidth === 160 && img.naturalHeight === 160) el.classList.add('low-res');
} catch (e) { /* leave unflagged rather than guess */ }
}));
}

// Swaps one specific gallery photo for a better one, in place -- same
// array index, same cover-photo role if it had one -- rather than making
// the low-res flag a dead end that still needs a manual delete-then-
// re-add. Letterbox-strips the replacement too (utils.js), since it's
// just as likely to be a full-screen photo-view screenshot as the
// original was.
async function replacePhotoInPlace(connId, idx, file) {
const conn = data.connections.find((c) => c.id === connId);
if (!conn || !file || !Number.isInteger(idx)) return;
const img = await loadImage(file);
const bounds = contentCropBounds(img);
const blob = await cropToContentBlob(img, bounds, 0.85, 900);
if (!blob) return;
const newId = await storePhoto(blob);
const oldId = conn.photoIds[idx];
conn.photoIds[idx] = newId;
if (conn.photoId === oldId) conn.photoId = newId;
if (oldId) { try { await photoDelete(oldId); } catch (e) { /* orphaned blob, not worth failing the replace over */ } }
renderConnections();
queueSave();
}

function todoListHtml(c) {
const items = (c.todos || []).map((t) => `<div class="todo-item ${t.done ? 'done' : ''}"><input type="checkbox" ${t.done ? 'checked' : ''} data-todo-toggle="${c.id}" data-todo-id="${t.id}"><span>${escapeHtml(t.text)}</span><span class="tag-x" data-todo-remove="${c.id}" data-todo-id="${t.id}">&times;</span></div>`).join('');
return `<div class="todo-list">${items}</div>
<div class="todo-add-row">
<input type="text" autocomplete="off" placeholder="e.g. Theatre trip" data-todo-input="${c.id}">
<button class="todo-add-btn" type="button" data-todo-add="${c.id}">Add</button>
</div>`;
}

// One row per platform this connection has actually been found on --
// replaces the old single "Profile name" scalar, which had no way to
// hold "Tinder called her Kat23, Bumble called her Katya" at once.
// Modeled on todoListHtml() just above, not tagChips() -- a flat string
// chip has no room for a second/third column.
function identityListHtml(c) {
const rows = (c.identities || []).map((r) => `
<div class="identity-row">
<select data-identity-field="platform" data-identity-id="${r.id}" data-conn="${c.id}">${appOptions(r.platform)}</select>
<input type="text" autocomplete="off" placeholder="Display name / handle" data-identity-field="handle" data-identity-id="${r.id}" data-conn="${c.id}" value="${escapeHtml(r.handle || '')}">
<input type="text" autocomplete="off" placeholder="Match ID / key" data-identity-field="matchId" data-identity-id="${r.id}" data-conn="${c.id}" value="${escapeHtml(r.matchId || '')}">
${r.platform === 'WhatsApp' && c.phone ? `<span class="settings-note">(phone: ${escapeHtml(c.phone)})</span>` : ''}
<span class="tag-x" data-identity-remove="${c.id}" data-identity-id="${r.id}">&times;</span>
</div>`).join('');
return `<div class="identity-list">${rows}</div>
<button class="todo-add-btn" type="button" data-identity-add="${c.id}">+ Add platform identity</button>`;
}

// ---- Sizes and what she owns ----------------------------------------------
//
// Both modelled on identityListHtml above (a row of fields, not a flat
// chip) for the same reason: there's more than one column of meaning per
// entry. Both sit behind showSensitiveFields -- see SENSITIVE_BLOCKS in
// state.js for why.

// Every retailer already recorded against anyone, most-used first --
// same idea as knownScalarValues(), but reading across a list-of-objects
// field rather than a scalar one. This matters more than convenience:
// a want is matched to a size by retailer NAME, so "Agent Provocateur"
// typed once and "Agent provocateur" typed later would silently stop
// matching. Picking a pill can't misspell it.
function knownRetailers() {
const counts = new Map();
data.connections.forEach((c) => (c.sizes || []).forEach((s) => {
const v = String(s.retailer || '').trim();
if (!v) return;
const key = v.toLowerCase();
const e = counts.get(key) || { value: v, count: 0 };
e.count += 1;
counts.set(key, e);
}));
return [...counts.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).map((e) => e.value);
}

// Category offers the GROUPS, not individual garment names -- see
// SIZE_GROUPS in state.js. Recording "Knickers" once covers thong,
// brief, tanga and ouvert, which all share a size scale, and covers the
// next design they invent without another row.
function sizeListHtml(c) {
const retailers = knownRetailers();
const groups = SIZE_GROUPS.map((g) => g.group);
const rows = (c.sizes || []).map((s) => `
<div class="size-row">
<div class="size-row-picks">
<span class="field-label">Retailer</span>
<span class="tag-editor" data-size-pick="${s.id}">${pickChipHtml('retailer', s.retailer, retailers)}</span>
</div>
<div class="size-row-picks">
<span class="field-label" title="A group, not a single garment — one Knickers size covers thong, brief, tanga and ouvert, which all share a scale.">Fits</span>
<span class="tag-editor" data-size-pick="${s.id}">${pickChipHtml('category', s.category, groups)}</span>
</div>
<div class="size-row-values">
<label>Usual<input type="text" autocomplete="off" data-size-field="usual" data-size-id="${s.id}" data-conn="${c.id}" value="${escapeHtml(s.usual)}" style="max-width:80px;"></label>
<label title="What you'd order if the usual size were gone">Backup<input type="text" autocomplete="off" data-size-field="backup" data-size-id="${s.id}" data-conn="${c.id}" value="${escapeHtml(s.backup)}" style="max-width:80px;"></label>
<label title="A second fallback, checked after Backup">Backup 2<input type="text" autocomplete="off" data-size-field="backup2" data-size-id="${s.id}" data-conn="${c.id}" value="${escapeHtml(s.backup2)}" style="max-width:80px;"></label>
<span class="tag-x" data-size-remove="${c.id}" data-size-id="${s.id}">&times;</span>
</div>
</div>`).join('');
return `<div class="identity-list">${rows}</div>
<button class="todo-add-btn" type="button" data-size-add="${c.id}">+ Add a size</button>`;
}

// What's on order or being watched for her. The mirror of "Has": between
// them her card answers both halves of the question, instead of the
// wants living only on the Shopping tab where you'd have to know to go
// looking. Each one leads back to the real shopping item (the
// record-reference rule) rather than being editable here -- there's one
// place a want is edited, and it isn't two places.
function wantsListHtml(c) {
const wants = data.tasks.filter((t) => t.forConnectionId === c.id && t.bucket !== 'done');
if (!wants.length) return '<span class="settings-note" style="margin:0;">Nothing on the list for her.</span>';
return wants.map((t) => {
const suspended = t.wantState === 'suspended';
// The check's own summary, not a re-derivation: whatever the stock
// check last found, said in one line.
const results = t.stockCheck?.results || [];
const inStock = results.filter((r) => r.available.length);
const cheapest = inStock.reduce((min, r) => (min == null || (r.net != null && r.net < min) ? r.net : min), null);
const summary = !t.stockCheck
? 'not checked yet'
: inStock.length
? `${inStock.length} in her size${cheapest != null ? ` from £${Number.isInteger(cheapest) ? cheapest : cheapest.toFixed(2)}` : ''}`
: 'nothing in her size right now';
return `<div class="identity-row">
<span class="dd-status-toggle" data-want-open="${escapeHtml(t.id)}" title="Open this shopping item">${escapeHtml(t.title || '(untitled)')}</span>
<span class="tag-chip${suspended ? ' tag-chip-amber' : ''}">${suspended ? 'Suspended' : 'Active'}</span>
<span class="settings-note" style="margin:0;">${escapeHtml(summary)}</span>
</div>`;
}).join('');
}

function ownedListHtml(c) {
const rows = whatSheHas(c.id).map((o) => {
// An item that arrived through a shopping item leads back to it, per
// the record-reference rule -- "where did this come from" is the first
// thing you'd ask of a row you don't remember adding.
const from = o.fromTaskId && data.tasks.find((t) => t.id === o.fromTaskId);
return `
<div class="identity-row">
<input type="text" autocomplete="off" placeholder="Brand" data-owned-field="brand" data-owned-id="${o.id}" data-conn="${c.id}" value="${escapeHtml(o.brand)}" style="max-width:120px;">
<input type="text" autocomplete="off" placeholder="Style" data-owned-field="style" data-owned-id="${o.id}" data-conn="${c.id}" value="${escapeHtml(o.style)}" style="max-width:110px;">
<input type="text" autocomplete="off" placeholder="Piece" data-owned-field="piece" data-owned-id="${o.id}" data-conn="${c.id}" value="${escapeHtml(o.piece)}" style="max-width:100px;">
<input type="text" autocomplete="off" placeholder="Size" data-owned-field="size" data-owned-id="${o.id}" data-conn="${c.id}" value="${escapeHtml(o.size)}" style="max-width:70px;">
<input type="text" autocomplete="off" placeholder="Colour" data-owned-field="colour" data-owned-id="${o.id}" data-conn="${c.id}" value="${escapeHtml(o.colour)}" style="max-width:90px;">
${from ? `<span class="dd-to-account-link" data-owned-open-task="${escapeHtml(from.id)}" title="Bought through this shopping item">&larr; ${escapeHtml((from.title || 'shopping item').slice(0, 24))}</span>` : ''}
<button type="button" class="todo-add-btn" data-owned-unassign="${o.id}" title="She no longer has this — it goes back to your inventory, unassigned. Nothing is deleted.">Take back</button>
<span class="tag-x" data-owned-remove="${o.id}" title="Delete this item entirely">&times;</span>
</div>`;
}).join('');
return `<div class="identity-list">${rows}</div>
<button class="todo-add-btn" type="button" data-owned-add="${c.id}">+ Add something she has</button>`;
}

function renderOverviewRef() {
// lazily imported to avoid a circular import at module-eval time
import('./overview.js').then((m) => m.renderOverview());
}

// contacts.js imports from here, so this holds the picker renderer once
// contacts.js has loaded rather than importing it back and creating a cycle.
// Before then it renders nothing, which is correct — there are no pending
// matches until a sync has run anyway.
let contactPicker = { html: () => '', bind: () => {} };
function setContactPicker(html, bind) { contactPicker = { html, bind }; }
function contactPickerHtml(connId) { return contactPicker.html(connId); }

// Rebuilt from data.ratingCategories on every render rather than written
// once as static HTML, so adding or removing a category in Settings shows
// up here without a separate refresh step to remember. Selection is driven
// by the module-level connectionSortPrimary/Secondary vars, not the <select>
// DOM state, so replacing the options list can't lose what was chosen.
function renderSortOptions() {
const primary = document.getElementById('conn-sort-primary');
const secondary = document.getElementById('conn-sort-secondary');
if (!primary || !secondary) return;
const fields = sortFields();
const order = ['default', 'priority', 'average', 'completeness', 'added',
...(data.ratingCategories || []).map(({ field }) => `rating:${field}`), 'contact', 'stage', 'distance'];
primary.innerHTML = order.map((key) => `<option value="${key}"${key === connectionSortPrimary ? ' selected' : ''}>Sort: ${escapeHtml(fields[key].label)}</option>`).join('');
secondary.innerHTML = `<option value="none"${connectionSortSecondary === 'none' ? ' selected' : ''}>Then by: &mdash;</option>`
+ order.map((key) => `<option value="${key}"${key === connectionSortSecondary ? ' selected' : ''}>Then by: ${escapeHtml(fields[key].label)}</option>`).join('');
}

function needsAttentionIds() {
return data.connections.filter((c) => !c.isFamily && suggestedQuestions(c).length > 0).map((c) => c.id);
}

// A matches-list-only import (the "Bumble list" screenshot flow, though
// Tinder/Hinge's equivalent produces the same shape) captures a name and
// maybe an age -- nothing else. Approximated here by photo count rather
// than checking for the AI-crop's exact 160x160 signature (see
// flagLowResThumbnails): confirming that would mean decoding every
// connection's photo on every filter click, and "one photo, none of the
// core detail fields" is already a reliable enough signal that a real,
// fleshed-out profile essentially never matches by coincidence.
function isThinProfile(c) {
if (isDormantStage(c.stage)) return false; // already resolved, not a cleanup target
if ((c.photoIds || []).length > 1) return false;
return [c.age, c.height, c.job, c.education].every((v) => !String(v || '').trim());
}

function thinProfileIds() {
return data.connections.filter((c) => !c.isFamily && isThinProfile(c)).map((c) => c.id);
}

// Archived/Faded/Got Away pile up over time and are rarely what anyone's
// browsing for -- hidden from the default list view so the common case
// doesn't render (and scroll past) every resolved match. Not a "filter
// mode" like idFilter/emptyFieldFilter above: it's a base-view preference,
// so search and the Overview stage chips both deliberately bypass it (see
// the `term` handling in renderConnections) -- hiding them by default
// shouldn't also make them unfindable by name or via "Archived (12)".
// Device-local, same pattern as showSensitiveFields.
let showArchivedFaded = false;
const HIDDEN_BY_DEFAULT_STAGES = new Set(['Archived', 'Faded', 'Got Away']);
async function initHideArchivedFaded() {
const settings = await getLocalSettings();
showArchivedFaded = !!settings.showArchivedFaded;
}
function archivedFadedIds() {
return data.connections.filter((c) => !c.isFamily && HIDDEN_BY_DEFAULT_STAGES.has(c.stage)).map((c) => c.id);
}

function isReachOutSnoozed(c) {
return !!(c.attentionSnoozedUntil && c.attentionSnoozedUntil > todayStr());
}

// Margin past the connection's OWN threshold (priority-scaled), not just
// a plain yes/no -- used only to rank who gets the badge below, since
// "everyone past their threshold" stops being an actionable shortlist and
// just becomes wallpaper once there are more than a handful.
function reachOutOverdueAmount(c) {
if (isDormantStage(c.stage) || isTravelPaused(c) || isReachOutSnoozed(c)) return -Infinity;
return daysSince(c.lastContact) - reachOutThreshold(c.priority, c.stage);
}

// A modest days-equivalent nudge so a well-rated, green-flagged match can
// outrank someone who's simply gone quiet for longer but isn't as
// promising -- a RANKING signal only, layered on top of the overdue
// margin above, never a substitute for it (eligibility still comes purely
// from actual elapsed time vs. threshold, so quality can't manufacture
// urgency for someone not due yet). Weights are a first-pass starting
// point, same spirit as suggestedAction()'s -- worth adjusting, not a
// claim they're definitively right.
function reachOutQualityBonus(c) {
const flags = computeFlags(c, data.flagRules);
const green = flags.hits.filter((h) => h.color === 'green').length;
const red = flags.hits.filter((h) => h.color === 'red').length;
const rating = averageRating(c);
return (c.priority - 3) * 2 + green * 1.5 - red * 3 + (rating ? rating.value - 3 : 0);
}

// Recomputed once per renderConnections() call (see topReachOutIdSet
// below) rather than per-card, since "who's in the top 10" is a property
// of the whole list, not any one connection in isolation.
function computeTopReachOut(n = 10) {
return new Set(
data.connections
.filter((c) => !c.isFamily)
.map((c) => ({ id: c.id, amount: reachOutOverdueAmount(c), c }))
.filter((x) => x.amount >= 0)
.sort((a, b) => (b.amount + reachOutQualityBonus(b.c)) - (a.amount + reachOutQualityBonus(a.c)))
.slice(0, n)
.map((x) => x.id),
);
}

// Everyone past their reach-out time, not just the capped top 10 above --
// the "Due" filter chip, so a person without the badge can still be found.
function dueConnectionIds() {
return data.connections.filter((c) => !c.isFamily && reachOutOverdueAmount(c) >= 0).map((c) => c.id);
}

// Status line next to the "Backlog review 180+" button. Offers one-click
// undo of the last bulk move (kept in data.prefs.lastBacklogMove, so it
// survives a reload); undo only touches people still sitting in Backlog
// review, so anything moved by hand since is left alone.
function renderBacklogStatus(message) {
const el = document.getElementById('conn-backlog-status');
if (!el) return;
const last = data.prefs && data.prefs.lastBacklogMove;
const text = message || '';
const canUndo = !!(last && Array.isArray(last.moved) && last.moved.length);
if (!text && !canUndo) { el.hidden = true; el.innerHTML = ''; return; }
el.hidden = false;
el.innerHTML = `${escapeHtml(text || `Last bulk move: ${last.moved.length} to "Backlog review" on ${last.at}.`)}${canUndo ? ' <button type="button" class="filter-clear" id="conn-backlog-undo-btn">Undo</button>' : ''}`;
document.getElementById('conn-backlog-undo-btn')?.addEventListener('click', () => {
let restored = 0;
last.moved.forEach((m) => {
const c = data.connections.find((x) => x.id === m.id);
if (c && c.stage === 'Backlog review') { c.stage = m.from; restored++; }
});
delete data.prefs.lastBacklogMove;
renderBacklogStatus(`Put ${restored} back where they were.`);
renderConnections();
renderOverviewRef();
queueSave();
});
}

let topReachOutIdSet = new Set();

// Mirrors state.js's URGENT_STAGES -- only used here to show the right
// placeholder ("auto (2)" vs "auto") when a stage has no override yet.
const FIXED_DEFAULT_STAGES = new Set(['Planning to meet', 'Planning to call']);

// Per-stage override for reachOutThreshold(), so a stage full of old
// connections that never got manually moved to Faded (see
// isDormantStage()) can be quieted without touching every connection in
// it, and without the blunt "reach out to nobody" of snoozing them one by
// one.
function initReachOutSettings() {
const btn = document.getElementById('conn-reachout-settings-btn');
const panel = document.getElementById('conn-reachout-settings');
const rowsEl = document.getElementById('conn-reachout-settings-rows');
if (!btn || !panel || !rowsEl) return;

function renderRows() {
const stages = CONN_STAGES.filter((s) => !isDormantStage(s));
rowsEl.innerHTML = stages.map((s) => {
const val = data.reachOutStageDays[s];
const placeholder = FIXED_DEFAULT_STAGES.has(s) ? 'auto (2)' : 'auto';
return `<div class="reachout-stage-row">
<span class="reachout-stage-label">${escapeHtml(s)}</span>
<input type="number" min="0" class="mini" data-reachout-days="${escapeHtml(s)}" value="${typeof val === 'number' ? val : ''}" placeholder="${placeholder}">
<span class="reachout-stage-unit">days</span>
</div>`;
}).join('');
rowsEl.querySelectorAll('[data-reachout-days]').forEach((input) => {
input.addEventListener('change', () => {
const stage = input.dataset.reachoutDays;
const v = input.value.trim();
if (v === '') delete data.reachOutStageDays[stage];
else data.reachOutStageDays[stage] = Math.max(0, parseInt(v, 10) || 0);
queueSave();
renderConnections();
});
});
}

btn.addEventListener('click', () => {
const wasHidden = panel.hidden;
panel.hidden = !wasHidden;
if (wasHidden) renderRows();
});
}

// Matched on a fixed synthetic source (not per-connection — this is one
// standing "go review the list" task, not a task per person), the same
// stable-source pattern the Mail and Google Tasks capture buttons use.
// bucket !== 'done' means marking it Done makes the button offer a fresh
// capture next time the list isn't empty — that's the "recurring" part.
const ATTENTION_TASK_SOURCE = { kind: 'needs-attention', url: 'dating-needs-attention' };
function existingAttentionTask() {
return data.tasks.find((t) => t.source && t.source.kind === ATTENTION_TASK_SOURCE.kind && t.source.url === ATTENTION_TASK_SOURCE.url && t.bucket !== 'done');
}

function renderConnections() {
renderSortOptions();
topReachOutIdSet = computeTopReachOut();
// isFamily connections are real connection records (so trip.people,
// Planner, and chip references all work against them for free -- see
// telegramfamily.js's own header comment) but not dating matches, so
// every Dating-tab housekeeping view below works off this pool instead
// of data.connections directly. Not applied to search (below) — same
// "an explicit lookup finds everyone" exception showArchivedFaded's own
// comment already documents for archived/faded.
const datingPool = data.connections.filter((c) => !c.isFamily);
// Built once per render, not once per card -- see connectionCardHtml's
// own comment on why that used to be an O(n) rebuild done n times over.
const cityMap = knownCityMap(datingPool);
// Same reasoning, one level deeper: highlightFlagValues' matcher (color
// map, city set, and a compiled regex over every flag-rule value + city +
// country name) doesn't change within a single render either, but every
// card's Notes preview used to call highlightFlagValues() itself, each
// call rebuilding it from scratch -- confirmed live as still a multi-
// second render with 300 search matches even after the chat-transcript
// fix below stopped rebuilding it per LINE. Built once here and threaded
// through connectionCardHtml() for both Notes and chat use.
const matcher = buildFlagMatcher(data.flagRules, cityMap);
const list = document.getElementById('connections-list');
document.getElementById('connections-count').textContent = datingPool.length + (datingPool.length === 1 ? ' connection' : ' connections');
const attnBtn = document.getElementById('conn-needs-attention-btn');
const attnIds = needsAttentionIds();
if (attnBtn) {
attnBtn.textContent = `Needs attention (${attnIds.length})`;
attnBtn.classList.toggle('active', idFilter && idFilter.label === 'Needs attention');
}
const thinBtn = document.getElementById('conn-thin-profiles-btn');
if (thinBtn) {
thinBtn.textContent = `Thin profiles (${thinProfileIds().length})`;
thinBtn.classList.toggle('active', idFilter && idFilter.label === 'Thin profiles');
}
const priorityBtn = document.getElementById('conn-priority-btn');
if (priorityBtn) {
priorityBtn.textContent = `Priority (${datingPool.filter(isPriorityConnection).length})`;
priorityBtn.classList.toggle('active', idFilter && idFilter.label === 'Priority');
}
const dueBtn = document.getElementById('conn-due-btn');
if (dueBtn) {
const dueCount = dueConnectionIds().length;
dueBtn.textContent = `Due (${dueCount})`;
dueBtn.title = `${dueCount} ${dueCount === 1 ? 'person is' : 'people are'} past their reach-out time; only the ${Math.min(dueCount, 10)} most overdue get the Reach out badge. Snoozed, faded and travel-paused people are left out.`;
dueBtn.classList.toggle('active', idFilter && idFilter.label === 'Due');
}
// Brings the "Undo" for a recent bulk Backlog move back after a reload;
// a message already showing there is left alone.
if (document.getElementById('conn-backlog-status')?.hidden) renderBacklogStatus();
const archivedBtn = document.getElementById('conn-show-archived-btn');
if (archivedBtn) {
const hiddenCount = archivedFadedIds().length;
archivedBtn.textContent = showArchivedFaded ? `Hide archived, faded & got away (${hiddenCount})` : `Show archived, faded & got away (${hiddenCount})`;
archivedBtn.classList.toggle('active', showArchivedFaded);
archivedBtn.hidden = hiddenCount === 0 && !showArchivedFaded;
}
const taskBtn = document.getElementById('conn-attention-task-btn');
if (taskBtn) {
const existing = existingAttentionTask();
if (existing) {
taskBtn.hidden = false;
taskBtn.textContent = '✓ task';
taskBtn.title = 'Already on your task list — go to it';
taskBtn.classList.add('done');
taskBtn.dataset.gotoTask = existing.id;
delete taskBtn.dataset.captureAttentionTask;
} else if (attnIds.length > 0) {
taskBtn.hidden = false;
taskBtn.textContent = '+ task';
taskBtn.title = 'Add a task to work through this list';
taskBtn.classList.remove('done');
taskBtn.dataset.captureAttentionTask = '1';
delete taskBtn.dataset.gotoTask;
} else {
taskBtn.hidden = true;
}
}
if (datingPool.length === 0) {
list.innerHTML = '<div class="empty">No matches logged yet. Add one below.</div>';
refreshPhotoTargets();
return;
}

// "Show me everyone missing a nationality" can't be expressed as a text
// search, so it's a separate filter mode rather than a magic search term.
if (emptyFieldFilter) {
const { field, label } = emptyFieldFilter;
const missing = datingPool.filter((c) => isFieldEmpty(c, field));
list.innerHTML = `<div class="filter-banner">Showing ${missing.length} with no ${escapeHtml(label)} <button class="filter-clear" type="button" id="clear-empty-filter">Clear</button></div>`
+ (missing.length === 0
? '<div class="empty">Everyone has at least one.</div>'
: missing.map((c) => connectionCardHtml(c, cityMap, matcher)).join(''))
+ tagDatalistsHtml();
document.getElementById('clear-empty-filter').addEventListener('click', () => {
emptyFieldFilter = null;
renderConnections();
});
hydratePhotoBackgrounds(list);
flagLowResThumbnails(list);
bindConnectionEvents(list);
refreshPhotoTargets();
return;
}

if (idFilter) {
const picked = datingPool.filter((c) => idFilter.ids.has(c.id));
list.innerHTML = `<div class="filter-banner">${picked.length} matching ${escapeHtml(idFilter.label)} <button class="filter-clear" type="button" id="clear-id-filter">Clear</button></div>`
+ (picked.length === 0 ? '<div class="empty">Nobody matches all of those.</div>' : picked.map((c) => connectionCardHtml(c, cityMap, matcher)).join(''))
+ tagDatalistsHtml();
document.getElementById('clear-id-filter').addEventListener('click', () => { idFilter = null; renderConnections(); });
hydratePhotoBackgrounds(list);
flagLowResThumbnails(list);
bindConnectionEvents(list);
refreshPhotoTargets();
return;
}

const term = foldDiacritics(connectionSearchTerm.trim().toLowerCase());
// Archived/Faded are hidden from the default browse, but a search term is
// an explicit lookup for someone specific -- it searches everyone
// regardless, same as the Overview stage chips (idFilter above) already
// bypass this via their own early return.
const base = (!term && !showArchivedFaded) ? datingPool.filter((c) => !HIDDEN_BY_DEFAULT_STAGES.has(c.stage)) : datingPool;
const filtered = term ? base.filter((c) => {
const haystack = foldDiacritics([
c.name, c.profileName, ...(c.identities || []).flatMap((r) => [r.handle, r.matchId]), ...(c.aliases || []), c.address, c.job, c.education, c.stage, ageDecade(c),
// So the Connections Overview "Contact match" chips actually filter —
// they search by their own label, which otherwise matches nothing.
CONTACT_STATUS_LABELS[c.contactStatus],
// Derived groupings are searched by their own label when a chip is
// clicked, so they have to be findable here or the chip filters to nothing.
photoCoverage(c), ...photoLinkLabels(c),
// Hidden sensitive fields stay out of the haystack too — otherwise
// searching could surface a row *because* of a field you've chosen
// not to display, with no visible reason why it matched.
...visibleTagFields().flatMap((f) => c[f.field] || []),
].filter(Boolean).join(' ').toLowerCase());
// A one- or two-letter search ("Jo", "Al") would match inside countless other words and bury the person
// it names, so a short term must start a word; longer terms still match anywhere.
return term.length <= 2 ? new RegExp(`(^|[^\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(haystack) : haystack.includes(term);
}) : base;
// Whose name IS the term, or starts with it, comes first: otherwise a short name sorts behind everyone it merely appears in.
const nameRank = (c) => {
if (!term) return 0;
const names = [c.name, c.profileName, ...(c.aliases || [])].filter(Boolean).map((n) => foldDiacritics(String(n).toLowerCase()));
if (names.some((n) => n === term || n.split(/\s+/)[0] === term)) return 2;
if (names.some((n) => n.split(/\s+/).some((w) => w.startsWith(term)))) return 1;
return 0;
};

if (filtered.length === 0) {
list.innerHTML = term
? '<div class="empty">No connections match that search.</div>'
: '<div class="empty">Everyone here is Archived, Faded or Got Away — use "Show archived, faded &amp; got away" above to see them.</div>';
return;
}

const fields = sortFields();
const primary = fields[connectionSortPrimary] || fields.default;
const secondary = fields[connectionSortSecondary];
const sorted = [...filtered].sort((a, b) => {
const rank = nameRank(b) - nameRank(a);
if (rank) return rank;
const diff = primary.getValue(b) - primary.getValue(a);
if (diff !== 0 || !secondary) return diff;
return secondary.getValue(b) - secondary.getValue(a);
});

list.innerHTML = sorted.map((c) => connectionCardHtml(c, cityMap, matcher)).join('') + tagDatalistsHtml();

hydratePhotoBackgrounds(list);
flagLowResThumbnails(list);
bindConnectionEvents(list);
refreshPhotoTargets();
}

// Explains the quiet where suggestedAction()/the "Reach out" badge would
// normally be — silence with no reason looks like a bug ("why has nobody
// suggested anything for 144 days?"), not a deliberate pause.
function travelBadgeHtml(c) {
if (c.travelStatus === 'standby') return '<span class="travel-badge standby" title="Out of reach-out rotation until you clear this or log matching travel">Standby</span>';
if (c.travelStatus === 'travelling' && c.travelUntil) {
const until = new Date(c.travelUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
return isTravelPaused(c)
? `<span class="travel-badge travelling" title="Reach-out nudges resume automatically after this date">Travelling until ${escapeHtml(until)}</span>`
: `<span class="travel-badge travelling-expired" title="Travel pause ended — clear it or set a new date">Travel pause ended ${escapeHtml(until)}</span>`;
}
return '';
}

// Every chat source writes the identical "[date time] Sender: message"
// line format (see whatsappimport.js's formatMessageLine) into its OWN
// identity row's chatLog (see state.js's upsertIdentity/mergeChatLog) --
// one row per distinct thread (a Tinder match id, a WhatsApp/Telegram
// chat), so a second thread on the same platform can never overwrite or
// hide an earlier one's history the way the old single chatLog/
// chatLogWhatsApp/chatLogTelegram connection-level scalars could (and, in
// one real case, did). A single merged, date-sorted view still reads as
// one real conversation across every thread and platform. A line with no
// date prefix (older chatLog text saved before dates were threaded
// through) has no sort key and is treated as earliest rather than dropped.
//
// Icon per line now just reuses SOURCE_ICONS (already keyed by platform,
// same table the Stage/c.app icons above use) directly -- no separate
// field-name-keyed table needed once the source IS the platform.

// Tagged with which identity row each line came from (not just
// concatenated), so a chat spanning more than one platform -- or more
// than one thread on the SAME platform, Violeta's exact case -- can still
// show which is which per line.
//
// Cached per connection: a full split-tag-and-sort of every line across
// every identity row is real work for an active conversation (thousands
// of lines is normal for a months-long WhatsApp history), and every
// keystroke in search re-renders every visible card regardless of
// whether that connection's own chat changed. Keyed by connection id,
// invalidated by a cheap signature (each row's own length) rather than
// re-diffing content -- a same-length edit slipping through uncached is
// an acceptable edge case for a performance cache, not a
// correctness-critical one.
const mergedChatLinesCache = new Map(); // id -> { sig, lines }
function chatSignature(c) {
return (c.identities || []).map((r) => `${r.id}:${(r.chatLog || '').length}`).join('|');
}
function mergedChatLines(c) {
const sig = chatSignature(c);
const cached = mergedChatLinesCache.get(c.id);
if (cached && cached.sig === sig) return cached.lines;
const tagged = (c.identities || []).flatMap((r) => String(r.chatLog || '').split('\n').filter(Boolean)
.map((text) => ({ source: r.platform, rowId: r.id, text })));
// A re-matched person has one thread per Tinder id, and each can carry the
// same earlier messages. The same line (same time, sender and text) already
// seen from a DIFFERENT thread is the same message, not a second one.
const seenFrom = new Map();
const unique = tagged.filter((t) => {
const first = seenFrom.get(t.text);
if (first === undefined) { seenFrom.set(t.text, t.rowId); return true; }
return first === t.rowId;
});
const lines = unique.sort((a, b) => {
const da = (a.text.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]/) || [])[1] || '';
const db = (b.text.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]/) || [])[1] || '';
return da < db ? -1 : da > db ? 1 : 0;
});
mergedChatLinesCache.set(c.id, { sig, lines });
return lines;
}

// cityMap is passed in rather than recomputed here -- it's built from
// every connection's location, so rebuilding it once per card (as this
// used to) is an O(n) rebuild done n times over for a full list render.
function connectionCardHtml(c, cityMap, matcher) {
const since = daysSince(c.lastContact);
const travelPaused = isTravelPaused(c);
const overdue = topReachOutIdSet.has(c.id);
const stars = [1, 2, 3, 4, 5].map((n) => `<svg class="star priority-star ${n <= c.priority ? 'filled' : ''}" data-conn="${c.id}" data-star="${n}" viewBox="0 0 20 20" fill="currentColor"><path d="M10 1l2.6 5.9 6.4.6-4.8 4.3 1.4 6.2L10 14.9 4.4 18l1.4-6.2L1 7.5l6.4-.6z"/></svg>`).join('');
const nameMeta = [displayAge(c), (c.location || []).join(', ')].map((s) => String(s || '').trim()).filter(Boolean).join(' · ');
const flags = computeFlags(c, data.flagRules);
const action = suggestedAction(c, data.flagRules);
const questions = suggestedQuestions(c);
const flagDotHtml = flags.worst ? `<span class="dot ${flags.worst}" title="${escapeHtml(flags.hits.map((h) => `${h.label}: ${h.color}`).join(', '))}"></span> ` : '';
// A highlighted preview is only worth showing when it would actually
// surface something the plain text doesn't — a flagged word, or a city
// already on file for someone else. Comparing against a plain escape is
// what applyFlagMatcher() itself falls back to when nothing matched, so
// an unequal result means a span really got inserted, not just that
// Notes happens to be non-empty. Uses the pre-built matcher (see
// renderConnections' own comment) rather than calling highlightFlagValues()
// itself, which would rebuild it from scratch for every card's Notes.
const notesHighlighted = c.notes ? applyFlagMatcher(c.notes, matcher) : '';
const notesHasHits = notesHighlighted && notesHighlighted !== escapeHtml(c.notes);
// The preview and the raw textarea used to both render at once — the
// same text twice in a row, once plain and once highlighted, read as
// duplicated rather than as two views of one thing. Now the preview (or
// the chat transcript's bubbles) is what's actually shown; the editable
// textarea sits behind an "Edit raw text" disclosure instead of always
// being visible underneath. Plain <label> only when there's nothing to
// preview — the .field-block pattern (not <label>) is what the Photos
// row already uses for the same reason: a <details> toggle sharing a row
// with a <label> would forward clicks on it into whatever the label's
// first control is, same implicit-association hazard fixed there.
const notesFieldHtml = notesHasHits
? `<div class="field-block full"><span class="field-label">Notes</span>
<div class="tinder-notes-preview">${notesHighlighted}</div>
<details class="tinder-edit-details"><summary>Edit raw text</summary>
<textarea rows="2" data-field="notes" data-conn-detail="${c.id}">${escapeHtml(c.notes || '')}</textarea>
</details></div>`
: `<label class="full">Notes<textarea rows="2" data-field="notes" data-conn-detail="${c.id}">${escapeHtml(c.notes || '')}</textarea></label>`;
// Every identity row -- not just the ones that already have a
// transcript. A row added specifically to receive a recovered/pasted
// chat (the "+ Add platform identity" flow, used right after adding a
// defunct old match id back on) starts out with an EMPTY chatLog and
// still needs a box to paste into -- confirmed live as a real gap: the
// only boxes shown used to be for rows that already had text, so a
// freshly-added empty identity had nowhere to receive anything at all.
const allIdentities = c.identities || [];
// The read-only merged view and its icon row only care about threads
// that actually have something to show -- an empty row contributes
// nothing there, same as before. Can be more than one per platform now
// (two Tinder match ids), unlike the old three-scalar model which could
// only ever hold one thread per platform.
const chatSources = allIdentities.filter((r) => String(r.chatLog || '').trim());
// Merging and highlighting a chat history is real work for a long
// conversation (a genuinely active WhatsApp thread can run thousands of
// lines) -- and this whole field sits inside the collapsible Details
// section below, invisible while collapsed regardless. Skipped entirely
// for a card that isn't expanded, confirmed live as the remaining cost
// behind "search still feels slow with 300+ matches" even after the
// per-line highlight-matcher fix, since every match's full chat was still
// being built into HTML on every render whether or not anyone could see
// it. The toggle handler in bindConnectionEvents re-renders just this one
// card the moment it's actually opened, so nothing stays permanently
// hidden -- it's deferred until looked at, not skipped.
const isExpanded = expandedConnections.has(c.id);
let chatFieldHtml;
if (chatSources.length && !isExpanded) {
chatFieldHtml = `<div class="field-block full"><span class="field-label">Chat history</span><span class="settings-note">Expand Details to view.</span></div>`;
} else {
const mergedLines = mergedChatLines(c);
// Per-line source icons only kick in once there's genuinely more than
// one thread to tell apart -- a single-source chat doesn't need
// clarifying.
const multiSource = chatSources.length > 1;
// Two threads can share the same platform now (Violeta's exact case: two
// Tinder match ids) -- only THOSE need a handle/match-id suffix to tell
// apart; a lone thread on a platform just shows the platform name. Worked
// out across EVERY identity, not just the ones with text -- a lone
// existing Tinder thread plus a freshly-added, still-empty second Tinder
// identity need telling apart the moment either has anything typed in.
const platformCounts = allIdentities.reduce((m, r) => { m[r.platform] = (m[r.platform] || 0) + 1; return m; }, {});
const threadLabel = (r) => platformCounts[r.platform] > 1 ? `${r.platform} (${r.handle || r.matchId || 'thread'})` : r.platform;
const chatSourceRow = multiSource
? `<div class="icon-row" style="margin:0 0 6px;">${chatSources.map((r) => iconSpan((SOURCE_ICONS[r.platform] || SOURCE_ICONS.Other).icon, `${threadLabel(r)} chat`, (SOURCE_ICONS[r.platform] || SOURCE_ICONS.Other).cls)).join('')}</div>`
: '';
// One box per identity, always -- including the ones with nothing typed
// in yet, so adding a platform identity specifically to receive a
// recovered transcript actually gives you somewhere to paste it. Falls
// back to one generic box only when there's no identity at all yet
// (creates its own first identity on save -- see the
// data-identity-chat="__new__" handling in bindConnectionEvents).
const editorsHtml = allIdentities.length
? allIdentities.map((r) => `<div class="settings-note" style="margin:6px 0 2px;">${escapeHtml(threadLabel(r))}${r.chatLog ? '' : ' — nothing pasted in yet'}</div><textarea rows="4" placeholder="One message per line" data-identity-chat="${r.id}" data-conn-detail="${c.id}">${escapeHtml(r.chatLog || '')}</textarea>`).join('')
: `<textarea rows="4" placeholder="Imported from Tinder — one message per line" data-identity-chat="__new__" data-conn-detail="${c.id}"></textarea>`;
chatFieldHtml = mergedLines.length
? `<div class="field-block full"><span class="field-label">Chat history</span>
${chatSourceRow}
<div class="tinder-chat-block" style="margin:0;">${chatTranscriptHtml(mergedLines, matcher, multiSource ? SOURCE_ICONS : null)}</div>
<details class="tinder-edit-details"><summary>Edit raw text</summary>
${editorsHtml}
</details>${chatLinksRowHtml(c)}</div>`
: `<div class="field-block full"><span class="field-label">Chat history</span>${editorsHtml}${chatLinksRowHtml(c)}</div>`;
}
return `<div class="match-card" data-conn-row="${c.id}">
<div class="match-row">
${avatarHtml(c.photoId, c.name)}
<div class="match-id">
<div class="match-name">${flagDotHtml}${escapeHtml(c.name)}${nameMeta ? ` <span class="match-meta">${escapeHtml(nameMeta)}</span>` : ''}</div>
<div class="icon-row">${sourceIconsHtml(c)}${stageIconHtml(c)}${milestoneIconsHtml(c)}</div>
</div>
<button type="button" class="planner-priority-btn${c.priorityFlag ? ' active' : ''}" data-priority-flag="${c.id}" title="${c.priorityFlag ? 'Priority for the Planner — click to unset' : 'Mark as a priority for the Planner tab'}">📌</button>
<div class="stars">${stars}</div>
<div class="match-stage">
<select data-conn-stage="${c.id}">
${CONN_STAGES.map((s) => `<option value="${s}" ${s === c.stage ? 'selected' : ''}>${s}</option>`).join('')}
</select>
</div>
<div class="match-actions">
${c.contactStatus === 'review' ? `<span class="contact-badge review">${escapeHtml(CONTACT_STATUS_LABELS.review)}</span>` : ''}
${travelBadgeHtml(c)}
<span class="match-contact">${since === 0 ? 'today' : since + 'd since contact'}</span>
${overdue ? `<span class="reach-badge" title="${escapeHtml(`${since}d since contact, ${c.priority}★ threshold is ${reachOutThreshold(c.priority)}d${questions.length ? ` — also: ${questions.join('; ')}` : ''}. Only the 10 most overdue get this badge — the Due filter lists everyone`)}">Reach out</span><select class="snooze-btn snooze-select" data-snooze="${c.id}" title="Snooze the Reach out badge for this person"><option value="">💤</option><option value="7">1 week</option><option value="14">2 weeks</option><option value="28">4 weeks</option></select>` : ''}
${isReachOutSnoozed(c) ? `<span class="snooze-note" title="The Reach out badge is paused for this person">💤 until ${escapeHtml(new Date(`${c.attentionSnoozedUntil}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))} <button type="button" class="snooze-clear" data-snooze-clear="${c.id}">Clear</button></span>` : ''}
${action ? `<span class="suggested-action" title="Suggested next step, recomputed fresh each time">${escapeHtml(action)}</span>` : ''}
<button class="log-btn" data-log="${c.id}">Log contact</button>
<span class="del-x" style="opacity:1;" data-del-conn="${c.id}">&times;</span>
</div>
</div>
${reversePlansHtml(c)}
${flags.hits.length ? `<div class="flag-breakdown">${flags.hits.map((h) => `<span class="dot ${h.color}"></span>${escapeHtml(h.label)}`).join(' &nbsp; ')}</div>` : ''}
${questions.length ? `<ul class="suggested-questions" title="Deterministic prompts, recomputed fresh each time">${questions.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ul>` : ''}
${contactPickerHtml(c.id)}
<details class="match-details" data-conn-details="${c.id}" ${expandedConnections.has(c.id) ? 'open' : ''}>
<summary>Details</summary>
<div class="details-grid">
${c.photoId ? `<div class="full conn-hero-photo" data-view-photo="${escapeHtml(c.photoId)}" title="Open the photo">${avatarHtml(c.photoId, c.name, 'hero')}</div>` : ''}
<label>Name<input type="text" autocomplete="off" data-field="name" data-conn-detail="${c.id}" value="${escapeHtml(c.name)}"></label>
<label class="full">Platform identities<span class="settings-note">What each app called them, and its own match key where there is one</span>${identityListHtml(c)}</label>
<label>Source<select data-field="app" data-conn-detail="${c.id}">${appOptions(c.app)}</select></label>
<label>Age when recorded${ageNoteHtml(c)}<input type="text" autocomplete="off" data-field="age" data-conn-detail="${c.id}" value="${escapeHtml(c.age || '')}"></label>
<label>Date of birth<input type="text" inputmode="numeric" autocomplete="off" placeholder="YYYY-MM-DD" pattern="\d{4}-\d{2}-\d{2}" data-field="dob" data-conn-detail="${c.id}" value="${escapeHtml(c.dob || '')}"></label>
<label class="full">City <span class="settings-note">Groups in Overview — a borough and its city, or two homes, are two separate entries</span><div class="tag-editor">${tagChips(c.location, c.id, 'location')}</div></label>
<label>Distance<input type="text" autocomplete="off" placeholder="e.g. &lt; 10 mi" data-field="distance" data-conn-detail="${c.id}" value="${escapeHtml(c.distance || '')}"></label>
<label>Matched on<input type="date" data-field="matchedOn" data-conn-detail="${c.id}" value="${escapeHtml(c.matchedOn || '')}"></label>
<label>Last contact<input type="date" data-field="lastContact" data-conn-detail="${c.id}" value="${escapeHtml(c.lastContact || '')}" title="When you last actually spoke. Log contact stamps today; fix it here if that was a mis-click or the real date was earlier."></label>
<label>Travel status<select data-field="travelStatus" data-conn-detail="${c.id}">
<option value="" ${!c.travelStatus ? 'selected' : ''}>&mdash; normal reach-out rotation</option>
<option value="standby" ${c.travelStatus === 'standby' ? 'selected' : ''}>Standby (foreign city, no end date)</option>
<option value="travelling" ${c.travelStatus === 'travelling' ? 'selected' : ''}>Travelling (auto-resumes on a date)</option>
</select></label>
${c.travelStatus === 'travelling' ? `<label>Travelling until<input type="date" data-field="travelUntil" data-conn-detail="${c.id}" value="${escapeHtml(c.travelUntil || '')}"></label>` : ''}
<label class="full">Full address<input type="text" autocomplete="off" placeholder="Not grouped — detail only" data-field="address" data-conn-detail="${c.id}" value="${escapeHtml(c.address || '')}"></label>
<label>Kids<input type="text" autocomplete="off" data-field="kids" data-conn-detail="${c.id}" value="${escapeHtml(c.kids || '')}"></label>
<label>Job<input type="text" autocomplete="off" data-field="job" data-conn-detail="${c.id}" value="${escapeHtml(c.job || '')}"></label>
<label>Height<input type="text" autocomplete="off" data-field="height" data-conn-detail="${c.id}" value="${escapeHtml(c.height || '')}"></label>
<label>Education<input type="text" autocomplete="off" data-field="education" data-conn-detail="${c.id}" value="${escapeHtml(c.education || '')}"></label>

<div class="field-block">
<span class="field-label">Drinking</span>
<span class="tag-editor" data-pick-conn="${c.id}">${pickChipHtml('drinking', c.drinking, knownScalarValues(data.connections, 'drinking'))}</span>
</div>
<div class="field-block">
<span class="field-label">Smoking</span>
<span class="tag-editor" data-pick-conn="${c.id}">${pickChipHtml('smoking', c.smoking, knownScalarValues(data.connections, 'smoking'))}</span>
</div>
<div class="field-block">
<span class="field-label">Phone</span>
<span class="phone-row">
<select class="dial-code" data-dial-for="${c.id}" autocomplete="off">${dialCodeOptions((splitDialCode(c.phone) || {}).dial)}</select>
<input type="tel" autocomplete="off" placeholder="Used to match Google Contacts" data-field="phone" data-conn-detail="${c.id}" value="${escapeHtml(c.phone || '')}" name="conn-phone-${c.id}">
</span>
</div>
<label>Email<input type="email" autocomplete="off" placeholder="Also used to match" data-field="email" data-conn-detail="${c.id}" value="${escapeHtml(c.email || '')}" name="conn-email-${c.id}"></label>
<label>What I like most<input type="text" autocomplete="off" data-field="likes" data-conn-detail="${c.id}" value="${escapeHtml(c.likes || '')}"></label>
${notesFieldHtml}
${chatFieldHtml}
${visibleTagFields().filter((f) => f.field !== 'location').map((f) => `<label class="full${f.sensitive ? ' sensitive-field' : ''}">${escapeHtml(f.label)}<div class="tag-editor">${tagChips(c[f.field], c.id, f.field)}</div></label>`).join('')}
${showSensitiveFields ? `<div class="field-block full sensitive-field"><span class="field-label">Sizes</span>
<div class="settings-note" style="margin:0 0 4px;">Per retailer and category, because one retailer can size two garments quite differently. A want reads these at check time rather than storing its own copy, so a correction here fixes every want for her at once.</div>
${sizeListHtml(c)}</div>
<div class="field-block full sensitive-field"><span class="field-label">Wants</span>
<div class="settings-note" style="margin:0 0 4px;">Shopping items bought for her. Edited on the Shopping tab &mdash; click one to go there.</div>
${wantsListHtml(c)}</div>
<div class="field-block full sensitive-field"><span class="field-label">Has</span>
<div class="settings-note" style="margin:0 0 4px;">What she already owns &mdash; add it whether or not it came through the shopping list.</div>
${ownedListHtml(c)}</div>` : ''}
<label class="full">Ratings${averageRatingHtml(c)}<div class="ratings-block">${data.ratingCategories.map(({ field, label }) => ratingStars(label, field, c.id, (c.ratings && c.ratings[field]) || 0)).join('')}</div></label>
<label class="full">Things to do<div>${todoListHtml(c)}</div></label>
<div class="field-block full"><span class="field-label">Photos</span>${galleryHtml(c)}
${c.tinderPhotoRetryNeeded ? `<div class="settings-note" style="color:var(--amber);margin:2px 0 0;">⚠ A photo or video didn't save on the last Tinder import — the link had likely expired by the time it was fetched. Re-scraping gets fresh links and only adds whatever's actually missing (already-saved photos are skipped as duplicates)${c.tinderMatchId ? ` — run <code>tinderReextract(["${escapeHtml(c.tinderMatchId)}"])</code> in the console snippet` : ''}.</div>` : ''}
<label class="file-btn" for="parse-profile-${c.id}">📥 Add photos &amp; parse profile</label>
<input type="file" id="parse-profile-${c.id}" accept="image/*" multiple style="display:none;" data-parse-profile="${c.id}">
<span class="settings-note" id="parse-profile-status-${c.id}"></span>
</div>
<label class="full">Google Photos albums${albumListHtml(c)}</label>
<label class="full">Drive/OneDrive link (optional, for full-res photos filed elsewhere)<input type="text" autocomplete="off" placeholder="Paste a share link" data-field="driveLink" data-conn-detail="${c.id}" value="${escapeHtml(c.driveLink || '')}"></label>
${c.driveLink ? `<div class="full"><a href="${escapeHtml(safeHref(c.driveLink))}" target="_blank" rel="noopener" style="font-size:12px;color:var(--rose);">Open full-res photos &#8599;</a></div>` : ''}
</div>
</details>
</div>`;
}

function bindConnectionEvents(list) {
contactPicker.bind(list);
list.querySelectorAll('.priority-star').forEach((star) => {
star.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === star.dataset.conn);
conn.priority = parseInt(star.dataset.star, 10);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-priority-flag]').forEach((btn) => {
btn.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === btn.dataset.priorityFlag);
conn.priorityFlag = !conn.priorityFlag;
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-conn-open-plan]').forEach((el) => {
el.addEventListener('click', () => {
switchTab('planner');
import('./planner.js').then((m) => m.revealPlannerEntry(el.dataset.connOpenPlan));
});
});
list.querySelectorAll('.rate-star').forEach((star) => {
star.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === star.dataset.rateConn);
if (!conn.ratings) conn.ratings = {};
conn.ratings[star.dataset.rateCat] = parseInt(star.dataset.rateStar, 10);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-conn-stage]').forEach((sel) => {
sel.addEventListener('change', () => {
const conn = data.connections.find((x) => x.id === sel.dataset.connStage);
conn.stage = sel.value;
// Reaching "Met in person" or beyond through the normal stage
// progression records the milestone automatically -- milestones stays a
// separate field precisely so it isn't lost if Stage moves on again
// later (Faded/Archived rank the same as never-progressed), and this
// saves a manual tick for the common case of getting there the ordinary
// way rather than jumping straight to Archived.
if ((STAGE_RANK[sel.value] ?? 0) >= STAGE_RANK['Met in person']) {
if (!Array.isArray(conn.milestones)) conn.milestones = [];
unionInto(conn.milestones, ['Met']);
}
renderConnections();
renderOverviewRef();
queueSave();
});
});
list.querySelectorAll('[data-log]').forEach((btn) => {
btn.addEventListener('click', () => {
logContactNow(btn.dataset.log);
renderConnections();
});
});
list.querySelectorAll('[data-snooze]').forEach((sel) => {
sel.addEventListener('change', () => {
const conn = data.connections.find((x) => x.id === sel.dataset.snooze);
const days = parseInt(sel.value, 10);
if (!conn || !days) return;
const d = new Date();
d.setDate(d.getDate() + days);
conn.attentionSnoozedUntil = d.toISOString().slice(0, 10);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-snooze-clear]').forEach((btn) => {
btn.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === btn.dataset.snoozeClear);
if (!conn) return;
conn.attentionSnoozedUntil = '';
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-del-conn]').forEach((el) => {
el.addEventListener('click', async () => {
const conn = data.connections.find((x) => x.id === el.dataset.delConn);
if (!confirm(`Delete "${conn.name}"? This removes all notes, ratings, and photos for them.`)) return;
for (const id of conn.photoIds || []) await photoDelete(id);
for (const id of conn.videoIds || []) { try { await photoDelete(id); } catch (e) { /* already gone */ } }
data.connections = data.connections.filter((x) => x.id !== el.dataset.delConn);
renderConnections();
renderOverviewRef();
queueSave();
});
});
list.querySelectorAll('[data-conn-detail]').forEach((el) => {
el.addEventListener('change', () => {
const conn = data.connections.find((x) => x.id === el.dataset.connDetail);
// A chat thread's own textarea -- writes onto that ONE identity row's
// chatLog, never a connection-level scalar, so editing one thread by
// hand can never touch another (see state.js's mergeChatLog for the
// same guarantee on the import side). "__new__" is the empty-state box
// (no thread has any text yet): a real identity row is created for it
// on first save, so a fresh manual paste gets its own thread from day
// one instead of needing somewhere pre-existing to land.
if (el.dataset.identityChat) {
const row = el.dataset.identityChat === '__new__'
? upsertIdentity(conn, { platform: conn.app || 'Other' })
: (conn.identities || []).find((r) => r.id === el.dataset.identityChat);
if (row) row.chatLog = el.value;
renderConnections();
renderOverviewRef();
queueSave();
return;
}
conn[el.dataset.field] = el.type === 'checkbox' ? el.checked : el.value;
// A field you just typed into by hand has, by definition, just been
// resolved -- drop any stale "differs from Google Contacts" conflict still
// parked against it (contactConflicts is a snapshot taken at match/sync
// time, not recomputed live, so it otherwise keeps showing an outdated
// Keep/Use prompt referencing a value that's no longer even on the card).
if (Array.isArray(conn.contactConflicts) && conn.contactConflicts.some((k) => k.field === el.dataset.field)) {
conn.contactConflicts = conn.contactConflicts.filter((k) => k.field !== el.dataset.field);
}
// Typing an age states what they are TODAY, so record today as the date
// it was true — that's what lets it be carried forward later.
if (el.dataset.field === 'age') conn.ageAsOf = el.value.trim() ? todayStr() : '';
// "Travelling" without a date would silently never expire — default to a
// two-week pause (the case the status is named for) so it self-clears
// even if the actual return date is never filled in.
if (el.dataset.field === 'travelStatus' && el.value === 'travelling' && !String(conn.travelUntil || '').trim()) {
const until = new Date();
until.setDate(until.getDate() + 14);
conn.travelUntil = until.toISOString().slice(0, 10);
}
// These are echoed elsewhere in the card (the name line, the source tag,
// every merge dropdown), so a full re-render is the only way to keep
// those honest. `change` fires on blur, not per keystroke, so this costs
// one render per edit rather than one per character.
// The link fields are in here because pasting a URL has to redraw the card
// for its "Open …" hyperlink to appear — without that the link only shows
// up the next time something else happened to trigger a render, which looks
// exactly like the paste not working. travelStatus needs it too, to show/
// hide the "Travelling until" date field and refresh the badge/action.
// phone/email are here so a just-dropped stale conflict (above) actually
// disappears from the card instead of waiting for some other edit to
// trigger the next full render.
if (['name', 'app', 'age', 'dob', 'location', 'driveLink', 'travelStatus', 'phone', 'email', 'lastContact'].includes(el.dataset.field)) renderConnections();
renderOverviewRef();
queueSave();
});
});
// Drinking/Smoking pick-chip picker (see pickChipHtml() in utils.js) --
// a scalar field, so no add/remove list like TAG_FIELDS' own tagChips()
// gets, just one active pill at a time. Always a full renderConnections()
// after a change (unlike data-conn-detail above, which skips it for most
// fields to avoid stealing focus from an in-progress edit elsewhere) --
// a click has no cursor to lose, and the vocabulary these pills draw from
// (knownScalarValues) is shared across every connection, so adding a new
// value here should show up as a pill on everyone else's card too.
list.querySelectorAll('[data-pick-conn] [data-pick-value]').forEach((pill) => {
pill.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === pill.closest('[data-pick-conn]').dataset.pickConn);
if (!conn) return;
const field = pill.dataset.pickField;
conn[field] = conn[field] === pill.dataset.pickValue ? '' : pill.dataset.pickValue;
if (Array.isArray(conn.contactConflicts) && conn.contactConflicts.some((k) => k.field === field)) {
conn.contactConflicts = conn.contactConflicts.filter((k) => k.field !== field);
}
renderConnections();
renderOverviewRef();
queueSave();
});
});
list.querySelectorAll('[data-pick-conn] [data-pick-add]').forEach((input) => {
input.addEventListener('change', () => {
const value = input.value.trim();
if (!value) return;
const conn = data.connections.find((x) => x.id === input.closest('[data-pick-conn]').dataset.pickConn);
if (!conn) return;
const field = input.dataset.pickAdd;
conn[field] = value;
if (Array.isArray(conn.contactConflicts) && conn.contactConflicts.some((k) => k.field === field)) {
conn.contactConflicts = conn.contactConflicts.filter((k) => k.field !== field);
}
renderConnections();
renderOverviewRef();
queueSave();
});
});
list.querySelectorAll('[data-dial-for]').forEach((sel) => {
sel.addEventListener('change', () => {
const conn = data.connections.find((x) => x.id === sel.dataset.dialFor);
if (!conn || !sel.value) return;
const input = list.querySelector(`input[data-field="phone"][data-conn-detail="${sel.dataset.dialFor}"]`);
// Replace any existing prefix rather than stacking them up, and drop a
// leading national 0 — "+44 07700…" is not a valid number.
const rest = String(input.value || '').replace(/^\s*\+\d{1,4}\s*/, '').replace(/^0/, '').trim();
conn.phone = `${sel.value} ${rest}`.trim();
input.value = conn.phone;
queueSave();
});
});

list.querySelectorAll('[data-tag-remove]').forEach((el) => {
el.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === el.dataset.tagRemove);
conn[el.dataset.tagField].splice(parseInt(el.dataset.tagIdx, 10), 1);
renderConnections();
renderOverviewRef();
queueSave();
});
});
const commitTagAdd = (connId, field, inputEl) => {
const raw = inputEl.value.trim().replace(/,$/, '').trim();
if (!raw) return;
const conn = data.connections.find((x) => x.id === connId);
if (!conn[field]) conn[field] = [];
// Reuse the spelling already in use elsewhere, so typing "sporty" when
// "Sporty" exists doesn't create a second tag that groups separately in
// Overview. Whatever was entered first wins.
const canonical = existingTagValues(field)
.find((v) => v.toLowerCase() === raw.toLowerCase()) || raw;
if (conn[field].some((v) => String(v).trim().toLowerCase() === canonical.toLowerCase())) {
inputEl.value = '';
return;
}
conn[field].push(canonical);
renderConnections();
renderOverviewRef();
queueSave();
};
list.querySelectorAll('[data-tag-add]').forEach((input) => {
input.addEventListener('keydown', (e) => {
if (e.key === 'Enter' || e.key === ',') {
e.preventDefault();
commitTagAdd(input.dataset.tagAdd, input.dataset.tagField, input);
}
});
});
list.querySelectorAll('[data-tag-add-btn]').forEach((btn) => {
btn.addEventListener('click', () => {
const input = list.querySelector(`[data-tag-add="${btn.dataset.tagAddBtn}"][data-tag-field="${btn.dataset.tagAddBtnField}"]`);
if (input) commitTagAdd(btn.dataset.tagAddBtn, btn.dataset.tagAddBtnField, input);
});
});
list.querySelectorAll('[data-todo-toggle]').forEach((cb) => {
cb.addEventListener('change', () => {
setTodoDone(cb.dataset.todoToggle, cb.dataset.todoId, cb.checked);
renderConnections();
});
});
list.querySelectorAll('[data-todo-remove]').forEach((el) => {
el.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === el.dataset.todoRemove);
conn.todos = conn.todos.filter((t) => t.id !== el.dataset.todoId);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-todo-add]').forEach((btn) => {
const fire = () => {
const input = list.querySelector(`[data-todo-input="${btn.dataset.todoAdd}"]`);
const val = input.value.trim();
if (!val) return;
const conn = data.connections.find((x) => x.id === btn.dataset.todoAdd);
if (!conn.todos) conn.todos = [];
conn.todos.push({ id: uid(), text: val, done: false });
renderConnections();
queueSave();
};
btn.addEventListener('click', fire);
});
list.querySelectorAll('[data-todo-input]').forEach((input) => {
input.addEventListener('keydown', (e) => {
if (e.key === 'Enter') {
e.preventDefault();
list.querySelector(`[data-todo-add="${input.dataset.todoInput}"]`).click();
}
});
});
// Sizes and owned items: same shape of handler as the identity rows
// below -- edit in place on change, add/remove re-render. Both re-render
// on add/remove (not on edit) so typing isn't interrupted mid-field.
list.querySelectorAll('[data-size-field]').forEach((el) => {
el.addEventListener('change', () => {
const conn = data.connections.find((x) => x.id === el.dataset.conn);
const row = conn && (conn.sizes || []).find((s) => s.id === el.dataset.sizeId);
if (!row) return;
row[el.dataset.sizeField] = el.value.trim();
queueSave();
});
});
// Same pick-chip pattern as Drinking/Smoking above, keyed by size-row
// id rather than connection id since a card has several rows. Clicking
// the active pill again clears it, which is how the other pickers behave.
list.querySelectorAll('[data-size-pick] [data-pick-value]').forEach((pill) => {
pill.addEventListener('click', () => {
const rowId = pill.closest('[data-size-pick]').dataset.sizePick;
const row = data.connections.flatMap((c) => c.sizes || []).find((s) => s.id === rowId);
if (!row) return;
const field = pill.dataset.pickField;
row[field] = row[field] === pill.dataset.pickValue ? '' : pill.dataset.pickValue;
queueSave();
renderConnections();
});
});
list.querySelectorAll('[data-size-pick] [data-pick-add]').forEach((input) => {
input.addEventListener('change', () => {
const value = input.value.trim();
if (!value) return;
const rowId = input.closest('[data-size-pick]').dataset.sizePick;
const row = data.connections.flatMap((c) => c.sizes || []).find((s) => s.id === rowId);
if (!row) return;
row[input.dataset.pickAdd] = value;
queueSave();
renderConnections();
});
});
list.querySelectorAll('[data-size-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === btn.dataset.sizeAdd);
if (!conn) return;
conn.sizes.push({ id: uid(), retailer: '', category: '', usual: '', backup: '', backup2: '', notes: '' });
queueSave();
renderConnections();
});
});
list.querySelectorAll('[data-size-remove]').forEach((el) => {
el.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === el.dataset.sizeRemove);
if (!conn) return;
conn.sizes = conn.sizes.filter((s) => s.id !== el.dataset.sizeId);
queueSave();
renderConnections();
});
});
list.querySelectorAll("[data-owned-field]").forEach((el) => {
el.addEventListener("change", () => {
const row = data.inventory.find((o) => o.id === el.dataset.ownedId);
if (!row) return;
row[el.dataset.ownedField] = el.value.trim();
queueSave();
});
});
list.querySelectorAll('[data-owned-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === btn.dataset.ownedAdd);
if (!conn) return;
data.inventory.push({ id: uid(), brand: '', style: '', piece: '', size: '', colour: '', holderId: conn.id, acquiredAt: todayStr(), fromTaskId: '', notes: '' });
queueSave();
renderConnections();
});
});
// "Take back" is the case this whole model exists for: the relationship
// ended, the garment didn't. It becomes unassigned inventory, still
// searchable by size for whoever it might fit next.
list.querySelectorAll('[data-owned-unassign]').forEach((btn) => {
btn.addEventListener('click', () => {
const row = data.inventory.find((o) => o.id === btn.dataset.ownedUnassign);
if (!row) return;
row.holderId = '';
queueSave();
renderConnections();
});
});
list.querySelectorAll('[data-owned-remove]').forEach((el) => {
el.addEventListener('click', () => {
if (!confirm("Remove this owned item? This can't be undone.")) return;
data.inventory = data.inventory.filter((o) => o.id !== el.dataset.ownedRemove);
queueSave();
renderConnections();
});
});
// Same navigation the Shopping tab's own row click uses, so a want
// opens the same way wherever it's clicked from.
list.querySelectorAll('[data-want-open]').forEach((el) => {
el.addEventListener('click', () => {
switchTab('tasks');
revealTask(el.dataset.wantOpen, { returnTo: 'dating' });
});
});
list.querySelectorAll('[data-owned-open-task]').forEach((el) => {
el.addEventListener('click', () => {
switchTab('tasks');
revealTask(el.dataset.ownedOpenTask);
});
});
list.querySelectorAll('[data-identity-field]').forEach((el) => {
el.addEventListener('change', () => {
const conn = data.connections.find((x) => x.id === el.dataset.conn);
if (!conn) return;
const row = (conn.identities || []).find((r) => r.id === el.dataset.identityId);
if (!row) return;
row[el.dataset.identityField] = el.value;
queueSave();
});
});
list.querySelectorAll('[data-identity-remove]').forEach((el) => {
el.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === el.dataset.identityRemove);
if (!conn) return;
const row = (conn.identities || []).find((r) => r.id === el.dataset.identityId);
// A row can carry its own chat transcript now -- removing it is exactly
// the kind of silent, unrecoverable loss this whole fix exists to
// prevent, so it gets one explicit confirmation instead of a plain
// click-to-delete like an empty row.
if (row && String(row.chatLog || '').trim() && !confirm(`This identity has a saved chat history (${row.chatLog.split('\n').filter(Boolean).length} lines). Remove it and lose that history?`)) return;
conn.identities = (conn.identities || []).filter((r) => r.id !== el.dataset.identityId);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-identity-add]').forEach((btn) => {
btn.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === btn.dataset.identityAdd);
if (!conn) return;
if (!Array.isArray(conn.identities)) conn.identities = [];
conn.identities.push({ id: uid(), platform: 'Tinder', handle: '', matchId: '', chatLog: '' });
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-photo-remove]').forEach((el) => {
el.addEventListener('click', async () => {
const conn = data.connections.find((x) => x.id === el.dataset.photoRemove);
const idx = parseInt(el.dataset.photoIdx, 10);
if (!conn || !confirm(`Delete this photo of ${conn.name}? The stored file is removed and can't be brought back.`)) return;
const [removedId] = conn.photoIds.splice(idx, 1);
if (conn.photoId === removedId) conn.photoId = conn.photoIds[0] || null;
if (removedId) await photoDelete(removedId);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-video-remove]').forEach((el) => {
el.addEventListener('click', async () => {
const conn = data.connections.find((x) => x.id === el.dataset.videoRemove);
if (!conn || !Array.isArray(conn.videoIds)) return;
if (!confirm(`Delete this video of ${conn.name}? The stored file is removed and can't be brought back.`)) return;
const [removedId] = conn.videoIds.splice(parseInt(el.dataset.videoIdx, 10), 1);
if (removedId) { try { await photoDelete(removedId); } catch (e) { /* already gone */ } }
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-album-remove]').forEach((el) => {
el.addEventListener('click', () => {
const conn = data.connections.find((x) => x.id === el.dataset.albumRemove);
if (!conn) return;
// Unlinks here only — the album itself stays in Google Photos.
conn.photoAlbums.splice(parseInt(el.dataset.albumIdx, 10), 1);
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-view-photo]').forEach((el) => {
el.addEventListener('click', async () => {
const url = await photoUrl(el.dataset.viewPhoto);
if (url) openLightbox(url);
});
});
list.querySelectorAll('[data-set-cover]').forEach((btn) => {
btn.addEventListener('click', (e) => {
e.preventDefault();
e.stopPropagation();
const conn = data.connections.find((x) => x.id === btn.dataset.setCover);
if (!conn) return;
conn.photoId = btn.dataset.setCoverId;
renderConnections();
queueSave();
});
});
// Wired identically for both Notes and Chat history previews -- a city or
// nationality mentioned mid-conversation is exactly as worth a click-to-add
// as one mentioned in Notes, and this was the one place that treatment
// hadn't reached (see chatTranscriptHtml() in utils.js, which now runs the
// same highlightFlagValues() pass Notes always has). data-tinder-city
// stays its own attribute (pre-dates the generic mechanism, and City's
// mapping is fixed); data-tinder-add-label/-value is the generic one
// highlightFlagValues() now also uses for country/nationality hits.
const ADD_LABEL_TO_FIELD = { Nationality: 'nationality' };
['.tinder-notes-preview', '.tinder-chat-block'].forEach((scope) => {
list.querySelectorAll(`${scope} [data-tinder-city]`).forEach((hit) => {
hit.addEventListener('click', () => {
const row = hit.closest('[data-conn-row]');
const conn = data.connections.find((x) => x.id === row?.dataset.connRow);
if (!conn) return;
if (!Array.isArray(conn.location)) conn.location = [];
unionInto(conn.location, [hit.dataset.tinderCity]);
renderConnections();
renderOverviewRef();
queueSave();
});
});
list.querySelectorAll(`${scope} [data-tinder-add-label]`).forEach((hit) => {
hit.addEventListener('click', () => {
const field = ADD_LABEL_TO_FIELD[hit.dataset.tinderAddLabel];
if (!field) return;
const row = hit.closest('[data-conn-row]');
const conn = data.connections.find((x) => x.id === row?.dataset.connRow);
if (!conn) return;
if (!Array.isArray(conn[field])) conn[field] = [];
unionInto(conn[field], [hit.dataset.tinderAddValue]);
renderConnections();
renderOverviewRef();
queueSave();
});
});
});
list.querySelectorAll('[data-photo-add]').forEach((input) => {
input.addEventListener('change', async (e) => {
const conn = data.connections.find((x) => x.id === input.dataset.photoAdd);
if (!conn.photoIds) conn.photoIds = [];
const files = Array.from(e.target.files).slice(0, 12 - conn.photoIds.length);
for (const file of files) {
try {
const blob = await resizeImageToBlob(file, 900, 0.85);
const id = await storePhoto(blob);
conn.photoIds.push(id);
if (!conn.photoId) conn.photoId = id;
} catch (err) { /* skip unreadable file */ }
}
renderConnections();
queueSave();
});
});
list.querySelectorAll('[data-conn-details]').forEach((el) => {
el.addEventListener('toggle', () => {
const id = el.dataset.connDetails;
const wasOpen = expandedConnections.has(id);
if (el.open) expandedConnections.add(id);
else expandedConnections.delete(id);
// Opening (not closing) needs a targeted re-render: connectionCardHtml
// skips the chat history entirely while collapsed (see its own comment),
// so the lightweight placeholder needs swapping for the real transcript
// now that it's actually visible. Closing doesn't need this -- the
// content already there just becomes hidden again by the browser: no
// need to tear it down and rebuild the (cheap) placeholder in its place.
// Scoped to this one card, not a full renderConnections(), so opening
// one connection's Details among 300+ search results doesn't pay to
// rebuild every other card too.
if (el.open && !wasOpen) {
const card = el.closest('.match-card');
const conn = data.connections.find((x) => x.id === id);
if (card && conn) {
const cityMap = knownCityMap(data.connections);
const matcher = buildFlagMatcher(data.flagRules, cityMap);
card.outerHTML = connectionCardHtml(conn, cityMap, matcher);
const fresh = list.querySelector(`[data-conn-row="${CSS.escape(id)}"]`);
if (fresh) {
hydratePhotoBackgrounds(fresh);
flagLowResThumbnails(fresh);
bindConnectionEvents(fresh);
}
}
}
});
});
list.querySelectorAll('[data-parse-profile]').forEach((input) => {
input.addEventListener('change', async (e) => {
const files = Array.from(e.target.files);
e.target.value = '';
if (!files.length) return;
await applyDirectProfileUpload(files, input.dataset.parseProfile);
});
});
list.querySelectorAll('[data-replace-photo]').forEach((input) => {
input.addEventListener('change', async (e) => {
const file = e.target.files[0];
e.target.value = '';
if (!file) return;
await replacePhotoInPlace(input.dataset.replacePhoto, parseInt(input.dataset.replaceIdx, 10), file);
});
});
}

// Settings -> "rating categories": add/remove which detailed star ratings
// exist at all. Mirrors the task-contexts editor's tag-chip pattern.
// Renaming isn't offered — unlike a task context (just a label on a task), a
// rating category's `field` key is where real per-person data lives, and
// there's no safe way to rename in place without either orphaning existing
// ratings or silently merging two categories' data together.
// All distinct values ever seen for this field across every connection,
// most common first, with whether any occurrence carried Tinder's own
// "(shared)" marker (see the console snippet) -- used to pre-colour a
// value green in the picker below, since a shared interest is a free,
// positive signal that didn't need a judgement call.
function collectFieldValues(field) {
const def = FLAG_FIELD_DEFS.find((d) => d.field === field);
if (!def) return [];
const counts = new Map(); // lowercase canonical value -> {label, count, wasShared}
data.connections.forEach((c) => {
(def.getValue(c) || []).forEach((raw) => {
const canonical = stripSharedSuffix(raw);
if (!canonical) return;
const key = canonical.toLowerCase();
const wasShared = /\(shared\)\s*$/i.test(String(raw));
const existing = counts.get(key);
if (existing) { existing.count++; if (wasShared) existing.wasShared = true; }
else counts.set(key, { label: canonical, count: 1, wasShared });
});
});
return [...counts.values()].sort((a, b) => b.count - a.count);
}

// A tedious comma-separated text box is a bad way to colour a field with
// dozens of real-world values (Interests especially) -- this picker shows
// every value actually seen across your connections instead, so setting
// up Interests colours is "click the ones that matter" rather than typing
// out and misspelling values from memory. Click cycles a chip through
// green -> amber -> red -> none; Save writes straight into the field's
// flagRules entry (creating one if it didn't exist yet), so it stays the
// exact same rule the plain text boxes edit -- either UI reflects the other.
let tagPickerState = null; // { field, values, colors: Map<lowercase, color|null> }
const TAG_PICKER_CYCLE = [null, 'green', 'amber', 'red'];

function openTagColorPicker(field) {
const def = FLAG_FIELD_DEFS.find((d) => d.field === field);
if (!def) return;
const rule = data.flagRules.find((r) => r.field === field);
const values = collectFieldValues(field);
const colors = new Map();
values.forEach((v) => {
let color = null;
if (rule) {
if ((rule.red || []).some((x) => stripSharedSuffix(x).toLowerCase() === v.label.toLowerCase())) color = 'red';
else if ((rule.amber || []).some((x) => stripSharedSuffix(x).toLowerCase() === v.label.toLowerCase())) color = 'amber';
else if ((rule.green || []).some((x) => stripSharedSuffix(x).toLowerCase() === v.label.toLowerCase())) color = 'green';
}
if (!color && v.wasShared) color = 'green';
colors.set(v.label.toLowerCase(), color);
});
tagPickerState = { field, values, colors };
renderTagColorPicker();
}

function closeTagColorPicker() {
tagPickerState = null;
const box = document.getElementById('tag-color-picker');
if (box) box.remove();
}

function renderTagColorPicker() {
let box = document.getElementById('tag-color-picker');
if (!box) {
box = document.createElement('div');
box.id = 'tag-color-picker';
box.className = 'cook-overlay';
document.body.appendChild(box);
}
if (!tagPickerState) { box.remove(); return; }
const { field, values, colors } = tagPickerState;
const def = FLAG_FIELD_DEFS.find((d) => d.field === field);
const anyShared = values.some((v) => v.wasShared);
box.innerHTML = `<div class="cook-sheet">
<div class="cook-head"><h2>${escapeHtml(def.label)} colours</h2><button class="sync-btn sm inline" type="button" id="tag-picker-close">&times;</button></div>
<div class="cook-body">
${values.length ? `<div class="settings-note" style="margin:0 0 10px;">Click a tag to cycle green &rarr; amber &rarr; red &rarr; none. Sorted by how often it comes up.${anyShared ? " Shared interests (Tinder's own marker) start green." : ''}</div>
<div class="tag-picker-grid">${values.map((v) => {
const key = v.label.toLowerCase();
const color = colors.get(key);
return `<button type="button" class="tag-picker-chip${color ? ' tag-picker-' + color : ''}" data-tag-picker-key="${escapeHtml(key)}" title="${v.count} connection${v.count === 1 ? '' : 's'}${v.wasShared ? ' · shared with you' : ''}">${escapeHtml(v.label)}</button>`;
}).join('')}</div>`
: '<div class="empty">No values on file yet for this field.</div>'}
</div>
<div class="cook-foot" style="display:flex;gap:8px;justify-content:flex-end;">
<button class="sync-btn" type="button" id="tag-picker-cancel">Cancel</button>
<button class="add-btn" type="button" id="tag-picker-save">Save</button>
</div>
</div>`;
bindBackdropClose(box, closeTagColorPicker);
document.getElementById('tag-picker-close').addEventListener('click', closeTagColorPicker);
document.getElementById('tag-picker-cancel').addEventListener('click', closeTagColorPicker);
box.querySelectorAll('[data-tag-picker-key]').forEach((chip) => {
chip.addEventListener('click', () => {
const key = chip.dataset.tagPickerKey;
const idx = TAG_PICKER_CYCLE.indexOf(tagPickerState.colors.get(key));
tagPickerState.colors.set(key, TAG_PICKER_CYCLE[(idx + 1) % TAG_PICKER_CYCLE.length]);
renderTagColorPicker();
});
});
document.getElementById('tag-picker-save').addEventListener('click', () => {
let rule = data.flagRules.find((r) => r.field === field);
if (!rule) { rule = { id: uid(), field, green: [], amber: [], red: [] }; data.flagRules.push(rule); }
rule.green = []; rule.amber = []; rule.red = [];
tagPickerState.colors.forEach((color, key) => {
if (!color) return;
const v = tagPickerState.values.find((x) => x.label.toLowerCase() === key);
rule[color].push(v ? v.label : key);
});
closeTagColorPicker();
initFlagRulesSettings();
renderConnections();
queueSave();
});
}

function flagRuleRowHtml(rule) {
const def = FLAG_FIELD_DEFS.find((d) => d.field === rule.field);
if (!def) return '';
// All four bounds, not just greenMax/redMin -- thresholdColor() in
// state.js has supported both directions (short-is-good like Distance,
// tall-is-good like Height) since the Height rule was added, but this
// form was never updated to match, so a rule using greenMin/redMax (like
// the seeded Height default) showed as two blank boxes with no way to
// see or edit its actual values. Confirmed live.
const inputs = def.kind === 'number'
? `<input type="number" class="mini" data-flag-bound="greenMin" data-flag-rule="${rule.id}" value="${rule.greenMin ?? ''}" placeholder="Green &ge;">`
+ `<input type="number" class="mini" data-flag-bound="greenMax" data-flag-rule="${rule.id}" value="${rule.greenMax ?? ''}" placeholder="Green &le;">`
+ `<input type="number" class="mini" data-flag-bound="redMin" data-flag-rule="${rule.id}" value="${rule.redMin ?? ''}" placeholder="Red &ge;">`
+ `<input type="number" class="mini" data-flag-bound="redMax" data-flag-rule="${rule.id}" value="${rule.redMax ?? ''}" placeholder="Red &le;">`
: `<input type="text" autocomplete="off" data-flag-list="green" data-flag-rule="${rule.id}" value="${escapeHtml((rule.green || []).join(', '))}" placeholder="Green values, comma separated">`
+ `<input type="text" autocomplete="off" data-flag-list="amber" data-flag-rule="${rule.id}" value="${escapeHtml((rule.amber || []).join(', '))}" placeholder="Amber values, comma separated">`
+ `<input type="text" autocomplete="off" data-flag-list="red" data-flag-rule="${rule.id}" value="${escapeHtml((rule.red || []).join(', '))}" placeholder="Red values, comma separated">`
+ `<button type="button" class="sync-btn sm inline" data-tag-picker-open="${escapeHtml(rule.field)}">Pick tags&hellip;</button>`;
return `<div class="flag-rule-row">
<strong>${escapeHtml(def.label)}</strong>
${inputs}
<span class="tag-x" data-del-flag-rule="${rule.id}">&times;</span>
</div>`;
}

// Settings -> "Red/amber/green flags": a generic rule per field, either a
// numeric threshold (Distance, Age) or a value list (everything else,
// including the TAG_FIELDS chip lists) -- see computeFlags()/
// FLAG_FIELD_DEFS in state.js for how a rule actually gets evaluated.
function initFlagRulesSettings() {
const el = document.getElementById('flag-rules-list');
if (!el) return;

function render() {
if (!Array.isArray(data.flagRules)) data.flagRules = [];
const addOptions = FLAG_FIELD_DEFS.map((d) => `<option value="${escapeHtml(d.field)}">${escapeHtml(d.label)}</option>`).join('');
el.innerHTML = data.flagRules.map(flagRuleRowHtml).join('')
+ `<div class="flag-rule-row"><select id="new-flag-rule-field">${addOptions}</select><button class="sync-btn sm inline" type="button" id="add-flag-rule-btn">+ Add rule</button></div>`;

el.querySelectorAll('[data-del-flag-rule]').forEach((x) => {
x.addEventListener('click', () => {
data.flagRules = data.flagRules.filter((r) => r.id !== x.dataset.delFlagRule);
render();
renderConnections();
queueSave();
});
});
el.querySelectorAll('[data-flag-bound]').forEach((input) => {
input.addEventListener('change', () => {
const rule = data.flagRules.find((r) => r.id === input.dataset.flagRule);
if (!rule) return;
const v = input.value.trim();
rule[input.dataset.flagBound] = v === '' ? null : parseFloat(v);
renderConnections();
queueSave();
});
});
el.querySelectorAll('[data-flag-list]').forEach((input) => {
input.addEventListener('change', () => {
const rule = data.flagRules.find((r) => r.id === input.dataset.flagRule);
if (!rule) return;
rule[input.dataset.flagList] = input.value.split(',').map((s) => s.trim()).filter(Boolean);
renderConnections();
queueSave();
});
});
el.querySelectorAll('[data-tag-picker-open]').forEach((btn) => {
btn.addEventListener('click', () => openTagColorPicker(btn.dataset.tagPickerOpen));
});
const addBtn = document.getElementById('add-flag-rule-btn');
if (addBtn) addBtn.addEventListener('click', () => {
const field = document.getElementById('new-flag-rule-field').value;
const def = FLAG_FIELD_DEFS.find((d) => d.field === field);
if (!def) return;
data.flagRules.push(def.kind === 'number'
? { id: uid(), field, greenMax: null, redMin: null }
: { id: uid(), field, green: [], amber: [], red: [] });
render();
queueSave();
});
}
render();
}

function initRatingCategoriesSettings() {
const el = document.getElementById('rating-categories-list');
if (!el) return;

function render() {
const taken = new Set(data.ratingCategories.map((c) => c.field));
el.innerHTML = data.ratingCategories.map((c) => `<span class="tag-chip">${escapeHtml(c.label)}<span class="tag-x" data-del-rating-cat="${escapeHtml(c.field)}">&times;</span></span>`).join('')
+ '<input type="text" autocomplete="off" class="tag-add-input" id="new-rating-cat-input" placeholder="+ add rating">';

el.querySelectorAll('[data-del-rating-cat]').forEach((x) => {
x.addEventListener('click', () => {
const field = x.dataset.delRatingCat;
const cat = data.ratingCategories.find((c) => c.field === field);
if (!cat) return;
const ratedCount = data.connections.filter((c) => c.ratings && c.ratings[field]).length;
const warning = ratedCount
? `Remove "${cat.label}"? ${ratedCount} connection${ratedCount === 1 ? ' has' : 's have'} a rating under it — those ratings are lost, not just hidden.`
: `Remove "${cat.label}"? Nobody has been rated under it yet.`;
if (!confirm(warning)) return;
data.ratingCategories = data.ratingCategories.filter((c) => c.field !== field);
data.connections.forEach((c) => { if (c.ratings) delete c.ratings[field]; });
render();
renderConnections();
queueSave();
});
});

const input = el.querySelector('#new-rating-cat-input');
input.addEventListener('keydown', (e) => {
if (e.key !== 'Enter') return;
e.preventDefault();
const label = input.value.trim();
if (!label || data.ratingCategories.some((c) => c.label.toLowerCase() === label.toLowerCase())) { input.value = ''; return; }
data.ratingCategories.push({ field: slugifyField(label, taken), label });
render();
renderConnections();
queueSave();
});
}
render();
}

function initConnectionForm() {
bindConnPickers();
fillAppSelect('conn-app-input');
fillAppSelect('import-app-input', 'Auto-detect from filename&hellip;');
bindForm('connection-form', () => {
const nameInput = document.getElementById('conn-name-input');
const appInput = document.getElementById('conn-app-input');
const name = nameInput.value.trim();
if (!name) return;
const newId = uid();
data.connections.push(blankConnection({ id: newId, name, app: appInput.value, lastContact: todayStr() }));
nameInput.value = '';
renderConnections();
renderOverviewRef();
queueSave();
setTimeout(() => scrollAndFlash(`[data-conn-row="${newId}"]`), 50);
});

document.getElementById('conn-needs-attention-btn').addEventListener('click', () => {
if (idFilter && idFilter.label === 'Needs attention') { clearFilters(); return; }
filterByIds(needsAttentionIds(), 'Needs attention');
});
document.getElementById('conn-thin-profiles-btn').addEventListener('click', () => {
if (idFilter && idFilter.label === 'Thin profiles') { clearFilters(); return; }
filterByIds(thinProfileIds(), 'Thin profiles');
});
document.getElementById('conn-priority-btn').addEventListener('click', () => {
if (idFilter && idFilter.label === 'Priority') { clearFilters(); return; }
filterByIds(data.connections.filter(isPriorityConnection).map((c) => c.id), 'Priority');
});
document.getElementById('conn-due-btn').addEventListener('click', () => {
if (idFilter && idFilter.label === 'Due') { clearFilters(); return; }
filterByIds(dueConnectionIds(), 'Due');
});
document.getElementById('conn-show-archived-btn').addEventListener('click', () => {
showArchivedFaded = !showArchivedFaded;
setLocalSetting('showArchivedFaded', showArchivedFaded);
renderConnections();
});
document.getElementById('merge-admin-btn').addEventListener('click', () => {
const status = document.getElementById('merge-admin-status');
const target = data.connections.find((x) => x.id === document.getElementById('merge-target-input').value);
const source = data.connections.find((x) => x.id === document.getElementById('merge-source-input').value);
if (!target || !source) { status.textContent = 'Pick both a profile to keep and one to merge in.'; return; }
if (target.id === source.id) { status.textContent = "Can't merge a profile into itself."; return; }
if (!confirm(`Merge "${source.name}" into "${target.name}"?\n\nEverything from "${source.name}" — photos, notes, ratings, tags, to-dos — is folded in, keeping "${target.name}"'s values wherever both have one. "${source.name}" is then removed.\n\nThis can't be undone.`)) return;
mergeConnectionInto(target, source);
data.connections = data.connections.filter((x) => x.id !== source.id);
status.innerHTML = `Merged "${escapeHtml(source.name)}" into ${connectionChipHtml(target)}.`;
hydratePhotoBackgrounds(status);
renderConnections();
renderOverviewRef();
queueSave();
});
document.getElementById('dup-find-btn').addEventListener('click', () => {
dupRoot = null;
dupCandidates = findDuplicateCandidates();
dupCompareOpen = null;
dupDismissed.clear();
renderDupFinder();
});
document.getElementById('conn-attention-task-btn').addEventListener('click', async (e) => {
if (e.target.dataset.gotoTask) {
const { switchTab } = await import('../tabs.js');
switchTab('tasks');
revealTask(e.target.dataset.gotoTask);
return;
}
if (e.target.dataset.captureAttentionTask) {
const n = needsAttentionIds().length;
captureTask({
title: `Ask ${n} connection${n === 1 ? '' : 's'} the outstanding questions`,
notes: 'Open the "Needs attention" filter on the Contacts tab and work through the list — each card shows what to ask or check.',
source: ATTENTION_TASK_SOURCE,
link: '#dating',
});
renderConnections();
}
});
initReachOutSettings();
document.getElementById('conn-backlog-review-btn').addEventListener('click', () => {
const candidates = data.connections.filter((c) => c.stage !== 'Backlog review' && !isDormantStage(c.stage) && !isTravelPaused(c) && daysSince(c.lastContact) >= 180);
if (!candidates.length) {
// "Nobody qualifies" reads as "you have no stale matches" -- but this
// only ever looks at people NOT already in Backlog review (so a repeat
// click doesn't re-flag the same people every time), so the far more
// common reason for zero is that everyone currently 180+ days stale is
// already sitting there from an earlier run. Distinguish the two rather
// than showing one message for both. Confirmed live: reported as
// confusing when a connections list already had plenty in that stage.
const alreadyThere = data.connections.filter((c) => c.stage === 'Backlog review' && daysSince(c.lastContact) >= 180).length;
renderBacklogStatus(alreadyThere
? `No NEW connections crossed 180 days since last contact — ${alreadyThere} already in "Backlog review" are still that stale, if you want to review them.`
: 'Nobody is 180+ days since last contact right now (outside Faded/Archived/FriendZone/Got Away/travel-paused).');
return;
}
const names = candidates.slice(0, 15).map((c) => `• ${c.name} (${daysSince(c.lastContact)}d)`).join('\n');
const more = candidates.length > 15 ? `\n…and ${candidates.length - 15} more` : '';
if (!confirm(`Move ${candidates.length} connection${candidates.length === 1 ? '' : 's'} (180+ days since last contact) to "Backlog review"?\n\n${names}${more}\n\nYou can undo this straight afterwards.`)) return;
data.prefs.lastBacklogMove = { at: todayStr(), moved: candidates.map((c) => ({ id: c.id, from: c.stage })) };
candidates.forEach((c) => { c.stage = 'Backlog review'; });
renderBacklogStatus(`Moved ${candidates.length} to "Backlog review".`);
renderConnections();
renderOverviewRef();
queueSave();
});
document.getElementById('conn-search').addEventListener('input', (e) => {
connectionSearchTerm = e.target.value;
// Typing a search is an implicit "forget the None filter" — leaving both
// active would show a filtered subset with no indication why.
emptyFieldFilter = null;
// Debounced: a full render (every visible card's chat/tags/highlighting
// rebuilt) is real work even after the per-line matcher fix below, so
// firing it on every single keystroke rather than once you pause typing
// is wasted work piling up behind whatever's currently mid-render.
clearTimeout(searchDebounceTimer);
searchDebounceTimer = setTimeout(renderConnections, 150);
});
document.getElementById('conn-sort-primary').addEventListener('change', (e) => {
connectionSortPrimary = e.target.value;
renderConnections();
});
document.getElementById('conn-sort-secondary').addEventListener('change', (e) => {
connectionSortSecondary = e.target.value;
renderConnections();
});

initImport();
}

// ---- Screenshot import ----
//
// PUSH/PULL CONSISTENCY: this section is the PULL side (Dating admin's
// own file-picker buttons -- a deliberate upload) of every screenshot
// import capability; captureinbox.js is the PUSH side (files arriving via
// Android's share sheet). The extraction functions here (importMatches
// ListFile, importProfileScreenshotFile, importProfileWithPhotosFile) are
// the SAME ones both sides call -- Dating admin calls them directly,
// Capture Inbox calls them through extractDatingScreenshot's cascade --
// so a fix or capability added to one of these functions reaches both
// sides for free. The decision about WHICH files to pass them (e.g.
// "these several screenshots are one profile, combine them") is answered
// by ONE shared function both sides call -- screenshotsLookCombinable in
// utils.js, used below by the "Selected files are one profile, in
// pieces" checkbox's auto-detect fallback AND by extractDatingScreenshot
// for push. That decision used to be duplicated as near-identical inline
// glue in both places instead (caught directly, not guessed at, when the
// user asked "common piece of logic?" and it turned out not to be) --
// when extending this decision with a new signal, add it inside
// screenshotsLookCombinable itself, not in a caller.
async function withImportStatus(statusEl, fn) {
try {
await fn();
} catch (err) {
console.error('Screenshot import failed:', err);
if (err instanceof MissingKeyError) {
statusEl.innerHTML = `Add an Anthropic API key in ${MISSING_KEY_LINK_HTML} first.`;
} else {
statusEl.textContent = `Couldn't read that screenshot: ${err.message || err}`;
}
}
}

function existingMatchCaption(m) {
const parts = [];
if (m.app) parts.push(m.app);
parts.push(m.lastContact ? `contacted ${daysSince(m.lastContact)}d ago` : 'never contacted');
return parts.join(' · ');
}

// Wraps avatarHtml with a click-to-zoom hook (same [data-view-photo] +
// openLightbox pattern the main connections list already uses) -- only
// when there's an actual photo to zoom into, since a blank initials
// circle has nothing to show.
function zoomableAvatarHtml(photoId, name, sizeClass) {
const html = avatarHtml(photoId, name, sizeClass);
if (!photoId) return html;
return `<span class="zoomable-avatar" data-view-photo="${escapeHtml(photoId)}">${html}</span>`;
}

// Ranks existing connections as candidates for "is this the same person".
// Two tiers, scored so exact/alias matches always outrank loose ones
// rather than needing to be kept in separate lists:
//  - 100: name (or a recorded "also known as") matches exactly, or the
//    extracted name is a bare first name that's a prefix of a fuller
//    stored name (a screenshot rarely has a surname).
//  - 40 minus 10 per edit: small spelling/transliteration drift on the
//    first name alone (e.g. Bumble's "Alena" vs a Ukrainian-convention
//    "Alona" for the same Cyrillic name) -- same tolerance already
//    proven in googlecontacts.js's widerNameCandidates.
// +20 if the connection is already tracked on this same platform (its
// primary app, or a recorded identity row for it) -- the user's own
// ranking ask: a same-platform exact match should beat a cross-platform
// one. Capped to the 5 closest total, same shape as widerNameCandidates,
// so a large connections list can't flood the review card the way an
// uncapped edit-distance pass once did (26 "matches" for one name).
function candidateExistingMatches(cand, app) {
const candKey = nameKey(cand.name);
if (!candKey) return [];
const candFirst = candKey.split(' ')[0];
const appKey = String(app || '').trim().toLowerCase();
const scored = [];
data.connections.forEach((c) => {
const cKey = nameKey(c.name);
let tier = 0; let viaAlias = '';
if (cKey && (cKey === candKey || cKey.startsWith(candKey + ' ') || candKey.startsWith(cKey + ' '))) {
tier = 100;
} else {
const aliasHit = (c.aliases || []).find((a) => nameKey(a) === candKey);
if (aliasHit) { tier = 100; viaAlias = aliasHit; }
}
if (!tier && candFirst.length >= 4) {
const cFirst = cKey.split(' ')[0];
if (cFirst.length >= 4) {
const d = editDistance(candFirst, cFirst, 2);
if (d <= 2) tier = 40 - d * 10;
}
}
if (!tier) return;
const samePlatform = !!appKey && (String(c.app || '').toLowerCase() === appKey
|| (c.identities || []).some((i) => String(i.platform || '').toLowerCase() === appKey));
// A screenshot carries no match id of its own to compare against (unlike
// tinderimport.js's own JSON-paste flow, which flags a real id conflict
// via matchCandidates()'s `conflict` field) -- but a candidate ALREADY
// confirmed via a Tinder match id is still worth a caution here, not
// left silent: a same-name guess from a screenshot is much weaker
// evidence than the id-based confirmation already on file, so re-
// matching this candidate risks overwriting a settled identity with a
// look-alike's data.
scored.push({ c, score: tier + (samePlatform ? 20 : 0), viaAlias, samePlatform, hasConfirmedId: !!c.tinderMatchId });
});
return scored
.sort((a, b) => b.score - a.score || String(b.c.createdAt || '').localeCompare(String(a.c.createdAt || '')))
.slice(0, 5);
}

// photoId is already a durably-stored photo by the time this renders (see
// queuePendingImport) -- same avatarHtml() every existing-connection avatar
// on this page already uses, rather than the special ObjectURL-from-Blob
// hydration the old ephemeral review list needed before photos were saved
// this early.
//
// Every option -- each possible match, "pick a different connection",
// "add as new", "skip" -- is one radio in a single visible list rather
// than hidden inside a <select>, so the photo, name and decision for a
// candidate all sit in the same row instead of the avatar strip and the
// dropdown text needing to be cross-referenced by eye. The new profile
// itself is shown first, since that's what's actually being decided on.
function candidateRowHtml(pendingId, idx, name, age, matches, extraDetail, photoId) {
const groupName = `decision-${pendingId}-${idx}`;
if (matches && matches.length > 0) {
const matchOptions = matches.map((m) => `
<label class="pending-option">
<input type="radio" name="${groupName}" value="update:${m.c.id}" data-decision="${idx}">
${zoomableAvatarHtml(m.c.photoId, m.c.name, 'sm')}
<span class="pending-option-info">
<strong>${escapeHtml(m.c.name)}</strong>
<span class="compare-caption">${escapeHtml(existingMatchCaption(m.c))}${m.viaAlias ? ` &middot; also known as "${escapeHtml(m.viaAlias)}"` : ''}${m.samePlatform ? ' &middot; same platform' : ''}</span>
${m.hasConfirmedId ? `<span class="compare-warning" title="Tinder match id on file: ${escapeHtml(m.c.tinderMatchId)}">Already confirmed via a Tinder match id &mdash; a name/photo guess here could be a different person</span>` : ''}
</span>
</label>`).join('');
const tag = matches.length > 1 ? `${matches.length} possible matches` : '1 possible match';
return `<div class="candidate-row ambiguous" data-idx="${idx}">
<div class="pending-new">
${zoomableAvatarHtml(photoId, name, 'md')}
<div class="pending-new-info">
<div>${escapeHtml(name)}${age ? ', ' + escapeHtml(age) : ''} <span class="candidate-tag">${tag}</span></div>
${extraDetail ? `<div style="font-size:11px;color:var(--muted);">${escapeHtml(extraDetail)}</div>` : ''}
</div>
</div>
<div class="pending-options">
${matchOptions}
<label class="pending-option">
<input type="radio" name="${groupName}" value="pick" data-decision="${idx}">
<span class="pending-option-info">Different existing connection&hellip;</span>
</label>
<div class="decision-pick" data-pending-pick="${idx}" hidden>${connectionPickerHtml(`decision-pick-${pendingId}-${idx}`, 'Choose&hellip;')}</div>
<label class="pending-option">
<input type="radio" name="${groupName}" value="new" data-decision="${idx}">
<span class="pending-option-info">Different person &mdash; add as new</span>
</label>
<label class="pending-option">
<input type="radio" name="${groupName}" value="skip" data-decision="${idx}" checked>
<span class="pending-option-info">Skip for now</span>
</label>
</div>
</div>`;
}
return `<label class="candidate-row" data-idx="${idx}">
<input type="checkbox" data-new-idx="${idx}" checked>
${avatarHtml(photoId, name, 'sm')}
<span>${escapeHtml(name)}${age ? ', ' + escapeHtml(age) : ''}${extraDetail ? `<br><span style="font-size:11px;color:var(--muted);">${escapeHtml(extraDetail)}</span>` : ''}</span>
<span class="candidate-tag">new</span>
</label>`;
}

// A plain <option> can never show a picture -- no browser renders an <img>
// inside one -- so every native <select> that lists connections left
// same-named duplicates (two separate "Julia, 43, Bumble" people, say)
// indistinguishable until you actually picked one and read the result. This
// custom trigger+panel widget replaces every one of those <select>s with a
// small avatar-plus-name row per connection, search-filterable, while
// keeping the exact same read/write contract a <select> had: a hidden
// <input id="${id}"> holds the chosen connection id (or '' for none), so
// every existing `document.getElementById(id).value` call elsewhere in this
// file and in captureinbox.js keeps working unchanged.
//
// Built once per (re)render rather than incrementally patched -- same
// "just rebuild the HTML" idiom the rest of this app uses for lists that
// change size, simpler than diffing rows in and out by hand.
function connectionPickerRowHtml(c) {
const caption = [c.app, displayAge(c)].filter(Boolean).join(' · ');
return `<button type="button" class="conn-picker-row" data-conn-picker-value="${escapeHtml(c.id)}" data-conn-picker-search="${escapeHtml(foldDiacritics(c.name).toLowerCase())}">
${avatarHtml(c.photoId, c.name, 'sm')}
<span class="conn-picker-row-info"><strong>${escapeHtml(c.name)}</strong>${caption ? `<span class="compare-caption">${escapeHtml(caption)}</span>` : ''}</span>
</button>`;
}

// Standard "reference this connection" chip -- avatar + name, click
// navigates to the real record. The base pattern agreed for referencing a
// connection anywhere outside its own detail card (see the
// record-reference-convention standards); `extraHtml` is for a context's
// own legitimate additions (Planner's status dot, trip-link plane icon...)
// appended alongside the chip, never replacing it. Click is handled by
// the single delegated bindConnectionChips() listener below, not here --
// same "build markup, bind once elsewhere" split connectionPickerRowHtml
// above already uses.
function connectionChipHtml(conn, extraHtml = '') {
return `<span class="conn-chip" data-open-connection="${escapeHtml(conn.id)}">${avatarHtml(conn.photoId, conn.name, 'sm')}<span>${escapeHtml(conn.name)}</span></span>${extraHtml}`;
}

// One delegated handler for every connectionChipHtml() click, anywhere in
// the app -- replaces the several separately-typed copies of "switchTab
// then expandConnection then scrollAndFlash" the record-reference audit
// found (planner.js, tagcleanup.js x2, nudges.js's goToTarget). Bound
// once, guarded the same way bindConnPickers() already is, since a chip
// can appear inside content that gets rebuilt (innerHTML) many times.
let connectionChipsBound = false;
function bindConnectionChips() {
if (connectionChipsBound) return;
connectionChipsBound = true;
document.addEventListener('click', (e) => {
const chip = e.target.closest('[data-open-connection]');
if (!chip) return;
const id = chip.dataset.openConnection;
import('../tabs.js').then(({ switchTab }) => {
// A family member is never listed on the Contacts tab (renderConnections
// filters them out) -- their own row lives on the Family tab.
if (data.connections.find((c) => c.id === id)?.isFamily) {
switchTab('family');
// Straight into their edit dialog (name, date of birth, email): the Family
// row itself has no fields to fill in.
if (chip.hasAttribute('data-open-edit')) { import('./family.js').then((m) => m.openFamilyMember(id)); return; }
setTimeout(() => scrollAndFlash(`[data-family-kid-row="${id}"]`), 80);
return;
}
switchTab('dating');
expandConnection(id);
setTimeout(() => scrollAndFlash(`[data-conn-row="${id}"]`), 80);
});
});
}

// Used only by Capture Inbox's "Send selected to…" picker, which needs a
// way to create the person on the spot (see createBlankConnection below) --
// baked in as an ordinary-looking row rather than a separate control so it
// sorts and filters right alongside everyone else.
function connectionPickerNewRowHtml() {
return `<button type="button" class="conn-picker-row" data-conn-picker-value="__new__" data-conn-picker-search="add new connection">
<span class="avatar sm conn-picker-plus">+</span>
<span class="conn-picker-row-info"><strong>Add new connection</strong></span>
</button>`;
}

function connectionPickerListHtml(extraRowsHtml) {
const rows = [...data.connections].sort((a, b) => a.name.localeCompare(b.name)).map(connectionPickerRowHtml).join('');
return (extraRowsHtml || '') + rows;
}

function connectionPickerHtml(id, placeholder, extraRowsHtml) {
return `<div class="conn-picker" data-conn-picker-id="${id}" data-conn-picker-placeholder="${placeholder}">
<input type="hidden" id="${id}" value="">
<button type="button" class="conn-picker-trigger" data-conn-picker-trigger>${placeholder}</button>
<div class="conn-picker-panel" hidden>
<input type="text" class="conn-picker-search" placeholder="Search&hellip;" autocomplete="off">
<div class="conn-picker-list" data-conn-picker-list>${connectionPickerListHtml(extraRowsHtml)}</div>
</div>
</div>`;
}

// Rebuilds one of the three static Dating-admin pickers (list content +
// previously-chosen value, if it's still valid) -- the "keeps the list in
// step with data.connections" job fillConnectionSelect used to do for a
// <select>. First call finds the empty "#${id}-mount" div index.html
// declares and fills it in; every later call finds the widget that first
// call created (by its own data-conn-picker-id) and replaces it wholesale.
// Nothing holds a reference into it beyond this call -- every interaction
// is delegated (see bindConnPickers) -- so a freshly created node behaves
// identically to the one it replaced.
function renderConnPicker(id, placeholder, extraRowsHtml) {
const existing = document.querySelector(`[data-conn-picker-id="${id}"]`);
const mount = existing ? null : document.getElementById(`${id}-mount`);
if (!existing && !mount) return;
const previous = document.getElementById(id)?.value || '';
const html = connectionPickerHtml(id, placeholder, extraRowsHtml);
if (existing) existing.outerHTML = html; else mount.innerHTML = html;
const stillValid = previous === '__new__' || data.connections.some((c) => c.id === previous);
if (previous && stillValid) setConnPickerValue(id, previous, { silent: true });
const list = document.querySelector(`[data-conn-picker-id="${id}"] [data-conn-picker-list]`);
if (list) hydratePhotoBackgrounds(list);
}

// Sets a picker's value both places it lives -- the hidden input (what
// every .value reader actually sees) and the trigger button's own label
// (what the user sees instead of an <option> flashing by) -- and fires a
// real 'change' event so anything that ever wants to listen for one still
// can, same as a <select> would. { silent: true } skips that event for the
// restore-after-rebuild path in renderConnPicker, where nothing actually
// changed.
// `label`, when given, is trusted as-is (already-escaped HTML) for a
// caller-supplied extra row -- "+ Add new connection", travel.js's own
// "Someone else…", or any future one -- none of which are real connection
// ids, so there's nothing to look up. Without a label, the value is looked
// up fresh against data.connections so the trigger reflects live data
// (name/photo) rather than a frozen copy from whenever the row was drawn.
function setConnPickerValue(id, value, { silent, label } = {}) {
const wrap = document.querySelector(`[data-conn-picker-id="${id}"]`);
if (!wrap) return;
const hidden = document.getElementById(id);
const trigger = wrap.querySelector('[data-conn-picker-trigger]');
hidden.value = value || '';
if (!value) {
trigger.innerHTML = wrap.dataset.connPickerPlaceholder;
} else if (label) {
trigger.innerHTML = label;
} else {
const c = data.connections.find((x) => x.id === value);
if (c) {
trigger.innerHTML = `${avatarHtml(c.photoId, c.name, 'sm')}<span>${escapeHtml(c.name)}</span>`;
hydratePhotoBackgrounds(trigger);
} else {
trigger.innerHTML = wrap.dataset.connPickerPlaceholder;
hidden.value = '';
}
}
if (!silent) hidden.dispatchEvent(new Event('change', { bubbles: true }));
}

// Delegated once on document, exactly like the candidate-list click
// handler above -- every conn-picker is rebuilt wholesale on data changes
// (renderConnPicker, or a full card re-render), so binding to individual
// elements would mean re-binding after every single one.
let connPickersBound = false;
function bindConnPickers() {
if (connPickersBound) return;
connPickersBound = true;
document.addEventListener('click', (e) => {
const trigger = e.target.closest('[data-conn-picker-trigger]');
if (trigger) {
const wrap = trigger.closest('.conn-picker');
const panel = wrap.querySelector('.conn-picker-panel');
const wasOpen = !panel.hidden;
document.querySelectorAll('.conn-picker-panel').forEach((p) => { p.hidden = true; });
panel.hidden = wasOpen;
if (!panel.hidden) {
const search = panel.querySelector('.conn-picker-search');
search.value = '';
panel.querySelectorAll('.conn-picker-row').forEach((r) => { r.hidden = false; });
search.focus();
}
return;
}
const row = e.target.closest('.conn-picker-row');
if (row) {
const wrap = row.closest('.conn-picker');
const rowValue = row.dataset.connPickerValue;
// A real connection row's value IS a connection id -- setConnPickerValue
// looks that up itself. Any other row (an extra row a caller supplied,
// e.g. connectionPickerNewRowHtml's "+ Add new connection" or travel.js's
// own "Someone else…") isn't a connection at all, so its own
// already-rendered content becomes the trigger's label directly -- fixes
// a real bug confirmed live where any extra value other than the one
// hardcoded '__new__' case silently reset the picker back to empty.
const isRealConnection = data.connections.some((c) => c.id === rowValue);
setConnPickerValue(wrap.dataset.connPickerId, rowValue, isRealConnection ? {} : { label: row.innerHTML });
wrap.querySelector('.conn-picker-panel').hidden = true;
return;
}
// Click landed outside every open panel -- close them all.
if (!e.target.closest('.conn-picker-panel')) {
document.querySelectorAll('.conn-picker-panel').forEach((p) => { p.hidden = true; });
}
});
document.addEventListener('input', (e) => {
if (!e.target.classList.contains('conn-picker-search')) return;
const query = foldDiacritics(e.target.value).toLowerCase().trim();
const list = e.target.closest('.conn-picker-panel').querySelector('.conn-picker-list');
list.querySelectorAll('.conn-picker-row').forEach((r) => {
r.hidden = query.length > 0 && !r.dataset.connPickerSearch.includes(query);
});
});
document.addEventListener('keydown', (e) => {
if (e.key !== 'Escape') return;
const openPanel = document.querySelector('.conn-picker-panel:not([hidden])');
if (openPanel) openPanel.hidden = true;
});
}

// Lets Capture Inbox's "Send selected to…" picker create the person on the
// spot instead of forcing a trip to the manual Add-connection form first
// before the photos have anywhere to go -- same "why is this an extra step"
// friction already fixed for screenshot+photo grouping. Minimal on purpose:
// just a name, same "Unnamed match"/thin-profile precedent
// addNewConnectionFromCandidate already uses for a screenshot-derived
// candidate -- everything else (app, stage, bio...) fills in later from the
// connection's own card, exactly as it would for any thin profile.
function createBlankConnection(name) {
const conn = blankConnection({ name: (name || '').trim() || 'Unnamed match', lastContact: todayStr() });
data.connections.push(conn);
queueSave();
renderConnections();
renderOverviewRef();
return conn;
}

function refreshPhotoTargets() {
renderConnPicker('photo-target-input', 'Add photos to&hellip;');
// Was per-card before (one "everyone else" dropdown rendered inside EVERY
// connection's Details) -- with a few hundred connections that's a few
// hundred times a few hundred options, most of them inside a closed
// <details> nobody was looking at. Two flat pickers here cost the same
// list built twice, not once per card.
renderConnPicker('merge-target-input', 'Keep this one&hellip;');
renderConnPicker('merge-source-input', 'Merge this one in&hellip;');
}

// Stores photos straight onto a connection with no API call. Most profile
// photos are just more pictures of someone already recorded, so paying to
// re-read fields you already have is pure waste — this is the same code path
// the per-connection gallery "+" uses, just reachable in bulk.
async function addPhotosWithoutParsing(files, status) {
const conn = data.connections.find((c) => c.id === document.getElementById('photo-target-input').value);
if (!conn) {
status.textContent = 'Pick who these photos belong to first.';
return;
}
if (!Array.isArray(conn.photoIds)) conn.photoIds = [];
const room = 12 - conn.photoIds.length;
if (room <= 0) {
status.innerHTML = `${connectionChipHtml(conn)} already has the maximum of 12 photos.`;
hydratePhotoBackgrounds(status);
return;
}
status.innerHTML = `Adding ${Math.min(files.length, room)} photo${files.length === 1 ? "" : "s"} to ${connectionChipHtml(conn)}…`;
hydratePhotoBackgrounds(status);
let added = 0;
let failed = 0;
for (const file of files.slice(0, room)) {
try {
const blob = await resizeImageToBlob(file, 900, 0.85);
const id = await storePhoto(blob);
conn.photoIds.push(id);
if (!conn.photoId) conn.photoId = id;
added++;
} catch (err) {
failed++;
console.error('Could not add photo:', err);
}
}
const skipped = files.length - Math.min(files.length, room);
status.innerHTML = `Added ${added} photo${added === 1 ? "" : "s"} to ${connectionChipHtml(conn)}, no AI used.`
+ (failed ? ` ${failed} couldn't be read.` : '')
+ (skipped ? ` ${skipped} skipped — 12 photo limit.` : '');
hydratePhotoBackgrounds(status);
renderConnections();
queueSave();
}

// Android's own share-sheet screenshot naming bakes the source app's name
// right into the filename (e.g. "Screenshot_20260827_143022_Tinder.jpg" --
// note the underscore right before the app name, same convention
// looksLikeBumbleScreenshot in captureinbox.js already relies on), and a
// manually-saved/renamed file often does too ("Tinder profile.png").
// Falling back to this when the app picker wasn't usefully set beats
// silently trusting whatever the dropdown happens to still be showing from
// a previous, unrelated import -- confirmed live as a real bug: a Tinder
// profile imported with the picker left on its default came out labelled
// Bumble. Plain case-insensitive substring match, same as
// looksLikeBumbleScreenshot/looksLikeSamsungHealthScreenshot already use --
// a \b word-boundary regex looks stricter but actually isn't one here,
// since '_' counts as a \w character and would block the boundary right
// where these filenames need it to match.
function appHintFromFilename(fileOrFiles) {
const files = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
for (const f of files) {
const name = ((f && f.name) || '').toLowerCase();
for (const app of SCREENSHOT_APPS) {
if (name.includes(app.toLowerCase())) return app;
}
}
return null;
}

// The source picked next to the import buttons, when it names an app whose
// layout the model can actually use as a hint -- falling back to whatever
// the filename(s) of the file(s) actually being imported reveal when the
// picker wasn't usefully set (see appHintFromFilename above).
function screenshotAppHint(fileOrFiles) {
const app = document.getElementById('import-app-input').value;
return SCREENSHOT_APPS.has(app) ? app : appHintFromFilename(fileOrFiles);
}

function renderImportLastRun() {
const fileLine = document.getElementById('import-file-last-run');
const profileLine = document.getElementById('import-profile-last-run');
if (fileLine) fileLine.textContent = importStatusLine('screenshotMatches');
if (profileLine) profileLine.textContent = importStatusLine('screenshotProfile');
}

// The one place a raw extraction result becomes durable. Candidate photo
// Blobs are stored via storePhoto() right here -- BEFORE anything is
// rendered or the user gets a chance to navigate away -- and the pending
// import itself is pushed into data.pendingImports and saved immediately.
// Confirmed live as a real bug otherwise: a matches-list import that only
// existed as an in-memory array plus unsaved Blobs, referenced by a closure
// around the confirm button, "disappeared" before it could be reviewed --
// Android backgrounding the PWA tab is an unpredictable reload from this
// app's point of view, the same root cause already fixed for Capture Inbox
// and wellness extraction by storing first and processing after.
async function queuePendingImport({ candidates, kind, app, sourceLabel }) {
for (const cand of candidates) {
const blobs = kind === 'profile' ? (cand.photoBlobs || []) : (cand.photoBlob ? [cand.photoBlob] : []);
// Preserve any ids a caller already stored (e.g. loose photos ticked
// alongside this candidate's own screenshot -- see
// importProfileWithPhotosFile) rather than starting a fresh array, so
// the screenshot's own photo(s) land alongside them, not instead of them.
if (!Array.isArray(cand.photoIds)) cand.photoIds = [];
for (const blob of blobs) cand.photoIds.push(await storePhoto(blob));
delete cand.photoBlob;
delete cand.photoBlobs;
}
const pending = blankPendingImport({ kind, app: app || '', sourceLabel: sourceLabel || '', candidates });
data.pendingImports.push(pending);
queueSave();
renderPendingImports();
return pending;
}

// Shared by the manual "Import matches list" file input below and Capture
// Inbox's auto-detected/manual Bumble-screenshot paths (see
// autoRouteBumbleScreenshot in captureinbox.js) -- same extraction, same
// persisted review queue, same bookkeeping, regardless of how the
// screenshot arrived. statusEl is optional: Capture Inbox's auto-trigger
// has nowhere sensible to print interim status, so it just omits one.
async function importMatchesListFile(file, appHint, statusEl) {
if (statusEl) statusEl.textContent = 'Reading screenshot…';
const { candidates, truncated } = await extractMatchesFromScreenshot(file, appHint);
recordImportRun('screenshotMatches', { scope: appHint || 'matches list', count: candidates.length });
renderImportLastRun();
if (candidates.length === 0) {
if (statusEl) statusEl.textContent = 'No people found in that screenshot.';
return { candidates, truncated };
}
const truncatedNote = truncated ? ' (the screenshot had more people than fit in one response — the rest were skipped; try cropping the screenshot shorter and importing the remainder separately)' : '';
if (statusEl) statusEl.textContent = `Found ${candidates.length} ${candidates.length === 1 ? 'person' : 'people'}${truncatedNote} — review below:`;
await queuePendingImport({ candidates, kind: 'matches', app: appHint, sourceLabel: file.name || 'matches list' });
return { candidates, truncated };
}

// One person's name/label for a File or an array of Files (see
// extractProfileFromScreenshot -- several files can be combined into one
// profile when captured as native-resolution pieces rather than a single
// long stitched screenshot).
function screenshotSourceLabel(fileOrFiles) {
const files = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
if (files.length === 1) return files[0].name || 'profile screenshot';
return `${files.length} screenshots (combined)`;
}

// One full profile per call, same shape used by the manual "Import profile
// screenshot(s)" input and by Capture Inbox's type-2 auto-route. `file`
// may be a single File, or an array when several native-resolution
// pieces of the same profile are being combined (see
// extractProfileFromScreenshot).
async function importProfileScreenshotFile(file, appHint, statusEl) {
if (statusEl) statusEl.textContent = 'Reading screenshot…';
let candidate;
try {
candidate = await extractProfileFromScreenshot(file, appHint);
} catch (err) {
console.error('Profile screenshot import failed:', err);
if (statusEl) statusEl.innerHTML = err instanceof MissingKeyError ? `Add an Anthropic API key in ${MISSING_KEY_LINK_HTML} first.` : escapeHtml(`Couldn't read that screenshot: ${err.message || err}`);
// Surfaced to the caller (not just written to statusEl and dropped) --
// extractDatingScreenshot needs to tell "genuinely didn't look like
// either shape" apart from "couldn't even attempt it" so it can show
// the real reason instead of a generic not-found message.
return { candidate: null, error: err };
}
const sourceLabel = screenshotSourceLabel(file);
recordImportRun('screenshotProfile', { scope: appHint || sourceLabel, count: 1 });
renderImportLastRun();
if (statusEl) statusEl.textContent = `Found a profile — review below:`;
await queuePendingImport({ candidates: [candidate], kind: 'profile', app: appHint, sourceLabel });
return { candidate };
}

// Same as importProfileScreenshotFile, but for when the screenshot(s)
// were ticked together with loose photos of the same person -- the "tick
// who belongs together" convention Capture Inbox already uses for Send-to-
// connection. `file` may be a single File or an array (see
// extractProfileFromScreenshot -- several native-resolution pieces of one
// profile, still with loose photos ticked alongside). Those extra photos
// get cropped/stored the exact same way applyDirectProfileUpload already
// does for an EXISTING connection (contentCropBounds + cropToContentBlob,
// trimming letterbox bars rather than squashing to a fixed thumbnail),
// and attached to THIS candidate before it's queued, so confirming it
// creates the connection with every photo already on it -- no separate
// manual pass through Capture Inbox needed, matching what the pull-side
// combined upload could already do.
async function importProfileWithPhotosFile(file, appHint, extraFiles, statusEl) {
if (statusEl) statusEl.textContent = 'Reading screenshot…';
let candidate;
try {
candidate = await extractProfileFromScreenshot(file, appHint);
} catch (err) {
console.error('Profile screenshot import failed:', err);
if (statusEl) statusEl.innerHTML = err instanceof MissingKeyError ? `Add an Anthropic API key in ${MISSING_KEY_LINK_HTML} first.` : escapeHtml(`Couldn't read that screenshot: ${err.message || err}`);
return { candidate: null, error: err };
}
const sourceLabel = screenshotSourceLabel(file);
recordImportRun('screenshotProfile', { scope: appHint || sourceLabel, count: 1 });
renderImportLastRun();
candidate.photoIds = [];
for (const f of extraFiles) {
const img = await loadImage(f);
const bounds = contentCropBounds(img);
const blob = await cropToContentBlob(img, bounds, 0.85, 900);
if (blob) candidate.photoIds.push(await storePhoto(blob));
}
if (statusEl) statusEl.textContent = `Found a profile with ${extraFiles.length} extra photo${extraFiles.length === 1 ? '' : 's'} — review below:`;
await queuePendingImport({ candidates: [candidate], kind: 'profile', app: appHint, sourceLabel });
return { candidate };
}

// Capture Inbox's "Extract dating screenshot" button, for an explicit,
// deliberate user action -- unlike autoRouteBumbleScreenshot (captureinbox.js's
// unconfirmed auto-trigger, deliberately gated by a cheap Haiku pre-scan
// since it fires with no confirmation), this composes the SAME functions
// the Dating-admin "Import matches list" and "Import profile screenshot(s)"
// buttons already call directly, with no classifier in between deciding
// which one to even attempt. Confirmed live as a real bug this replaces: a
// Bumble "Chats" screen (several people, each row showing a message
// preview) succeeded via "Import matches list" directly -- extractMatches
// FromScreenshot is explicitly built to read a message-preview row as
// someone you're "Chatting in app" with -- but the 4-way Haiku pre-scan
// gating the auto-detecting path only sees "chat" (singular) as a bucket
// distinct from "matches" (a list), misrouted it, and rejected the
// screenshot before the real extraction ever ran. Trying the matches
// extraction first and accepting any candidates found, exactly matching
// that button's own success condition, removes the extra unreliable layer
// entirely rather than trying to make it smarter.
//
// PUSH/PULL CONSISTENCY: this is the ONLY entry point Capture Inbox
// (push -- files arriving via Android's share sheet) uses; Dating admin's
// own buttons (pull -- a deliberate file-picker upload) call importMatches
// ListFile/importProfileScreenshotFile/importProfileWithPhotosFile
// directly, not through here. Whenever a capability is added to one side
// (like the "several native-resolution screenshots are pieces of ONE
// profile" combine logic below, or the "Selected files are one profile,
// in pieces" checkbox on Dating admin's own upload input), check whether
// the OTHER side needs the equivalent -- they have diverged more than
// once already because a fix landed on only one path (see the real bug
// this comment sits next to: a two-part share got its second half's
// height/drinking/smoking/age silently dropped because push had no
// combine capability the pull side had just gained). Where a genuinely
// new decision is needed that only makes sense for one side (e.g. this
// function's own multi-file combine-or-not heuristic), prefer a shared,
// exported, deterministic helper (see looksLikeSameScreenshotPieces in
// utils.js) over private inline logic, so a future pull-side UI wanting
// the same auto-detect isn't stuck re-deriving it. Push later gained its
// own force-combine override too (the `forceCombine` param below) for
// exactly the same reason pull's checkbox exists -- the auto-heuristic
// can't always be sure (real report: on mobile, Capture Inbox's "Extract
// dating screenshot" had no recourse when it guessed wrong, and reaching
// Dating admin's own checkbox from inside another app's share sheet isn't
// realistic on a phone).
//
// `files` may be a single File or an array. With more than one file:
// each is tried as an independent matches list first (a list is already
// a complete unit in itself, unlike a profile, which genuinely can be
// captured in pieces -- see extractProfileFromScreenshot), then the
// deterministic heuristic decides whether the untried remainder look
// like pieces of one profile (combine into a single candidate) or not
// (fall through to the single-file cascade for just the first one,
// leaving the rest in Capture Inbox for a separate pass). Returns
// consumedFiles -- the actual File objects (by reference, same instances
// passed in) that were used -- rather than a bare count: the matches-
// list loop below can succeed on any file in the array, not necessarily
// the first, so a caller that assumed "count means the first N" would
// mark the wrong Capture Inbox items done and delete the wrong bytes.
// `forceCombine` is push's equivalent of Dating admin's own "Selected
// files are one profile, in pieces" checkbox -- added because push (the
// share sheet) had no recourse when the auto-detect heuristic
// (screenshotsLookCombinable) couldn't confirm two screenshots belong
// together (different raw pixel width, or filenames/timestamps more than
// 15 minutes apart -- both plausible after Android's share intent has
// touched the images), unlike pull which could always just tick the box.
// Mirrors the checkbox's own semantics exactly: skips the matches-list
// attempt entirely (a user who says "this is one profile" has already
// answered that question) and goes straight to the profile cascade.
async function extractDatingScreenshot(files, appHint, extraFiles, statusEl, forceCombine) {
files = Array.isArray(files) ? files : [files];

if (files.length > 1) {
if (!forceCombine) {
for (const f of files) {
const matchesResult = await importMatchesListFile(f, appHint, statusEl);
if (matchesResult.candidates.length > 0) return { kind: 'matches', consumedFiles: [f], ...matchesResult };
}
}
let combine = !!forceCombine;
if (!combine) {
const { screenshotsLookCombinable } = await import('../utils.js');
combine = await screenshotsLookCombinable(files);
}
if (combine) {
const profileResult = (extraFiles && extraFiles.length)
? await importProfileWithPhotosFile(files, appHint, extraFiles, statusEl)
: await importProfileScreenshotFile(files, appHint, statusEl);
return { kind: profileResult.candidate ? 'profile' : null, consumedFiles: profileResult.candidate ? files : [], ...profileResult };
}
}

const matchesResult = await importMatchesListFile(files[0], appHint, statusEl);
if (matchesResult.candidates.length > 0) return { kind: 'matches', consumedFiles: [files[0]], ...matchesResult };
const profileResult = (extraFiles && extraFiles.length)
? await importProfileWithPhotosFile(files[0], appHint, extraFiles, statusEl)
: await importProfileScreenshotFile(files[0], appHint, statusEl);
return { kind: profileResult.candidate ? 'profile' : null, consumedFiles: profileResult.candidate ? [files[0]] : [], ...profileResult };
}

function initImport() {
const status = document.getElementById('import-status');
renderImportLastRun();
renderPendingImports();

document.getElementById('photo-only-input').addEventListener('change', async (e) => {
const files = Array.from(e.target.files);
e.target.value = '';
if (files.length === 0) return;
await addPhotosWithoutParsing(files, status);
});

document.getElementById('import-file-input').addEventListener('change', async (e) => {
const file = e.target.files[0];
if (!file) return;
await withImportStatus(status, () => importMatchesListFile(file, screenshotAppHint(file), status));
e.target.value = '';
});

// The old "Import profile screenshot(s) + parse" multi-file input lived
// here, auto-parsing every file immediately with no review step. It's
// gone -- that case (including the "selected files are one profile, in
// pieces" combine checkbox) is now handled by photoscan.js's "Scan
// screenshots" control instead, which routes a combinable multi-file
// pick through this same importProfileScreenshotFile() but sends
// anything else through its own cheap-pass review list first. See
// photoscan.js's initPhotoScan()/handleIncomingFiles() for the combine
// check -- identical screenshotsLookCombinable()-backed logic, just
// relocated so the review-first behaviour actually applies to it.

// Delegated once, on the (never-destroyed) list container itself -- every
// renderPendingImports() call rebuilds its innerHTML, but confirm/discard
// buttons inside it are re-generated content, not stable elements, so a
// listener bound directly to a button would need re-binding after every
// render. Same pattern captureinbox.js/health.js already use for their own
// repeatedly-rebuilt lists.
const candidateList = document.getElementById('candidate-list');
if (candidateList) {
candidateList.addEventListener('click', async (e) => {
const confirmBtn = e.target.closest('[data-confirm-pending]');
if (confirmBtn) { await confirmPendingImport(confirmBtn.dataset.confirmPending); return; }
const discardBtn = e.target.closest('[data-discard-pending]');
if (discardBtn) { await discardPendingImport(discardBtn.dataset.discardPending); return; }
const zoom = e.target.closest('[data-view-photo]');
if (zoom) {
const url = await photoUrl(zoom.dataset.viewPhoto);
if (url) openLightbox(url);
}
});
// Reveals the "choose a connection" picker only while its own "pick"
// radio is the checked one in that candidate's group -- every other
// radio in the group (including "skip") hides it again.
candidateList.addEventListener('change', (e) => {
const radio = e.target.closest('input[type=radio][data-decision]');
if (!radio) return;
// candidate indices reset to 0 per card, so the picker lookup has to
// stay scoped to this radio's own card -- a global lookup would grab
// index 0's picker in a DIFFERENT pending-import card if more than one
// is on screen at once.
const card = radio.closest('[data-pending-import]');
const picker = card && card.querySelector(`[data-pending-pick="${radio.dataset.decision}"]`);
if (picker) picker.hidden = radio.value !== 'pick';
});
}
}

// Renders every entry in data.pendingImports as its own reviewable card --
// N cards, not one ephemeral list, since the queue can now hold as many
// pending screenshots as piled up (the old single-slot ephemeral version
// could only ever hold one, which is exactly the state a second successful
// extraction used to silently clobber). Candidate photos are already
// durably stored by the time this runs (see queuePendingImport), so this
// is one hydratePhotoBackgrounds() pass same as everywhere else in the app
// -- no special ObjectURL-from-Blob handling needed any more.
async function renderPendingImports() {
const candidateList = document.getElementById('candidate-list');
if (!candidateList) return;
candidateList.innerHTML = data.pendingImports.map((p) => {
const isProfile = p.kind === 'profile';
const rows = p.candidates.map((cand, idx) => {
const matches = candidateExistingMatches(cand, p.app);
const extra = isProfile
? [cand.age, cand.height, cand.location, cand.job, cand.education, (cand.languages || []).join('/'), cand.bio].filter(Boolean).join(' · ')
: (cand.stage ? `Detected stage: ${cand.stage}` : '');
return candidateRowHtml(p.id, idx, cand.name, cand.age, matches, extra, (cand.photoIds || [])[0] || null);
}).join('');
const when = new Date(p.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
return `<div class="alloc-card card-collapsible${isCardCollapsed(p.id) ? ' card-collapsed' : ''}" data-pending-import="${p.id}" data-collapsible-card="${p.id}">
<div class="alloc-title card-keep" style="display:flex;align-items:center;gap:6px;">${cardToggleHtml(p.id)}${escapeHtml(isProfile ? 'Profile' : 'Matches list')}</div>
<div class="alloc-notes card-keep">${escapeHtml(p.app || 'unknown app')} &middot; ${escapeHtml(p.sourceLabel)} &middot; ${escapeHtml(when)}</div>
<div class="card-summary">${p.candidates.length} candidate${p.candidates.length === 1 ? '' : 's'}</div>
<div class="candidate-list" style="margin-top:8px;">${rows}</div>
<div class="alloc-controls">
<button class="add-btn" type="button" data-confirm-pending="${p.id}">Add / update selected</button>
<button class="del-x" type="button" data-discard-pending="${p.id}">Discard</button>
</div>
</div>`;
}).join('');
await hydratePhotoBackgrounds(candidateList);
}

async function confirmPendingImport(id) {
const pending = data.pendingImports.find((p) => p.id === id);
const card = document.querySelector(`[data-pending-import="${id}"]`);
if (!pending || !card) return;
const isProfile = pending.kind === 'profile';
const app = pending.app || document.getElementById('import-app-input').value;
let addedCount = 0, updatedCount = 0;

for (const cb of card.querySelectorAll('input[data-new-idx]:checked')) {
const cand = pending.candidates[parseInt(cb.dataset.newIdx, 10)];
await addNewConnectionFromCandidate(cand, app, isProfile);
addedCount++;
}
for (const radio of card.querySelectorAll('input[type=radio][data-decision]:checked')) {
const idx = radio.dataset.decision;
const cand = pending.candidates[parseInt(idx, 10)];
let value = radio.value;
if (value === 'pick') {
const picker = card.querySelector(`[data-pending-pick="${idx}"] input[type=hidden]`);
value = picker && picker.value ? `update:${picker.value}` : 'skip';
}
if (value.startsWith('update:')) {
const existing = data.connections.find((c) => c.id === value.slice(7));
if (existing) {
await applyCandidateUpdate(existing, cand, isProfile, app);
updatedCount++;
}
} else if (value === 'new') {
await addNewConnectionFromCandidate(cand, app, isProfile);
addedCount++;
}
}

data.pendingImports = data.pendingImports.filter((p) => p.id !== id);
renderPendingImports();
const status = document.getElementById('import-status');
if (status) status.textContent = `Added ${addedCount}, updated ${updatedCount}.`;
renderConnections();
renderOverviewRef();
queueSave();
}

async function discardPendingImport(id) {
const pending = data.pendingImports.find((p) => p.id === id);
if (!pending) return;
const count = pending.candidates.length;
if (!confirm(`Discard this ${pending.kind === 'profile' ? 'profile' : 'matches list'} import (${count} ${count === 1 ? 'person' : 'people'})? This deletes ${count === 1 ? 'their' : 'their'} photo${count === 1 ? '' : 's'} too.`)) return;
for (const cand of pending.candidates) {
for (const pid of cand.photoIds || []) {
try { await photoDelete(pid); } catch (err) { /* already gone */ }
}
}
data.pendingImports = data.pendingImports.filter((p) => p.id !== id);
renderPendingImports();
queueSave();
}

async function addNewConnectionFromCandidate(cand, app, isProfile) {
// photoIds are already durable by this point -- storePhoto() ran back in
// queuePendingImport(), right after extraction, not here. See its own
// comment for why that timing matters (a Blob only stored at confirm time
// is exactly the state that got lost when a review queue sat unreviewed).
const photoIds = cand.photoIds || [];
const photoId = photoIds[0] || null;
// profileName records what the app called them, so renaming the
// connection to their real name later doesn't orphan the photos. Falls
// back to a placeholder rather than null/'' -- a nameless connection
// isn't just cosmetically odd, every later screenshot import scans
// every existing connection by name (see renderPendingImports below)
// and a non-string name there crashes ALL future imports, not just
// this one (confirmed live: a Bumble matches-list row with no readable
// name broke every screenshot import after it until the record was
// found and fixed).
const conn = blankConnection({
name: cand.name || 'Unnamed match', profileName: cand.name || '', app, stage: cand.stage || 'Matched', lastContact: todayStr(),
photoId, photoIds, age: cand.age || '', location: cand.location ? [cand.location] : [], kids: cand.kids || '', job: cand.job || '',
height: cand.height || '', education: cand.education || '',
});
data.connections.push(conn);
upsertIdentity(conn, { platform: app, handle: cand.name });
// A profile screenshot (not a bare matches-list one) carries bio/
// languages/nationality/interests/lookingFor/drinking/smoking too --
// same fields an update to an EXISTING connection already picks up via
// applyCandidateUpdate's isProfile branch. This is the "new connection"
// counterpart, so a brand-new person parsed from a profile screenshot no
// longer loses everything beyond the handful of scalar fields above.
if (isProfile) applyProfileFieldsToConnection(conn, cand);
}

// location deliberately excluded -- it's a TAG_FIELDS member now (see
// state.js), so mergeConnectionInto's TAG_FIELDS.forEach loop below
// already unions it same as Interests/Languages/etc.
//
// tinderMatchId included on purpose -- confirmed live, merging a
// duplicate found BY matching tinderMatchId used to silently drop that
// same matchId the instant the merge ran (it wasn't in this list), so
// the very evidence that proved the two records were the same person
// vanished right when it would have been most useful to keep (e.g. to
// recognise a re-scrape as "already known" afterwards).
const SCALAR_MERGE_FIELDS = ['age', 'kids', 'job', 'height', 'education', 'likes', 'driveLink', 'tinderMatchId', 'matchedOn'];

// Adds anything in `values` that isn't already there, case-insensitively, so
// merging "English" into ["english"] doesn't produce a near-duplicate chip.
function unionInto(targetArr, values) {
const seen = new Set(targetArr.map((v) => String(v).trim().toLowerCase()));
(values || []).forEach((v) => {
const key = String(v).trim().toLowerCase();
if (!key || seen.has(key)) return;
seen.add(key);
targetArr.push(v);
});
}

// Folds `source` into `target` field by field, so a duplicate is never a
// pick-one-and-lose-the-rest choice. Scalars only fill gaps — `target` is the
// record being kept, so its values win wherever both sides have one — while
// arrays, notes, photos, to-dos and ratings accumulate. Caller removes
// `source` afterwards; note its photo blobs are deliberately NOT deleted,
// since `target` now references them.
function mergeConnectionInto(target, source) {
SCALAR_MERGE_FIELDS.forEach((k) => {
if (!String(target[k] || '').trim() && String(source[k] || '').trim()) target[k] = source[k];
});
TAG_FIELDS.forEach(({ field }) => {
if (!Array.isArray(target[field])) target[field] = [];
unionInto(target[field], source[field]);
});
const sourceNotes = String(source.notes || '').trim();
const targetNotes = String(target.notes || '').trim();
if (sourceNotes && sourceNotes !== targetNotes) {
target.notes = targetNotes ? `${targetNotes}\n${sourceNotes}` : sourceNotes;
}
// Structured field, not a TAG_FIELDS member, so the plain-string union
// loop above doesn't touch it -- reuse upsertIdentity's own fill-gaps
// rule so a same-platform-and-matchId (or same-handle) row on each side
// merges into one rather than leaving two rows for what's really the
// same account. Genuinely distinct threads (a different match id) get
// their own new row on target instead, each keeping its own full
// chatLog -- this is the direct answer to "does merging interleave the
// chat history, or put one in place of the other": neither, each
// thread's own transcript survives on its own row, same growth-guarded
// merge the importers themselves use for a same-thread re-scrape.
(source.identities || []).forEach((r) => {
const row = upsertIdentity(target, { platform: r.platform, handle: r.handle, matchId: r.matchId });
if (row && r.chatLog) mergeChatLog(row, r.chatLog);
});
if (!Array.isArray(target.photoIds)) target.photoIds = [];
(source.photoIds || []).forEach((pid) => { if (!target.photoIds.includes(pid)) target.photoIds.push(pid); });
if (!target.photoId) target.photoId = target.photoIds[0] || null;
// Union, not fill-if-empty like tinderMatchId above -- these are dedup
// keys against future re-scrapes (see tinderimport.js's applyPendingTo-
// Connection), not a single identifying value, so losing either side's
// set would just let an already-merged-in photo get re-added as a
// "new" one next time that person is re-scraped.
if (!Array.isArray(target.tinderPhotoKeys)) target.tinderPhotoKeys = [];
unionInto(target.tinderPhotoKeys, source.tinderPhotoKeys);
// Same "more recent wins" rule as lastContact just below -- whichever
// side was actually scraped later is the one worth trusting for "how
// stale is this person's data".
if (source.tinderLastScrapedAt && (!target.tinderLastScrapedAt || source.tinderLastScrapedAt > target.tinderLastScrapedAt)) {
target.tinderLastScrapedAt = source.tinderLastScrapedAt;
}
if (!Array.isArray(target.todos)) target.todos = [];
(source.todos || []).forEach((t) => {
if (!target.todos.some((x) => x.text.trim().toLowerCase() === String(t.text).trim().toLowerCase())) target.todos.push(t);
});
if (!target.ratings) target.ratings = {};
data.ratingCategories.forEach(({ field }) => {
if (!target.ratings[field] && source.ratings && source.ratings[field]) target.ratings[field] = source.ratings[field];
});
if (!target.priority && source.priority) target.priority = source.priority;
if ((STAGE_RANK[source.stage] ?? 0) > (STAGE_RANK[target.stage] ?? 0)) target.stage = source.stage;
// Keep whichever contact is more recent — merging two records shouldn't
// make someone look staler than they actually are and trigger a false
// "reach out" nudge.
if (source.lastContact && (!target.lastContact || source.lastContact > target.lastContact)) target.lastContact = source.lastContact;
}

// Same two-pass approach as the other import paths (screenshot scan, album
// linking): exact name match first, then a deliberately loose pass. Moved
// here from tinderimport.js once a second import (manualimport.js's CSV
// import) needed the identical matching logic -- this file is now the one
// every import path pulls FROM (tinderimport.js already imports several
// other things from here), never the reverse, so this stays a one-way
// dependency with no circular-import risk.
//
// Returns every connection that scores at all, not just the single best —
// a real near-miss (e.g. a different "Natalia" already tracked) needs to
// be visible as its OWN candidate to pick between, not hidden behind
// whichever one scored a point higher.
//
// incomingAge nudges ordering WITHIN a name tier only (a few points either
// way) — never enough to jump a "shortened name" candidate ahead of a
// genuine exact match, just enough to break a tie between two people
// who'd otherwise score identically on name alone (two "Anna"s is exactly
// the case this can't tell apart from name text; age usually can).
//
// incomingMatchId flags a candidate as `conflict: true` when THEY already
// carry a DIFFERENT Tinder match id from a previous import — real,
// permanent evidence they're a different conversation, not a same-name
// guess. Name matching alone can't see this (confirmed live: two
// different real people sharing a name were being offered interchangeably
// as "possible matches" with no visible reason not to trust an exact name
// hit) — buildPending (tinderimport.js) uses this to stop an exact-name
// candidate from silently auto-confirming when it's actually contradicted
// by a match id already on file. A caller with no such concept (a plain
// CSV row) simply omits incomingMatchId/incomingAge -- both are optional.
function matchCandidates(name, limit, incomingAge, incomingMatchId) {
const key = nameKey(name);
if (!key) return [];
const namesOf = (c) => [c.name, c.profileName, ...(c.aliases || [])].filter(Boolean);
const wantAge = Number.isFinite(incomingAge) ? incomingAge : null;
const results = [];
data.connections.forEach((c) => {
let best = null;
namesOf(c).forEach((n) => {
const nk = nameKey(n);
let score = null;
let why = '';
if (nk === key) { score = 200; why = 'exact'; }
else if (nk.startsWith(key) || key.startsWith(nk)) { score = 100 - Math.abs(nk.length - key.length); why = 'shortened name'; }
else if (key.length >= 4) {
const d = editDistance(key, nk, 2);
if (d <= 2) { score = 60 - d * 10; why = `${d} letter${d === 1 ? '' : 's'} different`; }
}
if (score !== null && (!best || score > best.score)) best = { why, score };
});
if (best) {
if (wantAge !== null) {
const theirAge = currentAge(c);
if (theirAge) best.score -= Math.min(Math.abs(theirAge.value - wantAge) * 3, 15);
}
// Checks every Tinder match id this connection is already known by
// (tinderMatchIds), not just the single legacy tinderMatchId scalar --
// confirmed live as a real bug: a connection re-matched more than
// once (a genuine 2nd, 3rd+ profile after unmatching) has SEVERAL
// valid ids, and the scalar only ever holds whichever was recorded
// first. Checking just that one made every later re-match look like a
// "conflict with a different person" instead of what it actually is:
// the same person, one more time.
const knownIds = tinderMatchIds(c);
const conflict = !!(incomingMatchId && knownIds.size > 0 && !knownIds.has(incomingMatchId));
results.push({ conn: c, why: best.why, score: best.score, conflict, theirMatchId: c.tinderMatchId });
}
});
results.sort((a, b) => b.score - a.score);
return typeof limit === 'number' ? results.slice(0, limit) : results;
}

// Finds pairs of DIFFERENT connections that look like the same real
// person recorded twice -- someone re-matched under a slightly changed
// name, or got picked wrong out of a look-alike "Possible matches" list
// during import. Three independent signals, strongest first:
//   1. Same Tinder match id -- about as close to proof as this data gets.
//   2. A shared tinderPhotoKeys entry -- a (folder id, uuid) pair from a
//      real photo FILE, not a guess; two different records pointing at
//      the exact same photo is the "look for a shared photo" test asked
//      for directly. Only catches Tinder-imported photos (that's the
//      only field that tracks this), not a screenshot-only duplicate.
//   3. A similar name (including aliases, for "Kat"/"Katya" cases) PLUS
//      a corroborating age or city match -- name similarity alone is a
//      known false-match risk in this exact data (see the "Leila"/
//      "Lenka" story at the top of tinderimport.js), so it only counts
//      here alongside a second, independent signal agreeing with it.
// Never merges anything itself -- every pair still needs a human look via
// Compare, same "no silent auto-match" rule the Tinder importer follows.
function connNameKeys(c) {
return [nameKey(c.name), ...(c.aliases || []).map(nameKey)].filter(Boolean);
}
function namesLookSimilar(c1, c2) {
const keysA = connNameKeys(c1), keysB = connNameKeys(c2);
return keysA.some((ka) => keysB.some((kb) => {
if (ka === kb) return true;
// Short names ("Ana"/"Eve") tolerate a lot less drift before "similar"
// stops meaning anything -- distance 2 on a 3-letter name matches half
// the phone book.
const maxDist = Math.min(ka.length, kb.length) <= 4 ? 1 : 2;
return editDistance(ka, kb, maxDist) <= maxDist;
}));
}
// How many of the MOST common cities in this dataset get excluded from
// counting as a "shared city" duplicate signal below -- same "how rare
// is this in MY OWN data" principle tagcleanup.js's own
// languageFrequencies() rarity check uses. Two different real people
// both listed as, say, London (typically the single most common city in
// this kind of dataset) is unremarkable and proves nothing about
// whether a similar-name pair is actually the same person; a shared
// city that's genuinely uncommon here is real corroborating evidence.
const COMMON_CITY_EXCLUDE_COUNT = 3;
// A city ranking in the top 3 by pure count isn't necessarily actually
// common -- with few distinct cities on file, the top 3 can include
// ones shared by only 2-3 people, which is exactly the kind of real
// signal this exclusion shouldn't swallow. Requiring real volume too
// (same "absolute floor, not just relative rank" shape tagcleanup.js's
// own RARE_LANGUAGE_MAX_COUNT already uses) keeps a small/sparse
// dataset from wrongly excluding a genuinely rare city.
const COMMON_CITY_MIN_COUNT = 4;
function topCommonCities(connections) {
const counts = new Map();
connections.forEach((c) => (c.location || []).forEach((loc) => {
const key = String(loc).trim().toLowerCase();
if (key) counts.set(key, (counts.get(key) || 0) + 1);
}));
return new Set([...counts.entries()]
.filter(([, count]) => count >= COMMON_CITY_MIN_COUNT)
.sort((a, b) => b[1] - a[1])
.slice(0, COMMON_CITY_EXCLUDE_COUNT)
.map(([key]) => key));
}

function findDuplicateCandidates() {
const conns = data.connections;
const commonCities = topCommonCities(conns);
const pairs = [];
for (let i = 0; i < conns.length; i++) {
for (let j = i + 1; j < conns.length; j++) {
const a = conns[i], b = conns[j];
const reasons = [];
let rank = 0;
if (a.tinderMatchId && a.tinderMatchId === b.tinderMatchId) { reasons.push('Same Tinder match ID'); rank = 3; }
const sharedPhotos = (a.tinderPhotoKeys || []).filter((k) => (b.tinderPhotoKeys || []).includes(k));
if (sharedPhotos.length) {
reasons.push(`${sharedPhotos.length} shared photo${sharedPhotos.length === 1 ? '' : 's'}`);
rank = Math.max(rank, 2);
}
// Name similarity is only its own reason when nothing stronger already
// fired -- otherwise it's redundant noise next to actual proof.
if (!reasons.length && namesLookSimilar(a, b)) {
const ageA = currentAge(a), ageB = currentAge(b);
const ageMatch = !!(ageA && ageB && Math.abs(ageA.value - ageB.value) <= 1);
// Named, not just flagged -- "same city" alone doesn't tell you which
// one, so keep the original-casing display string, not just a boolean.
let sharedCityName = null;
for (const loc of a.location || []) {
const key = String(loc).trim().toLowerCase();
if (!key || commonCities.has(key)) continue; // too common here to mean anything
const hit = (b.location || []).find((l2) => String(l2).trim().toLowerCase() === key);
if (hit) { sharedCityName = String(loc).trim(); break; }
}
if (ageMatch || sharedCityName) {
reasons.push(`Similar name${ageMatch ? ' + same age' : ''}${sharedCityName ? ` + same city (${sharedCityName})` : ''}`);
rank = 1;
}
}
if (reasons.length) pairs.push({ a, b, reasons, rank, sharedCount: sharedPhotos.length });
}
}
return pairs.sort((x, y) => y.rank - x.rank || y.sharedCount - x.sharedCount);
}

// Session-only -- resets on reload rather than a synced "dismissed
// pairs" list in `data`, since this is an on-demand admin scan, not a
// standing nag that needs to remember your answer forever.
let dupCandidates = null; // null = not run yet this session; [] = run, nothing found
let dupCompareOpen = null; // { a, b, reasons } -- the pair currently in the compare overlay
const dupDismissed = new Set();
// Where renderDupFinder draws: the Settings finder by default, or an inline container beside an import (O11).
let dupRoot = null;
function dupPairKey(a, b) { return [a.id, b.id].sort().join('|'); }

// Standard connection-reference chip (record-reference-convention,
// CLAUDE.md) -- avatar + name + click-through to the real card -- for
// each side, instead of the bare "Name, age" text this row started
// with.
function dupPairRowHtml(pair) {
const { a, b, reasons } = pair;
const sideHtml = (c) => connectionChipHtml(c, displayAge(c) ? ` <span class="compare-caption">${escapeHtml(displayAge(c))}</span>` : '');
return `<div class="tinder-candidate-row">
<div class="album-caption dup-pair-names">${sideHtml(a)} <span class="compare-arrow">&harr;</span> ${sideHtml(b)}</div>
<div class="tinder-field-note">${reasons.map(escapeHtml).join(' &middot; ')}</div>
<div class="sync-row" style="margin-top:6px;">
<button class="sync-btn sm inline" type="button" data-dup-compare="${escapeHtml(dupPairKey(a, b))}">Compare</button>
<button class="sync-btn sm inline" type="button" data-dup-dismiss="${escapeHtml(dupPairKey(a, b))}">Not a duplicate</button>
</div>
</div>`;
}
// Reuses tinderimport.js's own More Info overlay classes (tinder-more-
// info-overlay/-box, tinder-photo-grid, tinder-candidate-row) -- purely
// visual/layout classes with no tinder-specific behaviour wired to them,
// and it's literally the same "everyone worth considering, side by side,
// at a size you can actually read" job More Info already does.
function dupPhotoGridHtml(c) {
const ids = c.photoIds && c.photoIds.length ? c.photoIds : (c.photoId ? [c.photoId] : []);
return ids.length
? `<div class="tinder-photo-grid">${ids.map((id) => `<span class="thumb-lg" data-dup-view-photo="${escapeHtml(id)}" title="Click to view full-size"><span class="thumb-img" data-photo-bg="${escapeHtml(id)}"></span></span>`).join('')}</div>`
: '<div class="settings-note" style="margin:4px 0;">No photo on file.</div>';
}
function dupSideSummary(c) {
const bits = [];
if (c.stage) bits.push(c.stage);
if ((c.location || []).length) bits.push(c.location.join(', '));
return `<h3>${escapeHtml(c.name || '(no name)')}${displayAge(c) ? `, ${escapeHtml(displayAge(c))}` : ''}${bits.length ? ` <span class="tinder-field-note">(${escapeHtml(bits.join(' &middot; '))})</span>` : ''}</h3>`;
}
function dupCompareOverlayHtml() {
if (!dupCompareOpen) return '';
const { a, b, reasons } = dupCompareOpen;
return `<div class="tinder-more-info-overlay" id="dup-compare-overlay">
<div class="tinder-more-info-box">
<h3>Possible duplicate</h3>
<div class="settings-note">${reasons.map(escapeHtml).join(' &middot; ')}</div>
${dupSideSummary(a)}
${dupPhotoGridHtml(a)}
${dupSideSummary(b)}
${dupPhotoGridHtml(b)}
<div class="sync-row" style="margin-top:10px;flex-wrap:wrap;">
<button class="sync-btn sm" type="button" data-dup-merge-keep="${escapeHtml(a.id)}" data-dup-merge-drop="${escapeHtml(b.id)}">Keep "${escapeHtml(a.name)}", merge in "${escapeHtml(b.name)}"</button>
<button class="sync-btn sm" type="button" data-dup-merge-keep="${escapeHtml(b.id)}" data-dup-merge-drop="${escapeHtml(a.id)}">Keep "${escapeHtml(b.name)}", merge in "${escapeHtml(a.name)}"</button>
</div>
<div class="sync-row" style="margin-top:6px;">
<button class="sync-btn" type="button" id="dup-compare-close">Close</button>
</div>
</div>
</div>`;
}
// O11: after an import, run the duplicate finder scoped to the connections the import just created (those
// not in `before`, a Set of ids taken before it ran) and show the pairs inline, next to the import, with the
// same Compare / Not a duplicate / merge controls as the Settings finder. A pair is listed when at least one
// side is new. Nothing is merged unless you press merge in the compare view.
function showDuplicatesAfterImport(before, containerId = 'import-dup-results') {
const root = document.getElementById(containerId);
if (!root) return;
const fresh = new Set(data.connections.filter((c) => !before.has(c.id)).map((c) => c.id));
if (!fresh.size) { root.innerHTML = ''; return; }
dupRoot = root;
dupCandidates = findDuplicateCandidates().filter((p) => fresh.has(p.a.id) || fresh.has(p.b.id));
dupCompareOpen = null;
dupDismissed.clear();
renderDupFinder();
if (!dupCandidates.length) root.innerHTML = `<div class="settings-note" style="margin:6px 0;">Checked the ${fresh.size} new connection${fresh.size === 1 ? '' : 's'} for duplicates: none found.</div>`;
else {
const head = root.querySelector('.settings-note');
if (head) head.insertAdjacentText('afterbegin', `From this import (${fresh.size} new): `);
}
}

function renderDupFinder() {
const root = (dupRoot && dupRoot.isConnected) ? dupRoot : document.getElementById('dup-find-results');
if (!root) return;
if (dupCandidates === null) { root.innerHTML = ''; return; }
const visible = dupCandidates.filter((p) => !dupDismissed.has(dupPairKey(p.a, p.b)));
const listHtml = visible.length ? visible.map(dupPairRowHtml).join('')
: '<div class="settings-note" style="margin:6px 0;">No likely duplicates found.</div>';
root.innerHTML = `<div class="settings-note" style="margin:8px 0 4px;">${visible.length} possible duplicate pair${visible.length === 1 ? '' : 's'} found${dupDismissed.size ? ` (${dupDismissed.size} dismissed)` : ''}:</div>
${listHtml}
${dupCompareOverlayHtml()}`;
hydratePhotoBackgrounds(root);
bindConnectionChips();
root.querySelectorAll('[data-dup-compare]').forEach((btn) => {
btn.addEventListener('click', () => {
const pair = dupCandidates.find((p) => dupPairKey(p.a, p.b) === btn.dataset.dupCompare);
if (pair) { dupCompareOpen = pair; renderDupFinder(); }
});
});
root.querySelectorAll('[data-dup-dismiss]').forEach((btn) => {
btn.addEventListener('click', () => { dupDismissed.add(btn.dataset.dupDismiss); renderDupFinder(); });
});
root.querySelectorAll('[data-dup-view-photo]').forEach((el) => {
el.addEventListener('click', async () => {
const url = await photoUrl(el.dataset.dupViewPhoto);
if (url) openLightbox(url);
});
});
const closeBtn = document.getElementById('dup-compare-close');
if (closeBtn) closeBtn.addEventListener('click', () => { dupCompareOpen = null; renderDupFinder(); });
root.querySelectorAll('[data-dup-merge-keep]').forEach((btn) => {
btn.addEventListener('click', () => {
const target = data.connections.find((x) => x.id === btn.dataset.dupMergeKeep);
const source = data.connections.find((x) => x.id === btn.dataset.dupMergeDrop);
if (!target || !source) return;
if (!confirm(`Merge "${source.name}" into "${target.name}"?\n\nEverything from "${source.name}" — photos, notes, ratings, tags, to-dos — is folded in, keeping "${target.name}"'s values wherever both have one. "${source.name}" is then removed.\n\nThis can't be undone.`)) return;
mergeConnectionInto(target, source);
data.connections = data.connections.filter((x) => x.id !== source.id);
dupCandidates = dupCandidates.filter((p) => p.a.id !== source.id && p.b.id !== source.id);
dupCompareOpen = null;
renderConnections();
renderOverviewRef();
queueSave();
renderDupFinder();
});
});
}

// Tinder appends " (shared)" to an interest it says you both have --
// stripSharedSuffix already exists so a flag rule listing "Hiking" matches
// either spelling, but the STORED value used to keep the literal
// "Hiking (shared)" text forever, showing up verbatim everywhere interests
// render. Trimmed before storing now; a genuinely shared one (the suffix
// was actually present, not just absent) is also folded into the
// interests flag rule's green list -- Tinder is telling you this is a real
// positive signal, the same as any other confirmed-good match criterion.
const SHARED_INTEREST_RE = /\(shared\)\s*$/i;
function markInterestGreen(cleanValue) {
if (!cleanValue) return;
let rule = data.flagRules.find((r) => r.field === 'interests');
if (!rule) {
rule = { id: 'default-interests-shared', field: 'interests', green: [], amber: [], red: [] };
data.flagRules.push(rule);
if (!data.flagRulesSeeded.includes(rule.id)) data.flagRulesSeeded.push(rule.id);
}
if (!Array.isArray(rule.green)) rule.green = [];
if (!Array.isArray(rule.amber)) rule.amber = [];
if (!Array.isArray(rule.red)) rule.red = [];
const norm = stripSharedSuffix(cleanValue).toLowerCase();
const alreadyColored = [...rule.green, ...rule.amber, ...rule.red]
.some((v) => stripSharedSuffix(v).toLowerCase() === norm);
// Never overrides a color the user already picked by hand -- this only
// fills in a fresh interest that isn't colored anywhere yet.
if (!alreadyColored) rule.green.push(cleanValue);
}
function processIncomingInterest(raw) {
const wasShared = SHARED_INTEREST_RE.test(String(raw || ''));
const clean = stripSharedSuffix(raw);
if (wasShared && clean) markInterestGreen(clean);
return clean;
}

// Everything a PROFILE screenshot/scrape can add beyond the basic scalar
// fields (bio, languages, nationality, interests, relationship-goal tag,
// drinking/smoking) -- shared by both the "update an existing connection"
// and "create a brand new one from this screenshot" paths, so a new
// connection no longer loses fields an update of the same screenshot would
// have kept (confirmed real: addNewConnectionFromCandidate used to skip
// this whole block entirely).
function applyProfileFieldsToConnection(existing, cand) {
const bio = String(cand.bio || '').trim();
const notes = String(existing.notes || '').trim();
if (bio && bio !== notes) existing.notes = notes ? `${notes}\n${bio}` : bio;
unionInto(existing.languages, cand.languages);
unionInto(existing.nationality, cand.nationality);
if (!Array.isArray(existing.interests)) existing.interests = [];
unionInto(existing.interests, (cand.interests || []).map(processIncomingInterest).filter(Boolean));
// "Looking for" is Bumble/Tinder's own relationship-goal question --
// TAG_FIELDS' relationshipTags, same field the Tinder console-snippet
// importer's Orientation/"Relationship type"/"Looking for" chip already
// writes into.
if (!Array.isArray(existing.relationshipTags)) existing.relationshipTags = [];
unionInto(existing.relationshipTags, cand.lookingFor ? [cand.lookingFor] : []);
// Own fields now (see blankConnection in state.js), captured verbatim --
// "Trying to quit" or "Socially, at the weekend" stores as exactly that,
// rather than being squeezed into a fixed Yes/No vocabulary that couldn't
// represent it. Fill-if-empty, same rule SCALAR_MERGE_FIELDS' own fields
// already follow: what you typed yourself outranks a re-scrape.
if (!String(existing.drinking || '').trim() && String(cand.drinking || '').trim()) existing.drinking = cand.drinking.trim();
if (!String(existing.smoking || '').trim() && String(cand.smoking || '').trim()) existing.smoking = cand.smoking.trim();
}

async function applyCandidateUpdate(existing, cand, isProfile, app) {
// photoIds are already durable -- see addNewConnectionFromCandidate's own
// comment on why this reads them rather than storing Blobs here.
for (const pid of cand.photoIds || []) {
existing.photoIds.push(pid);
if (!existing.photoId) existing.photoId = pid;
}
upsertIdentity(existing, { platform: app, handle: cand.name });
// Same merge semantics as mergeConnectionInto: fill gaps, never overwrite.
// What you typed yourself outranks what a model read off a screenshot.
const incoming = {
age: cand.age, job: cand.job, kids: cand.kids,
height: cand.height, education: cand.education,
};
SCALAR_MERGE_FIELDS.forEach((k) => {
if (!String(existing[k] || '').trim() && String(incoming[k] || '').trim()) existing[k] = incoming[k];
});
// location is a TAG_FIELDS member (multi-value) -- cand.location is still
// a single AI best-guess (a screenshot shows one thing), unioned in as one
// candidate value rather than fill-if-empty overwriting the whole array.
if (!Array.isArray(existing.location)) existing.location = [];
unionInto(existing.location, cand.location ? [cand.location] : []);
if (isProfile) applyProfileFieldsToConnection(existing, cand);
// Only move the stage forward, never back — a screenshot re-import
// shouldn't undo progress you've logged manually since (e.g. re-scanning
// an old "New Matches" screenshot after you've already met up).
if (cand.stage && (STAGE_RANK[cand.stage] ?? 0) > (STAGE_RANK[existing.stage] ?? 0)) {
existing.stage = cand.stage;
}
// A screenshot of an open chat is direct evidence you were in contact —
// re-importing one used to leave lastContact untouched, so re-scanning a
// WhatsApp/chat screenshot never cleared a "reach out" nudge even though
// the screenshot itself was proof you just had. Only "today" is known
// here, not when the screenshot was actually taken.
if (cand.stage === 'Chatting in app') existing.lastContact = todayStr();
}

// Combined upload scoped to ONE connection -- no match-selection dropdown,
// since the target is already known. Accepts individual photos and/or a
// composite profile screenshot together in one picker: each file is
// classified by its CONTENT aspect ratio (classifyProfileUpload, which
// trims letterbox/pillarbox bars first) into a photo (direct local
// resize+save, no AI) or a screenshot (banded AI parse). Both buckets fire
// concurrently -- neither waits on the other -- and the "how many full-res
// photos came in this batch" count is known synchronously from the file
// list itself, not from whichever finishes first, so the AI parse's photo
// crops can skip that many up front: no low-res duplicate ever sits next
// to a full-res photo of the same picture.
// `onStatus`, if given, replaces the two default status writes below --
// lets a caller with no `#parse-profile-status-${connId}` element in the
// DOM (the Capture Inbox triage card, which isn't a connection card) get
// the same progress/result text through its own UI instead.
async function applyDirectProfileUpload(files, connId, { onStatus } = {}) {
const conn = data.connections.find((c) => c.id === connId);
// `isHtml` lets the one MissingKeyError message below render a real
// Settings link -- every other call stays plain text through here.
const report = onStatus || ((msg, isHtml) => {
const el = document.getElementById(`parse-profile-status-${connId}`);
if (!el) return;
if (isHtml) el.innerHTML = msg; else el.textContent = msg;
});
if (!conn || !files.length) return;
report(`Reading ${files.length} file${files.length === 1 ? '' : 's'}…`);
try {
const classified = await Promise.all(files.map(async (f) => ({ f, ...(await classifyProfileUpload(f)) })));
const photoItems = classified.filter((c) => !c.isScreenshot);
const screenshotItems = classified.filter((c) => c.isScreenshot);
const skipCount = photoItems.length;

const [photoIds, screenshotResults] = await Promise.all([
Promise.all(photoItems.map(({ img, bounds }) => cropToContentBlob(img, bounds, 0.85, 900).then((b) => (b ? storePhoto(b) : null)))),
Promise.all(screenshotItems.map(({ f }) => extractProfileFromScreenshot(f, conn.app).catch((err) => { console.error('Profile parse failed:', err); return null; }))),
]);

photoIds.filter(Boolean).forEach((id) => {
if (!conn.photoIds.includes(id)) conn.photoIds.push(id);
});
if (!conn.photoId) conn.photoId = conn.photoIds[0] || null;

let parsedCount = 0;
for (const cand of screenshotResults) {
if (!cand) continue;
// applyCandidateUpdate now expects durable photoIds, not Blobs -- see its
// own comment (same fix as the pendingImports queue: store as soon as the
// bytes exist, not deferred until some later confirm step).
const blobs = (cand.photoBlobs || []).slice(skipCount);
cand.photoIds = [];
for (const blob of blobs) cand.photoIds.push(await storePhoto(blob));
await applyCandidateUpdate(conn, cand, true, conn.app);
parsedCount++;
}
recordImportRun('directProfileUpload', { scope: conn.name, count: photoIds.filter(Boolean).length + parsedCount });
const message = `Added ${photoIds.filter(Boolean).length} photo${photoIds.filter(Boolean).length === 1 ? '' : 's'}${parsedCount ? `, parsed ${parsedCount} screenshot${parsedCount === 1 ? '' : 's'}` : ''}.`;
renderConnections();
renderOverviewRef();
queueSave();
// After renderConnections(), not before -- it redraws this whole card
// (fresh, empty status span included), and report()'s default branch
// re-queries the DOM by id on every call rather than closing over a
// stale element, so this still lands correctly.
report(message);
} catch (err) {
console.error('Direct profile upload failed:', err);
if (err instanceof MissingKeyError) report(`Add an Anthropic API key in ${MISSING_KEY_LINK_HTML} first.`, true);
else report(`Couldn't read that: ${err.message || err}`);
}
}

function expandConnection(id) {
expandedConnections.add(id);
// Navigating here should always actually reveal the person. Without
// this, a connectionChipHtml link to anyone Archived/Faded/Got Away
// (see HIDDEN_BY_DEFAULT_STAGES above) silently did nothing visible --
// the tab switched, but the default list view was already filtering
// that connection out, so there was nothing for scrollAndFlash to find.
// Confirmed live via the Photo Quality panel, which skews toward exactly
// these stale/inactive matches.
const conn = data.connections.find((c) => c.id === id);
if (conn && HIDDEN_BY_DEFAULT_STAGES.has(conn.stage) && !showArchivedFaded) {
showArchivedFaded = true;
setLocalSetting('showArchivedFaded', true);
}
renderConnections();
// A search, drill-down or "no X" filter that doesn't include this person
// would leave nothing to scroll to (searching "Alona" then clicking "Ola"
// elsewhere): drop the filter so they show. A filter that already includes
// them is left alone.
if ((connectionSearchTerm.trim() || idFilter || emptyFieldFilter) && !document.querySelector(`[data-conn-row="${id}"]`)) {
clearFilters();
}
}

// The actual "you spoke to them" fact -- moves the reach-out clock
// forward, same mutation the row's own "Log contact" button always did
// (now shared, so a nudge's own quick-complete button -- see nudges.js
// -- does exactly the same thing rather than a parallel copy that could
// drift). Deliberately just the timestamp, not a stage change: contact
// doesn't imply progress, only that a conversation happened.
function logContactNow(connId) {
const conn = data.connections.find((x) => x.id === connId);
if (!conn) return;
conn.lastContact = todayStr();
queueSave();
}

// Marks (or unmarks) one specific todo on a connection -- shared by the
// row's own checkbox and a nudge's quick-complete button, same reasoning
// as logContactNow above.
function setTodoDone(connId, todoId, done) {
const conn = data.connections.find((x) => x.id === connId);
const todo = conn && conn.todos.find((t) => t.id === todoId);
if (!todo) return;
todo.done = done;
queueSave();
}

export {
renderConnections, initConnectionForm, expandConnection, CONN_STAGES, showDuplicatesAfterImport,
initSensitiveFields, setShowSensitiveFields, visibleTagFields, sensitiveFieldsShown,
filterByEmptyField, filterBySearch, filterByIds, clearFilters,
STAGE_RANK, setContactPicker, phoneWithFlagHtml, initRatingCategoriesSettings,
initFlagRulesSettings, unionInto, initHideArchivedFaded,
logContactNow, setTodoDone,
connectionPickerHtml, connectionPickerNewRowHtml, bindConnPickers, renderConnPicker, setConnPickerValue, applyDirectProfileUpload, applyProfileFieldsToConnection,
importMatchesListFile, importProfileScreenshotFile, importProfileWithPhotosFile, extractDatingScreenshot, renderPendingImports,
createBlankConnection, appHintFromFilename, isPriorityConnection, screenshotAppHint,
matchCandidates, mergeConnectionInto, connectionChipHtml, bindConnectionChips,
};
