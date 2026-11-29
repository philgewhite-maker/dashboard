// Monthly "what's worth watching" discovery: fetches the source pages
// you've configured (data.mediaRecSources, managed in Settings), asks
// Claude to pull real titles out of each, resolves each one against
// TMDb for a genre/rating it can actually be ranked on, and scores them
// deterministically against your own taste (data.prefs.mediaPreferences
// -- see state.js's blankMediaRecCandidate for the stored shape). An
// optional AI pass (mediaPreferences.aiTopUp) can flag a few candidates
// worth a second look for reasons the formula can't see; it never adds a
// title outside what the deterministic pass already found -- js/ai.js's
// rankMediaCandidates works by INDEX into that list, so a flaky or empty
// reply just means no AI picks this run, never a hallucinated title.
//
// Reuses machinery that already exists end to end rather than building a
// parallel path (dashboard/CLAUDE.md): js/files.js's fetchPageHtml (the
// same SSRF-guarded proxy the TVDB scraping and recipe import already go
// through), catalogue.js's searchTitle/watchProviders/subscriptionFor,
// and media.js's addMediaItem -- "+ Add as want" on a candidate is a
// completely ordinary add, so Plex-check/whereToWatch pick it up exactly
// as they do for anything else added any other way.
import { safeHref, todayStr } from '../utils.js';
import { data, queueSave, blankMediaRecCandidate, MEDIA_KINDS, setLocalSettingHandler } from '../state.js';
import { escapeHtml, stripHtmlForExtraction } from '../utils.js';
import { splitSeason, titleKey, searchTitle, watchProviders, subscriptionFor, collapseProviders, shortProviderName } from '../catalogue.js';

const KIND_LABEL = Object.fromEntries(MEDIA_KINDS.map((k) => [k.kind, k.label]));

// Per-SOURCE now, not one global gate -- a weekly "best new this week"
// page and a monthly "best of the year" page on the same list can't share
// one recheck interval without either nagging the monthly one or starving
// the weekly one. See state.js's blankMediaRecSource for where each
// source's own cadence/lastCheckedAt live.
const CADENCE_DAYS = { weekly: 7, monthly: 28 };
const MAX_PER_SOURCE = 40; // generous cap on one page's own extraction, not a UI limit

function daysSince(iso) {
if (!iso) return Infinity;
return (Date.now() - new Date(iso).getTime()) / 86400000;
}

function isSourceDue(source, force) {
return force || daysSince(source.lastCheckedAt) >= (CADENCE_DAYS[source.cadence] || CADENCE_DAYS.monthly);
}

// Title only, NOT title+kind -- confirmed live as the real cause of a
// growing pile of duplicates: the same real title ("Cold Storage") got
// extracted once as kind 'other' (a vague mention, before extraction
// quality improved) and once as kind 'film' (the real thing, full
// details) from two different source reads, and since the two kinds
// differed the kind+title key never considered them the same candidate.
// A title collision across genuinely different works of different kinds
// is rare enough in practice that this is the right tradeoff for a
// personal recommendations queue.
// v969: compared with catalogue.js titleKey (case, punctuation, "&", a leading "The" ignored), so "Get Jiro!" and
// "Get Jiro" are the same title.
function isAlreadyKnown(title) {
const t = titleKey(title);
return data.mediaItems.some((m) => titleKey(m.title) === t)
|| data.mediaRecCandidates.some((c) => titleKey(c.title) === t);
}

// Updates every status element in the DOM, not just one -- the Settings
// panel and the Media tab's own "Check recommendations" button each have
// their own (Settings' is still open while a run started there finishes;
// the Media-tab one is what's actually visible if you started it from
// there instead), and whichever one you're looking at should show the
// same progress.
// `html` for a message carrying a link into Settings (the caller escapes
// anything dynamic in it).
function setStatus(text, html = false) {
document.querySelectorAll('[data-media-recs-status]').forEach((el) => { if (html) el.innerHTML = text || ''; else el.textContent = text || ''; });
}
const SOURCES_LINK = '<span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#media-rec-sources">Settings</span>';

// Feeds the user's own source-pages into Settings' existing Site health
// table (sitehealth.js) -- the same "does this fetch still work" canary
// mechanism every other scheduled scrape already reports into, since a
// source that's JS-rendered and genuinely never returns anything (found
// live: JustWatch, IMDb) is exactly the kind of persistent, silent
// breakage that table exists to surface. Dynamically imported since
// sitehealth.js has no reason to know about mediarecs.js otherwise, and
// failing to report is never worth breaking the actual check over.
async function reportSourceHealth(source, ok, detail) {
try {
const { reportCheck } = await import('./sitehealth.js');
reportCheck(`media-rec-source-${source.id}`, ok, detail);
} catch (err) {
console.error('Site health report failed (non-fatal):', err);
}
}

// Routes through the NAS agent's page.render (a real headless browser)
// when a source is marked as needing one, same pattern stockwatch.js's
// own wantsRender already uses for Agent Provocateur/cashback pages --
// tried first, since we already know what a plain fetch returns for a
// JS-rendered page. Falls straight through to the ordinary proxy on ANY
// failure (agent unreachable, browser container not running, the page
// timing out in it) -- but unlike a bare try/catch that swallows WHY,
// this returns a note the caller can surface. Confirmed live as a real
// diagnosis gap: a silent fallback here looked EXACTLY like needsBrowser
// doing nothing at all, when the actual cause (agent.py's own
// verb_page_render: "page.render needs the browser container: set
// BROWSER_URL... then docker compose up -d") was sitting in the
// console the whole time, never reaching the status line a real user
// actually reads.
async function fetchSourceHtml(url, source) {
if (source.needsBrowser) {
try {
const { run } = await import('../homeagent.js');
const res = await run('page.render', { urls: [url] }, { timeoutMs: 75000 });
const page = (res && res.pages || []).find((p) => p.url === url);
if (page && page.html) return { html: page.html, note: '' };
const reason = (page && page.error) || 'page.render returned no content for this page';
const { fetchPageHtml } = await import('../files.js');
return { html: await fetchPageHtml(url), note: `needs-a-real-browser fetch failed (${reason}) -- used a plain fetch instead` };
} catch (err) {
console.error(`page.render failed for "${url}", falling back to a plain fetch:`, err);
const { fetchPageHtml } = await import('../files.js');
return { html: await fetchPageHtml(url), note: `needs-a-real-browser fetch failed (${err.message || err}) -- used a plain fetch instead` };
}
}
const { fetchPageHtml } = await import('../files.js');
return { html: await fetchPageHtml(url), note: '' };
}

