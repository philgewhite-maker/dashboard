import { kvGet, kvSet, kvSetMany, photoDelete } from './db.js';
import { mergeDocuments } from './sync/merge.js';
import { takeCopy, hasDailyCopy } from './localcopies.js';
import { hashValue, cleanIds } from './sync/collections.js';
import { uid, todayStr, daysAgoStr, last7Dates, daysSince, daysUntil } from './utils.js';
import { matchBrandLogo, matchBrandEntry, splitProvider } from './brandLogos.js';
import { DEFAULT_LETTING_CHANNELS, normaliseChannels, migrateStayChannel, migrateLeoJerry } from './channels.js';
import { splitLedgerNotes, migrateStays, dedupeStays, unlinkCopiedCodes, repairMigratedBookingDates, migrateVouchers, dedupeAccruals, migrateConnections, linkProviders } from './migrations.js';

const DATA_KEY = 'app-data';
const REV_KEY = 'app-data-rev'; // separate from DATA_KEY so it never leaks into backup exports
// Set (to an opaque token) in the same write as every local edit, and cleared
// by js/sync/autosync.js only once a push has carried that edit to the server.
// It is how a fresh page, or the service worker, knows this device holds edits
// the server has not seen. An IndexedDB key outside the document: never synced,
// never exported, not a local-settings entry.
const SYNC_DIRTY_KEY = 'sync-dirty';
const LOCAL_SETTINGS_KEY = 'local-settings'; // device-only: never synced, never exported in backups

function sampleData() {
const dates = last7Dates();
const mk = (pattern) => {
const obj = {};
dates.forEach((d, i) => { obj[d] = pattern[i]; });
return obj;
};
return {
habits: [
{ id: uid(), name: 'Morning run', completions: mk([true, true, false, true, true, false, false]) },
{ id: uid(), name: 'Read 20 min', completions: mk([true, true, true, true, false, true, true]) },
{ id: uid(), name: 'Meditate', completions: mk([false, true, true, false, true, true, false]) },
],
goals: [
{ id: uid(), title: 'Launch side project', category: 'Personal', progress: 65 },
{ id: uid(), title: 'Run a 10k', category: 'Health', progress: 40 },
],
jobs: [],
connections: [],
calendars: [], // array of tracked calendar NAMES, as they appear in Google Calendar
calendarStatus: {}, // name -> {found, title, date, syncedAt} — filled in by Sync
airbnbListings: [], // {id, label, icsUrl, prefix, colour} -- configured in Settings
airbnbReservations: [], // synced from each listing's ICS feed, see js/features/airbnb.js
mailLedger: [], // [{key, messageId, feature, outcome, from, subject, date, seenAt, tries, note, ref, produced:[{kind,id,label}]}] -- one row per Gmail message an importer has handled, so any one can be searched and retried; see js/features/mailledger.js
airbnbSyncStatus: {}, // listingId -> {ok, syncedAt, added, updated, removed, error}
airbnbCleanerEvents: [], // [{date, name}] -- last scan of "Cleaner - <Name>" events on the push-target calendar, see js/features/airbnb.js
airbnbCleanerSyncStatus: null, // {ok, syncedAt, error} for the cleaner-event scan above
airbnbCleaners: [], // names offered as draggable chips in the Cleaners pool -- see js/features/airbnb.js
airbnbBlocks: [], // [{id, listingId, from, to}] nights Airbnb's feed marks "Not available" (to exclusive): host blocks, not stays; replaced per listing on each Airbnb sync -- see js/features/airbnb.js
airbnbCleanerBlocks: [], // ["reservationId:edge"] stay edges the user un-assigned a cleaner from (x on the chip) -- see js/features/airbnb.js
airbnbKeys: [], // physical keyrings and their current custody -- see js/features/airbnb.js
airbnbKeyAssignments: [], // {id, keyId, reservationId} -- a key dragged onto a reservation, see js/features/airbnb.js
wifiDevices: {}, // MAC -> {hostname, net:'guest'|'home', firstSeen, lastSeen (ISO UTC), role, label} -- every device the router has listed, see js/features/wifipresence.js
wifiVisits: [], // {id: `${mac}_${from}`, mac, net, hostname, from, to|null (open), lastSeen, updated} -- one stretch of a device on the Wi-Fi, 120 days; see js/features/wifipresence.js
wifiPulledAt: '', // ISO UTC of the last successful wifi.events pull from the home agent (the next pull asks for changes since)
schoolCalendarUpdates: [], // one entry per detected term-date change, see js/features/schoolcalendar.js
// One entry per incomplete owned set a search has actually found a
// candidate for -- AP or eBay -- see js/features/setcompletion.js.
// Superseded (replaced), never stacked, per set key: a later search
// refreshes price/stock for the same set rather than piling up repeat
// finds for something not yet bought. Removed once the set completes
// (incompleteCoreSets() no longer lists it) -- same moment
// setCompletionSearches' own entry for that key is pruned.
setCompletionFinds: [],
leaveYears: [], // one per UK holiday year ever touched -- see js/features/leave.js
catSittingVisits: [], // {id, startDate, endDate, sitterName, connectionId, status, cost, sourceMessageId, notes, tripId} -- see js/features/catsitting.js
// Synced, cross-device rolling 12-month API spend -- js/ai.js's own
// recordUsage() already tracks this per-device in local-settings
// (unsynced); this is the merged total every device's own delta pushes
// into. See blankClaudeApiSpend below.
claudeApiSpend: null,
// Result of the monthly "newer model available for something that cost
// real money" check -- see js/features/modelcheck.js. {checkedAt,
// checkedMonth, flagMinCost, available: [model ids], findings: [...],
// dismissed: [finding keys]}. Synced (small) so the ticker tile shows on
// every device, even though the usage rows it was computed from are
// device-local.
modelCheck: null,
// Yearly payments a bank makes for keeping an account (Nationwide Fairer
// Share), copied from the bank-switch advisor's shared cache so the dated
// reminders and the ticker tile don't need the network. See yearlyperks.js.
annualPerks: [],
// Pro/Max subscription usage (5h/weekly %, glideslope, projected
// exhaustion) -- fed by an external scheduled task (get_usage only
// exists inside a live Claude Code session, see js/features/settings.js's
// own comment), never computable in-browser. null until that task's
// first run.
claudeSubscriptionUsage: null,
vouchers: [],
businessIdeas: [],
subscriptions: [],
// v975: subscription sign-ups/cancellations found in Gmail, one review item per sender domain
// (js/features/subscriptionscan.js). {id, domain, senderName, messages:[{id,subject,date,link,hint}], status, ai, ...}
subscriptionLeads: [],
// v975: senders/subjects the subscription scan leaves out before anything is grouped or read. {id, kind, value}
subscriptionScanRules: [],
enhancementIdeas: [],
financeAccounts: [], // bank/card accounts -- see js/features/financeaccounts.js, blankFinanceAccount() below
switchOffers: [], // [{id, bank, offer, eligible, reasoning, suggestedFromAccountId, dismissed, taskId, newAccountId}] -- last bank-switch-offers scan, see js/features/switchoffers.js
// Every past scan's raw extracted offers, oldest first, capped -- so the
// terms/bonuses MSE's page actually quoted over time are on file for real
// trend-watching (which bank's bonus crept up, how often a given bank's
// offer reappears) rather than only ever having the latest snapshot.
// {at, source: 'manual'|'auto', offers: [{bank, offer}]} -- see
// js/features/switchoffers.js's recordHistorySnapshot.
switchOffersHistory: [],
// A separate question from switchOffers above: not "what new switch
// bonus am I eligible for", but "is one of my OWN current accounts
// bringing so little ongoing benefit that moving it is worth
// considering" -- see js/features/switchoffers.js's checkAccountValue
// and js/ai.js's analyseOngoingAccountValue. {id, currentBank,
// currentAccountName, currentBenefitSummary, suggestedProvider,
// suggestedPerkSummary, cassSupported, futureEligibilityNote,
// recommendation, dismissed}.
accountValueReviews: [],
// The real, authoritative Current Account Switch Service participant
// list (currentaccountswitch.co.uk/banks-building-societies/) -- fetched
// and cached rather than asked of an AI web search, since this question
// has one exact right answer already published, not something to guess
// at. {list: ["santander", "hsbc uk bank plc", ...], fetchedAt}. See
// js/features/switchoffers.js's cassParticipants/isCassParticipant.
cassParticipants: { list: [], fetchedAt: '' },
mailSearches: [],
mailTopics: [], // {id, label, preferredActionIds} -- groups mail searches for display and picks which action buttons show, see js/features/mail.js
// Auto-run capture rules, created from a specific email via the Mail
// panel's own "Add rule" action (js/features/mail.js) -- the sender/
// subject-match sibling of data.prefs.captureRules' marker/suffix
// triggers. {id, label, from, subject, outcome} -- see blankMailRule.
mailRules: [],
// Physical things you've bought or that someone owns, in one list rather
// than per-person, because an item outlives whoever it was bought for:
// [{id, brand, style, piece, size, colour, holderId, acquiredAt, fromTaskId, notes}]
//
// `holderId` is a connection id when she has it, and '' when YOU do --
// which is the interesting state, not an edge case. An unassigned item
// is inventory: a real garment in a real size looking for someone it
// fits, and that runs the match the opposite way round from a want (a
// person looking for a thing). Ending a relationship sets holderId back
// to '' rather than deleting anything, because the item still exists.
// Behind the same sensitive gate as sizes -- see SENSITIVE_BLOCKS.
inventory: [],
cashbackRates: {}, // {"provider|merchant-slug": {percent, upTo, text, at, url}} -- see js/cashback.js
// Every retailer a price search (shopping.js's Tesco/Amazon/+1 search, or
// an Agent Provocateur want) has ever actually returned a result for --
// grows on its own, never hand-edited. {"merchant-slug": {name, addedAt}}.
// This is the list the weekly cashback sweep (js/features/scheduled.js's
// 'cashback-sweep' task) walks, so a retailer you've never searched never
// gets checked, and one you search even once stays checked from then on.
cashbackTracked: {},
// What an owned inventory piece might fetch secondhand, from a live eBay
// search -- keyed by "style|piece" lowercased (colour/size deliberately
// ignored, per the user's own framing: resale value tracks the style and
// piece, not the exact colourway or size someone happens to own), so two
// items that only differ by colour share one estimate rather than paying
// for the same search twice. {listings:[{name,price,condition,url}],
// estimate, checkedAt}. See js/features/shopping.js's resaleKey/
// checkEbayResaleValue.
ebayResaleEstimates: {},
scheduledRuns: {}, // {taskId: {at, trigger, skipped, claimBy, claimAt}}, plus nasRunner: {at, build, canGoogle, ran, failures} (the NAS runner's last visit) -- when each scheduled sync last ran, see js/features/scheduled.js. Synced deliberately: a sync run on the laptop doesn't need repeating on the phone.
mailDismissed: [], // {url, subject, from, dismissedAt} -- messages explicitly binned from Mail without becoming a task/trip leg/date event, see js/features/mail.js
tasks: [],
taskContexts: [...DEFAULT_TASK_CONTEXTS],
claudeAnswers: {},
prefs: { ...DEFAULT_PREFS },
};
}

// The multi-value (array) fields on a connection that behave as tags: edited
// as chips on the connection, grouped into chips in Connections Overview, and
// bulk-assignable from there. Declared once here, next to the migrations that
// guarantee they exist, so the editor and the overview can't drift apart.
// `sensitive` fields stay hidden (and out of search and grouping) unless this
// device opts in — the data still syncs, only the display is per-device.
// How much the Calendar and Mail panels fetch. Part of the synced document
// rather than device-local settings: "show me 3 upcoming events" is a
// preference about your dashboard, not about this particular browser, so it
// should follow you to your phone.
// Fallbacks for a row that doesn't set its own limit. Blank on a row means
// "no limit" for days and "use this default" for count, so leaving the boxes
// empty stays the simple case.
const DEFAULT_PREFS = {
// v954: admin pages on the home network, js/features/homelinks.js: [{id, label, url, panel}]; panel = the
// panel id whose header also shows it ('' = Settings only). Seeded with the NAS/router addresses in use;
// the Plex, Radarr, Sonarr and NAS-admin ports are those apps' defaults and may need correcting.
homeLinks: [
{ id: 'hl-ha', label: 'Home Assistant', url: 'http://192.168.0.70:8123', panel: 'heating-panel' },
{ id: 'hl-router', label: 'Router', url: 'http://192.168.0.1', panel: 'wifi-panel' },
{ id: 'hl-nas', label: 'NAS (QTS)', url: 'http://192.168.0.70:8080', panel: '' },
{ id: 'hl-plex', label: 'Plex', url: 'http://192.168.0.70:32400/web', panel: 'media-panel' },
{ id: 'hl-radarr', label: 'Radarr', url: 'http://192.168.0.70:7878', panel: 'media-panel' },
{ id: 'hl-sonarr', label: 'Sonarr', url: 'http://192.168.0.70:8989', panel: 'media-panel' },
],
// Where a stay came from (js/channels.js): [{id, name, group:'platform'|'ownsite'|'personal', feePct, countsAsDemand,
// longLetDefault, active}]. Edited in Settings -> Finances -> Booking evaluator. Built-in ids can be deactivated, not removed.
lettingChannels: DEFAULT_LETTING_CHANNELS.map((c) => ({ ...c })),
// Set once the Leo & Jerry long-let migration (js/channels.js migrateLeoJerry) has made, or found, its stay, so a
// deliberate "Split back" is not undone by the migration on the next load.
leoJerryLongLetDone: false,
calendarEventCount: 1,
mailResultCount: 5,
airbnbCalendarId: '', // which Google Calendar "Push to Google Calendar" targets -- picked once, remembered
// Gmail message ids already turned into a lettingLedger cancellation
// entry (js/features/airbnb.js's syncCancellationsFromEmail) -- needed
// because the reservation record ITSELF is gone by the next ICS sync
// (a cancelled booking simply isn't in the feed any more), so there's
// no field on a surviving record to mark "already processed" the way
// guestName does for syncGuestNamesFromEmail. A flat id list, not an
// object -- there's no per-id state to track beyond "seen or not".
airbnbCancellationsSeen: [],
switchOffersCheckedAt: '', // ISO date of the last bank-switch-offers scan -- drives the 30-day nudge, see js/features/switchoffers.js
// Per letting-income owner (same ownerKey as js/features/letting.js's
// own ownerKeyFor -- a connection id, or a lowercased typed name for
// someone with no listing of their own yet), what UK tax would apply to
// THEIR gross letting income: {ratePct, allowance}. Tax years run 6
// April to 5 April (taxYearFor, letting.js) -- fixed by HMRC, not
// something to store a setting for, so only rate/allowance are kept
// here. {"<ownerKey>": {ratePct: 20, allowance: 1000}, ...}.
lettingTaxByOwner: {},
// Airbnb Superhost inputs the feeds don't carry, per letting owner (same key as above): {holds, responseRate, hostCancellations}.
// Guest ratings themselves live on the stay (airbnbReservations.reviewRating) -- see js/features/superhost.js.
superhostByOwner: {},
// Things you changed on a listing (photos, title, price, minimum stay...), drawn as markers on the model-drift charts
// (js/features/modeldrift.js): [{id, listingId ('' = every room), date, note}].
listingEvents: [],
// Gmail message ids of Airbnb review emails already applied to a stay (js/features/airbnbreviews.js).
airbnbReviewMailSeen: [],
// The two monthly targets drawn as reference lines on the letting-income
// chart (js/features/letting.js) -- per owner-group (keyed by letting.js's
// own group key: '__mine__', or an ownerKey for another owner), and additive
// across whichever groups the chart's multi-select currently has ticked.
// {"__mine__": {aggressive: 2700, normal: 1700}, "<ownerKey>": {...}}.
// User-editable rather than hardcoded, since an aspirational figure like
// this is exactly the kind of thing that changes over time. Starts empty
// -- letting.js's lettingChartTargetsFor() supplies Mine's original
// 2700/1700 as a fallback default only until something is actually set,
// and migrates the old single flat {aggressive,normal} shape (before
// targets were per-person) into here under '__mine__' the first time it
// runs into one.
lettingChartTargets: {},
// What one clean costs -- consulted only by the average-night-rate
// calculation (letting.js's nightRateFor): gross income minus one
// cleaning cost up front, minus another for every full 7 days of the
// stay (a longer stay needs a mid-stay clean), divided by nights.
// Edited inline in the Letting income panel rather than a separate
// Settings section, same reasoning setCompletionSizeBounds already
// uses -- nothing else reads it.
airbnbCleaningCost: 50,
// Whether the charts draw the latest saved void projection (bookingprojection.js).
showProjection: true,
// The booking evaluator's own assumptions (js/features/bookingmodel.js), edited in
// Settings -> Finances -> Booking evaluator. Every figure is a starting assumption the
// model blends with your own data. The first room's clean is airbnbCleaningCost above;
// cleanExtra is each further room turned over the same day. ownUse* are what an empty
// night is worth to you (nights: Fri and Sat are the weekend ones); ownUseSecondPct is a
// second room empty the same night, as a % of its own value. leadMedian is the median
// days ahead a booking arrives, by the stay's month (Jan..Dec), christmasLead for
// 20 Dec - 2 Jan. rooms: {roomKey: {include, weight, minNights, priceWeekday,
// priceWeekend}}, blank prices = derived from achieved rates.
bookingEvaluator: {
cleanExtra: 30,
hassleWeekday: 15, hassleWeekend: 0,
ownUseWeekday: 25, ownUseWeekend: 40, ownUseSecondPct: 50,
directWeight: 1, guestNoReviews: 0.95, guestLowRating: 0.85, lowRatingBelow: 4.5,
lateCancelDays: 5, lateCancelPayPct: 50,
leadMedian: [17, 17, 17, 25, 25, 35, 35, 35, 21, 21, 21, 17], christmasLead: 300,
// Requests a minimum stay of 2+ nights hides: as a % of the usual requests, extra 1-night ones that appear if the
// minimum is lowered to 1 (a guess; your own history cannot show them).
oneNightDemandPct: 10,
// Median nights of a stay the model draws, overriding what your requests and stays say; null = learn it from them.
stayMedian: null,
// Discounts, mirroring Airbnb's own structure, per channel: booked within `days` of arrival takes `pct`; a stay of
// at least `nights` takes `pct`; the largest step of each kind applies and the two combine. They are what the
// model undoes to get from a payout back to a raw nightly rate, and applies to the simulated bookings. The
// guest-rating and special-offer discounts have no source and are not modelled.
// `listings` holds one Airbnb listing's own steps, keyed by its Airbnb listing id (the digits before ".ics" in its
// calendar link; a listing's own record id works too): {shortNotice, length, topRatedPct}. A listing with an entry
// uses it instead of the shared `airbnb` steps. Seeded from the listings' Airbnb settings as read on 14 Nov 2026
// (weekly = 7 nights, monthly = 28, the "trip length" discount = 5); only today's settings are known, so the model
// undoes them on past stays as if they had always been so.
discounts: {
airbnb: { shortNotice: [{ days: 10, pct: 5 }, { days: 5, pct: 10 }], length: [] },
direct: { shortNotice: [], length: [] },
listings: {
'1635499706498185151': { shortNotice: [{ days: 10, pct: 5 }, { days: 5, pct: 10 }], length: [{ nights: 5, pct: 5 }, { nights: 7, pct: 10 }, { nights: 28, pct: 18 }], topRatedPct: 15 },
'1437224781619025669': { shortNotice: [{ days: 2, pct: 10 }], length: [{ nights: 7, pct: 10 }, { nights: 28, pct: 20 }], topRatedPct: 0 },
'1651495519889440619': { shortNotice: [{ days: 8, pct: 5 }, { days: 3, pct: 10 }], length: [{ nights: 5, pct: 5 }, { nights: 7, pct: 10 }, { nights: 28, pct: 15 }], topRatedPct: 15 },
},
},
// Rating stages (model v6). A new listing's promotion: % off for bookings made before its third review, undone on
// those stays. superhostFrom: the date your own listings gained Superhost ('' = never); superhostListings:
// {listing id: date} for a listing run by someone else. topRatedGuestSharePct: the share of bookings assumed to come
// from guests who get a listing's top-rated-guest discount (a guess; nothing on record says which guests did).
// stagePriors: where the model starts before your own before/after data corrects it: nightly rate with no rating,
// and as a Superhost, as a % against a rated listing (unsourced third-party figures), and the same for requests as a
// multiple (1 = no effect: no figure was found).
newListingDiscountPct: 5, // v943: the owner's call, a net 5% (was 15%)
superhostFrom: '2026-01-01', superhostListings: {},
// Which listings are your own (record ids): null = worked out, a listing whose owner is called Phil or that has none.
ownListingIds: null,
topRatedGuestSharePct: 50,
// Superhost (27 Nov 2026, owner's call): +2.5% on the rate and +2.5% on requests, half each of a 5% effect. Your 19 stays
// from the Superhost spell showed no premium against the old +14% (part of it may be in demand, or hidden by Guest
// favourite coming first); a Guest favourite status of its own is to follow once its dates are known.
stagePriors: { newAdrPct: -16, superhostAdrPct: 2.5, newDemand: 1, superhostDemand: 1.025, favouriteAdrPct: 2.5, favouriteDemand: 1.025 },
// Guest favourite, by listing record id: 'reviews' = from its 6th review on record, or the date it was gained. It stacks
// on the rating stage (+favouriteAdrPct on the rate, x favouriteDemand on requests). Seeded 27 Nov 2026 from the owner:
// the two owner-held listings (En-Suite and Double) gained it after their 6th review.
guestFavouriteListings: { '28jwkbim4b4': 'reviews', ecw6zeyngzc: 'reviews' },
// Model v7's guest price (js/features/guestprice.js, which holds the same values as its fallback). Per Airbnb listing id:
// roomTypes 'ensuite' | 'shared'; cleaningFees are the LISTED amounts {perStay, shortStay, shortStayMaxNights}, scaled to
// received money by the model. No platform fee is modelled: all income is received money. Read 14 Nov 2026;
// shortStayMaxNights 2 is an assumption. Left out of the model's random seeds, so editing them does not reshuffle draws.
guestPrice: {
roomTypes: { '1635499706498185151': 'shared', '1437224781619025669': 'ensuite', '1651495519889440619': 'ensuite' },
cleaningFees: {
'1635499706498185151': { perStay: 75, shortStay: 55, shortStayMaxNights: 2 },
'1437224781619025669': { perStay: 95, shortStay: 75, shortStayMaxNights: 2 },
'1651495519889440619': { perStay: 95, shortStay: 75, shortStayMaxNights: 2 },
},
},
// Elasticity of bookings to the all-in guest price (negative): UNSOURCED priors (PRICING-PLAN.md E), by room type,
// x a month-of-stay multiplier (Jan..Dec), x shortNoticeMult within shortNoticeDays; priorSd = how sure; fits = a
// listing's own fit from the price ledger {listingId: {value, se, n, fittedOn}}, empty until that phase.
elasticityPrior: { ensuite: -1.0, shared: -1.8, season: [1.2, 1.2, 1.2, 1.0, 1.0, 0.8, 0.8, 0.8, 1.0, 1.0, 1.2, 1.0], shortNoticeDays: 7, shortNoticeMult: 1.2, priorSd: 0.5, fits: {} },
gapDiscountPct: 20, gapMaxNights: 3,
// The day the void-filling cuts began (bookingmodel.js calibrate): a stay booked before it is taken to have had no void cut,
// so none is undone on it. Aggressive void filling started with the model, early Nov 2026; little before. '' = always.
voidCutFrom: '2026-11-01',
// The day you began using the short-notice and length-of-stay discounts in earnest (bookingmodel.js calibrate): they are
// undone only on stays booked from it. Late Oct 2026, when bookings ramped up; '' = undone on every past stay.
discountsFrom: '2026-10-25',
elasticity: 1.5, enquiryWeight: 0.3,
// [{id, roomKey, from, to}]: times a room wasn't offered (in use, off Airbnb), left out of
// the occupancy the evaluator calibrates demand to.
unavailable: [],
// [{id, roomKey, from, to, minNights|null, discountPct, madeOn}]: what you set on Airbnb for a stretch of nights (a minimum
// stay and/or a price cut), so projections play those nights that way (js/features/bookingmodel.js, lettingoccupancy.js).
voidPlans: [],
// [{id, name, roomKey ('' = every room), rule 'fixed'|'nth'|'easter'|'once', month 1-12, day 1-31, weekday 0 (Sun)-6, nth 1-4 or -1 (last), offset (easter),
// announced bool, dates ['YYYY-MM-DD'] (announced real first nights, replacing the rule in their year),
// date 'YYYY-MM-DD' (once), nights 1-60, upliftPct, demandPct|null}]: the yearly events calendar that lifts a night's price
// (bookingmodel.js eventFactorsAt) and, with demandPct, the demand for check-ins on it (eventDemandAt).
events: [],
// [{id, roomKey, from, last (YYYY-MM-DD, inclusive), weekday £, weekend £|null, reason, demandPct|null, setOn, channel}]:
// nightly prices you set on Airbnb, as Airbnb shows them; on those nights they replace the model's own price
// (bookingmodel.js setRateAt).
setRates: [],
// {lengths, leads, pct[length][lead]}: your own void-filling cut by void length (nights) and days before check-in
// (bookingmodel.js voidCutFor); replaces gapDiscountPct/gapMaxNights. Seeded from the owner's hand-drawn grid (25 Nov 2026).
// min1: cells where you also drop the minimum stay to 1 night (2-night voids up to 40 days out, 3-night up to 30, 4-night
// up to 5). A 1-night void gets nothing.
voidGrid: {
lengths: [2, 3, 4, 5, 6, 7], leads: [5, 10, 20, 30, 40],
pct: [[25, 25, 20, 20, 20], [20, 20, 20, 20, 20], [20, 20, 20, 20, 10], [20, 20, 20, 10, 10], [20, 20, 10, 10, 0], [10, 10, 10, 0, 0]],
min1: [[true, true, true, true, true], [true, true, true, true, false], [true, false, false, false, false], [false, false, false, false, false], [false, false, false, false, false], [false, false, false, false, false]],
},
// What each channel keeps of what the guest pays, % (Airbnb host fee 15.5% + 20% VAT): bookingmodel.js channelKeep.
channelFees: { airbnb: 18.6, direct: 0 },
// Fri/Sat price over Sun-Thu, %: the starting point your stays then move (bookingmodel.js calibrate, upliftFit).
weekendUpliftPct: 20,
// London's yearly price rise carried onto future nights, %: bookingmodel.js basePrice (marketRiseAt). Not on nights you've priced.
marketRisePct: 5,
// Factors the monthly model review has applied, on top of the starting assumptions (js/features/modelreview.js):
// {demand, lead, cancel, appliedOn, note, history:[{on, demand, from, n}]}. 1 = no correction.
calibration: { demand: 1, lead: 1, cancel: 1, appliedOn: '', note: '', history: [] },
rooms: {},
},
// {lastRunAt} -- gates js/features/airbnbrates.js's own quarterly
// cadence, same shape setCompletionSearches/resaleEstimateChecks
// already use for their own recheck gates.
airbnbRateReviewChecks: {},
// What the monthly recommendations check (js/features/mediarecs.js) scores
// candidates against -- `genres` are TMDb genre NAMES (catalogue.js's
// TMDB_GENRES), `minRating` is a TMDb vote_average floor (0-10, 0 = no
// floor) applied only to candidates that HAVE a rating (an album/book
// with no TMDb rating is never excluded by a floor meant for film/TV).
// `aiTopUp` opts into an extra AI pass over the deterministic ranking --
// see mediarecs.js's own header for what that pass does and doesn't do.
mediaPreferences: { genres: [], minRating: 0, aiTopUp: false },
mediaRecsLastRun: '', // ISO date -- the monthly gate in js/features/mediarecs.js
// Per-site gate for the school/uni term-date watch (js/features/
// schoolcalendar.js): {key: {lastCheckedAt, baselineHash, foundYear}}.
// baselineHash is a cheap content digest (no AI -- the whole point is a
// weekly check that costs nothing when nothing changed), compared
// year over year; foundYear records which year's change was last
// surfaced, so the watch naturally resumes once the calendar rolls
// past the next 1 May.
schoolCalendarChecks: {},
schoolCalendarId: '', // which Google Calendar the Family tab's "Push" buttons target -- same picked-once-remembered pattern as airbnbCalendarId above
// Per-set backoff gate for the weekly set-completion search
// (js/features/setcompletion.js) -- keyed by inventorySets()' own key
// (brand|style|colour, lowercased, same convention that function
// already uses). `attempts` drives the backoff schedule (weekly for
// the first 4, then monthly, then quarterly, then twice-yearly
// forever -- see intervalForAttempt in setcompletion.js);
// `lastCheckedAt` is when this set was last actually searched (AP, and
// eBay once attempts warrant it). Pruned of any key no longer present
// in incompleteCoreSets() every run, so this can't grow unboundedly
// with stale entries for sets since completed or deleted.
setCompletionSearches: {},
// {resaleKey (style|piece, see shopping.js): {lastCheckedAt}} -- a
// flat monthly refresh, not an attempt-based backoff like
// setCompletionSearches above: a resale estimate never "gives up",
// prices just drift slowly, so a steady interval is the right shape,
// not a taper. Keyed by the SAME resaleKey data.ebayResaleEstimates
// itself already uses, so the two stay about the same item.
resaleEstimateChecks: {},
// Min/max bounds the weekly search won't look outside of -- an
// unbounded size match is actively misleading (a 32A or an F cup is
// both unlikely to be useful and disproportionately likely to be the
// one leftover size still in stock). Consulted only by
// setcompletion.js, edited directly in the Inventory panel rather than
// a separate Settings section since nothing else ever reads it.
setCompletionSizeBounds: { braBandMin: 32, braBandMax: 36, braCupMin: 'B', braCupMax: 'D', knickersMin: 2, knickersMax: 4 },
// Which scheduled syncs are turned OFF, and how often the rest may run
// (see js/features/scheduled.js). Stored as the exceptions rather than
// the enabled list so a task added later is on by default -- the point
// of the feature is not having to remember, which an opt-in list would
// quietly undo every time a new sync appeared.
scheduledOff: [],
scheduledIntervalHours: 6,
nasRunner: { enabled: false }, // the NAS runs the scheduled syncs too (home-agent/apprunner.py); see js/features/scheduled.js
// Which diet-analysis sections actually matter to this household --
// purely a UI declutter (see recipes.js's dietInterestOn): every
// ingredient still gets fully assessed and cached regardless, so
// turning one back on needs no new AI call. Defaults to ALL of them --
// a recipe nobody's touched this preference on looks exactly as it
// always has, same rule the whole diet-analysis feature follows.
dietInterests: ['macros', 'fodmap', 'diabetic', 'allergens', 'dietaryFlags'],
// Cutoffs behind the auto-derived "Diet tags" (High protein/Low
// calorie/High fibre/High antioxidant -- see recipes.js's
// recipeDietTags). Unlike the FODMAP gram thresholds or glycemic-load
// bands above (published, clinical, deliberately fixed), none of these
// four has one universal "correct" number -- highProteinPctEnergy is
// the one real published figure here (EU "high protein" claim, >=20%
// of energy from protein); the other three are reasonable defaults a
// household is meant to actually tune, not settled science.
dietTagThresholds: {
highProteinPctEnergy: 20,
lowCalorieKcalPerServing: 400,
highFibrePerServingG: 6,
highAntioxidantMmolPerServing: 5,
},
// Shared-link auto-routing: when a URL shared to the app matches one of
// these rules, run the named action instead of just filing a task. See
// js/features/sharetarget.js -- SHARE_ACTIONS is the registry of what
// `action` can be (only 'recipe' is wired today; the model is
// deliberately open for airbnb/event/etc. later). `host` is matched by
// exact or dot-boundary suffix; `path` (optional, '' = any) is a plain
// substring the URL's pathname must contain, so a rule can be as
// specific as airbnb.co.uk + '/rooms/' without also catching
// '/guest/messages/'. Starter set is recipe sites since that's the one
// working action.
shareUrlRules: [
{ id: 'seed-bbcgoodfood', host: 'bbcgoodfood.com', path: '', action: 'recipe' },
{ id: 'seed-seriouseats', host: 'seriouseats.com', path: '', action: 'recipe' },
{ id: 'seed-allrecipes', host: 'allrecipes.com', path: '', action: 'recipe' },
{ id: 'seed-bonappetit', host: 'bonappetit.com', path: '', action: 'recipe' },
{ id: 'seed-smittenkitchen', host: 'smittenkitchen.com', path: '', action: 'recipe' },
{ id: 'seed-recipetineats', host: 'recipetineats.com', path: '', action: 'recipe' },
{ id: 'seed-nytcooking', host: 'cooking.nytimes.com', path: '', action: 'recipe' },
{ id: 'seed-delicious', host: 'deliciousmagazine.co.uk', path: '', action: 'recipe' },
{ id: 'seed-tinder-share', host: 'go.tinder.com', path: '', action: 'superlike' },
{ id: 'seed-tesco', host: 'tesco.com', path: '', action: 'supermarket' },
{ id: 'seed-amazon', host: 'amazon.co.uk', path: '', action: 'supermarket' },
// Film/TV and music sites: a shared link from any of these is
// almost always "I want to watch/listen to this".
{ id: 'seed-imdb', host: 'imdb.com', path: '', action: 'media' },
{ id: 'seed-letterboxd', host: 'letterboxd.com', path: '', action: 'media' },
{ id: 'seed-themoviedb', host: 'themoviedb.org', path: '', action: 'media' },
{ id: 'seed-trakt', host: 'trakt.tv', path: '', action: 'media' },
{ id: 'seed-rottentomatoes', host: 'rottentomatoes.com', path: '', action: 'media' },
{ id: 'seed-spotify', host: 'open.spotify.com', path: '', action: 'media' },
{ id: 'seed-bandcamp', host: 'bandcamp.com', path: '', action: 'media' },
{ id: 'seed-discogs', host: 'discogs.com', path: '', action: 'media' },
{ id: 'seed-applemusic', host: 'music.apple.com', path: '', action: 'media' },
],
// A second, explicit-intent way into the same outcomes shareUrlRules
// routes to (js/features/captureOutcomes.js's CAPTURE_OUTCOMES) --
// `trigger` is a bare letter, the same vocabulary regardless of which
// sense detects it: a hand-drawn/highlighted letter in a shared photo's
// corner (inputMethod 'imageMarker', read by AI vision), or a `#<letter>`
// suffix on a shared link (inputMethod 'urlSuffix', read by the URL
// parser, no AI needed). "T always means task" is one fact to remember,
// not two. An explicit trigger is a deliberate override -- it bypasses
// shareUrlRules' own host/path inference entirely ("I want this as a
// task today regardless of what site it's from").
captureRules: [
{ id: 'seed-marker-task', inputMethod: 'imageMarker', trigger: 'T', outcome: 'task' },
{ id: 'seed-marker-reading', inputMethod: 'imageMarker', trigger: 'R', outcome: 'reading' },
{ id: 'seed-marker-supermarket', inputMethod: 'imageMarker', trigger: 'S', outcome: 'supermarket' },
{ id: 'seed-marker-media', inputMethod: 'imageMarker', trigger: 'M', outcome: 'media' },
{ id: 'seed-suffix-task', inputMethod: 'urlSuffix', trigger: 'T', outcome: 'task' },
{ id: 'seed-suffix-reading', inputMethod: 'urlSuffix', trigger: 'R', outcome: 'reading' },
// Explicit-intent catch-all for a shared product link from anywhere
// OTHER than tesco.com/amazon.co.uk (those two route automatically via
// shareUrlRules above) -- domain rules can't enumerate every retailer,
// so "#S" is how any of them reaches the Supermarket list.
{ id: 'seed-suffix-supermarket', inputMethod: 'urlSuffix', trigger: 'S', outcome: 'supermarket' },
{ id: 'seed-suffix-media', inputMethod: 'urlSuffix', trigger: 'M', outcome: 'media' },
// A third sense: a word ("zxc") + the trigger letter in an EMAIL
// SUBJECT, read on Mail's own "Refresh mail" (js/features/mail.js's
// processMailMarkers) rather than by a photo/URL share. "zxc" survives
// Gmail's own search tokenizer where "#" silently doesn't (confirmed
// live: subject:(#DATE#) quietly degraded to matching the bare word
// "date") -- so a dedicated Mail search for the word "zxc" is what
// actually gets a hard-to-filter forwarded/replied email into this
// app at all; the trigger letter after it is what this app then does
// with it. Event/Trip leg (below) are commitMode:'draft' -- they queue
// a reviewable draft (data.captureDrafts) rather than creating
// anything outright, since which trip or whether extraction found
// anything usable is a real decision, unlike Task/Reading/Supermarket.
{ id: 'seed-subject-event', inputMethod: 'emailSubject', trigger: 'D', outcome: 'dateEvent' },
{ id: 'seed-subject-tripleg', inputMethod: 'emailSubject', trigger: 'L', outcome: 'tripLeg' },
// Same T/R/S vocabulary as imageMarker/urlSuffix above, now reachable
// from a subject line too -- "T always means task" regardless of
// which of the three senses detects it.
{ id: 'seed-subject-task', inputMethod: 'emailSubject', trigger: 'T', outcome: 'task' },
{ id: 'seed-subject-reading', inputMethod: 'emailSubject', trigger: 'R', outcome: 'reading' },
{ id: 'seed-subject-supermarket', inputMethod: 'emailSubject', trigger: 'S', outcome: 'supermarket' },
{ id: 'seed-subject-media', inputMethod: 'emailSubject', trigger: 'M', outcome: 'media' },
],
// How a want on the Media tab actually gets satisfied, per kind. An
// ordered list, because the answer is usually "whichever of these
// applies first": a film on a service you already pay for needs
// nothing bought or downloaded, while the same film elsewhere does.
//
// Deliberately only INTENT lives here. What counts as a good file --
// h265 over h264, no Dolby Vision, under a size per hour, a preferred
// release group -- belongs in Radarr/Sonarr/Lidarr's own quality
// profiles and custom formats, which exist to express exactly that.
// A route carries at most the NAME of the profile to request, so the
// *arr stays the one place those rules are written.
//
// `search` routes are just URL templates, and deliberately not a
// curated list: fill in whichever source you use. Placeholders are
// {title} {creator} {year} {isbn} {q}, each URL-encoded, where {q} is
// title and creator together.
mediaRoutes: {
film: [
{ id: 'seed-film-stream', type: 'stream', label: 'Watch on a service you subscribe to' },
{ id: 'seed-film-download', type: 'download', label: 'Request a download', profile: '' },
],
tv: [
{ id: 'seed-tv-stream', type: 'stream', label: 'Watch on a service you subscribe to' },
{ id: 'seed-tv-download', type: 'download', label: 'Request a download', profile: '' },
],
book: [
{ id: 'seed-book-buy', type: 'buy', label: 'Buy a copy', context: 'Aspirational purchases' },
{ id: 'seed-book-openlibrary', type: 'search', label: 'Borrow on Internet Archive', urlTemplate: 'https://archive.org/search?query={q}' },
{ id: 'seed-book-gutenberg', type: 'search', label: 'Project Gutenberg (out of copyright)', urlTemplate: 'https://www.gutenberg.org/ebooks/search/?query={q}' },
],
album: [
{ id: 'seed-album-buy', type: 'buy', label: 'Buy it', context: 'Aspirational purchases' },
{ id: 'seed-album-bandcamp', type: 'search', label: 'Find on Bandcamp', urlTemplate: 'https://bandcamp.com/search?q={q}' },
],
track: [], artist: [], podcast: [], other: [],
},
// What the Travel tab's "Copy scan script" button (js/features/
// marriottavailability.js) bakes into the generated Marriott
// availability scan snippet -- edited from the dashboard instead of
// hand-editing the script file. `roomTypes: null` means auto-detect
// every room type a resort's own filter offers.
marriottScanConfig: { nightCounts: [2, 3, 4, 5, 7], guests: 2, monthsToScan: 3, roomTypes: null, speedMultiplier: 1.6 },
};

