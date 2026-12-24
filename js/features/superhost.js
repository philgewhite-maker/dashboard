// Airbnb Superhost assessment, per listing owner (each owner is a separate Airbnb account).
//
// Airbnb reviews hosts quarterly (1 Jan, 1 Apr, 1 Jul, 1 Oct) over the previous 365 days:
//   * at least 10 completed stays, OR 3 stays totalling at least 100 nights
//   * overall rating 4.8 or higher
//   * response rate 90% or higher
//   * host cancellations under 1%
// Stays and ratings come from what the dashboard already holds: stays on file (airbnbReservations) plus older
// income-only ledger rows (lettingLedger). A guest rating is captured per stay (`reviewRating`), read from Airbnb's
// "has left a 5-star review" emails or set by hand. A stay with no rating is unrated and left out of the average; 0 means
// the guest left no review (also left out). Response rate and host cancellations
// aren't in any feed, so they're typed per owner (prefs.superhostByOwner).
//
// The maths (assessStays) is pure so it can be checked on its own; the rest is the Letting income display.

import { data, queueSave } from '../state.js';
import { escapeHtml, todayStr, dateStrAdd, scrollAndFlash } from '../utils.js';

export const SUPERHOST = { stays: 10, altStays: 3, altNights: 100, rating: 4.8, response: 90, cancelPct: 1, topRating: 5, windowDays: 365 };
const DAY = 86400000;
const QUARTERS_AHEAD = 5;

const days = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const fmtDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const star = (v) => (v == null ? '–' : `${v.toFixed(2)}★`);

// The next `n` assessment dates on or after `today`.
export function assessmentDates(today, n = QUARTERS_AHEAD) {
  let y = Number(today.slice(0, 4));
  const out = [];
  for (; out.length < n; y += 1) {
    for (const m of ['01', '04', '07', '10']) {
      const d = `${y}-${m}-01`;
      if (d >= today && out.length < n) out.push(d);
    }
  }
  return out;
}

// One assessment: the 365 days up to (not including) `assessOn`. A stay counts when it checks out in that window;
// stays with checkout after `today` are booked, not yet completed. `stays`: [{checkout, nights, rating}].
export function assessStays(stays, assessOn, today, { responseRate = 100, hostCancellations = 0 } = {}) {
  const from = dateStrAdd(assessOn, -SUPERHOST.windowDays);
  const inWin = stays.filter((s) => s.checkout >= from && s.checkout < assessOn);
  const booked = inWin.filter((s) => s.checkout > today).length;
  const count = inWin.length;
  const nights = inWin.reduce((n, s) => n + (s.nights || 0), 0);
  let sum = 0;
  let reviews = 0;
  let unrated = 0;
  inWin.forEach((s) => {
    if (s.rating === 0) return; // the guest left no review
    if (s.rating == null) { unrated += 1; return; } // not rated yet: nothing to average
    reviews += 1;
    sum += s.rating;
  });
  const avg = reviews ? sum / reviews : null;
  const cancelPct = count + hostCancellations > 0 ? (hostCancellations / (count + hostCancellations)) * 100 : 0;
  const staysOk = count >= SUPERHOST.stays || (count >= SUPERHOST.altStays && nights >= SUPERHOST.altNights);
  const ratingOk = avg == null || avg >= SUPERHOST.rating - 1e-9;
  const responseOk = responseRate >= SUPERHOST.response;
  const cancelOk = cancelPct < SUPERHOST.cancelPct;
  const avgNights = count ? Math.max(1, nights / count) : 3;
  // Bookings still needed on the stays test: the cheaper of 10 stays, or 3 stays that add up to 100 nights.
  const viaTen = Math.max(0, SUPERHOST.stays - count);
  const viaNights = count >= SUPERHOST.altStays && nights >= SUPERHOST.altNights ? 0
    : Math.max(SUPERHOST.altStays - count, Math.ceil(Math.max(0, SUPERHOST.altNights - nights) / avgNights));
  const staysNeeded = staysOk ? 0 : Math.min(viaTen, viaNights);
  // 5-star reviews that would lift the average to the bar (each new review is one more 5-star).
  const fiveNeeded = ratingOk || avg == null ? 0 : Math.ceil((SUPERHOST.rating * reviews - sum) / (SUPERHOST.topRating - SUPERHOST.rating) - 1e-9);
  // Lowest rating the NEXT review can be without dropping under the bar (null when any rating is safe).
  const floorNext = ratingOk && reviews ? Math.max(1, Math.ceil(SUPERHOST.rating * (reviews + 1) - sum - 1e-9)) : null;
  return {
    assessOn, from, count, booked, done: count - booked, nights, reviews, unrated, avg, cancelPct, responseRate, hostCancellations,
    staysOk, ratingOk, responseOk, cancelOk, ok: staysOk && ratingOk && responseOk && cancelOk,
    staysNeeded, viaTen, viaNights, fiveNeeded, floorNext, avgNights,
  };
}

