/* ============================================================================
   Transavia Roster — offline-first crew roster mapper
   Everything runs on-device. No network calls are made with roster data.
   ========================================================================== */
'use strict';

/* ── 1. small utilities ─────────────────────────────────────────────────── */

const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const el = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const fmtInt = n => n.toLocaleString('en-GB');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

/* The portal prints month abbreviations in the roster's own language. A Dutch
   roster says OKT, MRT, MEI — and an unrecognised month silently threw the row
   away, which lost every March, May and October. Only unambiguous spellings
   are listed; French JUI is left out because it could be juin or juillet. */
const MONTH_ALIAS = {
  MRT: 2, MRZ: 2,            // maart / März
  AVR: 3,                    // avril
  MEI: 4, MAI: 4,            // mei / mai
  OKT: 9,                    // oktober / Oktober
  DEZ: 11,                   // Dezember
  FEV: 1,                    // février
  AOU: 7,                    // août
};
const monthIndex = m => {
  const i = MONTHS.indexOf(m);
  return i >= 0 ? i : (m in MONTH_ALIAS ? MONTH_ALIAS[m] : -1);
};
const WEEKDAY = { SUN:0, MON:1, TUE:2, WED:3, THU:4, FRI:5, SAT:6 };

const utc  = (y, m, d) => new Date(Date.UTC(y, m, d));
const addDays = (dt, n) => new Date(dt.getTime() + n * 86400000);
const iso  = dt => dt.toISOString().slice(0, 10);
const parseIso = s => { const [y,m,d] = s.split('-').map(Number); return utc(y, m - 1, d); };

const DAY_FMT   = new Intl.DateTimeFormat('en-GB', { weekday:'short', day:'numeric', month:'short', year:'numeric', timeZone:'UTC' });
const SHORT_FMT = new Intl.DateTimeFormat('en-GB', { day:'2-digit', month:'short', year:'2-digit', timeZone:'UTC' });
const fmtDay   = s => DAY_FMT.format(parseIso(s));
/** 2022-01-01 -> 01-01-2022, the way a roster period is spoken about. */
const fmtDMY = s => (s || '').slice(0, 10).split('-').reverse().join('-');
const fmtShort = s => SHORT_FMT.format(parseIso(s));

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

/** Great-circle distance in km. */
function haversine(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const s = Math.sin(dLat / 2) ** 2 +
            Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(s))));
}

/** Great-circle path, split at the antimeridian so Leaflet never draws a seam. */
function gcSegments(a, b, n = 48) {
  const rad = Math.PI / 180, deg = 180 / Math.PI;
  const φ1 = a[0] * rad, λ1 = a[1] * rad, φ2 = b[0] * rad, λ2 = b[1] * rad;
  const d = 2 * Math.asin(Math.sqrt(
    Math.sin((φ2 - φ1) / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin((λ2 - λ1) / 2) ** 2));
  if (!isFinite(d) || d === 0) return [[a, b]];

  const pts = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(φ1) * Math.cos(λ1) + B * Math.cos(φ2) * Math.cos(λ2);
    const y = A * Math.cos(φ1) * Math.sin(λ1) + B * Math.cos(φ2) * Math.sin(λ2);
    const z = A * Math.sin(φ1) + B * Math.sin(φ2);
    pts.push([Math.atan2(z, Math.hypot(x, y)) * deg, Math.atan2(y, x) * deg]);
  }
  const segs = [[pts[0]]];
  for (let i = 1; i < pts.length; i++) {
    if (Math.abs(pts[i][1] - pts[i - 1][1]) > 180) segs.push([]);
    segs[segs.length - 1].push(pts[i]);
  }
  return segs.filter(s => s.length > 1);
}

/* ── 2. IndexedDB ───────────────────────────────────────────────────────── */

/* Do NOT rename DB_NAME. It is the IndexedDB database key: changing it points
   the app at a fresh, empty database and orphans every roster already imported
   on someone's phone. The app's display name is independent of it. */
const DB_NAME = 'roster-atlas', DB_VERSION = 2;
let db = null;

/* Opening at a fixed version fails outright if the device already holds a
   NEWER schema — which happens whenever a newer build has run here and the
   service worker then serves an older one. A newer schema is a superset in
   practice, so rather than refuse to start, reopen at whatever version exists
   and carry on provided the stores this build needs are present. */
async function openDB() {
  try {
    return await openDBAt(DB_VERSION);
  } catch (err) {
    if (err && err.name === 'VersionError') {
      const d = await openDBAt(undefined);
      const missing = ['flights', 'duties', 'people', 'sources', 'meta', 'notes']
        .filter(n => !d.objectStoreNames.contains(n));
      if (!missing.length) {
        console.warn(`[db] device holds schema v${d.version}; this build expects v${DB_VERSION}. Continuing.`);
        return d;
      }
      d.close();
      throw new Error('This device holds data from a newer version of the app. Reload to update, or reinstall from the home screen.');
    }
    throw err;
  }
}

function openDBAt(version) {
  return new Promise((res, rej) => {
    const req = version === undefined
      ? indexedDB.open(DB_NAME)
      : indexedDB.open(DB_NAME, version);
    req.onupgradeneeded = ev => {
      const d = ev.target.result;
      if (!d.objectStoreNames.contains('flights')) {
        const s = d.createObjectStore('flights', { keyPath: 'id' });
        s.createIndex('date', 'date');
        s.createIndex('route', 'route');
        s.createIndex('crew', 'crew', { multiEntry: true });
      }
      if (!d.objectStoreNames.contains('duties')) {
        d.createObjectStore('duties', { keyPath: 'id' }).createIndex('date', 'date');
      }
      if (!d.objectStoreNames.contains('people'))  d.createObjectStore('people',  { keyPath: 'key' });
      if (!d.objectStoreNames.contains('sources')) d.createObjectStore('sources', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta'))    d.createObjectStore('meta',    { keyPath: 'k' });
      if (!d.objectStoreNames.contains('notes')) {
        const n = d.createObjectStore('notes', { keyPath: 'id' });
        n.createIndex('activityId', 'ref.activityId');
        n.createIndex('created', 'created');
      }
    };
    /* A schema upgrade cannot run while another connection still holds the old
       version — a second tab, or this page's own predecessor kept alive in the
       back/forward cache. IndexedDB signals that with `blocked` and then fires
       neither success nor error, so a promise waiting only on those two never
       settles and the splash sits there for ever. Report it instead. */
    req.onblocked = () => rej(new Error(
      'Another copy of the app still has the database open, so it could not be upgraded. ' +
      'Close its other tabs and windows — including the home-screen app if that is running — then try again.'));
    req.onsuccess = () => {
      const d = req.result;
      /* And be a good citizen in the other direction: when another tab needs to
         upgrade, let go instead of blocking it. */
      d.onversionchange = () => { d.close(); location.reload(); };
      res(d);
    };
    req.onerror   = () => rej(req.error);
  });
}

/** Reject rather than wait for ever, so a stall always surfaces as a message. */
const withTimeout = (promise, ms, message) => Promise.race([
  promise,
  new Promise((_, rej) => setTimeout(() => rej(new Error(message)), ms)),
]);

const tx = (stores, mode) => db.transaction(stores, mode);
function idbReq(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function idbDone(t) { return new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); }
const getAll = store => idbReq(tx([store], 'readonly').objectStore(store).getAll());

async function putAll(store, items) {
  if (!items.length) return;
  const t = tx([store], 'readwrite'), os = t.objectStore(store);
  for (const it of items) os.put(it);
  await idbDone(t);
}
async function clearAll() {
  const names = ['flights', 'duties', 'people', 'sources', 'meta', 'notes'];
  const t = tx(names, 'readwrite');
  names.forEach(n => t.objectStore(n).clear());
  await idbDone(t);
}
async function metaGet(k, dflt) {
  const v = await idbReq(tx(['meta'], 'readonly').objectStore('meta').get(k));
  return v ? v.v : dflt;
}
const metaSet = (k, v) => putAll('meta', [{ k, v }]);

/* ── 3. reference data ──────────────────────────────────────────────────── */

/* Airport table: IATA -> [lat, lon, name, city, country, zoneIndex, closed]
   It deliberately includes *retired* codes (TXL, THF, SXF …) recovered from
   OurAirports' keywords on closed fields, so a roster flown while the airport
   was open still maps. A code that is live today always resolves to its
   current holder — that is what keeps Tempelhof from claiming BER. */
let AIRPORTS = {};
let ZONES = [];
let WORLD = null;           // bundled coastline GeoJSON

async function loadReference() {
  const [ap, w] = await Promise.all([
    fetch('data/airports.json').then(r => r.json()).catch(() => null),
    fetch('data/world.geo.json').then(r => r.json()).catch(() => null),
  ]);
  if (ap && ap.airports) { AIRPORTS = ap.airports; ZONES = ap.zones || []; }
  else if (ap) { AIRPORTS = ap; ZONES = []; }          // tolerate the old flat file
  WORLD = w;
}
const apPos  = c => (AIRPORTS[c] ? [AIRPORTS[c][0], AIRPORTS[c][1]] : null);
const apName = c => { const a = AIRPORTS[c]; return a ? (a[3] || a[2] || c) : c; };
const apFull = c => { const a = AIRPORTS[c]; return a ? [a[2] || a[3], a[3] && a[2] ? a[3] : '', a[4]].filter(Boolean).join(', ') : 'Unknown airport'; };
const apCountry = c => (AIRPORTS[c] ? AIRPORTS[c][4] : null);
const apTz      = c => { const a = AIRPORTS[c]; return a && a[5] >= 0 ? ZONES[a[5]] : null; };
const apClosed  = c => !!(AIRPORTS[c] && AIRPORTS[c][6]);

/* ── times ──────────────────────────────────────────────────────────────── */
/* Crew Roster Portal prints every time in UTC (Zulu) — the roster's own day
   notes spell it out ("1350z-2110z"). Durations are therefore plain
   subtraction; converting through station time zones inflates every
   zone-crossing leg by the offset (it put KEF→AMS at 2038 km/h).
   The zone table is still carried so local arrival times can be shown. */

const _tzFmt = new Map();
function tzOffset(ts, tz) {
  let f = _tzFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit' });
    _tzFmt.set(tz, f);
  }
  const p = {};
  for (const x of f.formatToParts(ts)) if (x.type !== 'literal') p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - ts;
}
/** A roster date + Zulu time -> UTC milliseconds. */
function rosterInstant(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  if ([y, m, d, hh, mm].some(n => !isFinite(n))) return null;
  return Date.UTC(y, m - 1, d, hh, mm);
}
/** One roster time, in UTC or on the station's own clock as the header switch
 *  says. `shift` counts days away from `base`, the day it is listed under. An
 *  airport without a known zone stays in UTC, and is labelled so. */
function clock(date, time, code, base = date, local = S.localTime) {
  const ts = rosterInstant(date, time);
  if (ts == null) return time ? { t: time, zone: 'UTC', shift: 0 } : null;
  const tz = local ? apTz(code) : null;
  const d = new Date(ts + (tz ? tzOffset(ts, tz) : 0)).toISOString();
  return { t: d.slice(11, 16), zone: tz ? 'local' : 'UTC',
    shift: Math.round((parseIso(d.slice(0, 10)) - parseIso(base)) / 86400000) };
}
const clockHTML = c => esc(c.t) + (c.shift ? `<sup>${c.shift > 0 ? '+' : '−'}${Math.abs(c.shift)}</sup>` : '');
/** "09:00–11:30 local"; each time carries its own label when they differ. */
function spanHTML(...clocks) {
  const cs = clocks.filter(Boolean);
  if (!cs.length) return '';
  const same = cs.every(c => c.zone === cs[0].zone);
  return `<span class="times">${cs.map(c => clockHTML(c) + (same ? '' : ' ' + c.zone)).join('–')}${same ? ' ' + cs[0].zone : ''}</span>`;
}
/** For the detail panel: the chosen clock first, the other one beside it. */
function bothHTML(date, time, code, base) {
  const c = clock(date, time, code, base), o = clock(date, time, code, base, !S.localTime);
  return !c ? '—' : clockHTML(c) + ` <small>${c.zone}${o && o.zone !== c.zone ? ` (${clockHTML(o)} ${o.zone})` : ''}</small>`;
}
const legDep = f => clock(f.depDate || f.date, f.dep, f.from, f.date);
const legArr = f => clock(f.arrDate || f.date, f.arr, f.to, f.date);
const dutySpan = d => {
  const over = d.start && d.end && d.end < d.start;
  return spanHTML(clock(d.date, d.start, d.from),
    clock(over ? iso(addDays(parseIso(d.date), 1)) : d.date, d.end, d.to || d.from, d.date));
};
const MAXDUR = 20 * 3600000;

/** Block time (off blocks -> on blocks) in minutes, or null when unknowable. */
function legBlock(f) {
  /* depDate differs from date only when the roster printed the STD on the
     following day's row, because the aircraft went off blocks after midnight. */
  const a = rosterInstant(f.depDate || f.date, f.dep);
  const b = rosterInstant(f.arrDate || f.date, f.arr);
  if (a == null || b == null) return null;
  let d = b - a;
  if (d < 0) d += 86400000;               // arrival rolled past midnight
  return (d < 0 || d > MAXDUR) ? null : Math.round(d / 60000);
}
const fmtHM = min => (min == null ? '—' : `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`);
const fmtHours = min => (min == null ? '—' : (min / 60).toFixed(min >= 6000 ? 0 : 1) + ' h');

/* ── roster code dictionary ──────────────────────────────────────────────── */
/* Transavia's own code list, imported from the crew documentation. Each entry
   is [meaning, kind] where kind is:
     w  active work        — counts as duty
     o  day-off            — weekend, part-time and vacation blocks
     l  leave              — compensation, illness, no-duty
     r  rest               — hotel
     f  duty designator    — DD-column qualifier, never an activity
     m  legal marker       — appears in the LE column against a flight
   Classification replaces guessing at whether a code occupies real time; the
   old heuristic is still the fallback for codes not listed here. */
const CODES = {
  '5A1': ['Parttime cabin 50% 08 hrs 0600-1400 lt', 'o'],
  '5A2': ['Parttime cabin 50% 08 hrs 1400-2200 lt', 'o'],
  '5A3': ['Parttime cabin 50% 08 hrs 2200-0600 lt', 'o'],
  '5V1': ['Parttime cabin 50% 24 hrs 0600-0600 lt', 'o'],
  '6A1': ['Parttime cabin 60% 08 hrs 0600-1400 lt', 'o'],
  '7A1': ['Parttime cabin 70% 08 hrs 0600-1400 lt', 'o'],
  '8A1': ['Parttime cabin 80% 08 hrs 0600-1400 lt', 'o'],
  '9A1': ['Parttime cabin 90% 08 hrs 0600-1400 lt', 'o'],
  A06: ['Weekend 8 hrs 0600-1400 lt', 'o'],
  A14: ['Weekend 8 hrs 1400-2200 lt', 'o'],
  ADA: ['Ground training Actual Opening Doors Airbus', 'w'],
  AIT: ['Ground training Advanced instr. tr.', 'w'],
  BC: ['Bewilliging cash payment', 'm'],
  BG: ['Bewilliging ground', 'm'],
  BI: ['Availability Limited', 'l'],
  BU: ['Office duty', 'w'],
  CBG: ['Compensation CBG-CT 100% bewilliging grond', 'l'],
  CE: ['Cabin exception 1 hour', 'm'],
  CG8: ['Compensation Time connected to weekend > 8 hrs', 'l'],
  CI: ['Computer base instruction', 'w'],
  CIR: ['Compensation Recovery Rest', 'l'],
  CLE: ['Compensation Time for Late - Early', 'l'],
  CRM: ['Ground training Cabin CRM', 'w'],
  CT8: ['Compensation time connected to weekend < 8 hrs', 'l'],
  D: ['Deadhead, positioning (other carriers)', 'f'],
  DL5: ['Parttime cabin 50%', 'o'],
  DO: ['Rest in freetime', 'm'],
  E1: ['FTL extensie 1 hour', 'm'],
  F: ['115 hours checkin', 'f'],
  FS1: ['Ground training REC+FA', 'w'],
  H: ['Highrank duty', 'f'],
  HTL: ['Hotel', 'r'],
  I: ['Instructor', 'f'],
  IAI: ['Instructor Airbus Cabin', 'w'],
  K: ['15 minutes extra debrief, trainingflight', 'f'],
  L: ['Lowrank duty', 'f'],
  MMC: ['Ground training management cur. flex', 'w'],
  NA: ['Non Active flexible', 'l'],
  NF: ['Not Fit', 'l'],
  NI: ['No duty', 'l'],
  NS: ['No show', 'l'],
  OA1: ['Ground training Airbus Conversion dag 1', 'w'],
  OD: ['Office Duty', 'w'],
  OS5: ['Parental leave 50%', 'o'],
  OSC: ['Parental leave cabin', 'o'],
  P: ['Positioning (HV carrier)', 'f'],
  REA: ['Ground training Recurrent Airbus', 'w'],
  RO: ['Rotation rest cabin', 'm'],
  RR: ['reduced rest', 'm'],
  S02: ['Standby 02:00 lt', 'w'],
  SA2: ['Standby subbase AMS', 'w'],
  SBA: ['Standby Amsterdam', 'w'],
  SEC: ['Security training', 'w'],
  SST: ['Safe and Strategy Training', 'w'],
  TAB: ['Ground transport Taxi Foreign Country', 'w'],
  TRS: ['Ground training Transition CA1-CA2', 'w'],
  TTT: ['Train the trainer', 'w'],
  U: ['On top off (hours)', 'f'],
  U0: ['Legal rest FTL', 'm'],
  U1: ['Exception additional activity', 'm'],
  UC: ['Ancillary Function Unit Coach', 'w'],
  UCE: ['Ancillary Function Unit Coach', 'w'],
  UCR: ['Ancillary Function Unit Coach', 'w'],
  UK: ['Exception killer', 'm'],
  UNC: ['Office day Union UNC', 'w'],
  UO: ['Observation On Top Off', 'f'],
  UR: ['Reduce rest cabin with 2 hours', 'm'],
  US: ['Overruled planned limits', 'm'],
  UT: ['All exceptions regarding taxi and positioning', 'm'],
  UV: ['Flight 1 hour after standby', 'm'],
  V: ['On top off (no hours)', 'f'],
  V06: ['Weekend 24 hrs 0600-0600lt', 'o'],
  V14: ['Weekend 24 hrs 1400-1400 lt', 'o'],
  V22: ['Weekend 24 hrs 2200-2200 lt', 'o'],
  VBB: ['Ground training Preparation Training', 'w'],
  VBD: ['Ground training Preparation Training', 'w'],
  VC: ['CBM on own request', 'm'],
  VE1: ['Vacation Unit 1 0600-1400 lt', 'o'],
  VE2: ['Vacation Unit 2 1400-2200 lt', 'o'],
  VE3: ['Vacation Unit 3 2200-0600 lt', 'o'],
  VNC: ['Office day Union VNC', 'w'],
  VNF: ['Office day Union Flexible', 'w'],
  VS1: ['Vacation start 0600', 'o'],
  VS2: ['Vacation start 1400', 'o'],
  VS3: ['Vacation start 2200', 'o'],
  W00: ['Weekend 24 hrs 0000-0000 lt', 'o'],
  W32: ['Office Weekend 2200-2200 lt', 'o'],
  WAO: ['Wet Arbeids Ongeschiktheid (unfit to work by law)', 'l'],
  WF: ['Weekend Flexible', 'o'],
  WV1: ['Weekend Vacation 0600-1400 lt', 'o'],
  Y02: ['Airbus Standby 02:00 lt', 'w'],
  Y03: ['Airbus Standby 03:00 lt', 'w'],
  YA2: ['Airbus Standby subbase AMS', 'w'],
  ZB: ['Last Day of Illness', 'l'],
  ZI: ['Illness Cockpit', 'l'],
  ZIL: ['Illness Cabin', 'l'],
  ZW: ['Pregnancy Leave Cabin', 'l'],
};
/* Codes confirmed by the crew directly, plus members of a family the
   published list already establishes (S02 "Standby 02:00 lt" fixes the Sxx
   pattern; A06/A14 and WV1 fix theirs). Kept separate from the imported table
   so the provenance stays visible. SB* is deliberately NOT generalised: SBA is
   "Standby Amsterdam" and counts, while SBC is a call-out and does not. */
const CODES_EXTRA = {
  SBC: ['Standby call-out — not flight or duty time', 'l'],
  Z06: ['End of weekend 06:00 lt', 'o'],
  Z14: ['End of weekend 14:00 lt', 'o'],
  Z22: ['End of weekend 22:00 lt', 'o'],
  A22: ['Weekend 8 hrs 2200-0600 lt', 'o'],
  WV3: ['Weekend Vacation 2200-0600 lt', 'o'],
  S04: ['Standby 04:00 lt', 'w'], S06: ['Standby 06:00 lt', 'w'],
  S09: ['Standby 09:00 lt', 'w'], S10: ['Standby 10:00 lt', 'w'],
  S11: ['Standby 11:00 lt', 'w'], S13: ['Standby 13:00 lt', 'w'],
  S14: ['Standby 14:00 lt', 'w'], S15: ['Standby 15:00 lt', 'w'],
};
Object.assign(CODES, CODES_EXTRA);

const codeMeaning = c => (CODES[c] ? CODES[c][0] : null);
const codeKind    = c => (CODES[c] ? CODES[c][1] : null);

/* ── 4. roster parser ───────────────────────────────────────────────────── */
/* Tuned against Crew Roster Portal "Individual Roster" exports.
   Rows look like:
     28THU U,K HV5105 08:05 EIN 09:18 VLC 11:40 73H
            │   │      │    │   │     │   │     └ aircraft
            │   │      │    │   │     │   └ arrival (or check-out on the last leg)
            │   │      │    │   │     └ destination
            │   │      │    │   └ departure
            │   │      │    └ origin
            │   │      └ check-in
            │   └ activity (flight number, or a ground-duty code)
            └ qualifier flags
   The "Crew onboard" section then lists, per date + flight, everyone else aboard. */