// Each mail search is one row in Settings: a kind, its value, and its own
// day/result caps. Replaces the old fixed "starred + hardcoded senders"
// shape, which couldn't express "invoices from the last 2 days" at all.
const MAIL_SEARCH_KINDS = [
{ kind: 'starred', label: 'Starred', needsValue: false },
{ kind: 'from', label: 'From', needsValue: true },
{ kind: 'to', label: 'To', needsValue: true },
{ kind: 'subject', label: 'Subject contains', needsValue: true },
{ kind: 'contains', label: 'Contains', needsValue: true },
{ kind: 'query', label: 'Gmail query', needsValue: true },
];

// What a row is called in the Mail panel, matching how you'd describe it:
// "Starred", "From: a@gmail.com", 'Contains: "invoice"'.
function mailSearchLabel(search) {
const value = String(search.value || '').trim();
switch (search.kind) {
case 'starred': return 'Starred';
case 'from': return `From: ${value}`;
case 'to': return `To: ${value}`;
case 'subject': return `Subject: ${value}`;
case 'contains': return `Contains: “${value}”`;
default: return value || 'Gmail query';
}
}

// The one factory this array was missing -- every other list in this file
// has one, this was just built inline (settings.js's "Add search" button, a
// legacy-seed block in migrate()) until topicId needed a third call site.
function blankMailSearch(fields = {}) {
return { id: uid(), kind: 'starred', value: '', maxDays: 0, maxEvents: 0, topicId: '', createdAt: new Date().toISOString(), ...fields };
}

// A topic is purely a display grouping + a set of preferred action ids
// (see MAIL_ACTIONS, js/features/mailActions.js) -- it doesn't change what
// a search matches, only how its results are labelled and which action
// buttons show on them. preferredActionIds is capped at 3 in Settings' own
// UI, not enforced here -- mail.js reads it defensively (.slice(0, 3)).
function blankMailTopic(fields = {}) {
return { id: uid(), label: '', preferredActionIds: [], createdAt: new Date().toISOString(), ...fields };
}

// A mail rule's from/subject are plain substring filters (case-
// insensitive, matched against the message's own from/subject) -- not a
// Gmail query like MAIL_SEARCH_KINDS' own 'from'/'subject' kinds, since a
// rule only ever evaluates against messages already fetched by the
// existing searches, never builds a query of its own. Empty means "don't
// filter on this field"; both empty would match everything, so Settings'
// own table and the "Add rule" picker both require at least one to be
// set. `outcome` is a CAPTURE_OUTCOMES key (js/features/
// captureOutcomes.js) -- running a rule means calling into that same
// registry, same as an email subject marker already does.
// v975: one review item per sender domain from the subscription mail scan (subscriptionscan.js).
// status: 'pending' (to review) | 'added' (became or updated a subscription) | 'dismissed' (not a subscription,
// this time; a later sign-up or cancellation from the same sender brings it back). messages newest first, capped.
// ai: null until read: {isSubscription, provider, plan, amount, frequency, nextRenewal, state, endsOn, note, readAt}.
function blankSubscriptionLead(fields = {}) {
return { id: uid(), domain: '', senderName: '', messages: [], status: 'pending', ai: null, subscriptionId: '', firstAt: '', lastAt: '', reviewedAt: '', ...fields };
}
// v975: kind 'domain' (sender's domain ends with value), 'from' (sender contains), 'subject' (subject contains).
function blankSubscriptionScanRule(fields = {}) {
return { id: uid(), kind: 'domain', value: '', createdAt: new Date().toISOString(), ...fields };
}

function blankMailRule(fields = {}) {
return { id: uid(), label: '', from: '', subject: '', outcome: 'task', createdAt: new Date().toISOString(), ...fields };
}

// A message explicitly dismissed from the Mail panel without becoming
// anything -- keyed by url (the same message-link identity existingTaskFor/
// existingTripLegFor/existingDateEventFor already match on), not id, since
// nothing ever looks one up by anything else. subject/from are kept
// alongside purely so Settings' "Mail bin" list can show something
// meaningful without re-fetching the message -- the url is what's actually
// load-bearing. Only removed by Settings' Mail bin -- a row's "Put back" or
// "Empty bin"; dismissing doesn't delete the real email -- see
// js/features/mail.js's own dismiss handler for the dedupe-on-insert that
// keeps this from growing a duplicate entry on every refresh.
function blankMailDismissal(fields = {}) {
// messageId (the Gmail API id) lets the bin open the real message in the
// app (mailviewer.js) -- `url` only ever lands on the inbox. Blank on a
// dismissal saved before it existed.
return { url: '', messageId: '', subject: '', from: '', dismissedAt: new Date().toISOString(), ...fields };
}

// GTD buckets. `inbox` is deliberately first and unfiled — capture is meant
// to be thoughtless, and deciding where something belongs is a separate step
// (that's the whole point of the allocation workspace).
const TASK_BUCKETS = [
{ bucket: 'inbox', label: 'Inbox', hint: 'Captured, not yet decided' },
{ bucket: 'next', label: 'Next actions', hint: 'Doable now, in some context' },
{ bucket: 'project', label: 'Projects', hint: 'Outcomes needing more than one action' },
{ bucket: 'waiting', label: 'Waiting for', hint: 'Blocked on someone else' },
{ bucket: 'someday', label: 'Someday / maybe', hint: 'Aspirational, not committed' },
{ bucket: 'done', label: 'Done', hint: 'Finished' },
];

const DEFAULT_TASK_CONTEXTS = ['Office', 'Home', 'DIY', 'Home PC', 'Outdoor errands'];

// Shopping is a view over ordinary tasks filtered to these contexts, not a
// separate data model — a shopping item is a task like any other, so it can
// be broken out into subtasks or sit alongside a project ("buy paint" tagged
// both DIY and Supermarket) exactly the way the rest of GTD already works.
const SHOPPING_CONTEXTS = ['Supermarket', 'Pharmacy', 'Black Friday', 'Aspirational purchases'];

// Connections' detailed star ratings. `field` is the stable key stored in
// c.ratings — kept separate from `label` so a label can be adjusted without
// silently orphaning every rating already given under the old name.
// "intelligence" became "iq" (see the migration below, which moves any
// rating already recorded under the old key rather than losing it) with
// "eq" and "voice" added alongside.
const DEFAULT_RATING_CATEGORIES = [
{ field: 'looks', label: 'Looks' },
{ field: 'figure', label: 'Figure' },
{ field: 'voice', label: 'Voice' },
{ field: 'iq', label: 'IQ' },
{ field: 'eq', label: 'EQ' },
{ field: 'humour', label: 'Humour' },
{ field: 'sex', label: 'Sex' },
{ field: 'practicality', label: 'Practicality' },
];

// Recipes' own detailed ratings — a separate configurable list from
// Connections', not the same one: "Taste"/"Health"/"Prep" are a different
// axis entirely. What's shared is the mechanism (configurable in Settings,
// star rows, averaged, sortable), not the categories.
const DEFAULT_RECIPE_RATING_CATEGORIES = [
{ field: 'taste', label: 'Taste' },
{ field: 'health', label: 'Health' },
{ field: 'prep', label: 'Prep' },
];

// Turns a typed label into a stable storage key when a new rating category
// is added in Settings — "Fitness level" -> "fitnesslevel". Collisions (two
// labels slugging to the same key) fall back to a counter suffix so a
// second category never silently overwrites the first one's ratings.
function slugifyField(label, taken) {
const base = String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '') || 'cat';
if (!taken.has(base)) return base;
let n = 2;
while (taken.has(`${base}${n}`)) n++;
return `${base}${n}`;
}

// How a connection relates to your Google Contacts. Only meaningful for
// people you've taken off the dating app — see CONTACT_MATCH_MIN_STAGE.
const CONTACT_STATUS_LABELS = {
linked: 'In contacts',
review: 'Review contact match',
missing: 'Missing in contacts',
};

// Matching is only attempted from "Moved to WhatsApp" upwards. Below that
// you're still talking inside an app, almost certainly have no number for
// them, and every result would be a weak name guess — which is worse than
// no answer, because it invites you to confirm something you can't verify.
const CONTACT_MATCH_MIN_STAGE = 4;

function blankTask(fields = {}) {
return {
id: uid(),
title: '',
notes: '',
bucket: 'inbox',
contexts: [],
parentId: null, // set for subtasks; the parent is any other task
bringForward: '', // ISO date — hidden from active lists until then
repeat: '', // '' | daily | weekly | fortnightly | monthly | yearly -- ticking it done moves the due date on instead of closing it
due: '',
link: '', // the page holding the detail behind a project
notionPageId: '', // set once a Notion page backs this task
photoIds: [], // legacy: image blobs in this device's IndexedDB only
// Files of any type held on your own host (server/files.php). Only the
// metadata lives here — {id, name, type, size} — which is what makes an
// attachment show up on your other devices; the bytes are fetched on
// demand. Unlike photoIds, these genuinely sync.
attachments: [],
source: null, // {kind:'mail'|'calendar'|'photo', label, url}
// Stable slugs stamped when an agent-proposed batch (agentinbox.js) first
// creates a project / group, so later batches file into the SAME task
// instead of making a new root each time. Never shown or hand-edited.
agentProjectKey: '',
agentGroupKey: '',
createdAt: new Date().toISOString(),
completedAt: '',
// A Supermarket-context item's own price comparison (see ai.js's
// searchShoppingItem, run automatically on capture -- shopping.js's
// runAutoPriceCheck) -- null until checked, then
// {checkedAt, results:[{retailer,name,price,url,offer,subscribeSave}], recommendation}.
// Generic on Task (not a separate shopping-item shape) since a shopping
// item IS a task, same reasoning every other field here already follows.
priceCheck: null,
// A shopping item bought FOR one of your connections, and what exactly
// would satisfy it. Kept on the task rather than as a separate "want"
// record so it inherits everything a shopping item already has: price
// checks, contexts, subtasks, done state.
//
// forConnectionId: whose want this is (blank = your own shopping).
// wantSpec: {brand, style, pieces:[], colours:[]} -- note there are NO
//   sizes here on purpose. Sizes are read from that person's own `sizes`
//   list at check time, so correcting a size once fixes every want for
//   her instead of leaving stale copies scattered across items.
// wantState: 'active' | 'suspended' -- suspended keeps the record but
//   stops it being checked or alerted on, for something you've cooled on
//   without wanting to forget it.
forConnectionId: '', wantSpec: null, wantState: 'active',
// The last "Find other colours" search run for this want, null until
// one's been run -- same reasoning and shape as connections.setSearch
// (setfinder.js): this is a paced, multi-page search that can take a
// while, and used to live only in the editor dialog's own closure.
// Confirmed live, repeatedly ("it's happened to me many times"): losing
// that dialog -- a stray backdrop click, a tab switch, a reload -- lost
// the whole search with nothing to show for the wait. Written here and
// queueSave()d at every stage instead, so reopening the editor -- even
// after a reload -- reads back exactly where it left off.
colourSearch: null,
// Manually pinned priority, same spirit as blankConnection's
// priorityFlag -- feeds isPriorityTask (tasks.js) alongside the due/
// startDate-derived conditions, so a task can earn a spot in Planner's
// priority pool either by being flagged OR by its own dates, not only one.
urgent: false,
important: false,
// ISO date -- when work can/should begin, distinct from `due` (when it
// must be DONE by). Lets isPriorityTask surface something starting soon
// even with no due date at all (e.g. a trip-prep task with no hard
// deadline but a clear "can't start before X").
startDate: '',
...fields,
};
}

// A batch of files captured together (mainly via Android's share sheet,
// or the in-app multi-file picker) waiting to be triaged into wherever
// they actually belong -- a Dating connection's photos, a Task
// attachment, or a future Health import. Removed from data.captureInbox
// entirely once every item in it is routed or discarded; no status field,
// since an emptied inbox entry just isn't an inbox entry any more.
function blankCaptureBatch(fields = {}) {
return {
id: uid(),
createdAt: new Date().toISOString(),
label: '',
notes: '',
source: null, // {kind:'share'|'manual', label, url}
// {id, name, type, size, kind:'photo'|'attachment'} -- 'photo' items went
// through storePhoto() (graceful local fallback, thumbnail via
// photoUrl(id)); 'attachment' items went through uploadAttachment()
// directly (hard-fail-and-report, download via openAttachment(meta)) --
// same two conventions every other photo/file in this app already uses.
items: [],
...fields,
};
}

// A "read this later" item -- the 'reading' outcome in captureOutcomes.js
// lands here instead of the GTD Inbox. Deliberately lighter than a Task
// (no bucket/due/context/source-of-truth fields): the unread flag IS the
// review queue, same reasoning Capture Inbox's own items already follow.
function blankReadingItem(fields = {}) {
return {
id: uid(),
title: '', url: '', notes: '',
// Usually URL-based (a link marked #R), but a photo marked R -- a
// screenshot of an article, say -- has no URL at all, so the photo
// itself is the content. Same dual shape Tasks already has
// (link + photoIds), same id-space (storePhoto()).
photoIds: [],
// A book's cover, when the link was a catalogue one (an Amazon ISBN, a
// Goodreads page) -- same field and same resolver a media item uses.
imageUrl: '',
externalIds: {},
source: null, // {kind:'share'|'captureMarker'|'urlSuffix', label, url}
addedAt: new Date().toISOString(),
read: false,
...fields,
};
}

// Something to watch or listen to: a film, a series, an album. Sits on
// the Media tab next to the reading list, which is the same "a want,
// then a tick" idea for text.
//
// `plexCheck` and `acquisition` are deliberately null until something
// fills them, exactly like a shopping task's `priceCheck` -- that's the
// seam the home agent (a script on the NAS polling for commands, since
// nothing public can reach the LAN) writes into later, with no
// migration needed when it arrives.
function blankMediaItem(fields = {}) {
return {
id: uid(),
kind: 'film', // film | tv | album | track | podcast | other
title: '',
creator: '', // director, artist, showrunner -- whoever the item is "by"
year: '',
status: 'wanted', // wanted | available | done | dropped
link: '',
notes: '',
photoIds: [], // a poster/screenshot capture has no URL, same dual shape as a reading item
imageUrl: '', // poster/cover, resolved from the catalogue the link came from (catalogue.js)
source: null, // {kind, label, url}
requestedBy: '', // who asked for it, when it arrived via Telegram
// Which work this IS, per the catalogue it came from: {imdb:'tt0468569'},
// {tmdb:'tv/1396'}, {spotify:'album/xxx'}... The id is what makes "is
// this on Plex", "which release", "what's the poster" answerable later
// without re-identifying a work from its title. See catalogue.js.
externalIds: {},
// The numeric TVDB id, kept separately from `externalIds.tvdb` because
// they aren't the same thing: externalIds holds the catalogue REFERENCE
// the URL carried, which for TheTVDB is a slug ("series/formula-1"),
// while this is the number Sonarr looks a series up by. Resolved once
// from whatever route the item offers -- a TVDB page, or TMDb's
// cross-ids for a show that arrived from TMDb or IMDb -- and then just
// read, since it never changes. Settable by hand for the series no
// exact route reaches.
tvdbId: '',
plexCheck: null, // {checkedAt, found, ratingKey} -- filled by the home agent
// When it was added to the Plex Watchlist from the row's Watchlist button.
// Stored so the "On Watchlist" tick survives a re-render and can't invite
// a second add.
watchlistAddedAt: '',
// When the status was last set to done (YYYY-MM-DD) -- shown on the greyed
// row so "when did I watch / read / hear that" has an answer.
doneAt: '',
whereToWatch: null, // {checkedAt, region, flatrate[], rent[], buy[], link} from TMDb
// v964: when a film/series with no catalogue id was last looked up on TMDb by its title (ISO). A miss is retried
// after a week, since a title announced before TMDb lists it appears there later.
catalogueTriedAt: '',
// Monitoring in Sonarr/Radarr, once you have said yes to it:
// {service, tvdbId, filter:[session names], askedAt, enabledAt, lastRun}.
// `filter` is the sessions worth keeping for a series that puts several
// episodes out per event (Formula 1: the race, not the three practices)
// -- Sonarr cannot express that itself, so the dashboard decides and the
// agent applies it. Empty filter on a sessioned series would monitor
// everything, which is the thing this exists to avoid.
monitor: null,
acquisition: null, // {state, client, hash, checkedAt}
addedAt: new Date().toISOString(),
...fields,
};
}

const MEDIA_KINDS = [
{ kind: 'film', label: 'Film' },
{ kind: 'tv', label: 'TV' },
{ kind: 'album', label: 'Album' },
{ kind: 'track', label: 'Track' },
{ kind: 'artist', label: 'Artist' },
{ kind: 'book', label: 'Book' },
{ kind: 'podcast', label: 'Podcast' },
{ kind: 'other', label: 'Other' },
];

// `wanted` and `available` are both still to-watch; `done` and `dropped`
// are both finished with. Kept as four so "I have it but haven't watched
// it" is sayable -- the whole point of checking against Plex.
const MEDIA_STATUSES = [
{ status: 'wanted', label: 'Wanted' },
{ status: 'available', label: 'Available' },
{ status: 'done', label: 'Watched' },
{ status: 'dropped', label: 'Dropped' },
];

// Where js/features/mediarecs.js's monthly check reads its pages from --
// a "new this month" feed, a critics roundup, a best-of-all-time list.
// `kind` is bookkeeping only (shown in Settings, never branches logic):
// every source is fetched and parsed exactly the same way.
function blankMediaRecSource(fields = {}) {
return {
id: uid(), label: '', url: '', kind: 'new',
cadence: 'monthly', // 'weekly' | 'monthly' -- how often THIS source is re-checked, see mediarecs.js's CADENCE_DAYS
lastCheckedAt: '', // ISO date -- per-source, since a weekly source and a monthly one on the same list can't share one gate
// Some sites publish the real dated article at a URL that changes every
// week/month (e.g. theguardian.com/.../2026/jan/09/the-seven-best-...),
// reached only via an evergreen "landing" URL that links out to whichever
// one is current. Ticking this tells mediarecs.js to read the landing
// page first, find that current article's link, and extract from THAT
// page instead of the landing page itself.
jumpOff: false,
// Some sites (confirmed live: IMDb, JustWatch) add their actual listing
// with client-side JS after the page loads -- a plain HTML fetch gets
// the app shell and nothing else. Ticking this routes the fetch through
// the NAS home agent's page.render verb (a real headless browser,
// already used elsewhere -- stockwatch.js's Agent Provocateur/cashback
// pages) instead of the ordinary SSRF-guarded proxy. Needs the agent's
// optional `browser` docker service running; falls back to the plain
// fetch on any failure there rather than failing the whole source.
needsBrowser: false,
// 'html' (default): fetch/render the URL above and let the AI extract
// titles from it, same as every other source. 'imdbApi': skip the URL
// entirely and pull titles from IMDb's own GraphQL via a third-party
// Apify Actor instead (see mediarecs.js's fetchImdbApiSource) -- built
// specifically because page.render against imdb.com returns AWS WAF's
// CAPTCHA-grade "Human Verification" challenge every time, confirmed
// live as byte-for-byte identical across different IMDb URLs and
// different minutes apart, which rules out a wait-time fix: no amount
// of patience gets past that. Talking to IMDb's own data API directly
// sidesteps the WAF in front of the HTML frontend altogether. Not an
// editorial-curation equivalent (IMDb's own "staff picks" page has no
// API equivalent) -- this gives popularity/rating-filtered search
// results instead, the closest available approximation.
fetchMode: 'html',
...fields,
};
}

// One title mediarecs.js found on a source page and resolved against
// TMDb, before you've decided whether you want it. Kept as its own
// record (not pushed straight into data.mediaItems) because most of
// what a source page mentions in passing was never a real recommendation
// -- this is the review queue, addMediaItem() only ever runs once you
// pick "+ Add as want".
function blankMediaRecCandidate(fields = {}) {
return {
id: uid(),
title: '', kind: 'film', year: '', creator: '', reason: '',
// Set when YOU dismiss it (the x), as opposed to dedupeCandidates()
// tidying a duplicate away -- only user dismissals are listed under
// "Show dismissed" so a pick can be restored.
dismissedAt: '',
// When the title is canonicalised to TMDb's own name (e.g. "MobLand
// Season 2" -> "MobLand"), what the raw extraction said beyond that --
// "Season 2" -- goes here rather than silently vanishing, so an
// existing show recommended again shows WHY (a new season), not just
// that it's being suggested a second time. See mediarecs.js's seasonNote.
seasonNote: '',
genres: [], rating: 0, // TMDb vote_average (0-10), genre NAMES already resolved
externalIds: {}, imageUrl: '', link: '',
providers: [], // every streaming provider TMDb lists for it (collapseProviders'd names), not just ones you pay for
onSubscription: [], // the subset of `providers` already matched to a data.subscriptions row
score: 0, aiPick: false,
sourceLabel: '', sourceUrl: '',
catalogueTriedAt: '', // v964: last background TMDb lookup of a candidate saved without a match (mediarecs.js fillCandidate)
// v965: why the last TMDb lookup found no match, in words, and which device ran it ('' once matched).
lookupNote: '', lookupDevice: '',
// v968: TMDb entries close to the title (both film and TV), offered on the row to pick from when none was an exact
// match: [{title, year, kind, externalIds, imageUrl, link, genres, rating}]. null = not searched for options yet.
lookupOptions: null,
onWatchlistAt: '', // v971: when it was added to the Plex Watchlist from this row ('' = not added)
status: 'pending', // pending | added | dismissed
foundAt: new Date().toISOString(),
...fields,
};
}

// A job application. Was built inline in jobs.js's own add-form handler
// (data.jobs.push({id, company, role, stage})) -- given a real factory now,
// same convention every other record type already has, so `link` (the
// posting's own URL, when "🪄 Resolve title" split one into company+role)
// has one consistent place to default from.
function blankJob(fields = {}) {
// `stageAt` is the day the job entered its current stage (stamped by jobs.js
// when the stage changes) -- the follow-up nudge waits a week from it, and
// the card shows it. An application saved before it existed starts its
// clock on the first load after the update (the {...blankJob(), ...j}
// merge in migrate() fills it). `notes` is a free line for a contact,
// salary or next step.
return { id: uid(), company: '', role: '', stage: 'Wishlist', link: '', notes: '', stageAt: todayStr(), ...fields };
}

// The persisted landing spot for a voice/text capture once parseCaptureIntent
// (ai.js) has turned it into a small ordered plan -- see voicecapture.js.
// Persisted rather than held in memory for the same reason data.pendingImports
// is: a shared audio clip's transcription can finish while the app isn't in
// the foreground to show a confirm dialog, and even a typed prompt deserves a
// review step before it creates real records (a Trip + a Connection + several
// Planner entries is a bigger blast radius than a single Task). `steps` is
// the array parseCaptureIntent returned, unexecuted until the draft is
// confirmed; the draft is removed from data.captureDrafts on confirm OR
// discard, never left around with a status flag -- presence in the array IS
// "still pending".
function blankCaptureDraft(fields = {}) {
return {
id: uid(),
rawText: '',
steps: [], // [{type:'task'|'reading'|'trip'|'tripActivity'|'connection'|'placeConnection', ...}]
source: null, // {kind:'quickcapture'|'voice'|'share'|'mail', label, url}
createdAt: new Date().toISOString(),
...fields,
};
}

// A screenshot-derived candidate list (Bumble/Tinder/Hinge matches list, or
// a single full profile) waiting for the user to accept/merge/discard each
// row -- see connections.js's queuePendingImport(). Persisted rather than
// kept in memory: confirmed live that a matches-list import "disappeared"
// before it could be reviewed, because the extraction result only ever
// lived in a closure around the confirm button, and Android backgrounding
// the PWA tab (the same unpredictable-reload risk already hit for Capture
// Inbox and wellness extraction) wiped it with nothing recoverable. Each
// candidate's photos are already durably stored (real photoIds, not Blobs)
// by the time a pending import lands here -- see queuePendingImport's own
// comment for why that has to happen at extraction time, not confirm time.
function blankPendingImport(fields = {}) {
return {
id: uid(),
kind: 'matches', // 'matches' | 'profile' -- which candidate shape/fields to render and merge
app: '', // e.g. 'Bumble', or '' if unknown
sourceLabel: '', // filename or share label, shown on the review card
candidates: [],
createdAt: new Date().toISOString(),
...fields,
};
}

// A whole task TREE proposed via server/agent-write.php (an unattended
// external Claude Code channel -- see that file's own header) but not
// yet reviewed. Removed on Accept OR Decline -- same "presence in the
// array IS pending" convention as blankCaptureDraft/blankPendingImport
// just above, no separate status flag. id/createdAt are always
// server-assigned by agent-write.php, never client-generated, so they
// can't be spoofed by a crafted payload. Drained in from the always-
// plaintext staging mailbox by js/sync/agentstaging.js's
// drainAgentStaging() -- agent-write.php itself never touches this
// synced (and possibly end-to-end-encrypted) document directly.
function blankAgentInboxEntry(fields = {}) {
return {
id: '',
label: '',
// [{tempId, parentTempId, title, notes, due, link, contexts,
//   attachments, forConnectionId, wantSpec}] -- tempIds are scoped to
// THIS entry only, remapped to real task ids only at Accept time.
nodes: [],
createdAt: '',
...fields,
};
}

// A trip is a `bucket:'project'` task (see blankTask) plus this entry
// holding the travel-specific structure -- same split notionplan.js already
// uses (task ↔ notionPageId ↔ Notion detail), except the "detail" here has
// to be readable offline for the itinerary export, so it lives in the
// synced document rather than an external service.
function blankTrip(fields = {}) {
return {
id: uid(),
taskId: '', // the project task this trip is the detail behind
title: '',
destinations: [], // multi-value, same reasoning as blankConnection's location -- a multi-city trip needs each place as its own entry, both for display and so planner.js can match connections' own location tags against it
startDate: '', endDate: '', // best-known bounds; refined as legs fill in
people: [], // {id, name, relation:'self'|'partner'|'child'|'other', connectionId}
legs: [],
packing: blankTripPacking(),
// Annual-leave allocation -- see js/features/leave.js. '' means this
// trip isn't leave-tracked at all (most trips, e.g. a work trip); the
// other three values are a click-to-cycle progression mirroring
// blankPlannerEntry's own draft/firm status below, with one more step
// for "signed off with work".
leaveStatus: '', // '' | 'draft' | 'firm' | 'approved'
leaveDaysOverride: null, // manual day-count override; null = auto-compute (weekdays minus UK bank holidays) via leave.js's computeLeaveDays
// A stay at home in your own let rooms (js/features/homestays.js): null, or { listingIds, wide, stale, auto }.
// listingIds: the airbnbListings it uses; wide: a draft spanning the widest dates a contact visit could fall on;
// stale: its contact visit has gone; auto: the values last written automatically (so your own edits are kept).
homeStay: null,
caWindowId: '', // the contact-visit window (childarrangements.js) an automatic home trip was made for; 'none' on your own trip = not a contact visit
createdAt: new Date().toISOString(),
...fields,
};
}

const LEG_KINDS = ['flight', 'car_hire', 'accommodation', 'transfer', 'other'];

// One logistics item. `fields` is a flat bag rather than a rigid per-kind
// shape, so a leg can hold partial data from the moment it exists (a bare
// shell the itinerary generator flags as one big gap) through to fully
// enriched by an email/screenshot extraction.
function blankTripLeg(fields = {}) {
return {
id: uid(),
kind: 'flight',
label: '', // "Outbound: LHR -> LIS", shown instead of a generic kind name
bookingStatus: 'unbooked',
fields: {},
// Per-field resolution: absent = still open, 'confirmed-na' = the user
// said this one doesn't apply. A real value in `fields` supersedes
// either state -- see updateLegField in travel.js.
gapStatus: {},
// Who's actually on THIS booking and what they're carrying -- a flat
// leg-level "seat" field can't represent three people on one flight with
// three different seats and three different baggage allowances (the real
// case that motivated this: a Ryanair confirmation for 3 passengers, each
// with their own seat and bag mix). {id, name, seat, baggage}.
passengers: [],
notes: '',
link: '', // the booking's own "Manage booking"/"View ticket" URL when the confirmation had one -- distinct from source.url (the email itself)
source: null, // {kind:'mail'|'screenshot'|'manual', label, url}
attachments: [],
// Same role as blankPlannerActivity's own pair just above -- set once
// this leg has been checked/pushed against a real Google Calendar event,
// so a second click adopts rather than duplicates.
googleEventId: '',
googleCalendarId: '',
createdAt: new Date().toISOString(),
...fields,
};
}

const LEG_STATUSES = ['unbooked', 'booked', 'confirmed'];
const LEG_STATUS_LABELS = { unbooked: 'Not booked yet', booked: 'Booked', confirmed: 'Confirmed' };

// ---- Annual leave (js/features/leave.js owns the computation/rendering) --
//
// One row per UK holiday year (1 April -> 31 March) ever touched by a
// leave-tracked trip -- `startDate` is always that year's own 1 April,
// doubling as both the sort key and the label source, so no separate
// integer "year" field is needed. `entitlementDays` is the one editable
// number that covers BOTH the normal annual allowance and any
// carryover/starting-balance adjustment (e.g. 33 instead of 30) --
// reported directly as wanted that way, rather than two separate
// carryover/starting-balance fields.
function blankLeaveYear(fields = {}) {
return { id: uid(), startDate: '', entitlementDays: 30, ...fields };
}

// ---- Claude usage & spend (js/features/settings.js renders both) ---------
//
// Synced, cross-device counterpart to js/ai.js's own per-device
// `local-settings.apiUsage` -- that log is never synced (device-only,
// per its own header comment); this is the merged rolling-12-month
// total every device's recordUsage() delta-pushes into, keyed by month
// so a stale/pruned month just drops out rather than needing its own
// cleanup pass.
function blankClaudeApiSpend(fields = {}) {
return { months: {}, lastDeviceUpdateAt: '', ...fields };
}
// Pro/Max subscription usage -- fed entirely by an external scheduled
// task (get_usage only exists inside a live Claude Code session, never
// computable in the browser). `asOf` is the one field the UI leans on
// to flag a stale/never-run state, since every other field here is
// only ever as fresh as that task's last successful run.
function blankClaudeSubscriptionUsage(fields = {}) {
return {
fiveHour: { percentUsed: null, resetsAt: '' },
weekly: { percentUsed: null, resetsAt: '', glideslopePoints: null, projectedExhaustionAt: '' },
spendEstimateUsd: null,
asOf: '',
...fields,
};
}

// ---- Cat sitting (js/features/catsitting.js) ------------------------------
//
// One row per sitter assignment, spanning a real date RANGE -- not one
// row per day. Confirmed live as a real complaint: the original one-
// row-per-day shape rendered as a bulky day-by-day grid; this is the
// "Cleaner chip" shape instead (js/features/airbnb.js's own
// cleanerChipHtml), one chip per assignment, "pending" chips filling
// any date range the trip isn't covered for. `sitterName` is plain
// text, deliberately NOT auto-linked to a Connection -- confirmed live
// as a real risk: a sitter can share a first name with someone already
// in Connections (a family member shares a first name with a sitter), and
// guessing that match would silently misattribute the booking.
// `connectionId` stays as an OPTIONAL, human-set link for when the
// sitter genuinely IS someone already in Connections. `sourceMessageId`
// is the catinaflat.com import's own dedup guard (blank for a
// hand-added visit) -- see js/features/catsitting.js.
function blankCatSittingVisit(fields = {}) {
return {
id: uid(), tripId: '',
startDate: '', endDate: '', // inclusive range
sitterName: '', connectionId: '',
status: 'draft', cost: null, sourceMessageId: '',
notes: '', createdAt: new Date().toISOString(),
...fields,
};
}

// ---- Packing modules (js/features/packing.js owns the generation logic) --
//
// A module is a reusable, editable template -- built-in ones ship seeded
// (DEFAULT_PACKING_MODULES below), the user's own custom ones sit
// alongside them in the same data.packingModules list, no second shape.
// A library item inside a module.
function blankPackingItem(fields = {}) {
return { id: uid(), label: '', qty: 1, qtyByTier: null, ...fields };
}
// qtyByTier, when set, is {weekend, week, extended} -- three EXPLICIT
// numbers, not a per-day formula. The "5-4-3-2-1" rule is a flat table (a
// 4-day and a 7-day trip pack the identical numbers), which a ratio can't
// represent, and "cap at 7 days' worth" falls out for free since
// `extended` is simply authored equal to `week`. `null` in a tier slot
// means "match the trip's day count 1:1" (the weekend one-outfit-per-day
// rule), resolved in itemQtyForTrip rather than baked in as a fixed
// number that would be wrong for a 2-day vs 3-day trip.
function blankPackingModule(fields = {}) {
return {
id: uid(), name: '', group: '', builtIn: false,
// 'always' | 'relation' (value:'partner'|'child', matches trip.people)
// | 'legKind' (value: one of LEG_KINDS, matches trip.legs)
// | 'stayType' (value: comma-separated lowercase keyword(s), matched
// as a substring of an accommodation leg's own stayType field -- see
// STAY_TYPE_SUGGESTIONS above) | 'manual' (never auto-applied --
// surfaced as a per-trip toggle instead).
trigger: { type: 'manual', value: '' },
items: [],
...fields,
};
}
function blankTripPacking(fields = {}) {
return { items: [], moduleState: {}, removedSourceItemIds: [], generatedAt: '', ...fields };
}

// Imported Marriott Vacation Club "Book with Points" availability --
// see js/features/marriottavailability.js. A nested date-map rather than
// flat rows, because this document is already large and every byte here
// is one more synced byte (roughly a quarter the size of an equivalent
// flat-row shape at the kind of volume a real multi-month scan produces).
function blankMarriottAvailability(fields = {}) {
return {
// nights (string) -> resort -> roomType -> { 'YYYY-MM-DD': points|null }.
// An EMPTY roomType object is meaningful -- that room type WAS scanned
// and found nothing ("(none available)") -- so containers are kept
// even when empty, never deleted just for being empty.
dates: {},
// `${nights}|${YYYY-MM}` -> ISO timestamp of the import that last
// covered that slice. Separates "scanned, nothing open" from "never
// scanned", and is what the pivot's hover/"as of" text reads from.
coverage: {},
lastImport: null, // {at, fileName, source, scriptVersion, dateCount, replacedCount, nightCounts:[], months:[]}
// {balance, potentialBalance, asOf, source} -- only ever set from the
// JSON export (never the CSV, which carries no balance info at all).
// `source` is 'widget' (the confirmed ".points-search" DOM read) or
// 'header-guess' (an unconfirmed fallback) -- see marriottscan.js's
// tryCaptureBalanceWidget()/readPointsBalanceFromHeader(). null until a
// JSON import actually finds one. Always OVERWRITTEN wholesale by the
// next import that carries one (a point-in-time reading, not a slice
// to merge), never merged like the dates/coverage maps above.
pointsBalance: null,
// Whatever the scan script's console-log capture happened to pick up
// from the site's OWN internal API logging that run (owner contracts,
// and potentially Bonvoy data if the site ever logs it the same way)
// -- see marriottscan.js's installConsoleCapture(). Keyed by whatever
// label the site itself used, genuinely freeform. Overwritten wholesale
// per import, same reasoning as pointsBalance above.
apiCaptures: {},
...fields,
};
}

