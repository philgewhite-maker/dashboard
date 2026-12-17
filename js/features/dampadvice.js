// What to do about a humid room: for each Govee sensor over 60% RH, compares opening windows, the AC's Dry Mode and the
// small dehumidifier, and ranks the best two (two, because the first may already be running and not be enough).
//
// The comparison is on the water actually in the air (vapour pressure), not on RH alone: cold outdoor air at 90% RH is
// usually far drier than a room at 60%, and warm outdoor air at 60% can be wetter. Every option carries a "stop when":
// a temperature or the humidity the room's own sensor should read by then, whichever comes first.
//
// Readings: data.climateReading (climate.js, every 15 minutes while the app is open) or the NAS log's last step when
// that is newer. Outdoors: Open-Meteo for central London. Nothing here is stored except which equipment serves which
// room: data.prefs.dampKit {sensorId: {dehumidifier, dry, window}} (missing = worked out from the sensor's name).
// Nothing is switched on or off by this: it only advises.
import { snapshot } from '../homeagent.js';
import { getConfig } from '../sync/selfhost.js';
import { data, queueSave, onDataChange } from '../state.js';
import { escapeHtml } from '../utils.js';
import { HOME, WARN_RH, DAMP_RH, dewPoint, zoneOfSensor } from './climate.js';

const TARGET_RH = 55; // stop here rather than at 60, so the advice doesn't come straight back
const CHECK_MS = 15 * 60 * 1000;
const OUT_MAX_AGE_MS = 20 * 60 * 1000;
const READING_MAX_AGE_MS = 2 * 60 * 60 * 1000; // an older reading gives no advice
const MIN_PURGE_DROP = 4; // RH points an open window must be worth, once the room is warm again
// Opening a window cools the air faster than the walls, which then warm it back, so a sensor shows about half the cooling
// that plain mixing would give. An assumption, not a measurement.
const AIR_COOLING_SHARE = 0.5;
const HEATING_SEASON_C = 15; // below this outside, heat Dry Mode takes out has to be put back by the heating, at your cost
const COIL_DEW_C = 12; // Dry Mode only removes water while the room's dew point is above the chilled coil (assumed 12)
const KIT = [['window', 'Window'], ['dry', 'AC with Dry Mode'], ['dehumidifier', 'Dehumidifier nearby']];

let outdoor = null; // {at, now:{temp,rh,gust,rain}, hours:[{t,temp,rh}]}
let outdoorError = '';
let log = null; // the NAS's two-day climate log
let advice = []; // [{room, rh, temp, dew, options, trend, ...}], most humid first
let busy = false;
let lastSig = '';
const openWhy = new Set(); // which "Why" notes are open, kept across redraws

// ---- air ---------------------------------------------------------------------------------
const satVp = (t) => 6.112 * Math.exp((17.62 * t) / (243.12 + t)); // hPa
const vp = (t, rh) => (satVp(t) * rh) / 100;
const rhAt = (e, t) => (100 * e) / satVp(t);
const num = (v) => v != null && Number.isFinite(Number(v));
const deg = (t) => `${t.toFixed(1)}°`;

// Letting outdoor air in: how far to go, what the sensor will read at that point, and what it settles at once warm again.
function purge(room, out) {
const eIn = vp(room.temp, room.rh), eOut = vp(out.temp, out.rh);
const cooler = out.temp < room.temp;
const limit = cooler ? Math.max(17, Math.min(room.target || 20, room.temp) - 2.5) : Math.max(25, room.temp + 1.5);
const perAir = AIR_COOLING_SHARE * (room.temp - out.temp);
const toLimit = Math.abs(perAir) < 0.1 ? 1 : (room.temp - limit) / perAir;
const most = Math.max(0, Math.min(0.9, toLimit));
const wanted = eIn > eOut ? Math.max(0, (eIn - (TARGET_RH / 100) * satVp(room.temp)) / (eIn - eOut)) : 1;
const f = Math.min(most, wanted);
const e = eIn + f * (eOut - eIn);
const tempThen = room.temp - f * perAir;
return { drop: room.rh - rhAt(e, room.temp), settles: rhAt(e, room.temp), reads: rhAt(e, tempThen), tempThen, limit, cooler };
}