const RE = {
  dayRow:   /^(\d{2})(MON|TUE|WED|THU|FRI|SAT|SUN)\b/,
  period:   /^(\d{2})([A-Z]{3})(\d{2})\s*-\s*(\d{2})([A-Z]{3})(\d{2})$/,
  /* Designator + 1-4 digits. The designator is two characters and may mix a
     letter with a digit — U2 is easyJet, so "U28882" is U2 flight 8882. Two
     digits is rejected so aircraft types (73H, 32N) can't match. At least two
     trailing digits are required because two letters + one digit is a
     ground-duty code here (VE1, FS1, WV1, CT8). */
  flightNo: /^(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])\d{2,4}[A-Z]?$/,
  crewFlightNo: /^(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])\d{1,4}[A-Z]?$/,
  time:     /^([01]\d|2[0-3]):([0-5]\d)$/,
  iata:     /^[A-Z]{3}$/,
  acType:   /^\d{2}[A-Z0-9]$/,
  /* DD-column qualifiers: V, P, D, U,K … and "L,4". Digits appear after the
     comma, so the character class cannot be letters-only or the whole row is
     read as a ground duty and its flight is lost. */
  flags:    /^[A-Z0-9]{1,2}(,[A-Z0-9]{1,2})*$/,
  crewRow:  /^(\d{2})([A-Z]{3})(\d{2})\s+([A-Z]{2}\d{2,4}[A-Z]?)\s+(.+)$/,
  noteRow:  /^(\d{2})([A-Z]{3})(\d{2})\s+(.+)$/,
  /* Owner banner: "<surname> <first name> <code> <staff no> <licences> <phone>",
     e.g. "Doe John ABC 12345 XXX;YY;ZZ 1234". The licence block may itself
     contain digits ("G4;AMS") and is sometimes absent altogether. */
  owner:    /^(.{3,40}?)\s+([A-Z]{2,3})\s+(\d{4,6})(?:\s+[A-Z0-9]{1,4};|\s*$)/,
  ownerAlt: /^(\d{4,6})([A-Z]{2,3})(.{3,40}?)\s+\d{3,5}[A-Z]{1,3};/,
  personSplit: /^[A-Za-z]?[a-z]?\.$/,
};

const SECTION = {
  'Crew onboard': 'crew',
  'Hotels': 'hotel',
  'Day Notes': 'daynote',
  'Activity Notes': 'actnote',
  'Activity related information': 'info',
};

function isChrome(s) {
  return /^Individual Roster/.test(s)
      || /^Page \d+ of/.test(s)
      || /^Crew Roster Portal/.test(s)
      || /^\d+\.\d+\.\d+(\.\d+)?$/.test(s)
      || /^\d{2}[A-Z]{3}\d{2}\s+\d{2}:\d{2}$/.test(s)
      || /^[A-Z]{3}-[A-Z0-9]{2,4}(\s+\S+)?$/.test(s)  // "EIN-PU 0", "AMS-CA2 UTC", "AMS-PU"
      || /^C\/I\b/.test(s)                            // "C/I ATD ATA LE" and 2013/14's "C/I LE"
      || /^Date\s+\S+\s+Activity/.test(s)
      || /^(ATA|Rq\s*AC|RqAC)/.test(s);
}

const normKey = s => s.toLowerCase().replace(/\s+/g, ' ').replace(/[^a-z0-9. ']/g, '').trim();

/* The two halves of a roster don't always pad a flight number the same way:
   the operating row prints HV097 where the crew list prints HV97. They are the
   same flight, so every comparison — joining crew to legs, and deciding
   whether a leg is already stored — happens on the unpadded form. What the
   roster printed is kept for display. */
const flightKey = n => {
  /* Mixed designators (U2, 4U) are tried first so the zero-stripping happens
     after the whole designator, not in the middle of it. */
  const m = /^([A-Z]\d|\d[A-Z]|[A-Z]{2,3}|[A-Z])0*(\d+)([A-Z]?)$/.exec(String(n || '').toUpperCase());
  return m ? m[1] + m[2] + m[3] : String(n || '').toUpperCase();
};

/** "R. van der Weijden C. Tuin (U,K)" -> [{name, tags}] */
function splitCrewNames(str) {
  const out = [];
  let cur = null;
  for (const tok of str.split(/\s+/)) {
    if (!tok) continue;
    if (RE.personSplit.test(tok) && !/^(e\.v\.|ev\.)$/i.test(tok)) { if (cur) out.push(cur); cur = [tok]; }
    else if (!cur) cur = [tok];
    else cur.push(tok);
  }
  if (cur) out.push(cur);
  return out.map(parts => {
    const raw  = parts.join(' ');
    const tags = (raw.match(/\(([^)]*)\)/g) || []).map(t => t.slice(1, -1));
    const name = raw.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    return { name, tags: tags.join(',').split(',').filter(Boolean) };
  }).filter(p => p.name && p.name !== '.');
}

function parseDayRow(rest) {
  const toks = rest.split(/\s+/).filter(Boolean);
  let i = 0;
  const flags = [];
  /* Leading tokens are DD-column qualifiers ("V", "P", "D", "U,K", "L,4"), but
     a bare two-letter token can instead BE the activity ("FA AMS 08:00 …").
     A comma group or a single letter is never an activity — no roster code in
     any year is one character — so those are taken as qualifiers outright.
     Only the two-character case needs the look-ahead, and even that cannot
     lean on "the next token is an airport": TAX, PIC and CUR are duty codes
     that are also real IATA codes, which is what made "L TAX 17:00 GRQ …"
     parse as activity L departing Taxco. */
  while (i < toks.length && RE.flags.test(toks[i])) {
    const tok = toks[i], nxt = toks[i + 1], nxt2 = toks[i + 2];
    if (!nxt) break;
    if (!(tok.includes(',') || tok.length === 1)) {
      if (RE.time.test(nxt)) break;
      if (RE.iata.test(nxt) && AIRPORTS[nxt] && nxt2 && RE.time.test(nxt2)) break;
    }
    flags.push(tok); i++;
  }
  if (i >= toks.length) return null;
  const activity = toks[i++];

  const pairs = []; let ci = null, co = null, ac = null; const notes = [];
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (RE.time.test(t)) {
      if (!pairs.length) ci = ci || t;
      else if (pairs[pairs.length - 1].t == null) pairs[pairs.length - 1].t = t;
      else co = t;
    } else if (RE.acType.test(t)) ac = t;
    else if (RE.iata.test(t)) pairs.push({ ap: t, t: null });
    else notes.push(t);
  }
  return { flags: flags.join(',').split(',').filter(Boolean), activity, pairs, ci, co, ac, notes };
}

/**
 * @param {string[]} lines  visual lines, top-to-bottom, in reading order
 * @returns {{owner, ownerKey, period, flights, duties, warnings, crewRows}}
 */
function parseRoster(lines) {
  const res = {
    owner: null, ownerKey: null, period: null,
    flights: [], duties: [], people: new Map(),
    dayNotes: new Map(), hotels: [], warnings: [], crewRows: 0,
  };
  let cursor = null, hardEnd = null, mode = 'roster', lastCrewRow = null, openLeg = null;

  /* A flight number is two letters and up to four digits. Two letters with a
     single digit is not accepted by shape, because in these rosters that is a
     ground-duty code (VE1, VE2, VE3, FS1, WV1, CT8 …) and treating those as
     flights would invent sectors. The "Crew onboard" section names flights
     unambiguously, so anything listed there is trusted whatever its shape. */
  const knownFlights = new Set();
  {
    let inCrew = false;
    for (const raw of lines) {
      const s = raw.replace(/\s+/g, ' ').trim();
      if (SECTION[s]) { inCrew = SECTION[s] === 'crew'; continue; }
      if (!inCrew) continue;
      const m = /^\d{2}[A-Z]{3}\d{2}\s+(\S+)\s/.exec(s);
      if (m && RE.crewFlightNo.test(m[1])) knownFlights.add(flightKey(m[1]));
    }
  }
  const isFlightNo = a => RE.flightNo.test(a) || knownFlights.has(flightKey(a));

  const noteDate = (dd, mmm, yy) => {
    const m = monthIndex(mmm);
    return m < 0 ? null : iso(utc(2000 + +yy, m, +dd));
  };
  const addPerson = (name, tags) => {
    const key = normKey(name);
    if (!key) return null;
    const p = res.people.get(key) || { key, name, tags: new Set() };
    if (name.length > p.name.length) p.name = name;      // prefer the fuller spelling
    (tags || []).forEach(t => p.tags.add(t));
    res.people.set(key, p);
    return key;
  };

  for (const raw of lines) {
    const s = raw.replace(/\s+/g, ' ').trim();
    if (!s) continue;

    if (SECTION[s]) { mode = SECTION[s]; lastCrewRow = null; continue; }

    const per = RE.period.exec(s);
    if (per) {
      const mA = monthIndex(per[2]), mB = monthIndex(per[5]);
      if (mA < 0 || mB < 0) { res.warnings.push(`Unrecognised month in the reporting period "${s}".`); continue; }
      const a = utc(2000 + +per[3], mA, +per[1]);
      const b = utc(2000 + +per[6], mB, +per[4]);
      if (!res.period) { res.period = [iso(a), iso(b)]; cursor = a; hardEnd = addDays(b, 40); }
      continue;
    }
    /* The owner banner repeats on every page — always consume it, otherwise the
       later copies get parsed as ground duties. */
    const o = RE.owner.exec(s) || RE.ownerAlt.exec(s);
    if (o) {
      if (!res.owner) {
        res.owner = (RE.owner.test(s) ? o[1] : o[3]).trim();
        res.ownerKey = normKey(res.owner);
        res.people.set(res.ownerKey, { key: res.ownerKey, name: res.owner, tags: new Set(), isOwner: true });
      }
      continue;
    }
    if (isChrome(s)) continue;

    /* ---- crew-composition section ---- */
    if (mode === 'crew') {
      const m = RE.crewRow.exec(s);
      if (m) {
        const date = noteDate(m[1], m[2], m[3]);
        if (!date) continue;
        lastCrewRow = { date, flightNo: m[4], names: splitCrewNames(m[5]) };
        res.crewRows++;
        (res.crewByFlight ||= new Map()).set(date + '|' + flightKey(m[4]), lastCrewRow.names);
      } else if (lastCrewRow) {                       // wrapped continuation line
        const extra = splitCrewNames(s);
        lastCrewRow.names.push(...extra);
        res.crewByFlight.set(lastCrewRow.date + '|' + flightKey(lastCrewRow.flightNo), lastCrewRow.names);
      }
      continue;
    }
    if (mode === 'daynote' || mode === 'actnote') {
      const m = RE.noteRow.exec(s);
      if (m) { const d = noteDate(m[1], m[2], m[3]); if (d) res.dayNotes.set(d, (res.dayNotes.get(d) ? res.dayNotes.get(d) + ' · ' : '') + m[4]); }
      continue;
    }
    if (mode === 'hotel') {
      const m = /^(\d{2})([A-Z]{3})(\d{2})\s*-\s*(\d{2})([A-Z]{3})(\d{2})\s+(.+)$/.exec(s);
      if (m) { const d = noteDate(m[1], m[2], m[3]); const to = noteDate(m[4], m[5], m[6]);
        if (d && to) res.hotels.push({ date: d, to, text: m[7], more: 0 }); }
      else if (/^\d{2}[A-Z]{3}\d{2}\b/.test(s)) res.hotelMiss = true;
      else if (res.hotels.length && res.hotels.at(-1).more++ < 3) res.hotels.at(-1).text += ' ' + s;   // wrapped line
      continue;
    }
    if (mode !== 'roster') continue;

    /* ---- roster rows ---- */
    let body = s;
    const dm = RE.dayRow.exec(s);
    if (dm) {
      if (!cursor) { res.warnings.push('Roster rows appear before the reporting period was found.'); continue; }
      const dd = +dm[1], wd = WEEKDAY[dm[2]];
      let found = null;
      for (let k = 0; k < 400; k++) {
        const d = addDays(cursor, k);
        if (d.getUTCDate() === dd && d.getUTCDay() === wd) { found = d; break; }
      }
      if (!found || found > hardEnd) { res.warnings.push(`Could not place date "${dm[0]}".`); continue; }
      cursor = found;
      body = s.slice(dm[0].length).trim();
      /* openLeg deliberately survives a date change: a leg that lands after
         midnight is printed as the first row of the following day. */
    }
    if (!cursor || !body) continue;

    const row = parseDayRow(body);
    if (!row) continue;
    const date = iso(cursor);

    if (isFlightNo(row.activity)) {
      /* A leg printed across midnight is continued on the next roster row.
         Which columns carry over depends on where midnight falls:
           STA over  — C/I, Orig and STD on the first row, Dest and STA after
           STD over  — only C/I and Orig on the first row, because the aircraft
                       does not go off blocks until the following day
         In the second shape the continuation row leads with the STD, which the
         positional reader books as a check-in because no airport has been seen
         yet. A continuation row cannot have a check-in of its own — the crew
         reported on the opening row — so that time is the departure, and it is
         dated to the row it was printed on. */
      if (row.pairs.length === 1 && openLeg && flightKey(openLeg.flightNo) === flightKey(row.activity) && !openLeg.to) {
        if (openLeg.dep == null && row.ci) { openLeg.dep = row.ci; openLeg.depDate = date; }
        openLeg.to = row.pairs[0].ap; openLeg.arr = row.pairs[0].t;
        openLeg.arrDate = date; openLeg.co = row.co || openLeg.co;
        if (openLeg.arr && openLeg.dep && openLeg.arr < openLeg.dep)
          openLeg.arrDate = iso(addDays(parseIso(openLeg.depDate || openLeg.date), 1));
        openLeg = null; continue;
      }
      const from = row.pairs[0] ? row.pairs[0].ap : null;
      const to   = row.pairs[1] ? row.pairs[1].ap : null;
      if (!from) continue;
      const f = {
        date, flightNo: row.activity, from, to,
        dep: row.pairs[0] ? row.pairs[0].t : null,
        arr: row.pairs[1] ? row.pairs[1].t : null,
        arrDate: date, ci: row.ci, co: row.co, ac: row.ac,
        tags: [...row.flags, ...row.notes.filter(n => /^[A-Z]/.test(n))],
        passive: row.flags.includes('P') || row.notes.includes('P'),
      };
      if (f.arr && f.dep && f.arr < f.dep) f.arrDate = iso(addDays(cursor, 1));
      res.flights.push(f);
      openLeg = to ? null : f;
    } else {
      /* A real duty always names a place or a time. A row with neither is page
         furniture this parser doesn't recognise — a header line, a footer, a
         version string. Skipping it matters beyond tidiness: a leg that lands
         after midnight is held open across the page break waiting for its
         arrival row, and treating stray chrome as a duty would close it and
         split the leg in two. */
      if (!row.pairs.length && !row.ci && !row.co) continue;
      const from = row.pairs[0] ? row.pairs[0].ap : null;
      res.duties.push({
        date, code: row.activity, from,
        to: row.pairs[1] ? row.pairs[1].ap : null,
        start: row.pairs[0] ? row.pairs[0].t : row.ci,
        end: row.pairs[1] ? row.pairs[1].t : row.co,
        ci: row.ci, co: row.co,
      });
      openLeg = null;
    }
  }

  if (res.hotelMiss) res.warnings.push('Some lines in the Hotels section could not be read.');

  /* attach crew composition + day notes to the legs */
  const byFlight = res.crewByFlight || new Map();
  for (const f of res.flights) {
    /* A leg that lands after midnight is filed under the day it departed, but
       the crew list may reference the day it arrived. Fall back to the arrival
       date — only when the departure date found nothing, and still keyed on the
       flight number, so it cannot borrow another day's crew. */
    const fk = flightKey(f.flightNo);
    const names = byFlight.get(f.date + '|' + fk)
      || (f.arrDate && f.arrDate !== f.date ? byFlight.get(f.arrDate + '|' + fk) : null)
      || [];
    const keys = [];
    for (const p of names) { const k = addPerson(p.name, p.tags); if (k) keys.push(k); }
    if (res.ownerKey) keys.unshift(res.ownerKey);
    f.crew = [...new Set(keys)];
    f.note = res.dayNotes.get(f.date) || null;
  }
  for (const d of res.duties) { d.owner = res.ownerKey; d.note = res.dayNotes.get(d.date) || null; }

  if (!res.flights.length) res.warnings.push('No flight legs were recognised in this file.');
  return res;
}

/* ── 5. file readers ────────────────────────────────────────────────────── */

let pdfjsReady = null;
function loadPdfJs() {
  if (pdfjsReady) return pdfjsReady;
  pdfjsReady = (async () => {
    await new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'vendor/pdf.min.js';
      s.onload = res;
      s.onerror = () => rej(new Error('Could not load vendor/pdf.min.js'));
      document.head.appendChild(s);
    });
    const lib = window.pdfjsLib;
    if (!lib) throw new Error('pdf.js failed to initialise');
    /* Hand pdf.js the worker as a blob URL rather than a path: some embedded
       WebViews never resolve a worker fetched by URL, and this also keeps the
       worker on the same origin when the app is opened from a home screen. */
    try {
      const src = await fetch('vendor/pdf.worker.min.js').then(r => {
        if (!r.ok) throw new Error('worker HTTP ' + r.status);
        return r.text();
      });
      lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    } catch (err) {
      console.warn('[pdf] falling back to worker path', err);
      lib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
    }
    return lib;
  })();
  return pdfjsReady;
}

/* One worker for the whole session. Spawning a worker per document exhausts the
   browser's dedicated-worker budget when several rosters are imported at once,
   and new documents then stall silently. */
let pdfWorker = null;
async function getPdfWorker() {
  const lib = await loadPdfJs();
  if (!pdfWorker || pdfWorker.destroyed) pdfWorker = new lib.PDFWorker({ name: 'roster-atlas' });
  return { lib, worker: pdfWorker };
}

/** Rebuild visual lines from a PDF's text layer: group by baseline, sort by x. */
async function pdfToLines(file, onProgress) {
  const { lib, worker } = await getPdfWorker();
  const buf = await file.arrayBuffer();
  const doc = await lib.getDocument({ data: new Uint8Array(buf), worker, isEvalSupported: false }).promise;
  const lines = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const rows = new Map();
      for (const it of tc.items) {
        if (!it.str || !it.str.trim()) continue;
        const y = Math.round(it.transform[5] * 2) / 2;
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push([it.transform[4], it.str]);
      }
      for (const y of [...rows.keys()].sort((a, b) => b - a)) {
        const line = rows.get(y).sort((a, b) => a[0] - b[0]).map(x => x[1]).join(' ').replace(/\s+/g, ' ').trim();
        if (line) lines.push(line);
      }
      page.cleanup();
      onProgress && onProgress(p / doc.numPages);
    }
  } finally {
    await doc.destroy();      // frees the document; the shared worker stays up
  }
  return lines;
}

const readText = file => new Promise((res, rej) => {
  const fr = new FileReader();
  fr.onload  = () => res(String(fr.result));
  fr.onerror = () => rej(fr.error);
  fr.readAsText(file);
});

/* One leg in the TXT export: "2026-05-01 08:00-10:20 HV5105 EIN->VLC 73H 1400km pax" */
const TXT_LEG = /^(\d{4}-\d{2}-\d{2}) ([\d:]{5}|--:--)-([\d:]{5}|--:--) (\S+) ([A-Z]{3})->([A-Z]{3})(?: (?!\d+km)(?!pax)(\S+))?(?: \d+km)?( pax)?$/;

/** Tables, and this app's own CSV, HTML and TXT exports: date,flightNo,from,to,dep,arr,crew(;-separated) */
function parseTabular(text, filename) {
  const t = text.trim();
  /* Column names are matched in lower case, whatever wrote the file. */
  const lower = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
  let rows;
  if (t.startsWith('{') || t.startsWith('[')) {
    const j = JSON.parse(t);
    rows = (Array.isArray(j) ? j : (j.flights || [])).map(lower);
  } else if (/^<|<table[\s>]/i.test(t)) {              // this app's own HTML export
    const trs = [...new DOMParser().parseFromString(t, 'text/html').querySelectorAll('tr')];
    const cells = tr => [...tr.children].map(c => c.textContent.trim());
    const head = trs.length ? cells(trs[0]) : [];
    rows = trs.slice(1).map(tr => lower(Object.fromEntries(cells(tr).map((c, i) => [head[i] || i, c]))));
  } else if (TXT_LEG.test(t.split(/\r?\n/)[0])) {      // this app's own TXT export
    rows = [];
    for (const l of t.split(/\r?\n/)) {
      const m = TXT_LEG.exec(l), c = /^\s+(crew|owner): (.+)$/.exec(l);
      if (m) rows.push({ date: m[1], dep: m[2], arr: m[3], flightno: m[4], from: m[5], to: m[6], ac: m[7], passive: m[8] ? 'true' : '' });
      else if (c && rows.length) rows[rows.length - 1][c[1]] = c[2];
    }
  } else {
    const first = t.split(/\r?\n/)[0];
    const delim = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
    const all = parseCsvRows(t, delim);
    const head = (all[0] || []).map(h => h.trim());
    rows = all.slice(1).map(c => lower(Object.fromEntries(head.map((h, i) => [h, (c[i] || '').trim()]))));
  }
  const pick = (o, ...names) => { for (const n of names) if (o[n] != null && o[n] !== '') return o[n]; return null; };
  const out = { owner: null, ownerKey: null, period: null, flights: [], duties: [], people: new Map(), warnings: [], crewRows: 0, dayNotes: new Map(), hotels: [] };
  for (const r of rows) {
    const date = String(pick(r, 'date', 'day', 'datum') || '').slice(0, 10);
    const from = String(pick(r, 'from', 'orig', 'origin', 'dep_ap') || '').toUpperCase();
    const to   = String(pick(r, 'to', 'dest', 'destination', 'arr_ap') || '').toUpperCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !RE.iata.test(from) || !RE.iata.test(to)) continue;
    const crewRaw = pick(r, 'crew', 'crewmembers', 'bemanning') || '';
    const names = Array.isArray(crewRaw) ? crewRaw : String(crewRaw).split(/[;|]/);
    const keys = [], owners = [];
    for (const n of String(pick(r, 'owner') || '').split(';').map(x => x.trim()).filter(Boolean)) {
      const k = normKey(n);
      out.people.set(k, { key: k, name: n, tags: new Set(), isOwner: true });
      owners.push(k);
    }
    for (const n of names.map(x => String(x).trim()).filter(Boolean)) {
      const k = normKey(n);
      if (!out.people.has(k)) out.people.set(k, { key: k, name: n, tags: new Set() });
      keys.push(k);
    }
    const time = (...n) => { const v = pick(r, ...n); return RE.time.test(v) ? v : null; };
    const day  = (...n) => { const v = pick(r, ...n); return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };
    const dep = time('dep', 'std', 'departure'), arr = time('arr', 'sta', 'arrival');
    const depDate = day('depdate');
    out.flights.push({
      date, ...(depDate ? { depDate } : {}), owners,
      arrDate: day('arrdate') || (dep && arr && arr < dep ? iso(addDays(parseIso(depDate || date), 1)) : date), flightNo: String(pick(r, 'flightno', 'flight', 'flight_no', 'vlucht') || 'N/A').toUpperCase(),
      from, to, dep, arr,
      ci: pick(r, 'ci', 'checkin'), co: pick(r, 'co', 'checkout'), ac: pick(r, 'ac', 'aircraft'),
      tags: [], passive: String(pick(r, 'passive') || '').toLowerCase() === 'true', crew: [...new Set(keys)], note: null,
    });
  }
  if (!out.flights.length) out.warnings.push(`No usable rows found in ${filename}.`);
  return out;
}

/* ── 6. import pipeline (parse → normalise → dedupe → store) ────────────── */

const flightId = f => `${f.date}|${flightKey(f.flightNo)}|${f.from}|${f.to || '???'}`;
const dutyId   = d => `${d.owner || '?'}|${d.date}|${d.code}|${d.from || ''}|${d.start || ''}`;
const routeKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

