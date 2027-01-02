// Which parts of the synced document move to per-record storage
// (server/records.php), and how each one is cut into rows. Pure: no state
// import, so it can be reused by the sync code, the check panel and tests.
//
// Kinds:
//   records   - array of objects with an `id`: one row per record
//   dated     - array keyed by a date field, no id: one row per date
//   singleton - the whole value as one row (small lists, caches of a scan)
//   prefs     - data.prefs, one row per pref key, so two devices editing
//               different prefs never collide
//
// Scope for now: Tasks, Health, Travel, Planner, Finances, the Airbnb
// collections (Overview tab) and Connections. Everything else stays in the
// whole document.

const CONNECTIONS_ENTRY = { key: 'connections', kind: 'records', tab: 'dating', label: 'Connections' };

const COLLECTIONS = [
// Tasks
{ key: 'tasks', kind: 'records', tab: 'tasks', label: 'Tasks' },
{ key: 'taskContexts', kind: 'singleton', tab: 'tasks', label: 'Task contexts' },
{ key: 'captureInbox', kind: 'records', tab: 'tasks', label: 'Capture inbox' },
{ key: 'captureDrafts', kind: 'records', tab: 'tasks', label: 'Capture drafts' },
// Health
{ key: 'healthDaily', kind: 'dated', dateField: 'date', tab: 'health', label: 'Health days' },
{ key: 'renphoDaily', kind: 'dated', dateField: 'date', tab: 'health', label: 'Renpho days' },
{ key: 'wellnessDaily', kind: 'dated', dateField: 'date', tab: 'health', label: 'Wellness days' },
// Travel
{ key: 'trips', kind: 'records', tab: 'travel', label: 'Trips' },
{ key: 'packingModules', kind: 'records', tab: 'travel', label: 'Packing modules' },
{ key: 'leaveYears', kind: 'records', tab: 'travel', label: 'Leave years' },
{ key: 'catSittingVisits', kind: 'records', tab: 'travel', label: 'Cat-sitting visits' },
// Planner
{ key: 'plannerEntries', kind: 'records', tab: 'planner', label: 'Planner entries' },
{ key: 'plannerActivities', kind: 'records', tab: 'planner', label: 'Planner activities' },
{ key: 'plannerExtraDays', kind: 'singleton', tab: 'planner', label: 'Planner extra days' },
// Finances
{ key: 'financeAccounts', kind: 'records', tab: 'finances', label: 'Accounts' },
{ key: 'subscriptions', kind: 'records', tab: 'finances', label: 'Subscriptions' },
{ key: 'subscriptionLeads', kind: 'records', tab: 'finances', label: 'Subscriptions found in mail' },
{ key: 'subscriptionScanRules', kind: 'records', tab: 'finances', label: 'Subscription scan exclusions' },
{ key: 'lettingLedger', kind: 'records', tab: 'property', label: 'Letting ledger' },
{ key: 'loans', kind: 'records', tab: 'property', label: 'Loans' },
{ key: 'moneyPlan', kind: 'singleton', tab: 'finances', label: 'Money plan' },
{ key: 'childArrangements', kind: 'singleton', tab: 'family', label: 'Child arrangements' },
{ key: 'marriottPoints', kind: 'singleton', tab: 'travel', label: 'Marriott points' },
{ key: 'vouchers', kind: 'records', tab: 'finances', label: 'Vouchers' },
{ key: 'loyaltyPrograms', kind: 'records', tab: 'finances', label: 'Loyalty programmes' },
{ key: 'loyaltyBalances', kind: 'records', tab: 'finances', label: 'Loyalty balances' },
{ key: 'switchOffers', kind: 'singleton', tab: 'finances', label: 'Switch offers' },
{ key: 'switchOffersHistory', kind: 'singleton', tab: 'finances', label: 'Switch offer history' },
{ key: 'accountValueReviews', kind: 'singleton', tab: 'finances', label: 'Account value reviews' },
{ key: 'annualPerks', kind: 'singleton', tab: 'finances', label: 'Annual perks' },
// Airbnb (Overview tab). Stays are never deleted now, so they have stable ids.
{ key: 'airbnbListings', kind: 'records', tab: 'property', label: 'Airbnb listings' },
{ key: 'airbnbReservations', kind: 'records', tab: 'property', label: 'Airbnb stays' },
{ key: 'airbnbKeys', kind: 'records', tab: 'property', label: 'Airbnb keys' },
{ key: 'airbnbKeyAssignments', kind: 'records', tab: 'property', label: 'Airbnb key assignments' },
{ key: 'airbnbRateProposals', kind: 'records', tab: 'property', label: 'Airbnb rate proposals' },
{ key: 'bookingRequests', kind: 'records', tab: 'property', label: 'Airbnb booking requests' },
{ key: 'bookingProjections', kind: 'records', tab: 'property', label: 'Booking projections' },
{ key: 'priceLedger', kind: 'records', tab: 'property', label: 'Price ledger (room-nights)' },
{ key: 'airbnbEarnings', kind: 'records', tab: 'property', label: 'Airbnb earnings export rows' },
{ key: 'airbnbCleaners', kind: 'singleton', tab: 'property', label: 'Airbnb cleaners' },
{ key: 'airbnbBlocks', kind: 'singleton', tab: 'property', label: 'Airbnb blocked nights' },
{ key: 'airbnbCleanerBlocks', kind: 'singleton', tab: 'property', label: 'Airbnb cleaner un-assignments' },
{ key: 'airbnbCleanerEvents', kind: 'singleton', tab: 'property', label: 'Airbnb cleaner events' },
{ key: 'wifiDevices', kind: 'singleton', tab: 'property', label: 'Wi-Fi devices' },
{ key: 'wifiVisits', kind: 'records', tab: 'property', label: 'Wi-Fi visits' },
// Home (v960): user settings and the last command sent, not the agent's readings (those are in WHOLE_DOC below).
{ key: 'climateSensorZones', kind: 'singleton', tab: 'property', label: 'Climate sensor rooms' },
{ key: 'climateNotes', kind: 'records', tab: 'property', label: 'Climate notes' },
{ key: 'showerResults', kind: 'records', tab: 'property', label: 'Shower clear-out results' },
{ key: 'sensorSetup', kind: 'singleton', tab: 'property', label: 'Climate sensor setups and offsets' },
{ key: 'blindLastSent', kind: 'singleton', tab: 'property', label: 'Blinds: last command sent' },
// Booking model (v960)
{ key: 'bookingHindcast', kind: 'singleton', tab: 'property', label: 'Booking model hindcast' },
// v961, batch 1 of the move out of the whole document (collections.js NOT_YET). 'records' where every item is
// given an id when the data loads (js/state.js); everything else one row for the whole value.
// Jobs, mail, media, shopping, Telegram
{ key: 'jobs', kind: 'records', tab: 'jobhunt', label: 'Jobs' },
{ key: 'mailSearches', kind: 'records', tab: 'overview', label: 'Mail searches' },
{ key: 'mailTopics', kind: 'records', tab: 'settings', label: 'Mail topics' },
{ key: 'mailRules', kind: 'records', tab: 'settings', label: 'Mail rules' },
{ key: 'mailDismissed', kind: 'singleton', tab: 'settings', label: 'Dismissed mail' },
{ key: 'mailLedger', kind: 'singleton', tab: 'settings', label: 'Mail ledger' },
{ key: 'readingList', kind: 'records', tab: 'media', label: 'Reading list' },
{ key: 'books', kind: 'records', tab: 'media', label: 'Books' },
{ key: 'mediaItems', kind: 'records', tab: 'media', label: 'Media items' },
{ key: 'kindleBooks', kind: 'records', tab: 'media', label: 'Kindle books' },
{ key: 'mediaRecSources', kind: 'records', tab: 'media', label: 'Media recommendation sources' },
{ key: 'mediaRecCandidates', kind: 'records', tab: 'media', label: 'Media recommendation candidates' },
{ key: 'apOrders', kind: 'records', tab: 'shopping', label: 'Agent Provocateur orders' },
{ key: 'inventory', kind: 'records', tab: 'shopping', label: 'Inventory' },
{ key: 'cashbackRates', kind: 'singleton', tab: 'finances', label: 'Cashback rates' },
{ key: 'cashbackTracked', kind: 'singleton', tab: 'finances', label: 'Cashback tracked' },
{ key: 'ebayResaleEstimates', kind: 'singleton', tab: 'shopping', label: 'eBay resale estimates' },
{ key: 'setCompletionFinds', kind: 'singleton', tab: 'shopping', label: 'Set completion finds' },
{ key: 'telegramThreads', kind: 'records', tab: 'settings', label: 'Telegram threads' },
{ key: 'telegramUnclaimed', kind: 'singleton', tab: 'settings', label: 'Telegram unclaimed' },
{ key: 'pendingImports', kind: 'records', tab: 'dating', label: 'Pending imports' },
// Settings-like lists and small values
{ key: 'calendars', kind: 'singleton', tab: 'overview', label: 'Calendars' },
{ key: 'ratingCategories', kind: 'singleton', tab: 'dating', label: 'Rating categories' },
{ key: 'recipeRatingCategories', kind: 'singleton', tab: 'menu', label: 'Recipe rating categories' },
{ key: 'ingredientReference', kind: 'singleton', tab: 'menu', label: 'Ingredient reference' },
{ key: 'ingredientAliases', kind: 'singleton', tab: 'menu', label: 'Ingredient aliases' },
{ key: 'flagRules', kind: 'singleton', tab: 'settings', label: 'Flag rules' },
{ key: 'loyaltyLabelKinds', kind: 'singleton', tab: 'finances', label: 'Loyalty label kinds' },
{ key: 'cassParticipants', kind: 'singleton', tab: 'finances', label: 'Cass participants' },
{ key: 'dayQueue', kind: 'singleton', tab: 'dating', label: 'Day queue' },
{ key: 'reachOutStageDays', kind: 'singleton', tab: 'dating', label: 'Reach-out stage days' },
{ key: 'ticker', kind: 'singleton', tab: 'overview', label: 'Ticker settings' },
{ key: 'hotelPrices', kind: 'singleton', tab: 'finances', label: 'Hotel prices' },
{ key: 'schoolCalendarUpdates', kind: 'singleton', tab: 'family', label: 'School calendar updates' },
{ key: 'claudeAnswers', kind: 'singleton', tab: 'settings', label: 'Claude answers' },
{ key: 'myName', kind: 'singleton', tab: 'settings', label: 'Your name' },
{ key: 'myPhone', kind: 'singleton', tab: 'settings', label: 'Your phone' },
{ key: 'myEmail', kind: 'singleton', tab: 'settings', label: 'Your email' },
{ key: 'myAddress', kind: 'singleton', tab: 'settings', label: 'Your address' },
{ key: 'myCity', kind: 'singleton', tab: 'settings', label: 'Your city' },
// v962, batch 2: every item is given an id when the data loads (js/state.js legacyId: derived from the item's
// content, so two devices give an old id-less item the same id).
{ key: 'habits', kind: 'records', tab: 'overview', label: 'Habits' },
{ key: 'goals', kind: 'records', tab: 'overview', label: 'Goals' },
{ key: 'recipes', kind: 'records', tab: 'menu', label: 'Recipes' },
{ key: 'providers', kind: 'records', tab: 'settings', label: 'Providers' },
{ key: 'businessIdeas', kind: 'records', tab: 'business', label: 'Business ideas' },
{ key: 'enhancementIdeas', kind: 'records', tab: 'settings', label: 'Enhancement ideas' },
// People. Until switched over, connections also keep their older sync
// (js/sync/connectionsync.js -> sync-connections.php); switching them over
// here retires that path.
CONNECTIONS_ENTRY,
// Shared
{ key: 'prefs', kind: 'prefs', tab: 'settings', label: 'Preferences' },
];