// Stays still ahead (booked, not yet completed).
export function aheadOf(stays, today) {
  return stays.filter((s) => s.checkout > today).length;
}

// The whole picture for one owner: where they stand today, each coming assessment on booked stays alone and with
// the bookings the booking model projects for their rooms, and the headline to show. `proj`: {ready, rooms,
// extraBefore(date) -> {stays, nights}} from the booking model (see ensureSuperhostProjection), or null.
export function assessOwner(stays, settings, today, proj = null) {
  const opts = { responseRate: settings.responseRate, hostCancellations: settings.hostCancellations };
  const projected = !!proj && proj.ready && !proj.error;
  const ahead = aheadOf(stays, today);
  const active = ahead > 0 || (projected && proj.rooms > 0);
  const lastBooked = stays.reduce((m, s) => (s.checkout > m ? s.checkout : m), today);
  const now = assessStays(stays, dateStrAdd(today, 1), today, opts);
  const rows = assessmentDates(today).map((date) => {
    const conf = assessStays(stays, date, today, opts);
    const ex = projected ? proj.extraBefore(date) : { stays: 0, nights: 0 };
    const extra = ex.stays;
    const projCount = conf.count + extra;
    const projNights = conf.nights + ex.nights;
    const projStaysOk = projCount >= SUPERHOST.stays - 0.5 || (projCount >= SUPERHOST.altStays && projNights >= SUPERHOST.altNights);
    const projOk = projStaysOk && conf.ratingOk && conf.responseOk && conf.cancelOk;
    return { date, conf, extra, projCount, projOk };
  });
  const q0 = rows[0];
  const lastDay = fmtDate(dateStrAdd(q0.date, -1));
  const reasons = (c, byDate) => {
    const r = [];
    if (!c.staysOk) {
      const n = c.staysNeeded;
      const viaNights = c.viaNights < c.viaTen;
      r.push(`needs ${plural(n, 'more booking')} by ${byDate}${viaNights ? ` (3 stays totalling 100 nights; ${plural(Math.max(0, SUPERHOST.altNights - c.nights), 'night')} short)` : ` (${c.count} of ${SUPERHOST.stays} so far)`}`);
    }
    if (!c.ratingOk) r.push(`rating ${star(c.avg)} is under ${SUPERHOST.rating}; needs ${plural(c.fiveNeeded, 'more 5★ review')}`);
    if (!c.responseOk) r.push(`response rate ${c.responseRate}% is under ${SUPERHOST.response}%`);
    if (!c.cancelOk) r.push(`host cancellations are ${c.cancelPct.toFixed(1)}% (must be under ${SUPERHOST.cancelPct}%)`);
    return r;
  };
  const firstFail = (pick) => rows.findIndex((r) => !pick(r));
  const noNew = !active ? ' No room is let on their listing, so the booking model projects no new bookings.' : '';
  let state; let headline; let detail = '';
  const holds = !!settings.holds;
  const failConf = firstFail((r) => r.conf.ok);
  const failProj = firstFail((r) => r.projOk);
  if (q0.conf.ok) {
    if (failConf === -1) { state = 'ok'; headline = holds ? `safe through ${fmtDate(rows[rows.length - 1].date)}` : `qualifies at ${fmtDate(q0.date)}`; }
    else {
      const f = rows[failConf];
      const why = reasons(f.conf, fmtDate(dateStrAdd(f.date, -1)));
      const covered = projected && f.projOk;
      state = covered ? 'ok' : (failConf <= 1 ? 'bad' : 'warn');
      headline = holds ? `fine at ${fmtDate(q0.date)}, at risk from ${fmtDate(f.date)}` : `qualifies at ${fmtDate(q0.date)}, but not at ${fmtDate(f.date)} on booked stays`;
      detail = `On booked stays alone, ${fmtDate(f.date)}: ${why.join('; ')}.${covered ? ' The booking model projects enough new bookings to cover it.' : noNew}`;
    }
  } else {
    const why = reasons(q0.conf, lastDay);
    state = projected && q0.projOk ? 'warn' : 'bad';
    headline = holds ? `at risk at ${fmtDate(q0.date)}, ${why[0]}` : why[0];
    detail = why.slice(1).length ? `Also: ${why.slice(1).join('; ')}.` : '';
    if (!projected) detail = `${detail} Still projecting new bookings.`.trim();
    else if (q0.extra >= 0.05 && !q0.conf.staysOk) detail = `${detail} The booking model projects about ${q0.extra.toFixed(1)} more stays completing by then.`.trim();
    detail = `${detail}${noNew}`.trim();
    if (projected && !holds && failProj >= 0) {
      const hit = rows.find((r) => r.projOk);
      detail = `${detail} ${hit ? `On the projected bookings the first assessment you'd pass is ${fmtDate(hit.date)}.` : `Even with the projected bookings you wouldn't pass within ${rows.length} assessments.`}`.trim();
    }
  }
  return { state, headline, detail, now, rows, proj: { ready: projected, rooms: projected ? proj.rooms : 0, ahead, active }, holds, lastBooked };
}

