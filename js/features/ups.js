// Settings -> Monitoring -> Battery backup (UPS): mains, charge, time left and recent mains cuts.
// The NAS helper (home-agent/hadevices/) reads the UPS through Home Assistant and leaves the figures on the server as
// the snapshot "ha-devices"; nothing here is saved in the synced document. Health alerts (healthalerts.js) use upsAlerts().
// Pure functions (clock passed in): ageing, upsAlerts. Console: (await import('./js/features/ups.js')).selfTest()
import { snapshot } from '../homeagent.js';
import { escapeHtml } from '../utils.js';

const CACHE_MS = 60 * 1000, STALE_H = 2, SHORT_MIN = 10, WORN = 0.7, LOAD_NEAR = 3, WEEK = 7;
const AT = { target: '#ups-status', path: 'Settings → Monitoring → Battery backup (UPS)' };
let cache = null, cachedAt = 0;

async function readUps() {
  if (Date.now() - cachedAt < CACHE_MS) return cache;
  cache = await snapshot('ha-devices');
  cachedAt = Date.now();
  return cache;
}

const mins = (sec) => Math.round(sec / 60);
const hoursSince = (iso, now) => (now - Date.parse(iso)) / 3600e3;
const when = (iso) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const cutMins = (e) => Math.max(1, Math.round((Date.parse(e.to) - Date.parse(e.from)) / 60000));
const cutText = (e) => (e.to ? `${when(e.from)}: ${e.nasOff ? 'NAS shut down, back after' : 'off for'} ${cutMins(e)} min` : `${when(e.from)}: still off`);

// Time left depends on how much is plugged in, so the last week is compared with the first week at a similar load.
// {now, then, ratio} in minutes, or null until there are two separate weeks to compare.
function ageing(days) {
  const d = (days || []).filter((x) => x.runtimeSec > 0);
  if (d.length < WEEK * 2) return null;
  const late = d.slice(-WEEK), load = median(late.map((x) => x.load ?? 0));
  const early = d.slice(0, -WEEK).filter((x) => Math.abs((x.load ?? 0) - load) <= LOAD_NEAR).slice(0, WEEK);
  if (early.length < 3) return null;
  const now = median(late.map((x) => x.runtimeSec)), then = median(early.map((x) => x.runtimeSec));
  return { now: mins(now), then: mins(then), ratio: now / then };
}

function upsAlerts(snap, now = Date.now()) {
  if (!snap || !snap.data) return [];
  const { ups, upsDays = [], upsEvents = [], error } = snap.data, out = [];
  const add = (id, level, title, why) => out.push({ id: `ups-${id}`, level, title, why, ...AT });
  const h = hoursSince(snap.at, now), last = upsEvents[upsEvents.length - 1];
  const cut = last && !last.to;
  if (h > STALE_H) {
    add('quiet', cut ? 'bad' : 'warn', cut ? 'Mains was off when the NAS last reported' : 'No battery backup reading', `Last one ${when(snap.at)}. The NAS, its helper or the broadband may be off.`);
    return out;
  }
  if (!ups || !ups.flags.length) {
    add('missing', 'warn', 'Battery backup not reporting', error ? `${error}.` : 'Home Assistant can’t read it: check the USB cable to the NAS and the UPS’s power.');
    return out;
  }
  const on = (f) => ups.flags.includes(f), left = ups.runtimeSec ? `${mins(ups.runtimeSec)} min left` : ups.charge !== null ? `${ups.charge}% left` : '';
  if (on('OB')) add('mains', 'bad', 'Mains power is off', `Running on battery${left ? `, ${left}` : ''}. The NAS shuts itself down safely first.`);
  else if (last && last.to && hoursSince(last.to, now) < 24) add('was-off', 'warn', 'Mains power was off', `${cutText(last)}.`);
  if (on('LB')) add('low', 'bad', 'Battery backup nearly empty', `${left || 'Low battery'}.`);
  if (on('RB') || /replace/i.test(ups.alarm || '')) add('replace', 'bad', 'Battery backup needs a new battery', 'The UPS itself is asking for one.');
  else {
    const a = ageing(upsDays);
    if (on('OL') && ups.charge >= 99 && ups.runtimeSec && mins(ups.runtimeSec) < SHORT_MIN) add('short', 'bad', `Battery backup lasts only ${mins(ups.runtimeSec)} min`, 'Too little to shut the NAS down safely. Replace the battery or unplug something.');
    else if (a && a.ratio < WORN) add('ageing', 'warn', 'Battery backup is wearing out', `${a.now} min when full, was ${a.then} min at a similar load.`);
  }
  if (on('OVER')) add('over', 'bad', 'Battery backup overloaded', `Load ${ups.load ?? '?'}%. Unplug something from it.`);
  return out;
}

