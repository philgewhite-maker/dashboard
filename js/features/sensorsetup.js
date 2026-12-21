// Sensor setups: the same Govee sensors moved between experiments. One tap logs where they all are from now:
//   rooms - each in its room (the zone set in Settings), as always
//   mvhr  - some on the MVHR unit's ducts (outdoor / intake / supply / extract / exhaust), the rest left in rooms
//   side  - all together on one shelf, to measure each one's offset against the others (or a 75% salt box)
// Every reading is filed under where its sensor was at that moment, so room charts, the shower check and the moisture
// analysis never take a duct or shelf reading for a room. The first 30 minutes after a sensor moves are left out.
// Offsets are added to every reading in the app; the NAS keeps the raw ones, so they can be worked out again.
//
// A side-by-side group can stand in one of the rooms (room = the sensor that lives there): that sensor then goes on
// counting for its room, so a shower with all of them on the bathroom cabinet still gets its chart.
//
// data.sensorSetup = { switches: [{setup, at, ducts: {sensorId: role}, room: sensorId}], offsets: {sensorId: {t, rh, at, hours, ref}} }
import { snapshot } from '../homeagent.js';
import { data, queueSave, onDataChange } from '../state.js';
import { escapeHtml } from '../utils.js';

const SETUPS = [['rooms', 'Rooms'], ['mvhr', 'MVHR test'], ['side', 'Side by side']];
const DUCTS = [['outdoor', 'Outdoor'], ['intake', 'Intake'], ['supply', 'Supply'], ['extract', 'Extract'], ['exhaust', 'Exhaust']];
const SETTLE_MS = 30 * 60e3, SALT_SETTLE_MS = 3 * 3600e3, SALT_RH = 75.3, MIN_HOURS = 6;
// Sensors named "MVHR …" or "Duct …" are on the ducts in any setup (how the MVHR readout worked before setups).
const NAMED_DUCT = /duct|mvhr/i;
const DUCT_WORDS = [['outdoor', /outdoor|outside/i], ['intake', /intake|fresh/i], ['supply', /supply/i], ['extract', /extract|stale/i], ['exhaust', /exhaust|discharge/i]];
const num = (v) => v !== null && v !== '' && Number.isFinite(Number(v));

const state = () => {
  const s = data.sensorSetup && typeof data.sensorSetup === 'object' ? data.sensorSetup : {};
  return { switches: Array.isArray(s.switches) ? s.switches : [], offsets: s.offsets && typeof s.offsets === 'object' ? s.offsets : {} };
};

// Where a sensor was at time ms: 'room', 'side' or a duct role. Pure given switches.
function placeAt(sensor, ms, switches = state().switches) {
  const id = sensor && sensor.id, name = (sensor && sensor.name) || '';
  if (NAMED_DUCT.test(name)) return (DUCT_WORDS.find(([, re]) => re.test(name)) || ['extract'])[0];
  let sw = null;
  for (const x of switches) if (x.at <= ms && (!sw || x.at >= sw.at)) sw = x;
  if (!sw || sw.setup === 'rooms') return 'room';
  if (sw.setup === 'side') return sw.room && sw.room === id ? 'room' : 'side';
  return (sw.ducts && sw.ducts[id]) || 'room';
}
// When the sensor last changed place at or before ms (0 = never).
function movedAt(sensor, ms, switches = state().switches) {
  const past = switches.filter((x) => x.at <= ms).sort((a, b) => a.at - b.at);
  let at = 0;
  past.forEach((x, i) => { if (placeAt(sensor, x.at, past.slice(0, i + 1)) !== placeAt(sensor, x.at - 1, past.slice(0, i))) at = x.at; });
  return at;
}
const placeNow = (s) => placeAt(s, Date.now());
const isRoomSensor = (s) => placeNow(s) === 'room';
const ductRole = (s) => { const p = placeNow(s); return p === 'room' || p === 'side' ? null : p; };
const activeSetup = () => { const sw = [...state().switches].sort((a, b) => b.at - a.at)[0]; return sw ? sw.setup : 'rooms'; };

