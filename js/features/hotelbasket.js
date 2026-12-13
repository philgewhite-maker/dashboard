// Hotel reference prices (PRICING-PLAN.md phase 6, section F).
//
// Two baskets of named hotels near SE1 are sampled weekly through the NAS page renderer (home-agent `page.render`,
// via js/homeagent.js) for stays 7/30/60/90/180/270/350 days ahead, a weekday night (Wed) and a weekend night (Sat)
// each. Every attempt is stored in data.hotelPrices (blankHotelPrice in state.js), failures included, so a hotel that
// stops working is visible rather than silently missing. basketReference(room, date) turns the latest samples into one
// reference price for a date (median across hotels, interpolated between sample dates); it is NOT used by the booking
// model yet (that is a later model change).
//
// Assumption for every hotel: 1 night, 1 room, 2 adults, cheapest bookable room type for the dates (the lowest "from"
// price, which for the chains is a non-flexible/saver rate). Price is the per-night total in GBP as shown. How each
// hotel's extraction was proved (16 Nov 2026, through the claude-test channel) is in the HOTELS table below.
import { data, queueSave, blankHotelPrice } from '../state.js';
import { escapeHtml, todayStr, dateStrAdd } from '../utils.js';
import { isConfigured } from '../sync/selfhost.js';
import { run, agentHeartbeat } from '../homeagent.js';
import { eventDatesBetween } from '../eventcalendar.js';

const OFFSETS = [7, 30, 60, 90, 180, 270, 350];
const WEEKDAY_DOW = 3; // Wednesday
const WEEKEND_DOW = 6; // Saturday
const WEEKLY_MS = 7 * 86400000;
const ATTEMPT_GAP_MS = 20 * 3600000; // at most one automatic attempt a day
const RENDER_GAP_MS = 6000; // pause between one hotel page and the next
const CONCURRENCY = 2;
const KEEP_DAYS = 120;
const FAR_AHEAD_DAYS = 150; // beyond this, hotels often show placeholder rack rates
const RENDER_TIMEOUT_MS = 120000;
const ATTEMPT_KEY = 'hotelBasketLastAttempt';

const pad = (n) => String(n).padStart(2, '0');
const parts = (iso) => { const [y, m, d] = iso.split('-').map(Number); return { y, m, d }; };
const money0 = (n) => `£${Math.round(n).toLocaleString('en-GB')}`;
const dow = (iso) => new Date(`${iso}T00:00:00`).getDay();
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 86400000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayOf = (iso) => String(iso || '').slice(0, 10);

const PREMIER = 'https://www.premierinn.com/gb/en/hotels/england/greater-london/london';
const premierUrl = (slug) => (ci) => { const p = parts(ci); return `${PREMIER}/${slug}.html?ARRdd=${pad(p.d)}&ARRmm=${pad(p.m)}&ARRyyyy=${p.y}&NIGHTS=1&ROOMS=1&ADULT1=2&CHILD1=0&COT1=0&INTTYP1=DB`; };
// Premier Inn hotel page: every rate is a `data-testid="pence-price-integer"` span (the £ is a separate span). The
// cheapest of them is the "from" price (the non-refundable Standard rate of the cheapest room).
const PREMIER_EXTRACT = [String.raw`data-testid="pence-price-integer"[^>]*>\d+<`];
function parsePremier(html) {
const prices = [...html.matchAll(/data-testid="pence-price-integer"[^>]*>(\d+)</g)].map((m) => Number(m[1]));
return prices.length ? Math.min(...prices) : null;
}

// Booking.com hotel pages (used where the hotel's own site is blocked). Proved 16 Nov 2026 through claude-test, 30 and 90
// days ahead. NOTE: Booking.com prices include taxes and charges and may differ from the hotel's own rate. The room-list
// table has one `<tr data-block-id=... data-hotel-rounded-price="N">` per rate (whole GBP, 1 night, 2 adults, taxes
// included). Genius-only rows (the page says "Sign in for this members-only price") are NOT the public price: for those
// the row's `data-strikethrough-value` is the public price, so that is read instead. A page with no room rows (sold out
// for the dates) gives no match, so parse returns null. Both patterns use a bounded look-ahead inside the row, so only
// the short attribute is returned (the agent caps each match at 300 characters).
const BOOKING_EXTRACT = [
String.raw`data-hotel-rounded-price="\d+"(?!(?:(?!<tr |</table>)[\s\S]){0,40000}?members-only price)`,
String.raw`data-strikethrough-value="\d+(?:\.\d+)?"(?=(?:(?!<tr |</table>)[\s\S]){0,40000}?members-only price)`,
];
const bookingUrl = (slug) => (ci) => `https://www.booking.com/hotel/gb/${slug}.en-gb.html?checkin=${ci}&checkout=${dateStrAdd(ci, 1)}&group_adults=2&no_rooms=1&group_children=0&selected_currency=GBP`;
function parseBooking(html) {
const prices = [...html.matchAll(/data-(?:hotel-rounded-price|strikethrough-value)="(\d+(?:\.\d+)?)"/g)].map((m) => Math.round(Number(m[1])));
return prices.length ? Math.min(...prices) : null;
}