// Drops anything no longer worth keeping: a check-in date already in the
// past, and any coverage record for a month that's already over -- same
// "today's data only" instinct as several other prune functions in this
// file (setCompletionSearches, scheduledRuns), just applied to a nested
// shape instead of a flat one. Mutates in place; called from migrate()
// and after every import.
// One tracked loyalty/rewards program -- see js/features/
// loyaltybalances.js for the monthly Gmail scan and extractors that
// populate blankLoyaltyBalance rows below. senderAddresses narrows
// the Gmail search; membershipNumber is filled in automatically the
// first time an extractor finds one in a real email, not required up
// front. `builtIn` marks the 6 programs seeded below (never deleted,
// only deactivated) vs. one the user adds themselves via "+ Add
// program" -- a program with no real regex extractor still gets a
// usable one via the AI fallback (see extractionMethod).
function blankLoyaltyProgram(fields = {}) {
return {
id: uid(), name: '', extractorKey: '', senderAddresses: [],
// Canonical provider (one name per brand -- see providers.js) and the
// "what of" under it (Avios, eVoucher...). `name` stays the program's
// own full title and is what extractors/readings key off.
provider: '', what: '',
membershipNumber: '', lastCheckedAt: '', active: true,
showOnTravel: false, builtIn: false,
// '' = not yet run; 'deterministic' = a real regex in EXTRACTORS
// matched; 'ai' = no deterministic extractor exists for this
// extractorKey, so the AI fallback ran instead. aiCallCount is the
// honest cost signal shown on the card -- a running count, not a
// guessed £ figure this app has no way to actually know.
extractionMethod: '', aiCallCount: 0, lastAiCallAt: '',
// Gmail message ids already processed this scan or a past one,
// regardless of whether anything was extracted -- same
// "remembered so a doomed re-check isn't repeated" reasoning as
// data.prefs.airbnbCancellationsSeen, just scoped per program
// instead of shared. Without this, a message whose template never
// matches (or whose AI fallback came back empty) gets re-fetched,
// and for the AI path re-billed, on every single scan forever.
seenMessageIds: [],
// Optional extra Gmail search terms (e.g. `"Your account summary"` or
// `subject:"mileage balance"`), appended to the sender-only query --
// reported directly as worth doing for a sender whose real balance
// content is known to sit in only SOME of its emails, to avoid
// wasting fetches on the rest and to surface the right ones even if
// they'd otherwise be crowded out by higher-volume marketing mail of
// the same sender (same underlying problem the 400-day/maxEvents
// widening already fought once). Blank for a program with no known
// reliable phrase -- never required, purely a precision/efficiency
// aid on top of the sender match.
contentFilter: '',
// Hotlinked logo image, same shape/mechanism as a Finance account's
// own logoUrl (js/bankLogos.js) -- auto-matched against the program's
// own name via js/brandLogos.js's matchBrandLogo(), or pasted by hand.
logoUrl: '',
...fields,
};
}

// One snapshot finding from one scanned email. `label` distinguishes
// several metrics from the SAME scan/program (Avios vs Tier points vs
// Lifetime tier points, say) -- deliberately separate rows rather
// than one flexible-fields bag, so grouping by (programId, label) is
// a plain filter and a future chart has a clean series key.
function blankLoyaltyBalance(fields = {}) {
return {
id: uid(), programId: '', label: '', date: '', balance: null,
unit: '', tier: '', expiryDate: '', sourceMessageId: '',
// A voucher/booking reference the extractor found in the email, if
// any (e.g. BA's eVoucher number) -- '' when the label has none. The
// primary key loyaltybalances.js's voucher-linking review uses to
// tell two same-program vouchers apart, so a second unrelated
// eVoucher never gets silently merged into the first.
reference: '',
// '' = not yet resolved (either its (programId, label) pair has never
// been classified balance-vs-voucher -- see data.loyaltyLabelKinds --
// or it's classified 'voucher' and not yet linked); 'linked' =
// created/updated a data.vouchers row (the voucher's sourceLoyaltyReadingIds
// holds the link; there is no copy here); 'skipped' =
// reviewed, stays a plain reading.
voucherLinkStatus: '',
// A free-text elaboration shown alongside `label`, never used for
// grouping/matching (unlike reference) -- e.g. Quidco's retailer name
// ("Agent Provocateur"). Lets many readings share one stable `label`
// ("Cashback confirmed", classified/reviewed once) while still
// showing which real transaction each one actually was.
detail: '',
// A caveat to carry onto the voucher this reading becomes (e.g. "expiry
// is estimated -- check the exact date"), shown with the reading and
// copied into the voucher's notes. Never used for grouping/matching.
note: '',
...fields,
};
}

// Seeded once (same one-time-add idiom as DEFAULT_PACKING_MODULES/
// tickerLettingSeeded) -- every sender address and regex key here was
// confirmed against a REAL fetched email during this feature's own
// design, not guessed.
const DEFAULT_LOYALTY_PROGRAMS = [
{ id: 'loyalty-ba', name: 'British Airways Executive Club', extractorKey: 'ba',
senderAddresses: ['TheBritishAirwaysClub@crm.ba.com'], builtIn: true },
// Not email-scanned (extractorKey/senderAddresses blank) -- its
// readings come from js/features/marriottavailability.js's own import
// flow instead, fed by marriottscan.js's real getProductSummary read
// (see that file's v17 changelog entry). Placed right before Marriott
// Bonvoy per the user's own request -- see DEFAULT_LOYALTY_PROGRAMS_V5
// for how an already-seeded install gets this same position.
{ id: 'loyalty-marriott-vc', name: 'Marriott Vacation Club', extractorKey: '',
senderAddresses: [], builtIn: true },
{ id: 'loyalty-marriott', name: 'Marriott Bonvoy', extractorKey: 'marriott-bonvoy',
senderAddresses: ['marriottbonvoy@email-marriott.com'], builtIn: true },
{ id: 'loyalty-virgin', name: 'Virgin Flying Club', extractorKey: 'virgin-flying-club',
senderAddresses: ['flyingclub@emails.virginatlantic.com'], contentFilter: '"Your account summary"', builtIn: true },
{ id: 'loyalty-tesco', name: 'Tesco Clubcard', extractorKey: 'tesco-clubcard',
senderAddresses: ['no-reply@emails.tesco.com'], builtIn: true },
{ id: 'loyalty-boots', name: 'Boots Advantage Card', extractorKey: 'boots',
senderAddresses: ['no-reply@mail.boots.com'], builtIn: true },
{ id: 'loyalty-ba-evoucher', name: 'British Airways eVoucher', extractorKey: 'ba-evoucher',
senderAddresses: ['BA.CustSvcs@email.ba.com'], builtIn: true },
];

// Added after the original 6 -- kept as a separate list + its own
// one-time seed flag (loyaltyProgramsSeededV2 in migrate()) rather
// than appended to DEFAULT_LOYALTY_PROGRAMS above, since
// loyaltyProgramsSeeded has already run for an existing document and
// would never re-fire to add these to it.
const DEFAULT_LOYALTY_PROGRAMS_V2 = [
{ id: 'loyalty-hertz', name: 'Hertz Gold Plus Rewards', extractorKey: 'hertz',
senderAddresses: ['loyalty@emails.hertz.com'], builtIn: true },
{ id: 'loyalty-sixt', name: 'SIXT ONE', extractorKey: 'sixt',
senderAddresses: ['sixt.one@e.sixt.co.uk'], builtIn: true },
{ id: 'loyalty-miles-and-more', name: 'Miles & More', extractorKey: 'miles-and-more',
senderAddresses: ['newsletter@mailing.milesandmore.com'], contentFilter: 'subject:"mileage balance"', builtIn: true },
];

// Same "can't append to an already-seeded array" reasoning as V2 above
// -- its own one-time flag is loyaltyProgramsSeededV3. Quidco isn't a
// running balance at all -- every confirmed email is its own real,
// separate cashback amount (confirmed live: one single day produced 4
// separate confirmations, each a different real amount) -- so unlike
// every other program here, its one label is pre-classified 'voucher'
// below rather than asked about, since the answer is already known.
const DEFAULT_LOYALTY_PROGRAMS_V3 = [
{ id: 'loyalty-quidco', name: 'Quidco', extractorKey: 'quidco',
// Both the pending ("tracked") and final ("confirmed") stage of the
// same purchase -- extractQuidco (loyaltybalances.js) tells them
// apart and labels each separately; the tracked one is superseded
// automatically once the matching confirmed one lands (same file).
senderAddresses: ['quidco@info.quidco.com'], contentFilter: '("Your cashback has been confirmed" OR "Your cashback has been tracked")', builtIn: true },
];

// V3 already shipped and ran -- same "can't append to an already-
// seeded array" reasoning as every V-number before it, own flag
// loyaltyProgramsSeededV4. TopCashback is the same shape as Quidco:
// never a running balance, each payable-cashback email is pre-
// classified 'voucher' below rather than asked about.
const DEFAULT_LOYALTY_PROGRAMS_V4 = [
{ id: 'loyalty-topcashback', name: 'TopCashback', extractorKey: 'topcashback',
senderAddresses: ['notification@topcashback.co.uk'], contentFilter: '"payable cashback"', builtIn: true },
];

// Not email-scanned -- fed by js/features/marriottavailability.js's own
// import flow (marriottscan.js's real getProductSummary read). The
// user asked for this one specifically positioned just above Marriott
// Bonvoy, not appended to the end like every program before it -- the
// migrate()-side seed below honours `insertBeforeId` (consumed only
// during seeding, never itself stored on the program) for exactly that;
// a fresh install gets the same position for free since this entry
// also sits directly in DEFAULT_LOYALTY_PROGRAMS, ahead of Bonvoy.
const DEFAULT_LOYALTY_PROGRAMS_V5 = [
{ id: 'loyalty-marriott-vc', name: 'Marriott Vacation Club', extractorKey: '',
senderAddresses: [], builtIn: true, insertBeforeId: 'loyalty-marriott' },
];

// V5 already shipped and ran -- own flag loyaltyProgramsSeededV6.
// Nectar/IKEA Family/Vueling Club all embed their current points/Avios
// balance in ordinary marketing email, same "no dedicated statement"
// shape as BA/Marriott/Virgin -- pre-classified 'balance' below like
// every other running-total program, not asked about.
const DEFAULT_LOYALTY_PROGRAMS_V6 = [
{ id: 'loyalty-nectar', name: 'Nectar', extractorKey: 'nectar',
senderAddresses: ['noreply@emails.sainsburys.nectar.com'], contentFilter: '"points worth at least"', builtIn: true },
{ id: 'loyalty-ikea-family', name: 'IKEA Family', extractorKey: 'ikea-family',
senderAddresses: ['ikea@news.email.ikea.co.uk'], contentFilter: '"Total points as of"', builtIn: true },
{ id: 'loyalty-vueling-club', name: 'Vueling Club', extractorKey: 'vueling-club',
senderAddresses: ['vuelingclub@comms.vueling.com'], builtIn: true },
];

function pruneMarriottAvailability(store, today = todayStr()) {
if (!store || typeof store !== 'object') return;
const monthFloor = today.slice(0, 7);
Object.keys(store.coverage || {}).forEach((key) => {
const month = key.split('|')[1];
if (month && month < monthFloor) delete store.coverage[key];
});
Object.keys(store.dates || {}).forEach((nights) => {
const byResort = store.dates[nights] || {};
Object.keys(byResort).forEach((resort) => {
const byRoomType = byResort[resort] || {};
Object.keys(byRoomType).forEach((roomType) => {
const byDate = byRoomType[roomType] || {};
Object.keys(byDate).forEach((date) => { if (date < today) delete byDate[date]; });
});
});
// A resort whose every room type is now empty (its last date just
// aged out above) is only still meaningful while THIS nights value has
// some coverage left -- that's what "scanned, nothing available" is
// relative to. Once no coverage at all remains for this nights value,
// an empty resort here isn't "none available" any more, it's just a
// leftover shell from an import whose window has fully passed -- drop
// it, or it would pollute the pivot's resort list forever (confirmed
// in testing: an aged-out date left its resort behind permanently
// otherwise).
const hasCoverage = Object.keys(store.coverage || {}).some((k) => k.startsWith(`${nights}|`));
if (!hasCoverage) {
Object.keys(byResort).forEach((resort) => {
const empty = Object.values(byResort[resort] || {}).every((byDate) => Object.keys(byDate).length === 0);
if (empty) delete byResort[resort];
});
}
// Drop this nights bucket entirely once nothing covers it and it holds
// no dates at all -- otherwise an empty shell lingers forever once its
// last date/coverage entry ages out.
const hasDates = Object.values(byResort).some((byRoomType) => Object.values(byRoomType).some((byDate) => Object.keys(byDate).length > 0));
if (!hasCoverage && !hasDates) delete store.dates[nights];
});
}
// One entry in a trip's own generated+editable packing list. `sourceItemId`
// ties it back to the library item that generated it (blank for a custom,
// user-typed item); `moduleId` likewise back to the module, for grouping
// the checklist by section in the UI.
function blankPackingListItem(fields = {}) {
return {
id: uid(), moduleId: '', sourceItemId: '', label: '', qty: 1,
checked: false, custom: false, linkedTaskId: '', linkedBookId: '',
...fields,
};
}
const PACKING_DURATION_TIERS = [
{ id: 'weekend', maxDays: 3 }, { id: 'week', maxDays: 7 }, { id: 'extended', maxDays: Infinity },
];
function packingDurationTier(days) {
return (PACKING_DURATION_TIERS.find((t) => days <= t.maxDays) || PACKING_DURATION_TIERS[PACKING_DURATION_TIERS.length - 1]).id;
}
// Seeded once into data.packingModules (migrate(), below) -- fully
// editable/deletable afterward, same as any other record. The "Vacation
// club" module is named generically rather than tied to one brand; its
// trigger keyword is also one of the two the Self-catering module
// matches on, so a stayType containing "vacation club" triggers BOTH --
// a vacation club is a special case of self-catering, declared via a
// shared keyword rather than a second code path.
const DEFAULT_PACKING_MODULES = [
{ id: 'core-essentials', builtIn: true, name: 'Essentials', group: 'Core', trigger: { type: 'always', value: '' }, items: [
{ id: 'passport', label: 'Passport', qty: 1 }, { id: 'wallet', label: 'Wallet / cards', qty: 1 },
{ id: 'keys', label: 'Keys', qty: 1 }, { id: 'phone', label: 'Phone', qty: 1 },
{ id: 'charger', label: 'Charger', qty: 1 }, { id: 'meds', label: 'Medication', qty: 1 },
{ id: 'water-bottle', label: 'Water bottle', qty: 1 },
] },
{ id: 'core-clothing', builtIn: true, name: 'Clothing', group: 'Core', trigger: { type: 'always', value: '' }, items: [
{ id: 'socks', label: 'Socks', qtyByTier: { weekend: null, week: 5, extended: 5 } },
{ id: 'tops', label: 'Tops', qtyByTier: { weekend: null, week: 4, extended: 4 } },
{ id: 'bottoms', label: 'Bottoms', qtyByTier: { weekend: null, week: 3, extended: 3 } },
{ id: 'shoes', label: 'Shoes (pairs)', qtyByTier: { weekend: 1, week: 2, extended: 2 } },
{ id: 'jacket', label: 'Jacket', qtyByTier: { weekend: 1, week: 1, extended: 1 } },
{ id: 'laundry-note', label: 'Plan a laundry day', qtyByTier: { weekend: 0, week: 0, extended: 1 } },
] },
{ id: 'companion-partner', builtIn: true, name: 'Partner', group: 'Companion', trigger: { type: 'relation', value: 'partner' }, items: [
{ id: 'partner-outfit', label: 'A dressier outfit', qty: 1 }, { id: 'partner-speaker', label: 'Portable speaker', qty: 1 },
{ id: 'partner-games', label: 'Cards / travel games', qty: 1 },
] },
{ id: 'companion-kids', builtIn: true, name: 'Kids', group: 'Companion', trigger: { type: 'relation', value: 'child' }, items: [
{ id: 'kid-documents', label: "Child's own ID/passport", qty: 1 }, { id: 'kid-entertainment', label: 'Tablet / books / toys', qty: 1 },
{ id: 'kid-snacks', label: 'Snacks', qtyByTier: { weekend: 2, week: 5, extended: 7 } },
{ id: 'kid-diapers', label: 'Diapers', qtyByTier: { weekend: 10, week: 30, extended: 42 } },
] },
{ id: 'leg-car-hire', builtIn: true, name: 'Car hire', group: 'Logistics', trigger: { type: 'legKind', value: 'car_hire' }, items: [
{ id: 'driving-licence', label: 'Driving licence', qty: 1 }, { id: 'phone-mount', label: 'Phone mount', qty: 1 },
{ id: 'car-charger', label: 'Car charger cable', qty: 1 }, { id: 'rental-voucher', label: 'Rental voucher/confirmation', qty: 1 },
] },
{ id: 'stay-self-catering', builtIn: true, name: 'Self-catering', group: 'Logistics', trigger: { type: 'stayType', value: 'self-cater,vacation club' }, items: [
{ id: 'washing-up', label: 'Travel washing-up liquid + sponge', qty: 1 }, { id: 'tea-bags', label: 'Teabags / basics', qty: 1 },
{ id: 'shopping-bag', label: 'Reusable shopping bag', qty: 1 }, { id: 'grocery-shop-note', label: 'Order a grocery delivery for arrival', qty: 1 },
] },
{ id: 'stay-vacation-club', builtIn: true, name: 'Vacation club', group: 'Logistics', trigger: { type: 'stayType', value: 'vacation club' }, items: [
{ id: 'pool-stuff', label: 'Swimwear + pool towel', qty: 1 }, { id: 'laundry-pods', label: 'Laundry pods (on-site laundry)', qty: 1 },
{ id: 'resort-id', label: 'Membership/resort ID', qty: 1 },
] },
{ id: 'dest-beach', builtIn: true, name: 'Beach', group: 'Destination', trigger: { type: 'manual', value: '' }, items: [
{ id: 'swimwear', label: 'Swimwear', qty: 1 }, { id: 'sunscreen', label: 'Sunscreen', qty: 1 },
{ id: 'beach-towel', label: 'Beach towel', qty: 1 }, { id: 'flipflops', label: 'Flip-flops', qty: 1 },
] },
{ id: 'dest-cold', builtIn: true, name: 'Cold weather', group: 'Destination', trigger: { type: 'manual', value: '' }, items: [
{ id: 'thermals', label: 'Thermal layers', qty: 1 }, { id: 'gloves', label: 'Gloves', qty: 1 },
{ id: 'hat', label: 'Warm hat', qty: 1 }, { id: 'boots', label: 'Winter boots', qty: 1 },
] },
{ id: 'dest-active', builtIn: true, name: 'Active / adventure', group: 'Destination', trigger: { type: 'manual', value: '' }, items: [
{ id: 'hiking-boots', label: 'Hiking boots', qty: 1 }, { id: 'first-aid', label: 'Small first-aid kit', qty: 1 },
{ id: 'water-bladder', label: 'Water bladder / extra bottle', qty: 1 },
] },
];

// The single source of truth for what counts as "complete" per leg kind --
// drives both the entry form and gap detection. Fields in LEG_SOFT_FIELDS
// are filled in when known but never block completeness. `company` on
// transfer covers the train operator / taxi firm the way it already did for
// car_hire -- airline (flight) and name (accommodation) play the same role
// for those kinds, so every kind now names its actual provider somewhere.
const LEG_FIELD_DEFS = {
flight: ['airline', 'flightNumber', 'departAirport', 'departTime', 'arriveAirport', 'arriveTime', 'confirmationRef'],
car_hire: ['company', 'pickupLocation', 'pickupTime', 'dropoffLocation', 'dropoffTime', 'confirmationRef', 'carType'],
accommodation: ['name', 'address', 'checkIn', 'checkOut', 'confirmationRef', 'contactPhone', 'stayType'],
transfer: ['company', 'mode', 'from', 'to', 'departTime', 'confirmationRef'],
other: ['description', 'when', 'confirmationRef'],
};
// stayType is soft (filled in when known, never a gap) -- it's new on a
// record type that already has real history, so retrofitting it can't
// start flagging every existing accommodation leg as incomplete.
const LEG_SOFT_FIELDS = new Set(['carType', 'contactPhone', 'stayType']);
// Suggested, not enforced -- travel.js renders the stayType field with a
// <datalist> seeded from this list (same expandable-dropdown pattern as
// connections.js's Nationality/Interest fields), but any typed value is
// accepted. packing.js's 'stayType'-triggered modules match a keyword as
// a lowercase substring of whatever ends up here, so "Vacation club
// apartment" still matches "vacation club".
const STAY_TYPE_SUGGESTIONS = ['Hotel', 'Self-catering', 'Vacation club'];
const LEG_FIELD_LABELS = {
airline: 'Airline', flightNumber: 'Flight number', departAirport: 'Departure airport', departTime: 'Departure time',
arriveAirport: 'Arrival airport', arriveTime: 'Arrival time', confirmationRef: 'Confirmation ref',
company: 'Company', pickupLocation: 'Pickup location', pickupTime: 'Pickup time', dropoffLocation: 'Drop-off location',
dropoffTime: 'Drop-off time', carType: 'Car type', name: 'Name', address: 'Address', checkIn: 'Check-in',
checkOut: 'Check-out', contactPhone: 'Contact phone', mode: 'Mode', from: 'From', to: 'To',
description: 'Description', when: 'When', stayType: 'Stay type',
};
// Which of a leg's own fields actually hold a date (as opposed to a place,
// reference number, etc.) -- shared by travel.js (normalizes these to a
// fixed form the moment they're typed in) and planner.js (buckets a leg
// under the right day in a trip's mini-planner). Living here rather than
// duplicated in both keeps the field taxonomy in exactly one place.
const LEG_DATE_FIELDS = {
flight: ['departTime', 'arriveTime'],
car_hire: ['pickupTime', 'dropoffTime'],
accommodation: ['checkIn', 'checkOut'],
transfer: ['departTime'],
other: ['when'],
};

// One dated placement of a connection, an activity, or a real task into a
// day box -- either the main rolling-horizon grid (tripId: '') or a
// specific trip's own mini-planner (tripId set). For 'connection'/
// 'activity', deliberately NOT reusing data.tasks: a placement isn't a
// GTD action with contexts/bucket/due-date semantics, it's "this person/
// activity, this day, draft or firm" -- closer in shape to a trip leg's
// passengers list than to anything in tasks.js. 'task' is the one
// exception, added for Planner's priority-task pool: taskId points at a
// REAL data.tasks record, and it's rendered/completed via tasks.js's own
// dateBadgeHtml/revealTask/childCountHtml/contextChipsHtml/toggleTaskDone
// -- see CLAUDE.md's record-reference standards for why this one kind
// doesn't get its own shadow copy of those fields.
function blankPlannerEntry(fields = {}) {
return {
id: uid(),
date: '', // ISO yyyy-mm-dd -- the day box this sits in (its span's START, once endDate is set)
endDate: '', // '' means single-day (today's behaviour); set means this entry also covers every day through endDate inclusive -- see planner.js's entryCoversDay
tripId: '', // '' for the main grid, else the trip this entry belongs to
kind: 'connection', // 'connection' | 'activity' | 'task' | 'recipe'
connectionId: '', // set when kind === 'connection'
activityId: '', // set when kind === 'activity'
taskId: '', // set when kind === 'task' -- a real data.tasks id, not a copy
recipeId: '', // set when kind === 'recipe' -- a real data.recipes id (Menu tab "Plan this")
status: 'draft', // 'draft' | 'firm'
notes: '',
calendarPushed: false, // true once pushed -- lets the push UI show what's already gone out
// Manual position within this date+tripId's own list, renumbered 0..n-1
// on every reorder (see planner.js's reorderEntry) -- small lists, so
// full renumbering per change is simpler than a fractional scheme.
order: 0,
createdAt: new Date().toISOString(),
...fields,
};
}

// The reusable "things to do" pool (Picnic, Theatre show...) -- a short
// user-curated list, same spirit as taskContexts/ratingCategories below,
// not one-off GTD actions. connectionId is optional -- '' for a plain
// idea, set when the idea is already "for/with" someone specific (e.g.
// Mail's "+ date event" action, js/features/mail.js). Not cleaned up on
// connection delete, same as blankPlannerEntry's own connectionId just
// above -- both are rendered defensively (look the connection up, show
// nothing extra if it's gone) rather than migration-scrubbed.
function blankPlannerActivity(fields = {}) {
return {
id: uid(),
title: '',
notes: '',
connectionId: '',
location: '', // venue/address, from Mail's ICS-or-AI date-event waterfall -- shown as hover text + an outbound map link (planner.js), never written out inline
eventTime: '', // "HH:MM" as resolved by the same waterfall -- hover text only, this app has no hourly Planner view to place it against
endTime: '', // "HH:MM", from a calendar invite's DTEND or the AI fallback -- same hover-only treatment as eventTime
link: '', // the booking's own "Manage booking"/"View ticket" URL, when the email had one -- same field name and "Open reference ↗" rendering convention as blankTask's own link below
attachments: [], // {id, name, type, size} via files.js's uploadAttachment -- a QR/ticket image or PDF Mail's extraction grabbed from the email, same shape as blankTask.attachments/blankTripLeg.attachments
source: null, // {kind:'mail', label, url} -- set by Mail's "+ date event" action, js/features/mail.js. Same shape/convention as blankTask's own source above, so the same "already turned into this" match-by-url logic works identically.
// The trip-itinerary ADAPTER (js/features/travel.js's tripCardHtml), not
// a leg -- '' keeps this on Planner's own grid exactly as before; set,
// it ALSO shows up inline in that trip's itinerary, sorted in among its
// real legs, without becoming one (no gapStatus/LEG_FIELD_DEFS machinery
// -- a single-shape event doesn't need it). Unrelated to
// blankPlannerEntry's OWN tripId just above (that one is which drag-grid
// zone a day-placement sits in; this one is which trip an event belongs
// to for itinerary purposes -- the same field name on two different
// records, not the same concept).
tripId: '',
// Same shape as blankTripLeg's own passengers/bookingStatus below, so
// the shared "is this booked, who's going" treatment reads identically
// on either record type -- baggage is simply left blank for an event.
// No per-kind gap-tracking (LEG_FIELD_DEFS/gapStatus): that's genuinely
// tied to a leg's 5 different booking-logistics kinds, which a single-
// shape event has no equivalent of.
passengers: [], // {id, name, seat, baggage}
confirmationRef: '',
bookingStatus: 'unbooked', // LEG_STATUSES's own vocabulary (state.js), reused not redefined
// Set once this event has been checked/pushed against a real Google
// Calendar event (planner.js's "Check/update calendar" card action, the
// same search-first adopt-or-create airbnb.js's own push already uses)
// -- lets a second click adopt the same event instead of creating a
// duplicate, same role reservation.googleEventId plays for Airbnb.
googleEventId: '',
googleCalendarId: '',
createdAt: new Date().toISOString(),
...fields,
};
}

// One Airbnb listing's calendar-export config -- prefix and colour are
// both about ROOM identity (two listings sharing a colour are the same
// physical room presented as two separate listings), not the listing
// itself. `colour` is a name from the app's fixed palette (see
// css/style.css's --X custom properties + .dot.X classes), not a free
// pick -- there's no colour-picker UI anywhere else to reuse either.
function blankAirbnbListing(fields = {}) {
return {
id: uid(), label: '', icsUrl: '', prefix: '', colour: 'blue',
// A SECOND, distinct tag from `prefix` -- for a booking from outside
// Airbnb entirely (a friend, another platform), typed by hand into a
// Calendar event's title on the same shared calendar. Deliberately not
// `prefix` itself: that one is what pushReservation (airbnb.js) already
// searches for when adopting a REAL Airbnb reservation's own matching
// event, and a hand-typed external booking sharing that prefix could get
// wrongly adopted as if it were one. Blank = the external-booking scan
// is off for this listing, same opt-in-by-filling-it-in convention
// `prefix` itself already has.
externalPrefix: '',
// Who owns this listing and what they owe me of what it earns. The
// kids have one each; income is entered per stay and half of it
// becomes a debt on the day the guests leave. ownerConnectionId is a
// real connection so the ledger can link back to the person (the
// record-reference rule), with ownerLabel only as a fallback for
// someone not on the Dating tab.
ownerConnectionId: '',
ownerLabel: '',
sharePct: 50,
// A share arrangement isn't necessarily permanent -- [{id, fromDate,
// pct, capAmount}], sorted by fromDate, resolved by letting.js's
// shareRuleAt() as "the latest rule whose fromDate has arrived". Left
// empty for a listing on a flat, never-changed split (the common
// case): shareRuleAt() falls back to the plain sharePct above when
// there's no rule on record yet, so this only needs populating the
// moment an owner's actual arrangement starts changing over time.
// capAmount is optional -- null means percentage only, a number means
// "whichever is smaller" (a cap on top of the percentage).
shareRules: [],
// Off for a listing that isn't actually a guest-facing let -- a
// catch-up "Flat" used to log contractor/maintenance visits (see
// airbnb.js's manual "Add booking" row) rather than a real room.
// Default true so every EXISTING listing keeps showing cleaner chips
// and the checkout clean nudge exactly as before; only a listing this
// gets turned off for skips both (airbnb.js's reservationRowHtml,
// nudges.js's buildAirbnbNudges).
needsCleaning: true,
...fields,
};
}

// One reservation, either synced from a listing's ICS feed (source:'ics',
// `uid` is the feed's OWN event UID -- the stable key a re-sync matches
// against so re-running Sync updates in place instead of piling up
// duplicates) or scanned in from the shared Google Calendar by its
// `externalPrefix` (source:'external', see airbnb.js's
// syncExternalBookingsForListing -- no feed `uid` to key on there, so
// `googleEventId` is the identity instead). An Airbnb ICS feed never
// includes the guest's name, on any plan, for any host -- a genuine
// limit on Airbnb's side -- so for source:'ics' the name is always
// filled in afterwards, by hand or from the booking email. A hand-typed
// external event DOES carry one ("Flatx - AC Contractors"), and that
// part is now read off the title (externalNameFromSummary in
// airbnb.js); it's never overwritten once set, so a name corrected here
// outranks whatever the calendar event is called.
function blankAirbnbReservation(fields = {}) {
return {
id: uid(),
listingId: '', uid: '', source: 'ics',
// A stay is never deleted when it ends or is cancelled, so every id that
// points at it (ledger rows, keys, cleaning pins) stays valid:
// 'booked' -> 'completed' when it drops out of the feed after checkout,
// 'cancelled' (with cancelledOn) when it drops out before.
status: 'booked', cancelledOn: '',
// Other calendar ids this same stay has appeared under (Airbnb can give one
// booking a second event id), so the feed never adds it a second time.
altUids: [],
checkin: '', checkout: '', // ISO yyyy-mm-dd, checkout is exclusive (the turnover day, not an occupied night)
guestName: '', notes: '',
// Optional arrival/departure times ('HH:MM', '' = not known) and whether
// the guest asked for an early check-in / late check-out. Shown on the
// stay only when set.
arrivalTime: '', departureTime: '', earlyRequested: false, lateRequested: false,
// Airbnb's own booking code (the HM... in every host email's reservation
// link): the one key that ties an email to this exact stay. Read from the
// booking confirmation email; empty for manual/external bookings.
confirmationCode: '',
// Paying guests (adults + children, infants not counted) from the confirmation email, or typed by hand; null = unknown.
guests: null, guestDetail: null, // guestDetail: {adults, children, infants} when the email gave a breakdown
// Each time the feed moved this booking's dates: [{at, oldCheckin,
// oldCheckout, newCheckin, newCheckout}]. The dates above are always the
// current ones.
revisions: [],
// True after the dates changed on a stay that already has a payout, until
// you enter the new figure or mark it checked. Airbnb's "Reservation
// updated" email carries no amounts, so the new payout is read off the
// reservation page by hand. Never estimated.
payoutCheck: false,
// What the stay earned -- filled in from the same "Reservation
// confirmed" email syncGuestNamesFromEmail() already reads for the
// guest name (airbnb.js), or typed in by hand when that doesn't find
// it. Never overwrites a value already there. `accruedAt` is what
// stops a stay being charged twice: the accrual runs on every app open
// and skips anything it has already written.
income: null,
accruedAt: '',
// The overall star rating the guest left (1-5), for the Superhost assessment (js/features/superhost.js): read from Airbnb's
// review emails or set by hand. null = not rated yet (left out of the average); 0 = the guest left no review.
// reviewSeen: a review email arrived that doesn't show the rating.
reviewRating: null,
reviewSeen: false,
// When this stay was booked: the date of its confirmation email (set by
// airbnb.js's guest-name sync), NOT when it was paid. Booking-pace chart input.
confirmedOn: '',
// Which platform this stay's income actually came through -- 'airbnb' |
// 'other'. Independent of `source` (which says how the RESERVATION got
// into this app, not who paid for it): a manually-added booking can
// still genuinely be an Airbnb stay logged by hand, and an ICS-synced
// one is always Airbnb by definition. Default 'airbnb' so every
// existing/typical reservation is unaffected; the letting income
// chart (letting.js) draws 'other' as a striped fill of the same
// listing colour rather than solid.
platform: 'airbnb',
// Where the stay came from: an id in prefs.lettingChannels. `platform` above is derived from it ('airbnb' only for the
// 'airbnb' channel) so older readers keep working. letType 'long' = one let paid by a schedule of ledger income rows:
// paymentIds lists those lettingLedger row ids (the rows themselves are never edited; see js/channels.js).
channel: 'airbnb', letType: 'short', paymentIds: [],
googleEventId: '', googleCalendarId: '', // set once pushed, OR always set for source:'external' -- see js/googlecalendar.js's findEvents()/createEvent()
createdAt: new Date().toISOString(),
...fields,
};
}

// A physical keyring's current custody -- NOT a handoff log, just "who has
// it right now" (confirmed as sufficient -- no history needed). `custodian`
// is a property of the KEY itself -- there's one physical object, in one
// place, no matter how many future reservations it's earmarked for (see
// blankAirbnbKeyAssignment below for that separate, one-to-many
// relationship). `listingIds` is an array, not a single id: one keyring's
// basics (building fob, apartment door) commonly open several listings that
// are really the same physical room split across Airbnb listings, and some
// keyrings (an agent's spare) aren't tied to any listing at all -- left
// empty.
const KEY_CUSTODIAN_TYPES = ['me', 'concierge', 'guest', 'cleaner', 'workman', 'other'];

// Site keys are stable ids stored in data; labels name the school only.
// Fixed, hand-maintained -- a 4th school/university is a code change
// (a new row here), not something a settings UI needs to manage, same
// spirit as OTHER_KINDS in tasks.js. holidaySource says where
// js/features/schoolcalendar.js gets that site's public holidays from,
// since the three pages don't all publish their own: 'own-page' means
// the site's own text already lists them (UNBC does, for BC); anything
// else names an external, deterministic (non-AI) feed.
const SCHOOL_CALENDAR_SITES = [
{ key: 'charlotte', label: "British School Zagreb", url: 'https://www.britishschool-zagreb.hr/school-calendar', holidaySource: 'nager:HR', calendarPrefix: 'BHZ' },
// UNBC's own "Academic Dates" table lists, per semester: Orientation Day,
// First Day of Classes, Fees Due, Add/Drop Date, Withdrawal Date, Last
// Day of Classes, First Day of Exams, Last Day of Exams -- confirmed
// live the generic prompt alone picked "Last Day of Classes" as the
// term end, which leaves exams (when the student is still genuinely at uni,
// not free) marked as a break. Spelled out explicitly per the user's
// own correction rather than left to the model to infer from the table.
{ key: 'zara', label: "UNBC", url: 'https://www.unbc.ca/calendar/undergraduate/semester-dates', holidaySource: 'own-page', calendarPrefix: 'UNBC',
guidance: "UNBC's \"Academic Dates\" table lists, per semester, Orientation Day, First Day of Classes, Fees Due, Add/Drop Date, Withdrawal Date, Last Day of Classes, First Day of Exams, Last Day of Exams. Use \"First Day of Classes\" through \"Last Day of Exams\" as each semester's termRange -- NOT \"Last Day of Classes\": exams are still part of the enrolled period, not free time. Ignore the Orientation/Fees Due/Add-Drop/Withdrawal rows entirely -- they are not start/end boundaries. The May semester's own row in that table (\"2027 May - Full Semester Only\") is a SUMMARY of the separate \"Spring and Summer Intersession Academic Dates\" table further down the page, which splits it into a Spring (May-June) and a Summer (July-August) intersession, each with its own First Day of Classes/Last Day of Exams -- use those two intersession ranges as two separate termRanges, not the single \"Full Semester\" row, since the real gap between them (after Spring's own exams end, before Summer's own classes begin) is itself not-at-school time." },
// Leeds' own page lists BOTH a "Terms" section (Autumn/Spring/Summer --
// the actual student term dates, matching the page's own URL/title) and
// a separate "Semesters"+"Examinations" breakdown of the SAME academic
// year from a different angle -- confirmed live the generic prompt,
// faced with two competing structures on one page, extracted neither.
{ key: 'lewis', label: "University of Leeds", url: 'https://www.leeds.ac.uk/term-dates', holidaySource: 'govuk:england-and-wales', calendarPrefix: 'Leeds',
guidance: "This page lists both a \"Terms\" section (Autumn/Spring/Summer -- the real student term dates) and a separate \"Semesters\"/\"Examinations\" breakdown of the SAME academic year, from a different angle. Use the \"Terms\" section's three ranges as termRanges. Ignore \"Semesters\" and \"Examinations\" entirely -- they'd double up or mis-split the same dates." },
];
function blankAirbnbKey(fields = {}) {
return {
id: uid(),
label: '', contents: '',
listingIds: [],
custodian: 'me', custodianName: '', // custodianName only meaningful for cleaner/workman/other
notes: '',
createdAt: new Date().toISOString(),
...fields,
};
}

// One (key, reservation) earmarking -- dragged onto a reservation on the
// Airbnb panel. A key can have several of these at once (the same building
// fob earmarked for two upcoming bookings); airbnb.js's own logic (not
// stored here) treats only the EARLIEST-checkin one as "current" (the
// key's own `custodian` is live/editable there) and any later one as
// "Pending" (not editable -- there's nothing real to say about custody for
// a stay that hasn't started). Same one-record-per-placement shape
// blankPlannerEntry already uses for "this connection, on this day" rather
// than a growing array field on the key itself.
function blankAirbnbKeyAssignment(fields = {}) {
return {
id: uid(),
keyId: '', reservationId: '',
createdAt: new Date().toISOString(),
...fields,
};
}

// A device the router has listed (js/features/wifipresence.js), keyed by MAC in data.wifiDevices. firstSeen/lastSeen are
// ISO UTC strings from the agent's polls; `role` and `label` are the only fields typed in here:
// '' (unassigned) | 'guest' | 'me' | 'family' | 'visitor' | 'cleaner' | 'household' | 'ignore'. Only '' and 'guest' are matched to stays.
function blankWifiDevice(fields = {}) {
// stayId: the stay this device was moved to by hand when two stays overlap ('' = automatic, see wifipresence.js matchStays).
return { hostname: '', net: 'home', firstSeen: '', lastSeen: '', role: '', label: '', stayId: '', ...fields };
}

