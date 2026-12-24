// Reads (never writes) Google Calendar to show each tracked calendar's
// next upcoming event. Uses the same Google sign-in as Drive sync
// (googleauth.js) — the `calendar.readonly` scope was added there
// specifically for this. Replaces what the original claude.ai artifact did
// via an MCP connector only available inside claude.ai chats.
import { googleFetch, onSignOut } from './sync/googleauth.js';

const CALENDAR_LIST_API = 'https://www.googleapis.com/calendar/v3/users/me/calendarList';
const EVENTS_API = 'https://www.googleapis.com/calendar/v3/calendars';

// In-memory only (boot still makes one call). Concurrent callers share one
// request; a rejection is not cached; { fresh: true } (the explicit "Load
// calendars" button) always refetches; sign-out clears it.
const CALENDAR_LIST_TTL_MS = 15 * 60 * 1000;
let calendarListCache = null; // { at, promise }
onSignOut(() => { calendarListCache = null; });

async function fetchCalendarList() {
const res = await googleFetch(`${CALENDAR_LIST_API}?fields=items(id,summary)&minAccessRole=freeBusyReader`);
if (!res.ok) throw new Error(`Calendar list failed: ${res.status}`);
const json = await res.json();
return json.items || [];
}

async function listCalendars({ fresh } = {}) {
if (!fresh && calendarListCache && Date.now() - calendarListCache.at < CALENDAR_LIST_TTL_MS) {
return (await calendarListCache.promise).slice();
}
const entry = { at: Date.now(), promise: null };
entry.promise = fetchCalendarList();
calendarListCache = entry;
entry.promise.catch(() => { if (calendarListCache === entry) calendarListCache = null; });
return (await entry.promise).slice();
}

function resolveCalendarId(name, calendarList) {
const lower = name.trim().toLowerCase();
const exact = calendarList.find((c) => (c.summary || '').trim().toLowerCase() === lower);
if (exact) return exact.id;
const partial = calendarList.find((c) => (c.summary || '').trim().toLowerCase().includes(lower));
return partial ? partial.id : null;
}

