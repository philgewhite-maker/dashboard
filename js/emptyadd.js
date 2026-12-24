// "Add" pressed with nothing typed: every add handler just returns, so the button looks dead. Put the cursor in the box
// it is waiting for (or open the picker) instead. Bound once; a form that gives its own answer is left alone.
const NAMED = '#travel-new-trip-btn, #reading-add-btn, #recipe-review-save, [data-trip-add-person], [data-packing-link-go], [data-sub-link-add], [data-dd-add], [data-md-add]';
const FIELDS = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=date]), select, textarea';

export function waitingField(btn) {
  const named = btn.matches(NAMED);
  if (!named && !btn.matches('.add-form > .add-btn, .add-form > .todo-add-btn')) return null;
  for (let box = btn.parentElement, i = 0; box && i < 3; box = box.parentElement, i += 1) {
    const picker = box.querySelector(':scope > .conn-picker, :scope > span > .conn-picker');
    if (picker) {
      const value = picker.querySelector('input[type=hidden]').value;
      if (!value) return picker.querySelector('[data-conn-picker-trigger]');
    }
    const shown = [...box.querySelectorAll(FIELDS)].filter((f) => f.offsetParent && !f.closest('.conn-picker'));
    // A form's first box is the one it needs; the rest are optional.
    if (shown.length) return (named ? shown : shown.slice(0, 1)).find((f) => !f.value.trim()) || null;
  }
  return null;
}

export function initEmptyAdd() {
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element && e.target.closest('button');
    const field = btn && !btn.disabled && waitingField(btn);
    if (!field) return;
    setTimeout(() => {
      const at = document.activeElement;
      if (!field.isConnected || !btn.isConnected || (at && at !== btn && at !== document.body)) return;
      if (field.matches('button')) field.click(); else field.focus();
    }, 0);
  }, true);
}