// One continuous stretch of a device on the Wi-Fi (the agent closes it after WIFI_LEAVE_MINUTES away). `to` is null while
// open. `id` is mac + from, which is what makes a re-pull replace rather than duplicate.
function blankWifiVisit(fields = {}) {
return { id: '', mac: '', net: 'home', hostname: '', from: '', to: null, lastSeen: '', updated: '', ...fields };
}

// A bank account or credit card kept open for its incentive -- a switch
// bonus, cashback, or a 0% balance-transfer deal. See
// js/features/financeaccounts.js. cassFromAccountId/
// fundingFromAccountId/balanceTransfers[].fromAccountId are self-
// references into data.financeAccounts -- kept as plain ids, not
// embedded copies, so editing the OTHER account never leaves this one
// stale. All three are directional, named consistently ("X from
// account") -- cassFromAccountId is the OLD account this one was
// CASS-switched from (was cassLinkedAccountId, an undirected-sounding
// name for what was always really a one-way relationship; renamed
// 2026-09-05, see the migration guard below).
function blankFinanceAccount(fields = {}) {
return {
id: uid(),
bank: '', name: '', accountType: 'Current account', // Current account | Savings | Credit card | Mortgage | Loan | Other
// Undecided | To keep | CASS-ready -- a genuine DECISION, not a fact
// derivable from other fields, which is deliberately why "closed" and
// "has a live deal" AREN'T members of this list even though they were
// proposed alongside it: both are already fully computed elsewhere
// (isClosed()/closeDate, dealBadgeHtml()/dealEndDate in
// financeaccounts.js) and manually setting a stage for either would
// just go stale the moment the real underlying field changes without
// this one being remembered too.
stage: 'Undecided',
sortCode: '', accountNumber: '',
openDate: '', closeDate: '',
cassFromAccountId: '',
deal: '', dealEndDate: '',
// Some deals genuinely never expire (an ongoing cashback rate, a
// permanent fee waiver) -- dealOngoing says so explicitly rather than
// leaving dealEndDate blank and ambiguous between "no end date" and
// "just haven't recorded it yet". Mutually exclusive with dealEndDate
// in the UI (financeaccounts.js clears one when the other is set).
dealOngoing: false,
// Separate from the plain `deal` text field above: a switch bonus
// routinely pays out in SEVERAL pieces now (£X on switching, then £Y/
// month for N months conditional on ongoing debit-card use or Direct
// Debits), each met and paid at a different time, so this is a list --
// [{id, description, amount, status}], status one of
// SWITCH_BONUS_STATUSES below. This is also the authoritative "was a
// bonus actually paid here" record js/features/switchoffers.js's
// scanSwitchOffers reads -- closing the exact gap an AI guess at
// eligibility (from account history alone) can't: your own account
// history says you HELD an account somewhere, not whether you actually
// claimed its bonus.
switchBonuses: [],
purpose: '',
// What the account costs to hold. Stored as typed, with its own basis
// beside it (accountFeeBasis: 'monthly' | 'annual') rather than
// normalised to a monthly figure: "£240/yr" is what the statement and
// the T&Cs actually say, and silently rewriting it as "£20/mo" loses
// the number you'd go looking for when checking. The monthly
// equivalent is derived where it's needed (monthlyFee() in
// financeaccounts.js, which feeds the surplus maths).
accountFee: '', accountFeeBasis: 'monthly',
// Credit cards. The percentage of the balance the card demands each
// month -- captured now for the balance-transfer comparison it's meant
// to drive later (which card to move a balance to, and what the
// monthly cost of holding it there works out as). creditLimit is the
// other half of that: it caps how much could actually be moved onto
// this card in the first place.
minRepaymentPct: '', creditLimit: '',
// The Direct Debit that clears this card, pointing at whichever of
// your own bank accounts pays it. repaymentAmountType: 'full' |
// 'minimum' | '' (not recorded yet) -- the distinction that decides
// whether a 0% period is actually free or is quietly accruing a
// balance, so it's a field of its own rather than a note.
repaymentFromAccountId: '', repaymentAmountType: '',
// [{id, beneficiary, amount, status, method, toAccountId}] -- every
// regular outgoing, Direct Debits and anything else (standing orders,
// card payments...), not just DDs specifically (was directDebits, DD-
// only; broadened 2026-09-05, migrated below). method: 'Direct Debit' |
// 'Standing Order' | 'Card payment' | 'Other'. toAccountId: set when
// this payment actually goes to ANOTHER of your own tracked accounts
// (e.g. a mortgage overpayment, or funding a second account) rather
// than a real third party -- used by the account monthly surplus check
// (financeaccounts.js's accountMonthlySurplus/accountsPushingInto): it
// counts as real "out" on THIS account (it does leave the account's
// own balance), and separately as "in" (pushed funding) on whichever
// account it's paid into. An outgoing with NO toAccountId is a real
// third party -- those get grouped into the diagram's own per-account
// "external spend" dot rather than drawing an edge to nowhere.
outgoings: [],
fundingAmount: '', fundingFromAccountId: '',
// Funding can come from outside any tracked account (Salary, Airbnb, a
// side gig) as well as from another tracked account -- mutually
// exclusive with fundingFromAccountId (financeaccounts.js clears
// whichever isn't chosen). fundingSourceOther disambiguates "Other,
// nothing typed yet" from "nothing chosen at all" so the picker can
// still show Other selected (and reveal its text box) before any text
// exists.
fundingSource: '', fundingSourceOther: false,
// Salary is a known, reliable figure; Airbnb income isn't -- this
// flags an inbound amount (whichever source it's from) as a rough
// estimate rather than a hard number. Shown in the diagram as a
// dotted line and a "~" prefix on the amount.
fundingVariable: false,
// A card's own equivalent of a CASS switch -- but unlike CASS (one
// switch opens the account), a card can receive several separate
// balance transfers over its life, so this is a list, not a single
// field: [{id, fromAccountId, amount, date, dealEndDate}]. Two dates,
// deliberately: `date` is when the balance moved, `dealEndDate` is when
// its 0% period expires -- and since each transfer onto the same card
// can carry its own promotional length, that end date belongs to the
// transfer, not to the card's own deal/dealEndDate fields.
balanceTransfers: [],
colour: 'blue', // fixed palette, see ACCOUNT_COLOURS in financeaccounts.js -- also the card's accent stripe when logoUrl is blank
logoUrl: '', // pasted image URL (e.g. the provider's own Play Store listing icon) -- hotlinked, never downloaded/stored locally
notes: '',
createdAt: new Date().toISOString(),
...fields,
};
}

// js/features/vouchers.js built every voucher inline (no factory) until
// `provider`/`logoUrl` made that a 4th/5th site needing the same two
// fields added by hand -- exactly the bug class this project has hit
// before. provider/logoUrl mirror blankFinanceAccount's own logoUrl
// mechanism: provider is free text (datalist-suggested, see
// vouchers.js's PROVIDER_SUGGESTIONS) auto-matched against
// js/brandLogos.js's BRAND_LOGOS to fill logoUrl, or either can be
// typed/pasted by hand. A voucher created from a loyalty-scan reading
// (vouchers.js's applyVoucherLink/applyVoucherLinkToGroup) sets both
// automatically from the real program name -- no matching needed there.
function blankVoucher(fields = {}) {
return {
id: uid(), name: '', type: 'Voucher', value: '', expiry: '', notes: '',
// What it is worth: a number and a unit (GBP, EUR, points, Avios, miles,
// nights, other). `value` is the display text built from them.
amount: null, unit: '',
// Spent or otherwise finished with: greyed, sorted last, never nudged.
used: false,
// The voucher/booking reference, if known -- see loyaltybalances.js's
// voucher-linking review, which matches on this first.
reference: '',
// loyaltyBalances row ids that created/updated this voucher -- the
// record-reference back-link to whichever readings fed it.
sourceLoyaltyReadingIds: [],
provider: '',
// What the voucher is of, under its provider (Companion Voucher, eVoucher...).
what: '',
logoUrl: '',
...fields,
};
}

// Connection fields that are structured lists rather than tag chips, but
// need the same device-local hiding TAG_FIELDS' `sensitive` flag gives.
// Declared here beside TAG_FIELDS so the gate has ONE list to consult and
// a new sensitive block can't be added somewhere the search/export code
// never hears about it.
const SENSITIVE_BLOCKS = ['sizes', 'inventory'];

// One size row should cover every design that shares a size scale. At
// Agent Provocateur a thong, a brief, a tanga and an ouvert all run 1-6,
// so recording a size per NAME means recording the same number four
// times and missing the fifth design the moment they invent one.
//
// So `category` holds the GROUP, and a product's own piece name is mapped
// onto a group when matching. `terms` are matched as whole words (plus an
// easy trailing 's' for a plural) against a piece name, which is why
// they're stems ('stocking' catches "Stockings", 'brief' catches "Full
// Brief" and "Ouvert Brief") -- but WHOLE words, not substrings: this used
// to be a plain .includes(), and 'bra' is the first three letters of
// "Brazilian". Confirmed live against Agent Provocateur's own piece
// names, not hypothetical: "Brazilian Brief" and "Brazilian Full Brief"
// were both landing in Bra, matching her bra size against a knickers want
// instead of her knickers size -- silently wrong, not a crash, so it
// would never have surfaced on its own.
//
// Order matters: the first group whose term appears wins, so anything
// that could read as two groups is listed under the more specific one
// first -- "Suspender Belt" must not be caught by Clothing's 'belt'.
// Swimwear is listed before Bra for the same reason, not alphabetically:
// 'triangle' is a real Bra term (a triangle-cup bra style), but it's also
// a real AP category name on its own, "Bikini Triangle Tie Tops" -- a
// swim top, confirmed from AP's own filter list, with nothing bra-shaped
// about its sizing. Checking Swimwear's 'bikini' first catches that
// case before Bra's 'triangle' ever gets a look.
const SIZE_GROUPS = [
{ group: 'Swimwear', terms: ['swim', 'bikini', 'one-piece'] },
{ group: 'Bra', terms: ['bra', 'bralet', 'balconette', 'plunge', 'underwired', 'soft cup', 'triangle', 'bustier'] },
{ group: 'Suspender', terms: ['suspender', 'garter'] },
{ group: 'Hosiery', terms: ['stocking', 'hold-up', 'holdup', 'hold up', 'tights', 'sock'] },
{ group: 'Body', terms: ['bodysuit', 'body', 'corset', 'basque', 'teddy', 'playsuit', 'waspie'] },
{ group: 'Knickers', terms: ['knicker', 'brief', 'thong', 'tanga', 'ouvert', 'g-string', 'gstring', 'short', 'hipster', 'panty', 'panties', 'culotte', 'brazilian'] },
{ group: 'Nightwear', terms: ['robe', 'kimono', 'gown', 'slip', 'chemise', 'pyjama', 'nightdress'] },
{ group: 'Clothing', terms: ['dress', 'top', 'skirt', 'trouser', 'jean', 'coat', 'jacket', 'shirt'] },
{ group: 'Shoes', terms: ['shoe', 'boot', 'heel', 'slipper'] },
{ group: 'Ring', terms: ['ring'] },
];

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Built once rather than per call: one whole-word (optional trailing 's')
// regex per group, checked in SIZE_GROUPS' own order.
const SIZE_GROUP_MATCHERS = SIZE_GROUPS.map((g) => ({
group: g.group,
re: new RegExp(`\\b(?:${g.terms.map(escapeRegExp).join('|')})s?\\b`, 'i'),
}));

// The group a piece name belongs to, or '' when nothing matches -- which
// is a real answer, not a failure: an unrecognised piece simply doesn't
// group, and falls back to a bare size comparison.
function sizeGroupFor(piece) {
const p = String(piece || '').trim().toLowerCase();
if (!p) return '';
// An exact group name passes straight through, so a row already saved
// as "Knickers" resolves to itself without needing a term for it.
const exact = SIZE_GROUPS.find((g) => g.group.toLowerCase() === p);
if (exact) return exact.group;
const hit = SIZE_GROUP_MATCHERS.find((g) => g.re.test(p));
return hit ? hit.group : '';
}

// A thing you've actually bought, matched against sizes rather than
// filed against one person -- see whatSheHas/unheldInventory just below.
// `link` is the product page it came from, if there was one to paste;
// blank for anything added by hand (a gift, something secondhand).
function blankInventoryItem(fields = {}) {
return {
id: uid(), brand: '', style: '', piece: '', size: '', colour: '',
holderId: '', acquiredAt: '', fromTaskId: '', notes: '', link: '',
// Typed by hand, or copied in automatically once a matching
// data.apOrders entry exists (see js/features/aporders.js). Every row
// that has one IS, by definition, a KEPT item from that order (an
// item only ever gets added here if it's being kept, never a
// "pending return" placeholder) -- a future Claude-in-Chrome
// returns-form session reads this to work out, by elimination, which
// of the real form's line items are NOT a kept item and so should be
// ticked to return.
orderNumber: '',
// A specific blankApOrder() line (js/state.js's blankApOrder, below)
// this item fulfils -- set via a human-confirmed picker when this
// row's orderNumber matches a captured order, never guessed by
// matching name/colour/size text. AP's own data is known to mismatch
// between the order email, the returns portal and what actually
// arrived, so returningLinesFor()/keptLinesFor() (aporders.js) match
// by this exact id, never by re-comparing text.
apOrderLineId: '',
// The returns portal's own "Product code" for this piece (<SKU>-<size>, e.g.
// APM0525671691-36B), copied from its order line when the two are linked so it stays
// with the item. Blank when the order email's product images did not line up with its
// lines, so no code was captured.
sku: '',
// A real photo of the owned piece -- useful to eyeball against a
// partial-match search result (same mechanism every other photo in
// this app uses: js/db.js's photo store, via js/files.js's
// storePhoto()/fetchProxiedImage()). Either taken/picked on-device or
// saved FROM a given URL (the product's own page, or a direct image
// link) -- saved, not just linked to, so it survives the source page
// disappearing or changing.
photoId: '',
...fields,
};
}

// One real AP order-confirmation email captured, by js/features/
// aporders.js -- the authoritative "what was actually ordered" record
// a kept inventory row (above) is matched against by exact line id,
// never by re-comparing name/colour/size text (AP's own data is known
// to mismatch between the order email, the returns portal and what
// actually arrived -- exact-id matching is the whole point of
// capturing the order at all, rather than eyeballing it against the
// real returns form later).
// One Airbnb booking request or enquiry, read from its email (js/features/bookingrequests.js).
// `kind` 'request' (Request to Book: has a payout, nightly rate and HM code) or 'enquiry'
// (a question with dates: no payout, has Airbnb's thread id). `decision`: '' while it can
// still turn into a stay, 'accepted' (a stay with its code or guest and dates appeared,
// reservationId set), 'direct' (it was booked direct instead: directEntryId is 'led:<income entry
// id>' or 'res:<stay id>'), 'not-booked' (no stay followed), or 'declined' when you said so.
// `evaluation` is the booking evaluator's last verdict on it, kept for later checks.
// Evaluating a request before its email has been read saves a request of its own (no email id, no guest name); the email,
// read later, then arrives as a second record for the same request: shown twice, and counted twice as demand by the
// booking model. Fold each such copy into the email's record (same dates, same room, payout within £2, received within 4
// days of each other): the email record takes the copy's verdict, and its decision when it has none, and the copy goes.
function mergeEvaluatorCopies(list) {
const emails = list.filter((r) => r.messageId && r.kind === 'request');
if (!emails.length) return list;
const t = (x) => Date.parse(x.receivedAt || '') || 0;
const drop = new Set();
list.forEach((c) => {
if (c.messageId || c.kind !== 'request') return;
const e = emails.find((x) => x.checkin === c.checkin && x.checkout === c.checkout
&& (!x.listingId || !c.listingId || x.listingId === c.listingId)
&& (!(x.payout > 0) || !(c.payout > 0) || Math.abs(x.payout - c.payout) <= 2)
&& Math.abs(t(x) - t(c)) <= 4 * 86400000);
if (!e) return;
if (c.evaluation && (!e.evaluation || String(c.evaluation.at) > String(e.evaluation.at))) e.evaluation = c.evaluation;
if (!e.decision && c.decision) { e.decision = c.decision; e.decidedOn = c.decidedOn; if (!e.reservationId) e.reservationId = c.reservationId; }
if (e.guestRating == null && c.guestRating != null) e.guestRating = c.guestRating;
if (!e.listingId && c.listingId) e.listingId = c.listingId;
drop.add(c);
});
return drop.size ? list.filter((r) => !drop.has(r)) : list;
}

function blankBookingRequest(fields = {}) {
return {
id: uid(), kind: 'request', listingId: '', airbnbListingId: '',
checkin: '', checkout: '', guests: null,
guestName: '', guestReviews: null, identityVerified: false, guestCity: '', guestRating: null,
nightlyRate: null, payout: null, confirmationCode: '', airbnbThreadId: '',
// The earnings table of an enquiry email {rate, discount, discountBase, fee, total, topRatedIncluded}: it leaves out the
// top-rated-guest discount, which js/features/toprated.js takes off. null when the email had none.
earnings: null,
messageId: '', receivedAt: '',
reservationId: '', decision: '', decidedOn: '', directEntryId: '',
// Another request (its id) that replaced this one for the same stay, e.g. a guest who changed the dates: hidden in the
// list and left out of the booking model's demand so one guest isn't counted twice. Set by resolveRequestOutcomes.
supersededBy: '',
evaluation: null,
...fields,
};
}

// One saved projection of the voids (free nights) from `from` to `to` (js/features/bookingmodel.js
// makeProjection): per void its expected income, nights and a chance for each night, per month the
// totals and the expected cumulative nights booked by arrival day (index 0 = `today`), one
// representative scenario to draw, and the assumptions it was made under, kept so a monthly review
// can compare it with what happened. `rooms` maps each room to the listing that takes its bookings.
function blankBookingProjection(fields = {}) {
return {
id: uid(), madeAt: '', today: '', from: '', to: '', runs: 0, modelVersion: 0,
rooms: [], voids: [], months: {}, scenario: [], total: { expected: 0, p10: 0, p90: 0 }, assumptions: null, deadVoids: [],
// The void plans (what you set on Airbnb) in force when it was made, [{id, roomKey, from, to, minNights, discountPct, madeOn}];
// a void they touch also carries `planIds` and `noPlan` (the same void projected without them). See bookingprojection.js.
plans: [],
...fields,
};
}

// One night of one room's asking price, shaped like a Beds24 calendar day (GET/POST /inventory/rooms/calendar:
// price1, minStay, maxStay, numAvail, multiplier, override). See js/features/priceledger.js for the mapping and sources.
// id is `${roomKey}:${date}` (one record per room-night). `history` is append-only: one entry each time price, minStay
// or override actually changes, {at, price, minStay, override, source}, so elasticity can be fitted later.
// One attempt to read a hotel's nightly price (js/features/hotelbasket.js, PRICING-PLAN phase 6). id is
// `${hotel}:${checkin}:${sampled day}`; hotel is a key of the sampler's HOTELS table, basket 'double' | 'ensuite'.
// ok=false rows are kept (with `error`) so a failing hotel shows up. price is the cheapest 1-night, 2-adult rate in GBP.
function blankHotelPrice(fields = {}) {
return { id: '', hotel: '', basket: '', checkin: '', sampledAt: '', price: null, currency: 'GBP', ok: false, error: '', ...fields };
}

function blankPriceLedgerEntry(fields = {}) {
return {
id: '', roomKey: '', date: '', price: null, minStay: null, maxStay: null, numAvail: null, multiplier: 1, override: 'none',
source: 'manual', setAt: '', confirmedAt: '', history: [],
...fields,
};
}

// One row of an Airbnb earnings export (Menu -> Earnings -> Transaction history -> CSV), kept in full so rates,
// cleaning fees and discounts can be worked out again without the file (js/features/airbnbearnings.js).
// `type` is the export's own: Reservation, Payout, Adjustment, Resolution Adjustment, Cancellation Fee, ...
// Dates are ISO. `ownerKey` says whose Airbnb account the export came from; `listingId` is the listing the stay
// was on, when it could be worked out. The id is derived from the row, so re-importing adds nothing twice.
function blankAirbnbEarning(fields = {}) {
return {
id: uid(), ownerKey: '', listingId: '', type: '', date: '', arrivingBy: '', confirmationCode: '', bookingDate: '',
start: '', end: '', nights: null, guest: '', listingTitle: '', details: '', referenceCode: '', currency: 'GBP',
amount: null, paidOut: null, serviceFee: null, fastPayFee: null, cleaningFee: null, grossEarnings: null, tax: null,
earningsYear: '', importedAt: '', source: '',
// Party size from the stay's confirmation email (airbnb.js backfillEarningGuests); guestsCheckedOn: searched, none found.
guests: null, guestDetail: null, guestsCheckedOn: '',
...fields,
};
}

function blankLoan(fields = {}) {
return {
id: uid(),
ownerKey: '', // a letting owner's key (a connection id, or their typed name) -- same key lettingLedger uses
amount: 0,
startDate: '',
repayDate: '', // interest stops accruing on this day
ratePct: 10, // per year, accruing daily
note: '',
...fields,
};
}

function blankApOrder(fields = {}) {
return {
id: uid(),
orderNumber: '', // matches an inventory row's own orderNumber field exactly
orderDate: '', // ISO date, from the confirmation email
// AP's own "has been shipped" follow-up email carries no dispatch
// DATE field anywhere in its body (confirmed against the real email --
// only "Order placed" repeated, plus a tracking number) -- this is the
// email's own header date instead, same dateFromHeader() fallback
// loyaltybalances.js already uses when a body has nothing better.
// Blank until that follow-up email is actually found. The 28-day
// return window is AP's own policy from DISPATCH, not order placement
// -- shippedAt is preferred over orderDate for the deadline the
// moment it's known (see aporders.js's returnDeadlineFor()).
shippedAt: '',
sourceMessageId: '', // dedup guard, same convention loyaltybalances.js's programs use
// The real task created for this order's own return deadline (see
// aporders.js) -- kept so a LATER scan that finally finds shippedAt
// (the shipped email can arrive well after the confirmation one) can
// correct that task's own due date instead of leaving it on the
// cruder orderDate-based estimate forever.
taskId: '',
lines: [], // [{id, name, colour, size, price}] -- id is a uid(), stable, referenced by inventory rows
// The order email's own totals block: items before discount, the discount, delivery
// and what was charged. Null on an order captured before these were read -- the refund
// check fills them in from the source email the first time it needs them.
subtotal: null, discount: null, delivery: null, total: null,
// Each "We have processed your refund request" email that mentions this order:
// [{messageId, date, lines:[{name,colour,size,price}], discount, deliveryRefunded,
// giftcardRefunded, valueRefunded}] -- compared against what was expected
// (aporders.js's refundCheck). A return can be refunded in more than one email.
refunds: [],
refundTaskId: '', // the "check the refund landed" subtask
refundIssueTaskId: '', // the subtask raised when a refund doesn't match what was expected
createdAt: new Date().toISOString(),
// Open wants (shopping tasks with a wantSpec) this order fulfilled, confirmed by you when aporders.js offered the match, and ones you said were not it.
wantTaskIds: [], wantDismissedIds: [],
...fields,
};
}

// One search result for one incomplete set's missing piece -- see
// js/features/setcompletion.js. `source` distinguishes an Agent
// Provocateur find (price/stock, no `condition`) from an eBay fallback
// one (`condition` as the listing states it, price is whatever eBay
// showed, not necessarily final/inc. postage).
function blankSetCompletionFind(fields = {}) {
return {
id: uid(), setKey: '', brand: '', style: '', colour: '', missingGroup: '',
source: 'agentprovocateur', // 'agentprovocateur' | 'ebay' | 'retailer'
name: '', price: '', url: '', condition: '',
// Only ever set for source:'retailer' (ai.js's
// searchDepartmentStoresForMissingSetPiece) -- the specific department
// store/retailer the AI search actually found it at, since that search
// (unlike the AP/eBay ones) isn't scoped to one known site.
retailer: '',
foundAt: new Date().toISOString(), dismissed: false,
...fields,
};
}

// A physical book on the Family tab's shelf. `holderId` deliberately
// means exactly what it means on blankInventoryItem above -- blank is
// "at your home", set is "given permanently to that connection" -- the
// same question ("who has this physical thing"), so it gets the same
// answer shape rather than a second, parallel meaning to learn.
// Read/score are GLOBAL, not per child (confirmed with the user): one
// shared status, not three.
function blankBookItem(fields = {}) {
return {
id: uid(),
title: '', author: '',
series: '', seriesOrder: '', // '' not 0 -- "no order" has to be distinguishable from "order zero"
minAge: '', maxAge: '', // either bound may be blank -- no constraint on that side
genres: [], format: '', // chip tags + free text (hardback/paperback/board book)
read: false, readAt: '', score: null,
holderId: '',
imageUrl: '', externalIds: {}, link: '', // same shape as blankMediaItem, so catalogue.js's lookups (linkMetadata/searchTitle) work unchanged
notes: '',
fromMediaId: '', // set when this flowed in from a Media want of kind 'book'
addedAt: new Date().toISOString(),
...fields,
};
}

// The two directions the same data gets read in.
//
// whatSheHas: a person, looking at her things. The old per-connection
// `owned` array, now a filter over one list.
function whatSheHas(connId) {
return data.inventory.filter((o) => o.holderId === connId);
}

// unheldInventory: your own drawer -- bought, never given, still real.
function unheldInventory() {
return data.inventory.filter((o) => !o.holderId);
}

// A set is what you'd actually give someone, so the drawer is grouped by
// brand + style + colour rather than listed as loose garments. "Complete"
// means a bra AND knickers, the two that make a set; a suspender or
// stockings are welcome extras and never the thing that's missing.
const SET_CORE_GROUPS = ['Bra', 'Knickers'];

function inventorySets() {
const byKey = new Map();
unheldInventory().forEach((item) => {
const key = [item.brand, item.style, item.colour].map((s) => String(s || '').trim().toLowerCase()).join('|');
const set = byKey.get(key) || { key, brand: item.brand, style: item.style, colour: item.colour, items: [] };
set.items.push(item);
byKey.set(key, set);
});
return [...byKey.values()].map((set) => {
const groups = new Set(set.items.map((i) => sizeGroupFor(i.piece)).filter(Boolean));
const missing = SET_CORE_GROUPS.filter((g) => !groups.has(g));
return { ...set, groups: [...groups], missing, complete: missing.length === 0 };
});
}

// The sets both the Inventory card (shopping.js's inventorySetsHtml)
// AND the weekly set-completion search (setcompletion.js) care about:
// incomplete, with at least one CORE piece already owned -- a lone
// extra (stockings, a ring) was never the start of a tracked pairing,
// so it stays excluded. Shared here so both features filter identically
// instead of each carrying its own copy of the same predicate.
function incompleteCoreSets() {
return inventorySets().filter((s) => !s.complete && s.groups.some((g) => SET_CORE_GROUPS.includes(g)));
}

// Whether you'd plausibly still be giving this person lingerie. Not a
// judgement the app should make silently, so it's surfaced as a note
// beside the match rather than used to filter anyone out -- the ranking
// puts the likely ones first and you decide.
function interestNote(conn) {
if (isDormantStage(conn.stage)) return `${conn.stage.toLowerCase()} — probably not`;
const days = conn.lastContact ? daysSince(conn.lastContact) : null;
if (days == null) return 'no contact recorded';
if (days > 180) return `no contact in ${Math.round(days / 30)} months`;
if (days > 60) return `last contact ${Math.round(days / 30)} months ago`;
return 'in touch recently';
}

// Who could wear a whole set. Stricter than whoFits on one item: every
// piece has to fit the SAME person, so this intersects rather than
// unions -- a 36C bra with size 2 knickers suits nobody who takes a 4,
// however well the bra fits.
//
// For an incomplete set it answers the other useful question instead:
// who do the pieces you DO have fit, and what size would you need to buy
// in the missing group to finish it for them.
function whoFitsSet(set) {
// Matched on the CORE pieces only. A suspender or stockings riding
// along shouldn't veto an otherwise perfect set, and it did: a Lorna
// bra that fit someone matched nobody because the suspender beside it
// was a size nobody had on file. Extras are still listed, they just
// don't get a vote. Falls back to every item when a set is nothing but
// extras, so a lone pair of stockings can still find someone.
const core = set.items.filter((i) => SET_CORE_GROUPS.includes(sizeGroupFor(i.piece)));
const matchOn = core.length ? core : set.items;
// Items that share a size GROUP are ALTERNATIVES for that one slot, not
// separate pieces that must both fit the same person -- confirmed live
// as a real bug, reported directly: a Brief (size 3) and an Ouvert
// (size 2) are both "Knickers", so the old per-item intersection
// required someone's single recorded Knickers size to equal 3 AND 2 at
// once, which is impossible, and NOBODY ever matched even though a
// 34C+2 person fits the Bra+Ouvert pair and a 34C+3 person fits
// Bra+Brief. Grouped here instead; a person matches a group by fitting
// ANY one item in it. A piece sizeGroupFor can't place keyed on its own
// id, so it never falsely "alternates" with an unrelated ungrouped item.
const byGroup = new Map();
matchOn.forEach((item) => {
const group = sizeGroupFor(item.piece) || `__item_${item.id}`;
if (!byGroup.has(group)) byGroup.set(group, []);
byGroup.get(group).push(item);
});
const perGroup = [...byGroup.values()].map((items) => {
// Best-scoring match per person across this group's alternatives, so
// fitting one of two options counts once, at its strongest reason --
// not whichever alternative happened to be checked last.
const fits = new Map();
items.forEach((item) => {
whoFits(item).forEach((f) => {
const existing = fits.get(f.conn.id);
if (!existing || f.score > existing.score) fits.set(f.conn.id, { ...f, item });
});
});
return { fits };
});
if (!perGroup.length) return [];
// Only people who fit every GROUP present (each via at least one of
// its alternatives).
const common = perGroup.reduce((acc, { fits }) => acc.filter((id) => fits.has(id)),
[...perGroup[0].fits.keys()]);
return common.map((id) => {
const conn = data.connections.find((c) => c.id === id);
const reasons = perGroup.map(({ fits }) => { const f = fits.get(id); return `${f.item.piece || 'piece'} ${f.item.size}: ${f.how}`; });
// Worst group decides the rank: a set is only as good a match as its
// least convincing piece.
const score = Math.min(...perGroup.map(({ fits }) => fits.get(id).score));
// What you'd still need to buy, in her size, to finish it.
const needed = set.missing.map((group) => {
const row = (conn.sizes || []).find((s) => sizeGroupFor(s.category) === group
&& String(s.retailer || '').trim().toLowerCase() === String(set.brand || '').trim().toLowerCase());
return { group, size: row ? (row.usual || row.backup || row.backup2) : '' };
});
return { conn, reasons, score, needed, interest: interestNote(conn) };
}).sort((a, b) => b.score - a.score);
}

// ...and the interesting one: given a thing in a real size, who does it
// fit? This runs the match the opposite way round from a want, and is
// the reason inventory is a first-class list rather than an archive.
// Matches on size against any of that person's recorded sizes, preferring
// an exact retailer+category hit but falling back to the bare size, since
// a "36C" written down for one retailer is still a strong hint for
// another. Returns [{conn, how}] so the UI can say WHY it matched rather
// than presenting a bare list of names.
function whoFits(item) {
const size = String(item.size || '').trim().toLowerCase();
if (!size) return [];
const brand = String(item.brand || '').trim().toLowerCase();
const piece = String(item.piece || '').trim().toLowerCase();
const out = [];
data.connections.forEach((c) => {
let best = null;
(c.sizes || []).forEach((s) => {
const matchesUsual = String(s.usual || '').trim().toLowerCase() === size;
const matchesBackup = String(s.backup || '').trim().toLowerCase() === size;
const matchesBackup2 = String(s.backup2 || '').trim().toLowerCase() === size;
if (!matchesUsual && !matchesBackup && !matchesBackup2) return;
const sameRetailer = brand && String(s.retailer || '').trim().toLowerCase() === brand;
// Grouped, not compared by name: an item called "Ouvert Brief" has to
// match a size recorded once as "Knickers". Falls back to an exact
// name comparison when neither side groups, so an unrecognised piece
// still works if it happens to be written the same way both times.
const itemGroup = sizeGroupFor(item.piece);
const sizeGroup = sizeGroupFor(s.category);
const samePiece = (itemGroup && sizeGroup)
? itemGroup === sizeGroup
: !!piece && String(s.category || '').trim().toLowerCase() === piece;
// Ranked so an exact retailer+category+usual hit outranks a bare
// size coincidence -- otherwise every 36C in the app looks equally
// likely and the list is useless.
const score = (sameRetailer ? 4 : 0) + (samePiece ? 2 : 0) + (matchesUsual ? 1 : 0);
// The value that actually MATCHED, not whichever happens to be set --
// printing her usual when the hit was on a backup reads as a
// contradiction of the size you're looking at.
const matchedValue = matchesUsual ? s.usual : (matchesBackup ? s.backup : s.backup2);
const how = `${s.retailer || 'somewhere'} ${s.category || ''} ${matchesUsual ? 'usual' : 'backup'} ${matchedValue}`.replace(/\s+/g, ' ').trim();
if (!best || score > best.score) best = { score, how };
});
if (best) out.push({ conn: c, how: best.how, score: best.score });
});
return out.sort((a, b) => b.score - a.score);
}

const TAG_FIELDS = [
// Other names the same person goes by — "Kat" is also "Katya" and
// "Katerina". Used when matching Google Contacts, so any one of them can
// find the record.
{ field: 'aliases', label: 'Also known as', sensitive: false },
// Multi-value on purpose: "Highgate, London" as ONE string meant "London"
// alone, mentioned in a different profile's chat, never matched it --
// each place name needs to be its own entry to be independently
// matchable (knownCityMap() in utils.js). Also lets a manual Cyrillic->
// Latin correction coexist with a re-scraped value instead of needing to
// overwrite/"lock" it -- rendered at its own dedicated position near the
// top of the connection editor, not in the generic tag-field list below
// (see visibleTagFields()'s exclusion in connections.js).
{ field: 'location', label: 'City', sensitive: false },
// Generalizes what used to be a single metInPerson boolean -- a real
// relationship has more than one milestone worth a permanent record
// (Exchanged details, Met, Kissed, Slept together, Holidayed together,
// Married...), and none of them should be lost just because Stage moves
// on (Faded/Archived rank the same as never-progressed). Reaching "Met
// in person" or beyond through the normal Stage dropdown still adds
// "Met" automatically (see the Stage change handler); everything else
// is typed by hand, same as any other tag field.
{ field: 'milestones', label: 'Milestones', sensitive: false },
{ field: 'dateLocations', label: 'Date locations', sensitive: false },
{ field: 'dateEvents', label: 'Date events', sensitive: false },
{ field: 'languages', label: 'Language', sensitive: false },
{ field: 'nationality', label: 'Nationality', sensitive: false },
{ field: 'tags', label: 'Tags', sensitive: false },
{ field: 'sexTags', label: 'Sex', sensitive: true },
{ field: 'interests', label: 'Interests', sensitive: false },
// Orientation (Straight, Gay...) and relationship style (Monogamy...) share
// one field rather than two — both answer "what kind of relationship",
// just from different Tinder sections, and one "Relationship" chip list
// reads more naturally than two near-empty ones.
{ field: 'relationshipTags', label: 'Relationship', sensitive: false },
// Found by scanning imported text (chat, bio, prompt answers) for @handle
// mentions — kept generic rather than per-platform (Instagram/Snapchat/
// etc.) since a bare @handle rarely says which app it's for; see
// contactscan.js.
{ field: 'socialHandles', label: 'Social handles', sensitive: false },
];

