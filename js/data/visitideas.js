// Generic travel-planning data for short trips with a child: places reachable
// by public transport within about 4 hours of a hub city, and the London
// flights that reach it. Public facts only, nothing personal.
//
// Checked 2026-12-10 against FlixBus, Omio, Trainline and Rome2rio route
// pages and the Slovenian Railways notice of Dec 2025. Aggregator timings
// disagree by 20-40 minutes and timetables change each season, so every
// figure is "typical", not a timetable. `confidence: 'low'` marks a figure
// that rests on general knowledge rather than a page read on that date.
//
// Shape:
//   HUBS[key] = { label, match: [lowercase city names], destinations: [...] }
//   destination = { id, name, country, by: [{ mode, operators, mins, freq, confidence }],
//                   kids: [things to do], good: { [month 1-12]: 0-3 }, seasons: { winter,
//                   spring, summer, autumn }, months: { [month]: special note } }
//   good: 3 = a great month for it, 2 = fine, 1 = possible but off season, 0 = avoid.
//   FLIGHT_ROUTES[hubKey] = [{ to, from, airlines, mins, onward, notes, confidence }]

const ALL = (n) => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, n]));
const g = (base, over) => ({ ...ALL(base), ...over });

export const HUBS = {
  zagreb: {
    label: 'Zagreb',
    match: ['zagreb'],
    destinations: [
      {
        id: 'ljubljana', name: 'Ljubljana', country: 'Slovenia',
        by: [
          { mode: 'bus', operators: 'FlixBus, Nomago', mins: 135, freq: 'about hourly' },
          { mode: 'train', operators: 'HŽPP / SŽ', mins: 140, freq: 'a few a day' },
        ],
        kids: ['Funicular up to the castle', 'Ljubljana Zoo', 'Tivoli Park playgrounds', 'House of Experiments (hands-on science)', 'Dragon Bridge and a river boat'],
        good: g(2, { 4: 3, 5: 3, 6: 3, 9: 3, 10: 3, 12: 3 }),
        seasons: { winter: 'Cold and often foggy; museums and the castle work well.', spring: 'Mild and green, cafes open along the river.', summer: 'Warm, busy, outdoor events most evenings.', autumn: 'Crisp and colourful, quieter streets.' },
        months: { 12: 'Festive lights and Advent stalls along the river.' },
      },
      {
        id: 'bled', name: 'Lake Bled', country: 'Slovenia',
        by: [
          { mode: 'bus', operators: 'FlixBus', mins: 215, freq: 'some days only' },
          { mode: 'train', operators: 'HŽPP / SŽ to Lesce-Bled, then local bus', mins: 190, freq: 'about once a day' },
          { mode: 'bus via Ljubljana', operators: 'FlixBus + Arriva', mins: 225, freq: 'several a day with a change' },
        ],
        kids: ['Pletna boat to the island and ring the bell', 'Bled Castle', 'Vintgar Gorge walk (spring to autumn)', 'Straža summer toboggan', 'Cream cake by the lake'],
        good: g(2, { 1: 1, 2: 1, 5: 3, 6: 3, 7: 2, 8: 2, 9: 3 }),
        seasons: { winter: 'Snowy and pretty but short days; gorge walk shut.', spring: 'Fresh, waterfalls full, fewer crowds.', summer: 'Swimming in the lake, but crowded in July and August.', autumn: 'Best colours in October; cool evenings.' },
        months: { 12: 'Winter market on the lakeshore.' },
      },
      {
        id: 'graz', name: 'Graz', country: 'Austria',
        by: [
          { mode: 'bus', operators: 'FlixBus', mins: 165, freq: 'several a day' },
          { mode: 'train', operators: 'ÖBB EuroCity via Maribor', mins: 240, freq: 'a few a day' },
        ],
        kids: ['Schlossberg lift or funicular, and the slide down inside the hill', 'FRida & freD children’s museum', 'Island in the Mur', 'Styrian Armoury', 'Ice skating in winter'],
        good: g(2, { 5: 3, 6: 3, 9: 3, 12: 3 }),
        seasons: { winter: 'Cold, good indoor options, Christmas markets.', spring: 'Mild, parks and hill walks.', summer: 'Warm, outdoor pools and the river.', autumn: 'Mild early, cold by November.' },
        months: { 12: 'Advent markets and the ice nativity scene in the Landhaus courtyard.' },
      },
      {
        id: 'maribor', name: 'Maribor', country: 'Slovenia',
        by: [
          { mode: 'bus', operators: 'FlixBus', mins: 120, freq: 'several a day', confidence: 'low' },
          { mode: 'train', operators: 'ÖBB / SŽ EuroCity', mins: 150, freq: 'a few a day', confidence: 'low' },
        ],
        kids: ['Pohorje cable car: sledging in winter, bobsled in summer', 'The Old Vine (oldest in the world)', 'Lent riverside'],
        good: g(2, { 1: 3, 2: 3, 6: 3, 7: 3, 8: 3 }),
        seasons: { winter: 'Pohorje is a small ski and sledge hill right by town.', spring: 'Quiet, mild.', summer: 'Bobsled and bike park on Pohorje, Lent festival.', autumn: 'Wine harvest, mild.' },
        months: { 6: 'Festival Lent along the river (late June).' },
      },
      {
        id: 'varazdin', name: 'Varaždin', country: 'Croatia',
        by: [
          { mode: 'bus', operators: 'FlixBus, Arriva', mins: 80, freq: 'frequent', confidence: 'low' },
          { mode: 'train', operators: 'HŽPP', mins: 120, freq: 'several a day', confidence: 'low' },
        ],
        kids: ['Old Town castle (Stari grad)', 'Entomology museum (insects)', 'Baroque centre to wander', 'Easy day trip, no overnight needed'],
        good: g(2, { 8: 3, 9: 3 }),
        seasons: { winter: 'Quiet day trip.', spring: 'Pleasant day trip.', summer: 'Warm; street festival late August.', autumn: 'Baroque Evenings concerts in September.' },
        months: { 8: 'Špancirfest street festival (late August), lots for children.', 12: 'Advent stalls in the old town.' },
      },
      {
        id: 'plitvice', name: 'Plitvice Lakes', country: 'Croatia',
        by: [
          { mode: 'bus', operators: 'FlixBus, Arriva, Prijevoz Knežević', mins: 135, freq: 'up to 15 a day in summer, few in winter' },
        ],
        kids: ['Boardwalks over the lakes and waterfalls', 'Electric boat across Kozjak lake', 'Panoramic train', 'Short routes (A or C) suit young legs'],
        good: g(1, { 4: 2, 5: 3, 6: 3, 7: 2, 8: 2, 9: 3, 10: 3, 12: 1, 1: 1, 2: 1 }),
        seasons: { winter: 'Can be snowy and magical, but some paths and boats close.', spring: 'Waterfalls at their fullest.', summer: 'Very crowded; book a timed entry and go early.', autumn: 'Colours peak in October.' },
        months: {},
      },
      {
        id: 'rijeka', name: 'Rijeka and Opatija', country: 'Croatia',
        by: [
          { mode: 'bus', operators: 'Arriva, Nomago, FlixBus', mins: 135, freq: 'frequent' },
          { mode: 'bus to Opatija', operators: 'Arriva', mins: 165, freq: 'several a day' },
        ],
        kids: ['Opatija Lungomare seafront walk', 'Trsat Castle', 'Rijeka Astronomical Centre', 'Swimming from Opatija beaches in summer'],
        good: g(2, { 2: 3, 6: 3, 7: 3, 8: 3, 9: 3 }),
        seasons: { winter: 'Mild by the sea; Rijeka Carnival in February.', spring: 'Mild, quiet seafront.', summer: 'Swimming season, warm sea.', autumn: 'Sea still warm in September.' },
        months: { 2: 'Rijeka Carnival, with a children’s parade.', 12: 'Advent in Opatija by the sea.' },
      },
      {
        id: 'zadar', name: 'Zadar', country: 'Croatia',
        by: [
          { mode: 'bus', operators: 'FlixBus, Nomago, Arriva', mins: 220, freq: 'several a day' },
        ],
        kids: ['Sea Organ and Sun Salutation lights at dusk', 'Beaches nearby', 'Roman forum ruins', 'Boat trips to islands in summer'],
        good: g(1, { 5: 2, 6: 3, 7: 3, 8: 3, 9: 3 }),
        seasons: { winter: 'Quiet and windy; long trip for little to do.', spring: 'Warming up, sea still cold.', summer: 'Hot beach season, busy.', autumn: 'Sea still warm in September.' },
        months: {},
      },
      {
        id: 'pula', name: 'Pula', country: 'Croatia',
        by: [
          { mode: 'bus', operators: 'Brioni, Arriva, FlixBus', mins: 240, freq: 'several a day', confidence: 'low' },
          { mode: 'train', operators: 'SŽ direct via Ljubljana (Fri out, Sun back)', mins: 420, freq: 'weekends, seasonal', confidence: 'low' },
        ],
        kids: ['Roman amphitheatre', 'Pula Aquarium', 'Brijuni islands boat trip (safari park)', 'Beaches at Verudela'],
        good: g(1, { 6: 3, 7: 3, 8: 3, 9: 3 }),
        seasons: { winter: 'Mostly shut; too far for the season.', spring: 'Mild, quiet.', summer: 'Beach season.', autumn: 'Sea still warm in September.' },
        months: {},
      },
      {
        id: 'trieste', name: 'Trieste', country: 'Italy',
        by: [
          { mode: 'bus', operators: 'FlixBus', mins: 240, freq: 'a few a day' },
        ],
        kids: ['Miramare Castle and park', 'Opicina tram (when running)', 'Grotta Gigante cave', 'Gelato on the waterfront'],
        good: g(2, { 5: 3, 6: 3, 9: 3, 10: 3 }),
        seasons: { winter: 'The bora wind can be fierce.', spring: 'Mild and pleasant.', summer: 'Hot; swim from the Barcola promenade.', autumn: 'Mild; Barcolana regatta in October.' },
        months: { 10: 'Barcolana sailing regatta (second Sunday of October).' },
      },
    ],
  },
};