// basket: 'double' = budget (the Double), 'ensuite' = mid-scale (the en-suites).
// status 'blocked' = proven NOT to work (so not guessed at): the sampler skips it and it counts as a failure for the
// "two failed" fallback.
const HOTELS = [
{
id: 'travelodge-bermondsey', name: 'Travelodge London Bermondsey', basket: 'double', home: 'https://www.travelodge.co.uk/hotels/705/London-Bermondsey-hotel',
// Hotel id 705 / code GB2060 (from travelodge.co.uk/sitemap-general.xml). The /ocb/ booking URL honours dates and goes
// straight to a basket with the default cheapest Saver double/twin; the page carries `'basketRoomPrice': '119.99'`.
url: (ci) => { const p = parts(ci); const n = parts(dateStrAdd(ci, 1)); return `https://www.travelodge.co.uk/ocb/GB2060?checkIn=${pad(p.d)}/${pad(p.m)}/${p.y}&checkOut=${pad(n.d)}/${pad(n.m)}/${n.y}&rooms%5B0%5D%5Badults%5D=2`; },
extract: [String.raw`'basketRoomPrice':\s*'\d+(?:\.\d+)?'`],
parse: (html) => { const m = html.match(/'basketRoomPrice':\s*'(\d+(?:\.\d+)?)'/); return m ? Number(m[1]) : null; },
},
{
id: 'premierinn-tower-bridge', name: 'Premier Inn London Tower Bridge', basket: 'double', home: `${PREMIER}/london-tower-bridge.html`,
url: premierUrl('london-tower-bridge'), extract: PREMIER_EXTRACT, parse: parsePremier,
},
{
id: 'premierinn-southwark-borough', name: 'Premier Inn London Southwark (Borough High St)', basket: 'double', home: `${PREMIER}/london-southwark-borough-high-st.html`,
url: premierUrl('london-southwark-borough-high-st'), extract: PREMIER_EXTRACT, parse: parsePremier,
},
{
id: 'premierinn-southwark-bankside', name: 'Premier Inn London Southwark (Bankside)', basket: 'double', home: `${PREMIER}/london-southwark-bankside.html`,
url: premierUrl('london-southwark-bankside'), extract: PREMIER_EXTRACT, parse: parsePremier,
},
{
id: 'bermondsey-square', name: 'The Bermondsey Square Hotel', basket: 'ensuite', home: 'https://www.bermondseysquarehotel.co.uk/',
// Avvio booking engine behind the hotel's own site (URL shape from its booking-panel-v2.js). The page lists every room
// with a 7-day strip of nightly prices, "16 Dec 2026 &nbsp; GBP211"; the cheapest room's price for the arrival date is
// the minimum of the matches for that date.
url: (ci) => { const p = parts(ci); return `https://secure.bermondseysquarehotel.co.uk/convert/site/Bermondsey%20Square%20Hotel%20London/en/results.php?av=search&checkin=${p.y}-${p.m}-${p.d}&nights=1`; },
extract: [String.raw`\d{1,2} [A-Z][a-z]{2,3} \d{4}(?:\s|&nbsp;)*GBP\d+(?:\.\d+)?`],
parse: (html, ci) => {
const p = parts(ci);
const mon = new Date(`${ci}T00:00:00`).toLocaleDateString('en-GB', { month: 'short' });
const re = new RegExp(`(?<!\\d)${p.d} ${mon} ${p.y}(?:\\s|&nbsp;)*GBP(\\d+(?:\\.\\d+)?)`, 'g');
const prices = [...html.matchAll(re)].map((m) => Number(m[1]));
return prices.length ? Math.min(...prices) : null;
},
},
{
id: 'london-bridge-hotel', name: 'London Bridge Hotel', basket: 'ensuite', home: 'https://www.londonbridgehotel.com/',
// Source: Booking.com (its prices include taxes and charges and may differ from the hotel's own rate). Blocked on the hotel's own site because: Its booking engine (bookings.londonbridgehotel.com) renders a date picker that ignored the date parameters tried, so no per-night price could be read.
url: bookingUrl('londonbridgehotel'), extract: BOOKING_EXTRACT, parse: parseBooking,
},
{
id: 'residence-inn-london-bridge', name: 'Residence Inn by Marriott London Bridge', basket: 'ensuite', home: 'https://www.marriott.com/en-gb/hotels/lonri-residence-inn-london-bridge/overview/',
// Source: Booking.com (its prices include taxes and charges and may differ from the hotel's own rate). Blocked on the hotel's own site because: marriott.com reservation pages answer Access Denied to the renderer; the hotel pages render but show no prices.
url: bookingUrl('residence-inn-by-marriott-london-bridge'), extract: BOOKING_EXTRACT, parse: parseBooking,
},
{
id: 'residence-inn-london-tower-bridge', name: 'Residence Inn by Marriott London Tower Bridge', basket: 'ensuite', home: 'https://www.marriott.com/en-gb/hotels/lonbd-residence-inn-london-tower-bridge/overview/',
// Source: Booking.com (its prices include taxes and charges and may differ from the hotel's own rate). Blocked on the hotel's own site because: Same Marriott block as the London Bridge Residence Inn (property code LONBD).
url: bookingUrl('residence-inn-tower-bridge'), extract: BOOKING_EXTRACT, parse: parseBooking,
},
{
id: 'locke-bermonds', name: 'Bermonds Locke', basket: 'ensuite', home: 'https://www.lockeliving.com/en/london/bermonds-locke/your-stay/city-studio',
// Checked 16 Nov 2026 through claude-test. Locke books through Mews (property/configuration id
// fff9828e-f506-45c8-837a-ab51009c36f7); app.mews.com/distributor/<id>?mewsStart=YYYY-MM-DD&mewsEnd=YYYY-MM-DD&mewsAdultCount=2
// honours the dates, but the booking app draws itself into a same-origin iframe written with document.write, which the
// renderer's page serialisation leaves out (body is an empty iframe + cookie banner, no price text), and the prices
// come from a POST GraphQL API (booking-engine.services.mews.com/graphql) that page.render/page.fetch cannot call. The
// lockeliving.com room page itself carries no dated price. Revisit if the renderer can read child frames.
// Source: Booking.com (its prices include taxes and charges and may differ from the hotel's own rate). Blocked on the hotel's own site because: Locke books through Mews, whose booking app renders inside an iframe the page renderer does not capture, and the prices come from a POST-only API, so no dated nightly price can be read.
url: bookingUrl('bermonds-locke'), extract: BOOKING_EXTRACT, parse: parseBooking,
},
];
const BASKET_TEXT = { double: 'Budget hotels nearby', ensuite: 'Mid-scale hotels nearby' };
const hotelById = (id) => HOTELS.find((h) => h.id === id);
const activeHotels = () => HOTELS.filter((h) => h.status !== 'blocked');

