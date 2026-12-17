// Where a room's extra moisture comes from, from the NAS's 30-day hourly log, the outdoor weather and your notes.
//
// Works on the water in the air (g/m³), and on each room's excess over the outdoor air's: the water the flat adds that
// ventilation hasn't yet taken away. Hours that something known explains are left out: a note of cooking, washing
// drying or a window open, a shower anywhere (a jump in a wet room) and the two hours after, and any sudden jump in the
// room itself. What is left, the quiet hours, is compared:
//   - with outdoor water: a room that just follows it is being set by the weather, through the ventilation;
//   - with rain over the previous day, at lags of 0 to 48 hours, after allowing for outdoor water: a link there is
//     consistent with water getting in from outside (a frame, a wall, a drain);
//   - with the other rooms: one that holds more water than the rest in quiet hours has a source of its own;
//   - overnight, in a room nobody sleeps in: rising with nothing going on points the same way;
//   - while you have noted nobody home: the flat should dry towards outdoor levels; a room that doesn't, can't be
//     explained by people.
// These are signs to look into, not proof: two Govee sensors can disagree by about 0.5 g/m³, and a month is a short run.
import { data } from '../state.js';
import { snapshot } from '../homeagent.js';
import { escapeHtml } from '../utils.js';
import { fetchOutdoor, isDuctSensor } from './climate.js';
import { notesOver, roomOf } from './climatenotes.js';

const WET_RE = /bath|shower|en-?suite/i;
const BED_RE = /bed/i;
const LAGS = [0, 6, 12, 24, 48];
const MIN_QUIET = 72;
const MIN_RAIN_HOURS = 8;
const HOUR = 3600;

