// What to do about a humid room: for each Govee sensor over 60% RH, compares opening windows, the AC's Dry Mode and the
// small dehumidifier, and ranks the best two (two, because the first may already be running and not be enough).
//
// The comparison is on the water actually in the air (vapour pressure), not on RH alone: cold outdoor air at 90% RH is
// usually far drier than a room at 60%, and warm outdoor air at 60% can be wetter. Every option carries a "stop when":
// a temperature or the humidity the room's own sensor should read by then, whichever comes first.
//
// Readings: data.climateReading (climate.js, every 15 minutes while the app is open) or the NAS log's last step when
// that is newer. Outdoors: Open-Meteo for central London. Nothing here is stored except which equipment serves which
// room: data.prefs.dampKit {sensorId: {dehumidifier, dry, window}} (missing = worked out from the sensor's name), and the prices
// the options are costed at: data.prefs.dampCosts {elecP, heatP} (pence per kWh; missing = DEFAULT_COSTS).
// Nothing is switched on or off by this: it only advises.
import { run, snapshot } from '../homeagent.js';
import { getConfig } from '../sync/selfhost.js';
import { data, queueSave, onDataChange } from '../state.js';
import { escapeHtml } from '../utils.js';
import { HOME, WARN_RH, DAMP_RH, dewPoint, zoneOfSensor, isDuctSensor } from './climate.js';
import { ductRole, adjustHist } from './sensorsetup.js';
import { notesText, notesOver, setNote, updateNote, removeNote, roomOf } from './climatenotes.js';

const TARGET_RH = 55; // stop here rather than at 60, so the advice doesn't come straight back
const CHECK_MS = 15 * 60 * 1000;
const LOG_STALE_MS = 25 * 60 * 1000;
const OUT_MAX_AGE_MS = 20 * 60 * 1000;
const READING_MAX_AGE_MS = 2 * 60 * 60 * 1000; // an older reading gives no advice
const MIN_PURGE_DROP = 10; // RH points an open window must be worth, once the room is warm again: less is not worth the faff and cold
// Opening a window cools the air faster than the walls, which then warm it back, so a sensor shows about half the cooling
// that plain mixing would give. An assumption, not a measurement.
const AIR_COOLING_SHARE = 0.5;
const COIL_DEW_C = 12; // Dry Mode only removes water while the room's dew point is above the chilled coil (assumed 12)
// ---- running costs: each option is costed per litre of water taken out, then for the litres this room needs ----------
// Assumptions, not measurements. Change them here if better figures turn up.
const ROOM_M3 = 40; // air in one room
const BUFFER = 3; // furnishings and walls hold about twice the air's water again, and give it up as the air dries
const DH_L_DAY = 6; // from its label: at 30° and 80%, on High
const DH_LOW = 0.65; // share of that it collects on Low
const DH_COIL_DEW = 5; // a small compressor unit collects next to nothing once the room's dew point falls to this
const DH_W = 150; // from its label
const DRY_SHARE = 0.15; // Dry Mode's cooling as a share of the AC's rating: a low setting, and these units underperform
const DRY_FAN_W = 40;
const LATENT_KWH_L = 0.68; // heat given off when a litre of water vapour condenses
const AIR_WH_M3K = 0.335; // heat to warm a cubic metre of air by one degree
const BALANCE_C = 15.5; // the UK degree-day base: below this outside, heat taken from a room is put back by the heating
const TIME_P_PER_H = 1; // each hour longer counts as 1p, so near-ties go to the quicker option (a preference, not physics)
const SLOW_H = 4; // longer than this on its own: suggest running the second option too
const DEFAULT_COSTS = { elecP: 25, heatP: 15 }; // pence per kWh: electricity, and heat through the HIU meter
const acKw = (where) => (/master/i.test(where) ? 5 : 7);
const costs = () => ({ ...DEFAULT_COSTS, ...((data.prefs || {}).dampCosts || {}) });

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
const rho = (t, rh) => (vp(t, rh) * 100) / (461.5 * (t + 273.15)); // water in the air, kg (so litres) per m³
const money = (p) => (p < 0.5 ? 'under 1p' : p < 99.5 ? `${Math.round(p)}p` : `£${(p / 100).toFixed(2)}`);
const hrs = (h) => (h < 0.75 ? `${Math.max(10, Math.round((h * 60) / 5) * 5)} min` : `${Math.round(h * 2) / 2} h`);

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
return { f, drop: room.rh - rhAt(e, room.temp), settles: rhAt(e, room.temp), reads: rhAt(e, tempThen), tempThen, limit, cooler };
}

// ---- options for one room ------------------------------------------------------------------
// room: {name, temp, rh, target?, heating?, kit:{...}}; others: the other rooms' {name, kit}; c: prices. Pure, for the self-test.
// Ranked by what it costs to bring the room to TARGET_RH, plus TIME_P_PER_H for each hour it takes.
function optionsAt(room, out, others = [], c = costs()) {
const opts = [];
const dew = dewPoint(room.temp, room.rh);
const elsewhere = (k) => others.filter((r) => r.kit[k]).map((r) => r.name);
const place = (k) => (room.kit[k] ? { near: true, where: room.name } : elsewhere(k).length ? { near: false, where: elsewhere(k).join(' or ') } : null);
// Water still being added (showers, cooking, breathing), from how fast this room's humidity has been rising: an option
// has to beat this before it gains any ground.
const gain = Math.max(0, Number(room.gainLph) || 0);
const net = (lph) => lph - gain;
const m3 = Number(room.m3) || ROOM_M3;
const need = Math.max(0.05, m3 * BUFFER * (rho(room.temp, room.rh) - rho(room.temp, TARGET_RH)));
// Heat taken out of the flat is put back by the heating (at c.heatP) in the heating season; outside it, it costs nothing.
const heatBack = room.heating || !!(out && num(out.temp) && out.temp < BALANCE_C);
const add = (o, perL, hours) => opts.push({ ...o, perL, hours, cost: perL * need, rank: perL * need + TIME_P_PER_H * Math.min(hours, 48) });

if (room.kit.window && out && num(out.temp) && num(out.rh) && !(out.rain > 2)) {
const p = purge(room, out);
if (p.drop >= MIN_PURGE_DROP && !(out.gust >= 60)) {
const gap = Math.abs(room.temp - out.temp);
const mins = gap > 10 ? '10 to 15 minutes' : gap > 5 ? '20 to 30 minutes' : 'up to an hour';
const litres = p.f * m3 * (rho(room.temp, room.rh) - rho(out.temp, out.rh));
const lostKwh = heatBack ? (p.f * m3 * AIR_WH_M3K * Math.max(0, room.temp - out.temp)) / 1000 : 0;
const perL = (lostKwh * c.heatP) / Math.max(0.01, litres);
// In cold weather the RH reading can hold or rise while the room cools, though the air is drying: then only temperature is a fair guide.
const rhHelps = p.reads <= room.rh - 3;
add({
kind: 'window', short: 'open windows', title: 'Window', targetRh: rhHelps ? Math.round(p.reads) : null, targetTemp: p.tempThen,
brief: `Window to ${rhHelps ? `${Math.round(p.reads)}% or ` : ''}${Math.round(p.tempThen)}°`,
why: `${rhHelps ? '' : 'Go by temperature: the humidity reading may not fall until the room warms up again. '}Once shut and back to ${deg(room.temp)}, expect about ${Math.round(p.settles)}%. Outdoor air (${deg(out.temp)}, ${Math.round(out.rh)}%) would be ${Math.round(rhAt(vp(out.temp, out.rh), room.temp))}% at room temperature. One airing: ~${litres.toFixed(2)} L, from the air only (furnishings refill it)${lostKwh ? ` , ${lostKwh.toFixed(2)} kWh heat lost: ${money(perL)}/L` : ', at no cost'}.`,
stop: `until ${rhHelps ? `${Math.round(p.reads)}% or ` : ''}${deg(p.tempThen)} (${mins.replace(' minutes', ' min').replace(' to ', '–')})`,
care: `Turn the dehumidifier and Dry Mode off first${room.heating ? ', and the heating in this room' : ''}.${out.rain > 0.5 ? ' It is raining.' : ''}`,
}, perL, gap > 10 ? 0.2 : gap > 5 ? 0.4 : 0.8);
}
}

const ac = place('dry');
if (ac && dew >= COIL_DEW_C && room.temp >= 19.5) {
const floor = Math.max(18.5, Math.min(room.target || 20, room.temp) - 1.5);
const low = Math.min(floor, room.temp - 1);
// Dry Mode cools, so a thermostat set above where it stops would switch the heating on against it.
const fights = !room.heating && num(room.target) && low < room.target - 0.5;
const reheat = heatBack || fights;
const kw = acKw(ac.where) * DRY_SHARE;
const latent = Math.min(0.5, Math.max(0.05, (dew - COIL_DEW_C) / 8)); // the wetter the air, the more of the coil's work goes on water
const lph = ((kw * latent) / LATENT_KWH_L) * (ac.near ? 1 : 0.5);
const coolKwhL = (LATENT_KWH_L * (1 - latent)) / latent;
const perL = (DRY_FAN_W / 1000 / lph) * c.elecP + (reheat ? coolKwhL * c.heatP : 0);
const hours = net(lph) > 0 ? need / net(lph) : Infinity;
add({
kind: 'dry', targetRh: TARGET_RH, targetTemp: low, short: 'AC Dry Mode', title: `Dry Mode${ac.near ? '' : ` (${ac.where}, doors open)`}`,
brief: `Dry Mode to ${TARGET_RH}% or ${Math.round(low)}°`,
why: `The air holds enough water for the coil to take out (dew point ${deg(dew)}): about ${lph.toFixed(2)} L an hour. You pay for the fan, not the communal compressor${reheat ? `, but it also takes about ${coolKwhL.toFixed(1)} kWh of heat out per litre, which your heating puts back` : ''}: ${money(perL)} a litre, ${money(perL * need)} to get to ${TARGET_RH}%.`,
stop: `until ${TARGET_RH}% or ${deg(low)}${slowText(hours)}`,
care: `Windows shut.${room.heating ? ' The heating is on here and would work against it: put it on Standby meanwhile.' : fights ? ' Put the heating here on Standby meanwhile, or it will come on against it.' : ''} If the air isn't cool after 10 minutes, the building's chilled supply may be off: use the other option.`,
}, perL, hours);
}

const dh = place('dehumidifier');
if (dh && room.temp >= 10) {
const share = Math.min(1, (dew - DH_COIL_DEW) / (dewPoint(30, 80) - DH_COIL_DEW));
const lph = (DH_L_DAY / 24) * share * (dh.near ? 1 : 0.5);
if (lph >= 0.01) {
const kwhL = DH_W / 1000 / lph;
// All the power it draws ends up as heat in the flat, plus the heat from the water condensing.
const perL = kwhL * c.elecP - (heatBack ? (kwhL + LATENT_KWH_L) * c.heatP : 0);
const hours = net(lph) > 0 ? need / net(lph) : Infinity;
add({
kind: 'dehumidifier', targetRh: TARGET_RH, targetTemp: null, short: 'dehumidifier', title: dh.near ? 'Dehumidifier on High' : 'Dehumidifier on High (door open)',
brief: `Dehumidifier High${Number.isFinite(hours) ? `, ~${hrs(hours)}` : ''}`,
why: `Works whatever the weather${dh.near ? ', and also catches the main bathroom' : ', but it is small and not in this room'}: about ${lph.toFixed(2)} L an hour here, using ${kwhL.toFixed(1)} kWh a litre${heatBack ? ', which comes back as heat the heating would otherwise supply' : ' and warming the room slightly'}: ${money(perL)} a litre, ${money(perL * need)} to get to ${TARGET_RH}%.`,
stop: `it stops itself at ${TARGET_RH}%${Number.isFinite(hours) ? "" : slowText(hours)}`,
care: `Windows shut, tank emptied. Low collects only about ${Math.round(DH_LOW * 100)}% as much, roughly ${(lph * DH_LOW * 24).toFixed(1)} L a day here.`,
}, perL, hours);
}
}
return opts.sort((a, b) => a.rank - b.rank).slice(0, 2);
}