// A "jump-off" source's own URL is an evergreen index page (this.guardian.
// com/.../the-seven-best-shows-to-stream-this-week), not the actual dated
// article -- so the real page has to be found first. Falls back to
// reading the landing page itself if that fails (better than nothing, and
// it's what used to happen before this existed), with the failure visible
// in the status line rather than silently swallowed.
async function resolveSourceUrl(source) {
if (!source.jumpOff) return { url: source.url, note: '' };
const { findLatestArticleUrl } = await import('../ai.js');
const { html: landingHtml, note: fetchNote } = await fetchSourceHtml(source.url, source);
const notes = [fetchNote].filter(Boolean);
// stripHtmlForExtraction keeps every <a href> intact -- the one thing
// this particular lookup actually needs from markup -- while dropping
// everything else that doesn't help it find the link.
const href = await findLatestArticleUrl(stripHtmlForExtraction(landingHtml), `Landing page for "${source.label || source.url}".`);
if (!href) {
notes.push(`couldn't find this ${source.cadence === 'weekly' ? "week's" : "month's"} article link, read the landing page itself instead`);
return { url: source.url, note: notes.join('; ') };
}
try {
return { url: new URL(href, source.url).href, note: notes.join('; ') };
} catch (err) {
notes.push(`found a link but couldn't resolve it (${href}), read the landing page itself instead`);
return { url: source.url, note: notes.join('; ') };
}
}

// Which MEDIA_KINDS value an IMDb titleType maps to -- the Apify Actor's
// searchTitles mode returns "Movie"/"TV Series"/"TV Mini Series"/etc,
// not this app's own film/tv vocabulary.
function imdbKindFor(titleType) {
const t = String(titleType || '').toLowerCase();
if (t.includes('movie')) return 'film';
if (t.includes('tv') || t.includes('series') || t.includes('mini')) return 'tv';
return 'other';
}

// IMDb's own data via a third-party Apify Actor (logiover/imdb-scraper,
// IMDb's web GraphQL, no browser) instead of page.render -- confirmed
// live that page.render against imdb.com returns AWS WAF's CAPTCHA-grade
// "Human Verification" challenge every time, byte-for-byte identical
// (same 9516 bytes, same gokuProps blob) across different IMDb URLs and
// minutes apart, which rules out a wait-time or stealth-setting fix: no
// amount of patience gets past a real CAPTCHA challenge. Talking to
// IMDb's data API directly sidesteps the WAF guarding the HTML frontend
// entirely, rather than trying to get past it.
//
// Not an equivalent to a specific editorial page -- IMDb's own "staff
// picks"/"most anticipated" curation has no API behind it -- this is a
// popularity-sorted search instead, the closest available
// approximation, which is why this skips resolveSourceUrl/
// fetchSourceHtml/extractMediaRecommendations entirely: there's no URL
// to resolve and no raw text to extract from.
//
// The rating floor is applied HERE, in the search filter itself, not
// just left to resolveCandidate's own floor-drop later -- no point
// paying Apify for results that would only get discarded afterward.
async function fetchImdbApiSource(source, prefs) {
const { run } = await import('../homeagent.js');
const args = { titleTypes: ['movie', 'tvSeries'], sortBy: 'POPULARITY', maxResults: MAX_PER_SOURCE };
if (prefs.minRating) args.minRating = prefs.minRating;
const res = await run('imdb.search', args, { timeoutMs: 60000 });
const items = ((res && res.items) || []).filter((it) => it && it.title).map((it) => ({
title: String(it.title),
kind: imdbKindFor(it.titleType),
year: it.year ? String(it.year) : '',
creator: '',
reason: it.aggregateRating ? `${Number(it.aggregateRating).toFixed(1)}/10 on IMDb, popular right now` : 'Popular on IMDb right now',
}));
const note = items.length ? '' : `IMDb search API returned nothing${prefs.minRating ? ` above your ${prefs.minRating}/10 floor` : ''}`;
return { items, note };
}

async function fetchOneSource(source, prefs) {
if (source.fetchMode === 'imdbApi') {
const { items, note } = await fetchImdbApiSource(source, prefs);
return { items: items.slice(0, MAX_PER_SOURCE).map((it) => ({ ...it, sourceLabel: source.label || source.url, sourceUrl: source.url })), note, htmlLength: 0 };
}
const { extractMediaRecommendations } = await import('../ai.js');
const { url: targetUrl, note: resolveNote } = await resolveSourceUrl(source);
const { html, note: fetchNote } = await fetchSourceHtml(targetUrl, source);
const items = await extractMediaRecommendations(stripHtmlForExtraction(html), `From "${source.label || source.url}", a ${source.kind} source.`);
// Attribution points at the real dated article once resolved, not the
// evergreen landing page -- "via" should take you to the actual piece
// these titles came from.
// When a page renders fine (no fetchNote) but extraction still finds
// nothing, the raw byte count is the only way to tell "the browser got
// a bot-block/consent page" (a few KB) apart from "it got real content
// but the extraction prompt missed it" (normal page size) -- confirmed
// live need: IMDb's needsBrowser sources returned 0 items with no note
// at all, which looked identical to a genuinely clean "nothing new".
const note = [resolveNote, fetchNote].filter(Boolean).join('; ');
return { items: items.slice(0, MAX_PER_SOURCE).map((it) => ({ ...it, sourceLabel: source.label || source.url, sourceUrl: targetUrl })), note, htmlLength: (html || '').length };
}

// Can-watch-tonight beats genre match beats rating beats "it's new" -- in
// that order, because "can I watch this tonight on something I already
// pay for" is worth more than taste-matching on something you'd have to
// go find first.
function scoreCandidate(cand, prefs) {
let score = 0;
if (cand.onSubscription.length) score += 4;
const prefGenres = (prefs.genres || []).map((g) => g.toLowerCase());
const matchedGenres = (cand.genres || []).filter((g) => prefGenres.includes(g.toLowerCase()));
score += Math.min(matchedGenres.length * 1.5, 3);
if (cand.rating) score += (cand.rating / 10) * 2;
const yr = parseInt(cand.year, 10);
if (yr && yr >= new Date().getFullYear() - 1) score += 0.5;
return Math.round(score * 10) / 10;
}

// What the raw extracted title said beyond TMDb's own canonical name,
// when it looks like a season/series qualifier ("Season 2", "Series 6",
// a bare trailing "13") -- the part resolveCandidate's own title
// canonicalisation below would otherwise silently drop. Deliberately
// narrow: only fires on a pattern that actually looks like a season
// reference, not on "(South Asian adaptation)" or "(prison drama)"
// -- those are the separate invented-pseudo-title problem, not a real
// difference worth calling out.
function seasonNote(rawTitle, canonicalTitle) {
const prefix = canonicalTitle.trim();
if (!rawTitle.toLowerCase().startsWith(prefix.toLowerCase())) return '';
const suffix = rawTitle.slice(prefix.length).trim().replace(/^[:\-–]\s*/, '');
if (/^(season|series)\s+\w+$/i.test(suffix)) return suffix;
if (/^\d+$/.test(suffix)) return `Season ${suffix}`;
return '';
}

