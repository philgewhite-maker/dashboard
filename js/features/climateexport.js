// "Export log" in the Climate history window: the NAS's whole climate log at its full 10 minutes, with the tags, room
// table and kept showers, as one JSON file for analysis outside the app. Nothing is sent anywhere: the file is saved
// on this device. It says when nobody was home, so it stays out of the (public) repo.
import { run } from '../homeagent.js';
import { data } from '../state.js';
import { todayStr } from '../utils.js';
import { matchStays } from './wifipresence.js';
import { kvGet, kvSet } from '../db.js';

const STEP = 600, CHUNK_DAYS = 14, MAX_CHUNKS = 53; // two years, as long as the NAS keeps it

// chunks: climate.history replies of one step, any order, not overlapping. One series over the lot. Pure, for the self-test.
function joinChunks(chunks) {
  const c = chunks.filter((x) => x && x.series).sort((a, b) => a.t0 - b.t0);
  if (!c.length) return null;
  const t0 = c[0].t0, step = c[0].step, last = c[c.length - 1];
  const n = Math.round((last.t0 - t0) / step) + last.n;
  const sensors = new Map(), series = {};
  c.forEach((x) => {
    const off = Math.round((x.t0 - t0) / step);
    (x.sensors || []).forEach((s) => sensors.set(s.key, s));
    Object.entries(x.series).forEach(([key, cols]) => Object.entries(cols).forEach(([col, v]) => {
      series[key] = series[key] || {};
      const to = series[key][col] = series[key][col] || new Array(n).fill(null);
      v.forEach((y, i) => { if (off + i < n) to[off + i] = y; });
    }));
  });
  return { t0, step, n, sensors: [...sensors.values()], series };
}

// Who was in: stays (room, guests, dates) with their Wi-Fi visits, and everyone else's visits by role. Devices become
// d1, d2… so no MAC, device name or guest name leaves the app. sinceMs: only what overlaps the log. Pure, for the self-test.
function occupancy(reservations, listings, devices, visits, sinceMs) {
  const t = (iso) => { const v = Date.parse(iso || ''); return Number.isFinite(v) ? v : null; };
  const alias = new Map();
  const d = (mac) => { if (!alias.has(mac)) alias.set(mac, `d${alias.size + 1}`); return alias.get(mac); };
  const spans = (mac) => (visits || []).filter((v) => v.mac === mac && (t(v.lastSeen || v.to) ?? Infinity) >= sinceMs)
    .map((v) => [t(v.from), v.to == null ? null : t(v.lastSeen || v.to)]).filter((x) => x[0] != null).sort((a, b) => a[0] - b[0]);
  const stays = (reservations || []).filter((s) => s && s.checkout && Date.parse(`${s.checkout}T23:59`) >= sinceMs);
  const placed = new Map(matchStays(stays.filter((s) => s.source !== 'external'), devices || {}, visits || []).map((w) => [w.stay.id, w.devices]));
  return {
    listings: (listings || []).map((l) => ({ id: l.id, name: l.label || '' })),
    stays: stays.map((s) => ({ listingId: s.listingId, checkin: s.checkin, checkout: s.checkout, status: s.status, source: s.source, guests: s.guests ?? null, arrivalTime: s.arrivalTime || '', departureTime: s.departureTime || '',
      devices: (placed.get(s.id) || []).map((x) => ({ d: d(x.mac), ambiguous: (x.ambiguousWith || []).length > 0, visits: spans(x.mac) })) })),
    people: Object.entries(devices || {}).filter(([, v]) => v && ['me', 'family', 'visitor', 'cleaner', 'household'].includes(v.role))
      .map(([mac, v]) => ({ d: d(mac), role: v.role, net: v.net, visits: spans(mac) })).filter((x) => x.visits.length),
  };
}

async function gatherLog(say, ask = run, now = Date.now(), maxChunks = MAX_CHUNKS) {
  const end = Math.ceil(now / 1000 / STEP) * STEP;
  const chunks = [];
  let first = null;
  for (let i = 0; i < maxChunks; i++) {
    const to = end - i * CHUNK_DAYS * 86400, from = to - CHUNK_DAYS * 86400;
    if (first && to <= first) break;
    const total = first ? Math.ceil((end - first) / (CHUNK_DAYS * 86400)) : 0;
    say(`Asking the NAS${total ? `: ${i + 1} of ${total}` : ''}…`);
    const r = await ask('climate.history', { from, to, bucketMinutes: STEP / 60 }, { timeoutMs: 90000 });
    if (!r || !r.series) throw new Error('The NAS sent no log.');
    chunks.push(r);
    first = Number(r.firstLogged) || null;
    if (!first) break;
  }
  return { ...joinChunks(chunks), firstLogged: first };
}