const num = (v) => v != null && Number.isFinite(Number(v));
const gm3 = (t, rh) => { // water in the air, g/m³
const e = 6.112 * Math.exp((17.62 * t) / (243.12 + t)) * (rh / 100);
return (e * 100 * 1000) / (461.5 * (t + 273.15));
};
function corr(xs, ys) {
const n = xs.length;
if (n < 3) return null;
const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
let sxy = 0, sxx = 0, syy = 0;
for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const strength = (r) => (Math.abs(r) >= 0.6 ? 'strongly' : Math.abs(r) >= 0.4 ? 'clearly' : 'loosely');

// rooms: [{name, temp:[], rh:[]}] on hourly steps from t0 (seconds); out: [{t, temp, rh, rain}] hourly; notes: list.
// Pure, for the self-test. Returns one result per room.
function analyse(rooms, t0, step, out, notes) {
const n = Math.max(0, ...rooms.map((r) => r.rh.length));
const outAt = new Map(out.map((o) => [Math.floor(o.t / HOUR), o]));
const oAt = (j) => outAt.get(Math.floor((t0 + j * step) / HOUR));
const wOut = [], rain = [];
for (let j = 0; j < n; j++) { const o = oAt(j); wOut.push(o && num(o.temp) && num(o.rh) ? gm3(o.temp, o.rh) : null); rain.push(o && num(o.rain) ? Number(o.rain) : null); }
const rainSum = (j, lag) => { // rain over the 24 h ending `lag` hours before step j
let s = 0, k = 0;
const end = j - Math.round((lag * HOUR) / step);
for (let i = end - Math.round((24 * HOUR) / step) + 1; i <= end; i++) if (i >= 0 && rain[i] != null) { s += rain[i]; k++; }
return k >= 12 ? s : null;
};
const W = rooms.map((r) => r.rh.map((v, j) => (num(v) && num(r.temp[j]) ? gm3(Number(r.temp[j]), Number(v)) : null)));
// A shower anywhere: a wet room's RH up 8 points or more in one step. Busy for that step and the next two hours.
const busyAll = new Array(n).fill(false);
rooms.forEach((r) => {
if (!WET_RE.test(r.name)) return;
for (let j = 1; j < n; j++) if (num(r.rh[j]) && num(r.rh[j - 1]) && r.rh[j] - r.rh[j - 1] >= 8) for (let k = j; k <= j + Math.round((2 * HOUR) / step) && k < n; k++) busyAll[k] = true;
});
const busyKinds = new Set(['cooking', 'laundry']);
const res = rooms.map((r, i) => {
const quiet = [], away = [];
for (let j = 0; j < n; j++) {
if (W[i][j] == null || wOut[j] == null || busyAll[j]) continue;
if (j > 0 && num(r.rh[j]) && num(r.rh[j - 1]) && r.rh[j] - r.rh[j - 1] >= 8) continue; // a sudden jump: something happened
if (j > 1 && num(r.rh[j - 1]) && num(r.rh[j - 2]) && r.rh[j - 1] - r.rh[j - 2] >= 8) continue;
const from = (t0 + j * step) * 1000, to = from + step * 1000;
const here = notesOver(from, to, r.name, notes);
if (here.some((x) => busyKinds.has(x.kind) || (x.kind === 'window' && x.value === 'open'))) continue;
quiet.push(j);
if (here.some((x) => x.kind === 'away')) away.push(j);
}
const out1 = { name: r.name, quiet: quiet.length, findings: [] };
if (quiet.length < MIN_QUIET) { out1.short = true; return out1; }
const E = quiet.map((j) => W[i][j] - wOut[j]);
const Wq = quiet.map((j) => W[i][j]), Oq = quiet.map((j) => wOut[j]);
out1.meanE = mean(E);
out1.rOut = corr(Wq, Oq);
// Excess with outdoor water allowed for, then against rain at each lag.
const mo = mean(Oq), me = mean(E);
let sxy = 0, sxx = 0;
Oq.forEach((o, k) => { sxy += (o - mo) * (E[k] - me); sxx += (o - mo) ** 2; });
const b = sxx ? sxy / sxx : 0;
const resid = E.map((e, k) => e - me - b * (Oq[k] - mo));
const rainyHours = quiet.filter((j) => rain[j] > 0.2).length;
out1.rainyHours = rainyHours;
if (rainyHours >= MIN_RAIN_HOURS) {
let best = null;
LAGS.forEach((lag) => {
const xs = [], ys = [];
quiet.forEach((j, k) => { const s = rainSum(j, lag); if (s != null) { xs.push(s); ys.push(resid[k]); } });
const rr = corr(xs, ys);
if (rr != null && (!best || rr > best.r)) best = { lag, r: rr, n: xs.length };
});
out1.rain = best;
}
// Overnight, 01:00 to 05:00 local, every step quiet: the change in excess.
const nightRise = [];
const quietSet = new Set(quiet);
for (let j = 0; j < n; j++) {
const d = new Date((t0 + j * step) * 1000);
if (d.getHours() !== 1) continue;
const e5 = j + Math.round((4 * HOUR) / step);
let allQuiet = true;
for (let k = j; k <= e5; k++) if (!quietSet.has(k)) { allQuiet = false; break; }
if (allQuiet && e5 < n) nightRise.push((W[i][e5] - wOut[e5]) - (W[i][j] - wOut[j]));
}
out1.nights = nightRise.length;
out1.nightRise = mean(nightRise);
// Nobody home: the excess at the end of each away spell of 8 hours or more.
const spells = [];
let run = [];
away.forEach((j) => { if (run.length && j !== run[run.length - 1] + 1) { spells.push(run); run = []; } run.push(j); });
if (run.length) spells.push(run);
const long = spells.filter((s) => s.length * step >= 8 * HOUR);
out1.awaySpells = long.length;
out1.awayEnd = long.length ? mean(long.map((s) => W[i][s[s.length - 1]] - wOut[s[s.length - 1]])) : null;
return out1;
});
// Against the rest of the flat.
const ok = res.filter((x) => x.meanE != null);
ok.forEach((x) => {
const others = ok.filter((y) => y !== x).map((y) => y.meanE);
x.vsFlat = others.length ? x.meanE - median(others) : null;
});
res.forEach((x) => { x.findings = findingsFor(x); });
return res;
}

function findingsFor(x) {
if (x.short) return [{ text: `Only ${x.quiet} quiet hours with readings: needs ${MIN_QUIET} or more.` }];
const f = [];
const g = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} g/m³`;
if (x.vsFlat != null && x.vsFlat > 1) f.push({ bad: x.vsFlat > 2, text: `Holds more water than the rest of the flat in quiet hours (${g(x.vsFlat)}). With nothing going on to explain it, that is a sign of a source in or next to this room.` });
else if (x.vsFlat != null) f.push({ text: `In line with the rest of the flat in quiet hours (${g(x.vsFlat)}).` });
if (x.rain && x.rain.r >= 0.3) f.push({ bad: x.rain.r >= 0.45, text: `Wetter ${x.rain.lag ? `about ${x.rain.lag} hours after` : 'during'} a rainy day, even allowing for the outdoor air (${strength(x.rain.r)} linked, r ${x.rain.r.toFixed(2)}). Consistent with water getting in from outside: a window frame, wall, roof or balcony drain.` });
else if (x.rain) f.push({ text: `No link to rain (best r ${x.rain.r.toFixed(2)}, at ${x.rain.lag} h).` });
else f.push({ text: `Not enough rain in quiet hours to test (${x.rainyHours} rainy hours).` });
if (x.rOut != null && x.rOut >= 0.6) f.push({ text: `Follows the outdoor air's water ${strength(x.rOut)} (r ${x.rOut.toFixed(2)}): ventilation sets much of it, so drying indoors is working against the weather.` });
else if (x.rOut != null) f.push({ text: `Only ${strength(x.rOut)} follows the outdoor air's water (r ${x.rOut.toFixed(2)}): something indoors sets more of it.` });
if (x.nights >= 3 && !BED_RE.test(x.name) && x.nightRise > 0.3) f.push({ bad: x.nightRise > 0.8, text: `Gains water overnight with nothing going on (${g(x.nightRise)} from 01:00 to 05:00, ${x.nights} nights).` });
if (x.awaySpells) f.push({ bad: x.awayEnd > 2, warn: x.awayEnd > 1.2 && x.awayEnd <= 2, text: x.awayEnd > 1.2 ? `Still ${g(x.awayEnd)} over outdoor air after 8 hours or more with nobody home (${x.awaySpells} times): people can't explain that.` : `Dries out when nobody is home (${g(x.awayEnd)} over outdoor air by the end, ${x.awaySpells} times).` });
return f;
}

