// Series, order and cover for books from Open Library: free, no key, and one request covers a whole author.
import { titleKey, sameBook } from './kindlematch.js';
import { authorKey, seriesKey } from './booktitle.js';

const works = new Map(); // authorKey -> promise of that author's works, for this session
const FIELDS = 'key,title,author_name,series_name,series_position,edition_count,cover_i';

function authorWorks(author) {
  const key = authorKey(author);
  if (!key) return Promise.resolve([]);
  if (!works.has(key)) {
    const q = `author:"${String(author).split(/,|&/)[0].replace(/["\\]/g, ' ').trim()}"`;
    const got = fetch(`https://openlibrary.org/search.json?limit=300&sort=editions&fields=${FIELDS}&q=${encodeURIComponent(q)}`).then(async (res) => {
      if (!res.ok) throw new Error(`Open Library: HTTP ${res.status}`);
      return ((await res.json()).docs || []).filter((d) => (d.author_name || []).some((a) => authorKey(a) === key)).map((d) => ({
        id: String(d.key || '').replace('/works/', ''),
        // Some titles there carry the series too: "Russian Roulette - Alex Rider #10".
        title: String(d.title || '').replace(/\s+-\s+[^-]+#\d+$/, ''),
        author: (d.author_name || []).find((a) => authorKey(a) === key),
        series: (d.series_name || [])[0] || '',
        order: /^\d+(\.\d+)?$/.test((d.series_position || [])[0] || '') ? d.series_position[0] : '',
        editions: d.edition_count || 0,
        cover: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : '',
      }));
    });
    got.catch(() => works.delete(key)); // tried again next time, not remembered as "nothing"
    works.set(key, got);
  }
  return works.get(key);
}

const adaptation = (w) => /graphic novel|study guide|sparknotes|activity|colou?ring|boxed|box set|collection/i.test(`${w.title} ${w.series}`);

// The one work this book certainly is, or null. Same title, most editions first; then a longer full title
// ("The Amazing Maurice" and "...and His Educated Rodents"), only when a single well-known work fits.
function findWork(book, list) {
  const wanted = adaptation(book) ? list : list.filter((w) => !adaptation(w));
  const same = wanted.filter((w) => sameBook({ title: book.title, author: '' }, { title: w.title, author: '' }))
    .sort((a, b) => !!b.series - !!a.series || b.editions - a.editions);
  if (same.length) return same[0];
  const t = titleKey(book.title);
  if (t.split(' ').length < 2 && t.length < 8) return null;
  const longer = wanted.filter((w) => w.editions >= 5 && titleKey(w.title).startsWith(`${t} `));
  return longer.length === 1 ? longer[0] : null;
}

// Every book of a series by this author, in order: [{title, seriesOrder}], or [] when Open Library doesn't know it.
async function seriesList(series, author) {
  const k = seriesKey(series);
  const mine = (await authorWorks(author)).filter((w) => w.order && seriesKey(w.series) === k).sort((a, b) => b.editions - a.editions);
  const by = new Map();
  mine.forEach((w) => { if (!by.has(w.order)) by.set(w.order, w); });
  return [...by.values()].sort((a, b) => a.order - b.order).map((w) => ({ title: w.title, seriesOrder: w.order }));
}

export { authorWorks, findWork, seriesList };