// ---- options for one room ------------------------------------------------------------------
// room: {name, temp, rh, target?, heating?, kit:{...}}; others: the other rooms' {name, kit}. Pure, for the self-test.
function optionsFor(room, out, others = []) {
const opts = [];
const dew = dewPoint(room.temp, room.rh);
const elsewhere = (k) => others.filter((r) => r.kit[k]).map((r) => r.name);
const place = (k) => (room.kit[k] ? { near: true, where: room.name } : elsewhere(k).length ? { near: false, where: elsewhere(k).join(' or ') } : null);

if (room.kit.window && out && num(out.temp) && num(out.rh)) {
const p = purge(room, out);
if (p.drop >= MIN_PURGE_DROP && !(out.gust >= 60)) {
const gap = Math.abs(room.temp - out.temp);
const mins = gap > 10 ? '10 to 15 minutes' : gap > 5 ? '20 to 30 minutes' : 'up to an hour';
// In cold weather the RH reading can hold or rise while the room cools, though the air is drying: then only temperature is a fair guide.
const rhHelps = p.reads <= room.rh - 3;
opts.push({
kind: 'window', short: 'open windows', title: `Open the window in ${room.name}`,
score: 30 + 4 * Math.min(p.drop, 16) - (out.rain > 0.5 ? 10 : 0) - (out.gust >= 45 ? 10 : 0),
why: `Outdoor air (${deg(out.temp)}, ${Math.round(out.rh)}%) would be ${Math.round(rhAt(vp(out.temp, out.rh), room.temp))}% at room temperature. Free and quickest.`,
stop: `Until the sensor reads ${deg(p.tempThen)}${rhHelps ? ` or ${Math.round(p.reads)}%` : ''}, roughly ${mins}. Once shut and back to ${deg(room.temp)}, expect about ${Math.round(p.settles)}%.${rhHelps ? '' : ' Go by temperature: the humidity reading may not fall until the room warms up again.'}`,
care: `Turn the dehumidifier and Dry Mode off first${room.heating ? ', and the heating in this room' : ''}.${out.rain > 0.5 ? ' It is raining.' : ''}`,
});
}
}

const ac = place('dry');
if (ac && dew >= COIL_DEW_C && room.temp >= 19.5) {
const floor = Math.max(18.5, Math.min(room.target || 20, room.temp) - 1.5);
const low = Math.min(floor, room.temp - 1);
// Dry Mode cools, so a thermostat set above where it stops would switch the heating on against it.
const fights = !room.heating && num(room.target) && low < room.target - 0.5;
// In the heating season the heat it removes comes back from the heating later, even if not straight away.
const cold = !!(out && num(out.temp) && out.temp < HEATING_SEASON_C);
const reheat = room.heating || fights || cold;
opts.push({
kind: 'dry', short: 'AC Dry Mode', title: `AC on Dry Mode in ${ac.where}${ac.near ? '' : ', doors open'}`,
score: 58 + Math.min(20, (dew - COIL_DEW_C) * 4) + (room.temp > 23 ? 10 : 0) - (room.temp < 20.5 ? 12 : 0) - (room.heating ? 25 : reheat ? 20 : 0) - (ac.near ? 0 : 25),
why: `The air holds enough water for the coil to take out (dew point ${deg(dew)}). You pay for the fan only, not the communal compressor.${reheat ? ' But it also cools the room, and in this weather your heating will have to put that heat back.' : ''}`,
stop: `Until the sensor reads ${TARGET_RH}% or cools to ${deg(low)}.`,
care: `Windows shut.${room.heating ? ' The heating is on here and would work against it: put it on Standby meanwhile.' : fights ? ' Put the heating here on Standby meanwhile, or it will come on against it.' : ''} If the air isn't cool after 10 minutes, the building's chilled supply may be off: use the other option.`,
});
}

const dh = place('dehumidifier');
if (dh && room.temp >= 10) {
const high = Math.max(25, room.temp + 1.5);
// It gives off all the power it uses as heat, which is useful while the heating would be on anyway.
const warmthUseful = room.heating || !!(out && num(out.temp) && out.temp < HEATING_SEASON_C);
opts.push({
kind: 'dehumidifier', short: 'dehumidifier', title: dh.near ? 'Dehumidifier in the hallway' : `Dehumidifier in the hallway, door to ${room.name} open`,
score: 50 + (warmthUseful ? 8 : 0) + (room.temp < 20.5 ? 10 : 0) - (room.temp > 24 ? 10 : 0) - (room.temp < 16 ? 15 : 0) - (dh.near ? 0 : 25),
why: `Works whatever the weather${dh.near ? ', and also catches the main bathroom' : ', but it is small and not in this room'}. Slower and uses your electricity, ${warmthUseful ? 'but that comes back as heat the room needs now.' : 'and warms the room slightly.'}`,
stop: `Until the sensor reads ${TARGET_RH}% or ${deg(high)}. Allow a few hours.`,
care: 'Windows shut, tank emptied.',
});
}
return opts.sort((a, b) => b.score - a.score).slice(0, 2);
}

