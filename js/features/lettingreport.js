// A periodic PDF report per Airbnb listing-owner (other than you) -- written
// FOR THEM to read, not for you: what Airbnb paid in, what's theirs to
// keep, what's being held for Dad, every transaction between two dates,
// and the same two charts the live dashboard shows, scoped to just their
// own listings and matching its own colours/groupings as closely as a
// static PDF reasonably can.
//
// Presentation + layout only -- every real number comes from
// letting.js's own exported aggregation (entriesFor, shareRuleAt,
// splitAmountFor, balanceFor, nightRateFor...), nothing duplicated
// here. jsPDF is loaded lazily (see utils.js's loadJsPdf, same
// cached-promise pattern loadHeicTo already uses) -- the ~450KB
// download only happens the first time a report is actually generated.
import { data } from '../state.js';
import { loadJsPdf, escapeHtml } from '../utils.js';
import { isSignedIn, signIn, canAttemptGoogleAction, hasGmailSend } from '../sync/googleauth.js';
import { sendMessage } from '../googlemail.js';
import { connectionChipHtml, bindConnectionChips } from './connections.js';
import {
ownerKeyFor, ownerNameFor, entriesFor, nightRateFor, balanceFor, money, money0, monthRange, monthLabel, addMonths, today, isMyOwnListing, resolveColor, listingColorVar,
CAP_KEEPS_FROM, payoutDateFor, shareRuleAt, nightRateContributions,
} from './letting.js';
import { loanReportFor } from './loans.js';

// Reads a LOCAL-calendar date straight off the Date object's own
// getters (never .toISOString(), which converts through UTC first --
// confirmed live as a real bug: constructing "1 Sept, local midnight"
// and then calling .toISOString() on it rendered as 31 Aug the moment
// the device's own timezone (BST) sits ahead of UTC, a full day out).
function isoDate(d) {
return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Default period: the previous full calendar month -- the natural
// "here's what happened last month" cadence a periodic report implies.
function defaultPeriod() {
const now = new Date();
const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0);
const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
return { start: isoDate(startOfLastMonth), end: isoDate(endOfLastMonth) };
}

// Listings belonging to this owner -- the filter every chart and the
// rate-history recap both need.
function listingsFor(key) {
return (data.airbnbListings || []).filter((l) => ownerKeyFor(l) === key);
}

const STAY_KINDS = new Set(['accrual', 'earned', 'cancellation']);

// A ledger entry's own `amount` field is ALWAYS Dad's cut -- the slice
// of a stay's gross that this owner is holding for him (kind 'accrual'/
// 'earned'/'cancellation'), or a direct movement of that same running
// balance (kind 'payment'/'adjustment'). Confirmed directly against the
// manual add-row's own placeholder text ("negative for a payment to
// you" -- "you" being Phil, the one typing it in) and against live
// feedback on this report's first draft, which had this backwards: a
// NEGATIVE payment is the owner paying DAD (reduces what's held for
// him), a POSITIVE one is the reverse -- Dad handing the owner money
// directly, which is why its own fallback note already reads "Owed
// more" rather than "Paid".
function paymentSplit(entries) {
const payments = entries.filter((e) => e.kind === 'payment');
const paidToDad = -payments.filter((e) => e.amount < 0).reduce((n, e) => n + (Number(e.amount) || 0), 0);
const receivedFromDad = payments.filter((e) => e.amount > 0).reduce((n, e) => n + (Number(e.amount) || 0), 0);
return { paidToDad, receivedFromDad };
}

function periodSummary(key, start, end) {
const entries = entriesFor(key).filter((e) => e.date && e.date >= start && e.date <= end);
const stays = entries.filter((e) => STAY_KINDS.has(e.kind));
// The WHOLE Airbnb payment for each stay -- what guests actually paid,
// before any split.
const airbnbIncome = stays.reduce((n, e) => n + (Number(e.gross) || 0), 0);
// Dad's cut of that, the same figure accrueLettings() wrote onto each
// entry's own `amount` field.
const dadsShare = stays.reduce((n, e) => n + (Number(e.amount) || 0), 0);
// What's left -- the owner's own money to keep, no further tracking
// needed on it.
// The monthly cap's own rows (reconcileMonthlyCaps, autoCap) move money
// between the two shares -- what the owner kept above the cap becomes
// Dad's -- so they belong in the split, not in "adjustments".
const capMoves = entries.filter((e) => e.autoCap).reduce((n, e) => n + (Number(e.amount) || 0), 0);
const dadsShareAll = dadsShare + capMoves;
const yourShare = airbnbIncome - dadsShareAll;
const { paidToDad, receivedFromDad } = paymentSplit(entries);
const adjustments = entries.filter((e) => e.kind === 'adjustment' && !e.autoCap).reduce((n, e) => n + (Number(e.amount) || 0), 0);
// The period's own net effect on the balance held for Dad -- every
// entry dated in the period, whatever kind -- distinct from the
// all-time running total (balanceFor, below).
const netHeldFromPeriod = entries.reduce((n, e) => n + (Number(e.amount) || 0), 0);
return { entries, stays, airbnbIncome, yourShare, dadsShare: dadsShareAll, capMoves, paidToDad, receivedFromDad, adjustments, netHeldFromPeriod, stayCount: stays.length };
}