// ---- the booking model's projection of new stays ---------------------------------------------

// One projection of every room from today to the last assessment shown, run in slices so the page stays responsive and
// cached for half an hour (invalidated when the projection is re-run). It needs no saved projection: the Letting
// occupancy projection only looks three months ahead and an assessment looks up to fourteen.
const projState = { cache: null, inflight: null, later: null, listening: false };
const yieldToPage = () => (typeof document !== 'undefined' && document.hidden ? Promise.resolve() : new Promise((r) => setTimeout(r, 0)));

async function computeProjection(ownerKeyFor) {
  await new Promise((r) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(r, { timeout: 1500 }) : setTimeout(r, 0))); // let the tab draw first
  const today = todayStr();
  const to = assessmentDates(today)[QUARTERS_AHEAD - 1];
  const model = await import('./bookingmodel.js');
  const ctx = model.buildContext();
  const p = model.makeProjection(ctx, { from: today, to, runs: 250 });
  if (p.error) return { today, at: Date.now(), error: p.error, owners: {} };
  while (!p.step(25)) await yieldToPage();
  const res = p.finish();
  const owners = {};
  res.rooms.forEach((room) => {
    const listing = (data.airbnbListings || []).find((l) => l.id === room.listingId);
    const key = listing ? ownerKeyFor(listing) : '';
    const se = res.stayEnds && res.stayEnds[room.key];
    if (!key || !se) return;
    const o = owners[key] || (owners[key] = { rooms: 0, ends: new Array(se.ends.length).fill(0), nights: new Array(se.ends.length).fill(0) });
    o.rooms += 1;
    se.ends.forEach((v, i) => { o.ends[i] += v; o.nights[i] += se.nights[i]; });
  });
  return { today, at: Date.now(), from: res.from, owners, error: '' };
}

export function ensureSuperhostProjection(ownerKeyFor, rerender) {
  const c = projState.cache;
  if (c && c.today === todayStr() && Date.now() - c.at < 30 * 60000) return;
  if (projState.inflight) return;
  // Seconds of work for a panel on Property, so not until that tab is open: drawing the hidden panel at start-up used
  // to run it on every tab, every time the app opened.
  if (typeof document !== 'undefined' && document.querySelector('[data-tab-btn].active')?.dataset.tabBtn !== 'property') {
    projState.later = () => ensureSuperhostProjection(ownerKeyFor, rerender);
    if (!projState.listening) {
      projState.listening = true;
      document.addEventListener('tabshown', (e) => { if (e.detail && e.detail.tab === 'property' && projState.later) { const go = projState.later; projState.later = null; go(); } });
    }
    return;
  }
  projState.inflight = computeProjection(ownerKeyFor)
    .catch((err) => ({ today: todayStr(), at: Date.now(), error: String((err && err.message) || err), owners: {} }))
    .then((r) => { projState.cache = r; })
    .finally(() => { projState.inflight = null; if (rerender) rerender(); });
}

export function invalidateSuperhostProjection() { projState.cache = null; }

