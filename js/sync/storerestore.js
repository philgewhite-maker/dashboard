// Settings -> Record store -> "Restore missing records from a store backup".
// Added 9 Dec 2026, after most records were deleted across every device.
//
// Takes a JSON file made from a copy of the server's dashboard-store.sqlite
// (the host's nightly backup): {kind:'dashboard-store-backup', rows:[{coll,id,
// rev,data}], wholeDoc}. Each row is still encrypted; it is opened here with
// this device's key, so the key never leaves the device.
//
// The backup wins: every record, preference and list it holds replaces this
// device's copy (edits made since the backup are undone, by choice: 9 Dec's
// changes were not wanted). Records the backup doesn't have are left alone.
// Top-level whole-document keys are filled only where this device's copy is
// missing or empty. A backup of the current data is saved first.
import { data, queueSave, exportBackup } from '../state.js';
import { COLLECTIONS, rowsOf, rowIndex } from './collections.js';

const isEmpty = (v) => v === undefined || v === null || v === ''
  || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

async function restoreFromStoreBackup(file, say) {
  const backup = JSON.parse(await file.text());
  if (!backup || backup.kind !== 'dashboard-store-backup' || !Array.isArray(backup.rows)) throw new Error('That file is not a store backup.');
  const c = await import('../synccrypto.js');
  if (backup.rows.some((r) => c.isEnvelope(r.data)) && !(await c.hasKey())) throw new Error('This device has no encryption key, so the backup cannot be opened. Paste the recovery key in Settings first.');
  const open = async (v) => (c.isEnvelope(v) ? c.decryptDocument(v) : v);

  say('Saving a backup of this device\'s current data first…');
  await exportBackup();

  const byColl = new Map();
  backup.rows.forEach((r) => { if (!byColl.has(r.coll)) byColl.set(r.coll, []); byColl.get(r.coll).push(r); });
  const report = [];
  let done = 0;
  for (const entry of COLLECTIONS) {
    const rows = byColl.get(entry.key) || [];
    if (!rows.length) continue;
    say(`Opening ${entry.label}… (${done} of ${backup.rows.length} rows)`);
    let added = 0;
    if (entry.kind === 'singleton') {
      const row = rows.find((r) => r.id === 'value');
      if (row) { const v = await open(row.data); if (!isEmpty(v) && JSON.stringify(v) !== JSON.stringify(data[entry.key])) { data[entry.key] = v; added = 1; } }
    } else if (entry.kind === 'prefs') {
      if (!data.prefs || typeof data.prefs !== 'object') data.prefs = {};
      const have = rowsOf(entry, data.prefs);
      for (const r of rows) {
        // A pref's row id is its name unless the name needed encoding (rowId's "x." form), which can't be reversed here.
        if (r.id.startsWith('x.') && !have.has(r.id)) continue;
        const name = Object.keys(data.prefs).find((n) => rowsOf(entry, { [n]: 1 }).has(r.id)) || r.id;
        const v = await open(r.data);
        if (JSON.stringify(v) !== JSON.stringify(data.prefs[name])) { data.prefs[name] = v; added++; }
      }
    } else {
      if (!Array.isArray(data[entry.key])) data[entry.key] = [];
      const at = rowIndex(entry, data[entry.key]);
      for (const r of rows) {
        if (/~\d+$/.test(r.id)) continue;
        const v = await open(r.data);
        if (!v || typeof v !== 'object') continue;
        const i = at.get(r.id);
        if (i === undefined) { data[entry.key].push(v); added++; }
        else if (JSON.stringify(data[entry.key][i]) !== JSON.stringify(v)) { data[entry.key][i] = v; added++; }
      }
      if (added && entry.kind === 'dated') data[entry.key].sort((a, b) => String(a[entry.dateField] || '').localeCompare(String(b[entry.dateField] || '')));
    }
    done += rows.length;
    if (added) report.push(`${entry.label}: ${added}`);
  }
  // Keys kept in the whole document (not in the store): filled only where missing or empty here.
  if (backup.wholeDoc) {
    const doc = await open(backup.wholeDoc);
    const inStore = new Set(COLLECTIONS.map((e) => e.key));
    Object.keys(doc || {}).forEach((k) => {
      if (inStore.has(k) || isEmpty(doc[k]) || !isEmpty(data[k])) return;
      data[k] = doc[k];
      report.push(`${k} (whole document)`);
    });
  }
  queueSave();
  return report;
}

function bindStoreRestore() {
  const btn = document.getElementById('store-restore-btn');
  const input = document.getElementById('store-restore-file');
  const out = document.getElementById('store-restore-status');
  if (!btn || !input || !out) return;
  const say = (t) => { out.textContent = t; };
  btn.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    btn.disabled = true;
    try {
      const report = await restoreFromStoreBackup(file, say);
      out.innerHTML = report.length
        ? `Restored from the backup (records added or put back as they were):<br>${report.map((r) => r.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])).join('<br>')}<br><b>Reload the page</b> to see everything.`
        : 'Nothing to change: this device already matches that backup.';
    } catch (err) {
      say(`Restore failed: ${err.message || err}. Nothing was saved; reload the page before trying again.`);
    } finally {
      btn.disabled = false;
    }
  });
}

export { bindStoreRestore, restoreFromStoreBackup };