// ---- loading and showing ----------------------------------------------------------------------------
let result = null, busy = false, error = '', open = false;

async function run() {
if (busy) return;
busy = true; error = ''; render();
try {
const snap = await snapshot('climate-30d');
const h = snap && snap.data;
if (!h || !h.series || !Number(h.step)) throw new Error('No 30-day log on the server yet: open the Climate history once, or check the NAS agent.');
const t0 = Number(h.t0), step = Number(h.step);
const sensors = ((data.climateReading && data.climateReading.sensors) || []).filter((s) => !isDuctSensor(s));
const rooms = sensors.map((s) => ({ name: roomOf(s), ...(h.series[`govee:${s.id}`] || {}) })).filter((r) => Array.isArray(r.rh) && Array.isArray(r.temp));
if (!rooms.length) throw new Error('None of the sensors has a 30-day log yet.');
const n = Math.max(...rooms.map((r) => r.rh.length));
const out = await fetchOutdoor(t0, t0 + n * step);
if (!Array.isArray(out) || !out.length) throw new Error('No outdoor weather for the period.');
result = { at: Date.now(), from: t0 * 1000, to: (t0 + n * step) * 1000, step, rooms: analyse(rooms, t0, step, out, data.climateNotes || []), notes: (data.climateNotes || []).length };
} catch (e) { error = e.message || String(e); }
busy = false;
render();
}

function render() {
const el = document.getElementById('climate-sources');
if (!el) return;
const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const body = result ? `<div class="damp-why">${day(result.from)} to ${day(result.to)}, hourly. ${result.notes ? `${result.notes} of your notes used.` : 'No notes yet: logging times nobody is home makes the hidden-source test possible.'}</div>
${result.rooms.map((r) => `<div class="damp-room${r.findings.some((x) => x.bad) ? ' bad' : ''}"><div class="damp-head"><span class="damp-name">${escapeHtml(r.name)}</span> <span class="cc-muted">${r.quiet} quiet hours${r.meanE != null ? `, ${r.meanE.toFixed(1)} g/m³ over outdoor air on average` : ''}</span></div>
<ul class="damp-opts">${r.findings.map((x) => `<li class="${x.bad ? 'damp-bad' : x.warn ? 'damp-warn' : ''}">${escapeHtml(x.text)}</li>`).join('')}</ul></div>`).join('')}` : '';
el.innerHTML = `<details class="damp-shower"${open ? ' open' : ''}><summary>Where the moisture comes from</summary>
<div class="sync-row damp-prices"><button type="button" class="sync-btn sm inline" data-ms-run${busy ? ' disabled' : ''}>${busy ? 'Looking…' : result ? 'Look again' : 'Look at the last 30 days'}</button>${error ? `<span class="damp-bad">${escapeHtml(error)}</span>` : ''}</div>
${body}
<div class="damp-foot">Leaves out hours that something known explains: showers (and the two hours after), sudden jumps, and your notes of cooking, washing drying or a window open. What is left is compared with the outdoor air, with rain up to two days before, with the other rooms, overnight, and with times you noted nobody home. Signs to look into, not proof: two sensors can differ by about 0.5 g/m³.</div></details>`;
}