// v965: why a lookup found nothing, in words, for the row and the run summary.
async function lookupDeviceLabel() {
const { getLocalSettings } = await import('../state.js');
const s = await getLocalSettings();
return s.deviceLabel || (/Android|iPhone|iPad/i.test(navigator.userAgent) ? 'a phone' : 'a computer');
}
async function hasTmdbKey() {
const { getLocalSettings } = await import('../state.js');
return !!(await getLocalSettings()).tmdbApiKey;
}

async function resolveCandidate(raw, prefs) {
const kind = raw.kind;
let matched = null;
let lookupNote = '';
let searched = [];
try {
if (!['film', 'tv', 'other', 'book', 'album', 'track', 'artist'].includes(kind)) lookupNote = `no catalogue for kind "${kind}"`;
else if ((kind === 'film' || kind === 'tv' || kind === 'other') && !(await hasTmdbKey())) lookupNote = 'no TMDb key on this device';
let candidates = await searchTitle(kind, raw.title);
// v964: "Percy Jackson and the Olympians Season 3" finds nothing on TMDb as typed; the series does.
const bare = splitSeason(raw.title).title;
if (!candidates.length && bare !== raw.title) candidates = await searchTitle(kind, bare);
searched = candidates;
matched = candidates.find((c) => titleKey(c.title) === titleKey(bare)) || candidates[0] || null;
if (!matched && !lookupNote) lookupNote = `TMDb found nothing for "${bare}" as ${kind}`;
} catch (err) {
console.error(`Catalogue lookup failed for "${raw.title}":`, err);
lookupNote = `lookup failed: ${err.message || err}`;
}
void searched;
const genres = (matched && matched.genres) || [];
const rating = (matched && matched.rating) || 0;
// A floor meant for film/TV ratings must never silently exclude a book
// or album TMDb has no opinion on -- only enforced when a rating is
// actually known.
if (prefs.minRating && rating && rating < prefs.minRating) return { cand: null, reason: 'rating' };

let providers = [];
let onSubscription = [];
if (matched && matched.externalIds && matched.externalIds.tmdb) {
try {
const where = await watchProviders(matched.externalIds);
if (where) {
providers = collapseProviders(where.flatrate);
onSubscription = providers.filter((name) => subscriptionFor(name, data.subscriptions || []));
}
} catch (err) {
console.error(`Streaming availability lookup failed for "${raw.title}":`, err);
}
}

// Once TMDb has genuinely matched it, use ITS title -- not the raw
// extracted one -- as the stored candidate's title. Confirmed live as
// the actual cause of "MobLand" and "MobLand Season 2" (or "American
// Horror Story" and "American Horror Story: 13") sitting side by side
// as if they were different shows: the same show, extracted slightly
// differently across two source passes, with no season-suffix pattern
// general enough to safely strip (a show can genuinely be titled with a
// trailing number, e.g. "Stranger Things 4", so regex-stripping "Season
// N" fixes some real cases and risks mangling others). TMDb's own title
// is the one canonical name for the SERIES regardless of which season
// prompted the mention -- which is also the right level for Plex/Sonarr
// to operate at, a want for a season rather than the show being exactly
// the confusion this avoids -- so once both extractions resolve to the
// same TMDb entry, they already share one title and the existing
// dedupeCandidates() cleanup (runs on every render) collapses them on
// its own, nothing further to add there.
const canonicalTitle = (matched && matched.title) || raw.title;
const cand = blankMediaRecCandidate({
title: canonicalTitle,
kind,
year: raw.year || (matched && matched.year) || '',
creator: raw.creator || (matched && matched.creator) || '',
reason: raw.reason,
seasonNote: matched ? seasonNote(raw.title, canonicalTitle) : '',
genres,
rating,
providers,
onSubscription,
externalIds: (matched && matched.externalIds) || {},
imageUrl: (matched && matched.imageUrl) || '',
link: (matched && matched.link) || '',
sourceLabel: raw.sourceLabel,
sourceUrl: raw.sourceUrl,
});
if (!matched) { cand.lookupNote = lookupNote || 'no match'; cand.lookupDevice = await lookupDeviceLabel(); }
cand.score = scoreCandidate(cand, prefs);
return { cand, reason: '' };
}