async function importFiles(fileList) {
  const log = $('#importLog');
  log.hidden = false;
  const line = (cls, html) => { const p = el('div', cls); p.innerHTML = html; log.appendChild(p); return p; };

  const [existingFlights, existingDuties, existingPeople] = await Promise.all(
    ['flights', 'duties', 'people'].map(getAll));
  const fMap = new Map(existingFlights.map(f => [f.id, f]));
  const dMap = new Map(existingDuties.map(d => [d.id, d]));
  const pMap = new Map(existingPeople.map(p => [p.key, p]));

  const hMap = new Map((await metaGet('hotels', [])).map(h => [h.id, h]));

  let totalNew = 0, totalMerged = 0, totalHotels = 0;
  const sources = [];

  for (const file of fileList) {
    const head = line('', `<b>${esc(file.name)}</b> — reading…`);
    const bar  = el('div', 'progress'); const barIn = el('i'); bar.appendChild(barIn); head.appendChild(bar);
    try {
      let parsed;
      if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
        const lines = await pdfToLines(file, p => { barIn.style.width = (p * 100).toFixed(0) + '%'; });
        parsed = parseRoster(lines);
      } else {
        const text = await readText(file);
        barIn.style.width = '100%';
        parsed = /<table[\s>]/i.test(text) || TXT_LEG.test(text.split(/\r?\n/)[0])
          ? parseTabular(text, file.name)
          : /^\s*[[{]/.test(text) || /[,;]/.test(text.split('\n')[0] || '')
          ? (/^\s*[[{]/.test(text) || /(^|[,;])\s*"?(from|orig|origin)"?\s*([,;]|$)/i.test(text.split('\n')[0] || '')
              ? parseTabular(text, file.name)
              : parseRoster(text.split(/\r?\n/)))
          : parseRoster(text.split(/\r?\n/));
        if (!parsed.flights.length && !/^\s*[[{]/.test(text)) {
          const alt = parseTabular(text, file.name);
          if (alt.flights.length) parsed = alt;
        }
      }

      /* people */
      for (const p of parsed.people.values()) {
        const prev = pMap.get(p.key);
        pMap.set(p.key, {
          key: p.key,
          name: prev && prev.name.length > p.name.length ? prev.name : p.name,
          isOwner: !!(p.isOwner || (prev && prev.isOwner)),
          tags: [...new Set([...(prev ? prev.tags || [] : []), ...p.tags])],
        });
      }

      /* flights — merge on identity, union the crew lists */
      let neu = 0, merged = 0, unknown = new Set();
      for (const f of parsed.flights) {
        const id = flightId(f);
        const rec = fMap.get(id);
        [f.from, f.to].forEach(c => { if (c && !AIRPORTS[c]) unknown.add(c); });
        const km = (f.from && f.to && apPos(f.from) && apPos(f.to)) ? haversine(apPos(f.from), apPos(f.to)) : null;
        if (rec) {
          rec.crew    = [...new Set([...(rec.crew || []), ...(f.crew || [])])];
          rec.sources = [...new Set([...(rec.sources || []), file.name])];
          rec.owners  = [...new Set([...(rec.owners || []), ...(parsed.ownerKey ? [parsed.ownerKey] : f.owners || [])])];
          rec.note    = rec.note || f.note;
          merged++;
        } else {
          fMap.set(id, {
            ...f, id, km,
            route: (f.from && f.to) ? routeKey(f.from, f.to) : null,
            owners: parsed.ownerKey ? [parsed.ownerKey] : f.owners || [],
            sources: [file.name],
          });
          neu++;
        }
      }
      let dNew = 0;
      for (const d of parsed.duties) {
        const id = dutyId(d);
        if (dMap.has(id)) {
          const r = dMap.get(id);
          r.sources = [...new Set([...(r.sources || []), file.name])];
        } else { dMap.set(id, { ...d, id, owners: d.owner ? [d.owner] : [], sources: [file.name] }); dNew++; }
      }
      /* One stay per roster owner and pair of dates; the latest import wins. */
      let hNew = 0;
      for (const { date, to, text } of parsed.hotels) {
        const id = `${parsed.ownerKey || '?'}|${date}|${to}`;
        if (!hMap.has(id)) hNew++;
        hMap.set(id, { id, owner: parsed.ownerKey || null, date, to, text });
      }
      totalNew += neu; totalMerged += merged; totalHotels += hNew;

      sources.push({
        id: `${file.name}|${file.size}`, name: file.name, size: file.size,
        imported: Date.now(), owner: parsed.owner || null,
        period: parsed.period ? parsed.period.join(' → ') : null,
        flights: parsed.flights.length, duties: parsed.duties.length, crewRows: parsed.crewRows,
      });

      bar.remove();
      /* Whose roster and which period first, then what came out of it. Only
         genuine problems are reported: a resolved closed airport is the parser
         working, not something to act on. */
      head.innerHTML = `<b>${esc(file.name)}</b>` +
        (parsed.owner
          ? `<br>Roster of <b>${esc(parsed.owner)}</b>${parsed.period ? ` · ${esc(fmtDMY(parsed.period[0]))} → ${esc(fmtDMY(parsed.period[1]))}` : ''}`
          : '') +
        `<br><span class="ok">${fmtInt(neu)} new leg${neu === 1 ? '' : 's'}</span>` +
        ` · ${fmtInt(dNew)} ground dut${dNew === 1 ? 'y' : 'ies'}` +
        (hNew ? ` · ${fmtInt(hNew)} hotel stay${hNew === 1 ? '' : 's'}` : '') +
        (merged ? ` · ${fmtInt(merged)} already known` : '') +
        (parsed.crewRows ? `<br>${fmtInt(parsed.crewRows)} crew-composition rows → ${fmtInt(parsed.people.size)} people` : '');
      head.dataset.file = file.name;                       // so note matches can be added below
      if (unknown.size) head.innerHTML += `<br><span class="warn">⚠ Not in the airport table, so not mapped: ${[...unknown].join(', ')}</span>`;
      for (const w of parsed.warnings.slice(0, 4)) head.innerHTML += `<br><span class="warn">⚠ ${esc(w)}</span>`;
    } catch (err) {
      bar.remove();
      head.innerHTML = `<b>${esc(file.name)}</b><br><span class="err">✗ ${esc(err.message || String(err))}</span>`;
      console.error(err);
    }
  }

  await putAll('people', [...pMap.values()]);
  await putAll('flights', [...fMap.values()]);
  await putAll('duties', [...dMap.values()]);
  await putAll('sources', sources);
  if (hMap.size) await metaSet('hotels', [...hMap.values()]);

  await loadData();

  /* A note imported before its roster had nothing to attach to. Now that these
     activities exist, look at everything still unlinked and match what fits. */
  const relinked = await applyRelink();
  const blocks = [...log.querySelectorAll('[data-file]')].filter(x => !x.dataset.done);
  blocks.forEach(x => { x.dataset.done = '1'; });
  if (relinked.linked) {
    /* With one roster in hand the matches belong to it. With several there is
       no honest way to attribute them, so they are stated once. */
    const note = `<br><span class="ok">${fmtInt(relinked.linked)} match${relinked.linked === 1 ? '' : 'es'} with Notes</span>`;
    if (blocks.length === 1) blocks[0].innerHTML += note;
    else line('', note.replace('<br>', ''));
  }
  if (blocks.length > 1) {
    line('', `<b>${fmtInt(totalNew)} new leg${totalNew === 1 ? '' : 's'}</b> across ${fmtInt(blocks.length)} rosters` +
      (totalMerged ? `, ${fmtInt(totalMerged)} already known` : '') + '.');
  }

  refreshAll();
  toast(totalNew
    ? `${fmtInt(totalNew)} flights imported${relinked.linked ? ` · ${fmtInt(relinked.linked)} notes linked` : ''}`
    : totalHotels ? `${fmtInt(totalHotels)} hotel stay${totalHotels === 1 ? '' : 's'} added`
    : 'Nothing new — already up to date');
}

/* ── 7. in-memory state ─────────────────────────────────────────────────── */

const S = {
  flights: [], duties: [], people: new Map(), sources: [], aliases: {}, notes: [],
  filter: { from: null, to: null, crew: [], passive: true },
  overlap: { crew: [], from: null, to: null },
  view: 'map', selectedRoute: null, tiles: false, labels: true,
  mapYears: null,               // [from, to] on the map's year bar; null: every year
  yearMode: 'range',            // or 'one'
  localTime: false,             // station time instead of the roster's UTC
  hotels: [], hotelDays: new Map(),   // stays, and date -> stays covering that night
  routeSort: 'count', flightLimit: 200, hoursMode: 'month', flightKind: 'flights',
  codeOverrides: {},            // code -> true/false, only where the user disagrees
};

const alias = k => S.aliases[k] || k;
const personName = k => { const p = S.people.get(alias(k)); return p ? p.name : k; };
const isOwner = k => { const p = S.people.get(alias(k)); return !!(p && p.isOwner); };

/** Legs stored before flight numbers were unpadded still carry the old id, so
 *  re-importing would file HV097 and HV97 as two flights. Re-key them once,
 *  merging into the canonical record where one already exists. */
async function rekeyPaddedFlights(list) {
  const byId = new Map(list.map(x => [x.id, x]));
  const drop = [];
  for (const x of list) {
    const want = flightId(x);
    if (want === x.id) continue;
    const tgt = byId.get(want);
    if (tgt && tgt !== x) {
      tgt.crew    = [...new Set([...(tgt.crew || []), ...(x.crew || [])])];
      tgt.owners  = [...new Set([...(tgt.owners || []), ...(x.owners || [])])];
      tgt.sources = [...new Set([...(tgt.sources || []), ...(x.sources || [])])];
      tgt.note    = tgt.note || x.note;
    } else {
      byId.set(want, { ...x, id: want });
    }
    byId.delete(x.id);
    drop.push(x.id);
  }
  if (!drop.length) return list;
  const t = tx(['flights'], 'readwrite'), os = t.objectStore('flights');
  drop.forEach(id => os.delete(id));
  [...byId.values()].forEach(r => os.put(r));
  await idbDone(t);
  console.info(`[transavia-roster] re-keyed ${drop.length} leg(s) onto unpadded flight numbers`);
  return [...byId.values()];
}

async function loadData() {
  let [f, d, p, s] = await Promise.all([getAll('flights'), getAll('duties'), getAll('people'), getAll('sources')]);
  f = await rekeyPaddedFlights(f);
  S.aliases = await metaGet('aliases', {});
  S.people = new Map();
  for (const x of p) if (!S.aliases[x.key]) S.people.set(x.key, x);
  S.flights = f.map(x => ({ ...x, crew: [...new Set((x.crew || []).map(alias))] }))
               .sort((a, b) => (a.date === b.date ? (a.dep || '').localeCompare(b.dep || '') : a.date.localeCompare(b.date)));
  S.duties = d.sort((a, b) => a.date.localeCompare(b.date));
  S.sources = s.sort((a, b) => b.imported - a.imported);

  /* Legs imported against an older airport table may have no route/distance —
     a retired code like TXL used to resolve to nothing. Backfill them now that
     the table knows about closed airports, and persist so it happens once. */
  const healed = [];
  for (const x of S.flights) {
    if (!x.from || !x.to || x.from === x.to) continue;
    if (!apPos(x.from) || !apPos(x.to)) continue;
    const route = routeKey(x.from, x.to);
    const km = haversine(apPos(x.from), apPos(x.to));
    if (x.route !== route || x.km !== km) { x.route = route; x.km = km; healed.push(x); }
  }
  if (healed.length) {
    await putAll('flights', healed);
    console.info(`[transavia-roster] backfilled route/distance on ${healed.length} leg(s)`);
  }

  await loadNotes();

  S.hotels = await metaGet('hotels', []);
  S.hotelDays = new Map();
  for (const h of S.hotels) {
    let d = h.date;                                  // every night, not the morning of leaving
    for (let i = 0; i < 60 && (i === 0 || d < h.to); i++) {
      if (!S.hotelDays.has(d)) S.hotelDays.set(d, []);
      S.hotelDays.get(d).push(h);
      d = iso(addDays(parseIso(d), 1));
    }
  }

  const saved = await metaGet('ui', null);
  if (saved) { S.tiles = !!saved.tiles; S.labels = saved.labels !== false; S.localTime = !!saved.localTime; }
  /* Older builds stored a flat list of excluded codes. Carry those choices
     forward as explicit overrides — but only where they still say something
     the published classification doesn't already, so the list doesn't fossilise
     guesses that the code dictionary now answers properly. */
  const savedOverrides = await metaGet('codeOverrides', null);
  if (savedOverrides) {
    S.codeOverrides = savedOverrides;
  } else {
    S.codeOverrides = {};
    for (const c of (await metaGet('excludedCodes', [])))
      if (!['o', 'l', 'r'].includes(codeKind(c))) S.codeOverrides[c] = false;
    await metaSet('codeOverrides', S.codeOverrides);
  }
}
const saveUi = () => metaSet('ui', { tiles: S.tiles, labels: S.labels, localTime: S.localTime });

/* ── 8. filtering & aggregation ─────────────────────────────────────────── */

function inRange(date, from, to) {
  return (!from || date >= from) && (!to || date <= to);
}
function filtered() {
  const { from, to, crew, passive } = S.filter;
  return S.flights.filter(f =>
    inRange(f.date, from, to) &&
    (passive || !f.passive) &&
    (!crew.length || crew.every(k => f.crew.includes(k))));
}
const filteredDuties = () => S.duties.filter(d => inRange(d.date, S.filter.from, S.filter.to));

/** Aggregate legs into undirected routes. */
function aggregateRoutes(list) {
  const map = new Map();
  for (const f of list) {
    /* Air-turnbacks (EIN→EIN) are real legs but not a drawable route. */
    if (!f.route || f.from === f.to || !apPos(f.from) || !apPos(f.to)) continue;
    let r = map.get(f.route);
    if (!r) {
      const [a, b] = f.route.split('-');
      r = { key: f.route, a, b, count: 0, first: f.date, last: f.date, km: haversine(apPos(a), apPos(b)),
            crew: new Set(), dirs: new Map(), flights: [] };
      map.set(f.route, r);
    }
    r.count++;
    if (f.date < r.first) r.first = f.date;
    if (f.date > r.last)  r.last = f.date;
    r.dirs.set(`${f.from}→${f.to}`, (r.dirs.get(`${f.from}→${f.to}`) || 0) + 1);
    f.crew.forEach(k => r.crew.add(k));
    r.flights.push(f);
  }
  return [...map.values()];
}

function aggregateAirports(list) {
  const map = new Map();
  const bump = (code, isDest, f) => {
    if (!code || !apPos(code)) return;
    let a = map.get(code);
    if (!a) { a = { code, visits: 0, dep: 0, arr: 0, first: f.date, last: f.date, partners: new Set() }; map.set(code, a); }
    a.visits++; isDest ? a.arr++ : a.dep++;
    if (f.date < a.first) a.first = f.date;
    if (f.date > a.last)  a.last = f.date;
    a.partners.add(isDest ? f.from : f.to);
  };
  for (const f of list) { bump(f.from, false, f); bump(f.to, true, f); }
  return [...map.values()];
}

function summarise(list) {
  const routes = aggregateRoutes(list);
  const aps = new Set(), countries = new Set();
  let km = 0;
  for (const f of list) {
    if (f.from) { aps.add(f.from); const c = apCountry(f.from); if (c) countries.add(c); }
    if (f.to)   { aps.add(f.to);   const c = apCountry(f.to);   if (c) countries.add(c); }
    km += f.km || 0;
  }
  return { legs: list.length, routes: routes.length, airports: aps.size, countries: countries.size, km };
}

const statTiles = pairs => pairs.map(([v, l]) =>
  `<div class="stat"><b>${v}</b><span>${esc(l)}</span></div>`).join('');

/* ── 8b. duty days & block hours ────────────────────────────────────────── */
/* A duty day is every leg and ground duty carrying the same roster date — a
   report at 22:00 landing at 02:00 stays one duty. Report/off-duty come from
   the check-in of the first item and the check-out of the last; block time is
   the sum of the legs' off-blocks → on-blocks. */

function itemBounds(x) {
  const isLeg = !!x.flightNo;
  const startT = x.ci || (isLeg ? x.dep : x.start);
  const endT   = x.co || (isLeg ? x.arr : x.end);
  /* Check-in is always on the roster date; an off-blocks time may not be. */
  const startDate = x.ci ? x.date : (isLeg ? (x.depDate || x.date) : x.date);
  const start = rosterInstant(startDate, startT);
  let end = rosterInstant(isLeg ? (x.arrDate || x.date) : x.date, endT);
  if (start != null && end != null && end < start) end += 86400000;   // over midnight
  if (start != null && end != null && end - start > MAXDUR) end = null;
  return { start, end };
}

/* Which roster entries are actually work.
   Codes are not interpreted by meaning — that would be guessing at an airline's
   internal vocabulary. Instead: a ground entry counts only if it occupies a real
   span of time. Day-off / leave markers (V06, V14, V22, WV1 …) are always
   printed with an identical start and end, so they fall out on their own. Hotel
   is rest, not duty, and is the one code named explicitly. */
function isWorkItem(x) {
  if (x.flightNo) return true;
  const ov = S.codeOverrides[x.code];
  if (ov !== undefined) return ov;                 // the user has ruled on this code
  const k = codeKind(x.code);
  if (k === 'o' || k === 'l' || k === 'r') return false;   // day-off, leave, hotel
  if (k === 'w') return true;                              // active work
  /* Not in the published list: fall back to whether it occupies real time,
     which is what day-off markers fail. */
  const b = itemBounds(x);
  return b.start != null && b.end != null && b.end > b.start;
}

/** @returns [{date, blockMin, dutyMin, sectors, start, end, legs, items}] newest first */
function dutyDays(legs, duties) {
  const byDate = new Map();
  const add = x => {
    /* Everything on the date is kept, not only the parts that count as duty:
       a hotel or a weekend block is not duty time itself, but it separates the
       duty either side of it, and that is what makes a duty day readable. */
    if (!byDate.has(x.date)) byDate.set(x.date, []);
    byDate.get(x.date).push(x);
  };
  legs.forEach(add);
  (duties || []).forEach(add);

  const out = [];
  for (const [date, all] of byDate) {
    all.sort((a, b) => (itemBounds(a).start ?? 0) - (itemBounds(b).start ?? 0));
    const items = all.filter(isWorkItem);
    if (!items.length) continue;                      // a day off is not a duty day

    let blockMin = 0, sectors = 0, blockKnown = false;
    for (const x of items) {
      if (!x.flightNo) continue;
      sectors++;
      const b = legBlock(x);
      if (b != null) { blockMin += b; blockKnown = true; }
    }

    /* Duty is the sum of its periods, not first check-in to last check-out.
       Anything on the roster that is explicitly not duty — hotel, a standby
       call-out, the tail of a weekend — ends the period it interrupts, so a
       day with a hotel in the middle reads as two duties rather than one
       impossible one. */
    const periods = [];
    let cur = null;
    for (const x of all) {
      const b = itemBounds(x);
      if (b.start == null) continue;
      if (isWorkItem(x)) {
        if (!cur) cur = { start: b.start, end: b.end ?? b.start };
        else cur.end = Math.max(cur.end, b.end ?? b.start);
      } else if (cur && b.start >= cur.end) {
        periods.push(cur); cur = null;                 // a break in the middle
      }
    }
    if (cur) periods.push(cur);

    /* Two different reasons a day can end up without a duty figure, and they
       need telling apart: a period longer than the sanity cap is suspect,
       whereas a period with a single timestamp is simply unmeasurable. */
    const overlong   = periods.some(pr => pr.end - pr.start > MAXDUR);
    const measurable = periods.filter(pr => pr.end > pr.start);
    const dutyMin = overlong || !measurable.length ? null
      : Math.round(measurable.reduce((n, pr) => n + (pr.end - pr.start), 0) / 60000);
    const dutyIssue = overlong ? 'overlong' : (measurable.length ? null : 'unmeasured');

    out.push({
      date, sectors, periods, dutyIssue,
      start: periods.length ? periods[0].start : null,
      end:   periods.length ? periods[periods.length - 1].end : null,
      dutyMin,
      blockMin: blockKnown ? blockMin : null,
      legs: items.filter(x => x.flightNo), items: all,
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

/** ISO-8601 week — Monday start, week 1 holds the first Thursday. */
function isoWeek(dateStr) {
  const d = parseIso(dateStr);
  const t = new Date(d.getTime());
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const y = t.getUTCFullYear();
  const week = Math.ceil(((t - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
  return { key: `${y}-W${String(week).padStart(2, '0')}`, year: y, week };
}
const MONTH_FMT = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Roll duty days up into weeks / months / years, newest first. */
function groupPeriods(days, mode) {
  const map = new Map();
  for (const d of days) {
    let key, label;
    if (mode === 'year')       { key = d.date.slice(0, 4); label = key; }
    else if (mode === 'month') { key = d.date.slice(0, 7); label = MONTH_FMT.format(parseIso(d.date)); }
    else                       { const w = isoWeek(d.date); key = w.key; label = `Week ${w.week}, ${w.year}`; }
    let p = map.get(key);
    if (!p) { p = { key, label, days: [], blockMin: 0, dutyMin: 0, sectors: 0, dutyDays: 0, flyDays: 0 }; map.set(key, p); }
    p.days.push(d);
    p.dutyDays++;
    if (d.sectors) p.flyDays++;
    p.sectors += d.sectors;
    if (d.blockMin != null) p.blockMin += d.blockMin;
    if (d.dutyMin  != null) p.dutyMin  += d.dutyMin;
  }
  return [...map.values()].sort((a, b) => b.key.localeCompare(a.key));
}

/* Leaflet's canvas renderer needs literal colours — resolve the tokens once. */
const cssv = (name, fallback) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
/* Transavia green ramp, light → dark: route frequency (magnitude, one hue). */
const SEQ = ['--seq-1','--seq-2','--seq-3','--seq-4','--seq-5','--seq-6']
  .map((v, i) => cssv(v, ['#8fd9b8','#5cc79b','#2eb47f','#00ab61','#047c42','#02391e'][i]));
const C = {
  sel:       cssv('--select', '#140d8a'),        /* navy — selection */
  ap:        cssv('--navy',   '#140d8a'),        /* airport dots, like the site's route pins */
  apRing:    '#ffffff',
  land:      cssv('--map-land', '#f8f0e9'),      /* champagne */
  landLine:  cssv('--map-land-line', '#e2dad4'),
};
/** log2 buckets — magnitude on one hue, low → high on a dark surface */
const seqBin = c => c <= 1 ? 0 : c <= 2 ? 1 : c <= 4 ? 2 : c <= 8 ? 3 : c <= 16 ? 4 : 5;

/* ── 9. map ─────────────────────────────────────────────────────────────── */

let map = null, layers = {};

function initMap() {
  map = L.map('map', {
    zoomControl: false, attributionControl: true,
    worldCopyJump: true, minZoom: 2, maxZoom: 11,
    preferCanvas: true, tap: true,
  }).setView([46, 6], 4);

  layers.base   = L.layerGroup().addTo(map);          // bundled vector world
  layers.tiles  = null;
  layers.routes = L.layerGroup().addTo(map);
  layers.hits   = L.layerGroup().addTo(map);
  layers.aps    = L.layerGroup().addTo(map);
  layers.labels = L.layerGroup().addTo(map);

  if (WORLD) {
    L.geoJSON(WORLD, {
      style: { color: C.landLine, weight: 0.6, fillColor: C.land, fillOpacity: 1, interactive: false },
    }).addTo(layers.base);
  }
  map.attributionControl.setPrefix('');
  map.attributionControl.addAttribution('Coastlines: Natural Earth · Airports: OurAirports');
  map.on('click', () => selectRoute(null));
  map.on('zoomend', () => { styleRoutes(); drawLabels(); });
  applyTiles();
}

function applyTiles() {
  /* Vector map: quarter steps, so the framing fits the routes closely. Tiles
     are images made for whole zoom levels and blur in between. */
  map.options.zoomSnap = S.tiles ? 1 : 0.25;
  if (S.tiles) map.setZoom(Math.round(map.getZoom()), { animate: false });
  /* Tiles live in Leaflet's tilePane, always beneath the overlay pane the
     bundled world sits in — so the vector base has to step aside for them. */
  if (layers.base) {
    if (S.tiles) map.removeLayer(layers.base);
    else if (!map.hasLayer(layers.base)) layers.base.addTo(map);
  }
  if (S.tiles && !layers.tiles) {
    layers.tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 11, className: 'osm-tiles',
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
    });
    layers.tiles.addTo(map);
    layers.tiles.bringToBack();
  } else if (!S.tiles && layers.tiles) {
    map.removeLayer(layers.tiles); layers.tiles = null;
  }
  $('#btnTiles').classList.toggle('is-on', S.tiles);
  $('#btnLabels').classList.toggle('is-on', S.labels);
}

let routeCache = [], apCache = [];

/** The filtered legs within the years chosen on the map. */
const mapLegs = () => filtered().filter(f => !S.mapYears ||
  (f.date.slice(0, 4) >= S.mapYears[0] && f.date.slice(0, 4) <= S.mapYears[1]));

/* Colour carries the frequency. Width only hints at it, and stays thin when
   zoomed out so routes sharing a corridor remain separate lines. */
function routeStyle(r) {
  const sel = S.selectedRoute === r.key, bin = seqBin(r.count);
  const k = clamp((map.getZoom() - 1.5) / 3.5, 0.6, 1.6);
  return {
    color: sel ? C.sel : SEQ[bin],
    weight: sel ? 3.4 : (0.8 + (bin / 5) * 1.2) * k,
    opacity: sel ? 1 : 0.5 + (bin / 5) * 0.45,
  };
}
let routeLines = [];                                    // [polyline, route]
const styleRoutes = () => routeLines.forEach(([line, r]) => line.setStyle(routeStyle(r)));

/* ── year bar ─────────────────────────────────────────────────────────────── */
/* Two thumbs pick the first and last year; in "One year" there is one thumb. */

const flownYears = () => [...new Set(filtered().map(f => f.date.slice(0, 4)))].sort();

function syncYearBar() {
  const years = flownYears(), last = years.length - 1, one = S.yearMode === 'one';
  $('#yearBar').hidden = years.length < 2;
  if (years.length < 2) { S.mapYears = null; return; }
  /* A new filter can take the chosen years away. */
  if (S.mapYears && !S.mapYears.every(y => years.includes(y))) S.mapYears = null;
  if (one && !S.mapYears) S.mapYears = [years[last], years[last]];
  const [from, to] = S.mapYears || [years[0], years[last]];
  const lo = years.indexOf(from), hi = years.indexOf(to);

  const a = $('#yearFrom'), b = $('#yearTo');
  a.max = b.max = last; a.value = lo; b.value = hi;
  a.hidden = one;
  a.setAttribute('aria-valuetext', from); b.setAttribute('aria-valuetext', to);
  b.setAttribute('aria-label', one ? 'Year' : 'Last year');
  /* With both thumbs at the far end only the first can still move. */
  a.style.zIndex = lo === last ? 3 : '';
  const fill = $('#yearFill');
  fill.hidden = one;
  fill.style.left = lo / last * 100 + '%'; fill.style.right = 100 - hi / last * 100 + '%';
  $('#yearLabel').textContent = from === to ? from : `${from} – ${to}`;
  $$('#yearMode button').forEach(x => x.classList.toggle('is-on', x.dataset.ymode === S.yearMode));
}
function setMapYears(lo, hi) {
  const years = flownYears();
  S.mapYears = S.yearMode === 'range' && lo === 0 && hi === years.length - 1 ? null : [years[lo], years[hi]];
  S.selectedRoute = null;
  hideSheet();
  drawMap(false);
}
/** Coming from a list, which covers every year, the map must too. */
function showAllYears() {
  S.yearMode = 'range';
  if (S.mapYears) { S.mapYears = null; drawMap(false); }
}

function drawMap(fit = false) {
  if (!map) return;
  syncYearBar();
  const list = mapLegs();
  routeCache = aggregateRoutes(list).sort((a, b) => a.count - b.count);
  apCache = aggregateAirports(list);

  layers.routes.clearLayers(); layers.hits.clearLayers(); layers.aps.clearLayers();

  const maxCount = routeCache.reduce((m, r) => Math.max(m, r.count), 1);
  const maxVisit = apCache.reduce((m, a) => Math.max(m, a.visits), 1);

  routeLines = [];
  for (const r of routeCache) {
    const style = { ...routeStyle(r), lineCap: 'round', interactive: false };
    for (const seg of gcSegments(apPos(r.a), apPos(r.b))) {
      routeLines.push([L.polyline(seg, style).addTo(layers.routes), r]);
      L.polyline(seg, { color: '#fff', weight: 22, opacity: 0, interactive: true })
        .on('click', ev => { L.DomEvent.stop(ev); selectRoute(r.key); })
        .addTo(layers.hits);
    }
  }

  for (const a of apCache) {
    const sel = S.selectedRoute && S.selectedRoute.split('-').includes(a.code);
    L.circleMarker(apPos(a.code), {
      radius: apRadius(a, maxVisit),
      /* Selected endpoints invert (white fill, thick navy ring) rather than
         changing hue — readable with any colour-vision deficiency. */
      color: sel ? C.sel : C.apRing,
      weight: sel ? 3 : 1.5, opacity: 1,
      fillColor: sel ? '#ffffff' : C.ap,
      fillOpacity: 1,
    }).on('click', ev => { L.DomEvent.stop(ev); showAirportSheet(a.code); }).addTo(layers.aps);
  }

  drawLabels();

  const sum = summarise(list);
  $('#mapStats').innerHTML = statTiles([
    [fmtInt(sum.legs), 'legs'], [fmtInt(sum.routes), 'routes'],
    [fmtInt(sum.airports), 'airports'], [fmtInt(sum.countries), 'countries'],
    [fmtInt(Math.round(sum.km / 1000)) + 'k', 'km flown'],
  ]);
  $('#mapEmpty').hidden = list.length > 0;
  $('#mapLegend').hidden = routeCache.length === 0;
  $('#legendMin').textContent = '1';
  $('#legendMax').textContent = fmtInt(maxCount);

  if (fit && apCache.length) {
    const b = L.latLngBounds(apCache.map(a => apPos(a.code)));
    /* Clear of the controls: measured, since the strips below vary in height. */
    const box = map.getContainer().getBoundingClientRect();
    const low = ($('#yearBar').hidden ? $('#mapStats') : $('#yearBar')).getBoundingClientRect().top;
    map.fitBounds(b, { paddingTopLeft: [36, 28], paddingBottomRight: [36, Math.max(28, box.bottom - low + 16)], maxZoom: 7, animate: false });
  }
}

const apRadius = (a, maxVisit) => 2.6 + Math.sqrt(a.visits / maxVisit) * 6;

/* Busiest airport first, each label takes the nearest free spot around its dot.
   Hubs may move further out, because they sit close together; any other label
   that finds no room waits until the map is zoomed in. */
function drawLabels() {
  if (!map) return;
  layers.labels.clearLayers();
  if (!S.labels || !apCache.length) return;
  const maxVisit = apCache.reduce((m, a) => Math.max(m, a.visits), 1);
  const ends = S.selectedRoute ? S.selectedRoute.split('-') : [];
  const H = 14, taken = [];
  const all = apCache.map(a => ({
    a, p: map.latLngToLayerPoint(apPos(a.code)), r: apRadius(a, maxVisit),
    hub: a.visits > maxVisit * 0.12, sel: ends.includes(a.code),
  })).sort((x, y) => y.sel - x.sel || y.a.visits - x.a.visits);
  const hits = (x, y, w, self) =>
    taken.some(t => x < t.x + t.w && x + w > t.x && y < t.y + H && y + H > t.y) ||
    all.some(o => o !== self && x < o.p.x + o.r && x + w > o.p.x - o.r && y < o.p.y + o.r && y + H > o.p.y - o.r);

  for (const o of all) {
    const must = o.hub || o.sel, w = must ? 30 : 27;
    let spot = null;
    for (const gap of must ? [3, 9, 16, 24] : [3]) {
      const d = o.r + gap;
      spot = [[d, -H / 2], [-d - w, -H / 2], [-w / 2, -d - H], [-w / 2, d],
              [d * .7, -d * .7 - H], [d * .7, d * .7], [-d * .7 - w, -d * .7 - H], [-d * .7 - w, d * .7]]
        .find(([x, y]) => !hits(o.p.x + x, o.p.y + y, w, o));
      if (spot) break;
    }
    if (!spot && o.sel) spot = [o.r + 3, -H / 2];        // the chosen route is always named
    if (!spot) continue;
    taken.push({ x: o.p.x + spot[0], y: o.p.y + spot[1], w });
    L.marker(apPos(o.a.code), {
      interactive: false,
      icon: L.divIcon({ className: '', html: `<div class="ap-label${must ? ' is-hub' : ''}" style="width:${w}px">${esc(o.a.code)}</div>`,
        iconSize: [0, 0], iconAnchor: [-spot[0], -spot[1]] }),
    }).addTo(layers.labels);
  }
}

function selectRoute(key, frame = false) {
  S.selectedRoute = key;
  drawMap(false);
  if (!key) return hideSheet();
  showRouteSheet(key);
  if (frame) {
    const [a, b] = key.split('-');
    if (apPos(a) && apPos(b)) {
      /* Frame the route inside the strip of map the sheet does not cover:
         pick the zoom for that strip's height, then slide the view so the
         strip's centre — not the viewport's — lands on the route. */
      const box = map.getContainer().getBoundingClientRect();
      const sheetTop = $('#detailSheet').getBoundingClientRect().top;
      const strip = Math.max(140, sheetTop - box.top);
      const b2 = L.latLngBounds([apPos(a), apPos(b)]);
      const pad = L.point(80, (box.height - strip) + 80);
      const z = Math.min(6, map.getBoundsZoom(b2, false, pad));
      map.setView(b2.getCenter(), z, { animate: false });
      map.panBy([0, Math.round((box.height - strip) / 2)], { animate: false });
    }
  }
}

/* ── 10. shared row renderers ───────────────────────────────────────────── */

/* The inline marker every activity carries: tap to add a note, or to reopen
   the ones already there. Kept narrow so it never crowds the row. */
function noteMarkHTML(activityId) {
  const n = notesFor(activityId).length;
  return `<button class="note-mark${n ? ' has-notes' : ''}" data-note-for="${esc(activityId)}"
    aria-label="${n ? `${n} note${n === 1 ? '' : 's'} — add another` : 'Add a note'}" title="${n ? `${n} note${n === 1 ? '' : 's'}` : 'Add a note'}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.2h11L19 9v10a.8.8 0 01-.8.8H4a.8.8 0 01-.8-.8V6a.8.8 0 01.8-.8z" stroke="currentColor" stroke-width="1.9" fill="none" stroke-linejoin="round"/><path d="M15 5.4V9h3.6" stroke="currentColor" stroke-width="1.9" fill="none"/></svg>
    ${n ? `<span class="note-count">${n}</span>` : '<span class="note-plus">+</span>'}
  </button>`;
}

/** Facts on one line that wraps only between two facts, never inside one. */
const factsHTML = list => list.map((x, i) => `<span class="fact">${x}${i < list.length - 1 ? ' ·' : ''}</span>`).join(' ');

function flightRowHTML(f, opts = {}) {
  const times = spanHTML(legDep(f), legArr(f)) || (f.ci ? 'C/I ' + spanHTML(clock(f.date, f.ci, f.from)) : '');
  const facts = [esc(f.flightNo), esc(f.ac || ''), (f.crew || []).length ? `${f.crew.length} crew` : ''].filter(Boolean);
  const tags = [];
  if (f.passive) tags.push('<span class="tag pax">pax</span>');
  if (opts.showDate) tags.push(`<span class="tag">${esc(fmtShort(f.date))}</span>`);

  /* Spell the airports out, as the Routes tab does — a bare IATA pair is not
     much use for anywhere you only visited once. Suppressed when neither end
     resolves, so it can't just echo the codes back. */
  const named = c => { const n = apName(c); return n && n !== c ? n : null; };
  const cities = (named(f.from) || named(f.to))
    ? `${esc(apName(f.from))} <span class="arrow">→</span> ${esc(f.to ? apName(f.to) : '??')}`
    : '';

  const block = legBlock(f);
  const metric = opts.showBlock
    ? `${fmtHM(block)}<small>block</small>`
    : `${f.km ? fmtInt(f.km) : '—'}<small>km</small>`;

  return `<div class="row-item" role="button" tabindex="0" data-flight="${esc(f.id)}">
    <div class="row-main">
      <div class="row-title"><span class="iata">${esc(f.from)}</span><span class="arrow">→</span>
        <span class="iata">${esc(f.to || '??')}</span>${tags.join('')}</div>
      ${cities ? `<div class="row-sub cities">${cities}</div>` : ''}
      <div class="row-sub">${factsHTML(facts)}</div>
      ${times ? `<div class="row-sub">${times}</div>` : ''}
    </div>
    <div class="row-num">${metric}</div>
    ${noteMarkHTML(f.id)}
  </div>`;
}

/* Codes not in the published list keep their raw code rather than being given
   an invented name. These few are named from how they appear in the roster. */
const DUTY_LABEL = { PIC: 'Taxi', HTR: 'Taxi', TAX: 'Taxi' };
const dutyLabel = code => DUTY_LABEL[code] || codeMeaning(code) || null;

function dutyRowHTML(d) {
  const t = dutySpan(d);
  const label = dutyLabel(d.code);
  const named = c => { const n = apName(c); return n && n !== c ? n : null; };
  const where = [d.from, d.to].filter(Boolean);
  const cities = where.some(named) ? where.map(c => apName(c)).join(' → ') : '';
  return `<div class="row-item" role="button" tabindex="0" data-duty="${esc(d.id)}">
    <div class="row-main">
      <div class="row-title">${esc(label || d.code)}${label ? ` <span class="tag">${esc(d.code)}</span>` : ''} <span class="tag duty">duty</span></div>
      ${cities ? `<div class="row-sub cities">${esc(cities)}</div>` : ''}
      <div class="row-sub">${factsHTML([esc(where.join(' → ') || '—'), t].filter(Boolean))}</div>
    </div>
    ${noteMarkHTML(d.id)}
  </div>`;
}

/** Stays on a night, for whoever's roster the day's items came from. */
const hotelsFor = (date, items) => (S.hotelDays.get(date) || []).filter(h =>
  !h.owner || items.some(x => (x.owners || []).some(o => alias(o) === alias(h.owner))));
const stayText = h => {
  const n = Math.round((parseIso(h.to) - parseIso(h.date)) / 86400000);
  return `${esc(fmtShort(h.date))} → ${esc(fmtShort(h.to))}${n > 0 ? ` · ${n} night${n === 1 ? '' : 's'}` : ''}`;
};
const hotelRowsHTML = (date, items) => hotelsFor(date, items).map(h => `<div class="hotel-row">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6v12M3 15h18v3M21 15v-2.5a3 3 0 00-3-3h-7V15M7 12.2a1.6 1.6 0 100-3.2 1.6 1.6 0 000 3.2z" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <div><b>Hotel</b> ${esc(h.text)}<small>${stayText(h)}</small></div></div>`).join('');

/** Group flight/duty records into day sections, newest first. */
function groupByDay(items, limit) {
  const byDate = new Map();
  for (const it of items) { if (!byDate.has(it.date)) byDate.set(it.date, []); byDate.get(it.date).push(it); }
  const dates = [...byDate.keys()].sort((a, b) => b.localeCompare(a));
  let used = 0; const out = [];
  for (const d of dates) {
    if (limit && used >= limit) break;
    out.push([d, byDate.get(d)]); used += byDate.get(d).length;
  }
  return { groups: out, shown: used, total: items.length };
}

function renderDayGroups(node, items, limit, opts = {}) {
  const { groups, shown, total } = groupByDay(items, limit);
  if (!groups.length) { node.innerHTML = `<div class="nothing">${esc(opts.empty || 'Nothing here for the current filter.')}</div>`; return { shown, total }; }
  node.innerHTML = groups.map(([date, list]) => {
    const note = list.find(x => x.note);
    return `<div class="daygroup">
      <div class="dayhead">${esc(fmtDay(date))}${note ? `<small>${esc(note.note)}</small>` : ''}</div>
      <div class="list">${list.map(x => x.flightNo ? flightRowHTML(x) : dutyRowHTML(x)).join('')}</div>${hotelRowsHTML(date, list)}
    </div>`;
  }).join('');
  return { shown, total };
}

/* ── 11. detail sheets ──────────────────────────────────────────────────── */

/* `again` redraws the open panel in place, so a note saved from it shows up. */
let sheetAgain = null;
function refreshSheet() {
  if (!sheetAgain || $('#detailSheet').hidden) return;
  const top = $('#sheetBody').scrollTop, keep = trail;
  sheetAgain();
  $('#sheetBody').scrollTop = top;
  trail = keep; showBack();
}

/* ── the way back ─────────────────────────────────────────────────────────── */
/* Every step from a list or panel into another panel is remembered, so Back
   retraces it: flight, then its route, then the Routes list where it began.
   Closing a panel, or picking something on the map itself, starts afresh. */
let trail = [];
const VIEW_TITLE = { map:'Map', routes:'Routes', flights:'Flights', hours:'Hours', crew:'Crew', notes:'Notes', data:'Data' };

function here() {
  const open = !$('#detailSheet').hidden && sheetAgain;
  const title = $('#sheetBody .sheet-title'), list = $(`#view-${S.view} .scroll`);
  const name = open && title ? [...title.childNodes].filter(n => !(n.classList && n.classList.contains('tag')))
    .map(n => n.textContent.trim()).filter(Boolean).join(' ') : VIEW_TITLE[S.view];
  return { view: S.view, again: open || null, name, top: open ? $('#sheetBody').scrollTop : 0,
    list: list ? list.scrollTop : 0, route: S.selectedRoute, years: S.mapYears, yearMode: S.yearMode };
}
/** Run a step that opens a panel, remembering where it was taken from. */
function step(open) {
  const from = here(), before = trail;
  open();
  if ($('#detailSheet').hidden) return;
  /* A panel over the list it came from needs no Back: closing it is enough. */
  trail = from.again || from.view !== S.view ? [...before, from] : before;
  showBack();
}
function goBack() {
  const p = trail[trail.length - 1], rest = trail.slice(0, -1);
  if (!p) return hideSheet();
  S.selectedRoute = p.route; S.mapYears = p.years; S.yearMode = p.yearMode;
  drawMap(false);
  hideSheet();
  if (p.view !== S.view) switchView(p.view);
  const list = $(`#view-${p.view} .scroll`);
  if (list) list.scrollTop = p.list;
  if (p.again) { p.again(); $('#sheetBody').scrollTop = p.top; trail = rest; showBack(); }
}
function showBack() {
  const p = trail[trail.length - 1];
  $('#sheetBack').hidden = !p;
  if (p) { $('#sheetBackTo').textContent = p.name; $('#sheetBack').setAttribute('aria-label', `Back to ${p.name}`); }
}

function openSheet(html, again = null) {
  sheetAgain = again;
  trail = []; showBack();
  const s = $('#detailSheet');
  $('#sheetBody').innerHTML = html;
  $('#sheetBody').scrollTop = 0;
  s.style.transform = '';
  s.hidden = false;
}
const hideSheet = () => {
  trail = []; showBack();
  const s = $('#detailSheet');
  s.hidden = true;
  s.style.transform = '';
};

/* ── drag-to-dismiss ────────────────────────────────────────────────────── */
/* A panel that slides up should come back down under the finger. Without this
   the gesture falls through to the browser and pulls the whole page to
   refresh — so a short drag dismisses the panel, and only a long, deliberate
   pull past a much larger threshold reloads. */

const DISMISS_PX = 76;                                   // short drag: close
const dragReloadPx = () => Math.min(window.innerHeight * 0.5, 340);   // long pull: reload

function dragToDismiss(el, { onDismiss, handle, scroller }) {
  let y0 = 0, x0 = 0, dy = 0, t0 = 0;
  let eligible = false, decided = false, active = false;
  const hint = $('#pullHint');

  const showHint = () => {
    if (dy > DISMISS_PX * 1.6) {
      const armed = dy > dragReloadPx();
      hint.hidden = false;
      hint.classList.toggle('is-armed', armed);
      hint.textContent = armed ? 'Release to reload' : 'Keep pulling to reload';
    } else hint.hidden = true;
  };
  const clearHint = () => { hint.hidden = true; hint.classList.remove('is-armed'); };

  const begin = (px, py, target) => {
    y0 = py; x0 = px; dy = 0; t0 = Date.now();
    decided = active = false;
    const onHandle = handle && target.closest(handle);
    const sc = scroller && el.querySelector(scroller);
    eligible = !!onHandle || !sc || sc.scrollTop <= 0;
  };
  const move = (px, py, ev) => {
    if (!eligible) return;
    const ddy = py - y0, ddx = px - x0;
    if (!decided) {
      if (Math.abs(ddy) < 6 && Math.abs(ddx) < 6) return;
      decided = true;
      active = ddy > 0 && Math.abs(ddy) > Math.abs(ddx);   // downward, mostly vertical
      if (active) el.classList.add('is-dragging');
    }
    if (!active) return;
    dy = Math.max(0, ddy);
    if (ev.cancelable) ev.preventDefault();                // stop page pull-to-refresh
    /* resist past the reload point so the pull feels deliberate */
    const shown = dy <= dragReloadPx() ? dy : dragReloadPx() + (dy - dragReloadPx()) * 0.35;
    el.style.transform = `translateY(${shown}px)`;
    showHint();
  };
  const reset = () => {
    el.classList.remove('is-dragging');
    el.style.transform = '';
    clearHint();
    const past = dy;
    active = eligible = decided = false;
    dy = 0;
    return past;
  };
  const finish = () => {
    if (!active) { eligible = decided = false; return; }
    const flick = dy > 32 && Date.now() - t0 < 220;
    const past = reset();
    el.dataset.dragged = past > 6 ? '1' : '';
    if (past > dragReloadPx()) { location.reload(); return; }
    if (past > DISMISS_PX || flick) onDismiss();
  };
  /* A cancelled touch is not a decision — snap back and do nothing. */
  const abort = () => { if (active) reset(); else { eligible = decided = false; } };

  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { eligible = false; return; }
    begin(e.touches[0].clientX, e.touches[0].clientY, e.target);
  }, { passive: true });
  el.addEventListener('touchmove', e => {
    if (e.touches.length === 1) move(e.touches[0].clientX, e.touches[0].clientY, e);
  }, { passive: false });
  el.addEventListener('touchend', finish);
  el.addEventListener('touchcancel', abort);

  /* mouse, so the same gesture is testable and usable on a desktop */
  el.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    begin(e.clientX, e.clientY, e.target);
    const mm = ev => move(ev.clientX, ev.clientY, ev);
    const mu = () => { finish(); window.removeEventListener('pointermove', mm); window.removeEventListener('pointerup', mu); };
    window.addEventListener('pointermove', mm);
    window.addEventListener('pointerup', mu);
  });
}

function showRouteSheet(key) {
  const r = routeCache.find(x => x.key === key) || aggregateRoutes(mapLegs()).find(x => x.key === key);
  if (!r) return hideSheet();
  const dirs = [...r.dirs.entries()].sort((a, b) => b[1] - a[1])
    .map(([d, n]) => `<div class="kv"><span>${esc(d.replace('→', ' → '))}</span><b>${fmtInt(n)}</b></div>`).join('');
  const crew = [...r.crew].filter(k => !isOwner(k));
  const recent = r.flights.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 6);

  openSheet(`
    <div class="sheet-title"><span class="iata">${esc(r.a)}</span><span class="arrow">⇄</span><span class="iata">${esc(r.b)}</span></div>
    <p class="sheet-sub">${esc(apFull(r.a))} — ${esc(apFull(r.b))}</p>
    <div class="sheet-stats">${statTiles([
      [fmtInt(r.count), 'times flown'], [fmtInt(r.km), 'km each way'],
      [fmtInt(Math.round(r.count * r.km / 1000)) + 'k', 'km total'],
      [fmtInt(crew.length), 'crew met'],
    ])}</div>
    ${dirs}
    <div class="kv"><span>First</span><b>${esc(fmtShort(r.first))}</b></div>
    <div class="kv"><span>Most recent</span><b>${esc(fmtShort(r.last))}</b></div>
    <h2 class="section-h">Latest legs</h2>
    <div class="list">${recent.map(f => flightRowHTML(f, { showDate: true })).join('')}</div>`, () => showRouteSheet(key));
}

function showAirportSheet(code) {
  const list = mapLegs();
  const a = aggregateAirports(list).find(x => x.code === code);
  if (!a) return;
  const routes = aggregateRoutes(list).filter(r => r.a === code || r.b === code)
    .sort((x, y) => y.count - x.count);
  const max = routes.reduce((m, r) => Math.max(m, r.count), 1);
  openSheet(`
    <div class="sheet-title"><span class="iata">${esc(code)}</span> ${esc(apName(code))}${apClosed(code) ? ' <span class="tag closed">closed</span>' : ''}</div>
    <p class="sheet-sub">${esc(apFull(code))}${apClosed(code) ? ' — this airport has since closed; the code is kept so rosters flown while it was open still map.' : ''}</p>
    <div class="sheet-stats">${statTiles([
      [fmtInt(a.visits), 'movements'], [fmtInt(a.dep), 'departures'],
      [fmtInt(a.arr), 'arrivals'], [fmtInt(routes.length), 'routes'],
    ])}</div>
    <div class="kv"><span>First</span><b>${esc(fmtShort(a.first))}</b></div>
    <div class="kv"><span>Most recent</span><b>${esc(fmtShort(a.last))}</b></div>
    <h2 class="section-h">Routes from here</h2>
    <div class="list">${routes.map(r => {
      const other = r.a === code ? r.b : r.a;
      return `<button class="row-item" data-route="${esc(r.key)}">
        <div class="row-main"><div class="row-title"><span class="iata">${esc(other)}</span> ${esc(apName(other))}</div>
        <div class="freqbar"><i style="width:${(r.count / max * 100).toFixed(1)}%"></i></div></div>
        <div class="row-num">${fmtInt(r.count)}<small>legs</small></div></button>`;
    }).join('')}</div>`, () => showAirportSheet(code));
}

/** Who someone flies with, and how often. */
function companionsOf(key, list) {
  const c = new Map();
  for (const f of list) {
    if (!f.crew.includes(key)) continue;
    for (const k of f.crew) if (k !== key) c.set(k, (c.get(k) || 0) + 1);
  }
  return [...c.entries()].sort((a, b) => b[1] - a[1]);
}

function showPersonSheet(key) {
  const list = S.flights.filter(f => inRange(f.date, S.filter.from, S.filter.to) && f.crew.includes(key));
  const sum = summarise(list);
  const mates = companionsOf(key, list).slice(0, 12);
  const max = mates.length ? mates[0][1] : 1;
  const days = new Set(list.map(f => f.date)).size;
  openSheet(`
    <div class="sheet-title">${esc(personName(key))}${isOwner(key) ? ' <span class="tag you">roster owner</span>' : ''}</div>
    <p class="sheet-sub">${list.length ? `${esc(fmtShort(list[0].date))} — ${esc(fmtShort(list[list.length - 1].date))}` : 'No flights in range'}</p>
    <div class="sheet-stats">${statTiles([
      [fmtInt(sum.legs), 'legs'], [fmtInt(days), 'days'],
      [fmtInt(sum.routes), 'routes'], [fmtInt(sum.airports), 'airports'],
      [fmtInt(Math.round(sum.km / 1000)) + 'k', 'km'],
    ])}</div>
    <div class="row-btns">
      <button class="btn-primary" data-act="filter-person" data-key="${esc(key)}">Filter app to this person</button>
      <button class="btn-action" data-act="overlap-person" data-key="${esc(key)}">Add to overlap</button>
      <button class="btn-action" data-act="rename-person" data-key="${esc(key)}">Rename / merge</button>
    </div>
    <h2 class="section-h">Flew most with</h2>
    <div class="list">${mates.length ? mates.map(([k, n]) => `
      <button class="row-item" data-person="${esc(k)}">
        <div class="row-main"><div class="row-title">${esc(personName(k))}</div>
        <div class="freqbar"><i style="width:${(n / max * 100).toFixed(1)}%"></i></div></div>
        <div class="row-num">${fmtInt(n)}<small>legs</small></div></button>`).join('')
      : '<div class="nothing">No crew data on these flights.</div>'}</div>`, () => showPersonSheet(key));
}

function showFlightSheet(id) {
  const f = S.flights.find(x => x.id === id);
  if (!f) return;
  const crew = (f.crew || []).slice().sort((a, b) => (isOwner(b) ? 1 : 0) - (isOwner(a) ? 1 : 0));
  const mine = notesFor(id);
  const arrDate = f.arrDate || f.date;
  const coDate = f.co && f.arr && f.co < f.arr ? iso(addDays(parseIso(arrDate), 1)) : arrDate;
  openSheet(`
    <div class="sheet-title"><span class="iata">${esc(f.from)}</span><span class="arrow">→</span><span class="iata">${esc(f.to || '??')}</span></div>
    <p class="sheet-sub">${esc(f.flightNo)} · ${esc(fmtDay(f.date))}${f.ac ? ' · ' + esc(f.ac) : ''}</p>
    <div class="row-btns flight-note">${addNoteButton(id, mine.length)}</div>
    ${mine.length ? `<div class="list">${mine.map(noteItemHTML).join('')}</div>` : ''}
    ${f.note ? `<div class="kv"><span>Roster note</span><b>${esc(f.note)}</b></div>` : ''}
    <div class="kv"><span>Check-in</span><b>${bothHTML(f.date, f.ci, f.from, f.date)}</b></div>
    <div class="kv"><span>Off blocks</span><b>${bothHTML(f.depDate || f.date, f.dep, f.from, f.date)}</b></div>
    <div class="kv"><span>On blocks</span><b>${bothHTML(arrDate, f.arr, f.to, f.date)}</b></div>
    <div class="kv"><span>Check-out</span><b>${bothHTML(coDate, f.co, f.to, f.date)}</b></div>
    ${hotelsFor(f.date, [f]).map(h => `<div class="kv"><span>Hotel</span><b>${esc(h.text)}<br><small>${stayText(h)}</small></b></div>`).join('')}
    <div class="kv"><span>Block time</span><b>${fmtHM(legBlock(f))}</b></div>
    <div class="kv"><span>Distance</span><b>${f.km ? fmtInt(f.km) + ' km' : '—'}</b></div>
    ${f.tags && f.tags.length ? `<div class="kv"><span>Codes</span><b>${esc(f.tags.join(' '))}</b></div>` : ''}
    <div class="kv"><span>From file</span><b>${esc((f.sources || []).join(', ') || '—')}</b></div>
    <h2 class="section-h">Crew on board (${crew.length})</h2>
    <div class="list">${crew.length ? crew.map(k => `
      <button class="row-item" data-person="${esc(k)}">
        <div class="row-main"><div class="row-title">${esc(personName(k))}${isOwner(k) ? ' <span class="tag you">roster owner</span>' : ''}</div></div>
      </button>`).join('') : '<div class="nothing">This roster lists no crew for the leg.</div>'}</div>
    <p class="hint" style="margin-top:14px">Roster times are UTC (Zulu), exactly as printed; local times are worked out for the airport: check-in and off blocks at the departure, on blocks and check-out at the arrival.</p>`, () => showFlightSheet(id));
}

/* ── 12. views ──────────────────────────────────────────────────────────── */

function renderRoutes() {
  const list = filtered();
  const q = $('#routeSearch').value.trim().toUpperCase();
  let routes = aggregateRoutes(list);
  if (q) routes = routes.filter(r => r.key.includes(q) || apName(r.a).toUpperCase().includes(q) || apName(r.b).toUpperCase().includes(q));
  const sorters = {
    count:  (a, b) => b.count - a.count || a.key.localeCompare(b.key),
    recent: (a, b) => b.last.localeCompare(a.last),
    dist:   (a, b) => b.km - a.km,
  };
  routes.sort(sorters[S.routeSort]);
  const max = routes.reduce((m, r) => Math.max(m, r.count), 1);

  const sum = summarise(list);
  $('#routeStats').innerHTML = statTiles([
    [fmtInt(sum.routes), 'routes'], [fmtInt(sum.legs), 'legs'],
    [fmtInt(sum.airports), 'airports'], [fmtInt(Math.round(sum.km / 1000)) + 'k', 'km'],
  ]);

  $('#routeList').innerHTML = routes.length ? routes.map(r => `
    <button class="row-item${S.selectedRoute === r.key ? ' is-on' : ''}" data-route="${esc(r.key)}">
      <div class="row-main">
        <div class="row-title"><span class="iata">${esc(r.a)}</span><span class="arrow">⇄</span><span class="iata">${esc(r.b)}</span></div>
        <div class="row-sub">${esc(apName(r.a))} — ${esc(apName(r.b))} · ${fmtInt(r.km)} km · last ${esc(fmtShort(r.last))}</div>
        <div class="freqbar"><i style="width:${(r.count / max * 100).toFixed(1)}%"></i></div>
      </div>
      <div class="row-num">${fmtInt(r.count)}<small>legs</small></div>
    </button>`).join('') : '<div class="nothing">No routes match.</div>';

  let aps = aggregateAirports(list).sort((a, b) => b.visits - a.visits);
  if (q) aps = aps.filter(a => a.code.includes(q) || apName(a.code).toUpperCase().includes(q));
  const amax = aps.reduce((m, a) => Math.max(m, a.visits), 1);
  $('#airportList').innerHTML = aps.length ? aps.map(a => `
    <button class="row-item" data-airport="${esc(a.code)}">
      <div class="row-main">
        <div class="row-title"><span class="iata">${esc(a.code)}</span> ${esc(apName(a.code))}${apClosed(a.code) ? ' <span class="tag closed">closed</span>' : ''}</div>
        <div class="row-sub">${esc(apCountry(a.code) || '')} · ${fmtInt(a.partners.size)} route${a.partners.size === 1 ? '' : 's'}</div>
        <div class="freqbar"><i style="width:${(a.visits / amax * 100).toFixed(1)}%"></i></div>
      </div>
      <div class="row-num">${fmtInt(a.visits)}<small>visits</small></div>
    </button>`).join('') : '<div class="nothing">No airports match.</div>';
}

function renderFlights() {
  const q = $('#flightSearch').value.trim().toLowerCase();
  let list = filtered();
  if (S.flightKind === 'duties')     list = filteredDuties();
  else if (S.flightKind === 'both')  list = list.concat(filteredDuties());
  if (q) {
    list = list.filter(x => {
      /* Search the words shown on screen, not just the raw codes: someone
         looking for a taxi types "taxi", not "TAX". Airport names count too. */
      const hay = [
        x.flightNo, x.code, dutyLabel(x.code), x.from, x.to, x.date, x.ac,
        x.from && apName(x.from), x.to && apName(x.to),
        ...hotelsFor(x.date, [x]).map(h => h.text),
      ].filter(Boolean).join(' ').toLowerCase();
      if (hay.includes(q)) return true;
      return (x.crew || []).some(k => personName(k).toLowerCase().includes(q));
    });
  }
  list.sort((a, b) => b.date.localeCompare(a.date) || (b.dep || '').localeCompare(a.dep || ''));

  const flightsOnly = list.filter(x => x.flightNo);
  const dutiesOnly  = list.filter(x => !x.flightNo);
  const sum = summarise(flightsOnly);
  const days = new Set(list.map(x => x.date)).size;

  /* Route and distance mean nothing for ground duties, so the tiles follow
     what is actually on screen rather than showing a row of zeros. */
  const tiles = S.flightKind === 'duties'
    ? [[fmtInt(dutiesOnly.length), 'ground duties'], [fmtInt(days), 'days'],
       [fmtInt(new Set(dutiesOnly.map(x => x.code)).size), 'kinds']]
    : S.flightKind === 'both'
      ? [[fmtInt(sum.legs), 'legs'], [fmtInt(dutiesOnly.length), 'ground duties'],
         [fmtInt(days), 'days'], [fmtInt(sum.routes), 'routes'],
         [fmtInt(Math.round(sum.km / 1000)) + 'k', 'km']]
      : [[fmtInt(sum.legs), 'legs'], [fmtInt(days), 'days'],
         [fmtInt(sum.routes), 'routes'], [fmtInt(Math.round(sum.km / 1000)) + 'k', 'km']];
  $('#flightStats').innerHTML = statTiles(tiles);

  const empty = S.flightKind === 'duties' ? 'No ground duties match the current filter.'
    : S.flightKind === 'both' ? 'Nothing matches the current filter.'
    : 'No flights match the current filter.';
  const { shown, total } = renderDayGroups($('#flightList'), list, S.flightLimit, { empty });
  const more = $('#flightMore');
  more.hidden = shown >= total;
  more.textContent = `Show more (${fmtInt(total - shown)} left)`;
}

/* ── EASA limits (ORO.FTL.210) ──────────────────────────────────────────── */
/* Flight time counts operating sectors only; duty counts everything the Hours
   tab counts. `days` is a rolling window; `span` a calendar one. */
const LIMITS = [
  { kind: 'flight', max: 100,  days: 28,      label: '28 days' },
  { kind: 'flight', max: 900,  span: 'year',  label: 'Calendar year' },
  { kind: 'flight', max: 1000, span: 'months', label: '12 calendar months' },
  { kind: 'duty',   max: 60,   days: 7,       label: '7 days' },
  { kind: 'duty',   max: 110,  days: 14,      label: '14 days' },
  { kind: 'duty',   max: 190,  days: 28,      label: '28 days' },
];
const isPositioning = f => f.passive || (f.tags || []).some(t => t === 'P' || t === 'D');
const windowStart = (l, end) => {
  if (l.days) return iso(addDays(parseIso(end), 1 - l.days));
  if (l.span === 'year') return end.slice(0, 4) + '-01-01';
  const [y, m] = end.split('-').map(Number);
  return iso(utc(y, m - 12, 1));                         // this month and the eleven before
};

/** @returns {{end, rows, gaps}} every limit at `end`, with the highest on record */
function limitUsage(legs, duties, today) {
  const days = dutyDays(legs, duties).reverse();          // oldest first
  if (!days.length) return null;
  const list = days.map(d => {
    const op = d.legs.filter(f => !isPositioning(f)), timed = op.map(legBlock);
    return { date: d.date, flight: timed.reduce((n, b) => n + (b || 0), 0), duty: d.dutyMin || 0,
      flightGap: timed.some(b => b == null), dutyGap: d.dutyMin == null };
  });
  /* Up to today while the roster reaches that far, else to its last day: a
     window running past the data would look reassuringly empty. */
  const last = [...legs, ...duties].reduce((m, x) => (x.date > m ? x.date : m), '');
  const first = [...legs, ...duties].reduce((m, x) => (x.date < m ? x.date : m), last);
  const end = last < today ? last : today < first ? first : today;
  const rows = LIMITS.map(l => {
    const from = windowStart(l, end), inWin = list.filter(d => inRange(d.date, from, end));
    let lo = 0, sum = 0, peak = 0, peakEnd = null;
    for (const d of list) {
      sum += d[l.kind];
      const s = windowStart(l, d.date);
      while (list[lo].date < s) sum -= list[lo++][l.kind];
      if (sum > peak) { peak = sum; peakEnd = d.date; }
    }
    return { ...l, from, used: inWin.reduce((n, d) => n + d[l.kind], 0), peak, peakEnd,
      partial: from < first, gaps: inWin.filter(d => d[l.kind + 'Gap']).length };
  });
  return { end, rows };
}

function renderLimits() {
  const box = $('#limitsPane');
  /* Limits belong to one person, so several rosters are never added up. */
  const owners = [...S.people.values()].filter(p => p.isOwner).sort((a, b) => a.name.localeCompare(b.name));
  if (!owners.some(p => p.key === S.limitOwner)) S.limitOwner = owners.length ? owners[0].key : null;
  const mine = x => {
    const o = (x.owners || []).map(alias);
    return owners.length < 2 ? true : o.includes(S.limitOwner);
  };
  const now = new Date();
  const u = limitUsage(S.flights.filter(mine), S.duties.filter(mine), iso(utc(now.getFullYear(), now.getMonth(), now.getDate())));
  const chips = owners.length > 1 ? `<div class="quickrange">${owners.map(p =>
    `<button data-limit-owner="${esc(p.key)}" class="${p.key === S.limitOwner ? 'is-on' : ''}">${esc(p.name)}</button>`).join('')}</div>` : '';
  if (!u) { box.innerHTML = chips + '<div class="nothing">No duty days to measure yet.</div>'; return; }

  const row = r => {
    const max = r.max * 60, pct = r.used / max * 100;
    const state = r.used > max ? '<span class="tag over">over</span>' : pct >= 90 ? '<span class="tag near">close</span>' : '';
    return `<div class="row-item limit"><div class="row-main">
      <div class="row-title">${r.label} ${state}</div>
      <div class="row-sub">from ${esc(fmtShort(r.from))}${r.partial ? ' · roster starts later' : ''}${r.gaps ? ` · ${r.gaps} day${r.gaps === 1 ? '' : 's'} without a time` : ''}</div>
      <div class="freqbar"><i style="width:${clamp(pct, 0, 100).toFixed(1)}%"></i></div>
      <div class="row-sub">${r.peakEnd ? `Highest ${fmtHM(r.peak)}, up to ${esc(fmtShort(r.peakEnd))}` : 'Nothing recorded'}</div>
    </div><div class="row-num">${fmtHM(r.used)}<small>of ${fmtInt(r.max)} h</small></div></div>`;
  };
  box.innerHTML = chips +
    `<p class="hint">Up to <b>${esc(fmtDay(u.end))}</b>. The filters do not apply here.</p>
    <h2 class="section-h">Flight time</h2><div class="list">${u.rows.filter(r => r.kind === 'flight').map(row).join('')}</div>
    <h2 class="section-h">Duty time</h2><div class="list">${u.rows.filter(r => r.kind === 'duty').map(row).join('')}</div>
    <p class="hint limits-note"><b>A guide, not a legal check.</b> The maximums are those of EASA ORO.FTL.210; your own agreement may be stricter.
    Only imported rosters count, and a duty past midnight counts on the day it began. Positioning is left out of flight time.
    Standby counts in full here, while the official count for standby at home can be lower.</p>`;
}

function renderHours() {
  const limits = S.hoursMode === 'limits';
  $('#limitsPane').hidden = !limits;
  for (const id of ['#hoursStats', '#hoursList', '#hoursNote']) $(id).hidden = limits;
  if (limits) return renderLimits();
  const legs = filtered();
  const days = dutyDays(legs, filteredDuties());
  const periods = groupPeriods(days, S.hoursMode);

  const tot = periods.reduce((a, p) => ({
    block: a.block + p.blockMin, duty: a.duty + p.dutyMin,
    days: a.days + p.dutyDays, fly: a.fly + p.flyDays, sectors: a.sectors + p.sectors,
  }), { block: 0, duty: 0, days: 0, fly: 0, sectors: 0 });

  /* Name the legs that could not be timed, and say why — a bare count gives
     nothing to go and check in the roster. */
  const untimed = legs.filter(f => legBlock(f) == null).map(f => {
    const why = !f.dep && !f.arr ? 'no off/on-blocks time'
      : !f.dep ? 'no off-blocks time'
      : !f.arr ? 'no on-blocks time'
      : 'on-blocks before off-blocks by more than a day';
    return { f, why };
  });
  const unknownBlock = untimed.length;

  /* Days whose first check-in to last check-out runs past the sanity cap are
     nearly always two duties in one roster day — a standby, then a flight that
     lands the next morning. Rather than guess at a rule for splitting them,
     they are named here so their absence from the duty total is visible. */
  const spanUtc = ts => ts == null ? '—'
    : new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }).format(ts);
  const overlong   = days.filter(d => d.dutyIssue === 'overlong');
  const unmeasured = days.filter(d => d.dutyIssue === 'unmeasured');
  const spanOf = d => (d.periods || []).map(pr => `${spanUtc(pr.start)} → ${spanUtc(pr.end)}`).join(', ') || '—';
  const issueList = (list, why) => `<div class="untimed">${list.slice(0, 20).map(d =>
    `<div class="untimed-row">
       <span class="untimed-when">${esc(fmtShort(d.date))}</span>
       <span class="untimed-what">${esc(d.items.map(x => x.flightNo || x.code).join(' + '))}</span>
       <span class="untimed-why">${esc(why(d))}</span>
     </div>`).join('')}</div>` + (list.length > 20 ? `<br>…and ${fmtInt(list.length - 20)} more.` : '');
  const avgDuty = tot.days ? Math.round(tot.duty / tot.days) : null;

  $('#hoursStats').innerHTML = statTiles([
    [fmtHours(tot.block), 'block time'],
    [fmtHours(tot.duty), 'duty time'],
    [fmtInt(tot.days), 'duty days'],
    [fmtInt(tot.fly), 'flying days'],
    [fmtInt(tot.sectors), 'sectors'],
    [fmtHM(avgDuty), 'avg duty day'],
  ]);

  const max = periods.reduce((m, p) => Math.max(m, p.blockMin), 1);
  $('#hoursList').innerHTML = periods.length ? periods.map(p => `
    <button class="row-item" data-period="${esc(p.key)}">
      <div class="row-main">
        <div class="row-title">${esc(p.label)}</div>
        <div class="row-sub">${fmtInt(p.dutyDays)} duty day${p.dutyDays === 1 ? '' : 's'} (${fmtInt(p.flyDays)} flying) · ${fmtInt(p.sectors)} sector${p.sectors === 1 ? '' : 's'} · duty ${fmtHM(p.dutyMin)}</div>
        <div class="freqbar"><i style="width:${clamp(p.blockMin / max * 100, 0, 100).toFixed(1)}%"></i></div>
      </div>
      <div class="row-num">${fmtHM(p.blockMin)}<small>block</small></div>
    </button>`).join('') : '<div class="nothing">No duty days match the current filter.</div>';

  /* Ground codes are classified by whether they occupy real time, not by what
     they mean. Codes in the published dictionary are classified from it;
     anything else falls back to whether it occupies real time. Either way you
     can overrule a code here. */
  const seen = new Map();      // code -> what it currently contributes
  for (const d of filteredDuties()) {
    const b = itemBounds(d);
    const mins = (b.start != null && b.end != null && b.end > b.start) ? Math.round((b.end - b.start) / 60000) : 0;
    const e = seen.get(d.code) || { n: 0, mins: 0, sample: d };
    e.n++; e.mins += mins;
    seen.set(d.code, e);
  }
  const chips = [...seen.entries()]
    .filter(([code, e]) => e.mins > 0 || codeKind(code))  // has time, or is a known code
    .sort((a, b) => b[1].mins - a[1].mins)
    .map(([code, e]) => {
      const on = isWorkItem({ code, ...e.sample });
      const why = codeMeaning(code) || 'not in the published code list';
      const ov = S.codeOverrides[code] !== undefined ? ' — you set this' : '';
      return `<button class="codechip${on ? '' : ' is-off'}" data-code="${esc(code)}"
        title="${esc(why)}${ov} · ${fmtHM(e.mins)} over ${e.n}">${esc(code)}</button>`;
    }).join('');
  const zeroSpan = [...seen.entries()].filter(([, e]) => e.mins === 0).map(([c]) => c).sort();

  $('#hoursNote').innerHTML =
    'Roster times are UTC (Zulu), so block time is simply off blocks → on blocks, with legs landing after midnight carried into the next day. ' +
    'Duty is the sum of the day\'s duty periods. Anything explicitly not duty — a hotel, a standby call-out, the tail of a weekend — ends the period it interrupts, so a day with a hotel in the middle counts as two duties rather than one long one. ' +
    'Ground duties add to duty time but not block time.' +
    '<br><br><b>Which ground codes count as duty?</b> Tap to switch one off if it is really leave or rest — the totals above update immediately.' +
    `<div class="codechips">${chips}</div>` +
    (zeroSpan.length ? `<br>Always ignored, because they have no time span at all (day-off / leave markers): ${esc(zeroSpan.join(' '))}.` : '') +
    (unknownBlock ? `<br><br><b>${fmtInt(unknownBlock)} leg${unknownBlock === 1 ? '' : 's'} could not be timed</b> and ${unknownBlock === 1 ? 'is' : 'are'} left out of block totals:` +
      `<div class="untimed">${untimed.slice(0, 40).map(({ f, why }) =>
        `<button class="untimed-row" data-flight="${esc(f.id)}">
           <span class="untimed-when">${esc(fmtShort(f.date))}</span>
           <span class="untimed-what"><span class="iata">${esc(f.flightNo)}</span> ${esc(f.from)}<span class="arrow">→</span>${esc(f.to || '??')}</span>
           <span class="untimed-why">${esc(why)}</span>
         </button>`).join('')}</div>` +
      (untimed.length > 40 ? `<br>…and ${fmtInt(untimed.length - 40)} more.` : '') : '') +
    (overlong.length ? `<br><br><b>${fmtInt(overlong.length)} day${overlong.length === 1 ? '' : 's'} have a duty period past ${Math.round(MAXDUR / 3600000)} hours</b>, so no duty figure is counted for ${overlong.length === 1 ? 'it' : 'them'}. Block time is still included:` +
      issueList(overlong, spanOf) : '') +
    (unmeasured.length ? `<br><br><b>${fmtInt(unmeasured.length)} day${unmeasured.length === 1 ? '' : 's'} have no measurable duty period</b> — the roster gives a single timestamp, with nothing to measure to:` +
      issueList(unmeasured, d => (d.periods || []).map(pr => spanUtc(pr.start)).join(', ') || '—') : '');
}

function showPeriodSheet(key) {
  const days = groupPeriods(dutyDays(filtered(), filteredDuties()), S.hoursMode)
    .find(p => p.key === key);
  if (!days) return;
  /* A duty period starts at its first item's airport and ends at its last's. */
  const at = (d, ts, side) => {
    const x = d.items.find(i => itemBounds(i)[side] === ts), u = new Date(ts).toISOString();
    return clock(u.slice(0, 10), u.slice(11, 16), x && (side === 'start' ? x.from : x.to || x.from), d.date);
  };
  openSheet(`
    <div class="sheet-title">${esc(days.label)}</div>
    <p class="sheet-sub">${fmtInt(days.dutyDays)} duty days · ${fmtInt(days.sectors)} sectors</p>
    <div class="sheet-stats">${statTiles([
      [fmtHM(days.blockMin), 'block'], [fmtHM(days.dutyMin), 'duty'],
      [fmtHM(days.dutyDays ? Math.round(days.blockMin / days.dutyDays) : null), 'block / day'],
      [fmtHM(days.dutyDays ? Math.round(days.dutyMin / days.dutyDays) : null), 'duty / day'],
    ])}</div>
    <h2 class="section-h">Days</h2>
    ${days.days.map(d => `
      <div class="daygroup">
        <div class="dayhead">
          <span>${esc(fmtDay(d.date))}</span>
          <small>${(d.periods || []).map(pr => spanHTML(at(d, pr.start, 'start'), at(d, pr.end, 'end'))).join(' + ') || '—'} · duty ${fmtHM(d.dutyMin)}${(d.periods || []).length > 1 ? ` in ${d.periods.length} periods` : ''} · block ${fmtHM(d.blockMin)}</small>
        </div>
        <div class="list">${
          d.items.length
            ? d.items.map(x => x.flightNo ? flightRowHTML(x, { showBlock: true }) : dutyRowHTML(x)).join('')
            : '<div class="nothing">Nothing recorded for this day.</div>'
        }${hotelRowsHTML(d.date, d.items)}</div>
      </div>`).join('')}`, () => showPeriodSheet(key));
}

function crewCounts() {
  const list = S.flights.filter(f => inRange(f.date, S.filter.from, S.filter.to));
  const c = new Map();
  for (const f of list) for (const k of f.crew) c.set(k, (c.get(k) || 0) + 1);
  return c;
}

function renderCrew() {
  const q = $('#crewSearch').value.trim().toLowerCase();
  const counts = crewCounts();
  let people = [...S.people.values()].map(p => ({ ...p, n: counts.get(p.key) || 0 }));
  if (q) people = people.filter(p => p.name.toLowerCase().includes(q));
  people.sort((a, b) => (b.isOwner ? 1 : 0) - (a.isOwner ? 1 : 0) || b.n - a.n || a.name.localeCompare(b.name));
  /* Roster owners are on every leg, so scale the bars to the busiest colleague
     instead — otherwise every other bar collapses to a sliver. */
  const max = people.reduce((m, p) => (p.isOwner ? m : Math.max(m, p.n)), 1);

  $('#crewList').innerHTML = people.length ? people.map(p => `
    <button class="row-item${S.filter.crew.includes(p.key) ? ' is-on' : ''}" data-person="${esc(p.key)}">
      <div class="row-main">
        <div class="row-title">${esc(p.name)}${p.isOwner ? ' <span class="tag you">you</span>' : ''}</div>
        <div class="freqbar"><i style="width:${clamp(p.n / max * 100, 0, 100).toFixed(1)}%"></i></div>
      </div>
      <div class="row-num">${fmtInt(p.n)}<small>legs</small></div>
    </button>`).join('') : '<div class="nothing">No crew names yet. Import a roster PDF that includes the “Crew onboard” section.</div>';
}

function renderOverlap() {
  const sel = S.overlap.crew;
  $('#overlapChips').innerHTML = sel.map(k =>
    `<span class="chip${isOwner(k) ? ' owner' : ''}">${esc(personName(k))}<button data-unpick="${esc(k)}" aria-label="Remove">×</button></span>`).join('');

  const box = $('#overlapResult'), stats = $('#overlapStats');
  if (sel.length < 2) {
    stats.innerHTML = '';
    box.innerHTML = '<div class="nothing">Pick at least two people to see the flights they shared.</div>';
    return;
  }
  const list = S.flights.filter(f =>
    inRange(f.date, S.overlap.from, S.overlap.to) && sel.every(k => f.crew.includes(k)));
  const sum = summarise(list);
  const days = new Set(list.map(f => f.date)).size;
  const years = new Map();
  for (const f of list) years.set(f.date.slice(0, 4), (years.get(f.date.slice(0, 4)) || 0) + 1);

  stats.innerHTML = statTiles([
    [fmtInt(sum.legs), 'legs together'], [fmtInt(days), 'days together'],
    [fmtInt(sum.routes), 'routes'], [fmtInt(Math.round(sum.km / 1000)) + 'k', 'km'],
  ]);

  const yearMax = Math.max(1, ...years.values());
  const yearRows = [...years.entries()].sort().map(([y, n]) => `
    <div class="row-item"><div class="row-main"><div class="row-title">${esc(y)}</div>
      <div class="freqbar"><i style="width:${(n / yearMax * 100).toFixed(1)}%"></i></div></div>
      <div class="row-num">${fmtInt(n)}<small>legs</small></div></div>`).join('');

  if (!list.length) {
    box.innerHTML = `<div class="nothing">${esc(sel.map(personName).join(' and '))} have no shared legs in this period.</div>`;
    return;
  }
  box.innerHTML = `<h2 class="section-h">Per year</h2><div class="list">${yearRows}</div><h2 class="section-h">Shared legs</h2>`;
  const wrap = el('div');
  renderDayGroups(wrap, list.slice().sort((a, b) => b.date.localeCompare(a.date)), 400);
  box.appendChild(wrap);
}

function renderData() {
  $('#sourceList').innerHTML = S.sources.length ? S.sources.map(s => `
    <div class="row-item">
      <div class="row-main">
        <div class="row-title">${esc(s.name)}</div>
        <div class="row-sub">${esc(s.owner || 'unknown owner')}${s.period ? ' · ' + esc(s.period) : ''} · ${fmtInt(s.flights)} legs${s.crewRows ? ` · ${fmtInt(s.crewRows)} crew rows` : ''}</div>
      </div>
      <div class="row-num">${fmtInt(Math.round(s.size / 1024))}<small>kB</small></div>
    </div>`).join('') : '<div class="nothing">Nothing imported yet.</div>';

  $('#dbFlights').textContent = fmtInt(S.flights.length);
  $('#dbDuties').textContent  = fmtInt(S.duties.length);
  $('#dbPeople').textContent  = fmtInt(S.people.size);
  $('#dbNotes').textContent   = fmtInt(S.notes.length);
  renderNoteFolderCard();
  renderBackupStatus();
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(e => {
      $('#dbSize').textContent = e.usage ? (e.usage / 1048576).toFixed(1) + ' MB' : '—';
    });
  }
}

function updateFilterSummary() {
  const f = S.filter, bits = [];
  if (f.crew.length) bits.push(f.crew.map(personName).join(' + '));
  if (f.from || f.to) bits.push(`${f.from ? fmtShort(f.from) : '…'} → ${f.to ? fmtShort(f.to) : '…'}`);
  if (!f.passive) bits.push('operating only');
  const n = (f.crew.length ? 1 : 0) + (f.from || f.to ? 1 : 0) + (f.passive ? 0 : 1);
  const badge = $('#filterBadge');
  badge.hidden = n === 0; badge.textContent = String(n);
  const sum = $('#filterSummary');
  sum.textContent = bits.length ? bits.join(' · ') : 'All data';
  sum.classList.toggle('is-on', bits.length > 0);
}

function showTimeMode() {
  $('#btnTimes').textContent = S.localTime ? 'Local' : 'UTC';
  $('#btnTimes').setAttribute('aria-label', `Times are ${S.localTime ? 'local. Show UTC' : 'UTC. Show local time'}`);
}

function refreshAll() {
  showTimeMode();
  updateFilterSummary();
  drawMap(false);
  renderRoutes(); renderFlights(); renderHours(); renderCrew(); renderOverlap(); renderNotes(); renderData();
  buildQuickRanges();
}

/* ── 13. filter + picker wiring ─────────────────────────────────────────── */

function dataYears() {
  const y = new Set(S.flights.map(f => f.date.slice(0, 4)));
  return [...y].sort();
}

function buildQuickRanges() {
  const years = dataYears();
  for (const [host, target] of [[$('#quickRange'), 'filter'], [$('#ovQuick'), 'overlap']]) {
    const st = target === 'filter' ? S.filter : S.overlap;
    host.innerHTML = `<button data-yr="all">All time</button>` +
      years.map(y => `<button data-yr="${y}">${y}</button>`).join('');
    const active = (!st.from && !st.to) ? 'all'
      : (st.from && st.to && st.from === `${st.from.slice(0, 4)}-01-01` && st.to === `${st.from.slice(0, 4)}-12-31` ? st.from.slice(0, 4) : null);
    $$('button', host).forEach(b => b.classList.toggle('is-on', b.dataset.yr === active));
  }
}

function setRange(target, from, to) {
  const st = target === 'filter' ? S.filter : S.overlap;
  st.from = from; st.to = to;
  if (target === 'filter') { $('#fFrom').value = from || ''; $('#fTo').value = to || ''; }
  else { $('#ovFrom').value = from || ''; $('#ovTo').value = to || ''; }
  refreshAll();
}

/** Type-ahead over the people list, shared by the filter sheet and overlap tab. */
function wireSuggest(inputSel, boxSel, onPick, excluded) {
  const input = $(inputSel), box = $(boxSel);
  const close = () => { box.hidden = true; box.innerHTML = ''; };
  const open = () => {
    const q = input.value.trim().toLowerCase();
    const counts = crewCounts();
    const ex = excluded();
    let people = [...S.people.values()].filter(p => !ex.includes(p.key));
    if (q) people = people.filter(p => p.name.toLowerCase().includes(q));
    people.sort((a, b) => (b.isOwner ? 1 : 0) - (a.isOwner ? 1 : 0) || (counts.get(b.key) || 0) - (counts.get(a.key) || 0));
    people = people.slice(0, 25);
    if (!people.length) return close();
    box.innerHTML = people.map(p =>
      `<button data-pick="${esc(p.key)}">${esc(p.name)}${p.isOwner ? ' <span class="tag you">you</span>' : ''}<small>${fmtInt(counts.get(p.key) || 0)} legs</small></button>`).join('');
    box.hidden = false;
  };
  input.addEventListener('input', open);
  input.addEventListener('focus', open);
  box.addEventListener('click', ev => {
    const b = ev.target.closest('[data-pick]');
    if (!b) return;
    onPick(b.dataset.pick);
    input.value = ''; close();
  });
  document.addEventListener('click', ev => {
    if (!box.contains(ev.target) && ev.target !== input) close();
  });
}

function addFilterCrew(key) {
  if (!S.filter.crew.includes(key)) S.filter.crew.push(key);
  renderFilterChips(); refreshAll();
}
function renderFilterChips() {
  $('#fCrewChips').innerHTML = S.filter.crew.map(k =>
    `<span class="chip${isOwner(k) ? ' owner' : ''}">${esc(personName(k))}<button data-unfilter="${esc(k)}" aria-label="Remove">×</button></span>`).join('');
}

/* ── 14. events ─────────────────────────────────────────────────────────── */

function switchView(name) {
  S.view = name;
  $$('.view').forEach(v => v.classList.toggle('is-active', v.id === 'view-' + name));
  $$('#tabbar button').forEach(b => b.classList.toggle('is-active', b.dataset.view === name));
  $('#viewTitle').textContent = VIEW_TITLE[name];
  if (name === 'map' && map) setTimeout(() => map.invalidateSize(), 60);
  if (name !== 'map') hideSheet();
}

function wireEvents() {
  $('#tabbar').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-view]'); if (b) switchView(b.dataset.view);
  });

  /* Tapping the title bar jumps the current list back to the top, the way the
     status bar does elsewhere on iOS. The filter button keeps its own job. */
  $('#topbar').addEventListener('click', ev => {
    if (ev.target.closest('#openFilters')) return;
    const sc = $(`#view-${S.view} .scroll`);
    if (sc && sc.scrollTop > 0) sc.scrollTo({ top: 0, behavior: 'smooth' });
    else if (S.view === 'map') drawMap(true);        // nothing to scroll: re-frame instead
  });
  document.addEventListener('click', ev => {
    const g = ev.target.closest('[data-goto]'); if (g) switchView(g.dataset.goto);
  });

  /* filter sheet */
  const sheet = $('#filterSheet');
  $('#openFilters').addEventListener('click', () => { renderFilterChips(); sheet.hidden = false; });
  sheet.addEventListener('click', ev => { if (ev.target.closest('[data-close]')) sheet.hidden = true; });
  $('#fFrom').addEventListener('change', e => { S.filter.from = e.target.value || null; refreshAll(); });
  $('#fTo').addEventListener('change',   e => { S.filter.to   = e.target.value || null; refreshAll(); });
  $('#fPassive').addEventListener('change', e => { S.filter.passive = e.target.checked; refreshAll(); });
  $('#quickRange').addEventListener('click', ev => {
    const b = ev.target.closest('[data-yr]'); if (!b) return;
    b.dataset.yr === 'all' ? setRange('filter', null, null)
                           : setRange('filter', `${b.dataset.yr}-01-01`, `${b.dataset.yr}-12-31`);
  });
  $('#fCrewChips').addEventListener('click', ev => {
    const b = ev.target.closest('[data-unfilter]'); if (!b) return;
    S.filter.crew = S.filter.crew.filter(k => k !== b.dataset.unfilter);
    renderFilterChips(); refreshAll();
  });
  $('#btnClearFilters').addEventListener('click', () => {
    S.filter = { from: null, to: null, crew: [], passive: true };
    $('#fFrom').value = ''; $('#fTo').value = ''; $('#fPassive').checked = true;
    renderFilterChips(); refreshAll();
  });
  wireSuggest('#fCrewSearch', '#fCrewSuggest', addFilterCrew, () => S.filter.crew);

  /* map controls */
  /* The thumbs meet but do not cross: the one being dragged stops at the other. */
  $('#yearFrom').addEventListener('input', () => {
    const hi = +$('#yearTo').value; setMapYears(Math.min(+$('#yearFrom').value, hi), hi);
  });
  $('#yearTo').addEventListener('input', () => {
    const v = +$('#yearTo').value, lo = +$('#yearFrom').value;
    S.yearMode === 'one' ? setMapYears(v, v) : setMapYears(lo, Math.max(v, lo));
  });
  $('#yearMode').addEventListener('click', ev => {
    const b = ev.target.closest('[data-ymode]'); if (!b || b.dataset.ymode === S.yearMode) return;
    S.yearMode = b.dataset.ymode;
    const last = flownYears().length - 1;
    S.yearMode === 'one' ? setMapYears(+$('#yearTo').value, +$('#yearTo').value) : setMapYears(0, last);
  });
  $('#btnFit').addEventListener('click', () => drawMap(true));
  $('#btnTimes').addEventListener('click', ev => {
    ev.stopPropagation();                         // the bar itself scrolls to the top
    S.localTime = !S.localTime; saveUi(); showTimeMode();
    renderFlights(); renderNotes(); refreshSheet();
    toast(S.localTime ? 'Times are local, at each airport' : 'Times are UTC, as on the roster');
  });
  $('#btnTiles').addEventListener('click', () => { S.tiles = !S.tiles; applyTiles(); saveUi(); toast(S.tiles ? 'Online tiles on' : 'Offline vector map'); });
  $('#btnLabels').addEventListener('click', () => { S.labels = !S.labels; applyTiles(); drawLabels(); saveUi(); });

  /* routes */
  $('#routeSearch').addEventListener('input', renderRoutes);
  $('#routeSort').addEventListener('click', ev => {
    const b = ev.target.closest('[data-sort]'); if (!b) return;
    S.routeSort = b.dataset.sort;
    $$('#routeSort button').forEach(x => x.classList.toggle('is-on', x === b));
    renderRoutes();
  });

  /* flights */
  $('#flightSearch').addEventListener('input', () => { S.flightLimit = 200; renderFlights(); });
  $('#flightKind').addEventListener('click', ev => {
    const b = ev.target.closest('[data-kind]'); if (!b) return;
    S.flightKind = b.dataset.kind;
    $$('#flightKind button').forEach(x => x.classList.toggle('is-on', x === b));
    S.flightLimit = 200;
    renderFlights();
  });
  $('#flightMore').addEventListener('click', () => { S.flightLimit += 400; renderFlights(); });

  /* hours */
  $('#hoursNote').addEventListener('click', async ev => {
    const b = ev.target.closest('[data-code]'); if (!b) return;
    const code = b.dataset.code;
    const now = isWorkItem({ code, date: '2000-01-01' });
    S.codeOverrides[code] = !now;
    await metaSet('codeOverrides', S.codeOverrides);
    renderHours();
    toast(S.codeOverrides[code] ? `${code} counts as duty` : `${code} no longer counts as duty`);
  });
  $('#limitsPane').addEventListener('click', ev => {
    const b = ev.target.closest('[data-limit-owner]'); if (!b) return;
    S.limitOwner = b.dataset.limitOwner; renderLimits();
  });
  $('#hoursMode').addEventListener('click', ev => {
    const b = ev.target.closest('[data-hmode]'); if (!b) return;
    S.hoursMode = b.dataset.hmode;
    $$('#hoursMode button').forEach(x => x.classList.toggle('is-on', x === b));
    renderHours();
  });

  /* crew */
  $('#crewSearch').addEventListener('input', renderCrew);
  $('#crewMode').addEventListener('click', ev => {
    const b = ev.target.closest('[data-mode]'); if (!b) return;
    $$('#crewMode button').forEach(x => x.classList.toggle('is-on', x === b));
    $('#crewPane-people').hidden  = b.dataset.mode !== 'people';
    $('#crewPane-overlap').hidden = b.dataset.mode !== 'overlap';
  });
  wireSuggest('#overlapSearch', '#overlapSuggest', k => {
    if (!S.overlap.crew.includes(k)) S.overlap.crew.push(k);
    renderOverlap();
  }, () => S.overlap.crew);
  $('#overlapChips').addEventListener('click', ev => {
    const b = ev.target.closest('[data-unpick]'); if (!b) return;
    S.overlap.crew = S.overlap.crew.filter(k => k !== b.dataset.unpick);
    renderOverlap();
  });
  $('#ovFrom').addEventListener('change', e => { S.overlap.from = e.target.value || null; renderOverlap(); buildQuickRanges(); });
  $('#ovTo').addEventListener('change',   e => { S.overlap.to   = e.target.value || null; renderOverlap(); buildQuickRanges(); });
  $('#ovQuick').addEventListener('click', ev => {
    const b = ev.target.closest('[data-yr]'); if (!b) return;
    b.dataset.yr === 'all' ? setRange('overlap', null, null)
                           : setRange('overlap', `${b.dataset.yr}-01-01`, `${b.dataset.yr}-12-31`);
  });

  /* notes */
  $('#noteSearch').addEventListener('input', () => { suggestLimit = 0; renderNotes(); });
  $('#noteSuggest').addEventListener('click', ev => {
    if (ev.target.closest('#suggestMore')) { suggestLimit += 100; renderNotes(); }
  });
  $('#noteSave').addEventListener('click', commitNote);
  $('#noteDelete').addEventListener('click', async () => {
    const id = $('#noteDialog').dataset.note;
    if (!id) return;
    if (!confirm('Delete this note?')) return;
    await deleteNote(id);
    closeNoteEditor(); renderNotes(); renderFlights(); refreshHoursIfVisible(); refreshSheet();
    toast('Note deleted');
  });
  $('#noteDialog').addEventListener('click', ev => {
    if (ev.target.closest('[data-note-close]')) closeNoteEditor();
  });
  /* Ctrl/Cmd+Enter saves, so a note can be finished without reaching for the button */
  $('#noteText').addEventListener('keydown', ev => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') { ev.preventDefault(); commitNote(); }
  });

  /* data */
  $('#fileInput').addEventListener('change', async ev => {
    const files = [...ev.target.files];
    ev.target.value = '';
    if (files.length) await importAny(files);
  });
  $('#btnBackup').addEventListener('click', backupNow);
  $('#btnDeleteRoster').addEventListener('click', () => wipe('roster'));
  $('#btnDeleteNotes').addEventListener('click',  () => wipe('notes'));
  $('#btnDeleteAll').addEventListener('click',    () => wipe('all'));

  /* delegated: rows and sheet actions */
  document.addEventListener('click', async ev => {
    const mark = ev.target.closest('[data-note-for]');
    if (mark) {
      ev.stopPropagation();                       // don't also open the row's sheet
      const id = mark.dataset.noteFor;
      const mine = notesFor(id);
      if (mine.length) step(() => showNotesSheet(id)); else openNoteEditor(id);
      return;
    }
    const noteRow = ev.target.closest('[data-note]');
    if (noteRow && !ev.target.closest('#noteDialog')) {
      openNoteEditor(null, noteRow.dataset.note); return;
    }
    const exp = ev.target.closest('[data-export]');
    if (exp) {
      const [what, fmt] = exp.dataset.export.split(':');
      await exportTo(what, fmt);
      return;
    }
    const route = ev.target.closest('[data-route]');
    if (route) {
      const fromList = S.view !== 'map';
      step(() => {
        if (fromList) { showAllYears(); switchView('map'); }
        selectRoute(route.dataset.route, fromList);
      });
      renderRoutes();
      return;
    }

    const ap = ev.target.closest('[data-airport]');
    if (ap) {
      step(() => { if (S.view !== 'map') showAllYears(); switchView('map'); showAirportSheet(ap.dataset.airport); });
      return;
    }

    const per = ev.target.closest('[data-person]');
    if (per) { step(() => showPersonSheet(per.dataset.person)); return; }

    const fl = ev.target.closest('[data-flight]');
    if (fl) { step(() => showFlightSheet(fl.dataset.flight)); return; }

    const du = ev.target.closest('[data-duty]');
    if (du) { step(() => showNotesSheet(du.dataset.duty)); return; }

    const pe = ev.target.closest('[data-period]');
    if (pe) { step(() => showPeriodSheet(pe.dataset.period)); return; }

    const act = ev.target.closest('[data-act]');
    if (!act) return;
    const key = act.dataset.key;
    if (act.dataset.act === 'filter-person') {
      S.filter.crew = [key]; renderFilterChips(); hideSheet(); refreshAll();
      switchView('map'); drawMap(true); toast(`Filtered to ${personName(key)}`);
    } else if (act.dataset.act === 'overlap-person') {
      if (!S.overlap.crew.includes(key)) S.overlap.crew.push(key);
      hideSheet(); switchView('crew');
      $$('#crewMode button').forEach(x => x.classList.toggle('is-on', x.dataset.mode === 'overlap'));
      $('#crewPane-people').hidden = true; $('#crewPane-overlap').hidden = false;
      renderOverlap(); toast(`${personName(key)} added to overlap`);
    } else if (act.dataset.act === 'rename-person') {
      await renamePerson(key);
    } else if (act.dataset.act === 'pick-folder') {
      await appointFolder();
    } else if (act.dataset.act === 'forget-folder') {
      await forgetFolder();
    } else if (act.dataset.act === 'note-add') {
      openNoteEditor(act.dataset.key);
    } else if (act.dataset.act === 'note-edit') {
      openNoteEditor(null, act.dataset.key);
    }
  });

  $('#sheetBack').addEventListener('click', goBack);
  /* tap the handle still closes — but not when the tap was the end of a drag */
  $('#sheetGrab').addEventListener('click', () => {
    const s = $('#detailSheet');
    if (s.dataset.dragged === '1') { s.dataset.dragged = ''; return; }
    hideSheet();
  });
  dragToDismiss($('#detailSheet'), { onDismiss: hideSheet, handle: '.sheet-grab', scroller: '.sheet-body' });
  dragToDismiss($('#filterSheet .modal-card'), {
    onDismiss: () => { $('#filterSheet').hidden = true; },
    handle: '.modal-head', scroller: '.modal-body',
  });
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') { hideSheet(); $('#filterSheet').hidden = true; closeNoteEditor(); }
    /* rows carry role="button", so they must answer the keyboard like one */
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches('.row-item[role="button"]')) {
      ev.preventDefault(); ev.target.click();
    }
  });
}