// Which basket a room is compared with: the Double against budget hotels, the en-suites against mid-scale.
function basketOfRoom(room) {
const r = room || {};
return /double/i.test(`${r.label || ''} ${r.key || ''}`) ? 'double' : 'ensuite';
}

// ---- Sample dates -------------------------------------------------------------------------------------
function nextDow(from, wanted) { let d = from; while (dow(d) !== wanted) d = dateStrAdd(d, 1); return d; }
function samplePoints(today = todayStr()) {
const out = [];
OFFSETS.forEach((n) => {
const base = dateStrAdd(today, n);
out.push({ offset: n, checkin: nextDow(base, WEEKDAY_DOW), kind: 'weekday' });
out.push({ offset: n, checkin: nextDow(base, WEEKEND_DOW), kind: 'weekend' });
});
return out;
}

// Last-minute tracking: the weekly offsets almost never price the same night twice, so each run also re-prices nights
// that are now 1-14 days away and were first priced at least 20 days before (the 30- and 60-day samples). Capped per
// hotel to keep the NAS load modest. The "Last-minute" view compares each night's later prices with its first.
const TRACK_WINDOW_DAYS = 14;
const TRACK_MIN_FIRST_AHEAD = 20;
const TRACK_MAX_PER_HOTEL = 6;
function trackingPoints(hotelId, today = todayStr(), skip = new Set()) {
const rows = (data.hotelPrices || []).filter((r) => r.hotel === hotelId);
const sampledToday = new Set(rows.filter((r) => dayOf(r.sampledAt) === today).map((r) => r.checkin));
const due = new Set();
rows.forEach((r) => {
if (!r.ok) return;
const away = daysBetween(today, r.checkin);
if (away < 1 || away > TRACK_WINDOW_DAYS) return;
if (daysBetween(dayOf(r.sampledAt), r.checkin) < TRACK_MIN_FIRST_AHEAD) return;
due.add(r.checkin);
});
return [...due].filter((ci) => !sampledToday.has(ci) && !skip.has(ci)).sort().slice(0, TRACK_MAX_PER_HOTEL)
.map((ci) => ({ offset: 'track', checkin: ci, kind: dow(ci) === WEEKEND_DOW ? 'weekend' : 'weekday' }));
}

// ---- Store ---------------------------------------------------------------------------------------------
function storeSample(rec) {
if (!Array.isArray(data.hotelPrices)) data.hotelPrices = [];
const i = data.hotelPrices.findIndex((r) => r.id === rec.id);
if (i >= 0) data.hotelPrices[i] = rec; else data.hotelPrices.push(rec);
}
function prune() {
const cut = dateStrAdd(todayStr(), -KEEP_DAYS);
data.hotelPrices = (data.hotelPrices || []).filter((r) => r.checkin >= cut && hotelById(r.hotel));
}
const lastSampledAt = () => (data.hotelPrices || []).reduce((m, r) => (r.sampledAt > m ? r.sampledAt : m), '');

// The newest attempt for each hotel + check-in date.
function latestSamples() {
const best = new Map();
(data.hotelPrices || []).forEach((r) => { const k = `${r.hotel}|${r.checkin}`; const b = best.get(k); if (!b || r.sampledAt > b.sampledAt) best.set(k, r); });
return [...best.values()];
}

// ---- Sampling run ----------------------------------------------------------------------------------------
let running = false;
let progress = '';
const listeners = new Set();
const notify = () => listeners.forEach((f) => { try { f(); } catch (e) { /* a panel that is gone */ } });

function attemptedRecently() { try { const t = Number(localStorage.getItem(ATTEMPT_KEY)); return !!t && Date.now() - t < ATTEMPT_GAP_MS; } catch (e) { return false; } }
function markAttempt() { try { localStorage.setItem(ATTEMPT_KEY, String(Date.now())); } catch (e) { /* private window */ } }

async function sampleOne(hotel, point, sampledAt) {
const rec = blankHotelPrice({ id: `${hotel.id}:${point.checkin}:${dayOf(sampledAt)}`, hotel: hotel.id, basket: hotel.basket, checkin: point.checkin, sampledAt });
// `extract` (agent 1.16+): only the matching snippets come back, never the ~0.8 MB page, which would otherwise sit in
// commands.php's single queue file for a day (84 pages a run). sampleNow refuses to run on an older agent.
const res = await run('page.render', { urls: [hotel.url(point.checkin)], extract: hotel.extract || [], ...(hotel.frames ? { frames: true } : {}) }, { timeoutMs: RENDER_TIMEOUT_MS });
const page = ((res && res.pages) || [])[0];
if (!page || page.error || !Array.isArray(page.matches)) { rec.error = (page && page.error) || 'the renderer returned no page'; return rec; }
if (/Access Denied/i.test(page.title || '')) { rec.error = 'the hotel site refused the renderer (Access Denied)'; return rec; }
const price = hotel.parse(page.matches.join(' | '), point.checkin);
if (price == null || !(price > 0)) { rec.error = 'no price on the page (sold out for that night, or the page layout changed)'; return rec; }
rec.price = price; rec.ok = true;
return rec;
}