// A human label for a transaction line when the entry itself has no
// `note` -- mirrors the exact fallback text the manual add-row already
// writes onto a new entry (letting.js), so a listed transaction never
// says something different from what that same row would show if you
// went and added it by hand.
function kindLabel(e) {
if (e.note) return e.note;
if (e.kind === 'earned') return 'Earned before tracking';
if (e.kind === 'cancellation') return 'Cancellation';
if (e.kind === 'payment') return Number(e.amount) < 0 ? 'Paid to Dad' : 'Received from Dad';
if (e.kind === 'adjustment') return 'Adjustment';
return e.kind || '';
}

// The bank-statement view read by the owner: a balance carried in from
// before the period (every dated entry earlier than `start`), then one
// line per transaction actually inside [start, end] -- split into the
// SAME columns the summary above totals (the whole Airbnb payment, the
// owner's own kept share, Dad's share) plus a running "held for Dad"
// balance -- not just the amount netted into that balance, so a
// payment in EITHER direction shows as its own line rather than only
// ever surfacing inside one aggregate figure.
function statementFor(key, start, end) {
const all = entriesFor(key).filter((e) => e.date).slice().sort((a, b) => a.date.localeCompare(b.date));
const openingBalance = all.filter((e) => e.date < start).reduce((n, e) => n + (Number(e.amount) || 0), 0);
let running = openingBalance;
const transactions = all.filter((e) => e.date >= start && e.date <= end).map((e) => {
const isStay = STAY_KINDS.has(e.kind);
const dadsShare = Number(e.amount) || 0;
running += dadsShare;
return {
date: e.date,
description: kindLabel(e),
kind: e.kind,
airbnbPayment: isStay ? (Number(e.gross) || 0) : null,
// A cap row moves money from the owner's kept share to Dad's.
yourShare: isStay ? (Number(e.gross) || 0) - dadsShare : (e.autoCap ? -dadsShare : null),
dadsShare,
heldForDad: running,
};
});
const totals = transactions.reduce((t, r) => ({
airbnbPayment: t.airbnbPayment + (r.airbnbPayment || 0),
yourShare: t.yourShare + (r.yourShare || 0),
dadsShare: t.dadsShare + r.dadsShare,
}), { airbnbPayment: 0, yourShare: 0, dadsShare: 0 });
return { openingBalance, closingBalance: running, transactions, totals };
}

// Every rate rule that was EVER active during the period, across all
// of this owner's listings -- so a reader can see which arrangement
// produced which figure without cross-referencing Settings. A rule
// "overlaps" the period if it started before the period ended (its own
// end is implicitly whenever the next rule, if any, starts).
function rateHistoryForPeriod(key, start, end) {
const rows = [];
listingsFor(key).forEach((listing) => {
const rules = (listing.shareRules || []).slice().sort((a, b) => String(a.fromDate).localeCompare(String(b.fromDate)));
const withFallback = [{ fromDate: '', pct: Number(listing.sharePct) || 50, capAmount: null }, ...rules];
withFallback.forEach((rule, i) => {
const next = withFallback[i + 1];
const ruleEnd = next ? next.fromDate : null; // null = still current
if (ruleEnd && ruleEnd <= start) return; // this rule was already over before the period began
if (rule.fromDate && rule.fromDate > end) return; // this rule hadn't started by the period's end
rows.push({ listing: listing.label || 'Listing', fromDate: rule.fromDate || '(always)', toDate: ruleEnd || '(ongoing)', pct: rule.pct, capAmount: rule.capAmount });
});
});
return rows;
}

// The two colours this owner's bar segments should use -- their OWN
// listing colour, and Dad's own listing colour -- resolved the exact
// same way the live dashboard's stacked income chart resolves them
// (listingColorVar + resolveColor against the real CSS vars), so a
// report's bars read as the same two colours the dashboard already
// uses for "Mine" vs this owner's own group, not a palette invented
// just for the PDF.
function reportColours(key) {
const listings = data.airbnbListings || [];
const mineListing = listings.find((l) => isMyOwnListing(l));
const ownListing = listingsFor(key)[0];
return {
yours: resolveColor(listingColorVar((ownListing && ownListing.colour) || 'slate')),
dads: resolveColor(listingColorVar((mineListing && mineListing.colour) || 'slate')),
};
}

