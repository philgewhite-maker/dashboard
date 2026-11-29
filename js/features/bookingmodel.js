// The booking evaluator's engine: should this booking request be accepted?
//
// It compares two futures over a window of nights around the request:
//   accept: the request's payout (allowing for it being cancelled, late or early), plus
//           whatever bookings still arrive for the nights left free either side of it;
//   reject: whatever bookings arrive for the whole free window.
// Both count cleaning (a day's clean shared between the rooms turned over that day),
// changeover hassle, and what an empty night is worth to you (a second room empty the same
// night counts for less). Future bookings are simulated: booking requests arrive for each
// check-in date at a rate that follows London's season (Inside Airbnb), scaled to the requests
// each room has drawn for the dates and stay lengths that were open to request (see demandFor),
// with your lead times, stay lengths and weekday mix
// (each blended with a starting assumption from Settings -> Booking evaluator). Every run
// uses the same random arrivals for accept and reject, so the difference between them is
// stable even when each total is uncertain.
//
// The simulated host accepts each simulated request by a fixed rule (it fits, meets the
// minimum stay or exactly fills a gap, and leaves no gap shorter than the minimum stay unless
// it arrives within 7 days). No simulated request gets its own accept/reject analysis, so the
// cost is linear in the window length. The rule is simpler than your judgement, so the
// reject future is slightly undervalued: a mild lean towards accepting.
//
// Pure: no DOM. evaluate() takes a context (buildContext() reads the live data; selfTest()
// builds made-up ones).
//
// ---- Model v7 (the live model; v6 is frozen in bookingmodel-v6.js, for the selfTest and backtests only) ----------
// v7 changes one thing from v6: how a simulated guest responds to price. v6 applied a single `elasticity` (1.5) to the
// discount factor only. In v7 a guest responds to the ALL-IN price per night, in RECEIVED money (after all Airbnb fees,
// like every income figure the model learns from; no guest or host fee is modelled): the nightly price after the
// short-notice, length and any extra discount, plus the cleaning fee spread over the nights (guestprice.js
// allInGuestPrice). The elasticity is a prior by room type (en-suite / shared bathroom), month of stay and short notice
// (guestprice.js elasticityFor, Settings -> Booking evaluator), unsourced, to be replaced by fits from the price ledger.
// The cleaning fees and room types are per Airbnb listing in the same settings (LISTED fees, scaled to received money
// per room, see receivedCleaningFees). See "Guest response (v7)" below for the maths.
// Reference price: solved per room, check-in date and stay length so that, at the stored settings (today's discounts
// and cleaning fees) and the room's own stay-length and lead-time curves, the expected bookings equal v6's. So the
// demand LEVEL and stay-length mix are v6's; what differs is how demand moves when a discount, a cleaning fee or a
// what-if changes, by lead time, stay length (cleaning fee per night), room type and season. Everything else
// (calibration, demand level, income) is v6's.
// Random seeds are built as v6's were (SEED_VERSION 6, and the guestPrice / elasticityPrior settings left out), so a
// v6/v7 difference comes from the model, not reshuffled randomness, and editing a cleaning fee or the prior does not
// reshuffle the draws (the streams still part once a draw differs).
// ---- Model v8 -------------------------------------------------------------------------------------------------------
// v8 changes one thing from v7: an n-night stay's nightly price in the all-in guest price is the mean of its own nights'
// base prices (basePrice, as nightBreakdown's list price shows), not the check-in night's for the whole stay. A stay over
// a weekend or into a dearer month is dearer to the guest. The per-length reference is solved on the same basis, so the
// demand level at today's settings is still v6's for every check-in date and stay length; what moves is the relative
// weight of the cleaning fee and discounts in a stay's all-in price (and so the response to a change in them), and with
// it the largest multiplier B and so the random draws. Seeds are unchanged (SEED_VERSION 6).
// ---- Model v9 (CANDIDATE: loaded only by backtests and its own selfTest; the app runs bookingmodel.js v8) ------------
// v9 changes one thing from v8: where the hotel basket (hotelbasket.js, PRICING-PLAN.md F) gives a reference for a
// check-in date, the guest's all-in price is set against the MARKET instead of against the room's own base price, so a
// change to the nightly rate itself now moves demand (by the elasticity) when the market does not move with it.
//   ref9_n(c) = ref8_n(c) x rho x M_n(c) / P_n(c)
// ref8_n: v8's per-length reference (solved at the stored settings so the level is v6's). P_n: the stay's mean nightly
// base price (v8's nightlyOf[n]). M_n: the mean basket median over the same nights. ref8_n / P_n is a pure
// discount/cleaning-fee structure factor (exactly price-free with no cleaning fee), so ref9 no longer follows the
// room's own price: rho x M_n stands where P_n stood. rho is the room's "relative-to-market" ratio (nightly price /
// basket), one per cell = month of check-in x weekday of check-in x stay length (see marketRhoDetail for why):
//   no-shift (default): rho0 solved per cell so that, at this context's prices and the stored settings, the expected
//     bookings over the cell's covered check-in dates (next MARKET_HORIZON_DAYS, lead curve uncut) equal v8's. So the
//     level and the learnt season, weekday and stay-length mixes stand at today's prices; what the market adds is
//     date-specific (a dear or cheap stretch for the hotels within a month) and, once held, the response to a price
//     change. With a basket that moves in proportion to the room's price, rho0 = P/M everywhere and v9 IS v8.
//   learnt: once >= MARKET_FIT_MIN past stays have a basket on their own nights (sampled no later than the night and no
//     later than ctx.today), every cell's rho = rho0 x (r_hist / r_today) ^ w, w = n / (n + MARKET_FIT_K): r_hist the
//     median of (stay's raw nightly on today's stage / basket on its nights), r_today the weekday-weighted geometric
//     mean of (P / M) over the covered future dates. Priced dearer against the market than your history: less demand.
//   held: ctx.marketRho = {roomKey: {cell: rho}} (marketRhoOf(baseline ctx)) freezes rho, which is how a nightly-rate
//     what-if must be run (otherwise the no-shift solve re-absorbs the change).
// Where there is no basket for a date (none sampled, fewer than 2 hotels, beyond the horizon, or every sample taken
// after ctx.today in a backtest), that date keeps the own-price reference. fitElasticity() (pure, not wired to settings)
// estimates a base elasticity per listing from the price ledger's changes and the requests that followed (see there).
// v9 also pools the demand level across the rooms (demandPool: a room's prior is the other rooms' pooled request rate,
// not its own occupancy-based start, once they have enough requests) and carries the fixes of the 16 Nov 2026 audit
// (js/features/bookingmodel-fixes.patch.md), each marked "audit finding N" where it is applied:
//   1. the reference is the request's own all-in price at the stored settings (mult = 1 at the baseline), so the
//      short-notice and length discounts are no longer counted in the learnt level AND again in the simulation;
//   2. the exposure grid skips the weeks of months with no stay and no ask, as the occupancy calibration already did;
//   3. a booking is credited the cleaning fee its guest paid (short-stay fee on a short stay), and the received
//      per-stay fee is the median of the fees of stays longer than the short-stay limit;
//   4. enquiries count at enquiryWeight in the level, month adjustment, lead-time fit and stage demand (as the doc said);
//   6. simulated bookings are cancelled at the learnt cancellation rate and their nights re-offered.
// So with no basket v9 is NOT v8 (v8.x builds were; the selfTest compares v9's own no-basket run instead).
import { data, DEFAULT_PREFS } from '../state.js';
import { todayStr } from '../utils.js';
import { eventOccurrences, eventNights, selfTestEventCalendar } from '../eventcalendar.js';
import { roomBlocks } from '../icsparse.js';
import { activeListingId } from '../roomowner.js';
import { collectStays } from './lettingoccupancy.js';
import { evaluatorRooms, roomSettings } from './bookingsettings.js';
import { MARKET_SEASON, MARKET_CREDIT, MARKET_PRICE_SEASON, MARKET_PRICE_RISE_PAST, MARKET_PRICE_CREDIT } from './marketdata.js';
import { allInGuestPrice, elasticityFor, demandMultiplier, guestPriceSettings, elasticitySettings, cleaningFeeFor, roomTypeOf } from './guestprice.js';
import * as v8model from './bookingmodel-v8.js'; // selfTest only: the pooling cases compare the level with v8's on the same records
import { basketReference, basketOfRoom, hotelPriceAt, HOTELS } from './hotelbasket.js';
import { priceBasisOf, normaliseBasis } from './pricebasis.js';

// v10 (29 Nov 2026): a step change in each room's demand level, tapered in over Settings' demand-step dates (flag step).
const MODEL_VERSION = 10;
// v9 attribution switches (backtest diagnostics; the app runs V9_DEFAULTS, the selfTest runs every switch on). Each one turns
// a v9 change back to v8's behaviour so a backtest can be run with the changes toggled one at a time and the move in
// each room's figures attributed: fix1 (own-price reference, audit 1), fix2 (unlisted months' weeks skipped, audit 2),
// fix3 (cleaning fee per booking, audit 3), fix4 (enquiries in the level, audit 4), fix6 (cancellations in
// projections, audit 6), pool (partial pooling of the level), market (the market reference). With every switch off
// the candidate is v8 exactly (selfTest 62). Set for a whole run with setV9Flags({ fix2: false }) (module-wide: the
// backtest harness builds its own contexts), or per context with ctx.v9flags = { fix2: false } (merged over the
// module's); flagsOf(ctx) is what the code reads. Not a setting: nothing here is read from the owner's data.
// Live defaults (owner approved 17 Nov 2026 after the per-fix backtest): pooling and simulated cancellations are OFF -
// pooling handed the Double most of the En-Suite's demand, and simulated cancellations pulled projections below what
// real cancellations did. setV9Flags('default') restores these; 'all' turns every switch on (the selfTest runs so).
// poolW (experimental, off in the app; only read when pool is on): the room's own evidence weight W_r in the pooling
// (demandPool) is its months ON OFFER (occ.months) instead of the booking-weighted occupancy evidence (sum of
// occ.byMonthW). Under the booking weight a room on offer but quiet reads as "little evidence" and is pulled hard
// towards the house rate (the backtest's Double took most of the En-Suite's demand); under poolW a quiet month on
// offer is full evidence that the room sits where its own occupancy says. Case 42 shows the difference.
// step (v10): a step change in each room's demand level, tapered in over a date range (demandFor). Off until backtested.
const V9_DEFAULTS = Object.freeze({ fix1: true, fix2: true, fix3: true, fix4: true, fix6: false, pool: false, poolW: false, market: true, step: true });
const V9_FLAGS = { ...V9_DEFAULTS };
const flagsOf = (ctx) => (ctx && ctx.v9flags ? { ...V9_FLAGS, ...ctx.v9flags } : V9_FLAGS);
function setV9Flags(partial) {
if (partial === 'default') Object.assign(V9_FLAGS, V9_DEFAULTS);
else if (partial === 'all') Object.keys(V9_FLAGS).forEach((k) => { if (k !== 'step') V9_FLAGS[k] = true; }); // 'all' = every v9 fix; v10's step is switched on its own
else if (partial === 'none') Object.keys(V9_FLAGS).forEach((k) => { V9_FLAGS[k] = false; });
else if (partial && typeof partial === 'object') Object.keys(partial).forEach((k) => { if (k in V9_FLAGS) V9_FLAGS[k] = !!partial[k]; });
return { ...V9_FLAGS };
}
// v9 market reference (see the header). Every figure here is an ASSUMPTION of this build, unsourced:
const MARKET_HORIZON_DAYS = 365; // the basket is used for check-ins up to this far ahead (the sampler's furthest point is 350 days)
const MARKET_FIT_MIN = 8; // past stays with a basket on their nights before the history ratio is used at all
const MARKET_FIT_K = 8; // pseudo-stays holding the ratio at the no-shift value (as STAGE_FIT_K)
// fitElasticity: also ASSUMPTIONS, unsourced.
const FIT_WINDOW_DAYS = 14; // days either side of a price change compared
const FIT_MIN_EVENTS = 5; // requests inside the windows before a listing gets a fit
const FIT_MAX_LOG_RATIO = Math.log(2); // a change of more than x2 or below x0.5 is taken as a data error or a closure, not a price test
const FIT_TAU_MIN = 0.25; // floor on the between-room spread of (fit - prior) used for the shrinkage
// The random seeds are built with v6's number, and without the settings v7 adds (guestPrice, elasticityPrior), so v6
// and v7 draw the same randomness for the same inputs, and editing those settings does not reshuffle the draws.
const SEED_VERSION = 6;
const seedSettings = (s) => { const { guestPrice, elasticityPrior, events, marketRisePct, ...rest } = s || {}; return rest; }; // eslint-disable-line no-unused-vars
// Rating stage (see listingStages) and the price calibration built on it. Every figure here is an assumption.
const LIVE_BEFORE_FIRST_ASK = 7; // a listing went live this many days before its first request or booking
const REVIEW_LAG_DAYS = 4; // a review is taken to appear this many days after checkout (the review's own date is not stored)
const NEW_STAGE_DAYS_PER_REVIEW = 15; // a listing still short of 3 reviews is taken to gain one every this many days
const UNDATED_BOOKING_LEAD = 14; // a short stay with no booking date: taken as booked this long before arrival
const LONG_LET_MIN_NIGHTS = 28; // a stay this long from outside Airbnb is a long let (buildContext)
const LONG_LET_LEAD_DAYS = 30; // a long let with no booking date: its nights are held from this long before it starts
const PRICE_HALF_LIFE_DAYS = 60; // a price sample counts half as much for every this many days since it was booked (180 before v907)
const PRICE_MONTH_K = 5; // pseudo-samples holding each month's price index at 1
// Price calibration switches (ctx.priceOpts overrides them, for the price backtest in modelbacktest.js).
// Chosen 19 Nov 2026 on the price backtest (priceBacktest, 18 monthly dates, 141 later bookings): mean |log error| 0.228
// with the v906 settings (no deseason, half-life 180, no market prior) -> 0.212 with these; neighbouring settings scored
// within 0.003, so the choice is not a lone spike. { deseason: false, iterate: 1, halfLife: 180, marketGamma: 0 } is v906.
const PRICE_MARKET_GAMMA = 0.3; // power on London's seasonal (stays) shape used as the month price index's prior
// interp (v912): the month index is read as a curve through the month midpoints (seasonPrice) instead of a step at each
// month boundary. Not backtested: the choice is the owner's (a step of up to ~20% overnight on the 1st is not how prices move).
const PRICE_OPTS_V906 = { deseason: false, iterate: 1, halfLife: 180, monthK: PRICE_MONTH_K, smooth: 0, marketGamma: 0, interp: false };
// priceSeason (v937): which market shape the month index is held towards: 'stays' (London's busy months, MARKET_SEASON,
// raised to marketGamma) or 'airroi' (London private-room prices, MARKET_PRICE_SEASON, raised to marketGamma; 1 = as is).
// pastRise (v937): the market's yearly price rise (as a fraction) taken out of past stays, so a stay a year ago counts
// at today's price level: x (1 + pastRise) ^ (years before today). 0 = off.
// futureRise: the yearly rise put on nights after today (basePrice); from Settings (marketRisePct), or set here to
// override it in a backtest. Off for any night whose price you've set.
// Chosen 27 Nov 2026 (v938), on the owner's call that a price curve beats a demand curve raised to a power: AirROI's
// price shape as is, and the past rise of MARKET_PRICE_RISE_PAST. On the price backtest (18 monthly dates, 138 later
// bookings, all with no future rise unless named) the choices could not be told apart: mean |log error| 0.210 for v937's
// settings, 0.215 for these, 0.216 with the 5% future rise; median 0.138, 0.137, 0.133; bias +3.0%, +2.2%, +3.3%.
// Half-lives of 120 and 180 days with the past rise scored 0.222 and 0.214. PRICE_OPTS_V937 keeps the old choice.
const PRICE_OPTS_V937 = { deseason: true, iterate: 3, halfLife: PRICE_HALF_LIFE_DAYS, monthK: PRICE_MONTH_K, smooth: 0, marketGamma: PRICE_MARKET_GAMMA, interp: true, priceSeason: 'stays', pastRise: 0 };
const PRICE_OPTS = { ...PRICE_OPTS_V937, marketGamma: 1, priceSeason: 'airroi', pastRise: MARKET_PRICE_RISE_PAST };
// Yearly events (Settings -> Booking evaluator -> Yearly events; see eventFactorsAt). A recurring event of at most
// EVENT_MAX_NIGHTS nights is one the price history already contains (its stays sit inside the month index), so its uplift
// is paired with an offset on the EVENT_OFFSET_DAYS either side that keeps the period's average where the history has it.
// A longer recurring one is season, left to the curve. Both figures are this build's choices, unsourced.
const EVENT_MAX_NIGHTS = 10;
const EVENT_OFFSET_DAYS = 14;
const STAGE_FIT_MIN = 4; // samples needed each side of a stage change before the listing's own before/after is read
const STAGE_FIT_WINDOW = 180; // days either side of the change that are compared (limits, but does not remove, the seasonal mix)
const STAGE_FIT_K = 8; // pseudo-samples holding a stage's price multiplier at its prior
const STAGE_DEMAND_MIN = 10; // requests needed in each stage, per room, before its own before/after request rate is read
const STAGE_DEMAND_K = 20; // pseudo-requests holding a stage's demand multiplier at its prior
// Priors for a stage against "rated" (3+ reviews, no superhost). The price ones are third-party figures with no source
// (ranges of -12% to -20% and +10% to +18% in achieved nightly rate; the midpoints are used). There is no figure at all
// for demand, so it starts at "no effect". Settings can override them (prefs.bookingEvaluator.stagePriors).
// v944: Guest favourite, on top of whichever stage (owner's call: +2.5% rate, x1.025 requests, as Superhost), prior only.
const STAGE_PRIOR = { newAdrPct: -16, superhostAdrPct: 2.5, newDemand: 1, superhostDemand: 1.025, favouriteAdrPct: 2.5, favouriteDemand: 1.025 };
const FAVOURITE_AFTER_REVIEWS = 6; // Airbnb's Guest favourite came after the 6th review (owner, 27 Nov 2026)
const NEW_LISTING_DISCOUNT_PCT = 5; // v943: the owner's call, a net 5% (15% undone on every early stay pushed them 21% high)
const TOP_RATED_GUEST_SHARE_PCT = 50; // fallback only: the owner's figure (top-rated guests probably 50%+ of bookings), as DEFAULT_PREFS
// Demand (see demandFor): the minimum stay assumed in force before shorter requests start appearing, how far back
// requests are counted, and how many pseudo-requests hold the level to the occupancy-based start and each month to London.
const PAST_MIN_NIGHTS = 5;
const DEMAND_WEEKS = 104;
const LEVEL_PRIOR_K = 3;
// v9: a room's demand level is held towards the OTHER rooms' pooled rate (demandPool) instead of its own occupancy-based
// start, once they have enough requests to stand as a prior. All three unsourced (this build's choices):
const POOL_HOUSE_MIN_N = 10; // requests the other rooms must have (by ctx.today) before their rate is a prior at all
const POOL_TAU_MIN = 0.5; // floor on the between-room spread of log level: at the floor the prior weighs 1 / 0.5^2 = 4 pseudo-requests
const POOL_OCC_K = 6; // months of occupancy evidence at which a room's own occupancy counts half towards its relative factor
const MONTH_SHRINK_K = 5;
// v10 step: the demand level changes between these dates (Settings: demandStepFrom / demandStepTo), tapering in
// linearly; before the first it is the old level, after the second the new one. Owner's call (29 Nov 2026): October
// 2026 brought co-hosting, faster replies and shorter stays accepted, then active pricing from late October.
const DEMAND_STEP_FROM = '2026-10-01';
const DEMAND_STEP_TO = '2026-11-30';
// Pseudo-requests holding the step ratio to 1 (no change): a few weeks of requests can't make a large step on their own.
const STEP_K = 4;
const STEP_MIN = 0.5;
const STEP_MAX = 4;
const LAMBDA_MAX = 4;
// The review's demand factor multiplies the request rate. One fitted under an earlier model version meant something else
// (it divided the empty nights of an occupancy target), so it is not carried over.
// v7/v8: a factor fitted under v6 or v7 is carried over, because the demand level is v6's by construction (see the header).
const demandFactorOf = (cal) => (cal && [MODEL_VERSION, 6, 7, 8, 9].includes(Number(cal.modelVersion)) ? Number(cal.demand) || 1 : 1);
const DAY_MS = 86400000;
// Spread of the lead-time curve (log scale). Lead times are shaped like a wide lognormal on (days ahead + 0.5): the
// bookings per day keep rising towards arrival, and a narrow curve badly understates the last week (your own stays and
// requests: 22% within 3 days, 39% within 7; a spread of 0.9 gave 4% and 17%). The spread is fitted to your requests
// (see the lead-time fit in calibrate), blended with this prior (Airbnb-wide lead times fit a lognormal of about 1.3)
// as LEAD_SIGMA_K pseudo-requests.
const LEAD_SIGMA_PRIOR = 1.3;
const LEAD_SIGMA_K = 10;
const LEAD_SIGMA_MIN = 0.7;
const LEAD_SIGMA_MAX = 2;
const ONE_NIGHT_DEMAND_PCT = 10; // extra requests, as 1-night stays, a 2+ night minimum hides (a guess)
const LOS_MAX = 28;
// The stay-length assumption is a rule of thumb, not a measurement: a stay twice as long is half as common (frequency
// proportional to 1 / nights, over 1..LOS_MAX). It stands behind every length as LOS_PRIOR_K pseudo-requests, so a
// length that could rarely or never be requested keeps this shape and one that could be is set by what was asked for.
const LOS_PRIOR_K = 10;
const LOS_ITERS = 30; // passes of the stay-length estimate (an offline copy of it settled to 4 decimal places in 10 on simulated data)
const DOW_PRIOR_K = 3; // pseudo check-ins per weekday
const LEAD_SPAN = 420; // days ahead of a check-in that requests are followed for
const LOG_DAY = Float64Array.from({ length: LEAD_SPAN }, (_, d) => Math.log(d + 0.5));
const LEAD_SHIFT_K = 5; // pseudo-requests holding the shared lead-time shift at 0 (no shift)
const LEAD_SHIFT_MAX = 1.2; // the shift never exceeds this in log-days (about x3.3 either way)
const CANCEL_PRIOR = { rate: 0.08, k: 10, late: 0.3, lateK: 3 };
const OCC_PRIOR = 0.6;
const DEFAULT_PRICE = 80;
const BEFORE = 28; // nights simulated before the window, so a stay can run into it
const AFTER = 28; // and after it, so a stay can run out of it
const BLOCK_CAP = 28; // nights either side of a request simulated when nothing is booked nearby
// Counters tallied alongside the money, for the table's expandable rows: bookings (n_) and nights (d_) by
// where they fall, changeover days, and what the empty nights are worth, split.
const DETAIL_KEYS = ['n_before', 'n_inside', 'n_after', 'n_other', 'd_before', 'd_inside', 'd_after', 'd_other', 'cleanFirstN', 'cleanExtraN', 'hassleWdN', 'hassleWeN', 'ownWd', 'ownWdN', 'ownWe', 'ownWeN', 'ownSecond', 'ownSecondN'];
const RUNS = 1500;
const CAL_RUNS = 150;
const PROJECT_RUNS = 3000; // about 2 s warm; the run-to-run spread of a void's figure at 1,000 was 2-4%
const OCC_FULL_EVIDENCE = 3; // bookings a month needs to count in full towards the occupancy it shows

// ---- Dates as day numbers ------------------------------------------------------------------
const dayNum = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / DAY_MS; }; // a date, or a timestamp's date
const dayStr = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const dowOf = (n) => new Date(n * DAY_MS).getUTCDay(); // 0 Sun .. 6 Sat
const monthOf = (n) => new Date(n * DAY_MS).getUTCMonth(); // 0..11
const weekendNight = (n) => { const d = dowOf(n); return d === 5 || d === 6; }; // Fri, Sat nights
const weekendDay = (n) => { const d = dowOf(n); return d === 0 || d === 6; }; // Sat, Sun changeovers
const isChristmas = (n) => { const s = dayStr(n).slice(5); return s >= '12-20' || s <= '01-02'; };

// ---- Random numbers -------------------------------------------------------------------------
function mulberry32(seed) {
let a = seed >>> 0;
return () => {
a = (a + 0x6D2B79F5) | 0;
let t = Math.imul(a ^ (a >>> 15), 1 | a);
t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
}
function hashStr(s) {
let h = 2166136261;
for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
return h >>> 0;
}
function poisson(rng, lam) {
if (!(lam > 0)) return 0;
if (lam > 30) return Math.max(0, Math.round(lam + Math.sqrt(lam) * normInv(rng())));
const L = Math.exp(-lam);
let k = 0; let p = 1;
do { k++; p *= rng(); } while (p > L);
return k - 1;
}
function normCdf(x) {
const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
// Acklam's inverse normal.
function normInv(p) {
const pp = Math.min(Math.max(p, 1e-12), 1 - 1e-12);
const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
const lo = 0.02425;
if (pp < lo) { const q = Math.sqrt(-2 * Math.log(pp)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
if (pp > 1 - lo) { const q = Math.sqrt(-2 * Math.log(1 - pp)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
const q = pp - 0.5; const r = q * q;
return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
const median = (xs) => { if (!xs.length) return null; const s = xs.slice().sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (xs, p) => { if (!xs.length) return 0; const s = xs.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]; };

// ---- Discounts (Airbnb's structure, Settings -> Booking evaluator -> Discounts) -----------------
// A step applies when the booking is within `days` of arrival (short notice) or the stay is at least `nights`
// long (length); the largest applicable step of each kind is taken, and the two combine multiplicatively.
function stepPct(steps, key, value) {
let best = 0;
(steps || []).forEach((st) => {
const k = Number(st[key]);
const p = Number(st.pct) || 0;
if (!(k > 0)) return;
if (key === 'days' ? value <= k : value >= k) best = Math.max(best, p);
});
return best / 100;
}
// A listing with its own entry in discounts.listings uses that (Airbnb's settings differ by listing: weekly and monthly
// are length steps at 7 and 28 nights, a trip-length discount is one more length step, and topRatedPct is the
// top-rated-guest discount). A listing without one, or no listing given, uses the channel's shared steps.
// Only today's settings are stored: the same steps are assumed for every past stay.
function discountsOf(s, channel = 'airbnb', listingId = null) {
const all = s.discounts || {};
const own = listingId && channel === 'airbnb' && all.listings && typeof all.listings === 'object' ? all.listings[listingId] : null;
const d = own || all[channel] || {};
return { shortNotice: d.shortNotice || [], length: d.length || [], topRatedPct: own ? Number(own.topRatedPct) || 0 : 0, perListing: !!own };
}
const pctOf = (v, dflt) => { const n = Number(v ?? dflt); return Number.isFinite(n) ? Math.min(90, Math.max(0, n)) / 100 : 0; };
const newListingPctOf = (s) => pctOf(s.newListingDiscountPct, NEW_LISTING_DISCOUNT_PCT);
// The top-rated-guest discount is taken by only some guests, and which ones is not on record: it is applied (and
// undone) at its expected value, the discount x the share of bookings assumed to come from such guests.
const topRatedOf = (s, disc) => (Number(disc.topRatedPct) || 0) / 100 * pctOf(s.topRatedGuestSharePct, TOP_RATED_GUEST_SHARE_PCT);
// Nightly payout with the cleaning fee taken out, and the discounts undone, for one stay. `newListing` and `topRated`
// are fractions (0.15 = 15%): the new-listing discount where the booking was made before the listing's third review,
// and the expected top-rated-guest discount. Every discount is taken to combine by multiplying.
// `voidCut`: your own void-filling cut (voidCutFor) when the stay filled a short void close in, as a fraction.
// `special`: a special discount you gave that stay yourself (its price basis, pricebasis.js), as a fraction.
function rawNightlyRate({ amount, cleaning, nights, leadDays, newListing = 0, topRated = 0, voidCut = 0, special = 0 }, disc) {
const nightly = (Number(amount) - (Number(cleaning) || 0)) / nights;
if (!(nightly > 0)) return null;
const sn = leadDays == null ? 0 : stepPct(disc.shortNotice, 'days', leadDays);
const ln = stepPct(disc.length, 'nights', nights);
const nl = Math.min(0.9, Math.max(0, Number(newListing) || 0));
const tr = Math.min(0.9, Math.max(0, Number(topRated) || 0));
const vc = Math.min(0.9, Math.max(0, Number(voidCut) || 0));
const sp = Math.min(0.9, Math.max(0, Number(special) || 0));
return { raw: nightly / ((1 - sn) * (1 - ln) * (1 - nl) * (1 - tr) * (1 - vc) * (1 - sp)), nightly, sn, ln, nl, tr, vc, sp };
}

// ---- Your own void-filling discount, and the channels' fees ----------------------------------------------------------
// prefs.bookingEvaluator.voidGrid = {lengths: [2..7], leads: [5, 10, 20, 30, 40], pct: [[...] per length]}: the cut YOU make
// on a void (free nights with a booking either side), by its length and how many days before its first night the booking
// comes: pct[i][j] for a void of at most lengths[i] nights (and more than lengths[i-1]) booked at most leads[j] days ahead
// (and more than leads[j-1]). A 1-night void gets nothing (two changeovers on one day aren't worth it), nor does a longer
// void or a booking further ahead than the last column. Each cell is the deepest cut you'd have reached by then. It is not
// one of Airbnb's rules. min1[i][j] (true): in that cell you also drop the minimum stay to 1 night (voidMin1). With no
// grid (null), the older single setting (gapDiscountPct on gaps of gapMaxNights or fewer, at any lead) applies.
function voidGridOf(s) {
const g = s && s.voidGrid;
if (!g || !Array.isArray(g.lengths) || !Array.isArray(g.leads) || !Array.isArray(g.pct) || !g.lengths.length || !g.leads.length) return null;
return g;
}
function voidCutFor(s, voidNights, lead) {
const g = voidGridOf(s);
if (!g) {
const pct = Number(s.gapDiscountPct) || 0; const max = Number(s.gapMaxNights) || 0;
return pct > 0 && voidNights <= max ? Math.min(90, pct) / 100 : 0;
}
if (lead == null || voidNights <= 1) return 0;
const i = g.lengths.findIndex((L) => voidNights <= Number(L));
const j = g.leads.findIndex((D) => lead <= Number(D));
if (i < 0 || j < 0) return 0;
const v = Number((g.pct[i] || [])[j]);
return Number.isFinite(v) && v > 0 ? Math.min(90, v) / 100 : 0;
}
// Whether the grid drops the minimum stay to 1 night for a void this long, booked this many days ahead.
function voidMin1(s, voidNights, lead) {
const g = voidGridOf(s);
if (!g || !Array.isArray(g.min1) || lead == null || voidNights <= 1) return false;
const i = g.lengths.findIndex((L) => voidNights <= Number(L));
const j = g.leads.findIndex((D) => lead <= Number(D));
return i >= 0 && j >= 0 && (g.min1[i] || [])[j] === true;
}
const voidMin1Any = (s) => { const g = voidGridOf(s); return !!(g && Array.isArray(g.min1) && g.min1.some((row) => Array.isArray(row) && row.some((v) => v === true))); };
const voidCutMax = (s) => {
const g = voidGridOf(s);
if (!g) return Math.min(90, Number(s.gapDiscountPct) || 0) / 100;
return g.pct.reduce((m, row) => Math.max(m, ...(row || []).map((v) => Math.min(90, Number(v) || 0) / 100)), 0);
};
// The fee a channel takes off what the guest pays for the stay (prefs.bookingEvaluator.channelFees, % : Airbnb's host fee
// is 15.5% + 20% VAT = 18.6%). Used for everything priced forward from a rate as the guest sees it (a set rate, the
// extra-guest charge, the listed cleaning fee). Past stays use what each actually kept (its earnings row's Amount / Gross).
const DEFAULT_CHANNEL_FEES = { airbnb: 18.6, direct: 0 };
function channelKeep(s, channel = 'airbnb') {
const f = s && s.channelFees && s.channelFees[channel] != null && s.channelFees[channel] !== '' ? Number(s.channelFees[channel]) : DEFAULT_CHANNEL_FEES[channel] ?? 0;
return 1 - Math.min(90, Math.max(0, Number.isFinite(f) ? f : 0)) / 100;
}

// ---- Rating stage per listing -------------------------------------------------------------------
// Worked out from the records, never asked for:
//   went live     LIVE_BEFORE_FIRST_ASK days before the listing's first request or booking, whichever is earlier;
//   rating shown  the third review. A review's own date is not stored (only "this stay was reviewed"), so it is taken
//                 as the reviewed stay's checkout + REVIEW_LAG_DAYS. Stored reviews are incomplete (recent stays only),
//                 so the third completed short stay, on the same lag, is used when it is earlier or when fewer than 3
//                 reviewed stays are on record (ratedVia 'stays');
//   superhost     from Settings: superhostFrom for your own listings, superhostListings[listingId] for anyone else's.
// A booking's stage is the listing's stage on the day the booking was made: 'new' before the rating shows, then
// 'rated', then 'superhost'. Only what was known by ctx.today is used, so a backtest sees the stage as it then was.
function listingStages(ctx) {
const T = dayNum(ctx.today);
const s = ctx.s;
const out = new Map();
const validDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v);
ctx.rooms.forEach((room) => room.listingIds.forEach((id) => {
const firsts = [];
(ctx.requests || []).forEach((q) => { if (q.listingId === id && q.receivedAt) firsts.push(dayNum(q.receivedAt)); });
(ctx.earnings || []).forEach((e) => { if (e.listingId === id && e.bookingDate) firsts.push(dayNum(e.bookingDate)); });
const done = new Map(); // checkout day -> reviewed?, one per check-in
(ctx.stays || []).forEach((x) => {
if (x.listingId !== id || x.noDemand || !x.checkin || !x.checkout) return;
if (x.status === 'stay' || x.status === 'cancelled') firsts.push(x.bookedOn ? dayNum(x.bookedOn) : dayNum(x.checkin) - UNDATED_BOOKING_LEAD);
if (x.status !== 'stay' || x.unconfirmed) return;
const co = dayNum(x.checkout);
if (co + REVIEW_LAG_DAYS > T) return;
const k = dayNum(x.checkin);
done.set(k, { co, reviewed: !!x.reviewed || !!(done.get(k) || {}).reviewed });
});
(ctx.earnings || []).forEach((e) => {
if (e.listingId !== id || !e.start || !(e.nights > 0)) return;
const k = dayNum(e.start);
if (k + e.nights + REVIEW_LAG_DAYS <= T && !done.has(k)) done.set(k, { co: k + e.nights, reviewed: false });
});
const stays = [...done.values()].sort((a, b) => a.co - b.co);
const reviewed = stays.filter((x) => x.reviewed);
// The earlier of the two readings. Reviews are only on record for recent stays (older ones are known from the earnings
// export, which says nothing about reviews), so the third REVIEWED stay on record can be long after the listing's real
// third review: the third completed stay bounds it.
let ratedOn = null; let ratedVia = 'none';
const byReviews = reviewed.length >= 3 ? reviewed[2].co + REVIEW_LAG_DAYS : null;
const byStays = stays.length >= 3 ? stays[2].co + REVIEW_LAG_DAYS : null;
if (byReviews != null && (byStays == null || byReviews <= byStays)) { ratedOn = byReviews; ratedVia = 'reviews'; }
else if (byStays != null) { ratedOn = byStays; ratedVia = 'stays'; }
const sh = (s.superhostListings && s.superhostListings[id]) || ((ctx.ownListings || {})[id] ? s.superhostFrom : '');
const fv = (s.guestFavouriteListings || {})[id];
const fvOn = fv === 'reviews' ? (reviewed.length >= FAVOURITE_AFTER_REVIEWS ? reviewed[FAVOURITE_AFTER_REVIEWS - 1].co + REVIEW_LAG_DAYS : null) : validDate(fv) ? dayNum(fv) : null;
const have = ratedVia === 'reviews' ? 3 : Math.min(2, Math.max(reviewed.length, ratedOn == null ? stays.length : 0));
out.set(id, {
liveOn: firsts.length ? Math.min(...firsts) - LIVE_BEFORE_FIRST_ASK : null,
ratedOn, ratedVia, reviews: reviewed.length, stays: stays.length,
superhostOn: validDate(sh) ? dayNum(sh) : null,
// v944: Guest favourite (Settings: guestFavouriteListings[listingId]), 'reviews' = from the listing's 6th review on record
// (its stay's checkout + REVIEW_LAG_DAYS, known only once that has passed), or a date. It stacks on the stage (favAt).
favouriteOn: fvOn,
// When a listing still in the new stage is expected to leave it (the simulated bookings made before then carry the discount).
newUntil: ratedOn != null ? ratedOn : T + NEW_STAGE_DAYS_PER_REVIEW * (3 - have),
});
}));
return out;
}
const favAt = (st, t) => !!st && st.favouriteOn != null && t >= st.favouriteOn;
function stageAt(st, t) {
if (!st || st.ratedOn == null || t < st.ratedOn) return 'new';
return st.superhostOn != null && t >= st.superhostOn ? 'superhost' : 'rated';
}
// Stage multipliers on the nightly rate, against 'rated' = 1. The new-stage prior is the quoted gap in ACHIEVED rate
// with the new-listing discount taken back out, since that discount is undone separately: (1 - 16%) / (1 - 15%) = 0.99.
function stagePriors(s) {
const p = { ...STAGE_PRIOR, ...(s.stagePriors && typeof s.stagePriors === 'object' ? s.stagePriors : {}) };
const nl = newListingPctOf(s);
return {
price: { new: Math.max(0.3, (1 + Number(p.newAdrPct) / 100) / (1 - nl)), rated: 1, superhost: Math.max(0.3, 1 + Number(p.superhostAdrPct) / 100) },
demand: { new: Number(p.newDemand) > 0 ? Number(p.newDemand) : 1, rated: 1, superhost: Number(p.superhostDemand) > 0 ? Number(p.superhostDemand) : 1 },
favourite: { price: Math.max(0.3, 1 + (Number(p.favouriteAdrPct) || 0) / 100), demand: Number(p.favouriteDemand) > 0 ? Number(p.favouriteDemand) : 1 },
};
}
const weightedMedian = (xs) => { // [{v, w}]
const s = xs.filter((x) => x.w > 0 && Number.isFinite(x.v)).sort((a, b) => a.v - b.v);
if (!s.length) return null;
const W = s.reduce((a, x) => a + x.w, 0);
let acc = 0;
for (let i = 0; i < s.length; i++) { acc += s[i].w; if (acc > W / 2 + 1e-12) return s[i].v; if (Math.abs(acc - W / 2) <= 1e-12) return i + 1 < s.length ? (s[i].v + s[i + 1].v) / 2 : s[i].v; }
return s[s.length - 1].v;
};

// ---- Context: everything the model reads ------------------------------------------------------

// From the live data. `overrides.settings` replaces individual settings for one evaluation
// (the workbench's "try a different assumption").
function buildContext({ today = todayStr(), overrides = {} } = {}) {
const s = { ...DEFAULT_PREFS.bookingEvaluator, ...(data.prefs.bookingEvaluator || {}), ...(overrides.settings || {}) };
// Per-listing discounts are stored under the listing's Airbnb id (the digits before ".ics" in its calendar link) or its
// own record id: here they are re-keyed to record ids, which is what every stay carries.
const rekey = (x) => {
if (x.discounts && x.discounts.listings && typeof x.discounts.listings === 'object') {
const byId = {};
(data.airbnbListings || []).forEach((l) => {
const m = /(\d{6,})\.ics/i.exec(String(l.icsUrl || ''));
const own = x.discounts.listings[l.id] || (m && x.discounts.listings[m[1]]);
if (own) byId[l.id] = own;
});
x.discounts = { ...x.discounts, listings: byId };
}
// v7's room types, listed cleaning fees and fitted elasticities are stored the same way (Settings -> Booking evaluator
// keys them by Airbnb id) and re-keyed the same way, so a room's own figures are found by the record id it carries.
const byRecord = (obj) => {
if (!obj || typeof obj !== 'object') return obj;
const out = { ...obj };
(data.airbnbListings || []).forEach((l) => {
const m = /(\d{6,})\.ics/i.exec(String(l.icsUrl || ''));
const own = obj[l.id] ?? (m ? obj[m[1]] : undefined);
if (own !== undefined) out[l.id] = own;
});
return out;
};
if (x.guestPrice && typeof x.guestPrice === 'object') x.guestPrice = { ...x.guestPrice, roomTypes: byRecord(x.guestPrice.roomTypes), cleaningFees: byRecord(x.guestPrice.cleaningFees) };
if (x.elasticityPrior && typeof x.elasticityPrior === 'object' && x.elasticityPrior.fits) x.elasticityPrior = { ...x.elasticityPrior, fits: byRecord(x.elasticityPrior.fits) };
return x;
};
rekey(s);
// v7: the prices the demand level was calibrated at are the stored settings, without this evaluation's what-ifs, so a
// what-if discount or cleaning fee moves demand rather than being renormalised away (see guestResponse).
const priceRefSettings = overrides.settings ? rekey({ ...DEFAULT_PREFS.bookingEvaluator, ...(data.prefs.bookingEvaluator || {}) }) : s;
const firstClean = Number.isFinite(Number(overrides.firstClean)) ? Number(overrides.firstClean) : (Number.isFinite(Number(data.prefs.airbnbCleaningCost)) ? Number(data.prefs.airbnbCleaningCost) : 50);
const rooms = evaluatorRooms().map((room) => ({ key: room.key, label: room.label, listingIds: room.listingIds, ...roomSettings(room.key), ...((overrides.rooms || {})[room.key] || {}) })).filter((r) => r.include !== false);
// Each stay's confirmation code, where its record has one: asksFor matches a stay to the request it came from by it.
const stayCode = new Map();
(data.airbnbReservations || []).forEach((r) => { if (r.confirmationCode) stayCode.set(r.id, r.confirmationCode); });
(data.lettingLedger || []).forEach((e) => { if (e.confirmationCode) stayCode.set(`led:${e.id}`, e.confirmationCode); });
// Where each stay came from and whether a guest reviewed it. A long let, and a stay from a channel that does not count as
// short-let demand (Settings -> Channels), keeps its nights off the market but is not a request, a stay length or a price
// for the short-let model (noDemand). A long let's booking date is only ever its own confirmation date: the day its
// record was created says when it was typed in, not when it was agreed, so it is left blank.
const recOf = new Map();
(data.airbnbReservations || []).forEach((r) => recOf.set(r.id, r));
(data.lettingLedger || []).forEach((e) => recOf.set(`led:${e.id}`, e));
const demandChannel = new Map((data.prefs.lettingChannels || []).map((c) => [c.id, c.countsAsDemand !== false]));
const stays = collectStays().map((x) => {
const rec = recOf.get(x.id) || {};
const channel = rec.channel || (x.platform === 'other' ? '' : 'airbnb');
// A stay of LONG_LET_MIN_NIGHTS or more from outside Airbnb (an income entry typed in, platform 'other') is a long let
// even when nothing marks it as one: such a run is not a short-let booking (e.g. a 92-night let entered as income).
const nights = x.checkin && x.checkout ? dayNum(x.checkout) - dayNum(x.checkin) : 0;
const longLet = !!x.longLet || rec.letType === 'long' || (x.platform === 'other' && nights >= LONG_LET_MIN_NIGHTS);
const noDemand = longLet || (channel ? demandChannel.get(channel) === false : false);
// A booking date after check-in cannot be when it was agreed (it is when the record was typed in): treated as unknown.
const sane = (d) => (d && x.checkin && String(d).slice(0, 10) > x.checkin ? '' : d || '');
return { id: x.id, listingId: x.listingId, checkin: x.checkin, checkout: x.checkout, income: x.income, bookedOn: sane(longLet ? (rec.confirmedOn || rec.bookedOn || '') : x.bookedOn), cancelledOn: x.cancelledOn, status: x.status, unconfirmed: !!x.unconfirmed, guest: x.guest || '', platform: x.platform, code: stayCode.get(x.id) || '', channel, longLet, noDemand, reviewed: Number(rec.reviewRating) > 0 || !!rec.reviewSeen, guests: Number(rec.guests) > 0 ? Number(rec.guests) : null, basis: priceBasisOf(x.id) };
});
// Listings that are yours: the ones Settings' superhost date applies to. Settings' ownListingIds decides when it is a
// list; otherwise the same rule the Letting ledger uses (letting.js isMyOwnKey): no owner on the listing, or an owner,
// a connection or a typed name, called Phil. Every listing has an owner connection, yours included, so "no owner
// connection" alone would never match. An owner connection that no longer exists falls back to a label ending "- Phil".
const ownIds = Array.isArray(s.ownListingIds) ? new Set(s.ownListingIds) : null;
const ownListings = Object.fromEntries((data.airbnbListings || []).map((l) => {
if (ownIds) return [l.id, ownIds.has(l.id)];
const conn = l.ownerConnectionId ? (data.connections || []).find((c) => c.id === l.ownerConnectionId) : null;
const name = String(conn ? conn.name || '' : l.ownerConnectionId ? '' : l.ownerLabel || '').trim();
if (l.ownerConnectionId && !conn) return [l.id, /-\s*phil\s*$/i.test(String(l.label || ''))];
return [l.id, (!l.ownerConnectionId && !name) || /^(me|phil)\b/i.test(name)];
}));
const requests = (data.bookingRequests || []).filter((q) => !q.supersededBy).map((q) => ({ ...q }));
// A rate-review proposal is only a suggestion until you act on it: it lifts the model's price for those dates only once its
// subtask has been ticked off (the rate review's own meaning of "actioned"), so an unactioned event uplift can't inflate a verdict.
const proposals = (data.airbnbRateProposals || []).filter((p) => { const sub = (data.tasks || []).find((t) => t.id === p.subtaskId); return !!sub && sub.bucket === 'done'; }).map((p) => ({ listingId: p.listingId, startDate: p.startDate, endDate: p.endDate, upliftPct: p.upliftPct, upliftAmount: p.upliftAmount, reason: p.reason }));
const listingLabels = Object.fromEntries((data.airbnbListings || []).map((l) => [l.id, l.label || 'Listing']));
// The stored earnings-export rows for stays (data.airbnbEarnings), and which stays they cover, so a stay isn't counted twice.
const earningRows = (data.airbnbEarnings || []).filter((e) => String(e.type).toLowerCase() === 'reservation' && Number(e.amount) > 0 && Number(e.nights) > 0 && e.start);
// The Cleaning fee column is what the guest was charged, before Airbnb's host fee; Amount is after it, on the nights and
// the clean alike (Gross earnings x (1 - fee) = Amount). So the fee is taken off the clean in the row's own proportion,
// Amount / Gross earnings: the clean then counts as what it actually brought in, and the nights keep their own share.
// A row without a usable gross figure keeps the fee as charged.
const netShareOf = (e) => { const g = Number(e.grossEarnings); const a = Number(e.amount); const k = g > 0 ? a / g : NaN; return k > 0.5 && k <= 1 ? k : 1; };
// The party size: the row's own (filled from its confirmation email, airbnb.js backfillEarningGuests), else the stay it
// belongs to (by confirmation code), for Airbnb's extra-guest charge.
const guestsByCode = new Map();
(data.airbnbReservations || []).forEach((r) => { if (r.confirmationCode && Number(r.guests) > 0) guestsByCode.set(r.confirmationCode, Number(r.guests)); });
(data.lettingLedger || []).forEach((e) => { if (e.confirmationCode && Number(e.guests) > 0 && !guestsByCode.has(e.confirmationCode)) guestsByCode.set(e.confirmationCode, Number(e.guests)); });
// A stay amended after booking (shortened, say) keeps its Reservation row at the ORIGINAL payout while its dates show the
// new length; Airbnb takes the difference back on a separate "Adjustment" row with the same confirmation code (Yuhan,
// HMX4EZDZCY: £774.67 for 5 nights, cut to 3, -£267.61). Those rows are netted into the stay's Amount, so its nightly rate
// is what the nights actually stayed paid. "Resolution Adjustment" rows (Resolution Centre claims) are not room rate and
// are left out, as are cancellation fees. A stay is never netted below nothing.
const adjustByCode = new Map();
(data.airbnbEarnings || []).forEach((e) => { if (String(e.type).toLowerCase() === 'adjustment' && e.confirmationCode && Number.isFinite(Number(e.amount))) adjustByCode.set(e.confirmationCode, (adjustByCode.get(e.confirmationCode) || 0) + Number(e.amount)); });
// A cancelled booking can still have a Reservation row: its Amount is the share of the payout you kept under the
// cancellation policy (Andrea, HMSPF92D5R: 100%; HMEDC2S4QB and HM4B4XN58X: 50%), not a nightly rate. Such rows are
// flagged by the stay record being cancelled (your letting ledger's cancellation entry, or the reservation's status),
// and calibrate leaves them out of the price; they still count as demand (asksFor), since the booking was made.
const cancelledCodes = new Set(stays.filter((x) => x.status === 'cancelled' && x.code).map((x) => x.code));
// A stay's price basis (pricebasis.js): the row's own, else the stay with its booking code.
const basisByCode = new Map();
stays.forEach((x) => { if (x.code && x.basis) basisByCode.set(x.code, x.basis); });
const earnings = earningRows.map((e) => ({ basis: normaliseBasis(e.priceBasis) || basisByCode.get(e.confirmationCode) || null, cancelled: cancelledCodes.has(e.confirmationCode), listingId: e.listingId, guest: e.guest || "", code: e.confirmationCode, start: e.start, nights: Number(e.nights), amount: Math.max(0, Number(e.amount) + (adjustByCode.get(e.confirmationCode) || 0)), adjusted: adjustByCode.get(e.confirmationCode) || 0, cleaningFee: e.cleaningFee == null ? 0 : Number(e.cleaningFee) * netShareOf(e), bookingDate: e.bookingDate, share: netShareOf(e), guests: Number(e.guests) > 0 ? Number(e.guests) : (guestsByCode.get(e.confirmationCode) ?? null) }));
const codes = new Set(earnings.map((e) => e.code).filter(Boolean));
const earnedStayIds = new Set();
(data.airbnbReservations || []).forEach((r) => { if (r.confirmationCode && codes.has(r.confirmationCode)) earnedStayIds.add(r.id); });
(data.lettingLedger || []).forEach((e) => { if (e.confirmationCode && codes.has(e.confirmationCode)) earnedStayIds.add(`led:${e.id}`); });
// The factors the monthly review applied, times any what-if for this one evaluation. Demand: a factor you applied for
// this model version wins; otherwise the bled-in factor from how past projections did (autoDemand, below).
const cal = s.calibration || {};
const ov = overrides.scale || {};
const scale = { ...ov };
const manualDemand = demandFactorOf(cal);
const auto = manualDemand === 1 ? autoDemandFor(rooms, stays, today) : null;
[['demand', 'demand'], ['lead', 'lead'], ['cancel', 'cancel']].forEach(([k]) => { const c = k === 'demand' ? (auto ? auto.factor : manualDemand) : Number(cal[k]) || 1; if (c !== 1 || ov[k] != null) scale[k] = c * (ov[k] != null ? ov[k] : 1); });
// Nights Airbnb's feed marks "Not available" (a host's manual blocks): not free nights, so not voids.
const blocks = (data.airbnbBlocks || []).map((b) => ({ listingId: b.listingId, from: b.from, to: b.to }));
const feedListingIds = (data.airbnbListings || []).filter((l) => l.icsUrl).map((l) => l.id);
// v9: the hotel samples (successful ones only) and the price ledger, as plain copies, so a backtest's structuredClone
// carries them and can cut them to what was known on its date (basketAt reads only samples taken by ctx.today). Failed
// attempts are kept: as in basketReference, a newer failure for a hotel and date hides an older success.
const hotelPrices = (data.hotelPrices || []).filter((r) => r && r.hotel && r.checkin && r.sampledAt).map((r) => ({ hotel: r.hotel, basket: r.basket, checkin: r.checkin, sampledAt: r.sampledAt, price: r.price == null ? null : Number(r.price), ok: !!r.ok }));
const priceLedger = (data.priceLedger || []).filter((r) => r && r.roomKey && r.date).map((r) => ({ roomKey: r.roomKey, date: r.date, price: r.price, minStay: r.minStay, override: r.override, history: (r.history || []).map((h) => ({ at: h.at, price: h.price, minStay: h.minStay, override: h.override, source: h.source })) }));
return { today, s, priceRefSettings, firstClean, rooms, stays, requests, proposals, events: Array.isArray(s.events) ? s.events : [], listingLabels, earnings, earnedStayIds, scale, autoDemand: auto, blocks, feedListingIds, ownListings, hotelPrices, priceLedger };
}

// ---- Calibration ----------------------------------------------------------------------------

function roomIndexOf(ctx) {
const m = new Map();
ctx.rooms.forEach((r, i) => r.listingIds.forEach((id) => m.set(id, i)));
return m;
}

// Where a room's own months are thin (a month seen once, or never), the other rooms' seasonal pattern gives the month a
// shape: each other room's occupancy in that month as a multiple of its own average, pooled by how much evidence each has
// and smoothed over the neighbouring months, then applied to THIS room's own average. It counts for less than the
// room's own months (it replaces only the one pseudo-month the room's average already contributed, and its trust is
// capped at SIB_TRUST and scaled by the evidence behind the shape) but for more than nothing: a month with no data
// of its own gets the room's average reshaped by it instead of the flat average. No other room, or no evidence: unchanged.
const SIB_TRUST = 0.6;
// How far a month with no evidence of its own, and no sibling room to borrow from, follows London's seasonal shape (Inside Airbnb).
const MARKET_TRUST = 0.5;
function blendSiblingShape(occ) {
const wsum = (xs) => xs.reduce((a, x) => a + x.w, 0);
const meanOf = (xs) => { const W = wsum(xs); return W > 0 ? xs.reduce((a, x) => a + x.w * x.share, 0) / W : null; };
const smooth = (arr, m) => 0.25 * arr[(m + 11) % 12] + 0.5 * arr[m] + 0.25 * arr[(m + 1) % 12];
// The market index averaged over the months each room actually has evidence in (weighted by that evidence).
const marketObs = occ.map((o) => {
if (!o.sums) return 0;
let n = 0; let d = 0;
o.sums.forEach((xs, m) => { const w = wsum(xs); n += w * smooth(MARKET_SEASON, m); d += w; });
return d > 0 ? n / d : 0;
});
occ.forEach((o, i) => {
if (!o.sums || o.overall == null) return;
o.market = new Array(12).fill(null);
const num = new Array(12).fill(0);
const den = new Array(12).fill(0);
occ.forEach((p, j) => {
if (j === i || !p.sums || !(p.overall > 0)) return;
p.sums.forEach((xs, m) => { const mu = meanOf(xs); if (mu == null) return; const w = wsum(xs); num[m] += w * (mu / p.overall); den[m] += w; });
});
o.sibling = new Array(12).fill(null);
o.byMonth = o.sums.map((xs, m) => {
const dn = smooth(den, m);
const idx = dn > 0 ? smooth(num, m) / dn : null;
const a = idx == null ? 0 : SIB_TRUST * Math.min(1, dn / OCC_FULL_EVIDENCE);
let prior = a > 0 ? Math.min(0.97, Math.max(0.02, o.overall * (1 + a * (idx - 1)))) : o.overall;
o.sibling[m] = a > 0 ? { idx, a } : null;
// No other room to borrow the shape from for this month: use London's seasonal shape (Inside Airbnb), relative to the
// months this room's own average was measured in, so a room only seen in busy months is not scaled up for the quiet ones.
let fromMarket = false;
if (a === 0 && marketObs[i] > 0) {
const rel = smooth(MARKET_SEASON, m) / marketObs[i];
prior = Math.min(0.97, Math.max(0.02, o.overall * (1 + MARKET_TRUST * (rel - 1))));
fromMarket = true;
o.market[m] = { idx: rel, a: MARKET_TRUST };
}
const W = wsum(xs);
if (W > 0) return (xs.reduce((s, x) => s + x.w * x.share, 0) + prior) / (W + 1);
return a > 0 || fromMarket ? prior : null;
});
});
}

// What the model assumes, each with where it came from. Cached on the context.
function calibrate(ctx) {
if (ctx.params) return ctx.params;
const { s, today } = ctx;
const T = dayNum(today);
const ri = roomIndexOf(ctx);
const since = T - 730;
const live = ctx.stays.filter((x) => x.status === 'stay' && !x.unconfirmed && ri.has(x.listingId));
const fromRequest = new Set(ctx.requests.map((q) => q.reservationId).filter(Boolean));

// What each room's bookings would earn per night before any discount, worked back from what actually reached you.
// Every stay with an earnings-export row (data.airbnbEarnings) gives: (amount received - cleaning fee) / nights,
// then the discounts that stay will have taken are undone (short notice from its booking date, length of stay, the
// steps in Settings -> Booking evaluator -> Discounts): raw rate = that / ((1 - short notice) x (1 - length)).
// A stay with no export row uses its income with the room's usual cleaning fee taken out. The guest-rating and
// special-offer discounts have no source and stay inside the median.
// v6: each listing has its own discount steps (discountsOf), a booking made before the listing's third review also
// carried the new-listing discount (newListingDiscountPct), and the top-rated-guest discount is undone at its expected
// value. Long lets and stays from channels that are not short-let demand are left out (their rate is not a nightly one).
// The samples are then put on one footing, the stage the room's listing is in today (see listingStages), and the base
// price is their median weighted towards recent bookings, so an old or early-stage price neither drags it nor is lost.
const stages = listingStages(ctx);
const priors = stagePriors(s);
const newPct = newListingPctOf(s);
const roomListing = ctx.rooms.map((room) => activeListingId(room.listingIds, ctx.stays, today));
const roomStage = ctx.rooms.map((_, i) => stageAt(stages.get(roomListing[i]), T));
const roomFav = ctx.rooms.map((_, i) => favAt(stages.get(roomListing[i]), T));
const favMult = (b) => (b ? priors.favourite.price : 1);
const samples = ctx.rooms.map(() => []); // {raw, nightly, ws (share of nights Fri/Sat), month, via, sn, ln, nl, tr, stage, listingId, start, booked}
const cleanFees = ctx.rooms.map(() => []);
const skipped = ctx.rooms.map(() => []); // nightly income of the stays left out as not short-let demand
// Airbnb's extra-guest charge (Settings -> Booking evaluator -> Rooms, "Extra guest £/night": a set £ a night for each
// guest beyond the first, which Airbnb doesn't discount, and takes its fee off like everything else). Past payouts carry
// it for every party of 2+, so it is taken out of each stay before the nightly rate is worked back (an earnings row at
// its own Amount / Gross share; a stay without a row at the room's latest share), leaving a one-guest rate. A stay
// whose party size isn't on record is taken to have the room's average. Simulated bookings then add the average back,
// per night and undiscounted (extraGuestOf), so totals are unchanged on average while a request or enquiry with a
// known party (bookingevaluator.js estimatePayout) can add its own.
const roomShare = ctx.rooms.map((room) => {
const rows = (ctx.earnings || []).filter((e) => room.listingIds.includes(e.listingId) && e.start).sort((a, b) => String(b.start).localeCompare(String(a.start)));
return rows.length && rows[0].share > 0 ? rows[0].share : 1;
});
const extraFee = ctx.rooms.map((room) => Math.max(0, Number(room.extraGuestFee) || 0));
const keepAirbnb = channelKeep(s, 'airbnb');
// What your void fills paid against your other stays, before the void cut is undone: the cut you actually took (median
// nightly, discounts other than the void cut undone, on the same Fri/Sat footing). null under 3 fills or 5 others.
const voidCheckOf = (sm) => {
const pre = (x) => (x.wd ?? x.raw) * (1 - (x.vc || 0));
const fills = sm.filter((x) => x.vc > 0); const others = sm.filter((x) => !(x.vc > 0));
if (fills.length < 3 || others.length < 5) return { fills: fills.length, others: others.length, observedPct: null, assumedPct: fills.length ? Math.round(median(fills.map((x) => x.vc)) * 1000) / 10 : null };
return { fills: fills.length, others: others.length, observedPct: Math.round((1 - median(fills.map(pre)) / median(others.map(pre))) * 1000) / 10, assumedPct: Math.round(median(fills.map((x) => x.vc)) * 1000) / 10 };
};
const meanExtra = ctx.rooms.map((room, i) => {
const known = [];
(ctx.earnings || []).forEach((e) => { if (room.listingIds.includes(e.listingId) && e.guests != null && e.nights > 0) known.push({ x: Math.max(0, e.guests - 1), n: e.nights }); });
const coded = new Set((ctx.earnings || []).map((e) => e.code).filter(Boolean));
live.forEach((x) => { if (room.listingIds.includes(x.listingId) && x.guests != null && !(x.code && coded.has(x.code))) { const n = dayNum(x.checkout) - dayNum(x.checkin); if (n > 0) known.push({ x: Math.max(0, x.guests - 1), n }); } });
const N = known.reduce((a, k) => a + k.n, 0);
return N > 0 ? known.reduce((a, k) => a + k.x * k.n, 0) / N : 0;
});
const extraIncomeOf = (r, guests, nights, share) => !(extraFee[r] > 0) ? 0 : extraFee[r] * (guests != null ? Math.max(0, guests - 1) : meanExtra[r]) * nights * (share > 0 ? share : 1);
const weekendShare = (start, n) => { let k = 0; for (let i = 0; i < n; i++) if (weekendNight(start + i)) k++; return n > 0 ? k / n : 0; };
// The void a stay filled, as the calendar stood the day it was booked: the free stretch round its nights between the
// room's other stays already booked by then (a stay with no booking date counts as booked), or null when it wasn't
// bounded on both sides (not a void). Its own stay is the one starting the same night.
const roomStays = ctx.rooms.map((_, i) => live.filter((x) => ri.get(x.listingId) === i).map((x) => ({ ci: dayNum(x.checkin), co: dayNum(x.checkout), booked: x.bookedOn ? dayNum(x.bookedOn) : null })));
const voidAtBooking = (r, start, nights, booked) => {
let prev = null; let next = null;
(roomStays[r] || []).forEach((x) => {
if (x.ci === start || (x.booked != null && x.booked > booked)) return;
if (x.co <= start && (prev == null || x.co > prev)) prev = x.co;
if (x.ci >= start + nights && (next == null || x.ci < next)) next = x.ci;
});
return prev != null && next != null ? next - prev : null;
};
const voidFrom = typeof s.voidCutFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.voidCutFrom) ? dayNum(s.voidCutFrom) : null;
// v943: the short-notice and length-of-stay steps are undone only on stays booked from the day you began using them
// (Settings: discountsFrom, late Oct 2026, when bookings ramped up); before it, none is undone.
const discFrom = typeof s.discountsFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.discountsFrom) ? dayNum(s.discountsFrom) : null;
const nPriceBasis = ctx.rooms.map(() => ({ excluded: 0, discounted: 0 }));
const addSample = (r, listingId, { amount, cleaning, nights, start, booked, via, basis }) => {
// v943: a stay you marked as not a market price is left out of the rates; a special discount you gave is undone.
if (basis && basis.kind === 'exclude') { nPriceBasis[r].excluded += 1; return; }
const special = basis && basis.kind === 'discount' ? basis.pct / 100 : 0;
if (special > 0) nPriceBasis[r].discounted += 1;
const disc0 = discountsOf(s, 'airbnb', listingId);
const disc = discFrom != null && (booked == null || booked < discFrom) ? { ...disc0, shortNotice: [], length: [] } : disc0;
const madeOn = booked == null ? start - UNDATED_BOOKING_LEAD : booked;
const stage = stageAt(stages.get(listingId), madeOn);
const vn = booked == null ? null : voidAtBooking(r, start, nights, booked);
// v942: no void cut is undone on a stay booked before the cuts began (Settings: voidCutFrom).
const vc = vn == null || (voidFrom != null && booked < voidFrom) ? 0 : voidCutFor(s, vn, start - booked);
const out = rawNightlyRate({ amount, cleaning, nights, leadDays: booked == null ? null : start - booked, newListing: stage === 'new' ? newPct : 0, topRated: topRatedOf(s, disc), voidCut: vc, special }, disc);
if (out) samples[r].push({ fav: favAt(stages.get(listingId), madeOn), sp: out.sp, raw: out.raw, nightly: out.nightly, ws: weekendShare(start, nights), month: monthOf(start), via, sn: out.sn, ln: out.ln, nl: out.nl, tr: out.tr, vc: out.vc, voidNights: vn, lead: booked == null ? null : start - booked, stage, listingId, start, booked: madeOn, nights }); // v9: nights, for the market history ratio
};
(ctx.earnings || []).forEach((e) => {
const r = ri.get(e.listingId);
const start = e.start ? dayNum(e.start) : null;
if (r == null || start == null || start < since || !(e.nights > 0) || e.cancelled) return;
addSample(r, e.listingId, { amount: e.amount - extraIncomeOf(r, e.guests, e.nights, e.share), cleaning: e.cleaningFee, nights: e.nights, start, booked: e.bookingDate ? dayNum(e.bookingDate) : null, via: 'earnings', basis: e.basis });
// v9 (audit finding 3): the fee is kept with whether the stay was longer than the listing's short-stay limit, so the
// received PER-STAY fee (the scale factor k in receivedCleaningFees compares it with the listed per-stay fee) is the
// median of the fees paid by stays that were not short stays, once 3 or more are on record; else the median of all.
// v8 took the median of every row, which on a room where most rows are short stays was the short-stay fee.
const lf = guestPriceSettings(s).cleaningFees[e.listingId];
const shortMax = lf && lf.shortStay != null && lf.shortStay !== '' ? Number(lf.shortStayMaxNights) || 0 : 0;
if (e.cleaningFee > 0) cleanFees[r].push({ fee: Number(e.cleaningFee), long: Number(e.nights) > shortMax });
});
const feeMedian = (xs) => { const long = flagsOf(ctx).fix3 ? xs.filter((x) => x.long).map((x) => x.fee) : []; return long.length >= 3 ? median(long) : median(xs.map((x) => x.fee)); };
const everyCleaning = cleanFees.flat();
live.forEach((x) => {
if ((ctx.earnedStayIds || new Set()).has(x.id)) return;
const n = dayNum(x.checkout) - dayNum(x.checkin);
const start = dayNum(x.checkin);
if (!(Number(x.income) > 0) || n <= 0) return;
const r = ri.get(x.listingId);
if (x.noDemand) { skipped[r].push(Number(x.income) / n); return; }
if (start < since) return;
// The clean this stay's guest paid: the listing's fee for a stay of this length (the short-stay fee up to its night
// limit), as received after Airbnb's fee, from Settings -> Guest price; else the fee the export rows show (median).
// v941: before, every such stay took the export's usual per-stay fee, so a 2-night stay lost the full fee, not the
// short-stay one (Alan Croft, Double, 23-25 Nov 2026, HMFNA8AZSZ: £184.25 - £67.56 = £58.34 a night, not £69.74).
const lfx = guestPriceSettings(s).cleaningFees[x.listingId];
const shortFee = lfx && lfx.shortStay != null && lfx.shortStay !== '' && n <= (Number(lfx.shortStayMaxNights) || 0) ? Number(lfx.shortStay) : null;
const listedFee = shortFee != null ? shortFee : lfx && Number(lfx.perStay) > 0 ? Number(lfx.perStay) : null;
const usual = listedFee != null ? listedFee * keepAirbnb : (feeMedian(cleanFees[r]) ?? feeMedian(everyCleaning) ?? 0);
addSample(r, x.listingId, { amount: Number(x.income) - extraIncomeOf(r, x.guests, n, roomShare[r]), cleaning: usual, nights: n, start, booked: x.bookedOn ? dayNum(x.bookedOn) : null, via: 'stay', basis: x.basis });
});
const everyRaw = samples.flat().map((x) => x.raw);
// Friday/Saturday premium, per room. The starting point is your setting (weekendUpliftPct: what your Fri/Sat price is
// over your Sun-Thu one, +20% by default: £186 against £155). Your stays move it as their numbers grow. Every stay is
// used, by its share of Fri/Sat nights (ws): a stay's nightly rate is taken as weekday x premium^ws, so a 7-night stay with
// its 2 weekend nights (ws 2/7) says 2/7 as much about the premium as a Fri-Sat stay, and a Thu-Sat stay (ws 2/3) is
// two-thirds weekend, not all of it. The fit is a straight line through ln(rate) against ws (least squares, then again
// without any stay more than 3 robust spreads off it, so one odd payout can't decide it); its slope is ln(premium).
// How much it counts: n / (n + 10), n = 2 x the spread of ws across the stays (sum of (ws - mean)^2), which is the
// number of each when the stays are all-weekend or all-weekday (3 of each: under a quarter; 30: three quarters).
const UPLIFT_SHRINK = 10;
const upliftPrior = Math.min(1.6, Math.max(0.9, 1 + (Number(s.weekendUpliftPct ?? 20) || 0) / 100));
const lineFit = (pts) => {
const m = pts.length; if (m < 3) return null;
const mx = pts.reduce((a, p) => a + p.x, 0) / m; const my = pts.reduce((a, p) => a + p.y, 0) / m;
const sxx = pts.reduce((a, p) => a + (p.x - mx) ** 2, 0);
if (!(sxx > 0)) return null;
const b = pts.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / sxx;
return { a: my - b * mx, b, sxx };
};
const upliftFit = samples.map((sm) => {
let pts = sm.filter((x) => x.raw > 0).map((x) => ({ x: x.ws, y: Math.log(x.raw) }));
let f = lineFit(pts);
if (f) {
const res = pts.map((p) => p.y - f.a - f.b * p.x);
const mad = median(res.map((r) => Math.abs(r - median(res)))) * 1.4826;
if (mad > 0) { const kept = pts.filter((p, k) => Math.abs(res[k]) <= 3 * mad); if (kept.length < pts.length) { const f2 = lineFit(kept); if (f2) { f = f2; pts = kept; } } }
}
const n = f ? 2 * f.sxx : 0;
const data = f && n >= 3 ? Math.exp(f.b) : null;
const w = data ? n / (n + UPLIFT_SHRINK) : 0;
const u = data ? Math.exp(w * Math.log(data) + (1 - w) * Math.log(upliftPrior)) : upliftPrior;
return { u: Math.min(1.6, Math.max(0.9, u)), data, nStays: pts.length, nWithWeekend: pts.filter((p) => p.x > 0).length, nEquiv: n, w };
});
const uplifts = upliftFit.map((f) => f.u);
samples.forEach((sm, i) => sm.forEach((x) => { x.wd = x.raw / (1 + x.ws * (uplifts[i] - 1)); }));
// What a stage does to the rate, shared by every room: the prior, corrected by each listing's own stays either side
// of the change (within STAGE_FIT_WINDOW days of it, STAGE_FIT_MIN or more each side), as
//   fitted = exp((n x ln(observed) + STAGE_FIT_K x ln(prior)) / (n + STAGE_FIT_K)),  n = the smaller side's count.
// The two sides fall in different months, so part of an observed gap is season, not stage: hence the heavy prior.
const stagePrice = { rated: 1 };
const stageFit = {};
['new', 'superhost'].forEach((stg) => {
let num = 0; let n = 0;
stages.forEach((st, id) => {
const at = stg === 'new' ? st.ratedOn : st.superhostOn;
if (at == null) return;
const near = samples.flat().filter((x) => x.listingId === id && Math.abs(x.start - at) <= STAGE_FIT_WINDOW);
const a = near.filter((x) => x.stage === stg).map((x) => x.wd);
const b = near.filter((x) => x.stage === 'rated').map((x) => x.wd);
if (a.length < STAGE_FIT_MIN || b.length < STAGE_FIT_MIN) return;
const w = Math.min(a.length, b.length);
num += w * Math.log(median(a) / median(b)); n += w;
});
const prior = priors.price[stg];
const observed = n > 0 ? Math.exp(num / n) : null;
// A listing with no rating is not taken to earn MORE than the same listing rated: a fitted 'new' above 1 is read as
// season or drift between the two sides, and held at 1 (capped: true in the trace).
const raw = n > 0 ? Math.min(1.5, Math.max(0.6, Math.exp((num + STAGE_FIT_K * Math.log(prior)) / (n + STAGE_FIT_K)))) : prior;
const fitted = stg === 'new' ? Math.min(1, raw) : raw;
stagePrice[stg] = fitted;
stageFit[stg] = { prior, observed, n, fitted, capped: fitted !== raw };
});
// Every sample on the footing of its room's stage today, weighted by how recently it was booked.
const po = { ...PRICE_OPTS, ...(ctx.priceOpts || {}) };
// pastRise: each stay also put on today's market price level (its stay date against today), so older stays don't hold the base down.
const riseTo = (start) => (po.pastRise > 0 ? Math.pow(1 + po.pastRise, (T - start) / 365) : 1);
samples.forEach((sm, i) => sm.forEach((x) => { x.cur = x.wd * stagePrice[roomStage[i]] / stagePrice[x.stage] * favMult(roomFav[i]) / favMult(x.fav) * riseTo(x.start); x.w = Math.pow(0.5, Math.max(0, T - x.booked) / po.halfLife); }));
// The month-of-year shape of the rate, shared by the rooms: each sample against its own room's median, by the month of
// the stay, held by monthK pseudo-samples at London's shape (marketGamma, below) or at 1 with no market prior.
// Season-neutral base (deseason, from v903): each sample is divided by its month's index before the recency-weighted
// median, so the base no longer carries the season of whichever months were booked recently and the month index is
// not applied on top of a base that already holds it. The index and the room medians it is measured against are
// refined together (iterate passes: a room seen mostly in busy months no longer has a high "average" that makes its
// busy months look ordinary). A month with no index is left as it is.
let monthIdx = new Array(12).fill(null);
const neutral = (x) => (po.deseason && monthIdx[x.month] != null ? x.cur / monthIdx[x.month] : x.cur);
for (let pass = 0; pass < (po.deseason ? po.iterate : 1); pass++) {
const roomMed = samples.map((sm) => (sm.length >= 3 ? median(sm.map(neutral)) : null));
const monthRel = Array.from({ length: 12 }, () => []);
samples.forEach((sm, i) => { if (roomMed[i] > 0) sm.forEach((x) => monthRel[x.month].push(x.cur / roomMed[i])); });
// marketGamma > 0: each month is held towards London's seasonal shape raised to that power (MARKET_SEASON is a count of
// stays, not a price; prices move less than demand, hence the power) instead of towards 1, and a month with fewer than
// 3 of your stays (or none) still gets that shape rather than no index.
const marketShape = po.priceSeason === 'airroi' ? MARKET_PRICE_SEASON : MARKET_SEASON;
const prior = (m) => (po.marketGamma > 0 ? Math.pow(marketShape[m], po.marketGamma) : 1);
let raw = monthRel.map((xs, m) => {
if (po.marketGamma > 0) return Math.exp((xs.length ? xs.length * Math.log(median(xs)) : 0) / (xs.length + po.monthK) + po.monthK * Math.log(prior(m)) / (xs.length + po.monthK));
return xs.length >= 3 ? Math.exp(xs.length * Math.log(median(xs)) / (xs.length + po.monthK)) : null;
});
if (po.smooth > 0) raw = raw.map((v, m) => { if (v == null) return null; const nb = [raw[(m + 11) % 12], raw[(m + 1) % 12]].filter((u) => u != null); return nb.length ? Math.exp((1 - po.smooth) * Math.log(v) + po.smooth * nb.reduce((a, u) => a + Math.log(u), 0) / nb.length) : v; });
monthIdx = raw;
}
const prices = ctx.rooms.map((room, i) => {
const sm = samples[i];
const uplift = uplifts[i];
const overall = weightedMedian(sm.map((x) => ({ v: neutral(x), w: x.w })));
const base = overall ?? median(everyRaw) ?? DEFAULT_PRICE;
const byMonth = monthIdx.map((ix) => (ix != null && overall != null ? base * ix : null));
// The cleaning fee a normal booking brings in: the listing's cleaning fee as guests see it (Settings, Guest price: the one
// place it is set, with the short-stay fee beside it) less the channel's fee; else the room's older "cleaning income"
// setting (received money), if one was ever typed; else what your past stays kept (median). The listed fee wins because
// the history mixes fee levels (and Airbnb's cut on it has moved from about 3.6% to 18.6%). A short stay's fee is scaled
// from this by receivedCleaningFees.
const listedFee = guestPriceSettings(s).cleaningFees[roomListing[i]];
const listedPer = listedFee && Number(listedFee.perStay) > 0 ? Number(listedFee.perStay) : null;
const cleanSource = listedPer != null ? 'listed' : room.cleaningIncome != null && room.cleaningIncome !== '' ? 'your setting' : 'history';
const clean = cleanSource === 'your setting' ? Number(room.cleaningIncome) : cleanSource === 'listed' ? listedPer * keepAirbnb : (feeMedian(cleanFees[i]) ?? feeMedian(everyCleaning) ?? 0);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const nEarn = sm.filter((x) => x.via === 'earnings').length;
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const group = (keyOf) => { const g = {}; sm.forEach((x) => { const k = keyOf(x); (g[k] || (g[k] = [])).push(x); }); return Object.fromEntries(Object.entries(g).map(([k, xs]) => [k, { n: xs.length, paid: r1(median(xs.map((x) => x.nightly))), undone: r1(median(xs.map((x) => x.wd))), onTodaysStage: r1(median(xs.map((x) => x.cur))) }])); };
// Each step from what was paid to the base price, so a figure that looks wrong can be traced to the step that moved it.
const trace = {
listingInUse: roomListing[i], stageToday: roomStage[i], samples: sm.length,
bySource: group((x) => x.via), byStage: group((x) => x.stage), byListing: group((x) => x.listingId),
byQuarterBooked: group((x) => { const d = new Date(x.booked * DAY_MS); return `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`; }),
medianPaidPerNight: r1(median(sm.map((x) => x.nightly))),
medianShortNoticeAndLengthUndone: r1(median(sm.map((x) => x.nightly / ((1 - x.sn) * (1 - x.ln)) / (1 + x.ws * (uplift - 1))))),
medianAllDiscountsUndone: r1(median(sm.map((x) => x.wd))),
medianOnTodaysStage: r1(median(sm.map((x) => x.cur))),
base: r1(base), weekendUplift: Math.round(uplift * 100) / 100,
leftOutNotShortLet: { n: skipped[i].length, medianPerNight: r1(median(skipped[i])) },
setting: room.priceWeekday != null ? Number(room.priceWeekday) : null,
};
return {
weekday: room.priceWeekday != null ? Number(room.priceWeekday) : null,
weekend: room.priceWeekend != null ? Number(room.priceWeekend) : null,
byMonth, base, uplift, upliftFit: upliftFit[i], clean, n: sm.length, nEarn,
// Extra-guest charge, after Airbnb's fee: per extra guest a night (extraGuestNet), and the average a night (extraGuest).
rateShare: keepAirbnb, extraGuestNet: extraFee[i] * keepAirbnb, extraGuest: extraFee[i] * keepAirbnb * meanExtra[i], voidCheck: voidCheckOf(sm), cleanSource, meanExtraGuests: meanExtra[i], avgShortNotice: mean(sm.map((x) => x.sn)), avgLength: mean(sm.map((x) => x.ln)),
nNewListing: sm.filter((x) => x.nl > 0).length, priceBasis: nPriceBasis[i], avgTopRated: mean(sm.map((x) => x.tr)), stage: roomStage[i], trace,
source: room.priceWeekday != null || room.priceWeekend != null ? 'your setting' : overall != null ? `${sm.length} of your stays (${nEarn} from the earnings export), recent ones counting most (half as much every ${po.halfLife} days), each put on today's rating stage${po.deseason ? ' and taken out of its month’s season' : ''}` : everyRaw.length ? `other rooms' stays (${everyRaw.length})` : 'assumption',
};
});

// The calibration so far. availabilityOf and exposureGrid read the stay-length curve and the weekday mix from it,
// and the lead-time fit below needs both of those, so it is filled in as each piece is worked out.
const futureRise = Math.max(-0.5, Math.min(0.5, po.futureRise != null ? Number(po.futureRise) || 0 : (Number(s.marketRisePct ?? 5) || 0) / 100));
const P = { roomFav, roomFavMult: roomFav.map(favMult), favPrice: priors.favourite.price, stages, roomListing, roomStage, stagePrice, stageFit, stagePriors: priors, monthIdx, priceSamples: samples, priceInterp: !!po.interp, futureRise, pastRise: po.pastRise || 0, priceSeason: po.priceSeason };
const avs = ctx.rooms.map((_, i) => availabilityOf(ctx, P, i));

// Stay length: requests (an enquiry at its weight), plus stays that didn't come from one.
// A length could only be asked for while it was allowed: at least the minimum stay then in force, and no longer
// than the open run from that check-in (see availabilityOf). Counting the lengths as they came would read "nobody
// asked for 2 nights while the minimum was 5" as "nobody wants 2 nights". So each ask carries the range of lengths
// that were allowed when it arrived, and a length's share is
//   (asks of that length + prior) / (asks, seen or not, that arrived while that length was allowed + LOS_PRIOR_K).
// The asks not seen are worked out from the curve itself: an ask whose allowed lengths cover a share p of the curve
// stands for 1/p asks, so the estimate is repeated until it settles. An ask with no date or room to place it, or
// whose length falls outside what the records say was allowed, counts as if every length had been open to it.
const losObs = [];
let losN = 0;
const addLos = (n, w, listingId, c, at) => {
if (!(n >= 1) || !(w > 0)) return;
const k = Math.min(n, LOS_MAX);
const r = ri.get(listingId);
const range = r != null && at ? avs[r].allowedAt(c, dayNum(at)) : null;
const ok = !!range && k >= range[0] && k <= range[1];
losObs.push({ k, w, lo: ok ? range[0] : 1, hi: ok ? range[1] : LOS_MAX });
losN += w;
};
ctx.requests.forEach((q) => { if (q.checkin && q.checkout) addLos(dayNum(q.checkout) - dayNum(q.checkin), q.kind === 'enquiry' ? s.enquiryWeight : 1, q.listingId, dayNum(q.checkin), q.receivedAt); });
live.forEach((x) => { if (!x.noDemand && !fromRequest.has(x.id) && dayNum(x.checkin) >= since) addLos(dayNum(x.checkout) - dayNum(x.checkin), 1, x.listingId, dayNum(x.checkin), x.bookedOn); });
const losPrior = new Array(LOS_MAX + 1).fill(0);
let harmonic = 0;
for (let i = 1; i <= LOS_MAX; i++) harmonic += 1 / i;
for (let i = 1; i <= LOS_MAX; i++) losPrior[i] = 1 / (i * harmonic);
let losW = losPrior.slice();
const losCum = new Float64Array(LOS_MAX + 1);
for (let it = 0; it < LOS_ITERS && losObs.length; it++) {
for (let i = 1; i <= LOS_MAX; i++) losCum[i] = losCum[i - 1] + losW[i];
const count = new Array(LOS_MAX + 1).fill(0);
const exposed = new Array(LOS_MAX + 1).fill(LOS_PRIOR_K);
losObs.forEach((o) => {
const p = losCum[o.hi] - losCum[o.lo - 1];
if (!(p > 0)) return;
count[o.k] += o.w;
for (let j = o.lo; j <= o.hi; j++) exposed[j] += o.w / p;
});
const raw = losPrior.map((pr, i) => (i ? (count[i] + LOS_PRIOR_K * pr) / exposed[i] : 0));
const rawTotal = raw.reduce((x, y) => x + y, 0);
losW = raw.map((v) => v / rawTotal);
}
// A pinned typical stay (Settings): tilt the learned shape towards short or long stays until its median is that many nights.
// The long stays stay in the mix, just rarer (or commoner); nothing is cut.
const pinned = Number(s.stayMedian);
if (pinned >= 1 && pinned <= 7) {
const medianOf = (w) => { const t = w.reduce((a, b) => a + b, 0); let acc = 0; for (let i = 0; i < w.length; i++) { acc += w[i]; if (acc / t >= 0.5) return i; } return LOS_MAX; };
// Only the 1-7 night part is reshaped, keeping its total, so the share of long stays does not move with the median.
  const headTotal = losW.slice(1, 8).reduce((a, b) => a + b, 0);
  const tilted = (th) => { const t = losW.map((w, i) => (i >= 1 && i <= 7 ? w * Math.exp(-th * i) : w)); const hs = t.slice(1, 8).reduce((a, b) => a + b, 0); return t.map((w, i) => (i >= 1 && i <= 7 && hs > 0 ? w * headTotal / hs : w)); };
let lo = -2; let hi = 4;
for (let it = 0; it < 40; it++) { const mid = (lo + hi) / 2; if (medianOf(tilted(mid)) > pinned) lo = mid; else hi = mid; }
losW = tilted(hi);
}
const losTotal = losW.reduce((a, b) => a + b, 0);
const losCdf = [];
losW.reduce((acc, w, i) => { losCdf[i] = (acc + w) / losTotal; return acc + w; }, 0);
const losMean = losW.reduce((a, w, i) => a + w * i, 0) / losTotal;
P.losCdf = losCdf;

// Check-in weekday mix.
const dowCount = new Array(7).fill(0);
let dowN = 0;
ctx.requests.forEach((q) => { if (q.checkin) { dowCount[dowOf(dayNum(q.checkin))] += q.kind === 'enquiry' ? s.enquiryWeight : 1; dowN += q.kind === 'enquiry' ? s.enquiryWeight : 1; } });
live.forEach((x) => { if (!x.noDemand && !fromRequest.has(x.id) && dayNum(x.checkin) >= since) { dowCount[dowOf(dayNum(x.checkin))] += 1; dowN += 1; } });
const dowRaw = dowCount.map((c) => c + DOW_PRIOR_K);
const dowMean = dowRaw.reduce((a, b) => a + b, 0) / 7;
const dowW = dowRaw.map((v) => v / dowMean);
P.dowW = dowW;

// Lead time, by the month of the stay (Christmas on its own): the Settings guide for the month, moved by one shared
// shift, with one shared spread.
// The shift and spread are fitted to every request (declined and never-booked ones included) because that is what
// the curve is used for: the simulation draws requests from it, and demandFor divides the requests that arrived by
// the share of them the curve says were due. Fitting it to the stays that were booked instead made it read too late
// in a simulated world with a known curve (an offline copy of selfTest's closed loop, estimated the old way, put the
// median about twice too far out and the demand level 20% to 40% too low; the stay lengths, then counted as they
// came, share in that second figure).
// Requests cannot simply be averaged either. Each one is seen only if the dates were open and the stay allowed when
// it arrived, and far-ahead requests find more open than last-minute ones. So the fit asks which shift and spread
// make the requests' own lead times most likely, given the exposure each past week offered (the same exposure
// demandFor uses, from exposureGrid), with the room's level left free:
//   score = sum over requests of log P(arrives that many days ahead) - sum over rooms of requests x log(exposure)
// The spread is held towards LEAD_SIGMA_PRIOR by LEAD_SIGMA_K pseudo-requests and the shift towards 0 by LEAD_SHIFT_K.
// Christmas has its own, very different, guide and takes the spread but not the shift. A month no longer leans on
// its own few requests separately: one shared shift is all the fit is asked to support. Edit the guide to match your
// real speed and the shift shrinks to 0.
const guideOf = (li) => (li === 12 ? Number(s.christmasLead) || 300 : Number((s.leadMedian || [])[li]) || 21);
const grids = ctx.rooms.map((_, i) => exposureGrid(ctx, P, i)).filter(Boolean);
const leadObs = new Float64Array(13 * LEAD_SPAN); // requests by lead-time curve and days ahead
const leadCount = new Array(13).fill(0);
const gridN = grids.map((g) => {
let n = 0;
g.asks.forEach((a) => {
const d = a.checkin - a.t;
if (d < 0 || d >= LEAD_SPAN) return;
const li = isChristmas(a.checkin) ? 12 : monthOf(a.checkin);
leadObs[li * LEAD_SPAN + d] += a.w; leadCount[li] += a.w; n += a.w; // v9: an enquiry at its weight
});
return n;
});
const leadC = new Float64Array(LEAD_SPAN);
const leadScore = (shift, sigma) => {
let ll = 0;
const X = grids.map(() => 0);
for (let li = 0; li < 13; li++) {
const mu = Math.log(guideOf(li) + 0.5) + (li === 12 ? 0 : shift);
for (let d = 0; d < LEAD_SPAN; d++) leadC[d] = normCdf((LOG_DAY[d] - mu) / sigma);
for (let d = 0; d < LEAD_SPAN; d++) { const n = leadObs[li * LEAD_SPAN + d]; if (n) ll += n * Math.log(Math.max(1e-12, leadC[d] - (d ? leadC[d - 1] : 0))); }
// Christmas dates sit in two classes of the grid (December's and January's), both on the Christmas curve.
const classes = li < 12 ? [li] : [12, 13];
grids.forEach((g, r) => {
classes.forEach((k) => {
const b = k * LEAD_SPAN;
for (let d = 0; d < LEAD_SPAN; d++) { const a = g.A[b + d]; if (a) X[r] += a * (leadC[d] - (d >= 7 ? leadC[d - 7] : 0)); }
});
});
}
grids.forEach((g, r) => { if (gridN[r] > 0 && X[r] > 0) ll -= gridN[r] * Math.log(X[r]); });
return ll - LEAD_SIGMA_K * Math.log(sigma) - (LEAD_SIGMA_K * LEAD_SIGMA_PRIOR ** 2 + LEAD_SHIFT_K * shift * shift) / (2 * sigma * sigma);
};
let leadShift = 0; let leadSigma = LEAD_SIGMA_PRIOR;
if (gridN.some((n) => n > 0)) {
// A coarse sweep of the whole allowed range, then three rounds of halving steps around the best point.
const clampShift = (v) => Math.min(LEAD_SHIFT_MAX, Math.max(-LEAD_SHIFT_MAX, v));
const clampSigma = (v) => Math.min(LEAD_SIGMA_MAX, Math.max(LEAD_SIGMA_MIN, v));
let best = -Infinity;
const tryAt = (sh, sg) => { const v = leadScore(sh, sg); if (v > best) { best = v; leadShift = sh; leadSigma = sg; } };
for (let i = -6; i <= 6; i++) for (let j = 0; j <= 7; j++) tryAt(clampShift(i * 0.2), clampSigma(LEAD_SIGMA_MIN + j * 0.2));
for (let step = 0.1; step > 0.02; step /= 2) {
const s0 = leadShift; const g0 = leadSigma;
for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) if (di || dj) tryAt(clampShift(s0 + di * step), clampSigma(g0 + dj * step));
}
}
const leadN = leadCount.reduce((x, y) => x + y, 0);
const lead = leadCount.map((n, li) => {
const prior = guideOf(li) * (ctx.scale.lead || 1);
const mu = Math.log(prior + 0.5) + (li === 12 ? 0 : leadShift);
return { mu, median: Math.max(0, Math.exp(mu) - 0.5), n, prior };
});

// Cancellations: how often, and how many come within the late window.
let nAll = 0; let nCancel = 0; let nLate = 0; let nTimed = 0;
ctx.stays.forEach((x) => {
if (x.noDemand || !ri.has(x.listingId) || dayNum(x.checkin) < since || dayNum(x.checkin) >= T) return;
nAll++;
if (x.status !== 'cancelled') return;
nCancel++;
if (x.cancelledOn) { nTimed++; if (dayNum(x.checkin) - dayNum(x.cancelledOn) <= s.lateCancelDays) nLate++; }
});
const cancelRate = Math.min(0.9, ((nCancel + CANCEL_PRIOR.k * CANCEL_PRIOR.rate) / (nAll + CANCEL_PRIOR.k)) * (ctx.scale.cancel || 1));
const lateShare = (nLate + CANCEL_PRIOR.lateK * CANCEL_PRIOR.late) / (nTimed + CANCEL_PRIOR.lateK);

// Occupancy each room achieved, by month of the year, counting only months it was on offer.
// A month with no stay (any channel) and no request or enquiry at all is taken as a month the
// room wasn't listed, not as a month nobody wanted it, and is left out; so are the periods
// you marked as not offered (Settings -> Booking evaluator), night by night. A long direct
// booking counts as occupied like any other stay.
// How much a month tells you depends on how many separate bookings it rests on: a month that was one long
// booking (a three-month block, say) says little about how often guests ask for the room, so each month counts
// for min(1, bookings touching it / OCC_FULL_EVIDENCE) when averaging, in the all-months figure and in the
// month-of-year one alike.
const occ = ctx.rooms.map((room, i) => {
const mine = live.filter((x) => ri.get(x.listingId) === i && !x.noDemand);
if (!mine.length) return { byMonth: new Array(12).fill(null), byMonthN: new Array(12).fill(0), byMonthW: new Array(12).fill(0), byMonthBookings: new Array(12).fill(0), overall: null, months: 0, skipped: 0 };
const first = Math.min(...mine.map((x) => dayNum(x.checkin)));
const nights = new Set();
mine.forEach((x) => { for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) nights.add(d); });
const off = new Set();
(Array.isArray(s.unavailable) ? s.unavailable : []).forEach((u) => {
if (u.roomKey !== room.key || !u.from || !u.to) return;
for (let d = dayNum(u.from); d <= dayNum(u.to); d++) off.add(d);
});
// A long let (or a stay from a channel that is not short-let demand) took its nights off the market: they are neither
// nights on offer nor nights a short-let guest filled.
live.forEach((x) => { if (x.noDemand && ri.get(x.listingId) === i) for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) off.add(d); });
const asked = new Set();
ctx.requests.forEach((q) => { if (q.checkin && ri.get(q.listingId) === i) asked.add(q.checkin.slice(0, 7)); });
const sums = Array.from({ length: 12 }, () => []); // {share, w} per month of the year
const curMonthStart = dayNum(`${today.slice(0, 7)}-01`);
let d0 = dayNum(`${dayStr(Math.max(first, T - 730)).slice(0, 7)}-01`);
const all = [];
let skipped = 0;
while (d0 < curMonthStart) {
const dt = new Date(d0 * DAY_MS);
const next = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1) / DAY_MS;
let k = 0; let open = 0;
for (let d = d0; d < next; d++) { if (off.has(d)) continue; open++; if (nights.has(d)) k++; }
const ym = dayStr(d0).slice(0, 7);
if (open < 7 || (k === 0 && !asked.has(ym))) { skipped++; d0 = next; continue; }
const share = k / open;
const bookings = mine.filter((x) => dayNum(x.checkin) < next && dayNum(x.checkout) > d0).length;
const w = Math.min(1, Math.max(bookings, 0.2) / OCC_FULL_EVIDENCE);
sums[dt.getUTCMonth()].push({ share, w, bookings });
all.push({ share, w, bookings });
d0 = next;
}
const wmean = (xs) => { const W = xs.reduce((a, x) => a + x.w, 0); return W > 0 ? xs.reduce((a, x) => a + x.w * x.share, 0) / W : null; };
// A month of the year seen once or twice is blended with the room's all-months average (weight
// one), so a single full or empty month doesn't set the demand on its own.
const overall = wmean(all);
const weightOf = (xs) => xs.reduce((a, x) => a + x.w, 0);
return {
byMonth: sums.map((xs) => (xs.length ? (xs.reduce((a, x) => a + x.w * x.share, 0) + overall) / (weightOf(xs) + 1) : null)),
byMonthN: sums.map((xs) => xs.length), byMonthW: sums.map((xs) => weightOf(xs)), byMonthBookings: sums.map((xs) => xs.reduce((a, x) => a + x.bookings, 0)),
overall, months: all.length, skipped, sums,
};
});
blendSiblingShape(occ);

// v9: each room's price samples (raw nightly on today's stage, check-in day, nights) for the market history ratio.
const marketSamples = samples.map((sm) => sm.filter((x) => x.cur > 0 && x.nights > 0).map((x) => ({ cur: x.cur, start: x.start, nights: x.nights })));
ctx.params = Object.assign(P, { prices, losCdf, losMean, losN, dowW, dowN, lead, leadN, leadShift, leadSigma, cancelRate, lateShare, nAll, nCancel, occ, lambda: new Map(), marketSamples });
return ctx.params;
}

function leadFor(params, c) {
return params.lead[isChristmas(c) ? 12 : monthOf(c)];
}
// Share of a check-in date's eventual requests that arrive no more than `daysLeft` ahead.
function leadCdf(params, c, daysLeft) {
if (daysLeft < 0) return 0;
const { mu } = leadFor(params, c);
return normCdf((Math.log(daysLeft + 0.5) - mu) / params.leadSigma);
}
// A lead time from the curve, no longer than `daysLeft`.
function sampleLead(params, c, daysLeft, rng) {
const { mu } = leadFor(params, c);
const cap = daysLeft == null ? 1 : normCdf((Math.log(daysLeft + 0.5) - mu) / params.leadSigma);
const L = Math.max(0, Math.exp(mu + params.leadSigma * normInv(rng() * cap)) - 0.5);
return daysLeft == null ? L : Math.min(L, daysLeft);
}
function sampleLos(params, rng) {
const u = rng();
for (let i = 1; i <= LOS_MAX; i++) if (u <= params.losCdf[i]) return i;
return LOS_MAX;
}

// The room's season-neutral price put through its month index. With `interp` (PRICE_OPTS.interp) each month's value sits at
// the month's midpoint and a night takes the log-linear blend of the two nearest midpoints (December wraps to January); a
// month with no value takes the room's base. Without it, the month's own value as before. seasonAt also says which two months.
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function seasonAt(p, n, interp) {
const m = monthOf(n);
if (!interp) return { value: p.byMonth[m] ?? p.base, m0: m, m1: m, t: 0 };
const y = new Date(n * DAY_MS).getUTCFullYear();
const mid = (yy, mm) => { const a = Date.UTC(yy, mm, 1) / DAY_MS; return a + (Date.UTC(yy, mm + 1, 1) / DAY_MS - a - 1) / 2; };
const here = mid(y, m);
const before = n < here;
const ma = before ? (m + 11) % 12 : m;
const mb = before ? m : (m + 1) % 12;
const a = before ? mid(y, m - 1) : here;
const b = before ? here : mid(y, m + 1);
const va = p.byMonth[ma] ?? p.base;
const vb = p.byMonth[mb] ?? p.base;
if (!(va > 0) || !(vb > 0)) return { value: p.byMonth[m] ?? p.base, m0: ma, m1: mb, t: 0, va, vb };
const t = (n - a) / (b - a);
return { value: Math.exp((1 - t) * Math.log(va) + t * Math.log(vb)), m0: ma, m1: mb, t, va, vb };
}
const seasonPrice = (p, n, interp) => seasonAt(p, n, interp).value;
// The market's yearly price rise carried forward from today to night n (1 for tonight or earlier).
const marketRiseAt = (ctx, params, n) => (params.futureRise ? Math.pow(1 + params.futureRise, Math.max(0, n - dayNum(ctx.today)) / 365) : 1);

// ---- Yearly events (Settings -> Booking evaluator -> Yearly events) ---------------------------
// prefs.bookingEvaluator.events: the shape is documented in js/eventcalendar.js.
const eventsOf = (ctx) => (ctx && Array.isArray(ctx.events) ? ctx.events : ctx && ctx.s && Array.isArray(ctx.s.events) ? ctx.s.events : []);
// Dates come from the shared calendar (js/eventcalendar.js): fixed / nth weekday / Easter-relative / once, with announced
// real dates replacing a rough rule year by year. An estimated occurrence prices the same as a confirmed one.
// A recurring event short enough to be "in the history" (its stays are in the month index): uplift plus an offset round it.
const eventInHistory = (ev) => ev.rule !== 'once' && eventNights(ev) <= EVENT_MAX_NIGHTS;
const NO_FACTORS = Object.freeze([]);
// Per-context memo (rebuilt if the events array changes): the factor lists by room and year, and whether a proposal is overridden.
function eventCache(ctx) {
const evs = eventsOf(ctx);
if (!ctx._eventCache || ctx._eventCache.evs !== evs) ctx._eventCache = { evs, years: new Map(), props: new Map() };
return ctx._eventCache;
}
// The events that price a night in this room: the room's own and the every-room ones, skipping a long recurring one
// (season, not an event).
function roomEvents(ctx, ri) {
const key = ((ctx.rooms || [])[ri] || {}).key;
return eventsOf(ctx).filter((ev) => ev && (!ev.roomKey || ev.roomKey === key) && Number.isFinite(Number(ev.upliftPct)) && (ev.rule === 'once' || eventInHistory(ev)));
}
// The multipliers a calendar event puts on a night: [{key: 'event'|'eventOffset', label, factor, reason, event}].
// An event's own nights take x(1 + u). A recurring one (in the history) also takes the offset
//   x(1 - u k / (N - k)) on the other nights of its window (EVENT_OFFSET_DAYS either side; k event nights, N window nights),
// which leaves the window's mean factor at exactly 1 (clamped at x0.1 for a very large u). A one-off has no offset: it was
// never in the average. Overlapping windows multiply. basePrice and nightBreakdown both read this.
function eventFactorsAt(ctx, roomIdx, n) {
const evs = eventsOf(ctx);
if (!evs.length) return NO_FACTORS;
const cache = eventCache(ctx);
const y = new Date(n * DAY_MS).getUTCFullYear();
const ck = `${roomIdx}|${y}`;
let map = cache.years.get(ck);
if (!map) {
map = new Map();
const add = (d, f) => { const l = map.get(d); if (l) l.push(f); else map.set(d, [f]); };
const from = Date.UTC(y, 0, 1) / DAY_MS - EVENT_OFFSET_DAYS;
const to = Date.UTC(y, 11, 31) / DAY_MS + EVENT_OFFSET_DAYS;
roomEvents(ctx, roomIdx).forEach((ev) => {
const u = Number(ev.upliftPct) / 100;
const name = ev.name || 'Event';
const pct = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(Math.round(x * 10) / 10)}%`;
eventOccurrences(ev, from, to).forEach((oc) => {
for (let d = oc.start; d < oc.end; d++) add(d, { key: 'event', label: 'Event', factor: 1 + u, reason: `${name}: ${pct(u * 100)}`, event: ev });
if (ev.rule === 'once') return;
const k = oc.end - oc.start;
const N = k + 2 * EVENT_OFFSET_DAYS;
const f = Math.max(0.1, 1 - u * k / (N - k));
for (let d = oc.start - EVENT_OFFSET_DAYS; d < oc.end + EVENT_OFFSET_DAYS; d++) {
if (d >= oc.start && d < oc.end) continue;
add(d, { key: 'eventOffset', label: 'Event offset', factor: f, reason: `${name} nearby: ${pct((f - 1) * 100)} so the period’s average holds`, event: ev });
}
});
});
cache.years.set(ck, map);
}
return map.get(n) || NO_FACTORS;
}
// An actioned rate-review proposal that touches a night of a calendar event's occurrence (same room) is ignored in the
// price: the calendar wins.
function proposalOverridden(ctx, roomIdx, pr) {
if (!eventsOf(ctx).length) return false;
const cache = eventCache(ctx);
let byPr = cache.props.get(roomIdx);
if (!byPr) { byPr = new Map(); cache.props.set(roomIdx, byPr); }
if (byPr.has(pr)) return byPr.get(pr);
const a = dayNum(pr.startDate);
const b = dayNum(pr.endDate || pr.startDate);
const hit = roomEvents(ctx, roomIdx).some((ev) => eventOccurrences(ev, a, b).length > 0);
byPr.set(pr, hit);
return hit;
}

// The payout a night would earn, before discounts: your setting, else what the room has
// earned in that month of the year, else overall; plus any event uplift on the date.
// ---- Rates you've set (prefs.bookingEvaluator.setRates) ----------------------------------------------------------
// [{id, roomKey, from, last (YYYY-MM-DD, nights inclusive), weekday £, weekend £|null (Fri/Sat; blank = weekday), setOn,
// reason, demandPct|null, channel 'airbnb'}]: the nightly price you actually set on Airbnb for a stretch, as Airbnb shows
// it before its fee and before its rule discounts. On those nights the rate REPLACES the model's whole price chain (learnt
// base, season, Fri/Sat uplift, rating stage, event uplift, actioned proposals): all of that is what you priced in when you
// set it. What is still applied on top, once, exactly as on any other night:
//   - Airbnb's fee: x the room's latest Amount / Gross earnings share (rateShare), the model working in received money;
//   - Airbnb's rule discounts at booking (short notice, length of stay, top-rated, new-listing): in playArrivals' factor;
//   - the cleaning fee and the extra-guest charge (per booking / per night, as elsewhere).
// What is NOT applied on those nights: the gap discount and a void plan's price cut (your own cuts: the rate already holds
// whatever cut you set; a void plan's minimum stay still applies). A rate only counts from its setOn (none = always); the
// newest covering a night wins. Not modelled yet: a further cut you'd probably make later if the night doesn't sell (the
// learnt infill/short-notice price path), so a set rate is held to check-in.
// The guest's response to price is unchanged: against the hotel basket where it covers the night, else against the
// room's own baseline, which (as for any stored setting) includes the rate, so a set rate moves demand only where the
// basket gives a market reference. That is why an event's demand lift is a separate input (demandAt).
const rateCacheMap = new WeakMap();
function setRatesOf(ctx) {
const r = rateCacheMap.get(ctx);
if (r && r.src === (ctx.s && ctx.s.setRates)) return r.byRoom;
const today = ctx.today;
const list = (Array.isArray(ctx.s && ctx.s.setRates) ? ctx.s.setRates : []).filter((x) => x && x.roomKey && x.from && x.last && x.last >= x.from && Number(x.weekday) > 0 && (!x.setOn || x.setOn <= today) && (x.channel || 'airbnb') === 'airbnb');
const byRoom = (ctx.rooms || []).map((room) => list.filter((x) => x.roomKey === room.key).map((x) => ({
from: dayNum(x.from), to: dayNum(x.last) + 1, wd: Number(x.weekday), we: Number(x.weekend) > 0 ? Number(x.weekend) : Number(x.weekday),
setOn: x.setOn || '', demand: x.demandPct == null || x.demandPct === '' || !Number.isFinite(Number(x.demandPct)) ? null : Number(x.demandPct) / 100, reason: x.reason || '', rec: x,
})).sort((a, b) => b.setOn.localeCompare(a.setOn)));
rateCacheMap.set(ctx, { src: ctx.s && ctx.s.setRates, byRoom });
return byRoom;
}
// The set rate covering night n of room ri, or null: {rate (Airbnb's shown price for that night), setOn, demand, reason, rec}.
function setRateAt(ctx, ri, n) {
const l = setRatesOf(ctx)[ri];
if (!l || !l.length) return null;
for (const x of l) if (n >= x.from && n < x.to) return { ...x, rate: weekendNight(n) ? x.we : x.wd };
return null;
}
// Demand on check-in night c, as a multiplier on the arrival rate: a set rate's own demandPct when it has one, else the
// calendar events' (eventDemandAt). The arrival rate is learnt per month from your history, which already holds the past
// occurrences of a recurring event, so a recurring one's lift is balanced by a cut on the nights either side, as its price
// uplift is (the month's total demand is unchanged); a one-off isn't in the history and isn't offset. Only used on real
// simulations (todayN set), never on the synthetic month that sets the starting level.
function demandAt(ctx, ri, c) {
const sr = setRateAt(ctx, ri, c);
if (sr && sr.demand != null) return Math.max(0, 1 + sr.demand);
let f = 1;
eventDemandAt(ctx, ri, c).forEach((x) => { f *= x; });
return f;
}
const demandCacheMap = new WeakMap();
function eventDemandAt(ctx, ri, n) {
const all = eventsOf(ctx);
if (!all.some((ev) => ev && Number(ev.demandPct))) return NO_FACTORS;
let cache = demandCacheMap.get(ctx);
if (!cache || cache.evs !== all) { cache = { evs: all, years: new Map() }; demandCacheMap.set(ctx, cache); }
const y = new Date(n * DAY_MS).getUTCFullYear();
const ck = `${ri}|${y}`;
let map = cache.years.get(ck);
if (!map) {
map = new Map();
const add = (d, f) => { const l = map.get(d); if (l) l.push(f); else map.set(d, [f]); };
const from = Date.UTC(y, 0, 1) / DAY_MS - EVENT_OFFSET_DAYS;
const to = Date.UTC(y, 11, 31) / DAY_MS + EVENT_OFFSET_DAYS;
roomEvents(ctx, ri).filter((ev) => Number(ev.demandPct)).forEach((ev) => {
const u = Number(ev.demandPct) / 100;
eventOccurrences(ev, from, to).forEach((oc) => {
for (let d = oc.start; d < oc.end; d++) add(d, Math.max(0, 1 + u));
if (ev.rule === 'once') return;
const k = oc.end - oc.start;
const N = k + 2 * EVENT_OFFSET_DAYS;
const f = Math.max(0.1, 1 - u * k / (N - k));
for (let d = oc.start - EVENT_OFFSET_DAYS; d < oc.end + EVENT_OFFSET_DAYS; d++) if (d < oc.start || d >= oc.end) add(d, f);
});
});
cache.years.set(ck, map);
}
return map.get(n) || NO_FACTORS;
}

function basePrice(ctx, params, roomIdx, n) {
const p = params.prices[roomIdx];
const sr = setRateAt(ctx, roomIdx, n);
if (sr) return sr.rate * (p.rateShare || 1);
const monthly = p.weekday ?? seasonPrice(p, n, params.priceInterp) * marketRiseAt(ctx, params, n);
let v = weekendNight(n) ? (p.weekend ?? monthly * p.uplift) : monthly;
const room = ctx.rooms[roomIdx];
const day = dayStr(n);
eventFactorsAt(ctx, roomIdx, n).forEach((f) => { v *= f.factor; });
ctx.proposals.forEach((pr) => {
if (!room.listingIds.includes(pr.listingId) || !pr.startDate || day < pr.startDate || day > (pr.endDate || pr.startDate) || proposalOverridden(ctx, roomIdx, pr)) return;
if (Number.isFinite(Number(pr.upliftPct)) && pr.upliftPct != null) v *= 1 + Number(pr.upliftPct) / 100;
else if (Number.isFinite(Number(pr.upliftAmount)) && pr.upliftAmount != null) v += Number(pr.upliftAmount);
});
return v;
}
// The average extra-guest income a simulated night earns (not discounted; see calibrate).
const extraGuestOf = (params, roomIdx) => (params.prices[roomIdx] && params.prices[roomIdx].extraGuest) || 0;
// What your own stays say about each recurring event in the history (<= EVENT_MAX_NIGHTS nights), for Settings to set
// beside the uplift typed in. Event stays: calibration samples (params.priceSamples) with at least half their nights inside
// a past occurrence; neighbours: samples starting inside the +/- EVENT_OFFSET_DAYS window without touching the event.
// Each is put against the season curve at its start (its price on today's footing / seasonPrice); the implied uplift is the
// ratio of the two medians less 1. null when there are fewer than 2 event stays or 3 neighbours. => [{eventId, n, nNeighbours, impliedPct}]
function eventHistoryCheck(ctx, params) {
const T = dayNum(ctx.today);
const out = [];
eventsOf(ctx).forEach((ev) => {
if (!ev || !ev.id || !eventInHistory(ev)) return;
const key = (r) => (ctx.rooms[r] || {}).key;
const evRatios = []; const nbRatios = [];
(params.priceSamples || []).forEach((sm, ri) => {
if (ev.roomKey && ev.roomKey !== key(ri)) return;
const p = params.prices[ri];
if (!p) return;
const occs = eventOccurrences(ev, T - 760, T).filter((o) => o.start < T);
sm.forEach((x) => {
const nn = Math.max(1, x.nights || 1);
const end = x.start + nn;
let inEvent = false; let touches = false; let near = false;
occs.forEach((o) => {
const ov = Math.min(end, o.end) - Math.max(x.start, o.start);
if (ov > 0) touches = true;
if (ov >= 0.5 * nn) inEvent = true;
if (x.start >= o.start - EVENT_OFFSET_DAYS && x.start < o.end + EVENT_OFFSET_DAYS) near = true;
});
const sp = seasonPrice(p, x.start, params.priceInterp);
if (!(x.cur > 0) || !(sp > 0)) return;
if (inEvent) evRatios.push(x.cur / sp);
else if (near && !touches) nbRatios.push(x.cur / sp);
});
});
const n = evRatios.length; const nb = nbRatios.length;
out.push({ eventId: ev.id, n, nNeighbours: nb, impliedPct: n >= 2 && nb >= 3 ? Math.round((median(evRatios) / median(nbRatios) - 1) * 1000) / 10 : null });
});
return out;
}
// The discount steps a room's simulated bookings take: those of the listing it is let through today.
function roomDiscount(ctx, params, ri) { return discountsOf(ctx.s, 'airbnb', (params.roomListing || [])[ri] || null); }

// ---- Guest response (v7) ----------------------------------------------------------------------
// A simulated request for check-in c, `los` nights, `lead` days ahead, with an extra cut `ex` (a void plan or the gap
// discount, as a fraction) goes ahead with probability mult / B, after arriving at the rate lam x B:
//   mult = (all-in guest price / ref) ^ elasticity              (guestprice.js demandMultiplier)
//   all-in = nightly x (1 - short notice) x (1 - length) x (1 - ex) + received cleaning fee / los, nightly being the mean
//            received base price over the stay's own los nights (v8; v7 took the check-in night's for every length)
//   elasticity = the prior for the room type x the month of c x the short-notice multiplier (guestprice.js elasticityFor)
//   B = the largest mult any request for c could have (so mult / B <= 1), as v6's maxBoost
// ref (per room, check-in date, stay length n AND lead class i) is, in v9, the all-in price of that very request at the
// BASELINE settings (audit finding 1), so mult = 1 at the baseline for every (n, i): the level, the stay-length mix and
// the lead-time mix are exactly what the requests showed. v7/v8 solved ref_n so that the kept share equalled v6's
// (1 - discount) ^ -1.5 over the lead classes (q, the lead curve CUT to the leads still reachable from the day the
// arrivals are drawn from, t0); that kept v6's level, and with it v6's double count of the discounts (the requests the
// level was learnt from had already taken them). q and the cut are still used to weight the displayed `ref`.
// Baseline = ctx.priceRefSettings (the stored settings; buildContext keeps them apart from an evaluation's what-ifs),
// else ctx.s. With no market the nightly base price itself is renormalised with c (ref follows it), so a change to the
// base price moves demand only where the hotel basket gives a market reference (v9, marketFor).
// Everything is in RECEIVED money (after all Airbnb fees), as every income figure the model is calibrated on: nightly =
// the base price (received, before discounts), cleaning = received cleaning (receivedCleaningFees). No guest or host fee
// is modelled (guestFeePct 0): a fee that is a constant share of what the guest pays cancels in the price ratio, and the
// total kept by Airbnb was about the same (~18%) before and after its switch to host-only fees.
// Received cleaning fee, as {perStay, shortStay, shortStayMaxNights} for cleaningFeeFor. guestprice.js holds the LISTED
// fees per listing (with the short-stay fee); they are scaled to received money by one factor, the room's calibrated
// cleaning income (what your earnings rows show you received, or the room's setting) over the BASELINE listed per-stay
// fee. So at the baseline a normal stay pays exactly the calibrated figure, and a what-if listed fee in
// s.guestPrice.cleaningFees moves the received fee in proportion. A listing with no listed fee: the calibrated figure,
// no short-stay fee. No calibrated figure (0): the listed fees as they are.
function receivedCleaningFees(s, refS, listingId, clean) {
const listedRef = guestPriceSettings(refS).cleaningFees[listingId];
const listed = guestPriceSettings(s).cleaningFees[listingId];
const c = Number(clean) || 0;
const perRef = listedRef ? Number(listedRef.perStay) || 0 : 0;
const k = c > 0 && perRef > 0 ? c / perRef : 1;
if (!listed) return { perStay: c };
const sc = (v) => (v == null || v === '' ? null : Number(v) * k);
return { perStay: sc(listed.perStay) || 0, shortStay: sc(listed.shortStay), shortStayMaxNights: listed.shortStayMaxNights };
}
// Cached on params (not enumerable, so a structuredClone of a context never meets the WeakMap), by settings object.
function responseCache(ctx, params) {
if (!params._v7) Object.defineProperty(params, '_v7', { value: new WeakMap(), enumerable: false });
const s = ctx.s; const refS = ctx.priceRefSettings || s;
let a = params._v7.get(s); if (!a) { a = new WeakMap(); params._v7.set(s, a); }
let b = a.get(refS); if (!b) { b = new Map(); a.set(refS, b); }
return b;
}
// `t0`: the day number the arrivals for c are drawn from (leads of at most c - t0 days); null = every lead.
// v9: with a market reference for (room, c) (marketFor), the response is built against it; without one, v8's exactly.
function guestResponse(ctx, params, ri, c, t0 = null) {
return responseWith(ctx, params, ri, c, t0, marketFor(ctx, params, ri, c));
}
function responseWith(ctx, params, ri, c, t0, mk) {
const cache = responseCache(ctx, params);
const exMax = Math.max(voidCutMax(ctx.s), (Number(ctx.planMaxPct) || 0) / 100);
// A reach the lead-time curve has all but finished by counts as uncut (shares the build across dates).
let reach = t0 == null || c - t0 < 0 ? null : c - t0;
if (reach != null && leadCdf(params, c, reach) >= 1 - 1e-6) reach = null;
const rk = reach == null ? 'u' : reach;
const mkKey = mk ? mk.id : '';
const key = `d|${ri}|${c}|${exMax}|${rk}|${mkKey}`;
let r = cache.get(key);
if (r) return r;
const base = basePrice(ctx, params, ri, c);
// v8: each stay length's nightly price is the mean of its own nights' base prices (basePrice, the figure nightBreakdown's
// list price shows), so the shape is keyed by the next LOS_MAX nights' prices, not the check-in night's alone.
const nights = new Float64Array(LOS_MAX);
for (let j = 0; j < LOS_MAX; j++) nights[j] = j === 0 ? base : basePrice(ctx, params, ri, c + j);
const shapeKey = `s|${ri}|${monthOf(c)}|${isChristmas(c) ? 1 : 0}|${nights.join(',')}|${exMax}|${rk}|${mkKey}`;
r = cache.get(shapeKey);
if (!r) { r = buildResponse(ctx, params, ri, c, base, exMax, reach, nights, mk); cache.set(shapeKey, r); }
cache.set(key, r);
return r;
}

// ---- v9: the market reference -------------------------------------------------------------------------------------
// The basket median for one night, from samples taken no later than `asOf` (YYYY-MM-DD), as hotelbasket.js's
// basketReference works it out (newest attempt per hotel and check-in date, failures included, then the successful
// ones; per hotel interpolated between its samples of the same kind of night; median over hotels; null under 2
// hotels), with three differences so a backtest cannot see the future: the samples come from `samples` (ctx.hotelPrices)
// not data, only those sampled by `asOf` count, and `minCheckin` (default asOf; null = none) replaces "today".
// `extrapolate: false` drops a hotel whose price for the date would come from beyond its sampled dates.
// selfTest checks it equals basketReference(room, date) with asOf = today and data.hotelPrices.
const basketPrep = new WeakMap(); // samples array -> Map(`${basket}|${asOf}|${minCheckin}` -> {hotelId: [samples]})
function basketIndex(samples, basket, asOf, minCheckin) {
let byArr = basketPrep.get(samples); if (!byArr) { byArr = new Map(); basketPrep.set(samples, byArr); }
const k = `${basket}|${asOf}|${minCheckin}`;
let idx = byArr.get(k);
if (idx) return idx;
const best = new Map();
samples.forEach((r) => {
if (!r || r.basket !== basket || !r.checkin || !r.sampledAt) return;
if (asOf && String(r.sampledAt).slice(0, 10) > asOf) return;
const kk = `${r.hotel}|${r.checkin}`; const b = best.get(kk); if (!b || r.sampledAt > b.sampledAt) best.set(kk, r);
});
idx = {};
best.forEach((r) => {
if (!(r.ok && Number(r.price) > 0) || (minCheckin && r.checkin < minCheckin)) return;
(idx[r.hotel] || (idx[r.hotel] = [])).push({ ...r, price: Number(r.price) });
});
byArr.set(k, idx);
return idx;
}
function basketAt(samples, basket, date, { asOf = null, minCheckin = asOf, extrapolate = true } = {}) {
if (!Array.isArray(samples) || !samples.length) return null;
const idx = basketIndex(samples, basket, asOf, minCheckin);
const per = [];
HOTELS.filter((h) => h.basket === basket && h.status !== 'blocked').forEach((h) => {
const own = idx[h.id];
if (!own || !own.length) return;
const at = hotelPriceAt(own, date);
if (at && (extrapolate || !at.extrapolated)) per.push(at.price);
});
return per.length < 2 ? null : median(per);
}
const NO_RHO = {};
// Per params (non-enumerable), by samples array, baseline settings and held ratios, so contexts sharing a calibration
// share the work and a context with other samples or held ratios never meets another's.
function marketCache(ctx, params) {
if (!params._v9) Object.defineProperty(params, '_v9', { value: new WeakMap(), enumerable: false });
const refS = ctx.priceRefSettings || ctx.s;
let a = params._v9.get(ctx.hotelPrices); if (!a) { a = new WeakMap(); params._v9.set(ctx.hotelPrices, a); }
let b = a.get(refS); if (!b) { b = new WeakMap(); a.set(refS, b); }
const held = ctx.marketRho || NO_RHO;
let m = b.get(held); if (!m) { m = new Map(); b.set(held, m); }
return m;
}
// The basket median for room ri on night d (a day number), known on ctx.today, or null.
function marketNight(ctx, params, ri, d) {
const cache = marketCache(ctx, params);
const key = `n|${ctx.today}|${ri}|${d}`;
if (cache.has(key)) return cache.get(key);
const v = basketAt(ctx.hotelPrices, basketOfRoom(ctx.rooms[ri]), dayStr(d), { asOf: ctx.today });
cache.set(key, v);
return v;
}
// Mean basket median over nights c .. c+n-1, n = 1..LOS_MAX (nights with no basket left out), or null when c has none.
function marketMeans(ctx, params, ri, c) {
const m1 = marketNight(ctx, params, ri, c);
if (m1 == null) return null;
const M = new Float64Array(LOS_MAX + 1);
let acc = 0; let k = 0;
for (let n = 1; n <= LOS_MAX; n++) { const v = n === 1 ? m1 : marketNight(ctx, params, ri, c + n - 1); if (v != null) { acc += v; k++; } M[n] = acc / k; }
return M;
}
/// {id, rhoN, M} for room ri and check-in c, or null (v8 for that date): no samples, c outside [today, today +
// MARKET_HORIZON_DAYS), no basket for c, or no ratio for c's cell. rhoN[n] = the ratio for c's month, c's weekday and
// stay length n (NaN = none: that length keeps v8's reference).
const rhoCell = (m, w, n) => `${m}|${w}|${n}`;
function marketFor(ctx, params, ri, c) {
if (!flagsOf(ctx).market) return null; // market off: the own-price reference everywhere, as v8
if (!Array.isArray(ctx.hotelPrices) || !ctx.hotelPrices.length) return null;
const T = dayNum(ctx.today);
if (c < T || c >= T + MARKET_HORIZON_DAYS) return null;
const cache = marketCache(ctx, params);
const key = `f|${ctx.today}|${ri}|${c}`;
if (cache.has(key)) return cache.get(key);
let out = null;
const M = marketMeans(ctx, params, ri, c);
if (M) {
const cells = marketRhoFor(ctx, params, ri);
const rhoN = new Float64Array(LOS_MAX + 1).fill(NaN);
let any = false;
for (let n = 1; n <= LOS_MAX; n++) { const v = Number(cells[rhoCell(monthOf(c), dowOf(c), n)]); if (v > 0) { rhoN[n] = v; any = true; } }
if (any) out = { id: `${rhoN.join(',')}|${M.join(',')}`, rhoN, M };
}
cache.set(key, out);
return out;
}
// The ratios for room ri, one per cell (month of check-in, weekday of check-in, stay length; absent = no covered date),
// and how they were set (see the header): held (ctx.marketRho), else no-shift rho0 times the history factor.
// Why per cell and not one per month: the stay-length and weekday mixes were learnt from what guests booked at your
// prices, so they already carry where your price sits against the market by length and weekday (a weekend premium
// larger than the hotels', a cleaning fee). One ratio per month tilted the mix at today's prices (a first build: the
// same bookings as v8 but +3% nights in the selfTest's January, towards long stays). Per cell, the learnt mixes stand
// at today's prices and only a price change against the market, or the market moving on particular dates (an event,
// a trend within the month), moves demand.
function marketRhoFor(ctx, params, ri) {
return marketRhoDetail(ctx, params, ri).rho;
}
function marketRhoDetail(ctx, params, ri) {
const cache = marketCache(ctx, params);
const key = `r|${ctx.today}|${ri}`;
if (cache.has(key)) return cache.get(key);
const roomKey = ctx.rooms[ri].key;
let out;
const held = ctx.marketRho && ctx.marketRho[roomKey];
if (held) {
const cells = held.rho && typeof held.rho === 'object' ? held.rho : held;
out = { rho: Object.fromEntries(Object.entries(cells).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)])), source: 'held' };
cache.set(key, out);
return out;
}
const T = dayNum(ctx.today);
const refS = ctx.priceRefSettings || ctx.s;
const ctxB = refS === ctx.s ? ctx : { ...ctx, s: refS };
// Per cell: the terms q_i x mult8 (v8's multiplier at the stored settings, lead curve uncut) with log(P_n / M_n) and
// their elasticity, one per covered check-in date and lead class.
const terms = new Map();
let wT = 0; let logT = 0; // r_today: weekday-weighted geometric mean of P / M over the covered dates (1 night)
for (let c = T; c < T + MARKET_HORIZON_DAYS; c++) {
const M = marketMeans(ctx, params, ri, c);
if (!M) continue;
const w = params.dowW[dowOf(c)];
wT += w; logT += w * Math.log(basePrice(ctx, params, ri, c) / M[1]);
const r8 = responseWith(ctxB, params, ri, c, null, null);
if (r8.ref == null) continue;
const K = r8.q.length;
for (let n = 1; n <= LOS_MAX; n++) {
const lr = Math.log(r8.nightlyOf[n] / M[n]);
const ck = rhoCell(monthOf(c), dowOf(c), n);
let ts = terms.get(ck); if (!ts) { ts = []; terms.set(ck, ts); }
for (let i = 0; i < K; i++) {
if (!(r8.q[i] > 0)) continue;
const lead = i < r8.cuts.length ? r8.cuts[i] : (r8.cuts.length ? r8.cuts[r8.cuts.length - 1] : 0) + 1;
ts.push({ w: r8.q[i] * r8.mult(n, lead), lr, e: r8.eps[i] });
}
}
}
// rho0 for a cell solves sum w (P_n / (rho M_n)) ^ e = sum w: at these prices the cell expects v8's bookings. The left
// side rises with rho (e < 0), so a bisection on log rho finds it.
const rho0 = {};
terms.forEach((ts, ck) => {
const W = ts.reduce((a, t) => a + t.w, 0);
if (!(W > 0)) return;
if (ts.every((t) => Math.abs(t.e) < 1e-12)) { rho0[ck] = Math.exp(ts.reduce((a, t) => a + t.w * t.lr, 0) / W); return; } // no response to price: rho makes no difference
const g = (y) => { let v = 0; for (const t of ts) v += t.w * Math.exp(t.e * (t.lr - y)); return v; };
let lo = Infinity; let hi = -Infinity; ts.forEach((t) => { if (t.lr < lo) lo = t.lr; if (t.lr > hi) hi = t.lr; });
lo -= 10; hi += 10;
for (let it = 0; it < 100; it++) { const mid = (lo + hi) / 2; if (g(mid) < W) lo = mid; else hi = mid; }
rho0[ck] = Math.exp((lo + hi) / 2);
});
// History: each stay's raw nightly (today's stage, discounts undone) over the basket on its own nights, from samples
// taken no later than that night and no later than today, never extrapolated; its check-in night must have one.
const basket = basketOfRoom(ctx.rooms[ri]);
const ratios = [];
(params.marketSamples ? params.marketSamples[ri] : []).forEach((x) => {
let acc = 0; let k = 0;
for (let j = 0; j < x.nights; j++) {
const d = x.start + j;
const v = basketAt(ctx.hotelPrices, basket, dayStr(d), { asOf: d < T ? dayStr(d) : ctx.today, minCheckin: null, extrapolate: false });
if (v != null) { acc += v; k++; } else if (j === 0) return;
}
if (k > 0) ratios.push(x.cur / (acc / k));
});
const n = ratios.length;
const rHist = n ? median(ratios) : null;
const rToday = wT > 0 ? Math.exp(logT / wT) : null;
const wFit = n >= MARKET_FIT_MIN && rHist > 0 && rToday > 0 ? n / (n + MARKET_FIT_K) : 0;
const factor = wFit > 0 ? Math.pow(rHist / rToday, wFit) : 1;
const rho = Object.fromEntries(Object.entries(rho0).map(([k, v]) => [k, v * factor]));
out = { rho, rho0, factor, n, rHist, rToday, weightOnHistory: wFit, source: wFit > 0 ? 'history' : 'no-shift' };
cache.set(key, out);
return out;
}
// The ratios a context's calibration settles on, per room key ({`month|weekday|nights`: ratio}), to hold them for a
// what-if: ctx2.marketRho = marketRhoOf(baseline). `detail: true` adds how they were set.
function marketRhoOf(ctx, { detail = false } = {}) {
const params = calibrate(ctx);
return Object.fromEntries(ctx.rooms.map((room, ri) => { const d = marketRhoDetail(ctx, params, ri); return [room.key, detail ? { ...d, rho: { ...d.rho } } : { ...d.rho }]; }));
}
function buildResponse(ctx, params, ri, c, base, exMax, reach = null, nights = null, mk = null) {
const s = ctx.s; const refS = ctx.priceRefSettings || s;
const listingId = (params.roomListing || [])[ri] || null;
const disc = discountsOf(s, 'airbnb', listingId); const discRef = discountsOf(refS, 'airbnb', listingId);
// v8: the nightly price of an n-night stay is the mean base price over its own n nights (nightlyOf[n]); v7 used the
// check-in night's for every length. With no night prices given, every length takes `base` (v7's figure).
const nightlyOf = new Float64Array(LOS_MAX + 1);
{ let acc = 0; for (let n = 1; n <= LOS_MAX; n++) { acc += nights ? nights[n - 1] : base; nightlyOf[n] = acc / n; } }
const nightly = base;
const feesOf = (x) => receivedCleaningFees(x, refS, listingId, params.prices[ri].clean);
const fees = feesOf(s); const feesRef = feesOf(refS);
const gf = 0; const gfRef = 0;
const month = monthOf(c);
const snDays = Number(elasticitySettings(s).shortNoticeDays) || 0;
// Lead classes: within each, every discount step and the short-notice elasticity apply alike.
const cuts = [...new Set([...disc.shortNotice, ...discRef.shortNotice].map((st) => Number(st.days)).filter((k) => k > 0).concat(snDays > 0 ? [snDays] : []))].sort((x, y) => x - y);
const reps = [...cuts, (cuts.length ? cuts[cuts.length - 1] : 0) + 1];
const K = reps.length;
const eps = reps.map((L) => elasticityFor(s, { listingId, month, leadDays: L }).value);
// The lead-class shares, cut to the leads reachable (at most `reach` days) when there is a reach.
const cdfAt = (k) => leadCdf(params, c, reach == null ? k : Math.min(k, reach));
const upTo = (i) => (i < cuts.length ? cdfAt(cuts[i]) : reach == null ? 1 : cdfAt(reach));
const q = reps.map((_, i) => upTo(i) - (i > 0 ? upTo(i - 1) : 0));
const cdf = params.losCdf;
const allIn = (n, i, ex, cur) => allInGuestPrice({ nightly: nightlyOf[n], nights: n, cleaningFee: cleaningFeeFor(cur ? fees : feesRef, n), leadDays: reps[i], disc: cur ? disc : discRef, extraDiscount: ex, guestFeePct: cur ? gf : gfRef }).perNight;
// v9 (audit finding 1): the reference for a request of n nights in lead class i is its OWN all-in price at the baseline
// settings, so at the baseline every request is kept with the same probability (mult 1) whatever its length or lead.
// The requests the level, the stay-length curve and the lead-time curve were learnt from were made at those settings,
// so they already carry the discounts' effect; v7/v8 solved the reference so that the kept share equalled v6's
// (1 - discount) ^ -1.5 and so counted the short-notice and length discounts twice (the level ran E6 = sum p q f6,
// about 1.05-1.12, too high, and the mix tilted to long and late stays). Only a departure from the baseline (a what-if
// discount or cleaning fee, the gap discount, a void plan, and in v9 the market) now moves demand, by the room's
// elasticity for that month, lead and stay length: the same reasoning the top-rated-guest and new-listing discounts
// already follow (playArrivals). refS.elasticity (v6's 1.5) is no longer read by the response. One ref per (n, i):
// every length, not only those on the curve, as a 1-night extra can come.
const refs = new Float64Array((LOS_MAX + 1) * K);
let logRef = 0; let wRef = 0; let solved = eps.some((e) => e !== 0);
let E6 = 1; // the expected multiplier at the baseline: 1 by construction (kept so the selfTest and display still read it)
if (flagsOf(ctx).fix1) {
for (let n = 1; n <= LOS_MAX && solved; n++) {
const p = (cdf[n] || 0) - (cdf[n - 1] || 0);
for (let i = 0; i < K; i++) { refs[n * K + i] = allIn(n, i, 0, false); if (p > 0 && q[i] > 0) { logRef += p * q[i] * Math.log(refs[n * K + i]); wRef += p * q[i]; } }
}
} else {
// fix1 off: v8's reference, one per stay length, solved so that the kept share at the baseline equals v6's
// (1 - discount) ^ -elasticity over the lead classes (E6 above 1 with discounts: the double count of audit finding 1).
const eps6 = Number(refS.elasticity) || 0;
E6 = 0;
for (let n = 1; n <= LOS_MAX && solved; n++) {
let E6n = 0; const terms = [];
for (let i = 0; i < K; i++) {
if (!(q[i] > 0)) continue;
E6n += q[i] * Math.pow((1 - stepPct(discRef.shortNotice, 'days', reps[i])) * (1 - stepPct(discRef.length, 'nights', n)), -eps6);
terms.push({ w: q[i], la: Math.log(allIn(n, i, 0, false)), e: eps[i] });
}
if (!terms.length || !(E6n > 0)) { solved = false; break; }
let x;
const e0 = terms[0].e;
if (terms.every((t) => t.e === e0)) {
let S = 0; terms.forEach((t) => { S += t.w * Math.exp(t.e * t.la); });
x = (Math.log(S) - Math.log(E6n)) / e0;
} else {
const g = (y) => { let v = 0; for (const t of terms) v += t.w * Math.exp(t.e * (t.la - y)); return v; };
let lo = Math.min(...terms.map((t) => t.la)) - 20; let hi = Math.max(...terms.map((t) => t.la)) + 20;
for (let it = 0; it < 80; it++) { const mid = (lo + hi) / 2; if (g(mid) < E6n) lo = mid; else hi = mid; }
x = (lo + hi) / 2;
}
for (let i = 0; i < K; i++) refs[n * K + i] = Math.exp(x);
const p = (cdf[n] || 0) - (cdf[n - 1] || 0);
if (p > 0) { E6 += p * E6n; logRef += p * x; wRef += p; }
}
}
// `ref`, for display and the selfTest: the stay-length and lead-class weighted (geometric) mean of the references.
let ref = solved && wRef > 0 ? Math.exp(logRef / wRef) : null;
// v9: against the market. ref8_ni / nightlyOf[n] is the discount and cleaning-fee structure of the own-price reference
// (free of the nightly price itself when there is no cleaning fee); rho_n x M_n, the market at the room's relative
// position, stands in for the nightly price. With no market (mk null) the references are the own-price ones, untouched.
const refs8 = refs;
let refsUsed = refs;
if (mk && ref != null) {
refsUsed = new Float64Array((LOS_MAX + 1) * K);
let lr = 0; let wr = 0;
for (let n = 1; n <= LOS_MAX; n++) {
const p = (cdf[n] || 0) - (cdf[n - 1] || 0);
for (let i = 0; i < K; i++) {
refsUsed[n * K + i] = mk.rhoN[n] > 0 ? refs[n * K + i] * mk.rhoN[n] * mk.M[n] / nightlyOf[n] : refs[n * K + i];
if (p > 0 && q[i] > 0) { lr += p * q[i] * Math.log(refsUsed[n * K + i]); wr += p * q[i]; }
}
}
ref = wr > 0 ? Math.exp(lr / wr) : ref;
}
const classOf = (lead) => { for (let i = 0; i < cuts.length; i++) if (lead <= cuts[i]) return i; return K - 1; };
const tab = new Float64Array((LOS_MAX + 1) * K).fill(1);
let B = 1;
if (ref != null) {
for (let n = 1; n <= LOS_MAX; n++) {
for (let i = 0; i < K; i++) {
const m0 = demandMultiplier(allIn(n, i, 0, true), refsUsed[n * K + i], eps[i]);
tab[n * K + i] = m0;
B = Math.max(B, m0, exMax > 0 ? demandMultiplier(allIn(n, i, exMax, true), refsUsed[n * K + i], eps[i]) : 0);
}
}
}
const mult = (los, lead, ex = 0) => {
if (ref == null) return 1;
const n = Math.min(LOS_MAX, Math.max(1, los)); const i = classOf(lead);
return ex > 0 ? demandMultiplier(allIn(n, i, ex, true), refsUsed[n * K + i], eps[i]) : tab[n * K + i];
};
// allInAt: the all-in price per night a request of `los` nights, `lead` days ahead, sees at the current settings.
const allInAt = (los, lead, ex = 0) => allIn(Math.min(LOS_MAX, Math.max(1, los)), classOf(lead), ex, true);
// refAt: the reference that request is set against (own all-in price at the baseline, or the market's stand-in for it).
const refAt = (los, lead) => (ref == null ? null : refsUsed[Math.min(LOS_MAX, Math.max(1, los)) * K + classOf(lead)]);
return { ref, refs: refsUsed, refs8, K, market: mk ? { rhoN: mk.rhoN, M: mk.M } : null, reach, B, base, nightly, nightlyOf, allInAt, refAt, eps, cuts, q, E6, mult, fees, guestFee: gf, listingId };
}

// ---- One simulated future -------------------------------------------------------------------

// Void plans: what you set on Airbnb for a stretch of nights (a minimum stay and/or a price cut). `plans` = [{ri, from, to (exclusive),
// minNights|null, pct}] in day numbers; they change only how arrivals are played, never the demand.
function normalisePlans(ctx) {
const T = dayNum(ctx.today);
const out = [];
(Array.isArray(ctx.s.voidPlans) ? ctx.s.voidPlans : []).forEach((p) => {
const ri = ctx.rooms.findIndex((r) => r.key === p.roomKey);
if (ri < 0 || !p.from || !p.to || dayNum(p.to) <= T) return;
const min = p.minNights == null || p.minNights === '' ? null : Math.max(1, Number(p.minNights) || 1);
const pct = Math.min(90, Math.max(0, Number(p.discountPct) || 0));
if (min == null && !pct) return;
out.push({ ri, from: dayNum(p.from), to: dayNum(p.to), minNights: min, pct });
});
return out;
}
function planAt(plans, ri, c) {
if (!plans) return null;
for (const p of plans) if (p.ri === ri && c >= p.from && c < p.to) return p;
return null;
}

// Request arrivals for every room and check-in date in [from, to), all arriving on or after
// `todayN` (those that arrived before today already did whatever they did). `lam(roomIdx, c)`
// is the eventual number of requests for check-in date c, before price thinning.
// `extra` ({roomIdx: fraction}): requests for 1 night on top of the usual ones, in rooms whose minimum stay has
// been lowered below the one the demand was calibrated under (see ONE_NIGHT_DEMAND_PCT).
function drawArrivals(ctx, params, { from, to, todayN, lam, rooms, extra = null, rngX = null }, rng) {
const out = [];
const oneNight = (Number(ctx.s.oneNightDemandPct ?? ONE_NIGHT_DEMAND_PCT) || 0) / 100;
const cancels = flagsOf(ctx).fix6 && Number(params.cancelRate) > 0; // v9: the cancellation draw is taken only when it can be used, so a rate of 0 (or fix6 off) draws as v8 did
rooms.forEach((ri) => {
for (let c = Math.max(from, todayN); c < to; c++) {
const boost = guestResponse(ctx, params, ri, c, todayN).B; // v7: per check-in date and reach (v6: maxBoost per room)
const daysLeft = todayN == null ? null : c - todayN;
const share = daysLeft == null ? 1 : leadCdf(params, c, daysLeft);
const dm = todayN == null ? 1 : demandAt(ctx, ri, c); // an event's or set rate's demand lift (see demandAt)
const k = poisson(rng, lam(ri, c) * dm * params.dowW[dowOf(c)] * boost * share);
for (let j = 0; j < k; j++) {
const L = sampleLead(params, c, daysLeft, rng);
out.push({ room: ri, c, los: sampleLos(params, rng), at: c - L, lead: L, u: rng(), tie: rng(), cu: cancels ? rng() : undefined, t0: todayN }); // v7: t0, the reach guestResponse was cut to; v9: cu, the cancellation draw (playArrivals)
}
const planLow = ctx.plans && ctx.plans.length ? planAt(ctx.plans, ri, c) : null;
const planOpens = planLow && planLow.minNights != null && planLow.minNights < (Number(ctx.rooms[ri].minNights) || 1);
// x1: drawn only because the void grid might drop the minimum to 1 night here; playArrivals keeps one only if, when it
// arrives, it lands in a void (and at a lead) where the grid does (voidMin1).
const gridX1 = !(extra && extra[ri]) && !planOpens && (Number(ctx.rooms[ri].minNights) || 1) > 1 && voidMin1Any(ctx.s);
const exFrac = (extra && extra[ri]) || (planOpens || gridX1 ? oneNight : 0);
if (exFrac) {
// The 1-night extras come from their own random stream when one is given, so lowering a minimum stay leaves the
// ordinary arrivals exactly as they were (what lets a what-if be compared with the same draws).
const rx = rngX || rng;
const k1 = poisson(rx, lam(ri, c) * dm * params.dowW[dowOf(c)] * boost * share * exFrac);
for (let j = 0; j < k1; j++) {
const L = sampleLead(params, c, daysLeft, rx);
out.push({ room: ri, c, los: 1, at: c - L, lead: L, u: rx(), tie: rx(), cu: cancels ? rx() : undefined, t0: todayN, x1: gridX1 || undefined });
}
}
}
});
out.sort((a, b) => a.at - b.at || a.tie - b.tie);
return out;
}

// Plays the arrivals into one room calendar set. occ[ri] is a Uint8Array over [base, base+len)
// (1 = taken). `block` (optional): the request, {room, ci, co, until}: its nights count as taken
// for arrivals before `until` and are freed from then on (a cancellation). Returns the bookings.
function playArrivals(ctx, params, arrivals, occ, base, { block = null, minNights, len }) {
const s = ctx.s;
const discs = ctx.rooms.map((_, i) => roomDiscount(ctx, params, i));
// Discounts that change what a booking pays but are not played as a price cut the guest responds to (the demand
// level already reflects them): the expected top-rated-guest discount, and the new-listing discount on bookings made
// while the room's listing is still short of its third review.
const topRated = discs.map((d) => 1 - topRatedOf(s, d));
const newPct = newListingPctOf(s);
const newUntil = ctx.rooms.map((_, i) => { const st = params.stages && params.stages.get((params.roomListing || [])[i]); return newPct > 0 && (params.roomStage || [])[i] === 'new' && st ? st.newUntil : -Infinity; });
const tiersOn = voidCutMax(s) > 0;
// v9 (audit finding 6): a simulated booking is cancelled with probability params.cancelRate (the rate learnt from your
// cancelled stays, as the evaluator already applies to the request it judges), at a moment drawn uniformly between its
// booking and its check-in; its nights are held until then and free again after (so a later request can re-book them),
// and it is not returned. v8 booked for good, so the projected nights ran above what stays booked by the cancellation
// rate net of re-booking, and the backtest's "actual" (nights still booked today) was not what the projection meant.
// The draw is the arrival's own `cu` (drawArrivals), so accept and reject futures cancel the same bookings. An arrival
// with no `cu` (a made-up one) never cancels. Not modelled: the late/early split (lateShare) of when they cancel.
const flags = flagsOf(ctx);
const cancelRate = flags.fix6 ? Math.min(0.9, Math.max(0, Number(params.cancelRate) || 0)) : 0; // fix6 off: booked for good, as v8
const pending = []; // cancellations due, by the day they happen

const booked = [];
let blocked = !!block;
if (block) for (let d = block.ci; d < block.co; d++) occ[block.room][d - base] = 1;
for (const a of arrivals) {
if (blocked && a.at >= block.until) {
for (let d = block.ci; d < block.co; d++) occ[block.room][d - base] = 0;
blocked = false;
}
while (pending.length && pending[0].at <= a.at) {
const p = pending.shift(); const op = occ[p.b.room];
for (let i = Math.max(0, p.b.ci - base); i < p.b.co - base && i < len; i++) op[i] = 0;
}
const o = occ[a.room];
const i0 = a.c - base;
const i1 = i0 + a.los;
if (i0 < 0) continue;
let free = true;
for (let i = i0; i < Math.min(i1, len); i++) if (o[i]) { free = false; break; }
if (!free) continue;
let gs = i0; while (gs > 0 && !o[gs - 1]) gs--;
let ge = i1; while (ge < len && !o[ge]) ge++;
const boundedL = gs > 0;
const boundedR = ge < len;
const exactFill = i0 === gs && i1 === ge && boundedL && boundedR;
const plan = ctx.plans && ctx.plans.length ? planAt(ctx.plans, a.room, a.c) : null;
// The grid drops the minimum to 1 night in a short void close in (voidMin1), as you do by hand; a plan's own minimum wins.
const gridOpen = boundedL && boundedR && voidMin1(s, ge - gs, a.lead);
const min = plan && plan.minNights != null ? plan.minNights : gridOpen ? 1 : (minNights[a.room] || 1);
if (a.x1 && !gridOpen) continue; // a hidden 1-night request that didn't land where the grid opens the room to it
if (a.los < min && !exactFill) continue;
const before = i0 - gs;
const after = ge - i1;
const orphan = (boundedL && before > 0 && before < min) || (boundedR && after > 0 && after < min);
if (orphan && a.lead > 7) continue;
const voidCut = tiersOn && boundedL && boundedR ? voidCutFor(s, ge - gs, a.lead) : 0;
// Your own cut on top of the price: a void plan's, else your void-filling cut (voidCutFor: the void's length and how close
// in the booking comes). On a night whose rate you've set as an infill or short-notice rate, none: the rate already holds
// the cut. On one set for any other reason (an event, the season), the void cut still applies: it is the cut you'd make
// later if the night were still free in a short void close in.
const fixedRate = setRateAt(ctx, a.room, a.c);
const cutIn = fixedRate && (fixedRate.reason === 'infill' || fixedRate.reason === 'short-notice');
const ex = cutIn ? 0 : !fixedRate && plan && plan.pct > 0 ? plan.pct / 100 : voidCut;
const factor = (1 - stepPct(discs[a.room].shortNotice, 'days', a.lead)) * (1 - stepPct(discs[a.room].length, 'nights', a.los)) * (1 - ex);
// v7: the guest responds to the all-in price (see guestResponse); the extra cut is the same one `factor` takes.
const gr = guestResponse(ctx, params, a.room, a.c, a.t0); // the same response the arrival was drawn under
if (a.u > gr.mult(a.los, a.lead, ex) / gr.B) continue; // the guest doesn't take it at this price
for (let i = i0; i < i1 && i < len; i++) o[i] = 1;
// clean (v9, audit finding 3): the received cleaning fee this booking pays, the one its guest was priced at (gr.fees,
// receivedCleaningFees at the current settings): the short-stay fee on a short stay. v8 credited the per-stay fee to every booking.
const b = { room: a.room, ci: a.c, co: a.c + a.los, factor: factor * topRated[a.room] * (a.at < newUntil[a.room] ? 1 - newPct : 1), at: a.at, lead: a.lead, clean: flags.fix3 ? cleaningFeeFor(gr.fees, a.los) : undefined }; // fix3 off: the readers fall back to the per-stay figure, as v8
booked.push(b);
if (cancelRate > 0 && a.cu != null && a.cu < cancelRate) {
const at = a.at + (a.cu / cancelRate) * (a.c - a.at); // cu / cancelRate is uniform on [0, 1) given the cancellation
b.cancelled = true; // known now; its nights are only released when `at` comes (the release loop above)
let k = pending.length; while (k > 0 && pending[k - 1].at > at) k--;
pending.splice(k, 0, { at, b });
}
}
if (blocked) for (let d = block.ci; d < block.co; d++) occ[block.room][d - base] = 1;
return cancelRate > 0 ? booked.filter((b) => !b.cancelled) : booked;
}

// ---- Demand: requests per check-in date -------------------------------------------------------
//
// rate(room, month) = London's seasonal shape (Inside Airbnb, marketdata.js) x the room's own level x a monthly
// adjustment from the room's own requests x the review's demand factor.
// The level and the adjustment come from requests, not from occupancy: each past week, every check-in date could
// only draw the requests that were still possible then (the nights had to be open, and the stay had to fit the
// open run and meet the minimum stay in force), so the requests that arrived are divided by that exposure. A month
// that was full, or held by one long booking, offered almost no exposure: it says nothing either way, and London's
// shape stands in for it. A tight gap offers little exposure, so a request that lands in one counts for more.

const weekStartN = (n) => n - ((n + 3) % 7); // Monday

// Every ask for a room's listings: requests and enquiries by the day they landed, plus bookings that never had a
// request (instant bookings, and stays known only from the calendar or the ledger), by the day they were made.
// A booking is counted once: an earnings row or a stay that a request already stands for (its reservation, its
// confirmation code, or the same listing and check-in) is left out, and so is a stay an earnings row stands for.
// A stay with no booking date is left out altogether: an ask needs the day it arrived, and inventing one would put
// it in the wrong week's count and give it a made-up lead time.
function asksFor(ctx, ids) {
const reqs = ctx.requests.filter((q) => ids.has(q.listingId) && q.receivedAt && q.checkin);
const codes = new Set(reqs.map((q) => q.confirmationCode).filter(Boolean));
const keys = new Set(reqs.map((q) => `${q.listingId}|${q.checkin}`));
const reserved = new Set(reqs.map((q) => q.reservationId).filter(Boolean));
const asks = reqs.map((q) => ({ t: dayNum(q.receivedAt), listingId: q.listingId, kind: q.kind === 'enquiry' ? 'enquiry' : 'request', checkin: dayNum(q.checkin), nights: q.checkout ? dayNum(q.checkout) - dayNum(q.checkin) : null, payout: q.kind === 'enquiry' ? null : Number(q.payout) || null, guests: Number(q.guests) > 0 ? Number(q.guests) : null }));
// Bookings the earnings rows account for (as an ask of their own, or as the request they matched), by code and by listing and check-in.
const earnedCodes = new Set();
const earnedKeys = new Set();
(ctx.earnings || []).forEach((e) => {
if (!ids.has(e.listingId) || !e.bookingDate || !e.start) return;
if (e.code) earnedCodes.add(e.code);
earnedKeys.add(`${e.listingId}|${e.start}`);
if (codes.has(e.code) || keys.has(`${e.listingId}|${e.start}`)) return;
asks.push({ t: dayNum(e.bookingDate), listingId: e.listingId, kind: 'request', checkin: dayNum(e.start), nights: e.nights, payout: e.amount, instant: true });
});
const stayKeys = new Set(); // two records of one stay (same listing and check-in) count once
(ctx.stays || []).forEach((x) => {
if (x.noDemand || x.status !== 'stay' || x.unconfirmed || !ids.has(x.listingId) || !x.bookedOn || !x.checkin || !x.checkout) return;
const key = `${x.listingId}|${x.checkin}`;
if (reserved.has(x.id) || keys.has(key) || earnedKeys.has(key) || stayKeys.has(key)) return;
if (x.code && (codes.has(x.code) || earnedCodes.has(x.code))) return;
stayKeys.add(key);
asks.push({ t: dayNum(x.bookedOn), listingId: x.listingId, kind: 'request', checkin: dayNum(x.checkin), nights: dayNum(x.checkout) - dayNum(x.checkin), payout: Number(x.income) || null, unmatched: true });
});
return asks.filter((a) => a.t <= dayNum(ctx.today)).sort((a, b) => a.t - b.t);
}

// What a room had on offer on a past day `t`.
//   open(c, t)  was night c still free? Bookings count from the day they were made (booking date, else the request
//               that became them, else two weeks before arrival); "not offered" spells and calendar blocks count always.
//   minAt(t)    the minimum stay then: the shortest stay anyone had requested by then (a request that exactly filled
//               a gap aside, since those are allowed under the minimum), and no more than PAST_MIN_NIGHTS.
//   fit(t, from, span)  returns c -> the share of stay lengths that could be requested for check-in c as things
//               stood on day t: they fit the open run from c and meet the minimum (or exactly fill a gap shorter than it).
//   allowedAt(c, t)  the same rule as a range: [shortest, longest] stay that could be requested for check-in c on
//               day t, or null when none could. A booking that starts on c is left out of the picture, because it is
//               the ask's own booking (it may be dated the same day as the request that became it).
// params.losCdf is read when fit is called, not here, so calibrate can ask for allowedAt before the curve exists.
function availabilityOf(ctx, params, ri) {
const room = ctx.rooms[ri];
const ids = new Set(room.listingIds);
const reqAt = new Map(ctx.requests.filter((q) => q.reservationId && q.receivedAt).map((q) => [q.reservationId, dayNum(q.receivedAt)]));
const held = [];
ctx.stays.forEach((x) => {
if (!ids.has(x.listingId) || !x.checkin || !x.checkout) return;
const ci = dayNum(x.checkin); const co = dayNum(x.checkout);
const since = x.bookedOn ? dayNum(x.bookedOn) : reqAt.has(x.id) ? reqAt.get(x.id) : ci - (x.longLet ? LONG_LET_LEAD_DAYS : UNDATED_BOOKING_LEAD);
if (x.status === 'cancelled') { if (x.cancelledOn) held.push({ ci, co, since, until: dayNum(x.cancelledOn), booking: true }); return; }
if (x.status === 'stay' || x.unconfirmed) held.push({ ci, co, since, until: Infinity, booking: true });
});
(Array.isArray(ctx.s.unavailable) ? ctx.s.unavailable : []).forEach((u) => { if (u.roomKey === room.key && u.from && u.to) held.push({ ci: dayNum(u.from), co: dayNum(u.to) + 1, since: -Infinity, until: Infinity }); });
// Calendar blocks count only on the listing in use for the room (a sibling listing can be blocked all winter without the room being).
const inUse = activeListingId(room.listingIds, ctx.stays, ctx.today);
roomBlocks(ctx.blocks || [], (ctx.feedListingIds || []).includes(inUse) ? [inUse] : []).forEach((b) => held.push({ ci: dayNum(b.from), co: dayNum(b.to), since: -Infinity, until: Infinity }));
const open = (c, t) => { for (const o of held) if (c >= o.ci && c < o.co && o.since <= t && t < o.until) return 0; return 1; };
const shortest = asksFor(ctx, ids)
.filter((a) => a.kind === 'request' && a.nights >= 1 && a.nights < PAST_MIN_NIGHTS && !(!open(a.checkin - 1, a.t) && !open(a.checkin + a.nights, a.t)))
.map((a) => [a.t, a.nights]);
const minAt = (t) => { let m = PAST_MIN_NIGHTS; for (const [at, n] of shortest) { if (at > t + 7) break; if (n < m) m = n; } return m; };
const allowedAt = (c, t) => {
const taken = (d) => { for (const o of held) if (d >= o.ci && d < o.co && o.since <= t && t < o.until && !(o.booking && o.ci === c)) return true; return false; };
let r = 0;
while (r < LOS_MAX && !taken(c + r)) r++;
const min = minAt(t);
if (r >= min) return [min, r];
return r > 0 && taken(c - 1) ? [r, r] : null;
};
const fit = (t, from = t, span = LEAD_SPAN) => {
const cdf = params.losCdf;
const base = from - 1;
const len = span + LOS_MAX + 2;
const occ = new Uint8Array(len);
for (const o of held) {
if (!(o.since <= t && t < o.until)) continue;
for (let i = Math.max(0, o.ci - base), e = Math.min(len, o.co - base); i < e; i++) occ[i] = 1;
}
const run = new Uint8Array(len + 1);
for (let i = len - 1; i >= 0; i--) run[i] = occ[i] ? 0 : Math.min(LOS_MAX, run[i + 1] + 1);
const min = minAt(t);
return (c) => {
const i = c - base;
if (i < 1 || i >= len) return 0;
const r = run[i];
if (!r) return 0;
if (r >= min) return cdf[r] - (cdf[min - 1] || 0);
return occ[i - 1] && r < LOS_MAX ? cdf[r] - (cdf[r - 1] || 0) : 0;
};
};
return { open, minAt, fit, allowedAt };
}

// What a room's past weeks offered, before the lead-time curve is applied: for each complete week w since its first
// ask (DEMAND_WEEKS at most) and each check-in date c up to LEAD_SPAN days on, London's index x weekday weight x fit,
// added up by how many days ahead c was (d = c - w) and by which lead-time curve c uses. A[k x LEAD_SPAN + d]:
// k = 0..11 the month of c; 12 and 13 are Christmas dates in December and in January, which share the Christmas
// curve but belong to different months of the demand. The lead-time fit (calibrate) tries many curves against this
// one grid, and demandFor applies the fitted one. Also returns the asks counted against it.
// Kept on the context once there is something to keep. null: no asks yet, or no complete week since the first.
// v10 step: 0 before the step starts, 1 once it is complete, linear between (by day number).
function stepRampOf(ctx) {
const s = ctx.s || {};
const ok = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const a = dayNum(ok(s.demandStepFrom) ? s.demandStepFrom : DEMAND_STEP_FROM);
const b = Math.max(a + 1, dayNum(ok(s.demandStepTo) ? s.demandStepTo : DEMAND_STEP_TO));
return (n) => (n <= a ? 0 : n >= b ? 1 : (n - a) / (b - a));
}

function exposureGrid(ctx, params, ri) {
if (ctx.gridCache && ctx.gridCache.has(ri)) return ctx.gridCache.get(ri);
const end = weekStartN(dayNum(ctx.today)); // complete weeks only
// v9 (audit finding 4): an enquiry counts at its weight (s.enquiryWeight, as the stay-length and weekday mixes already
// count it), in the level, the month adjustment, the lead-time fit and the stage demand; v8 counted requests only
// while the doc said enquiries counted. availabilityOf's minimum-stay reading still takes requests only.
const flags = flagsOf(ctx);
const ew = flags.fix4 ? Number(ctx.s.enquiryWeight) || 0 : 0; // fix4 off: requests only, as v8
const ids = new Set(ctx.rooms[ri].listingIds);
const asks = asksFor(ctx, ids).filter((a) => a.checkin >= a.t && (a.kind === 'request' || ew > 0)).map((a) => ({ ...a, w: a.kind === 'enquiry' ? ew : 1 }));
if (!asks.length || !(weekStartN(asks[0].t) < end)) return null;
const first = Math.max(weekStartN(asks[0].t), end - 7 * DEMAND_WEEKS);
const av = availabilityOf(ctx, params, ri);
// v9 (audit finding 2): a month with no stay night and no ask is taken as a month the room was not listed, as the
// occupancy calibration already takes it (calibrate, occ): its weeks offer no exposure and are not counted. Otherwise a
// room whose listings have a gap between them (an old listing gone quiet, a new one not yet live), or one old booking
// two years back, reads as a room nobody wanted for that long (one old stay halved the level in the audit's case). Any
// stay counts (long lets included: a let means the room was on the market at some point). A listed month with
// genuinely no demand and no stay is dropped too, which leans a genuinely quiet room's level up; "not offered" spells
// (s.unavailable) remain the precise tool.
const listedMonth = new Set();
ctx.stays.forEach((x) => { if (x.status !== 'stay' || !ids.has(x.listingId) || !x.checkin || !x.checkout) return; for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) listedMonth.add(dayStr(d).slice(0, 7)); });
asks.forEach((a) => { listedMonth.add(dayStr(a.t).slice(0, 7)); listedMonth.add(dayStr(a.checkin).slice(0, 7)); });
const listedWeek = flags.fix2 ? (w) => listedMonth.has(dayStr(w + 3).slice(0, 7)) : () => true; // fix2 off: every week counts, as v8
// Each date's class and weight, worked out once: the date arithmetic is the slow part.
const days = end - first + LEAD_SPAN;
const cls = new Uint8Array(days);
const weight = new Float64Array(days);
for (let i = 0; i < days; i++) {
const c = first + i; const m = monthOf(c);
cls[i] = isChristmas(c) ? (m === 11 ? 12 : 13) : m;
weight[i] = MARKET_SEASON[m] * params.dowW[dowOf(c)];
}
const A = new Float64Array(14 * LEAD_SPAN);
// v10 step: the same exposure weighted by how far the step had come in that week (stepRamp), so demandFor can scale
// just the post-step part.
const ramp = stepRampOf(ctx);
const Ar = new Float64Array(14 * LEAD_SPAN);
let weeks = 0;
for (let w = first; w < end; w += 7) {
if (!listedWeek(w)) continue;
const fit = av.fit(w + 3, w, LEAD_SPAN);
const r = ramp(w + 3);
for (let d = 0; d < LEAD_SPAN; d++) {
const F = fit(w + d);
if (F > 0) { const i = w + d - first; const v = weight[i] * F; A[cls[i] * LEAD_SPAN + d] += v; if (r > 0) Ar[cls[i] * LEAD_SPAN + d] += v * r; }
}
weeks++;
}
const out = { A, Ar, asks: asks.filter((a) => a.t >= first && a.t < end), first, end, weeks, listedWeek };
(ctx.gridCache || (ctx.gridCache = new Map())).set(ri, out);
return out;
}
// A grid's exposure by month of the year under a lead-time curve: each cell times the share of that date's requests
// due in the week (those arriving between d - 6 and d days ahead).
function exposureByMonth(grid, lead, sigma) {
const X = new Array(12).fill(0);
const C = new Float64Array(LEAD_SPAN);
for (let k = 0; k < 14; k++) {
const mu = lead[k >= 12 ? 12 : k].mu;
for (let d = 0; d < LEAD_SPAN; d++) C[d] = normCdf((LOG_DAY[d] - mu) / sigma);
const b = k * LEAD_SPAN;
let x = 0;
for (let d = 0; d < LEAD_SPAN; d++) { const a = grid.A[b + d]; if (a) x += a * (C[d] - (d >= 7 ? C[d - 7] : 0)); }
X[k < 12 ? k : k === 12 ? 11 : 0] += x;
}
return X;
}

// The rate of requests per check-in date (flat through the year) at which an empty calendar for this room fills to
// `target`. Bisection over simulated months. Used only as the starting level before a room has requests of its own.
function rateForOccupancy(ctx, params, ri, target) {
// A synthetic month: 30 nights, 28 before it, all arrivals seen.
const start = Date.UTC(2030, 5, 1) / DAY_MS;
const base = start - BEFORE;
const len = BEFORE + 30 + AFTER;
const minNights = { [ri]: Number(ctx.rooms[ri].minNights) || 1 };
const occupancyAt = (lam) => {
const rng = mulberry32(hashStr(`cal|${ri}|${lam.toFixed(4)}`));
let filled = 0;
for (let r = 0; r < (ctx.calRuns || CAL_RUNS); r++) {
const occ = []; occ[ri] = new Uint8Array(len);
const arr = drawArrivals(ctx, params, { from: base, to: base + len, todayN: null, lam: () => lam, rooms: [ri] }, rng);
playArrivals(ctx, params, arr, occ, base, { minNights, len });
for (let i = BEFORE; i < BEFORE + 30; i++) filled += occ[ri][i];
}
return filled / ((ctx.calRuns || CAL_RUNS) * 30);
};
let lo = 0; let hi = LAMBDA_MAX;
if (occupancyAt(hi) < target) return hi;
for (let it = 0; it < (ctx.calIters || 12); it++) {
const mid = (lo + hi) / 2;
if (occupancyAt(mid) < target) lo = mid; else hi = mid;
}
return (lo + hi) / 2;
}

// A room's demand: its level L (requests per check-in date in an average month, all stay lengths, before
// availability), and how far each month of the year sits from London's shape (adj, 1 = as London).
//   exposure X[m] = sum over past weeks and check-in dates in month m of
//                   London's index x weekday weight x the share of that date's requests due that week x fit
//   L      = (requests + k) / (total exposure + k / m): v8 took m = L0, the rate that fills an empty calendar to the
//            room's achieved occupancy, and k = LEVEL_PRIOR_K; v9 takes m and k from the other rooms where they have
//            enough requests (demandPool: the pooled house rate times a room-relative factor, k from the between-room
//            spread), and v8's pair otherwise;
//   adj[m] = (requests for month m + MONTH_SHRINK_K) / (L x X[m] + MONTH_SHRINK_K): a month with little exposure
//            or few requests stays near London's shape.
// The level is then put on the footing of the room's rating stage today (out.stage, see stageDemand).
// Kept on the context (not the calibration), so what-ifs that only rescale demand reuse it.

// What a rating stage does to the number of requests, shared by every room, against 'rated' = 1. There is no outside
// figure for it, so the prior is "no effect"; it is corrected by each room's own requests a week in each stage (8 or
// more weeks each side), held to the prior by STAGE_DEMAND_K pseudo-requests and kept within 0.5 to 2. The weekly
// counts are not corrected for how much was open to request, so a stage spent mostly booked up reads low.
// A past week's stage is that of the room's most recently launched listing then. adj[room] = today's stage multiplier
// over the average multiplier of the weeks the level was measured on: 1 when nothing was fitted.
function stageDemand(ctx, params) {
const cache = ctx.demandCache || (ctx.demandCache = new Map());
if (cache.has('stage')) return cache.get('stage');
const prior = (params.stagePriors || stagePriors(ctx.s)).demand;
const stages = params.stages || new Map();
const end = weekStartN(dayNum(ctx.today));
const perRoom = ctx.rooms.map((room, ri) => {
const grid = exposureGrid(ctx, params, ri);
const n = { new: 0, rated: 0, superhost: 0 }; const weeks = { new: 0, rated: 0, superhost: 0 }; let favWeeks = 0;
if (!grid) return { n, weeks, favWeeks };
const launched = room.listingIds.map((id) => ({ id, st: stages.get(id) })).filter((x) => x.st && x.st.liveOn != null).sort((a, b) => a.st.liveOn - b.st.liveOn);
const stageOfWeek = (w) => { let cur = launched[0]; launched.forEach((x) => { if (x.st.liveOn <= w) cur = x; }); return stageAt(cur ? cur.st : null, w); };
const favOfWeek = (w) => { let cur = launched[0]; launched.forEach((x) => { if (x.st.liveOn <= w) cur = x; }); return favAt(cur ? cur.st : null, w); };
for (let w = grid.first; w < end; w += 7) if (grid.listedWeek(w)) { weeks[stageOfWeek(w)]++; if (favOfWeek(w)) favWeeks++; } // v9: the same weeks the level counts
grid.asks.forEach((a) => { if (a.t >= grid.first && a.t < end) n[stageOfWeek(weekStartN(a.t))] += a.w; });
return { n, weeks, favWeeks };
});
const mult = { rated: 1 }; const fit = {};
['new', 'superhost'].forEach((stg) => {
let num = 0; let nEff = 0;
perRoom.forEach(({ n, weeks }) => {
if (weeks[stg] < 8 || weeks.rated < 8 || n[stg] < STAGE_DEMAND_MIN || n.rated < STAGE_DEMAND_MIN) return;
const w = Math.min(n[stg], n.rated);
if (!(w > 0)) return;
num += w * Math.log(((n[stg] + 0.5) / weeks[stg]) / ((n.rated + 0.5) / weeks.rated)); nEff += w;
});
const fitted = nEff > 0 ? Math.min(2, Math.max(0.5, Math.exp((num + STAGE_DEMAND_K * Math.log(prior[stg])) / (nEff + STAGE_DEMAND_K)))) : prior[stg];
mult[stg] = fitted;
fit[stg] = { prior: prior[stg], observed: nEff > 0 ? Math.exp(num / nEff) : null, n: nEff, fitted };
});
// v944: Guest favourite stacks on the stage: today's x favourite over its average across the measured weeks.
const favD = (params.stagePriors || stagePriors(ctx.s)).favourite.demand;
const adj = perRoom.map(({ weeks, favWeeks }, ri) => {
const W = weeks.new + weeks.rated + weeks.superhost;
if (!W) return 1;
const avg = (weeks.new * mult.new + weeks.rated * mult.rated + weeks.superhost * mult.superhost) / W;
const favNow = (params.roomFav || [])[ri] ? favD : 1;
const favAvg = (favWeeks * favD + (W - favWeeks)) / W;
return mult[(params.roomStage || [])[ri] || 'rated'] / avg * favNow / favAvg;
});
const out = { mult, fit, adj, perRoom };
cache.set('stage', out);
return out;
}
// v9: what each room's own records say, before any prior: its occupancy-based start L0, and from its exposure grid its
// requests n (N by month of check-in), exposure X (by month) and weeks. Cached per room.
function demandRaw(ctx, params, ri) {
const cache = ctx.demandCache || (ctx.demandCache = new Map());
const key = `raw|${ri}`;
if (cache.has(key)) return cache.get(key);
const o = params.occ[ri];
const L0 = Math.max(0.01, rateForOccupancy(ctx, params, ri, Math.min(0.97, Math.max(0.02, o.overall ?? OCC_PRIOR))));
const out = { L0, grid: null, N: new Array(12).fill(0), X: new Array(12).fill(0), n: 0, Xsum: 0, weeks: 0, from: null, occW: (o.byMonthW || []).reduce((a, b) => a + (Number(b) || 0), 0), occMonths: Number(o.months) || 0 }; // occMonths: months on offer (poolW's W_r)
const grid = exposureGrid(ctx, params, ri);
if (grid) {
out.grid = grid;
out.X = exposureByMonth(grid, params.lead, params.leadSigma);
out.Xr = exposureByMonth({ A: grid.Ar }, params.lead, params.leadSigma); // v10 step: the post-step share of it
out.weeks = grid.weeks;
const ramp = stepRampOf(ctx);
out.nr = 0;
grid.asks.forEach((a) => { out.N[monthOf(a.checkin)] += a.w; out.n += a.w; out.nr += a.w * ramp(a.t); }); // v9: an enquiry at its weight
out.Xsum = out.X.reduce((a, b) => a + b, 0);
out.from = dayStr(grid.first);
}
cache.set(key, out);
return out;
}

// v9: partial pooling of the demand level across the rooms (empirical Bayes on the log level). v8 held each room's
// level towards an occupancy-based start by LEVEL_PRIOR_K pseudo-requests; for a room with few requests that start
// decided the level, and it is a simulated figure (the rate that fills an empty calendar to the occupancy seen), not a
// measured one. Here the prior for room r's log level is
//   log L_r ~ N( log H_r + log phi_r,  tau^2 ),
//   H_r     = sum of the OTHER rooms' requests / sum of their exposure (leave-one-out: a room never informs its own
//             prior; everything is as of ctx.today, from the same grids as the room's own count, so no look-ahead),
//   phi_r   = (L0_r / L0_H)^s_r, the room's occupancy-based start against the other rooms' (their exposure-weighted
//             geometric mean), raised to s_r = W_r / (W_r + POOL_OCC_K), W_r the room's months of occupancy evidence
//             (occ.byMonthW, booking-weighted; with the poolW switch on, its months on offer, occ.months, so a room
//             on offer but quiet keeps its own level - ASSUMPTION: POOL_OCC_K is reused unchanged as the half-weight
//             point in months): the other rooms say what a given occupancy means in requests; the room's own occupancy
//             says where it sits against them, as far as there is occupancy to go on. phi = 1 with none.
//   tau^2   = max(POOL_TAU_MIN^2, DerSimonian-Laird moment estimate over the rooms with exposure, of the spread of
//             log((n + 0.5) / X) - log phi about its mean, with weights n + 0.5).
// A Gamma prior with the same mean and log-spread (shape 1 / tau^2) makes the posterior mean the same closed form v8
// uses, with the house standing where the occupancy start stood and the pseudo-count set by the spread:
//   L_r = (n_r + k_r) / (X_r + k_r / m_r),  m_r = H_r phi_r,  k_r = 1 / (tau^2 + 1 / n_H),
// n_H the other rooms' requests (their rate's own sampling variance in log space, 1 / n_H, widens the prior). A room with
// no grid takes m_r. Where the other rooms have fewer than POOL_HOUSE_MIN_N requests (one room, or a house just
// started) the prior is v8's: L0 with LEVEL_PRIOR_K. A room with many requests is barely moved either way
// (k_r <= 4 against its n). Cached once for every room.
function demandPool(ctx, params) {
const cache = ctx.demandCache || (ctx.demandCache = new Map());
if (cache.has('pool')) return cache.get('pool');
const raws = ctx.rooms.map((_, i) => demandRaw(ctx, params, i));
if (!flagsOf(ctx).pool) { // pool off: v8's prior for every room (its own occupancy-based start, LEVEL_PRIOR_K pseudo-requests)
const v8 = raws.map((r) => ({ source: 'occupancy', mean: r.L0, k: LEVEL_PRIOR_K, house: null, houseN: 0, phi: 1, s: 0, tau: null, tauHat: null }));
cache.set('pool', v8);
return v8;
}
const withX = raws.map((r, i) => i).filter((i) => raws[i].grid && raws[i].Xsum > 0);
const logL0 = raws.map((r) => Math.log(r.L0));
const poolW = !!flagsOf(ctx).poolW; // poolW: W_r = months on offer; off: booking-weighted occupancy evidence (the committed v9)
const sOf = (r) => { const W = poolW ? r.occMonths : r.occW; return W / (W + POOL_OCC_K); };
// Between-room spread: deviations after the relative factor (against the whole house), weighted by requests.
const logL0House = withX.length ? withX.reduce((a, i) => a + raws[i].Xsum * logL0[i], 0) / withX.reduce((a, i) => a + raws[i].Xsum, 0) : 0;
const es = withX.map((i) => ({ e: Math.log((raws[i].n + 0.5) / raws[i].Xsum) - sOf(raws[i]) * (logL0[i] - logL0House), w: raws[i].n + 0.5 }));
let tauHat2 = 0;
if (es.length >= 2) {
const W = es.reduce((a, x) => a + x.w, 0);
const ebar = es.reduce((a, x) => a + x.w * x.e, 0) / W;
const Q = es.reduce((a, x) => a + x.w * (x.e - ebar) ** 2, 0);
const C = W - es.reduce((a, x) => a + x.w * x.w, 0) / W;
tauHat2 = C > 0 ? Math.max(0, (Q - (es.length - 1)) / C) : 0;
}
const tau2 = Math.max(POOL_TAU_MIN * POOL_TAU_MIN, tauHat2);
const out = ctx.rooms.map((_, ri) => {
const others = withX.filter((i) => i !== ri);
const nH = others.reduce((a, i) => a + raws[i].n, 0);
const XH = others.reduce((a, i) => a + raws[i].Xsum, 0);
if (!(nH >= POOL_HOUSE_MIN_N) || !(XH > 0)) return { source: 'occupancy', mean: raws[ri].L0, k: LEVEL_PRIOR_K, house: null, houseN: nH, phi: 1, s: sOf(raws[ri]), tau: Math.sqrt(tau2), tauHat: Math.sqrt(tauHat2) };
const H = nH / XH;
const logL0Others = others.reduce((a, i) => a + raws[i].Xsum * logL0[i], 0) / XH;
const s = sOf(raws[ri]);
const phi = Math.exp(s * (logL0[ri] - logL0Others));
const k = 1 / (tau2 + 1 / nH);
return { source: 'house', mean: H * phi, k, house: H, houseN: nH, phi, s, tau: Math.sqrt(tau2), tauHat: Math.sqrt(tauHat2) };
});
cache.set('pool', out);
return out;
}

function demandFor(ctx, params, ri) {
const cache = ctx.demandCache || (ctx.demandCache = new Map());
if (cache.has(ri)) return cache.get(ri);
const raw = demandRaw(ctx, params, ri);
const prior = demandPool(ctx, params)[ri];
const out = { L: prior.mean, L0: raw.L0, stage: 1, adj: new Array(12).fill(1), N: raw.N, X: raw.X, n: raw.n, weeks: raw.weeks, from: raw.from, prior: { ...prior, share: null } };
if (raw.grid) {
if (raw.Xsum > 0) {
out.L = (raw.n + prior.k) / (raw.Xsum + prior.k / prior.mean);
out.prior.share = prior.k / (raw.n + prior.k);
out.adj = raw.N.map((n, m) => (n + MONTH_SHRINK_K) / (out.L * raw.X[m] + MONTH_SHRINK_K));
// v10 step: the level before the step is L, after it L x S. The post-step exposure (Xr) is scaled by S, so the
// requests since October are put down to the new level, not to October-December being special months. S is the
// post-step requests over what the old level, season and month pattern expect of that exposure, held to 1 by
// STEP_K pseudo-requests; L, the month pattern and S are refitted together a few times.
if (flagsOf(ctx).step && raw.Xr && raw.nr > 0) {
let S = 1;
for (let it = 0; it < 6; it++) {
const XS = raw.X.map((x, m) => x + (S - 1) * raw.Xr[m]);
const XSsum = XS.reduce((a, b) => a + b, 0);
out.L = (raw.n + prior.k) / (XSsum + prior.k / prior.mean);
out.adj = raw.N.map((n, m) => (n + MONTH_SHRINK_K) / (out.L * XS[m] + MONTH_SHRINK_K));
const expR = raw.Xr.reduce((a, x, m) => a + out.L * out.adj[m] * x, 0);
S = Math.min(STEP_MAX, Math.max(STEP_MIN, (raw.nr + STEP_K) / (expR + STEP_K)));
}
// ctx.stepAt (hindcast only, modelbacktest.js): the day whose ramp the level is set at, instead of today.
const r = stepRampOf(ctx)(dayNum(ctx.stepAt || ctx.today));
out.step = { S, nr: raw.nr, Lpre: out.L, r };
out.L *= 1 + (S - 1) * r; // today's footing: the projection runs at the level reached by today
}
}
const sd = stageDemand(ctx, params);
out.stage = sd.adj[ri];
}
cache.set(ri, out);
return out;
}

// Requests per check-in date in this month of the year, all stay lengths, before availability and price.
function lambdaFor(ctx, params, ri, month) {
const key = `${ri}|${month}`;
if (params.lambda.has(key)) return params.lambda.get(key);
const d = demandFor(ctx, params, ri);
const lam = Math.min(LAMBDA_MAX, d.L * (d.stage || 1) * MARKET_SEASON[month] * d.adj[month] * (ctx.scale.demand || 1));
params.lambda.set(key, lam);
return lam;
}

// ---- Evaluate one request -------------------------------------------------------------------

// request: {listingId, checkin, checkout, payout, platform, guestReviews, guestRating, reservationId}
function evaluate(request, ctx = buildContext(), { runs = RUNS } = {}) {
const params = calibrate(ctx);
const s = ctx.s;
const T = dayNum(ctx.today);
const ri = roomIndexOf(ctx).get(request.listingId);
if (ri == null) return { error: 'That listing is not one of the rooms the evaluator looks at (Settings, Booking evaluator, Rooms).' };
const ci = dayNum(request.checkin);
const co = dayNum(request.checkout);
if (!(co > ci)) return { error: 'Check-out must be after check-in.' };
if (ci < T) return { error: 'That check-in has already passed.' };
const payout = Number(request.payout);
if (!(payout > 0)) return { error: 'Enter the payout for the stay.' };
const room = ctx.rooms[ri];

const ri2 = roomIndexOf(ctx);
// Calendars as they stand: live stays (not this request's own, not unconfirmed holds).
const existing = ctx.stays.filter((x) => x.status === 'stay' && !x.unconfirmed && x.id !== request.reservationId && ri2.has(x.listingId));

// The free stretch around the request in its room: the nights between the booking before it
// and the booking after it (or today; or at most BLOCK_CAP nights either side when nothing
// is booked nearby). Only these nights can come out differently if you accept or reject:
// a booking can't cross an existing one, so everything beyond them is the same either way.
// The comparison is run over this stretch; the nights beyond are shown as one projected
// scenario, shared by every future, and don't enter the totals.
const mine = existing.filter((x) => ri2.get(x.listingId) === ri);
let wS = Math.max(T, ci - BLOCK_CAP);
mine.forEach((x) => { const xo = dayNum(x.checkout); if (xo <= ci && xo > wS) wS = xo; });
let wE = co + BLOCK_CAP;
mine.forEach((x) => { const xi = dayNum(x.checkin); if (xi >= co && xi < wE) wE = xi; });
const capped = { before: wS === Math.max(T, ci - BLOCK_CAP) && wS > T, after: wE === co + BLOCK_CAP };
// What the charts show: the free stretch, widened to a fortnight either side of the request.
const dispS = Math.max(T, Math.min(ci - 14, wS));
const dispE = Math.max(dispS + 30, co + 14, wE);
const base = Math.max(T - 1, Math.min(wS, dispS) - BEFORE); // the night before today counts as taken
const len = Math.max(wE, dispE) + AFTER - base;

const occ0 = ctx.rooms.map(() => new Uint8Array(len));
existing.forEach((x) => {
const r = ri2.get(x.listingId);
for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) if (d >= base && d < base + len) occ0[r][d - base] = 1;
});
// A room is blocked by the blocks on the listing in use for it (a sibling listing may be blocked all winter without the room being).
ctx.rooms.forEach((room, r) => {
const active = ownerListingOf(ctx, room);
roomBlocks(ctx.blocks, (ctx.feedListingIds || []).includes(active) ? [active] : []).forEach((b) => {
for (let d = dayNum(b.from); d < dayNum(b.to); d++) if (d >= base && d < base + len) occ0[r][d - base] = 1;
});
});
for (let d = base; d < T; d++) occ0.forEach((o) => { o[d - base] = 1; }); // the past can't be booked
const clash = [];
for (let d = ci; d < co; d++) if (occ0[ri][d - base]) clash.push(dayStr(d));
if (clash.length) return { error: `Those dates overlap a booking already in that room (${clash[0]}).` };

// The request's value, and its cancellation outcomes.
const reviews = request.guestReviews == null || request.guestReviews === '' ? null : Number(request.guestReviews);
const rating = request.guestRating == null || request.guestRating === '' ? null : Number(request.guestRating);
let guestFactor = 1; let guestWhy = 'reviewed guest';
if (reviews === 0) { guestFactor = Number(s.guestNoReviews); guestWhy = 'no reviews yet'; }
if (rating != null && rating < Number(s.lowRatingBelow)) { guestFactor = Number(s.guestLowRating); guestWhy = `rated ${rating}`; }
const channelFactor = request.platform === 'other' ? Number(s.directWeight) : 1;
const weighted = payout * guestFactor * channelFactor;
const latePay = (Number(s.lateCancelPayPct) || 0) / 100;
const lateDays = Number(s.lateCancelDays) || 0;
const earlyPossible = ci - lateDays > T;
const pC = params.cancelRate;
const qL = earlyPossible ? params.lateShare : 1;
const wNone = 1 - pC; const wLate = pC * qL; const wEarly = pC * (1 - qL);
const tLate = Math.max(T, ci - Math.ceil(lateDays / 2));
const tEarly = earlyPossible ? T + Math.floor((ci - lateDays - T) / 2) : Infinity;

// Request rates per room and check-in date.
const lamCache = new Map();
const lam = (r, c) => { const k = `${r}|${monthOf(c)}`; if (!lamCache.has(k)) lamCache.set(k, lambdaFor(ctx, params, r, monthOf(c))); return lamCache.get(k); };
const roomsIdx = ctx.rooms.map((_, i) => i);
const minNights = Object.fromEntries(ctx.rooms.map((r, i) => [i, Number(r.minNights) || 1]));

// What existing stays earn inside the window (same in both futures).
let existingIncome = 0;
const existingList = [];
existing.forEach((x) => {
const n = dayNum(x.checkout) - dayNum(x.checkin);
const r = ri2.get(x.listingId);
let inWin = 0;
for (let d = Math.max(dayNum(x.checkin), wS); d < Math.min(dayNum(x.checkout), wE); d++) {
inWin += Number(x.income) > 0 ? Number(x.income) / n : basePrice(ctx, params, r, d) + extraGuestOf(params, r);
}
existingIncome += inWin;
if (inWin > 0) existingList.push({ id: x.id, room: ctx.listingLabels[x.listingId] || ctx.rooms[r].label, guest: x.guest, checkin: x.checkin, checkout: x.checkout, income: Number(x.income) > 0 ? Number(x.income) : null, inWindow: inWin });
});
const existingCheckouts = existing.map((x) => ({ room: ri2.get(x.listingId), co: dayNum(x.checkout) }));

const firstClean = ctx.firstClean;
const extraClean = Number(s.cleanExtra);
const ownUseOf = (r, n) => (weekendNight(n) ? Number(s.ownUseWeekend) : Number(s.ownUseWeekday)) * (Number(ctx.rooms[r].weight) || 1) * (ctx.scale.ownUse ?? 1);
const secondPct = (Number(s.ownUseSecondPct) || 0) / 100;

// Totals for one future: bookings (simulated), plus the request if it stays booked.
const tally = (occ, booked, reqState) => {
const t = { before: 0, inside: 0, after: 0, other: 0, request: 0, clean: 0, hassle: 0, ownUse: 0, nightsTaken: [] };
DETAIL_KEYS.forEach((k) => { t[k] = 0; });
booked.forEach((b) => {
let first = true;
for (let d = Math.max(b.ci, wS); d < Math.min(b.co, wE); d++) {
const v = basePrice(ctx, params, b.room, d) * b.factor + extraGuestOf(params, b.room);
const cat = b.room !== ri ? 'other' : d < ci ? 'before' : d >= co ? 'after' : 'inside';
t[cat] += v;
t[`d_${cat}`] += 1;
if (first) { t[`n_${cat}`] += 1; first = false; }
}
// The cleaning fee guests pay is income too (your own clean cost is deducted separately, per changeover below).
if (b.ci >= wS) { const cat0 = b.room !== ri ? 'other' : b.ci < ci ? 'before' : b.ci >= co ? 'after' : 'inside'; t[cat0] += b.clean ?? params.prices[b.room].clean; }
});
if (reqState === 'none') t.request = weighted;
else if (reqState === 'late') t.request = weighted * latePay;
const outs = new Map();
const addOut = (n, r) => { if (n >= wS && n <= wE) { if (!outs.has(n)) outs.set(n, new Set()); outs.get(n).add(r); } };
existingCheckouts.forEach((x) => addOut(x.co, x.room));
booked.forEach((b) => addOut(b.co, b.room));
if (reqState === 'none') addOut(co, ri);
outs.forEach((set, n) => {
t.clean += firstClean + extraClean * (set.size - 1);
t.cleanFirstN += 1; t.cleanExtraN += set.size - 1;
t.hassle += weekendDay(n) ? Number(s.hassleWeekend) : Number(s.hassleWeekday);
if (weekendDay(n)) t.hassleWeN += 1; else t.hassleWdN += 1;
});
for (let d = wS; d < wE; d++) {
const empties = [];
roomsIdx.forEach((r) => { if (!occ[r][d - base]) empties.push(ownUseOf(r, d)); });
empties.sort((a, b) => b - a);
empties.forEach((v, k) => {
t.ownUse += k === 0 ? v : v * secondPct;
if (k === 0) { if (weekendNight(d)) { t.ownWe += v; t.ownWeN += 1; } else { t.ownWd += v; t.ownWdN += 1; } }
else { t.ownSecond += v * secondPct; t.ownSecondN += 1; }
});
}
for (let d = wS; d < wE; d++) t.nightsTaken.push(occ[ri][d - base]);
return t;
};
const total = (t) => existingIncome + t.request + t.before + t.inside + t.after + t.other - t.clean - t.hassle + t.ownUse;

const seed = hashStr(`${SEED_VERSION}|${request.listingId}|${request.checkin}|${request.checkout}|${payout}|${ctx.today}|${JSON.stringify(seedSettings(s))}|${JSON.stringify(ctx.scale)}`);
const rng = mulberry32(seed);
const keys = ['request', 'before', 'inside', 'after', 'other', 'clean', 'hassle', 'ownUse', ...DETAIL_KEYS];
const zero = () => Object.fromEntries(keys.map((k) => [k, 0]));
const sumA = zero(); const sumR = zero(); const sumN = zero(); const sumL = zero(); const sumE = zero();
const totA = []; const totR = []; const diffs = [];
const nightA = new Float64Array(wE - wS); const nightR = new Float64Array(wE - wS);
const examples = [];
for (let run = 0; run < runs; run++) {
const arrivals = drawArrivals(ctx, params, { from: base, to: wE + AFTER, todayN: T, lam, rooms: roomsIdx }, rng);
const play = (block) => { const occ = occ0.map((o) => o.slice()); const booked = playArrivals(ctx, params, arrivals, occ, base, { block, minNights, len }); return { occ, booked }; };
const R = play(null);
const A0 = play({ room: ri, ci, co, until: Infinity });
const tR = tally(R.occ, R.booked, 'reject');
const tN = tally(A0.occ, A0.booked, 'none');
let tLt = null; let tEa = null;
if (wLate > 0) { const AL = play({ room: ri, ci, co, until: tLate }); tLt = tally(AL.occ, AL.booked, 'late'); }
if (wEarly > 0) { const AE = play({ room: ri, ci, co, until: tEarly }); tEa = tally(AE.occ, AE.booked, 'early'); }
const mix = (k) => wNone * tN[k] + (tLt ? wLate * tLt[k] : 0) + (tEa ? wEarly * tEa[k] : 0);
keys.forEach((k) => { sumA[k] += mix(k); sumR[k] += tR[k]; sumN[k] += tN[k]; if (tLt) sumL[k] += tLt[k]; if (tEa) sumE[k] += tEa[k]; });
const a = wNone * total(tN) + (tLt ? wLate * total(tLt) : 0) + (tEa ? wEarly * total(tEa) : 0);
const r = total(tR);
totA.push(a); totR.push(r); diffs.push(a - r);
for (let i = 0; i < wE - wS; i++) {
nightA[i] += wNone * tN.nightsTaken[i] + (tLt ? wLate * tLt.nightsTaken[i] : 0) + (tEa ? wEarly * tEa.nightsTaken[i] : 0);
nightR[i] += tR.nightsTaken[i];
}
if (examples.length < 3) {
const describe = (booked) => booked.filter((b) => b.room === ri && b.co > wS && b.ci < wE).map((b) => {
let amount = 0;
for (let d = b.ci; d < b.co; d++) amount += basePrice(ctx, params, ri, d) * b.factor + extraGuestOf(params, ri);
const nightsAmount = amount;
const cleaningIncome = b.ci >= wS ? (b.clean ?? params.prices[ri].clean) : 0;
amount += cleaningIncome;
return { checkin: dayStr(b.ci), checkout: dayStr(b.co), nights: b.co - b.ci, arrived: dayStr(Math.max(T, Math.floor(b.at))), perNight: Math.round(nightsAmount / (b.co - b.ci)), amount: Math.round(amount), cleaning: Math.round(cleaningIncome), discounted: b.factor < 0.999 };
}).sort((a, b) => a.checkin.localeCompare(b.checkin));
examples.push({ reject: describe(R.booked), accept: describe(A0.booked), total: { accept: Math.round(total(tN)), reject: Math.round(r) } });
}
}
const meanA = Object.fromEntries(keys.map((k) => [k, sumA[k] / runs]));
const meanR = Object.fromEntries(keys.map((k) => [k, sumR[k] / runs]));
const meanOf = (sum) => Object.fromEntries(keys.map((k) => [k, sum[k] / runs]));
const accept = totA.reduce((x, y) => x + y, 0) / runs;
const reject = totR.reduce((x, y) => x + y, 0) / runs;
const diff = accept - reject;
// Payout enters the accept total linearly: solve for the payout where accept = reject.
const perPound = guestFactor * channelFactor * (wNone + wLate * latePay);
const breakEven = perPound > 0 ? payout + (reject - accept) / perPound : null;
const margin = 10;
let recommendation = 'DECLINE';
if (diff > margin) recommendation = 'ACCEPT';
else if (breakEven != null && breakEven > payout && breakEven <= payout * 1.5 && diff < -margin) recommendation = 'COUNTER';
else if (Math.abs(diff) <= margin) recommendation = 'EITHER';

// Request nights you'd value having empty.
const ownUseNights = [];
for (let d = ci; d < co; d++) if (weekendNight(d)) ownUseNights.push({ date: dayStr(d), value: Math.round(ownUseOf(ri, d)) });

// The nights beyond the free stretch: one projected scenario (a single simulated future, drawn
// with its own fixed seed), shown in every chart as the same thing. It is not part of the
// comparison or its totals: it is what the rest of the calendar might look like.
const bgRng = mulberry32(hashStr(`bg|${SEED_VERSION}|${ctx.today}|${request.listingId}|${JSON.stringify(seedSettings(s))}|${JSON.stringify(ctx.scale)}`));
const bgOcc = occ0.map((o) => o.slice());
const bgArr = drawArrivals(ctx, params, { from: base, to: dispE + AFTER, todayN: T, lam, rooms: [ri] }, bgRng);
const bgBooked = playArrivals(ctx, params, bgArr, bgOcc, base, { minNights, len }).filter((b) => b.room === ri && (b.co <= wS || b.ci >= wE) && b.co > dispS && b.ci < dispE);
const projected = bgBooked.map((b) => {
let amount = 0;
for (let d = b.ci; d < b.co; d++) amount += basePrice(ctx, params, ri, d) * b.factor + extraGuestOf(params, ri);
const nightsAmount = amount;
const cleaningIncome = b.ci >= dispS ? params.prices[ri].clean : 0;
amount += cleaningIncome;
return { checkin: dayStr(b.ci), checkout: dayStr(b.co), nights: b.co - b.ci, arrived: dayStr(Math.max(T, Math.floor(b.at))), perNight: Math.round(nightsAmount / (b.co - b.ci)), amount: Math.round(amount), cleaning: Math.round(cleaningIncome), discounted: b.factor < 0.999 };
}).sort((a, b) => a.checkin.localeCompare(b.checkin));
const projectedNight = new Set();
bgBooked.forEach((b) => { for (let d = b.ci; d < b.co; d++) projectedNight.add(d); });
const nights = [];
for (let d = dispS; d < dispE; d++) {
const inBlock = d >= wS && d < wE;
nights.push({ date: dayStr(d), weekend: weekendNight(d), existing: !!occ0[ri][d - base], request: d >= ci && d < co, inBlock, projected: !inBlock && projectedNight.has(d), accept: inBlock ? nightA[d - wS] / runs : null, reject: inBlock ? nightR[d - wS] / runs : null });
}
return {
modelVersion: MODEL_VERSION,
room: { key: room.key, label: room.label },
window: { start: dayStr(wS), end: dayStr(wE), nights: wE - wS, capped },
display: { start: dayStr(dispS), end: dayStr(dispE), nights: dispE - dispS },
projected,
request: { checkin: request.checkin, checkout: request.checkout, nights: co - ci, payout, weighted, guestFactor, guestWhy, channelFactor },
cancel: { rate: pC, lateShare: qL, wNone, wLate, wEarly, latePay, earlyPossible },
existingIncome,
existingList: existingList.sort((a, b) => a.checkin.localeCompare(b.checkin)),
costs: { firstClean, extraClean, hassleWd: Number(s.hassleWeekday), hassleWe: Number(s.hassleWeekend), secondPct },
accept: { mean: accept, p10: pct(totA, 0.1), p90: pct(totA, 0.9), parts: meanA, scen: { none: meanOf(sumN), late: wLate > 0 ? meanOf(sumL) : null, early: wEarly > 0 ? meanOf(sumE) : null } },
reject: { mean: reject, p10: pct(totR, 0.1), p90: pct(totR, 0.9), parts: meanR },
diff,
pRejectBetter: diffs.filter((x) => x < 0).length / runs,
breakEven,
recommendation,
ownUseNights,
nights,
examples,
neighbours: neighbourStays(ctx, ri, ci, co),
existingStays: existing.filter((x) => ri2.get(x.listingId) === ri && dayNum(x.checkout) > dispS && dayNum(x.checkin) < dispE).map((x) => ({ id: x.id, checkin: x.checkin, checkout: x.checkout, guest: x.guest, amount: Number(x.income) > 0 ? Math.round(Number(x.income)) : null })).sort((a, b) => a.checkin.localeCompare(b.checkin)),
runs,
assumptions: describeAssumptions(ctx, params, ri, ci),
assumptionsSnap: assumptionsSnapshot(ctx, params),
};
}

// The bookings either side of the request in its room (the edges of the free window).
function neighbourStays(ctx, ri, ci, co) {
const mine = ctx.stays.filter((x) => x.status === 'stay' && !x.unconfirmed && ctx.rooms[ri].listingIds.includes(x.listingId));
const before = mine.filter((x) => dayNum(x.checkout) <= ci).sort((a, b) => b.checkout.localeCompare(a.checkout))[0] || null;
const after = mine.filter((x) => dayNum(x.checkin) >= co).sort((a, b) => a.checkin.localeCompare(b.checkin))[0] || null;
return { before: before ? before.id : null, after: after ? after.id : null };
}

// Every figure behind the answer, with where it came from, for the workbench.
function discountText(s, listingId = null) {
const d = discountsOf(s, 'airbnb', listingId);
const sn = d.shortNotice.filter((x) => Number(x.days) > 0).map((x) => `${x.pct}% within ${x.days} days`);
const ln = d.length.filter((x) => Number(x.nights) > 0).map((x) => `${x.pct}% for ${x.nights}+ nights`);
const tr = d.topRatedPct > 0 ? [`${d.topRatedPct}% for top-rated guests, counted as ${(topRatedOf(s, d) * 100).toFixed(1)}% on every booking`] : [];
return [...sn, ...ln, ...tr].join(', ') || 'none set';
}
const STAGE_LABEL = { new: 'new listing (rating not shown yet)', rated: 'rated (3 or more reviews)', superhost: 'superhost' };
// The rows about the rating stage, the per-listing discounts and long lets (v6).
function stageAssumptions(ctx, params, ri) {
const s = ctx.s;
const price = params.prices[ri];
const listingId = (params.roomListing || [])[ri];
const st = params.stages && params.stages.get(listingId);
const stage = (params.roomStage || [])[ri] || 'rated';
const name = (ctx.listingLabels || {})[listingId] || 'this listing';
const sd = stageDemand(ctx, params);
const x2 = (v) => `×${Number(v).toFixed(2)}`;
const fitText = (f, what) => (f.n > 0 ? `${what}: prior ${x2(f.prior)}, your own before/after ${x2(f.observed)} on ${f.n} either side, used ${x2(f.fitted)}` : `${what}: prior ${x2(f.prior)}, used as it is (not enough of your own stays either side of the change)`);
const ratedText = !st ? 'no records' : st.ratedVia === 'reviews' ? `rating shown from ${dayStr(st.ratedOn)} (third reviewed stay's checkout + ${REVIEW_LAG_DAYS} days; a review's own date is not stored)` : st.ratedVia === 'stays' ? `rating taken as shown from ${dayStr(st.ratedOn)}: the third completed stay's checkout + ${REVIEW_LAG_DAYS} days. Reviews are on record for recent stays only (${st.reviews} here), so the earlier of the third reviewed stay and the third completed stay is used` : `fewer than 3 completed stays, so still new; taken to leave the stage around ${dayStr(st.newUntil)} (a review every ${NEW_STAGE_DAYS_PER_REVIEW} days, an assumption)`;
const skippedN = price.trace ? price.trace.leftOutNotShortLet.n : 0;
return [
{ id: 'stage', label: `Rating stage of ${name}`, value: STAGE_LABEL[stage], source: `worked out from your records: live from ${st && st.liveOn != null ? dayStr(st.liveOn) : 'unknown'} (${LIVE_BEFORE_FIRST_ASK} days before its first request or booking); ${ratedText}; superhost ${st && st.superhostOn != null ? `from ${dayStr(st.superhostOn)} (Settings, approximate)` : 'not set'}; ${(ctx.ownListings || {})[listingId] ? 'counted as your own listing (its owner is Phil, or it is on your list of own listings in Settings)' : 'not counted as your own listing (its owner is not Phil)'}` },
{ id: 'newlisting', label: 'New-listing discount', value: `${Math.round(newListingPctOf(s) * 100)}%`, source: `your estimate of Airbnb's new-listing promotion, net: undone on the ${price.nNewListing || 0} stay${price.nNewListing === 1 ? '' : 's'} booked before the third review${stage === 'new' ? ', and taken off simulated bookings until the listing leaves the stage' : ''}. Taken to combine with the other discounts by multiplying (not checked against Airbnb's rules)` },
{ id: 'pricebasis', label: 'Special prices', value: `${(price.priceBasis || {}).excluded || 0} left out, ${(price.priceBasis || {}).discounted || 0} undone`, source: 'stays you marked on their Letting income row (Price basis): not a market price ones are left out of the rate, a special discount you gave is undone like the short-notice one' },
{ id: 'stageprice', label: 'What a rating stage does to the nightly rate (against rated)', value: `new ${x2(params.stagePrice.new)}, superhost ${x2(params.stagePrice.superhost)}`, source: `${fitText(params.stageFit.new, 'new')}; ${fitText(params.stageFit.superhost, 'superhost')}. The priors are third-party figures with no source (new listings achieve 12% to 20% less, superhosts 10% to 18% more; midpoints used, the new one net of the new-listing discount already undone). Earlier-stage prices are rescaled by these, not dropped` },
{ id: 'stagedemand', label: 'What a rating stage does to requests (against rated)', value: `new ${x2(sd.mult.new)}, superhost ${x2(sd.mult.superhost)}; this room ${x2(sd.adj[ri])}`, source: `${fitText(sd.fit.new, 'new')}; ${fitText(sd.fit.superhost, 'superhost')}. No outside figure exists, so the prior is no effect; your own figure compares requests a week in each stage and is not corrected for how much was open to book` },
{ id: 'listingdiscounts', label: `Discounts set on ${name}`, value: discountText(s, listingId), source: `${discountsOf(s, 'airbnb', listingId).perListing ? 'this listing\'s own settings (as read from Airbnb on 14 Nov 2026)' : 'the shared Airbnb steps (this listing has none of its own)'}. Only today's settings are known: past stays are worked back as if the same discounts applied then. Top-rated guests are assumed to be ${Math.round(pctOf(s.topRatedGuestSharePct, TOP_RATED_GUEST_SHARE_PCT) * 100)}% of bookings (an assumption, no data)` },
{ id: 'longlets', label: 'Long lets and channels that are not short-let demand', value: skippedN ? `${skippedN} left out` : 'none', source: `their nights are held off the market from the day they were booked (a long let with no booking date: from ${LONG_LET_LEAD_DAYS} days before it starts), but they are not counted as requests, stay lengths or nightly rates${skippedN && price.trace.leftOutNotShortLet.medianPerNight != null ? ` (typically £${Math.round(price.trace.leftOutNotShortLet.medianPerNight)} a night)` : ''}` },
];
}

function describeAssumptions(ctx, params, ri, ci) {
const s = ctx.s;
const m = monthOf(ci);
const lead = leadFor(params, ci);
const price = params.prices[ri];
const o = params.occ[ri];
const fmtMoney = (v) => `£${Math.round(v)}`;
const d = demandFor(ctx, params, ri);
const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m];
const demandSource = `London's season for ${mon} ×${MARKET_SEASON[m].toFixed(2)} (${MARKET_CREDIT}); this room's level ${d.L.toFixed(2)} a date, ${d.n ? `from ${d.n} request${d.n === 1 ? '' : 's'} since ${d.from} set against the dates and stay lengths that were open to request each week${d.prior && d.prior.source === 'house' ? `, held towards your other rooms' rate ${d.prior.house.toFixed(2)} ×${d.prior.phi.toFixed(2)} for this room by ${d.prior.k.toFixed(1)} pseudo-requests (${Math.round((d.prior.share || 0) * 100)}% of the level)` : ''}` : d.prior && d.prior.source === 'house' ? `from your other rooms' rate ${d.prior.house.toFixed(2)} ×${d.prior.phi.toFixed(2)} for this room's occupancy (no requests of its own yet)` : `from the ${Math.round((o.overall ?? OCC_PRIOR) * 100)}% occupancy it has achieved (no requests of its own yet)`}${d.n ? `; ${mon} adjusted ×${d.adj[m].toFixed(2)} on ${d.N[m]} request${d.N[m] === 1 ? '' : 's'} for ${mon} dates` : ''}${(ctx.scale.demand || 1) !== 1 ? `; review factor ×${(ctx.scale.demand || 1).toFixed(2)}` : ''}`;
return [
{ id: 'price', label: 'Raw nightly rate (before discounts and the cleaning fee)', value: `${fmtMoney(basePrice(ctx, params, ri, ci))}${price.uplift > 1.005 ? ` (Fri/Sat ×${price.uplift.toFixed(2)})` : ''}`, source: price.source },
{ id: 'discounts', label: 'Discounts the rate is worked back through', value: discountText(ctx.s, (params.roomListing || [])[ri]), source: price.n ? `undone on ${price.n} stays: on average ${(price.avgShortNotice * 100).toFixed(1)}% short notice, ${(price.avgLength * 100).toFixed(1)}% length` : 'your setting' },
{ id: 'cleanfee', label: 'Cleaning fee guests pay (income per booking)', value: fmtMoney(price.clean), source: price.cleanSource === 'your setting' ? 'your setting' : price.cleanSource === 'listed' ? "the listing's cleaning fee as guests see it, less the channel fee" : price.n ? 'median of what your past stays kept' : 'none known' },
{ id: 'extraguest', label: 'Extra-guest charge (income a night, on top of the rate)', value: price.extraGuestNet > 0 ? `${fmtMoney(price.extraGuest)} a night on average (${fmtMoney(price.extraGuestNet)} per extra guest x ${(price.meanExtraGuests || 0).toFixed(2)} extra guests a night)` : 'none set', source: price.extraGuestNet > 0 ? "your charge in Settings, after Airbnb's fee at your latest stay's rate; the average party from your stays with a guest count. It is taken out of past payouts before the raw nightly rate is worked back" : 'set Extra guest £/night in Settings, Booking evaluator, Rooms' },
{ id: 'demand', label: `Requests expected per check-in date in ${mon} (any stay length, before availability)`, value: lambdaFor(ctx, params, ri, m).toFixed(2), source: demandSource, editable: 'demand' },
{ id: 'lead', label: 'Median days ahead bookings arrive', value: `${Math.round(lead.median)} days`, source: `your guide (Settings)${Math.abs(params.leadShift || 0) > 0.05 && ci != null && !isChristmas(ci) ? `, scaled x${Math.exp(params.leadShift).toFixed(2)} to match how far ahead your ${params.leadN} requests arrived, allowing for the dates that were already taken when each one came` : ''}`, editable: 'lead' },
{ id: 'leadspread', label: 'Share of bookings made in the last 3 / 7 days', value: `${Math.round(normCdf((Math.log(3.5) - lead.mu) / params.leadSigma) * 100)}% / ${Math.round(normCdf((Math.log(7.5) - lead.mu) / params.leadSigma) * 100)}%`, source: params.leadN ? `a lead-time spread of ${params.leadSigma.toFixed(2)}, fitted to your ${params.leadN} requests (declined ones included) and blended with the Airbnb-wide shape` : `a lead-time spread of ${params.leadSigma.toFixed(2)}, the Airbnb-wide shape (no requests of your own yet)` },
{ id: 'los', label: 'Average stay length', value: `${params.losMean.toFixed(1)} nights`, source: params.losN ? `your requests and stays (${Math.round(params.losN)}), each set against the stay lengths that could be booked when it arrived; a length you have rarely or never allowed follows a rule of thumb instead (a stay twice as long is half as common)` : 'a rule of thumb (a stay twice as long is half as common)' },
{ id: 'dow', label: 'Busiest check-in day', value: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][params.dowW.indexOf(Math.max(...params.dowW))], source: params.dowN ? `your requests and stays (${Math.round(params.dowN)})` : 'assumption' },
{ id: 'cancel', label: 'Bookings cancelled', value: `${Math.round(params.cancelRate * 100)}% (${Math.round(params.lateShare * 100)}% of those late)`, source: params.nAll ? `your stays (${params.nCancel} of ${params.nAll}) blended with an assumption` : 'assumption', editable: 'cancel' },
(() => { const gr = guestResponse(ctx, params, ri, ci); const el = elasticityFor(s, { listingId: gr.listingId, month: m, leadDays: 30 }); return { id: 'elasticity', label: 'Price sensitivity (to the all-in guest price)', value: `${el.value.toFixed(2)} (${el.roomType || 'room type unknown'}, ${mon}, 30 days ahead)`, source: `${el.source}. Reference all-in price ${gr.ref == null ? 'n/a' : `£${gr.ref.toFixed(0)}`} a night (averaged over stay lengths; one per length)${gr.market ? `, set against nearby hotels (basket £${gr.market.M[1].toFixed(0)} a night x your ratio ${(gr.market.rhoN[1] || NaN).toFixed(2)} for 1 night), so a change to your nightly rate moves demand` : `, each request's own all-in price at the stored settings (no hotel prices for this date), so only a change from those settings moves demand`}; received prices, no platform fee modelled` }; })(),
{ id: 'ownUse', label: 'Empty night worth to you', value: `£${s.ownUseWeekday} Sun–Thu, £${s.ownUseWeekend} Fri–Sat × ${ctx.rooms[ri].weight || 1}`, source: 'your setting', editable: 'ownUse' },
{ id: 'clean', label: 'Cleaning', value: `£${ctx.firstClean} first room, +£${s.cleanExtra} each extra the same day`, source: 'your setting' },
{ id: 'hassle', label: 'Changeover hassle', value: `£${s.hassleWeekday} Mon–Fri, £${s.hassleWeekend} Sat–Sun`, source: 'your setting' },
{ id: 'minNights', label: 'Minimum stay', value: `${ctx.rooms[ri].minNights || 1} night${(ctx.rooms[ri].minNights || 1) === 1 ? '' : 's'}`, source: 'your setting' },
...stageAssumptions(ctx, params, ri),
];
}

const scaledPrior = (s, k) => { const e = elasticitySettings(s); return { ...(s.elasticityPrior || {}), ensuite: e.ensuite * k, shared: e.shared * k }; };
// Which assumptions would change the answer. Each re-run is smaller than the main one.
const SENSITIVITY = [
{ label: 'Bookings arrive twice as far ahead', scale: { lead: 2 } },
{ label: 'Bookings arrive half as far ahead', scale: { lead: 0.5 } },
{ label: 'Demand 20% lower', scale: { demand: 0.8 } },
{ label: 'Demand 20% higher', scale: { demand: 1.2 } },
{ label: 'Empty nights worth half as much to you', scale: { ownUse: 0.5 } },
{ label: 'Empty nights worth 50% more to you', scale: { ownUse: 1.5 } },
{ label: 'Twice as many cancellations', scale: { cancel: 2 } },
// v7: the guest-price elasticity prior (both room types) is what is halved and doubled.
{ label: 'Price sensitivity halved', settings: (s) => ({ elasticityPrior: scaledPrior(s, 0.5) }) },
{ label: 'Price sensitivity doubled', settings: (s) => ({ elasticityPrior: scaledPrior(s, 2) }) },
];
// Async: yields between re-runs so the page stays responsive. The request rates calibrated for
// the main answer are reused unless the change alters what they were calibrated to (demand or
// price sensitivity).
async function sensitivity(request, baseCtx, baseResult, { runs = 400, onProgress = () => {} } = {}) {
const out = [];
for (const v of SENSITIVITY) {
await new Promise((r) => setTimeout(r, 0));
onProgress(`${out.length + 1} of ${SENSITIVITY.length}: ${v.label}…`);
const ctx = { ...baseCtx, params: undefined, calRuns: 60, scale: { ...(baseCtx.scale || {}), ...(v.scale || {}) }, s: { ...baseCtx.s, ...(v.settings ? v.settings(baseCtx.s) : {}) } };
const recalibrate = (v.scale && v.scale.demand) || v.settings;
if (!recalibrate && baseCtx.params) { calibrate(ctx); ctx.params.lambda = new Map(baseCtx.params.lambda); }
const r = evaluate(request, ctx, { runs });
if (r.error) { out.push({ label: v.label, error: r.error }); continue; }
out.push({ label: v.label, diff: r.diff, recommendation: r.recommendation, flips: (r.recommendation === 'ACCEPT') !== (baseResult.recommendation === 'ACCEPT') });
}
return out;
}

// ---- Projecting every void ---------------------------------------------------------------------
//
// The same simulation as evaluate(), turned on every room's free nights between today and the end
// of the month after the current one, with no request in the picture. A "void" is a run of free
// nights in one room (between bookings, or today, or the window end). Each run of the simulation
// plays random arrivals into the real calendars; averaging many runs gives, for every night, the
// chance it gets booked and what it earns, and so an expected income for every void, the whole
// window and each month, plus the expected cumulative nights booked by arrival date (the pace
// chart's Nights booked line). One run, the one closest to the average, is kept as a
// representative scenario to draw as ghost bookings. It is gross income: cleaning, changeover
// hassle and what empty nights are worth to you belong to the accept/reject comparison.

function defaultProjectionEnd(today, months = 3) {
const [y, m] = today.split('-').map(Number);
return new Date(Date.UTC(y, m - 1 + months, 1)).toISOString().slice(0, 10); // first of the month `months` on: by default the window runs to the end of the third month
}

// The listing in a room that currently takes its bookings: the one with most stays starting within
// two months either side of today (a one-off booking elsewhere in the year doesn't change who the
// room is let for); failing that, the one with the latest stay.
function ownerListingOf(ctx, room) { return activeListingId(room.listingIds, ctx.stays, ctx.today); }

// Returns {step(n) -> done, finish() -> result, runs}, so a caller can run it in slices and keep the
// page responsive; projectVoids() runs it straight through.
// `play` (optional) changes only how the arrivals are played, never the demand they are calibrated to:
// {minNights: {roomKey: n}, s: {gapDiscountPct, gapMaxNights, ...}}. That is what lets a what-if (allow
// 1-night stays, cut the price) be compared fairly with the same demand. `params` reuses a calibration
// already made; `roomKeys` limits the simulation to those rooms.
function makeProjection(ctx = buildContext(), { from, to, runs = PROJECT_RUNS, play = null, params: givenParams = null, roomKeys = null, boostPct = 0 } = {}) {
const params = givenParams || calibrate(ctx);
const plans = normalisePlans(ctx);
const pctx = { ...ctx, s: play && play.s ? { ...ctx.s, ...play.s } : ctx.s, priceRefSettings: ctx.priceRefSettings || ctx.s, plans, planMaxPct: Math.max(Number(boostPct) || 0, ...plans.map((p) => p.pct)) };
const T = dayNum(ctx.today);
const wS = Math.max(T, dayNum(from || ctx.today));
const wE = dayNum(to || defaultProjectionEnd(ctx.today));
if (!ctx.rooms.length) return { error: 'No rooms are set up for the evaluator (Settings, Booking evaluator, Rooms).' };
if (!(wE > wS)) return { error: 'The window to project is empty.' };
const W = wE - wS;
const nRooms = ctx.rooms.length;
const ri2 = roomIndexOf(ctx);
const existing = ctx.stays.filter((x) => x.status === 'stay' && !x.unconfirmed && ri2.has(x.listingId));
const base = Math.max(T - 1, wS - BEFORE);
const len = wE + AFTER - base;
const occ0 = ctx.rooms.map(() => new Uint8Array(len));
existing.forEach((x) => {
const r = ri2.get(x.listingId);
for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) if (d >= base && d < base + len) occ0[r][d - base] = 1;
});
// A room is blocked by the blocks on the listing in use for it (a sibling listing may be blocked all winter without the room being).
ctx.rooms.forEach((room, r) => {
const active = ownerListingOf(ctx, room);
roomBlocks(ctx.blocks, (ctx.feedListingIds || []).includes(active) ? [active] : []).forEach((b) => {
for (let d = dayNum(b.from); d < dayNum(b.to); d++) if (d >= base && d < base + len) occ0[r][d - base] = 1;
});
});
// A spell the room is set as not on offer (Settings, s.unavailable; `to` inclusive) can't be booked in a projection. Before
// this they only shaped the demand level, so a room marked off for a whole window was still projected to fill (seen live,
// 16 Nov 2026: the Double projected 5-8 nights in 90-night windows it was off for). The evaluator is left as it was, so a
// request for a spell marked off can still be assessed.
(Array.isArray(ctx.s.unavailable) ? ctx.s.unavailable : []).forEach((u) => {
const r = ctx.rooms.findIndex((room) => room.key === u.roomKey);
if (r < 0 || !u.from || !u.to) return;
for (let d = dayNum(u.from); d <= dayNum(u.to); d++) if (d >= base && d < base + len) occ0[r][d - base] = 1;
});
for (let d = base; d < T; d++) occ0.forEach((o) => { o[d - base] = 1; }); // the past can't be booked

// The voids: runs of free nights per room inside the window.
const voids = [];
const voidAt = ctx.rooms.map(() => new Int16Array(W).fill(-1));
ctx.rooms.forEach((room, r) => {
let d = wS;
while (d < wE) {
if (occ0[r][d - base]) { d++; continue; }
let e = d;
while (e < wE && !occ0[r][e - base]) e++;
const id = voids.length;
voids.push({ r, a: d, b: e, open: e === wE && !occ0[r][wE - base] });
for (let k = d; k < e; k++) voidAt[r][k - wS] = id;
d = e;
}
});

const lamCache = new Map();
const lam = (r, c) => { const k = `${r}|${monthOf(c)}`; if (!lamCache.has(k)) lamCache.set(k, lambdaFor(ctx, params, r, monthOf(c))); return lamCache.get(k); };
const roomsIdx = ctx.rooms.map((_, i) => i).filter((i) => !roomKeys || roomKeys.includes(ctx.rooms[i].key));
const minNights = Object.fromEntries(ctx.rooms.map((r, i) => [i, play && play.minNights && play.minNights[r.key] != null ? Number(play.minNights[r.key]) : (Number(r.minNights) || 1)]));
// A room whose minimum is lowered below the one its demand was calibrated under also gets the 1-night requests it was hiding.
const oneNightFrac = (Number(ctx.s.oneNightDemandPct ?? ONE_NIGHT_DEMAND_PCT) || 0) / 100;
const extra = {};
ctx.rooms.forEach((r, i) => { if (minNights[i] < (Number(r.minNights) || 1)) extra[i] = oneNightFrac; });
const rng = mulberry32(hashStr(`proj|${SEED_VERSION}|${ctx.today}|${wS}|${wE}|${JSON.stringify({ ...seedSettings(ctx.s), voidPlans: undefined })}|${JSON.stringify(ctx.scale)}`));
const rngX = mulberry32(hashStr(`projx|${SEED_VERSION}|${ctx.today}|${wS}|${wE}|${JSON.stringify({ ...seedSettings(ctx.s), voidPlans: undefined })}|${JSON.stringify(ctx.scale)}`));

const monthKeys = [];
for (let d = wS; d < wE; d++) { const ym = dayStr(d).slice(0, 7); if (monthKeys[monthKeys.length - 1] !== ym) monthKeys.push(ym); }
const monthIdx = new Int8Array(W);
for (let i = 0; i < W; i++) monthIdx[i] = monthKeys.indexOf(dayStr(wS + i).slice(0, 7));
const nArr = wE - T + 1;
const arrivedNights = monthKeys.map(() => new Float64Array(nArr)); // expected nights, by arrival day, per stay month
const arrivedByRoom = ctx.rooms.map(() => monthKeys.map(() => new Float64Array(nArr))); // the same, per room

const nightBooked = ctx.rooms.map(() => new Float64Array(W));
const nightIncome = ctx.rooms.map(() => new Float64Array(W));
const voidIncome = voids.map(() => new Float64Array(runs));
const voidNights = voids.map(() => new Float64Array(runs));
const runTotal = new Float64Array(runs);
const stayEnds = ctx.rooms.map(() => new Float64Array(W)); // new stays ending each day, summed over runs
const stayNightsEnd = ctx.rooms.map(() => new Float64Array(W));
const runBookings = [];
const state = { run: 0 };

const step = (n) => {
for (let k = 0; k < n && state.run < runs; k++, state.run++) {
const run = state.run;
const arrivals = drawArrivals(pctx, params, { from: base, to: wE + AFTER, todayN: T, lam, rooms: roomsIdx, extra, rngX }, rng);
const occ = occ0.map((o) => o.slice());
const booked = playArrivals(pctx, params, arrivals, occ, base, { minNights, len });
const list = [];
let total = 0;
booked.forEach((b) => {
const a = Math.max(b.ci, wS); const z = Math.min(b.co, wE);
const ei = b.co - wS;
if (ei >= 0 && ei < W) { stayEnds[b.room][ei] += 1; stayNightsEnd[b.room][ei] += b.co - b.ci; }
if (z <= a) return;
let amount = 0;
const off = Math.min(nArr - 1, Math.max(0, Math.floor(b.at) - T));
for (let d = a; d < z; d++) {
const v = basePrice(ctx, params, b.room, d) * b.factor + extraGuestOf(params, b.room);
const i = d - wS;
amount += v;
nightIncome[b.room][i] += v; nightBooked[b.room][i] += 1;
const vid = voidAt[b.room][i];
if (vid >= 0) { voidIncome[vid][run] += v; voidNights[vid][run] += 1; }
arrivedNights[monthIdx[i]][off] += 1;
arrivedByRoom[b.room][monthIdx[i]][off] += 1;
}
if (b.ci >= wS) {
const c0 = b.clean ?? params.prices[b.room].clean; const i0 = a - wS;
amount += c0;
nightIncome[b.room][i0] += c0;
const vid0 = voidAt[b.room][i0];
if (vid0 >= 0) voidIncome[vid0][run] += c0;
}
total += amount;
list.push({ room: b.room, ci: a, co: z, amount });
});
runTotal[run] = total;
runBookings.push(list);
}
return state.run >= runs;
};

const finish = () => {
const n = Math.max(1, state.run);
const r2 = (v) => Math.round(v * 100) / 100;
const meanTotal = runTotal.reduce((a, b) => a + b, 0) / n;
// The representative run: closest to the average in total income AND in nights booked in each month, so the
// ghost bookings drawn on the charts agree with the expected nights shown beside them.
const runMonthNights = runBookings.map((list) => {
const per = monthKeys.map(() => 0);
list.forEach((b) => { for (let d = b.ci; d < b.co; d++) per[monthIdx[d - wS]] += 1; });
return per;
});
const meanMonth = monthKeys.map((_, mi) => { let a = 0; for (let i = 0; i < n; i++) a += runMonthNights[i][mi]; return a / n; });
let best = 0; let bestGap = Infinity;
for (let i = 0; i < n; i++) {
let g = Math.abs(runTotal[i] - meanTotal) / Math.max(1, meanTotal);
meanMonth.forEach((mm, mi) => { g += Math.abs(runMonthNights[i][mi] - mm) / Math.max(1, mm); });
if (g < bestGap) { bestGap = g; best = i; }
}
const roomInfo = ctx.rooms.map((room) => ({ key: room.key, label: room.label, listingId: ownerListingOf(ctx, room) }));
const mean = (xs) => { let a = 0; for (let i = 0; i < n; i++) a += xs[i]; return a / n; };
const voidOut = voids.map((v, id) => {
const inc = Array.from(voidIncome[id].subarray(0, n));
const nights = v.b - v.a;
const prob = []; const income = [];
for (let d = v.a; d < v.b; d++) { prob.push(r2(nightBooked[v.r][d - wS] / n)); income.push(r2(nightIncome[v.r][d - wS] / n)); }
return {
id: `${roomInfo[v.r].key}|${dayStr(v.a)}`, roomKey: roomInfo[v.r].key, roomLabel: roomInfo[v.r].label, listingId: roomInfo[v.r].listingId,
from: dayStr(v.a), to: dayStr(v.b), nights, open: v.open,
expected: r2(mean(inc)), p10: r2(pct(inc, 0.1)), p90: r2(pct(inc, 0.9)), expectedNights: r2(mean(Array.from(voidNights[id].subarray(0, n)))),
nightProb: prob, nightIncome: income,
};
});
// By month: per room, income and nights expected (the by-day figures live in the voids), and the
// cumulative nights booked by arrival day.
const months = {};
monthKeys.forEach((ym, mi) => {
const rooms = {};
let incomeAll = 0; let nightsAll = 0;
ctx.rooms.forEach((room, r) => {
let inc = 0; let nts = 0;
for (let i = 0; i < W; i++) {
if (monthIdx[i] !== mi) continue;
inc += nightIncome[r][i] / n; nts += nightBooked[r][i] / n;
}
const cumRoom = []; let runRoom = 0;
for (let i = 0; i < nArr; i++) { runRoom += arrivedByRoom[r][mi][i] / n; cumRoom.push(r2(runRoom)); }
rooms[room.key] = { income: r2(inc), nights: r2(nts), bookedByDate: cumRoom };
incomeAll += inc; nightsAll += nts;
});
const cum = []; let run = 0;
for (let i = 0; i < nArr; i++) { run += arrivedNights[mi][i] / n; cum.push(r2(run)); }
months[ym] = { income: r2(incomeAll), nights: r2(nightsAll), rooms, bookedByDate: cum };
});
const scenario = (runBookings[best] || []).map((b) => ({ roomKey: roomInfo[b.room].key, listingId: roomInfo[b.room].listingId, from: dayStr(b.ci), to: dayStr(b.co), nights: b.co - b.ci, amount: Math.round(b.amount) }))
.sort((a, b) => a.from.localeCompare(b.from));
const totals = Array.from(runTotal.subarray(0, n));
return {
modelVersion: MODEL_VERSION, today: ctx.today, from: dayStr(wS), to: dayStr(wE), runs: n,
rooms: roomInfo, voids: voidOut, months, scenario,
stayEnds: Object.fromEntries(ctx.rooms.map((room, r) => [room.key, { ends: Array.from(stayEnds[r], (v) => Math.round((v / n) * 1000) / 1000), nights: Array.from(stayNightsEnd[r], (v) => Math.round((v / n) * 1000) / 1000) }])),
total: { expected: r2(meanTotal), p10: r2(pct(totals, 0.1)), p90: r2(pct(totals, 0.9)), bookings: r2(runBookings.reduce((a, l) => a + l.filter((b) => b.ci >= wS).length, 0) / n) },
assumptions: assumptionsSnapshot(ctx, params),
};
};
return { step, finish, runs, params, get done() { return state.run >= runs; }, get progress() { return state.run / runs; } };
}

function projectVoids(ctx = buildContext(), opts = {}) {
const p = makeProjection(ctx, opts);
if (p.error) return p;
while (!p.step(200)) { /* run to the end */ }
return p.finish();
}

// ---- Dead voids (what is one: isDeadVoid in bookingprojection.js) -----------------------------
// What each way of selling a dead void is worth, on the same demand: as it is now, allowing 1-night
// stays (when the room has a longer minimum), and a discount on the void's nights (the gap discount the
// model already has, widened to cover this void), alone or together. Net = expected income less what
// cleaning the bookings costs. `runs` is per option; the same calibration is reused throughout.
function optimiseVoid(ctx, v, { runs = 1000, params = null } = {}) {
const room = ctx.rooms.find((r) => r.key === v.roomKey);
if (!room) return { error: 'That room is no longer set up.' };
const calib = params || calibrate(ctx);
const curMin = Number(room.minNights) || 1;
const curMax = Number(ctx.s.gapMaxNights) || 0;
const clean = ctx.firstClean;
const simulate = (minNights, pct, asIs = false) => {
const reach = Math.max(curMax, v.nights);
// Without any plan already set on this void, so the options are compared with each other and with doing nothing.
const bare = { ...ctx, s: { ...ctx.s, voidPlans: (ctx.s.voidPlans || []).filter((q) => !(q.roomKey === v.roomKey && q.from < v.to && q.to > v.from)) } };
const p = makeProjection(bare, { from: v.from, to: v.to, runs, params: calib, roomKeys: [room.key], boostPct: 40, play: { minNights: { [room.key]: minNights }, s: asIs ? {} : { gapDiscountPct: pct, gapMaxNights: pct > 0 ? reach : curMax, voidGrid: null } } });
if (p.error) return null;
while (!p.step(100)) { /* run to the end */ }
const r = p.finish();
const vo = r.voids.find((x) => x.roomKey === room.key && x.from === v.from);
if (!vo) return null;
const bookings = r.total.bookings || 0;
return { minNights, pct, income: vo.expected, nights: vo.expectedNights, bookings, net: Math.round((vo.expected - bookings * clean) * 100) / 100 };
};
// As it is now: the room's own minimum and your void-filling cuts as they stand (voidCutFor: this void's length, and how
// close in each booking comes). Each option below is one cut on the whole void, taken now, at any lead.
const asIsPct = Math.round(voidCutFor(ctx.s, v.nights, 0) * 100);
const base = simulate(curMin, asIsPct, true);
if (!base) return { error: 'Could not simulate this void.' };
const options = [];
const mins = curMin > 1 ? [curMin, 1] : [1];
const pcts = [0, 10, 20, 30, 40];
mins.forEach((m) => pcts.forEach((pct) => {
if (m === curMin && pct === 0) return;
const o = simulate(m, pct);
if (o) options.push(o);
}));
options.sort((a, b) => b.net - a.net);
const top = options[0] || null;
// Only worth acting on if it clearly beats leaving it alone.
const best = top && top.net - base.net >= Math.max(3, Math.abs(base.net) * 0.03) ? top : null;
return { base, options, best, curMin, clean, gain: best ? Math.round((best.net - base.net) * 100) / 100 : 0 };
}

// ---- Bled-in demand factor -------------------------------------------------------------------------------------------
// Instead of waiting for 40 scored nights and a button press, the demand factor moves a little with every night that
// passes. Each elapsed free night a saved projection (this model version, not under a void plan) covered is scored once,
// against its earliest forecast. A forecast made with factor d said the night stays empty with chance 1 - p; at factor
// 1 that is (1 - p)^(1/d) (a night stays empty with a chance of about exp(-rate), and d multiplies the rate). The
// factor that would have fitted is k = ln(actual empty share) / ln(expected empty share at factor 1), clamped to
// 0.25-4, then pulled towards 1 by AUTO_DEMAND_K pseudo-nights: factor = k^(n / (n + K)). With 10 nights scored it has
// moved about 14% of the way (in log terms), with 60 half way, with 240 four fifths. Kept to 0.5-2.
const AUTO_DEMAND_K = 60;
function autoDemandFrom(rows, K = AUTO_DEMAND_K) {
const n = rows.length;
if (!n) return { factor: 1, n: 0, weight: 0, raw: 1, emptyAct: 0, emptyExp: 0 };
const emptyAct = rows.reduce((a, r) => a + (r.booked ? 0 : 1), 0);
const emptyExp = rows.reduce((a, r) => a + Math.pow(Math.max(0.001, 1 - Math.min(0.999, r.p)), 1 / (r.d > 0 ? r.d : 1)), 0);
const share = (x) => Math.min(Math.max(x, 0.5), n - 0.5) / n;
const raw = Math.min(4, Math.max(0.25, Math.log(share(emptyAct)) / Math.log(share(emptyExp))));
const weight = n / (n + K);
const factor = Math.min(2, Math.max(0.5, Math.exp(weight * Math.log(raw))));
return { factor, n, weight, raw, emptyAct, emptyExp };
}
let autoDemandMemo = { key: '', value: null };
function autoDemandFor(rooms, stays, today) {
const projections = (data.bookingProjections || []).filter((p) => (p.modelVersion || 1) === MODEL_VERSION);
const last = projections.reduce((m, p) => (String(p.madeAt) > m ? String(p.madeAt) : m), '');
const hc = data.bookingHindcast && Number(data.bookingHindcast.modelVersion) === MODEL_VERSION && Array.isArray(data.bookingHindcast.rows) ? data.bookingHindcast : null;
const key = `${today}|${projections.length}|${last}|${hc ? hc.madeAt : ''}|${stays.length}|${stays.reduce((a, x) => a + (x.status === 'stay' ? 1 : 0), 0)}`;
if (autoDemandMemo.key === key) return autoDemandMemo.value;
const roomOf = new Map();
rooms.forEach((r) => r.listingIds.forEach((id) => roomOf.set(id, r.key)));
const booked = new Set();
stays.forEach((x) => {
if (x.status !== 'stay' || x.unconfirmed || !roomOf.has(x.listingId) || !x.checkin || !x.checkout) return;
for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) booked.add(`${roomOf.get(x.listingId)}|${d}`);
});
const T = dayNum(today);
const seen = new Map();
projections.slice().sort((a, b) => String(a.madeAt).localeCompare(String(b.madeAt))).forEach((p) => {
const made = dayNum(String(p.madeAt).slice(0, 10) || p.today);
const d = p.assumptions && p.assumptions.calibration ? Number(p.assumptions.calibration.demand) || 1 : 1;
(p.voids || []).forEach((v) => {
const from = dayNum(v.from);
for (let i = 0; i < v.nights; i++) {
const n = from + i;
if (n >= T || n <= made) continue;
const date = dayStr(n);
if ((p.plans || []).some((q) => q.roomKey === v.roomKey && date >= q.from && date < q.to)) continue;
const k = `${v.roomKey}|${n}`;
if (!seen.has(k)) seen.set(k, { p: (v.nightProb || [])[i] || 0, d, booked: booked.has(k) });
}
});
});
// Hindcast seed (modelbacktest.js hindcastSeed): this model version replayed from past dates, scored the same way.
// It fills only nights no saved projection of this version covered, so real projections take over as they pass.
let hindcast = 0;
if (hc) hc.rows.forEach((r) => {
const n = dayNum(r.date);
if (!Number.isFinite(n) || n >= T) return;
const k = `${r.roomKey}|${n}`;
if (seen.has(k)) return;
seen.set(k, { p: Number(r.p) || 0, d: 1, booked: booked.has(k) });
hindcast++;
});
const value = { ...autoDemandFrom([...seen.values()]), hindcast, hindcastMadeAt: hc ? hc.madeAt : '' };
autoDemandMemo = { key, value };
return value;
}

// What the model assumed when it made a projection, kept with it so a later review can say why it
// was off: per room and month of the year, the occupancy and request rate; and the shared figures.
function assumptionsSnapshot(ctx, params) {
const s = ctx.s;
const months = [];
for (let m = 0; m < 12; m++) {
months.push({ lead: Math.round(params.lead[m].median), n: params.lead[m].n });
}
return {
calibration: { demand: ctx.scale.demand || 1, lead: ctx.scale.lead || 1, cancel: ctx.scale.cancel || 1 },
elasticity: Number(s.elasticity) || 0, elasticityPrior: elasticitySettings(s), leadSigma: Math.round(params.leadSigma * 100) / 100, cancelRate: Math.round(params.cancelRate * 1000) / 1000, lateShare: Math.round(params.lateShare * 1000) / 1000,
meanStay: Math.round(params.losMean * 10) / 10, leadMedianByMonth: months.map((x) => x.lead), christmasLead: Math.round(params.lead[12].median),
rooms: ctx.rooms.map((room, i) => ({ key: room.key, occupancy: params.occ[i].overall == null ? null : Math.round(params.occ[i].overall * 100) / 100, monthsOnOffer: params.occ[i].months, minNights: Number(room.minNights) || 1, price: Math.round(params.prices[i].base), stage: (params.roomStage || [])[i] || null })),
stagePrice: params.stagePrice || null,
};
}

/// ---- v9: the price elasticity, fitted from the price ledger ----------------------------------------------------------
// fitElasticity(ctx) -> {listingId: {value, se, n, fittedOn}}, the shape guestprice.js reads from elasticityPrior.fits
// (keyed by the listing record id the room is let through today; buildContext's re-keying accepts record ids). Pure:
// reads ctx (buildContext, or a made-up one), writes nothing. NOT wired to settings.
// Method (PRICING-PLAN.md E, "fit your own value"): every price change in the ledger (a history entry whose price
// differs from the one before, minimum stay and override unchanged, override 'none', between x0.5 and x2) is a small
// natural experiment on the nights it was applied to. Nights changed together (same moment, same old and new price)
// are one change. For each change:
//   before window: the FIT_WINDOW_DAYS days before it (from the previous change at the earliest); after window: the
//   days from it (to the next change, the night itself or today at the latest);
//   exposure E = sum over its nights and window days the night was still free of the lead-time density g(lead) (the
//   model's own lead curve: the share of a night's requests that arrive that many days ahead), so the natural rise in
//   requests as a night approaches is allowed for;
//   events = requests (instant bookings and unmatched bookings included, enquiries not: asksFor) covering one of its
//   nights, arriving in the window while that night was free; each counted once per change.
// The night's own level cancels by conditioning on the total: after ~ Binomial(before + after, pi),
//   pi = E_a e^(beta z) / (E_b + E_a e^(beta z)),  z = m x log(all-in after / all-in before),
// all-in = the asked nightly + the listed cleaning fee spread over the mean stay, m = the elasticity prior's month and
// short-notice multipliers averaged over the windows' exposure, so beta is the BASE (season-neutral) elasticity that
// elasticityFor multiplies. beta by Newton on the pooled log-likelihood of the room's changes, se = 1 / sqrt(information).
// Shrinkage: each room's (beta - its room-type prior) is pulled towards the precision-weighted mean of the OTHER rooms'
// (leave-one-out, so a room never shrinks towards itself), with spread tau^2 = max(FIT_TAU_MIN^2, method of moments
// over the rooms); with no other room fitted it stands as fitted. guestprice.js then blends the result with the prior
// by precision (priorSd), so the prior is applied once, there.
// Not allowed for (flagged): the price a guest saw is the stay's mean, not the night's (a request is matched to every
// night it covers); discounts are taken as unchanged across a change; a change on day t counts from day t; requests
// across the nights of one change are taken as independent; enquiries are left out.
function fitElasticity(ctx, { detail = false, windowDays = FIT_WINDOW_DAYS } = {}) {
const params = calibrate(ctx);
const s = ctx.s;
const T = dayNum(ctx.today);
const es = elasticitySettings(s);
const snDays = Number(es.shortNoticeDays) || 0; const snMult = Number(es.shortNoticeMult) || 1;
const gp = guestPriceSettings(s);
const losMean = Math.max(1, Number(params.losMean) || 1);
const g = (d, t) => leadCdf(params, d, d - t) - leadCdf(params, d, d - t - 1);
const rooms = ctx.rooms.map((room, ri) => {
const listingId = (params.roomListing || [])[ri] || room.listingIds[0] || null;
const av = availabilityOf(ctx, params, ri);
const free = (d, t) => av.open(d, t - 1) === 1; // still free at the start of day t (a booking made on t counts on t)
const perNightFee = cleaningFeeFor(gp.cleaningFees[listingId], Math.round(losMean)) / losMean;
// Price changes, grouped.
const groups = new Map();
let dropped = 0;
(ctx.priceLedger || []).forEach((rec) => {
if (rec.roomKey !== room.key || !rec.date) return;
const d = dayNum(rec.date);
const h = (rec.history || []).filter((x) => x && x.at).slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
for (let k = 1; k < h.length; k++) {
const prev = h[k - 1]; const cur = h[k];
const p0 = Number(prev.price); const p1 = Number(cur.price);
if (!(p0 > 0) || !(p1 > 0) || p0 === p1) continue;
const tc = dayNum(cur.at);
if (tc > d || tc > T) continue;
if ((prev.minStay ?? null) !== (cur.minStay ?? null) || (prev.override || 'none') !== 'none' || (cur.override || 'none') !== 'none' || Math.abs(Math.log(p1 / p0)) > FIT_MAX_LOG_RATIO) { dropped++; continue; }
const from = Math.max(dayNum(prev.at), tc - windowDays);
const next = k + 1 < h.length ? dayNum(h[k + 1].at) : Infinity;
const to = Math.min(next, tc + windowDays, d + 1, T + 1); // exclusive
const key = `${cur.at}|${p0}|${p1}`;
let gr = groups.get(key);
if (!gr) { gr = { x: Math.log((p1 + perNightFee) / (p0 + perNightFee)), tc, nights: [] }; groups.set(key, gr); }
gr.nights.push({ d, from, to });
}
});
// Requests by night covered.
const asks = asksFor(ctx, new Set(room.listingIds)).filter((a) => a.kind === 'request');
const byNight = new Map();
asks.forEach((a, ai) => { const n = a.nights >= 1 ? a.nights : 1; for (let j = 0; j < n; j++) { const d = a.checkin + j; if (!byNight.has(d)) byNight.set(d, []); byNight.get(d).push(ai); } });
const obs = [];
groups.forEach((gr) => {
let Eb = 0; let Ea = 0; let mw = 0; let mm = 0;
const seenB = new Set(); const seenA = new Set();
gr.nights.forEach(({ d, from, to }) => {
const sm = es.season[monthOf(d)] ?? 1;
for (let t = from; t < to; t++) {
if (t > d || !free(d, t)) continue;
const w = g(d, t);
if (!(w > 0)) continue;
if (t < gr.tc) Eb += w; else Ea += w;
mw += w; mm += w * sm * (snDays > 0 && d - t <= snDays ? snMult : 1);
}
(byNight.get(d) || []).forEach((ai) => {
const t = asks[ai].t;
if (t < from || t >= to || t > d || !free(d, t)) return;
(t < gr.tc ? seenB : seenA).add(ai);
});
});
if (!(Eb > 0) || !(Ea > 0)) return;
const b = seenB.size; const a = seenA.size;
obs.push({ a, b, M: a + b, off: Math.log(Ea / Eb), z: (mw > 0 ? mm / mw : 1) * gr.x, x: gr.x });
});
const used = obs.filter((o) => o.M > 0 && o.z !== 0);
const events = used.reduce((acc, o) => acc + o.M, 0);
const stats = (beta) => { let ll = 0; let U = 0; let I = 0; used.forEach((o) => { const eta = o.off + beta * o.z; const pi = 1 / (1 + Math.exp(-eta)); ll += o.a * eta - o.M * Math.log1p(Math.exp(eta)); U += o.z * (o.a - o.M * pi); I += o.z * o.z * o.M * pi * (1 - pi); }); return { ll, U, I }; };
let fit = null;
if (events >= FIT_MIN_EVENTS && used.length >= 2) {
let beta = 0; let st = stats(beta);
for (let it = 0; it < 60 && st.I > 0; it++) {
let step = st.U / st.I; let nb = Math.min(4, Math.max(-8, beta + step)); let ns = stats(nb);
let tries = 0;
while (ns.ll < st.ll - 1e-12 && tries++ < 30) { step /= 2; nb = Math.min(4, Math.max(-8, beta + step)); ns = stats(nb); }
const done = Math.abs(nb - beta) < 1e-10;
beta = nb; st = ns;
if (done) break;
}
if (st.I > 1e-9) fit = { value: beta, se: 1 / Math.sqrt(st.I) };
}
const prior = elasticityFor(s, { listingId }).prior;
return { roomKey: room.key, listingId, prior, fit, changes: groups.size, changesUsed: used.length, droppedChanges: dropped, events, perNightFee };
});
const { fits, tau } = shrinkRoomFits(rooms, ctx.today);
return detail ? { fits, rooms, tau, windowDays } : fits;
}
// Leave-one-out shrinkage of each room's (fit - prior) towards the other rooms' (see fitElasticity). rooms:
// [{listingId, prior, fit: {value, se} | null, events}]; sets r.shrunk and returns {fits, tau}.
function shrinkRoomFits(rooms, fittedOn) {
const dev = rooms.filter((r) => r.fit && r.listingId).map((r) => ({ r, d: r.fit.value - r.prior, v: r.fit.se * r.fit.se }));
let tau2 = FIT_TAU_MIN * FIT_TAU_MIN;
if (dev.length >= 3) {
const mean = dev.reduce((a, x) => a + x.d, 0) / dev.length;
const mom = dev.reduce((a, x) => a + (x.d - mean) ** 2, 0) / (dev.length - 1) - dev.reduce((a, x) => a + x.v, 0) / dev.length;
tau2 = Math.max(tau2, mom);
}
const fits = {};
dev.forEach(({ r, d, v }) => {
const others = dev.filter((o) => o.r !== r);
let value = r.fit.value; let se = r.fit.se;
if (others.length) {
const P = others.reduce((a, o) => a + 1 / o.v, 0);
const dp = others.reduce((a, o) => a + o.d / o.v, 0) / P;
const vp = tau2 + 1 / P;
const prec = 1 / v + 1 / vp;
value = r.prior + (d / v + dp / vp) / prec;
se = 1 / Math.sqrt(prec);
}
r.shrunk = { value, se };
fits[r.listingId] = { value, se, n: r.events, fittedOn };
});
return { fits, tau: Math.sqrt(tau2) };
}

// ---- Self-test: cases with an answer that can be worked out by hand ----------------------------

// v7: `more` adds settings and `cal` picks the calibrate (v6's, for the equivalence case).
function testContext({ occupancy, today = '2026-11-01', minNights = 1, more = {}, cal = calibrate }) {
const s = { ...DEFAULT_PREFS.bookingEvaluator, discounts: { airbnb: { shortNotice: [], length: [] }, direct: { shortNotice: [], length: [] } }, gapDiscountPct: 0, voidGrid: null, weekendUpliftPct: 0, newListingDiscountPct: 0, marketRisePct: 0, discountsFrom: "", ...more };
const ctx = {
today, s, firstClean: 50,
rooms: [{ key: 'A', label: 'Room A', listingIds: ['LA'], include: true, weight: 1, minNights, priceWeekday: 100, priceWeekend: 100 }],
stays: [], requests: [], proposals: [], listingLabels: { LA: 'Room A' }, scale: {},
priceOpts: { pastRise: 0 }, // the hand-worked cases are worked without the market's past rise
};
cal(ctx);
ctx.params.cancelRate = 0;
ctx.params.occ = [{ byMonth: new Array(12).fill(occupancy), byMonthN: new Array(12).fill(1), byMonthW: new Array(12).fill(1), byMonthBookings: new Array(12).fill(3), overall: occupancy, months: 12 }];
return ctx;
}
function selfTest() {
const saved = { ...V9_FLAGS };
const savedPrice = { ...PRICE_OPTS };
setV9Flags('all');
// The hand-worked cases below were set up on the v906 price basis (no season adjustment, 180-day half-life, no market
// prior); they run on it, and the season-neutral base is checked on its own after them.
Object.assign(PRICE_OPTS, PRICE_OPTS_V906);
try {
const results = selfTestAllOn();
Object.assign(PRICE_OPTS, savedPrice);
results.push(...selfTestPriceSeason());
results.push(...selfTestEvents());
{ const ec = selfTestEventCalendar(); results.push({ name: 'event calendar: date rules, Easter, announced dates', ok: ec.pass, detail: ec.fails.join('; ') }); }
results.push({ name: 'v9 live defaults: pooling (and its poolW weight) and simulated cancellations off, every other switch on', ok: !V9_DEFAULTS.pool && !V9_DEFAULTS.poolW && !V9_DEFAULTS.fix6 && V9_DEFAULTS.fix1 && V9_DEFAULTS.fix2 && V9_DEFAULTS.fix3 && V9_DEFAULTS.fix4 && V9_DEFAULTS.market, detail: JSON.stringify(V9_DEFAULTS) });
return results;
} finally { Object.assign(V9_FLAGS, saved); Object.assign(PRICE_OPTS, savedPrice); }
}
// Yearly events and the interpolated season curve (v912). A flat price of 100 on a hand-built context, so every figure is
// the event factor itself; the nightBreakdown case runs on a calibrated test context.
function selfTestEvents() {
const out = [];
const check = (name, ok, detail) => out.push({ name, ok: !!ok, detail });
const d = (s) => dayNum(s);
const occ = (ev, a, b) => eventOccurrences(ev, d(a), d(b));
const base = { id: 'e', name: 'Test', roomKey: '', nights: 1, upliftPct: 30 };
const nth1 = occ({ ...base, rule: 'nth', month: 10, weekday: 0, nth: 1 }, '2026-01-01', '2026-12-31');
check('Event rule: 1st Sunday of October 2026 is the 4th', nth1.length === 1 && nth1[0].start === d('2026-10-04') && nth1[0].end === d('2026-10-05'), nth1.map((o) => dayStr(o.start)).join(','));
const last = occ({ ...base, rule: 'nth', month: 11, weekday: 5, nth: -1 }, '2026-01-01', '2026-12-31');
check('Event rule: last Friday of November 2026 is the 27th', last.length === 1 && last[0].start === d('2026-11-27'), last.map((o) => dayStr(o.start)).join(','));
const fixed = occ({ ...base, rule: 'fixed', month: 12, day: 25, nights: 3 }, '2026-12-26', '2026-12-27');
check('Event rule: 25 Dec for 3 nights covers 26-27 Dec, one occurrence', fixed.length === 1 && fixed[0].start === d('2026-12-25') && fixed[0].end === d('2026-12-28'), fixed.map((o) => `${dayStr(o.start)}>${dayStr(o.end)}`).join(','));
const wrap = occ({ ...base, rule: 'fixed', month: 12, day: 30, nights: 5 }, '2027-01-02', '2027-01-03');
check('Event rule: an occurrence from 30 Dec runs into January and is found from the new year', wrap.length === 1 && wrap[0].start === d('2026-12-30') && wrap[0].end === d('2027-01-04'), wrap.map((o) => dayStr(o.start)).join(','));
const once = occ({ ...base, rule: 'once', date: '2026-06-11', nights: 3 }, '2026-01-01', '2027-12-31');
check('Event rule: a one-off gives just its date', once.length === 1 && once[0].start === d('2026-06-11') && once[0].end === d('2026-06-14'), once.map((o) => dayStr(o.start)).join(','));
// A flat room at 100 (set price): basePrice is then 100 x the event factors.
const mk = (events, proposals = []) => ({ ctx: { today: '2026-05-01', s: {}, events, rooms: [{ key: 'A', listingIds: ['LA'] }], proposals }, params: { prices: [{ weekday: 100, weekend: 100, base: 100, uplift: 1, byMonth: new Array(12).fill(100) }], priceInterp: true } });
const price = (k, day) => basePrice(k.ctx, k.params, 0, d(day));
const rec = mk([{ ...base, rule: 'fixed', month: 6, day: 10, nights: 4, upliftPct: 30 }]);
const s0 = d('2026-06-10');
let sum = 0; let N = 0;
for (let n = s0 - EVENT_OFFSET_DAYS; n < s0 + 4 + EVENT_OFFSET_DAYS; n++) { sum += basePrice(rec.ctx, rec.params, 0, n); N++; }
check('Recurring event: uplift on its nights, and the window averages exactly 100 (mean-preserving offset)', Math.abs(price(rec, '2026-06-11') - 130) < 1e-9 && price(rec, '2026-06-05') < 100 && Math.abs(sum / N - 100) < 1e-9 && N === 4 + 2 * EVENT_OFFSET_DAYS && price(rec, '2026-07-20') === 100, `event night ${price(rec, '2026-06-11').toFixed(2)}, nearby ${price(rec, '2026-06-05').toFixed(2)}, window mean ${(sum / N).toFixed(6)}`);
const one = mk([{ ...base, rule: 'once', date: '2026-06-10', nights: 4, upliftPct: 30 }]);
check('One-off event: uplift on its nights only, no offset', Math.abs(price(one, '2026-06-11') - 130) < 1e-9 && price(one, '2026-06-05') === 100 && price(one, '2026-06-14') === 100, `${price(one, '2026-06-11').toFixed(2)} / ${price(one, '2026-06-05')}`);
const long = mk([{ ...base, rule: 'fixed', month: 6, day: 10, nights: EVENT_MAX_NIGHTS + 1, upliftPct: 30 }]);
check('Recurring event longer than the cap: no uplift, no offset', price(long, '2026-06-12') === 100 && price(long, '2026-06-05') === 100, `${price(long, '2026-06-12')}`);
const room = mk([{ ...base, rule: 'once', date: '2026-06-10', nights: 4, upliftPct: 30, roomKey: 'B' }]);
check('Event for another room does not touch this one', price(room, '2026-06-11') === 100, `${price(room, '2026-06-11')}`);
const pr = mk([{ ...base, rule: 'once', date: '2026-06-10', nights: 4, upliftPct: 30 }], [{ listingId: 'LA', startDate: '2026-06-11', endDate: '2026-06-11', upliftPct: 50 }, { listingId: 'LA', startDate: '2026-09-01', endDate: '2026-09-01', upliftPct: 50 }]);
check('Proposal overlapping a calendar event is ignored; one elsewhere still applies', Math.abs(price(pr, '2026-06-11') - 130) < 1e-9 && Math.abs(price(pr, '2026-09-01') - 150) < 1e-9, `${price(pr, '2026-06-11').toFixed(2)} / ${price(pr, '2026-09-01').toFixed(2)}`);
// nightBreakdown on a calibrated context, with the season curve on and an event.
const c = testContext({ occupancy: 0.5 });
const p0 = c.params.prices[0];
Object.assign(p0, { weekday: null, weekend: null, base: 100, uplift: 1.1, byMonth: [80, 80, 85, 90, 95, 100, 110, 120, 115, 110, 102, 90] });
c.params.priceInterp = true;
c.events = [{ ...base, id: 'bd', rule: 'fixed', month: 11, day: 20, nights: 2, upliftPct: 25 }];
let worst = 0; let evSteps = 0; let offSteps = 0;
for (let n = d('2026-11-01'); n < d('2026-12-31'); n++) {
const b = nightBreakdown(c, c.params, 0, n);
worst = Math.max(worst, Math.abs(b.listPrice - basePrice(c, c.params, 0, n)));
evSteps += b.steps.filter((x) => x.key === 'event').length; offSteps += b.steps.filter((x) => x.key === 'eventOffset').length;
}
const bk = nightBreakdown(c, c.params, 0, d('2026-11-03'));
check('nightBreakdown: list price equals basePrice with an event and the season curve; event and offset steps shown', worst < 1e-9 && evSteps === 2 && offSteps === 28 && /season curve/.test((bk.steps.find((x) => x.key === 'season') || {}).reason || ''), `worst gap ${worst.toExponential(2)}, ${evSteps} event and ${offSteps} offset steps; ${(bk.steps.find((x) => x.key === 'season') || {}).reason}`);
// Interpolated season: continuous across month boundaries, the month's value at its midpoint, the step when off.
const sp = { base: 100, byMonth: [80, 80, 85, 90, 95, 100, 110, 120, 115, 110, 102, 90] };
let jump = 0;
for (let n = d('2026-01-01'); n < d('2027-12-31'); n++) jump = Math.max(jump, Math.abs(Math.log(seasonPrice(sp, n + 1, true) / seasonPrice(sp, n, true))));
const mid = seasonPrice(sp, d('2026-10-16'), true);
check('Season curve: adjacent nights differ by under 1% (incl. 31 Oct to 1 Nov and Dec to Jan), the month value at mid-month, the old step when off', jump < 0.01 && Math.abs(mid - 110) < 1e-9 && seasonPrice(sp, d('2026-10-31'), false) === 110 && seasonPrice(sp, d('2026-11-01'), false) === 102, `largest nightly move ${(jump * 100).toFixed(2)}%, mid-October ${mid.toFixed(3)}`);
const hole = seasonPrice({ base: 100, byMonth: [null, ...sp.byMonth.slice(1)] }, d('2026-01-16'), true);
check('Season curve: a month with no value takes the base', Math.abs(hole - 100) < 1e-9, hole.toFixed(3));
return out;
}
// Season-neutral base (v907). Six quiet-month stays at 80 a night booked a year ago, six October stays at 120 booked
// last month, no discounts or stage effect. The v906 basis puts the base near the recent 120 and then applies the
// month index on top; the season-neutral base sits between them and the month figures land nearer each month's own.
function selfTestPriceSeason() {
const out = [];
const check = (name, ok, detail) => out.push({ name, ok: !!ok, detail });
const st = (id, checkin, bookedOn, nightly) => ({ id, listingId: 'LA', checkin, checkout: dayStr(dayNum(checkin) + 2), bookedOn, income: nightly * 2, status: 'stay', guest: id });
const stays = [
...['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-12', '2026-01-13', '2026-01-14'].map((d, k) => st(`j${k}`, d, '2025-12-01', 80)),
...['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-12', '2026-10-13', '2026-10-14'].map((d, k) => st(`o${k}`, d, '2026-09-20', 120)),
];
const run = (po) => {
const c = testContext({ occupancy: 0.5, more: { newListingDiscountPct: 0, stagePriors: { newAdrPct: 0, superhostAdrPct: 0 } } });
c.rooms[0].priceWeekday = null; c.rooms[0].priceWeekend = null; c.stays = stays; c.priceOpts = po;
delete c.params; delete c.gridCache; delete c.demandCache;
return calibrate(c).prices[0];
};
const old = run(PRICE_OPTS_V906);
const now = run({ ...PRICE_OPTS });
// Market rise (v937): past stays put on today's level raise the base by less than the full year's rise (the stays are
// 1 to 10 months old); a night a year ahead is 5% dearer at 5% a year, tonight and earlier unchanged.
const risen = run({ ...PRICE_OPTS, pastRise: 0.083 });
const rA = risen.base / run({ ...PRICE_OPTS, pastRise: 0 }).base;
const fr = { futureRise: 0.05 };
const tdy = { today: '2026-01-01' };
check('Market rise: past stays lift the base by part of a year’s rise; a night a year out is x1.05, tonight x1', rA > 1.005 && rA < 1.083 && Math.abs(marketRiseAt(tdy, fr, dayNum('2027-01-01')) - 1.05) < 1e-12 && marketRiseAt(tdy, fr, dayNum('2025-12-01')) === 1 && marketRiseAt(tdy, { futureRise: 0 }, dayNum('2027-01-01')) === 1, `base x${rA.toFixed(4)}, a year out x${marketRiseAt(tdy, fr, dayNum('2027-01-01')).toFixed(4)}`);
const err = (p, m, want) => Math.abs(Math.log(p.byMonth[m] / want));
check('Season-neutral base: below the recency-led v906 base, and January and October each land nearer their own price',
now.base < old.base && err(now, 0, 80) < err(old, 0, 80) && err(now, 9, 120) <= err(old, 9, 120) + 1e-9 && now.byMonth.every((v) => v != null),
`base ${old.base.toFixed(1)} -> ${now.base.toFixed(1)}; Jan ${old.byMonth[0] == null ? 'none' : old.byMonth[0].toFixed(1)} -> ${now.byMonth[0].toFixed(1)} (paid 80); Oct ${old.byMonth[9] == null ? 'none' : old.byMonth[9].toFixed(1)} -> ${now.byMonth[9].toFixed(1)} (paid 120)`);
// Bled-in demand factor (v909). 60 nights forecast at p = 0.75 under factor 2 are 50% empty at factor 1 ((0.25)^(1/2)),
// so 30 expected empty. Only 15 were empty (25%): on its own k = ln 0.25 / ln 0.5 = 2; with 60 nights against 60
// pseudo-nights it counts half (in log terms): 2^0.5 = 1.414. No nights: 1. Ten nights: barely moved.
const rows = (n, empty) => Array.from({ length: n }, (_, i) => ({ p: 0.75, d: 2, booked: i >= empty }));
const a60 = autoDemandFrom(rows(60, 15));
const a10 = autoDemandFrom(rows(10, 2));
const a0 = autoDemandFrom([]);
check('Bled-in demand: forecasts normalised to factor 1, k = 2 at full weight, half of it (x1.41) at 60 nights, little at 10, 1 with none',
Math.abs(a60.emptyExp - 30) < 1e-9 && Math.abs(a60.raw - 2) < 1e-9 && Math.abs(a60.factor - Math.SQRT2) < 1e-9 && a10.factor > 1 && a10.factor < 1.2 && a0.factor === 1,
`60 nights: expected empty ${a60.emptyExp.toFixed(1)}, raw x${a60.raw.toFixed(2)}, factor x${a60.factor.toFixed(3)}; 10 nights: x${a10.factor.toFixed(3)}; none: x${a0.factor}`);
return out;
}
function selfTestAllOn() {
const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });
const close = (x, y, tol) => Math.abs(x - y) <= tol * Math.max(1, Math.abs(y));
const req = { listingId: 'LA', checkin: '2026-11-20', checkout: '2026-11-22', payout: 300, platform: 'airbnb', guestReviews: 5 };

// 1. No demand at all: the difference is the payout less one clean, one changeover's hassle
// and the two nights' own-use value, exactly.
const ctx0 = testContext({ occupancy: 0.02 });
ctx0.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, 0]));
const r0 = evaluate(req, ctx0, { runs: 50 });
const s = ctx0.s;
const n1 = dayNum('2026-11-20'); const n2 = n1 + 1; // Fri 20, Sat 21 Nov 2026
const own = (weekendNight(n1) ? s.ownUseWeekend : s.ownUseWeekday) + (weekendNight(n2) ? s.ownUseWeekend : s.ownUseWeekday);
const hassle = weekendDay(dayNum('2026-11-22')) ? s.hassleWeekend : s.hassleWeekday;
const expected = 300 - 50 - hassle - own;
check('No demand: difference = payout - clean - hassle - own use', Math.abs(r0.diff - expected) < 0.01, `${r0.diff.toFixed(2)} vs ${expected}`);

// 2. Demand so high every night fills: rejecting earns about two nights at £100.
const ctx1 = testContext({ occupancy: 0.97 });
ctx1.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, 40]));
const r1 = evaluate(req, ctx1, { runs: 200 });
const insideR = r1.reject.parts.inside;
check('Saturated demand: rejecting fills the two nights at about £100 each', insideR > 190 && insideR <= 200.01, `£${insideR.toFixed(0)}`);

// 3. Same inputs, same answer.
const r2 = evaluate(req, testContext({ occupancy: 0.5 }), { runs: 100 });
const r3 = evaluate(req, testContext({ occupancy: 0.5 }), { runs: 100 });
check('Deterministic', r2.diff === r3.diff, `${r2.diff.toFixed(4)} / ${r3.diff.toFixed(4)}`);

// 4. Calibration: an empty month fills to the target occupancy it was calibrated to.
const ctx4 = testContext({ occupancy: 0.6 });
const lam = lambdaFor(ctx4, ctx4.params, 0, 10);
check('Calibration finds a request rate for 60% occupancy', lam > 0 && lam < 4, lam.toFixed(3));

// 5. Voids partition the free nights exactly: one booking in the middle leaves two voids, and their
// nights add up to the window less the booked nights.
const ctx5 = testContext({ occupancy: 0.5 });
ctx5.stays = [{ id: 's1', listingId: 'LA', checkin: '2026-11-10', checkout: '2026-11-14', status: 'stay', income: 400, guest: 'X' }];
const p5 = projectVoids(ctx5, { from: '2026-11-01', to: '2026-12-01', runs: 40 });
const free5 = 30 - 4;
check('Voids partition the free nights', p5.voids.length === 2 && p5.voids.reduce((a, v) => a + v.nights, 0) === free5 && p5.voids[0].to === '2026-11-10' && p5.voids[1].from === '2026-11-14', p5.voids.map((v) => `${v.from}>${v.to}`).join(' '));

// 6. No demand: nothing is expected anywhere. A void that reaches the window end is flagged open.
const ctx6 = testContext({ occupancy: 0.5 });
ctx6.stays = ctx5.stays;
ctx6.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, 0]));
const p6 = projectVoids(ctx6, { from: '2026-11-01', to: '2026-12-01', runs: 20 });
check('No demand: every void expects nothing', p6.voids.every((v) => v.expected === 0 && v.expectedNights === 0) && p6.total.expected === 0 && p6.voids[1].open === true && p6.voids[0].open === false, `${p6.total.expected}`);

// 7. Saturating demand: voids fill at the base price.
const ctx7 = testContext({ occupancy: 0.97, today: '2026-10-01' }); // a month ahead, so every night has had time to be asked for
ctx7.stays = ctx5.stays;
ctx7.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, 40]));
const p7 = projectVoids(ctx7, { from: '2026-11-01', to: '2026-12-01', runs: 40 });
const share7 = p7.voids.reduce((a, v) => a + v.expectedNights, 0) / free5;
check('Saturated demand: voids fill at about £100 a night', share7 > 0.95 && p7.total.expected > 0.95 * 100 * free5 && p7.total.expected <= 100 * free5 + 0.01, `${(share7 * 100).toFixed(0)}% £${p7.total.expected}`);

// 8. The projection is deterministic.
const q1 = projectVoids(testContext({ occupancy: 0.5 }), { from: '2026-11-01', to: '2026-12-01', runs: 40 });
const q2 = projectVoids(testContext({ occupancy: 0.5 }), { from: '2026-11-01', to: '2026-12-01', runs: 40 });
check('Projection is deterministic', q1.total.expected === q2.total.expected, `${q1.total.expected} / ${q2.total.expected}`);

// 10. Raw nightly rate: the payout with the cleaning fee out, discounts undone (Stacey Smith, Josie Wilson from your export).
const disc10 = { shortNotice: [{ days: 10, pct: 5 }, { days: 5, pct: 10 }], length: [] };
const stacey = rawNightlyRate({ amount: 433.55, cleaning: 95, nights: 3, leadDays: 13 }, disc10);
const josie = rawNightlyRate({ amount: 1847.99, cleaning: 70, nights: 16, leadDays: 128 }, disc10);
check('Raw rate: payout less cleaning fee over nights', Math.abs(stacey.raw - 112.85) < 0.005 && Math.abs(josie.raw - 111.1244) < 0.001, `${stacey.raw.toFixed(3)} / ${josie.raw.toFixed(3)}`);
// 11. Short-notice steps: 4 days takes 10%, 8 days 5%, 12 days nothing; a 10% discount is undone.
const steps = [stepPct(disc10.shortNotice, 'days', 4), stepPct(disc10.shortNotice, 'days', 8), stepPct(disc10.shortNotice, 'days', 12)];
const short4 = rawNightlyRate({ amount: 90, cleaning: 0, nights: 2, leadDays: 4 }, disc10);
check('Discount steps and undoing them', steps.join() === '0.1,0.05,0' && Math.abs(short4.raw - 50) < 1e-9, `${steps.join()} ${short4.raw}`);
// 11b. Extra-guest charge: £10 a night per guest beyond the first, Airbnb keeping 12% (Amount 220 of Gross 250). Four
// 2-night stays for 2 guests: each carried 10 x 1 x 2 x 0.88 = 17.6, so the one-guest nightly is (220 - 17.6) / 2 = 101.2,
// and simulated nights add back 8.8 (every stay had 1 extra guest).
const ctx11b = testContext({ occupancy: 0.5, more: { channelFees: { airbnb: 12 } }, cal: (c) => {
c.rooms[0].extraGuestFee = 10;
c.earnings = [0, 1, 2, 3].map((k) => ({ listingId: 'LA', guest: `g${k}`, code: `HMX${k}`, start: dayStr(dayNum('2026-08-03') + 7 * k), nights: 2, amount: 220, cleaningFee: 0, bookingDate: '2026-07-01', share: 0.88, guests: 2 }));
return calibrate(c);
} });
const p11b = ctx11b.params.prices[0];
check('Extra-guest charge out of past payouts, average added back per night', Math.abs(p11b.trace.medianPaidPerNight - 101.2) < 0.05 && Math.abs(p11b.extraGuest - 8.8) < 1e-9 && Math.abs(p11b.extraGuestNet - 8.8) < 1e-9 && p11b.meanExtraGuests === 1, `${p11b.trace.medianPaidPerNight} ${p11b.extraGuest} ${p11b.meanExtraGuests}`);
// 11i. Fri/Sat premium from every stay by its share of weekend nights. Weekday £100, premium x1.5, each stay paying
// 100 x 1.5^ws a night: 6 Fri-Sat stays (ws 1), 6 Mon-Thu (ws 0), 6 Mon-Mon weeks (ws 2/7, 2 weekend nights of 7), and
// one £300-a-night weekday stay that the refit drops. The fit reads x1.5 exactly; the setting (+20%) pulls it back by
// its weight.
const ctx11i = testContext({ occupancy: 0.5, more: { channelFees: { airbnb: 0 }, weekendUpliftPct: 20 }, cal: (c) => {
const rows = [];
const add = (k, off, nights, ws, nightly) => rows.push({ listingId: 'LA', guest: `w${k}`, code: `HMW${k}`, start: dayStr(dayNum('2026-03-02') + 7 * k + off), nights, amount: nights * nightly, cleaningFee: 0, bookingDate: '2026-01-01', share: 1, guests: 1 });
for (let k = 0; k < 6; k++) { add(k, 4, 2, 1, 150); add(k + 6, 0, 4, 0, 100); add(k + 12, 0, 7, 2 / 7, 100 * 1.5 ** (2 / 7)); }
add(18, 0, 3, 0, 300);
c.earnings = rows;
return calibrate(c);
} });
const f11i = ctx11i.params.prices[0].upliftFit;
const u11i = Math.exp(f11i.w * Math.log(1.5) + (1 - f11i.w) * Math.log(1.2));
check('Fri/Sat premium: every stay counted by its weekend share, outlier dropped, pulled towards the setting', f11i.data != null && Math.abs(f11i.data - 1.5) < 1e-6 && f11i.nStays === 18 && f11i.nWithWeekend === 12 && Math.abs(ctx11i.params.prices[0].uplift - u11i) < 1e-9 && f11i.w > 0.3 && f11i.w < 0.6, `data ${f11i.data} n ${f11i.nStays}/${f11i.nWithWeekend} equiv ${f11i.nEquiv.toFixed(2)} w ${f11i.w.toFixed(3)} u ${ctx11i.params.prices[0].uplift.toFixed(4)}`);
// 11c. A set rate replaces the model's price (x Airbnb's fee share, 1 here with no earnings rows), on its nights only, Fri/Sat
// at its weekend figure, and from its setOn only.
const ctx11c = testContext({ occupancy: 0.5, today: '2026-11-01', more: { channelFees: { airbnb: 0 }, setRates: [
{ id: 'r1', roomKey: 'A', from: '2026-12-10', last: '2026-12-12', weekday: 150, weekend: 190, setOn: '2026-10-20' },
{ id: 'r2', roomKey: 'A', from: '2026-12-20', last: '2026-12-20', weekday: 999, setOn: '2026-11-05' }] } });
const bp = (d) => basePrice(ctx11c, ctx11c.params, 0, dayNum(d));
const nb11c = nightBreakdown(ctx11c, ctx11c.params, 0, dayNum('2026-12-10'));
check('Set rate replaces the price on its nights only (Thu 150, Fri 190), not before its setOn', bp('2026-12-10') === 150 && bp('2026-12-11') === 190 && bp('2026-12-13') === 100 && bp('2026-12-20') === 100 && nb11c.listPrice === 150 && nb11c.steps[0].source === 'your set rate', `${bp('2026-12-10')} ${bp('2026-12-11')} ${bp('2026-12-13')} ${bp('2026-12-20')} ${nb11c.listPrice}`);
const ctx11f = testContext({ occupancy: 0.5, today: '2026-11-01', more: { setRates: [{ id: 'r1', roomKey: 'A', from: '2026-12-10', last: '2026-12-10', weekday: 150, setOn: '2026-10-20' }] } });
check('Set rate less the Airbnb fee setting (default 18.6%)', Math.abs(basePrice(ctx11f, ctx11f.params, 0, dayNum('2026-12-10')) - 150 * 0.814) < 1e-9, `${basePrice(ctx11f, ctx11f.params, 0, dayNum('2026-12-10'))}`);
// 11d. The void cut isn't taken on a night set as an infill rate (the rate holds your cut); it is on one set for an event
// (the cut you'd make later) and with no set rate.
const gapRun = (rates) => {
const c = testContext({ occupancy: 0.5, today: '2026-11-01', more: { gapDiscountPct: 20, gapMaxNights: 5, setRates: rates } });
const base = dayNum('2026-12-01'); const len = 40;
const occ = [new Uint8Array(len)];
for (let i = 0; i < 10; i++) occ[0][i] = 1; for (let i = 12; i < len; i++) occ[0][i] = 1; // a 2-night gap: 11-12 Dec
const b = playArrivals(c, c.params, [{ room: 0, c: base + 10, los: 2, at: base - 5, lead: 15, u: 0, tie: 0, t0: null }], occ, base, { minNights: { 0: 1 }, len });
return b.length ? b[0].factor : null;
};
const fGap = gapRun([]); const fSet = gapRun([{ id: 'r', roomKey: 'A', from: '2026-12-11', last: '2026-12-12', weekday: 120, reason: 'infill', setOn: '2026-10-01' }]);
const fEv = gapRun([{ id: 'r', roomKey: 'A', from: '2026-12-11', last: '2026-12-12', weekday: 120, reason: 'event', setOn: '2026-10-01' }]);
check('Void cut: applies with no set rate and on an event rate, not on an infill rate', Math.abs(fGap - 0.8) < 1e-9 && Math.abs(fSet - 1) < 1e-9 && Math.abs(fEv - 0.8) < 1e-9, `${fGap} ${fSet} ${fEv}`);
// 11g. Void tiers: deepest that fits; outside the lead window none; no tiers = the single gap setting at any lead.
const tiers11g = { voidGrid: { lengths: [3, 6], leads: [14, 30], pct: [[30, 20], [20, 20]] } };
const vt = [voidCutFor(tiers11g, 5, 20), voidCutFor(tiers11g, 3, 10), voidCutFor(tiers11g, 3, 20), voidCutFor(tiers11g, 5, 40), voidCutFor(tiers11g, 8, 5), voidCutFor({ voidGrid: null, gapDiscountPct: 15, gapMaxNights: 4 }, 4, 300)];
const g11h = { voidGrid: { lengths: [2, 3, 4], leads: [5, 30, 40], pct: [[25, 20, 20], [20, 20, 20], [20, 20, 10]], min1: [[true, true, true], [true, true, false], [true, false, false]] } };
const m11h = [voidCutFor(g11h, 1, 3), voidMin1(g11h, 1, 3), voidMin1(g11h, 2, 40), voidMin1(g11h, 3, 30), voidMin1(g11h, 3, 35), voidMin1(g11h, 4, 5), voidMin1(g11h, 4, 6), voidMin1(g11h, 5, 2)];
check('Void grid: a 1-night void gets nothing; 1-night minimum only in its ticked cells', m11h.join() === '0,false,true,true,false,true,false,false', m11h.join());
// A 2-night void in a room with a 2-night minimum: a 1-night request 3 days ahead is let in where the grid opens it, not otherwise.
const min1Run = (grid) => {
const c = testContext({ occupancy: 0.5, today: '2026-11-01', minNights: 2, more: { voidGrid: grid } });
const base = dayNum('2026-12-01'); const len = 40;
const occ = [new Uint8Array(len)];
for (let i = 0; i < 10; i++) occ[0][i] = 1; for (let i = 12; i < len; i++) occ[0][i] = 1;
return playArrivals(c, c.params, [{ room: 0, c: base + 10, los: 1, at: base + 7, lead: 3, u: 0, tie: 0, t0: null, x1: true }], occ, base, { minNights: { 0: 2 }, len }).length;
};
check('Void grid: a hidden 1-night request fills a 2-night void only where the grid drops the minimum', min1Run(g11h.voidGrid) === 1 && min1Run({ ...g11h.voidGrid, min1: [[false, false, false], [false, false, false], [false, false, false]] }) === 0, `${min1Run(g11h.voidGrid)} ${min1Run({ ...g11h.voidGrid, min1: [] })}`);
check('Void grid: the cell for the void length and lead; none beyond the grid; no grid = the single gap setting', vt.join() === '0.2,0.3,0.2,0,0,0.15', vt.join());
// 11e. Demand lift: a one-off event's own nights x1.5, nothing either side; a yearly one balanced so its window's total holds;
// a set rate's own demand wins over the event's on its nights.
const evOnce = { id: 'e1', name: 'One-off', rule: 'once', date: '2026-12-10', nights: 2, upliftPct: 0, demandPct: 50, dates: [] };
const evYear = { id: 'e2', name: 'Yearly', rule: 'fixed', month: 12, day: 10, nights: 2, upliftPct: 0, demandPct: 50, dates: [] };
const dctx = (ev, rates = []) => testContext({ occupancy: 0.5, today: '2026-11-01', more: { events: [ev], setRates: rates } });
const c1 = dctx(evOnce); const c2 = dctx(evYear); const c3 = dctx(evOnce, [{ id: 'r', roomKey: 'A', from: '2026-12-10', last: '2026-12-10', weekday: 200, demandPct: 10, setOn: '2026-10-01' }]);
const dm = (c, d) => demandAt(c, 0, dayNum(d));
let winSum = 0; const s0 = dayNum('2026-12-10');
for (let n = s0 - EVENT_OFFSET_DAYS; n < s0 + 2 + EVENT_OFFSET_DAYS; n++) winSum += demandAt(c2, 0, n);
check('Event demand: one-off x1.5 on its nights only; yearly balanced over its window; set rate demand wins', dm(c1, '2026-12-10') === 1.5 && dm(c1, '2026-12-11') === 1.5 && dm(c1, '2026-12-12') === 1 && dm(c1, '2026-12-09') === 1 && dm(c2, '2026-12-10') === 1.5 && dm(c2, '2026-12-12') < 1 && Math.abs(winSum - (2 + 2 * EVENT_OFFSET_DAYS)) < 1e-9 && Math.abs(dm(c3, '2026-12-10') - 1.1) < 1e-9 && dm(c3, '2026-12-11') === 1.5, `${dm(c1, '2026-12-10')} ${dm(c2, '2026-12-12').toFixed(3)} ${winSum.toFixed(4)} ${dm(c3, '2026-12-10')}`);
// 12. The cleaning fee guests pay is income on every simulated booking.
const ctx12 = testContext({ occupancy: 0.97, today: '2026-10-01' });
ctx12.stays = ctx5.stays;
ctx12.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, 40]));
ctx12.params.prices[0].clean = 40;
const p12 = projectVoids(ctx12, { from: '2026-11-01', to: '2026-12-01', runs: 40 });
check('Cleaning fee income is added per booking', p12.total.expected > p7.total.expected + 30, `£${p12.total.expected} vs £${p7.total.expected}`);
// 12b. (audit finding 3) A short-stay cleaning fee is what a short booking brings in, not the per-stay fee. Saturating
// demand, a stay median pinned at 1 night so most bookings are 1-2 nights; LA listed £60 per stay / £40 short stay,
// received = listed (clean 60). Income falls by (60 - 40) x the short bookings; v8 credited £60 to every booking.
const feeCtx = (short) => { const c = testContext({ occupancy: 0.97, today: '2026-10-01', more: { stayMedian: 1, guestPrice: { cleaningFees: { LA: short ? { perStay: 60, shortStay: 40, shortStayMaxNights: 2 } : { perStay: 60 } } } } }); c.params.prices[0].clean = 60; c.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, 40])); return c; };
const pFull = projectVoids(feeCtx(false), { from: '2026-11-01', to: '2026-12-01', runs: 40 }); const pShort = projectVoids(feeCtx(true), { from: '2026-11-01', to: '2026-12-01', runs: 40 });
check('Short-stay cleaning fee: a short booking is credited the short-stay fee', pShort.total.expected < pFull.total.expected - 20 && Math.abs(pShort.total.bookings / pFull.total.bookings - 1) < 0.05, `£${pShort.total.expected} with a £40 short-stay fee vs £${pFull.total.expected} without, ${pShort.total.bookings} / ${pFull.total.bookings} bookings`);
// With no listed fee there is no short-stay limit to sort the rows by, so the received per-stay fee is the median of all
// of them: four 1-night rows at £40 and three 3-night rows at £60 give £40. With a listed fee, it is that fee less the
// channel's (18.6%): £48.84 a stay, the short-stay fee scaled the same (£32.56). (v9's median of the stays over the
// short-stay limit, £60 here, is what the history gives only when no listed fee exists to use instead.)
const feeRows = (c) => { c.earnings = [...Array.from({ length: 4 }, (_, k) => ({ listingId: 'LA', guest: `s${k}`, code: `S${k}`, start: dayStr(dayNum('2026-08-01') + k * 7), nights: 1, amount: 140, cleaningFee: 40, bookingDate: '2026-07-20' })), ...Array.from({ length: 3 }, (_, k) => ({ listingId: 'LA', guest: `l${k}`, code: `L${k}`, start: dayStr(dayNum('2026-09-01') + k * 7), nights: 3, amount: 360, cleaningFee: 60, bookingDate: '2026-08-20' }))]; delete c.params; delete c.gridCache; delete c.demandCache; return c; };
const cHist = feeRows(testContext({ occupancy: 0.5 }));
const pHist = calibrate(cHist);
const cFee = feeRows(testContext({ occupancy: 0.5, more: { guestPrice: { cleaningFees: { LA: { perStay: 60, shortStay: 40, shortStayMaxNights: 2 } } } } }));
const pFee = calibrate(cFee);
const feesFee = receivedCleaningFees(cFee.s, cFee.s, 'LA', pFee.prices[0].clean);
check('Cleaning income: history median with no listed fee; the listed fee less 18.6% when there is one', pHist.prices[0].clean === 40 && close(pFee.prices[0].clean, 48.84, 1e-9) && close(feesFee.perStay, 48.84, 1e-9) && close(feesFee.shortStay, 32.56, 1e-9), `history £${pHist.prices[0].clean}; listed £${pFee.prices[0].clean}; per stay £${feesFee.perStay}, short stay £${feesFee.shortStay}`);

// 9. A window that crosses the year end splits into months correctly.
const q3 = projectVoids(testContext({ occupancy: 0.5, today: '2026-12-10' }), { runs: 20 });
check('Default window runs to the end of the third month', q3.to === '2027-03-01' && Object.keys(q3.months).join() === '2026-12,2027-01,2027-02' && defaultProjectionEnd('2026-12-10', 6) === '2027-06-01', `${q3.to} ${Object.keys(q3.months).join()}`);

// 10. Demand is recovered from requests: a year of requests drawn at a known level on London's shape, of which only
// stays of PAST_MIN_NIGHTS or more could be made, gives that level back; and it still does when a four-month booking
// hides every request that would have touched it (the level must not fall because the calendar was full).
const TRUE_LEVEL = 0.5;
const demandCase = (blockFrom, blockTo) => {
const c13 = testContext({ occupancy: 0.6 });
const tN = dayNum(c13.today);
const arr = drawArrivals(c13, c13.params, { from: tN - 500, to: tN + 400, todayN: null, lam: (ri, c) => TRUE_LEVEL * MARKET_SEASON[monthOf(c)], rooms: [0] }, mulberry32(hashStr('demand-test')));
const seen = arr.filter((a) => a.at >= tN - 364 && a.at < tN && a.los >= PAST_MIN_NIGHTS && !(blockFrom != null && a.c < blockTo && a.c + a.los > blockFrom));
c13.requests = seen.map((a, i) => ({ id: `q${i}`, listingId: 'LA', kind: 'request', receivedAt: `${dayStr(a.at)}T12:34:56.000Z`, checkin: dayStr(a.c), checkout: dayStr(a.c + a.los) }));
// The long booking is itself an ask on the day it was made (asksFor), and the weeks counted start at the first ask:
// it is dated at the start of the year of requests, not before it, so no weeks without requests are counted.
if (blockFrom != null) c13.stays = [{ id: 'long', listingId: 'LA', checkin: dayStr(blockFrom), checkout: dayStr(blockTo), status: 'stay', bookedOn: dayStr(tN - 364), income: 1, guest: 'L' }];
return demandFor(c13, c13.params, 0);
};
const dOpen = demandCase(null, null);
check('Demand level recovered from requests on an open calendar', Math.abs(dOpen.L / TRUE_LEVEL - 1) < 0.2, `${dOpen.L.toFixed(3)} from ${dOpen.n} requests (true ${TRUE_LEVEL})`);
const t13 = dayNum('2026-11-01');
const dHeld = demandCase(t13 - 240, t13 - 120);
check('Demand level unchanged by a long booking that hid requests', Math.abs(dHeld.L / TRUE_LEVEL - 1) < 0.2 && dHeld.n < dOpen.n * 0.85, `${dHeld.L.toFixed(3)} from ${dHeld.n} requests (open calendar: ${dOpen.n})`);

// 13. Closed loop: a made-up room with a known demand level, lead-time curve and stay-length curve is run forward for
// 900 days as a real calendar (requests arrive, the ones that fit and meet the minimum stay are seen, most of those
// book and take their nights), with the minimum stay dropping from 5 nights to 1 a year before today. Only what the
// app would hold is kept: the requests of the last 740 days and the stays with their booking dates. Calibrating on
// those must give the world back. The true stay lengths are deliberately not the 1 / nights rule of thumb, so this
// also shows the requests overriding it. Tolerances: level within 25% of the true one, lead-time shift and spread
// within 0.3, stay-length shares within 0.25 in total (half the summed absolute differences). They were set from an
// offline copy of this test (not this code run): see the B2 notes in audit-2026-11b/FIXES.md for its numbers.
const WORLD = { level: 0.8, shift: -0.4, sigma: 1.1, minBefore: PAST_MIN_NIGHTS, minAfter: 1 };
const worldLos = new Array(LOS_MAX + 1).fill(0.1 / (LOS_MAX - 7));
[0, 0.12, 0.24, 0.2, 0.13, 0.09, 0.06, 0.06].forEach((v, i) => { worldLos[i] = v; });
const cw = testContext({ occupancy: 0.6 });
const tW = dayNum(cw.today);
const wp = cw.params;
wp.losCdf = []; worldLos.reduce((acc, v, i) => { wp.losCdf[i] = acc + v; return acc + v; }, 0);
wp.leadSigma = WORLD.sigma;
wp.lead = wp.lead.map((l, i) => ({ ...l, mu: Math.log(l.prior + 0.5) + (i === 12 ? 0 : WORLD.shift) }));
const arrW = drawArrivals(cw, wp, { from: tW - 900, to: tW + 450, todayN: null, lam: (ri, c) => WORLD.level * MARKET_SEASON[monthOf(c)], rooms: [0] }, mulberry32(hashStr('closed-loop')));
const baseW = tW - 900; const lenW = 900 + 450 + LOS_MAX + 2;
const calW = new Uint8Array(lenW);
const reqW = []; const stayW = [];
for (const a of arrW) {
if (a.at >= tW) break;
const i0 = a.c - baseW; const i1 = i0 + a.los;
let free = true;
for (let i = i0; i < i1; i++) if (calW[i]) { free = false; break; }
if (!free) continue;
let gs = i0; while (gs > 0 && !calW[gs - 1]) gs--;
let ge = i1; while (ge < lenW && !calW[ge]) ge++;
const boundedL = gs > 0; const boundedR = ge < lenW;
const exactFill = i0 === gs && i1 === ge && boundedL && boundedR;
const min = a.at < tW - 364 ? WORLD.minBefore : WORLD.minAfter;
if (a.los < min && !exactFill) continue; // could not be requested: never seen
const t = Math.floor(a.at);
// Seen. Declined (the same rule as playArrivals) if it would strand a gap shorter than the minimum, unless it is within a week.
const orphan = (boundedL && i0 - gs > 0 && i0 - gs < min) || (boundedR && ge - i1 > 0 && ge - i1 < min);
let sid = null;
if (!(orphan && a.lead > 7)) {
for (let i = i0; i < i1; i++) calW[i] = 1;
sid = `w${stayW.length}`;
stayW.push({ id: sid, listingId: 'LA', checkin: dayStr(a.c), checkout: dayStr(a.c + a.los), status: 'stay', bookedOn: dayStr(t), income: 100 * a.los, guest: 'W' });
}
if (t >= tW - 740) reqW.push({ id: `r${reqW.length}`, listingId: 'LA', kind: 'request', receivedAt: `${dayStr(t)}T12:00:00.000Z`, checkin: dayStr(a.c), checkout: dayStr(a.c + a.los), ...(sid ? { reservationId: sid } : {}) });
}
const ce = { ...testContext({ occupancy: 0.6 }), params: undefined, gridCache: undefined, demandCache: undefined, stays: stayW, requests: reqW, calRuns: 40 };
const pe = calibrate(ce);
const de = demandFor(ce, pe, 0);
const losE = pe.losCdf.map((v, i) => (i ? v - pe.losCdf[i - 1] : 0));
const losGap = worldLos.reduce((acc, v, i) => acc + (i ? Math.abs(v - losE[i]) : 0), 0) / 2;
check('Closed loop: demand level recovered from a simulated calendar', Math.abs(de.L / WORLD.level - 1) < 0.25, `L ${de.L.toFixed(3)} against a true ${WORLD.level} (ratio ${(de.L / WORLD.level).toFixed(2)}; occupancy-based start ${de.L0.toFixed(3)}) from ${de.n} asks, ${stayW.length} stays`);
check('Closed loop: lead-time curve recovered from requests', Math.abs(pe.leadShift - WORLD.shift) < 0.3 && Math.abs(pe.leadSigma - WORLD.sigma) < 0.3, `shift ${pe.leadShift.toFixed(3)} (true ${WORLD.shift}), spread ${pe.leadSigma.toFixed(3)} (true ${WORLD.sigma})`);
check('Closed loop: stay lengths recovered through a minimum stay that dropped from 5 to 1', losGap < 0.25, `shares differ by ${losGap.toFixed(3)} in total; 1 to 4 nights ${(pe.losCdf[4] * 100).toFixed(0)}% (true ${Math.round(worldLos.slice(1, 5).reduce((x, y) => x + y, 0) * 100)}%); 1 to 7 nights: ${losE.slice(1, 8).map((v) => v.toFixed(2)).join(' ')}`);

// 14. A stay with no request and no earnings row is an ask on the day it was booked, once; with no booking date it
// is not an ask at all; and a stay a request or an earnings row already stands for adds nothing.
const cu = testContext({ occupancy: 0.6 });
cu.requests = [
{ id: 'q1', listingId: 'LA', kind: 'request', receivedAt: '2026-09-01T10:00:00.000Z', checkin: '2026-09-20', checkout: '2026-09-23', reservationId: 'm1' },
{ id: 'q2', listingId: 'LA', kind: 'request', receivedAt: '2026-09-10T10:00:00.000Z', checkin: '2026-10-05', checkout: '2026-10-08' },
{ id: 'q3', listingId: 'LA', kind: 'request', receivedAt: '2026-07-15T10:00:00.000Z', checkin: '2026-08-02', checkout: '2026-08-05', confirmationCode: 'HMC3' },
];
cu.earnings = [{ listingId: 'LA', guest: 'E', code: 'HME1', start: '2026-08-10', nights: 2, amount: 200, cleaningFee: 0, bookingDate: '2026-08-01' }];
const stayU = (id, checkin, checkout, more) => ({ id, listingId: 'LA', checkin, checkout, status: 'stay', income: 300, guest: id, ...more });
cu.stays = [
stayU('m1', '2026-09-21', '2026-09-23', { bookedOn: '2026-09-02' }), // its request, by reservation
stayU('m2', '2026-10-05', '2026-10-08', { bookedOn: '2026-09-11' }), // its request, by listing and check-in
stayU('m3', '2026-08-03', '2026-08-05', { bookedOn: '2026-07-16', code: 'HMC3' }), // its request, by confirmation code
stayU('m4', '2026-08-10', '2026-08-12', { bookedOn: '2026-08-02' }), // the earnings row, by listing and check-in
stayU('m5', '2026-08-20', '2026-08-22', { bookedOn: '2026-08-03', code: 'HME1' }), // the earnings row, by confirmation code
stayU('u1', '2026-07-10', '2026-07-14', { bookedOn: '2026-06-20' }), // nothing stands for it: an ask on 20 Jun
stayU('u1b', '2026-07-10', '2026-07-14', { bookedOn: '2026-06-21' }), // a second record of the same stay
stayU('u2', '2026-07-20', '2026-07-24', {}), // no booking date: not an ask
];
const asksU = asksFor(cu, new Set(['LA']));
const fromStays = asksU.filter((a) => a.unmatched);
const dU = demandFor(cu, cu.params, 0);
check('Unmatched stays: a dated one is one ask on its booking date, an undated one none, matched ones none', asksU.length === 5 && fromStays.length === 1 && fromStays[0].t === dayNum('2026-06-20') && fromStays[0].checkin === dayNum('2026-07-10') && fromStays[0].nights === 4 && dU.n === 5, `${asksU.length} asks (3 requests, 1 earnings row, ${fromStays.length} from stays${fromStays[0] ? `, dated ${dayStr(fromStays[0].t)}` : ''}); demand counts ${dU.n}`);
// 14b. (audit finding 4) Enquiries count towards the level at their weight: the same records plus 10 enquiries over the
// year give 5 + 10 x enquiryWeight (0.3) = 8; with the weight at 0 they add nothing (v8 never counted them).
const enq = Array.from({ length: 10 }, (_, k) => ({ id: `e${k}`, listingId: 'LA', kind: 'enquiry', receivedAt: `${dayStr(dayNum('2026-01-10') + k * 28)}T10:00:00.000Z`, checkin: dayStr(dayNum('2026-01-10') + k * 28 + 12), checkout: dayStr(dayNum('2026-01-10') + k * 28 + 14) }));
const cuE = { ...cu, requests: [...cu.requests, ...enq], gridCache: undefined, demandCache: undefined };
const cuE0 = { ...cuE, s: { ...cu.s, enquiryWeight: 0 }, gridCache: undefined, demandCache: undefined };
const dE = demandFor(cuE, cuE.params, 0); const dE0 = demandFor(cuE0, cuE0.params, 0);
check('Enquiries count towards the demand level at enquiryWeight', close(dE.n, 5 + 10 * cu.s.enquiryWeight, 1e-9) && dE0.n === 5 && close(dE.N.reduce((a, b) => a + b, 0), dE.n, 1e-9), `${dE.n} asks with 10 enquiries at ${cu.s.enquiryWeight} (level ${dE.L.toFixed(3)}); ${dE0.n} at weight 0 (level ${dE0.L.toFixed(3)})`);
// 10b. (audit finding 2) One booking two years ago must not halve the level: a year of requests at a known rate, then
// the same with a single 3-night stay 730 days back. The weeks between are months with no stay and no ask, so they
// offer no exposure and are not counted (only the old stay's own month adds a few weeks). The calibration (curves,
// occupancy 0.6) is the same for both, so the exposure weeks are the only difference. Before the fix: 104 weeks
// against 51, L 0.340 against 0.640 (the audit's case; that case let the occupancy-based start move too, since a
// year of requests with no stay reads as 0% occupancy, which is the larger part of its halving).
const reqYear = (c) => { const TT = dayNum(c.today); const rng = mulberry32(hashStr('old-stay')); const reqs = []; for (let t = TT - 364; t < TT; t++) { if (rng() < 0.5) { const lead = Math.floor(rng() * 30); reqs.push({ id: `o${t}`, listingId: 'LA', kind: 'request', receivedAt: `${dayStr(t)}T12:00:00.000Z`, checkin: dayStr(t + lead), checkout: dayStr(t + lead + 2) }); } } return reqs; };
const cOld = (withOld) => { const c = testContext({ occupancy: 0.6 }); const TT = dayNum(c.today); c.requests = reqYear(c); if (withOld) c.stays = [{ id: 'old', listingId: 'LA', checkin: dayStr(TT - 720), checkout: dayStr(TT - 717), status: 'stay', bookedOn: dayStr(TT - 730), income: 300, guest: 'old' }]; delete c.gridCache; delete c.demandCache; return demandFor(c, c.params, 0); };
const dNew = cOld(false); const dWithOld = cOld(true);
check('An old booking two years back does not halve the demand level', Math.abs(dWithOld.L / dNew.L - 1) < 0.1 && dWithOld.weeks <= dNew.weeks + 6 && dNew.weeks <= 53, `L ${dNew.L.toFixed(3)} on ${dNew.weeks} weeks; with one old stay ${dWithOld.L.toFixed(3)} on ${dWithOld.weeks} weeks (before the fix: 104 weeks against 51)`);
// 15. (audit finding 6) Simulated bookings cancel at params.cancelRate and free their nights. At a low request rate
// (little re-booking) a 30% rate loses about 30% of the nights; at a saturating rate the freed nights are re-booked, so
// nearly none are lost. v8 never cancelled a simulated booking.
const cancelCase = (lam, rate) => { const c = testContext({ occupancy: 0.5 }); c.params.cancelRate = rate; c.params.lambda = new Map(Array.from({ length: 12 }, (_, m) => [`0|${m}`, lam])); const p = projectVoids(c, { from: '2027-01-01', to: '2027-04-01', runs: 300 }); return { n: p.voids.reduce((a, v) => a + v.expectedNights, 0), b: p.total.bookings }; };
const cLow0 = cancelCase(0.05, 0); const cLow3 = cancelCase(0.05, 0.3); const cHi0 = cancelCase(40, 0); const cHi3 = cancelCase(40, 0.3);
check('Simulated bookings cancel at the learnt rate; a saturated calendar re-books the freed nights', cLow3.n / cLow0.n > 0.6 && cLow3.n / cLow0.n < 0.8 && cHi3.n / cHi0.n > 0.95, `low demand: ${cLow0.n.toFixed(1)} nights -> ${cLow3.n.toFixed(1)} at a 30% cancellation rate (x${(cLow3.n / cLow0.n).toFixed(2)}); saturated: ${cHi0.n.toFixed(1)} -> ${cHi3.n.toFixed(1)} (x${(cHi3.n / cHi0.n).toFixed(3)})`);
// ---- v6 ----
const fresh = (more = {}, stays = []) => {
const c = testContext({ occupancy: 0.5 });
c.rooms[0].priceWeekday = null; c.rooms[0].priceWeekend = null;
c.s = { ...c.s, ...more };
c.stays = stays;
delete c.params; delete c.gridCache; delete c.demandCache;
return c;
};
// 17. New-listing discount. Six 2-night Monday stays, no cleaning fee, no other discount. The first three were booked
// on 10 Jul, before the third review (third checkout 19 Aug + 4 days = 23 Aug), and paid 170 = 85 a night; the last
// three were booked on 25 Aug and paid 200 = 100 a night. With a 15% new-listing discount, 85 / 0.85 = 100, so every
// sample is 100 and so is the base price. (The stage prior is set to -15%, which after the discount is x1: no rescale.)
const st17 = (id, checkin, checkout, bookedOn, income) => ({ id, listingId: 'LA', checkin, checkout, bookedOn, income, status: 'stay', guest: id });
const stays17 = [
st17('n1', '2026-08-03', '2026-08-05', '2026-07-10', 170), st17('n2', '2026-08-10', '2026-08-12', '2026-07-10', 170), st17('n3', '2026-08-17', '2026-08-19', '2026-07-10', 170),
st17('r1', '2026-09-07', '2026-09-09', '2026-08-25', 200), st17('r2', '2026-09-14', '2026-09-16', '2026-08-25', 200), st17('r3', '2026-09-21', '2026-09-23', '2026-08-25', 200),
];
const c17 = fresh({ newListingDiscountPct: 15, stagePriors: { newAdrPct: -15, superhostAdrPct: 0 } }, stays17);
const p17 = calibrate(c17);
const stg17 = p17.stages.get('LA');
const tr17 = p17.prices[0].trace;
check('New-listing discount: stays booked before the third review are divided by 0.85', Math.abs(p17.prices[0].base - 100) < 1e-9 && tr17.byStage.new.n === 3 && tr17.byStage.new.paid === 85 && tr17.byStage.new.undone === 100 && tr17.byStage.rated.paid === 100 && p17.prices[0].nNewListing === 3, `base ${p17.prices[0].base.toFixed(2)}; new stage paid ${tr17.byStage.new.paid}, undone ${tr17.byStage.new.undone}; rated paid ${tr17.byStage.rated.paid}`);
check('Rating stage: live 7 days before the first booking, rated 4 days after the third completed stay, rated today', stg17.liveOn === dayNum('2026-07-03') && stg17.ratedOn === dayNum('2026-08-23') && stg17.ratedVia === 'stays' && p17.roomStage[0] === 'rated' && stageAt(stg17, dayNum('2026-08-22')) === 'new' && stageAt(stg17, dayNum('2026-08-23')) === 'rated', `live ${dayStr(stg17.liveOn)}, rated ${dayStr(stg17.ratedOn)} via ${stg17.ratedVia}`);
// The same stays with the discount switched off (and no stage effect): the early ones stay at 85.
const p17b = calibrate(fresh({ newListingDiscountPct: 0, stagePriors: { newAdrPct: 0, superhostAdrPct: 0 } }, stays17));
check('New-listing discount off: the early stays keep the 85 they paid', p17b.prices[0].trace.byStage.new.undone === 85 && p17b.prices[0].nNewListing === 0, `new stage undone ${p17b.prices[0].trace.byStage.new.undone}`);
// A stage multiplier rescales, not discards: with a prior of new = x0.8 of rated (after the discount) and no discount,
// an early stay at 80 counts as 100 on today's (rated) footing. newAdrPct -20 with a 0% discount gives x0.8.
const stays17c = stays17.map((x) => (x.id.startsWith('n') ? { ...x, income: 160 } : x));
const p17c = calibrate(fresh({ newListingDiscountPct: 0, stagePriors: { newAdrPct: -20, superhostAdrPct: 0 } }, stays17c));
check('Stage rescale: an early-stage 80 counts as 100 on a rated footing (prior x0.8)', Math.abs(p17c.stagePrice.new - 0.8) < 1e-9 && p17c.prices[0].trace.byStage.new.onTodaysStage === 100 && Math.abs(p17c.prices[0].base - 100) < 1e-9, `multiplier ${p17c.stagePrice.new.toFixed(3)}, rescaled ${p17c.prices[0].trace.byStage.new.onTodaysStage}, base ${p17c.prices[0].base.toFixed(2)}`);
// v943: price basis. The three early stays paid 85 a night after a 15% special discount you gave (marked on the stay),
// so they are undone to 100; a fourth stay at 25 a night is marked not a market price and left out. Base 100.
const noStage = { newListingDiscountPct: 0, stagePriors: { newAdrPct: 0, superhostAdrPct: 0 } };
const stays17d = [...stays17.map((x) => (x.id.startsWith('n') ? { ...x, basis: { kind: 'discount', pct: 15 } } : x)), { ...st17('x1', '2026-09-28', '2026-09-30', '2026-08-25', 50), basis: { kind: 'exclude' } }];
const p17d = calibrate(fresh(noStage, stays17d));
check('Price basis: a special discount is undone, a stay that is not a market price is left out', Math.abs(p17d.prices[0].base - 100) < 1e-9 && p17d.prices[0].priceBasis.excluded === 1 && p17d.prices[0].priceBasis.discounted === 3 && p17d.prices[0].n === 6, `base ${p17d.prices[0].base.toFixed(2)}; ${p17d.prices[0].priceBasis.excluded} left out, ${p17d.prices[0].priceBasis.discounted} undone, ${p17d.prices[0].n} used`);
// v943: discountsFrom. A 10% short-notice step within 60 days covers every stay. The early three (booked 10 Jul) paid
// 100, before the discounts began on 1 Aug, so nothing is undone; the late three (booked 25 Aug) paid 90, undone to 100.
const disc17e = { discounts: { airbnb: { shortNotice: [{ days: 60, pct: 10 }], length: [] }, direct: { shortNotice: [], length: [] } } };
const stays17e = stays17.map((x) => ({ ...x, income: x.id.startsWith('n') ? 200 : 180 }));
const p17e = calibrate(fresh({ ...noStage, ...disc17e, discountsFrom: '2026-08-01' }, stays17e));
const p17f = calibrate(fresh({ ...noStage, ...disc17e, discountsFrom: '' }, stays17e));
check('Discounts began: short notice is undone only on stays booked from that day', Math.abs(p17e.prices[0].base - 100) < 1e-9 && p17f.prices[0].trace.byStage.new.undone > 110, `base ${p17e.prices[0].base.toFixed(2)} with the date; early stays ${p17f.prices[0].trace.byStage.new.undone} without it`);
// v944: Guest favourite stacks on the stage. From 20 Aug the listing is a Guest favourite (+2.5%): the late three, booked
// 25 Aug, paid 102.5; the early three, booked 10 Jul, paid 100, and are lifted to today's footing (favourite): base 102.5.
const stays17g = stays17.map((x) => ({ ...x, income: x.id.startsWith('n') ? 200 : 205 }));
const p17g = calibrate(fresh({ ...noStage, guestFavouriteListings: { LA: '2026-08-20' } }, stays17g));
// 'reviews': from the 6th review on record, its stay's checkout + REVIEW_LAG_DAYS (r3 checks out 23 Sep: 27 Sep).
const p17h = calibrate(fresh({ ...noStage, guestFavouriteListings: { LA: 'reviews' } }, stays17.map((x) => ({ ...x, reviewed: true }))));
check('Guest favourite: +2.5% on top of the stage, from a date or from the 6th review', Math.abs(p17g.prices[0].base - 102.5) < 1e-9 && p17g.roomFav[0] === true && p17h.stages.get('LA').favouriteOn === dayNum('2026-09-27'), `base ${p17g.prices[0].base.toFixed(2)}; from the 6th review: ${p17h.stages.get('LA').favouriteOn == null ? 'none' : dayStr(p17h.stages.get('LA').favouriteOn)}`);
// 18. Per-listing discounts. LA: last-minute 10% within 5 days, 5% within 10; 5% for 5+ nights, weekly 10%, monthly
// 18%; top-rated guests 15%. LB: 10% within 2 days; weekly 10%, monthly 20%; no top-rated discount. LC has no entry
// and falls back to the shared Airbnb steps (5% within 10 days).
const s18 = { topRatedGuestSharePct: 30, discounts: { airbnb: { shortNotice: [{ days: 10, pct: 5 }], length: [] }, direct: { shortNotice: [], length: [] }, listings: {
LA: { shortNotice: [{ days: 5, pct: 10 }, { days: 10, pct: 5 }], length: [{ nights: 5, pct: 5 }, { nights: 7, pct: 10 }, { nights: 28, pct: 18 }], topRatedPct: 15 },
LB: { shortNotice: [{ days: 2, pct: 10 }], length: [{ nights: 7, pct: 10 }, { nights: 28, pct: 20 }], topRatedPct: 0 },
} } };
const dA = discountsOf(s18, 'airbnb', 'LA'); const dB = discountsOf(s18, 'airbnb', 'LB'); const dC = discountsOf(s18, 'airbnb', 'LC');
const tiers = [stepPct(dA.length, 'nights', 4), stepPct(dA.length, 'nights', 5), stepPct(dA.length, 'nights', 7), stepPct(dA.length, 'nights', 30), stepPct(dA.shortNotice, 'days', 3), stepPct(dA.shortNotice, 'days', 8), stepPct(dA.shortNotice, 'days', 11), stepPct(dB.shortNotice, 'days', 3), stepPct(dB.length, 'nights', 30), stepPct(dC.shortNotice, 'days', 8), stepPct(dC.length, 'nights', 30)];
check('Per-listing discounts: each listing takes its own tier, one without settings takes the shared steps', tiers.join() === '0,0.05,0.1,0.18,0.1,0.05,0,0,0.2,0.05,0' && dA.topRatedPct === 15 && dB.topRatedPct === 0 && dC.topRatedPct === 0 && dA.perListing && !dC.perListing, tiers.join());
// Top-rated guests: 15% x 30% of bookings = 4.5% on every booking. A 7-night LA stay booked 3 days ahead at a raw 100
// pays 100 x 0.9 (last minute) x 0.9 (weekly) x 0.955 = 77.355 a night, 541.485 in all; undoing gives 100 back.
const tr18 = topRatedOf(s18, dA);
const raw18 = rawNightlyRate({ amount: 541.485, cleaning: 0, nights: 7, leadDays: 3, topRated: tr18 }, dA);
check('Top-rated-guest discount at its expected value, undone with the listing\'s own tiers', Math.abs(tr18 - 0.045) < 1e-12 && Math.abs(raw18.raw - 100) < 1e-9, `${(tr18 * 100).toFixed(2)}% expected; raw ${raw18.raw.toFixed(4)}`);
// And in a simulated booking: room A let through LA, a certain 7-night request 3 days ahead earns factor 0.9 x 0.9 x 0.955.
const c18 = testContext({ occupancy: 0.5 });
c18.s = { ...c18.s, ...s18, elasticity: 0, elasticityPrior: { ensuite: 0, shared: 0 } }; // v7: no price response is a zero prior
const booked18 = playArrivals(c18, c18.params, [{ room: 0, c: 10, los: 7, at: 7, lead: 3, u: 0.5, tie: 0 }], [new Uint8Array(40)], 0, { minNights: [1], len: 40 });
check('Simulated bookings take the listing\'s own discounts', booked18.length === 1 && Math.abs(booked18[0].factor - 0.9 * 0.9 * 0.955) < 1e-12, `factor ${booked18[0] ? booked18[0].factor.toFixed(5) : 'none'}`);
// 19. Long lets. One three-month let with no booking date and nothing else: no ask, no stay length, no price sample,
// no occupancy to read demand from; but its nights are held from 30 days before it starts.
const long19 = { id: 'L1', listingId: 'LA', checkin: '2026-03-01', checkout: '2026-06-01', bookedOn: '', income: 7360, status: 'stay', guest: 'long', longLet: true, noDemand: true, channel: 'wordofmouth' };
const c19 = fresh({}, [long19]);
const p19 = calibrate(c19);
const av19 = availabilityOf(c19, p19, 0);
const apr = dayNum('2026-04-10');
check('Long let: no request, no price, no occupancy read from it', asksFor(c19, new Set(['LA'])).length === 0 && p19.prices[0].n === 0 && p19.prices[0].trace.leftOutNotShortLet.n === 1 && p19.prices[0].trace.leftOutNotShortLet.medianPerNight === 80 && p19.occ[0].overall == null && p19.losN === 0, `${asksFor(c19, new Set(['LA'])).length} asks, ${p19.prices[0].n} price samples, ${p19.prices[0].trace.leftOutNotShortLet.n} left out at ${p19.prices[0].trace.leftOutNotShortLet.medianPerNight} a night`);
check('Long let with no booking date: nights held from 30 days before it starts, not from when it was typed in', av19.open(apr, dayNum('2026-01-29')) === 1 && av19.open(apr, dayNum('2026-01-30')) === 0 && av19.open(apr, dayNum('2026-05-01')) === 0, `${av19.open(apr, dayNum('2026-01-29'))}${av19.open(apr, dayNum('2026-01-30'))}${av19.open(apr, dayNum('2026-05-01'))}`);
// With a booking date it is held from that day, and is still not an ask. The same stay as a short let is one ask.
const c19b = fresh({}, [{ ...long19, bookedOn: '2026-01-05' }]);
const av19b = availabilityOf(c19b, calibrate(c19b), 0);
const c19c = fresh({}, [{ ...long19, bookedOn: '2026-01-05', longLet: false, noDemand: false }]);
const p19c = calibrate(c19c);
check('Long let with a booking date: held from that day, still no ask; as a short let it would be one ask and a price', av19b.open(apr, dayNum('2026-01-04')) === 1 && av19b.open(apr, dayNum('2026-01-05')) === 0 && asksFor(c19b, new Set(['LA'])).length === 0 && asksFor(c19c, new Set(['LA'])).length === 1 && p19c.prices[0].n === 1 && p19c.occ[0].overall != null, `${asksFor(c19b, new Set(['LA'])).length} / ${asksFor(c19c, new Set(['LA'])).length} asks`);
// 20. Reviews are on record for recent stays only. Same six stays as 17, with only the last three reviewed: the third
// REVIEWED stay ends 23 Sep (+4 = 27 Sep), the third COMPLETED stay ends 19 Aug (+4 = 23 Aug). The earlier one counts,
// so the three stays booked on 25 Aug are rated-stage bookings and are not divided by 0.85.
const stays20 = stays17.map((x) => (x.id.startsWith('r') ? { ...x, reviewed: true } : x));
const p20 = calibrate(fresh({ newListingDiscountPct: 15, stagePriors: { newAdrPct: -15, superhostAdrPct: 0 } }, stays20));
const stg20 = p20.stages.get('LA');
check('Rating stage with incomplete reviews: the earlier of the third reviewed stay and the third completed stay', stg20.reviews === 3 && stg20.ratedOn === dayNum('2026-08-23') && stg20.ratedVia === 'stays' && p20.prices[0].nNewListing === 3 && Math.abs(p20.prices[0].base - 100) < 1e-9, `rated ${dayStr(stg20.ratedOn)} via ${stg20.ratedVia}, ${stg20.reviews} reviews; ${p20.prices[0].nNewListing} stays undone; base ${p20.prices[0].base.toFixed(2)}`);
// With all six reviewed the two readings agree and the reviews are quoted.
const stg20b = calibrate(fresh({}, stays17.map((x) => ({ ...x, reviewed: true })))).stages.get('LA');
check('Rating stage with every stay reviewed: third review, same date', stg20b.ratedOn === dayNum('2026-08-23') && stg20b.ratedVia === 'reviews', `rated ${dayStr(stg20b.ratedOn)} via ${stg20b.ratedVia}`);
// 21. A "new" stage never counts as dearer than rated. Four early stays at 120 a night and four later ones at 100, no
// discount, prior x1: the listing's own before/after says x1.2, the fit (4 real against 8 at the prior) x1.063, held at 1.
const stays21 = [
st17('a1', '2026-08-03', '2026-08-05', '2026-07-10', 240), st17('a2', '2026-08-10', '2026-08-12', '2026-07-10', 240), st17('a3', '2026-08-17', '2026-08-19', '2026-07-10', 240), st17('a4', '2026-08-24', '2026-08-26', '2026-07-10', 240),
st17('b1', '2026-09-07', '2026-09-09', '2026-08-25', 200), st17('b2', '2026-09-14', '2026-09-16', '2026-08-25', 200), st17('b3', '2026-09-21', '2026-09-23', '2026-08-25', 200), st17('b4', '2026-09-28', '2026-09-30', '2026-08-25', 200),
];
const p21 = calibrate(fresh({ newListingDiscountPct: 0, stagePriors: { newAdrPct: 0, superhostAdrPct: 0 } }, stays21));
check('Stage fit: a new stage that looks dearer than rated is held at x1', p21.stageFit.new.n === 4 && Math.abs(p21.stageFit.new.observed - 1.2) < 1e-9 && p21.stagePrice.new === 1 && p21.stageFit.new.capped === true, `observed ${p21.stageFit.new.observed.toFixed(3)} on ${p21.stageFit.new.n}, used ${p21.stagePrice.new.toFixed(3)}`);
// ---- The guest response at the stored settings ----
// 22. (audit finding 1) Discounts in Settings do not change how many requests are kept at the stored settings: the same
// forced request rate projects the same bookings and nights with the Double's steps (5%/10d, 10%/5d; 5% 5+, 10% 7+,
// 18% 28+) as with none (within run noise; the income is lower because the discounts are paid). v8 solved the reference
// so the kept share equalled v6's (1 - discount) ^ -1.5 and projected +6.6% bookings and +6.9% nights with these steps.
const disc28 = { airbnb: { shortNotice: [{ days: 5, pct: 10 }, { days: 10, pct: 5 }], length: [{ nights: 5, pct: 5 }, { nights: 7, pct: 10 }, { nights: 28, pct: 18 }] }, direct: { shortNotice: [], length: [] } };
const proj22 = (more) => { const c = testContext({ occupancy: 0.5, more }); c.params.lambda = new Map(Array.from({ length: 12 }, (_, i) => [`0|${i}`, 0.05])); const p = projectVoids(c, { from: '2027-01-01', to: '2027-04-01', runs: 3000 }); return { b: p.total.bookings, n: p.voids.reduce((a, v) => a + v.expectedNights, 0), inc: p.total.expected }; };
const q0 = proj22({}); const qD = proj22({ discounts: disc28 });
// 3000 runs and 4%: the two projections are seeded differently (the discounts are in the seed), so about 3.2 bookings
// a run differ by run noise (SE of the difference about 1.3%); v8's +6.6% bookings and +6.9% nights were outside it.
// The exact statement is the next check (mult = 1 for every length and lead at the stored settings).
check('Discounts in Settings leave the level and the mix at the same request rate', close(qD.b, q0.b, 0.04) && close(qD.n, q0.n, 0.04) && qD.inc < q0.inc, `no discounts ${q0.b} bookings ${q0.n.toFixed(1)} nights £${q0.inc}; the Double's steps ${qD.b} bookings ${qD.n.toFixed(1)} nights £${qD.inc}`);
const c22 = testContext({ occupancy: 0.5, more: { discounts: disc28 } });
const gr22 = guestResponse(c22, c22.params, 0, dayNum('2026-11-20'));
check('At the baseline every length and lead class is kept with the same probability', [1, 2, 7, 28].every((n) => [1, 6, 9, 30].every((L) => Math.abs(gr22.mult(n, L) - 1) < 1e-12)) && gr22.B >= 1 && gr22.B < 1 + 1e-12 && close(gr22.refAt(2, 3), gr22.allInAt(2, 3), 1e-12), `B ${gr22.B.toFixed(4)}; 2 nights 3 days ahead: ref £${gr22.refAt(2, 3).toFixed(2)} = all-in £${gr22.allInAt(2, 3).toFixed(2)}`);
// 23. Level unchanged at today's settings: with the default priors (which vary by lead time and month) and a cleaning
// fee, the expected multiplier over the room's stay-length and lead-time curves is 1 (gr.E6), on a weekday in May and
// a Saturday in January.
const disc23 = { airbnb: { shortNotice: [{ days: 3, pct: 15 }], length: [{ nights: 7, pct: 10 }, { nights: 28, pct: 20 }] }, direct: { shortNotice: [], length: [] } };
const c23 = testContext({ occupancy: 0.5, more: { discounts: disc23 } });
c23.params.prices[0].clean = 60;
const level = (gr) => { let m = 0; const cdf = c23.params.losCdf; for (let n = 1; n <= LOS_MAX; n++) { const p = (cdf[n] || 0) - (cdf[n - 1] || 0); gr.q.forEach((qi, i) => { const lead = i < gr.cuts.length ? gr.cuts[i] : gr.cuts[gr.cuts.length - 1] + 1; m += p * qi * gr.mult(n, lead); }); } return m; };
const lv = [dayNum('2027-05-12'), dayNum('2027-01-16')].map((c) => { const gr = guestResponse(c23, c23.params, 0, c); return { got: level(gr), want: gr.E6 }; });
check('v7 level: expected multiplier at today\'s prices equals v6\'s', lv.every((x) => close(x.got, x.want, 1e-6)), lv.map((x) => `${x.got.toFixed(5)} vs v6 ${x.want.toFixed(5)}`).join('; '));
// 24. A cleaning-fee rise (listed £60 to £90 for LA, received = listed here) costs short stays more demand than long
// ones: +£15 a night on 2 nights, +£2.14 on 14. The baseline stays the stored £60 (priceRefSettings).
const s24 = { ...c23.s, guestPrice: { cleaningFees: { LA: { perStay: 60 } } } };
const b24 = { ...c23, s: s24, priceRefSettings: s24 };
const w24 = { ...c23, s: { ...s24, guestPrice: { cleaningFees: { LA: { perStay: 90 } } } }, priceRefSettings: s24 };
const d24 = dayNum('2027-05-12');
const g0 = guestResponse(b24, c23.params, 0, d24); const g1 = guestResponse(w24, c23.params, 0, d24);
const short24 = g1.mult(2, 30) / g0.mult(2, 30); const long24 = g1.mult(14, 30) / g0.mult(14, 30);
check('v7 cleaning fee: a rise cuts 2-night demand more than 14-night demand', short24 < long24 && long24 < 1 && close(g1.ref, g0.ref, 1e-12), `2 nights x${short24.toFixed(4)}, 14 nights x${long24.toFixed(4)}`);
// 25. The same 15% cut moves a shared-bathroom room more than an en-suite one (prior -1.8 against -1.0).
const resp25 = (type) => { const s = { ...s24, guestPrice: { cleaningFees: { LA: { perStay: 60 } }, roomTypes: { LA: type } } }; const g = guestResponse({ ...c23, s, priceRefSettings: s }, c23.params, 0, d24); return g.mult(3, 30, 0.15) / g.mult(3, 30, 0); };
const sh25 = resp25('shared'); const en25 = resp25('ensuite');
check('v7 room type: a shared-bathroom room responds more to a price cut than an en-suite one', sh25 > en25 && en25 > 1, `15% off, 3 nights: shared x${sh25.toFixed(4)}, en-suite x${en25.toFixed(4)}`);
// 26. Short notice: inside the short-notice window (7 days) the same cut moves demand more (x1.2 on the elasticity).
const g26 = guestResponse(b24, c23.params, 0, d24);
const near = g26.mult(3, 5, 0.15) / g26.mult(3, 5, 0); const far = g26.mult(3, 30, 0.15) / g26.mult(3, 30, 0);
check('v7 lead time: a cut moves demand more at short notice', near > far && far > 1, `15% off: 5 days ahead x${near.toFixed(4)}, 30 days x${far.toFixed(4)}`);
// 27. Seeds: the settings v7 adds are left out, so they do not reshuffle the draws.
const seed27 = seedSettings(c23.s);
check('v7 seeds ignore the new settings', JSON.stringify(seedSettings(s24)) === JSON.stringify(seed27) && !('guestPrice' in seed27) && !('elasticityPrior' in seed27) && JSON.stringify(seedSettings({ ...c23.s, guestPrice: { cleaningFees: { LA: { perStay: 1 } } }, elasticityPrior: { ensuite: -3 } })) === JSON.stringify(seed27), 'seedSettings');
// 28. No level shift over a window that starts today (what the backtest projects): a shared-bathroom room (-1.8),
// November (x1.2), a 60 cleaning fee on a 100 night, short-notice and length discounts. For each check-in date of the
// next 90 days, the kept requests and nights, over the stay lengths and the leads still reachable from today, equal the
// arriving ones (f6 = 1: no tilt by length or lead at the stored settings; v8 tilted both by (1 - discount) ^ -1.5).
const c28 = testContext({ occupancy: 0.5, more: { discounts: disc28, guestPrice: { cleaningFees: { LA: { perStay: 60 } }, roomTypes: { LA: 'shared' } } } });
c28.params.prices[0].clean = 60;
const T28 = dayNum(c28.today);
let a6 = 0; let a7 = 0; let m6 = 0; let m7 = 0; let worst = 0;
for (let c = T28; c < T28 + 90; c++) {
const gr = guestResponse(c28, c28.params, 0, c, T28);
let b6 = 0; let b7 = 0;
for (let n = 1; n <= LOS_MAX; n++) {
const p = (c28.params.losCdf[n] || 0) - (c28.params.losCdf[n - 1] || 0);
gr.q.forEach((qi, i) => {
const lead = i < gr.cuts.length ? gr.cuts[i] : gr.cuts[gr.cuts.length - 1] + 1;
const f6 = 1; // kept requests per request arriving
const f7 = gr.mult(n, lead);
b6 += p * qi * f6; b7 += p * qi * f7; m6 += p * qi * f6 * n; m7 += p * qi * f7 * n;
});
}
a6 += b6; a7 += b7; worst = Math.max(worst, Math.abs(b7 / b6 - 1));
}
check('Level over the next 90 days: kept requests equal arriving requests, date by date', close(a7, a6, 1e-6) && close(m7, m6, 1e-6) && worst < 1e-6, `bookings x${(a7 / a6).toFixed(6)}, nights x${(m7 / m6).toFixed(6)}, worst date ${(worst * 100).toExponential(1)}%`);

// 29. The per-night breakdown takes basePrice and the booking discounts apart without changing them: its list price is
// basePrice on every night of a month with a season index, a weekend uplift, a superhost stage and an event, its steps
// add up to its price, and that price is the list price x the discounts playArrivals would apply to a booking made today.
const c29 = testContext({ occupancy: 0.5, more: { discounts: { airbnb: { shortNotice: [{ days: 7, pct: 10 }], length: [{ nights: 7, pct: 10 }] }, direct: { shortNotice: [], length: [] } } } });
c29.rooms[0].priceWeekday = null; c29.rooms[0].priceWeekend = null;
const p29 = c29.params;
Object.assign(p29.prices[0], { weekday: null, weekend: null, base: 90, uplift: 1.2, byMonth: p29.prices[0].byMonth.map((_, mi) => (mi === 10 ? 99 : null)) });
p29.roomStage = ['superhost']; p29.stagePrice = { ...p29.stagePrice, superhost: 1.125 };
c29.proposals = [{ listingId: 'LA', startDate: '2026-11-06', endDate: '2026-11-07', upliftPct: 20, reason: 'Test concert' }];
let worst29 = 0; let sum29 = 0; let fac29 = 0; let ev29 = 0;
for (let n = dayNum('2026-11-02'); n < dayNum('2026-11-12'); n++) {
const b = nightBreakdown(c29, p29, 0, n);
worst29 = Math.max(worst29, Math.abs(b.listPrice - basePrice(c29, p29, 0, n)));
sum29 = Math.max(sum29, Math.abs(b.steps.reduce((a, x) => a + x.amount, 0) - b.price));
const lead = n - dayNum(c29.today);
fac29 = Math.max(fac29, Math.abs(b.price - b.listPrice * (1 - stepPct(c29.s.discounts.airbnb.shortNotice, 'days', lead)) * (1 - (b.steps.find((x) => x.key === 'length') || { pct: 0 }).pct / 100)));
if (b.steps.some((x) => x.key === 'event')) ev29++;
}
const base29 = nightBreakdown(c29, p29, 0, dayNum('2026-11-02')).steps[0].amount;
check('Price breakdown: list price = basePrice, steps add up, discounts as booked today, the event on its 2 nights', worst29 < 1e-9 && sum29 < 1e-9 && fac29 < 1e-9 && ev29 === 2 && Math.abs(base29 - 80) < 1e-9, `worst list ${worst29.toExponential(1)}, steps ${sum29.toExponential(1)}, discounts ${fac29.toExponential(1)}, event nights ${ev29}, rated-footing base ${base29.toFixed(2)}`);
// 30. v8, the stay priced night by night: £100 weekdays, £130 Fri/Sat nights, a £60 cleaning fee, May. A 3-night stay
// from Thursday 13 May 2027 (Thu, Fri, Sat: mean £120) costs 120 + 20 = £140 a night all-in, one from Monday 10 May
// (Mon-Wed: £100) 100 + 20 = £120, though both check in on a £100 night (v7 priced both at £120). Its nightly price is
// the mean of nightBreakdown's list prices over its nights, and the demand level at today's prices still equals v6's
// on both dates (the per-length reference is solved on the same per-night basis).
const c30 = testContext({ occupancy: 0.5, more: { discounts: disc23 } });
Object.assign(c30.params.prices[0], { clean: 60, weekday: 100, weekend: 130 });
const thu30 = dayNum('2027-05-13'); const mon30 = dayNum('2027-05-10');
const gT = guestResponse(c30, c30.params, 0, thu30); const gM = guestResponse(c30, c30.params, 0, mon30);
const listMean30 = [0, 1, 2].reduce((a, j) => a + nightBreakdown(c30, c30.params, 0, thu30 + j).listPrice, 0) / 3;
const lv30 = [gT, gM].map((gr) => { let m = 0; const cdf = c30.params.losCdf; for (let n = 1; n <= LOS_MAX; n++) { const p = (cdf[n] || 0) - (cdf[n - 1] || 0); gr.q.forEach((qi, i) => { const lead = i < gr.cuts.length ? gr.cuts[i] : gr.cuts[gr.cuts.length - 1] + 1; m += p * qi * gr.mult(n, lead); }); } return { got: m, want: gr.E6 }; });
check('v8 night-by-night price: a stay over the weekend is dearer all-in than a midweek one, level still v6\'s', close(gT.allInAt(3, 30), 140, 1e-9) && close(gM.allInAt(3, 30), 120, 1e-9) && gT.base === gM.base && close(gT.nightlyOf[3], listMean30, 1e-9) && lv30.every((x) => close(x.got, x.want, 1e-6)), `Thu 3 nights £${gT.allInAt(3, 30).toFixed(2)} vs Mon £${gM.allInAt(3, 30).toFixed(2)} (check-in nights £${gT.base}/£${gM.base}); level ${lv30.map((x) => `${x.got.toFixed(5)} vs v6 ${x.want.toFixed(5)}`).join('; ')}`);
// ---- v9 (candidate) ----
// Hotel samples for the tests: two mid-scale hotels (the en-suite basket, which "Room A" is compared with), every
// Wednesday and Saturday night from `from` to `to`, priced by priceOf(hotelIndex, checkinDay), sampled on `sampledAt`.
const hotelSamples = ({ from, to, sampledAt, priceOf, hotels = ['bermondsey-square', 'london-bridge-hotel'], basket = 'ensuite' }) => {
const out = [];
for (let d = dayNum(from); d <= dayNum(to); d++) {
const w = dowOf(d);
if (w !== 3 && w !== 6) continue;
hotels.forEach((h, hi) => out.push({ hotel: h, basket, checkin: dayStr(d), sampledAt, price: priceOf(hi, d), ok: true }));
}
return out;
};
const wave = (hi, d) => (hi ? 1.1 : 1) * (160 * (1 + 0.25 * Math.sin((2 * Math.PI * (d % 365)) / 365)) + (dowOf(d) === 6 ? 30 : 0));
const levelOf = (gr, cdf, perNight = false) => { let m = 0; for (let n = 1; n <= LOS_MAX; n++) { const p = (cdf[n] || 0) - (cdf[n - 1] || 0); gr.q.forEach((qi, i) => { const lead = i < gr.cuts.length ? gr.cuts[i] : (gr.cuts.length ? gr.cuts[gr.cuts.length - 1] : 0) + 1; m += p * qi * gr.mult(n, lead) * (perNight ? n : 1); }); } return m; };
const sameProj = (a, b) => a.total.expected === b.total.expected && JSON.stringify(a.voids.map((v) => [v.from, v.to, v.expected, v.expectedNights])) === JSON.stringify(b.voids.map((v) => [v.from, v.to, v.expected, v.expectedNights]));
const v9base = (cal, extra = {}) => { const c = testContext({ occupancy: 0.5, more: { discounts: disc28, guestPrice: { cleaningFees: { LA: { perStay: 60 } }, roomTypes: { LA: 'shared' } }, gapDiscountPct: 10, gapMaxNights: 3 }, cal }); c.params.prices[0].clean = 60; c.stays = [{ id: 's1', listingId: 'LA', checkin: '2026-11-10', checkout: '2026-11-14', status: 'stay', income: 400, guest: 'X' }]; Object.assign(c, extra); return c; };
// 31. (a) No usable basket: samples that only exist after the context's date (a backtest before sampling began), or for
// the other basket only, leave the projection and the evaluation exactly as with no samples at all (same seeds). Until
// the audit fixes v9 with no basket was v8 exactly; now it differs from v8 by those fixes (finding 1 lowers the level
// by v8's E6, about 1.05-1.12 with discounts), so the comparison is against v9's own no-sample run.
{
const pOpt = { from: '2026-11-01', to: '2027-01-01', runs: 200 };
const p0 = projectVoids(v9base(calibrate), pOpt);
const variants = [
['samples taken after today', { hotelPrices: hotelSamples({ from: '2026-11-04', to: '2027-10-30', sampledAt: '2026-12-01T08:00:00Z', priceOf: wave }) }],
['budget-basket samples only', { hotelPrices: hotelSamples({ from: '2026-11-04', to: '2027-10-30', sampledAt: '2026-10-30T08:00:00Z', priceOf: wave, hotels: ['travelodge-bermondsey', 'premierinn-tower-bridge'], basket: 'double' }) }],
];
const res = variants.map(([label, extra]) => ({ label, same: sameProj(projectVoids(v9base(calibrate, extra), pOpt), p0) }));
const e0 = evaluate(req, v9base(calibrate), { runs: 200 }); const e9 = evaluate(req, v9base(calibrate, variants[0][1]), { runs: 200 });
const evSame = e0.diff === e9.diff && e0.accept.mean === e9.accept.mean && e0.reject.mean === e9.reject.mean;
const p8 = v8model.projectVoids(v9base(v8model.calibrate), pOpt);
check('v9 (a): with no usable basket, projection and evaluation equal the no-sample run exactly', res.every((r) => r.same) && evSame && p0.total.expected > 0, `${res.map((r) => `${r.label} ${r.same ? 'identical' : 'DIFFERENT'}`).join('; ')}; evaluation ${evSame ? 'identical' : `DIFFERENT ${e9.diff} vs ${e0.diff}`}; v9 £${p0.total.expected} ${p0.total.bookings} bookings against v8 £${p8.total.expected} ${p8.total.bookings} (the audit fixes)`);
}
// 32. basketAt equals hotelbasket.js basketReference on the same samples (data.hotelPrices swapped in for the call,
// synchronously, and put back), for both baskets, on sampled, interpolated and extrapolated dates.
{
const today = todayStr();
const synth = [
...hotelSamples({ from: dayStr(dayNum(today) + 3), to: dayStr(dayNum(today) + 120), sampledAt: `${today}T06:00:00Z`, priceOf: wave }),
...hotelSamples({ from: dayStr(dayNum(today) + 3), to: dayStr(dayNum(today) + 120), sampledAt: `${today}T06:00:00Z`, priceOf: (hi, d) => 90 + 10 * hi + (d % 7), hotels: ['travelodge-bermondsey', 'premierinn-tower-bridge', 'premierinn-southwark-borough'], basket: 'double' }),
{ hotel: 'premierinn-southwark-borough', basket: 'double', checkin: dayStr(dayNum(today) + 10), sampledAt: `${today}T07:00:00Z`, price: null, ok: false },
];
const saved = data.hotelPrices;
let worst = 0; let compared = 0; let bothNull = 0;
try {
data.hotelPrices = synth;
for (const room of [{ key: 'A', label: 'Room A' }, { key: 'D', label: 'The Double' }]) {
for (let k = 0; k < 160; k += 3) {
const date = dayStr(dayNum(today) + k);
const want = basketReference(room, date); const got = basketAt(synth, basketOfRoom(room), date, { asOf: today });
if (want == null || got == null) { if (want == null && got == null) bothNull++; else worst = Infinity; continue; }
worst = Math.max(worst, Math.abs(got - want.price)); compared++;
}
}
} finally { data.hotelPrices = saved; }
check('v9 basket: basketAt matches basketReference', worst < 1e-9 && compared > 50, `${compared} dates compared, worst difference ${worst}, ${bothNull} both null`);
}
// 33. (b) Basket present, today's prices: no level shift. Default priors (by room type, month and lead), a 60 cleaning
// fee, discounts, a basket that is NOT in proportion to the room's price (a seasonal wave). For each month covered,
// the expected bookings over its check-in dates (weekday mix, stay-length and lead curves) equal v8's; a basket in
// proportion to the price (1.5 x the room's £100 weekday / £130 Fri-Sat) leaves every multiplier exactly v8's.
{
const hp = hotelSamples({ from: '2026-11-04', to: '2027-11-06', sampledAt: '2026-10-31T08:00:00Z', priceOf: wave });
const cB = testContext({ occupancy: 0.5, more: { discounts: disc23, guestPrice: { cleaningFees: { LA: { perStay: 60 } } } } });
Object.assign(cB.params.prices[0], { clean: 60, weekday: 100, weekend: 130 });
cB.hotelPrices = hp;
const T = dayNum(cB.today); const cdf = cB.params.losCdf;
const by = Array.from({ length: 12 }, () => ({ v9: 0, v8: 0, n9: 0, n8: 0, n: 0 }));
let active = 0; let moved = 0;
for (let c = T; c < T + MARKET_HORIZON_DAYS; c++) {
const g9 = guestResponse(cB, cB.params, 0, c); const g8 = responseWith(cB, cB.params, 0, c, null, null);
if (!g9.market) continue;
active++;
const w = cB.params.dowW[dowOf(c)];
const l9 = levelOf(g9, cdf); const l8 = levelOf(g8, cdf);
by[monthOf(c)].v9 += w * l9; by[monthOf(c)].v8 += w * l8; by[monthOf(c)].n9 += w * levelOf(g9, cdf, true); by[monthOf(c)].n8 += w * levelOf(g8, cdf, true); by[monthOf(c)].n++;
moved = Math.max(moved, Math.abs(l9 / l8 - 1));
}
const months = by.filter((x) => x.n > 0);
const worstM = Math.max(...months.map((x) => Math.abs(x.v9 / x.v8 - 1))); const worstN = Math.max(...months.map((x) => Math.abs(x.n9 / x.n8 - 1)));
check('v9 (b): at today\'s prices each covered month expects v8\'s bookings and nights', active > 300 && months.length === 12 && worstM < 1e-6 && worstN < 1e-6, `${active} check-in dates on the market reference, worst month bookings x${(1 + worstM).toFixed(9)}, nights x${(1 + worstN).toFixed(9)}; single dates move up to ${(moved * 100).toFixed(1)}% (the basket's shape against the room's)`);
const cP = testContext({ occupancy: 0.5, more: { discounts: disc23, guestPrice: { cleaningFees: { LA: { perStay: 60 } } } } });
Object.assign(cP.params.prices[0], { clean: 60, weekday: 100, weekend: 130 });
cP.hotelPrices = hotelSamples({ from: '2026-11-04', to: '2027-11-06', sampledAt: '2026-10-31T08:00:00Z', priceOf: (hi, d) => (dowOf(d) === 6 ? 195 : 150) });
let worstP = 0; let nP = 0;
for (let c = dayNum('2026-11-20'); c < dayNum('2027-06-01'); c += 11) {
const g9 = guestResponse(cP, cP.params, 0, c); const g8 = responseWith(cP, cP.params, 0, c, null, null);
if (!g9.market) continue;
nP++;
for (const n of [1, 2, 3, 5, 7, 14]) for (const lead of [2, 5, 30]) worstP = Math.max(worstP, Math.abs(g9.mult(n, lead) / g8.mult(n, lead) - 1));
worstP = Math.max(worstP, Math.abs(g9.B / g8.B - 1));
}
check('v9 (b): a basket in proportion to the price leaves every multiplier v8\'s', nP > 10 && worstP < 1e-9, `${nP} dates, worst ${worstP.toExponential(1)}`);
// The whole-month projection (Jan 2027, far enough ahead that the lead curve is uncut): with the basket against without
// it on the same inputs. Not identical (the largest multiplier moves, so the draws do) but the same level within the run noise.
const pv = (withHotels) => { const c = testContext({ occupancy: 0.5, more: { discounts: disc23, guestPrice: { cleaningFees: { LA: { perStay: 60 } } } } }); Object.assign(c.params.prices[0], { clean: 60, weekday: 100, weekend: 130 }); if (withHotels) c.hotelPrices = hp; return projectVoids(c, { from: '2027-01-01', to: '2027-02-01', runs: 1500 }); };
const j9 = pv(true); const j8 = pv(false);
const nights = (p) => p.voids.reduce((a, v) => a + v.expectedNights, 0);
check('v9 (b): January projection at today\'s prices sits at the no-basket level', close(j9.total.bookings, j8.total.bookings, 0.03) && close(nights(j9), nights(j8), 0.03), `bookings ${j9.total.bookings} vs no basket ${j8.total.bookings}, nights ${nights(j9).toFixed(2)} vs ${nights(j8).toFixed(2)}, income £${j9.total.expected} vs £${j8.total.expected}`);
}
// 34. (c) A 10% nightly rise with the basket unchanged: bookings fall by about the elasticity x 10%. En-suite prior forced flat
// to -1 (no month or short-notice change), no cleaning fee, no discounts, so the all-in price is the nightly price and
// the expected multiplier must fall to exactly 1.1^-1 on every date; v8 on the same change does not move. The ratios
// are held from the baseline (marketRhoOf), as a what-if must. Then the simulated bookings, December to September, at 20% occupancy
// (little crowding), against 1.1^-1 = 0.909 (the crowding left makes the fall slightly smaller).
{
const flat1 = { elasticityPrior: { ensuite: -1, shared: -1, season: new Array(12).fill(1), shortNoticeDays: 7, shortNoticeMult: 1, priorSd: 0.5, fits: {} }, guestPrice: { cleaningFees: {}, roomTypes: { LA: 'ensuite' } } };
const hpC = hotelSamples({ from: '2026-11-04', to: '2027-11-06', sampledAt: '2026-10-31T08:00:00Z', priceOf: wave });
const mk = (price, withHotels, held) => { const c = testContext({ occupancy: 0.2, more: flat1 }); Object.assign(c.params.prices[0], { clean: 0, weekday: price, weekend: price }); if (withHotels) c.hotelPrices = hpC; if (held) c.marketRho = held; return c; };
const base = mk(100, true); const rho = marketRhoOf(base);
const up = mk(110, true, rho); const upFree = mk(110, true, null);
const up8 = mk(110, false); const base8 = mk(100, false);
const T = dayNum(base.today); const cdf = base.params.losCdf;
let worst = 0; let worst8 = 0; let worstFree = 0;
for (let c = T + 3; c < T + 300; c += 7) {
const l0 = levelOf(guestResponse(base, base.params, 0, c), cdf);
worst = Math.max(worst, Math.abs(levelOf(guestResponse(up, up.params, 0, c), cdf) / l0 - 1 / 1.1));
worstFree = Math.max(worstFree, Math.abs(levelOf(guestResponse(upFree, upFree.params, 0, c), cdf) / l0 - 1));
worst8 = Math.max(worst8, Math.abs(levelOf(guestResponse(up8, up8.params, 0, c), cdf) / levelOf(guestResponse(base8, base8.params, 0, c), cdf) - 1));
}
check('v9 (c): +10% nightly, basket unchanged: expected bookings x1.1^-1 on every date (v8: unchanged)', worst < 1e-9 && worst8 < 1e-9, `worst date off 1/1.1 by ${worst.toExponential(1)}; v8 moved by at most ${worst8.toExponential(1)}`);
const opt = { from: '2026-12-01', to: '2027-10-01', runs: 1500 };
const b0 = projectVoids(base, opt).total.bookings; const b1 = projectVoids(up, opt).total.bookings; const bF = projectVoids(upFree, opt).total.bookings;
const r = b1 / b0;
check('v9 (c): +10% nightly, basket unchanged: simulated bookings Dec-Sep fall by about 9%', Math.abs(r - 1 / 1.1) < 0.03 && r < 1, `bookings ${b0.toFixed(2)} -> ${b1.toFixed(2)} (x${r.toFixed(3)}, elasticity says x${(1 / 1.1).toFixed(3)}); with the ratio NOT held (re-solved at the new price) x${(bF / b0).toFixed(3)}, at most ${(worstFree * 100).toExponential(1)}% off v8 per date`);
}
// 35. The history ratio: 10 past stays (Oct 2026, 2 nights, £100 a night raw) with hotel samples taken before them at
// £200 put the room at 0.5 of the market then; today it is at 100 / 150 = 0.67, i.e. dearer against the market than
// it was, so the ratio falls below the no-shift one by (r_hist / r_today) ^ (10 / 18) and fewer bookings are expected.
{
const past = Array.from({ length: 10 }, (_, k) => ({ id: `h${k}`, listingId: 'LA', checkin: dayStr(dayNum('2026-10-03') + k * 2), checkout: dayStr(dayNum('2026-10-03') + k * 2 + 2), status: 'stay', income: 200, bookedOn: '2026-09-20', guest: 'G' }));
const hpH = [
...hotelSamples({ from: '2026-09-30', to: '2026-10-31', sampledAt: '2026-09-25T08:00:00Z', priceOf: () => 200 }),
...hotelSamples({ from: '2026-11-04', to: '2027-11-06', sampledAt: '2026-10-31T08:00:00Z', priceOf: () => 150 }),
];
const flat1 = { elasticityPrior: { ensuite: -1, shared: -1, season: new Array(12).fill(1), shortNoticeDays: 7, shortNoticeMult: 1, priorSd: 0.5, fits: {} }, guestPrice: { cleaningFees: {}, roomTypes: { LA: 'ensuite' } } };
const cH = testContext({ occupancy: 0.5, more: flat1, cal: (c) => { c.stays = past; c.hotelPrices = hpH; return calibrate(c); } });
Object.assign(cH.params.prices[0], { clean: 0, weekday: 100, weekend: 100 });
const det = marketRhoOf(cH, { detail: true }).A;
const wantW = 10 / 18;
const m = rhoCell(monthOf(dayNum('2027-01-10')), dowOf(dayNum('2027-01-10')), 2);
const okF = det.source === 'history' && det.n === 10 && close(det.weightOnHistory, wantW, 1e-12) && close(det.factor, Math.pow(det.rHist / det.rToday, wantW), 1e-12) && close(det.rToday, 100 / 150, 1e-9) && det.rHist < det.rToday && det.rho[m] < det.rho0[m];
check('v9 history ratio: 10 stays with a basket move the ratio by (r_hist / r_today) ^ (10/18)', okF, `source ${det.source}, n ${det.n}, r_hist ${det.rHist && det.rHist.toFixed(3)}, r_today ${det.rToday && det.rToday.toFixed(3)}, factor ${det.factor.toFixed(4)}, Jan rho ${det.rho[m] && det.rho[m].toFixed(4)} vs no-shift ${det.rho0[m] && det.rho0[m].toFixed(4)}`);
}
// 36. (d) fitElasticity recovers a known elasticity. A synthetic world: one en-suite room, Jan-Nov 2027, every night
// listed at £100 from 420 days ahead, then two price changes per 7-night block (each x e^U(-0.3, 0.3), 3 to 60 days
// before the night), and requests arriving each day at 20 per night x the lead-time density x (price / 100) ^ -1.5
// (the prior is -1.0, so a fit that only returned the prior would fail). 20 worlds with different seeds: the first
// must land within 2 standard errors; across the 20 the mean must sit within 2 standard errors of the mean of -1.5,
// about two thirds must land within one of their own SEs, and the SEs must match the spread of the estimates.
{
const E_TRUE = -1.5;
const flatP = { elasticityPrior: { ensuite: -1, shared: -1.8, season: new Array(12).fill(1), shortNoticeDays: 7, shortNoticeMult: 1, priorSd: 0.5, fits: {} }, guestPrice: { cleaningFees: {}, roomTypes: { LA: 'ensuite' } } };
const world = (seed) => {
const c = testContext({ occupancy: 0.5, today: '2027-12-01', more: flatP });
const p = c.params; const rng = mulberry32(hashStr(`fit-world|${seed}`));
const d0 = dayNum('2027-01-01'); const d1 = dayNum('2027-12-01');
const ledger = []; const requests = []; let id = 0;
for (let dB = d0; dB < d1; dB += 7) {
const u = [3 + Math.floor(rng() * 58), 3 + Math.floor(rng() * 58)].sort((x, y) => y - x);
if (u[0] === u[1]) u[0]++;
const t1 = dB - u[0]; const t2 = dB - u[1];
const p1 = 100 * Math.exp((rng() * 2 - 1) * 0.3); const p2 = p1 * Math.exp((rng() * 2 - 1) * 0.3);
for (let d = dB; d < Math.min(dB + 7, d1); d++) {
ledger.push({ roomKey: 'A', date: dayStr(d), price: p2, minStay: null, override: 'none', history: [
{ at: `${dayStr(d - 420)}T09:00:00.000Z`, price: 100, minStay: null, override: 'none', source: 'manual' },
{ at: `${dayStr(t1)}T09:00:00.000Z`, price: p1, minStay: null, override: 'none', source: 'manual' },
{ at: `${dayStr(t2)}T09:00:00.000Z`, price: p2, minStay: null, override: 'none', source: 'manual' }] });
for (let t = d - 419; t <= d; t++) {
const L = d - t;
const gL = leadCdf(p, d, L) - leadCdf(p, d, L - 1);
const price = t < t1 ? 100 : t < t2 ? p1 : p2;
const k = poisson(rng, 20 * gL * Math.pow(price / 100, E_TRUE));
for (let j = 0; j < k; j++) requests.push({ id: `q${id++}`, kind: 'request', listingId: 'LA', checkin: dayStr(d), checkout: dayStr(d + 1), receivedAt: dayStr(t) });
}
}
}
c.priceLedger = ledger; c.requests = requests;
return c;
};
const reps = Array.from({ length: 20 }, (_, k) => { const c = world(k); const out = fitElasticity(c, { detail: true }); return { f: out.fits.LA, room: out.rooms[0] }; });
const ok1 = reps.every((r) => r.f);
const est = reps.map((r) => r.f.value); const ses = reps.map((r) => r.f.se);
const mean = est.reduce((a, b) => a + b, 0) / est.length;
const sd = Math.sqrt(est.reduce((a, b) => a + (b - mean) ** 2, 0) / (est.length - 1));
const meanSe = ses.reduce((a, b) => a + b, 0) / ses.length;
const within1 = reps.filter((r) => Math.abs(r.f.value - E_TRUE) <= r.f.se).length;
const first = reps[0];
check('v9 (d): fitElasticity recovers -1.5 from a synthetic ledger and requests', ok1 && Math.abs(first.f.value - E_TRUE) <= 2 * first.f.se && Math.abs(mean - E_TRUE) <= 2 * meanSe / Math.sqrt(est.length) && within1 >= 10 && within1 <= 18 && sd / meanSe > 0.6 && sd / meanSe < 1.6 && first.f.fittedOn === '2027-12-01',
`first world ${first.f.value.toFixed(3)} (se ${first.f.se.toFixed(3)}, ${first.f.n} requests in ${first.room.changesUsed} changes, ${Math.abs(first.f.value - E_TRUE) <= first.f.se ? 'within 1 se' : 'within 2 se'}); 20 worlds: mean ${mean.toFixed(3)}, spread ${sd.toFixed(3)} vs mean se ${meanSe.toFixed(3)}, ${within1}/20 within 1 se`);
// The same world with no price changes gives no fit (nothing to learn from), and a ledger change that also moved the
// minimum stay is left out.
const cN = world(99); cN.priceLedger = cN.priceLedger.map((r) => ({ ...r, history: r.history.slice(0, 1) }));
const cM = world(98); cM.priceLedger = cM.priceLedger.map((r) => ({ ...r, history: r.history.map((h, i) => (i === 1 ? { ...h, minStay: 3 } : h)) }));
const dM = fitElasticity(cM, { detail: true }).rooms[0]; const dAll = fitElasticity(world(98), { detail: true }).rooms[0];
check('v9 (d): no price change, no fit; a change that also moved the minimum stay is left out', Object.keys(fitElasticity(cN)).length === 0 && dM.droppedChanges > 0 && dM.changes < dAll.changes, `changes ${dAll.changes} -> ${dM.changes} (${dM.droppedChanges} night-changes dropped)`);
}
// 37. Shrinkage (shrinkRoomFits, fitElasticity's last step): two rooms, en-suite prior -1.0 fitted -2.0 (se 0.3) and
// shared prior -1.8 fitted on its prior (se 0.3). A's deviation (-1) is pulled towards B's (0), leave-one-out: prior
// variance tau^2 (floor 0.25^2, under 3 rooms) + 0.09, so A = -1 + (-1 / 0.09) / (1 / 0.09 + 1 / 0.1525) = -1.6290;
// B is pulled the other way; one room alone is left as fitted.
{
const rs = [{ listingId: 'LA', prior: -1, fit: { value: -2, se: 0.3 }, events: 40 }, { listingId: 'LB', prior: -1.8, fit: { value: -1.8, se: 0.3 }, events: 40 }];
const out = shrinkRoomFits(rs, '2027-12-01').fits;
const vp = 0.0625 + 0.09; const prec = 1 / 0.09 + 1 / vp; const wantA = -1 + (-1 / 0.09) / prec; const wantB = -1.8 + (-1 / vp) / prec;
const solo = shrinkRoomFits([{ listingId: 'LA', prior: -1, fit: { value: -2, se: 0.3 }, events: 40 }], 'x').fits.LA;
check('v9 shrinkage: leave-one-out towards the other room, one room alone unchanged', close(out.LA.value, wantA, 1e-12) && close(out.LB.value, wantB, 1e-12) && close(out.LA.se, 1 / Math.sqrt(prec), 1e-12) && solo.value === -2 && solo.se === 0.3 && out.LA.n === 40, `A -2.00 -> ${out.LA.value.toFixed(4)} (se ${out.LA.se.toFixed(3)}), B -1.80 -> ${out.LB.value.toFixed(4)}`);
}
// 38-40. Partial pooling of the demand level (demandPool). A made-up house of three rooms run forward as real
// calendars: requests arrive at a known level per room on London's shape with the defaults' lead and stay-length
// curves, and every one that finds its nights free books them (minimum stay 1, no discounts, so nothing is declined
// and nothing unseen is counted). Rooms A and B have been live two years; room C was launched `launch` days before
// today, so it has a handful of requests. Only what the app would hold is kept (requests with their dates, stays with
// booking dates) and both models calibrate everything else (occupancy, curves) from that, as they would live. v8 is
// the committed model on the same records (its own calibrate and demandFor).
{
const poolWorld = ({ rates, launch, seed, today = '2026-11-01' }) => {
const keys = ['A', 'B', 'C'];
const rooms = rates.map((_, i) => ({ key: keys[i], label: `Room ${keys[i]}`, listingIds: [`L${keys[i]}`], include: true, weight: 1, minNights: 1, priceWeekday: 100, priceWeekend: 100 }));
const s = { ...DEFAULT_PREFS.bookingEvaluator, discounts: { airbnb: { shortNotice: [], length: [] }, direct: { shortNotice: [], length: [] } }, gapDiscountPct: 0, voidGrid: null, weekendUpliftPct: 0, newListingDiscountPct: 0, discountsFrom: "", elasticity: 0, elasticityPrior: { ensuite: 0, shared: 0, season: new Array(12).fill(1), shortNoticeMult: 1 } };
const c = { today, s, firstClean: 50, rooms, stays: [], requests: [], proposals: [], listingLabels: Object.fromEntries(rooms.map((r) => [r.listingIds[0], r.label])), scale: {}, calRuns: 40 };
calibrate(c);
const p = c.params; p.cancelRate = 0;
const tN = dayNum(today);
const base = tN - 800; const len = 800 + 450 + LOS_MAX + 2;
const arr = drawArrivals(c, p, { from: base, to: tN + 450, todayN: null, lam: (ri, cc) => rates[ri] * MARKET_SEASON[monthOf(cc)], rooms: rates.map((_, i) => i) }, mulberry32(hashStr(`pool-world|${seed}`)))
.filter((a) => a.at >= tN - launch[a.room] && a.at < tN);
const occ = rates.map(() => new Uint8Array(len));
const booked = playArrivals(c, p, arr, occ, base, { minNights: Object.fromEntries(rates.map((_, i) => [i, 1])), len });
const stays = []; const requests = [];
booked.forEach((b, i) => {
const id = `b${i}`; const lid = rooms[b.room].listingIds[0]; const t = Math.floor(b.at);
stays.push({ id, listingId: lid, checkin: dayStr(b.ci), checkout: dayStr(b.co), status: 'stay', bookedOn: dayStr(t), income: 100 * (b.co - b.ci), guest: 'W' });
requests.push({ id: `r${i}`, listingId: lid, kind: 'request', receivedAt: `${dayStr(t)}T12:00:00.000Z`, checkin: dayStr(b.ci), checkout: dayStr(b.co), reservationId: id });
});
return { ...c, params: undefined, gridCache: undefined, demandCache: undefined, stays, requests };
};
const both = (world) => {
const c9 = { ...world, v9flags: { ...(world.v9flags || {}), step: false } }; calibrate(c9); // v10's step is tested on its own; this compares the pooling with v8
const c8 = { ...world }; v8model.calibrate(c8);
return world.rooms.map((_, ri) => { const d9 = demandFor(c9, c9.params, ri); const d8 = v8model.driftKit.demandFor(c8, c8.params, ri); return { L9: d9.L, L8: d8.L, n: d9.n, n8: d8.n, L0: d9.L0, L08: d8.L0, prior: d9.prior }; });
};
const HOUSE = 0.3; const LAUNCH = 28; // 0.3 a date fills two rich rooms to about 100 seen requests in two years; 28 days gives the new one a handful
const rms = (xs) => Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length);
// 38. (a) Same level as the house: over the seeds, the sparse room's level lands far nearer the truth than v8's
// (RMSE of log(L / true)); the data-rich rooms are barely moved (every seed within 2% of v8); the raw counts and
// occupancy-based starts the two models see are the same (the change is the prior alone).
const same = Array.from({ length: 8 }, (_, k) => both(poolWorld({ rates: [HOUSE, HOUSE, HOUSE], launch: [730, 730, LAUNCH], seed: k })));
const sparse = same.map((r) => r[2]);
const rich = same.flatMap((r) => [r[0], r[1]]);
const rmse9 = rms(sparse.map((x) => Math.log(x.L9 / HOUSE))); const rmse8 = rms(sparse.map((x) => Math.log(x.L8 / HOUSE)));
const richMove = Math.max(...rich.map((x) => Math.abs(x.L9 / x.L8 - 1)));
// The raw counts are the same; the occupancy-based starts agree within the noise of their own simulation (v9's draws
// differ from v8's since it cancels simulated bookings at the calibrated rate, audit finding 6).
const sameRaw = same.flat().every((x) => x.n === x.n8 && close(x.L0, x.L08, 0.1));
const pooled = sparse.every((x) => x.prior.source === 'house');
const nSparse = sparse.map((x) => x.n); const nRich = rich.map((x) => x.n);
// (5%: the only difference for such a room is the prior, 4 pseudo-requests against 80+; the move depends on how far
// the house rate x the room's factor sits from its occupancy-based start in that seed's world.)
check('v9 pooling (a): a room with plenty of requests keeps v8\'s level within 5%', richMove < 0.05 && sameRaw && pooled && Math.min(...nRich) >= 80, `${rich.length} room-seeds with ${Math.min(...nRich)}-${Math.max(...nRich)} requests: largest move x${(1 + richMove).toFixed(4)}; prior ${pooled ? 'from the other rooms' : 'NOT pooled'} with ${sparse[0].prior.k.toFixed(2)} pseudo-requests (tau ${sparse[0].prior.tau.toFixed(2)}, moment estimate ${sparse[0].prior.tauHat.toFixed(2)})`);
check('v9 pooling (b): a sparse room at the house\'s level recovers it far better than the occupancy-based start', rmse9 < 0.5 * rmse8 && rmse9 < 0.6 && Math.max(...nSparse) <= 15, `${sparse.length} seeds, ${Math.min(...nSparse)}-${Math.max(...nSparse)} requests each: RMSE of log(level / true) ${rmse9.toFixed(3)} (v9) vs ${rmse8.toFixed(3)} (v8); levels v9 ${sparse.map((x) => x.L9.toFixed(3)).join(' ')} / v8 ${sparse.map((x) => x.L8.toFixed(3)).join(' ')} / v8's starts ${sparse.map((x) => x.L0.toFixed(3)).join(' ')} (true ${HOUSE}); v9 prior means ${sparse.map((x) => x.prior.mean.toFixed(3)).join(' ')}`);
// 39. (c) A sparse room genuinely three times the house: its level sits above the house on every seed and keeps, on
// average, at least a third of its distance (in log) from the house rate; it is not dragged fully to the house.
const diff = Array.from({ length: 6 }, (_, k) => both(poolWorld({ rates: [HOUSE, HOUSE, 3 * HOUSE], launch: [730, 730, LAUNCH], seed: 100 + k }))[2]);
const kept = diff.map((x) => Math.log(x.L9 / x.prior.house) / Math.log(3 * HOUSE / x.prior.house));
const keptMean = kept.reduce((a, b) => a + b, 0) / kept.length;
check('v9 pooling (c): a sparse room three times the house is not dragged fully to it', diff.every((x) => x.L9 > x.prior.house && x.prior.source === 'house') && keptMean > 0.33, `${diff.length} seeds, ${Math.min(...diff.map((x) => x.n))}-${Math.max(...diff.map((x) => x.n))} requests: share of the log-distance from the house kept ${kept.map((v) => v.toFixed(2)).join(' ')} (mean ${keptMean.toFixed(2)}); levels ${diff.map((x) => x.L9.toFixed(3)).join(' ')} against house ${diff.map((x) => x.prior.house.toFixed(3)).join(' ')}, true ${(3 * HOUSE).toFixed(2)}; v8 ${diff.map((x) => x.L8.toFixed(3)).join(' ')}; tau ${diff.map((x) => x.prior.tau.toFixed(2)).join(' ')}`);
// 40. One room alone, or a house with fewer than POOL_HOUSE_MIN_N requests, is v8 exactly; the house estimate uses only
// requests received by today (none of the world's later arrivals are in the records, so moving today back must not
// change what the earlier date sees from a later one).
const solo = both({ ...poolWorld({ rates: [HOUSE], launch: [730], seed: 7 }) })[0];
const cFew = { ...poolWorld({ rates: [HOUSE, HOUSE, HOUSE], launch: [730, 730, LAUNCH], seed: 3 }) };
cFew.requests = cFew.requests.filter((q) => q.listingId === 'LC' || q.receivedAt >= '2026-10-25'); cFew.stays = cFew.stays.filter((x) => x.listingId === 'LC' || x.bookedOn >= '2026-10-25');
const few = both(cFew)[2];
const early = { ...poolWorld({ rates: [HOUSE, HOUSE, HOUSE], launch: [730, 730, LAUNCH], seed: 3 }), today: '2026-10-01' };
const earlyPrior = both(early)[2].prior;
const T40 = dayNum('2026-10-01');
const othersAll = early.requests.filter((q) => q.listingId !== 'LC').length;
const othersBefore = early.requests.filter((q) => q.listingId !== 'LC' && dayNum(q.receivedAt) < T40).length;
// (v8's prior, not v8's level exactly: the occupancy-based start now simulates with cancellations (audit finding 6), so
// its draws differ and a one-month-old room's start can sit 30% off v8's by that noise alone; the prior is checked as
// the room's own start with LEVEL_PRIOR_K, and the data-rich room alone within 3%.)
// 41. Attribution switches (V9_FLAGS): with every one off the candidate IS v8, on the same records, draw for draw: the
// level of every room, a three-month projection's nights and income, and an evaluation. The world is the pooled house
// with the things the switches touch added: discounts and a price response (fix1), a stretch of months with nothing
// on record in room B (fix2), enquiries in room A (fix4), a cancellation rate above 0 (fix6; none of the world's
// stays is cancelled, so it is the prior's), three rooms (pool). No hotel samples: the market switch has nothing to
// act on here (its own cases are 31-36). With the switches on, the same world projects differently (they do something).
{
const w = poolWorld({ rates: [HOUSE, HOUSE, HOUSE], launch: [730, 730, LAUNCH], seed: 11 });
const disc = { airbnb: { shortNotice: [{ days: 5, pct: 10 }, { days: 10, pct: 5 }], length: [{ nights: 5, pct: 5 }, { nights: 7, pct: 10 }, { nights: 28, pct: 18 }] }, direct: { shortNotice: [], length: [] } };
w.s = { ...w.s, discounts: disc, marketRisePct: 0, elasticity: 1.5, elasticityPrior: { ...DEFAULT_PREFS.bookingEvaluator.elasticityPrior } };
const T41 = dayNum(w.today);
const gapFrom = dayStr(T41 - 420).slice(0, 7); const gapTo = dayStr(T41 - 300).slice(0, 7); // four months with nothing on record in room B
w.stays = w.stays.filter((x) => !(x.listingId === 'LB' && x.checkin.slice(0, 7) >= gapFrom && x.checkout.slice(0, 7) <= gapTo));
w.requests = w.requests.filter((q) => !(q.listingId === 'LB' && q.receivedAt.slice(0, 7) >= gapFrom && q.checkin.slice(0, 7) <= gapTo));
for (let i = 0; i < 12; i++) { const t = T41 - 30 - i * 23; w.requests.push({ id: `e${i}`, listingId: 'LA', kind: 'enquiry', receivedAt: `${dayStr(t)}T10:00:00.000Z`, checkin: dayStr(t + 20), checkout: dayStr(t + 23) }); }
const allOff = Object.fromEntries(Object.keys(V9_FLAGS).map((k) => [k, false]));
const run = (c, m) => { const d = w.rooms.map((_, ri) => (m === v8model ? m.driftKit.demandFor(c, c.params, ri) : demandFor(c, c.params, ri))); const p = m.projectVoids(c, { from: '2026-12-01', to: '2027-03-01', runs: 120 }); const ev = m.evaluate({ listingId: 'LC', checkin: '2026-12-10', checkout: '2026-12-13', payout: 330, platform: 'airbnb', guestReviews: 5 }, c, { runs: 120 }); return { L: d.map((x) => x.L), n: d.map((x) => x.n), nights: p.voids.reduce((a, v) => a + v.expectedNights, 0), income: p.total.expected, diff: ev.diff, cancel: c.params.cancelRate }; };
const c8 = { ...w, s: (({ marketRisePct, ...rest }) => rest)(w.s) }; v8model.calibrate(c8); /* v8 has no market rise and seeds with every setting it is given */ const r8 = run(c8, v8model);
const cOff = { ...w, v9flags: allOff }; calibrate(cOff); const rOff = run(cOff, { projectVoids, evaluate });
const cOn = { ...w }; calibrate(cOn); const rOn = run(cOn, { projectVoids, evaluate });
const sameL = rOff.L.every((L, i) => close(L, r8.L[i], 1e-9)) && rOff.n.every((n, i) => n === r8.n[i]);
const same = sameL && close(rOff.nights, r8.nights, 1e-9) && close(rOff.income, r8.income, 1e-9) && close(rOff.diff, r8.diff, 1e-9);
const moved = !close(rOn.nights, r8.nights, 1e-6) && rOn.n[0] > r8.n[0];
check('v9 switches: with every one off the candidate is v8 exactly; on, it is not', same && moved && r8.cancel > 0 && Object.entries(flagsOf(cOn)).every(([k, v]) => k === 'step' || v) && Object.entries(V9_FLAGS).every(([k, v]) => k === 'step' || v), `off vs v8: levels ${rOff.L.map((L) => L.toFixed(4)).join(' ')} / ${r8.L.map((L) => L.toFixed(4)).join(' ')}, nights ${rOff.nights.toFixed(3)} / ${r8.nights.toFixed(3)}, income £${rOff.income} / £${r8.income}, diff ${rOff.diff.toFixed(2)} / ${r8.diff.toFixed(2)}; on: levels ${rOn.L.map((L) => L.toFixed(4)).join(' ')}, nights ${rOn.nights.toFixed(3)}, ${rOn.n[0]} asks counted in A against ${r8.n[0]} (cancel rate ${r8.cancel.toFixed(3)})`);
}
check('v9 pooling: one room alone, or a house with too few requests, takes v8\'s prior; the house counts nothing after today', close(solo.L9, solo.L8, 0.03) && solo.prior.source === 'occupancy' && solo.prior.k === LEVEL_PRIOR_K && few.prior.source === 'occupancy' && few.prior.k === LEVEL_PRIOR_K && close(few.prior.mean, few.L0, 1e-9) && earlyPrior.source === 'house' && earlyPrior.houseN > 0 && earlyPrior.houseN <= othersBefore && othersBefore < othersAll, `alone ${solo.L9.toFixed(4)} vs v8 ${solo.L8.toFixed(4)} (start ${solo.L0.toFixed(4)} vs ${solo.L08.toFixed(4)}); few ${few.L9.toFixed(4)} vs v8 ${few.L8.toFixed(4)} (start ${few.L0.toFixed(4)} vs ${few.L08.toFixed(4)}): house had ${few.prior.houseN} < ${POOL_HOUSE_MIN_N}; standing on 2026-10-01 the house counts ${earlyPrior.houseN} requests of the other rooms' ${othersAll} on record, ${othersAll - othersBefore} of which arrived after that date`);
// 42. The poolW switch (the pooling's evidence weight). Two rooms live two years in a quieter house: A at 0.1 a date
// (about 70 requests in two years), B genuinely at a third of that and on offer every month (in each month B had no
// booking, one enquiry that never books marks it as asked, as the backtest's Double looks: few requests, many quiet
// months). Under the booking-weighted W (poolW off) B's quiet months count for almost nothing, so its relative factor
// is weak and the house rate pulls its level up; with poolW on those months are evidence, B's exponent s is higher,
// the prior mean sits nearer B's true rate, and B's level is pulled up less and lands nearer its true rate, on every
// seed and in RMSE over them. Both read the same records (same raw counts and starts); only the prior differs. The
// size is small here (0-3% of the level): the prior holds at most 4 pseudo-requests (tau's floor) against B's 20-25
// asks, so whichever W is used the pooling can barely move a room with that many; it is the room with a handful of
// asks whose level the prior mean decides, and the prior mean is what poolW changes. The ratio is kept
// moderate on purpose: at an extreme one (a twentieth, tried while writing this) the weak relative factor leaves a
// wide between-room spread, the moment estimate of tau rises well above its floor and that prior weakens by itself,
// so the two levels came out about the same (0.0331 on vs 0.0323 off, own rate 0.0297) although the prior means
// differed twofold; at a third, tau sits at its floor either way and the weight-choice alone decides.
{
const HOUSE42 = 0.1; const LOW = HOUSE42 / 3;
const withEnq = (seed) => {
const w = poolWorld({ rates: [HOUSE42, LOW], launch: [730, 730], seed: 200 + seed });
const [y0, m0] = w.today.split('-').map(Number);
const busy = new Set(w.stays.filter((x) => x.listingId === 'LB').flatMap((x) => { const out = []; for (let d = dayNum(x.checkin); d < dayNum(x.checkout); d++) out.push(dayStr(d).slice(0, 7)); return out; }));
for (let i = 1; i <= 24; i++) { const ym = new Date(Date.UTC(y0, m0 - 1 - i, 1)).toISOString().slice(0, 7); if (!busy.has(ym)) w.requests.push({ id: `q${i}`, listingId: 'LB', kind: 'enquiry', receivedAt: `${ym}-05T10:00:00.000Z`, checkin: `${ym}-15`, checkout: `${ym}-17` }); }
return w;
};
const pair = Array.from({ length: 6 }, (_, k) => {
const w = withEnq(k);
const cOff = { ...w, v9flags: { poolW: false } }; calibrate(cOff); const dOff = demandFor(cOff, cOff.params, 1);
const cOn = { ...w, v9flags: { poolW: true } }; calibrate(cOn); const dOn = demandFor(cOn, cOn.params, 1);
const raw = dOn.n / dOn.X.reduce((a, b) => a + b, 0); // B's own observed rate, the same under both
return { off: dOff, on: dOn, raw, months: cOn.params.occ[1].months };
});
const nearer = pair.every((x) => x.on.L < x.off.L && Math.abs(Math.log(x.on.L / LOW)) < Math.abs(Math.log(x.off.L / LOW)) && Math.abs(Math.log(x.on.prior.mean / LOW)) < Math.abs(Math.log(x.off.prior.mean / LOW)));
const rmseOn = rms(pair.map((x) => Math.log(x.on.L / LOW))); const rmseOff = rms(pair.map((x) => Math.log(x.off.L / LOW)));
const sameRaw = pair.every((x) => x.on.n === x.off.n && x.on.L0 === x.off.L0 && x.on.prior.source === 'house' && x.off.prior.source === 'house');
const sUp = pair.every((x) => x.on.prior.s > x.off.prior.s && x.months >= 18);
check('v9 poolW: a room on offer every month but quiet keeps a level nearer its own rate than under the booking-weighted W', nearer && rmseOn < rmseOff && sameRaw && sUp, `${pair.length} seeds, B ${Math.min(...pair.map((x) => x.on.n)).toFixed(1)}-${Math.max(...pair.map((x) => x.on.n)).toFixed(1)} asks over ${Math.min(...pair.map((x) => x.months))}+ months on offer (true ${LOW.toFixed(4)}, house ${pair[0].on.prior.house.toFixed(3)}): levels poolW on ${pair.map((x) => x.on.L.toFixed(4)).join(' ')} / off ${pair.map((x) => x.off.L.toFixed(4)).join(' ')} / observed ${pair.map((x) => x.raw.toFixed(4)).join(' ')}; RMSE of log(level / true) ${rmseOn.toFixed(3)} on vs ${rmseOff.toFixed(3)} off; k ${pair.map((x) => x.on.prior.k.toFixed(2)).join(' ')} / ${pair.map((x) => x.off.prior.k.toFixed(2)).join(' ')}; s on ${pair.map((x) => x.on.prior.s.toFixed(2)).join(' ')} / off ${pair.map((x) => x.off.prior.s.toFixed(2)).join(' ')}; prior means on ${pair.map((x) => x.on.prior.mean.toFixed(3)).join(' ')} / off ${pair.map((x) => x.off.prior.mean.toFixed(3)).join(' ')}`);
}
}
return results;
}

// The calibrated model's own pieces, read by the drift charts (js/features/modeldrift.js) to compare inputs with reality.
// Debug: per room, each step from what stays paid to the base price, and the stage figures (see calibrate).
function priceTrace(ctx) {
const params = calibrate(ctx);
const sd = stageDemand(ctx, params);
return { today: ctx.today, stagePrice: params.stagePrice, stagePriceFit: params.stageFit, stageDemand: sd.mult, stageDemandFit: sd.fit, monthIndex: params.monthIdx.map((v) => (v == null ? null : Math.round(v * 100) / 100)),
stages: Object.fromEntries([...params.stages.entries()].map(([id, st]) => [id, { liveOn: st.liveOn == null ? null : dayStr(st.liveOn), ratedOn: st.ratedOn == null ? null : dayStr(st.ratedOn), ratedVia: st.ratedVia, reviews: st.reviews, completedStays: st.stays, superhostOn: st.superhostOn == null ? null : dayStr(st.superhostOn) }])),
rooms: ctx.rooms.map((room, i) => ({ key: room.key, ...params.prices[i].trace, demandStageAdj: Math.round(sd.adj[i] * 100) / 100, priceThisMonth: Math.round(basePrice(ctx, params, i, dayNum(ctx.today)) * 10) / 10 })) };
}
// One night's price, step by step (the per-night price breakdown chart, js/features/pricebreakdown.js). Pure: it only
// takes apart what basePrice and playArrivals already do, in this order, each step in received £:
//   base     the room's calibrated rate put back on a rated footing (p.base / the stage multiplier), or your weekday price
//   season   x the month's price index (p.byMonth / p.base; none when the month has no index or a price is set)
//   weekday  Fri/Sat: x the room's weekend uplift, or your weekend price
//   stage    x today's rating-stage multiplier (params.stagePrice), which p.base already carries
//   event    each calendar event on the date (eventFactorsAt: its uplift, 'eventOffset' for the offset round it), then each actioned
//            rate-review proposal on the date (not one that overlaps a calendar event), as basePrice applies them
// => listPrice, equal to basePrice(ctx, params, ri, n). Then the discounts a booking made on `bookedOn` (default today)
// takes, as playArrivals applies them: short notice (lead = n - bookedOn), length (expected over the room's stay-length
// curve, each length weighted by its nights, since a night is more often inside a long stay than its share of stays
// says), the expected top-rated-guest discount, the new-listing discount while the listing is still new, and an extra
// cut `extraPct` (a gap discount or a void plan's cut; the caller says which in `extraLabel`).
// => price = listPrice x factor. The whole stay is priced at its check-in night in the model; this prices each night
// as if a stay began on it.
function nightBreakdown(ctx, params, ri, n, { bookedOn = dayNum(ctx.today), extraPct = 0, extraLabel = 'Extra cut' } = {}) {
const p = params.prices[ri];
const room = ctx.rooms[ri];
const s = ctx.s;
const steps = [];
const add = (key, label, from, to, reason, extra = {}) => { steps.push({ key, label, amount: to - from, from, to, reason, ...extra }); return to; };
const stage = (params.roomStage || [])[ri] || 'rated';
const favM = (params.roomFavMult || [])[ri] || 1;
const stageMult = ((params.stagePrice || {})[stage] || 1) * favM;
const m = monthOf(n);
const we = weekendNight(n);
const sr = setRateAt(ctx, ri, n);
let v;
if (sr) {
v = add('base', 'Base', 0, sr.rate, `your set rate${sr.reason ? ` (${sr.reason})` : ''}${sr.setOn ? `, set ${sr.setOn}` : ''}: the ${we ? 'Fri/Sat' : 'Sun–Thu'} price as Airbnb shows it`, { samples: 0, source: 'your set rate', setRate: sr.rec });
v = add('fee', "Airbnb's fee", v, v * (p.rateShare || 1), `x${(p.rateShare || 1).toFixed(3)}: what your latest stay kept (Amount / Gross earnings)`);
} else if (p.weekday != null) {
v = add('base', 'Base', 0, p.weekday, 'your weekday price (Settings, Booking evaluator, Rooms)', { samples: 0, source: 'your setting' });
v = add('season', 'Season', v, v, 'none: a set price is used as it is');
v = add('weekday', 'Weekday', v, we ? (p.weekend ?? v * p.uplift) : v, we ? (p.weekend != null ? 'Fri/Sat: your weekend price' : `Fri/Sat: x${p.uplift.toFixed(2)} weekend uplift`) : 'Sun–Thu: no uplift');
v = add('stage', 'Rating stage', v, v, 'none: a set price is used as it is', { stage });
} else {
const sa = params.priceInterp ? seasonAt(p, n, true) : null;
const ix = sa ? (p.base > 0 ? sa.value / p.base : null) : (p.byMonth[m] != null && p.base > 0 ? p.byMonth[m] / p.base : null);
v = add('base', 'Base', 0, p.base / stageMult, stage === 'rated' ? p.source : `${p.source}, taken back to a rated footing (÷ x${stageMult.toFixed(2)}, re-applied below)`, { samples: p.n, source: p.source });
const shapeName = params.priceSeason === 'airroi' ? 'London private-room prices by month (AirROI)' : "London's season";
v = add('season', 'Season', v, ix == null ? v : v * ix, ix == null ? 'no index for this month' : sa ? `season curve x${ix.toFixed(2)} (between ${MONTH_ABBR[sa.m0]} x${(sa.va / p.base).toFixed(2)} and ${MONTH_ABBR[sa.m1]} x${(sa.vb / p.base).toFixed(2)}; your stays by month, held towards ${shapeName}; the base is season-neutral)` : `month index x${ix.toFixed(2)} (your stays in this month, held towards ${shapeName}; the base is season-neutral)`, { index: ix });
const rise = marketRiseAt(ctx, params, n);
const yrs = Math.max(0, n - dayNum(ctx.today)) / 365;
v = add('trend', 'Market rise', v, v * rise, rise === 1 ? (params.futureRise ? 'none: tonight is at today\'s price level' : 'off (Settings: market price rise 0%)') : `x${rise.toFixed(3)}: London prices rising ${Math.round(params.futureRise * 1000) / 10}% a year (Settings), ${yrs.toFixed(2)} years ahead${params.pastRise ? `; past stays were put on today's level at ${Math.round(params.pastRise * 1000) / 10}% a year (${MARKET_PRICE_CREDIT})` : ''}`, { factor: rise });
v = add('weekday', 'Weekday', v, we ? (p.weekend != null ? p.weekend / stageMult : v * p.uplift) : v, we ? (p.weekend != null ? 'Fri/Sat: your weekend price' : `Fri/Sat: x${p.uplift.toFixed(2)} weekend uplift`) : 'Sun–Thu: no uplift');
const fit = (params.stageFit || {})[stage];
v = add('stage', 'Rating stage', v, v * stageMult, (stage === 'rated' ? 'rated: x1.00 (the footing)' : `${stage}: x${(stageMult / favM).toFixed(3)} against rated (${fit && fit.n > 0 ? `fitted on ${fit.n} stays each side` : 'the prior'})`) + (favM !== 1 ? `; Guest favourite x${favM.toFixed(3)} on top (your setting)` : ''), { stage, mult: stageMult, favourite: favM !== 1 });
}
const day = dayStr(n);
if (!sr) eventFactorsAt(ctx, ri, n).forEach((f) => { v = add(f.key, f.label, v, v * f.factor, f.reason, { event: f.event, factor: f.factor }); });
if (!sr) ctx.proposals.forEach((pr) => {
if (!room.listingIds.includes(pr.listingId) || !pr.startDate || day < pr.startDate || day > (pr.endDate || pr.startDate) || proposalOverridden(ctx, ri, pr)) return;
if (Number.isFinite(Number(pr.upliftPct)) && pr.upliftPct != null) v = add('event', 'Event', v, v * (1 + Number(pr.upliftPct) / 100), `${pr.reason || 'event'}: +${Number(pr.upliftPct)}%`, { proposal: pr });
else if (Number.isFinite(Number(pr.upliftAmount)) && pr.upliftAmount != null) v = add('event', 'Event', v, v + Number(pr.upliftAmount), `${pr.reason || 'event'}: +£${Number(pr.upliftAmount)}`, { proposal: pr });
});
const listPrice = v;
const disc = roomDiscount(ctx, params, ri);
const lead = n - bookedOn;
let factor = 1;
const cut = (key, label, frac, reason) => { if (!(frac > 0)) return; factor *= 1 - frac; v = add(key, label, v, v * (1 - frac), reason, { pct: frac * 100 }); };
cut('shortNotice', 'Short notice', stepPct(disc.shortNotice, 'days', lead), lead <= 0 ? 'booked today for tonight' : `booked now, ${lead} day${lead === 1 ? '' : 's'} ahead`);
let wN = 0; let wD = 0;
for (let k = 1; k <= LOS_MAX; k++) { const pk = (params.losCdf[k] || 0) - (params.losCdf[k - 1] || 0); if (pk > 0) { wN += k * pk; wD += k * pk * stepPct(disc.length, 'nights', k); } }
cut('length', 'Length of stay', wN > 0 ? wD / wN : 0, 'expected over your stay-length mix (each length weighted by its nights)');
cut('topRated', 'Top-rated guests', topRatedOf(s, disc), `${disc.topRatedPct}% for top-rated guests x the share of bookings from them`);
const st = params.stages && params.stages.get((params.roomListing || [])[ri]);
const newPct = newListingPctOf(s);
if (stage === 'new' && st && bookedOn < st.newUntil) cut('newListing', 'New-listing promotion', newPct, `until the listing leaves the new stage, about ${dayStr(st.newUntil)}`);
if (!(sr && (sr.reason === 'infill' || sr.reason === 'short-notice'))) cut('void', extraLabel, Math.min(0.9, Math.max(0, Number(extraPct) || 0) / 100), `${Number(extraPct) || 0}% off this night`);
return { date: day, weekend: we, steps, listPrice, factor, price: v, lead };
}
const driftKit = { lambdaFor, demandFor, asksFor, availabilityOf, leadCdf, leadFor, basePrice, roomIndexOf, dayNum, dayStr, dowOf, monthOf };
export { marketRiseAt, PRICE_OPTS, PRICE_OPTS_V937, receivedCleaningFees, setRateAt, demandAt, voidCutFor, voidMin1, voidGridOf, channelKeep, autoDemandFrom, autoDemandFor, AUTO_DEMAND_K, V9_FLAGS, V9_DEFAULTS, setV9Flags, fitElasticity, marketRhoOf, basketAt, shrinkRoomFits, driftKit, buildContext, calibrate, evaluate, sensitivity, makeProjection, projectVoids, optimiseVoid, defaultProjectionEnd, rawNightlyRate, stepPct, discountsOf, selfTest, MODEL_VERSION, demandFactorOf, listingStages, stageAt, priceTrace, nightBreakdown, seasonPrice, eventOccurrences, eventFactorsAt, eventHistoryCheck, EVENT_MAX_NIGHTS, EVENT_OFFSET_DAYS };
