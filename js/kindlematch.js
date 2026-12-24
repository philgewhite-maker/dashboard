// Which physical book (data.books, Family shelf) and which Kindle book (data.kindleBooks, Media) are the same book.
// Nothing is stored: the two lists are matched by title and author each time, so correcting a title fixes the link.
import { data } from './state.js';
import { escapeHtml } from './utils.js';
import { editDistance } from './googlecontacts.js';

function titleKey(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/['\u2018\u2019]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(the|a|an) /, '');
}
// "Title (Series, #2)" is the same book as "Title". A subtitle after a colon stays: in a series it is the only part that differs.
const bareTitle = (s) => String(s || '').replace(/\s*[([][^)\]]*[)\]]\s*$/, '');

// Every name a book may go by: its title, with and without the bracketed series, and "Series: Title".
function titleKeys(b) {
  const keys = [titleKey(b.title), titleKey(bareTitle(b.title))];
  if (b.series) keys.push(titleKey(`${b.series} ${bareTitle(b.title)}`));
  return [...new Set(keys.filter(Boolean))];
}
const authorWords = (s) => titleKey(s).split(' ').filter((w) => w.length > 2);
const digits = (s) => (s.match(/\d+/g) || []).join(',');

function sameAuthor(a, b) {
  const x = authorWords(a), y = authorWords(b);
  return !x.length || !y.length || x.some((w) => y.includes(w));
}

function sameBook(a, b) {
  if (!sameAuthor(a.author, b.author)) return false;
  const ka = titleKeys(a), kb = titleKeys(b);
  if (ka.some((k) => kb.includes(k))) return true;
  // A slip in a long title, only with both authors known and any numbers identical ("Book 1" is not "Book 2").
  if (!a.author || !b.author) return false;
  return ka.some((x) => kb.some((y) => x.length >= 12 && Math.abs(x.length - y.length) <= 2 && digits(x) === digits(y) && editDistance(x, y, 2) <= 2));
}

const onAKindle = () => (data.kindleBooks || []).filter((k) => (k.deliveries || []).length && k.status !== 'dropped');
const kindleCopies = (book) => onAKindle().filter((k) => sameBook(book, k));
const hardCopies = (k) => (data.books || []).filter((b) => sameBook(b, k));

function kindleChipHtml(k) {
  const who = (data.connections || []).find((c) => c.id === k.forId);
  return `<span class="task-chip" data-open-kindle="${escapeHtml(k.id)}" title="Show it in Kindle books">&#128241; ${who ? `${escapeHtml(who.name)}'s Kindle` : 'Kindle'}</span>`;
}

let bound = false;
function bindKindleChips() {
  if (bound) return;
  bound = true;
  document.addEventListener('click', async (e) => {
    const chip = e.target.closest('[data-open-kindle]');
    if (!chip) return;
    const [{ switchTab }, kindle] = await Promise.all([import('./tabs.js'), import('./features/kindle.js')]);
    switchTab('media');
    kindle.revealKindleBook(chip.dataset.openKindle);
  });
}

export { titleKey, sameBook, onAKindle, kindleCopies, hardCopies, kindleChipHtml, bindKindleChips };