// The first hour in the next 24 when a window becomes worth opening, for a room where it isn't now.
function nextPurgeHour(room, hours, now) {
if (!room.kit.window) return null;
return (hours || []).find((h) => h.t * 1000 > now && h.t * 1000 < now + 24 * 3600e3 && purge(room, h).drop >= MIN_PURGE_DROP + 2) || null;
}

// How long it has been over 60%, and which way it has moved in the last 90 minutes. rh: one value per step, oldest first.
function trendOf(rh, stepS, current) {
const v = [...(rh || [])];
while (v.length && v[v.length - 1] == null) v.pop();
if (!v.length) return null;
let n = 0, last = v.length;
for (let i = v.length - 1; i >= 0; i--) {
if (v[i] == null) { if (last - i > 6) break; continue; } // a gap of up to an hour doesn't end the spell
if (v[i] <= WARN_RH) break;
last = i; n = v.length - i;
}
const back = v[v.length - 1 - Math.round(5400 / stepS)];
return { hours: (n * stepS) / 3600, change: num(back) ? current - back : null, whole: n >= v.length - 1 };
}

// ---- gathering -------------------------------------------------------------------------------
function kitFor(sensor) {
const set = ((data.prefs || {}).dampKit || {})[sensor.id];
if (set) return { window: !!set.window, dry: !!set.dry, dehumidifier: !!set.dehumidifier };
const n = `${sensor.name || ''} ${zoneOfSensor(sensor)}`.toLowerCase();
const living = /kitchen|living|lounge|hall/.test(n);
const master = /master|main bed/.test(n);
return { window: !/bath|shower|ensuite wc|hall(?!.*kitchen)/.test(n), dry: living || master, dehumidifier: living };
}