// Sample every active hotel at every point. Two pages in flight at most, a pause after each, and a hard stop if the agent
// itself is unreachable (nothing is stored for that: a dead agent is not a hotel failing).
async function sampleNow() {
if (running) return { skipped: 'already running' };
if (!(await isConfigured())) return { error: 'Live sync is not set up, so the home agent cannot be reached.' };
running = true; progress = 'Checking the home agent…'; notify();
markAttempt();
try {
const beat = await agentHeartbeat();
if (!beat) return { error: 'The home agent has not been seen recently, so nothing was sampled.' };
const [maj, min] = String(beat.version || '0').split('.').map(Number);
// 1.17 only if an active hotel reads inside iframes (`frames: true`); every other hotel still needs just 1.16.
const needMin = activeHotels().some((h) => h.frames) ? 17 : 16;
if (!(maj > 1 || (maj === 1 && min >= needMin))) return { error: `The home agent is version ${beat.version || 'unknown'}; hotel sampling needs 1.${needMin} (${needMin >= 17 ? 'it reads prices inside iframes and sends back only the prices' : 'it sends back only the prices, not whole pages'}). Update the agent on the NAS.` };
const sampledAt = new Date().toISOString();
const points = samplePoints();
const jobs = [];
activeHotels().forEach((h) => points.forEach((p) => jobs.push([h, p])));
const regular = new Set(points.map((p) => p.checkin));
activeHotels().forEach((h) => trackingPoints(h.id, todayStr(), regular).forEach((p) => jobs.push([h, p])));
const total = jobs.length;
let done = 0; let okCount = 0; let fatal = null;
const worker = async () => {
while (jobs.length && !fatal) {
const [h, p] = jobs.shift();
try {
const rec = await sampleOne(h, p, sampledAt);
storeSample(rec); if (rec.ok) okCount++;
} catch (err) { fatal = err; return; }
done++; progress = `Sampling hotel prices… ${done} of ${total}`; notify();
queueSave();
await sleep(RENDER_GAP_MS);
}
};
await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => sleep(i * 2000).then(worker)));
prune(); queueSave();
if (fatal) return { error: `Stopped after ${done} pages: ${fatal.message || fatal}`, done, okCount };
return { done, okCount };
} catch (err) {
return { error: err.message || String(err) };
} finally {
running = false; progress = ''; notify();
}
}

// Weekly: when the newest sample is over 7 days old (or there is none), the agent is configured, and no attempt has been
// made in the last day.
async function maybeSample() {
if (running || attemptedRecently()) return;
const last = lastSampledAt();
if (last && Date.now() - new Date(last).getTime() < WEEKLY_MS) return;
if (!(await isConfigured())) return;
await sampleNow();
}
let started = false;
function initHotelBasket() {
if (started) return;
started = true;
setTimeout(() => { maybeSample().catch((err) => console.error('Hotel basket sampling failed:', err)); }, 30000);
}

// ---- Reference price -------------------------------------------------------------------------------------
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const isWeekendNight = (iso) => dow(iso) === 5 || dow(iso) === 6; // Fri, Sat nights

// One hotel's price for `date`: its samples of the same kind of night (weekend or weekday), linearly interpolated by
// date between the two sample dates either side; outside the sampled range the nearest sample stands (extrapolated).
function hotelPriceAt(samples, date) {
const wk = isWeekendNight(date);
const pts = samples.filter((s) => isWeekendNight(s.checkin) === wk).sort((a, b) => (a.checkin < b.checkin ? -1 : 1));
if (!pts.length) return null;
const exact = pts.find((p) => p.checkin === date);
if (exact) return { price: exact.price, extrapolated: false };
const before = [...pts].reverse().find((p) => p.checkin < date);
const after = pts.find((p) => p.checkin > date);
if (before && after) {
const t = daysBetween(before.checkin, date) / daysBetween(before.checkin, after.checkin);
return { price: before.price + (after.price - before.price) * t, extrapolated: false };
}
return { price: (before || after).price, extrapolated: true };
}

// The reference for a room and night: {price, hotels:[{id,name,price}], farAhead, extrapolated, sampledAt} or null when
// fewer than 2 hotels of its basket have a price (then the caller shows "hotel prices unavailable" and carries on).
// `room` is {key,label}, or a basket name ('double' | 'ensuite').
function basketReference(room, date) {
const basket = typeof room === 'string' && BASKET_TEXT[room] ? room : basketOfRoom(typeof room === 'string' ? { key: room } : room);
const today = todayStr();
const ok = latestSamples().filter((s) => s.ok && s.basket === basket && s.price > 0 && s.checkin >= today);
const perHotel = [];
HOTELS.filter((h) => h.basket === basket && h.status !== 'blocked').forEach((h) => {
const at = hotelPriceAt(ok.filter((s) => s.hotel === h.id), date);
if (at) perHotel.push({ id: h.id, name: h.name, price: at.price, extrapolated: at.extrapolated });
});
if (perHotel.length < 2) return null;
const sampledAt = ok.reduce((m, s) => (s.sampledAt > m ? s.sampledAt : m), '');
return {
basket, price: median(perHotel.map((h) => h.price)), hotels: perHotel,
farAhead: daysBetween(today, date) >= FAR_AHEAD_DAYS, extrapolated: perHotel.some((h) => h.extrapolated), sampledAt,
};
}