function projFor(ownerKey) {
  const c = projState.cache;
  if (!c || c.today !== todayStr()) return { ready: false, rooms: 0, extraBefore: () => ({ stays: 0, nights: 0 }) };
  const o = c.owners[ownerKey];
  return {
    ready: true,
    error: c.error,
    rooms: o ? o.rooms : 0,
    extraBefore: (date) => {
      if (!o) return { stays: 0, nights: 0 };
      const n = Math.min(o.ends.length, Math.max(0, days(c.from, date)));
      let stays = 0; let nights = 0;
      for (let i = 0; i < n; i++) { stays += o.ends[i]; nights += o.nights[i]; }
      return { stays, nights };
    },
  };
}

// ---- what counts as a stay ----------------------------------------------------------------

// Stays for one owner, from the reservations on their guest-facing listings plus income-only ledger rows (older
// stays whose reservation was pruned). `ownerKeyFor(listing)` is letting.js's own owner key.
export function collectStays(ownerKey, ownerKeyFor) {
  const listings = (data.airbnbListings || []).filter((l) => ownerKeyFor(l) === ownerKey && l.needsCleaning !== false);
  const ids = new Set(listings.map((l) => l.id));
  const labelOf = (id) => { const l = listings.find((x) => x.id === id); return (l && (l.label || l.prefix)) || ''; };
  const ledger = data.lettingLedger || [];
  const stays = [];
  const resIds = new Set();
  (data.airbnbReservations || []).forEach((r) => {
    resIds.add(r.id);
    if (!ids.has(r.listingId) || r.status === 'cancelled' || r.platform === 'other' || r.source === 'external' || !r.checkin || !r.checkout) return;
    const entry = ledger.find((e) => e.reservationId === r.id);
    stays.push({ kind: 'res', id: r.id, entryId: entry ? entry.id : '', checkin: r.checkin, checkout: r.checkout, nights: Math.max(0, days(r.checkin, r.checkout)), guest: r.guestName || '', rating: r.reviewRating == null ? null : Number(r.reviewRating), seen: !!r.reviewSeen, listing: labelOf(r.listingId) });
  });
  ledger.forEach((e) => {
    if (e.ownerKey !== ownerKey || !['accrual', 'earned'].includes(e.kind) || e.platform === 'other') return;
    if (e.reservationId && resIds.has(e.reservationId)) return;
    if (e.listingId && !ids.has(e.listingId)) return;
    const nights = Number(e.nights) || 0;
    const checkout = e.checkout || (e.startDate && nights ? dateStrAdd(e.startDate, nights) : e.date);
    if (!checkout) return;
    // An income row for a stay that is also on file as a reservation (same room, same checkout day) is that stay.
    const same = stays.find((s) => s.kind === 'res' && Math.abs(days(s.checkout, checkout)) <= 1 && (!e.listingId || (data.airbnbReservations.find((r) => r.id === s.id) || {}).listingId === e.listingId));
    if (same) { if (same.rating == null && e.reviewRating != null) same.rating = Number(e.reviewRating); return; }
    stays.push({ kind: 'ledger', id: e.id, entryId: e.id, checkin: e.startDate || dateStrAdd(checkout, -nights), checkout, nights, guest: e.guest || String(e.note || '').split(', ').slice(1).join(', '), rating: e.reviewRating == null ? null : Number(e.reviewRating), seen: !!e.reviewSeen, listing: labelOf(e.listingId) });
  });
  return stays.sort((a, b) => b.checkout.localeCompare(a.checkout));
}

export function settingsFor(ownerKey, isMine) {
  const s = (data.prefs.superhostByOwner || {})[ownerKey] || {};
  return {
    holds: s.holds == null ? !!isMine : !!s.holds,
    responseRate: s.responseRate == null ? 100 : Number(s.responseRate),
    hostCancellations: s.hostCancellations == null ? 0 : Number(s.hostCancellations),
  };
}

// `rerender` redraws Letting income once the booking model's projection of new stays has been worked out.
export function assessmentFor(ownerKey, ownerKeyFor, isMine, rerender) {
  ensureSuperhostProjection(ownerKeyFor, rerender);
  const stays = collectStays(ownerKey, ownerKeyFor);
  const settings = settingsFor(ownerKey, isMine);
  return { stays, settings, ...assessOwner(stays, settings, todayStr(), projFor(ownerKey)) };
}

// ---- display ------------------------------------------------------------------------------

