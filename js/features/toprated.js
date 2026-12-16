// What an enquiry would really pay you.
//
// Airbnb's newer enquiry emails carry an earnings table that leaves out the listing's top-rated-guest discount, while the
// Airbnb app shows the payout with it taken off (checked against one enquiry, 16 Dec 2026: the two differ by exactly
// that discount). The "Pending: Reservation Request" emails already include it, so only enquiries are adjusted here.
//
// The discount comes off the nightly rate after the length discount, not off the cleaning fee or the extra-guest charge,
// and Airbnb's fee is taken after it. Who gets it: a guest rated 4.8 or more over at least 3 reviews. The email gives the
// review count but not the rating, so with 3+ reviews and no rating entered it is assumed, and said to be.
import { data } from '../state.js';
import { nightRateRooms } from './letting.js';

const MIN_REVIEWS = 3;
const MIN_RATING = 4.8;
const num = (s) => Number(String(s).replace(/,/g, ''));

// The earnings table of an enquiry email's text, or null when it has none.
function parseEarnings(body) {
  const at = String(body || '').indexOf('POTENTIAL EARNINGS');
  if (at < 0) return null;
  const t = body.slice(at, at + 900);
  const rate = /(\d+)\s+nights?\s+x\s+£\s*[\d,.]+\s+£\s*([\d,]+(?:\.\d+)?)/i.exec(t);
  const total = /TOTAL \(GBP\)\s*£\s*([\d,]+(?:\.\d+)?)/i.exec(t);
  const fee = /Service fee[^\n£]*?-\s*£\s*([\d,]+(?:\.\d+)?)/i.exec(t);
  if (!rate || !total) return null;
  const e = { rate: num(rate[2]), discount: 0, discountBase: null, fee: fee ? num(fee[1]) : 0, total: num(total[1]), topRatedIncluded: false };
  for (const line of t.split(/\r?\n/)) {
    const m = /^\s*([^£]*?)\s*-\s*£\s*([\d,]+(?:\.\d+)?)\s*$/.exec(line);
    if (!m || /service fee/i.test(m[1])) continue;
    if (/top-rated/i.test(m[1])) { e.topRatedIncluded = true; continue; }
    const amount = num(m[2]);
    e.discount += amount;
    // "Weekly discount (10%) -£209": what the percentage was taken of, i.e. the rate without the extra-guest charge.
    const pct = /\((\d+(?:\.\d+)?)%\)/.exec(m[1]);
    const base = pct && Number(pct[1]) > 0 ? amount / (Number(pct[1]) / 100) : null;
    if (e.discountBase == null && base && base <= e.rate * 1.01 && base >= e.rate * 0.5) e.discountBase = Math.round(base);
  }
  return e;
}

function topRatedPctOf(q) {
  const lists = (((data.prefs || {}).bookingEvaluator || {}).discounts || {}).listings || {};
  const own = lists[q.listingId] || lists[q.airbnbListingId];
  return own ? (Number(own.topRatedPct) || 0) / 100 : 0;
}

function extraGuestCharge(q, nights) {
  const room = nightRateRooms().find((r) => r.listingIds.includes(q.listingId));
  const set = room && (((data.prefs || {}).bookingEvaluator || {}).rooms || {})[room.key];
  return (Number(set && set.extraGuestFee) || 0) * Math.max(0, (Number(q.guests) || 1) - 1) * nights;
}

// { value, email, topRated: 'no' | 'yes' | 'assumed' } for a request or enquiry. `value` is what to count on; `email` what
// the email said. A rating or review count typed in (`over`) wins over the record's.
function askPayout(q, over = {}) {
  const email = q.payout ?? null;
  const asSaid = { value: email, email, topRated: 'no' };
  const e = q.earnings;
  if (q.kind !== 'enquiry' || email == null || !e || e.topRatedIncluded) return asSaid;
  const pct = topRatedPctOf(q);
  const reviews = over.guestReviews ?? q.guestReviews;
  const rating = over.guestRating ?? q.guestRating;
  if (!(pct > 0) || (reviews != null && reviews < MIN_REVIEWS) || (rating != null && rating < MIN_RATING)) return asSaid;
  const nights = Math.round((Date.parse(q.checkout) - Date.parse(q.checkin)) / 864e5);
  const base = e.discountBase ?? Math.max(0, e.rate - extraGuestCharge(q, nights));
  const keep = e.total + e.fee > 0 ? e.total / (e.total + e.fee) : 1;
  const value = Math.round((email - Math.max(0, base - e.discount) * pct * keep) * 100) / 100;
  return { value, email, topRated: rating != null && reviews != null ? 'yes' : 'assumed' };
}

export { parseEarnings, askPayout };