// The basket has no usable reference because fewer than 2 of its hotels have a price (blocked, failing, or never sampled).
function basketStatus(basket) {
const hs = HOTELS.filter((h) => h.basket === basket);
const sampled = (data.hotelPrices || []).some((r) => r.basket === basket);
const today = todayStr();
const latest = latestSamples();
const withPrice = hs.filter((h) => latest.some((s) => s.hotel === h.id && s.ok && s.checkin >= today));
return { hotels: hs.length, withPrice: withPrice.length, sampled, unavailable: withPrice.length < 2 };
}

// ---- Text for the price breakdown ----------------------------------------------------------------------------
// "Budget hotels nearby: £134 (Double is 82% of that)". `ours` is the room's current asking price for that night.
function referenceLine(room, date, ours) {
const basket = basketOfRoom(room);
const ref = basketReference(room, date);
if (!ref) return basketStatus(basket).sampled ? 'hotel prices unavailable' : 'hotel prices not sampled yet';
const pct = ours > 0 ? ` (${room.label || 'This room'} is ${Math.round((ours / ref.price) * 100)}% of that)` : '';
const caveat = ref.farAhead ? ' Far-ahead hotel rates are often placeholder rack rates.' : '';
const extra = ref.extrapolated ? ' Beyond the sampled dates: nearest sample used.' : '';
return `${BASKET_TEXT[basket]}: ${money0(ref.price)}${pct}. Median of ${ref.hotels.length} hotels.${caveat}${extra}`;
}