function currentRooms(now = Date.now()) {
const r = data.climateReading;
const zones = (data.heatingReading && data.heatingReading.zones) || [];
return ((r && r.sensors) || []).map((s) => {
let { tempC: temp, rh } = s;
let at = s.online === false ? 0 : Number(r.fetchedAt) || 0;
const ser = log && log.series && log.series[`govee:${s.id}`];
if (ser && Array.isArray(ser.rh)) { // the NAS logs every 10 minutes, so its last step can be newer
for (let i = ser.rh.length - 1; i >= 0; i--) {
if (!num(ser.rh[i])) continue;
const t = Math.min(now, (log.t0 + (i + 1) * log.step) * 1000);
if (t > at + 10 * 60 * 1000 && num((ser.temp || [])[i])) { at = t; rh = Number(ser.rh[i]); temp = Number(ser.temp[i]); }
break;
}
}
const zoneName = zoneOfSensor(s);
const z = zones.find((x) => x.zone === zoneName) || {};
const name = String(zoneName || s.name || 'Sensor').replace(/(^|\s)[a-z]/g, (c) => c.toUpperCase());
return { id: s.id, name, temp, rh, at, target: num(z.target) ? Number(z.target) : null, heating: !!z.heating, kit: kitFor(s), logged: ser };
}).filter((x) => num(x.temp) && num(x.rh) && x.temp > -5 && x.temp < 45 && now - x.at < READING_MAX_AGE_MS);
}

function compute(now = Date.now()) {
const rooms = currentRooms(now);
const out = outdoor && now - outdoor.at < 3 * 3600e3 ? outdoor : null;
advice = rooms.filter((r) => r.rh > WARN_RH).sort((a, b) => b.rh - a.rh).map((r) => {
const options = optionsFor(r, out && out.now, rooms.filter((x) => x.id !== r.id));
const trend = r.logged ? trendOf(r.logged.rh, log.step, r.rh) : null;
const stuck = !!trend && trend.hours >= 3 && trend.change != null && trend.change > -1;
const later = out && !options.some((o) => o.kind === 'window') ? nextPurgeHour(r, out.hours, now) : null;
return { ...r, options, trend, stuck, later };
});
render();
const sig = JSON.stringify(advice.map((a) => [a.name, Math.round(a.rh), a.stuck, a.options.map((o) => o.kind)]));
if (sig !== lastSig) { lastSig = sig; window.dispatchEvent(new CustomEvent('damp-updated')); }
}