async function runMediaRecsCheck({ force = false } = {}) {
const all = data.mediaRecSources || [];
if (!all.length) { setStatus(`Add a source page in ${SOURCES_LINK} first.`, true); return; }
const sources = all.filter((s) => isSourceDue(s, force));
if (!sources.length) { setStatus(`Nothing due yet -- each source is checked on its own weekly/monthly schedule (${SOURCES_LINK}).`, true); return; }
const prefs = data.prefs.mediaPreferences || {};
// Tracked so the final status line can actually answer "is there a cap,
// or is this genuinely all that qualified" instead of leaving a small
// result count unexplained -- confirmed live need: a JS-rendered page
// (JustWatch, IMDb) returns little or nothing to a plain HTML fetch, and
// without this that looked identical to "nothing met your filters".
// All of it (notes, failures) is collected and only ever shown in the
// FINAL status line, never as an intermediate setStatus() call mid-loop
// -- confirmed live as a real problem: a per-source note or failure
// shown while the loop was still running got overwritten by the very
// next source's own status line a moment later, so a genuinely useful
// warning ("couldn't find this week's article", "cut off at the token
// limit") was gone before it could be read, noticed only by chance.
const rawBatches = [];
const emptySources = [];
const sourceNotes = [];
const sourceFailures = [];
for (let i = 0; i < sources.length; i++) {
const source = sources[i];
setStatus(`Reading source ${i + 1} of ${sources.length} (${source.label || source.url})…`);
try {
const { items, note, htmlLength } = await fetchOneSource(source, prefs);
rawBatches.push(items);
const sizeHint = htmlLength < 10000
? `only got ${htmlLength} bytes back -- likely a bot-block or consent page even through the real browser`
: `got ${htmlLength} bytes back but found nothing to extract from them`;
if (!items.length) {
emptySources.push(source.label || source.url);
reportSourceHealth(source, false, note || sizeHint);
} else {
reportSourceHealth(source, true, `${items.length} title${items.length === 1 ? '' : 's'} found.`);
}
source.lastCheckedAt = new Date().toISOString();
if (note) sourceNotes.push(`"${source.label || source.url}" — ${note}`);
else if (!items.length) sourceNotes.push(`"${source.label || source.url}" — ${sizeHint}`);
} catch (err) {
console.error(`Recommendations source failed (${source.label || source.url}):`, err);
reportSourceHealth(source, false, err.message || String(err));
sourceFailures.push(`"${source.label || source.url}" — ${err.message || err}`);
// Not marked checked -- a transient failure (site hiccup, proxy
// timeout) should retry next time the scheduled task fires rather
// than waiting out a full week/month.
}
}
const raw = rawBatches.flat();
// Dedupe across sources (the same film mentioned on two pages) before
// spending a TMDb lookup on each copy.
const seen = new Set();
const deduped = raw.filter((it) => {
const key = titleKey(it.title);
if (seen.has(key)) return false;
seen.add(key);
return !isAlreadyKnown(it.title);
});

setStatus(`Checking ${deduped.length} candidate${deduped.length === 1 ? '' : 's'} against your catalogue…`);
const resolved = [];
let droppedByRating = 0;
for (const it of deduped) {
const { cand } = await resolveCandidate(it, prefs);
if (cand) resolved.push(cand); else droppedByRating++;
}
// v965: how many found no catalogue match, and why, so a run that matched nothing says so.
const unmatched = resolved.filter((c) => c.lookupNote);
const whyCounts = {};
unmatched.forEach((c) => { const k = c.lookupNote.replace(/ for ".*"/, '').replace(/^TMDb found nothing as /, 'TMDb found nothing'); whyCounts[k] = (whyCounts[k] || 0) + 1; });
resolved.sort((a, b) => b.score - a.score);

if (prefs.aiTopUp && resolved.length) {
try {
const { rankMediaCandidates } = await import('../ai.js');
const picks = await rankMediaCandidates(resolved, prefs);
picks.forEach((p) => {
const c = resolved[p.index];
c.aiPick = true;
c.reason = p.note ? `${c.reason ? `${c.reason} — ` : ''}${p.note}` : c.reason;
});
} catch (err) {
console.error('AI top-up pass failed (deterministic ranking stands):', err);
}
}

data.mediaRecCandidates.push(...resolved);
data.prefs.mediaRecsLastRun = new Date().toISOString();
queueSave();
// Spelled out end to end -- raw found, where nothing came back, how many
// were already known, how many the rating floor dropped -- rather than a
// single number that reads the same whether nothing qualified or every
// source quietly failed.
const parts = [`Found ${raw.length} title${raw.length === 1 ? '' : 's'} across ${sources.length} source${sources.length === 1 ? '' : 's'}`];
if (emptySources.length) parts.push(`${emptySources.length} returned nothing readable (${emptySources.slice(0, 3).join(', ')}${emptySources.length > 3 ? ', …' : ''}) -- likely a page that needs JavaScript to show its content, which this fetcher can't run`);
parts.push(`${deduped.length} new after removing duplicates/already-known`);
if (droppedByRating) parts.push(`${droppedByRating} below your ${prefs.minRating}/10 floor`);
parts.push(`${resolved.length} ready to review`);
if (unmatched.length) parts.push(`${unmatched.length} with no catalogue match (${Object.entries(whyCounts).map(([k, n]) => `${n}: ${k}`).join('; ')})`);
if (sourceFailures.length) parts.push(`FAILED: ${sourceFailures.join('; ')}`);
if (sourceNotes.length) parts.push(sourceNotes.join('; '));
setStatus(`${parts.join(' — ')}.`);
renderMediaRecs();
}

// Cleans up duplicates already sitting in data.mediaRecCandidates from
// before isAlreadyKnown stopped comparing by kind+title -- confirmed
// live, 97 pending candidates included the same real title more than
// once (one extraction guessed kind 'other' off a vague mention, a
// later one correctly found it as 'film' with full details). Keeps the
// one with a resolved catalogue id, or failing that the higher score,
// and dismisses the rest -- not deleted, so isAlreadyKnown still blocks
// them from reappearing. Idempotent and cheap, so it runs on every
// render rather than needing a one-off "clean up now" button: once a
// title has no duplicates left, it finds nothing to do.
function dedupeCandidates() {
const keepers = new Map(); // normalised title -> the candidate currently kept
let changed = false;
// seasonNote weighted above the raw score (but below having a
// catalogue id at all) -- two duplicates of the same now-canonically-
// titled show can otherwise tie on everything else, and which one
// survives decides whether "why is this being recommended again" (a
// new season) stays visible or quietly vanishes with the dismissed copy.
const weight = (c) => (c.externalIds && c.externalIds.tmdb ? 100 : 0) + (c.seasonNote ? 10 : 0) + (c.score || 0);
// v969: the same work is found by its TMDb id as well as its normalised title, so "Get Jiro!" and "Get Jiro"
// (both tv/231801) are one. Duplicates dismissed here get no dismissedAt, so they don't fill "Show dismissed".
const keysOf = (c) => [`t:${titleKey(c.title)}`, ...((c.externalIds || {}).tmdb ? [`id:${c.externalIds.tmdb}`] : [])];
for (const c of data.mediaRecCandidates) {
if (c.status !== 'pending') continue;
const keys = keysOf(c);
const existing = keys.map((k) => keepers.get(k)).find((k) => k && k.status === 'pending');
if (!existing) { keys.forEach((k) => keepers.set(k, c)); continue; }
changed = true;
const [win, lose] = weight(c) > weight(existing) ? [c, existing] : [existing, c];
lose.status = 'dismissed';
[...keysOf(win), ...keysOf(lose)].forEach((k) => keepers.set(k, win));
}
if (changed) queueSave();
return changed;
}

// How many pending items outside your preferred genres are allowed to
// show at once -- a cap, not an exclusion. Confirmed live complaint:
// genre was only ever a scoring nudge (+1.5/match, capped at +3), so a
// high-rated documentary on a subscribed service easily outscored a
// lower-rated genre match and the queue read as "flooded" with
// documentaries/drama despite neither being ticked. The fix drops
// nothing -- a capped-out item just stays pending and resurfaces on a
// later render once something ahead of it gets actioned, same
// self-healing shape as dedupeCandidates() below.
const NON_PREFERRED_GENRE_CAP = 3;