// ---- Price by stay date ----------------------------------------------------------------------------------
// One row per sampled stay date, one column per hotel: the latest price, linked to that hotel's own page for that
// date, coloured against the hotel's own median so cheap and dear nights stand out. Where a date was sampled more than
// once, the cell's second line shows how the price moved as the date got closer (oldest sample -> latest).
function byDateHtml() {
const today = todayStr();
const hs = HOTELS.filter((h) => h.status !== 'blocked');
const all = (data.hotelPrices || []).filter((r) => r.ok && r.price > 0 && r.checkin >= today);
const dates = [...new Set(all.map((r) => r.checkin))].sort();
const shown = hs.filter((h) => all.some((r) => r.hotel === h.id));
if (!dates.length) return '<div class="settings-note">No prices sampled for upcoming dates yet.</div>';
const median = (a) => { const b = [...a].sort((x, y) => x - y); const m = Math.floor(b.length / 2); return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const med = new Map(hs.map((h) => { const ps = latestSamples().filter((r) => r.hotel === h.id && r.ok && r.price > 0 && r.checkin >= today).map((r) => r.price); return [h.id, ps.length ? median(ps) : null]; }));
const fmtD = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: '2-digit' });
const ahead = (r) => daysBetween(dayOf(r.sampledAt), r.checkin);
const rows = dates.map((ci) => {
const cells = shown.map((h) => {
const hist = all.filter((r) => r.hotel === h.id && r.checkin === ci).sort((a, b) => (a.sampledAt < b.sampledAt ? -1 : 1));
if (!hist.length) return '<td class="hb-cell">–</td>';
const last = hist[hist.length - 1];
const m = med.get(h.id);
const cls = m ? (last.price <= m * 0.85 ? ' hb-cheap' : last.price >= m * 1.15 ? ' hb-dear' : '') : '';
let url = h.home; try { url = h.url(ci); } catch (e) { /* home page */ }
const moved = hist.length > 1 ? `<div class="hb-moved">${hist.map((r) => `${money0(r.price)} <small>${ahead(r)}d</small>`).join(' → ')}</div>` : '';
return `<td class="hb-cell${cls}" title="Sampled ${escapeHtml(dayOf(last.sampledAt))}, ${ahead(last)} days before the stay"><a href="${escapeHtml(url)}" target="_blank" rel="noopener">${money0(last.price)}</a> <small>${ahead(last)}d ahead</small>${moved}</td>`;
}).join('');
return `<tr><td>${escapeHtml(fmtD(ci))}</td><td class="hb-cell">${daysBetween(today, ci)}</td>${cells}</tr>`;
}).join('');
return `<details class="hb-bydate" open><summary>Price by stay date</summary>
<div class="settings-note">Latest price per night for 2 adults, cheapest room. Green is 15%+ below that hotel's usual (its median), red 15%+ above. "6d ahead" is how far before the stay it was sampled; where a date was sampled more than once, the line under it shows the price as the date got closer. Click a price to open that hotel for that night.</div>
<div class="pb-table-wrap"><table class="pb-table"><thead><tr><th>Stay night</th><th>Days away</th>${shown.map((h) => `<th>${escapeHtml(h.name.replace(/^(Travelodge|Premier Inn) London /, '$1 '))}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
</details>`;
}

// ---- What hotel prices tell us ------------------------------------------------------------------------------
// Three readings of data.hotelPrices: seasonality (median by stay month, Wed vs Sat), last-minute (how a night's price
// moves between its first sample and later ones) and spikes (nights well above their month's usual, matched against the
// booking evaluator's named events). Inline SVG, coloured from the theme tokens.
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymText = (ym) => `${MONTH_SHORT[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
const nightKind = (iso) => (dow(iso) === WEEKEND_DOW || dow(iso) === 5 ? 'weekend' : 'weekday');
const aheadOf = (r) => daysBetween(dayOf(r.sampledAt), r.checkin);
const svgEsc = (t) => escapeHtml(String(t));
const LM_BUCKETS = [60, 30, 14, 7, 3, 1];
const lmBucket = (d) => (d <= 1 ? 1 : d <= 3 ? 3 : d <= 7 ? 7 : d <= 14 ? 14 : d <= 30 ? 30 : 60);
const LM_MIN_PAIRS = 5;

function seasonalityHtml(basket) {
const rows = latestSamples().filter((r) => r.ok && r.price > 0 && r.basket === basket);
if (!rows.length) return '';
const groups = new Map(); // ym -> {weekday:{hotel->[prices]}, weekend:…, n, far}
rows.forEach((r) => {
const ym = r.checkin.slice(0, 7);
if (!groups.has(ym)) groups.set(ym, { weekday: new Map(), weekend: new Map(), n: 0, far: 0 });
const g = groups.get(ym); const k = nightKind(r.checkin);
if (!g[k].has(r.hotel)) g[k].set(r.hotel, []);
g[k].get(r.hotel).push(r.price); g.n++; if (aheadOf(r) > FAR_AHEAD_DAYS) g.far++;
});
const months = [...groups.keys()].sort();
const val = (g, k) => (g[k].size ? median([...g[k].values()].map((ps) => median(ps))) : null);
const series = months.map((ym) => { const g = groups.get(ym); return { ym, wd: val(g, 'weekday'), we: val(g, 'weekend'), n: g.n, far: g.far * 2 > g.n }; });
const max = Math.max(...series.flatMap((x) => [x.wd || 0, x.we || 0]));
const step = max > 400 ? 100 : max > 200 ? 50 : 25;
const top = Math.ceil((max * 1.12) / step) * step || step;
const W = Math.max(320, 40 + months.length * 56); const H = 190; const L = 40; const B = 34; const T = 18;
const plotH = H - T - B; const slot = (W - L - 8) / months.length; const bw = Math.min(18, slot / 2 - 4);
const y = (v) => T + plotH - (v / top) * plotH;
const ticks = []; for (let v = 0; v <= top; v += step) ticks.push(v);
const grid = ticks.map((v) => `<line x1="${L}" x2="${W - 4}" y1="${y(v)}" y2="${y(v)}" class="hi-grid"/><text x="${L - 4}" y="${y(v) + 3}" class="hi-axis" text-anchor="end">£${v}</text>`).join('');
const bars = series.map((x, i) => {
const cx = L + slot * i + slot / 2;
const bar = (v, dx, cls, label) => (v == null ? '' : `<rect x="${cx + dx}" y="${y(v)}" width="${bw}" height="${Math.max(0, T + plotH - y(v))}" rx="2" class="${cls}${x.far ? ' hi-far' : ''}"${x.far ? ` style="fill:url(#hi-hatch-${basket})"` : ''}><title>${svgEsc(`${ymText(x.ym)} ${label}: ${money0(v)} median${x.far ? ' (mostly far-ahead rack rates)' : ''}`)}</title></rect><text x="${cx + dx + bw / 2}" y="${y(v) - 3}" class="hi-label" text-anchor="middle">${Math.round(v)}</text>`);
return `${bar(x.wd, -bw - 1, 'hi-wd', 'Wed nights')}${bar(x.we, 1, 'hi-we', 'Sat nights')}<text x="${cx}" y="${H - B + 14}" class="hi-axis" text-anchor="middle">${svgEsc(ymText(x.ym))}</text><text x="${cx}" y="${H - B + 26}" class="hi-axis hi-n" text-anchor="middle">n=${x.n}</text>`;
}).join('');
const anyFar = series.some((x) => x.far);
return `<div class="hi-block"><div class="hi-h">${escapeHtml(BASKET_TEXT[basket])}: price by month</div>
<div class="hi-legend"><span><i class="hi-sw hi-wd"></i>Wednesday night</span><span><i class="hi-sw hi-we"></i>Saturday night</span>${anyFar ? '<span><i class="hi-sw hi-wd hi-far"></i>faded: mostly sampled 150+ days ahead, often placeholder rack rates</span>' : ''}</div>
<div class="hi-chart"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${svgEsc(`${BASKET_TEXT[basket]}: median nightly price by month, Wednesday and Saturday`)}"><defs><pattern id="hi-hatch-${basket}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="5" class="hi-hatch"/></pattern></defs>${grid}${bars}</svg></div>
<div class="settings-note" style="margin:2px 0 0;">Median of each hotel's latest price per night, then the median across hotels. n = nights sampled that month.</div></div>`;
}

function lastMinuteData() {
const byNight = new Map();
(data.hotelPrices || []).filter((r) => r.ok && r.price > 0).forEach((r) => {
const k = `${r.hotel}|${r.checkin}`;
if (!byNight.has(k)) byNight.set(k, []);
byNight.get(k).push(r);
});
const pairs = []; // {bucket, pct}
byNight.forEach((rs) => {
if (rs.length < 2) return;
rs.sort((a, b) => aheadOf(b) - aheadOf(a));
const first = rs[0];
rs.slice(1).forEach((r) => { if (aheadOf(first) - aheadOf(r) >= 3) pairs.push({ bucket: lmBucket(aheadOf(r)), pct: ((r.price - first.price) / first.price) * 100, from: aheadOf(first) }); });
});
return pairs;
}
function lastMinuteHtml() {
const pairs = lastMinuteData();
if (pairs.length < LM_MIN_PAIRS) {
const last = lastSampledAt();
const next = last ? new Date(new Date(last).getTime() + WEEKLY_MS).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : 'the first run';
return `<div class="hi-block"><div class="hi-h">Last-minute: does the price drop as the night gets closer?</div><div class="settings-note" style="margin:0;">Not enough repeat prices yet (${pairs.length} of ${LM_MIN_PAIRS} needed). From now on each weekly run also re-prices nights that are 1–14 days away and were first priced 20+ days before. The next run (${escapeHtml(next)}) should add a first batch; expect a readable chart after two or three runs.</div></div>`;
}
const rows = LM_BUCKETS.map((b) => { const ps = pairs.filter((p) => p.bucket === b).map((p) => p.pct); return { b, n: ps.length, v: ps.length ? median(ps) : null }; }).filter((x) => x.n);
const lim = Math.max(10, Math.ceil(Math.max(...rows.map((x) => Math.abs(x.v))) / 10) * 10);
const W = Math.max(300, 60 + rows.length * 60); const H = 170; const L = 40; const T = 16; const B = 30; const plotH = H - T - B;
const y = (v) => T + plotH / 2 - (v / lim) * (plotH / 2);
const slot = (W - L - 8) / rows.length; const bw = Math.min(26, slot - 14);
const grid = [-lim, 0, lim].map((v) => `<line x1="${L}" x2="${W - 4}" y1="${y(v)}" y2="${y(v)}" class="${v === 0 ? 'hi-zero' : 'hi-grid'}"/><text x="${L - 4}" y="${y(v) + 3}" class="hi-axis" text-anchor="end">${v > 0 ? '+' : ''}${v}%</text>`).join('');
const bars = rows.map((x, i) => {
const cx = L + slot * i + slot / 2; const y0 = y(0); const y1 = y(x.v);
const cls = x.v < 0 ? 'hi-down' : 'hi-up';
return `<rect x="${cx - bw / 2}" y="${Math.min(y0, y1)}" width="${bw}" height="${Math.max(1, Math.abs(y1 - y0))}" rx="2" class="${cls}"><title>${svgEsc(`${x.b} days or less before: median ${x.v >= 0 ? '+' : ''}${x.v.toFixed(0)}% vs the first price (${x.n} comparisons)`)}</title></rect><text x="${cx}" y="${x.v < 0 ? y1 + 11 : y1 - 3}" class="hi-label" text-anchor="middle">${x.v >= 0 ? '+' : ''}${x.v.toFixed(0)}%</text><text x="${cx}" y="${H - B + 14}" class="hi-axis" text-anchor="middle">≤${x.b}d</text><text x="${cx}" y="${H - B + 25}" class="hi-axis hi-n" text-anchor="middle">n=${x.n}</text>`;
}).join('');
return `<div class="hi-block"><div class="hi-h">Last-minute: does the price drop as the night gets closer?</div>
<div class="hi-legend"><span><i class="hi-sw hi-down"></i>cheaper than when first priced</span><span><i class="hi-sw hi-up"></i>dearer</span></div>
<div class="hi-chart"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Median change in hotel price compared with the first price, by days before the night">${grid}${bars}</svg></div>
<div class="settings-note" style="margin:2px 0 0;">Each night priced more than once: its later price against its first (usually 30 or 60 days before). Median across hotels and nights; n = comparisons.</div></div>`;
}

function spikesHtml() {
const rows = latestSamples().filter((r) => r.ok && r.price > 0);
if (!rows.length) return '';
// Each hotel against its own usual (hotels differ too much to share one): its median for that month and night type,
// or, with fewer than 3 such nights that month, its median for that night type over every sampled date.
const group = (keyFn) => { const g = new Map(); rows.forEach((r) => { const k = keyFn(r); if (!g.has(k)) g.set(k, []); g.get(k).push(r.price); }); return g; };
const byMonth = group((r) => `${r.hotel}|${r.checkin.slice(0, 7)}|${nightKind(r.checkin)}`);
const byKind = group((r) => `${r.hotel}|${nightKind(r.checkin)}`);
const usualOf = (r) => { const m = byMonth.get(`${r.hotel}|${r.checkin.slice(0, 7)}|${nightKind(r.checkin)}`) || []; return m.length >= 3 ? median(m) : median(byKind.get(`${r.hotel}|${nightKind(r.checkin)}`) || [r.price]); };
const nights = new Map(); // checkin -> [{h, price, pct}]
rows.forEach((r) => {
const m = usualOf(r);
if (!m || r.price < m * 1.25) return;
if (!nights.has(r.checkin)) nights.set(r.checkin, []);
nights.get(r.checkin).push({ h: hotelById(r.hotel), price: r.price, pct: Math.round((r.price / m - 1) * 100) });
});
const list = [...nights.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
const events = ((data.prefs && data.prefs.bookingEvaluator && data.prefs.bookingEvaluator.events) || []);
let eventNightsOn = () => [];
if (list.length && events.length) {
const occ = eventDatesBetween(events, dateStrAdd(list[0][0], -7), dateStrAdd(list[list.length - 1][0], 1));
eventNightsOn = (d) => occ.filter((o) => o.first <= d && d < o.checkout);
}
const fmt = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: '2-digit' });
const body = list.length ? list.map(([ci, hs]) => {
const ev = eventNightsOn(ci);
const why = ev.length ? `<span class="hi-ev">${ev.map((o) => escapeHtml(o.name) + (o.status === 'estimated' ? ' (estimated date)' : '')).join(', ')}</span>` : '<span class="hi-unexp">unexplained spike: worth checking</span>';
const prices = hs.filter((x) => x.h).map((x) => { let url = x.h.home; try { url = x.h.url(ci); } catch (e) { /* home page */ } return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener" title="${escapeHtml(x.h.name)}">${escapeHtml(x.h.name.replace(/^(Travelodge|Premier Inn) London /, '$1 '))} ${money0(x.price)} <small>+${x.pct}%</small></a>`; }).join(' · ');
return `<tr><td>${escapeHtml(fmt(ci))}</td><td class="hb-cell">${hs.length}</td><td>${why}</td><td class="hi-prices">${prices}</td></tr>`;
}).join('') : '';
return `<div class="hi-block"><div class="hi-h">Events and spikes</div>
${list.length ? `<div class="settings-note" style="margin:0 0 4px;">Nights where a hotel is 25%+ above its own usual for that month and night of the week (Wed or Fri/Sat), checked against your named events in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#booking-evaluator-settings">Settings → Booking evaluator</span>.</div>
<div class="pb-table-wrap"><table class="pb-table"><thead><tr><th>Night</th><th>Hotels</th><th>Why</th><th>Prices (vs usual)</th></tr></thead><tbody>${body}</tbody></table></div>` : '<div class="settings-note" style="margin:0;">No night is 25%+ above its month\'s usual: no spikes in the sampled dates.</div>'}</div>`;
}

function insightsHtml() {
const baskets = ['double', 'ensuite'].filter((b) => (data.hotelPrices || []).some((r) => r.ok && r.basket === b));
if (!baskets.length) return '';
return `<details class="hi-insights" open><summary>What hotel prices tell us</summary>
<div class="settings-note" style="margin:0 0 6px;">Every price here is for 2 adults in the cheapest room. A hotel's 1-adult price can be lower (Travelodge, for one, often charges less for 1 adult), so compare like with like.</div>
${baskets.map(seasonalityHtml).join('')}${lastMinuteHtml()}${spikesHtml()}
</details>`;
}

// ---- Panel (shown inside the price breakdown) ------------------------------------------------------------------
function panelHtml() {
const today = todayStr();
const latest = latestSamples();
const rows = HOTELS.map((h) => {
const mine = latest.filter((s) => s.hotel === h.id && s.checkin >= today);
const okS = mine.filter((s) => s.ok).sort((a, b) => (a.checkin < b.checkin ? -1 : 1));
const lastErr = mine.filter((s) => !s.ok).sort((a, b) => (a.sampledAt < b.sampledAt ? 1 : -1))[0];
let state;
if (h.status === 'blocked') state = `<span class="settings-note" style="margin:0;">not sampled: ${escapeHtml(h.blockedReason)}</span>`;
else if (!mine.length) state = '<span class="settings-note" style="margin:0;">not sampled yet</span>';
else state = `${okS.length} of ${mine.length} dates priced${okS.length ? `, nearest ${money0(okS[0].price)} on ${new Date(`${okS[0].checkin}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}${lastErr ? `<span class="settings-note" style="margin:0;"> · latest failure: ${escapeHtml(lastErr.error)}</span>` : ''}`;
return `<tr><td><a href="${escapeHtml(h.home)}" target="_blank" rel="noopener">${escapeHtml(h.name)}</a></td><td>${h.basket === 'double' ? 'Budget (Double)' : 'Mid-scale (en-suites)'}</td><td>${state}</td></tr>`;
}).join('');
const last = lastSampledAt();
const lastTxt = last ? new Date(last).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'never';
const warn = ['double', 'ensuite'].filter((b) => { const s = basketStatus(b); return s.sampled && s.unavailable; }).map((b) => `${BASKET_TEXT[b]}: hotel prices unavailable.`).join(' ');
return `<details class="pb-hotels" id="hb-details"><summary>Hotel reference prices (last sampled ${escapeHtml(lastTxt)})</summary>
<div class="settings-note">Sampled weekly through the home agent: 1 night, 1 room, 2 adults, the cheapest bookable room, for stays 7 to 350 days ahead, a Wednesday and a Saturday night each. ${warn ? `<strong>${escapeHtml(warn)}</strong>` : ''}</div>
<div class="pb-table-wrap"><table class="pb-table"><thead><tr><th>Hotel</th><th>Basket</th><th>Latest samples</th></tr></thead><tbody>${rows}</tbody></table></div>
${insightsHtml()}
${byDateHtml()}
<div class="sync-row" style="align-items:center;flex-wrap:wrap;gap:8px;"><button type="button" class="sync-btn sm inline" id="hb-sample">Sample now</button><span class="sync-status" id="hb-status">${escapeHtml(progress)}</span></div>
</details>`;
}
function bindPanel(root, onChange) {
if (!root || root.dataset.hbBound) return;
root.dataset.hbBound = '1';
const refresh = () => {
if (!root.isConnected) return;
const d = root.querySelector('#hb-details');
if (!d) return;
if (running) { const st = root.querySelector('#hb-status'); if (st) st.textContent = progress; return; } // mid-run: only the progress line moves
const open = d.open; const holder = document.createElement('div'); holder.innerHTML = panelHtml();
d.replaceWith(holder.firstElementChild); root.querySelector('#hb-details').open = open;
if (onChange) onChange();
};
listeners.add(refresh);
root.addEventListener('click', async (e) => {
const btn = e.target.closest('#hb-sample');
if (!btn) return;
btn.disabled = true;
const res = await sampleNow();
const st = root.querySelector('#hb-status');
if (st) st.textContent = res.error ? res.error : res.skipped ? 'A sampling run is already in progress.' : `Done: ${res.okCount} of ${res.done} pages priced.`;
const b2 = root.querySelector('#hb-sample'); if (b2) b2.disabled = false;
});
}

export { initHotelBasket, sampleNow, maybeSample, basketReference, basketOfRoom, basketStatus, referenceLine, samplePoints, trackingPoints, panelHtml, bindPanel, HOTELS, hotelPriceAt };
