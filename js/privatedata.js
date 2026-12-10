// Private details: personal specifics (a court order's terms, a child's name
// and date of birth, maintenance figures) that must never be in this public
// repository. They are loaded once from a JSON file kept outside the repo,
// stored in the synced document (encrypted when encryption is on) and read
// from there by the features that need them.
//
// File shape: { kind: 'dashboard-private-details', version: 1,
//   moneyPlan?: { child?: {name, dob}, maintenance?: {...}, schoolFees?: {fallback} },
//   childArrangements?: { order: {...}, settings: {...} } }
import { data, queueSave } from './state.js';

const KIND = 'dashboard-private-details';

async function importPrivateFile(file) {
  if (!file) throw new Error('No file chosen.');
  let j;
  try { j = JSON.parse(await file.text()); } catch (e) { throw new Error('That file is not valid JSON.'); }
  if (!j || j.kind !== KIND) throw new Error('That is not a private details file.');
  const loaded = [];
  if (j.moneyPlan && typeof j.moneyPlan === 'object') {
    const mp = data.moneyPlan || (data.moneyPlan = {});
    if (j.moneyPlan.child) { mp.child = { ...(mp.child || {}), ...j.moneyPlan.child }; loaded.push('child details'); }
    if (j.moneyPlan.maintenance) { mp.maintenance = { ...(mp.maintenance || {}), ...j.moneyPlan.maintenance }; loaded.push('maintenance terms'); }
    if (j.moneyPlan.schoolFees) { mp.schoolFees = { ...(mp.schoolFees || {}), ...j.moneyPlan.schoolFees }; loaded.push('school fee fallback'); }
  }
  if (j.childArrangements && typeof j.childArrangements === 'object') {
    const ca = data.childArrangements || (data.childArrangements = { plans: {}, settings: {} });
    if (j.childArrangements.order) { ca.order = j.childArrangements.order; loaded.push('child arrangements order'); }
    if (j.childArrangements.settings) { ca.settings = { ...(ca.settings || {}), ...j.childArrangements.settings }; loaded.push('child arrangements settings'); }
  }
  if (!loaded.length) throw new Error('The file had nothing to load.');
  queueSave();
  return `Loaded ${loaded.join(', ')}.`;
}

function privateDetailsLoaded() {
  return !!(data.moneyPlan && data.moneyPlan.child && data.moneyPlan.child.dob);
}

// A file input + status, the same everywhere this is offered.
function privateImportHtml(idSuffix) {
  return `<label class="sync-btn sm inline" style="cursor:pointer;">Load private details file<input type="file" accept="application/json,.json" data-private-import="${idSuffix}" hidden></label><span class="sync-status" data-private-import-status="${idSuffix}"></span>`;
}

function bindPrivateImport(root, after) {
  root.querySelectorAll('[data-private-import]').forEach((input) => {
    if (input.dataset.bound) return;
    input.dataset.bound = '1';
    input.addEventListener('change', async () => {
      const status = root.querySelector(`[data-private-import-status="${input.dataset.privateImport}"]`);
      try {
        const msg = await importPrivateFile(input.files[0]);
        if (status) status.textContent = msg;
        if (after) after();
      } catch (err) {
        if (status) status.textContent = err.message || String(err);
      } finally {
        input.value = ''; // so choosing the same file again (after editing it) loads it again
      }
    });
  });
}

export { importPrivateFile, privateDetailsLoaded, privateImportHtml, bindPrivateImport };