// One sensor's offsets, applied to a live reading {tempC, rh}. The raw values stay as rawTempC / rawRh.
function calibrateSensor(s, offsets = state().offsets) {
  const o = offsets[s.id];
  const rawTempC = num(s.rawTempC) ? Number(s.rawTempC) : s.tempC, rawRh = num(s.rawRh) ? Number(s.rawRh) : s.rh;
  if (!o) return { ...s, tempC: rawTempC, rh: rawRh, rawTempC, rawRh };
  return { ...s, rawTempC, rawRh, tempC: num(rawTempC) ? Math.round((Number(rawTempC) + (o.t || 0)) * 100) / 100 : rawTempC, rh: num(rawRh) ? Math.min(100, Math.round((Number(rawRh) + (o.rh || 0)) * 10) / 10) : rawRh };
}
function calibrateReading(r) { return r && Array.isArray(r.sensors) ? { ...r, sensors: r.sensors.map((s) => calibrateSensor(s)) } : r; }

// A climate.history reply with the offsets added. rooms: also blank every step where a sensor wasn't in a room, or had
// moved within the last 30 minutes. Pure given offsets and switches.
function adjustHist(h, { rooms = false, offsets = state().offsets, switches = state().switches } = {}) {
  if (!h || !h.series) return h;
  const series = {};
  Object.entries(h.series).forEach(([key, cols]) => {
    const id = key.startsWith('govee:') ? key.slice(6) : null;
    if (!id) { series[key] = cols; return; }
    const o = offsets[id] || null;
    const sensor = (h.sensors || []).find((x) => x.key === key) || { id, name: '' };
    const s = { id, name: sensor.name || '' };
    const keep = (i) => {
      if (!rooms || !switches.length) return true;
      const ms = (h.t0 + i * h.step) * 1000;
      return placeAt(s, ms, switches) === 'room' && ms - movedAt(s, ms, switches) >= SETTLE_MS;
    };
    const fix = (v, i, add, cap) => (v == null || !keep(i) ? (v == null ? v : null) : add ? Math.min(cap, Math.round((Number(v) + add) * 100) / 100) : v);
    series[key] = { ...cols };
    if (Array.isArray(cols.temp)) series[key].temp = cols.temp.map((v, i) => fix(v, i, o && o.t, 99));
    if (Array.isArray(cols.rh)) series[key].rh = cols.rh.map((v, i) => fix(v, i, o && o.rh, 100));
  });
  return { ...h, series };
}

// Each sensor's offset from a side-by-side spell: the median of all of them at each step is the reference (or 75.3% RH
// for a salt box). Steps with fewer than 3 sensors reading are skipped. Pure.
function sideOffsets(h, fromMs, toMs, ids, salt = false) {
  if (!h || !h.series) return null;
  const cols = ids.map((id) => [id, h.series[`govee:${id}`]]).filter(([, c]) => c && Array.isArray(c.rh) && Array.isArray(c.temp));
  const med = (v) => { const a = [...v].sort((p, q) => p - q), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  const acc = Object.fromEntries(cols.map(([id]) => [id, { t: [], rh: [] }]));
  const n = Math.max(0, ...cols.map(([, c]) => c.rh.length));
  let steps = 0;
  for (let i = 0; i < n; i++) {
    const ms = (h.t0 + i * h.step) * 1000;
    if (ms < fromMs || ms > toMs) continue;
    const here = cols.filter(([, c]) => num(c.rh[i]) && num(c.temp[i]));
    if (here.length < 3) continue;
    const mRaw = med(here.map(([, c]) => Number(c.rh[i])));
    if (salt && (mRaw < 68 || mRaw > 82)) continue; // salt: only while they sat near 75% (in the box, settled)
    steps++;
    const mt = med(here.map(([, c]) => Number(c.temp[i]))), mr = salt ? SALT_RH : mRaw;
    here.forEach(([id, c]) => { acc[id].t.push(mt - Number(c.temp[i])); acc[id].rh.push(mr - Number(c.rh[i])); });
  }
  const sd = (v) => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); };
  const out = {};
  Object.entries(acc).forEach(([id, a]) => {
    if (!a.rh.length) return;
    out[id] = { t: Math.round(med(a.t) * 100) / 100, rh: Math.round(med(a.rh) * 10) / 10, sdRh: Math.round(sd(a.rh) * 10) / 10, hours: Math.round(((a.rh.length * h.step) / 3600) * 10) / 10 };
  });
  return { steps, hours: Math.round(((steps * h.step) / 3600) * 10) / 10, offsets: out };
}

