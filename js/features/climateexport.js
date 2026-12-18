// "Export log" in the Climate history window: the NAS's whole climate log at its full 10 minutes, with the tags, room
// table and kept showers, as one JSON file for analysis outside the app. Nothing is sent anywhere: the file is saved
// on this device. It says when nobody was home, so it stays out of the (public) repo.
import { run } from '../homeagent.js';
import { data } from '../state.js';
import { todayStr } from '../utils.js';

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

async function gatherLog(say, ask = run, now = Date.now()) {
  const end = Math.ceil(now / 1000 / STEP) * STEP;
  const chunks = [];
  let first = null;
  for (let i = 0; i < MAX_CHUNKS; i++) {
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

async function exportClimate(say) {
  const log = await gatherLog(say);
  const p = data.prefs || {};
  const out = {
    format: 'dashboard-climate-export-1', exportedAt: new Date().toISOString(), log,
    notes: data.climateNotes || [], showers: data.showerResults || [], sensorZones: data.climateSensorZones || {},
    sensorsNow: (data.climateReading && data.climateReading.sensors) || [],
    settings: { roomInfo: p.roomInfo || {}, wetRoomM3: p.wetRoomM3 || {}, dampKit: p.dampKit || {}, dampCosts: p.dampCosts || {}, mvhrFlowLs: p.mvhrFlowLs || null },
  };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
  a.download = `climate-log-${todayStr()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  const days = Math.round((log.n * log.step) / 86400 - (log.firstLogged ? Math.max(0, log.firstLogged - log.t0) / 86400 : 0));
  return `Saved ${a.download}: ${days} day${days === 1 ? '' : 's'}`;
}

function initClimateExport() {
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
  return res;
}

export { initClimateExport, joinChunks, gatherLog, exportClimate, selfTest };