function slowText(hours) {
if (!Number.isFinite(hours)) return ' · can\'t keep up: run both';
return hours > SLOW_H ? ` · ~${hrs(hours)}: run both` : '';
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
// ---- The room table (Settings): volume, where its replacement air comes from, MVHR terminal. prefs.roomInfo[sensorId] ----
const MVHR_KINDS = [['supply', 'Supply'], ['extract', 'Extract'], ['both', 'Both'], ['none', 'None']];
const roomText = (s) => `${s.name || ''} ${zoneOfSensor(s) || ''}`.toLowerCase();
const isWet = (s) => WET_RE.test(roomText(s));
const isLiving = (s) => /kitchen|living|lounge|hall/.test(roomText(s));
const info = (id) => (((data.prefs || {}).roomInfo || {})[id]) || {};
const roomSensors = () => ((data.climateReading && data.climateReading.sensors) || []).filter((x) => !isDuctSensor(x));
// First guesses, until set: wet rooms 15.6 m³, open-plan living 125 m³, other rooms 35 m³.
const defaultM3 = (s) => (isWet(s) ? WET_M3_DEFAULT : isLiving(s) ? 125 : 35);
function roomM3(s) {
const set = Number(info(s.id).m3) || Number(((data.prefs || {}).wetRoomM3 || {})[s.id]);
return set > 0 ? set : defaultM3(s);
}
// The room whose air replaces what a wet room's extract takes: an en suite's bedroom, else the kitchen/hall.
function airFrom(s, list = roomSensors()) {
const set = info(s.id).from;
if (set === 'none') return null;
const pick = set && list.find((x) => x.id === set);
if (pick) return pick;
if (!isWet(s)) return null;
const others = list.filter((x) => x.id !== s.id && !isWet(x));
if (/en ?-?suite/.test(roomText(s))) { const m = others.find((x) => /master|main bed|bedroom 1\b/.test(roomText(x))); if (m) return m; }
return others.find((x) => /kitchen/.test(roomText(x))) || others.find(isLiving) || null;
}
function mvhrOf(s) {
const set = info(s.id).mvhr;
if (set) return set;
return isWet(s) ? 'extract' : isLiving(s) ? 'both' : /bed|master|double|single|twin|guest|nursery|study/.test(roomText(s)) ? 'supply' : 'none';
}

function kitFor(sensor) {
const set = ((data.prefs || {}).dampKit || {})[sensor.id];
if (set) return { window: !!set.window, dry: !!set.dry, dehumidifier: !!set.dehumidifier };
const n = `${sensor.name || ''} ${zoneOfSensor(sensor)}`.toLowerCase();
const living = /kitchen|living|lounge|hall/.test(n);
const master = /master|main bed/.test(n);
return { window: !/bath|shower|en ?-?suite|wc|hall(?!.*kitchen)/.test(n), dry: living || master, dehumidifier: living };
}

function currentRooms(now = Date.now()) {
const r = data.climateReading;
const zones = (data.heatingReading && data.heatingReading.zones) || [];
return ((r && r.sensors) || []).filter((s) => !isDuctSensor(s)).map((s) => {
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
return { id: s.id, name, room: roomOf(s), m3: roomM3(s), temp, rh, at, target: num(z.target) ? Number(z.target) : null, heating: !!z.heating, kit: kitFor(s), logged: ser };
}).filter((x) => num(x.temp) && num(x.rh) && x.temp > -5 && x.temp < 45 && now - x.at < READING_MAX_AGE_MS);
}

// ---- "Doing it": a run of one option, logged as a climate note, until it reaches its target or an hour is up ----
const RUN_NOTE = { window: ['window', 'open'], dry: ['dry', 'on'], dehumidifier: ['dehumidifier', 'high'] };
const RUN_MAX = 3600e3, RUN_CHECK = 1800e3;
const sensorFor = (id) => ((data.climateReading && data.climateReading.sensors) || []).find((x) => x.id === id);
const sameName = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const runs = (room) => (Array.isArray(data.climateNotes) ? data.climateNotes : []).filter((n) => n.run && (!room || sameName(n.room, room)));
const liveRun = (room, now) => runs(room).find((n) => !n.run.end && n.from <= now && now < n.to) || null;
const reached = (run, r) => (run.targetRh != null && r.rh <= run.targetRh) || (run.targetTemp != null && r.temp <= run.targetTemp);
// %/h and g/m³/h from start to end; negative = drying.
function runRate(n) {
const e = n.run.end, h = (e.at - n.from) / 3600e3;
if (!(h > 0.1) || !num(e.rh) || !num(e.temp)) return null;
return { pctH: (e.rh - n.run.startRh) / h, gH: (rho(e.temp, e.rh) - rho(n.run.startTemp, n.run.startRh)) * 1000 / h, mins: Math.round(h * 60) };
}
// Close runs that have reached their target or run out of time. A run whose hour ended while the app was shut
// takes its end reading from the NAS log. Returns true if any changed.
function settleRuns(rooms, now) {
let changed = false;
runs().filter((n) => !n.run.end && now >= n.from).forEach((n) => {
const r = rooms.find((x) => sameName(x.room, n.room));
let end = null;
if (r && now < n.to + 20 * 60e3) {
const hit = reached(n.run, r);
if (hit || now >= n.to) end = { at: hit ? Math.min(now, n.to) : now, rh: r.rh, temp: r.temp, reached: hit };
} else if (now >= n.to) {
const ser = r && r.logged;
const i = ser && log ? Math.floor((n.to / 1000 - log.t0) / log.step) - 1 : -1;
const rh = i >= 0 ? Number(ser.rh[i]) : NaN, temp = i >= 0 ? Number((ser.temp || [])[i]) : NaN;
end = num(rh) && num(temp) ? { at: n.to, rh, temp, reached: reached(n.run, { rh, temp }) } : { at: n.to, rh: null, temp: null, reached: false };
}
if (end) { updateNote(n.id, { to: end.at, run: { ...n.run, end } }); changed = true; }
});
return changed;
}
// What has been measured for an option in this room: mean %/h, runs, mean minutes to target.
function measured(room, kind) {
const done = runs(room).filter((n) => n.kind === RUN_NOTE[kind][0] && n.run.end).map((n) => ({ n, r: runRate(n) })).filter((x) => x.r);
if (!done.length) return null;
const hit = done.filter((x) => x.n.run.end.reached);
return { n: done.length, pctH: done.reduce((a, x) => a + x.r.pctH, 0) / done.length, toTarget: hit.length ? hit.reduce((a, x) => a + x.r.mins, 0) / hit.length : null };
}
function startRun(a, o) {
const [kind, value] = RUN_NOTE[o.kind];
const now = Date.now();
setNote({ kind, value, room: a.room, from: now, to: now + RUN_MAX, run: { opt: o.kind, title: o.title, startRh: a.rh, startTemp: a.temp, targetRh: o.targetRh, targetTemp: o.targetTemp } });
}
function stopRun(id) {
const n = runs().find((x) => x.id === id);
if (!n) return;
const r = advice.find((x) => sameName(x.room, n.room)) || currentRooms().find((x) => sameName(x.room, n.room));
const now = Date.now();
if (r && now - n.from > 6 * 60e3) updateNote(id, { to: now, run: { ...n.run, end: { at: now, rh: r.rh, temp: r.temp, reached: reached(n.run, r) } } });
else removeNote(id); // stopped within a few minutes: a mis-tap, not a run
}
const RUN_LABEL = { window: 'Window open', dry: 'Dry Mode on', dehumidifier: 'Dehumidifier High' };
const runBrief = (n) => RUN_LABEL[n.run.opt] || n.kind;

function compute(now = Date.now()) {
const rooms = currentRooms(now);
const out = outdoor && now - outdoor.at < 3 * 3600e3 ? outdoor : null;
if (settleRuns(rooms, now)) return; // the notes-changed event runs compute again
advice = rooms.filter((r) => r.rh > WARN_RH || liveRun(r.room, now)).sort((a, b) => b.rh - a.rh).map((r) => {
const trend = r.logged ? trendOf(r.logged.rh, log.step, r.rh) : null;
const gainLph = trend && trend.change > 0 ? (r.m3 * BUFFER * (rho(r.temp, r.rh) - rho(r.temp, r.rh - trend.change))) / 1.5 : 0;
const options = optionsAt({ ...r, gainLph }, out && out.now, rooms.filter((x) => x.id !== r.id));
const stuck = !!trend && trend.hours >= 3 && trend.change != null && trend.change > -1;
const later = out && !options.some((o) => o.kind === 'window') ? nextPurgeHour(r, out.hours, now) : null;
const run = liveRun(r.room, now);
// Falling less than 1 point after half an hour: show the options again.
const runSlow = !!run && now - run.from >= RUN_CHECK && r.rh > run.run.startRh - 1;
return { ...r, options, trend, stuck, later, run, runSlow };
});
render();
computeShowers();
renderShowers();
computeMvhr(now);
renderMvhr();
const sig = JSON.stringify(advice.map((a) => [a.name, Math.round(a.rh), a.stuck, a.options.map((o) => o.kind), a.run && a.run.id, a.runSlow]));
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
let d = s && s.data;
const age = s ? Date.now() - Date.parse(s.at) : Infinity;
if (!(d && age < LOG_STALE_MS)) { // the pushed copy has stopped or is late: ask the agent itself
const to = Math.floor(Date.now() / 1000);
const live = await run('climate.history', { from: to - 2 * 86400, to }, { timeoutMs: 60000 }).catch(() => null);
if (live && Number(live.step) > 0) d = live;
}
if (d && Number(d.step) > 0 && Number.isFinite(Number(d.t0)) && d.series) {
const h = { ...d, t0: Number(d.t0), step: Number(d.step) };
log = adjustHist(h, { rooms: true }); // rooms only: a sensor on a duct or the shelf doesn't count for its room
ductLog = adjustHist(h);
}
}
if (currentRooms().some((r) => r.rh > WARN_RH) && !(outdoor && Date.now() - outdoor.at < OUT_MAX_AGE_MS)) {
try { outdoor = await fetchOutdoorNow(); outdoorError = ''; } catch (e) { outdoorError = e.message || String(e); }
}
} catch (e) { console.warn('[damp] check failed', e); } finally { busy = false; }
compute();
}