/** Rename a person; renaming onto an existing name merges the two records. */
async function renamePerson(key) {
  const current = personName(key);
  const next = prompt('Name for this person (use an existing name to merge duplicates):', current);
  if (next == null) return;
  const name = next.trim();
  if (!name || name === current) return;
  const newKey = normKey(name);

  const people = await getAll('people');
  const map = new Map(people.map(p => [p.key, p]));
  const target = map.get(newKey);

  if (target && newKey !== key) {                       // merge into an existing person
    const aliases = await metaGet('aliases', {});
    aliases[key] = newKey;
    for (const [from, to] of Object.entries(aliases)) if (to === key) aliases[from] = newKey;
    await metaSet('aliases', aliases);
    target.isOwner = target.isOwner || (map.get(key) || {}).isOwner;
    await putAll('people', [target]);
    const flights = await getAll('flights');
    const touched = flights.filter(f => (f.crew || []).includes(key))
      .map(f => ({ ...f, crew: [...new Set(f.crew.map(k => k === key ? newKey : k))] }));
    await putAll('flights', touched);
    toast(`Merged into ${name}`);
  } else {
    const p = map.get(key);
    if (!p) return;
    await putAll('people', [{ ...p, key: newKey, name }]);
    if (newKey !== key) {
      const aliases = await metaGet('aliases', {});
      aliases[key] = newKey; await metaSet('aliases', aliases);
      const t = tx(['people'], 'readwrite'); t.objectStore('people').delete(key); await idbDone(t);
      const flights = await getAll('flights');
      const touched = flights.filter(f => (f.crew || []).includes(key))
        .map(f => ({ ...f, crew: [...new Set(f.crew.map(k => k === key ? newKey : k))] }));
      await putAll('flights', touched);
    }
    toast('Renamed');
  }
  S.filter.crew = S.filter.crew.map(k => k === key ? newKey : k);
  S.overlap.crew = [...new Set(S.overlap.crew.map(k => k === key ? newKey : k))];
  await loadData(); hideSheet(); refreshAll();
}