const STATE_LABEL = { ok: 'on track', warn: 'watch', bad: 'action needed' };
const shOpen = new Set();

// The chip beside the owner's name.
export function superhostChipHtml(a, ownerKey) {
  const text = `${a.holds ? 'Superhost' : 'Not Superhost yet'}: ${a.headline}`;
  return `<span class="sh-chip ${escapeHtml(a.state)}" data-sh-chip="${escapeHtml(ownerKey)}" title="${escapeHtml(`${text}. ${a.detail}`.trim())}">&#9733; ${escapeHtml(text)}</span>`;
}

export function ratingControlHtml(target, rating, seen) {
  const t = escapeHtml(target);
  if (rating == null) {
    return `<button type="button" class="sh-star-btn" data-sh-rate-set="${t}" title="${seen ? "The guest wrote a review but the email doesn't say the rating. " : 'Not rated yet. '}Click to set 5 stars, then change it if needed.">${seen ? '&#9734;?' : '&#9734;'}</button>`;
  }
  const opt = (v, label) => `<option value="${v}"${String(rating) === v ? ' selected' : ''}>${label}</option>`;
  const stars = (n) => `${n}&#9733;`;
  return `<select class="sh-star-sel" data-sh-rate="${t}" title="Guest rating for this stay: 1 to 5 stars, No = the guest left no review, dash = back to unrated.">${[opt('', '&ndash;'), opt('0', 'No'), opt('1', stars(1)), opt('2', stars(2)), opt('3', stars(3)), opt('4', stars(4)), opt('5', stars(5))].join('')}</select>`;
}

function verdictCell(c) {
  const bits = [];
  if (!c.staysOk) bits.push(`${c.count}/${SUPERHOST.stays} stays`);
  if (!c.ratingOk) bits.push(`${star(c.avg)}`);
  if (!c.responseOk) bits.push('response');
  if (!c.cancelOk) bits.push('cancellations');
  return c.ok ? '<span class="sh-pass">&#10003; passes</span>' : `<span class="sh-fail">&#10007; ${escapeHtml(bits.join(', '))}</span>`;
}

function row(label, c, extra) {
  const stays = `${c.count}${c.booked ? ` <span class="sh-dim">(${c.booked} booked)</span>` : ''}${extra ? ` <span class="sh-dim">~${extra}</span>` : ''}`;
  return `<tr><td>${label}</td><td>${stays}</td><td>${c.nights}</td><td>${star(c.avg)}${c.unrated ? ` <span class="sh-dim" title="${plural(c.unrated, 'stay')} with no rating yet, left out of the average">(${c.unrated} unrated)</span>` : ''}</td><td>${verdictCell(c)}</td></tr>`;
}