// v960: every top-level key of the synced document must be in exactly one of three places:
//   COLLECTIONS (above)  - in the record store. The default for anything new: a new collection of records goes
//                          here as kind 'records' (or 'dated'), a small list or settings object as 'singleton'.
//   NOT_YET              - user content still only in the whole document, waiting its turn to move (shadow first,
//                          then "Read from the store" in Settings, like the collections above).
//   WHOLE_DOC            - deliberately left in the whole document, with the reason: one-off seed markers, sync and
//                          scrape status, caches rebuilt by the app or the NAS agent, and fields the server writes
//                          into the document itself.
// unregisteredKeys() lists any key in none of them; the app logs it as an error at load and Settings -> Record
// store shows it in red, so a new data type can't quietly stay outside the record store.
const NOT_YET = {};
const WHOLE_DOC = {
schemaVersion: 'document format version',
agentInbox: 'written into the document by server/agent-write.php',
claudeSubscriptionUsage: 'written into the document by server/agent-write.php',
securityReport: 'latest weekly security check, replaced whole',
climateReport: 'latest weekly climate check, replaced whole',
settingsVault: 'encrypted secrets, kept as one sealed blob',
siteHealth: 'scrape status', scheduledRuns: 'scheduler status', importStatus: 'import status', calendarStatus: 'calendar sync status',
airbnbSyncStatus: 'sync status', airbnbCleanerSyncStatus: 'sync status', wifiPulledAt: 'sync timestamp', apOrdersLastCheckedAt: 'check timestamp',
apRefundsLastCheckedAt: 'check timestamp', modelCheck: 'check status', claudeApiSpend: 'usage counter', proxyRefusals: 'scrape status',
tickerCache: 'cache rebuilt by the app', marriottAvailability: 'cache rebuilt by a scrape',
climateReading: 'latest NAS agent reading, replaced every poll', heatingReading: 'latest NAS agent reading, replaced every poll',
providersConsolidated: 'one-off migration marker', voucherProviderBackfilled: 'one-off migration marker',
};
// One-off seed / migration markers: fooSeeded, fooSeededV3, ...
const MARKER_RE = /Seeded(V\d+)?$/;