// Income by month, stacked -- the owner's own kept share and Dad's
// share of the SAME gross, one bar per month, same shape as the live
// dashboard's own per-owner stacked income chart (lettingChartData/
// drawLettingChart) but deliberately not a reuse of that function
// itself: it carries live, mutable, page-global selection state
// (lettingChartSelectedGroups) and hover/legend/target machinery a
// static PDF page has no use for. Pure function: canvas in, this
// owner's own monthly split out, in the dashboard's own two colours.
function drawIncomeBarChart(canvas, key, months) {
const width = canvas.width, height = canvas.height;
const ctx = canvas.getContext('2d');
ctx.clearRect(0, 0, width, height);
const colours = reportColours(key);
const entries = entriesFor(key).filter((e) => STAY_KINDS.has(e.kind) && e.date);
const byMonth = new Map();
months.forEach((ym) => byMonth.set(ym, { yours: 0, dads: 0 }));
// From CAP_KEEPS_FROM a stay counts in the month its payout reached the
// owner (the day after check-in), the same month reconcileMonthlyCaps()
// applies the cap to; earlier stays stay on their own date, as they were
// settled. Without this, a stay paid out in October but ending in November
// showed in November's bar, over a cap it was never under.
const resById = new Map((data.airbnbReservations || []).map((r) => [r.id, r]));
entries.forEach((e) => {
const res = e.reservationId && resById.get(e.reservationId);
const when = e.date >= CAP_KEEPS_FROM ? ((res && payoutDateFor(res)) || e.capDate || e.date) : e.date;
const ym = when.slice(0, 7);
const bucket = byMonth.get(ym);
if (!bucket) return;
const dadsShare = Number(e.amount) || 0;
bucket.dads += dadsShare;
bucket.yours += (Number(e.gross) || 0) - dadsShare;
});
// The monthly cap rows move kept money to Dad's share in their own month
// (the month is in the row id: capkeep:/capadj:<owner>:<YYYY-MM>).
entriesFor(key).filter((e) => e.autoCap).forEach((e) => {
const ym = (String(e.id).match(/:(\d{4}-\d{2})$/) || [])[1] || String(e.date || '').slice(0, 7);
const bucket = byMonth.get(ym);
if (!bucket) return;
const amt = Number(e.amount) || 0;
bucket.dads += amt;
bucket.yours -= amt;
});
const values = months.map((ym) => byMonth.get(ym));
const max = Math.max(...values.map((v) => v.yours + v.dads), 1);
const padLeft = 50, padBottom = 32, padTop = 22, padRight = 10;
const plotW = width - padLeft - padRight, plotH = height - padTop - padBottom;
ctx.strokeStyle = '#ccc';
ctx.fillStyle = '#333';
ctx.font = '11px sans-serif';
ctx.textAlign = 'right';
ctx.textBaseline = 'middle';
[0, 0.5, 1].forEach((t) => {
const y = padTop + plotH - t * plotH;
ctx.beginPath(); ctx.moveTo(padLeft, y); ctx.lineTo(width - padRight, y); ctx.stroke();
ctx.fillText(money0(max * t), padLeft - 6, y);
});
const bw = plotW / months.length;
const capFor = (ym) => {
if (`${ym}-31` < CAP_KEEPS_FROM) return null;
const [yy, mm] = ym.split('-').map(Number);
const end = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
for (const l of listingsFor(key)) { const c = shareRuleAt(l, end).capAmount; if (c != null) return c; }
return null;
};
values.forEach((v, i) => {
const x = padLeft + i * bw + bw * 0.15, w = bw * 0.7;
const yoursH = (v.yours / max) * plotH;
const dadsH = (v.dads / max) * plotH;
ctx.fillStyle = colours.yours;
ctx.fillRect(x, padTop + plotH - yoursH, w, yoursH);
ctx.fillStyle = colours.dads;
ctx.fillRect(x, padTop + plotH - yoursH - dadsH, w, dadsH);
// Data labels: each share inside its segment when there is room, the
// month's total above the bar.
ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '10px sans-serif';
ctx.fillStyle = '#fff';
if (yoursH >= 14 && v.yours > 0) ctx.fillText(money0(v.yours), x + w / 2, padTop + plotH - yoursH / 2);
if (dadsH >= 14 && v.dads > 0) ctx.fillText(money0(v.dads), x + w / 2, padTop + plotH - yoursH - dadsH / 2);
const total = v.yours + v.dads;
if (total > 0) { ctx.fillStyle = '#333'; ctx.textBaseline = 'bottom'; ctx.fillText(money0(total), x + w / 2, padTop + plotH - yoursH - dadsH - 2); }
// The month's cap on what the owner keeps, as a dashed line across the bar.
const cap = capFor(months[i]);
if (cap != null && cap < max && total > 0) {
const cy = padTop + plotH - (cap / max) * plotH;
ctx.save(); ctx.strokeStyle = '#222'; ctx.setLineDash([4, 3]); ctx.lineWidth = 1.2;
ctx.beginPath(); ctx.moveTo(x - 3, cy); ctx.lineTo(x + w + 3, cy); ctx.stroke(); ctx.restore();
ctx.fillStyle = '#222'; ctx.font = '9px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
ctx.fillText(`cap ${money0(cap)}`, x + w + 4, cy); ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
}
});
ctx.fillStyle = '#555';
ctx.textAlign = 'center';
ctx.textBaseline = 'top';
months.forEach((ym, i) => ctx.fillText(monthLabel(ym), padLeft + (i + 0.5) * bw, padTop + plotH + 6));
// Legend -- two swatches, since the two colours alone don't say which
// is which.
const legendY = height - 10;
ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = '10px sans-serif';
ctx.fillStyle = colours.yours; ctx.fillRect(padLeft, legendY - 4, 9, 9);
ctx.fillStyle = '#333'; ctx.fillText('Your share', padLeft + 13, legendY);
ctx.fillStyle = colours.dads; ctx.fillRect(padLeft + 90, legendY - 4, 9, 9);
ctx.fillStyle = '#333'; ctx.fillText("Dad's share", padLeft + 103, legendY);
}