// Creates an all-day event -- the Planner tab (js/features/planner.js)
// works in whole days, not time slots, so start/end are both a bare date
// rather than a dateTime. `endDate` is optional (defaults to `date`, a
// single-day event) -- added for the Airbnb push (js/features/airbnb.js),
// which needs a real check-in/check-out span; the Planner call site
// never passes it, so its behaviour is unchanged. Requires the opt-in
// calendar.events write scope (see hasCalendarWrite() in
// sync/googleauth.js) -- callers are expected to check that before
// offering the push button, same as Contacts write already does.
// With `startTime` (a "HH:MM") this creates a TIMED event instead of an
// all-day one, which matters more than it looks: Google treats an all-day
// event's end.date as EXCLUSIVE, so an all-day booking ending on the 14th
// actually finishes at the close of the 13th and the departure day
// vanishes from the calendar. A timed end is inclusive, so "leaves at 11am
// on the 14th" says exactly that. Callers with a single date and no time
// at all (e.g. a Date Event whose email never stated one) pass no
// startTime and keep the all-day behaviour -- but a KNOWN startTime alone
// is enough to go timed, `endTime` missing just means defaulting one hour
// on rather than falling back to all-day (confirmed live: a Planner push
// used to always go all-day even when eventTime was known, which is the
// exact "don't make it all-day if we know the specific time" bug this
// guards against).
// Split out from the request so the shape can be checked without a
// Google sign-in, which is otherwise the only way to see what gets sent.
// One hour on from `hhmm`, bumping `dateStr` to the next day when that
// crosses midnight -- a show starting at 23:30 with no stated end time
// must not end up with an end BEFORE its own start on the same calendar
// date, which a naive wrap-the-clock-only version produces.
function addOneHourAcrossMidnight(hhmm, dateStr) {
const [h, m] = hhmm.split(':').map(Number);
const total = h * 60 + m + 60;
const wrapped = total % (24 * 60);
const endTime = `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
if (total < 24 * 60) return { endTime, endDate: dateStr };
const [y, mo, d] = dateStr.split('-').map(Number);
const next = new Date(Date.UTC(y, mo - 1, d + 1));
const endDate = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
return { endTime, endDate };
}
function eventBody({ title, description, date, endDate, startTime, endTime, timeZone }) {
const timed = !!startTime;
const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/London';
let resolvedEndDate = endDate || date;
let resolvedEndTime = endTime;
if (timed && !endTime) ({ endTime: resolvedEndTime, endDate: resolvedEndDate } = addOneHourAcrossMidnight(startTime, resolvedEndDate));
// Google rejects (400) an event that ends at or before it starts. For a
// timed event on one day that is a check-out clock time earlier than the
// check-in one; for an all-day event the end date is EXCLUSIVE, so a
// single day needs the day after, not the same date.
if (timed && resolvedEndDate <= date && resolvedEndTime <= startTime) ({ endTime: resolvedEndTime, endDate: resolvedEndDate } = addOneHourAcrossMidnight(startTime, date));
let allDayEnd = endDate || date;
if (!timed && allDayEnd <= date) {
const [y, mo, d] = date.split('-').map(Number);
const next = new Date(Date.UTC(y, mo - 1, d + 1));
allDayEnd = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}
return {
summary: title,
description,
start: timed ? { dateTime: `${date}T${startTime}:00`, timeZone: zone } : { date },
end: timed ? { dateTime: `${resolvedEndDate}T${resolvedEndTime}:00`, timeZone: zone } : { date: allDayEnd },
};
}

async function createEvent(calendarId, options) {
const res = await googleFetch(`${EVENTS_API}/${encodeURIComponent(calendarId)}/events`, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify(eventBody(options)),
});
if (!res.ok) throw new Error(`Couldn't create calendar event: ${res.status}`);
return res.json();
}

// Searches for existing events, unlike getUpcomingEvents just below (always
// forward-looking from "now", and deliberately narrow-fielded -- no id, no
// description). Built for the Airbnb push's de-dup step: recognising a
// reservation the user already typed into Google Calendar by hand (see
// airbnb.js) so a push adopts that event instead of creating a duplicate.
// `q` is Google's own free-text search across summary/description/etc. --
// there's no per-field search, which is exactly why the push logic asks
// for a listing PREFIX to appear in the event title in the first place.
async function findEvents(calendarId, { timeMin, timeMax, q }) {
const params = new URLSearchParams({
timeMin, timeMax,
singleEvents: 'true',
orderBy: 'startTime',
fields: 'items(id,summary,description,start,end)',
});
if (q) params.set('q', q);
const res = await googleFetch(`${EVENTS_API}/${encodeURIComponent(calendarId)}/events?${params}`);
if (!res.ok) throw new Error(`Calendar search failed: ${res.status}`);
const json = await res.json();
return json.items || [];
}

// A single event by id -- unlike findEvents' search-by-text above, this
// checks whether a SPECIFIC previously-pushed event still genuinely
// exists (airbnb.js's verifyPushedEvents, built after a reported case of
// "Pushed ✓" staying shown long after the real event had vanished from
// Calendar, with nothing in this app ever checking back). Returns null
// for a real 404/410 (deleted) specifically, so a caller can tell
// "confirmed gone" apart from any other failure (network, auth, a bad
// calendar id) -- which should leave whatever it was checking alone, not
// wrongly treat it as deleted over a transient error.
async function getEvent(calendarId, eventId) {
const res = await googleFetch(`${EVENTS_API}/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?fields=id,status,summary,start,end`);
if (res.status === 404 || res.status === 410) return null;
if (!res.ok) throw new Error(`Couldn't check calendar event: ${res.status}`);
return res.json();
}