function keyPlace(key) {
if (COLLECTIONS.some((e) => e.key === key)) return 'store';
if (Object.prototype.hasOwnProperty.call(NOT_YET, key)) return 'not-yet';
if (Object.prototype.hasOwnProperty.call(WHOLE_DOC, key) || MARKER_RE.test(key)) return 'whole-doc';
return '';
}
// v963: keys written by the app, the NAS agent or the server, not by a person: a reading, a status, a cache, a
// one-off marker. When two devices both changed one, the server's copy is kept as before, but it is not reported
// as a clash (there is no edit of yours to save). Everything in WHOLE_DOC except the three that hold your own
// content or the document's shape.
const NOT_QUIET = new Set(['schemaVersion', 'agentInbox', 'settingsVault']);
function isMachineWritten(key) {
return (Object.prototype.hasOwnProperty.call(WHOLE_DOC, key) && !NOT_QUIET.has(key)) || MARKER_RE.test(key);
}
function unregisteredKeys(keys) { return [...new Set(keys)].filter((k) => !keyPlace(k)).sort(); }

const ROW_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

// A key the server can store as an id. App ids are uid()s and dates already
// fit; anything else (an imported record with an odd id) is encoded rather
// than dropped, so no record is silently left out of the store.
function rowId(raw) {
const s = String(raw);
return ROW_ID_RE.test(s) ? s : `x.${Array.from(new TextEncoder().encode(s)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 190)}`;
}

