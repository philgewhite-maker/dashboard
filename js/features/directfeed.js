// Sends the direct booking site what each room asks for: nightly prices, stay rules, Airbnb fees and discounts, and
// which free nights are quiet with the lowest price worth taking. Off until switched on in Settings -> Direct booking
// site. It runs here, in a signed-in dashboard, because only that can read the encrypted data. The model's chances and
// expected income stay here (quietNights); no guest, stay, account or message is sent either. The site keeps the feed
// encrypted under a key of its own, never the dashboard's.
// The site checks and stores it (src/Feed.php there); one feed replaces the last.
//
// data.prefs.directFeed = { on, url }. The secret is a device setting, carried between devices only encrypted
// (js/settingsvault.js), so it is never in a backup. The last result is kept per device (localStorage).
import { data, queueSave, getLocalSettings, setLocalSetting } from '../state.js';
import { escapeHtml, todayStr, dateStrAdd } from '../utils.js';
import { recordSyncHealth } from '../sync/recordsync.js';

const LAST_LS = 'direct-feed-last'; // { at, sig, ok, text }
const CHECK_MS = 5 * 60 * 1000;
const RESEND_MS = 20 * 3600 * 1000; // unchanged prices still go daily, so the site knows they are current
const FRESH_MS = 15 * 60 * 1000;
const QUIET_BELOW = 0.5; // a night with at most this chance of booking is quiet
const MARGIN = 1.1; // a lower price must beat the night's expected income by this
const startedAt = Date.now();
let sending = null;

// The number in a listing's Airbnb calendar address. Only the number leaves: the address itself holds a private key.
const airbnbNumber = (l) => (/(\d{6,})\.ics/i.exec(String((l && l.icsUrl) || '')) || [])[1] || null;
const has = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

// One listing's fees and discounts as on Airbnb. null = Airbnb has none; left out = the dashboard doesn't know, and the
// site says so. The model's shared fallback steps are a guess, so a listing without its own entry sends nothing.
function termsFor({ keys, room, settings }) {
  const pick = (obj) => keys.map((k) => (obj || {})[k]).find((v) => v !== undefined);
  const out = {};
  const fee = pick((settings.guestPrice || {}).cleaningFees);
  if (fee && has(fee.perStay)) {
    const short = has(fee.shortStay) && Number(fee.shortStayMaxNights) > 0;
    out.cleaning = { per_stay: Number(fee.perStay), ...(short ? { short_stay: Number(fee.shortStay), short_nights: Number(fee.shortStayMaxNights) } : {}) };
  }
  const extra = ((settings.rooms || {})[room.key] || {}).extraGuestFee;
  if (has(extra)) out.extra_guest = Number(extra) > 0 ? { amount: Number(extra), after: 1 } : null;
  const disc = pick((settings.discounts || {}).listings);
  if (disc) {
    const steps = (list, unit) => { const s = (list || []).filter((x) => has(x[unit]) && Number(x[unit]) > 0 && Number(x.pct) > 0).map((x) => ({ [unit]: Number(x[unit]), pct: Number(x.pct) })); return s.length ? s : null; };
    out.length = steps(disc.length, 'nights');
    out.last_minute = steps(disc.shortNotice, 'days');
  }
  return out;
}

