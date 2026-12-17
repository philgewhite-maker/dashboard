// Private details: personal specifics (a court order's terms, a child's name
// and date of birth, maintenance figures) that must never be in this public
// repository. They are loaded once from a JSON file kept outside the repo,
// stored in the synced document (encrypted when encryption is on) and read
// from there by the features that need them.
//
// File shape: { kind: 'dashboard-private-details', version: 1,
//   moneyPlan?: { child?: {name, dob}, maintenance?: {...}, schoolFees?: {fallback} },
//   childArrangements?: { order: {...}, settings: {...} },
//   privateConfig?: { v, schoolSites: [{key, label, url, holidaySource, calendarPrefix, guidance, feesUrl,
//     feesGuidance}], roomRules: [{owner, room}], homeArea } }  -- saved as data.prefs.privateConfig
import { data, queueSave } from './state.js';

const KIND = 'dashboard-private-details';

// The family's schools, whose cancellation payouts belong to which room, and where the flat is. Always read through
// these; each copes with nothing loaded yet. A site's `key` is a stable id used across the saved data
// (schoolCalendarUpdates.siteKey, prefs.schoolCalendarChecks, childArrangements.settings.schoolSiteKey).
// holidaySource: 'own-page' (the page lists its own public holidays), 'nager:<country>' or 'govuk:<division>'.
function privateConfig() {
  const c = data.prefs && data.prefs.privateConfig;
  return c && typeof c === 'object' ? c : {};
}
function schoolSites() {
  const s = privateConfig().schoolSites;
  return Array.isArray(s) ? s.filter((x) => x && x.key && x.url) : [];
}
// 'En-Suite', 'en suite' and 'Ensuite' read the same.
const plainRoom = (text) => String(text || '').toLowerCase().replace(/[\s-]/g, '');
// The room an owner's cancellation payouts belong to, as plainRoom text; '' when no rule names them.
function roomForOwner(ownerName) {
  const name = String(ownerName || '').toLowerCase();
  const rules = privateConfig().roomRules;
  const r = name && Array.isArray(rules) ? rules.find((x) => x && x.owner && x.room && name.includes(String(x.owner).toLowerCase())) : null;
  return r ? plainRoom(r.room) : '';
}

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
  if (j.privateConfig && typeof j.privateConfig === 'object') {
    data.prefs.privateConfig = { ...privateConfig(), ...j.privateConfig };
    loaded.push('schools and rooms');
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

export { privateConfig, schoolSites, roomForOwner, plainRoom, importPrivateFile, privateDetailsLoaded, privateImportHtml, bindPrivateImport };