async function buildExport(say, maxChunks) {
  const log = await gatherLog(say, run, Date.now(), maxChunks);
  const p = data.prefs || {};
  return {
    format: 'dashboard-climate-export-1', exportedAt: new Date().toISOString(), log,
    notes: data.climateNotes || [], showers: data.showerResults || [], sensorZones: data.climateSensorZones || {},
    occupancy: occupancy(data.airbnbReservations, data.airbnbListings, data.wifiDevices, data.wifiVisits, (log.t0 + Math.max(0, (log.firstLogged || 0) - log.t0)) * 1000),
    climateAnswers: Object.fromEntries(Object.entries(data.claudeAnswers || {}).filter(([id]) => id.startsWith('climate-')).map(([id, a]) => [id, { id, question: (((data.climateReport || {}).questions || []).find((q) => q.id === id) || {}).question || '', ...a }])),
    sensorSetup: data.sensorSetup || null, // the log above is raw: these offsets and placements are not applied
    sensorsNow: (data.climateReading && data.climateReading.sensors) || [],
    settings: { roomInfo: p.roomInfo || {}, wetRoomM3: p.wetRoomM3 || {}, dampKit: p.dampKit || {}, dampCosts: p.dampCosts || {}, mvhrFlowLs: p.mvhrFlowLs || null },
  };
}