// London to the hub, and nearby airports with the onward time to the hub.
export const FLIGHT_ROUTES = {
  zagreb: [
    { to: 'Zagreb (ZAG)', from: 'Heathrow (LHR)', airlines: 'British Airways, Croatia Airlines', mins: 145, onward: null, notes: 'The steady option: BA about daily.' },
    { to: 'Zagreb (ZAG)', from: 'Gatwick (LGW)', airlines: 'Croatia Airlines', mins: 145, onward: null, notes: 'Fewer flights, some weekly or seasonal.', confidence: 'low' },
    { to: 'Zagreb (ZAG)', from: 'Stansted (STN)', airlines: 'Ryanair', mins: 135, onward: null, notes: 'One listing shows this route ending in November 2026: check before relying on it.', confidence: 'low' },
    { to: 'Ljubljana (LJU)', from: 'Gatwick (LGW)', airlines: 'easyJet', mins: 135, onward: { mode: 'bus or transfer', mins: 150 }, notes: 'Useful when Zagreb fares are high.' },
    { to: 'Ljubljana (LJU)', from: 'Luton (LTN)', airlines: 'easyJet', mins: 135, onward: { mode: 'bus or transfer', mins: 150 }, notes: 'New route from 26 Oct 2026.' },
    { to: 'Graz (GRZ)', from: 'London', airlines: 'No direct flight found', mins: null, onward: { mode: 'bus', mins: 165 }, notes: 'Only via Frankfurt, Munich or Vienna.', confidence: 'low' },
    { to: 'Rijeka (RJK)', from: 'London', airlines: 'Summer charters only, if any', mins: 150, onward: { mode: 'bus', mins: 135 }, notes: 'Not confirmed for 2027.', confidence: 'low' },
  ],
};