/* Two confirmations, because none of this can be undone and the roster took
   real work to build. The second names what is about to go and how much. */
async function wipe(what) {
  const counts = {
    roster: `${fmtInt(S.flights.length)} flights and ${fmtInt(S.duties.length)} ground duties`,
    notes:  `${fmtInt(S.notes.length)} note${S.notes.length === 1 ? '' : 's'}`,
    all:    `${fmtInt(S.flights.length)} flights, ${fmtInt(S.duties.length)} ground duties and ${fmtInt(S.notes.length)} note${S.notes.length === 1 ? '' : 's'}`,
  }[what];
  const label = { roster: 'the roster', notes: 'your notes', all: 'everything' }[what];

  if (!confirm(`Delete ${label}?\n\nThis will remove ${counts} from this device.`)) return;
  if (!confirm(`Are you sure?\n\nThis cannot be undone. There is no backup unless you have exported one.\n\nPress OK to delete ${label} permanently.`)) return;

  const stores = what === 'notes' ? ['notes']
    : what === 'roster' ? ['flights', 'duties', 'people', 'sources']
    : ['flights', 'duties', 'people', 'sources', 'meta', 'notes'];
  const t = tx([...new Set([...stores, 'meta'])], 'readwrite');
  stores.forEach(n => t.objectStore(n).clear());
  if (what === 'roster') t.objectStore('meta').delete('hotels');
  await idbDone(t);

  if (what !== 'notes') {
    S.filter = { from: null, to: null, crew: [], passive: true };
    S.overlap = { crew: [], from: null, to: null };
    S.selectedRoute = null; S.mapYears = null; S.yearMode = 'range';
    $('#fFrom').value = $('#fTo').value = $('#ovFrom').value = $('#ovTo').value = '';
    $('#fPassive').checked = true;
    renderFilterChips();
  }
  /* The last import report and an open panel still name what was just deleted. */
  $('#importLog').innerHTML = ''; $('#importLog').hidden = true;
  hideSheet();
  await loadData(); await loadNotes();
  if (what !== 'roster') await mirrorNotesToFolder();
  refreshAll();
  toast({ roster: 'Roster deleted', notes: 'Notes deleted', all: 'Everything deleted' }[what]);
}