// One room's quiet nights: { date, floor }, floor = the lowest price worth taking, null when that is no lower than the
// asking price or no price is known. Worked out here so the chance and income behind it never leave. The floor is
// never below half the asking price and goes up to the next 5, so for most quiet nights it says nothing about income.
// (The site never offers below about 0.6 of the asking price, or 0.55 in its one reminder, so nothing is lost.)
function quietNights(voids, prices) {
  const out = [];
  voids.forEach((v) => (v.nightProb || []).forEach((prob, i) => {
    const income = (v.nightIncome || [])[i];
    if (!has(prob) || !has(income) || Number(prob) > QUIET_BELOW) return;
    const date = dateStrAdd(v.from, i);
    const ask = Number(prices.get(date)) || 0;
    const floor = Math.ceil(Math.max(Number(income) * MARGIN, ask / 2) / 5) * 5;
    out.push({ date, floor: ask > 0 && floor < ask ? floor : null });
  }));
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Pure: the feed for these records. rooms = evaluatorRooms(); projection = latestProjection() or null.
function buildFeed({ ledger, listings, rooms, projection, settings = {}, today, now = new Date() }) {
  const byId = new Map((listings || []).map((l) => [String(l.id), l]));
  return {
    v: 2,
    madeAt: now.toISOString(),
    projectedAt: projection ? projection.madeAt : null,
    rooms: rooms.map((room) => {
      const nums = room.listingIds.map((id) => [String(id), airbnbNumber(byId.get(String(id)))]).filter(([, n]) => n);
      const days = (ledger || []).filter((r) => r.roomKey === room.key && r.date >= today).sort((a, b) => a.date.localeCompare(b.date));
      const ofRoom = (list) => ((projection && list) || []).filter((v) => v.roomKey === room.key);
      return {
        key: room.key,
        airbnbIds: nums.map(([, n]) => n),
        terms: Object.fromEntries(nums.map(([id, n]) => [n, termsFor({ keys: [id, n], room, settings })])),
        days: days.map((r) => ({ date: r.date, price1: r.price, minStay: r.minStay, maxStay: r.maxStay, override: r.override || 'none' })),
        projectedTo: projection ? projection.to : null,
        quiet: quietNights(ofRoom(projection && projection.voids), new Map(days.map((r) => [r.date, r.price]))).filter((n) => n.date >= today),
        fixes: ofRoom(projection && projection.deadVoids).filter((d) => d.best).map((d) => ({ from: d.from, to: d.to, minNights: d.best.minNights, pct: d.best.pct })),
      };
    }),
  };
}

// 'rooms.example.com' or a full address -> the feed address. Plain http only for this computer.
function feedUrl(text) {
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  const local = /(^|\.)localhost$/.test(u.hostname) || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return `${u.origin}/api/feed`;
}

async function sendFeed(feed, cfg) {
  const res = await fetch(feedUrl(cfg.url), {
    method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json', 'X-Feed-Secret': cfg.secret }, body: JSON.stringify(feed),
  });
  return res.json().catch(() => ({ ok: false, error: `The booking site answered ${res.status}.` }));
}

const readSecret = async () => String((await getLocalSettings()).directFeedSecret || '');
const config = () => { const c = data.prefs && data.prefs.directFeed; return c && typeof c === 'object' ? c : {}; };
function last() { try { return JSON.parse(localStorage.getItem(LAST_LS)) || {}; } catch { return {}; } }
function saveLast(x) { try { localStorage.setItem(LAST_LS, JSON.stringify(x)); } catch { /* storage full */ } }

async function currentFeed() {
  const [{ evaluatorRooms }, { latestProjection }, { DEFAULT_PREFS }] = await Promise.all([import('./bookingsettings.js'), import('./bookingprojection.js'), import('../state.js')]);
  return buildFeed({ ledger: data.priceLedger, listings: data.airbnbListings, rooms: evaluatorRooms(), projection: latestProjection(),
    settings: { ...DEFAULT_PREFS.bookingEvaluator, ...((data.prefs || {}).bookingEvaluator || {}) }, today: todayStr() });
}

async function signature(feed) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ ...feed, madeAt: '' })));
  return [...new Uint8Array(bytes)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// This device must have synced since it was opened, and lately: otherwise it could send yesterday's prices.
function syncedLately(now = Date.now()) {
  const at = Date.parse(recordSyncHealth().lastOk || '') || 0;
  return at > startedAt && now - at < FRESH_MS;
}

// force: "Send now". Otherwise only when on, freshly synced, and something changed (or a day has passed).
async function runDirectFeed({ force = false } = {}) {
  const cfg = { ...config(), secret: await readSecret() };
  if (!cfg.on || problem(cfg)) return force ? { ok: false, text: `Not sent. ${problem(cfg)}` } : null;
  if (!syncedLately()) return force ? { ok: false, text: 'Not sent: this device has not finished syncing yet. Try again in a minute.' } : null;
  if (sending) return sending;
  sending = (async () => {
    try {
      const feed = await currentFeed();
      const sig = await signature({ ...feed, url: cfg.url });
      const was = last();
      if (!force && was.ok && was.sig === sig && Date.now() - Date.parse(was.at) < RESEND_MS) return null;
      if (!feed.rooms.some((r) => r.days.length)) return { ok: false, text: 'Not sent: the price ledger has no nights from today on.' };
      let r;
      try { r = await sendFeed(feed, cfg); } catch (err) { r = { ok: false, error: `could not reach the site (${err.message})` }; }
      const text = r.ok
        ? `Sent: ${r.prices} nights, ${r.terms || 0} room${r.terms === 1 ? '' : 's'} with fees${r.skipped ? `, ${r.skipped} odd prices ignored` : ''}${(r.unmapped || []).length ? `. Not sold there: ${r.unmapped.length} room${r.unmapped.length === 1 ? '' : 's'}` : ''}.`
        : `Not accepted: ${r.error || 'no reason given'}`;
      const out = { at: new Date().toISOString(), sig, ok: !!r.ok, text };
      saveLast(out);
      return out;
    } catch (err) {
      console.error('Booking site feed failed:', err);
      return { ok: false, text: `Not sent: ${err.message}` };
    } finally { sending = null; }
  })();
  const r = await sending;
  if (r) renderStatus(r);
  return r;
}

function renderStatus(r = last()) {
  const el = document.getElementById('direct-feed-status');
  if (!el) return;
  const when = r.at ? `${new Date(r.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}, this device. ` : '';
  el.textContent = r.text ? when + r.text : (config().on ? 'Nothing sent from this device yet.' : 'Off. Nothing is sent.');
}

const problem = (cfg) => (!feedUrl(cfg.url || '') ? 'Enter the site\'s address, starting https://.' : !cfg.secret || cfg.secret.length < 32 ? 'Enter the feed secret (32 characters or more).' : '');

async function renderDirectFeedSettings() {
  const el = document.getElementById('direct-feed-settings-body');
  if (!el) return;
  const c = config();
  const saved = await readSecret();
  el.innerHTML = `<label class="be-set-row" style="cursor:pointer;"><input type="checkbox" id="direct-feed-on"${c.on ? ' checked' : ''}> <strong>Send prices to the direct booking site</strong></label>
<div class="settings-note" style="margin:6px 0;">Sent while this is on:
<ul style="margin:4px 0 4px 18px;padding:0;"><li>each room's asking price, minimum and maximum stay and closed nights</li><li>its Airbnb listing number, cleaning fee, extra guest fee and discounts</li><li>which free nights are quiet, a rounded lowest price for each, and the model's best fix for empty gaps</li></ul>
Never sent: chances of booking, expected income, guests, stays, messages, accounts, or the sync secret and encryption key.
<details style="margin-top:6px;"><summary style="cursor:pointer;">Who could read it</summary>The site keeps it encrypted, under its own key in its config file. A copied database or backup without that file shows nothing. The site has to decrypt it to quote, so anyone who controls the whole web host could read it. A lowest price still hints at what a night is worth.</details></div>
<label for="direct-feed-url" style="font-size:13px;font-weight:500;display:block;margin:10px 0 6px;">Site address</label>
<input type="text" inputmode="url" autocomplete="off" id="direct-feed-url" class="settings-input" placeholder="https://rooms.example.com" value="${escapeHtml(c.url || '')}">
<label for="direct-feed-secret" style="font-size:13px;font-weight:500;display:block;margin:10px 0 6px;">Feed secret</label>
<input type="password" autocomplete="new-password" id="direct-feed-secret" class="settings-input" placeholder="${saved ? 'saved; type to replace' : 'the same string as dashboard.feed_secret in config.php'}">
<div class="settings-note">Opens nothing but this feed. Never in a backup. Your other devices get it through <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#synced-settings-details">Settings carried between devices</span>.</div>
<div style="margin-top:10px;"><button class="sync-btn sm inline" id="direct-feed-send" type="button">Send now</button></div>
<div class="settings-note" id="direct-feed-status" role="status" style="margin-top:6px;"></div>
<details id="direct-feed-preview" style="margin-top:8px;"><summary style="cursor:pointer;font-size:13px;">See exactly what would be sent</summary><pre style="max-height:260px;overflow:auto;font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere;"></pre></details>
<div class="settings-note" style="margin-top:8px;">Fees and discounts come from the <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#booking-evaluator-settings">Booking evaluator</span> settings. Goes within 5 minutes of a change, and daily. Switching off leaves the last prices on the site.</div>`;
  renderStatus();
}

function initDirectFeed() {
  const el = document.getElementById('direct-feed-settings-body');
  if (!el) return;
  renderDirectFeedSettings();
  const tell = (text) => { document.getElementById('direct-feed-status').textContent = text; };
  el.addEventListener('change', async (e) => {
    const c = { ...config() };
    if (e.target.id === 'direct-feed-url') c.url = e.target.value.trim();
    else if (e.target.id === 'direct-feed-secret') { if (e.target.value.trim()) await setLocalSetting('directFeedSecret', e.target.value.trim()); }
    else if (e.target.id === 'direct-feed-on') c.on = e.target.checked;
    else return;
    const why = c.on ? problem({ ...c, secret: await readSecret() }) : '';
    if (why) c.on = false;
    data.prefs.directFeed = c;
    queueSave();
    await renderDirectFeedSettings();
    if (why) tell(`Not switched on. ${why}`);
  });
  el.addEventListener('click', async (e) => {
    if (!e.target.closest('#direct-feed-send')) return;
    if (!config().on) { tell('Switched off, so nothing was sent.'); return; }
    tell('Sending…');
    const r = await runDirectFeed({ force: true });
    if (r) renderStatus(r); else tell('Nothing to send.');
  });
  // `toggle` does not bubble, hence the capture.
  el.addEventListener('toggle', async (e) => {
    if (e.target.id !== 'direct-feed-preview' || !e.target.open) return;
    const pre = e.target.querySelector('pre');
    try { pre.textContent = JSON.stringify(await currentFeed(), null, 1); } catch (err) { pre.textContent = `Could not build it: ${err.message}`; }
  }, true);
  // Settings can arrive from another device after this first drawing: redraw on opening the section, unless mid-typing.
  const box = document.getElementById('direct-feed-settings');
  box.addEventListener('toggle', (e) => { if (e.target === box && box.open) renderDirectFeedSettings(); });
  const check = () => { if (document.visibilityState === 'visible') runDirectFeed(); };
  setTimeout(check, 60 * 1000);
  setInterval(check, CHECK_MS);
}

export { initDirectFeed, renderDirectFeedSettings, runDirectFeed, buildFeed, quietNights, termsFor, feedUrl };