// The assessment block inside an owner's section of Letting income.
export function superhostPanelHtml(a, ownerKey) {
  const k = escapeHtml(ownerKey);
  const s = a.settings;
  const today = todayStr();
  const recent = a.stays.filter((x) => x.checkout <= today && x.checkout > dateStrAdd(today, -SUPERHOST.windowDays));
  const open = shOpen.has(ownerKey);
  const q0 = a.rows[0];
  const byDay = fmtDate(dateStrAdd(q0.date, -1));
  const paceLine = !a.proj.ready
    ? 'Projecting new bookings from the booking model...'
    : !a.proj.rooms
      ? "No room is let on this owner's listings, so no new bookings are projected."
      : `Booking model: about ${q0.extra.toFixed(1)} more stays by ${byDay}${a.proj.ahead ? ` (${a.proj.ahead} already booked ahead)` : ''}.`;
  return `<div class="sh-panel" data-sh-panel="${k}">
<div class="sh-head"><span class="sh-chip ${escapeHtml(a.state)}">&#9733; ${escapeHtml(STATE_LABEL[a.state])}</span><b>Superhost assessment</b> <span class="settings-note" style="margin:0;">${escapeHtml(paceLine)}</span></div>
<div class="sh-line"><b>${escapeHtml(cap(a.holds ? `Superhost ${a.headline}` : a.headline))}.</b> ${escapeHtml(a.detail)}</div>
<div class="sh-scroll"><table class="sh-table"><thead><tr><th>Assessment</th><th>Stays</th><th>Nights</th><th>Rating</th><th>Result</th></tr></thead><tbody>
${row('Today', a.now)}
${a.rows.map((r) => row(escapeHtml(fmtDate(r.date)), r.conf, r.extra >= 0.5 ? r.extra.toFixed(0) : '')).join('')}
</tbody></table></div>
<div class="settings-note" style="margin:2px 0 6px;">Stays are those finishing in the 365 days before each date, counting booked ones. A <span class="sh-dim">~n</span> is how many more stays the booking model projects. Rating: stays with no rating yet are left out of the average.</div>
<div class="sh-set">
<label><input type="checkbox" data-sh-set="holds" data-sh-key="${k}"${s.holds ? ' checked' : ''}> Currently a Superhost</label>
<label>Response rate %<input type="number" min="0" max="100" step="1" class="settings-input" data-sh-set="responseRate" data-sh-key="${k}" value="${s.responseRate}" title="From the Airbnb app (Performance). Airbnb asks for 90% or more."></label>
<label>Host cancellations (12 months)<input type="number" min="0" step="1" class="settings-input" data-sh-set="hostCancellations" data-sh-key="${k}" value="${s.hostCancellations}" title="Cancellations you made as host, not guest cancellations. Airbnb allows under 1% of bookings."></label>
</div>
<div class="sh-reviews-toggle" data-sh-toggle="${k}">${open ? '&#9662;' : '&#9656;'} Guest ratings: ${plural(recent.length, 'stay')} in the last 12 months${a.now.unrated ? ` (${a.now.unrated} not yet rated)` : ''}</div>
${open ? `<div class="sh-reviews">${recent.length ? recent.map((x) => `<div class="sh-review"><span class="sh-rev-date">${escapeHtml(x.checkout)}</span>${x.entryId ? `<span class="sh-rev-guest" data-sh-goto="${escapeHtml(x.entryId)}" title="Show this stay in the ledger below">${escapeHtml(x.guest || x.listing || 'Stay')}</span>` : `<span class="sh-rev-guest">${escapeHtml(x.guest || x.listing || 'Stay')}</span>`}<span class="sh-dim">${escapeHtml(plural(x.nights, 'night'))}${x.listing ? `, ${escapeHtml(x.listing)}` : ''}</span>${ratingControlHtml(`${x.kind}:${x.id}`, x.rating, x.seen)}</div>`).join('') : '<div class="settings-note">No completed stays in the last 12 months.</div>'}</div>` : ''}
</div>`;
}

// Wire the chip, panel and any rating selects inside `root`. `rerender` redraws Letting income.
export function bindSuperhost(root, rerender, reveal = null) {
  root.querySelectorAll('[data-sh-toggle]').forEach((t) => t.addEventListener('click', () => {
    const k = t.dataset.shToggle;
    if (shOpen.has(k)) shOpen.delete(k); else shOpen.add(k);
    rerender();
  }));
  root.querySelectorAll('[data-sh-goto]').forEach((t) => t.addEventListener('click', () => (reveal ? reveal(t.dataset.shGoto) : scrollAndFlash(`[data-letting-rec="${CSS.escape(t.dataset.shGoto)}"]`))));
  root.querySelectorAll('[data-sh-set]').forEach((input) => input.addEventListener('change', () => {
    const key = input.dataset.shKey;
    const all = data.prefs.superhostByOwner || (data.prefs.superhostByOwner = {});
    const cur = all[key] || (all[key] = {});
    const f = input.dataset.shSet;
    if (f === 'holds') cur.holds = input.checked;
    else cur[f] = Math.max(0, Number(input.value) || 0);
    queueSave();
    rerender();
  }));
  const recFor = (target) => {
    const [kind, id] = target.split(/:(.*)/s);
    return kind === 'res' ? (data.airbnbReservations || []).find((r) => r.id === id) : (data.lettingLedger || []).find((e) => e.id === id);
  };
  root.querySelectorAll('[data-sh-rate-set]').forEach((b) => b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const rec = recFor(b.dataset.shRateSet);
    if (!rec) return;
    rec.reviewRating = SUPERHOST.topRating; // picking one starts at 5 stars
    delete rec.reviewSeen;
    queueSave();
    rerender();
  }));
  root.querySelectorAll('[data-sh-rate]').forEach((sel) => sel.addEventListener('change', () => {
    const rec = recFor(sel.dataset.shRate);
    if (!rec) return;
    if (sel.value === '') delete rec.reviewRating; else rec.reviewRating = Number(sel.value);
    queueSave();
    rerender();
  }));
}