/* ── 16. notes ──────────────────────────────────────────────────────────── */
/* Notes live in this device's IndexedDB, which is the source of truth. Where
   the browser supports the File System Access API a folder can additionally be
   appointed, and the whole set is mirrored to notes.json there after every
   change. Neither path involves the network: nothing in this module fetches,
   posts, or opens a socket, and the service worker only ever caches the app's
   own files. iOS Safari has no directory picker, so there the folder step is
   hidden and export/import through the share sheet does the same job. */

const canPickFolder = () => typeof window.showDirectoryPicker === 'function';

const noteId = () =>
  `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** The identity a note is matched back to on import: date + time + flight or code. */
function activityRef(x) {
  const isLeg = !!x.flightNo;
  return {
    kind: isLeg ? 'flight' : 'duty',
    activityId: x.id,
    date: x.date,
    time: (isLeg ? (x.dep || x.ci) : (x.start || x.ci)) || '',
    ident: isLeg ? x.flightNo : x.code,
    from: x.from || '', to: x.to || '',
  };
}
/** Same shape for both halves of a match, so linking is a string compare. */
const refKey = r =>
  `${r.date}|${(r.time || '').slice(0, 5)}|${flightKey(r.ident || '')}`;

function activityById(id) {
  return S.flights.find(f => f.id === id) || S.duties.find(d => d.id === id) || null;
}
const notesFor = id => S.notes.filter(n => n.ref && n.ref.activityId === id);

async function loadNotes() {
  S.notes = (await getAll('notes')).sort((a, b) => b.created - a.created);
}

async function saveNote(note) {
  await putAll('notes', [note]);
  await loadNotes();
  await mirrorNotesToFolder();
}
async function deleteNote(id) {
  const t = tx(['notes'], 'readwrite');
  t.objectStore('notes').delete(id);
  await idbDone(t);
  await loadNotes();
  await mirrorNotesToFolder();
}

/* ── appointed folder ───────────────────────────────────────────────────── */

async function folderHandle() {
  return (await metaGet('notesDir', null)) || null;
}
async function folderPermission(handle, request) {
  if (!handle || !handle.queryPermission) return 'granted';
  const opts = { mode: 'readwrite' };
  let p = await handle.queryPermission(opts);
  if (p !== 'granted' && request) p = await handle.requestPermission(opts);
  return p;
}
async function appointFolder() {
  if (!canPickFolder()) { toast('This browser has no folder picker'); return; }
  try {
    const dir = await window.showDirectoryPicker({ id: 'transavia-roster-notes', mode: 'readwrite' });
    await metaSet('notesDir', dir);
    await mirrorNotesToFolder();
    renderNoteFolderCard();
    toast(`Notes folder set to “${dir.name}”`);
  } catch (e) {
    if (e && e.name !== 'AbortError') toast('Could not open that folder');
  }
}
async function forgetFolder() {
  await metaSet('notesDir', null);
  renderNoteFolderCard();
  toast('Notes stay on this device only');
}
/** Write the full set to the appointed folder. Silent when none is appointed. */
async function mirrorNotesToFolder() {
  const dir = await folderHandle();
  if (!dir) return false;
  try {
    if (await folderPermission(dir, false) !== 'granted') return false;
    const fh = await dir.getFileHandle('notes.json', { create: true });
    const w = await fh.createWritable();
    await w.write(exportNotes('json'));
    await w.close();
    return true;
  } catch (e) { console.warn('[notes] could not write to the folder', e); return false; }
}
/** Save an export into the appointed folder, or fall back to a download. */
async function writeOut(name, text, mime) {
  const dir = await folderHandle();
  if (dir && await folderPermission(dir, true) === 'granted') {
    try {
      const fh = await dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(text); await w.close();
      toast(`Saved ${name} to “${dir.name}”`);
      return true;
    } catch (e) { console.warn('[notes] folder write failed, offering a download', e); }
  }
  /* Share the file and NOTHING else. Given a `title` or `text` alongside it,
     iOS treats that string as a second thing worth sharing and Save to Files
     writes it out as its own document — which is where the stray one-line
     tekst.txt came from. The file already carries its name, so the title added
     nothing anyway. The real media type stays on the file so the receiving app
     knows what it is holding. */
  const file = new File([text], name, { type: mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  /* The download link does NOT. Given a text/* blob, Safari decides it knows
     better and appends .txt to the name — so a CSV arrives as .csv.txt. An
     opaque type leaves it nothing to infer from, and the download attribute is
     honoured verbatim. The bytes are identical either way. */
  const blob = new Blob([text], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast(`Exported ${name}`);
  return true;
}

/* ── export ─────────────────────────────────────────────────────────────── */

const NOTE_COLS = ['id', 'created', 'updated', 'date', 'time', 'ident', 'kind', 'from', 'to', 'text'];
const noteRow = n => ({
  id: n.id, created: new Date(n.created).toISOString(),
  updated: new Date(n.updated || n.created).toISOString(),
  date: n.ref.date, time: n.ref.time, ident: n.ref.ident, kind: n.ref.kind,
  from: n.ref.from, to: n.ref.to, text: n.text,
});
const csvCell = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;

function exportNotes(fmt, list = S.notes) {
  const rows = list.map(noteRow);
  if (fmt === 'json') {
    return JSON.stringify({ app: 'transavia-roster', kind: 'notes', version: APP_VERSION,
      exported: new Date().toISOString(), notes: rows }, null, 2);
  }
  if (fmt === 'csv') {
    return [NOTE_COLS.join(','), ...rows.map(r => NOTE_COLS.map(c => csvCell(r[c])).join(','))].join('\r\n');
  }
  if (fmt === 'txt') {
    return rows.map(r =>
      `# ${r.date} ${r.time} ${r.ident} (${r.kind}${r.from ? ` ${r.from}->${r.to}` : ''})\n${r.text}\n`).join('\n');
  }
  /* HTML doubles as the printable copy and as an importable file: the same
     fields are repeated in data- attributes so a round trip loses nothing. */
  return `<!DOCTYPE html>
<meta charset="utf-8"><title>Roster notes</title>
<style>
 body{font:15px/1.5 -apple-system,BlinkMacSystemFont,Arial,sans-serif;color:#222;margin:32px;max-width:760px}
 h1{font-size:22px;margin:0 0 4px} .meta{color:#6a6a6a;font-size:13px;margin-bottom:24px}
 article{border:1px solid rgba(32,32,32,.1);border-radius:12px;padding:14px 16px;margin-bottom:12px}
 h2{font-size:15px;margin:0 0 6px} .when{color:#6a6a6a;font-weight:400;font-size:13px}
 p{margin:0;white-space:pre-wrap}
 @media print{body{margin:0}article{break-inside:avoid}}
</style>
<h1>Roster notes</h1>
<div class="meta">${rows.length} note${rows.length === 1 ? '' : 's'} · exported ${esc(new Date().toLocaleString('en-GB'))}</div>
${rows.map(r => `<article data-id="${esc(r.id)}" data-date="${esc(r.date)}" data-time="${esc(r.time)}"
  data-ident="${esc(r.ident)}" data-kind="${esc(r.kind)}" data-from="${esc(r.from)}" data-to="${esc(r.to)}"
  data-created="${esc(r.created)}">
  <h2>${esc(r.ident)} <span class="when">${esc(r.date)} ${esc(r.time)}${r.from ? ` · ${esc(r.from)}→${esc(r.to)}` : ''}</span></h2>
  <p>${esc(r.text)}</p>