// ---- shower clear-out: how fast a wet room's extra water leaves -----------------------------------
// After a shower, the water above what the incoming air carries (the Kitchen sensor's, as most of the replacement air
// comes from there) should fall away exponentially at the room's air-change rate. That rate times the room's volume is
// the extract actually working. A lower bound: wet towels and surfaces keep giving water back, which slows the fall.
// Wet surfaces and towels then keep giving water back, which holds the room above the incoming air. So the fall is fitted
// as a decay towards a plateau: the decay rate is the air being changed, the plateau the surfaces' steady release
// (release = plateau × air changes × volume). Half-hourly gradients are shown too: a rate that falls hour by hour is
// that release taking over.
// Temperature is fitted alongside as a cross-check only: walls and the heated floor take up and give back heat too, so
// it falls for reasons other than the air leaving. Humidity falling much slower than temperature points at wet surfaces.
const WET_RE = /bath|shower|en ?-?suite/i;
const WET_M3_DEFAULT = 15.6; // a 2.5 m cube
const PART_F_LS = 8; // Approved Document F: minimum high-rate extract from a bathroom on continuous mechanical ventilation

function fitDecay(pts) { // [[hours, excess]] -> {k per hour, r2}
const xs = pts.map((q) => q[0]), ys = pts.map((q) => Math.log(q[1]));
const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
let sxy = 0, sxx = 0, syy = 0;
xs.forEach((x, i) => { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) ** 2; syy += (ys[i] - my) ** 2; });
const slope = sxy / sxx;
return { k: -slope, a: my - slope * mx, r2: syy ? (sxy * sxy) / (sxx * syy) : 1 };
}

// Excess = plateau + A·e^(−k·t): the plateau found by trying levels below the lowest reading and keeping the best fit.
function fitPlateau(pts) {
const lo = Math.min(...pts.map((q) => q[1])) * 0.98;
const tryS = (S) => {
const f = fitDecay(pts.map(([t, x]) => [t, x - S]));
return f.k > 0 ? { S, k: f.k, a: f.a, sse: pts.reduce((sum, [t, x]) => sum + (x - (S + Math.exp(f.a - f.k * t))) ** 2, 0) } : null;
};
let best = null;
const keep = (c) => { if (c && (!best || c.sse < best.sse)) best = c; };
for (let i = 0; i <= 40; i++) keep(tryS((lo * i) / 40));
if (best) { const s0 = best.S, d = lo / 40; for (let i = -20; i <= 20; i++) { const S = s0 + (d * i) / 20; if (S >= 0 && S <= lo) keep(tryS(S)); } }
return best;
}

// Wet towels left in the room: what they give back is worked out and taken off, instead of being read as weak extract.
// They dry at a falling rate, dM/dt = -k × (dryness of the air ÷ 8.7 g/m³) × M, the dryness being measured in the room.
// 8.7 is air at 24° and 60%. The grams are estimates. k per hour: a towel spread flat 0.52, bunched on a hook 0.15 (both
// calculated, not measured), so the answer is a range between the two. A mat dries from one side: about 0.15.
const TOWEL_G = 80, MAT_G = 50, DRY_REF = 8.7;
const textiles = (value) => {
  const mat = [MAT_G, 0.15];
  return value === 'towel + mat' ? [[[TOWEL_G, 0.15], mat], [[TOWEL_G, 0.52], mat]] : value === 'mat' ? [[mat]] : null;
};
// curve: [[minutes from the peak, extra g/m³, dryness g/m³ (missing on showers kept before v1077: estimated)]].
// parts: [[grams, k]]. -> {ach, plateau, fit: [[minutes, g/m³]]} or null. Pure, for the self-test.
function towelFit(curve, m3, parts) {
  const pts = curve.filter((q) => q[0] >= 0);
  const n = pts.length, N = 20;
  if (n < 4 || pts[0][0] !== 0) return null;
  const top = Math.max(...pts.map((q) => q[1]));
  const dry = pts.map(([, x, d]) => Math.max(0, num(d) ? Number(d) : DRY_REF * (1 - (0.72 * x) / top)));
  let left = parts.map((q) => q[0]);
  const give = []; // g/m³ per hour, in N slices between readings
  for (let i = 0; i < n - 1; i++) {
    const h = (pts[i + 1][0] - pts[i][0]) / 60 / N;
    for (let s = 0; s < N; s++) {
      const d = dry[i] + ((dry[i + 1] - dry[i]) * (s + 0.5)) / N;
      const out = left.map((m, j) => (parts[j][1] * d * m) / DRY_REF);
      left = left.map((m, j) => Math.max(0, m - h * out[j]));
      give.push([h, out.reduce((a, b) => a + b, 0) / m3]);
    }
  }
  let best = null;
  for (let k = 0.1; k < 10; k *= 1.02) {
    let y = 0;
    const held = [0];
    give.forEach(([h, g], i) => { y = y * Math.exp(-k * h) + g * h; if ((i + 1) % N === 0) held.push(y); });
    const e = [], r = [];
    for (let i = 1; i < n; i++) { e.push(Math.exp((-k * pts[i][0]) / 60)); r.push(pts[i][1] - held[i]); }
    const c = e.length, ee = e.reduce((a, v) => a + v * v, 0), es = e.reduce((a, v) => a + v, 0);
    const er = e.reduce((a, v, i) => a + v * r[i], 0), rs = r.reduce((a, v) => a + v, 0);
    const det = ee * c - es * es;
    const S = c >= 5 && det > 1e-9 ? Math.max(0, (ee * rs - es * er) / det) : 0;
    const A = (er - S * es) / ee;
    const sse = e.reduce((a, v, i) => a + (r[i] - A * v - S) ** 2, 0);
    if (A > 0 && (!best || sse < best.sse)) best = { sse, ach: k, plateau: S, fit: e.map((v, i) => [pts[i + 1][0], A * v + S + held[i + 1]]) };
  }
  return best;
}

// Water on tiles, glass, the bath and paint evaporates back too, by an amount the curve cannot show: in simulated showers
// with 60-300 g left on surfaces and a true 8 l/s, every fit tried read low, at about 3 to 6. So a shower's figure is
// shown as "at least" (≥). A steam test, a rise kept too dry to wet any surface, has nothing to evaporate back: its
// figure is shown as it is and leads the summary.

// Air-change rate over each half hour after the peak.
function halfHourRates(pts) {
const out = [];
for (let a = pts[0][0]; a < pts[pts.length - 1][0] - 0.25; a += 0.5) {
const w = pts.filter(([t]) => t >= a - 1e-6 && t <= a + 0.5 + 1e-6);
if (w.length >= 3) out.push(fitDecay(w).k);
}
return out;
}

const ANOTHER_G = 2; // g/m³ back up from the lowest point: a new shower. Smaller rebounds are common in minute-by-minute data.
// The log reaches the app up to about half an hour late, so the live reading goes on its end. Pure, for the self-test.
function withLive(lg, sensors, atMs) {
  if (!lg || !lg.series) return lg;
  const i = Math.floor((atMs / 1000 - lg.t0) / lg.step);
  const series = { ...lg.series };
  let added = false;
  (sensors || []).forEach((x) => {
    const k = `govee:${x.id}`, sr = series[k];
    if (x.online === false || !sr || !Array.isArray(sr.rh) || !Array.isArray(sr.temp) || !num(x.rh) || !num(x.tempC)) return;
    if (i < sr.rh.length - 1 || i > sr.rh.length + 12 || num(sr.rh[i])) return;
    const rh = [...sr.rh], temp = [...sr.temp];
    while (rh.length <= i) { rh.push(null); temp.push(null); }
    rh[i] = Number(x.rh); temp[i] = Number(x.tempC);
    series[k] = { ...sr, rh, temp };
    added = true;
  });
  return added ? { ...lg, series } : lg;
}