// One connection, with every field any part of the app reads off one
// already defaulted -- manual add, screenshot import, and the WhatsApp/
// Telegram/Tinder/Photos importers used to each build a different ad-hoc
// object literal by hand, drifting further apart every time a field got
// added to only one of them (confirmed: photoalbums.js's copy had
// `location: ''`, a string, instead of the array every other field expects
// -- the exact same crash class already fixed once for the manual-add site).
// Same factory pattern blankTask()/blankTrip() already use for their own
// entities. TAG_FIELDS' array fields are spread in rather than hand-listed
// again here, so a future addition to TAG_FIELDS is picked up automatically
// instead of needing this factory remembered too.
function blankConnection(fields = {}) {
return {
id: uid(),
name: '', profileName: '', identities: [], app: '', priority: 3, stage: 'Matched',
// Explicit "spend time with this person" marker for the Planner tab's
// priority pool -- separate from the 1-5 star `priority` rating above
// (that's a general quality rating; this is "show me in the drag list
// regardless of stage"). isPriorityConnection() in connections.js also
// treats a late-enough Stage as automatically qualifying, so this flag
// only needs setting for someone worth prioritising before that.
priorityFlag: false,
lastContact: '', createdAt: new Date().toISOString(),
photoId: null, photoIds: [], tinderPhotoKeys: [], photoAlbums: [],
// Short profile video clips captured from Tinder (a slide that's a
// <video>, not just a still). Stored as attachment ids the same way
// photoIds are; tinderVideoKeys dedupes a re-import (kept separate from
// tinderPhotoKeys because a clip and its poster still share a uuid, so
// one key set would treat the video as "already had").
videoIds: [], tinderVideoKeys: [],
age: '', dob: '', ageAsOf: '',
address: '', kids: '', job: '', height: '', education: '',
// Free text, exactly as the app shows it -- captured the same way kids
// already is, not forced into a fixed Yes/No vocabulary. Used to be
// mashed into the generic tags array as one of a small hand-picked set
// of normalized strings ('Smoker'/'Non-smoker'/'Sober'/'Drinks'), which
// couldn't represent "Trying to quit" or "Socially, at the weekend" --
// real answers seen on both Tinder and Bumble -- and gave smoking and
// drinking the exact adjective-vs-verb mismatch the housekeeping audit
// flagged. Each is now its own field with its own flag rule, same as kids.
drinking: '', smoking: '',
phone: '', email: '',
contactStatus: '', contactResourceName: '', contactEtag: '', contactConflicts: [],
contactMatchedBy: '', contactRejected: [], unmatchedAt: '',
// What size she takes where, and what she already owns. Both sit behind
// the same device-local `sensitive` gate as sexTags (see SENSITIVE_BLOCKS
// below and showSensitiveFields in connections.js): this is a named real
// person's clothing sizes and underwear drawer, synced to your own server
// and rendered on a phone you unlock in public. The data syncs either
// way -- the gate only decides whether it's on screen.
//
// sizes: [{id, retailer, category, usual, backup, notes}]
//   `category` is not optional padding: Agent Provocateur runs bras
//   32A-38F and thongs 1-6, so "her AP size" isn't one value. `backup`
//   exists because vanity sizing means the second guess is worth keeping
//   -- it's what you'd actually order if the first were gone.
//   Deliberately generic: jeans at Levi's, shoes at Nike, same shape.
sizes: [],
// The last catalogue search run for her (setfinder.js's "Find a set"),
// null until one's been run. Written directly to `data` and queueSave()d
// at every progress step rather than kept in the dialog's own local
// state -- a search can take minutes (several paced product-page
// fetches through the home agent), and the dialog closing, a tab
// switch, or the service worker reloading the page used to mean losing
// it outright with nothing to show for the wait. Persisting here means
// reopening the dialog -- even after a reload -- shows exactly where it
// left off. Doesn't survive the BROWSER TAB closing entirely, same
// limit as every other home-agent operation: the agent still finishes
// its own work either way, but nothing in a closed tab is left running
// to collect the next stage from it.
setSearch: null,
// What she owns is NOT stored here -- see data.inventory. An item
// outlives the relationship it was bought for (a set bought for someone
// you've since stopped seeing is still a real 36C bra sitting in a
// drawer), so "owned" is a property of the ITEM with a holder, not a
// list hanging off a person. `whatSheHas(conn)` is the filter.
likes: '', notes: '',
todos: [], ratings: {}, driveLink: '', photosAlbumUrl: '', photosPersonUrl: '',
distance: '', matchedOn: '', tinderMatchId: '', tinderLastScrapedAt: '', attentionSnoozedUntil: '', chaseUntil: '', sentAt: '',
// Import values this person's re-scrape keeps offering that you've
// already judged wrong -- {field, value} where field is a FIELD_MAP
// label ("Height") and value is the exact incoming string to stop
// prompting to apply. See tinderimport.js's isImportIgnored / the
// "ignore" control on a bulk-review conflict row.
importIgnored: [],
// A family member the Telegram bot can message -- NOT a dating match,
// but still a real connection record (see telegramfamily.js's own
// header comment for why this reuses `connections` rather than a
// separate registry: trip.people's connectionId link, chip rendering,
// and Planner's connectionsAtDestinations all already work against
// "a connection," and inventing a parallel person-registry would just
// mean rebuilding all of that a second time). Every dating-pipeline
// field above (stage, sexTags, orientation...) is simply left at its
// default for one of these -- the app already tolerates a sparsely
// filled connection record. isFamily is the one flag the Dating tab's
// default list and Connections Overview filter OUT on, so family
// members don't clutter the dating pipeline.
isFamily: false,
// A family member's Send-to-Kindle address (kindle.js): where Media -> Kindle books emails their books.
kindleEmail: '',
telegramChatId: '', // learned the first time this person messages the bot -- see data.telegramUnclaimed
telegramUsername: '', // optional, entered by hand -- purely a label, chat id is what actually addresses them
...Object.fromEntries(TAG_FIELDS.map((t) => [t.field, []])),
...fields,
};
}

// One "ask -> reply" exchange with a family member over Telegram. context
// is what a later automation pass (explicitly deferred -- see
// telegramfamily.js) would need to act on a reply directly: which trip
// leg or task the question was actually about.
function blankTelegramThread(fields = {}) {
return {
id: uid(),
connectionId: '', // the isFamily connection this was sent to
question: '',
context: { kind: 'general', tripId: '', legId: '', taskId: '' },
status: 'sent', // 'sent' | 'replied' | 'resolved'
sentAt: new Date().toISOString(),
replyText: '',
repliedAt: '',
resolvedAt: '',
...fields,
};
}

// Starting points, not gospel — surfaced in Settings once real tag values
// are visible, so these are deliberately conservative rather than an
// attempt to guess every value Tinder might ever show. Gender routes into
// the generic `tags` field (see tinderimport.js's ARRAY_FIELD_MAP) since it
// has no dedicated field of its own; smoking/drinking used to share that
// same arrangement but now have their own fields (see blankConnection),
// so a rule on each can hold its own vocabulary instead of fighting for
// space in one shared list.
const DEFAULT_FLAG_RULES = [
{ id: 'default-distance', field: 'distance', greenMax: 10, redMin: 50 },
{ id: 'default-education', field: 'education', green: ['Bachelor degree', 'Master degree', 'PhD', 'Doctorate degree'], amber: [], red: ['High school'] },
{ id: 'default-smoking', field: 'smoking', green: [], amber: [], red: ['Smoker'] },
{ id: 'default-sober', field: 'drinking', green: ['Sober'], amber: [], red: [] },
{ id: 'default-gender', field: 'tags', green: [], amber: [], red: ['Trans man', 'Trans woman', 'Transgender'] },
{ id: 'default-orientation', field: 'relationshipTags', green: [], amber: ['Gay', 'Lesbian', 'Bisexual', 'Pansexual', 'Asexual', 'Queer', 'Demisexual', 'Open relationship', 'Polyamory', 'Ethically non-monogamous'], red: [] },
// Taller-is-good is the opposite direction from Distance -- greenMin (green
// if >=) + redMax (red if <=) rather than greenMax/redMin. 170cm ~= 5'7",
// 152cm = 5'0" (height's stored as "170cm / 5'7"", see heightCm() above).
{ id: 'default-height', field: 'height', greenMin: 170, redMax: 152 },
// "Green" here just means "matches a common positive answer" -- not a
// claim about what YOU actually want; recolour or delete in Settings if
// wanting kids isn't what you're looking for.
{ id: 'default-kids', field: 'kids', green: ['Want kids', 'Wants kids'], amber: [], red: [] },
];

function blankData() {
return { settingsVault: { entries: {} }, habits: [], goals: [], jobs: [], connections: [], calendars: [], calendarStatus: {}, vouchers: [], providers: [], businessIdeas: [], subscriptions: [], subscriptionLeads: [], subscriptionScanRules: [], enhancementIdeas: [], financeAccounts: [], switchOffers: [], mailSearches: [], mailTopics: [], mailRules: [], mailDismissed: [], tasks: [], taskContexts: [...DEFAULT_TASK_CONTEXTS],
ratingCategories: DEFAULT_RATING_CATEGORIES.map((c) => ({ ...c })),
recipes: [], recipeRatingCategories: DEFAULT_RECIPE_RATING_CATEGORIES.map((c) => ({ ...c })), ingredientReference: [], ingredientAliases: {},
claudeAnswers: {},
flagRules: DEFAULT_FLAG_RULES.map((r) => ({ ...r })),
flagRulesSeeded: DEFAULT_FLAG_RULES.map((r) => r.id),
myCity: '',
// Your own details, kept explicitly so they can be filtered OUT of
// import/matching -- see the migration guard below and their use in
// tinderimport.js's scanFields() and contacts.js's findMatch().
myName: '', myPhone: '', myEmail: '', myAddress: '',
// Per-stage override for reachOutThreshold(), in days -- {stage: days}.
// A stage with no entry falls back to the priority-scaled formula. See
// reachOutThreshold() below.
reachOutStageDays: {},
// Today queue (dayqueue.js): how many offboard decisions were made today,
// so the "chip away at N a day" quota survives a reload.
dayQueue: { date: '', offboarded: 0 },
// Per-importer run history, keyed by importer id (see recordImportRun()
// below) -- name -> {lastRunAt, scope, count}. Same shape/spirit as
// calendarStatus above, just for the various dating-import panels.
importStatus: {},
// The Overview strip -- see js/features/ticker.js. `shares` is the DBK
// holding today; the scheme buys another £250-worth on the first
// business day of each month, at the price it cost FIVE YEARS EARLIER,
// which is the day those shares were actually paid for. `sharesAt` is
// the last purchase already counted, so opening the app twice in a day
// doesn't buy twice.
// `items` is what the strip shows, in order, edited in Settings.
// Whatever your travel implies is added on top and taken away again
// when you're home -- see travelItems() in ticker.js.
ticker: {
shares: 0, sharesAt: '', monthlyGbp: 250, vestYears: 5, mode: 'day',
holdingSymbol: 'DBK.DE',
// Set whenever editShares() (ticker.js) saves a new share count --
// suppresses the Holding tile's "ex-div" flag once you've acted on it,
// so it doesn't keep showing for the full 14 days regardless.
exDivClearedAt: '',
// Monthly purchases since the last baseline: [{on, paidOn, price, shares, gbp}].
// The share count minus these is the baseline; Rebaseline wipes them.
accruals: [], baselineAt: '',
items: [
{ id: 'fx-eur', kind: 'fx', base: 'GBP', quote: 'EUR' },
{ id: 'q-dbk', kind: 'quote', symbol: 'DBK.DE', label: 'DBK' },
{ id: 'holding', kind: 'holding' },
{ id: 'sonia', kind: 'sonia' },
{ id: 'letting', kind: 'letting' },
{ id: 'loyalty', kind: 'loyalty' },
{ id: 'wx-london', kind: 'weather', city: 'London', lat: 51.5074, lon: -0.1278, tz: 'Europe/London' },
],
},
// Last answer from each feed with the time it arrived. Synced rather
// than device-local, so a phone opened at a bad moment shows the
// laptop's morning figures instead of blanks, and says how old they are.
tickerCache: {},
// Latest successful neoHub reading {fetchedAt, zones}, js/features/heating.js.
heatingReading: null,
// Latest Govee read {fetchedAt, sensors:[{id,name,sku,tempC,rh,online}]}, js/features/climate.js; device-local like heatingReading.
climateReading: null,
// Which heating zone each Govee sensor is in: {sensorId: zoneName | '-'} ('-' = none). No entry = matched by name.
climateSensorZones: {},
// Last command the dashboard sent each blind {blindId: {cmd, at}}, js/features/blinds.js: shown on RTS blinds' buttons, which can't report a position.
blindLastSent: {},
// Hindcast seed for the bled-in demand factor (modelbacktest.js hindcastSeed): {modelVersion, madeAt, today, asOf[], runs, rows:[{roomKey, date, p}], perDate[]}, or null.
bookingHindcast: null,
// Hosts that refused the web host with a 403 -- {host: {at}}. Remembered
// so a check goes straight to the home agent for them instead of
// spending a doomed request and its spacing on every URL first. Re-tried
// after a fortnight, since a block is someone else's policy. See
// fetchPages() in js/features/stockwatch.js.
proxyRefusals: {},
// What each kid owes for their listing's takings, as a running list
// rather than a balance: a balance alone cannot be audited, and the
// question "where did that figure come from" is the one you will
// actually ask. Entries are {id, ownerKey, kind, amount, date, note,
// reservationId, listingId}; a POSITIVE amount increases what they owe
// and a payment is negative. See js/features/letting.js.
lettingLedger: [],
// Money borrowed from a listing owner, in tranches: [{id, ownerKey, amount,
// startDate, repayDate, ratePct, note}]. Interest on whatever the owner is
// net owed is posted into lettingLedger monthly -- see js/features/loans.js.
loans: [],
// Forward money plan (js/features/moneyplan.js): maintenance terms (loaded from the private details file, privatedata.js),
// CPI index readings, school fees by year (schoolfees.js), Bank Rate
// history + projection (mortgage.js), extra income/outgoing lines and the
// view's own fold state. Mortgage sub-accounts live on the Mortgage
// finance account itself (a.mortgage).
moneyPlan: { maintenance: {}, cpi: {}, schoolFees: {}, baseRate: {}, lines: [], view: {} },
// Contact arrangements (js/features/childarrangements.js): the private
// clauses, the projected contact windows and the plan for each.
childArrangements: { clauses: [], windows: [], plans: {}, settings: {} },
// Marriott Vacation Club points per Use Year (js/features/marriottpoints.js);
// each trip carries its own marriottPoints {amount, status, useYear}.
marriottPoints: { settings: {}, years: {} },
// Every date-range rate-uplift proposal a quarterly review
// (js/features/airbnbrates.js) has ever generated -- {id, listingId,
// startDate, endDate, reason, upliftPct, upliftAmount, minStayNights,
// notes, proposedAt, taskId, subtaskId}. This, not the linked task's
// own survival, is the authoritative "don't suggest this again" record
// -- a task can be deleted later without that silently reopening the
// same event to be re-proposed.
airbnbRateProposals: [],
// Saved projections of the free nights between now and the end of the third month (js/features/bookingprojection.js),
// made on request, so each can be compared with what actually happened (js/features/modelreview.js).
bookingProjections: [],
// Every row of every Airbnb earnings export you have imported, in full (blankAirbnbEarning).
airbnbEarnings: [],
// The asking-price ledger, one record per room-night (blankPriceLedgerEntry, js/features/priceledger.js).
priceLedger: [],
// Hotel reference-price samples, one per hotel per check-in date per sampling day (blankHotelPrice, js/features/hotelbasket.js).
hotelPrices: [],
// Every Airbnb booking request and enquiry read from the inbox (js/features/bookingrequests.js),
// including the ones that never became stays: the demand the booking evaluator calibrates
// against. See blankBookingRequest.
bookingRequests: [],
prefs: { ...DEFAULT_PREFS } };
}

let data = null;
let saveTimer = null;
let onSaveStatus = () => {};
let onExternalUpdate = () => {};

// The revision this in-memory session last saw confirmed on disk. Compared
// against the current on-disk revision on every save — see persist() for
// why this exists.
let knownRev = 0;
// The document as this session last read it from, or wrote it to, disk: the common ancestor persist() merges
// from when another tab has saved in the meantime. Held as one JSON string PER TOP-LEVEL KEY ({key: json}, keys
// in document order, undefined-valued keys left out when joined), built in a single pass per save and shared
// with notifyDataChanged below. persistedBaseText() joins it back into the exact text JSON.stringify(data)
// would have produced, only on the rare merge path.
let persistedSigs = null;

// {key: JSON.stringify(obj[key])} for EVERY key (a key whose value is undefined keeps an undefined entry).
// Throws if a value cannot be serialised, like JSON.stringify(obj) itself would.
function docSignatures(obj) {
const sig = {};
Object.keys(obj).forEach((k) => { sig[k] = JSON.stringify(obj[k]); });
return sig;
}
// Same text as JSON.stringify(<the object the map was built from>).
function joinSignatures(sig) {
const parts = [];
Object.keys(sig).forEach((k) => { if (sig[k] !== undefined) parts.push(`${JSON.stringify(k)}:${sig[k]}`); });
return `{${parts.join(',')}}`;
}
// Equal as whole documents: same serialisable keys, same order, same text.
function signaturesEqual(a, b) {
const ka = Object.keys(a).filter((k) => a[k] !== undefined);
const kb = Object.keys(b).filter((k) => b[k] !== undefined);
if (ka.length !== kb.length) return false;
for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
return true;
}
function persistedBaseText() { return persistedSigs ? joinSignatures(persistedSigs) : null; }

// Fired after a local save that actually changed something, so any
// live-sync layer knows there's something to upload. Deliberately NOT
// fired when the save came from applying a remote document — that would
// bounce the same data straight back to the server and, with two
// devices, never settle.
//
// A LIST of handlers, not one -- autosync.js's whole-document push and
// connectionsync.js's additive per-record push both need to hear about
// every local change independently. A single assignment here (the
// shape this used to be) would have the second caller silently clobber
// the first's registration, since whichever of initAutoSync()/
// initConnectionSync() runs later would overwrite the other's handler --
// confirmed as a real near-miss while building the per-record sync.
const onLocalChangeHandlers = [];
function setLocalChangeHandler(fn) { onLocalChangeHandlers.push(fn); }
function fireLocalChange() { onLocalChangeHandlers.forEach((fn) => fn()); }

// ---- Change notification for the UI ---------------------------------------
// persist() is the only writer, and until now nothing told the screen what
// had changed: each handler re-rendered only its own panel, so any other
// panel showing the same data stayed stale until reload. After every save
// this works out WHICH top-level keys of `data` changed (by comparing
// per-key JSON against the last save, the same trick autosync uses) and
// tells the listeners js/render-bus.js registers. Keys that change
// constantly and mean nothing to a panel are left out.
const NON_RENDER_KEYS = new Set(['tickerCache', 'airbnbSyncStatus', 'airbnbCleanerSyncStatus', 'siteHealth', 'scheduledRuns', 'calendarStatus', 'diagnostics']);
const dataChangeListeners = [];
let lastSignatures = null;
function onDataChange(fn) { dataChangeListeners.push(fn); }
function currentSignatures() {
const sig = {};
Object.keys(data).forEach((k) => {
if (NON_RENDER_KEYS.has(k)) return;
try { sig[k] = JSON.stringify(data[k]); } catch (e) { sig[k] = String(Math.random()); }
});
return sig;
}
// The render-relevant part of an all-keys map (persist() builds that once per save).
function renderSignaturesFrom(all) {
const sig = {};
Object.keys(all).forEach((k) => { if (!NON_RENDER_KEYS.has(k)) sig[k] = all[k]; });
return sig;
}
// Called once after the first render so the first real save has a baseline to diff against.
function baselineDataSignatures() { lastSignatures = currentSignatures(); }
// `fire: false` records the new state without notifying: used when the
// caller re-renders everything itself (a remote pull, a backup import).
// `allSigs`: the all-keys map persist() already built for this save; without it the keys are serialised afresh.
function notifyDataChanged({ fire = true } = {}, allSigs = null) {
if (lastSignatures === null) return;
const next = allSigs ? renderSignaturesFrom(allSigs) : currentSignatures();
const changed = new Set();
Object.keys(next).forEach((k) => { if (next[k] !== lastSignatures[k]) changed.add(k); });
Object.keys(lastSignatures).forEach((k) => { if (!(k in next)) changed.add(k); });
lastSignatures = next;
if (fire && changed.size) dataChangeListeners.forEach((fn) => { try { fn(changed); } catch (e) { console.error('Data-change listener failed:', e); } });
}

function setSaveStatusHandler(fn) { onSaveStatus = fn; }
// Called when persist() finds newer data on disk than this session knew
// about and pulls it in instead of overwriting it — app.js wires this to a
// full re-render so the UI reflects what actually got saved.
function setExternalUpdateHandler(fn) { onExternalUpdate = fn; }

async function loadData() {
const stored = await kvGet(DATA_KEY);
knownRev = (await kvGet(REV_KEY)) || 0;
data = stored || sampleData();
// Before migrate(), which can drop records it thinks are orphans or duplicates.
if (stored && !(await hasDailyCopy())) await takeCopy('Daily copy, as the app opened', stored, { daily: true });
try { persistedSigs = stored ? docSignatures(stored) : null; } catch (e) { persistedSigs = null; }
migrate();
if (!stored) await persist();
}

// Fills in fields added after the schema grew, so older saved data doesn't
// break newer rendering code that expects these to exist.
// fundingAmount/outgoing amounts: free text ("£1,000/mo", "£9.99/mo",
// "£120/yr") until 2026-09-06 -- switched to plain numeric £/month
// fields so the account monthly surplus check (financeaccounts.js's
// accountMonthlySurplus) can do arithmetic directly instead of
// guessing at a cadence suffix on every render. Parsed ONCE here: an
// already-numeric value (or blank) passes straight through untouched,
// so this is a no-op on every migrate() call after an account's first.
function parseLegacyMonthlyAmount(v) {
if (v === '' || v == null || typeof v === 'number') return v;
const s = String(v).toLowerCase();
const m = s.match(/[\d,]+(\.\d+)?/);
if (!m) return '';
const n = parseFloat(m[0].replace(/,/g, ''));
if (!isFinite(n)) return '';
if (/\/\s*(yr|year|annum|pa)\b/.test(s)) return Math.round((n / 12) * 100) / 100;
if (/\/\s*(wk|week)\b/.test(s)) return Math.round((n * 52 / 12) * 100) / 100;
if (/\/\s*(qtr|quarter)\b/.test(s)) return Math.round((n / 3) * 100) / 100;
return n;
}