// Re-dates one existing event (PATCH: only start and end are sent, so the title, description and anything
// else on the event are untouched). Takes the same options as createEvent and reuses eventBody, so the
// timed/all-day shape is identical to a fresh push. A Calendar WRITE: callers gate it on hasCalendarWrite()
// and only call it from an explicit button (the "Update calendar event" on a drifted stay).
async function patchEventDates(calendarId, eventId, options) {
const body = eventBody({ title: '', ...options });
const res = await googleFetch(`${EVENTS_API}/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ start: body.start, end: body.end }),
});
if (!res.ok) throw new Error(`Couldn't update the calendar event: ${res.status}`);
return res.json();
}

// Removes one event the app itself created (the school-calendar "Remove
// from calendar" button). An event already gone (404/410) counts as
// success -- the goal is "not on the calendar", and it isn't.
async function deleteEvent(calendarId, eventId) {
const res = await googleFetch(`${EVENTS_API}/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' });
if (res.status === 404 || res.status === 410) return;
if (!res.ok) throw new Error(`Couldn't remove the calendar event: ${res.status}`);
}

async function getUpcomingEvents(calendarId, count, daysAhead) {
const params = new URLSearchParams({
timeMin: new Date().toISOString(),
singleEvents: 'true',
orderBy: 'startTime',
maxResults: String(Math.max(1, count)),
fields: 'items(id,summary,start,created,updated,creator(self))',
});
// Asking the API for the window is cheaper than fetching everything and
// discarding it here, and keeps maxResults meaningful within that window.
if (daysAhead > 0) {
const until = new Date();
until.setDate(until.getDate() + daysAhead);
params.set('timeMax', until.toISOString());
}
const res = await googleFetch(`${EVENTS_API}/${encodeURIComponent(calendarId)}/events?${params}`);
if (!res.ok) throw new Error(`Calendar events failed: ${res.status}`);
const json = await res.json();
return (json.items || []).map((event) => ({
// id, created, updated and mine (you added it yourself): what the Today page needs to tell a new or moved event.
id: event.id, created: event.created || '', updated: event.updated || '', mine: !!(event.creator && event.creator.self),
title: event.summary || '(untitled event)',
// dateTime for timed events, date for all-day ones.
date: event.start?.dateTime || event.start?.date,
})).filter((e) => e.date);
}

// Resolves and fetches in one pass for every tracked calendar name. Returns
// a map keyed by the exact name string given, so callers can merge this
// straight into data.calendarStatus.
// `calendars` is [{name, maxDays, maxEvents}] — each carries its own limits,
// so "5 upcoming for Work, just the next one for Family" is expressible.
// A blank/zero maxEvents falls back to defaultCount; blank maxDays means no
// window at all.
async function syncCalendars(calendars, defaultCount = 1) {
const calendarList = await listCalendars();
const status = {};
for (const entry of calendars) {
const name = entry.name;
const count = Math.max(1, Number(entry.maxEvents) || Number(defaultCount) || 1);
const daysAhead = Math.max(0, Number(entry.maxDays) || 0);
const syncedAt = new Date().toISOString();
const calendarId = resolveCalendarId(name, calendarList);
if (!calendarId) {
// `missing` tells "no calendar by that name in your Google account" apart from "calendar found, nothing upcoming".
status[name] = { found: false, missing: true, events: [], syncedAt };
continue;
}
try {
const events = await getUpcomingEvents(calendarId, count, daysAhead);
status[name] = events.length
// title/date mirror the first event purely so anything still reading
// the old single-event shape keeps working.
? { found: true, events, title: events[0].title, date: events[0].date, syncedAt }
: { found: false, events: [], syncedAt };
} catch (err) {
status[name] = { found: false, events: [], error: err.message, syncedAt };
}
}
return status;
}

export { syncCalendars, listCalendars, createEvent, patchEventDates, deleteEvent, eventBody, findEvents, getEvent };