// Same pattern, average night rate across this owner's own listings
// (nights-weighted, same "divide the sum of net by the sum of nights"
// arithmetic the live chart's own nightRateFor/accrual math already
// establishes) -- a line, not a bar, since a rate isn't something to
// stack, and there's no Dad/owner split to show on a RATE in the first
// place (it's the same number either way this gets sliced).
function drawRateLineChart(canvas, key, months) {
const width = canvas.width, height = canvas.height;
const ctx = canvas.getContext('2d');
ctx.clearRect(0, 0, width, height);
// The same per-stay rates and month split the dashboard's own night-rate
// chart uses (nightRateContributions in letting.js): ledger stays plus
// bookings not yet accrued, each stay's nights spread over the months they
// fall in. Averaged across this owner's listings, weighted by nights.
const listingIds = new Set(listingsFor(key).map((l) => l.id));
const byMonth = new Map();
months.forEach((ym) => byMonth.set(ym, { net: 0, nights: 0 }));
nightRateContributions().forEach(({ listingId, rate, counts }) => {
if (!listingIds.has(listingId)) return;
counts.forEach((nights, ym) => {
const bucket = byMonth.get(ym);
if (!bucket) return;
bucket.net += rate * nights;
bucket.nights += nights;
});
});
const values = months.map((ym) => { const b = byMonth.get(ym); return b.nights > 0 ? b.net / b.nights : null; });
const real = values.filter((v) => v != null);
const max = Math.max(...real, 1);
const padLeft = 50, padBottom = 24, padTop = 22, padRight = 10;
const plotW = width - padLeft - padRight, plotH = height - padTop - padBottom;
ctx.strokeStyle = '#ccc';
ctx.fillStyle = '#333';
ctx.font = '11px sans-serif';
ctx.textAlign = 'right';
ctx.textBaseline = 'middle';
[0, 0.5, 1].forEach((t) => {
const y = padTop + plotH - t * plotH;
ctx.beginPath(); ctx.moveTo(padLeft, y); ctx.lineTo(width - padRight, y); ctx.stroke();
ctx.fillText(money0(max * t), padLeft - 6, y);
});
const bw = plotW / months.length;
const scaleY = (v) => padTop + plotH - (v / max) * plotH;
ctx.strokeStyle = '#a6442e';
ctx.lineWidth = 2;
ctx.beginPath();
let drawing = false;
values.forEach((v, i) => {
if (v == null) { drawing = false; return; }
const x = padLeft + (i + 0.5) * bw, y = scaleY(v);
if (!drawing) { ctx.moveTo(x, y); drawing = true; } else { ctx.lineTo(x, y); }
});
ctx.stroke();
ctx.fillStyle = '#a6442e';
values.forEach((v, i) => {
if (v == null) return;
ctx.beginPath(); ctx.arc(padLeft + (i + 0.5) * bw, scaleY(v), 3, 0, Math.PI * 2); ctx.fill();
});
// Data labels: each month's average night rate above its point.
ctx.fillStyle = '#333'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
values.forEach((v, i) => { if (v != null) ctx.fillText(money0(v), padLeft + (i + 0.5) * bw, scaleY(v) - 5); });
ctx.font = '11px sans-serif';
ctx.fillStyle = '#555';
ctx.textAlign = 'center';
ctx.textBaseline = 'top';
months.forEach((ym, i) => ctx.fillText(monthLabel(ym), padLeft + (i + 0.5) * bw, padTop + plotH + 6));
}