// v964: a candidate saved without a TMDb match (the check ran on a device without the TMDb key, TMDb was down,
// or the title carried a season qualifier) is looked up again in the background, a few per render, and again a
// week after a miss. Only a confident match is applied (catalogue.js confidentMatch).
const candidateAttempted = new Set();
const CANDIDATE_RETRY_DAYS = 7;
async function fillCandidate(c) {
const { confidentMatch } = await import('../catalogue.js');
let match;
const out = {};
try { match = await confidentMatch(c.kind, c.title, c.year, out); } catch (err) {
if (err && err.name === 'MissingTmdbKeyError') {
// Left for a device that has the key (not marked tried), but said on the row.
const dev = await lookupDeviceLabel();
if (c.lookupNote !== 'no TMDb key on this device' || c.lookupDevice !== dev) { c.lookupNote = 'no TMDb key on this device'; c.lookupDevice = dev; queueSave(); renderMediaRecs(); }
return;
}
console.warn(`Catalogue lookup failed for "${c.title}":`, err);
c.lookupNote = `lookup failed: ${err.message || err}`;
c.lookupDevice = await lookupDeviceLabel();
queueSave();
renderMediaRecs();
return;
}
c.catalogueTriedAt = new Date().toISOString();
if (!match) {
// v968: the page may have the kind wrong ("The Lord of the Rings" read as TV), so the other kind is searched too,
// and the closest few of both are kept on the row to pick from.
const { searchTitle, splitSeason } = await import('../catalogue.js');
const other = c.kind === 'tv' ? 'film' : c.kind === 'film' ? 'tv' : '';
let otherResults = [];
if (other) { try { otherResults = await searchTitle(other, splitSeason(c.title).title); } catch (err) { /* the first kind's results still stand */ } }
const want = titleKey(splitSeason(c.title).title);
const pool = [...(out.results || []), ...otherResults];
// Exact titles first (either kind), then TMDb's own order, five at most.
const ranked = [...pool.filter((r) => titleKey(r.title) === want), ...pool.filter((r) => titleKey(r.title) !== want)];
c.lookupOptions = ranked.slice(0, 5).map((r) => ({ title: r.title, year: r.year, kind: r.kind, externalIds: r.externalIds, imageUrl: r.imageUrl, link: r.link, genres: r.genres || [], rating: r.rating || 0 }));
c.lookupNote = c.lookupOptions.length ? 'no exact match on TMDb' : `TMDb found nothing for "${c.title}" as film or TV`;
c.lookupDevice = await lookupDeviceLabel();
}
if (match) await applyCandidateMatch(c, match);
queueSave();
renderMediaRecs();
}

// Fills a candidate from one TMDb entry (a confident match, or the option picked on the row).
async function applyCandidateMatch(c, match, { picked = false } = {}) {
c.lookupNote = '';
c.lookupDevice = '';
c.lookupOptions = null;
const season = seasonNote(c.title, match.title);
c.title = match.title;
if (season && !c.seasonNote) c.seasonNote = season;
if (match.kind) c.kind = match.kind;
// A pick replaces the catalogue fields outright; a background match only fills gaps.
c.externalIds = picked ? { ...match.externalIds } : { ...(c.externalIds || {}), ...match.externalIds };
if (picked || !c.imageUrl) c.imageUrl = match.imageUrl || '';
if (picked || !c.link) c.link = match.link || '';
if (picked || !c.year) c.year = match.year || '';
if (picked || !(c.genres || []).length) c.genres = match.genres || [];
if (picked || !c.rating) c.rating = match.rating || 0;
try {
const where = await watchProviders(c.externalIds);
if (where) { c.providers = collapseProviders(where.flatrate); c.onSubscription = c.providers.filter((name) => subscriptionFor(name, data.subscriptions || [])); }
} catch (err) { console.warn(`Streaming availability lookup failed for "${c.title}":`, err); }
c.score = scoreCandidate(c, data.prefs.mediaPreferences || {});
}
// v967: a TMDb key arriving on this device (typed, or from synced settings) looks the unmatched ones up at once.
setLocalSettingHandler((key) => {
if (key !== 'tmdbApiKey') return;
candidateAttempted.clear();
(data.mediaRecCandidates || []).forEach((c) => { if (c.lookupNote === 'no TMDb key on this device') c.catalogueTriedAt = ''; });
renderMediaRecs();
});
function fillPendingCandidates() {
const due = (c) => !c.catalogueTriedAt || (Date.now() - Date.parse(c.catalogueTriedAt)) / 86400000 >= CANDIDATE_RETRY_DAYS;
// v968: rows unmatched before options were kept are searched again once, to offer them.
const needsOptions = (c) => c.lookupNote && c.lookupNote !== 'no TMDb key on this device' && c.lookupOptions == null;
(data.mediaRecCandidates || [])
.filter((c) => c.status === 'pending' && (c.kind === 'film' || c.kind === 'tv') && !(c.externalIds || {}).tmdb && (due(c) || needsOptions(c)) && !candidateAttempted.has(c.id))
.slice(0, 4)
.forEach((c) => { candidateAttempted.add(c.id); fillCandidate(c); });
}

function pendingSorted() {
dedupeCandidates();
fillPendingCandidates();
const pending = (data.mediaRecCandidates || []).filter((c) => c.status === 'pending').sort((a, b) => b.score - a.score);
const prefGenres = ((data.prefs.mediaPreferences || {}).genres || []).map((g) => g.toLowerCase());
if (!prefGenres.length) return pending;
let nonPreferredShown = 0;
return pending.filter((c) => {
// No genre data at all (unmatched title, or a kind TMDb has no
// opinion on) -- nothing to judge it against, so it always counts
// as a match, same caution the rating floor already takes.
const matches = !c.genres.length || c.genres.some((g) => prefGenres.includes(g.toLowerCase()));
if (matches) return true;
if (nonPreferredShown < NON_PREFERRED_GENRE_CAP) { nonPreferredShown++; return true; }
return false;
});
}