function migrate() {
cleanIds(data); // before anything reads an id
// Same rule as the inventory guard below, learned the same way: a key
// added after the fact is absent on every existing document, so it gets
// its default before anything can read it.
if (!data.ticker || typeof data.ticker !== 'object') data.ticker = blankData().ticker;
else data.ticker = { ...blankData().ticker, ...data.ticker };
// An empty list is a legitimate choice (hide the strip), but a MISSING
// one is a document that predates the list -- those get the defaults
// rather than a blank strip they never asked for.
if (!Array.isArray(data.ticker.items)) data.ticker.items = blankData().ticker.items;
// A document from before the letting tile existed already has a
// non-empty items array, so the guard above never runs for it -- adding
// 'letting' to blankData()'s default list only reaches a brand-new
// document, never an existing one. Backfilled once here instead, by
// kind rather than id (so it still lands if some other tile's id was
// hand-edited) -- and `tickerLettingSeeded` makes it a ONE-TIME add
// rather than something that re-adds itself every load: without that
// flag, deliberately removing the tile in Settings would never stick,
// because the next migrate() would see it missing and put it straight
// back.
if (!data.ticker.tickerLettingSeeded) {
data.ticker.tickerLettingSeeded = true;
if (!data.ticker.items.some((i) => i && i.kind === 'letting')) {
data.ticker.items.push({ id: 'letting', kind: 'letting' });
}
}
// Same one-time-add idiom as tickerLettingSeeded just above -- the
// loyalty tile only shows anything once a program is flagged
// showOnTravel (js/features/loyaltybalances.js), so adding it here
// unconditionally is safe: an untouched set of programs just means
// this tile renders nothing, same as any other tile with no data yet.
if (!data.ticker.tickerLoyaltySeeded) {
data.ticker.tickerLoyaltySeeded = true;
if (!data.ticker.items.some((i) => i && i.kind === 'loyalty')) {
data.ticker.items.push({ id: 'loyalty', kind: 'loyalty' });
}
}
if (!data.tickerCache || typeof data.tickerCache !== 'object') data.tickerCache = {};
if (data.heatingReading === undefined) data.heatingReading = null;
if (data.climateReading === undefined) data.climateReading = null;
if (!data.climateSensorZones || typeof data.climateSensorZones !== 'object') data.climateSensorZones = {};
if (!data.blindLastSent || typeof data.blindLastSent !== 'object') data.blindLastSent = {};
if (data.bookingHindcast && (typeof data.bookingHindcast !== 'object' || !Array.isArray(data.bookingHindcast.rows))) data.bookingHindcast = null;
if (!data.proxyRefusals || typeof data.proxyRefusals !== 'object') data.proxyRefusals = {};
if (!Array.isArray(data.lettingLedger)) data.lettingLedger = [];
if (!Array.isArray(data.loans)) data.loans = [];
if (!data.moneyPlan || typeof data.moneyPlan !== 'object') data.moneyPlan = {};
['maintenance', 'cpi', 'schoolFees', 'baseRate', 'view'].forEach((k) => { if (!data.moneyPlan[k] || typeof data.moneyPlan[k] !== 'object') data.moneyPlan[k] = {}; });
if (!Array.isArray(data.moneyPlan.lines)) data.moneyPlan.lines = [];
if (!data.childArrangements || typeof data.childArrangements !== 'object') data.childArrangements = { clauses: [], windows: [], plans: {}, settings: {} };
if (!data.marriottPoints || typeof data.marriottPoints !== 'object') data.marriottPoints = { settings: {}, years: {} };
data.loans = data.loans.filter((l) => l && typeof l === 'object').map((l) => ({ ...blankLoan(), ...l, id: l.id || uid() }));
if (!Array.isArray(data.airbnbRateProposals)) data.airbnbRateProposals = [];
if (!Array.isArray(data.bookingProjections)) data.bookingProjections = [];
if (!Array.isArray(data.airbnbEarnings)) data.airbnbEarnings = [];
if (!Array.isArray(data.priceLedger)) data.priceLedger = [];
data.priceLedger = data.priceLedger.filter((r) => r && typeof r === 'object' && r.roomKey && r.date).map((r) => ({ ...blankPriceLedgerEntry(), ...r, id: `${r.roomKey}:${r.date}`, history: Array.isArray(r.history) ? r.history : [] }));
if (!Array.isArray(data.hotelPrices)) data.hotelPrices = [];
data.hotelPrices = data.hotelPrices.filter((r) => r && typeof r === 'object' && r.hotel && r.checkin).map((r) => ({ ...blankHotelPrice(), ...r }));
data.airbnbEarnings = data.airbnbEarnings.filter((r) => r && typeof r === 'object').map((r) => ({ ...blankAirbnbEarning(), ...r, id: r.id || uid() }));
data.bookingProjections = data.bookingProjections.filter((p) => p && typeof p === 'object').map((p) => ({ ...blankBookingProjection(), ...p, id: p.id || uid() }));
if (!Array.isArray(data.bookingRequests)) data.bookingRequests = [];
data.bookingRequests = data.bookingRequests.filter((r) => r && typeof r === 'object').map((r) => ({ ...blankBookingRequest(), ...r, id: r.id || uid() }));
// One record per email: early backfill runs gave the same email two records under different ids.
// Keep the one carrying your own input (a verdict or a decision you set), else the first.
{
const byMsg = new Map();
data.bookingRequests.forEach((r) => {
if (!r.messageId) return;
const held = byMsg.get(r.messageId);
const score = (x) => (x.evaluation ? 2 : 0) + (x.decision === 'declined' ? 1 : 0) + (x.id === `req-${x.messageId}` ? 0.5 : 0);
if (!held || score(r) > score(held)) byMsg.set(r.messageId, r);
});
const dropped = data.bookingRequests.filter((r) => r.messageId && byMsg.get(r.messageId) !== r);
if (dropped.length) data.bookingRequests = data.bookingRequests.filter((r) => !r.messageId || byMsg.get(r.messageId) === r);
}
data.bookingRequests = mergeEvaluatorCopies(data.bookingRequests);
// FIRST, before anything else in here touches it. An existing document
// predates this key entirely, and two passes below both reach for it --
// the connection loop that carries the old per-person `owned` across,
// and the orphan sweep that unassigns a deleted person's items. When
// this guard sat further down with the other array defaults, both ran
// against `undefined` and threw, which aborts migrate(), which aborts
// loadData(), which leaves the whole app dead on launch with no data at
// all. Shipped exactly that way in v393: every local test had already
// seeded data.inventory by hand, and a brand-new document gets the key
// from the blank-document factory, so only a REAL existing document hit
// it -- which is to say, every real install and none of the tests.
// Last seen cashback rate per provider+merchant: {"quidco|tesco":
// {percent, upTo, text, at, url}}. Cached rather than fetched on view
// because reading one is a real page fetch through a route a retailer
// may rate-limit -- and always shown WITH its date, since a rate that
// moved last week is exactly the number that sends you to the wrong
// provider. See js/cashback.js.
if (!data.cashbackRates || typeof data.cashbackRates !== "object" || Array.isArray(data.cashbackRates)) data.cashbackRates = {};
if (!data.cashbackTracked || typeof data.cashbackTracked !== "object" || Array.isArray(data.cashbackTracked)) data.cashbackTracked = {};
if (!data.ebayResaleEstimates || typeof data.ebayResaleEstimates !== "object" || Array.isArray(data.ebayResaleEstimates)) data.ebayResaleEstimates = {};
if (!Array.isArray(data.inventory)) data.inventory = [];
if (!Array.isArray(data.habits)) data.habits = [];
if (!Array.isArray(data.goals)) data.goals = [];
// v962: these move to the record store one row per item, so each needs an id. An old item without one gets an
// id derived from its content (not a random uid()), so two devices loading the same item give it the same id.
const legacyId = (prefix, item) => `${prefix}-${hashValue({ ...item, id: undefined })}`;
['habits', 'goals', 'businessIdeas', 'enhancementIdeas'].forEach((k) => {
if (!Array.isArray(data[k])) data[k] = [];
data[k] = data[k].filter((x) => x && typeof x === 'object');
data[k].forEach((x) => { if (!(typeof x.id === 'string' && x.id) && typeof x.id !== 'number') x.id = legacyId(k, x); });
});
if (!Array.isArray(data.jobs)) data.jobs = [];
data.jobs = data.jobs.map((j) => ({ ...blankJob(), ...j, id: j.id || uid() }));
if (!Array.isArray(data.connections)) data.connections = [];
// The same record id present twice (a per-record sync pull racing a
// whole-document pull used to push a second copy) -- keep the fuller one.
{
const seen = new Map();
let dup = false;
for (const c of data.connections) {
if (!c || !c.id) continue;
const prev = seen.get(c.id);
if (!prev) { seen.set(c.id, c); continue; }
dup = true;
if (JSON.stringify(c).length > JSON.stringify(prev).length) seen.set(c.id, c);
}
if (dup) data.connections = data.connections.filter((c, i, arr) => !c || !c.id || seen.get(c.id) === c).filter((c, i, arr) => !c || !c.id || arr.findIndex((x) => x && x.id === c.id) === i);
}
if (!Array.isArray(data.calendars)) data.calendars = [];
// Tracked calendars have been through three shapes: {id,name,date} manual
// entries, then bare name strings, and now {name, maxDays, maxEvents} so
// each calendar carries its own limits. Normalise all of them forward,
// seeding the limits from whatever global prefs this document last had.
const priorDays = Number(data.prefs?.calendarDaysAhead) || 0;
const priorCount = Number(data.prefs?.calendarEventCount) || 1;
const seenCalendars = new Set();
data.calendars = data.calendars.map((c) => {
const name = (typeof c === 'string' ? c : c?.name) || '';
if (!name.trim()) return null;
return {
name: name.trim(),
maxDays: typeof c === 'object' && c ? (Number(c.maxDays) || 0) : priorDays,
maxEvents: typeof c === 'object' && c ? (Number(c.maxEvents) || 0) : priorCount,
};
}).filter((c) => {
if (!c) return false;
const key = c.name.toLowerCase();
if (seenCalendars.has(key)) return false;
seenCalendars.add(key);
return true;
});
if (!data.calendarStatus || typeof data.calendarStatus !== 'object' || Array.isArray(data.calendarStatus)) data.calendarStatus = {};
if (!Array.isArray(data.vouchers)) data.vouchers = [];
// Backfills every field blankVoucher() now defines (reference/
// sourceLoyaltyReadingIds/provider/logoUrl) onto a voucher saved before
// any of them existed -- now goes through the real factory instead of
// a hand-listed default object, so a FUTURE field added to
// blankVoucher() is backfilled here for free too.
data.vouchers = data.vouchers.map((v) => ({
...blankVoucher(),
...v,
id: v.id || uid(),
sourceLoyaltyReadingIds: Array.isArray(v.sourceLoyaltyReadingIds) ? v.sourceLoyaltyReadingIds : [],
}));
// One-time: a voucher that predates the provider field entirely (e.g.
// one simply named "Airbnb") never gets a chance to auto-match a logo,
// since the live matcher only ever fires off the provider FIELD, never
// the name -- confirmed live as a real gap ("Airbnb logo didn't feed
// through") for exactly this kind of pre-existing voucher. One-time
// only: tries each voucher's own NAME against the same brand list,
// and only fills in provider/logoUrl where both are still blank, so a
// deliberately-cleared field or a provider the user already set by
// hand is never touched.
if (!data.voucherProviderBackfilled) {
data.voucherProviderBackfilled = true;
data.vouchers.forEach((v) => {
if (v.provider || v.logoUrl) return;
const entry = matchBrandEntry(v.name);
if (!entry) return;
v.provider = entry.names[0];
v.logoUrl = entry.logoUrl;
});
}
if (!Array.isArray(data.businessIdeas)) data.businessIdeas = [];
if (!Array.isArray(data.subscriptions)) data.subscriptions = [];
// Cost used to be free text. It is now a number (pounds per billing period),
// so totals can be added up. Text that is just an amount ("£8.99", "8.99 pm")
// is converted; anything else is kept in Notes so nothing is lost, and the
// amount is left blank to be filled in.
data.subscriptions.forEach((s) => {
if (s.amount !== undefined) return;
const text = String(s.cost || '').trim();
s.amount = null;
if (text) {
const m = /^[£$€]?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(?:\/\s*|per\s+|a\s+)?(pm|p\/m|pa|m|mo|month|monthly|y|yr|year|yearly|annually|w|wk|week|weekly)?$/i.exec(text);
if (m) {
let amount = Number(`${m[1].replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`);
// A unit in the text ("£120 pa") wins over the frequency chosen next to
// it: convert to the amount for ONE billing period of that frequency.
const unit = (m[3] || '').toLowerCase();
const perYearText = /^(pm|p\/m|m|mo|month|monthly)$/.test(unit) ? 12 : /^(pa|y|yr|year|yearly|annually)$/.test(unit) ? 1 : /^(w|wk|week|weekly)$/.test(unit) ? 52 : 0;
const perYearFreq = { Monthly: 12, Yearly: 1, Weekly: 52 }[s.frequency];
if (perYearText && perYearFreq && perYearText !== perYearFreq) amount = Math.round((amount * perYearText / perYearFreq) * 100) / 100;
s.amount = amount;
} else s.notes = [s.notes, `Cost: ${text}`].filter(Boolean).join(' · ');
}
s.cost = '';
});
// A subscription can hang off one of the tracked accounts, and that
// link says one of two quite different things: it's PAID from that
// account, or it comes free with it (Apple TV+ included with a Barclays
// account). includedWithAccount is what separates them -- without it a
// perk worth £8.99 and a bill for £8.99 would look identical, and the
// whole point of recording it is knowing which you'd lose by closing
// the account.
data.subscriptions.forEach((s) => {
if (s.accountId === undefined) s.accountId = '';
if (s.includedWithAccount === undefined) s.includedWithAccount = false;
});
if (!Array.isArray(data.enhancementIdeas)) data.enhancementIdeas = [];
if (!Array.isArray(data.financeAccounts)) data.financeAccounts = [];
if (!Array.isArray(data.switchOffers)) data.switchOffers = [];
if (!Array.isArray(data.switchOffersHistory)) data.switchOffersHistory = [];
if (!Array.isArray(data.accountValueReviews)) data.accountValueReviews = [];
if (!data.cassParticipants || typeof data.cassParticipants !== "object" || !Array.isArray(data.cassParticipants.list)) data.cassParticipants = { list: [], fetchedAt: '' };
data.financeAccounts = data.financeAccounts.map((a) => ({ ...blankFinanceAccount(), ...a, id: a.id || uid() }));
// cassLinkedAccountId -> cassFromAccountId rename (2026-09-05) -- carry
// forward anyone's already-entered link rather than silently dropping
// it. Only when cassFromAccountId isn't already set, so this can't
// clobber a value someone re-entered under the new field name.
data.financeAccounts.forEach((a) => {
if (a.cassLinkedAccountId && !a.cassFromAccountId) a.cassFromAccountId = a.cassLinkedAccountId;
delete a.cassLinkedAccountId;
if (!Array.isArray(a.balanceTransfers)) a.balanceTransfers = [];
// dealEndDate added 2026-09-22 -- when this transfer's 0% period runs
// out, which is a different date from `date` (when it happened) and the
// one that actually matters: a transfer sitting past its promotional
// end is accruing interest. Blank on everything already recorded, which
// is honest -- it was never asked for before.
a.balanceTransfers = a.balanceTransfers.map((bt) => ({ id: bt.id || uid(), fromAccountId: bt.fromAccountId || '', amount: bt.amount || '', date: bt.date || '', dealEndDate: bt.dealEndDate || '' }));
// directDebits -> outgoings (2026-09-05) -- carries the array forward
// under its new name (old field deleted, not left as dead data), and
// each entry gains method (defaults 'Direct Debit', preserving what
// every existing entry already meant) + toAccountId (blank -- nothing
// already on file could have captured that yet). A bare string (the
// even-older shape, pre-dating amount/status too) becomes that entry's
// beneficiary with everything else blank, so nothing already typed in
// is lost across either migration step.
// blankFinanceAccount()'s own `outgoings: []` default is already spread
// onto `a` by the `{...blankFinanceAccount(), ...a}` pass above -- an
// `Array.isArray(a.outgoings)` check alone would see that empty default
// and never fall through to the real data still sitting in
// a.directDebits. Migrate from it whenever it exists, unless a.outgoings
// already has REAL content (idempotent on a second migrate() call).
if (Array.isArray(a.directDebits) && a.directDebits.length && !(Array.isArray(a.outgoings) && a.outgoings.length)) {
a.outgoings = a.directDebits;
}
delete a.directDebits;
if (!Array.isArray(a.outgoings)) a.outgoings = [];
a.outgoings = a.outgoings.map((dd) => (typeof dd === 'string'
? { id: uid(), beneficiary: dd, amount: '', status: '', method: 'Direct Debit', toAccountId: '' }
// status: '' | 'deal-linked' | 'transferrable' -- whether this outgoing
// is required to keep the deal's own funding criteria met, or free to
// move elsewhere. Blank means not yet classified, not "neither".
: { id: dd.id || uid(), beneficiary: dd.beneficiary || '', amount: dd.amount || '', status: dd.status || '', method: dd.method || 'Direct Debit', toAccountId: dd.toAccountId || '' }));
a.fundingAmount = parseLegacyMonthlyAmount(a.fundingAmount);
a.outgoings.forEach((o) => { o.amount = parseLegacyMonthlyAmount(o.amount); });
});
// A CASS-from-account, funding-source, or balance-transfer source
// pointing at an account since deleted is a dangling reference -- same
// orphan-drop reasoning as an Airbnb reservation whose listing was
// removed, just clearing a field (or dropping one balanceTransfers
// entry) instead of the whole record. An outgoing's toAccountId is
// different: it's optional enrichment on an entry that's still
// meaningful without it (the beneficiary text stands alone), so that
// one just clears back to '' -- an ordinary external-looking outgoing
// again -- rather than dropping the whole entry.
{
const financeAccountIds = new Set(data.financeAccounts.map((a) => a.id));
data.financeAccounts.forEach((a) => {
if (a.cassFromAccountId && !financeAccountIds.has(a.cassFromAccountId)) a.cassFromAccountId = '';
if (a.fundingFromAccountId && !financeAccountIds.has(a.fundingFromAccountId)) a.fundingFromAccountId = '';
a.balanceTransfers = a.balanceTransfers.filter((bt) => financeAccountIds.has(bt.fromAccountId));
a.outgoings.forEach((o) => { if (o.toAccountId && !financeAccountIds.has(o.toAccountId)) o.toAccountId = ''; });
if (a.repaymentFromAccountId && !financeAccountIds.has(a.repaymentFromAccountId)) a.repaymentFromAccountId = '';
});
// Same rule for a subscription's account link: optional enrichment on
// a record that stands alone without it, so it clears rather than
// taking the subscription with it. includedWithAccount goes too --
// "free with an account that no longer exists" isn't a fact worth
// keeping, and left behind it would read as a perk you still have.
data.subscriptions.forEach((s) => {
if (s.accountId && !financeAccountIds.has(s.accountId)) { s.accountId = ''; s.includedWithAccount = false; }
});
}
// Deal Expiries (name/type/date/notes only -- no account identity, no
// linkage) is fully replaced by financeAccounts' own deal/dealEndDate
// fields -- removed outright rather than left as dead orphaned data.
delete data.dealExpiries;
// Answers to Claude's questions live in the synced document so they reach
// whichever device you next sit down at, not just the one you typed on.
if (!data.claudeAnswers || typeof data.claudeAnswers !== 'object' || Array.isArray(data.claudeAnswers)) {
data.claudeAnswers = {};
}
if (!Array.isArray(data.taskContexts) || data.taskContexts.length === 0) {
data.taskContexts = [...DEFAULT_TASK_CONTEXTS];
}
// Shopping reuses the task context mechanism rather than a separate system
// — a context list already supports exactly what shopping needs (buy paint
// tagged both DIY and Supermarket). Added once, case-insensitively, to an
// existing document rather than only seeding a brand-new one, so this
// actually reaches a document that already has contexts.
SHOPPING_CONTEXTS.forEach((name) => {
if (!data.taskContexts.some((c) => c.toLowerCase() === name.toLowerCase())) data.taskContexts.push(name);
});
if (!Array.isArray(data.tasks)) data.tasks = [];
const validBuckets = new Set(TASK_BUCKETS.map((b) => b.bucket));
data.tasks = data.tasks.map((t) => ({ ...blankTask(), ...t, id: t.id || uid() }));
data.tasks.forEach((t) => {
if (!validBuckets.has(t.bucket)) t.bucket = 'inbox';
if (!Array.isArray(t.contexts)) t.contexts = [];
if (!Array.isArray(t.photoIds)) t.photoIds = [];
// Drop anything without an id: an attachment row that can't be fetched
// or deleted is just a dead entry on every device.
t.attachments = Array.isArray(t.attachments)
? t.attachments.filter((a) => a && typeof a.id === 'string' && a.id)
: [];
if (t.wantState !== 'suspended') t.wantState = 'active';
if (t.wantSpec && typeof t.wantSpec === 'object') {
t.wantSpec = {
brand: t.wantSpec.brand || '', style: t.wantSpec.style || '',
pieces: Array.isArray(t.wantSpec.pieces) ? t.wantSpec.pieces : [],
colours: Array.isArray(t.wantSpec.colours) ? t.wantSpec.colours : [],
// Confirmed live as a real data-loss bug: this reconstruction used to
// stop at colours, silently dropping `urls` (the "Pages to watch"
// list itself) on every single migrate() call, including the one
// that runs on every normal load -- so opening the app after adding
// watched pages wiped them from memory, and the very next save
// overwrote the good stored copy with the now-empty list.
urls: Array.isArray(t.wantSpec.urls) ? t.wantSpec.urls : [],
};
} else t.wantSpec = null;
});
// A want pointing at a connection since deleted keeps the item but drops
// the link -- the thing you wanted is still a thing you might buy, and
// the alternative (deleting the shopping item along with the person) is
// far more surprising than a want that has gone back to being your own.
{
const connIds = new Set(data.connections.map((c) => c.id));
data.tasks.forEach((t) => { if (t.forConnectionId && !connIds.has(t.forConnectionId)) t.forConnectionId = ''; });
// Deleting the person doesn't destroy the garment. It goes back to
// being yours, unassigned -- which is exactly the state the whole
// holderId design exists for, so this is the ordinary path, not a
// recovery from an error.
data.inventory.forEach((o) => { if (o.holderId && !connIds.has(o.holderId)) o.holderId = ''; });
}
// A subtask whose parent has been deleted would otherwise vanish from every
// list — it renders under its parent, and there's no parent to render.
// Promote it rather than silently orphaning it.
const taskIds = new Set(data.tasks.map((t) => t.id));
data.tasks.forEach((t) => { if (t.parentId && !taskIds.has(t.parentId)) t.parentId = null; });
if (!Array.isArray(data.captureInbox)) data.captureInbox = [];
data.captureInbox = data.captureInbox.map((b) => ({ ...blankCaptureBatch(), ...b, id: b.id || uid() }));
data.captureInbox.forEach((b) => {
b.items = Array.isArray(b.items)
? b.items.filter((it) => it && typeof it.id === 'string' && it.id && (it.kind === 'photo' || it.kind === 'attachment'))
: [];
});
// A batch with nothing left (everything already routed/discarded, e.g. a
// save landed mid-triage) is clutter, not a real inbox entry.
data.captureInbox = data.captureInbox.filter((b) => b.items.length > 0);
if (!Array.isArray(data.readingList)) data.readingList = [];
data.readingList = data.readingList.map((r) => ({ ...blankReadingItem(), ...r, id: r.id || uid() }));
if (!Array.isArray(data.mediaItems)) data.mediaItems = [];
data.mediaItems = data.mediaItems.map((m) => ({ ...blankMediaItem(), ...m, id: m.id || uid(), photoIds: Array.isArray(m.photoIds) ? m.photoIds : [], externalIds: m.externalIds || {} }));
if (!Array.isArray(data.mediaRecSources)) data.mediaRecSources = [];
data.mediaRecSources = data.mediaRecSources.map((s) => ({ ...blankMediaRecSource(), ...s, id: s.id || uid() }));
if (!Array.isArray(data.mediaRecCandidates)) data.mediaRecCandidates = [];
data.mediaRecCandidates = data.mediaRecCandidates.map((c) => ({ ...blankMediaRecCandidate(), ...c, id: c.id || uid(), genres: Array.isArray(c.genres) ? c.genres : [], externalIds: c.externalIds || {}, providers: Array.isArray(c.providers) ? c.providers : [], onSubscription: Array.isArray(c.onSubscription) ? c.onSubscription : [] }));
if (!Array.isArray(data.books)) data.books = [];
// Kindle books (kindle.js): requests and what's on a family member's Kindle.
if (!Array.isArray(data.kindleBooks)) data.kindleBooks = [];
data.kindleBooks = data.kindleBooks.map((k) => ({ ...k, id: k.id || uid(), deliveries: Array.isArray(k.deliveries) ? k.deliveries : [] }));
data.books = data.books.map((b) => ({ ...blankBookItem(), ...b, id: b.id || uid(), genres: Array.isArray(b.genres) ? b.genres : [], externalIds: b.externalIds || {} }));
if (!Array.isArray(data.captureDrafts)) data.captureDrafts = [];
data.captureDrafts = data.captureDrafts.map((d) => ({ ...blankCaptureDraft(), ...d, id: d.id || uid(), steps: Array.isArray(d.steps) ? d.steps : [] }));
if (!Array.isArray(data.pendingImports)) data.pendingImports = [];
data.pendingImports = data.pendingImports.map((p) => ({ ...blankPendingImport(), ...p, id: p.id || uid(), candidates: Array.isArray(p.candidates) ? p.candidates : [] }));
// A pending import with nothing left (every candidate already
// added/updated/discarded) is clutter, not a real review entry -- same
// reasoning as the captureInbox filter just above.
data.pendingImports = data.pendingImports.filter((p) => p.candidates.length > 0);
// Proposed-by-Claude task trees -- see blankAgentInboxEntry's own
// comment. id/createdAt fallbacks here are only a defensive guard
// against a hand-edited document; the real path (drainAgentStaging())
// always supplies server-assigned ones already.
if (!Array.isArray(data.agentInbox)) data.agentInbox = [];
data.agentInbox = data.agentInbox.map((e) => ({ ...blankAgentInboxEntry(), ...e, id: e.id || uid(), nodes: Array.isArray(e.nodes) ? e.nodes : [] }));
if (!Array.isArray(data.telegramThreads)) data.telegramThreads = [];
data.telegramThreads = data.telegramThreads.map((t) => ({ ...blankTelegramThread(), ...t, id: t.id || uid(), context: { kind: 'general', tripId: '', legId: '', taskId: '', ...(t.context || {}) } }));
// {chatId, fromName, text, date} entries the bot has seen but nobody's
// linked to a connection yet -- see telegramfamily.js's pollTelegramInbox.
if (!Array.isArray(data.telegramUnclaimed)) data.telegramUnclaimed = [];
// One row per local calendar day, fully rebuilt from server-held raw
// payloads on every parse (see healthparse.js) rather than edited by hand
// -- no per-item blank-factory needed, just an array-shape guard.
if (!Array.isArray(data.healthDaily)) data.healthDaily = [];
if (!data.settingsVault || typeof data.settingsVault !== 'object' || Array.isArray(data.settingsVault)) data.settingsVault = { entries: {} };
if (!data.settingsVault.entries || typeof data.settingsVault.entries !== 'object' || Array.isArray(data.settingsVault.entries)) data.settingsVault.entries = {};
// One row per local calendar day of Renpho scale readings, accumulated
// (not rebuilt) across however many CSV exports get shared over time --
// see renpho.js's mergeRenphoDaily() for why a re-share is safe to repeat.
if (!Array.isArray(data.renphoDaily)) data.renphoDaily = [];
// One row per local calendar day of AI-vision-extracted Samsung Health
// readings (HRV, AGEs index, Antioxidant index) -- see wellness.js.
if (!Array.isArray(data.wellnessDaily)) data.wellnessDaily = [];
if (!Array.isArray(data.trips)) data.trips = [];
data.trips = data.trips.map((t) => ({ ...blankTrip(), ...t, id: t.id || uid() }));
data.trips.forEach((t) => {
// destination -> destinations migration. Idempotent -- the old field is
// deleted below, so this is a no-op on every load after the first.
if (!Array.isArray(t.destinations)) t.destinations = [];
if (typeof t.destination === 'string') {
const legacy = t.destination.trim();
if (legacy && !t.destinations.length) t.destinations = [legacy];
delete t.destination;
}
t.people = Array.isArray(t.people) ? t.people : [];
if (t.homeStay && typeof t.homeStay === 'object') t.homeStay.listingIds = Array.isArray(t.homeStay.listingIds) ? t.homeStay.listingIds.filter((x) => typeof x === 'string') : [];
else t.homeStay = null;
t.legs = Array.isArray(t.legs)
? t.legs.map((l) => ({
...blankTripLeg(), ...l, id: l.id || uid(), fields: l.fields || {}, gapStatus: l.gapStatus || {},
notes: l.notes || '',
bookingStatus: LEG_STATUSES.includes(l.bookingStatus) ? l.bookingStatus : 'unbooked',
passengers: Array.isArray(l.passengers)
? l.passengers.filter((p) => p && String(p.name || '').trim()).map((p) => ({ id: p.id || uid(), name: p.name, seat: p.seat || '', baggage: p.baggage || '' }))
: [],
}))
: [];
if (!t.packing || typeof t.packing !== 'object') t.packing = blankTripPacking();
t.packing.items = Array.isArray(t.packing.items)
? t.packing.items.map((i) => ({ ...blankPackingListItem(), ...i, id: i.id || uid() })) : [];
t.packing.moduleState = (t.packing.moduleState && typeof t.packing.moduleState === 'object') ? t.packing.moduleState : {};
t.packing.removedSourceItemIds = Array.isArray(t.packing.removedSourceItemIds) ? t.packing.removedSourceItemIds : [];
t.leaveStatus = ['draft', 'firm', 'approved'].includes(t.leaveStatus) ? t.leaveStatus : '';
t.leaveDaysOverride = (t.leaveDaysOverride === null || typeof t.leaveDaysOverride === 'number') ? t.leaveDaysOverride : null;
});
// One row per UK holiday year ever touched -- see js/features/leave.js.
if (!Array.isArray(data.leaveYears)) data.leaveYears = [];
data.leaveYears = data.leaveYears.map((y) => ({ ...blankLeaveYear(), ...y, id: y.id || uid() }));
// One record per leave year. Duplicates (two devices each creating the year
// with a random id) made a typed entitlement flip back to the default 30;
// keep the one set most recently by hand, else one that isn't the default.
{
const byStart = new Map();
data.leaveYears.forEach((y) => {
const cur = byStart.get(y.startDate);
if (!cur) { byStart.set(y.startDate, y); return; }
const score = (r) => [r.entitlementSetAt || '', r.entitlementDays !== 30 ? 1 : 0];
const [a1, a2] = score(cur); const [b1, b2] = score(y);
if (b1 > a1 || (b1 === a1 && b2 > a2)) byStart.set(y.startDate, y);
});
if (byStart.size !== data.leaveYears.length) data.leaveYears = data.leaveYears.filter((y) => byStart.get(y.startDate) === y);
}
// Cat-sitting visits -- see js/features/catsitting.js. A visit whose
// trip was deleted has nothing left to attach to (same "nothing left to
// route it to" reasoning as the trip/plannerEntries filters elsewhere);
// a blank tripId is never pruned, since a visit is allowed to exist
// outside a trip context by design.
if (!Array.isArray(data.catSittingVisits)) data.catSittingVisits = [];
// Old shape: one row per day (`date`), sitter only ever a real
// Connection. Reshaped 1:1 into the new date-range shape (startDate =
// endDate = date) rather than merged across consecutive days -- merging
// would need guessing how two overlapping same-day visits by different
// people should combine into one range, which is genuinely ambiguous;
// several adjacent 1-day chips is still a correct result, just not the
// tidiest one, and every new row from here on (hand-added or email-
// imported) is a real range from the start.
data.catSittingVisits = data.catSittingVisits.map((v) => {
if (v.date && !v.startDate) {
const conn = v.connectionId ? data.connections.find((c) => c.id === v.connectionId) : null;
return { ...blankCatSittingVisit(), ...v, id: v.id || uid(), startDate: v.date, endDate: v.date, sitterName: v.sitterName || (conn ? conn.name : '') };
}
return { ...blankCatSittingVisit(), ...v, id: v.id || uid() };
});
{
const tripIds = new Set(data.trips.map((t) => t.id));
data.catSittingVisits = data.catSittingVisits.filter((v) => !v.tripId || tripIds.has(v.tripId));
}
// Claude usage & spend -- see blankClaudeApiSpend/blankClaudeSubscriptionUsage's own comments.
data.claudeApiSpend = { ...blankClaudeApiSpend(), ...(data.claudeApiSpend || {}) };
if (!data.claudeApiSpend.months || typeof data.claudeApiSpend.months !== 'object') data.claudeApiSpend.months = {};
if (data.modelCheck && typeof data.modelCheck === 'object') {
if (!Array.isArray(data.modelCheck.findings)) data.modelCheck.findings = [];
if (!Array.isArray(data.modelCheck.available)) data.modelCheck.available = [];
if (!Array.isArray(data.modelCheck.dismissed)) data.modelCheck.dismissed = [];
} else data.modelCheck = null;
if (!Array.isArray(data.annualPerks)) data.annualPerks = [];
data.claudeSubscriptionUsage = { ...blankClaudeSubscriptionUsage(), ...(data.claudeSubscriptionUsage || {}) };
// Packing module library: array guard, then a ONE-TIME seed -- same
// shape as data.ticker.tickerLettingSeeded. A deliberate deletion of a
// built-in module must stick, not get silently restored on reload.
if (!Array.isArray(data.packingModules)) data.packingModules = [];
if (!data.packingModulesSeeded) {
data.packingModulesSeeded = true;
DEFAULT_PACKING_MODULES.forEach((m) => {
if (!data.packingModules.some((x) => x.builtIn && x.id === m.id)) data.packingModules.push(m);
});
}
data.packingModules = data.packingModules.map((m) => ({
...blankPackingModule(), ...m, id: m.id || uid(),
items: (m.items || []).map((i) => ({ ...blankPackingItem(), ...i, id: i.id || uid() })),
}));
// A trip whose project task was deleted has nothing left routing it into
// the normal Tasks workflow -- same "promote or drop" instinct as the
// orphaned-subtask guard just above, but a trip has no meaningful "promote"
// so it's simply dropped rather than left dangling with a dead taskId.
const tripTaskIds = new Set(data.tasks.map((t) => t.id));
data.trips = data.trips.filter((t) => !t.taskId || tripTaskIds.has(t.taskId));
if (!Array.isArray(data.plannerActivities)) data.plannerActivities = [];
data.plannerActivities = data.plannerActivities.map((a) => ({ ...blankPlannerActivity(), ...a, id: a.id || uid() }));
if (!Array.isArray(data.plannerEntries)) data.plannerEntries = [];
data.plannerEntries = data.plannerEntries.map((e) => ({ ...blankPlannerEntry(), ...e, id: e.id || uid() }));
// A trip-scoped entry whose trip no longer exists (deleted, or dropped by
// the orphaned-trip filter just above) has nowhere left to render -- same
// "nothing left to route it" reasoning as the trip filter itself.
const plannerTripIds = new Set(data.trips.map((t) => t.id));
// No longer dropped at load (Dec 2026): when trips had not loaded yet on a
// device, this deleted real entries and tried to send the deletions. An
// entry whose trip is gone simply never renders.
void plannerTripIds;
// Same reasoning, for a task-kind entry whose task was since deleted --
// nothing left to render, nothing left to complete.
const plannerTaskIds = new Set(data.tasks.map((t) => t.id));
void plannerTaskIds; // kept, not dropped: see above (taskEntryCardHtml skips a missing task)
// Marriott availability import -- shape-guarded then defaulted, same
// "not an object/array -> replace, otherwise merge over the blank
// shape" pattern as data.ticker above, so a field added to
// blankMarriottAvailability() later doesn't need its own migration.
if (!data.marriottAvailability || typeof data.marriottAvailability !== 'object' || Array.isArray(data.marriottAvailability)) {
data.marriottAvailability = blankMarriottAvailability();
} else {
data.marriottAvailability = { ...blankMarriottAvailability(), ...data.marriottAvailability };
if (!data.marriottAvailability.dates || typeof data.marriottAvailability.dates !== 'object') data.marriottAvailability.dates = {};
if (!data.marriottAvailability.coverage || typeof data.marriottAvailability.coverage !== 'object') data.marriottAvailability.coverage = {};
if (!data.marriottAvailability.apiCaptures || typeof data.marriottAvailability.apiCaptures !== 'object') data.marriottAvailability.apiCaptures = {};
}
pruneMarriottAvailability(data.marriottAvailability);
// Loyalty balances -- array guards, then the same one-time built-in
// seed idiom as DEFAULT_PACKING_MODULES/tickerLettingSeeded. A program
// the user deactivates or a built-in they delete must stay gone; only
// a genuinely missing built-in (matched by id, not by position) gets
// re-added, so a hand-edited sender address or a renamed program is
// never silently overwritten.
if (!Array.isArray(data.loyaltyPrograms)) data.loyaltyPrograms = [];
data.loyaltyPrograms = data.loyaltyPrograms.map((p) => ({ ...blankLoyaltyProgram(), ...p, id: p.id || uid(), senderAddresses: Array.isArray(p.senderAddresses) ? p.senderAddresses : [], seenMessageIds: Array.isArray(p.seenMessageIds) ? p.seenMessageIds : [] }));
if (!data.loyaltyProgramsSeeded) {
data.loyaltyProgramsSeeded = true;
DEFAULT_LOYALTY_PROGRAMS.forEach((p) => {
if (!data.loyaltyPrograms.some((x) => x.id === p.id)) data.loyaltyPrograms.push(blankLoyaltyProgram(p));
});
}
if (!data.loyaltyProgramsSeededV2) {
data.loyaltyProgramsSeededV2 = true;
DEFAULT_LOYALTY_PROGRAMS_V2.forEach((p) => {
if (!data.loyaltyPrograms.some((x) => x.id === p.id)) data.loyaltyPrograms.push(blankLoyaltyProgram(p));
});
}
if (!data.loyaltyProgramsSeededV3) {
data.loyaltyProgramsSeededV3 = true;
DEFAULT_LOYALTY_PROGRAMS_V3.forEach((p) => {
if (!data.loyaltyPrograms.some((x) => x.id === p.id)) data.loyaltyPrograms.push(blankLoyaltyProgram(p));
});
}
if (!data.loyaltyProgramsSeededV4) {
data.loyaltyProgramsSeededV4 = true;
DEFAULT_LOYALTY_PROGRAMS_V4.forEach((p) => {
if (!data.loyaltyPrograms.some((x) => x.id === p.id)) data.loyaltyPrograms.push(blankLoyaltyProgram(p));
});
}
if (!data.loyaltyProgramsSeededV5) {
data.loyaltyProgramsSeededV5 = true;
DEFAULT_LOYALTY_PROGRAMS_V5.forEach((p) => {
if (data.loyaltyPrograms.some((x) => x.id === p.id)) return;
const { insertBeforeId, ...fields } = p;
const beforeIdx = insertBeforeId ? data.loyaltyPrograms.findIndex((x) => x.id === insertBeforeId) : -1;
if (beforeIdx >= 0) data.loyaltyPrograms.splice(beforeIdx, 0, blankLoyaltyProgram(fields));
else data.loyaltyPrograms.push(blankLoyaltyProgram(fields));
});
}
if (!data.loyaltyProgramsSeededV6) {
data.loyaltyProgramsSeededV6 = true;
DEFAULT_LOYALTY_PROGRAMS_V6.forEach((p) => {
if (!data.loyaltyPrograms.some((x) => x.id === p.id)) data.loyaltyPrograms.push(blankLoyaltyProgram(p));
});
}
// Provider consolidation: one canonical provider name per brand ("BA",
// "British Airways", "British Airways eVoucher" -> "British Airways"), the
// remainder kept as the "what of". Vouchers and subscriptions run once;
// a loyalty program missing its provider is filled on every load, so a
// newly seeded or added program gets one too. Never overwrites a value
// that is already set.
const LOYALTY_PROVIDER_SEEDS = {
'loyalty-ba': ['British Airways', 'Avios'], 'loyalty-ba-evoucher': ['British Airways', 'eVoucher'],
'loyalty-marriott': ['Marriott Bonvoy', 'Points'], 'loyalty-marriott-vc': ['Marriott Vacation Club', 'Points'],
'loyalty-virgin': ['Virgin Atlantic', 'Flying Club points'], 'loyalty-tesco': ['Tesco', 'Clubcard'],
'loyalty-boots': ['Boots', 'Advantage Card'], 'loyalty-hertz': ['Hertz', 'Gold Plus Rewards'],
'loyalty-sixt': ['Sixt', 'SIXT ONE'], 'loyalty-miles-and-more': ['Miles & More', 'Miles'],
};
data.loyaltyPrograms.forEach((p) => {
if (p.provider) return;
const seed = LOYALTY_PROVIDER_SEEDS[p.id];
const hit = splitProvider(p.name);
if (seed) { p.provider = seed[0]; if (!p.what) p.what = seed[1]; } else if (hit) { p.provider = hit.provider; if (!p.what) p.what = hit.what; } else p.provider = String(p.name || '').trim();
if (!p.logoUrl) p.logoUrl = (hit && hit.logoUrl) || matchBrandLogo(p.provider) || '';
});
if (!data.providersConsolidated) {
data.providersConsolidated = true;
data.vouchers.forEach((v) => {
const hit = splitProvider(v.provider || v.name);
if (!hit) return;
v.provider = hit.provider;
if (!v.what && hit.what) v.what = hit.what;
if (!v.logoUrl) v.logoUrl = hit.logoUrl;
});
data.subscriptions.forEach((s) => {
if (s.provider) return;
const hit = splitProvider(s.name);
s.provider = hit ? hit.provider : String(s.name || '').trim();
if (hit && !s.logoUrl) s.logoUrl = hit.logoUrl;
});
}
// One registry of providers (js/migrations.js linkProviders): every voucher,
// loyalty program, subscription and bank account points at its entry by
// providerId. The text field stays the displayed name; relinked on every load
// so an edit to the text (or a device on older code) can never leave a stale id.
if (!Array.isArray(data.providers)) data.providers = [];
{ const report = linkProviders(data); if (report.created) console.info('Providers registry:', report); }
// Backfills contentFilter onto a program that already existed before
// that field did -- the ordinary `{...blankLoyaltyProgram(), ...p}`
// merge above only fills in a key p doesn't have AT ALL with the
// blank default (''), it can't retroactively apply a SPECIFIC value
// from DEFAULT_LOYALTY_PROGRAMS/_V2/_V3 to an already-seeded program.
// One-time (never overwrites a value the user's own edit set).
// A built-in program seeded BEFORE its regex extractor existed keeps a blank
// extractorKey forever (each seed list runs once), so it silently went on
// paying for an AI call per email -- Nectar 27x, IKEA 51x. Every load, fill
// the blanks (only) from the built-in definition, matched by id or by name.
// Idempotent, and never touches a value the user changed.
[...DEFAULT_LOYALTY_PROGRAMS, ...DEFAULT_LOYALTY_PROGRAMS_V2, ...DEFAULT_LOYALTY_PROGRAMS_V3, ...DEFAULT_LOYALTY_PROGRAMS_V4, ...DEFAULT_LOYALTY_PROGRAMS_V5, ...DEFAULT_LOYALTY_PROGRAMS_V6].forEach((seed) => {
if (!seed.extractorKey) return;
const nm = String(seed.name || '').trim().toLowerCase();
const existing = data.loyaltyPrograms.find((p) => p.id === seed.id) || data.loyaltyPrograms.find((p) => String(p.name || '').trim().toLowerCase() === nm);
if (!existing) return;
if (!existing.extractorKey) existing.extractorKey = seed.extractorKey;
if (!existing.senderAddresses.length && seed.senderAddresses) existing.senderAddresses = [...seed.senderAddresses];
if (!existing.contentFilter && seed.contentFilter) existing.contentFilter = seed.contentFilter;
});
if (!data.loyaltyContentFiltersSeeded) {
data.loyaltyContentFiltersSeeded = true;
[...DEFAULT_LOYALTY_PROGRAMS, ...DEFAULT_LOYALTY_PROGRAMS_V2, ...DEFAULT_LOYALTY_PROGRAMS_V3, ...DEFAULT_LOYALTY_PROGRAMS_V4, ...DEFAULT_LOYALTY_PROGRAMS_V5, ...DEFAULT_LOYALTY_PROGRAMS_V6].forEach((seed) => {
if (!seed.contentFilter) return;
const existing = data.loyaltyPrograms.find((p) => p.id === seed.id);
if (existing && !existing.contentFilter) existing.contentFilter = seed.contentFilter;
});
}
// Quidco's contentFilter widened from "confirmed" only to "(confirmed
// OR tracked)" after already being seeded once -- the backfill above
// only fills a BLANK contentFilter, so an already-seeded Quidco needs
// its own one-time overwrite here. Still never touches a value the
// user edited themselves away from either default string.
if (!data.loyaltyQuidcoTrackedFilterSeeded) {
data.loyaltyQuidcoTrackedFilterSeeded = true;
const quidco = data.loyaltyPrograms.find((p) => p.id === 'loyalty-quidco');
if (quidco && quidco.contentFilter === '"Your cashback has been confirmed"') {
quidco.contentFilter = '("Your cashback has been confirmed" OR "Your cashback has been tracked")';
}
}
// Same one-time backfill idiom, for the 9 built-ins' real Play Store
// icons (js/brandLogos.js) -- never overwrites a logoUrl the user
// pasted in by hand, and never touches a user-added program (those
// get matched live when added/edited, see vouchers.js's/
// loyaltybalances.js's own matchBrandLogo() calls). Deliberately NOT
// gated behind a one-time flag (confirmed live as a real gap: Quidco,
// added after the original one-time pass already shipped and ran,
// would otherwise never get a logo at all, since there's no UI to
// manually set one for a built-in program) -- every call here is
// already a no-op for a program that already has any logoUrl, so
// running it on every load costs nothing and self-heals the next
// built-in program added the same way.
data.loyaltyPrograms.forEach((p) => {
if (p.logoUrl) return;
const match = matchBrandLogo(p.name);
if (match) p.logoUrl = match;
});
if (!Array.isArray(data.loyaltyBalances)) data.loyaltyBalances = [];
data.loyaltyBalances = data.loyaltyBalances.map((b) => ({ ...blankLoyaltyBalance(), ...b, id: b.id || uid() }));
// Vouchers get a number + unit instead of free text, and a reading no longer
// keeps its own copy of the voucher id (js/migrations.js). Runs while any
// reading still carries voucherId, so a device on older code pushing it back
// is cleaned again.
if (data.loyaltyBalances.some((b) => 'voucherId' in b) || !(data.schemaVersion >= 2)) {
if (!Array.isArray(data.vouchers)) data.vouchers = [];
const report = migrateVouchers(data);
if (!(data.schemaVersion >= 2)) data.schemaVersion = 2;
console.info('Vouchers migration:', report);
}
// A balance row whose program was deleted entirely (not just
// deactivated) has nowhere left to render -- same "nothing left to
// route it to" reasoning as the trip/planner-entry orphan guards above.
const loyaltyProgramIds = new Set(data.loyaltyPrograms.map((p) => p.id));
data.loyaltyBalances = data.loyaltyBalances.filter((b) => loyaltyProgramIds.has(b.programId));
// One entry per (programId, label) pair the user has told us is a
// running balance or a voucher-shaped event -- see loyaltybalances.js's
// labelKindFor(). A pair with no entry here has never been classified
// and surfaces in the Vouchers panel's review queue until it is.
if (!Array.isArray(data.loyaltyLabelKinds)) data.loyaltyLabelKinds = [];
data.loyaltyLabelKinds = data.loyaltyLabelKinds.filter((k) => k && k.programId && k.label && (k.kind === 'balance' || k.kind === 'voucher'));
// Quidco's one label is pre-classified 'voucher' rather than asked
// about -- every confirmed cashback is a genuinely separate amount by
// design, never a running balance, so there's no real question to put
// to the user here (see DEFAULT_LOYALTY_PROGRAMS_V3's own comment).
if (!data.loyaltyLabelKinds.some((k) => k.programId === 'loyalty-quidco' && k.label === 'Cashback confirmed')) {
data.loyaltyLabelKinds.push({ programId: 'loyalty-quidco', label: 'Cashback confirmed', kind: 'voucher' });
}
// Same reasoning -- the pending "tracked" stage of the same purchase
// (see extractQuidco, loyaltybalances.js), also a real amount, never a
// balance.
if (!data.loyaltyLabelKinds.some((k) => k.programId === 'loyalty-quidco' && k.label === 'Cashback tracked')) {
data.loyaltyLabelKinds.push({ programId: 'loyalty-quidco', label: 'Cashback tracked', kind: 'voucher' });
}
// Same reasoning, TopCashback -- see DEFAULT_LOYALTY_PROGRAMS_V4.
if (!data.loyaltyLabelKinds.some((k) => k.programId === 'loyalty-topcashback' && k.label === 'Cashback confirmed')) {
data.loyaltyLabelKinds.push({ programId: 'loyalty-topcashback', label: 'Cashback confirmed', kind: 'voucher' });
}
// Marriott Vacation Club's two labels (see marriottavailability.js's
// mergeMarriottAvailability) are obviously running balances, never a
// voucher -- pre-classified 'balance' for the same reason the others
// above are pre-classified 'voucher': the answer is already known, no
// real question to put to the user.
['Points balance', 'Next Use Year'].forEach((label) => {
if (!data.loyaltyLabelKinds.some((k) => k.programId === 'loyalty-marriott-vc' && k.label === label)) {
data.loyaltyLabelKinds.push({ programId: 'loyalty-marriott-vc', label, kind: 'balance' });
}
});
// Catch-up for a pointsBalance that was already sitting in
// marriottAvailability BEFORE this feed existed (or from any import
// that ran before app.js's renderAll() reaches initMarriottAvailability,
// too late for that first paint) -- confirmed live as a real gap: the
// Travel panel showed a correct balance while this card stayed empty,
// since nothing had re-run the import since. Runs every migrate() call
// (not gated behind a one-time flag), same as the logo backfill above --
// the date-based dedup inside already makes a repeat call free.
{
const pb = data.marriottAvailability.pointsBalance;
if (pb && Number.isFinite(pb.balance) && pb.asOf) {
const addLoyaltyReading = (label, balance) => {
if (balance == null) return;
const already = data.loyaltyBalances.some((b) => b.programId === 'loyalty-marriott-vc' && b.label === label && b.date === pb.asOf);
if (already) return;
data.loyaltyBalances.push(blankLoyaltyBalance({ programId: 'loyalty-marriott-vc', label, date: pb.asOf, balance, unit: 'points', sourceMessageId: 'marriott-scan' }));
};
addLoyaltyReading('Points balance', pb.balance);
addLoyaltyReading('Next Use Year', pb.potentialBalance);
const mvcProgram = data.loyaltyPrograms.find((p) => p.id === 'loyalty-marriott-vc');
if (mvcProgram && !mvcProgram.extractionMethod) mvcProgram.extractionMethod = 'manual-scrape';
}
}
// Manually-added days beyond Planner's rolling horizon (see planner.js's
// MAIN_HORIZON_DAYS) -- deduped, format-checked so a corrupt value can't
// crash dateStrAdd/Date parsing downstream.
if (!Array.isArray(data.plannerExtraDays)) data.plannerExtraDays = [];
data.plannerExtraDays = [...new Set(data.plannerExtraDays.filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))];
if (!Array.isArray(data.airbnbListings)) data.airbnbListings = [];
data.airbnbListings = data.airbnbListings.map((l) => ({ ...blankAirbnbListing(), ...l, id: l.id || uid() }));
if (!Array.isArray(data.airbnbReservations)) data.airbnbReservations = [];
// channel/letType: derived from the stored record BEFORE blank defaults are merged over it, so "no channel yet" is
// still detectable (platform 'airbnb' -> channel 'airbnb', anything else -> 'wordofmouth'). Idempotent.
data.airbnbReservations = data.airbnbReservations.map((r) => { const s = { ...r }; migrateStayChannel(s); return { ...blankAirbnbReservation(), ...s, id: r.id || uid() }; });
// A reservation whose listing was since deleted from Settings has nothing
// left to sync it or show it against -- same orphan-drop reasoning as the
// planner-entries filter just above.
const airbnbListingIds = new Set(data.airbnbListings.map((l) => l.id));
data.airbnbReservations = data.airbnbReservations.filter((r) => airbnbListingIds.has(r.listingId));
if (!Array.isArray(data.mailLedger)) data.mailLedger = [];
// Past and cancelled stays used to live in two side lists and stays were
// deleted when they ended; now every stay is one record with a status (see
// js/migrations.js). Runs whenever the old lists are still present, so a
// device on older code pushing them back once is folded in again.
if ('airbnbPastStays' in data || 'airbnbCancelledStays' in data || data.airbnbKeys?.some((k) => 'forReservationId' in k) || !(data.schemaVersion >= 1)) {
if (!Array.isArray(data.lettingLedger)) data.lettingLedger = [];
const report = migrateStays(data);
data.airbnbReservations = data.airbnbReservations.filter((r) => airbnbListingIds.has(r.listingId));
if (!(data.schemaVersion >= 1)) data.schemaVersion = 1;
console.info('Stays migration:', report);
}
// One stay per room and dates, on every load (two devices adding the same
// feed event before syncing); before the accrual dedupe so its ids settle.
{
const merged = dedupeStays(data);
if (merged.length) console.info('Duplicate stays merged:', merged);
repairMigratedBookingDates(data);
// Letting ledger rows keep who it was (guest) apart from what it says (description), on every
// load so a row written by an older device or code path is filled in too.
splitLedgerNotes(data);
const copied = unlinkCopiedCodes(data);
if (copied.length) console.info('Booking code copied onto a second stay, cleared:', copied);
}
// One accrual row per stay, on every load (a device on old code can charge a
// stay a second time under another id; see dedupeAccruals).
// Duplicate ledger rows (9 Dec 2026): the same row stored twice under one id (loan interest re-posted after its
// "done" list was lost), and one cancellation payout recorded by two devices under two ids (7 Dec, Christopher).
// The first copy is kept. New cancellations now get an id from what they are, so two devices write the same row.
if (Array.isArray(data.lettingLedger)) {
const seenId = new Set(), seenCancel = new Set();
data.lettingLedger = data.lettingLedger.filter((e) => {
if (!e || !e.id) return true;
if (seenId.has(e.id)) return false;
seenId.add(e.id);
if (e.kind === 'cancellation') {
const k = `${e.ownerKey}|${e.date}|${Math.round((Number(e.gross) || 0) * 100)}`;
if (seenCancel.has(k)) return false;
seenCancel.add(k);
}
return true;
});
}
if (Array.isArray(data.lettingLedger)) {
const dupes = dedupeAccruals(data);
if (dupes.length) console.info('Duplicate Letting income rows removed:', dupes);
}
// Leo & Jerry's 17 fortnightly payments become one long let (js/channels.js). Acts only on exactly the expected rows;
// the id comes from the first payment, so every device makes the same record. Income rows are not touched.
// Runs until it has made (or found) the stay once; after that the marker keeps a later "Split back" split.
if (Array.isArray(data.lettingLedger) && data.lettingLedger.length && !(data.prefs && data.prefs.leoJerryLongLetDone)) {
const lj = migrateLeoJerry(data, blankAirbnbReservation);
if (lj.done) console.info('Long let created from ledger rows:', lj);
if (lj.stayId || lj.reason === 'already merged') { data.prefs = data.prefs || {}; data.prefs.leoJerryLongLetDone = true; }
}
// Backfills `nights` onto an older accrual row that predates the
// average-night-rate feature (letting.js's nightRateFor) -- derived
// from its own reservation's checkin/checkout while that record still
// resolves, not rewriting anything already stored, just adding a field
// that could always have been computed from data already on the
// ledger entry. A row whose reservation has since been pruned (the ICS
// sync drops one once it's past and gone from the feed) simply never
// gets a rate shown, same as any other field that can't be recovered
// after the fact.
const reservationsById = new Map(data.airbnbReservations.map((r) => [r.id, r]));
data.lettingLedger.forEach((e) => {
if (e.kind !== 'accrual' || e.nights || !e.reservationId) return;
const r = reservationsById.get(e.reservationId);
if (!r || !r.checkin || !r.checkout) return;
const n = Math.round((new Date(`${r.checkout}T00:00:00`) - new Date(`${r.checkin}T00:00:00`)) / 86400000);
if (n > 0) e.nights = n;
});
if (!data.airbnbSyncStatus || typeof data.airbnbSyncStatus !== 'object' || Array.isArray(data.airbnbSyncStatus)) data.airbnbSyncStatus = {};
if (!Array.isArray(data.airbnbCleanerEvents)) data.airbnbCleanerEvents = [];
// Every entry gets an id so the record store merges two devices' lists entry by entry instead of one replacing the other.
data.airbnbCleanerEvents.forEach((e) => { if (e && !e.id) e.id = `${e.date}|${String(e.name || '').trim().toLowerCase()}`; });
if (!Array.isArray(data.airbnbCleaners)) data.airbnbCleaners = [];
if (!Array.isArray(data.airbnbCleanerBlocks)) data.airbnbCleanerBlocks = [];
if (!Array.isArray(data.airbnbBlocks)) data.airbnbBlocks = [];
// Blocks were all stored with the id '||' (a lost template), so the record store's merge by id kept only one of them and
// the projection filled nights that were blocked (seen live, Dec 2026: the rooms blocked from 23 Dec projected as bookable).
// Each gets its real id back; duplicates of the same listing and dates are dropped.
{ const seenBlock = new Set(); data.airbnbBlocks = data.airbnbBlocks.filter((b) => b && b.listingId && b.from && b.to).map((b) => ({ ...b, id: `${b.listingId}|${b.from}|${b.to}` })).filter((b) => !seenBlock.has(b.id) && seenBlock.add(b.id)); }
if (!Array.isArray(data.airbnbKeys)) data.airbnbKeys = [];
data.airbnbKeys = data.airbnbKeys.map((k) => ({ ...blankAirbnbKey(), ...k, id: k.id || uid(), listingIds: Array.isArray(k.listingIds) ? k.listingIds : [] }));
// A keyring's own listings can be deleted out from under it -- unlike a
// reservation (which has nothing left to be ABOUT once its listing is
// gone), the keyring itself still physically exists, so only the dangling
// references are dropped, not the keyring. Same for a reservation it was
// earmarked for -- the key just becomes unearmarked, not deleted.
data.airbnbKeys.forEach((k) => {
k.listingIds = k.listingIds.filter((id) => airbnbListingIds.has(id));
});
const airbnbReservationIds = new Set(data.airbnbReservations.map((r) => r.id));
if (!Array.isArray(data.airbnbKeyAssignments)) data.airbnbKeyAssignments = [];
data.airbnbKeyAssignments = data.airbnbKeyAssignments.map((a) => ({ ...blankAirbnbKeyAssignment(), ...a, id: a.id || uid() }));
// An assignment whose key or reservation is since gone has nothing left
// to be about -- same orphan-drop reasoning the listing/reservation
// filters above already use. Unlike a keyring's own listingIds (which
// just drops the dangling reference and keeps the keyring), an
// assignment IS the dangling reference -- there's nothing else to it.
const airbnbKeyIds = new Set(data.airbnbKeys.map((k) => k.id));
data.airbnbKeyAssignments = data.airbnbKeyAssignments.filter((a) => airbnbKeyIds.has(a.keyId) && airbnbReservationIds.has(a.reservationId));
// Wi-Fi arrivals (js/features/wifipresence.js): visits are keyed by device + start so a re-pull replaces, never duplicates.
if (!data.wifiDevices || typeof data.wifiDevices !== 'object' || Array.isArray(data.wifiDevices)) data.wifiDevices = {};
Object.keys(data.wifiDevices).forEach((mac) => { data.wifiDevices[mac] = { ...blankWifiDevice(), ...data.wifiDevices[mac] }; });
if (!Array.isArray(data.wifiVisits)) data.wifiVisits = [];
{
const wifiSeen = new Set();
const wifiCutoff = new Date(Date.now() - 120 * 86400000).toISOString();
data.wifiVisits = data.wifiVisits
.filter((v) => v && v.mac && v.from)
.map((v) => ({ ...blankWifiVisit(), ...v, id: `${v.mac}_${v.from}` }))
.filter((v) => (v.lastSeen || v.from) >= wifiCutoff && !wifiSeen.has(v.id) && wifiSeen.add(v.id));
}
if (typeof data.wifiPulledAt !== 'string') data.wifiPulledAt = '';
if (!Array.isArray(data.schoolCalendarUpdates)) data.schoolCalendarUpdates = [];
if (!Array.isArray(data.setCompletionFinds)) data.setCompletionFinds = [];
data.setCompletionFinds = data.setCompletionFinds.map((f) => ({ ...blankSetCompletionFind(), ...f }));
// Seed the mail search rows from the old fixed shape the first time only.
// Keyed on the array's absence rather than its emptiness, so deleting every
// row stays deleted instead of being helpfully repopulated next reload.
if (!Array.isArray(data.mailSearches)) {
const old = data.prefs || {};
data.mailSearches = [];
if ((Number(old.mailStarredLimit) || 0) > 0) {
data.mailSearches.push(blankMailSearch({ kind: 'starred', maxEvents: Number(old.mailStarredLimit) }));
}
(Array.isArray(old.trackedSenders) ? old.trackedSenders : []).forEach((addr) => {
data.mailSearches.push(blankMailSearch({
kind: 'from', value: addr,
maxDays: Number(old.mailSenderDays) || 0,
maxEvents: Number(old.mailSenderLimit) || 0,
}));
});
}
data.mailSearches = data.mailSearches.map((s) => ({
...blankMailSearch(),
...s,
id: s.id || uid(),
kind: MAIL_SEARCH_KINDS.some((k) => k.kind === s.kind) ? s.kind : 'query',
value: String(s.value || ''),
maxDays: Math.max(0, Number(s.maxDays) || 0),
maxEvents: Math.max(0, Number(s.maxEvents) || 0),
topicId: typeof s.topicId === 'string' ? s.topicId : '',
}));
// Topics are a first-class deletable record (Settings' own "Mail topics"
// list, js/features/settings.js), unlike a planner activity's
// connectionId above -- a stale topicId needs to collapse back to ''
// ("Other" in mail.js's grouping) rather than being left dangling,
// since a whole heading would otherwise silently vanish from the panel
// for no visible reason.
if (!Array.isArray(data.mailTopics)) data.mailTopics = [];
data.mailTopics = data.mailTopics.map((t) => ({ ...blankMailTopic(), ...t, id: t.id || uid() }));
// Complex, Check calendar and + rule are always under "Other actions", never a
// topic's quick buttons (mailActions.js says so); a topic saved when the
// Settings table still offered them as tick boxes loses them here.
data.mailTopics.forEach((t) => {
t.preferredActionIds = (t.preferredActionIds || []).filter((id) => !['complex', 'checkCalendar', 'addRule'].includes(id));
});
const mailTopicIds = new Set(data.mailTopics.map((t) => t.id));
data.mailSearches.forEach((s) => { if (s.topicId && !mailTopicIds.has(s.topicId)) s.topicId = ''; });
if (!Array.isArray(data.mailRules)) data.mailRules = [];
data.mailRules = data.mailRules.map((r) => ({ ...blankMailRule(), ...r, id: r.id || uid() }));
if (!Array.isArray(data.subscriptionLeads)) data.subscriptionLeads = [];
data.subscriptionLeads = data.subscriptionLeads.map((l) => ({ ...blankSubscriptionLead(), ...l, id: l.id || uid() }));
if (!Array.isArray(data.subscriptionScanRules)) data.subscriptionScanRules = [];
data.subscriptionScanRules = data.subscriptionScanRules.map((r) => ({ ...blankSubscriptionScanRule(), ...r, id: r.id || uid() }));
if (!Array.isArray(data.mailDismissed)) data.mailDismissed = [];
// The service worker's background refresh writes the document without
// going through this file at all (js/bgsync.js), so a document that came
// back from the server may carry reservations it created with only the
// fields a feed can know. The blankAirbnbReservation spread further down
// fills the rest in, and this just guarantees the container exists.
if (!data.scheduledRuns || typeof data.scheduledRuns !== 'object' || Array.isArray(data.scheduledRuns)) data.scheduledRuns = {};
if (!Array.isArray(data.inventory)) data.inventory = [];
data.inventory = data.inventory.map((o) => ({
id: o.id || uid(), brand: o.brand || '', style: o.style || '', piece: o.piece || '',
size: o.size || '', colour: o.colour || '', holderId: o.holderId || '',
acquiredAt: o.acquiredAt || '', fromTaskId: o.fromTaskId || '', notes: o.notes || '',
// The product page this was bought from, if there was one to paste --
// blank for anything added by hand (a gift, something secondhand).
// Added once a manual "Add to inventory" form existed to actually ask
// for it; a want's own link (t.link) was never carried across when
// offerToRecordOwned turned a done want into an inventory row, so an
// item recorded that way has this blank too unless re-added.
link: o.link || '',
photoId: o.photoId || '',
orderNumber: o.orderNumber || '',
apOrderLineId: o.apOrderLineId || '',
}));
// Real captured AP orders -- see js/features/aporders.js. An
// inventory row's apOrderLineId pointing at an order or line that no
// longer exists has nothing left to route it to (same reasoning as
// the trip/planner-entry orphan guards elsewhere in this file) --
// cleared rather than left dangling.
if (!Array.isArray(data.apOrders)) data.apOrders = [];
data.apOrders = data.apOrders.map((o) => ({ ...blankApOrder(), ...o, id: o.id || uid(), lines: Array.isArray(o.lines) ? o.lines : [] }));
if (typeof data.apOrdersLastCheckedAt !== 'string') data.apOrdersLastCheckedAt = '';
if (typeof data.apRefundsLastCheckedAt !== 'string') data.apRefundsLastCheckedAt = '';
const apOrderLineIds = new Set(data.apOrders.flatMap((o) => o.lines.map((l) => l.id)));
data.inventory.forEach((o) => { if (o.apOrderLineId && !apOrderLineIds.has(o.apOrderLineId)) o.apOrderLineId = ''; });
data.mailDismissed = data.mailDismissed.map((d) => ({ ...blankMailDismissal(), ...d }));

