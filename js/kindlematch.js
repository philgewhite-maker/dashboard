// Which physical book (data.books, Family shelf) and which Kindle book (data.kindleBooks, Media) are the same book.
// Nothing is stored: the two lists are matched by title and author each time, so correcting a title fixes the link.
import { data } from './state.js';
import { escapeHtml } from './utils.js';
import { editDistance } from './googlecontacts.js';

// The same book under its UK and US titles, and spellings that vary between editions.
const ALIASES = [[/\bsorcerers stone\b/, 'philosophers stone'], [/^golden compass$/, 'northern lights'], [/^point blank$/, 'point blanc'], [/\bwaldo\b/, 'wally'], [/\bmister\b/g, 'mr'], [/\bmissus\b/g, 'mrs'],
  [/^scepter of the ancients$/, 'skulduggery pleasant'], [/\bcolor\b/g, 'colour'], [/\bgray\b/g, 'grey']];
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
  return [...new Set(keys.filter(Boolean).map((k) => ALIASES.reduce((x, [from, to]) => x.replace(from, to), k)))];
}
// The shelf compares every hard copy with every Kindle book on each redraw, so the text work is done once per title.
const remembered = (fn) => { const seen = new Map(); return (key, ...args) => { if (!seen.has(key)) { if (seen.size > 5000) seen.clear(); seen.set(key, fn(...args)); } return seen.get(key); }; };
const keysOf = ((f) => (b) => f(`${b.title}|${b.series || ''}`, b))(remembered(titleKeys));
const authorWords = ((f) => (s) => f(s || '', s))(remembered((s) => titleKey(s).split(' ').filter((w) => w.length > 2)));
const digits = (s) => (s.match(/\d+/g) || []).join(',');

function sameAuthor(a, b) {
  const x = authorWords(a), y = authorWords(b);
  return !x.length || !y.length || x.some((w) => y.includes(w));
}

function sameBook(a, b) {
  if (!sameAuthor(a.author, b.author)) return false;
  const ka = keysOf(a), kb = keysOf(b);
  if (ka.some((k) => kb.includes(k))) return true;
  // A slip in a long title, only with both authors known and any numbers identical ("Book 1" is not "Book 2").
  if (!a.author || !b.author) return false;
  return ka.some((x) => kb.some((y) => x.length >= 12 && Math.abs(x.length - y.length) <= 2 && digits(x) === digits(y) && editDistance(x, y, 2) <= 2));
}

// For matching a whole list: matcher(kindleBooks)(book) gives the same answer as filtering with sameBook, without
// comparing every pair in full.
function matcher(list) {
  const byKey = new Map(), byWord = new Map();
  const put = (m, k, x) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(x); };
  list.forEach((x) => { keysOf(x).forEach((k) => put(byKey, k, x)); authorWords(x.author).forEach((w) => put(byWord, w, x)); });
  return (b) => {
    const near = new Set(keysOf(b).flatMap((k) => [...(byKey.get(k) || [])]));
    if (!near.size) authorWords(b.author).forEach((w) => (byWord.get(w) || []).forEach((x) => near.add(x)));
    return [...near].filter((x) => sameBook(b, x));
  };
}

const onAKindle = () => (data.kindleBooks || []).filter((k) => (k.deliveries || []).length && k.status !== 'dropped');
const kindleCopies = (book) => onAKindle().filter((k) => sameBook(book, k));
const hardCopies = (k) => (data.books || []).filter((b) => sameBook(b, k));

// Named only when more than one person has a Kindle here.
function kindleChipHtml(k, only = false) {
  const who = (data.kindleBooks || []).some((x) => x.forId !== k.forId) && (data.connections || []).find((c) => c.id === k.forId);
  return `<span class="task-chip" data-open-kindle="${escapeHtml(k.id)}" title="Show it in Kindle books">&#128241; ${who ? `${escapeHtml(who.name)}'s Kindle` : 'Kindle'}${only ? ' only' : ''}</span>`;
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

export { titleKey, sameBook, matcher, onAKindle, kindleCopies, hardCopies, kindleChipHtml, bindKindleChips };