</article>`).join('\n')}
`;
}

/* ── import ─────────────────────────────────────────────────────────────── */

function parseCsvRows(text, delim = ',') {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(v => v !== ''));
}

/** @returns [{text, ref}] — whatever the file could yield, unmatched as yet. */
function parseNotesFile(text, filename) {
  const name = (filename || '').toLowerCase();
  const out = [];
  const push = (o) => {
    const t = (o.text || '').trim();
    if (!t) return;
    out.push({ text: t, created: Date.parse(o.created) || Date.now(),
      ref: { kind: o.kind || 'flight', date: (o.date || '').slice(0, 10), time: (o.time || '').slice(0, 5),
             ident: (o.ident || '').toUpperCase(), from: o.from || '', to: o.to || '', activityId: null } });
  };

  if (name.endsWith('.json') || /^\s*[[{]/.test(text)) {
    const j = JSON.parse(text);
    (Array.isArray(j) ? j : j.notes || []).forEach(push);
    return out;
  }
  if (name.endsWith('.csv')) {
    const rows = parseCsvRows(text);
    if (!rows.length) return out;
    const head = rows[0].map(h => h.trim().toLowerCase());
    for (const r of rows.slice(1)) {
      const o = {}; head.forEach((h, i) => o[h] = r[i]);
      push(o);
    }
    return out;
  }
  if (name.endsWith('.html') || /<article|<!doctype html/i.test(text)) {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    for (const a of doc.querySelectorAll('article')) {
      push({ ...a.dataset, text: (a.querySelector('p') || {}).textContent || '' });
    }
    return out;
  }
  /* TXT: "# DATE TIME IDENT (kind FROM->TO)" then the note until the next header */
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^#\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})?\s*(\S+)?\s*(?:\((\w+)(?:\s+([A-Z]{3})->([A-Z]{3}))?\))?/.exec(line);
    if (m) {
      if (cur) push(cur);
      cur = { date: m[1], time: m[2] || '', ident: m[3] || '', kind: m[4] || 'flight', from: m[5] || '', to: m[6] || '', text: '' };
    } else if (cur) cur.text += (cur.text ? '\n' : '') + line;
  }
  if (cur) push(cur);
  return out;
}

/** Match parsed entries onto the activities already in the database. */
function linkNotes(parsed) {
  const index = new Map();
  for (const x of [...S.flights, ...S.duties]) {
    const r = activityRef(x);
    const k = refKey(r);
    if (!index.has(k)) index.set(k, x);
  }
  /* A second index without the time, so a note still finds its activity when
     the export rounded or omitted it. */
  const loose = new Map();
  for (const x of [...S.flights, ...S.duties]) {
    const r = activityRef(x);
    const k = `${r.date}|${flightKey(r.ident || '')}`;
    if (!loose.has(k)) loose.set(k, x);
  }
  let linked = 0;
  for (const n of parsed) {
    const hit = index.get(refKey(n.ref)) || loose.get(`${n.ref.date}|${flightKey(n.ref.ident || '')}`);
    if (hit) { n.ref = { ...activityRef(hit) }; linked++; }
  }
  return linked;
}

async function importNotesFiles(fileList) {
  const log = $('#importLog');
  log.hidden = false;
  let added = 0, linked = 0, skipped = 0;
  const existing = new Set(S.notes.map(n => `${n.ref.date}|${n.ref.ident}|${n.text}`));
  const batch = [];

  for (const file of fileList) {
    try {
      const text = await readText(file);
      const parsed = parseNotesFile(text, file.name);
      const gotLinked = linkNotes(parsed);
      let newHere = 0;
      for (const n of parsed) {
        const dedupe = `${n.ref.date}|${n.ref.ident}|${n.text}`;
        if (existing.has(dedupe)) { skipped++; continue; }
        existing.add(dedupe);
        batch.push({ id: noteId(), text: n.text, created: n.created, updated: n.created, ref: n.ref });
        newHere++;
      }
      added += newHere; linked += gotLinked;
      const p = el('div');
      p.innerHTML = `<b>${esc(file.name)}</b><br><span class="ok">✓ ${fmtInt(newHere)} note${newHere === 1 ? '' : 's'}</span>` +
        ` · ${fmtInt(gotLinked)} linked to an activity` +
        (parsed.length - gotLinked ? ` · <span class="warn">${fmtInt(parsed.length - gotLinked)} kept unlinked</span>` : '');
      log.appendChild(p);
    } catch (err) {
      const p = el('div');
      p.innerHTML = `<b>${esc(file.name)}</b><br><span class="err">✗ ${esc(err.message || String(err))}</span>`;
      log.appendChild(p);
    }
  }
  if (batch.length) { await putAll('notes', batch); await loadNotes(); await mirrorNotesToFolder(); }
  const sum = el('div');
  sum.innerHTML = `<b>Done.</b> ${fmtInt(added)} imported, ${fmtInt(linked)} linked to an activity` +
    (skipped ? `, ${fmtInt(skipped)} already present` : '') + '.';
  log.appendChild(sum);
  renderNotes(); refreshAll();
  toast(`${fmtInt(added)} note${added === 1 ? '' : 's'} imported · ${fmtInt(linked)} linked`);
}

/* ── composing ──────────────────────────────────────────────────────────── */

const addNoteButton = (id, count) =>
  `<button class="btn-primary" data-act="note-add" data-key="${esc(id)}">${count ? 'Add another note' : 'Add a note'}</button>`;
const noteItemHTML = n => `
  <div class="row-item note-row" role="button" tabindex="0" data-act="note-edit" data-key="${esc(n.id)}">
    <div class="row-main">
      <div class="row-sub">noted ${esc(fmtShort(new Date(n.created).toISOString().slice(0, 10)))}${n.updated && n.updated !== n.created ? ' · edited' : ''}</div>
      <p class="note-text">${esc(n.text)}</p>
    </div>
  </div>`;

const refTime = r => spanHTML(clock(r.date, r.time, r.from));

/** The notes already on an activity, with a way to add another. */
function showNotesSheet(activityId) {
  const act = activityById(activityId);
  const mine = notesFor(activityId);
  const r = act ? activityRef(act) : null;
  const head = r ? `${r.ident}${r.from ? ` ${r.from} → ${r.to}` : ''}` : 'Notes';
  openSheet(`
    <div class="sheet-title">${esc(head)}</div>
    <p class="sheet-sub">${r ? esc(fmtDay(r.date)) + (r.time ? ' · ' + refTime(r) : '') : ''} · ${fmtInt(mine.length)} note${mine.length === 1 ? '' : 's'}</p>
    <div class="row-btns">${addNoteButton(activityId, mine.length)}</div>
    ${mine.length ? `<h2 class="section-h">Notes</h2><div class="list">${mine.map(noteItemHTML).join('')}</div>` : ''}`, () => showNotesSheet(activityId));
}

function openNoteEditor(activityId, existingId) {
  const act = activityById(activityId);
  const note = existingId ? S.notes.find(n => n.id === existingId) : null;
  if (!act && !note) return;
  const ref = act ? activityRef(act) : note.ref;
  const title = ref.ident + (ref.from ? ` ${ref.from}→${ref.to}` : '');
  $('#noteDialogTitle').textContent = note ? 'Edit note' : 'New note';
  $('#noteDialogSub').innerHTML = `${fmtDay(ref.date)}${ref.time ? ' · ' + refTime(ref) : ''} · ${esc(title)}`;
  $('#noteText').value = note ? note.text : '';
  $('#noteDialog').dataset.activity = activityId || (note && note.ref.activityId) || '';
  $('#noteDialog').dataset.note = existingId || '';
  $('#noteDelete').hidden = !note;
  $('#noteDialog').hidden = false;
  setTimeout(() => $('#noteText').focus(), 60);
}
const closeNoteEditor = () => { $('#noteDialog').hidden = true; };

async function commitNote() {
  const dlg = $('#noteDialog');
  const text = $('#noteText').value.trim();
  if (!text) { closeNoteEditor(); return; }
  const existingId = dlg.dataset.note;
  if (existingId) {
    const n = S.notes.find(x => x.id === existingId);
    if (n) await saveNote({ ...n, text, updated: Date.now() });
  } else {
    const act = activityById(dlg.dataset.activity);
    if (!act) return;
    await saveNote({ id: noteId(), text, created: Date.now(), updated: Date.now(), ref: activityRef(act) });
  }
  closeNoteEditor();
  renderNotes(); renderFlights(); refreshHoursIfVisible(); refreshSheet();
  toast('Note saved');
}
const refreshHoursIfVisible = () => { if (S.view === 'hours') renderHours(); };

/* ── the Notes tab ──────────────────────────────────────────────────────── */

function noteMatches(n, q) {
  if (!q) return true;
  const r = n.ref || {};
  return [n.text, r.ident, r.date, r.time, r.from, r.to,
          r.from && apName(r.from), r.to && apName(r.to),
          r.ident && dutyLabel(r.ident), r.date && fmtDay(r.date)]
    .filter(Boolean).join(' ').toLowerCase().includes(q);
}

function renderNoteFolderCard() {
  folderHandle().then(dir => {
    const box = $('#noteFolder');
    if (!box) return;
    if (!canPickFolder()) {
      box.innerHTML = `<p class="hint">This browser keeps notes in the app's own private storage on this device — there is no folder picker here. Nothing is uploaded either way; use Export to put a copy where you want it.</p>`;
      return;
    }
    box.innerHTML = dir
      ? `<div class="kv"><span>Notes folder</span><b>${esc(dir.name)}</b></div>
         <p class="hint">Every change is written to <code>notes.json</code> in that folder.</p>
         <div class="row-btns"><button class="btn-action" data-act="forget-folder">Use device storage only</button>
         <button class="btn-action" data-act="pick-folder">Change folder</button></div>`
      : `<p class="hint">Notes are held in this device's private storage. You can also appoint a folder, and every change will be mirrored to <code>notes.json</code> inside it.</p>
         <div class="row-btns"><button class="btn-action" data-act="pick-folder">Appoint a folder…</button></div>`;
  });
}

/* Typing in the Notes bar also finds the flights and duties a note can be added
   to. Every word must match somewhere; numbers match any part of a flight
   number, so 662 finds HV6623 and HV2662. */
let suggestLimit = 0;                                   // raised by Show more

function suggestActivities(q) {
  const words = q.split(/\s+/).filter(Boolean);
  const hits = [];
  for (const x of [...S.flights, ...S.duties]) {
    const ident = (x.flightNo || x.code).toLowerCase();
    const hay = [ident, x.code && dutyLabel(x.code), x.from, x.to, x.from && apName(x.from), x.to && apName(x.to),
      x.date, fmtDMY(x.date), fmtDay(x.date)].filter(Boolean).join(' ').toLowerCase();
    if (words.every(w => hay.includes(w))) hits.push({ x, top: words.some(w => ident.includes(w)) });
  }
  /* Flight-number matches first, then the newest. */
  return hits.sort((a, b) => b.top - a.top || b.x.date.localeCompare(a.x.date)
    || (b.x.dep || b.x.start || '').localeCompare(a.x.dep || a.x.start || '')).map(h => h.x);
}

function renderNoteSuggest(q, noteCount) {
  const box = $('#noteSuggest');
  if (q.length < 2) { box.innerHTML = ''; return; }
  const all = suggestActivities(q), 
    /* Kept short when notes match too, so those stay within reach below. */
    shown = all.slice(0, (noteCount ? 8 : 30) + suggestLimit);
  const mark = s => {
    const w = q.split(/\s+/).find(t => s.toLowerCase().includes(t));
    if (!w) return esc(s);
    const i = s.toLowerCase().indexOf(w);
    return `${esc(s.slice(0, i))}<mark>${esc(s.slice(i, i + w.length))}</mark>${esc(s.slice(i + w.length))}`;
  };
  box.innerHTML = `<h2 class="section-h">Add a note to…</h2>` + (all.length ? `<div class="list">${shown.map(x => {
    const n = notesFor(x.id).length, time = x.dep ? spanHTML(legDep(x)) : spanHTML(clock(x.date, x.start || x.ci, x.from));
    return `<button class="row-item" data-act="note-add" data-key="${esc(x.id)}">
      <div class="row-main">
        <div class="row-title"><span class="iata">${mark(x.flightNo || x.code)}</span> ${x.from ? `${esc(x.from)} <span class="arrow">→</span> ${esc(x.to || '??')}` : esc(dutyLabel(x.code) || '')}</div>
        <div class="row-sub">${esc(fmtDay(x.date))}${time ? ` · ${time}` : ''}${n ? ` · ${n} note${n === 1 ? '' : 's'}` : ''}</div>
      </div><span class="suggest-plus" aria-hidden="true">+</span></button>`;
  }).join('')}</div>` : '<div class="nothing">No flight or ground duty matches.</div>') +
    (all.length > shown.length ? `<button class="btn-ghost" id="suggestMore">Show more (${fmtInt(all.length - shown.length)} left)</button>` : '') +
    `<h2 class="section-h">Your notes</h2>`;
}

function renderNotes() {
  const q = ($('#noteSearch').value || '').trim().toLowerCase();
  const list = S.notes.filter(n => noteMatches(n, q));
  renderNoteSuggest(q, list.length);

  $('#noteStats').innerHTML = statTiles([
    [fmtInt(S.notes.length), 'notes'],
    [fmtInt(new Set(S.notes.map(n => n.ref.activityId).filter(Boolean)).size), 'activities'],
    [fmtInt(S.notes.filter(n => !n.ref.activityId).length), 'unlinked'],
  ]);

  $('#noteHint').textContent = S.notes.length
    ? 'To add a note, type a flight number, airport or date above, or use the marker on any flight. Import and export live on the Data tab.'
    : '';

  $('#noteList').innerHTML = list.length ? list.map(n => {
    const r = n.ref || {};
    const act = r.activityId ? activityById(r.activityId) : null;
    const where = r.from ? `${esc(r.from)} <span class="arrow">→</span> ${esc(r.to)}` : esc(dutyLabel(r.ident) || '');
    return `<div class="row-item note-row" data-note="${esc(n.id)}">
      <div class="row-main">
        <div class="row-title"><span class="iata">${esc(r.ident || '—')}</span> ${where}
          ${act ? '' : '<span class="tag">unlinked</span>'}</div>
        <div class="row-sub">${esc(fmtShort(r.date))}${r.time ? ' · ' + refTime(r) : ''} · noted ${esc(fmtShort(new Date(n.created).toISOString().slice(0, 10)))}</div>
        <p class="note-text">${esc(n.text)}</p>
      </div>
    </div>`;
  }).join('') : `<div class="nothing">${S.notes.length
    ? 'No notes match that search.'
    : 'No notes yet. Type a flight number, airport or date above to add one.'}</div>`;
}

/* ── 17. one import and export path for both kinds ──────────────────────── */
/* Rosters and notes accept the same file types and produce the same ones, and
   both live on the Data tab. A dropped file is routed by what it contains, not
   by which control it arrived through. */

const IO_FORMATS = ['html', 'txt', 'json', 'csv'];
const IO_MIME = { html: 'text/html', txt: 'text/plain', json: 'application/json', csv: 'text/csv' };

/** Backup, roster or notes? Decided from content, so any can arrive through
 *  Import. Needs the whole text: JSON cut short does not parse. */
function detectFileKind(name, head) {
  if (/\.pdf$/i.test(name)) return 'roster';
  const t = (head || '').trimStart();
  if (/^[[{]/.test(t)) {
    try {
      const j = JSON.parse(t);
      /* A backup, or a roster JSON export, which has the same shape inside. */
      if (j.kind === 'backup' || (j.app === 'transavia-roster' && Array.isArray(j.flights))) return 'backup';
      if (j.kind === 'notes' || Array.isArray(j.notes)) return 'notes';
      return 'roster';
    } catch { /* fall through to the text sniffing below */ }
  }
  if (/<article[\s>]/i.test(t)) return 'notes';
  const first = (t.split(/\r?\n/)[0] || '').toLowerCase();
  if (/(^|,)"?text"?(,|$)/.test(first) && /(^|,)"?ident"?(,|$)/.test(first)) return 'notes';
  if (/^#\s*\d{4}-\d{2}-\d{2}/m.test(t)) return 'notes';
  return 'roster';
}

/** Notes that never found their activity get another chance after a roster
 *  arrives — the whole point of importing the roster afterwards. */
function relinkNotes() {
  const loose = S.notes.filter(n => !n.ref || !n.ref.activityId || !activityById(n.ref.activityId));
  if (!loose.length) return { checked: 0, linked: 0 };
  const parsed = loose.map(n => ({ ...n, ref: { ...n.ref } }));
  const linked = linkNotes(parsed);
  const changed = parsed.filter(p => p.ref.activityId);
  return { checked: loose.length, linked, changed };
}
async function applyRelink() {
  const { checked, linked, changed } = relinkNotes();
  if (changed && changed.length) {
    await putAll('notes', changed.map(p => ({ ...p })));
    await loadNotes();
    await mirrorNotesToFolder();
  }
  return { checked, linked: linked || 0 };
}

/* ── roster exports, in the same four formats as notes ──────────────────── */

const ROSTER_COLS = ['date', 'flightNo', 'from', 'to', 'dep', 'arr', 'ci', 'co', 'ac', 'km', 'crew', 'depDate', 'arrDate', 'passive', 'owner'];
const rosterRow = f => ({
  date: f.date, flightNo: f.flightNo, from: f.from, to: f.to || '',
  dep: f.dep || '', arr: f.arr || '', ci: f.ci || '', co: f.co || '',
  ac: f.ac || '', km: f.km || '', crew: (f.crew || []).map(personName).join('; '),
  depDate: f.depDate || '', arrDate: f.arrDate || '', passive: f.passive ? 'true' : '',
  owner: (f.owners || []).map(personName).join('; '),
});

function exportRoster(fmt) {
  const legs = S.flights.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.dep || '').localeCompare(b.dep || ''));
  const rows = legs.map(rosterRow);
  if (fmt === 'json') {
    return JSON.stringify({
      app: 'transavia-roster', kind: 'roster', version: APP_VERSION,
      exported: new Date().toISOString(),
      flights: S.flights, duties: S.duties,
      people: [...S.people.values()].map(p => ({ ...p, tags: [...(p.tags || [])] })),
      sources: S.sources,
    }, null, 1);
  }
  if (fmt === 'csv') {
    return [ROSTER_COLS.join(','), ...rows.map(r => ROSTER_COLS.map(c => csvCell(r[c])).join(','))].join('\r\n');
  }
  if (fmt === 'txt') {
    return rows.map(r =>
      `${r.date} ${r.dep || '--:--'}-${r.arr || '--:--'} ${r.flightNo} ${r.from}->${r.to}` +
      `${r.ac ? ' ' + r.ac : ''}${r.km ? ' ' + r.km + 'km' : ''}${r.passive ? ' pax' : ''}${r.crew ? '\n  crew: ' + r.crew : ''}${r.owner ? '\n  owner: ' + r.owner : ''}`).join('\n');
  }
  const sum = summarise(S.flights);
  return `<!DOCTYPE html>
<meta charset="utf-8"><title>Roster</title>
<style>
 body{font:14px/1.5 -apple-system,BlinkMacSystemFont,Arial,sans-serif;color:#222;margin:32px}
 h1{font-size:22px;margin:0 0 4px} .meta{color:#6a6a6a;font-size:13px;margin-bottom:20px}
 table{border-collapse:collapse;width:100%;max-width:900px}
 th,td{text-align:left;padding:6px 10px;border-bottom:1px solid #ebebeb;white-space:nowrap}
 th{font-weight:600;border-bottom:1px solid #ddd}
 td.crew{white-space:normal;color:#6a6a6a}
 @media print{body{margin:0}}
</style>
<h1>Roster</h1>
<div class="meta">${fmtInt(sum.legs)} legs · ${fmtInt(sum.routes)} routes · ${fmtInt(sum.airports)} airports · exported ${esc(new Date().toLocaleString('en-GB'))}</div>
<table><tr>${ROSTER_COLS.map(c => `<th>${esc(c)}</th>`).join('')}</tr>
${rows.map(r => `<tr>${ROSTER_COLS.map(c => `<td${c === 'crew' ? ' class="crew"' : ''}>${esc(r[c])}</td>`).join('')}</tr>`).join('\n')}
</table>
`;
}

/* ── writing out ────────────────────────────────────────────────────────── */
/* Exactly one file per export, named and typed for the format asked for —
   nothing else is written alongside it. */
async function exportTo(what, fmt) {
  const text = what === 'notes' ? exportNotes(fmt) : exportRoster(fmt);
  const name = `transavia-${what}-${iso(new Date())}.${fmt}`;
  await writeOut(name, text, IO_MIME[fmt]);
}

/* ── the single importer ────────────────────────────────────────────────── */

async function importAny(fileList) {
  const log = $('#importLog');
  log.innerHTML = '';
  const kinds = { backup: [], roster: [], notes: [] };
  for (const file of fileList) {
    const text = /\.pdf$/i.test(file.name) ? '' : await readText(file);
    kinds[detectFileKind(file.name, text)].push(file);
  }
  for (const file of kinds.backup) await restoreBackup(file);
  if (kinds.roster.length) await importFiles(kinds.roster);
  if (kinds.notes.length)  await importNotesFiles(kinds.notes);
}

/* ── 18. full backup and restore ────────────────────────────────────────── */
/* Everything the app cannot rebuild, exactly as stored: legs, ground duties,
   people, notes, the import list, merged names and duty-code choices. The notes
   folder is left out, because its permission belongs to one device. */

const BACKUP_STORES = ['flights', 'duties', 'people', 'sources', 'notes'];

async function exportBackup() {
  const out = { app: 'transavia-roster', kind: 'backup', format: 1, version: APP_VERSION, exported: new Date().toISOString() };
  for (const n of BACKUP_STORES) out[n] = await getAll(n);
  out.hotels = await metaGet('hotels', []);
  out.aliases = await metaGet('aliases', {});
  out.codeOverrides = await metaGet('codeOverrides', {});
  return JSON.stringify(out);
}

async function backupNow() {
  const saved = await writeOut(`transavia-backup-${iso(new Date())}.json`, await exportBackup(), IO_MIME.json);
  if (!saved) return;
  await metaSet('lastBackup', Date.now());
  renderBackupStatus();
}

function renderBackupStatus() {
  metaGet('lastBackup', null).then(ts => {
    $('#backupStatus').textContent = ts
      ? `Last backup: ${fmtShort(iso(new Date(ts)))}.` : 'No backup made on this device yet.';
  });
}

/** Add a backup to what is on the device. Nothing already here is removed. */
async function restoreBackup(file) {
  const log = $('#importLog');
  log.hidden = false;
  const box = el('div'); log.appendChild(box);
  try {
    const j = JSON.parse(await readText(file));
    if (j.format > 1) throw new Error('This backup was made by a newer version of the app. Update the app first.');
    const list = (n, ok) => (Array.isArray(j[n]) ? j[n] : []).filter(x => x && ok(x));
    const dated = x => typeof x.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.date);
    const inc = {
      flights: list('flights', x => dated(x) && x.flightNo), duties: list('duties', x => dated(x) && x.code),
      people:  list('people', x => x.key && x.name),         sources: list('sources', x => x.id),
      notes:   list('notes', x => x.id && x.ref && x.ref.date && typeof x.text === 'string'),
    };
    const here = {};
    for (const n of BACKUP_STORES) here[n] = new Map((await getAll(n)).map(x => [n === 'people' ? x.key : x.id, x]));
    const union = (a, b) => [...new Set([...(a || []), ...(b || [])])];
    const fresh = { flights: 0, duties: 0, people: 0, sources: 0, notes: 0 };

    for (const n of BACKUP_STORES) for (const x of inc[n]) {
      const id = n === 'people' ? x.key : x.id, old = here[n].get(id);
      if (!old) { here[n].set(id, x); fresh[n]++; continue; }
      if (n === 'flights') here[n].set(id, { ...x, ...old, crew: union(old.crew, x.crew),
        owners: union(old.owners, x.owners), sources: union(old.sources, x.sources), note: old.note || x.note });
      else if (n === 'people') here[n].set(id, { ...old, isOwner: !!(old.isOwner || x.isOwner), tags: union(old.tags, x.tags) });
      else if (n === 'notes' && (x.updated || 0) > (old.updated || 0)) here[n].set(id, x);
    }

    /* Merged names from both sides. Each is followed to its end first, so two
       opposite merges can never point at each other and hide both people. */
    const aliases = { ...(await metaGet('aliases', {})) };
    const end = k => { const seen = new Set(); while (aliases[k] && !seen.has(k)) { seen.add(k); k = aliases[k]; } return k; };
    for (const [from, to] of Object.entries(j.aliases || {})) {
      const target = end(to);
      if (aliases[from] || target === from) continue;
      for (const k of Object.keys(aliases)) if (aliases[k] === from) aliases[k] = target;
      aliases[from] = target;
    }
    const hotels = new Map([...list('hotels', x => dated(x) && /^\d{4}-\d{2}-\d{2}$/.test(x.to) && typeof x.text === 'string'),
      ...(await metaGet('hotels', []))].map(h => [h.id, h]));
    const codeOverrides = { ...(j.codeOverrides || {}), ...(await metaGet('codeOverrides', {})) };

    /* One transaction: the restore lands whole or not at all. */
    const t = tx([...BACKUP_STORES, 'meta'], 'readwrite'), done = idbDone(t);
    for (const n of BACKUP_STORES) for (const x of here[n].values()) t.objectStore(n).put(x);
    t.objectStore('meta').put({ k: 'hotels', v: [...hotels.values()] });
    t.objectStore('meta').put({ k: 'aliases', v: aliases });
    t.objectStore('meta').put({ k: 'codeOverrides', v: codeOverrides });
    await done;

    await loadData();
    await applyRelink();
    await mirrorNotesToFolder();
    refreshAll();
    drawMap(true);
    box.innerHTML = `<b>${esc(file.name)}</b><br><span class="ok">✓ Restored</span> ` +
      `${fmtInt(fresh.flights)} flights · ${fmtInt(fresh.duties)} ground duties · ${fmtInt(fresh.people)} people · ${fmtInt(fresh.notes)} notes` +
      `<br>Anything already on this device was kept.`;
    toast('Backup restored');
  } catch (err) {
    console.error(err);
    box.innerHTML = `<b>${esc(file.name)}</b><br><span class="err">✗ ${esc(err.message || String(err))}</span>`;
  }
}

/* ── 15. boot ───────────────────────────────────────────────────────────── */

/* Single source for the release, and the only version shown to anyone. Keep
   VERSION in sw.js in step: the service worker cannot import, and its cache
   name is what makes installed copies pick a release up. CHANGELOG.md lists
   both against each entry. */
const APP_VERSION = '0.19.0-beta';

async function boot() {
  try {
    await withTimeout(loadReference(), 20000, 'Loading the airport and map data took too long.');
    db = await withTimeout(openDB(), 8000,
      'The local database did not open. If the app is also open in another tab or on your home screen, close those and try again.');
    await withTimeout(loadData(), 20000, 'Reading your saved roster took too long.');
  } catch (err) {
    console.error(err);
    $('#boot').innerHTML =
      `<div style="max-width:320px;text-align:center">
         <p style="font-weight:600;margin-bottom:8px">The app could not start</p>
         <p style="font-size:14px;color:#6a6a6a">${esc(err.message || String(err))}</p>
         <p style="font-size:13px;color:#6a6a6a;margin-top:12px">Nothing has been deleted — your roster and notes are still on the device. Private browsing also blocks local storage.</p>
         <button class="btn-primary" style="margin-top:18px" onclick="location.reload()">Try again</button>
       </div>`;
    return;
  }
  /* Past this point the data is in hand. A fault in any one view must not leave
     the splash covering an app that is otherwise working. */
  try {
    initMap();
    wireEvents();
    $('#appVersion').textContent = `Version ${APP_VERSION} · MIT licence · check totals against the printed roster.`;
    $('#fPassive').checked = S.filter.passive;
    refreshAll();
    if (S.flights.length) drawMap(true); else switchView('data');
  } catch (err) {
    console.error('[boot] a view failed to render', err);
    setTimeout(() => toast('Something did not render — see the console'), 600);
  }
  $('#boot').classList.add('is-gone');
  setTimeout(() => { $('#boot').hidden = true; }, 350);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js')
      .then(r => { $('#swStatus').textContent = 'Service worker: active — the app opens offline.'; return r; })
      .catch(e => { $('#swStatus').textContent = 'Service worker: not registered — serve the app over http(s), not file://'; console.warn(e); });
  } else {
    $('#swStatus').textContent = 'Service worker: unsupported in this browser.';
  }
}

document.addEventListener('DOMContentLoaded', boot);