// wet, ref: {temp:[], rh:[]} on the same steps (ref may be null); stepS: seconds per step. Pure, for the self-test.
function showerDecays(wet, ref, stepS) {
const n = (wet.rh || []).length;
const at = (sr, i) => (sr && num(sr.temp[i]) && num(sr.rh[i]) ? rho(Number(sr.temp[i]), Number(sr.rh[i])) * 1000 : null); // g/m³
const found = [];
const rise = Math.max(1, Math.round(1800 / stepS));
for (let p = 1; p < n - 3; p++) {
const rp = Number(wet.rh[p]);
if (!num(wet.rh[p]) || (num(wet.rh[p - 1]) && Number(wet.rh[p - 1]) > rp) || !(num(wet.rh[p + 1]) && Number(wet.rh[p + 1]) <= rp)) continue;
const from = Math.max(0, p - rise);
let lo = Infinity;
for (let j = from; j < p; j++) if (num(wet.rh[j])) lo = Math.min(lo, Number(wet.rh[j]));
if (!(rp - lo >= 10)) continue; // a rise of 10 points or more within half an hour, peaking here
const before = at(wet, from), tBefore = Number(wet.temp[from]);
const base = (j) => at(ref, j) ?? before;
const baseT = (j) => (ref && num(ref.temp[j]) ? Number(ref.temp[j]) : tBefore);
const peak = at(wet, p) - base(p);
if (!(peak >= 2)) continue;
// From the step after the peak: the shower may still have been running at the peak.
const water = [], heat = [];
let low = Infinity, end = p, gap = 0, fitting = true, fitTo = 0;
for (let j = p + 1; j < Math.min(n, p + 1 + Math.round(10800 / stepS)); j++) {
const a = at(wet, j), b = base(j);
if (a == null || b == null) { if (++gap * stepS > 2400) break; continue; } // a missed reading or two is not the end
gap = 0;
const x = a - b;
if (x > low + ANOTHER_G) break; // another shower
low = Math.min(low, x);
end = j;
// The rebound of a door or a wet towel stays on the chart, but the fit stops at it.
if (x < 0.1 || x > low + 0.5) fitting = false;
if (!fitting) continue;
fitTo = Math.round(((j - p) * stepS) / 60);
water.push([((j - p) * stepS) / 3600, x]);
const tx = Number(wet.temp[j]) - baseT(j);
if (num(wet.temp[j]) && num(tx) && tx > 0.3 && heat.length === water.length - 1) heat.push([((j - p) * stepS) / 3600, tx]);
}
if (water.length < 3) continue;
const w = fitDecay(water), h = heat.length >= 2 ? fitDecay(heat) : null; // heat often clears within two readings
if (!(w.k > 0)) continue;
// A plateau under half a g/m³ is within what two sensors can disagree by: then the single gradient stands.
const pl = water.length >= 5 ? fitPlateau(water) : null;
const plateau = pl && pl.S >= 0.5 ? pl : null;
// What is left two hours on (if no new shower by then): water that hangs on points at wet surfaces giving it back.
const two = p + Math.round(7200 / stepS);
const left = two <= end && at(wet, two) != null && base(two) != null ? at(wet, two) - base(two) : null;
// The curve for the chart: minutes from the peak, extra water in g/m³, from half an hour before.
const curve = [];
for (let j = Math.max(0, p - rise); j <= end; j++) { const a = at(wet, j), b = base(j); if (a != null && b != null) curve.push([Math.round(((j - p) * stepS) / 60), Math.round((a - b) * 100) / 100, Math.round((rho(Number(wet.temp[j]), 100) * 1000 - a) * 100) / 100]); }
found.push({ i: p, own: at(ref, p) == null, left, curve, fitTo, fitA: plateau ? Math.exp(plateau.a) : Math.exp(w.a), peakRh: rp, peakG: peak, ach: plateau ? plateau.k : w.k, plateau: plateau ? plateau.S : 0, rates: halfHourRates(water), r2: w.r2, n: water.length, halfMin: (Math.LN2 / w.k) * 60, tempHalfMin: h && h.k > 0 ? (Math.LN2 / h.k) * 60 : null });
p = end;
}
return found;
}

let showerRows = [];
let showerOpen = false;
const KEEP_SHOWERS = 150;
// One-click tags under each shower chart: [kind, value, label, room-specific]. Each covers 30 min before to 2 h after.
const SHOWER_TAGS = [['door', 'closed', 'Door shut', true], ['door', 'open', 'Door open', true], ['towels', 'towel + mat', 'Towel + mat in', true], ['towels', 'mat', 'Mat in', true], ['towels', 'none', 'Neither in', true], ['window', 'open', 'Window open', true], ['boost', 'on', 'Boost on', false], ['bypass', 'on', 'Bypass on', false], ['wiped', 'yes', 'Wiped down', true], ['steam', 'yes', 'Steam test', true], ['shower', 'me', 'Mine', true]];
const tagSpan = (at) => [at - 1800e3, at + 7200e3];
const tagNotes = (e, [kind, value, , roomly]) => notesOver(...tagSpan(e.at), roomly ? e.room : '').filter((n) => n.kind === kind && n.value === value && (!roomly || (n.room || '').toLowerCase() === e.room.toLowerCase()));

// The same shower is found at a slightly different time on each read, as the log's 10-minute steps slide with the clock.
// So peaks of one sensor within 20 minutes are one shower: the fullest record stands for it (one marked "not a shower"
// first), the same one on every device. Repeats saved before v1078 stay in the store, unseen, and are the first to go
// when the list is full: removing them together would look like a lost list to the record store.
const SAME_SHOWER = 20 * 60e3;
const span = (e) => (e.curve && e.curve.length) || e.n || 0; // the fit can stop before the curve does
const betterShower = (a, b) => (b.skip ? 1 : 0) - (a.skip ? 1 : 0) || span(b) - span(a) || a.at - b.at || (a.id < b.id ? -1 : 1);
const sameShower = (a, b) => a.sensorId === b.sensorId && Math.abs(a.at - b.at) <= SAME_SHOWER;
function oneEach(list) {
  const out = [];
  [...list].sort(betterShower).forEach((x) => { if (!out.some((y) => sameShower(x, y))) out.push(x); });
  return out.sort((a, b) => b.at - a.at);
}
// Puts the showers found now into the saved list: new ones are added, one still drying out gets its longer curve.
// Returns the new list, or null when nothing changed. Pure, for the self-test.
function keepShowers(saved, found, cap = KEEP_SHOWERS) {
  let list = saved, changed = false;
  found.forEach((f) => {
    const old = oneEach(list).find((y) => sameShower(y, f));
    if (!old) { list = [...list, f]; changed = true; }
    else if (span(f) > span(old)) { list = list.map((y) => (y === old ? { ...f, id: old.id, at: old.at, ...(old.skip ? { skip: true } : {}) } : y)); changed = true; }
  });
  if (!changed) return null;
  list = [...list].sort((a, b) => b.at - a.at);
  if (list.length > cap) {
    const first = new Set(oneEach(list));
    let over = list.length - cap;
    for (let i = list.length - 1; i >= 0 && over; i--) if (!first.has(list[i])) { list.splice(i, 1); over--; }
    list = list.slice(0, cap);
  }
  return list;
}

// Finished showers are kept (data.showerResults) so a sample builds up beyond the two-day log; the volume is applied
// when shown, so changing it re-works every saved one.
function computeShowers() {
const sensors = ((data.climateReading && data.climateReading.sensors) || []).filter((x) => !isDuctSensor(x));
const full = withLive(log, sensors, Number((data.climateReading || {}).fetchedAt) || 0);
const series = (full && full.series) || {};
const wets = sensors.filter(isWet);
  let added = false;
showerRows = wets.map((x) => {
const sr = series[`govee:${x.id}`];
const m3 = roomM3(x);
const ref = airFrom(x, sensors);
const refSr = ref && series[`govee:${ref.id}`];
const room = roomOf(x);
const live = sr && Array.isArray(sr.rh) ? showerDecays(sr, refSr || null, log.step).map((e) => {
const at = (log.t0 + e.i * log.step) * 1000;
const rec = { id: `${x.id}@${at}`, sensorId: x.id, room, at, peakRh: Math.round(e.peakRh), ach: e.ach, plateau: e.plateau, fitA: e.fitA, rates: e.rates.map((k) => Math.round(k * 100) / 100), tempHalfMin: e.tempHalfMin, r2: e.r2, n: e.n, curve: e.curve, fitTo: e.fitTo, ...(e.own ? { own: true } : {}) };
return rec;
}) : [];
    const kept = keepShowers(Array.isArray(data.showerResults) ? data.showerResults : [], live);
    if (kept) { data.showerResults = kept; added = true; }
    const mine = oneEach((data.showerResults || []).filter((y) => y.sensorId === x.id));
    const all = mine.filter((y) => !y.skip);
const events = all.map((e) => {
      const towels = (SHOWER_TAGS.find((t) => t[0] === 'towels' && tagNotes(e, t).length) || [])[1] || '';
      const raw = (e.ach * m3) / 3.6;
      const steam = tagNotes(e, SHOWER_TAGS.find((t) => t[0] === 'steam')).length > 0;
      const fits = (textiles(towels) || []).map((parts) => towelFit((e.curve || []).filter((q) => !e.fitTo || q[0] <= e.fitTo), m3, parts)).filter(Boolean);
      if (!fits.length) return { ...e, towels, steam, ls: raw, releaseGh: e.plateau * e.ach * m3 };
      const ls = fits.map((f) => (f.ach * m3) / 3.6).sort((p1, p2) => p1 - p2);
      const last = fits[fits.length - 1];
      return { ...e, towels, steam, raw, range: [ls[0], ls[ls.length - 1]], ls: (ls[0] + ls[ls.length - 1]) / 2, plateau: last.plateau >= 0.5 ? last.plateau : 0, releaseGh: last.plateau >= 0.5 ? last.plateau * last.ach * m3 : 0, fit: last.fit };
    });
return { id: x.id, name: x.name || 'Sensor', room, m3, ref: ref ? roomOf(ref) : '', logged: !!sr, events, skipped: mine.filter((y) => y.skip) };
});
  if (added) queueSave();
}

function showerChart(e, ref) {
// own: no reading of the incoming air (its sensor was elsewhere), so the room's own level before the shower stands in.
const over = e.own ? 'the level before' : `${escapeHtml(airName(ref))} air`;
const W = 300, H = 112, L = 26, R = 8, T = 8, B = 18;
const xs = e.curve.map((q) => q[0]), ys = e.curve.map((q) => q[1]);
const x0 = Math.min(-30, ...xs), x1 = Math.max(120, ...xs);
const y1 = Math.max(1, Math.ceil(Math.max(...ys)));
const X = (m) => L + ((m - x0) / (x1 - x0)) * (W - L - R), Y = (g) => T + (1 - Math.max(0, g) / y1) * (H - T - B);
const obs = e.curve.map(([m, g]) => `${X(m).toFixed(1)},${Y(g).toFixed(1)}`).join(' ');
const fitPts = [];
if (e.fit) e.fit.forEach(([m, g]) => fitPts.push(`${X(m).toFixed(1)},${Y(g).toFixed(1)}`));
  else for (let m = 10; m <= (e.fitTo || Math.max(...xs)); m += 5) fitPts.push(`${X(m).toFixed(1)},${Y(e.plateau + e.fitA * Math.exp((-e.ach * m) / 60)).toFixed(1)}`);
const ticks = [0, 60, 120, 180].filter((m) => m <= x1);
return `<svg class="shower-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Extra water in the room after the shower, falling from ${e.curve.length ? Math.max(...ys).toFixed(1) : 0} g/m³">
<line x1="${L}" y1="${Y(0)}" x2="${W - R}" y2="${Y(0)}" stroke="var(--line)" stroke-width="1"/>
<line x1="${X(0)}" y1="${T}" x2="${X(0)}" y2="${Y(0)}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2 3"/>
${ticks.map((m) => `<text x="${X(m)}" y="${H - 5}" text-anchor="middle" font-size="9" fill="var(--muted)">${m}${m === ticks[ticks.length - 1] ? ' min' : ''}</text>`).join('')}
<text x="${L - 4}" y="${T + 8}" text-anchor="end" font-size="9" fill="var(--muted)">${y1}</text><text x="${L - 4}" y="${Y(0) + 3}" text-anchor="end" font-size="9" fill="var(--muted)">0</text>
<text x="${W - R}" y="${T + 8}" text-anchor="end" font-size="9" fill="var(--muted)">g/m³ over ${over}</text>
${e.plateau ? `<line x1="${X(0)}" y1="${Y(e.plateau)}" x2="${W - R}" y2="${Y(e.plateau)}" stroke="var(--amber)" stroke-width="1.5" stroke-dasharray="1 3"/><text x="${W - R}" y="${Y(e.plateau) - 3}" text-anchor="end" font-size="9" fill="var(--muted)">surfaces</text>` : ''}
${fitPts.length > 1 ? `<polyline points="${fitPts.join(' ')}" fill="none" stroke="var(--muted)" stroke-width="1.5" stroke-dasharray="4 3"/>` : ''}
<polyline points="${obs}" fill="none" stroke="var(--blue)" stroke-width="2" stroke-linejoin="round"/>
${e.curve.map(([m, g]) => `<circle cx="${X(m).toFixed(1)}" cy="${Y(g).toFixed(1)}" r="3" fill="var(--blue)" stroke="var(--card, #fff)" stroke-width="1"><title>${m} min: ${g.toFixed(1)} g/m³ over ${over}</title></circle>`).join('')}
</svg>`;
}