// The full PDF, built page-by-page with jsPDF's own text/line/image
// primitives rather than a print-stylesheet screenshot -- keeps real
// control over pagination and file size instead of rasterising an
// entire HTML page. Addressed to the owner throughout ("you" = them,
// "Dad" = Phil) -- this document is theirs to read, not a copy of
// Phil's own dashboard view of the same numbers.
// Latin spelling for Cyrillic and Greek names, since the PDF's built-in font
// can't draw them (they came out as "?????"). Russian/Ukrainian-style.
const TRANSLIT = {
а:'a',б:'b',в:'v',г:'g',ґ:'g',д:'d',е:'e',ё:'yo',є:'ye',ж:'zh',з:'z',и:'i',і:'i',ї:'yi',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'kh',ц:'ts',ч:'ch',ш:'sh',щ:'shch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya',
α:'a',β:'v',γ:'g',δ:'d',ε:'e',ζ:'z',η:'i',θ:'th',ι:'i',κ:'k',λ:'l',μ:'m',ν:'n',ξ:'x',ο:'o',π:'p',ρ:'r',σ:'s',ς:'s',τ:'t',υ:'y',φ:'f',χ:'ch',ψ:'ps',ω:'o',
};
function translit(str) {
return str.replace(/[\u0370-\u03ff\u0400-\u04ff]/g, (ch) => {
const lower = ch.toLowerCase();
const t = TRANSLIT[lower] ?? TRANSLIT[lower.normalize('NFD').replace(/[\u0300-\u036f]/g, '')];
if (t == null) return ch;
return ch !== lower && t ? t[0].toUpperCase() + t.slice(1) : t;
});
}