async function fetchOutdoorNow() {
const vars = 'temperature_2m,relative_humidity_2m,precipitation,wind_gusts_10m';
const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${HOME.lat}&longitude=${HOME.lon}&current=${vars}&hourly=temperature_2m,relative_humidity_2m&forecast_days=2&timeformat=unixtime&timezone=UTC`);
if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
const j = await res.json();
const c = j.current || {}, h = j.hourly || {};
if (!num(c.temperature_2m) || !num(c.relative_humidity_2m)) throw new Error('no current reading');
return {
at: Date.now(),
now: { temp: c.temperature_2m, rh: c.relative_humidity_2m, rain: Number(c.precipitation) || 0, gust: Number(c.wind_gusts_10m) || 0 },
hours: (h.time || []).map((t, i) => ({ t, temp: (h.temperature_2m || [])[i], rh: (h.relative_humidity_2m || [])[i] })).filter((x) => num(x.temp) && num(x.rh)),
};
}

// Weather is only fetched while a room is over 60%.
async function check() {
if (busy || document.hidden) return;
busy = true;
try {
if ((await getConfig()).configured) {
const s = await snapshot('climate-2d').catch(() => null);
const d = s && s.data;
if (d && Number(d.step) > 0 && Number.isFinite(Number(d.t0)) && d.series) log = { ...d, t0: Number(d.t0), step: Number(d.step) };
}
if (currentRooms().some((r) => r.rh > WARN_RH) && !(outdoor && Date.now() - outdoor.at < OUT_MAX_AGE_MS)) {
try { outdoor = await fetchOutdoorNow(); outdoorError = ''; } catch (e) { outdoorError = e.message || String(e); }
}
} catch (e) { console.warn('[damp] check failed', e); } finally { busy = false; }
compute();
}

// ---- showing it --------------------------------------------------------------------------------
const clockAt = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function trendText(a) {
if (!a.trend || a.trend.hours < 0.5) return '';
const h = a.trend.whole ? 'two days or more' : a.trend.hours < 1.5 ? 'about an hour' : `about ${Math.round(a.trend.hours)} hours`;
const c = a.trend.change == null ? '' : Math.abs(a.trend.change) < 1 ? ', steady over the last 90 minutes' : `, ${a.trend.change < 0 ? 'down' : 'up'} ${Math.abs(a.trend.change).toFixed(0)} points in the last 90 minutes`;
return `Over ${WARN_RH}% for ${h}${c}.`;
}

function roomHtml(a) {
const opts = a.options.map((o, i) => `<li><strong>${i + 1}. ${escapeHtml(o.title)}</strong>
<div>${escapeHtml(o.stop)}</div><details class="damp-why" data-damp-why="${escapeHtml(`${a.id}|${o.kind}`)}"${openWhy.has(`${a.id}|${o.kind}`) ? ' open' : ''}><summary>Why, and before you start</summary>${escapeHtml(o.why)} ${escapeHtml(o.care)}</details></li>`).join('');
const notes = [trendText(a)];
if (a.stuck && a.options.length > 1) notes.push('It isn’t falling: if you are already doing 1, try 2.');
if (a.later) notes.push(`Opening the window should become worthwhile around ${clockAt(a.later.t * 1000)}.`);
if (!outdoor && outdoorError && a.kit.window) notes.push(`Outdoor weather unavailable (${outdoorError}), so windows weren’t considered.`);
return `<div class="damp-room${a.rh >= DAMP_RH || a.stuck ? ' bad' : ''}">
<div class="damp-head"><span class="damp-name">${escapeHtml(a.name)}</span> ${Math.round(a.rh)}% at ${deg(a.temp)} <span class="cc-muted">read ${clockAt(a.at)}</span></div>
${opts ? `<ol class="damp-opts">${opts}</ol>` : '<div class="damp-why">Nothing set up here would help just now.</div>'}
${notes.filter(Boolean).length ? `<div class="damp-why">${escapeHtml(notes.filter(Boolean).join(' '))}</div>` : ''}</div>`;
}

function render() {
const el = document.getElementById('climate-advice');
if (el) {
el.hidden = !advice.length;
el.innerHTML = advice.length ? `${advice.map(roomHtml).join('')}<div class="damp-foot">Checked every 15 minutes while the app is open. <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#climate-settings">What each room has</span></div>` : '';
}
}

// For the ticker's Climate tile: one entry per humid room.
const dampAdvice = () => advice.map((a) => ({ room: a.name, rh: a.rh, bad: a.rh >= DAMP_RH || a.stuck, first: a.options[0] || null, second: a.options[1] || null, stuck: a.stuck }));

function renderKit() {
const el = document.getElementById('climate-damp-kit');
if (!el || el.contains(document.activeElement)) return;
const sensors = (data.climateReading && data.climateReading.sensors) || [];
el.innerHTML = sensors.length ? `<div class="climate-table-wrap"><table class="climate-table damp-kit"><thead><tr><th>Sensor</th>${KIT.map(([, l]) => `<th>${l}</th>`).join('')}</tr></thead><tbody>${sensors.map((s) => {
const kit = kitFor(s);
const name = s.name || 'Sensor';
return `<tr><td>${escapeHtml(name)}</td>${KIT.map(([k, l]) => `<td><input type="checkbox" data-damp-kit="${escapeHtml(s.id)}" data-damp-what="${k}" aria-label="${escapeHtml(`${name}: ${l}`)}"${kit[k] ? ' checked' : ''}></td>`).join('')}</tr>`;
}).join('')}</tbody></table></div>` : '';
}