// ---- the panel ----------------------------------------------------------------------------------
let open = false, salt = false, found = null, foundErr = '', busy = false;
const sensorsNow = () => ((data.climateReading && data.climateReading.sensors) || []);
const when = (ms) => new Date(ms).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const signed = (v, dp, unit) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(dp)}${unit}`;

function save(next) {
  data.sensorSetup = { ...state(), ...next };
  queueSave();
  // Readings already in memory get the new offsets now, not at the next poll.
  if (data.climateReading) data.climateReading = calibrateReading(data.climateReading);
  window.dispatchEvent(new CustomEvent('climate-updated'));
  render();
}
function switchTo(setup, ducts) {
  const s = state();
  const last = [...s.switches].sort((a, b) => b.at - a.at)[0];
  const keepDucts = ducts || (setup === 'mvhr' ? (last && last.ducts) || {} : undefined);
  const entry = { setup, at: Date.now(), ...(keepDucts ? { ducts: keepDucts } : {}) };
  found = null; stand = null;
  save({ switches: [...s.switches, entry].slice(-200) });
}

// Side-by-side spells, newest first: [from, to] between a Side by side tap and the next tap (or now).
function sideSpells(now = Date.now()) {
  const sw = [...state().switches].sort((a, b) => a.at - b.at);
  return sw.map((x, i) => x.setup === 'side' ? [x.at, i + 1 < sw.length ? sw[i + 1].at : now] : null).filter(Boolean).reverse();
}

// The group stands in a room (the one where sensor `room` lives; '' = none) since `at`. Later than the last tap: a new
// spell from then, for a move that wasn't tapped. Otherwise the current spell gets the room. Pure.
function standIn(switches, room, at, now = Date.now()) {
  const s = [...switches].sort((a, b) => a.at - b.at), last = s[s.length - 1];
  if (!last || last.setup !== 'side') return switches;
  const put = (x) => { const { room: _r, ...rest } = x; return room ? { ...rest, room } : rest; };
  const from = Math.min(now, Number(at) || 0);
  if (from - last.at >= 60e3) return [...s, put({ setup: 'side', at: from })].slice(-200);
  return [...s.slice(0, -1), put(last)];
}
const localInput = (ms) => { const d = new Date(ms); return new Date(ms - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16); };
let stand = null; // {room, at} while being edited

async function measure() {
  if (activeSetup() !== 'side') return;
  busy = true; foundErr = ''; render();
  try {
    const now = Date.now();
    // Salt: the most recent spell (up to 3 back) with 6 h+ near 75%, so the box spell can still be read after they've
    // come out (Side by side tapped again or not: steps away from 75% are skipped).
    const spells = (salt ? sideSpells(now).slice(0, 3) : sideSpells(now).slice(0, 1));
    if (!spells.length) throw new Error('No side-by-side spell yet.');
    const oldest = Math.min(...spells.map((x) => x[0]));
    const snap = await snapshot(now - oldest > 40 * 3600e3 ? 'climate-7d' : 'climate-2d');
    const h = snap && snap.data;
    if (!h || !h.series) throw new Error('No log on the server yet.');
    const hh = { ...h, t0: Number(h.t0), step: Number(h.step) }, ids = sensorsNow().map((x) => x.id);
    let r = null, spell = null;
    for (const [a, z] of spells) {
      const from = a + (salt ? SALT_SETTLE_MS : SETTLE_MS);
      const t = sideOffsets(hh, from, z, ids, salt);
      if (!salt || (t && t.hours >= MIN_HOURS)) { r = t; spell = [a, z]; break; }
    }
    if (salt && !r) throw new Error(`No spell of ${MIN_HOURS} h+ near 75% (after 3 h to settle) in the last 3.`);
    if (!r || r.hours < MIN_HOURS) throw new Error(`${r ? r.hours : 0} h together so far: needs ${MIN_HOURS} h.`);
    found = { ...r, salt, at: now, spell };
  } catch (e) { foundErr = e.message || String(e); found = null; }
  busy = false; render();
}

function render() {
  const el = document.getElementById('climate-setup');
  if (!el || el.contains(document.activeElement)) return;
  const sensors = sensorsNow();
  el.hidden = !sensors.length;
  if (!sensors.length) { el.innerHTML = ''; return; }
  const s = state(), active = activeSetup();
  const last = [...s.switches].sort((a, b) => b.at - a.at)[0];
  const name = (x) => escapeHtml(x.name || 'Sensor');
  const offs = sensors.filter((x) => s.offsets[x.id]);
  let body = '';
  if (active === 'mvhr') {
    body = `<table class="climate-table damp-kit"><tbody>${sensors.map((x) => `<tr><td>${name(x)}</td><td><select data-setup-duct="${escapeHtml(x.id)}" aria-label="${name(x)}: where"><option value="">In its room</option>${DUCTS.map(([k, l]) => `<option value="${k}"${((last && last.ducts) || {})[x.id] === k ? ' selected' : ''}>${l}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table>`;
  } else if (active === 'side') {
    const f = found && found.offsets;
    const st = stand || { room: (last && last.room) || '', at: localInput(last ? last.at : Date.now()) };
    body = `<div class="sync-row"><label>Standing in <select data-setup-room><option value="">no room</option>${sensors.map((x) => `<option value="${escapeHtml(x.id)}"${x.id === st.room ? ' selected' : ''}>${name(x)}</option>`).join('')}</select></label> <label>since <input type="datetime-local" data-setup-since value="${escapeHtml(st.at)}"></label> <button type="button" class="sync-btn sm inline" data-setup-stand>Set</button></div>
<div class="sync-row"><label><input type="checkbox" data-setup-salt${salt ? ' checked' : ''}> In a salt box (75%)</label> <button type="button" class="sync-btn sm inline" data-setup-measure${busy ? ' disabled' : ''}>${busy ? 'Reading…' : 'Work out offsets'}</button></div>
${foundErr ? `<div class="cc-muted">${escapeHtml(foundErr)}</div>` : ''}
${f ? `<table class="climate-table damp-kit"><thead><tr><th></th><th>Temp</th><th>RH</th><th>RH wobble</th></tr></thead><tbody>${sensors.filter((x) => f[x.id]).map((x) => `<tr><td>${name(x)}</td><td>${signed(f[x.id].t, 2, '°')}</td><td>${signed(f[x.id].rh, 1, '%')}</td><td>${f[x.id].sdRh.toFixed(1)}</td></tr>`).join('')}</tbody></table>
<div class="sync-row"><span class="cc-muted">${found.hours} h${found.spell ? ` from ${when(found.spell[0])}` : ''}, against ${found.salt ? 'salt 75.3%' : 'the median'}</span> <button type="button" class="sync-btn sm inline" data-setup-use>Use these</button></div>` : ''}`;
  }
  el.innerHTML = `<details class="damp-shower"${open ? ' open' : ''}><summary>Sensor setup · ${SETUPS.find((x) => x[0] === active)[1]}${last ? ` since ${when(last.at)}` : ''}</summary>
<div class="shower-tags">${SETUPS.map(([k, l]) => `<button type="button" class="sync-btn sm inline shower-tag" data-setup="${k}" aria-pressed="${k === active}">${l}</button>`).join('')}${active === 'side' ? ' <span class="cc-muted">Tap again when they go into or come out of the salt box</span>' : ''}</div>
${body}
${offs.length ? `<div class="damp-foot">Offsets: ${offs.map((x) => `${name(x)} ${signed(s.offsets[x.id].t, 2, '°')} ${signed(s.offsets[x.id].rh, 1, '%')}`).join(' · ')} <button type="button" class="sync-btn sm inline" data-setup-clear>Clear</button></div>` : ''}
<div class="damp-foot">Readings count for a room only while its sensor is there, from 30 min after it moves.</div></details>`;
}

function initSensorSetup() {
  const el = document.getElementById('climate-setup');
  if (!el) return;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    b.blur();
    if (b.dataset.setup) { if (b.dataset.setup !== activeSetup() || b.dataset.setup === 'side') switchTo(b.dataset.setup); return; } // Side by side again: a new spell (into or out of the salt box)
    if (b.hasAttribute('data-setup-stand')) {
      const room = el.querySelector('[data-setup-room]').value, at = new Date(el.querySelector('[data-setup-since]').value).getTime();
      stand = null; found = null;
      save({ switches: standIn(state().switches, room, at) });
      return;
    }
    if (b.hasAttribute('data-setup-measure')) { measure(); return; }
    if (b.hasAttribute('data-setup-use') && found) {
      const now = Date.now();
      const next = { ...state().offsets };
      Object.entries(found.offsets).forEach(([id, o]) => { next[id] = { t: o.t, rh: o.rh, at: now, hours: o.hours, ref: found.salt ? 'salt' : 'median' }; });
      found = null;
      save({ offsets: next });
      return;
    }
    if (b.hasAttribute('data-setup-clear')) save({ offsets: {} });
  });
  el.addEventListener('change', (e) => {
    if (e.target.matches('[data-setup-room], [data-setup-since]')) { stand = { room: el.querySelector('[data-setup-room]').value, at: el.querySelector('[data-setup-since]').value }; return; }
    if (e.target.matches('[data-setup-salt]')) { salt = e.target.checked; found = null; e.target.blur(); render(); return; }
    const d = e.target.closest('[data-setup-duct]');
    if (!d) return;
    const last = [...state().switches].sort((a, b) => b.at - a.at)[0];
    const ducts = { ...((last && last.ducts) || {}) };
    if (d.value) ducts[d.dataset.setupDuct] = d.value; else delete ducts[d.dataset.setupDuct];
    d.blur();
    switchTo('mvhr', ducts); // a sensor moved: logged with its time, so it settles before it counts
  });
  el.addEventListener('toggle', (e) => { if (e.target.tagName === 'DETAILS') open = e.target.open; }, true);
  window.addEventListener('climate-updated', render);
  onDataChange(render);
  render();
}

function selfTest() {
  const res = [];
  const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
  const H = 3600e3, a = { id: 'a', name: 'Bath' }, b = { id: 'b', name: 'Kitchen' };
  const sw = [{ setup: 'side', at: 10 * H }, { setup: 'mvhr', at: 20 * H, ducts: { a: 'intake' } }, { setup: 'rooms', at: 30 * H }];
  ok('place: before any switch, in its room', placeAt(a, 5 * H, sw) === 'room');
  ok('place: side by side', placeAt(a, 12 * H, sw) === 'side' && placeAt(b, 12 * H, sw) === 'side');
  ok('place: MVHR test, one on a duct, the other in its room', placeAt(a, 25 * H, sw) === 'intake' && placeAt(b, 25 * H, sw) === 'room');
  ok('place: named MVHR sensor is on a duct in any setup', placeAt({ id: 'c', name: 'MVHR supply' }, 5 * H, sw) === 'supply');
  ok('moved: the kitchen sensor last moved back at 20 h, the bath one at 30 h', movedAt(b, 26 * H, sw) === 20 * H && movedAt(a, 31 * H, sw) === 30 * H);
  // 40 hours of 10-minute steps; the bath reads 2 points high.
  const n = 240, t0 = 0;
  const hist = { t0, step: 600, n, sensors: [{ key: 'govee:a', name: 'Bath' }, { key: 'govee:b', name: 'Kitchen' }], series: { 'govee:a': { temp: Array(n).fill(21), rh: Array(n).fill(62) }, 'govee:b': { temp: Array(n).fill(21.4), rh: Array(n).fill(60) } } };
  const r = adjustHist(hist, { rooms: true, offsets: { a: { t: 0.2, rh: -2 } }, switches: sw });
  const at = (h) => Math.round((h * 3600) / 600);
  ok('rooms: offset added before any switch', r.series['govee:a'].rh[at(5)] === 60 && r.series['govee:a'].temp[at(5)] === 21.2);
  ok('rooms: side-by-side steps blanked', r.series['govee:a'].rh[at(15)] === null && r.series['govee:b'].rh[at(15)] === null);
  ok('rooms: the one left in its room counts in the MVHR test, after it settles', r.series['govee:b'].rh[at(20.25)] === null && r.series['govee:b'].rh[at(21)] === 60 && r.series['govee:a'].rh[at(25)] === null);
  ok('rooms: back in rooms after 30 min', r.series['govee:a'].rh[at(30.25)] === null && r.series['govee:a'].rh[at(31)] === 60);
  ok('raw kept when not asked for rooms', adjustHist(hist, { offsets: {}, switches: sw }).series['govee:a'].rh[at(15)] === 62);
  const live = calibrateSensor({ id: 'a', tempC: 21, rh: 62 }, { a: { t: 0.2, rh: -2 } });
  ok('live: offset added, raw kept, applying twice does not add twice', live.rh === 60 && live.rawRh === 62 && calibrateSensor(live, { a: { t: 0.2, rh: -2 } }).rh === 60);
  const inBath = standIn([{ setup: 'side', at: 10 * H }], 'a', 20 * H, 30 * H);
  ok('standing in the bathroom from 20 h: its own sensor counts from then, the others do not', inBath.length === 2 && placeAt(a, 15 * H, inBath) === 'side' && placeAt(a, 21 * H, inBath) === 'room' && placeAt(b, 21 * H, inBath) === 'side' && movedAt(a, 21 * H, inBath) === 20 * H, inBath);
  ok('standing in: same start edits the spell, and can be undone', (() => { const x = standIn(inBath, '', 20 * H, 30 * H); return x.length === 2 && !x[1].room && placeAt(a, 21 * H, x) === 'side'; })());
  // Side by side: five sensors, x 2 points high and 0.3° low, z 0.4 points high, a little noise of their own.
  const five = { t0: 0, step: 600, series: {} };
  const ids = ['x', 'y', 'z', 'v', 'w'], hi = { x: 2, z: 0.4 };
  ids.forEach((id, k) => { five.series[`govee:${id}`] = { temp: Array.from({ length: 60 }, (_, i) => 20 + (id === 'x' ? -0.3 : 0) + ((i + k) % 3) * 0.01), rh: Array.from({ length: 60 }, (_, i) => 55 + (hi[id] || 0) + Math.sin(i + k) * 0.05) }; });
  const so = sideOffsets(five, 0, 10 * H, ids);
  ok('side: offsets against the median', Math.abs(so.offsets.x.rh + 2) < 0.15 && Math.abs(so.offsets.x.t - 0.3) < 0.02 && Math.abs(so.offsets.z.rh + 0.4) < 0.15 && Math.abs(so.offsets.y.rh) < 0.15 && so.hours === 10, so.offsets);
  // In the salt box (reading about 75%) for the first 5 h, then out in the room at 55% without a new tap.
  const boxed = { t0: 0, step: 600, series: Object.fromEntries(ids.map((id) => [`govee:${id}`, { temp: five.series[`govee:${id}`].temp, rh: five.series[`govee:${id}`].rh.map((v, i) => (i < 30 ? v + 20 : v)) }])) };
  const sa = sideOffsets(boxed, 0, 10 * H, ids, true);
  ok('side: salt box sets RH against 75.3%, skipping the room-air steps', Math.abs(sa.offsets.y.rh - 0.3) < 0.15 && Math.abs(sa.offsets.x.rh + 1.7) < 0.15 && sa.hours === 5, sa);
  ok('side: under 3 sensors, nothing', sideOffsets(five, 0, 10 * H, ['x', 'y']).steps === 0);
  return res;
}

export { SETUPS, placeAt, movedAt, isRoomSensor, ductRole, activeSetup, calibrateSensor, calibrateReading, adjustHist, sideOffsets, initSensorSetup, selfTest };