// Every provider TMDb lists, not just the one(s) you pay for -- "on
// Netflix" is still useful to know even when it isn't a subscription you
// have, same reasoning media.js's own whereToWatchHtml already follows
// for the main Watch & listen list. Capped the same way that one is
// (two unpaid providers shown, the rest folded into a "+N"), since a
// title streaming on eight services would otherwise push everything
// else on the row out of view.
//
// Both which-provider-is-"yours" AND the provider list itself are
// recomputed HERE, live, every render -- not read from c.onSubscription/
// c.providers as stored. Confirmed live as a real gap, the same one
// whereToWatchHtml never has (it already computes this fresh from
// data.subscriptions on every render): a candidate's subscription match
// was baked in once at the moment it was found, so renaming a
// subscription afterward (or TMDb returning "Netflix" and "Netflix
// Standard" as if they were two different services, before
// canonicalProvider's own fix) stayed wrong on an already-stored
// candidate until it was found again from scratch. Re-collapsing
// providers here as well as matching subscriptions live means both
// problems correct themselves on the very next render, no re-run needed.
function providerChipsHtml(c) {
const providers = collapseProviders(c.providers || []);
if (!providers.length) return '';
const yours = providers.filter((name) => subscriptionFor(name, data.subscriptions || []));
const others = providers.filter((name) => !subscriptionFor(name, data.subscriptions || []));
const MAX_OTHERS = 2;
const extra = others.slice(MAX_OTHERS);
const chips = [
...yours.map((name) => `<span class="task-context" style="background:var(--sage-bg);color:var(--sage);font-weight:600;" title="You already pay for ${escapeHtml(name)}">&#10003; ${escapeHtml(shortProviderName(name))}</span>`),
...others.slice(0, MAX_OTHERS).map((name) => `<span class="task-context" title="Streaming here, not one of your subscriptions">${escapeHtml(shortProviderName(name))}</span>`),
];
if (extra.length) chips.push(`<span class="task-context" title="Also on ${escapeHtml(extra.join(', '))}">+${extra.length}</span>`);
return chips.join('');
}