// Fill in any pref added since this document was last written, without
// discarding ones already customised. The pre-per-row keys are deliberately
// left in place rather than deleted — they're what the seeding above reads.
data.prefs = { ...DEFAULT_PREFS, ...(data.prefs || {}) };
// One level deeper for the booking evaluator's settings object, so a setting added later
// reaches a device whose prefs already hold an older copy of it.
data.prefs.lettingChannels = normaliseChannels(data.prefs.lettingChannels);
// Channels are normalised after the providers pass above ran, so link them to the registry here (idempotent).
linkProviders(data);
const savedEvaluator = (data.prefs.bookingEvaluator || {});
data.prefs.bookingEvaluator = { ...DEFAULT_PREFS.bookingEvaluator, ...(data.prefs.bookingEvaluator || {}) };
// The old three-step "last-minute" setting became the short-notice array of the Airbnb discounts, once: kept when you
// had changed it from the shipped default (7 days, 10%), otherwise replaced by the 5%/10 days, 10%/5 days default.
if (!savedEvaluator.discounts) {
const steps = (Array.isArray(savedEvaluator.lastMinute) ? savedEvaluator.lastMinute : []).filter((x) => Number(x.days) > 0).map((x) => ({ days: Number(x.days), pct: Number(x.pct) || 0 }));
const shipped = steps.length === 1 && steps[0].days === 7 && steps[0].pct === 10;
if (steps.length && !shipped) data.prefs.bookingEvaluator.discounts = { airbnb: { shortNotice: steps, length: [] }, direct: { shortNotice: [], length: [] } };
}
delete data.prefs.bookingEvaluator.lastMinute;
// Per-listing discounts: the seeded ones reach a device whose saved discounts predate them; a listing's saved entry wins.
const savedListings = (data.prefs.bookingEvaluator.discounts || {}).listings;
data.prefs.bookingEvaluator.discounts = { airbnb: { shortNotice: [], length: [], ...((data.prefs.bookingEvaluator.discounts || {}).airbnb || {}) }, direct: { shortNotice: [], length: [], ...((data.prefs.bookingEvaluator.discounts || {}).direct || {}) }, listings: { ...DEFAULT_PREFS.bookingEvaluator.discounts.listings, ...(savedListings && typeof savedListings === 'object' ? savedListings : {}) } };
data.prefs.bookingEvaluator.stagePriors = { ...DEFAULT_PREFS.bookingEvaluator.stagePriors, ...(data.prefs.bookingEvaluator.stagePriors || {}) };
// Rev 2 (v942): the old Superhost defaults (+14% rate, no demand effect) move to the new ones once; a value you've changed is kept.
if (!(data.prefs.bookingEvaluator.stagePriorsRev >= 2)) {
const sp = data.prefs.bookingEvaluator.stagePriors;
if (Number(sp.superhostAdrPct) === 14 && Number(sp.superhostDemand) === 1) { sp.superhostAdrPct = DEFAULT_PREFS.bookingEvaluator.stagePriors.superhostAdrPct; sp.superhostDemand = DEFAULT_PREFS.bookingEvaluator.stagePriors.superhostDemand; }
data.prefs.bookingEvaluator.stagePriorsRev = 2;
}
// Rev 3 (v943): the new-listing discount's old default (15%) moves to 5% once; a value you've changed is kept.
if (!(data.prefs.bookingEvaluator.stagePriorsRev >= 3)) {
if (Number(data.prefs.bookingEvaluator.newListingDiscountPct) === 15) data.prefs.bookingEvaluator.newListingDiscountPct = DEFAULT_PREFS.bookingEvaluator.newListingDiscountPct;
data.prefs.bookingEvaluator.stagePriorsRev = 3;
}
// Model v7's guest price and elasticity prior: the seeded listings and keys reach a device whose saved copy predates
// them; a saved value wins (per listing, per key).
{
const be = data.prefs.bookingEvaluator; const dg = DEFAULT_PREFS.bookingEvaluator.guestPrice; const de = DEFAULT_PREFS.bookingEvaluator.elasticityPrior;
const g = be.guestPrice && typeof be.guestPrice === 'object' ? be.guestPrice : {};
const savedFees = g.cleaningFees && typeof g.cleaningFees === 'object' ? g.cleaningFees : {};
const fees = {};
new Set([...Object.keys(dg.cleaningFees), ...Object.keys(savedFees)]).forEach((id) => { fees[id] = { ...(dg.cleaningFees[id] || {}), ...(savedFees[id] || {}) }; });
// Only room types and cleaning fees are kept: platform fee keys an earlier build may have saved are dropped (all income
// is received money, no fee is modelled).
be.guestPrice = { roomTypes: { ...dg.roomTypes, ...(g.roomTypes && typeof g.roomTypes === 'object' ? g.roomTypes : {}) }, cleaningFees: fees };
const e = be.elasticityPrior && typeof be.elasticityPrior === 'object' ? be.elasticityPrior : {};
be.elasticityPrior = { ...de, ...e, season: Array.isArray(e.season) && e.season.length === 12 ? e.season : de.season.slice(), fits: { ...(e.fits && typeof e.fits === 'object' ? e.fits : {}) } };
}
// The spread above is shallow -- an ALREADY-PRESENT array key (shareUrlRules/
// captureRules have both existed since v300/v310) keeps its own contents
// wholesale, never gaining new entries from a later DEFAULT_PREFS. Confirmed
// as a real gap live: the superlike Tinder rule and the Supermarket rules
// added in later versions were silently never reaching a device that
// already had synced prefs, despite shipping as seeded defaults. Same "add
// what's missing by id, never touch what's already there" reconciliation
// SHOPPING_CONTEXTS already does for taskContexts below -- a seed row
// deliberately deleted will reappear next load, an accepted tradeoff
// against a shipped feature silently not working on existing data.
['shareUrlRules', 'captureRules'].forEach((key) => {
const existingIds = new Set(data.prefs[key].map((r) => r.id));
DEFAULT_PREFS[key].forEach((seed) => {
if (!existingIds.has(seed.id)) data.prefs[key].push({ ...seed });
});
});
// Same reconciliation for the media routes, but per kind: a kind added
// later (or a new seeded route for an existing one) still arrives on a
// device that already has synced prefs.
if (!data.prefs.mediaRoutes || typeof data.prefs.mediaRoutes !== 'object') data.prefs.mediaRoutes = {};
Object.entries(DEFAULT_PREFS.mediaRoutes).forEach(([kind, seeds]) => {
if (!Array.isArray(data.prefs.mediaRoutes[kind])) data.prefs.mediaRoutes[kind] = [];
const existingIds = new Set(data.prefs.mediaRoutes[kind].map((r) => r.id));
seeds.forEach((seed) => {
if (!existingIds.has(seed.id)) data.prefs.mediaRoutes[kind].push({ ...seed });
});
});
// Calendar status used to hold a single {title, date}. Reshape those into
// the events array the multi-event view expects, so previously synced
// calendars keep showing their event instead of going blank until re-synced.
Object.values(data.calendarStatus).forEach((s) => {
if (s && !Array.isArray(s.events)) {
s.events = s.found && s.date ? [{ title: s.title, date: s.date }] : [];
}
});
data.connections.forEach((c) => {
// A screenshot import whose vision response had no readable name used to
// write name: null straight onto a new connection (see
// addNewConnectionFromCandidate() in connections.js, now fixed at the
// source) -- and every later .toLowerCase() call across the app that
// scans connections by name would crash on it, breaking every
// subsequent screenshot import, not just the one that created it. Heals
// any record already carrying that damage on load, so the fix above
// doesn't require hunting down the bad connection by hand.
if (typeof c.name !== 'string') c.name = 'Unnamed match';
if (typeof c.priorityFlag !== 'boolean') c.priorityFlag = false;
if (typeof c.isFamily !== 'boolean') c.isFamily = false;
if (typeof c.telegramChatId !== 'string') c.telegramChatId = '';
if (typeof c.telegramUsername !== 'string') c.telegramUsername = '';
if (!Array.isArray(c.importIgnored)) c.importIgnored = [];
if (!Array.isArray(c.photoIds)) c.photoIds = c.photoId ? [c.photoId] : [];
if (typeof c.photoId !== 'string') c.photoId = c.photoIds[0] || null;
if (!Array.isArray(c.languages)) c.languages = [];
if (!Array.isArray(c.nationality)) c.nationality = [];
// location used to be a single string ("Highgate, London" as one value,
// unmatchable as two places) -- wrap an existing string into a one-item
// array rather than discarding it, so nobody's saved City is lost.
if (typeof c.location === 'string') c.location = c.location.trim() ? [c.location.trim()] : [];
else if (!Array.isArray(c.location)) c.location = [];
if (!Array.isArray(c.milestones)) c.milestones = [];
// metInPerson (a plain boolean + date) generalized into milestones (see
// TAG_FIELDS) -- folded in rather than discarded, so nobody's already-
// recorded "we met" is lost. The date specifically has nowhere left to
// live (milestones are plain tags, no per-value date), so it's kept as
// a notes line instead of silently dropped.
if (c.metInPerson && !c.milestones.some((m) => m.toLowerCase() === 'met')) c.milestones.push('Met');
if (c.metInPerson && c.metInPersonDate) {
const line = `Met in person: ${c.metInPersonDate}`;
if (!String(c.notes || '').includes(line)) c.notes = c.notes ? `${c.notes}\n${line}` : line;
}
delete c.metInPerson;
delete c.metInPersonDate;
if (!Array.isArray(c.todos)) c.todos = [];
// Normalised rather than just defaulted: both carry ids that the
// editor keys its rows off, and an entry that arrived without one
// (hand-edited backup, a future import) would otherwise be uneditable
// and undeletable with no visible reason why.
if (!Array.isArray(c.sizes)) c.sizes = [];
c.sizes = c.sizes.map((s) => ({ id: s.id || uid(), retailer: s.retailer || '', category: s.category || '', usual: s.usual || '', backup: s.backup || '', backup2: s.backup2 || '', notes: s.notes || '' }));
// c.owned was the first shape this took, before it was clear an item
// can outlive the relationship. Carried across to data.inventory with
// this person as the holder rather than dropped, then removed.
if (Array.isArray(c.owned) && c.owned.length) {
c.owned.forEach((o) => data.inventory.push({ ...o, id: o.id || uid(), holderId: c.id }));
}
delete c.owned;
if (!Array.isArray(c.tags)) c.tags = [];
if (!Array.isArray(c.aliases)) c.aliases = [];
if (!Array.isArray(c.dateLocations)) c.dateLocations = [];
if (!Array.isArray(c.dateEvents)) c.dateEvents = [];
if (!Array.isArray(c.sexTags)) c.sexTags = [];
if (!Array.isArray(c.interests)) c.interests = [];
if (!Array.isArray(c.relationshipTags)) c.relationshipTags = [];
if (!Array.isArray(c.socialHandles)) c.socialHandles = [];
if (typeof c.distance !== 'string') c.distance = '';
if (typeof c.matchedOn !== 'string') c.matchedOn = '';
if (typeof c.tinderMatchId !== 'string') c.tinderMatchId = '';
if (!Array.isArray(c.tinderPhotoKeys)) c.tinderPhotoKeys = [];
if (!Array.isArray(c.videoIds)) c.videoIds = [];
if (!Array.isArray(c.tinderVideoKeys)) c.tinderVideoKeys = [];
// ISO date the "Reach out" badge is suppressed until, even though the
// connection is still past its threshold -- lets a specific overdue
// connection be dismissed for a while without changing Stage or priority.
if (typeof c.attentionSnoozedUntil !== 'string') c.attentionSnoozedUntil = '';
// ISO date a "Sent, wait for an answer" timer ends (Today queue). Past it
// with no reply, the person joins the offboard bucket instead of nagging.
if (typeof c.chaseUntil !== 'string') c.chaseUntil = '';
// ISO datetime of the last "Sent" press in the Today queue -- lets a stale
// chat read ("they spoke last") be recognised as already answered.
if (typeof c.sentAt !== 'string') c.sentAt = '';
if (typeof c.job !== 'string') c.job = '';
if (typeof c.height !== 'string') c.height = '';
if (typeof c.education !== 'string') c.education = '';
if (typeof c.drinking !== 'string') c.drinking = '';
if (typeof c.smoking !== 'string') c.smoking = '';
// One-time: drinking/smoking used to have no field of their own and were
// normalized into a small fixed set of strings pushed onto the generic
// tags array. Only those exact, unambiguous strings are moved out -- tags
// is a flat, provenance-free bag (see the audit's own "tag is 4
// incompatible shapes" finding), so anything else in there (a genuinely
// generic tag, or a richer un-normalized value like "Trying to quit" that
// happened to land in tags via a different path) can't be safely
// attributed to one field or the other by guessing, and is left in place.
if (Array.isArray(c.tags)) {
const migrateHabitTag = (value, field) => {
if (c[field]) return false; // already set -- don't overwrite
const idx = c.tags.findIndex((t) => t === value);
if (idx === -1) return false;
c[field] = value;
c.tags.splice(idx, 1);
return true;
};
migrateHabitTag('Smoker', 'smoking') || migrateHabitTag('Non-smoker', 'smoking');
migrateHabitTag('Sober', 'drinking') || migrateHabitTag('Drinks', 'drinking');
}
if (typeof c.driveLink !== 'string') c.driveLink = '';
// Google Photos links kept separate from driveLink so the Overview can
// tell "has an album" from "has a face/person link" — they're different
// gaps to go and fix.
if (typeof c.photosAlbumUrl !== 'string') c.photosAlbumUrl = '';
if (typeof c.photosPersonUrl !== 'string') c.photosPersonUrl = '';
// Albums, as [{label, url, cover, title}]. Replaces the single
// photosAlbumUrl: one person legitimately has several albums (a trip, a
// separate private one), and — unlike a face-group /search/ link, whose
// token doesn't survive — an album URL is a stable, shareable object.
// `label` is whatever follows the underscore in "Name_Label"; empty for a
// plain "Name_".
if (!Array.isArray(c.photoAlbums)) {
c.photoAlbums = String(c.photosAlbumUrl || '').trim()
? [{ location: '', date: '', other: '', url: c.photosAlbumUrl.trim(), cover: '', title: '' }]
: [];
}
c.photoAlbums = c.photoAlbums.filter((a) => a && typeof a.url === 'string' && a.url.trim());
// Phone and email are what make a reliable join to Google Contacts
// possible — a first name alone is far too weak a key.
if (typeof c.phone !== 'string') c.phone = '';
if (typeof c.email !== 'string') c.email = '';
// The name on the dating profile, which is often not their real one. Kept
// separate from `name` so you can rename a connection to what they're
// actually called without losing the key that photos and screenshots were
// filed under.
if (typeof c.profileName !== 'string') c.profileName = '';
// One-shot: seed the new per-platform identity table from whatever this
// connection already had recorded (profileName + tinderMatchId), so it
// isn't empty on day one. Never runs again once identities exists, even
// if it stays [] (e.g. a connection that had neither).
if (!Array.isArray(c.identities)) {
c.identities = [];
const seedName = String(c.profileName || '').trim();
if (seedName) upsertIdentity(c, { platform: c.app || 'Other', handle: seedName, matchId: c.tinderMatchId });
else if (c.tinderMatchId) upsertIdentity(c, { platform: 'Tinder', matchId: c.tinderMatchId });
}
// Every identity row needs its own chatLog now (see mergeChatLog) --
// rows created before this field existed (including the seed above, on
// a connection touched for the first time on an old data file) land
// here with none at all.
c.identities.forEach((r) => { if (typeof r.chatLog !== 'string') r.chatLog = ''; });
// One-shot: move each legacy connection-level chat scalar onto the
// identity row it actually belongs to. Before this, chatLog/
// chatLogWhatsApp/chatLogTelegram were shared by every thread on that
// platform -- a second Tinder match id (a real re-match under a new
// profile) silently overwrote the first one's transcript, which is what
// actually happened and lost a real conversation. Guarded so it runs
// exactly once and never re-fires (never re-attributes text once a row
// already has its own chatLog, even if the legacy scalar is later read
// for some other reason).
if (!c.chatMigratedToIdentities) {
c.chatMigratedToIdentities = true;
const moveInto = (text, platform, matchId) => {
const t = String(text || '');
if (!t.trim()) return;
const row = upsertIdentity(c, { platform, matchId: matchId || '' })
|| c.identities.find((r) => r.platform === platform);
if (row && !row.chatLog) row.chatLog = t;
};
moveInto(c.chatLog, 'Tinder', c.tinderMatchId);
moveInto(c.chatLogWhatsApp, 'WhatsApp', '');
moveInto(c.chatLogTelegram, 'Telegram', '');
}
if (typeof c.dob !== 'string') c.dob = '';
// `location` is the city and is what Connections Overview groups by;
// `address` holds the full postal address, which is detail rather than a
// grouping — a street address makes a chip of one.
if (typeof c.address !== 'string') c.address = '';
// An age already on record has no known vintage. Stamping today is the
// least-wrong assumption available: an age is far more likely to have been
// entered recently than years ago, and the alternative — leaving it blank —
// means it never ages at all, which is the bug being fixed.
if (typeof c.ageAsOf !== 'string') c.ageAsOf = String(c.age || '').trim() ? todayStr() : '';
// Field-by-field disagreements found against a matched Google contact:
// [{field, mine, theirs, source}]
if (!Array.isArray(c.contactConflicts)) c.contactConflicts = [];
// '' (never checked) | 'linked' | 'review' | 'missing'
if (typeof c.contactStatus !== 'string') c.contactStatus = '';
if (typeof c.contactResourceName !== 'string') c.contactResourceName = '';
if (typeof c.contactEtag !== 'string') c.contactEtag = '';
// Written by contacts.js (match confirmation) and tinderimport.js (the
// "unmatched" sweep) but never guarded here until now -- the one gap in
// this migration pass every other connection field already goes through.
if (typeof c.contactMatchedBy !== 'string') c.contactMatchedBy = '';
if (!Array.isArray(c.contactRejected)) c.contactRejected = [];
if (typeof c.unmatchedAt !== 'string') c.unmatchedAt = '';
if (!c.ratings || typeof c.ratings !== 'object') c.ratings = {};
// "Intelligence" became "IQ" — move any rating already given under the
// old key rather than losing it. Guarded so a document that's already
// been migrated (or never had the old key) is untouched.
if (c.ratings.intelligence && !c.ratings.iq) c.ratings.iq = c.ratings.intelligence;
delete c.ratings.intelligence;
// No prior record of when an existing connection was actually added, so
// this can't be backfilled — left blank, which "sort by date added"
// treats as oldest rather than guessing today's date for everyone.
if (typeof c.createdAt !== 'string') c.createdAt = '';
});
// Old connection-level chat copies (chatLog, chatLogWhatsApp, chatLogTelegram)
// are dropped once every line is on a chat row; lines that are not are moved
// to one first (js/migrations.js). Also drops the import-only createdJustNow
// flag and puts a cover photo missing from photoIds back in the list. Runs
// while any connection still has one, since a device on older code adds the
// empty fields back.
if (data.connections.some((c) => 'chatLog' in c || 'chatLogWhatsApp' in c || 'chatLogTelegram' in c || 'createdJustNow' in c || (c.photoId && Array.isArray(c.photoIds) && !c.photoIds.includes(c.photoId)))) {
const report = migrateConnections(data);
if (report.chatMovedToNewRow || report.coverFixed) console.info('Connections migration:', report);
}
if (!Array.isArray(data.flagRules)) {
data.flagRules = DEFAULT_FLAG_RULES.map((r) => ({ ...r }));
data.flagRulesSeeded = DEFAULT_FLAG_RULES.map((r) => r.id);
} else {
// flagRulesSeeded is a PERMANENT record of which default rule ids have
// ever been offered — checking current presence instead would resurrect
// a default the user deliberately deleted every time a new default (like
// Height or Family plans) gets added later. Missing entirely means this
// is the first load since flagRulesSeeded was introduced: best-effort
// backfill treats whatever's currently present as already-seeded, so
// this migration doesn't retroactively re-add anything already customised.
if (!Array.isArray(data.flagRulesSeeded)) data.flagRulesSeeded = data.flagRules.map((r) => r.id);
const seeded = new Set(data.flagRulesSeeded);
DEFAULT_FLAG_RULES.forEach((r) => {
if (seeded.has(r.id)) return;
data.flagRules.push({ ...r });
data.flagRulesSeeded.push(r.id);
});
}
// One-time: these two rules used to target the generic `tags` field
// (drinking/smoking had no field of their own yet). Repointing an
// existing rule object at the new field preserves any green/amber/red
// customisation already made -- only the id match is checked, and only
// while it's still sitting on the old shared field, so this never
// touches a rule the user has already re-pointed or renamed by hand.
data.flagRules.forEach((r) => {
if (r.id === 'default-smoking' && r.field === 'tags') r.field = 'smoking';
if (r.id === 'default-sober' && r.field === 'tags') r.field = 'drinking';
});
if (typeof data.myCity !== 'string') data.myCity = '';
if (typeof data.myName !== 'string') data.myName = '';
if (typeof data.myPhone !== 'string') data.myPhone = '';
if (typeof data.myEmail !== 'string') data.myEmail = '';
if (typeof data.myAddress !== 'string') data.myAddress = '';
if (!data.reachOutStageDays || typeof data.reachOutStageDays !== 'object') data.reachOutStageDays = {};
if (!data.dayQueue || typeof data.dayQueue !== 'object') data.dayQueue = { date: '', offboarded: 0 };
if (typeof data.dayQueue.date !== 'string') data.dayQueue.date = '';
if (typeof data.dayQueue.offboarded !== 'number') data.dayQueue.offboarded = 0;
if (!data.importStatus || typeof data.importStatus !== 'object') data.importStatus = {};
if (!Array.isArray(data.ratingCategories) || data.ratingCategories.length === 0) {
data.ratingCategories = DEFAULT_RATING_CATEGORIES.map((c) => ({ ...c }));
} else {
// A document written before "field" existed on each entry (there wasn't
// one to migrate from, since this is new) — belt and braces in case a
// hand-edited or partially-synced document is missing one.
const taken = new Set();
data.ratingCategories = data.ratingCategories.map((c) => {
const label = String((c && c.label) || '').trim() || 'Rating';
const field = (c && c.field) || slugifyField(label, taken);
taken.add(field);
return { field, label };
});
}
data.businessIdeas.forEach((idea) => {
if (typeof idea.status !== 'string') idea.status = 'Idea';
// Lightweight checklist for fleshing an idea out before it's real enough
// to become a task -- same {id, text, done} shape as a connection's own
// todos (connections.js), not a fresh shape invented for this.
if (!Array.isArray(idea.steps)) idea.steps = [];
if (typeof idea.taskId !== 'string') idea.taskId = '';
// If the task this idea was upgraded into has since been deleted,
// revert to the normal editable/upgradable state rather than leaving a
// dead "view task" link -- unlike a trip's own taskId (which drops the
// trip entirely, see the orphan guard above), an idea has real content
// of its own independent of the task, so there's nothing to drop here.
if (idea.taskId && !taskIds.has(idea.taskId)) idea.taskId = '';
// The Project made from an idea points back at it (source.ideaId), so its
// Tasks card can link to the idea. Backfills Projects made before that.
if (idea.taskId) {
const made = data.tasks.find((x) => x.id === idea.taskId);
if (made && made.source && made.source.kind === 'business idea' && !made.source.ideaId) made.source.ideaId = idea.id;
}
});
if (!Array.isArray(data.recipeRatingCategories) || data.recipeRatingCategories.length === 0) {
data.recipeRatingCategories = DEFAULT_RECIPE_RATING_CATEGORIES.map((c) => ({ ...c }));
} else {
const takenR = new Set();
data.recipeRatingCategories = data.recipeRatingCategories.map((c) => {
const label = String((c && c.label) || '').trim() || 'Rating';
const field = (c && c.field) || slugifyField(label, takenR);
takenR.add(field);
return { field, label };
});
}
if (!Array.isArray(data.recipes)) data.recipes = [];
data.recipes = data.recipes.filter((r) => r && typeof r === 'object');
data.recipes.forEach((r) => {
if (typeof r.id !== 'string' || !r.id) r.id = `recipes-${hashValue({ ...r, id: undefined })}`;
if (typeof r.name !== 'string') r.name = '';
if (!r.source || typeof r.source !== 'object') r.source = { kind: 'manual', url: '' };
if (typeof r.photoId !== 'string' && r.photoId !== null) r.photoId = null;
if (!Array.isArray(r.photoIds)) r.photoIds = r.photoId ? [r.photoId] : [];
if (!Array.isArray(r.photoAlbums)) r.photoAlbums = [];
if (!Array.isArray(r.ingredients)) r.ingredients = [];
if (!Array.isArray(r.instructions)) r.instructions = [];
if (typeof r.notes !== 'string') r.notes = '';
if (!r.ratings || typeof r.ratings !== 'object') r.ratings = {};
if (typeof r.createdAt !== 'string') r.createdAt = '';
if (typeof r.lastMade !== 'string') r.lastMade = '';
// Every date it was made (ISO strings, oldest first); lastMade stays the
// newest. A recipe saved before this had at most one date -- kept as the
// first entry so the count starts honest rather than at zero.
if (!Array.isArray(r.madeDates)) r.madeDates = r.lastMade ? [r.lastMade] : [];
// Saved "what if" swaps for the diet analysis: { [ingredient line index]: override }.
if (!r.dietOverrides || typeof r.dietOverrides !== 'object' || Array.isArray(r.dietOverrides)) r.dietOverrides = {};
if (!Array.isArray(r.tags)) r.tags = [];
// Single-select, own field each -- Course/Gluten/Dairy/FODMAP status,
// same shape as Connections' own Drinking/Smoking (a scalar, not a tag),
// deliberately kept out of the free-form r.tags bag (see recipes.js's
// recipeCategoryPickersHtml).
if (typeof r.course !== 'string') r.course = '';
if (typeof r.glutenStatus !== 'string') r.glutenStatus = '';
if (typeof r.dairyStatus !== 'string') r.dairyStatus = '';
if (typeof r.fodmapLevel !== 'string') r.fodmapLevel = '';
// Optional; only meaningful once a diet analysis total exists to divide
// by it (see recipes.js's diet-analysis aggregation).
if (typeof r.servings !== 'number' && r.servings !== null) r.servings = null;
// Ingredients stay free-text (r.ingredients, above) -- this is a
// DERIVED structured parse of that text, regenerated wholesale on
// request rather than hand-edited, so it's fine for it to just be
// blank until "Parse ingredients" is used for the first time.
if (!Array.isArray(r.ingredientData)) r.ingredientData = [];
// Whether this line (bread served alongside a stew, say) should be left
// OUT of the recipe's own totals -- see recipes.js's computeRecipeDiet.
// Defaults false for any line parsed before this existed, same as any
// other structured-parse field that's genuinely optional to state.
r.ingredientData.forEach((line) => { if (typeof line.optional !== 'boolean') line.optional = false; });
if (typeof r.ingredientsParsedAt !== 'string') r.ingredientsParsedAt = '';
if (typeof r.ingredientsSignature !== 'string') r.ingredientsSignature = '';
// Set only on a recipe created via "Save as a new recipe with these
// changes" (recipes.js's regenerateVariant) -- the id of the recipe it
// was adapted FROM, so its detail view can link back to the original
// (see recipeVariantSourceHtml). '' for every ordinary recipe.
if (typeof r.variantOf !== 'string') r.variantOf = '';
});
// A planned-recipe entry whose recipe has since been deleted can never
// render again, so drop it (same rule as a task entry whose task is gone).
{
const recipeIds = new Set(data.recipes.map((r) => r.id));
void recipeIds; // kept, not dropped at load: see the planner-entry note above
}
if (!Array.isArray(data.ingredientReference)) data.ingredientReference = [];
// FODMAP moved from a flat low/moderate/high rating per component (old
// `entry.fodmap`) to real grams of the actual carbohydrate per component
// (`entry.fodmapGrams`, compared against fixed published thresholds) --
// see js/ai.js's FODMAP_THRESHOLDS_G. An entry filled under the old shape
// has no valid way to become the new one (a category can't be reversed
// back into a gram figure), so rather than guess, drop it and let it get
// re-assessed fresh next time a recipe needs it. A user-edited entry is
// dropped too -- there's no way to know what gram figures the person who
// corrected the old rating actually intended.
data.ingredientReference = data.ingredientReference.filter((e) => e && e.fodmapGrams && typeof e.fodmapGrams === 'object');
// dietaryFlags (kosher/halal/vegetarian/vegan-relevant facts, assessed
// the same way as allergens) is newer than fodmapGrams itself -- an
// entry surviving the filter above may still predate it, so default
// rather than drop (nothing about it is invalid, just incomplete).
// `dietaryAssessedAt` is the actual signal an entry was ever asked about
// dietary flags at all -- an EMPTY dietaryFlags array is ambiguous on
// its own (genuinely none present, vs. never actually checked), so
// recipes.js's ensureReferenceEntry uses the absence of this timestamp
// (not the array's own contents) to queue a real re-check next time the
// ingredient is used, without discarding anything else already on the
// entry (confirmed live: wine/chorizo/fish assessed before this field
// existed stayed silently blank forever under the first, naive version
// of this migration, which set dietaryFlags:[] with no way to tell that
// apart from "AI checked and found none").
data.ingredientReference.forEach((e) => {
if (!Array.isArray(e.dietaryFlags)) e.dietaryFlags = [];
if (!e.dietaryAssessedAt) e.dietaryFlagsStale = true;
// unitWeights (grams-per-one for other units a recipe might call this
// ingredient by -- "medium"/"large" for produce, "tsp"/"tbsp" for a
// paste or spice) is newer still. Same staleness pattern as
// dietaryFlags immediately above, for the same reason: an entry that
// predates it has no valid weights to fall back on (an empty object
// isn't "no other units exist", it's "never asked"), so it's flagged
// for the same lazy re-check next time the ingredient is used, rather
// than silently staying unable to bridge "1 medium onion" against its
// own "100g" unitBasis forever.
if (!e.unitWeights || typeof e.unitWeights !== 'object') e.unitWeights = {};
if (!e.unitWeightsAssessedAt) e.unitWeightsStale = true;
// A DIRECT ratio to the entry's own unitBasis unit ("1 stick = 2 tsp"),
// separate from unitWeights (grams-per-one) -- needed for an entry whose
// own basis ISN'T grams (assessed "per 1 tsp", say): a gram figure for
// the mismatched unit alone can't bridge that, since nothing ever
// establishes how many grams the BASIS unit itself is either. No
// staleness flag of its own -- unlike unitWeights/dietaryFlags, this is
// never proactively assessed up front, only filled in on demand per
// mismatch (see recipes.js's resolveUnitMismatch), so an empty object
// here always just means "none needed yet", not "never checked".
if (!e.unitBasisRatios || typeof e.unitBasisRatios !== 'object') e.unitBasisRatios = {};
// Glycemic Index (diabetic relevance) -- newer still, same staleness
// pattern as dietaryFlags/unitWeights above: an entry that predates
// this has no real figure to fall back on (glycemicIndex could
// genuinely be `null` -- "not applicable" -- so an absent value can't
// be told apart from "never checked" any other way), so it's flagged
// for the same lazy re-check next time the ingredient is used.
if (!e.glycemicAssessedAt) e.glycemicStale = true;
// Antioxidant content (mmol/100... per unitBasis, FRAP assay) -- same
// staleness pattern again, for the same reason: `antioxidantMmol` can
// genuinely be `null` ("negligible"), so only a real timestamp can tell
// "checked, none" apart from "never checked".
if (!e.antioxidantAssessedAt) e.antioxidantStale = true;
});
// User-controlled "these are the same ingredient" merges (recipes.js's
// mergeIngredientEntries) -- e.g. "eggplant" and "aubergine", or "brown
// onion" and "white onion", folded into one shared reference entry so
// picking a known substitute (or anything else about the ingredient)
// only ever gets assessed once, not once per spelling. Deliberately
// never automatic -- a merge that's obviously right for onion (colour
// doesn't change much) would be wrong for something like apples (colour
// genuinely changes sugar content), so this is a person's own call, not
// a heuristic. Keyed by "canonicalName|form" (the alias, i.e. the name
// no longer has its own entry) -> the id of the entry it now resolves
// to (see recipes.js's findReferenceEntry).
if (!data.ingredientAliases || typeof data.ingredientAliases !== 'object') data.ingredientAliases = {};
}

