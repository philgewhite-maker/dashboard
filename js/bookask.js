// What a family member's message says about books, by plain rules (no AI, nothing leaves the device).
//   "Can I have Skeleton Key on my Kindle please?"   -> {kind: 'request', title: 'Skeleton Key', author: ''}
//   "book: Holes by Louis Sachar"                    -> {kind: 'request', title: 'Holes', author: 'Louis Sachar'}
//   "can I get the next Alex Rider book"             -> {kind: 'request', next: 'Alex Rider', ...}
//   "Finished Stormbreaker, 5 stars"                 -> {kind: 'read', title: 'Stormbreaker', score: 5}
// Anything less plain is left as an ordinary message, which has its own one-press button. A 'read' is only a
// guess until the caller finds that very book on the shelf ("I read that the flight is late").

const POLITE = /^(?:(?:hi|hiya|hello|hey|please|pls|plz|dad|daddy|mum|mummy|um|so|and|also)\b[\s,!.]*)+/i;
const TAIL = /(?:[\s,.!?]|\b(?:please|pls|plz|thanks|thank you|thx|x+)\b|[\p{Extended_Pictographic}\uFE0F])+$/iu;
const ASK = /^(?:(?:can|could|may) (?:i|you|we) (?:please )?|(?:i(?:'d| would) (?:really )?(?:like|love)|i (?:really )?want|i wanna)(?: to)? |(?:get|send|put|buy|order)(?: me)? )/i;
const VERB = /^(?:(?:please|have|get|read|send|put|buy|order|download|try|me|us)\s+)+/i;
const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5 };

const trim = (s) => String(s || '').replace(TAIL, '').replace(/^["'\u2018\u2019\u201c\u201d\s]+|["'\u2018\u2019\u201c\u201d\s]+$/g, '').trim();

function titleAndAuthor(text) {
  const t = trim(text).replace(/^(?:the )?(?:book|novel)(?: called| named)? /i, '').replace(/\s+(?:the )?(?:e-?)?book$/i, '');
  const m = t.match(/^(.+?)\s+by\s+([\p{L}][\p{L}.'\u2019 -]+)$/iu);
  return m ? { title: trim(m[1]), author: trim(m[2]) } : { title: trim(t), author: '' };
}

function parseBookMessage(raw) {
  const text = String(raw || '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 200);
  const said = text.replace(POLITE, '');

  const read = said.match(/^(?:i(?:'ve| have)? )?(?:just )?(?:finished|read)(?: reading)? (.+)$/i);
  if (read) {
    let rest = trim(read[1].replace(/[\u2B50\u2605]\uFE0F?/gu, (m) => m)), score = null;
    const stars = (read[1].match(/[\u2B50\u2605]/g) || []).length;
    if (stars) score = Math.min(5, stars);
    rest = rest.replace(/[\u2B50\u2605\uFE0F]/g, '').trim();
    const m = rest.match(/^(.+?)[\s,.!-]+(?:(?:and )?(?:it was|it's|i give it|i'd give it|i gave it)(?: a)? )?([1-5]|one|two|three|four|five)\s*(?:stars?|\/\s*5|out of (?:5|five))$/i);
    if (m) { rest = m[1]; score = Number(m[2]) || NUMBERS[m[2].toLowerCase()]; }
    return { kind: 'read', ...titleAndAuthor(rest.replace(/[\s,.!]+$/, '')), score };
  }

  const label = said.match(/^(?:book|kindle)(?: request)?\s*[:-]\s*(.+)$/i);
  let wanted = label ? label[1] : '';
  if (!wanted && ASK.test(said)) {
    // Only wordings that can't mean anything else: "... on my kindle", "the book ...", "the next ... book", "I want to read ...".
    const rest = said.replace(ASK, '');
    const core = rest.replace(VERB, '');
    const onKindle = core.match(/^(.+?)\s+(?:sent |put |added )?(?:on|onto|to|for) (?:my|the|our) kindle\b/i);
    if (onKindle) wanted = onKindle[1];
    else if (/^(?:the book|a book called|book called) \S/i.test(core)) wanted = core.replace(/^a book called/i, 'the book');
    else if (/^(?:the )?next .+ book\b/i.test(core)) wanted = core;
    // "the Organic Chemistry textbook", "a textbook called X". "The PDF of ..." could be anything, so that isn't enough.
    else if (/\btextbook\b/i.test(core)) wanted = core.replace(/^(?:the|a|my) /i, '').replace(/^textbook(?: called| named| for)? /i, '').replace(/(?: textbook)(?= by |[\s,.!?]|$).*?(?= by |$)/i, '');
    else if (/^i\b.*\bto read\b/i.test(said) || /^i\b/i.test(said) && /^read /i.test(rest)) wanted = core;
  }
  const got = titleAndAuthor(wanted);
  if (!got.title || /^(?:a|an|any|some|another|new|it|this|that|one|my|the|more)?\s*(?:(?:new|good|more)\b\s*)?(?:(?:text)?books?|kindle|it|one)?$/i.test(got.title)) return null;
  const next = got.title.match(/^(?:the )?next (.+?)(?: one| book)?$/i);
  return { kind: 'request', ...got, ...(next ? { next: next[1] } : {}) };
}

// A title typed into the Log box: kept as typed, only "by Someone" is split off. ("The Book Thief" and "Stand by Me" are titles.)
function typedBook(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  const m = t.match(/^(.+) by ([\p{L}][\p{L}.'\u2019 -]+)$/iu);
  if (!m || /^(?:me|you|night|day|numbers|one|side|sea|design|heart)$/i.test(m[2]) || m[1].toLowerCase().endsWith(m[2].toLowerCase())) return { title: t, author: '' };
  return { title: m[1].trim(), author: m[2].trim() };
}

export { parseBookMessage, typedBook };