// The extract in one line per tag: median, spread, surfaces. Rough fits are left out unless there is nothing else.
const isRough = (e) => !(e.r2 >= 0.9) || e.n < 4;
const median = (v) => { const a = [...v].sort((p, q) => p - q), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
function sumUp(label, list) {
  const clean = list.filter((e) => !isRough(e)), use = clean.length ? clean : list;
  if (!use.length) return null;
  const v = use.map((e) => e.ls);
  return { label, n: use.length, rough: !clean.length, ls: median(v), lo: Math.min(...v), hi: Math.max(...v), gh: median(use.map((e) => e.releaseGh)) };
}
// The headline uses showers whose towels are known, as untagged ones may read low.
function showerSummary(events, hasTag = (e, t) => tagNotes(e, t).length > 0) {
  const tests = events.filter((e) => e.steam), known = events.filter((e) => e.towels);
  const head = sumUp('', tests.length ? tests : known.length ? known : events);
  if (!head) return null;
  const rows = [['steam', 'yes', 'Steam test'], ['door', 'closed', 'Door shut'], ['door', 'open', 'Door open'], ['towels', 'none', 'No towels'], ['towels', 'mat', 'Mat in'], ['towels', 'towel + mat', 'Towel + mat'], ['window', 'open', 'Window open'], ['boost', 'on', 'Boost on'], ['bypass', 'on', 'Bypass on'], ['wiped', 'yes', 'Wiped down'], ['shower', 'me', 'Mine']]
    .map(([kind, value, label]) => sumUp(label, events.filter((e) => hasTag(e, SHOWER_TAGS.find((t) => t[0] === kind && t[1] === value))))).filter(Boolean);
  return { ...head, steam: tests.length > 0, known: tests.length > 0 || known.length > 0, rows: [...rows, sumUp('All', events)] };
}
const airName = (s) => String(s || 'Kitchen').replace(/^thermo\/?-?\s?hygro\w*\s*\d*\s*/i, '') || s;

function renderShowers() {
const el = document.getElementById('climate-shower');
if (!el || el.contains(document.activeElement)) return;
el.hidden = !showerRows.length;
if (!showerRows.length) { el.innerHTML = ''; return; }
const when = (ms) => new Date(ms).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const sums = showerRows.map((r) => ({ name: r.name, sum: showerSummary(r.events) }));
  el.innerHTML = `<details class="damp-shower"${showerOpen ? ' open' : ''}><summary>Shower clear-out${sums.filter((s) => s.sum).map((s) => ` · ${escapeHtml(airName(s.name))} ${s.sum.steam ? '' : '≥'}${s.sum.ls.toFixed(1)} l/s`).join('')}</summary>${showerRows.map((r, ri) => {
    const sum = sums[ri].sum;
const shown = r.events.slice(0, 8);
return `<div class="damp-room${shown.some((e) => e.steam && e.ls < PART_F_LS * 0.75) ? ' bad' : ''}">
<div class="damp-head"><span class="damp-name">${escapeHtml(r.name)}</span> <span class="cc-muted">${r.events.length} shower${r.events.length === 1 ? '' : 's'}</span> <label class="cc-muted"><input type="number" min="2" max="80" step="0.1" data-wet-m3="${escapeHtml(r.id)}" value="${r.m3}"> m³</label></div>
      ${sum ? `<div><strong>Extract ${sum.steam ? '' : '≥'}${sum.ls.toFixed(1)} l/s</strong> (min ${PART_F_LS})${sum.known ? '' : ' <span class="cc-muted">towels not tagged: may read low</span>'}${sum.rough ? ' <span class="cc-muted">rough</span>' : ''}</div>
      ${sum.rows.length > 1 ? `<table class="shower-sum"><tr><th></th><th>l/s</th><th>range</th><th>surfaces g/h</th><th>showers</th></tr>${sum.rows.map((g) => `<tr><td>${g.label}</td><td><strong>${g.label === 'Steam test' ? '' : '≥'}${g.ls.toFixed(1)}</strong></td><td>${g.n > 1 ? `${g.lo.toFixed(1)}–${g.hi.toFixed(1)}` : ''}</td><td>${Math.round(g.gh)}</td><td>${g.n}</td></tr>`).join('')}</table>` : ''}` : ''}
${shown.length ? `<div class="shower-grid">${shown.map((e) => `<div class="shower-card">
<div><strong>${when(e.at)}</strong> · <strong>${e.steam ? '' : '≥'}${e.range && e.range[1] - e.range[0] >= 0.1 ? `${e.range[0].toFixed(1)}–${e.range[1].toFixed(1)}` : e.ls.toFixed(1)} l/s</strong> (min ${PART_F_LS})${e.fit ? ` <span class="cc-muted">${e.raw.toFixed(1)} before towels</span>` : e.towels || e.steam ? '' : ' <span class="cc-muted">towels?</span>'}${e.plateau ? ` · surfaces ${Math.round(e.releaseGh)} g/h` : ''}${e.r2 < 0.9 || e.n < 4 ? ' <span class="cc-muted">rough</span>' : ''}</div>
${e.curve && e.curve.length > 2 ? showerChart(e, r.ref) : ''}
${e.curve && e.curve.length && Date.now() - e.at < 3 * 3600e3 ? `<div class="cc-muted">Read to ${new Date(e.at + e.curve[e.curve.length - 1][0] * 60e3).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</div>` : ''}
${e.rates && e.rates.length > 1 ? `<div class="cc-muted">½-hourly ${e.rates.map((k) => k.toFixed(1)).join(', ')}/h${e.tempHalfMin ? ` · heat ½ in ${Math.round(e.tempHalfMin)} min` : ''}</div>` : ''}
<div class="shower-tags">${SHOWER_TAGS.map((t, i) => `<button type="button" class="sync-btn sm inline shower-tag" data-shower-tag="${i}" data-shower-at="${e.at}" data-shower-room="${escapeHtml(e.room)}" aria-pressed="${tagNotes(e, t).length ? 'true' : 'false'}">${t[2]}</button>`).join('')}<button type="button" class="sync-btn sm inline shower-tag" data-shower-skip="${escapeHtml(e.id)}" title="Not a shower: mopping, a spill… Left out here and in Where the moisture comes from">Other known cause</button></div>
</div>`).join('')}</div>`
: `<div class="damp-why">${r.logged ? 'No shower seen yet.' : 'Not in the NAS log yet.'}</div>`}
      ${r.skipped.length ? `<div class="shower-tags cc-muted">Other known cause: ${r.skipped.slice(0, 6).map((e) => `<button type="button" class="sync-btn sm inline shower-tag" data-shower-unskip="${escapeHtml(e.id)}" title="Count it as a shower again">${when(e.at)} ↩</button>`).join('')}</div>` : ''}
</div>`;
}).join('')}<div class="damp-foot">≥: wet tiles, glass and paint slow the fall, so the true extract is this or more.<details><summary>Steam test: the true figure</summary><ol><li>Room dry, towels and mat out.</li><li>Put a bowl of just-boiled water (about 2 litres) on the floor.</li><li>At about 75% RH, or before the mirror fogs, take the bowl out, leaving the door as it usually is after a shower. It needs a rise of 10 points within 30 min.</li><li>Stay out for 2 h, then tag the chart Steam test.</li></ol></details>Blue: measured · dashed: fit · dotted: surfaces. Wet towels read as weak extract, so tag them: towel ${TOWEL_G} g, mat ${MAT_G} g. Min ${PART_F_LS} l/s: Building Regs.</div></details>`;
}

// ---- MVHR unit readout: sensors named "MVHR outdoor/intake/extract/supply" (or "Duct ...") during a test ----------
// Water is compared in g/m³, not RH, so temperature differences between the ducts don't distort it. Thresholds sit
// above what two Govee sensors can disagree by (about ±0.3° and ±3% RH, so roughly ±0.5 g/m³ indoors).
const ROLES = [['outdoor', 'Outdoor', /outdoor|outside/i], ['intake', 'Intake (at the unit)', /intake|fresh/i], ['supply', 'Supply (at a grille)', /supply/i], ['extract', 'Extract (at the unit)', /extract|stale/i], ['exhaust', 'Exhaust (out duct)', /exhaust|discharge/i]];
const WET_G = 0.7, WARM_C = 1.5;
const AVG_H = 6;
const roleOf = (sensor) => ductRole(sensor);

// v: {outdoor?, intake?, supply?, extract?, exhaust?: {t, rh}}; flowLs: the unit's airflow in l/s, or 0. Pure, for the self-test.
function mvhrRead(v, flowLs) {
const g = (x) => rho(x.t, x.rh) * 1000;
const f = [];
const { outdoor: o, intake: i, supply: s, extract: e, exhaust: x } = v;
if (o && i) {
const dt = i.t - o.t, dg = g(i) - g(o);
if (dg > WET_G) f.push({ bad: true, text: `Intake +${dg.toFixed(1)} g/m³ wetter than outdoors${dt > WARM_C ? `, +${dt.toFixed(1)}°` : ''}: used air getting back in` });
else if (dt > WARM_C) f.push({ warn: true, text: `Intake +${dt.toFixed(1)}° over outdoors, same water: duct gaining heat (insulation?)` });
else f.push({ text: `Intake ≈ outdoors (${dt >= 0 ? '+' : ''}${dt.toFixed(1)}°, ${dg >= 0 ? '+' : ''}${dg.toFixed(1)} g/m³)` });
}
if (i && s && e && e.t - i.t > 3) {
const eff = (s.t - i.t) / (e.t - i.t);
const cold = o ? o.t : i.t;
if (eff < 0.2) f.push({ warn: cold < 15, text: `Heat recovery ${Math.round(eff * 100)}%: bypass open${cold < 15 ? ` (${deg(cold)} outside: shouldn't be)` : ''}` });
else f.push({ warn: eff < 0.6, text: `Heat recovery ${Math.round(eff * 100)}% (healthy 75–90%)${o && e.t - o.t > 3 ? `; ${Math.round(((s.t - o.t) / (e.t - o.t)) * 100)}% from outdoors` : ''}` });
}
if (i && s) {
const dg = g(s) - g(i);
if (dg > WET_G) f.push({ bad: true, text: `Supply +${dg.toFixed(1)} g/m³ over intake: water coming back in` });
else f.push({ text: `Supply ≈ intake water (${dg >= 0 ? '+' : ''}${dg.toFixed(1)} g/m³): none coming back` });
}
// The out duct carries air the core has cooled. Uninsulated, its outside sits near that air's temperature: below the
// flat air's dew point (the extract's, as the flat's average), water condenses on it. Near saturation inside, it drips within.
if (x && e) {
const dew = dewPoint(e.t, e.rh);
if (x.t < dew) f.push({ bad: true, text: `Out duct ${deg(x.t)}, flat dew point ${deg(dew)}: condensing on the duct's outside (unless insulated)` });
else f.push({ warn: x.t < dew + 2, text: `Out duct ${deg(x.t)}, ${(x.t - dew).toFixed(1)}° above flat dew point${x.t < dew + 2 ? ': close' : ''}` });
if (x.rh >= 95) f.push({ warn: true, text: `Out duct air ${Math.round(x.rh)}%: condensing inside (drain/fall needed)` });
if (i && e.t - i.t > 3) {
const effX = (e.t - x.t) / (e.t - i.t);
const effS = s ? (s.t - i.t) / (e.t - i.t) : null;
f.push({ warn: effS != null && Math.abs(effX - effS) > 0.2, text: `Heat given up by extract ${Math.round(effX * 100)}%${effS != null && Math.abs(effX - effS) > 0.2 ? ` vs ${Math.round(effS * 100)}% gained by supply: flows unbalanced or a leak` : ''}` });
}
}
let water = null, heatW = null;
const sIn = s || i; // without a supply sensor, the intake's water stands in (the same unless the core recovers moisture)
if (flowLs > 0 && e && sIn) {
water = ((flowLs * 3.6 * 24) * (g(e) - g(sIn))) / 1000; // L/day, assuming supply and extract flows are balanced
heatW = s ? flowLs * 1.2 * 1.005 * (e.t - s.t) : null;
f.push({ text: `${water.toFixed(1)} L/day water out (dehumidifier 2–3)${heatW != null ? `, ${Math.round(heatW)} W heat` : ''}` });
}
return { findings: f, water, heatW, g: Object.fromEntries(Object.entries(v).filter(([, x]) => x).map(([k, x]) => [k, g(x)])) };
}

let mvhr = null;
let mvhrOpen = false;
let ductLog = null; // the log with offsets but every placement kept, for the MVHR readout
function computeMvhr(now = Date.now()) {
const sensors = ((data.climateReading && data.climateReading.sensors) || []).filter(roleOf);
if (!sensors.length) { mvhr = null; return; }
const by = {};
sensors.forEach((x) => { const r = roleOf(x); if (r && !by[r]) by[r] = x; });
// Average the last AVG_H hours of steps where every placed sensor has a reading; otherwise use the latest readings.
const lg = ductLog || log;
const series = (lg && lg.series) || {};
const cols = Object.entries(by).map(([r, x]) => [r, series[`govee:${x.id}`]]);
let v = {}, basis = 'latest', span = [now - 3600e3, now];
if (lg && cols.every(([, sr]) => sr && Array.isArray(sr.rh))) {
const n = cols[0][1].rh.length, back = Math.round((AVG_H * 3600) / lg.step);
const sums = {}; let k = 0;
for (let j = Math.max(0, n - back); j < n; j++) {
if (!cols.every(([, sr]) => num(sr.temp[j]) && num(sr.rh[j]))) continue;
k++;
cols.forEach(([r, sr]) => { sums[r] = sums[r] || { t: 0, rh: 0 }; sums[r].t += Number(sr.temp[j]); sums[r].rh += Number(sr.rh[j]); });
}
if (k >= 3) { Object.entries(sums).forEach(([r, x]) => { v[r] = { t: x.t / k, rh: x.rh / k }; }); basis = `${Math.round((k * lg.step) / 3600 * 10) / 10} h average`; span = [(lg.t0 + Math.max(0, n - back) * lg.step) * 1000, now]; }
}
if (!Object.keys(v).length) Object.entries(by).forEach(([r, x]) => { if (num(x.tempC) && num(x.rh)) v[r] = { t: Number(x.tempC), rh: Number(x.rh) }; });
// No outdoor sensor: the weather service's reading for the area, if fetched.
let outSrc = by.outdoor ? 'sensor' : '';
if (!v.outdoor && outdoor && outdoor.now && now - outdoor.at < 3 * 3600e3) { v.outdoor = { t: outdoor.now.temp, rh: outdoor.now.rh }; outSrc = 'weather'; }
const flow = Number((data.prefs || {}).mvhrFlowLs) || 0;
mvhr = { v, basis, outSrc, flow, notes: notesText(span[0], span[1], ''), ...mvhrRead(v, flow) };
}

function renderMvhr() {
const el = document.getElementById('climate-mvhr');
if (!el || el.contains(document.activeElement)) return;
el.hidden = !mvhr;
if (!mvhr) { el.innerHTML = ''; return; }
const rows = ROLES.filter(([r]) => mvhr.v[r]).map(([r, label]) => `<tr><td>${label}${r === 'outdoor' && mvhr.outSrc === 'weather' ? ' <span class="cc-muted">(weather service)</span>' : ''}</td><td>${deg(mvhr.v[r].t)}</td><td>${Math.round(mvhr.v[r].rh)}%</td><td>${mvhr.g[r].toFixed(1)}</td></tr>`).join('');
const missing = ROLES.filter(([r]) => !mvhr.v[r]).map(([, l]) => l.split(' (')[0].toLowerCase());
el.innerHTML = `<details class="damp-shower"${mvhrOpen ? ' open' : ''}><summary>MVHR unit</summary>
<div class="climate-table-wrap"><table class="climate-table damp-kit"><thead><tr><th>Air</th><th>Temp</th><th>RH</th><th>Water g/m³</th></tr></thead><tbody>${rows}</tbody></table></div>
<ul class="damp-opts">${mvhr.findings.map((x) => `<li class="${x.bad ? 'damp-bad' : x.warn ? 'damp-warn' : ''}">${escapeHtml(x.text)}</li>`).join('')}</ul>
<div class="sync-row damp-prices"><label>Airflow <input type="number" min="0" max="500" step="1" data-mvhr-flow value="${mvhr.flow || ''}"> l/s</label></div>
<div class="damp-foot">${escapeHtml(mvhr.basis)}${mvhr.notes ? ` · ${escapeHtml(mvhr.notes)}` : ''}${missing.length ? ` · missing: ${escapeHtml(missing.join(', '))}` : ''}</div></details>`;
}

// ---- showing it --------------------------------------------------------------------------------
const clockAt = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function trendText(a) {
if (!a.trend || a.trend.hours < 0.5) return '';
const h = a.trend.whole ? '2 days+' : a.trend.hours < 1.5 ? '1 h' : `${Math.round(a.trend.hours)} h`;
const c = a.trend.change == null ? '' : Math.abs(a.trend.change) < 1 ? 'steady' : `${a.trend.change < 0 ? 'down' : 'up'} ${Math.abs(a.trend.change).toFixed(0)} in 90 min`;
return `${c ? `${c[0].toUpperCase()}${c.slice(1)} · ` : ''}${h} over ${WARN_RH}%`;
}

function roomHtml(a) {
const meas = (k) => { const m = measured(a.room, k); return m ? ` <span class="cc-muted">· measured ${m.pctH > 0 ? '+' : '−'}${Math.abs(m.pctH).toFixed(1)}%/h${m.toTarget ? `, ${hrs(m.toTarget / 60)} to target` : ''} (${m.n})</span>` : ''; };
const doing = a.run ? `<div class="damp-doing"><strong>${escapeHtml(runBrief(a.run))}</strong> since ${clockAt(a.run.from)} · ${Math.round(a.run.run.startRh)}→${Math.round(a.rh)}%${a.runSlow ? ' · <span class="damp-bad">not falling</span>' : ''} · ends ${clockAt(a.run.to)} <button type="button" class="sync-btn sm inline" data-damp-stop="${escapeHtml(a.run.id)}">Stop</button></div>` : '';
const showOpts = !a.run || a.runSlow;
const opts = !showOpts ? '' : a.options.filter((o) => !a.run || o.kind !== a.run.run.opt).map((o, i) => `<li><strong>${escapeHtml(o.title)}</strong>: ${escapeHtml(o.stop)}${meas(o.kind)} ${a.run ? '' : `<button type="button" class="sync-btn sm inline damp-do" data-damp-do="${escapeHtml(`${a.id}|${o.kind}`)}">Doing ${i + 1}</button>`}
<details class="damp-why" data-damp-why="${escapeHtml(`${a.id}|${o.kind}`)}"${openWhy.has(`${a.id}|${o.kind}`) ? ' open' : ''}><summary>Why</summary>${escapeHtml(o.why)} ${escapeHtml(o.care)}</details></li>`).join('');
const notes = [trendText(a)];
if (a.stuck && !a.run && a.options.length > 1) notes.push('not falling: add 2');
if (a.later) notes.push(`window worth it from ${clockAt(a.later.t * 1000)}`);
if (!outdoor && outdoorError && a.kit.window) notes.push('no weather: windows not checked');
return `<div class="damp-room${a.rh >= DAMP_RH || a.stuck ? ' bad' : ''}">
<div class="damp-head"><span class="damp-name">${escapeHtml(a.name)}</span> ${Math.round(a.rh)}% · ${deg(a.temp)} <span class="cc-muted">read ${clockAt(a.at)}</span></div>
${doing}${opts ? `<ol class="damp-opts">${opts}</ol>` : a.run ? '' : '<div class="damp-why">Nothing set up here would help just now.</div>'}
${notes.filter(Boolean).length ? `<div class="damp-why">${escapeHtml(notes.filter(Boolean).join(' · '))}</div>` : ''}</div>`;
}

function render() {
const el = document.getElementById('climate-advice');
if (el) {
el.hidden = !advice.length;
el.innerHTML = advice.length ? `${advice.map(roomHtml).join('')}<div class="damp-foot"><span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#climate-settings">Equipment per room</span></div>` : '';
}
}

// For the ticker's Climate tile: one entry per humid room.
const dampAdvice = () => advice.map((a) => (a.run && !a.runSlow
? { room: a.name, rh: a.rh, bad: false, first: { brief: runBrief(a.run) }, second: null, stuck: false }
: { room: a.name, rh: a.rh, bad: a.rh >= DAMP_RH || a.stuck, first: a.options[0] || null, second: a.options[1] || null, stuck: a.stuck }));

function setInfo(id, patch) {
const all = { ...((data.prefs || {}).roomInfo || {}) };
all[id] = { ...(all[id] || {}), ...patch };
data.prefs.roomInfo = all;
queueSave();
}
function renderKit() {
const el = document.getElementById('climate-damp-kit');
if (!el || el.contains(document.activeElement)) return;
const sensors = roomSensors();
el.innerHTML = sensors.length ? `<div class="climate-table-wrap"><table class="climate-table damp-kit"><thead><tr><th>Room</th><th>m³</th><th>Air from</th><th>MVHR</th>${KIT.map(([, l]) => `<th>${l}</th>`).join('')}</tr></thead><tbody>${sensors.map((s) => {
const kit = kitFor(s);
const name = s.name || 'Sensor';
const set = info(s.id);
const from = airFrom(s, sensors);
const fromVal = set.from || '';
return `<tr><td>${escapeHtml(roomOf(s))}${roomOf(s) !== name ? ` <span class="cc-muted">${escapeHtml(name)}</span>` : ''}</td>
<td><input type="number" min="2" max="400" step="0.1" class="damp-m3" data-room-m3="${escapeHtml(s.id)}" value="${Number(set.m3) || Number(((data.prefs || {}).wetRoomM3 || {})[s.id]) || ''}" placeholder="≈${defaultM3(s)}" aria-label="${escapeHtml(`${name}: volume, m³`)}"></td>
<td><select data-room-from="${escapeHtml(s.id)}" aria-label="${escapeHtml(`${name}: replacement air from`)}"><option value="">${from && !fromVal ? `Guess: ${escapeHtml(roomOf(from))}` : 'Mixed / not set'}</option>${sensors.filter((x) => x.id !== s.id).map((x) => `<option value="${escapeHtml(x.id)}"${fromVal === x.id ? ' selected' : ''}>${escapeHtml(roomOf(x))}</option>`).join('')}<option value="none"${fromVal === 'none' ? ' selected' : ''}>None</option></select></td>
<td><select data-room-mvhr="${escapeHtml(s.id)}" aria-label="${escapeHtml(`${name}: MVHR`)}">${MVHR_KINDS.map(([k, l]) => `<option value="${k}"${mvhrOf(s) === k ? ' selected' : ''}>${l}</option>`).join('')}</select></td>
${KIT.map(([k, l]) => `<td><input type="checkbox" data-damp-kit="${escapeHtml(s.id)}" data-damp-what="${k}" aria-label="${escapeHtml(`${name}: ${l}`)}"${kit[k] ? ' checked' : ''}></td>`).join('')}</tr>`;
}).join('')}</tbody></table></div>` : '';
const c = costs();
el.insertAdjacentHTML('beforeend', `<div class="sync-row damp-prices">Prices for costing the options, pence per kWh:
<label>electricity <input type="number" min="0" step="0.1" data-damp-cost="elecP" value="${c.elecP}"></label>
<label>heat (HIU meter) <input type="number" min="0" step="0.1" data-damp-cost="heatP" value="${c.heatP}"></label></div>
<div class="sync-row damp-prices"><label>MVHR airflow <input type="number" min="0" max="500" step="1" data-mvhr-flow value="${Number((data.prefs || {}).mvhrFlowLs) || ''}"> l/s</label></div>`);
}

function initDampAdvice() {
const panel = document.getElementById('climate-advice');
if (!panel) return;
panel.addEventListener('click', (e) => {
const go = e.target.closest('[data-damp-do]');
const stop = e.target.closest('[data-damp-stop]');
if (go) {
const [id, kind] = go.dataset.dampDo.split('|');
const a = advice.find((x) => x.id === id);
const o = a && a.options.find((x) => x.kind === kind);
if (a && o) startRun(a, o);
} else if (stop) stopRun(stop.dataset.dampStop);
});
panel.addEventListener('toggle', (e) => {
const k = e.target.dataset && e.target.dataset.dampWhy;
if (k) { if (e.target.open) openWhy.add(k); else openWhy.delete(k); }
}, true);
const mv = document.getElementById('climate-mvhr');
if (mv) {
mv.addEventListener('toggle', (e) => { if (e.target.classList.contains('damp-shower')) mvhrOpen = e.target.open; }, true);
mv.addEventListener('change', (e) => {
const box = e.target.closest('[data-mvhr-flow]');
const v = box && Number(box.value);
if (!box || !(v >= 0 && v <= 500)) return;
data.prefs.mvhrFlowLs = v || null;
queueSave();
box.blur();
compute();
});
}
const shower = document.getElementById('climate-shower');
if (shower) {
shower.addEventListener('click', (e) => {
    const sk = e.target.closest('[data-shower-skip], [data-shower-unskip]');
    if (sk) {
      const hide = !!sk.dataset.showerSkip;
      const it = (data.showerResults || []).find((y) => y.id === (sk.dataset.showerSkip || sk.dataset.showerUnskip));
      if (!it) return;
      // Un-marking clears every repeat of it too, or a marked one would take its place.
      data.showerResults = data.showerResults.map((y) => (y === it ? { ...y, skip: hide } : !hide && y.skip && sameShower(y, it) ? { ...y, skip: false } : y));
      queueSave();
      sk.blur();
      window.dispatchEvent(new CustomEvent('climate-notes-changed')); // runs compute, and the moisture sources again
      return;
    }
    const b = e.target.closest('[data-shower-tag]');
if (!b) return;
const t = SHOWER_TAGS[Number(b.dataset.showerTag)];
const ev = { at: Number(b.dataset.showerAt), room: b.dataset.showerRoom };
const have = tagNotes(ev, t);
if (have.length) have.forEach((n) => removeNote(n.id));
else { const [from, to] = tagSpan(ev.at); setNote({ kind: t[0], value: t[1], room: t[3] ? ev.room : '', from, to }); }
b.blur();
});
shower.addEventListener('change', (e) => {
const box = e.target.closest('[data-wet-m3]');
const v = box && Number(box.value);
if (!box || !(v >= 2 && v <= 80)) return;
setInfo(box.dataset.wetM3, { m3: v });
queueSave();
box.blur();
compute();
});
shower.addEventListener('toggle', (e) => { if (e.target.classList.contains('damp-shower')) showerOpen = e.target.open; }, true);
}
const kit = document.getElementById('climate-damp-kit');
if (kit) kit.addEventListener('change', (e) => {
const price = e.target.closest('[data-damp-cost]');
if (price) {
const v = Number(price.value);
if (!(v >= 0)) return;
data.prefs.dampCosts = { ...(data.prefs.dampCosts || {}), [price.dataset.dampCost]: v };
queueSave();
compute();
return;
}
const flowBox = e.target.closest('[data-mvhr-flow]');
if (flowBox) {
const v = Number(flowBox.value);
if (!(v >= 0 && v <= 500)) return;
data.prefs.mvhrFlowLs = v || null;
queueSave();
flowBox.blur();
compute();
return;
}
const m3 = e.target.closest('[data-room-m3]');
const from = e.target.closest('[data-room-from]');
const mv = e.target.closest('[data-room-mvhr]');
if (m3 || from || mv) {
if (m3) { const v = Number(m3.value); if (m3.value !== '' && !(v >= 2 && v <= 400)) return; setInfo(m3.dataset.roomM3, { m3: m3.value === '' ? null : v }); m3.blur(); }
if (from) setInfo(from.dataset.roomFrom, { from: from.value || null });
if (mv) setInfo(mv.dataset.roomMvhr, { mvhr: mv.value });
e.target.blur();
compute();
return;
}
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
window.addEventListener('climate-notes-changed', () => compute());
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
const set = (o) => o.map((x) => x.kind).sort().join(','); // the two chosen, in either order (window and dehumidifier cost pennies apart in winter)
const pick = (o, kind) => o.find((x) => x.kind === kind) || {};
const k = (o) => ({ name: 'Kitchen', temp: 21, rh: 65, kit: all, ...o });
const optionsFor = (r, out, others) => optionsAt(r, out, others, DEFAULT_COSTS);
let o = optionsFor(k({ rh: 72 }), { temp: 5, rh: 85 });
ok('winter: window and dehumidifier, not Dry Mode (its heat would need replacing)', set(o) === 'dehumidifier,window', kinds(o));
ok('winter: dehumidifier cheaper per litre than Dry Mode', pick(o, 'dehumidifier').perL < optionsFor(k({ kit: { window: false, dry: true, dehumidifier: false } }), { temp: 5, rh: 85 })[0].perL, pick(o, 'dehumidifier').perL);
const g = optionsFor(k({ gainLph: 0.3, kit: { window: false, dry: false, dehumidifier: true } }), { temp: 5, rh: 85 });
ok('room gaining faster than the dehumidifier: says run both', /can't keep up/.test(g[0].stop), g[0].stop);
ok('ticker line is short', o.every((x) => x.brief.length <= 32), o.map((x) => x.brief));
ok('winter: window stops by humidity or temperature', /^until .*°/.test(pick(o, 'window').stop), pick(o, 'window').stop);
o = optionsFor(k({ rh: 72, heating: true }), { temp: 5, rh: 85 });
ok('window not offered for under 10 points', !kinds(optionsFor(k({ rh: 63 }), { temp: 5, rh: 85 })).includes('window'), kinds(optionsFor(k({ rh: 63 }), { temp: 5, rh: 85 })));
ok('winter with heating on: dehumidifier beats Dry Mode', set(o) === 'dehumidifier,window', kinds(o));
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
// A shower in a 15.6 m³ bathroom with 8 l/s of extract: 1.85 air changes an hour.
const kitG = rho(21, 55) * 1000;
const wetS = { temp: [], rh: [] }, refS = { temp: [], rh: [] };
for (let i = 0; i < 30; i++) {
const t = i >= 6 ? ((i - 6) * 600) / 3600 : null;
const g = i < 5 ? kitG + 1 : i === 5 ? kitG + 6 : kitG + 12 * Math.exp(-1.85 * t);
const temp = i < 5 ? 21.5 : 21 + 3 * (i === 5 ? 0.5 : Math.exp(-4 * t));
wetS.temp.push(temp); wetS.rh.push((100 * g) / (rho(temp, 100) * 1000)); refS.temp.push(21); refS.rh.push(55);
}
const d = showerDecays(wetS, refS, 600);
ok('shower: one found', d.length === 1, d.length);
ok('shower: air changes recovered', d[0] && Math.abs(d[0].ach - 1.85) < 0.1, d[0] && d[0].ach);
ok('shower: heat falls faster than water', d[0] && d[0].tempHalfMin < d[0].halfMin, d[0] && [d[0].halfMin, d[0].tempHalfMin]);
// A rebound of 1 g/m³ an hour in is drawn but not fitted; 4 g/m³ is a new shower.
const bump = (g) => showerDecays({ temp: [...wetS.temp], rh: wetS.rh.map((v, i) => (i >= 13 ? v + (100 * g) / (rho(wetS.temp[i], 100) * 1000) : v)) }, refS, 600)[0];
ok('shower: a small rebound stays on the chart, out of the fit', bump(1.5).curve.length > bump(4).curve.length + 4 && bump(1.5).fitTo < 80 && Math.abs(bump(1.5).ach - 1.85) < 0.15, [bump(1.5).fitTo, bump(1.5).curve.length, bump(4).curve.length]);
const cut = { t0: 0, step: 600, series: { 'govee:b': { temp: wetS.temp.slice(0, 12), rh: wetS.rh.slice(0, 12) }, 'govee:k': { temp: refS.temp.slice(0, 12), rh: refS.rh.slice(0, 12) } } };
const lv = withLive(cut, [{ id: 'b', tempC: wetS.temp[14], rh: wetS.rh[14] }, { id: 'k', tempC: 21, rh: 55 }], 14.5 * 600e3).series;
const dl = showerDecays(lv['govee:b'], lv['govee:k'], 600);
ok('shower: live reading carries the trace past a late log', dl.length === 1 && dl[0].curve[dl[0].curve.length - 1][0] === 80 && Math.abs(dl[0].ach - 1.85) < 0.1, dl[0] && dl[0].curve.slice(-2));
// The same shower with wet surfaces holding it 1.5 g/m³ up: the plateau is found and the air changes still come out.
const wet2 = { temp: [], rh: [] };
for (let i = 0; i < 30; i++) { const t = i >= 6 ? ((i - 6) * 600) / 3600 : null; const g = i < 5 ? kitG + 1 : i === 5 ? kitG + 6 : kitG + 1.5 + 10.5 * Math.exp(-1.85 * t); wet2.temp.push(21.5); wet2.rh.push((100 * g) / (rho(21.5, 100) * 1000)); }
const d2 = showerDecays(wet2, refS, 600);
ok('shower with a plateau: air changes recovered', d2[0] && Math.abs(d2[0].ach - 1.85) < 0.2, d2[0] && d2[0].ach);
ok('shower with a plateau: plateau found', d2[0] && Math.abs(d2[0].plateau - 1.5) < 0.3, d2[0] && d2[0].plateau);
ok('shower with a plateau: half-hour rates fall', d2[0] && d2[0].rates.length >= 3 && d2[0].rates[0] > d2[0].rates[d2[0].rates.length - 1] * 2, d2[0] && d2[0].rates);
// 8 l/s with a wet towel (flat) and mat: the plain fit reads low, the towel fit gets it back.
  const tw = [];
  let gx = 8.8, gm = [TOWEL_G, MAT_G];
  for (let s = 0; s <= 1080; s++) {
    const d = DRY_REF - (6.3 * gx) / 8.8;
    if (s % 60 === 0) tw.push([s / 6, gx, d]);
    const out = gm.map((m, j) => ([0.52, 0.15][j] * d * m) / DRY_REF);
    gx += (-1.846 * gx + (out[0] + out[1]) / 15.6) / 360;
    gm = gm.map((m, j) => m - out[j] / 360);
  }
  const lsOf = (f) => f && (f.ach * 15.6) / 3.6;
  const [hook, flat] = textiles('towel + mat').map((q) => lsOf(towelFit(tw, 15.6, q)));
  const plain = lsOf({ ach: fitPlateau(tw.slice(1).map(([m, g]) => [m / 60, g])).k });
  ok('towels: plain fit reads low', plain < 7, plain);
  ok('towels: extract recovered', Math.abs(flat - 8) < 0.3, flat);
  ok('towels: on a hook gives the low end', hook < flat && hook > 6.5, hook);
  ok('towels: older curves without dryness still work', Math.abs(lsOf(towelFit(tw.map((q) => q.slice(0, 2)), 15.6, textiles('towel + mat')[1])) - 8) < 0.6);
  ok('towels: too few readings, no answer', towelFit(tw.slice(0, 3), 15.6, textiles('mat')[0]) === null);
  const rec = (at, n, more) => ({ id: `s@${at}`, sensorId: 's', at, n, ...more });
  const M = 60e3;
  ok('repeats: one shower read at sliding times is one', oneEach([rec(0, 5), rec(1 * M, 6), rec(9 * M, 4), rec(90 * M, 5)]).map((y) => y.id).join() === `s@${90 * M},s@${1 * M}`);
  ok('repeats: found again, nothing saved', keepShowers([rec(0, 5)], [rec(2 * M, 5)]) === null);
  const grown = keepShowers([rec(0, 5)], [rec(2 * M, 9)]);
  ok('repeats: a longer curve replaces it, same id', grown && grown.length === 1 && grown[0].id === 's@0' && grown[0].n === 9, grown);
  ok('not a shower: stays marked when found again', keepShowers([rec(0, 5, { skip: true })], [rec(2 * M, 9)])[0].skip === true && keepShowers([rec(0, 5, { skip: true })], [rec(2 * M, 5)]) === null);
  const full = keepShowers([rec(-900 * M, 5), rec(0, 5), rec(1 * M, 4), rec(2 * M, 4)], [rec(400 * M, 5)], 4);
  ok('full list: a repeat goes before a real shower', full.length === 4 && full.some((y) => y.at === -900 * M) && oneEach(full).length === 3, full.map((y) => y.at / M));
  const ev = (ls, towels, r2 = 0.95) => ({ ls, towels, r2, n: 9, releaseGh: 0 });
  const sm = showerSummary([ev(4, ''), ev(8, 'none'), ev(9, 'none'), ev(7, 'mat'), ev(2, 'none', 0.5)], (e, t) => t[0] === 'towels' && e.towels === t[1]);
  ok('summary: tagged, clean showers only', sm.known && sm.ls === 8 && sm.n === 3, sm);
  ok('summary: rows by tag, then all', sm.rows.map((g) => `${g.label} ${g.n}`).join() === 'No towels 2,Mat in 1,All 4', sm.rows);
  const st = showerSummary([ev(4, 'none'), { ...ev(8.2, ''), steam: true }], () => false);
  ok('summary: a steam test leads', st.steam && st.ls === 8.2 && st.n === 1, st);
  ok('shower: none in a flat series', showerDecays(refS, null, 600).length === 0);
// MVHR: an intake warmed by the duct only, a working core, a balanced 30 l/s.
let mv = mvhrRead({ outdoor: { t: 5, rh: 90 }, intake: { t: 12, rh: 56 }, supply: { t: 18, rh: 39 }, extract: { t: 21, rh: 60 } }, 30);
ok('mvhr: warm intake, same water: duct heat gain', /duct gaining heat/.test(mv.findings[0].text), mv.findings[0].text);
ok('mvhr: heat recovery worked out', /Heat recovery 67%/.test(mv.findings[1].text), mv.findings[1].text);
ok('mvhr: no water sent back', /none coming back/.test(mv.findings[2].text), mv.findings[2].text);
ok('mvhr: water moved per day', mv.water > 11 && mv.water < 15, mv.water); // 30 l/s × 86.4 × 5 g/m³
mv = mvhrRead({ outdoor: { t: 5, rh: 90 }, intake: { t: 14, rh: 80 }, supply: { t: 14.2, rh: 80 }, extract: { t: 21, rh: 60 } }, 0);
ok('mvhr: wetter intake: used air getting back in', mv.findings[0].bad && /getting back in/.test(mv.findings[0].text), mv.findings[0].text);
ok('mvhr: bypass spotted in the cold', /bypass/.test(mv.findings[1].text) && mv.findings[1].warn, mv.findings[1].text);
// Out duct at 7°, flat air 21°/60% (dew ~13°): condensing outside.
mv = mvhrRead({ intake: { t: 5, rh: 90 }, supply: { t: 17, rh: 45 }, extract: { t: 21, rh: 60 }, exhaust: { t: 7, rh: 96 } }, 0);
const ex = mv.findings.map((q) => q.text).join(' | ');
ok('mvhr: cold out duct condenses outside', /condensing on the duct/.test(ex), ex);
ok('mvhr: saturated out duct drips inside', /condensing inside/.test(ex), ex);
ok('mvhr: extract-side recovery matches supply side', /Heat given up by extract 88%$/.test(ex.split(' | ').pop()) || /extract 88%/.test(ex), ex);
// Room table guesses: an en suite takes its bedroom's air, a bathroom the kitchen's; volumes by type.
const rs = [{ id: 'k', name: 'Kitchen' }, { id: 'm', name: 'Master Bedroom' }, { id: 'e', name: 'En suite' }, { id: 'b', name: 'Bathroom' }, { id: 'b2', name: 'Bedroom 2' }];
ok('rooms: en suite air from the master bedroom', (airFrom(rs[2], rs) || {}).id === 'm', airFrom(rs[2], rs));
ok('rooms: bathroom air from the kitchen', (airFrom(rs[3], rs) || {}).id === 'k', airFrom(rs[3], rs));
ok('rooms: bedroom has no air-from guess, MVHR supply', airFrom(rs[4], rs) === null && mvhrOf(rs[4]) === 'supply' && mvhrOf({ id: 'sd', name: 'Small Double' }) === 'supply');
ok('rooms: wet rooms extract, no window', mvhrOf(rs[2]) === 'extract' && !kitFor(rs[2]).window);
// "Doing it" runs: rate from start to end, target reached by humidity or by temperature.
const rr = runRate({ from: 0, run: { startRh: 65, startTemp: 22, end: { at: 3600e3, rh: 59, temp: 22 } } });
ok('run: -6 points in an hour', rr && Math.abs(rr.pctH + 6) < 0.01 && rr.gH < 0 && rr.mins === 60, rr);
ok('run: target by humidity', reached({ targetRh: 55, targetTemp: null }, { rh: 54.9, temp: 22 }) && !reached({ targetRh: 55, targetTemp: null }, { rh: 56, temp: 10 }));
ok('run: target by temperature (window)', reached({ targetRh: null, targetTemp: 18.5 }, { rh: 70, temp: 18.4 }));
ok('run: no end reading, no rate', runRate({ from: 0, run: { startRh: 65, startTemp: 22, end: { at: 3600e3, rh: null, temp: null } } }) === null);
return res;
}

export { initDampAdvice, dampAdvice, showForTest, selfTest, showerDecays, mvhrRead };