function initDampAdvice() {
const panel = document.getElementById('climate-advice');
if (!panel) return;
panel.addEventListener('toggle', (e) => {
const k = e.target.dataset && e.target.dataset.dampWhy;
if (k) { if (e.target.open) openWhy.add(k); else openWhy.delete(k); }
}, true);
const kit = document.getElementById('climate-damp-kit');
if (kit) kit.addEventListener('change', (e) => {
const box = e.target.closest('[data-damp-kit]');
const s = box && ((data.climateReading || {}).sensors || []).find((x) => x.id === box.dataset.dampKit);
if (!s) return;
data.prefs.dampKit = { ...(data.prefs.dampKit || {}), [s.id]: { ...kitFor(s), [box.dataset.dampWhat]: box.checked } };
queueSave();
compute();
});
renderKit();
compute();
onDataChange(() => { renderKit(); compute(); });
window.addEventListener('climate-updated', () => { renderKit(); check(); });
setTimeout(check, 6000);
setInterval(check, CHECK_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
}

// For checking with made-up numbers from the console: showForTest({now, hours}, {t0, step, series}).
function showForTest(out, hist) { outdoor = out ? { at: Date.now(), hours: [], ...out } : null; log = hist || null; compute(); return advice; }

function selfTest() {
const res = [];
const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
const all = { window: true, dry: true, dehumidifier: true };
const kinds = (o) => o.map((x) => x.kind).join(',');
const k = (o) => ({ name: 'Kitchen', temp: 21, rh: 65, kit: all, ...o });
let o = optionsFor(k(), { temp: 5, rh: 85 });
ok('winter: window first, dehumidifier second (Dry Mode heat would need replacing)', kinds(o) === 'window,dehumidifier', kinds(o));
ok('winter: told to go by temperature', /Go by temperature/.test(o[0].stop), o[0].stop);
o = optionsFor(k({ heating: true }), { temp: 5, rh: 85 });
ok('winter with heating on: dehumidifier beats Dry Mode', kinds(o) === 'window,dehumidifier', kinds(o));
o = optionsFor(k({ target: 20, kit: { window: false, dry: true, dehumidifier: true } }), { temp: 8, rh: 95 });
ok('winter, no window, heating off: dehumidifier beats Dry Mode', kinds(o) === 'dehumidifier,dry', kinds(o));
o = optionsFor(k(), { temp: 18, rh: 95 });
ok('mild, no thermostat call: Dry Mode first', kinds(o)[0] === 'd' && o[0].kind === 'dry', kinds(o));
o = optionsFor(k({ temp: 25, rh: 66 }), { temp: 23, rh: 80 });
ok('muggy summer: no window, Dry Mode first', kinds(o) === 'dry,dehumidifier', kinds(o));
o = optionsFor(k({ temp: 18, rh: 68 }), { temp: 16, rh: 95 });
ok('cool and wet outside: dehumidifier only', kinds(o) === 'dehumidifier', kinds(o));
o = optionsFor(k(), { temp: 5, rh: 85, gust: 70 });
ok('gale: no window', !kinds(o).includes('window'), kinds(o));
o = optionsFor(k(), null);
ok('no weather: still two options', kinds(o) === 'dry,dehumidifier', kinds(o));
const bed = { name: 'Bedroom', temp: 21, rh: 66, kit: { window: true, dry: false, dehumidifier: false } };
o = optionsFor(bed, { temp: 20, rh: 95 }, [k(), { ...k(), name: 'Master', kit: { window: true, dry: true, dehumidifier: false } }]);
ok('bedroom borrows the others, doors open', kinds(o) === 'dry,dehumidifier' && /Kitchen or Master, doors open/.test(o[0].title), o[0] && o[0].title);
const p = purge(k(), { temp: 5, rh: 85 });
ok('purge never cools below 17', p.tempThen >= 17, p.tempThen);
ok('purge settles drier than now', p.settles < 65 && p.settles > 40, p.settles);
const t = trendOf([50, 58, 61, 62, null, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63], 600, 63);
ok('trend: length of the spell across a gap', Math.abs(t.hours - 13 / 6) < 0.01 && t.change === 0, JSON.stringify(t));
ok('trend: a spell that just ended is zero', trendOf([65, 65, 59], 600, 59).hours === 0);
return res;
}

export { initDampAdvice, dampAdvice, showForTest, selfTest };