// Ids go into page markup in hundreds of places, mostly without escaping, because the app's own never hold anything
// but letters, digits and simple punctuation. One that arrives from the store, a backup file or the server with a
// quote or an angle bracket in it was not made by the app, so those characters become "_" here, once, as records
// come in. The same text always becomes the same id, so links between records still match. Changes `value` in place.
const UNSAFE_ID_RE = /["'`<>]/;
const ID_KEY_RE = /^id$|Ids?$/;
const MAIL_MESSAGE_ID_RE = /^<[^\s<>"'`]+>$/; // an email's own Message-ID is written <like@this>
function cleanId(v) {
if (typeof v === 'string') return UNSAFE_ID_RE.test(v) && !MAIL_MESSAGE_ID_RE.test(v) ? v.replace(/["'`<>]/g, '_') : v;
return Array.isArray(v) ? v.map(cleanId) : v;
}
function cleanIds(value) {
if (Array.isArray(value)) { value.forEach(cleanIds); return value; }
if (!value || typeof value !== 'object') return value;
Object.keys(value).forEach((k) => {
const v = value[k];
if (typeof v === 'string' || Array.isArray(v)) {
if (ID_KEY_RE.test(k)) { const c = cleanId(v); if (typeof v === 'string' ? c !== v : c.some((x, i) => x !== v[i])) value[k] = c; }
}
if (v && typeof v === 'object') cleanIds(value[k]);
});
return value;
}

// Every row of one collection, as Map(rowId -> value). `value` is the
// document's current value for that key.
function rowsOf(entry, value) {
const rows = new Map();
if (entry.kind === 'singleton') {
if (value !== undefined) rows.set('value', value);
return rows;
}
if (entry.kind === 'prefs') {
if (value && typeof value === 'object') Object.keys(value).forEach((k) => rows.set(rowId(k), value[k]));
return rows;
}
if (!Array.isArray(value)) return rows;
const seen = new Map();
value.forEach((item, i) => {
const raw = entry.kind === 'dated'
? (item && item[entry.dateField]) || `index-${i}`
: (item && item.id) || `index-${i}`;
let id = rowId(raw);
// Two rows with the same date or id would overwrite each other in the
// store; keep both, numbered, so a comparison shows the duplicate.
const n = seen.get(id) || 0;
seen.set(id, n + 1);
if (n) id = `${id}~${n}`;
rows.set(id, item);
});
return rows;
}

// Where each row id sits in a records/dated array, using the same id and
// de-duplication rules as rowsOf, so a row received from the store can be
// found (and replaced or removed) in the document.
function rowIndex(entry, arr) {
const out = new Map();
if (!Array.isArray(arr)) return out;
const seen = new Map();
arr.forEach((item, i) => {
const raw = entry.kind === 'dated'
? (item && item[entry.dateField]) || `index-${i}`
: (item && item.id) || `index-${i}`;
let id = rowId(raw);
const n = seen.get(id) || 0;
seen.set(id, n + 1);
if (n) id = `${id}~${n}`;
out.set(id, i);
});
return out;
}

// cyrb53: a fast 53-bit string hash. Only used to notice that a row
// changed, never for security.
function hashString(str) {
let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
for (let i = 0; i < str.length; i++) {
const ch = str.charCodeAt(i);
h1 = Math.imul(h1 ^ ch, 2654435761);
h2 = Math.imul(h2 ^ ch, 1597334677);
}
h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// Key order can differ between devices for the same content (a migration
// adds a field at the end on one, a merge rebuilds the object on another),
// so rows are hashed in a canonical form with sorted keys.
function canonical(v) {
if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
if (v && typeof v === 'object') {
return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
return v === undefined ? 'null' : JSON.stringify(v);
}

function hashValue(v) {
return hashString(canonical(v));
}

// A short human label for a row, for the check panel.
function rowLabel(entry, id, value) {
if (entry.kind === 'dated') return id;
if (entry.kind === 'prefs') return id;
if (entry.kind === 'singleton') return entry.label;
const v = value || {};
return String(v.title || v.name || v.label || v.guestName || v.note || v.provider || v.date || id).slice(0, 60);
}

export { cleanIds, NOT_YET, WHOLE_DOC, isMachineWritten, keyPlace, unregisteredKeys, COLLECTIONS, rowsOf, rowIndex, rowId, hashValue, rowLabel };