function initMoistureSources() {
const el = document.getElementById('climate-sources');
if (!el) return;
el.addEventListener('toggle', (e) => { if (e.target.classList.contains('damp-shower')) open = e.target.open; }, true);
el.addEventListener('click', (e) => { if (e.target.closest('[data-ms-run]')) run(); });
render();
}

function selfTest() {
const res = [];
const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
const t0 = Math.floor(Date.UTC(2026, 0, 1) / 1000), n = 24 * 30;
const out = [], kit = { name: 'Kitchen', temp: [], rh: [] }, bed = { name: 'Bedroom 2', temp: [], rh: [] }, hall = { name: 'Hall', temp: [], rh: [] };
const rh = (t, g) => (100 * g) / gm3(t, 100);
for (let j = 0; j < n; j++) {
const day = Math.floor(j / 24);
const wet = day % 4 === 0 && j % 24 >= 6 && j % 24 < 18; // rain every fourth day, daytime
const oT = 6 + 3 * Math.sin(j / 9), oG = 6 + Math.sin(j / 30);
out.push({ t: t0 + j * HOUR, temp: oT, rh: rh(oT, oG), rain: wet ? 1.5 : 0 });
// Rain 12 hours earlier wets the bedroom wall.
let lagged = 0; for (let k = j - 36; k <= j - 12; k++) if (k >= 0 && Math.floor(k / 24) % 4 === 0 && k % 24 >= 6 && k % 24 < 18) lagged += 0.12;
kit.temp.push(21); kit.rh.push(rh(21, oG + 3));
bed.temp.push(20); bed.rh.push(rh(20, oG + 3 + lagged));
hall.temp.push(21); hall.rh.push(rh(21, oG + 5.5)); // a constant source
}
const r = analyse([kit, bed, hall], t0, HOUR, out, []);
const by = Object.fromEntries(r.map((x) => [x.name, x]));
ok('rain link found in the bedroom', by['Bedroom 2'].rain && by['Bedroom 2'].rain.r > 0.45 && by['Bedroom 2'].rain.lag >= 12, by['Bedroom 2'].rain);
ok('no rain link in the kitchen', !by.Kitchen.rain || by.Kitchen.rain.r < 0.3, by.Kitchen.rain);
ok('hall holds more than the flat', by.Hall.vsFlat > 1.5, by.Hall.vsFlat);
ok('kitchen follows outdoor water', by.Kitchen.rOut > 0.9, by.Kitchen.rOut);
const away = [{ id: 'x', kind: 'away', value: 'yes', room: '', from: (t0 + 24 * 5 * HOUR) * 1000, to: (t0 + 24 * 5 * HOUR + 10 * HOUR) * 1000 }];
const r2 = Object.fromEntries(analyse([kit, hall], t0, HOUR, out, away).map((x) => [x.name, x]));
ok('away: hall still wet', r2.Hall.awayEnd > 2 && r2.Hall.findings.some((f) => /people can't explain/.test(f.text)), r2.Hall.awayEnd);
const busy = [{ id: 'y', kind: 'cooking', value: 'yes', room: '', from: t0 * 1000, to: (t0 + 24 * HOUR) * 1000 }];
ok('noted cooking hours left out', analyse([kit], t0, HOUR, out, busy)[0].quiet === n - 24, analyse([kit], t0, HOUR, out, busy)[0].quiet);
return res;
}

export { initMoistureSources, analyse, selfTest };