function html(snap, now = Date.now()) {
  const note = (t) => `<div class="settings-note" style="margin:0;">${t}</div>`;
  if (!snap || !snap.data) return note('No reading yet: the NAS helper isn’t set up.');
  const { ups, upsDays = [], upsEvents = [], error } = snap.data, old = hoursSince(snap.at, now) > STALE_H;
  const stamp = note(`Read ${escapeHtml(when(snap.data.readAt || snap.at))}${old ? ' (old)' : ''}`);
  if (!ups || !ups.flags.length) return `${note(escapeHtml(error || 'Home Assistant can’t read the UPS.'))}${stamp}`;
  const onBattery = ups.flags.includes('OB'), a = ageing(upsDays);
  const row = (k, v) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid var(--line);"><span>${k}</span><strong style="text-align:right;">${v}</strong></div>`;
  const first = upsDays[0];
  const cuts = upsEvents.slice(-5).reverse();
  return `${row('Mains', `<span class="tag-chip tag-chip-${onBattery ? 'red' : 'green'}">${onBattery ? 'Off, on battery' : 'On'}</span>`)}
${row('Battery', ups.charge === null ? 'Not given' : `${ups.charge}%`)}
${row('Time left without mains', ups.runtimeSec ? `${mins(ups.runtimeSec)} min` : 'Not given')}
${row('Load', ups.load === null ? 'Not given' : `${ups.load}%`)}
${row('Battery health', a ? `${Math.round(a.ratio * 100)}% of ${a.then} min` : first ? `Measuring since ${escapeHtml(new Date(`${first.d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))}` : 'Needs the time-left reading')}
${ups.alarm ? row('UPS says', escapeHtml(ups.alarm)) : ''}
${row('Mains cuts', cuts.length ? cuts.map((e) => escapeHtml(cutText(e))).join('<br>') : 'None seen')}${stamp}`;
}

async function renderUps() {
  const el = document.getElementById('ups-status');
  if (!el) return;
  try { el.innerHTML = html(await readUps()); } catch (err) {
    el.innerHTML = `<div class="settings-note" style="margin:0;">${/Unknown snapshot/.test(err.message) ? 'The web server needs the new commands.php.' : escapeHtml(err.message)}</div>`;
  }
}

function initUps() {
  const item = document.getElementById('ups-status')?.closest('details');
  if (!item) return;
  item.addEventListener('toggle', () => { if (item.open) renderUps(); });
  if (item.open) renderUps();
}

function selfTest() {
  const now = Date.parse('2027-03-01T12:00:00Z'), iso = (h) => new Date(now - h * 3600e3).toISOString();
  const ups = { charge: 100, load: 13, runtimeSec: 2000, flags: ['OL'], status: 'Online', alarm: '' };
  const snap = (u, more = {}, h = 0) => ({ at: iso(h), data: { ups: u && { ...ups, ...u }, upsDays: [], upsEvents: [], error: '', ...more } });
  const ids = (s) => upsAlerts(s, now).map((x) => `${x.id.slice(4)}:${x.level}`).join(',');
  const days = (from, to, load2 = 13) => Array.from({ length: 30 }, (_, i) => ({ d: '2027-02-01', runtimeSec: i < 15 ? from : to, load: i < 15 ? 13 : load2 }));
  const cases = [
    ['fine', ids(snap({})), ''], ['nothing set up', ids(null), ''], ['never sent', ids({ at: null }), ''],
    ['mains off', ids(snap({ flags: ['OB', 'DISCHRG'] }, { upsEvents: [{ from: iso(0.1), to: '' }] })), 'mains:bad'],
    ['low', ids(snap({ flags: ['OB', 'LB'] })), 'mains:bad,low:bad'],
    ['cut 3 h ago', ids(snap({}, { upsEvents: [{ from: iso(3.2), to: iso(3) }] })), 'was-off:warn'],
    ['cut 2 days ago', ids(snap({}, { upsEvents: [{ from: iso(50), to: iso(49) }] })), ''],
    ['replace flag', ids(snap({ flags: ['OL', 'RB'] })), 'replace:bad'], ['replace alarm', ids(snap({ alarm: 'Replace battery!' })), 'replace:bad'],
    ['short', ids(snap({ runtimeSec: 500 })), 'short:bad'], ['short while charging is not judged', ids(snap({ runtimeSec: 500, charge: 60 })), ''],
    ['no time left given', ids(snap({ runtimeSec: null })), ''], ['overload', ids(snap({ flags: ['OL', 'OVER'], load: 104 })), 'over:bad'],
    ['wearing out', ids(snap({}, { upsDays: days(2000, 1300) })), 'ageing:warn'], ['steady', ids(snap({}, { upsDays: days(2000, 1900) })), ''],
    ['more plugged in is not wear', ids(snap({}, { upsDays: days(2000, 1300, 25) })), ''],
    ['too early to judge', ageing(days(2000, 1000).slice(0, 10)), null],
    ['quiet', ids(snap({}, {}, 5)), 'quiet:warn'], ['quiet in a cut', ids(snap({ flags: ['OB'] }, { upsEvents: [{ from: iso(5), to: '' }] }, 5)), 'quiet:bad'],
    ['not reporting', ids(snap(null, { error: 'Home Assistant refused the token' })), 'missing:warn'], ['no flags', ids(snap({ flags: [] })), 'missing:warn'],
    ['text is escaped', html(snap({ alarm: '<img src=x>' }), now).includes('<img'), false],
  ];
  const bad = cases.filter(([, got, want]) => got !== want);
  bad.forEach(([name, got, want]) => console.error(`ups selfTest: ${name}: got ${got}, want ${want}`));
  return { pass: cases.length - bad.length, fail: bad.length };
}

export { initUps, renderUps, readUps, upsAlerts, ageing, selfTest };