async function exportClimate(say) {
  const out = await buildExport(say), log = out.log;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
  a.download = `climate-log-${todayStr()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  const days = Math.round((log.n * log.step) / 86400 - (log.firstLogged ? Math.max(0, log.firstLogged - log.t0) / 86400 : 0));
  return `Saved ${a.download}: ${days} day${days === 1 ? '' : 's'}`;
}

// ---- the daily save -----------------------------------------------------------------------------
// The weekly check on the PC reads the newest export. Once a folder is picked, Chrome lets this page write one file there
// without asking again, so it never leaves the computer. kv 'climateAutosave' = {dir, at}, this device only.
const SAVE_KEY = 'climateAutosave', SAVE_EVERY = 20 * 3600e3, SAVE_FILE = 'climate-log-latest.json', SAVE_CHUNKS = 8; // 16 weeks
const canSave = () => typeof window.showDirectoryPicker === 'function' && !matchMedia('(pointer: coarse)').matches;
const MODE = { mode: 'readwrite' };

async function autosaveState() {
  if (!canSave()) return { kind: 'unsupported' };
  const s = await kvGet(SAVE_KEY);
  if (!s || !s.dir) return { kind: 'none' };
  return { kind: (await s.dir.queryPermission(MODE)) === 'granted' ? 'on' : 'paused', folder: s.dir.name, at: s.at || 0 };
}
async function saveNow() {
  // One tab at a time; a second open tab skips its turn.
  await navigator.locks.request('climate-autosave', { ifAvailable: true }, async (lock) => {
    const s = lock && await kvGet(SAVE_KEY);
    if (!s || !s.dir || Date.now() - (s.at || 0) < SAVE_EVERY || (await s.dir.queryPermission(MODE)) !== 'granted') return;
    const text = JSON.stringify(await buildExport(() => {}, SAVE_CHUNKS));
    const w = await (await s.dir.getFileHandle(SAVE_FILE, { create: true })).createWritable();
    await w.write(text); await w.close(); // the old file is replaced only here, so a failed save leaves it whole
    await kvSet(SAVE_KEY, { dir: s.dir, at: Date.now() });
    window.dispatchEvent(new CustomEvent('climate-autosaved'));
  });
}
async function startAutosave() {
  const dir = await window.showDirectoryPicker({ id: 'climate', ...MODE });
  await kvSet(SAVE_KEY, { dir, at: 0 });
  await saveNow();
}
async function allowAutosave() {
  const s = await kvGet(SAVE_KEY);
  if (s && s.dir && (await s.dir.requestPermission(MODE)) === 'granted') await saveNow();
}
const stopAutosave = () => kvSet(SAVE_KEY, null);

function initClimateExport() {
  if (canSave()) { // well after start-up, then hourly; a NAS that is off just means trying again in an hour
    const go = () => saveNow().catch((e) => console.warn('Climate log not saved:', e));
    setTimeout(go, 90e3); setInterval(go, 3600e3);
  }
  const btn = document.getElementById('climate-export-btn'), status = document.getElementById('climate-export-status');
  if (!btn || !status) return;
  const say = (t) => { status.textContent = t; };
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { say(await exportClimate(say)); } catch (e) { say(e.message || String(e)); }
    btn.disabled = false;
  });
}

async function selfTest() {
  const res = [];
  const ok = (name, pass, got) => res.push({ name, pass: !!pass, got });
  const DAY = 86400, now = 1000 * DAY * 1000, first = now / 1000 - 20 * DAY;
  const asked = [];
  // A log of 20 days whose temperature is the bucket's own time, so a misplaced value shows.
  const ask = async (verb, a) => {
    asked.push(a);
    const n = (a.to - a.from) / 600;
    return { t0: a.from, step: 600, n, firstLogged: first, sensors: [{ key: 'govee:x', name: 'X' }], series: { 'govee:x': { temp: Array.from({ length: n }, (_, i) => (a.from + i * 600 >= first ? a.from + i * 600 : null)) } } };
  };
  const g = await gatherLog(() => {}, ask, now);
  ok('two chunks cover 20 days', asked.length === 2, asked.length);
  ok('joined in order, nothing lost', g.n === 4032 && g.sensors.length === 1 && g.series['govee:x'].temp.every((v, i) => v === (g.t0 + i * 600 >= first ? g.t0 + i * 600 : null)), g.n);
  const part = joinChunks([{ t0: 1200, step: 600, n: 2, series: { b: { rh: [3, 4] } } }, { t0: 0, step: 600, n: 2, series: { a: { rh: [1, 2] } } }]);
  ok('a sensor added later starts blank', JSON.stringify(part.series) === JSON.stringify({ a: { rh: [1, 2, null, null] }, b: { rh: [null, null, 3, 4] } }), part.series);
  const at = (dd, h) => new Date(`2026-03-${dd}T${String(h).padStart(2, '0')}:00:00`).toISOString();
  const occ = occupancy(
    [{ id: 'A', listingId: 'L1', checkin: '2026-03-10', checkout: '2026-03-12', status: 'completed', source: 'ics', guests: 2, guestName: 'Pat Example' }, { id: 'B', listingId: 'L1', checkin: '2026-01-01', checkout: '2026-01-03', status: 'completed', source: 'ics' }],
    [{ id: 'L1', label: 'Room one', icsUrl: 'https://example.com/x.ics' }],
    { 'AA:BB': { net: 'guest', role: '', hostname: 'Pats-phone', firstSeen: at(10, 15) }, 'CC:DD': { net: 'home', role: 'me', hostname: 'mine' }, 'EE:FF': { net: 'home', role: 'ignore' } },
    [{ mac: 'AA:BB', from: at(10, 15), to: at(11, 9), lastSeen: at(11, 9) }, { mac: 'CC:DD', from: at(10, 18), to: null }, { mac: 'EE:FF', from: at(10, 1), to: null }],
    Date.parse('2026-03-01'));
  const txt = JSON.stringify(occ);
  ok('occupancy: the stay in the log span, its guests and device visits', occ.stays.length === 1 && occ.stays[0].guests === 2 && occ.stays[0].devices[0].visits[0][1] === Date.parse(at(11, 9)), occ.stays);
  ok('occupancy: own devices by role, ignored ones left out, open visit kept', occ.people.length === 1 && occ.people[0].role === 'me' && occ.people[0].visits[0][1] === null, occ.people);
  ok('occupancy: no names, MACs or feed links', !/Pat|AA:BB|CC:DD|phone|ics/.test(txt.replace(/"source":"ics"/g, '')), txt);
  return res;
}

export { initClimateExport, occupancy, joinChunks, gatherLog, exportClimate, buildExport, autosaveState, startAutosave, allowAutosave, stopAutosave, selfTest };
