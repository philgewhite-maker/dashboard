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
// missing or empty. A copy of the current data is taken first, in the click
// itself (before the file picker), and kept on this device: a download
// started after the picker and its await is not tied to a click, so the
// browser blocked it (9 Dec). The copy is offered as a link to click.
import { data, queueSave } from '../state.js';
import { kvGet, kvSet } from '../db.js';
import { takeCopy } from '../localcopies.js';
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
  // Everything is opened before anything is changed: a wrong key or a damaged row must not leave half a restore.
  say(`Opening ${backup.rows.length} rows…`);
  for (const r of backup.rows) r.data = await open(r.data);
  if (backup.wholeDoc) backup.wholeDoc = await open(backup.wholeDoc);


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

const PRE_RESTORE_KEY = 'store-restore-safety-copy';
let safetyCopy = null; // {at, text}

function takeSafetyCopy() {
takeCopy('Before restoring from a store backup', data);
  safetyCopy = { at: new Date().toISOString(), text: JSON.stringify(data) };
  kvSet(PRE_RESTORE_KEY, safetyCopy).catch((err) => console.warn('[restore] could not keep the safety copy on this device', err));
  return safetyCopy;
}

function safetyLinkHtml(copy) {
  if (!copy) return '';
  const when = new Date(copy.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return ` <a href="#" data-store-restore-safety>Download the copy taken before restoring</a> (${when}, ${Math.round(copy.text.length / 1024)} KB).`;
}

function downloadSafetyCopy(copy) {
  const blob = new Blob([copy.text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `dashboard-before-restore-${copy.at.slice(0, 16).replace(/[:T]/g, '-')}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bindStoreRestore() {
  const btn = document.getElementById('store-restore-btn');
  const input = document.getElementById('store-restore-file');
  const out = document.getElementById('store-restore-status');
  if (!btn || !input || !out) return;
  const say = (t) => { out.textContent = t; };
  // The copy from an earlier restore on this device stays offered after a reload.
  kvGet(PRE_RESTORE_KEY).then((c) => { if (c && c.text && !safetyCopy) { safetyCopy = c; out.insertAdjacentHTML('beforeend', `<br>Last restore on this device:${safetyLinkHtml(c)}`); } }).catch(() => {});
  out.addEventListener('click', (e) => {
    if (!e.target.closest('[data-store-restore-safety]')) return;
    e.preventDefault();
    if (safetyCopy) downloadSafetyCopy(safetyCopy);
  });
  btn.addEventListener('click', () => {
    // Synchronously, inside the click: nothing can block this.
    takeSafetyCopy();
    input.click();
  });
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    btn.disabled = true;
    try {
      const report = await restoreFromStoreBackup(file, say);
      out.innerHTML = (report.length
        ? `Restored from the backup (records added or put back as they were):<br>${report.map((r) => r.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])).join('<br>')}<br><b>Reload the page</b> to see everything.`
        : 'Nothing to change: this device already matches that backup.') + `<br>${safetyLinkHtml(safetyCopy)}`;
    } catch (err) {
      out.innerHTML = `Restore failed: ${String(err.message || err).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])}. Nothing was saved; reload the page before trying again.${safetyLinkHtml(safetyCopy)}`;
    } finally {
      btn.disabled = false;
    }
  });
}

export { bindStoreRestore, restoreFromStoreBackup };