async function buildReportPdf(key, { start, end } = defaultPeriod()) {
const { jsPDF } = await loadJsPdf();
const doc = new jsPDF({ unit: 'pt', format: 'a4' });
const pageW = doc.internal.pageSize.getWidth();
const pageH = doc.internal.pageSize.getHeight();
const bottom = pageH - 40;
let y = 48;
const left = 48;
const name = ownerNameFor(key);

// Starts a fresh page and resets y whenever the next chunk (height
// `needed`) wouldn't fit above `bottom` -- the transaction table is
// unbounded in length (a whole period's worth of stays/payments), so
// this is the one thing in the file that can't assume everything fits
// on page one the way the fixed-size summary/chart sections do.
const ensureSpace = (needed) => {
if (y + needed > bottom) { doc.addPage(); y = 48; }
};

doc.setFont('helvetica', 'bold'); doc.setFontSize(18);
doc.text(`${name} — letting report`, left, y); y += 20;
doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(100);
doc.text(`Period: ${start} to ${end}   ·   Generated ${today()}`, left, y); y += 24;
doc.setTextColor(0);

const summary = periodSummary(key, start, end);
const statement = statementFor(key, start, end);
const heldNow = balanceFor(key);
doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
doc.text('Summary', left, y); y += 16;
doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
const lines = [
[`Airbnb income (${summary.stayCount} stay${summary.stayCount === 1 ? '' : 's'})`, money(summary.airbnbIncome)],
['Your share (kept)', money(summary.yourShare)],
["Dad's share (this period)", money(summary.dadsShare)],
...(summary.paidToDad ? [['Paid to Dad this period', money(summary.paidToDad)]] : []),
...(summary.receivedFromDad ? [['Received from Dad this period', money(summary.receivedFromDad)]] : []),
...(summary.adjustments ? [['Adjustments this period', money(summary.adjustments)]] : []),
['Held for Dad — from this period', money(summary.netHeldFromPeriod)],
['Held for Dad — total today', money(heldNow)],
];
lines.forEach(([label, value]) => {
doc.text(label, left, y);
doc.text(value, left + 280, y, { align: 'left' });
y += 15;
});
y += 10;

const rateRows = rateHistoryForPeriod(key, start, end);
if (rateRows.length) {
doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
doc.text('Rate history during this period', left, y); y += 16;
doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
rateRows.forEach((r) => {
const capText = r.capAmount != null ? `, cap ${money(r.capAmount)}` : '';
doc.text(`${r.listing}: ${r.pct}% to Dad${capText} — ${r.fromDate} to ${r.toDate}`, left, y);
y += 13;
});
y += 10;
}

// Loans the owner has made to Dad: what was outstanding at each end of
// the period once the Airbnb money they hold for Dad is set against it
// (soonest-due tranche first), the interest that cost, and the same per
// tranche. Only present when they have lent anything in or around the
// period.
const loanRep = loanReportFor(key, start, end);
if (loanRep) {
const shortDate = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' });
ensureSpace(150);
doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
doc.text('Your loans to Dad', left, y); y += 16;
doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
[
[`Owed to you at the start (${start})`, money(loanRep.openTotal)],
[`Owed to you at the end (${end})`, money(loanRep.closeTotal)],
['Interest earned this period', money(loanRep.interest)],
...(loanRep.postedInPeriod ? [['Interest taken off your balance in this period (last month\'s)', money(loanRep.postedInPeriod)]] : []),
].forEach(([label, value]) => {
doc.text(label, left, y);
doc.text(value, left + 280, y, { align: 'left' });
y += 15;
});
doc.setFontSize(8); doc.setTextColor(100);
const note = `"Owed to you" is your loans (after the Airbnb offset), plus interest already taken off what you owe Dad (so Dad owes it to you through the ledger), plus interest earned this month that isn't taken off until the 1st. Interest runs daily on each loan, less whatever you owe Dad from Airbnb that day; that Airbnb money is set against the loan due back soonest first. This period's interest is taken off on ${loanRep.postDate}, and from then on it earns interest too, so interest compounds monthly.`;
doc.splitTextToSize(note, pageW - left * 2).forEach((ln) => { doc.text(ln, left, y); y += 11; });
doc.setTextColor(0);
y += 6;
const lc = { desc: left, lent: left + 150, offOpen: left + 200, netOpen: left + 255, offClose: left + 315, netClose: left + 370, interest: left + 435 };
const printLoanHeader = () => {
doc.setFont('helvetica', 'bold'); doc.setFontSize(7); doc.setTextColor(100);
doc.text('Loan (due back, rate)', lc.desc, y);
doc.text('Lent', lc.lent, y);
doc.text('Offset start', lc.offOpen, y);
doc.text('Owed at start', lc.netOpen, y);
doc.text('Offset end', lc.offClose, y);
doc.text('Owed at end', lc.netClose, y);
doc.text('Interest', lc.interest, y);
y += 4;
doc.setDrawColor(200);
doc.line(left, y, pageW - left, y);
y += 10;
doc.setTextColor(0);
};
printLoanHeader();
doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
loanRep.tranches.forEach((t) => {
const before = y;
ensureSpace(13);
if (y !== before) { doc.setFont('helvetica', 'normal'); doc.setFontSize(8); printLoanHeader(); doc.setFont('helvetica', 'normal'); doc.setFontSize(8); }
doc.text(`${shortDate(t.startDate)} to ${shortDate(t.repayDate)}, ${t.ratePct}%`, lc.desc, y, { maxWidth: lc.lent - lc.desc - 6 });
doc.text(money(t.amount), lc.lent, y);
doc.text(t.openPrincipal ? money(t.openOffset) : '—', lc.offOpen, y);
doc.text(t.openPrincipal ? money(t.openNet) : '—', lc.netOpen, y);
doc.text(t.closePrincipal ? money(t.closeOffset) : '—', lc.offClose, y);
doc.text(t.closePrincipal ? money(t.closeNet) : '—', lc.netClose, y);
doc.text(money(t.interest), lc.interest, y);
y += 12;
});
// The two non-tranche parts of what is owed, as their own rows so the
// columns add up to the total beneath them.
[
['Interest already taken off your balance', loanRep.openLedger, loanRep.closeLedger],
['Interest earned this month, not yet taken off', loanRep.openUnposted, loanRep.closeUnposted],
].forEach(([label, openAmt, closeAmt]) => {
const before = y;
ensureSpace(13);
if (y !== before) { printLoanHeader(); }
doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
doc.text(label, lc.desc, y, { maxWidth: lc.netOpen - lc.desc - 6 });
doc.text(money(openAmt), lc.netOpen, y);
doc.text(money(closeAmt), lc.netClose, y);
y += 12;
});
ensureSpace(24);
doc.setDrawColor(200);
doc.line(left, y - 2, pageW - left, y - 2);
y += 8;
doc.setFont('helvetica', 'bold'); doc.setFontSize(8);
doc.text('Total owed to you', lc.desc, y);
doc.text(money(loanRep.tranches.reduce((n, t) => n + t.amount, 0)), lc.lent, y);
doc.text(money(loanRep.open.offset), lc.offOpen, y);
doc.text(money(loanRep.openTotal), lc.netOpen, y);
doc.text(money(loanRep.close.offset), lc.offClose, y);
doc.text(money(loanRep.closeTotal), lc.netClose, y);
doc.text(money(loanRep.interest), lc.interest, y);
y += 22;
}

// Statement -- opening balance, every transaction between the two
// dates (stays, payments in both directions, adjustments, cancellations),
// closing balance. Bank-statement shape, one column per figure the
// summary above already totals: date / description / the whole Airbnb
// payment / your own share / Dad's share / running balance held for him.
// Money columns are right-aligned at these x positions (their right edge),
// so pence line up; the description wraps within its own column and the row
// grows to fit, instead of running into the rows below.
const tableRight = pageW - left;
const col = { date: left, desc: left + 54, airbnb: left + 262, yours: left + 322, dads: left + 384, held: tableRight };
// jsPDF's built-in font only has Latin-1: accents are folded, anything else
// (e.g. a Cyrillic or emoji guest name) becomes '?' instead of garbage.
const pdfSafe = (str) => translit(String(str || '')).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[\u2013\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u2192/g, '->').replace(/[^\x20-\xff]/g, '?');
const printTableHeader = () => {
doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(100);
doc.text('Date', col.date, y);
doc.text('Description', col.desc, y);
doc.text('Airbnb', col.airbnb, y, { align: 'right' });
doc.text('Your share', col.yours, y, { align: 'right' });
doc.text("Dad's share", col.dads, y, { align: 'right' });
doc.text('Held for Dad', col.held, y, { align: 'right' });
y += 4;
doc.setDrawColor(200);
doc.line(left, y, pageW - left, y);
y += 11;
doc.setTextColor(0);
};
ensureSpace(60);
doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
doc.text('Statement', left, y); y += 16;
doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(100);
doc.text(`Held for Dad, carried in from before ${start}`, left, y);
doc.text(money(statement.openingBalance), col.held, y, { align: 'right' });
y += 16;
doc.setTextColor(0);
printTableHeader();
doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
if (!statement.transactions.length) {
doc.setTextColor(140);
doc.text('No transactions in this period.', col.date, y);
y += 13;
doc.setTextColor(0);
} else {
statement.transactions.forEach((t) => {
const descLines = doc.splitTextToSize(pdfSafe(t.description), col.airbnb - 52 - col.desc);
const rowH = Math.max(12, descLines.length * 10 + 2);
const before = y;
ensureSpace(rowH);
if (y !== before) { doc.setFont('helvetica', 'normal'); doc.setFontSize(8); printTableHeader(); }
doc.text(t.date, col.date, y);
doc.text(descLines, col.desc, y);
if (t.airbnbPayment != null) doc.text(money(t.airbnbPayment), col.airbnb, y, { align: 'right' });
if (t.yourShare != null) doc.text(money(t.yourShare), col.yours, y, { align: 'right' });
doc.text(money(t.dadsShare), col.dads, y, { align: 'right' });
doc.text(money(t.heldForDad), col.held, y, { align: 'right' });
y += rowH;
doc.setDrawColor(235); doc.line(left, y - 9, tableRight, y - 9);
});
}
y += 3;
doc.setDrawColor(200);
ensureSpace(50);
doc.line(left, y, pageW - left, y);
y += 12;
doc.setFont('helvetica', 'bold'); doc.setFontSize(9);
doc.text('Total this period', col.desc, y);
doc.text(money(statement.totals.airbnbPayment), col.airbnb, y, { align: 'right' });
doc.text(money(statement.totals.yourShare), col.yours, y, { align: 'right' });
doc.text(money(statement.totals.dadsShare), col.dads, y, { align: 'right' });
y += 16;
doc.setFontSize(10);
doc.text(`Held for Dad, as at ${end}`, left, y);
doc.text(money(statement.closingBalance), col.held, y, { align: 'right' });
y += 24;

// Charts -- 6 months back from the period's own end, same "a few
// months of context either side" shape the live charts default to,
// scaled down to fit on the page, in the dashboard's own colours.
const months = monthRange(addMonths(end.slice(0, 7), -5), end.slice(0, 7));
const chartW = 500, chartH = 230;
const chartImgH = (pageW - left * 2) * (chartH / chartW);
ensureSpace(chartImgH + 30);
const canvas1 = document.createElement('canvas');
canvas1.width = chartW; canvas1.height = chartH;
drawIncomeBarChart(canvas1, key, months);
doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
doc.text('Income by month', left, y); y += 12;
doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(100);
doc.text(`From ${CAP_KEEPS_FROM}, each stay counts in the month its payout reached you (the day after check-in): the month the cap on what you keep applies to. The dashed line is that cap.`, left, y, { maxWidth: pageW - left * 2 });
doc.setTextColor(0); y += 16;
doc.addImage(canvas1.toDataURL('image/png'), 'PNG', left, y, (pageW - left * 2), chartImgH);
y += chartImgH + 20;

ensureSpace(chartImgH + 30 - 10);
const canvas2 = document.createElement('canvas');
canvas2.width = chartW; canvas2.height = chartH;
drawRateLineChart(canvas2, key, months);
doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
doc.text('Average night rate', left, y); y += 10;
doc.addImage(canvas2.toDataURL('image/png'), 'PNG', left, y, (pageW - left * 2), (pageW - left * 2) * (chartH / chartW));

return doc.output('blob');
}