// Grouped into its own flex column rather than one flat row of siblings
// -- confirmed live as a real readability problem: with everything
// (thumb, title, rating, genres, providers, reason, source, buttons) in
// one flex-wrap pool, which line each piece landed on shifted row to
// row depending on exactly how long the title/reason/genre list for
// THAT candidate happened to be, so the same kind of information sat in
// a different place on every card. Each inner div is its own wrap
// group now, so the header/stats/reason/actions lines are always in
// the same relative position regardless of content length.
function candRowHtml(c) {
const art = c.imageUrl ? `<img class="media-art" src="${escapeHtml(c.imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '';
const titleHtml = c.link ? `<a href="${escapeHtml(safeHref(c.link))}" target="_blank" rel="noopener">${escapeHtml(c.title)}</a>` : escapeHtml(c.title);
// v967: the no-key case says what fixes it and links to the field, rather than promising a retry that can't happen here.
const noKey = c.lookupNote === 'no TMDb key on this device';
const lookupFix = noKey
? ` <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#tmdb-key-input">Add the TMDb key on this device</span>, or turn on <span class="inline-goto-link" data-goto-tab="settings" data-goto-target="#synced-settings-details">synced settings</span> so it arrives from the device that has it; it is then looked up straight away.`
: ' Tried again in the background.';
const opts = Array.isArray(c.lookupOptions) ? c.lookupOptions : [];
const optsHtml = opts.length ? `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span class="settings-note" style="margin:0;">Which is it?</span>${opts.map((o, i) => `<button class="mini-task-btn" type="button" data-rec-pick="${c.id}" data-rec-pick-i="${i}" title="Use this TMDb entry for the recommendation">${escapeHtml(KIND_LABEL[o.kind] || o.kind)}: ${escapeHtml(o.title)}${o.year ? ` (${escapeHtml(o.year)})` : ''}</button>`).join('')}</div>` : '';
const lookupHtml = c.lookupNote && !(c.externalIds || {}).tmdb ? `<div class="settings-note" style="margin:0;color:var(--amber,#b45309);">Not matched to TMDb: ${escapeHtml(noKey ? 'no TMDb key' : c.lookupNote)}${c.lookupDevice ? ` on ${escapeHtml(c.lookupDevice)}` : ''}.${opts.length ? ' Pick the right one below, or &times; if none.' : lookupFix}</div>${optsHtml}` : '';
const ratingBadge = c.rating ? `<span class="settings-note" style="margin:0;">&#9733; ${c.rating.toFixed(1)}</span>` : '';
const genreChips = (c.genres || []).map((g) => `<span class="task-context">${escapeHtml(g)}</span>`).join('');
const aiBadge = c.aiPick ? `<span class="task-context" style="background:var(--lilac-bg,#efe7ff);color:var(--lilac,#7c4dff);font-weight:600;" title="Flagged by the optional AI top-up pass">&#10024; AI pick</span>` : '';
// A proper chip, not just text folded into the reason -- confirmed live
// that mattered: once the title canonicalises to TMDb's own name (so
// "MobLand" and "MobLand Season 2" collapse into one candidate instead
// of two), the "why is an existing show being recommended again" signal
// needs to stay visible at a glance, not buried at the start of a
// sentence you have to read to notice.
const seasonBadge = c.seasonNote ? `<span class="task-context" style="background:var(--amber-bg,#fef3c7);color:var(--amber,#b45309);font-weight:600;" title="The source mentioned this as a new season, not the show from scratch">&#127909; New: ${escapeHtml(c.seasonNote)}</span>` : '';
const canWatchlist = (c.kind === 'film' || c.kind === 'tv') && c.externalIds && c.externalIds.tmdb;
// v971: a row already on the Plex Watchlist is marked out: tinted row, a badge by the title, and no Watchlist button.
const onWl = !!c.onWatchlistAt;
const wlBadge = onWl ? `<span class="rec-wl-badge" title="Added to your Plex Watchlist ${escapeHtml(String(c.onWatchlistAt).slice(0, 10))}">&#10003; On Plex Watchlist</span>` : '';
// Title (Year) ★Rating together on the header line, same order the
// main Watch & listen list reads left to right, with actions pushed to
// the right of that SAME line (#media-recs-list now shares the main
// list's own margin-left:auto rule, style.css) -- confirmed live as a
// real inconsistency: year/rating used to sit far right of their own
// row while the main list keeps them right next to the title, and
// actions lived on the "via" line here instead of lining up with the
// main list's own right-aligned row of buttons.
return `<div class="mail-row${onWl ? ' rec-on-watchlist' : ''}" data-rec-row="${c.id}" style="align-items:flex-start;flex-wrap:wrap;">
${art}
<div style="display:flex;flex-direction:column;gap:5px;flex:1;min-width:220px;">
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
<span class="task-context">${escapeHtml(KIND_LABEL[c.kind] || c.kind)}</span>
<span class="mail-subject">${titleHtml}${c.year ? ` (${escapeHtml(c.year)})` : ''}</span>
${ratingBadge}
${wlBadge}
${seasonBadge}
${c.creator ? `<span class="settings-note" style="margin:0;">${escapeHtml(c.creator)}</span>` : ''}
<span class="media-row-actions">
<button class="mini-task-btn" type="button" data-rec-add="${c.id}">+ Add as want</button>
${canWatchlist && !onWl ? `<button class="mini-task-btn" type="button" data-rec-watchlist="${c.id}" title="Add straight to your Plex Watchlist">&#128065; Watchlist</button>` : ''}
<button class="mini-task-btn" type="button" data-rec-seen="${c.id}" title="Already ${c.kind === 'album' || c.kind === 'track' || c.kind === 'podcast' ? 'listened to' : 'watched'}: logged in Watch &amp; listen as done, so it isn't suggested again">&#10003; Seen it</button>
<span class="del-x" data-rec-dismiss="${c.id}" title="Not interested">&times;</span>
</span>
</div>
<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
${genreChips}${providerChipsHtml(c)}${aiBadge}
</div>
${c.reason ? `<div class="settings-note" style="margin:0;">${escapeHtml(c.reason)}</div>` : ''}
${lookupHtml}
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
<span class="settings-note" style="margin:0;">via ${c.sourceUrl ? `<a href="${escapeHtml(safeHref(c.sourceUrl))}" target="_blank" rel="noopener">${escapeHtml(c.sourceLabel || c.sourceUrl)}</a>` : escapeHtml(c.sourceLabel)}</span>
</div>
</div>
</div>`;
}

let showDismissed = false;

// v970: filters and sort above the list. Per device (localStorage), like a remembered tab.
const RF_KEY = 'media-recs-filter';
const RF_DEFAULT = { kind: 'all', platform: '', genre: '', minRating: 0, sort: 'fit' };
let recFilter = (() => { try { return { ...RF_DEFAULT, ...(JSON.parse(localStorage.getItem(RF_KEY) || '{}') || {}) }; } catch (e) { return { ...RF_DEFAULT }; } })();
function saveRecFilter() { try { localStorage.setItem(RF_KEY, JSON.stringify(recFilter)); } catch (e) { /* per-device nicety only */ } }
const filtersOn = () => recFilter.kind !== 'all' || recFilter.platform || recFilter.genre || recFilter.minRating > 0;
const SORTS = [['fit', 'Best fit'], ['rating', 'Rating'], ['newest', 'Newest']];
const RATING_STEPS = [0, 6, 7, 8];

function applyRecFilter(list) {
const out = list.filter((c) => {
if (recFilter.kind === 'tv' && c.kind !== 'tv') return false;
if (recFilter.kind === 'film' && c.kind !== 'film') return false;
if (recFilter.kind === 'other' && (c.kind === 'tv' || c.kind === 'film')) return false;
if (recFilter.platform === '@mine' && !(c.onSubscription || []).length) return false;
if (recFilter.platform && recFilter.platform !== '@mine' && !(c.providers || []).includes(recFilter.platform)) return false;
if (recFilter.genre && !(c.genres || []).includes(recFilter.genre)) return false;
if (recFilter.minRating && !(c.rating >= recFilter.minRating)) return false;
return true;
});
if (recFilter.sort === 'rating') out.sort((a, b) => (b.rating || 0) - (a.rating || 0) || b.score - a.score);
else if (recFilter.sort === 'newest') out.sort((a, b) => (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0) || b.score - a.score);
return out;
}

// Options come from what is pending, with counts, so an empty choice is never offered.
function recFilterHtml(all) {
const count = (pred) => all.filter(pred).length;
const chip = (attr, value, label, n, on) => `<button class="overview-chip${on ? ' active' : ''}" type="button" ${attr}="${escapeHtml(String(value))}">${escapeHtml(label)}${n === undefined ? '' : ` (${n})`}</button>`;
const tally = (pick) => { const m = new Map(); all.forEach((c) => (pick(c) || []).forEach((v) => m.set(v, (m.get(v) || 0) + 1))); return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])); };
const nOther = count((c) => c.kind !== 'tv' && c.kind !== 'film');
const kinds = chip('data-rf-kind', 'all', 'All', all.length, recFilter.kind === 'all')
+ chip('data-rf-kind', 'tv', 'TV', count((c) => c.kind === 'tv'), recFilter.kind === 'tv')
+ chip('data-rf-kind', 'film', 'Films', count((c) => c.kind === 'film'), recFilter.kind === 'film')
+ (nOther ? chip('data-rf-kind', 'other', 'Other', nOther, recFilter.kind === 'other') : '');
const platforms = tally((c) => c.providers);
const genres = tally((c) => c.genres);
const nMine = count((c) => (c.onSubscription || []).length);
const sel = (attr, label, opts, cur) => `<label class="settings-note" style="margin:0;display:inline-flex;align-items:center;gap:4px;">${escapeHtml(label)} <select class="settings-input" style="width:auto;padding:4px 6px;" ${attr}>${opts.map(([v, t]) => `<option value="${escapeHtml(String(v))}"${String(v) === String(cur) ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select></label>`;
const platformSel = sel('data-rf-platform', 'Streaming', [['', 'Any'], ...(nMine ? [['@mine', `On my subscriptions (${nMine})`]] : []), ...platforms.map(([p, n]) => [p, `${p} (${n})`])], recFilter.platform);
const genreSel = sel('data-rf-genre', 'Genre', [['', 'Any'], ...genres.map(([g, n]) => [g, `${g} (${n})`])], recFilter.genre);
const ratingSel = sel('data-rf-rating', 'Rating', RATING_STEPS.map((r) => [r, r ? `${r}+ (${count((c) => c.rating >= r)})` : 'Any']), recFilter.minRating);
const sortSel = sel('data-rf-sort', 'Sort', SORTS, recFilter.sort);
const clear = filtersOn() || recFilter.sort !== 'fit' ? '<button class="mini-task-btn" type="button" data-rf-clear>Clear</button>' : '';
return `<div class="overview-chips" style="margin-bottom:6px;">${kinds}</div>
<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">${platformSel}${genreSel}${ratingSel}${sortSel}${clear}</div>`;
}

function bindRecFilter(host) {
const set = (patch) => { recFilter = { ...recFilter, ...patch }; saveRecFilter(); renderMediaRecs(); };
host.querySelectorAll('[data-rf-kind]').forEach((b) => b.addEventListener('click', () => set({ kind: b.dataset.rfKind })));
const on = (attr, fn) => { const el = host.querySelector(`[${attr}]`); if (el) el.addEventListener('change', () => fn(el.value)); };
on('data-rf-platform', (v) => set({ platform: v }));
on('data-rf-genre', (v) => set({ genre: v }));
on('data-rf-rating', (v) => set({ minRating: Number(v) || 0 }));
on('data-rf-sort', (v) => set({ sort: v }));
const clr = host.querySelector('[data-rf-clear]');
if (clr) clr.addEventListener('click', () => set({ ...RF_DEFAULT }));
}

function renderMediaRecs() {
const host = document.getElementById('media-recs-list');
if (!host) return;
// With a filter chosen, the whole pending list is filtered (the out-of-genre cap in pendingSorted is for the
// unfiltered view: picking a genre or platform means you want all of it).
const allPending = (data.mediaRecCandidates || []).filter((c) => c.status === 'pending');
const base = pendingSorted();
const pending = filtersOn() ? applyRecFilter(allPending.slice().sort((a, b) => b.score - a.score)) : applyRecFilter(base);
const count = document.getElementById('media-recs-count');
if (count) count.textContent = allPending.length ? String(allPending.length) : '';
// Only ones YOU dismissed are listed (not duplicates dedupeCandidates()
// tidied away), so a mis-click can be undone.
const dismissed = (data.mediaRecCandidates || []).filter((c) => c.status === 'dismissed' && c.dismissedAt);
const dismissedHtml = dismissed.length
? `<div style="margin-top:8px;"><button class="mini-task-btn" type="button" data-rec-show-dismissed>${showDismissed ? 'Hide' : 'Show'} dismissed (${dismissed.length})</button></div>`
+ (showDismissed ? dismissed.sort((a, b) => String(b.dismissedAt).localeCompare(String(a.dismissedAt))).map((c) => `<div class="mail-row done" data-rec-dismissed-row="${c.id}">
<span class="task-context">${escapeHtml(KIND_LABEL[c.kind] || c.kind)}</span>
<span class="mail-subject">${escapeHtml(c.title)}${c.year ? ` (${escapeHtml(c.year)})` : ''}</span>
<span class="settings-note" style="margin:0;">dismissed ${escapeHtml(String(c.dismissedAt).slice(0, 10))}</span>
<button class="mini-task-btn" type="button" data-rec-restore="${c.id}" title="Put it back in the list to review">Restore</button>
</div>`).join('') : '')
: '';
const filterBar = allPending.length > 1 ? recFilterHtml(allPending) : '';
host.innerHTML = filterBar + (pending.length
? pending.map(candRowHtml).join('')
: allPending.length ? '<div class="empty">Nothing matches these filters.</div>' : '<div class="empty">Nothing to review — press <span class="inline-goto-link" data-goto-tab="media" data-goto-target="#media-recs-checknow-btn">Check recommendations</span> above, or wait for the next scheduled check.</div>') + dismissedHtml;
bindRecFilter(host);
host.querySelectorAll('[data-rec-show-dismissed]').forEach((b) => {
b.addEventListener('click', () => { showDismissed = !showDismissed; renderMediaRecs(); });
});
host.querySelectorAll('[data-rec-restore]').forEach((b) => {
b.addEventListener('click', () => {
const c = data.mediaRecCandidates.find((cc) => cc.id === b.dataset.recRestore);
if (!c) return;
c.status = 'pending';
c.dismissedAt = '';
queueSave();
renderMediaRecs();
});
});
host.querySelectorAll('img.media-art').forEach((img) => { img.addEventListener('error', () => { img.style.display = 'none'; }); });

host.querySelectorAll('[data-rec-add]').forEach((btn) => {
btn.addEventListener('click', () => { addRecCandidate(btn.dataset.recAdd); });
});
host.querySelectorAll('[data-rec-watchlist]').forEach((btn) => {
btn.addEventListener('click', () => { watchlistRecCandidate(btn.dataset.recWatchlist, btn); });
});
host.querySelectorAll('[data-rec-seen]').forEach((btn) => {
btn.addEventListener('click', () => { addRecCandidate(btn.dataset.recSeen, 'done'); });
});
host.querySelectorAll('[data-rec-pick]').forEach((btn) => {
btn.addEventListener('click', async () => {
const c = data.mediaRecCandidates.find((cc) => cc.id === btn.dataset.recPick);
const o = c && (c.lookupOptions || [])[Number(btn.dataset.recPickI)];
if (!o) return;
btn.disabled = true;
await applyCandidateMatch(c, o, { picked: true });
queueSave();
renderMediaRecs();
});
});
host.querySelectorAll('[data-rec-dismiss]').forEach((x) => {
x.addEventListener('click', () => {
const c = data.mediaRecCandidates.find((cc) => cc.id === x.dataset.recDismiss);
if (!c) return;
c.status = 'dismissed';
c.dismissedAt = new Date().toISOString();
queueSave();
renderMediaRecs();
});
});
}

// status 'wanted' (+ Add as want) or 'done' (Seen it: already watched/listened, logged as done today).
async function addRecCandidate(id, status = 'wanted') {
const c = data.mediaRecCandidates.find((cc) => cc.id === id);
if (!c) return;
const { addMediaItem } = await import('./media.js');
const item = addMediaItem({
kind: c.kind, title: c.title, creator: c.creator, year: c.year, notes: c.reason,
link: c.link, imageUrl: c.imageUrl, externalIds: c.externalIds, status,
source: { kind: 'recommendation', label: c.sourceLabel, url: c.sourceUrl },
});
if (item && status === 'done' && !item.doneAt) item.doneAt = todayStr();
c.status = 'added';
queueSave();
renderMediaRecs();
}

async function watchlistRecCandidate(id, btn) {
const c = data.mediaRecCandidates.find((cc) => cc.id === id);
if (!c) return;
if (btn) { btn.disabled = true; btn.textContent = 'Adding…'; }
try {
const agent = await import('../homeagent.js');
const result = await agent.run('plex.watchlistAdd', { title: c.title, kind: c.kind, year: c.year, tmdb: (c.externalIds || {}).tmdb || '' });
if (result.added) {
c.onWatchlistAt = new Date().toISOString();
queueSave();
renderMediaRecs();
} else {
if (btn) { btn.disabled = false; btn.textContent = '👁 Watchlist'; }
alert(result.reason || "Couldn't add to the Watchlist.");
}
} catch (err) {
console.error(`Watchlist add failed for "${c.title}":`, err);
if (btn) { btn.disabled = false; btn.textContent = '👁 Watchlist'; }
alert(err.message || String(err));
}
}

// Settings (settings.js) wires its own "Check now", alongside the
// source-pages table and preferences it sits next to. This is the SAME
// action offered a second place -- the Media tab's own sync-row, next
// to Check Plex/Link TVDB ids -- so running it doesn't need a trip to
// Settings first; both call the identical runMediaRecsCheck({force:true}).
function initMediaRecs() {
renderMediaRecs();
const btn = document.getElementById('media-recs-checknow-btn');
if (btn) {
btn.addEventListener('click', async () => {
btn.disabled = true;
try { await runMediaRecsCheck({ force: true }); } finally { btn.disabled = false; }
});
}
}

export { initMediaRecs, renderMediaRecs, runMediaRecsCheck, addRecCandidate, watchlistRecCandidate };