// Every save is a full-document overwrite of DATA_KEY — there's no way to
// merge two independent edits. The one thing that MUST hold is: this
// session never writes over data it hasn't actually seen. Without a check,
// a second tab, a service-worker-triggered reload mid-session, or any other
// way this session's in-memory `data` could fall behind disk would silently
// erase whatever the newer write added — exactly the shape of the "4
// connections became 2" report. The fix: track the revision this session
// last confirmed, and before writing, check whether disk has moved past
// that. If it has, something else saved more recently than we know about —
// pull that in and re-render instead of clobbering it. This also happens
// to be the same conflict check a future sync layer needs, so it's not
// throwaway work.
let savePending = false;
// True between an edit being made and it reaching IndexedDB -- autosync
// uses it to avoid replacing this device's document with the server's
// while an edit is still in flight.
function hasPendingSave() { return savePending; }

async function persist(opts = {}) {
savePending = false;
// Compare-before-write: nothing changed since the last save/load, so no write, no dirty marker, no push. Not for
// remote adopt/merge (notify:false) or the merge retry, which must always write.
// The document is serialised ONCE per save, key by key; the same map is the "unchanged?" test, the new merge base
// and the change-notification baseline (it used to be three separate whole-document passes).
let sigs = null;
if (opts.notify !== false && !opts.retries && persistedSigs !== null) {
try {
sigs = docSignatures(data);
if (signaturesEqual(sigs, persistedSigs)) return;
} catch (e) { sigs = null; /* fall through and save */ }
}
const revBefore = knownRev;
try {
const onDiskRev = (await kvGet(REV_KEY)) || 0;
if (onDiskRev > knownRev) {
const onDiskData = await kvGet(DATA_KEY);
// Another tab or window on this origin saved since this session last looked. Throwing this session's edit
// away loses it silently (a projection that finished a minute ago simply vanished), so merge it three ways
// instead: what this session last saw on disk (base), what it holds now (ours), what is on disk now (theirs).
let kept = false;
if (persistedSigs && onDiskData && (opts.retries || 0) < 3) {
try {
const { merged, conflicts } = mergeDocuments(JSON.parse(persistedBaseText()), data, onDiskData, ['tickerCache', 'airbnbSyncStatus', 'airbnbCleanerSyncStatus', 'siteHealth', 'heatingReading', 'climateReading']);
console.warn(`Disk revision ${onDiskRev} is newer than this session's ${knownRev}: merged this session's edits into it${conflicts.length ? ` (the disk copy won on ${conflicts.join(', ')})` : ''}.`);
data = merged; kept = true;
} catch (e) { kept = false; }
}
if (!kept) {
console.warn(`Refusing to overwrite: disk revision ${onDiskRev} is newer than this session's ${knownRev}. Reloading instead of saving.`);
data = onDiskData;
}
migrate();
knownRev = onDiskRev;
if (kept) {
// Save the merged document (the revision now matches), then redraw everything: it may include the other tab's changes.
const saved = await persist({ ...opts, retries: (opts.retries || 0) + 1 });
onExternalUpdate();
return saved;
}
persistedSigs = docSignatures(data);
onSaveStatus('conflict');
notifyDataChanged({ fire: false }, persistedSigs);
onExternalUpdate();
return false; // this tab's version was not saved
}
knownRev = onDiskRev + 1;
// The new base must describe what is written below, so take it now, synchronously before the write: one taken
// after the awaits below would also cover an edit made while they ran, which is then not on disk, and the save
// that edit queued would find "nothing changed" and never write it (or mark it dirty, or push it).
if (!sigs) { try { sigs = docSignatures(data); } catch (e) { sigs = null; } }
// A local edit (anything but a remote adopt/merge, which passes notify:false)
// marks the document dirty in the SAME transaction as the data, so a reload
// or the service worker can never see the edit without the marker.
if (opts.notify !== false) {
await kvSetMany([[SYNC_DIRTY_KEY, `${Date.now()}.${Math.random().toString(36).slice(2, 8)}`], [DATA_KEY, data]]);
} else {
await kvSet(DATA_KEY, data);
}
await kvSet(REV_KEY, knownRev);
persistedSigs = sigs || docSignatures(data);
onSaveStatus('ok');
notifyDataChanged({ fire: !opts.silentDispatch }, persistedSigs);
if (opts.notify !== false) fireLocalChange();
} catch (e) {
onSaveStatus('error');
if (knownRev > revBefore) knownRev = revBefore; // not written, so another tab may still take that number
return false; // for callers that must not go on as if it were saved
}
}

// Another tab or window of the app on this device shares this one's storage,
// including how far it has read from the record store, but not its memory. A
// tab left open in the background holds old records next to a newer reading
// position, and would send them back over the newer ones, or report records it
// never loaded as deleted. So: take in what the other tab saved, first.
async function catchUpWithDisk() {
const rev = (await kvGet(REV_KEY)) || 0; // read before the data: if another save lands between, the next run takes it
if (rev <= knownRev) return false;
const disk = await kvGet(DATA_KEY);
if (!disk) return false;
let mine = true;
try { mine = persistedSigs === null || !signaturesEqual(docSignatures(data), persistedSigs); } catch (e) { mine = true; }
if (mine) return (await flushSave()) !== false; // persist() merges this tab's edits with the disk copy
data = disk;
migrate();
knownRev = rev;
persistedSigs = docSignatures(data);
notifyDataChanged({ fire: false }, persistedSigs);
onExternalUpdate();
return true;
}

function queueSave() {
savePending = true;
clearTimeout(saveTimer);
saveTimer = setTimeout(persist, 250);
}

// Bypasses the debounce and saves immediately. app.js calls this on
// visibilitychange/pagehide so a pending edit isn't silently lost if the
// tab is closed, refreshed, or backgrounded inside the 250ms debounce
// window — the normal debounce alone can't protect against that, since a
// page teardown cancels the pending setTimeout before it fires.
function flushSave() {
clearTimeout(saveTimer);
return persist();
}

let localSettingsCache = null;
// Every setLocalSetting() call does a read-modify-write of the whole
// record. Two calls for two different keys (e.g. typing the API key while
// a background Google reconnect concurrently sets `googleConnected`) can
// interleave: both read the same starting point, then whichever write
// lands second overwrites the other's change with a value that never saw
// it. Chaining every write through this one promise forces them to run one
// at a time, so each read always reflects every write queued before it.
let settingsQueue = Promise.resolve();

async function getLocalSettings() {
if (localSettingsCache) return localSettingsCache;
const s = await kvGet(LOCAL_SETTINGS_KEY);
localSettingsCache = s || { anthropicApiKey: '' };
return localSettingsCache;
}

function setLocalSetting(key, value) {
settingsQueue = settingsQueue.then(async () => {
const s = await getLocalSettings();
s[key] = value;
localSettingsCache = s;
await kvSet(LOCAL_SETTINGS_KEY, s);
});
// Told after the write has landed, so a listener reading the settings sees it.
settingsQueue.then(() => localSettingHandlers.forEach((fn) => { try { fn(key); } catch (e) { /* a listener must never break a save */ } }));
return settingsQueue;
}
const localSettingHandlers = [];
function setLocalSettingHandler(fn) { localSettingHandlers.push(fn); }

function computeStreak(completions) {
let streak = 0;
// Today not ticked yet is not a broken streak: count back from yesterday.
for (let i = completions[daysAgoStr(0)] ? 0 : 1; i < 60; i++) {
const d = daysAgoStr(i);
if (completions[d]) streak++;
else break;
}
return streak;
}

// An age typed in once is only true on the day you typed it — a year later
// the record quietly understates them. So `age` is stored with `ageAsOf`,
// the date it was correct on, and the current age is derived. An exact `dob`
// beats both when you know it.
//
// Returns null when there's nothing to work from, otherwise
// {value, exact, drifted}: `exact` when computed from a real date of birth,
// `drifted` when the stored number has been adjusted for elapsed years.
function currentAge(conn) {
const today = new Date();
if (conn.dob) {
const born = new Date(conn.dob);
if (!isNaN(born)) {
let years = today.getFullYear() - born.getFullYear();
// Not had their birthday yet this year.
const beforeBirthday = today.getMonth() < born.getMonth()
|| (today.getMonth() === born.getMonth() && today.getDate() < born.getDate());
if (beforeBirthday) years -= 1;
if (years >= 0 && years < 130) return { value: years, exact: true, drifted: false };
}
}
const base = parseInt(conn.age, 10);
if (!Number.isFinite(base)) return null;
if (!conn.ageAsOf) return { value: base, exact: false, drifted: false };
const asOf = new Date(conn.ageAsOf);
if (isNaN(asOf)) return { value: base, exact: false, drifted: false };
let years = today.getFullYear() - asOf.getFullYear();
const beforeAnniversary = today.getMonth() < asOf.getMonth()
|| (today.getMonth() === asOf.getMonth() && today.getDate() < asOf.getDate());
if (beforeAnniversary) years -= 1;
years = Math.max(0, years);
return { value: base + years, exact: false, drifted: years > 0 };
}

// "31" when it's from a date of birth, "~31" when it's an estimate carried
// forward — the tilde is the honest signal that it could be a year out.
function displayAge(conn) {
const age = currentAge(conn);
if (!age) return '';
return age.exact ? String(age.value) : `~${age.value}`;
}

// Photo coverage as a small set of buckets rather than a raw count — the
// point is spotting what needs attention ("who has only the one thumbnail
// from an import?"), and a chip per exact count would fragment that into
// dozens of groups of one.
function photoCoverage(conn) {
const n = (conn.photoIds || []).length;
if (n === 0) return 'No photos';
if (n === 1) return 'One photo only';
if (n <= 5) return '2–5 photos';
return '6+ photos';
}

// Which external photo links a connection has. Multi-valued, so someone can
// appear under several, and the "None" chip catches everyone with no link at
// all — which is usually the list you actually want to work through.
function photoLinkLabels(conn) {
const out = [];
if ((conn.photoAlbums || []).length) out.push('Album link');
if (String(conn.photosPersonUrl || '').trim()) out.push('Person link');
if (String(conn.driveLink || '').trim()) out.push('Drive link');
return out;
}

// Averages whichever of a connection's detailed ratings have actually been
// given a value — an unrated category is "not yet rated", not "rated 0",
// so it's excluded rather than dragging the average down. Returns null
// (not 0) when nothing has been rated at all, so callers can tell "rated
// low" from "not rated" apart rather than treating them the same.
// `categories` defaults to Connections' own list so every existing call
// site keeps working unchanged; Recipes passes data.recipeRatingCategories
// instead, since it's a different axis rated on the same mechanism.
function averageRating(entity, categories) {
const cats = categories || data.ratingCategories || [];
const values = cats.map((c) => (entity.ratings && entity.ratings[c.field]) || 0).filter((v) => v > 0);
if (values.length === 0) return null;
return { value: values.reduce((a, b) => a + b, 0) / values.length, count: values.length };
}

// A rough 0–1 completeness score, for sorting "who still needs filling in"
// to the top. Deliberately a curated set rather than every field — niche
// optional ones (a full address, a Drive link) would make completeness
// feel unfairly punishing for someone who's otherwise well-tracked.
const COMPLETENESS_CHECKS = [
(c) => !!String(c.age || '').trim(),
(c) => (c.location || []).length > 0,
(c) => !!String(c.job || '').trim(),
(c) => !!String(c.height || '').trim(),
(c) => !!String(c.education || '').trim(),
(c) => !!String(c.phone || '').trim(),
(c) => !!String(c.email || '').trim(),
(c) => !!String(c.notes || '').trim(),
(c) => (c.photoIds || []).length > 0,
(c) => (c.photoAlbums || []).length > 0,
(c) => !!averageRating(c),
(c) => c.contactStatus === 'linked',
];
function completeness(conn) {
const hits = COMPLETENESS_CHECKS.filter((check) => check(conn)).length;
return hits / COMPLETENESS_CHECKS.length;
}

// Shared "when did I last run this import, and how much did it cover"
// tracker for every import panel (Tinder snippet, WhatsApp, Telegram,
// screenshot imports, Photo Scan, Google Photos albums) -- one small
// keyed object rather than a bespoke field per importer, same pattern as
// calendarStatus above. `scope` is a free-text hint ("since 2026-08-01",
// "full history") since only the caller knows what kind of run it was;
// omit it for importers that don't have a meaningful notion of scope.
function recordImportRun(key, info) {
if (!data.importStatus) data.importStatus = {};
data.importStatus[key] = {
lastRunAt: new Date().toISOString(),
scope: (info && info.scope) || '',
count: info && typeof info.count === 'number' ? info.count : null,
};
queueSave();
// The Import data summary (manualimport.js renderImportRuns) listens for this.
try { document.dispatchEvent(new CustomEvent('import-run', { detail: { key } })); } catch (e) { /* no DOM (tests) */ }
}

function importStatusLine(key) {
const s = data.importStatus && data.importStatus[key];
if (!s || !s.lastRunAt) return '';
const when = new Date(s.lastRunAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const days = Math.floor((Date.now() - new Date(s.lastRunAt).getTime()) / 86400000);
const ago = days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
const parts = [s.scope, typeof s.count === 'number' ? `${s.count} item${s.count === 1 ? '' : 's'}` : ''].filter(Boolean);
return `Last run: ${when} (${ago})${parts.length ? ' — ' + parts.join(', ') : ''}`;
}

// A plan already made ("Planning to meet"/"Planning to call") is
// time-sensitive on its own terms — whether you follow through matters
// regardless of how highly you happen to have starred this person — so it
// overrides the usual priority-scaled slack with a short fixed one instead
// of just nudging it slightly. Feeds both the default connections sort and
// the nudge pool from the same formula, so a bump here shows up in both
// places without them drifting out of sync with each other.
const URGENT_STAGES = new Set(['Planning to meet', 'Planning to call']);

// Higher priority = less slack before a "reach out" nudge appears. A
// per-stage override (set in the Connections panel) always wins -- it's the
// only way to quiet a stage that's stuck (e.g. old "Matched" entries that
// never progressed and never got manually marked Faded) without touching
// every connection in it individually.
function reachOutThreshold(priority, stage) {
const override = data.reachOutStageDays[stage];
if (typeof override === 'number' && override >= 0) return override;
if (URGENT_STAGES.has(stage)) return 2;
return 12 - (priority || 0) * 2; // priority 5 -> 2 days, priority 1 -> 10 days
}

function isDormantStage(stage) {
// 'Backlog review' deliberately excluded -- it's an active triage bucket
// (see connections.js's "Backlog review 180+" bulk-move button), not a
// resolved outcome like these four.
return stage === 'Faded' || stage === 'Archived' || stage === 'FriendZone' || stage === 'Got Away';
}

// Orthogonal to stage, not a replacement for it — someone mid-conversation
// or already met once doesn't lose that progress just because she's now out
// of normal reach-out rotation. Standby has no end date (a foreign-city
// match not worth nagging about unless/until travel lines up — cleared
// manually, or later by trip-date matching); Travelling auto-expires so a
// forgotten pause doesn't silently suppress nudges forever.
function isTravelPaused(conn) {
if (conn.travelStatus === 'standby') return true;
if (conn.travelStatus === 'travelling' && conn.travelUntil) return daysUntil(conn.travelUntil) >= 0;
return false;
}

// Distance is stored as a bucketed display string ("≤10mi/16km",
// "23mi/37km+" — see bucketDistance() in the console snippet), not a raw
// number, so a threshold rule needs the leading mile figure pulled back
// out rather than comparing the string directly.
function distanceMiles(distStr) {
const m = String(distStr || '').match(/(\d+(?:\.\d+)?)\s*mi/);
return m ? parseFloat(m[1]) : null;
}

// Height is stored as "170cm / 5'7"" (see formatHeight() in the console
// snippet) — the cm figure is always present and already rounded, so it's
// the cleaner unit to compare on rather than re-deriving feet/inches and
// risking a second rounding step.
function heightCm(heightStr) {
const m = String(heightStr || '').match(/(\d+)\s*cm/);
return m ? parseInt(m[1], 10) : null;
}

// Every field a flag rule can target, normalised to the same shape
// regardless of whether the underlying connection field is a single
// string (education, job) or an array (the TAG_FIELDS chip lists) — a
// value-list rule always compares against an array, a threshold rule
// always compares against a number, so the matching logic itself never
// needs to know which kind of field it's looking at.
const FLAG_FIELD_DEFS = [
{ field: 'distance', label: 'Distance (miles)', kind: 'number', getValue: (c) => distanceMiles(c.distance) },
{ field: 'age', label: 'Age', kind: 'number', getValue: (c) => { const a = currentAge(c); return a ? a.value : null; } },
{ field: 'education', label: 'Education', kind: 'text', getValue: (c) => (c.education ? [c.education] : []) },
{ field: 'height', label: 'Height (cm)', kind: 'number', getValue: (c) => heightCm(c.height) },
{ field: 'job', label: 'Job', kind: 'text', getValue: (c) => (c.job ? [c.job] : []) },
{ field: 'kids', label: 'Family plans', kind: 'text', getValue: (c) => (c.kids ? [c.kids] : []) },
{ field: 'drinking', label: 'Drinking', kind: 'text', getValue: (c) => (c.drinking ? [c.drinking] : []) },
{ field: 'smoking', label: 'Smoking', kind: 'text', getValue: (c) => (c.smoking ? [c.smoking] : []) },
{ field: 'stage', label: 'Stage', kind: 'text', getValue: (c) => (c.stage ? [c.stage] : []) },
// City's own entry comes from this spread now that it's a TAG_FIELDS
// member (multi-value) rather than a hand-written scalar getValue here.
...TAG_FIELDS.map((t) => ({ field: t.field, label: t.label, kind: 'text', getValue: (c) => c[t.field] || [] })),
];

// A threshold rule needs BOTH bounds set to produce an amber band (the
// gap between them) — one bound alone just flags what it flags and stays
// silent otherwise, rather than guessing where an unset boundary should be.
// Four independent optional bounds rather than a fixed "small is good"
// shape, so the same rule engine covers both directions a threshold can
// run: Distance is greenMax (green if <=) + redMin (red if >=) -- short
// is good. Height is the opposite -- tall is good -- so it's greenMin
// (green if >=) + redMax (red if <=). Whichever bounds are actually set
// on a given rule define its range; unset ones just don't constrain it.
function thresholdColor(rule, value) {
if (value === null || value === undefined || !Number.isFinite(value)) return null;
const hasGreen = Number.isFinite(rule.greenMin) || Number.isFinite(rule.greenMax);
const inGreen = hasGreen
&& (!Number.isFinite(rule.greenMin) || value >= rule.greenMin)
&& (!Number.isFinite(rule.greenMax) || value <= rule.greenMax);
if (inGreen) return 'green';
const hasRed = Number.isFinite(rule.redMin) || Number.isFinite(rule.redMax);
const inRed = hasRed
&& (!Number.isFinite(rule.redMin) || value >= rule.redMin)
&& (!Number.isFinite(rule.redMax) || value <= rule.redMax);
if (inRed) return 'red';
if (hasGreen && hasRed) return 'amber';
return null;
}

// Tinder itself appends " (shared)" to an interest it says you both have
// (see the console snippet) — stripped before comparing so a rule listing
// "Hiking" matches both a bare "Hiking" someone typed and the scraped
// "Hiking (shared)", rather than treating them as unrelated strings.
function stripSharedSuffix(v) {
return String(v || '').replace(/\s*\(shared\)\s*$/i, '').trim();
}

// One row per platform a connection has actually been found on, replacing
// the old single `profileName` scalar (which had no way to hold "Tinder
// called her Kat23, Bumble called her Katya" at once). Fill-gaps merge,
// same rule as applyCandidateUpdate()'s scalar setters -- a value already
// recorded outranks a re-scrape, never silently overwritten. `matchId` is
// the platform's own identifier where one exists (Tinder's match id,
// Telegram's chat id); left blank for sources that don't have one.
// Confirmed live as a real bug: the old match rule ("same platform + a
// row with no matchId recorded yet") could pick up ANY blank-matchId
// row on that platform, not necessarily one for the SAME handle -- a
// re-match under a brand new profile name could silently attach its
// matchId to an older, differently-named row instead of getting its
// own, leaving that new handle with no matchId recorded anywhere and
// no way for a later re-scrape to recognise it via matchId. Matching
// now prefers, in order: (1) an exact matchId match -- a re-scrape of
// the exact same match, handle may have changed; (2) an exact handle
// match on this platform -- the same profile name seen before, matchId
// newly available this time; (3) only as a last resort, a row that's
// COMPLETELY empty (no handle AND no matchId) -- never a row that
// already names someone else.
// Returns the row it found or created -- callers that need to write a
// per-thread chatLog onto the exact right identity (see mergeChatLog)
// need this back, not just the side effect.
function upsertIdentity(conn, { platform, handle = '', matchId = '' }) {
const h = String(handle || '').trim();
const m = String(matchId || '').trim();
if (!platform || (!h && !m)) return null;
if (!Array.isArray(conn.identities)) conn.identities = [];
let row = m ? conn.identities.find((r) => r.platform === platform && r.matchId === m) : null;
if (!row && h) row = conn.identities.find((r) => r.platform === platform && r.handle === h);
if (!row) row = conn.identities.find((r) => r.platform === platform && !r.handle && !r.matchId);
if (row) {
if (!String(row.handle || '').trim() && h) row.handle = h;
if (!String(row.matchId || '').trim() && m) row.matchId = m;
} else {
row = { id: uid(), platform, handle: h, matchId: m, chatLog: '' };
conn.identities.push(row);
}
return row;
}

// Centralizes the "only overwrite if the new text is genuinely longer"
// growth heuristic that used to be hand-rolled, three near-identical
// times, across tinderimport.js/whatsappimport.js/telegramimport.js --
// each guarding a DIRECT scalar overwrite of a connection-level field
// shared by every thread on that platform. Now it guards a write onto
// one specific identity row (see upsertIdentity), so a distinct thread
// (a different match id, a different WhatsApp/Telegram chat) never
// touches another thread's own chatLog at all, regardless of which is
// longer -- this only ever compares a thread against its OWN prior text.
function mergeChatLog(row, newText) {
if (!row) return false;
const oldCount = String(row.chatLog || '').split('\n').filter(Boolean).length;
const newCount = String(newText || '').split('\n').filter(Boolean).length;
if (newCount > oldCount) { row.chatLog = newText; return true; }
return false;
}

// Every Tinder match id this connection is already known by -- there can
// be several (a genuine re-match under a new profile after unmatching
// gets its own id each time), not just the single legacy tinderMatchId
// scalar (which only ever holds whichever one was recorded FIRST and is
// never overwritten once set -- see its own comment). Anything that
// needs to recognise "have I already seen this exact Tinder match
// before" (the known-match-id fast path, the name-candidate conflict
// check) needs the FULL set, or a connection's 2nd/3rd+ re-match can
// never be recognised this way at all -- confirmed live as the actual
// cause of a real, reproducible failure.
function tinderMatchIds(c) {
const ids = new Set();
if (c.tinderMatchId) ids.add(c.tinderMatchId);
(c.identities || []).forEach((r) => { if (r.platform === 'Tinder' && r.matchId) ids.add(r.matchId); });
return ids;
}

function valueListColor(rule, values) {
const norm = (values || []).map((v) => stripSharedSuffix(v).toLowerCase());
if (!norm.length) return null;
const has = (list) => (list || []).some((x) => norm.includes(stripSharedSuffix(x).toLowerCase()));
if (has(rule.red)) return 'red';
if (has(rule.amber)) return 'amber';
if (has(rule.green)) return 'green';
return null;
}

// Single-value convenience wrapper around valueListColor, for coloring one
// tag/chip/value at a time (Overview chips, the tag-chip editor) rather
// than a whole connection's array. Finds the field's rule itself so
// callers don't need to look it up.
function valueColorForField(rules, field, value) {
const rule = (rules || []).find((r) => r.field === field);
if (!rule || !value) return null;
return valueListColor(rule, [value]);
}

// Every rule that matched, plus the worst colour among them (red beats
// amber beats green) as the one dot a connection row actually shows — a
// single red flag shouldn't get visually buried under three green ones.
function computeFlags(conn, rules) {
const hits = [];
(rules || []).forEach((rule) => {
const def = FLAG_FIELD_DEFS.find((d) => d.field === rule.field);
if (!def) return;
const color = def.kind === 'number' ? thresholdColor(rule, def.getValue(conn)) : valueListColor(rule, def.getValue(conn));
if (color) hits.push({ ruleId: rule.id, field: rule.field, label: def.label, color });
});
const worst = hits.some((h) => h.color === 'red') ? 'red' : hits.some((h) => h.color === 'amber') ? 'amber' : hits.some((h) => h.color === 'green') ? 'green' : null;
return { hits, worst };
}

const ACTIONS = ['Contact now', 'Set up date', 'Clean up data', 'Confirm faded', 'Retry in future'];

// A first-pass heuristic, not a settled formula -- combines stage,
// dormancy, data completeness, and the red/amber/green flags into one
// suggested next step, recomputed fresh every time rather than stored
// (same "suggestion, not silent" spirit as suggestedStage() in the
// Tinder importer). The priority order below is a starting point worth
// reacting to and adjusting, not a claim that it's definitely right.
function suggestedAction(conn, rules) {
if (isDormantStage(conn.stage)) return null; // already resolved, nothing to suggest
if (isTravelPaused(conn)) return null; // deliberately out of reach-out rotation for now
const since = conn.lastContact ? daysSince(conn.lastContact) : null;
const threshold = reachOutThreshold(conn.priority, conn.stage);
if (since !== null && since > threshold * 3) return 'Confirm faded';
if (URGENT_STAGES.has(conn.stage)) return 'Set up date'; // already committed to a plan
if (completeness(conn) < 0.4) return 'Clean up data';
if (since === null) return 'Contact now';
if (since > threshold) return 'Retry in future';
return null; // nothing pressing right now
}

// Deterministic, per-connection conversation prompts -- for a personality
// that tends not to ask enough questions, a short list of "things worth
// asking or checking" doubles as a data-completeness pass (empty City,
// empty Family plans) and a "is this actually still going" check, all
// cheap enough to run over every connection with no AI call. A starting
// set, not exhaustive.
function suggestedQuestions(conn) {
if (isDormantStage(conn.stage)) return [];
if (isTravelPaused(conn)) return []; // 144 days is expected, not a red flag, while she's out of rotation
const out = [];
const since = conn.lastContact ? daysSince(conn.lastContact) : null;
const threshold = reachOutThreshold(conn.priority, conn.stage);
if (since !== null && since > threshold * 3) {
out.push('Still active? Message to check — archive if no reply.');
}
if (!(conn.location || []).length) {
out.push('Where do they live? Ask rather than assume.');
}
if (!(conn.nationality || []).length) {
out.push("What's their nationality? Ask rather than assume.");
}
// Only once there's an actual transcript -- asking about kids on a bare
// "Matched" with nothing said yet is premature. Any of the three chat
// fields (populated only once an import found real messages, on whichever
// app the conversation happened) is a more reliable signal for "a real
// conversation has happened" than stage alone, and avoids importing
// STAGE_RANK from connections.js (circular dependency).
const hasAnyChat = (conn.identities || []).some((r) => String(r.chatLog || '').trim());
if (!String(conn.kids || '').trim() && hasAnyChat) {
out.push('Ask whether they have kids, or want them.');
}
if ((conn.interests || []).length && !(conn.dateEvents || []).length) {
out.push(`Mentioned interests (${conn.interests.slice(0, 3).join(', ')}) — worth turning into a date idea?`);
}
return out;
}

// `snapshotText` is a JSON copy captured earlier (js/backupgate.js holds one
// while the user decides); without it the live document is written.
async function exportBackup(snapshotText) {
const blob = new Blob([snapshotText || JSON.stringify(data, null, 2)], { type: 'application/json' });
const url = URL.createObjectURL(blob);
const a = document.createElement('a');
a.href = url;
a.download = `dashboard-backup-${todayStr()}.json`;
document.body.appendChild(a);
a.click();
document.body.removeChild(a);
URL.revokeObjectURL(url);
}

// Shared by "import a backup file" and "pull from OneDrive" — both are
// "replace local data with this external document" operations that need
// the same defaults-filling and persistence.
// `persist: false` normalises the document in memory without writing it: the
// sync merge uses it to read the server's copy, so disk keeps this device's
// own copy until the merged result is written (an interrupted merge then
// loses nothing).
async function replaceData(parsed, opts = {}) {
const base = blankData();
data = Object.assign({}, base, parsed);
migrate();
if (opts.persist === false) return;
// Every caller re-renders everything itself afterwards, so skip the per-key dispatch.
await persist({ notify: opts.fromRemote !== true, silentDispatch: true });
}

// Anything but a real backup (a store backup, some other JSON, an empty
// object) would blank the app, and then every other device.
async function importBackup(file) {
const text = await file.text();
const parsed = JSON.parse(text);
if (parsed && parsed.kind === 'dashboard-store-backup') throw new Error('That is a record store backup. Use "Restore from a store backup" under Record store instead. Nothing was changed.');
if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.connections) || !Array.isArray(parsed.tasks)) {
throw new Error("That file isn't a dashboard backup. Nothing was changed.");
}
await takeCopy('Before importing a backup', data);
await replaceData(parsed);
}

export {
data, docSignatures, joinSignatures, sampleData, loadData, migrate, persist, queueSave, flushSave, hasPendingSave, catchUpWithDisk, setSaveStatusHandler,
setExternalUpdateHandler, setLocalChangeHandler, onDataChange, baselineDataSignatures, getLocalSettings, setLocalSetting, setLocalSettingHandler, computeStreak, reachOutThreshold,
isDormantStage, currentAge, displayAge, photoCoverage, photoLinkLabels, averageRating, completeness,
exportBackup, importBackup, replaceData, DATA_KEY, SYNC_DIRTY_KEY, TAG_FIELDS, SENSITIVE_BLOCKS, whatSheHas, unheldInventory, whoFits, inventorySets, incompleteCoreSets, whoFitsSet, interestNote, SIZE_GROUPS, sizeGroupFor, SET_CORE_GROUPS, DEFAULT_PREFS, blankInventoryItem, blankApOrder, blankLoan, blankSetCompletionFind, blankBookItem,
MAIL_SEARCH_KINDS, mailSearchLabel, blankMailSearch, blankMailTopic, blankMailRule, blankMailDismissal, blankSubscriptionLead, blankSubscriptionScanRule,
TASK_BUCKETS, DEFAULT_TASK_CONTEXTS, SHOPPING_CONTEXTS, blankTask, blankCaptureBatch, blankPendingImport, blankConnection, blankTelegramThread, blankReadingItem, blankCaptureDraft, blankJob, blankMediaItem, MEDIA_KINDS, MEDIA_STATUSES, blankMediaRecSource, blankMediaRecCandidate,
blankPriceLedgerEntry, blankHotelPrice, blankTrip, blankTripLeg, LEG_KINDS, LEG_FIELD_DEFS, LEG_SOFT_FIELDS, LEG_FIELD_LABELS, LEG_STATUSES, LEG_STATUS_LABELS, LEG_DATE_FIELDS, STAY_TYPE_SUGGESTIONS,
blankLeaveYear, blankCatSittingVisit, blankClaudeApiSpend, blankClaudeSubscriptionUsage, blankAgentInboxEntry,
blankPackingItem, blankPackingModule, blankTripPacking, blankPackingListItem, PACKING_DURATION_TIERS, packingDurationTier, DEFAULT_PACKING_MODULES,
blankMarriottAvailability, pruneMarriottAvailability,
blankLoyaltyProgram, blankLoyaltyBalance, blankVoucher,
blankPlannerEntry, blankPlannerActivity,
blankAirbnbListing, blankAirbnbReservation, blankBookingRequest, mergeEvaluatorCopies, blankBookingProjection, blankAirbnbEarning, blankAirbnbKey, blankAirbnbKeyAssignment, blankWifiDevice, blankWifiVisit, KEY_CUSTODIAN_TYPES, blankFinanceAccount, SCHOOL_CALENDAR_SITES,
CONTACT_STATUS_LABELS, CONTACT_MATCH_MIN_STAGE,
DEFAULT_RATING_CATEGORIES, slugifyField, DEFAULT_RECIPE_RATING_CATEGORIES,
FLAG_FIELD_DEFS, DEFAULT_FLAG_RULES, computeFlags, valueColorForField, stripSharedSuffix, suggestedAction, suggestedQuestions, isTravelPaused, ACTIONS, distanceMiles, heightCm,
recordImportRun, importStatusLine, upsertIdentity, tinderMatchIds, mergeChatLog,
};

// `data` above is exported by binding, but ES module live-bindings only
// reflect *reassignments* the module itself makes (data = ...), not fields
// mutated from outside — that part works fine, since callers mutate the
// object's fields (data.habits.push(...)) rather than reassigning `data`.
