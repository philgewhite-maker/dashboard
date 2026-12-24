// Tidying book titles and authors that came from a file (never ones typed by hand): pure text rules, no data access.
//   "Discworld 09 - Eric" by "Pratchett, Terry"  ->  "Eric" by "Terry Pratchett", Discworld #9
// Each result says whether it is `sure`; an unsure one is offered for a yes, never applied.
import { titleKey } from './kindlematch.js';

const seriesKey = (s) => titleKey(s).replace(/ (series|books?|collection|saga)$/, '');
const cleanSeries = (s) => String(s || '').replace(/[\s,:#-]+$/, '').replace(/\s+(series|book|vol(ume)?|no)\.?$/i, '').trim();
const cleanOrder = (n) => String(n || '').replace(/^0+(?=\d)/, '').replace(/\.0+$/, '');

// ---- authors ----

const NOT_A_PERSON = /^(various|unknown|anon|anonymous|traditional)\b/i;
const SUFFIX = /^(jr|sr|junior|senior|i{1,3}|iv|phd|md|obe|cbe)\.?$/i;
const PARTICLE = /^(de|la|le|du|da|di|van|von|der|den|ter|st|saint|mac|mc|o)$/i;

// "Pratchett, Terry" -> "Terry Pratchett". "Terry Pratchett, Neil Gaiman" is two people and stays.
function flipOne(s) {
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length !== 2 || NOT_A_PERSON.test(s)) return s;
  const [last, first] = parts;
  const l = last.split(/\s+/), f = first.split(/\s+/);
  if (SUFFIX.test(first) || l.length > 3 || f.length > 3) return s;
  const initials = f.every((w) => /^([A-Z]\.?)+$/.test(w));
  return l.length === 1 || PARTICLE.test(l[0]) || f.length === 1 || initials ? `${first} ${last}` : s;
}
function tidyAuthor(raw) {
  let s = String(raw || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > 3 && /[A-Z]/.test(s) && s === s.toUpperCase() && /\s/.test(s)) s = titleCase(s);
  return s.split(/\s*(?:;|&|\band\b)\s*/i).map(flipOne).filter(Boolean).join(' & ');
}
// One key per person: "J.K. Rowling", "J. K. Rowling" and "Rowling, J K" are the same; so are accents and case.
function authorKey(raw) {
  const first = tidyAuthor(raw).split(/,|&/)[0];
  return titleKey(first).replace(/\b(\w) (?=\w\b)/g, '$1');
}

function titleCase(s) {
  return s.toLowerCase().replace(/(^|[\s(-])([a-z])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/(?<=\S\s)(Of|The|And|A|An|In|On|To|For|With|At|By)(?=\s)/g, (w) => w.toLowerCase());
}

// ---- titles ----

const NUM = '(\\d{1,3}(?:\\.\\d)?)';
const MARK = '(?:#|no\\.?\\s*|book\\s+|vol(?:ume)?\\.?\\s*|part\\s+)?';
const IN_BRACKET = new RegExp(`^(.+?)\\s*[([]\\s*(.+?)[\\s,]\\s*(?:-\\s*)?${MARK}\\s*${NUM}\\s*[)\\]]$`, 'i');
const BOOK_OF = new RegExp(`^(.+?)\\s*[([]\\s*(?:#|book|vol(?:ume)?\\.?|part)\\s*${NUM}\\s+(?:of|in)\\s+(.+?)\\s*[)\\]]$`, 'i');
const PREFIX = new RegExp(`^(.*?[a-z].*?)[\\s,]+(?:-\\s+)?${MARK}\\s*${NUM}\\s*(?:\\s[-\\u2013]\\s|[-\\u2013:,.]\\s)\\s*(.+)$`, 'i');
const JUNK = /\s*[([](?:v?\d+(?:\.\d+)+|retail|epub|mobi|azw3?|kindle|ebook|illustrated|uk|us|unabridged|scan|ocr)[)\]]/gi;

const COUNT = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const EDITION = /\s*[([][^()[\]]*\b(?:classics|edition|golden books?|reissue|relaunch)\b[^()[\]]*[)\]]/gi;
// "Hunger: A Gone Novel" is in the Gone series; "Dune: A Graphic Novel" is in none.
const A_NOVEL = /^(.+?):\s+an?\s+(.+?)\s+(?:novel|adventure|mystery)$/i;
const KIND_OF_NOVEL = /\b(graphic|historical|short|debut|first|new|crime|love|fantasy|romance|mystery|thriller|christmas|murder|horror|young|adult)\b/i;

// {title, series, order, how}: `how` says where the series came from, '' when nothing was found.
function splitTitle(raw) {
  let title = String(raw || '').replace(/\.(mobi|azw3?|epub)$/i, '').replace(/_ /g, ': ').replace(/_/g, ' ').replace(JUNK, '').replace(EDITION, '')
    .replace(/(?<=\S)\s*\(\d{1,4}\)$/, '').replace(/,\s*the\s*,/gi, ',').replace(/\bbook (\w+)(?=\s*[:,)])/gi, (all, w) => (COUNT.indexOf(w.toLowerCase()) > 0 ? `Book ${COUNT.indexOf(w.toLowerCase())}` : all)).replace(/\s+/g, ' ').trim();
  // "7. Wimpy Kid - The Third Wheel, Book 7": the number is there twice, so what is before the dash is the series.
  let m = title.match(/^(\d{1,3})\.\s+(.+?),\s*book\s+(\d{1,3})$/i);
  if (m && m[1] === m[3]) {
    const two = m[2].match(/^(.+?)\s+[-\u2013]\s+(.+)$/);
    return { title: two ? two[2] : m[2], series: two ? cleanSeries(two[1]) : '', order: m[1], how: two ? 'marked' : 'number' };
  }
  m = title.match(A_NOVEL);
  if (m && !KIND_OF_NOVEL.test(m[2])) return { title: m[1], series: cleanSeries(m[2]), order: '', how: 'novel', whole: title };
  m = title.match(BOOK_OF);
  if (m) return { title: m[1], series: cleanSeries(m[3]), order: cleanOrder(m[2]), how: 'bracket' };
  m = title.match(IN_BRACKET);
  if (m) return { title: m[1], series: cleanSeries(m[2]), order: cleanOrder(m[3]), how: 'bracket' };
  // A bracket cut off by a file name limit: "Frosty the Snowman (Frosty the".
  m = title.match(/^(.+?)\s*[([][^)\]]*$/);
  if (m) title = m[1];
  m = title.match(PREFIX);
  if (m) return { title: m[3].replace(/^\([^)]*\)\s+/, ''), series: cleanSeries(m[1]), order: cleanOrder(m[2]), how: /^0/.test(m[2]) || /(#|\bbook|\bvol(ume)?\.?|\bpart)\s*$/i.test(title.slice(0, title.indexOf(m[2], m[1].length))) ? 'marked' : 'prefix' };
  m = title.match(/^(\d{1,3})\s*[-.\u2013]\s+(.+)$/);
  if (m) return { title: m[2], series: '', order: cleanOrder(m[1]), how: 'number' };
  m = title.match(/^(\d{1,3})\s+(\D.+)$/);
  if (m) return { title, series: '', order: cleanOrder(m[1]), how: 'bare', bare: m[2] };
  return { title, series: '', order: '', how: '' };
}

const stemOf = (path) => String(path || '').split('/').pop().replace(/\.[a-z0-9]{2,5}$/i, '');
const foldersOf = (path) => String(path || '').split('/').slice(0, -1);

// The file name without its author part: "Terry Pratchett - Discworld 09, (Faust) Eric" -> "Discworld 09, (Faust) Eric".
function dropAuthor(text, author) {
  const key = authorKey(author);
  if (!key) return text;
  const parts = text.split(/\s+-\s+/);
  if (parts.length > 1 && authorKey(parts[0]) === key) parts.shift();
  if (parts.length > 1 && authorKey(parts[parts.length - 1]) === key) parts.pop();
  return parts.join(' - ');
}

const endsSame = (a, b) => { const x = titleKey(a), y = titleKey(b); return !!x && !!y && (x === y || x.endsWith(` ${y}`) || y.endsWith(` ${x}`)); };

// Some files have the two the wrong way round: title "Terry Pratchett - [Discworld 04]", author "Mort".
// Only when that person is the author of another book and the "author" isn't already in use.
// One file on its own could be a book about that person, so it is only offered; two or more are believed.
function unswap(list, authors) {
  const known = new Set(authors.map(authorKey));
  const people = new Set([...known, ...list.map((b) => authorKey(b.author))]);
  const plan = list.map((b) => {
    const [who, ...rest] = String(b.title || '').split(/\s+-\s+/);
    const key = authorKey(who), inside = rest.join(' - ').replace(/^\[|\]$/g, '');
    const person = key.includes(' ') && people.has(key);
    return b.author && person && key !== authorKey(b.author) && !known.has(authorKey(b.author)) && (!inside || /\d$/.test(inside)) ? { key, who, inside } : null;
  });
  const count = new Map();
  plan.forEach((s) => s && count.set(s.key, (count.get(s.key) || 0) + 1));
  return list.map((b, i) => {
    const s = plan[i];
    return s ? { ...b, title: `${s.inside ? `${s.inside} - ` : ''}${b.author.replace(/\s*;\s*/g, ' and ')}`, author: s.who.trim(), swapped: !!s.inside || count.get(s.key) > 1 ? 'sure' : 'maybe' } : b;
  });
}

// The books are looked at together: a series is believed when it is already known, or more than one file has it.
//   list:  [{id, title, author, series, seriesOrder, path}]
//   known: series names already in use, spelled the way they should stay
// Returns Map id -> {title, author, series, seriesOrder, sure, why}; books with nothing to change are left out.
//   authors: names already in use, to spot a title and author the wrong way round
function tidyBooks(files, known = [], authors = []) {
  const was = new Map(files.map((b) => [b.id, b]));
  const list = unswap(files, authors);
  const titles = new Set(list.map((b) => titleKey(b.title)));
  const names = new Map(known.filter(Boolean).map((s) => [seriesKey(s), s]));
  const numbered = new Map();
  list.forEach((b) => { const f = foldersOf(b.path).join('/'); if (/^\d{1,3}\s+\D/.test(stemOf(b.path))) numbered.set(f, (numbered.get(f) || 0) + 1); });
  const rows = list.map((b) => {
    const author = tidyAuthor(b.author);
    const own = splitTitle(dropAuthor(b.title, author));
    const file = splitTitle(dropAuthor(stemOf(b.path), author));
    const p = { ...own };
    // The file name only adds a series when it is plainly the same book.
    if (!p.series && file.series && endsSame(file.title, own.how === 'bare' ? own.bare : own.title)) Object.assign(p, { series: file.series, order: file.order, how: file.how });
    const folder = foldersOf(b.path).map((f) => f.match(/^(.+?)\s*\(\d+\)\s*books?$/i)).find(Boolean);
    if (!p.series && folder) { p.series = folder[1].trim(); p.how = p.how || 'folder'; }
    return { b, author, p };
  });
  const seen = new Map();
  rows.forEach(({ p }) => { if (p.series) { const k = seriesKey(p.series); if (!seen.has(k)) seen.set(k, new Set()); seen.get(k).add(p.order); } });

  const novels = new Map();
  rows.forEach(({ p }) => { if (p.how === 'novel') novels.set(seriesKey(p.series), (novels.get(seriesKey(p.series)) || 0) + 1); });

  const out = new Map();
  rows.forEach(({ b, author, p }) => {
    let { title } = p;
    const key = seriesKey(p.series);
    let sure = true;
    if (p.how === 'prefix') sure = names.has(key) || seen.get(key).size > 1 || titleKey(title).startsWith(key);
    if (p.how === 'novel' && !names.has(key) && seen.get(key).size < 2 && (novels.get(key) || 0) < 2) { title = p.whole; p.series = ''; }
    if (p.how === 'number') sure = !!b.path;
    if (p.how === 'bare') { title = p.bare; sure = (numbered.get(foldersOf(b.path).join('/')) || 0) >= 3; }
    if (title.length > 4 && title === title.toUpperCase() && /\s/.test(title)) title = titleCase(title);
    // "Alex Rider: Stormbreaker" once Alex Rider is a known series.
    const lead = title.match(/^(.+?)(?:\s[-\u2013]\s|:\s)(.+)$/);
    // Not when a book has the series' own name: "The Hitchhiker's Guide to the Galaxy: The Lost Chapters" is a whole title.
    if (lead && !p.series && names.has(seriesKey(lead[1])) && !titles.has(titleKey(lead[1]))) { title = lead[2]; p.series = lead[1]; }
    // "Night Watch Discworld 29" once Discworld is.
    const tail = !p.series && title.match(/^([^()]+?)\s+(\d{1,3})$/);
    const ends = tail && [...names.values()].find((n) => tail[1].toLowerCase().endsWith(` ${n.toLowerCase()}`));
    if (ends && !/\b(of|in|the|to)$/i.test(tail[1].slice(0, -ends.length - 1))) { title = tail[1].slice(0, -ends.length - 1).replace(/[\s,:-]+$/, ''); p.series = ends; p.order = cleanOrder(tail[2]); }
    if (b.swapped === 'maybe') sure = false;
    const series = b.series || (p.series ? names.get(seriesKey(p.series)) || p.series : '');
    const next = { title: title.trim() || b.title, author, series: names.get(seriesKey(series)) || series, seriesOrder: b.seriesOrder || (series ? p.order : '') };
    if (series && !names.has(seriesKey(series)) && sure) names.set(seriesKey(series), series);
    const changed = ['title', 'author', 'series', 'seriesOrder'].filter((f) => (next[f] || '') !== (was.get(b.id)[f] || ''));
    if (changed.length) out.set(b.id, { ...next, sure, changed, swapped: !!b.swapped });
  });
  return out;
}

export { tidyBooks, tidyAuthor, authorKey, seriesKey, splitTitle };
