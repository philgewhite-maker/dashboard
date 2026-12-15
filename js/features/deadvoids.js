// Dead-void check: short gaps between booked stays that are too short for
// anyone to book (1-2 nights by default), counted per listing over the
// next 90 days and compared with a target rate.
//
// This is the plain calendar view of the problem, straight from the
// bookings. The booking model's own "dead voids" (bookingprojection.js,
// shown under the forecast) are a different, model-based measure: free
// nights expected to fill under one night. Both are linked from here.
//
// The target and the longest gap that counts are device settings
// (localStorage), not synced data.
import { data } from '../state.js';
import { escapeHtml, todayStr, dateStrAdd } from '../utils.js';

const LS = 'dead-void-check';
const DAYS = 90;
const DEFAULTS = { target: 0.4, unit: 'day', maxGap: 2 };

function prefs() {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(LS) || '{}') || {}) }; } catch { return { ...DEFAULTS }; }
}
function setPref(k, v) {
  const p = prefs();
  p[k] = v;
  localStorage.setItem(LS, JSON.stringify(p));
}

const dayNum = (d) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86400000);

// Every gap of 1..maxGap nights between two stays on the same listing,
// whose first free night falls between today and today + DAYS.
function deadVoids({ days = DAYS, maxGap = prefs().maxGap } = {}) {
  const from = todayStr();
  const to = dateStrAdd(from, days);
  const out = [];
  (data.airbnbListings || []).forEach((l) => {
    const stays = (data.airbnbReservations || [])
      .filter((r) => r.listingId === l.id && r.status !== 'cancelled' && r.checkin && r.checkout && r.checkout > from && r.checkin < to)
      .sort((a, b) => a.checkin.localeCompare(b.checkin));
    for (let i = 1; i < stays.length; i++) {
      const prev = stays[i - 1];
      const next = stays[i];
      const nights = dayNum(next.checkin) - dayNum(prev.checkout);
      if (nights < 1 || nights > maxGap) continue;
      if (prev.checkout < from || prev.checkout >= to) continue;
      out.push({ listing: l, from: prev.checkout, to: next.checkin, nights, before: prev, after: next });
    }
  });
  return out.sort((a, b) => a.from.localeCompare(b.from));
}

function deadVoidStats() {
  const p = prefs();
  const voids = deadVoids({ maxGap: p.maxGap });
  const perDay = voids.length / DAYS;
  const rate = p.unit === 'week' ? perDay * 7 : perDay;
  return { voids, perDay, perWeek: perDay * 7, rate, target: Number(p.target) || 0, unit: p.unit, maxGap: p.maxGap, over: rate > (Number(p.target) || 0) };
}

const fmt = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

let stayChip = null;
function chip(r) { return stayChip ? stayChip(r) : escapeHtml(r.guestName || 'Stay'); }

function panelHtml() {
  const s = deadVoidStats();
  if (!(data.airbnbListings || []).length) return '';
  const rows = s.voids.map((v) => `<li class="dv-row"><strong>${escapeHtml(fmt(v.from))} – ${escapeHtml(fmt(v.to))}</strong> <span class="ca-sub">${v.nights} night${v.nights === 1 ? '' : 's'} · ${escapeHtml(v.listing.label || v.listing.prefix || 'Listing')}</span><div class="dv-stays">between ${chip(v.before)} and ${chip(v.after)}</div></li>`).join('');
  const rateTxt = s.unit === 'week' ? `${s.perWeek.toFixed(2)} a week` : `${s.perDay.toFixed(2)} a day`;
  return `<details class="dv-check"${s.over ? ' open' : ''}><summary><strong>Dead-void check</strong> <span class="dv-badge ${s.over ? 'over' : 'ok'}">${s.voids.length} in the next ${DAYS} days · ${escapeHtml(rateTxt)}</span> <span class="ca-sub">target under ${escapeHtml(String(s.target))} a ${escapeHtml(s.unit)}</span></summary>
<div class="settings-note" style="margin:4px 0;">Gaps between booked stays too short to sell, straight from the calendar. Your note gave the target as “under 1”, read here as under 1 a week, or about 0.4 a day: set the one you meant.</div>
<div class="sync-row" style="align-items:center;flex-wrap:wrap;gap:8px;">
<label class="settings-note" style="margin:0;">Target under <input type="number" class="settings-input" data-dv-pref="target" value="${escapeHtml(String(s.target))}" step="0.1" min="0" style="width:70px;"></label>
<label class="settings-note" style="margin:0;">per <select class="mini" data-dv-pref="unit"><option value="day"${s.unit === 'day' ? ' selected' : ''}>day</option><option value="week"${s.unit === 'week' ? ' selected' : ''}>week</option></select></label>
<label class="settings-note" style="margin:0;">Gaps of up to <select class="mini" data-dv-pref="maxGap">${[1, 2, 3].map((n) => `<option value="${n}"${n === Number(s.maxGap) ? ' selected' : ''}>${n} night${n === 1 ? '' : 's'}</option>`).join('')}</select></label>
</div>
${rows ? `<ul class="dv-list">${rows}</ul>` : '<div class="settings-note">No short gaps between stays in the next 90 days.</div>'}
<div class="settings-note" style="margin:4px 0 0;">The booking model's own view, free nights expected to fill under one night, is under <span class="inline-goto-link" data-goto-tab="property" data-goto-target="#letting-occupancy-section">the occupancy chart</span>.</div>
</details>`;
}

async function renderDeadVoidCheck() {
  const el = document.getElementById('dead-void-check');
  if (!el) return;
  if (!stayChip) {
    try { const a = await import('./airbnb.js'); stayChip = a.stayChipHtml; a.bindStayChips(); } catch { /* plain names */ }
  }
  const wasOpen = el.querySelector('details.dv-check')?.open;
  el.innerHTML = panelHtml();
  const d = el.querySelector('details.dv-check');
  if (d && wasOpen) d.open = true;
  if (!el.dataset.dvBound) {
    el.dataset.dvBound = '1';
    el.addEventListener('change', (e) => {
      const k = e.target.dataset.dvPref;
      if (!k) return;
      setPref(k, k === 'unit' ? e.target.value : Number(e.target.value));
      renderDeadVoidCheck();
    });
  }
}

export { deadVoids, deadVoidStats, renderDeadVoidCheck };