export const SOURCES = [
  'https://www.flixbus.com/bus-routes/bus-zagreb-ljubljana',
  'https://www.rome2rio.com/s/Zagreb/Graz',
  'https://www.rome2rio.com/s/Zagreb/Bled',
  'https://www.omio.co.uk/coaches/zagreb/rijeka',
  'https://www.omio.co.uk/coaches/zagreb/zadar',
  'https://www.checkmybus.com/plitvicka-jezera/zagreb',
  'https://www.thetrainline.com/buses/zagreb-to-trieste',
  'https://potniski.sz.si/en/direct-trains-zagreb-ljubljana-pula-friday-and-vice-versa-sunday/',
  'https://www.flightconnections.com/flights-from-lhr-to-zag',
  'https://www.flightsfrom.com/STN-ZAG',
  'https://www.slovenia.info/en/business/trade-news/37957-easyjet-expands-ljubljana-network-with-new-london-luton-route',
];
export const CHECKED = '2026-12-10';

export function hubFor(city) {
  const c = String(city || '').toLowerCase();
  if (!c) return null;
  const key = Object.keys(HUBS).find((k) => HUBS[k].match.some((m) => c.includes(m)));
  return key ? { key, ...HUBS[key] } : null;
}

const fastest = (d) => Math.min(...d.by.map((b) => b.mins));

export function monthNote(d, month) {
  const m = Number(month);
  const season = m === 12 || m <= 2 ? 'winter' : m <= 5 ? 'spring' : m <= 8 ? 'summer' : 'autumn';
  return [d.months[m], d.seasons[season]].filter(Boolean).join(' ');
}

// Destinations that suit a visit in `month`, best first. Short stays get a
// tighter travel limit so the journey doesn't eat the visit.
export function ideasFor(city, month, days) {
  const hub = hubFor(city);
  if (!hub) return [];
  const maxMins = days && days <= 3 ? 180 : 250;
  return hub.destinations
    .map((d) => ({ d, score: d.good[Number(month)] || 0, mins: fastest(d) }))
    .filter((x) => x.score > 0 && x.mins <= maxMins)
    .sort((a, b) => b.score - a.score || a.mins - b.mins)
    .map(({ d, score, mins }) => ({ ...d, score, mins, note: monthNote(d, month) }));
}

export function fmtMins(m) {
  if (!m) return '';
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? `${h}h${r ? String(r).padStart(2, '0') : ''}` : `${r} min`;
}