// Triggers the Blob's own download via a synthetic <a download> -- the
// same pattern travel.js's itinerary export and state.js's backup
// export already use, nothing new invented here.
function downloadBlob(blob, filename) {
const url = URL.createObjectURL(blob);
const a = document.createElement('a');
a.href = url; a.download = filename;
document.body.appendChild(a);
a.click();
a.remove();
setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function reportFilename(key, start) {
const name = (ownerNameFor(key) || 'owner').toLowerCase().replace(/[^a-z0-9]+/g, '-');
return `letting-report-${name}-${start.slice(0, 7)}.pdf`;
}

// mailto: can't attach a file -- no browser supports that -- so this
// opens a pre-filled draft alongside the PDF's own download, same
// click. The one remaining step (attaching the file that just
// downloaded) is real and manual; the UI that calls this says so.
function openEmailDraft(key, start, end) {
const subject = encodeURIComponent(`Letting report — ${ownerNameFor(key)} — ${start} to ${end}`);
const body = encodeURIComponent(`Hi ${ownerNameFor(key)},\n\nAttached is your letting report for ${start} to ${end}.\n\n(Don't forget to attach the PDF that just downloaded.)`);
window.open(`mailto:?subject=${subject}&body=${body}`, '_blank');
}


// "Send via Gmail": sends the report PDF from the signed-in Gmail account. This sends mail on the owner's
// behalf, so it is never automatic: pressing the button only opens this confirm box, which shows exactly who
// it goes to, the subject and the attached file; nothing leaves until Send is pressed in it. Needs the opt-in
// gmail.send scope (Settings, Gmail sending); without it the box says so instead of sending.
function reportMailFor(key, period) {
const name = ownerNameFor(key);
return {
subject: `Letting report — ${name} — ${period.start} to ${period.end}`,
body: `Hi ${name},\n\nAttached is your letting report for ${period.start} to ${period.end}.\n`,
};
}
function openGmailSendConfirm(container, { key, blob, filename, period }) {
const ownerConn = (data.connections || []).find((c) => c.id === key);
const { subject, body } = reportMailFor(key, period);
const kb = Math.max(1, Math.round(blob.size / 1024));
container.querySelector('[data-gmail-confirm]')?.remove();
const box = document.createElement('div');
box.setAttribute('data-gmail-confirm', '');
box.className = 'settings-note';
box.style.cssText = 'margin:8px 0;padding:8px 10px;border:1px solid var(--border,#888);border-radius:7px;';
const toHtml = ownerConn && ownerConn.email
? `<b>To:</b> ${escapeHtml(ownerConn.email)} (${connectionChipHtml(ownerConn)})`
: `<b>To:</b> <input type="email" autocomplete="off" class="tag-add-input" data-gmail-to placeholder="${escapeHtml(ownerNameFor(key))}'s email address" style="max-width:240px;">${ownerConn ? ` <span class="settings-note" style="margin:0;">${connectionChipHtml(ownerConn).replace('data-open-connection=', 'data-open-edit data-open-connection=')} has no email on file: click the name to add one.</span>` : ''}`;
box.innerHTML = `<div><b>About to send an email from your Gmail.</b></div>
<div style="margin-top:4px;">${toHtml}</div>
<div><b>Subject:</b> ${escapeHtml(subject)}</div>
<div><b>Attachment:</b> ${escapeHtml(filename)} (${kb} KB)</div>
<div style="white-space:pre-wrap;margin:4px 0;color:var(--muted,inherit);">${escapeHtml(body)}</div>
<div class="sync-row" style="margin:6px 0 0;align-items:flex-start;">
<button type="button" class="sync-btn sm inline" data-gmail-send>Send</button>
<button type="button" class="sync-btn sm inline" data-gmail-cancel>Cancel</button>
<span class="sync-status" data-gmail-status></span>
</div>`;
container.appendChild(box);
bindConnectionChips();
const out = (h) => { box.querySelector('[data-gmail-status]').innerHTML = h; };
box.querySelector('[data-gmail-cancel]').addEventListener('click', () => box.remove());
const sendBtn = box.querySelector('[data-gmail-send]');
sendBtn.addEventListener('click', async () => {
const to = ownerConn && ownerConn.email ? ownerConn.email : (box.querySelector('[data-gmail-to]')?.value || '').trim();
if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) { out('Enter one valid email address to send to.'); return; }
if (!hasGmailSend()) {
out('Sending needs permission first: turn on "Allow sending email from my Gmail" in <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#gmail-send-toggle">Settings → Gmail sending</span>, then sign out and back in. Nothing was sent.');
return;
}
sendBtn.disabled = true;
try {
if (!isSignedIn()) { out('Signing in to Google…'); await signIn(); }
if (!(await canAttemptGoogleAction())) { out('Sign in to Google at the top of Overview first. Nothing was sent.'); return; }
out('Sending…');
const bytes = new Uint8Array(await blob.arrayBuffer());
await sendMessage({ to, subject, body, attachment: { filename, mimeType: 'application/pdf', bytes } });
box.innerHTML = `<b>Sent</b> to ${escapeHtml(to)}: ${escapeHtml(subject)} (${escapeHtml(filename)} attached).`;
} catch (err) {
out(`Couldn't send: ${escapeHtml(err.message || String(err))}. Nothing was sent.`);
} finally {
sendBtn.disabled = false;
}
});
return box;
}
export { translit, drawIncomeBarChart, drawRateLineChart, buildReportPdf, downloadBlob, reportFilename, openEmailDraft, openGmailSendConfirm, reportMailFor, defaultPeriod, periodSummary, statementFor, isoDate };
