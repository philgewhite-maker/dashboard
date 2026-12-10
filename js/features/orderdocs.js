// Source documents (court orders and the like) attached to the panels whose
// numbers or windows come from them: Contact visits / Visit slots
// (data.childArrangements.docs) and the Money plan's maintenance
// (data.moneyPlan.docs). The files themselves go to files.php on your own
// host, like task attachments; only {id, name, type, size, addedAt} is kept
// in the synced data, inside the existing singletons. Nothing about the
// documents is in this (public) code.
import { data, queueSave } from '../state.js';
import { escapeHtml } from '../utils.js';
import { uploadAttachment, openAttachment, deleteAttachment, formatBytes } from '../files.js';

const MOUNTS = [
  { sel: '#ca-family-docs', scope: 'childArrangements', label: 'Order documents' },
  { sel: '#ca-travel-docs', scope: 'childArrangements', label: 'Order documents' },
  { sel: '#money-plan-docs', scope: 'moneyPlan', label: 'Order documents (maintenance)' },
];

function docsFor(scope) {
  const holder = data[scope] || (data[scope] = {});
  if (!Array.isArray(holder.docs)) holder.docs = [];
  return holder.docs;
}

function stripHtml(m) {
  const docs = (data[m.scope] && Array.isArray(data[m.scope].docs)) ? data[m.scope].docs : [];
  const chips = docs.map((d) => `<span class="od-chip"><span class="inline-goto-link" data-od-open="${escapeHtml(d.id)}" data-od-scope="${m.scope}" title="Open ${escapeHtml(d.name)}">&#128196; ${escapeHtml(d.name)}</span> <span class="settings-note" style="display:inline;margin:0;">${escapeHtml(formatBytes(d.size || 0))}</span><span class="del-x" data-od-del="${escapeHtml(d.id)}" data-od-scope="${m.scope}" title="Remove">&times;</span></span>`).join('');
  return `<div class="od-strip"><span class="od-label">${escapeHtml(m.label)}:</span>${chips || '<span class="settings-note" style="display:inline;margin:0;">none attached</span>'}
<label class="sync-btn sm inline od-add">Attach<input type="file" accept=".pdf,.docx,.doc,image/*" data-od-add="${m.scope}" multiple hidden></label>
<span class="settings-note od-status" style="display:inline;margin:0;" data-od-status="${m.scope}"></span></div>`;
}

function renderOrderDocs() {
  MOUNTS.forEach((m) => {
    const el = document.querySelector(m.sel);
    if (el) el.innerHTML = stripHtml(m);
  });
}

let bound = false;
function initOrderDocs() {
  if (bound) return;
  bound = true;
  document.addEventListener('click', (e) => {
    const open = e.target.closest('[data-od-open]');
    if (open) {
      const d = docsFor(open.dataset.odScope).find((x) => x.id === open.dataset.odOpen);
      if (d) openAttachment(d).catch((err) => { const s = document.querySelector(`[data-od-status="${open.dataset.odScope}"]`); if (s) s.textContent = `Couldn't open it: ${err.message || err}`; });
      return;
    }
    const del = e.target.closest('[data-od-del]');
    if (del) {
      const docs = docsFor(del.dataset.odScope);
      const d = docs.find((x) => x.id === del.dataset.odDel);
      if (!d || !confirm(`Remove ${d.name} from here? The copy on your server is deleted too.`)) return;
      docs.splice(docs.indexOf(d), 1);
      queueSave();
      renderOrderDocs();
      deleteAttachment(d.id).catch(() => {});
    }
  });
  document.addEventListener('change', async (e) => {
    const input = e.target.closest('[data-od-add]');
    if (!input || !input.files || !input.files.length) return;
    const scope = input.dataset.odAdd;
    const status = () => document.querySelector(`[data-od-status="${scope}"]`);
    const files = [...input.files];
    input.value = '';
    for (const f of files) {
      try {
        if (status()) status().textContent = `Uploading ${f.name}…`;
        const meta = await uploadAttachment(f);
        docsFor(scope).push({ ...meta, addedAt: new Date().toISOString() });
        queueSave();
      } catch (err) {
        renderOrderDocs();
        if (status()) status().textContent = `Couldn't attach ${f.name}: ${err.message || err}`;
        return;
      }
    }
    renderOrderDocs();
  });
}

export { initOrderDocs, renderOrderDocs };
